import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NonceWindow, PairingManager, signRequest, verifySignedRequest } from '../src/gateway-auth.js';
import { gatewayConfigFile, resolveGatewayOptions, saveGatewayConfig, startGateway } from '../src/gateway.js';
import { dispatch, parseAgentUri } from '../skills/remote-session/scripts/remote-session.mjs';
import { SessionError } from '../src/rpc.js';

function syntheticDrivers({ allowWrites = true } = {}) {
  const sent = [];
  return {
    sent,
    drivers: {
      antigravity: {
        list: async () => ({ desktop_version: '2.36.0', total: 1, sessions: [{ session_id: 'agy-1', title: 'Remote Agy' }] }),
        inspect: async ({ session_id }) => ({ session_id, title: 'Remote Agy', top_level: true }),
        projects: async () => ({ scope: 'all_local_projects', projects: [{ project_id: 'proj-1', name: 'Remote Project', archived: false, workspace_uris: ['file:///tmp/proj-1'] }] }),
        create_project: async params => {
          if (!allowWrites) throw new SessionError('WRITES_DISABLED', 'Writes disabled.');
          return { status: 'created', project_id: 'proj-new-1', name: params.name, workspace_path: params.workspace_path, workspace_mode: params.workspace_mode ?? 'existing' };
        },
        models: async () => ({ desktop_version: '2.36.0', default_model_id: 'synthetic-default', total: 1, models: [{ model_id: 'synthetic-default', label: 'Default', is_default: true }] }),
        create: async ({ title }) => {
          if (!allowWrites) throw new SessionError('WRITES_DISABLED', 'Writes disabled.');
          return { status: 'created', session_id: 'agy-new-1', title };
        },
        send: async params => {
          if (!allowWrites) throw new SessionError('WRITES_DISABLED', 'Writes disabled.');
          sent.push(params);
          return { status: 'accepted', session_id: params.session_id, model: params.model ?? 'synthetic-default', delivery: params.delivery ?? 'when_idle' };
        },
        reply: async params => ({ status: 'completed', session_id: params.session_id, from_step: params.from_step, responses: [{ text: 'done', complete: true }] }),
        stop: async ({ session_id }) => {
          if (!allowWrites) throw new SessionError('WRITES_DISABLED', 'Writes disabled.');
          return { status: 'stop_requested', session_id };
        },
      },
      codex: {
        list: async () => ({ total: 1, threads: [{ thread_id: '11111111-1111-4111-8111-111111111111', title: 'Remote Codex' }] }),
      },
    },
  };
}

function rawHttpPost(baseUrl, path, body, headers = {}) {
  const url = new URL(path, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: Number(url.port),
      path: url.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers },
    }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('mode B pairing code is single-use, expires after TTL, and locks after 5 failed attempts', () => {
  let clock = 1_700_000_000_000;
  const mgr = new PairingManager({ ttlMs: 300_000, maxAttempts: 5, now: () => clock });
  const first = mgr.issue();
  assert.match(first.code, /^\d{6}$/);
  assert.equal(mgr.isActive(), true);

  // 4 wrong attempts fail, 5th locks and consumes active session
  for (let i = 0; i < 4; i++) {
    assert.throws(() => mgr.exchange('000000' === first.code ? '999999' : '000000'), { code: 'INVALID_PAIRING_CODE' });
  }
  assert.throws(() => mgr.exchange('000000' === first.code ? '999999' : '000000'), { code: 'PAIRING_LOCKED' });
  assert.equal(mgr.isActive(), false);

  // Expiry check
  const second = mgr.issue();
  clock += 300_001;
  assert.throws(() => mgr.exchange(second.code), { code: 'PAIRING_EXPIRED' });

  // Successful single-use exchange
  const third = mgr.issue();
  const issued = mgr.exchange(third.code, 'mac-pro');
  assert.match(issued.peer_id, /^peer-[0-9a-f]{16}$/);
  assert.match(issued.secret, /^[0-9a-f]{64}$/);
  assert.throws(() => mgr.exchange(third.code), { code: 'PAIRING_INACTIVE' });
});

