#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareWorkspace } from '../../../src/workspace.js';
import { SessionError } from '../../../src/rpc.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_RE = /^session id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/im;
const SAFE_URI = /^[a-z][a-z0-9+.-]*:\/\/[a-zA-Z0-9._:/-]{1,256}$/;

export class CodexSessionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function normalizeThreadId(input) {
  if (typeof input !== 'string') throw new CodexSessionError('INVALID_ARGUMENT', 'thread_id must be a UUID or codex://threads/<UUID>.');
  const trimmed = input.trim();
  const stripped = trimmed.replace(/^codex:\/\/(?:threads\/)?/i, '');
  if (!UUID.test(stripped)) throw new CodexSessionError('INVALID_ARGUMENT', 'thread_id must be a valid UUID or codex://threads/<UUID>.');
  return stripped.toLowerCase();
}

export function formatCallbackHint(replyTo) {
  if (replyTo === undefined) return '';
  if (typeof replyTo !== 'string' || !SAFE_URI.test(replyTo.trim())) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'reply-to must be a safe session URI (e.g. antigravity://<session_id>).');
  }
  const uri = replyTo.trim();
  const agy = uri.match(/^(?:antigravity|conversation):\/\/([a-zA-Z0-9_-]{1,200})$/i);
  if (agy) {
    return `\n\n[回调指引] 完成后请使用 antigravity-session MCP 的 antigravity_send_message（delivery: "when_idle"）将结果发回会话 ${agy[1]}（${uri}）。`;
  }
  const cdx = uri.match(/^codex:\/\/(?:threads\/)?([0-9a-f-]{36})$/i);
  if (cdx && UUID.test(cdx[1])) {
    return `\n\n[回调指引] 完成后请将结果发回 Codex 会话 ${uri}。`;
  }
  return `\n\n[回调指引] 完成后请将结果发回发起方会话 ${uri}。`;
}

function normalizeLocalCwd(cwd) {
  if (typeof cwd !== 'string') return '';
  const trimmed = cwd.trim();
  if (trimmed.startsWith('\\\\?\\')) return trimmed.slice(4);
  return trimmed;
}

function runCommand(program, args, timeout = 15000, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(cwd ? { cwd } : {}),
    });
    const maxBytes = 4 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let size = 0;
    let finished = false;
    const done = fn => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill();
      done(() => reject(new CodexSessionError('COMMAND_TIMEOUT', `Command "${program}" timed out after ${timeout}ms.`)));
    }, timeout);
    const collect = (chunk, isErr) => {
      size += chunk.length;
      if (size > maxBytes) {
        child.kill();
        done(() => reject(new CodexSessionError('COMMAND_FAILED', `Command "${program}" output exceeded size limit.`)));
        return;
      }
      if (isErr) stderr += chunk.toString('utf8');
      else stdout += chunk.toString('utf8');
    };
    child.stdout.on('data', chunk => collect(chunk, false));
    child.stderr.on('data', chunk => collect(chunk, true));
    child.on('error', error => {
      if (error?.code === 'ENOENT') {
        done(() => reject(new CodexSessionError('DEPENDENCY_MISSING', `Required binary "${program}" was not found in PATH.`)));
      } else {
        done(() => reject(new CodexSessionError('COMMAND_FAILED', `Command "${program}" failed.`)));
      }
    });
    child.on('close', code => {
      if (code === 0) return done(() => resolve({ stdout, stderr }));
      const detail = (stderr || stdout || '').trim().slice(-300);
      done(() => reject(new CodexSessionError('COMMAND_FAILED', detail || `Command "${program}" exited with code ${code}.`)));
    });
  });
}

async function querySqlite(dbPath, sql, { run = runCommand, exists = existsSync } = {}) {
  if (!exists(dbPath)) throw new CodexSessionError('STATE_NOT_FOUND', 'Codex local state database was not found.');
  const { stdout } = await run('sqlite3', ['-readonly', '-json', dbPath, sql], 5000);
  const text = stdout.trim();
  if (!text) return [];
  let rows;
  try { rows = JSON.parse(text); }
  catch { throw new CodexSessionError('SCHEMA_CHANGED', 'Unexpected SQLite JSON output.'); }
  if (!Array.isArray(rows)) throw new CodexSessionError('SCHEMA_CHANGED', 'Unexpected SQLite JSON output.');
  return rows;
}

