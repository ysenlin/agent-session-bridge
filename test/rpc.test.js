import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localRequest, rpc, SERVICE, CONVERSATION_SERVICE } from '../src/rpc.js';

test('real HTTPS transport checks auth, rejects redirects/schema drift, bounds responses and times out trickling reads', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'session-mcp-test-'));
  const keyPath = join(directory, 'key.pem'); const certPath = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath,
    '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
  let mode = 'ok'; const requests = [];
  const server = https.createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (request, response) => {
    requests.push(request.url);
    request.resume();
    assert.equal(request.headers['x-codeium-csrf-token'], 'synthetic-token');
    assert.equal(request.headers['connect-protocol-version'], '1');
    if (mode === 'auth') { response.writeHead(401); response.end('secret synthetic-token'); }
    else if (mode === 'redirect') { response.writeHead(302, { location: 'https://example.invalid' }); response.end(); }
    else if (mode === 'invalid') { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end('not json'); }
    else if (mode === 'large') { response.writeHead(200); response.end('x'.repeat(500)); }
    else if (mode === 'slow') {
      response.writeHead(200); response.write('x');
      const interval = setInterval(() => response.write('x'), 5);
      response.on('close', () => clearInterval(interval));
    } else { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(directory, { recursive: true, force: true }); });
  const connection = { port: server.address().port, token: 'synthetic-token' };
  const envBefore = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  assert.deepEqual(await rpc(connection, 'GetAllCascadeTrajectories', {}), {});
  assert.deepEqual(await rpc(connection, 'ListConversations', {}), {});
  assert.equal(requests.at(-1), `/${CONVERSATION_SERVICE}/ListConversations`);
  assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, envBefore);
  mode = 'auth';
  await assert.rejects(rpc(connection, 'GetAllCascadeTrajectories', {}), error => {
    assert.equal(error.code, 'AUTH_FAILED'); assert.doesNotMatch(error.message, /synthetic-token/); return true;
  });
  mode = 'redirect';
  const count = requests.length;
  await assert.rejects(rpc(connection, 'GetAllCascadeTrajectories', {}), { code: 'RPC_REJECTED' });
  assert.equal(requests.length, count + 1);
  mode = 'invalid'; await assert.rejects(rpc(connection, 'GetAllCascadeTrajectories', {}), { code: 'SCHEMA_CHANGED' });
  mode = 'large';
  await assert.rejects(localRequest(connection.port, `/${SERVICE}/GetAllCascadeTrajectories`, { token: connection.token, body: {}, maxBytes: 100 }), { code: 'RESPONSE_TOO_LARGE' });
  mode = 'slow'; const started = Date.now();
  await assert.rejects(rpc(connection, 'GetAllCascadeTrajectories', {}, { timeoutMs: 50 }), { code: 'RPC_TIMEOUT' });
  assert.ok(Date.now() - started < 1000);
  await assert.rejects(rpc(connection, 'DeleteCascadeTrajectory', {}), { code: 'INVALID_METHOD' });
  assert.throws(() => localRequest(0, '/'), { code: 'INVALID_ENDPOINT' });
  assert.throws(() => localRequest(80, '/', { protocol: 'ftp' }), { code: 'INVALID_ENDPOINT' });
});

test('supports explicit local HTTP transport when daemon exposes httpPort only', async t => {
  const server = http.createServer((request, response) => {
    request.resume();
    assert.equal(request.headers['x-codeium-csrf-token'], 'synthetic-token');
    assert.equal(request.headers['connect-protocol-version'], '1');
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"ok":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const connection = { port: server.address().port, protocol: 'http', token: 'synthetic-token' };
  assert.deepEqual(await rpc(connection, 'GetAllCascadeTrajectories', {}), { ok: true });
});
