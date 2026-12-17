import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBridgeServer, defaultSocketPath as bridgeDefaultSocketPath } from '../bridges/dsh-session-bridge/index.mjs';
import { dispatch, normalizeSessionId, defaultSocketPath as clientDefaultSocketPath } from '../skills/dsh-session/scripts/dsh-session.mjs';

function syntheticCtx() {
  const events = [];
  const liveSession = {
    header: { id: 'dsh-hot-1', title: 'Hot Session', cwd: '/tmp/dsh-a', updatedAt: 2000 },
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: 'prev prompt' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'prev reply' }] },
    ],
  };
  const makeAgent = id => ({
    id,
    inbox: { nextTurn: [], nextStep: [] },
    followup(msg) { this.inbox.nextTurn.push(msg); events.push({ op: 'followup', id, msg }); },
    steer(msg) { this.inbox.nextStep.push(msg); events.push({ op: 'steer', id, msg }); },
    cancel(cause, opts) { events.push({ op: 'cancel', id, cause, opts }); },
  });
  const liveAgents = new Map([['dsh-hot-1', makeAgent('dsh-hot-1')]]);
  const persisted = new Map([
    ['dsh-hot-1', { header: liveSession.header, title: 'Hot Session', updatedAt: 2000 }],
    ['dsh-cold-2', { header: { id: 'dsh-cold-2', title: 'Cold Session', cwd: '/tmp/dsh-b', updatedAt: 1000 }, title: 'Cold Session', updatedAt: 1000 }],
    ['dsh-sub-3', { header: { id: 'dsh-sub-3', title: 'Child Subagent', cwd: '/tmp/dsh-a', lineage: { parentSessionId: 'dsh-hot-1' } }, title: 'Child Subagent', updatedAt: 3000 }],
  ]);

  const services = {
    sessions: {
      list: () => [liveSession],
      get: id => (id === 'dsh-hot-1' ? liveSession : undefined),
    },
    sessionPersistence: {
      list: async () => [...persisted.values()],
      stat: async id => persisted.get(id),
    },
    agents: {
      get: id => liveAgents.get(id),
      create: async ({ sessionId, meta, agentOptions }) => {
        const agent = makeAgent(sessionId);
        liveAgents.set(sessionId, agent);
        persisted.set(sessionId, { header: { id: sessionId, title: '', cwd: meta.cwd, updatedAt: Date.now() }, title: '', updatedAt: Date.now() });
        events.push({
          op: 'create',
          id: sessionId,
          cwd: meta.cwd,
          provider: agentOptions?.provider,
          model: agentOptions?.model,
          reasoningEffort: agentOptions?.reasoningEffort,
        });
        return { agent };
      },
      resume: async ({ resumeSessionId }) => {
        if (!persisted.has(resumeSessionId)) throw new Error('missing');
        const agent = makeAgent(resumeSessionId);
        liveAgents.set(resumeSessionId, agent);
        events.push({ op: 'resume', id: resumeSessionId });
        return { agent };
      },
    },
  };
  return {
    events,
    ctx: { get: name => services[name], ...services },
  };
}

test('dsh-session-bridge enforces 0600 socket permissions, write gate, top-level filtering, and end-to-end NDJSON RPC', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\dsh-bridge-test-${process.pid}-${Date.now()}`
    : join(dir, 'bridge.sock');
  const { ctx } = syntheticCtx();
  const readonlyBridge = await startBridgeServer(ctx, { socketPath, allowWrites: false });
  t.after(() => readonlyBridge.close());

  if (process.platform !== 'win32') {
    assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  }
  assert.equal(normalizeSessionId('dsh://dsh-hot-1'), 'dsh-hot-1');

  const ping = await dispatch(['ping', '--socket', socketPath]);
  assert.equal(ping.ok, true);
  assert.equal(ping.allow_writes, false);

  const listed = await dispatch(['list', '--socket', socketPath]);
  assert.equal(listed.total, 2);
  assert.deepEqual(listed.sessions.map(s => [s.session_id, s.live]), [
    ['dsh-hot-1', true],
    ['dsh-cold-2', false],
  ]);

  const inspected = await dispatch(['inspect', 'dsh://dsh-hot-1', '--socket', socketPath]);
  assert.equal(inspected.last_assistant_message, 'prev reply');
  assert.equal(inspected.top_level, true);

  await assert.rejects(
    dispatch(['send', 'dsh://dsh-hot-1', '--message', 'blocked', '--socket', socketPath]),
    { code: 'WRITES_DISABLED' },
  );
  await readonlyBridge.close();

  const { ctx: writeCtx, events } = syntheticCtx();
  const writableBridge = await startBridgeServer(writeCtx, { socketPath, allowWrites: true });
  t.after(() => writableBridge.close());

  const newSpace = join(dir, 'dsh-new-space');
  const created = await dispatch([
    'create', '--cwd', newSpace, '--workspace-mode', 'create_dir', '--init-git',
    '--provider', 'synthetic-provider', '--model', 'synthetic-model', '--reasoning-effort', 'high', '--socket', socketPath,
  ]);
  assert.equal(created.status, 'created');
  assert.match(created.uri, /^dsh:\/\/session-/);
  assert.equal(created.workspace_created, true);
  assert.equal(created.is_git_repo, true);
  assert.equal(created.provider, 'synthetic-provider');
  assert.equal(created.model, 'synthetic-model');
  assert.equal(created.reasoning_effort, 'high');
  assert.equal(events[0].model, 'synthetic-model');
  assert.equal(events[0].provider, 'synthetic-provider');
  assert.equal(events[0].reasoningEffort, 'high');

  const sentCold = await dispatch([
    'send', 'dsh://dsh-cold-2', '--message', 'Wake cold session',
    '--reply-to', 'antigravity://aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    '--socket', socketPath,
  ]);
  assert.equal(sentCold.status, 'accepted');
  assert.equal(sentCold.delivery, 'when_idle');
  assert.equal(events[0].op, 'create');
  assert.equal(events[1].op, 'resume');
  assert.equal(events[2].op, 'followup');
  assert.match(events[2].msg.content[0].text, /antigravity_send_message/);

  const steered = await dispatch([
    'send', 'dsh://dsh-hot-1', '--message', 'Redirect now', '--delivery', 'interrupt', '--socket', socketPath,
  ]);
  assert.equal(steered.status, 'accepted');
  assert.equal(events.at(-1).op, 'steer');

  const stopped = await dispatch(['stop', 'dsh://dsh-hot-1', '--keep-inbox', '--socket', socketPath]);
  assert.equal(stopped.status, 'stop_requested');
  assert.equal(events.at(-1).op, 'cancel');
  assert.equal(events.at(-1).opts.keepInbox, true);

  await assert.rejects(
    dispatch(['send', 'dsh://dsh-sub-3', '--message', 'nope', '--socket', socketPath]),
    { code: 'INVALID_ARGUMENT' },
  );

  assert.equal(bridgeDefaultSocketPath('win32', { USERNAME: 'Alice Smith' }), '\\\\.\\pipe\\dsh-session-bridge-Alice_Smith');
  assert.equal(clientDefaultSocketPath('win32', { USERNAME: 'Alice Smith' }), '\\\\.\\pipe\\dsh-session-bridge-Alice_Smith');
});