export function defaultCodexHome() {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

let cachedWinStoreCodexBin;

function defaultQueryStoreLocation() {
  try {
    return execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', "(Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty InstallLocation)"],
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  } catch {
    return '';
  }
}

export function resolveCodexBin({
  codexHome = defaultCodexHome(),
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  queryStoreLocation = defaultQueryStoreLocation,
} = {}) {
  if (env.CODEX_BIN?.trim()) return env.CODEX_BIN.trim();
  if (platform === 'win32') {
    if (queryStoreLocation === defaultQueryStoreLocation && cachedWinStoreCodexBin && exists(cachedWinStoreCodexBin)) {
      return cachedWinStoreCodexBin;
    }
    const installLocation = queryStoreLocation();
    if (installLocation) {
      const candidate = join(installLocation, 'app', 'resources', 'codex.exe');
      if (exists(candidate)) {
        if (queryStoreLocation === defaultQueryStoreLocation) cachedWinStoreCodexBin = candidate;
        return candidate;
      }
    }
    const candidates = [
      join(codexHome, 'plugins', '.plugin-appserver', 'codex.exe'),
      join(codexHome, '.sandbox-bin', 'codex.exe'),
    ];
    for (const candidate of candidates) {
      if (exists(candidate)) return candidate;
    }
  }
  return 'codex';
}

export async function listThreads({
  limit = 20, includeArchived = false, cwd, codexHome = defaultCodexHome(), run = runCommand, exists = existsSync,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 200.');
  }
  const stateDb = join(codexHome, 'state_5.sqlite');
  const fetchLimit = cwd ? 200 : limit;
  const archivedClause = includeArchived ? '' : 'AND archived = 0';
  const sql = `SELECT id, title, name, cwd, source, model, archived, updated_at_ms, updated_at
FROM threads
WHERE preview <> ''
  AND attached_thread_parent_id IS NULL
  AND source IN ('cli', 'vscode', '{"custom":"atlas"}', '{"custom":"chatgpt"}')
  ${archivedClause}
ORDER BY COALESCE(recency_at_ms, updated_at_ms, updated_at * 1000) DESC, id DESC
LIMIT ${fetchLimit};`;
  const rows = await querySqlite(stateDb, sql, { run, exists });
  const filtered = cwd ? rows.filter(row => row.cwd === cwd) : rows;
  const threads = filtered.slice(0, limit).map(row => ({
    thread_id: row.id,
    uri: `codex://threads/${row.id}`,
    title: row.name || row.title || '',
    cwd: row.cwd || '',
    source: row.source || '',
    model: row.model || null,
    archived: Boolean(row.archived),
    updated_at_ms: row.updated_at_ms ?? (row.updated_at ? row.updated_at * 1000 : null),
  }));
  return { total: threads.length, threads };
}

export async function inspectThread(input, { codexHome = defaultCodexHome(), run = runCommand, exists = existsSync } = {}) {
  const threadId = normalizeThreadId(input);
  const stateDb = join(codexHome, 'state_5.sqlite');
  const queueDb = join(codexHome, 'queue_1.sqlite');
  const rows = await querySqlite(stateDb, `SELECT id, title, name, cwd, source, model, archived, updated_at_ms, updated_at, attached_thread_parent_id
FROM threads WHERE id = '${threadId}' LIMIT 1;`, { run, exists });
  if (rows.length === 0) throw new CodexSessionError('NOT_FOUND', 'Codex thread was not found in local state.');
  const row = rows[0];
  let queuedCount = 0;
  if (exists(queueDb)) {
    const qRows = await querySqlite(queueDb, `SELECT count(*) AS count FROM queued_items WHERE thread_id = '${threadId}';`, { run, exists });
    queuedCount = Number(qRows[0]?.count ?? 0);
  }
  return {
    thread_id: row.id,
    uri: `codex://threads/${row.id}`,
    title: row.name || row.title || '',
    cwd: row.cwd || '',
    source: row.source || '',
    model: row.model || null,
    top_level: !row.attached_thread_parent_id,
    archived: Boolean(row.archived),
    queued_messages: queuedCount,
    updated_at_ms: row.updated_at_ms ?? (row.updated_at ? row.updated_at * 1000 : null),
  };
}

export async function queueMessage(input, {
  message, replyTo, resume = true, codexHome = defaultCodexHome(), run = runCommand, exists = existsSync,
} = {}) {
  const threadId = normalizeThreadId(input);
  if (typeof message !== 'string' || message.trim().length === 0 || message.length > 100000 || message.includes('\0')) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'message must contain 1 to 100000 non-empty characters without NUL.');
  }
  const target = await inspectThread(threadId, { codexHome, run, exists });
  if (!target.top_level || target.archived) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'Send only to an active top-level Codex thread.');
  }
  const fullMessage = `${message}${formatCallbackHint(replyTo)}`;
  const args = ['queue', '--thread', threadId, '--message', fullMessage, ...(resume ? ['--resume'] : [])];
  const codexBin = run === runCommand ? resolveCodexBin({ codexHome, exists }) : 'codex';
  const { stdout = '', stderr = '' } = await run(codexBin, args, 15000);
  const combined = `${stdout}\n${stderr}`;
  const queuedMatch = combined.match(/Queued message\s+([0-9a-f-]{36})\s+for thread/i);
  const daemonWarning = /could not resume thread/i.test(combined);
  return {
    status: 'queued',
    thread_id: threadId,
    uri: `codex://threads/${threadId}`,
    queued_message_id: queuedMatch?.[1] ?? null,
    daemon_resumed: resume ? !daemonWarning : false,
    desktop_auto_consume_note: daemonWarning
      ? 'No standalone app-server daemon responded; Codex desktop watches queue_1.sqlite and auto-consumes queued items when running.'
      : null,
    reply_to: replyTo ?? null,
    retry_allowed: false,
  };
}