test('HMAC-SHA256 verification rejects tampered bodies, stale timestamps, and replayed nonces', () => {
  let clock = 1_700_000_000_000;
  const peer = { peer_id: 'peer-0123456789abcdef', secret: 'a'.repeat(64) };
  const nonces = new NonceWindow({ windowMs: 60_000, now: () => clock });
  const body = JSON.stringify({ runtime: 'antigravity', method: 'list', params: {} });
  const headers = signRequest({ peerId: peer.peer_id, secret: peer.secret, method: 'POST', path: '/rpc', body, now: clock, nonce: 'b'.repeat(32) });

  assert.equal(verifySignedRequest({ headers, method: 'POST', path: '/rpc', body, lookupPeer: id => (id === peer.peer_id ? peer : null), nonces, now: () => clock }), peer);
  // Replay with same nonce must fail
  assert.throws(() => verifySignedRequest({ headers, method: 'POST', path: '/rpc', body, lookupPeer: () => peer, nonces, now: () => clock }), { code: 'REPLAY_DETECTED' });
  // Tampered body must fail
  const h2 = signRequest({ peerId: peer.peer_id, secret: peer.secret, method: 'POST', path: '/rpc', body, now: clock, nonce: 'c'.repeat(32) });
  assert.throws(() => verifySignedRequest({ headers: h2, method: 'POST', path: '/rpc', body: body + ' ', lookupPeer: () => peer, nonces, now: () => clock }), { code: 'AUTH_FAILED' });
  // Expired timestamp must fail
  clock += 61_000;
  const h3 = signRequest({ peerId: peer.peer_id, secret: peer.secret, method: 'POST', path: '/rpc', body, now: clock - 61_000, nonce: 'd'.repeat(32) });
  assert.throws(() => verifySignedRequest({ headers: h3, method: 'POST', path: '/rpc', body, lookupPeer: () => peer, nonces, now: () => clock }), { code: 'AUTH_EXPIRED' });
});

test('end-to-end gateway pairing, 0600 persistence, HMAC RPC routing, replay protection, and write gate', async t => {
  const winState = mkdtempSync(join(tmpdir(), 'gw-win-state-'));
  const macState = mkdtempSync(join(tmpdir(), 'gw-mac-state-'));
  t.after(() => { rmSync(winState, { recursive: true, force: true }); rmSync(macState, { recursive: true, force: true }); });

  const { drivers, sent } = syntheticDrivers({ allowWrites: true });
  const winGw = await startGateway({ host: '127.0.0.1', port: 0, nodeName: 'win-dev', allowWrites: true, stateDir: winState, pair: true, drivers });
  t.after(() => winGw.close());

  // Pair from mac client using 6-digit code
  const paired = await dispatch(['pair', 'win-dev', winGw.url, '--code', winGw.initialPairing.code, '--label', 'mac-pro', '--state-dir', macState]);
  assert.equal(paired.status, 'paired');
  assert.equal(paired.alias, 'win-dev');
  assert.equal('secret' in paired, false);
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(winState, 'paired-clients.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(macState, 'peers.json')).mode & 0o777, 0o600);
  }

  // Reusing the same 6-digit code fails
  await assert.rejects(dispatch(['pair', 'win-dev-2', winGw.url, '--code', winGw.initialPairing.code, '--state-dir', macState]), { code: 'PAIRING_INACTIVE' });

  // Health & peers
  const peers = await dispatch(['peers', '--state-dir', macState]);
  assert.equal(peers.total, 1);
  assert.equal('secret' in peers.peers[0], false);
  const health = await dispatch(['health', 'win-dev', '--state-dir', macState]);
  assert.equal(health.ok, true);
  assert.equal(health.pairing_active, false);

  // List & inspect & send with cross-machine reply_to
  const listed = await dispatch(['list', 'win-dev', 'antigravity', '--state-dir', macState]);
  assert.equal(listed.sessions[0].federated_uri, 'agent://win-dev/antigravity/agy-1');

  const codexListed = await dispatch(['list', 'win-dev', 'codex', '--state-dir', macState]);
  assert.equal(codexListed.threads[0].federated_uri, 'agent://win-dev/codex/11111111-1111-4111-8111-111111111111');

  const inspected = await dispatch(['inspect', 'agent://win-dev/antigravity/agy-1', '--state-dir', macState]);
  assert.equal(inspected.session_id, 'agy-1');

  const projects = await dispatch(['projects', 'win-dev', 'antigravity', '--state-dir', macState]);
  assert.equal(projects.scope, 'all_local_projects');
  assert.equal(projects.projects[0].project_id, 'proj-1');

  const createdProj = await dispatch([
    'create-project', 'win-dev', 'antigravity',
    '--name', 'New Remote Space',
    '--cwd', '/tmp/remote-space',
    '--workspace-mode', 'create_dir',
    '--state-dir', macState,
  ]);
  assert.equal(createdProj.status, 'created');
  assert.equal(createdProj.project_id, 'proj-new-1');
  assert.equal(createdProj.workspace_mode, 'create_dir');

  const models = await dispatch(['models', 'win-dev', 'antigravity', '--state-dir', macState]);
  assert.equal(models.default_model_id, 'synthetic-default');
  assert.equal(models.total, 1);

  const sentRes = await dispatch([
    'send', 'agent://win-dev/antigravity/agy-1',
    '--message', 'Cross-machine ping',
    '--model', 'synthetic-pro',
    '--no-allow-tools',
    '--reply-to', 'agent://mac-pro/antigravity/mac-1',
    '--state-dir', macState,
  ]);
  assert.equal(sentRes.status, 'accepted');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].reply_to, 'agent://mac-pro/antigravity/mac-1');
  assert.equal(sent[0].model, 'synthetic-pro');
  assert.equal(sent[0].allow_tools, false);

  const replied = await dispatch([
    'reply', 'agent://win-dev/antigravity/agy-1',
    '--from-step', '2',
    '--message-sha256', 'a'.repeat(64),
    '--state-dir', macState,
  ]);
  assert.equal(replied.status, 'completed');
  assert.equal(replied.responses[0].text, 'done');

  // Unauthenticated direct POST to /rpc fails closed
  const unauth = await rawHttpPost(winGw.url, '/rpc', JSON.stringify({ runtime: 'antigravity', method: 'list' }));
  assert.equal(unauth.status, 401);
  assert.equal(unauth.json.error.code, 'AUTH_REQUIRED');

  // Verify replay of an intercepted signed request is rejected over HTTP
  const storedPeers = JSON.parse(readFileSync(join(macState, 'peers.json'), 'utf8'));
  const rawBody = JSON.stringify({ runtime: 'antigravity', method: 'list', params: {} });
  const signedHeaders = signRequest({ peerId: storedPeers['win-dev'].peer_id, secret: storedPeers['win-dev'].secret, method: 'POST', path: '/rpc', body: rawBody });
  const firstCall = await rawHttpPost(winGw.url, '/rpc', rawBody, signedHeaders);
  assert.equal(firstCall.status, 200);
  const replayCall = await rawHttpPost(winGw.url, '/rpc', rawBody, signedHeaders);
  assert.equal(replayCall.status, 401);
  assert.equal(replayCall.json.error.code, 'REPLAY_DETECTED');

  assert.deepEqual(parseAgentUri('agent://win-dev/antigravity/agy-1'), { host: 'win-dev', runtime: 'antigravity', session_id: 'agy-1' });

  // Non-blocking status check works both when online and after peer goes offline, and when unpaired
  const onlineStatus = await dispatch(['status', '--state-dir', macState]);
  assert.equal(onlineStatus.optional_overlay, true);
  assert.equal(onlineStatus.local_agents_unaffected, true);
  assert.equal(onlineStatus.online_peers, 1);

  await winGw.close();
  const offlineStatus = await dispatch(['status', '--state-dir', macState]);
  assert.equal(offlineStatus.paired_peers, 1);
  assert.equal(offlineStatus.online_peers, 0);
  assert.equal(offlineStatus.peers[0].state, 'offline');
  assert.equal(offlineStatus.peers[0].reason, 'CONNECTION_REFUSED');
  assert.equal(offlineStatus.local_agents_unaffected, true);

  const emptyState = mkdtempSync(join(tmpdir(), 'gw-empty-state-'));
  t.after(() => rmSync(emptyState, { recursive: true, force: true }));
  const unpairedStatus = await dispatch(['status', '--state-dir', emptyState]);
  assert.equal(unpairedStatus.paired_peers, 0);
  assert.equal(unpairedStatus.online_peers, 0);
});

