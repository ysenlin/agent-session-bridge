#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import net from 'node:net';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { prepareWorkspace } from '../../../src/workspace.js';
import { SessionError } from '../../../src/rpc.js';

const ID = /^[a-zA-Z0-9._:-]{1,200}$/;
const SAFE_URI = /^[a-z][a-z0-9+.-]*:\/\/[a-zA-Z0-9._:/-]{1,256}$/;
const AGY_SEND_SCRIPT = fileURLToPath(new URL('../../../scripts/antigravity-send.mjs', import.meta.url));

export class DshClientError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function defaultSocketPath(platform = process.platform, env = process.env) {
  if (env.DSH_SESSION_BRIDGE_SOCKET?.trim()) return env.DSH_SESSION_BRIDGE_SOCKET.trim();
  if (platform === 'win32') {
    const rawUser = env.USERNAME || (() => { try { return userInfo().username; } catch { return 'user'; } })();
    const safeUser = rawUser.replace(/[^a-zA-Z0-9._-]/g, '_') || 'user';
    return `\\\\.\\pipe\\dsh-session-bridge-${safeUser}`;
  }
  return join(homedir(), '.dsh', 'session-bridge.sock');
}

export function normalizeSessionId(input) {
  if (typeof input !== 'string') throw new DshClientError('INVALID_ARGUMENT', 'session_id must be a DSH ID or dsh://<id>.');
  const trimmed = input.trim().replace(/^dsh:\/\/(?:sessions\/)?/i, '');
  if (!ID.test(trimmed)) throw new DshClientError('INVALID_ARGUMENT', 'session_id contains invalid characters.');
  return trimmed;
}

export function formatCallbackHint(replyTo) {
  if (replyTo === undefined) return '';
  if (typeof replyTo !== 'string' || !SAFE_URI.test(replyTo.trim())) {
    throw new DshClientError('INVALID_ARGUMENT', 'reply-to must be a safe session URI.');
  }
  const uri = replyTo.trim();
  const agy = uri.match(/^(?:antigravity|conversation):\/\/([a-zA-Z0-9_-]{1,200})$/i);
  if (agy) {
    return `\n\n[回调指引] 完成后请将结果发回 Antigravity 会话 ${agy[1]}（${uri}）：如已接入 antigravity-session MCP 可调用 antigravity_send_message（delivery: "when_idle"），否则直接执行命令：node "${AGY_SEND_SCRIPT}" ${agy[1]} --message "<你的回复>"`;
  }
  const cdx = uri.match(/^codex:\/\/(?:threads\/)?([0-9a-f-]{36})$/i);
  if (cdx) {
    return `\n\n[回调指引] 完成后请使用 codex-session 技能将结果发回 Codex 会话 ${uri}。`;
  }
  return `\n\n[回调指引] 完成后请将结果发回发起方会话 ${uri}。`;
}

export function callBridge(method, params = {}, { socketPath = defaultSocketPath(), timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const client = net.createConnection({ path: socketPath });
    let finished = false;
    let buffer = '';
    const fail = error => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      client.destroy();
      reject(error instanceof DshClientError ? error : new DshClientError('BRIDGE_UNAVAILABLE', 'dsh-session-bridge socket is unavailable. Ensure DeepSeek Harness is running with the bridge plugin enabled.'));
    };
    const timer = setTimeout(() => fail(new DshClientError('BRIDGE_TIMEOUT', 'dsh-session-bridge request timed out.')), timeoutMs);
    client.once('connect', () => {
      client.write(JSON.stringify({ id, method, params }) + '\n');
    });
    client.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx === -1) return;
      const line = buffer.slice(0, idx).trim();
      finished = true;
      clearTimeout(timer);
      client.end();
      let payload;
      try { payload = JSON.parse(line); }
      catch { return reject(new DshClientError('SCHEMA_CHANGED', 'Invalid JSON from dsh-session-bridge.')); }
      if (payload.error) return reject(new DshClientError(payload.error.code || 'BRIDGE_ERROR', payload.error.message || 'Bridge returned an error.'));
      resolve(payload.result);
    });
    client.once('error', fail);
    client.once('close', () => {
      if (!finished) fail(new DshClientError('BRIDGE_UNAVAILABLE', 'Connection closed before receiving response.'));
    });
  });
}