function normalizeModel(model) {
  if (model === undefined) return undefined;
  if (typeof model !== 'string' || model.trim().length === 0 || model.length > 200 || /[\x00-\x1f\x7f]/.test(model)) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'model must be 1-200 printable characters.');
  }
  return model.trim();
}

async function prepareCodexWorkspace(opts, workspacePrep = prepareWorkspace) {
  try {
    return await workspacePrep({
      workspace_path: opts.cwd,
      workspace_mode: opts.workspaceMode ?? 'existing',
      git_repo_path: opts.gitRepo,
      branch: opts.branch,
      init_git: Boolean(opts.initGit),
    });
  } catch (error) {
    if (error instanceof SessionError) throw new CodexSessionError(error.code, error.message);
    throw error;
  }
}

export function runAppServerTurn(program, {
  action, threadId, cwd, model, message, timeoutMs = 120000,
}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, ['app-server', '--listen', 'stdio://'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(cwd ? { cwd } : {}),
    });
    const maxBytes = 8 * 1024 * 1024;
    let buf = '';
    let stderr = '';
    let size = 0;
    let finished = false;
    let resolvedThreadId = threadId ?? null;
    let resolvedSource = null;
    let resolvedModel = model ?? null;
    let lastAgentText = '';
    let finalAnswerText = '';
    let deltaText = '';

    const done = fn => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      fn();
    };
    const send = obj => {
      if (!finished && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
      }
    };
    const timer = setTimeout(() => {
      done(() => reject(new CodexSessionError('COMMAND_TIMEOUT', `Command "${program} app-server" timed out after ${timeoutMs}ms.`)));
    }, timeoutMs);
    timer.unref?.();

    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 16384) stderr = stderr.slice(-16384);
    });
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        return done(() => reject(new CodexSessionError('COMMAND_FAILED', `Command "${program} app-server" output exceeded size limit.`)));
      }
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); }
        catch { continue; }

        if (msg.id === 1) {
          if (msg.error) return done(() => reject(new CodexSessionError('COMMAND_FAILED', msg.error.message || 'app-server initialize failed.')));
          send({ jsonrpc: '2.0', method: 'initialized', params: {} });
          if (action === 'create') {
            send({
              jsonrpc: '2.0',
              id: 2,
              method: 'thread/start',
              params: {
                ...(cwd ? { cwd } : {}),
                ...(model ? { model } : {}),
              },
            });
          } else {
            send({
              jsonrpc: '2.0',
              id: 2,
              method: 'thread/resume',
              params: {
                threadId,
                ...(cwd ? { cwd } : {}),
                ...(model ? { model } : {}),
              },
            });
          }
          continue;
        }

        if (msg.id === 2) {
          if (msg.error) return done(() => reject(new CodexSessionError('COMMAND_FAILED', msg.error.message || `app-server thread/${action} failed.`)));
          const thread = msg.result?.thread;
          resolvedThreadId = (thread?.id || resolvedThreadId || '').toLowerCase() || null;
          resolvedSource = thread?.source ?? resolvedSource;
          resolvedModel = msg.result?.model || thread?.model || resolvedModel;
          if (!resolvedThreadId) {
            return done(() => reject(new CodexSessionError('SCHEMA_CHANGED', 'app-server did not return a thread id.')));
          }
          send({
            jsonrpc: '2.0',
            id: 3,
            method: 'turn/start',
            params: {
              threadId: resolvedThreadId,
              ...(cwd ? { cwd } : {}),
              ...(model ? { model } : {}),
              input: [{ type: 'text', text: message }],
            },
          });
          continue;
        }

        if (msg.id === 3) {
          if (msg.error) return done(() => reject(new CodexSessionError('COMMAND_FAILED', msg.error.message || 'app-server turn/start failed.')));
          continue;
        }

        if (msg.id !== undefined && typeof msg.method === 'string') {
          return done(() => reject(new CodexSessionError('APPROVAL_REQUIRED', `Codex app-server requested interactive server action "${msg.method}".`)));
        }

        if (msg.method === 'item/agentMessage/delta' && typeof msg.params?.delta === 'string') {
          deltaText += msg.params.delta;
        } else if (msg.method === 'item/completed' && msg.params?.item?.type === 'agentMessage') {
          const text = typeof msg.params.item.text === 'string' ? msg.params.item.text : '';
          if (text) {
            lastAgentText = text;
            if (msg.params.item.phase === 'final_answer') finalAnswerText = text;
          }
        } else if (msg.method === 'turn/completed') {
          const status = msg.params?.turn?.status;
          if (status && status !== 'completed') {
            const errMsg = msg.params?.turn?.error?.message || `Codex turn ended with status "${status}".`;
            return done(() => reject(new CodexSessionError('COMMAND_FAILED', errMsg)));
          }
          const output = (finalAnswerText || lastAgentText || deltaText).trim();
          return done(() => resolve({
            thread_id: resolvedThreadId,
            source: resolvedSource || 'vscode',
            model: resolvedModel,
            output,
          }));
        }
      }
    });
    child.on('error', error => {
      if (error?.code === 'ENOENT') {
        done(() => reject(new CodexSessionError('DEPENDENCY_MISSING', `Required binary "${program}" was not found in PATH.`)));
      } else {
        done(() => reject(new CodexSessionError('COMMAND_FAILED', `Command "${program} app-server" failed.`)));
      }
    });
    child.on('close', code => {
      if (!finished) {
        const detail = stderr.trim().slice(-300);
        done(() => reject(new CodexSessionError('COMMAND_FAILED', detail || `Command "${program} app-server" exited unexpectedly with code ${code}.`)));
      }
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'codex-desktop', version: '0.1.2' } },
    });
  });
}

