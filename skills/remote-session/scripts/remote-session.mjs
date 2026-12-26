#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import http from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  defaultGatewayStateDir,
  readSecureJson,
  signRequest,
  writeSecureJson,
} from '../../../src/gateway-auth.js';

const ALIAS = /^[a-zA-Z0-9._-]{1,64}$/;
const RUNTIMES = new Set(['antigravity', 'codex', 'dsh', 'workbuddy']);
const AGENT_URI = /^agent:\/\/([a-zA-Z0-9._-]{1,64})\/(antigravity|codex|dsh|workbuddy)\/([a-zA-Z0-9._:-]{1,200})$/i;

export class RemoteSessionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function parseAgentUri(input) {
  if (typeof input !== 'string') throw new RemoteSessionError('INVALID_ARGUMENT', 'Expected URI: agent://<host>/<runtime>/<session_id>.');
  const match = input.trim().match(AGENT_URI);
  if (!match) throw new RemoteSessionError('INVALID_ARGUMENT', 'Expected URI: agent://<host>/<runtime>/<session_id>.');
  return { host: match[1], runtime: match[2].toLowerCase(), session_id: match[3] };
}

function assertAlias(alias) {
  if (typeof alias !== 'string' || !ALIAS.test(alias)) throw new RemoteSessionError('INVALID_ARGUMENT', 'Host alias must be 1-64 characters of [a-zA-Z0-9._-].');
  return alias;
}

function assertRuntime(runtime) {
  const lower = typeof runtime === 'string' ? runtime.toLowerCase() : '';
  if (!RUNTIMES.has(lower)) throw new RemoteSessionError('INVALID_ARGUMENT', 'runtime must be one of antigravity, codex, dsh, workbuddy.');
  return lower;
}

function normalizeBaseUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new RemoteSessionError('INVALID_ARGUMENT', 'Peer URL must be a valid http://ip:port URL.'); }
  if (url.protocol !== 'http:' || !url.hostname || url.pathname !== '/' || url.search || url.hash) {
    throw new RemoteSessionError('INVALID_ARGUMENT', 'Peer URL must be http://<vpn-ip>:<port> without path or query.');
  }
  return url.origin;
}

function httpJsonRequest(baseUrl, path, { method = 'POST', body, headers = {}, timeoutMs = 15000 } = {}) {
  const url = new URL(path, baseUrl);
  const raw = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: Number(url.port) || 80,
      path: url.pathname,
      method,
      timeout: timeoutMs,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) }),
        ...headers,
      },
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) { req.destroy(); reject(new RemoteSessionError('RESPONSE_TOO_LARGE', 'Remote gateway response exceeded limit.')); }
        else chunks.push(chunk);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try { parsed = JSON.parse(text); }
        catch { return reject(new RemoteSessionError('SCHEMA_CHANGED', `Invalid JSON from remote gateway (HTTP ${res.statusCode}).`)); }
        if (res.statusCode !== 200) {
          const err = parsed?.error;
          return reject(new RemoteSessionError(err?.code || 'REMOTE_ERROR', err?.message || `Remote gateway returned HTTP ${res.statusCode}.`));
        }
        resolve(parsed);
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new RemoteSessionError('REMOTE_TIMEOUT', 'Remote gateway request timed out.')); });
    req.on('error', error => {
      if (error?.code === 'ECONNREFUSED') {
        reject(new RemoteSessionError('CONNECTION_REFUSED', 'Remote host refused connection on gateway port. Ensure gateway is running on the target machine.'));
      } else {
        reject(new RemoteSessionError('REMOTE_UNAVAILABLE', 'Remote gateway is unreachable over the VPN/LAN.'));
      }
    });
    if (body !== undefined) req.write(raw);
    req.end();
  });
}

function peersFile(stateDir) {
  return join(stateDir || defaultGatewayStateDir(), 'peers.json');
}

