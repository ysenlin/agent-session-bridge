#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import http from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SessionAdapter, safeError } from './sessions.js';
import { object, SessionError } from './rpc.js';
import { prepareWorkspace } from './workspace.js';
import {
  defaultGatewayStateDir,
  GatewayAuthError,
  NonceWindow,
  PairingManager,
  readSecureJson,
  verifySignedRequest,
  writeSecureJson,
} from './gateway-auth.js';
import { listThreads as codexList, inspectThread as codexInspect, createThread as codexCreate, sendMessage as codexSend, resumeThread as codexResume, CodexSessionError } from '../skills/codex-session/scripts/codex-session.mjs';
import { callBridge as dshCall, normalizeSessionId as dshNormalize, formatCallbackHint as dshCallbackHint, DshClientError } from '../skills/dsh-session/scripts/dsh-session.mjs';
import { probeDesktop as wbProbe, listSessions as wbList, inspectSession as wbInspect, prepareWorkBuddyWorkspace as wbPrepareWorkspace, WorkBuddySessionError } from '../skills/workbuddy-session/scripts/workbuddy-session.mjs';

const MAX_BODY_BYTES = 256 * 1024;
const SAFE_HOST_NAME = /^[a-zA-Z0-9._-]{1,64}$/;
const SAFE_AGENT_URI = /^agent:\/\/([a-zA-Z0-9._-]{1,64})\/(antigravity|codex|dsh|workbuddy)\/([a-zA-Z0-9._:-]{1,200})$/i;

function formatCrossMachineCallback(replyTo) {
  if (!replyTo) return '';
  const match = String(replyTo).trim().match(SAFE_AGENT_URI);
  if (!match) throw new SessionError('INVALID_ARGUMENT', 'reply_to must use agent://<host>/<runtime>/<session_id>.');
  const uri = `agent://${match[1]}/${match[2].toLowerCase()}/${match[3]}`;
  return `\n\n[跨机回调指引] 完成后请使用本机的 remote-session 技能（scripts/remote-session.mjs）执行：send ${uri} --message "<你的回复>"`;
}

function normalizeError(error) {
  if (error instanceof GatewayAuthError) return { status: error.status, body: { error: { code: error.code, message: error.message } } };
  if (error instanceof SessionError) return { status: error.code === 'NOT_FOUND' ? 404 : 400, body: { error: safeError(error) } };
  if (error instanceof CodexSessionError || error instanceof DshClientError || error instanceof WorkBuddySessionError) {
    return { status: error.code === 'NOT_FOUND' ? 404 : 400, body: { error: { code: error.code, message: error.message } } };
  }
  return { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'Gateway operation failed.' } } };
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new GatewayAuthError('PAYLOAD_TOO_LARGE', 'Request body exceeded size limit.', 413));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => reject(new GatewayAuthError('BAD_REQUEST', 'Request stream interrupted.', 400)));
  });
}

function writeJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