function normalizeMode(mode) {
  if (mode === undefined) return 'desktop';
  if (mode === 'desktop' || mode === 'exec') return mode;
  throw new CodexSessionError('INVALID_ARGUMENT', 'mode must be "desktop" or "exec".');
}

function normalizeDelivery(delivery) {
  if (delivery === undefined) return 'when_idle';
  if (delivery === 'when_idle' || delivery === 'interrupt') return delivery;
  throw new CodexSessionError('INVALID_ARGUMENT', 'delivery must be "when_idle" or "interrupt".');
}

function normalizeThreadSource(threadSource) {
  if (threadSource === undefined) return 'vscode';
  if (typeof threadSource !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(threadSource.trim())) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'thread-source must be 1-64 characters of [a-zA-Z0-9._-].');
  }
  return threadSource.trim();
}

export async function createThread({
  cwd, workspaceMode = 'existing', gitRepo, branch, initGit = false,
  message, model, mode = 'desktop', threadSource, replyTo, timeoutMs = 120000,
  codexHome = defaultCodexHome(), run = runCommand, runAppServer = runAppServerTurn,
  exists = existsSync, workspacePrep = prepareWorkspace,
} = {}) {
  if (typeof message !== 'string' || message.trim().length === 0 || message.length > 100000 || message.includes('\0')) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'message must contain 1 to 100000 non-empty characters without NUL.');
  }
  const safeMode = normalizeMode(mode);
  const safeModel = normalizeModel(model);
  const safeThreadSource = threadSource === undefined ? undefined : normalizeThreadSource(threadSource);
  const workspace = await prepareCodexWorkspace({ cwd, workspaceMode, gitRepo, branch, initGit }, workspacePrep);
  const fullMessage = `${message}${formatCallbackHint(replyTo)}`;
  const codexBin = (safeMode === 'desktop' ? runAppServer === runAppServerTurn : run === runCommand)
    ? resolveCodexBin({ codexHome, exists })
    : 'codex';

  if (safeMode === 'desktop') {
    const res = await runAppServer(codexBin, {
      action: 'create',
      cwd: workspace.workspace_path,
      model: safeModel,
      message: fullMessage,
      timeoutMs,
    });
    const threadId = res.thread_id ? String(res.thread_id).toLowerCase() : null;
    return {
      status: 'completed',
      thread_id: threadId,
      uri: threadId ? `codex://threads/${threadId}` : null,
      cwd: workspace.workspace_path,
      workspace_uri: workspace.workspace_uri,
      workspace_mode: workspace.workspace_mode,
      workspace_created: workspace.workspace_created,
      is_git_repo: workspace.is_git_repo,
      git_branch: workspace.git_branch,
      model: res.model ?? safeModel ?? null,
      source: res.source ?? 'vscode',
      mode: 'desktop',
      output: (res.output ?? '').trim(),
      retry_allowed: false,
    };
  }

  const args = [
    'exec',
    '--cd', workspace.workspace_path,
    ...(safeThreadSource ? ['--thread-source', safeThreadSource] : []),
    ...(!workspace.is_git_repo ? ['--skip-git-repo-check'] : []),
    ...(safeModel ? ['--model', safeModel] : []),
    fullMessage,
  ];
  const { stdout = '', stderr = '' } = await run(codexBin, args, timeoutMs, { cwd: workspace.workspace_path });
  const stderrMatch = `${stderr}\n${stdout}`.match(SESSION_ID_RE);
  let threadId = stderrMatch ? stderrMatch[1].toLowerCase() : null;
  let actualSource = null;
  if (!threadId) {
    try {
      const listed = await listThreads({ limit: 5, cwd: workspace.workspace_path, codexHome, run, exists });
      threadId = listed.threads[0]?.thread_id ?? null;
      actualSource = listed.threads[0]?.source ?? null;
    } catch {
      threadId = null;
    }
  } else {
    try {
      const createdRow = await inspectThread(threadId, { codexHome, run, exists });
      actualSource = createdRow.source ?? null;
    } catch {
      actualSource = null;
    }
  }
  return {
    status: 'completed',
    thread_id: threadId,
    uri: threadId ? `codex://threads/${threadId}` : null,
    cwd: workspace.workspace_path,
    workspace_uri: workspace.workspace_uri,
    workspace_mode: workspace.workspace_mode,
    workspace_created: workspace.workspace_created,
    is_git_repo: workspace.is_git_repo,
    git_branch: workspace.git_branch,
    model: safeModel ?? null,
    source: actualSource,
    mode: 'exec',
    output: stdout.trim(),
    retry_allowed: false,
  };
}