export async function pairPeer(alias, url, { code, label, stateDir } = {}) {
  assertAlias(alias);
  const baseUrl = normalizeBaseUrl(url);
  if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) {
    throw new RemoteSessionError('INVALID_ARGUMENT', '--code must be a 6-digit pairing code from the target gateway.');
  }
  const safeLabel = label || hostname().replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64);
  const res = await httpJsonRequest(baseUrl, '/pair/exchange', {
    method: 'POST',
    body: { code: code.trim(), label: safeLabel },
  });
  if (!res?.peer_id || !res?.secret) throw new RemoteSessionError('SCHEMA_CHANGED', 'Unexpected pairing exchange response.');
  const file = peersFile(stateDir);
  const peers = await readSecureJson(file, {});
  peers[alias] = {
    alias,
    remote_host: res.host || alias,
    url: baseUrl,
    peer_id: res.peer_id,
    secret: res.secret,
    paired_at: new Date().toISOString(),
  };
  await writeSecureJson(file, peers);
  return {
    status: 'paired',
    alias,
    remote_host: peers[alias].remote_host,
    url: baseUrl,
    peer_id: res.peer_id,
    runtimes: res.runtimes ?? [],
    allow_writes: Boolean(res.allow_writes),
  };
}

export async function listPeers({ stateDir } = {}) {
  const peers = await readSecureJson(peersFile(stateDir), {});
  const items = Object.values(peers).map(p => ({
    alias: p.alias,
    remote_host: p.remote_host,
    url: p.url,
    peer_id: p.peer_id,
    paired_at: p.paired_at,
  }));
  return { total: items.length, peers: items };
}

async function getPeer(alias, stateDir) {
  assertAlias(alias);
  const peers = await readSecureJson(peersFile(stateDir), {});
  const peer = peers[alias];
  if (!peer) throw new RemoteSessionError('PEER_NOT_FOUND', `Remote peer "${alias}" is not paired. Run pair first.`);
  return peer;
}

export async function remoteHealth(alias, { stateDir } = {}) {
  const peer = await getPeer(alias, stateDir);
  return httpJsonRequest(peer.url, '/health', { method: 'GET' });
}

export async function remoteStatus({ stateDir, timeoutMs = 1500 } = {}) {
  const { peers } = await listPeers({ stateDir });
  const checked = await Promise.all(peers.map(async peer => {
    try {
      const h = await httpJsonRequest(peer.url, '/health', { method: 'GET', timeoutMs });
      return { alias: peer.alias, url: peer.url, state: 'online', host: h.host ?? peer.remote_host, runtimes: h.runtimes ?? [], allow_writes: Boolean(h.allow_writes) };
    } catch (error) {
      return { alias: peer.alias, url: peer.url, state: 'offline', reason: error?.code || 'REMOTE_UNAVAILABLE' };
    }
  }));
  return {
    optional_overlay: true,
    local_agents_unaffected: true,
    paired_peers: checked.length,
    online_peers: checked.filter(p => p.state === 'online').length,
    peers: checked,
  };
}

export async function remoteRpc(alias, runtime, method, params = {}, { stateDir, timeoutMs } = {}) {
  const peer = await getPeer(alias, stateDir);
  const body = { runtime: assertRuntime(runtime), method, params };
  const raw = JSON.stringify(body);
  const headers = signRequest({ peerId: peer.peer_id, secret: peer.secret, method: 'POST', path: '/rpc', body: raw });
  return httpJsonRequest(peer.url, '/rpc', { method: 'POST', body, headers, timeoutMs });
}

function attachFederatedUris(alias, runtime, result) {
  if (!result || typeof result !== 'object') return result;
  const listKey = Array.isArray(result.sessions) ? 'sessions' : (Array.isArray(result.threads) ? 'threads' : null);
  if (!listKey) return result;
  return {
    ...result,
    [listKey]: result[listKey].map(item => {
      const id = item.session_id || item.thread_id;
      return id ? { ...item, federated_uri: `agent://${alias}/${runtime}/${id}` } : item;
    }),
  };
}