export function createDefaultDrivers({ allowWrites = false } = {}) {
  const antigravity = new SessionAdapter({ allowWrites });
  const requireWrites = () => {
    if (!allowWrites) throw new SessionError('WRITES_DISABLED', 'Start gateway with --allow-writes to permit remote mutations.');
  };

  return {
    antigravity: {
      list: params => antigravity.list(params),
      inspect: params => antigravity.get({ session_id: params.session_id, include_runtime: Boolean(params.include_runtime) }),
      projects: params => antigravity.projects(params?.ids ? { ids: params.ids } : {}),
      create_project: params => antigravity.createProject({
        request_id: params.request_id || randomUUID(),
        name: params.name,
        workspace_path: params.workspace_path,
        ...(params.workspace_mode !== undefined ? { workspace_mode: params.workspace_mode } : {}),
        ...(params.git_repo_path !== undefined ? { git_repo_path: params.git_repo_path } : {}),
        ...(params.branch !== undefined ? { branch: params.branch } : {}),
        ...(params.init_git !== undefined ? { init_git: params.init_git } : {}),
      }),
      models: () => antigravity.models(),
      create: params => antigravity.create({
        request_id: params.request_id || randomUUID(),
        title: params.title,
        ...(params.workspace_path ? { workspace_path: params.workspace_path } : {}),
        ...(params.project_id ? { project_id: params.project_id } : {}),
        ...(params.workspace_mode !== undefined ? { workspace_mode: params.workspace_mode } : {}),
        ...(params.git_repo_path !== undefined ? { git_repo_path: params.git_repo_path } : {}),
        ...(params.branch !== undefined ? { branch: params.branch } : {}),
        ...(params.init_git !== undefined ? { init_git: params.init_git } : {}),
      }),
      send: params => {
        const message = `${params.message ?? ''}${formatCrossMachineCallback(params.reply_to)}`;
        return antigravity.send({
          request_id: params.request_id || randomUUID(),
          session_id: params.session_id,
          message,
          ...(params.model !== undefined ? { model: params.model } : {}),
          ...(params.allow_tools !== undefined ? { allow_tools: params.allow_tools } : {}),
          ...(params.delivery !== undefined ? { delivery: params.delivery } : {}),
        });
      },
      reply: params => antigravity.reply(params),
      stop: params => antigravity.stop({ request_id: params.request_id || randomUUID(), session_id: params.session_id, ...(params.kill_background_tasks !== undefined ? { kill_background_tasks: params.kill_background_tasks } : {}) }),
    },
    codex: {
      list: params => codexList({ limit: params.limit, includeArchived: Boolean(params.include_archived), cwd: params.cwd }),
      inspect: params => codexInspect(params.session_id),
      create: params => {
        requireWrites();
        const message = `${params.message ?? ''}${formatCrossMachineCallback(params.reply_to)}`;
        return codexCreate({
          cwd: params.cwd,
          workspaceMode: params.workspace_mode,
          gitRepo: params.git_repo_path,
          branch: params.branch,
          initGit: Boolean(params.init_git),
          message,
          model: params.model,
          ...(params.mode !== undefined ? { mode: params.mode } : {}),
          ...(params.thread_source !== undefined ? { threadSource: params.thread_source } : {}),
        });
      },
      send: params => {
        requireWrites();
        const message = `${params.message ?? ''}${formatCrossMachineCallback(params.reply_to)}`;
        return codexSend(params.session_id, {
          message,
          model: params.model,
          ...(params.delivery !== undefined ? { delivery: params.delivery } : {}),
          ...(params.mode !== undefined ? { mode: params.mode } : {}),
          resume: params.resume !== false,
        });
      },
      resume: params => {
        requireWrites();
        const message = `${params.message ?? ''}${formatCrossMachineCallback(params.reply_to)}`;
        return codexResume(params.session_id, {
          message,
          model: params.model,
          ...(params.mode !== undefined ? { mode: params.mode } : {}),
        });
      },
    },
    dsh: {
      ping: () => dshCall('ping', {}),
      list: params => dshCall('list', { ...(params.limit !== undefined ? { limit: params.limit } : {}), ...(params.cwd ? { cwd: params.cwd } : {}) }),
      inspect: params => dshCall('inspect', { session_id: dshNormalize(params.session_id) }),
      create: async params => {
        requireWrites();
        let workspace = null;
        if (params.workspace_mode !== undefined || params.git_repo_path !== undefined || params.branch !== undefined || params.init_git) {
          workspace = await prepareWorkspace({
            workspace_path: params.cwd,
            workspace_mode: params.workspace_mode ?? 'existing',
            git_repo_path: params.git_repo_path,
            branch: params.branch,
            init_git: Boolean(params.init_git),
          });
        }
        const created = await dshCall('create', {
          cwd: workspace ? workspace.workspace_path : params.cwd,
          ...(params.provider !== undefined ? { provider: params.provider } : {}),
          ...(params.model !== undefined ? { model: params.model } : {}),
          ...(params.reasoning_effort !== undefined ? { reasoning_effort: params.reasoning_effort } : {}),
          ...(params.preset !== undefined ? { preset: params.preset } : {}),
        });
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
      },
      send: params => {
        requireWrites();
        const suffix = params.reply_to
          ? (SAFE_AGENT_URI.test(String(params.reply_to).trim()) ? formatCrossMachineCallback(params.reply_to) : dshCallbackHint(params.reply_to))
          : '';
        return dshCall('send', { session_id: dshNormalize(params.session_id), message: `${params.message ?? ''}${suffix}`, delivery: params.delivery ?? 'when_idle' });
      },
      stop: params => { requireWrites(); return dshCall('stop', { session_id: dshNormalize(params.session_id), keep_inbox: Boolean(params.keep_inbox) }); },
    },
    workbuddy: {
      probe: () => wbProbe(),
      list: params => wbList({ limit: params.limit, includeDeleted: Boolean(params.include_deleted), cwd: params.cwd }),
      inspect: params => wbInspect(params.session_id),
      prepare_workspace: params => {
        requireWrites();
        return wbPrepareWorkspace({
          cwd: params.cwd,
          workspaceMode: params.workspace_mode,
          gitRepo: params.git_repo_path,
          branch: params.branch,
          initGit: Boolean(params.init_git),
        });
      },
    },
  };
}