export async function resumeThread(input, {
  message, model, mode = 'desktop', replyTo, timeoutMs = 120000,
  codexHome = defaultCodexHome(), run = runCommand, runAppServer = runAppServerTurn, exists = existsSync,
} = {}) {
  const threadId = normalizeThreadId(input);
  if (typeof message !== 'string' || message.trim().length === 0 || message.length > 100000 || message.includes('\0')) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'message must contain 1 to 100000 non-empty characters without NUL.');
  }
  const safeMode = normalizeMode(mode);
  const safeModel = normalizeModel(model);
  const target = await inspectThread(threadId, { codexHome, run, exists });
  if (!target.top_level || target.archived) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'Resume only an active top-level Codex thread.');
  }
  const fullMessage = `${message}${formatCallbackHint(replyTo)}`;
  const resumeCwd = normalizeLocalCwd(target.cwd);
  const hasResumeCwd = Boolean(resumeCwd) && exists(resumeCwd);
  const codexBin = (safeMode === 'desktop' ? runAppServer === runAppServerTurn : run === runCommand)
    ? resolveCodexBin({ codexHome, exists })
    : 'codex';

  if (safeMode === 'desktop') {
    const res = await runAppServer(codexBin, {
      action: 'resume',
      threadId,
      cwd: hasResumeCwd ? resumeCwd : undefined,
      model: safeModel,
      message: fullMessage,
      timeoutMs,
    });
    return {
      status: 'completed',
      thread_id: threadId,
      uri: `codex://threads/${threadId}`,
      model: res.model ?? safeModel ?? target.model ?? null,
      source: res.source ?? target.source ?? 'vscode',
      mode: 'desktop',
      output: (res.output ?? '').trim(),
      retry_allowed: false,
    };
  }

  const skipGitCheck = !hasResumeCwd || !exists(join(resumeCwd, '.git'));
  const args = [
    'exec',
    ...(safeModel ? ['--model', safeModel] : []),
    'resume',
    ...(skipGitCheck ? ['--skip-git-repo-check'] : []),
    threadId,
    fullMessage,
  ];
  const { stdout = '' } = await run(codexBin, args, timeoutMs, hasResumeCwd ? { cwd: resumeCwd } : undefined);
  return {
    status: 'completed',
    thread_id: threadId,
    uri: `codex://threads/${threadId}`,
    model: safeModel ?? target.model ?? null,
    source: target.source ?? null,
    mode: 'exec',
    output: stdout.trim(),
    retry_allowed: false,
  };
}

