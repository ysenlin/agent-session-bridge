import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, realpath, stat, unlink } from 'node:fs/promises';
import net from 'node:net';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

const ID = /^[a-zA-Z0-9._:-]{1,200}$/;
const MAX_LINE_BYTES = 256 * 1024;
const ALLOWED_METHODS = new Set(['ping', 'list', 'inspect', 'create', 'send', 'stop']);

export class BridgeError extends Error {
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

function assertId(value) {
  if (typeof value !== 'string' || !ID.test(value)) {
    throw new BridgeError('INVALID_ARGUMENT', 'session_id must be a valid DSH session identifier.');
  }
  return value;
}

function optionalText(value, maxLen, fieldName) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLen || /[\x00-\x1f\x7f]/.test(value)) {
    throw new BridgeError('INVALID_ARGUMENT', `${fieldName} must be 1-${maxLen} printable characters.`);
  }
  return value.trim();
}

function isSubagentHeader(header) {
  const lineage = header?.lineage;
  if (!lineage || typeof lineage !== 'object') return false;
  return Boolean(lineage.parentSessionId || lineage.parentId || lineage.ownerKind === 'subagent' || lineage.kind === 'subagent');
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('');
}

function buildUserMessage(text, createUserMessage) {
  const content = [{ type: 'text', text }];
  const source = { kind: 'user' };
  if (typeof createUserMessage === 'function') return createUserMessage({ content, source });
  return { id: randomUUID(), role: 'user', content, source, timestamp: Date.now() };
}

function probeSocketAlive(socketPath, timeoutMs = 250) {
  return new Promise(resolve => {
    const client = net.createConnection({ path: socketPath });
    const done = alive => { client.removeAllListeners(); client.destroy(); resolve(alive); };
    client.once('connect', () => done(true));
    client.once('error', () => done(false));
    client.setTimeout(timeoutMs, () => done(false));
  });
}