export async function startGateway({
  host = '127.0.0.1',
  port = 19400,
  nodeName = hostname().replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64) || 'local-node',
  allowWrites = false,
  stateDir = defaultGatewayStateDir(),
  pair = false,
  pairTtlMs,
  pairMaxAttempts,
  clockSkewMs,
  now = () => Date.now(),
  drivers = createDefaultDrivers({ allowWrites }),
} = {}) {
  if (!SAFE_HOST_NAME.test(nodeName)) throw new SessionError('INVALID_ARGUMENT', 'nodeName contains invalid characters.');
  const clientsFile = join(stateDir, 'paired-clients.json');
  const clients = await readSecureJson(clientsFile, {});
  const pairing = new PairingManager({ ttlMs: pairTtlMs, maxAttempts: pairMaxAttempts, now });
  const nonces = new NonceWindow({ windowMs: clockSkewMs, now });
  const initialPairing = pair ? pairing.issue() : null;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') {
        return writeJson(res, 200, {
          ok: true,
          host: nodeName,
          platform: process.platform,
          runtimes: Object.keys(drivers),
          allow_writes: Boolean(allowWrites),
          pairing_active: pairing.isActive(),
          paired_clients: Object.keys(clients).length,
        });
      }

      if (req.method === 'POST' && url.pathname === '/pair/exchange') {
        const raw = await readBody(req, 8 * 1024);
        let body;
        try { body = JSON.parse(raw || '{}'); }
        catch { throw new GatewayAuthError('BAD_REQUEST', 'Invalid JSON body.', 400); }
        if (!object(body)) throw new GatewayAuthError('BAD_REQUEST', 'Pairing payload must be a JSON object.', 400);
        const issued = pairing.exchange(body.code, body.label);
        clients[issued.peer_id] = issued;
        await writeSecureJson(clientsFile, clients);
        return writeJson(res, 200, {
          status: 'paired',
          host: nodeName,
          peer_id: issued.peer_id,
          secret: issued.secret,
          runtimes: Object.keys(drivers),
          allow_writes: Boolean(allowWrites),
        });
      }

      if (req.method === 'POST' && url.pathname === '/rpc') {
        const raw = await readBody(req);
        verifySignedRequest({
          headers: req.headers,
          method: req.method,
          path: url.pathname,
          body: raw,
          lookupPeer: peerId => clients[peerId],
          nonces,
          windowMs: clockSkewMs,
          now,
        });
        let body;
        try { body = JSON.parse(raw || '{}'); }
        catch { throw new GatewayAuthError('BAD_REQUEST', 'Invalid JSON body.', 400); }
        if (!object(body) || typeof body.runtime !== 'string' || typeof body.method !== 'string') {
          throw new GatewayAuthError('BAD_REQUEST', 'RPC body requires runtime and method.', 400);
        }
        const driver = Object.hasOwn(drivers, body.runtime) ? drivers[body.runtime] : undefined;
        if (!driver) throw new GatewayAuthError('UNKNOWN_RUNTIME', `Unsupported runtime: ${body.runtime}`, 404);
        const fn = Object.hasOwn(driver, body.method) ? driver[body.method] : undefined;
        if (typeof fn !== 'function') throw new GatewayAuthError('UNKNOWN_METHOD', `Unsupported method ${body.runtime}.${body.method}`, 404);
        const params = body.params === undefined ? {} : body.params;
        if (!object(params)) throw new GatewayAuthError('BAD_REQUEST', 'RPC params must be a JSON object.', 400);
        const result = await fn(params);
        return writeJson(res, 200, { host: nodeName, runtime: body.runtime, method: body.method, result });
      }

      return writeJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Unknown gateway endpoint.' } });
    } catch (error) {
      const normalized = normalizeError(error);
      return writeJson(res, normalized.status, normalized.body);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  return {
    host: addr.address,
    port: addr.port,
    nodeName,
    url: `http://${addr.address}:${addr.port}`,
    pairedClients: Object.keys(clients).length,
    initialPairing,
    issuePairingCode: () => pairing.issue(),
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

export function gatewayConfigFile(stateDir = defaultGatewayStateDir()) {
  return join(stateDir, 'config.json');
}

export async function loadGatewayConfig(stateDir = defaultGatewayStateDir()) {
  const raw = await readSecureJson(gatewayConfigFile(stateDir), {});
  return object(raw) ? raw : {};
}

export async function saveGatewayConfig(opts, stateDir = opts.stateDir || defaultGatewayStateDir()) {
  const saved = {
    host: opts.host,
    port: opts.port,
    ...(opts.nodeName ? { nodeName: opts.nodeName } : {}),
    allowWrites: Boolean(opts.allowWrites),
  };
  await writeSecureJson(gatewayConfigFile(stateDir), saved);
  return saved;
}

export async function resolveGatewayOptions(argv, { stateDir } = {}) {
  const cli = parseGatewayArgs(argv);
  const effectiveStateDir = cli.stateDir || stateDir || defaultGatewayStateDir();
  const saved = await loadGatewayConfig(effectiveStateDir);
  const resolved = {
    host: cli.host ?? (typeof saved.host === 'string' && saved.host.trim() ? saved.host.trim() : '127.0.0.1'),
    port: cli.port ?? (Number.isInteger(saved.port) ? saved.port : 19400),
    ...(cli.nodeName !== undefined
      ? { nodeName: cli.nodeName }
      : (typeof saved.nodeName === 'string' && saved.nodeName.trim() ? { nodeName: saved.nodeName.trim() } : {})),
    allowWrites: cli.allowWrites !== undefined ? cli.allowWrites : Boolean(saved.allowWrites),
    pair: cli.pair,
    save: cli.save,
    stateDir: effectiveStateDir,
    configLoaded: Object.keys(saved).length > 0,
  };
  return resolved;
}

export function parseGatewayArgs(argv) {
  const opts = { pair: false, save: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--allow-writes') opts.allowWrites = true;
    else if (arg === '--read-only') opts.allowWrites = false;
    else if (arg === '--pair') opts.pair = true;
    else if (arg === '--save') opts.save = true;
    else if (arg === '--host') opts.host = argv[++i];
    else if (arg === '--port') opts.port = Number(argv[++i]);
    else if (arg === '--name') opts.nodeName = argv[++i];
    else if (arg === '--state-dir') opts.stateDir = argv[++i];
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const opts = await resolveGatewayOptions(process.argv.slice(2));
    if (opts.save) {
      await saveGatewayConfig(opts, opts.stateDir);
      process.stderr.write(`Saved gateway config to ${gatewayConfigFile(opts.stateDir)}\n`);
    }
    const gw = await startGateway(opts);
    process.stderr.write(
      `Agent Session Gateway listening on ${gw.url} (host=${gw.nodeName}, allowWrites=${opts.allowWrites}, pairedClients=${gw.pairedClients}, config=${opts.configLoaded ? 'loaded' : 'defaults'})\n`,
    );
    if (gw.host === '127.0.0.1' || gw.host === '::1') {
      process.stderr.write('Note: listening on loopback only; for LAN/VPN access run once with --host <IP> --name <NAME> --allow-writes --save\n');
    }
    if (gw.initialPairing) {
      process.stderr.write(`One-time pairing code (valid 5m, single-use): ${gw.initialPairing.code}\n`);
    }
    const shutdown = async () => { await gw.close(); process.exit(0); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (error) {
    process.stderr.write(`Gateway failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