export async function sendMessage(input, {
  message, model, delivery = 'when_idle', mode = 'desktop', replyTo, resume = true, timeoutMs = 120000,
  codexHome = defaultCodexHome(), run = runCommand, runAppServer = runAppServerTurn, exists = existsSync,
} = {}) {
  const safeDelivery = normalizeDelivery(delivery);
  if (safeDelivery === 'interrupt') {
    const res = await resumeThread(input, {
      message, model, mode, replyTo, timeoutMs, codexHome, run, runAppServer, exists,
    });
    return { ...res, delivery: 'interrupt' };
  }
  const queued = await queueMessage(input, { message, replyTo, resume, codexHome, run, exists });
  return { ...queued, delivery: 'when_idle' };
}

export function parseCli(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--include-archived') opts.includeArchived = true;
    else if (arg === '--no-resume') opts.resume = false;
    else if (arg === '--resume') opts.resume = true;
    else if (arg === '--init-git') opts.initGit = true;
    else if (arg === '--limit') opts.limit = Number(rest[++i]);
    else if (arg === '--cwd') opts.cwd = rest[++i];
    else if (arg === '--workspace-mode') opts.workspaceMode = rest[++i];
    else if (arg === '--git-repo') opts.gitRepo = rest[++i];
    else if (arg === '--branch') opts.branch = rest[++i];
    else if (arg === '--model') opts.model = rest[++i];
    else if (arg === '--mode') opts.mode = rest[++i];
    else if (arg === '--delivery') opts.delivery = rest[++i];
    else if (arg === '--thread-source') opts.threadSource = rest[++i];
    else if (arg === '--message') opts.message = rest[++i];
    else if (arg === '--reply-to') opts.replyTo = rest[++i];
    else if (arg.startsWith('--')) throw new CodexSessionError('INVALID_ARGUMENT', `Unknown option: ${arg}`);
    else positional.push(arg);
  }
  return { command, positional, opts };
}

async function main() {
  const { command, positional, opts } = parseCli(process.argv.slice(2));
  let result;
  if (command === 'list') result = await listThreads(opts);
  else if (command === 'inspect') result = await inspectThread(positional[0]);
  else if (command === 'create') result = await createThread(opts);
  else if (command === 'send') result = await sendMessage(positional[0], opts);
  else if (command === 'resume') result = await resumeThread(positional[0], opts);
  else throw new CodexSessionError('INVALID_ARGUMENT', 'Usage: codex-session.mjs <list|inspect|create|send|resume> ...');
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(error => {
    const safe = error instanceof CodexSessionError
      ? { code: error.code, message: error.message }
      : { code: 'INTERNAL_ERROR', message: 'Codex session operation failed.' };
    console.error(JSON.stringify(safe));
    process.exitCode = 1;
  });
}