async function prepareSocketPath(socketPath) {
  if (process.platform === 'win32') return;
  const dir = dirname(socketPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try { await chmod(dir, 0o700); } catch {}
  let info;
  try { info = await lstat(socketPath); } catch { info = null; }
  if (info) {
    if (await probeSocketAlive(socketPath)) {
      throw new BridgeError('SOCKET_IN_USE', 'Another dsh-session-bridge listener is already active.');
    }
    await unlink(socketPath).catch(() => {});
  }
}

export function createBridgeHandlers(ctx, { allowWrites = false, createUserMessage, installModelSelection } = {}) {
  const getSessions = () => ctx.get?.('sessions') ?? ctx.sessions;
  const getPersistence = () => ctx.get?.('sessionPersistence') ?? ctx.sessionPersistence;
  const getAgents = () => ctx.get?.('agents') ?? ctx.agents;
  const getAgentDefaultModel = () => ctx.get?.('agentDefaultModel') ?? ctx.agentDefaultModel;
  const getAgentPresets = () => ctx.get?.('agentPresets') ?? ctx.agentPresets;

  function makeAgentOptions(overrides = {}) {
    const defaults = getAgentDefaultModel();
    const hasDefaults = Boolean(defaults && typeof defaults.currentSelection === 'function');
    if (!hasDefaults && !overrides.provider && !overrides.model && !overrides.reasoningEffort) return {};
    return {
      get provider() { return overrides.provider ?? (hasDefaults ? defaults.currentSelection()?.provider : undefined); },
      get model() { return overrides.model ?? (hasDefaults ? defaults.currentSelection()?.model : undefined); },
      get reasoningEffort() { return overrides.reasoningEffort ?? (hasDefaults ? defaults.currentSelection()?.reasoningEffort : undefined); },
    };
  }

  async function composeAgent(presetId) {
    const presets = getAgentPresets();
    if (!presets || typeof presets.resolve !== 'function') {
      return {
        setup: typeof installModelSelection === 'function' ? agentCtx => { installModelSelection(agentCtx); } : undefined,
      };
    }
    const resolvedId = (await presets.resolve(presetId))?.id;
    return {
      agentPreset: resolvedId,
      setup: async agentCtx => {
        if (typeof installModelSelection === 'function') installModelSelection(agentCtx);
        if (resolvedId !== undefined && typeof presets.mount === 'function') await presets.mount(agentCtx, resolvedId);
      },
    };
  }

  async function listPersisted(limit) {
    const persistence = getPersistence();
    if (!persistence || typeof persistence.list !== 'function') return [];
    const listed = await persistence.list({ limit });
    if (Array.isArray(listed)) return listed;
    if (Array.isArray(listed?.items)) return listed.items;
    if (Array.isArray(listed?.sessions)) return listed.sessions;
    return [];
  }

  async function resolveLiveOrResumedAgent(sessionId) {
    const agents = getAgents();
    if (!agents) throw new BridgeError('SERVICE_UNAVAILABLE', 'DSH agents service is unavailable.');
    const live = agents.get?.(sessionId);
    if (live) return live;
    if (typeof agents.resume !== 'function') throw new BridgeError('NOT_FOUND', 'Target DSH session is not active and cannot be resumed.');
    const composition = await composeAgent(undefined);
    const handle = await agents.resume({
      resumeSessionId: sessionId,
      agentOptions: makeAgentOptions(),
      ...(composition.setup ? { setup: composition.setup } : {}),
    });
    return handle?.agent ?? agents.get?.(sessionId) ?? handle;
  }

  return {
    async ping() {
      return {
        ok: true,
        bridge: 'dsh-session-bridge',
        version: '0.2.0',
        allow_writes: Boolean(allowWrites),
        services: {
          sessions: Boolean(getSessions()),
          sessionPersistence: Boolean(getPersistence()),
          agents: Boolean(getAgents()),
          agentDefaultModel: Boolean(getAgentDefaultModel()),
        },
      };
    },

    async create(params = {}) {
      if (!allowWrites) throw new BridgeError('WRITES_DISABLED', 'Enable allowWrites: true in dsh-session-bridge config to permit session mutations.');
      const rawCwd = params.cwd;
      if (typeof rawCwd !== 'string' || !isAbsolute(rawCwd)) {
        throw new BridgeError('INVALID_ARGUMENT', 'cwd must be an existing absolute local directory.');
      }
      let resolvedCwd;
      try {
        resolvedCwd = await realpath(rawCwd);
        if (!(await stat(resolvedCwd)).isDirectory()) throw new Error('not dir');
      } catch {
        throw new BridgeError('INVALID_ARGUMENT', 'cwd must be an existing absolute local directory.');
      }
      const agents = getAgents();
      if (!agents || typeof agents.create !== 'function') {
        throw new BridgeError('SERVICE_UNAVAILABLE', 'DSH agents.create service is unavailable.');
      }
      const provider = optionalText(params.provider, 100, 'provider');
      const model = optionalText(params.model, 200, 'model');
      const reasoningEffort = optionalText(params.reasoning_effort, 64, 'reasoning_effort');
      const preset = optionalText(params.preset, 100, 'preset');
      const sessionId = `session-${randomUUID()}`;
      const composition = await composeAgent(preset);
      const agentOptions = makeAgentOptions({ provider, model, reasoningEffort });
      const created = await agents.create({
        sessionId,
        agentOptions,
        meta: {
          cwd: resolvedCwd,
          ...(composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset }),
        },
        ...(composition.setup ? { setup: composition.setup } : {}),
      });
      const id = created?.agent?.id ?? sessionId;
      return {
        status: 'created',
        session_id: id,
        uri: `dsh://${id}`,
        cwd: resolvedCwd,
        ...(provider !== undefined ? { provider } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
        ...(preset !== undefined ? { preset } : {}),
        retry_allowed: false,
      };
    },

    async list(params = {}) {
      const limit = params.limit === undefined ? 50 : params.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new BridgeError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 200.');
      }
      const cwdFilter = typeof params.cwd === 'string' && params.cwd ? params.cwd : null;
      const sessions = getSessions();
      const agents = getAgents();
      const map = new Map();

      const liveList = typeof sessions?.list === 'function' ? sessions.list() : [];
      for (const session of liveList) {
        const header = session?.header;
        if (!header?.id || isSubagentHeader(header)) continue;
        map.set(header.id, {
          session_id: header.id,
          uri: `dsh://${header.id}`,
          title: header.title || '',
          cwd: header.cwd || '',
          live: true,
          active_agent: Boolean(agents?.get?.(header.id)),
          updated_at: header.updatedAt ?? header.createdAt ?? null,
        });
      }

      const persisted = await listPersisted(cwdFilter ? 200 : limit);
      for (const item of persisted) {
        const header = item?.header ?? item;
        const id = header?.id ?? item?.id;
        if (!id || isSubagentHeader(header) || map.has(id)) continue;
        map.set(id, {
          session_id: id,
          uri: `dsh://${id}`,
          title: item?.title || header?.title || '',
          cwd: header?.cwd || item?.cwd || '',
          live: false,
          active_agent: false,
          updated_at: item?.updatedAt ?? header?.updatedAt ?? item?.mtimeMs ?? header?.createdAt ?? null,
        });
      }

      let items = [...map.values()];
      if (cwdFilter) items = items.filter(item => item.cwd === cwdFilter);
      items.sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0) || a.session_id.localeCompare(b.session_id));
      items = items.slice(0, limit);
      return { total: items.length, sessions: items };
    },

    async inspect(params = {}) {
      const sessionId = assertId(params.session_id);
      const sessions = getSessions();
      const persistence = getPersistence();
      const agents = getAgents();
      const liveSession = sessions?.get?.(sessionId);
      let stat = null;
      if (!liveSession && typeof persistence?.stat === 'function') {
        try { stat = await persistence.stat(sessionId); } catch { stat = null; }
      }
      const header = liveSession?.header ?? stat?.header;
      if (!header) throw new BridgeError('NOT_FOUND', 'DSH session was not found.');
      const topLevel = !isSubagentHeader(header);
      const liveAgent = agents?.get?.(sessionId);
      let lastUserMessage = '';
      let lastAssistantMessage = '';
      if (liveSession && typeof liveSession.deriveMessages === 'function') {
        const messages = liveSession.deriveMessages();
        const lastUser = messages.findLast(m => m?.role === 'user');
        const lastAssistant = messages.findLast(m => m?.role === 'assistant');
        lastUserMessage = extractText(lastUser?.content);
        lastAssistantMessage = extractText(lastAssistant?.content);
      }
      return {
        session_id: sessionId,
        uri: `dsh://${sessionId}`,
        title: stat?.title || header.title || '',
        cwd: header.cwd || '',
        top_level: topLevel,
        live: Boolean(liveSession),
        active_agent: Boolean(liveAgent),
        pending_next_turn: liveAgent?.inbox?.nextTurn?.length ?? 0,
        pending_next_step: liveAgent?.inbox?.nextStep?.length ?? 0,
        last_user_message: lastUserMessage,
        last_assistant_message: lastAssistantMessage,
      };
    },

    async send(params = {}) {
      if (!allowWrites) throw new BridgeError('WRITES_DISABLED', 'Enable allowWrites: true in dsh-session-bridge config to permit session mutations.');
      const sessionId = assertId(params.session_id);
      const text = params.message;
      if (typeof text !== 'string' || text.trim().length === 0 || text.length > 100000 || text.includes('\0')) {
        throw new BridgeError('INVALID_ARGUMENT', 'message must contain 1 to 100000 non-empty characters without NUL.');
      }
      const delivery = params.delivery ?? 'when_idle';
      if (!['when_idle', 'interrupt'].includes(delivery)) {
        throw new BridgeError('INVALID_ARGUMENT', 'delivery must be when_idle or interrupt.');
      }
      const info = await this.inspect({ session_id: sessionId });
      if (!info.top_level) throw new BridgeError('INVALID_ARGUMENT', 'Send only to top-level DSH sessions, not subagent sessions.');
      const agent = await resolveLiveOrResumedAgent(sessionId);
      if (!agent) throw new BridgeError('NOT_FOUND', 'Unable to attach target DSH agent.');
      const msg = buildUserMessage(text, createUserMessage);
      if (delivery === 'interrupt') {
        if (typeof agent.steer !== 'function') throw new BridgeError('UNSUPPORTED', 'Target DSH agent does not expose steer().');
        agent.steer(msg);
      } else {
        if (typeof agent.followup !== 'function') throw new BridgeError('UNSUPPORTED', 'Target DSH agent does not expose followup().');
        agent.followup(msg);
      }
      return {
        status: 'accepted',
        session_id: sessionId,
        uri: `dsh://${sessionId}`,
        delivery,
        message_id: msg.id ?? null,
        retry_allowed: false,
      };
    },

    async stop(params = {}) {
      if (!allowWrites) throw new BridgeError('WRITES_DISABLED', 'Enable allowWrites: true in dsh-session-bridge config to permit session mutations.');
      const sessionId = assertId(params.session_id);
      const info = await this.inspect({ session_id: sessionId });
      if (!info.top_level) throw new BridgeError('INVALID_ARGUMENT', 'Stop only top-level DSH sessions, not subagent sessions.');
      const agent = getAgents()?.get?.(sessionId);
      if (!agent) return { status: 'idle', session_id: sessionId, uri: `dsh://${sessionId}`, retry_allowed: false };
      if (typeof agent.cancel !== 'function') throw new BridgeError('UNSUPPORTED', 'Target DSH agent does not expose cancel().');
      agent.cancel({ kind: 'user' }, { keepInbox: Boolean(params.keep_inbox) });
      return { status: 'stop_requested', session_id: sessionId, uri: `dsh://${sessionId}`, retry_allowed: false };
    },
  };
}