export function parseCli(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--runtime') opts.includeRuntime = true;
    else if (arg === '--include-archived') opts.includeArchived = true;
    else if (arg === '--init-git') opts.initGit = true;
    else if (arg === '--no-allow-tools') opts.allowTools = false;
    else if (arg === '--allow-tools') {
      const next = rest[i + 1];
      if (next === 'true' || next === 'false') { opts.allowTools = next === 'true'; i++; }
      else opts.allowTools = true;
    }
    else if (arg === '--code') opts.code = rest[++i];
    else if (arg === '--label') opts.label = rest[++i];
    else if (arg === '--state-dir') opts.stateDir = rest[++i];
    else if (arg === '--limit') opts.limit = Number(rest[++i]);
    else if (arg === '--cwd') opts.cwd = rest[++i];
    else if (arg === '--workspace-mode') opts.workspaceMode = rest[++i];
    else if (arg === '--git-repo') opts.gitRepo = rest[++i];
    else if (arg === '--branch') opts.branch = rest[++i];
    else if (arg === '--name') opts.name = rest[++i];
    else if (arg === '--title') opts.title = rest[++i];
    else if (arg === '--project-id') opts.projectId = rest[++i];
    else if (arg === '--request-id') opts.requestId = rest[++i];
    else if (arg === '--model') opts.model = rest[++i];
    else if (arg === '--mode') opts.mode = rest[++i];
    else if (arg === '--thread-source') opts.threadSource = rest[++i];
    else if (arg === '--provider') opts.provider = rest[++i];
    else if (arg === '--reasoning-effort') opts.reasoningEffort = rest[++i];
    else if (arg === '--preset') opts.preset = rest[++i];
    else if (arg === '--from-step') opts.fromStep = Number(rest[++i]);
    else if (arg === '--message-sha256') opts.messageSha256 = rest[++i];
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(rest[++i]);
    else if (arg === '--message') opts.message = rest[++i];
    else if (arg === '--delivery') opts.delivery = rest[++i];
    else if (arg === '--reply-to') opts.replyTo = rest[++i];
    else if (arg.startsWith('--')) throw new RemoteSessionError('INVALID_ARGUMENT', `Unknown option: ${arg}`);
    else positional.push(arg);
  }
  return { command, positional, opts };
}