test('gateway persists and reloads config.json defaults with CLI overrides', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gw-cfg-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  // Without config.json, keeps safe loopback read-only defaults
  const defaults = await resolveGatewayOptions([], { stateDir });
  assert.equal(defaults.host, '127.0.0.1');
  assert.equal(defaults.port, 19400);
  assert.equal(defaults.allowWrites, false);
  assert.equal(defaults.configLoaded, false);

  await saveGatewayConfig({ host: '192.168.1.144', port: 19401, nodeName: 'mac-pro', allowWrites: true }, stateDir);
  if (process.platform !== 'win32') {
    assert.equal(statSync(gatewayConfigFile(stateDir)).mode & 0o777, 0o600);
  }

  const loaded = await resolveGatewayOptions([], { stateDir });
  assert.equal(loaded.host, '192.168.1.144');
  assert.equal(loaded.port, 19401);
  assert.equal(loaded.nodeName, 'mac-pro');
  assert.equal(loaded.allowWrites, true);
  assert.equal(loaded.configLoaded, true);

  // Explicit CLI flags override saved config
  const overridden = await resolveGatewayOptions(['--read-only', '--port', '19500'], { stateDir });
  assert.equal(overridden.host, '192.168.1.144');
  assert.equal(overridden.port, 19500);
  assert.equal(overridden.allowWrites, false);
});