export async function startBridgeServer(ctx, options = {}) {
  const socketPath = options.socketPath || defaultSocketPath();
  await prepareSocketPath(socketPath);
  const handlers = createBridgeHandlers(ctx, options);

  const server = net.createServer(socket => {
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
        socket.end(JSON.stringify({ id: null, error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request line exceeded size limit.' } }) + '\n');
        socket.destroy();
        return;
      }
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        handleLine(line, handlers).then(reply => {
          if (!socket.destroyed) socket.write(JSON.stringify(reply) + '\n');
        });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  if (process.platform !== 'win32') await chmod(socketPath, 0o600);

  return {
    socketPath,
    async close() {
      await new Promise(resolve => server.close(() => resolve()));
      if (process.platform !== 'win32') await unlink(socketPath).catch(() => {});
    },
  };
}

async function handleLine(line, handlers) {
  let req;
  try { req = JSON.parse(line); }
  catch { return { id: null, error: { code: 'BAD_REQUEST', message: 'Invalid JSON request.' } }; }
  const id = req?.id ?? null;
  if (!req || typeof req !== 'object' || typeof req.method !== 'string' || !ALLOWED_METHODS.has(req.method)) {
    return { id, error: { code: 'INVALID_METHOD', message: 'Unknown bridge method.' } };
  }
  try {
    const result = await handlers[req.method](req.params ?? {});
    return { id, result };
  } catch (error) {
    const safe = error instanceof BridgeError
      ? { code: error.code, message: error.message }
      : { code: 'INTERNAL_ERROR', message: 'Bridge operation failed.' };
    return { id, error: safe };
  }
}

export const name = 'dsh-session-bridge';
export const inject = ['agents', 'sessions', 'sessionPersistence'];

export function apply(ctx, config = {}) {
  let active = null;
  let disposed = false;
  const starting = (async () => {
    let createUserMessage;
    let installModelSelection;
    try {
      const llm = await import('@deepseek-ai/dsh-llm');
      createUserMessage = llm.createUserMessage;
    } catch { createUserMessage = undefined; }
    try {
      const dshAgent = await import('@deepseek-ai/dsh-agent');
      installModelSelection = dshAgent.installModelSelection;
    } catch { installModelSelection = undefined; }
    if (disposed) return;
    const server = await startBridgeServer(ctx, {
      socketPath: config.socketPath || defaultSocketPath(),
      allowWrites: Boolean(config.allowWrites),
      createUserMessage,
      installModelSelection,
    });
    if (disposed) {
      await server.close();
      return;
    }
    active = server;
  })();
  starting.catch(error => {
    ctx.logger?.('dsh-session-bridge')?.warn?.(`failed to start bridge: ${error instanceof Error ? error.message : String(error)}`);
  });
  ctx.on('dispose', async () => {
    disposed = true;
    await starting.catch(() => {});
    if (active) {
      const target = active;
      active = null;
      await target.close();
    }
  });
}

export default { name, inject, apply };