export async function dispatch(argv) {
  const { command, positional, opts } = parseCli(argv);
  const ctx = {
    ...(opts.stateDir ? { stateDir: opts.stateDir } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  };
  if (command === 'pair') return pairPeer(positional[0], positional[1], opts);
  if (command === 'peers') return listPeers(ctx);
  if (command === 'status') return remoteStatus(ctx);
  if (command === 'health') return remoteHealth(positional[0], ctx);
  if (command === 'list') {
    const alias = assertAlias(positional[0]);
    const runtime = assertRuntime(positional[1]);
    const res = await remoteRpc(alias, runtime, 'list', {
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.includeArchived ? { include_archived: true } : {}),
    }, ctx);
    return { host: alias, runtime, ...attachFederatedUris(alias, runtime, res.result) };
  }
  if (command === 'inspect') {
    const { host, runtime, session_id } = parseAgentUri(positional[0]);
    const res = await remoteRpc(host, runtime, 'inspect', {
      session_id,
      ...(opts.includeRuntime ? { include_runtime: true } : {}),
    }, ctx);
    return { host, runtime, federated_uri: `agent://${host}/${runtime}/${session_id}`, ...res.result };
  }
  if (command === 'projects') {
    const alias = assertAlias(positional[0]);
    const runtime = assertRuntime(positional[1]);
    const res = await remoteRpc(alias, runtime, 'projects', {}, ctx);
    return { host: alias, runtime, ...res.result };
  }
  if (command === 'create-project') {
    const alias = assertAlias(positional[0]);
    const runtime = assertRuntime(positional[1]);
    const res = await remoteRpc(alias, runtime, 'create_project', {
      ...(opts.requestId ? { request_id: opts.requestId } : {}),
      name: opts.name,
      workspace_path: opts.cwd,
      ...(opts.workspaceMode !== undefined ? { workspace_mode: opts.workspaceMode } : {}),
      ...(opts.gitRepo !== undefined ? { git_repo_path: opts.gitRepo } : {}),
      ...(opts.branch !== undefined ? { branch: opts.branch } : {}),
      ...(opts.initGit ? { init_git: true } : {}),
    }, ctx);
    return { host: alias, runtime, ...res.result };
  }
  if (command === 'models') {
    const alias = assertAlias(positional[0]);
    const runtime = assertRuntime(positional[1]);
    const res = await remoteRpc(alias, runtime, 'models', {}, ctx);
    return { host: alias, runtime, ...res.result };
  }
  if (command === 'create') {
    const alias = assertAlias(positional[0]);
    const runtime = assertRuntime(positional[1]);
    const params = runtime === 'antigravity'
      ? {
        ...(opts.requestId ? { request_id: opts.requestId } : {}),
        title: opts.title,
        ...(opts.cwd ? { workspace_path: opts.cwd } : {}),
        ...(opts.projectId ? { project_id: opts.projectId } : {}),
        ...(opts.workspaceMode !== undefined ? { workspace_mode: opts.workspaceMode } : {}),
        ...(opts.gitRepo !== undefined ? { git_repo_path: opts.gitRepo } : {}),
        ...(opts.branch !== undefined ? { branch: opts.branch } : {}),
        ...(opts.initGit ? { init_git: true } : {}),
      }
      : {
        cwd: opts.cwd,
        ...(opts.workspaceMode !== undefined ? { workspace_mode: opts.workspaceMode } : {}),
        ...(opts.gitRepo !== undefined ? { git_repo_path: opts.gitRepo } : {}),
        ...(opts.branch !== undefined ? { branch: opts.branch } : {}),
        ...(opts.initGit ? { init_git: true } : {}),
        ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
        ...(opts.model !== undefined ? { model: opts.model } : {}),
        ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
        ...(opts.threadSource !== undefined ? { thread_source: opts.threadSource } : {}),
        ...(opts.reasoningEffort !== undefined ? { reasoning_effort: opts.reasoningEffort } : {}),
        ...(opts.preset !== undefined ? { preset: opts.preset } : {}),
        ...(opts.message !== undefined ? { message: opts.message } : {}),
        ...(opts.replyTo !== undefined ? { reply_to: opts.replyTo } : {}),
      };
    const callCtx = runtime === 'codex' && ctx.timeoutMs === undefined ? { ...ctx, timeoutMs: 130000 } : ctx;
    const res = await remoteRpc(alias, runtime, 'create', params, callCtx);
    const id = res.result?.session_id || res.result?.thread_id;
    return { host: alias, runtime, ...(id ? { federated_uri: `agent://${alias}/${runtime}/${id}` } : {}), ...res.result };
  }
  if (command === 'resume') {
    const { host, runtime, session_id } = parseAgentUri(positional[0]);
    const callCtx = ctx.timeoutMs === undefined ? { ...ctx, timeoutMs: 130000 } : ctx;
    const res = await remoteRpc(host, runtime, 'resume', {
      session_id,
      message: opts.message,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
      ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
    }, callCtx);
    return { host, runtime, federated_uri: `agent://${host}/${runtime}/${session_id}`, ...res.result };
  }
  if (command === 'send') {
    const { host, runtime, session_id } = parseAgentUri(positional[0]);
    const callCtx = runtime === 'codex' && opts.delivery === 'interrupt' && ctx.timeoutMs === undefined
      ? { ...ctx, timeoutMs: 130000 }
      : ctx;
    const res = await remoteRpc(host, runtime, 'send', {
      ...(opts.requestId ? { request_id: opts.requestId } : {}),
      session_id,
      message: opts.message,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
      ...(opts.allowTools !== undefined ? { allow_tools: opts.allowTools } : {}),
      ...(opts.delivery ? { delivery: opts.delivery } : {}),
      ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
    }, callCtx);
    return { host, runtime, federated_uri: `agent://${host}/${runtime}/${session_id}`, ...res.result };
  }
  if (command === 'reply') {
    const { host, runtime, session_id } = parseAgentUri(positional[0]);
    const res = await remoteRpc(host, runtime, 'reply', {
      session_id,
      from_step: opts.fromStep,
      message_sha256: opts.messageSha256,
    }, ctx);
    return { host, runtime, federated_uri: `agent://${host}/${runtime}/${session_id}`, ...res.result };
  }
  if (command === 'stop') {
    const { host, runtime, session_id } = parseAgentUri(positional[0]);
    const res = await remoteRpc(host, runtime, 'stop', {
      ...(opts.requestId ? { request_id: opts.requestId } : {}),
      session_id,
    }, ctx);
    return { host, runtime, federated_uri: `agent://${host}/${runtime}/${session_id}`, ...res.result };
  }
  throw new RemoteSessionError('INVALID_ARGUMENT', 'Usage: remote-session.mjs <status|pair|peers|health|projects|create-project|models|list|inspect|create|send|reply|stop> ...');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  dispatch(process.argv.slice(2))
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => {
      const safe = error instanceof RemoteSessionError
        ? { code: error.code, message: error.message }
        : { code: 'INTERNAL_ERROR', message: 'Remote session operation failed.' };
      console.error(JSON.stringify(safe));
      process.exitCode = 1;
    });
}
