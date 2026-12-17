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

function runCommand(program, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] });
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

export async function createThread({
  cwd, workspaceMode = 'existing', gitRepo, branch, initGit = false,
  message, model, replyTo, timeoutMs = 120000,
  codexHome = defaultCodexHome(), run = runCommand, exists = existsSync, workspacePrep = prepareWorkspace,
} = {}) {
  if (typeof message !== 'string' || message.trim().length === 0 || message.length > 100000 || message.includes('\0')) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'message must contain 1 to 100000 non-empty characters without NUL.');
  }
  const safeModel = normalizeModel(model);
  const workspace = await prepareCodexWorkspace({ cwd, workspaceMode, gitRepo, branch, initGit }, workspacePrep);
  const fullMessage = `${message}${formatCallbackHint(replyTo)}`;
  const args = [
    'exec',
    '--cd', workspace.workspace_path,
    ...(!workspace.is_git_repo ? ['--skip-git-repo-check'] : []),
    ...(safeModel ? ['--model', safeModel] : []),
    fullMessage,
  ];
  const codexBin = run === runCommand ? resolveCodexBin({ codexHome, exists }) : 'codex';
  const { stdout = '', stderr = '' } = await run(codexBin, args, timeoutMs);
  const stderrMatch = `${stderr}\n${stdout}`.match(SESSION_ID_RE);
  let threadId = stderrMatch ? stderrMatch[1].toLowerCase() : null;
  if (!threadId) {
    try {
      const listed = await listThreads({ limit: 5, cwd: workspace.workspace_path, codexHome, run, exists });
      threadId = listed.threads[0]?.thread_id ?? null;
    } catch {
      threadId = null;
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
    output: stdout.trim(),
    retry_allowed: false,
  };
}

export async function resumeThread(input, {
  message, model, replyTo, timeoutMs = 120000, codexHome = defaultCodexHome(), run = runCommand, exists = existsSync,
} = {}) {
  const threadId = normalizeThreadId(input);
  if (typeof message !== 'string' || message.trim().length === 0 || message.length > 100000 || message.includes('\0')) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'message must contain 1 to 100000 non-empty characters without NUL.');
  }
  const safeModel = normalizeModel(model);
  const target = await inspectThread(threadId, { codexHome, run, exists });
  if (!target.top_level || target.archived) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'Resume only an active top-level Codex thread.');
  }
  const fullMessage = `${message}${formatCallbackHint(replyTo)}`;
  const skipGitCheck = !target.cwd || !exists(join(target.cwd, '.git'));
  const args = [
    'exec',
    ...(safeModel ? ['--model', safeModel] : []),
    'resume',
    ...(skipGitCheck ? ['--skip-git-repo-check'] : []),
    threadId,
    fullMessage,
  ];
  const codexBin = run === runCommand ? resolveCodexBin({ codexHome, exists }) : 'codex';
  const { stdout = '' } = await run(codexBin, args, timeoutMs);
  return {
    status: 'completed',
    thread_id: threadId,
    uri: `codex://threads/${threadId}`,
    model: safeModel ?? target.model ?? null,
    output: stdout.trim(),
    retry_allowed: false,
  };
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
  else if (command === 'send') result = await queueMessage(positional[0], opts);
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