export function parseCli(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--keep-inbox') opts.keepInbox = true;
    else if (arg === '--init-git') opts.initGit = true;
    else if (arg === '--limit') opts.limit = Number(rest[++i]);
    else if (arg === '--cwd') opts.cwd = rest[++i];
    else if (arg === '--workspace-mode') opts.workspaceMode = rest[++i];
    else if (arg === '--git-repo') opts.gitRepo = rest[++i];
    else if (arg === '--branch') opts.branch = rest[++i];
    else if (arg === '--provider') opts.provider = rest[++i];
    else if (arg === '--model') opts.model = rest[++i];
    else if (arg === '--reasoning-effort') opts.reasoningEffort = rest[++i];
    else if (arg === '--preset') opts.preset = rest[++i];
    else if (arg === '--message') opts.message = rest[++i];
    else if (arg === '--delivery') opts.delivery = rest[++i];
    else if (arg === '--reply-to') opts.replyTo = rest[++i];
    else if (arg === '--socket') opts.socketPath = rest[++i];
    else if (arg.startsWith('--')) throw new DshClientError('INVALID_ARGUMENT', `Unknown option: ${arg}`);
    else positional.push(arg);
  }
  return { command, positional, opts };
}

export async function dispatch(argv) {
  const { command, positional, opts } = parseCli(argv);
  const conn = opts.socketPath ? { socketPath: opts.socketPath } : {};
  if (command === 'ping') return callBridge('ping', {}, conn);
  if (command === 'list') return callBridge('list', { ...(opts.limit !== undefined ? { limit: opts.limit } : {}), ...(opts.cwd ? { cwd: opts.cwd } : {}) }, conn);
  if (command === 'inspect') return callBridge('inspect', { session_id: normalizeSessionId(positional[0]) }, conn);
  if (command === 'create') {
    if (typeof opts.cwd !== 'string' || !opts.cwd.trim()) throw new DshClientError('INVALID_ARGUMENT', '--cwd is required.');
    let workspace = null;
    if (opts.workspaceMode !== undefined || opts.gitRepo !== undefined || opts.branch !== undefined || opts.initGit) {
      try {
        workspace = await prepareWorkspace({
          workspace_path: opts.cwd,
          workspace_mode: opts.workspaceMode ?? 'existing',
          git_repo_path: opts.gitRepo,
          branch: opts.branch,
          init_git: Boolean(opts.initGit),
        });
      } catch (error) {
        if (error instanceof SessionError) throw new DshClientError(error.code, error.message);
        throw error;
      }
    }
    const created = await callBridge('create', {
      cwd: workspace ? workspace.workspace_path : opts.cwd,
      ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.reasoningEffort !== undefined ? { reasoning_effort: opts.reasoningEffort } : {}),
      ...(opts.preset !== undefined ? { preset: opts.preset } : {}),
    }, conn);
    return workspace
      ? {
        ...created,
        workspace_uri: workspace.workspace_uri,
        workspace_mode: workspace.workspace_mode,
        workspace_created: workspace.workspace_created,
        is_git_repo: workspace.is_git_repo,
        git_branch: workspace.git_branch,
      }
      : created;
  }
  if (command === 'send') {
    const sessionId = normalizeSessionId(positional[0]);
    if (typeof opts.message !== 'string' || !opts.message.trim()) throw new DshClientError('INVALID_ARGUMENT', '--message is required.');
    const fullMessage = `${opts.message}${formatCallbackHint(opts.replyTo)}`;
    return callBridge('send', { session_id: sessionId, message: fullMessage, delivery: opts.delivery ?? 'when_idle' }, conn);
  }
  if (command === 'stop') {
    return callBridge('stop', { session_id: normalizeSessionId(positional[0]), keep_inbox: Boolean(opts.keepInbox) }, conn);
  }
  throw new DshClientError('INVALID_ARGUMENT', 'Usage: dsh-session.mjs <ping|list|inspect|create|send|stop> ...');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  dispatch(process.argv.slice(2))
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => {
      const safe = error instanceof DshClientError
        ? { code: error.code, message: error.message }
        : { code: 'INTERNAL_ERROR', message: 'DSH session command failed.' };
      console.error(JSON.stringify(safe));
      process.exitCode = 1;
    });
}
