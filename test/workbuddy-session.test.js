import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeSessionId,
  probeDesktop,
  listSessions,
  inspectSession,
  prepareWorkBuddyWorkspace,
  parseCli,
} from '../skills/workbuddy-session/scripts/workbuddy-session.mjs';

function createSyntheticWorkBuddyHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'workbuddy-session-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'workbuddy.db');
  execFileSync('sqlite3', [db, `
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      title TEXT,
      custom_title TEXT,
      status TEXT NOT NULL DEFAULT 'Pending',
      model TEXT,
      mode TEXT,
      transport TEXT NOT NULL DEFAULT 'local',
      project_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_activity_at INTEGER,
      deleted_at INTEGER,
      unread INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO sessions VALUES ('wb-active-1', '/tmp/wb-a', 'Auto title', 'Custom title', 'Idle', 'claude-sonnet', 'agent', 'local', NULL, 100, 200, 300, NULL, 1);
    INSERT INTO sessions VALUES ('wb-deleted-2', '/tmp/wb-a', 'Deleted chat', NULL, 'Idle', 'claude-sonnet', 'agent', 'local', NULL, 100, 250, 400, 450, 0);
  `]);
  return dir;
}

test('normalizes workbuddy deep links and rejects invalid IDs', () => {
  assert.equal(normalizeSessionId('workbuddy://chat/wb-active-1'), 'wb-active-1');
  assert.equal(normalizeSessionId('wb-active-1'), 'wb-active-1');
  assert.throws(() => normalizeSessionId("wb'; DROP TABLE sessions;--"), { code: 'INVALID_ARGUMENT' });
});

test('probes WorkBuddy desktop over loopback HTTP and reports honest capability boundary', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/workbuddy/probe') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, app: 'workbuddy-desktop', version: '5.11.3', platform: 'darwin' }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const result = await probeDesktop({ ports: [server.address().port] });
  assert.equal(result.running, true);
  assert.equal(result.version, '5.11.3');
  assert.equal(result.inbound_send_supported, false);
  assert.equal(result.outbound_mcp_supported, true);
});

test('lists and inspects WorkBuddy sessions using readonly SQLite', async t => {
  const home = createSyntheticWorkBuddyHome(t);
  const listed = await listSessions({ home, limit: 10 });
  assert.equal(listed.total, 1);
  assert.equal(listed.sessions[0].session_id, 'wb-active-1');
  assert.equal(listed.sessions[0].title, 'Custom title');
  assert.equal(listed.sessions[0].uri, 'workbuddy://chat/wb-active-1');

  const all = await listSessions({ home, includeDeleted: true, cwd: '/tmp/wb-a' });
  assert.equal(all.total, 2);

  const inspected = await inspectSession('workbuddy://chat/wb-active-1', { home });
  assert.equal(inspected.unread, true);
  assert.equal(inspected.inbound_send_supported, false);

  await assert.rejects(inspectSession('wb-missing', { home }), { code: 'NOT_FOUND' });
  assert.deepEqual(parseCli(['list', '--limit', '5', '--include-deleted']), {
    command: 'list',
    positional: [],
    opts: { limit: 5, includeDeleted: true },
  });

  const preparedDir = join(home, 'wb-new-space');
  const prepared = await prepareWorkBuddyWorkspace({ cwd: preparedDir, workspaceMode: 'create_dir', initGit: true });
  assert.equal(prepared.status, 'prepared');
  assert.equal(prepared.workspace_created, true);
  assert.equal(prepared.is_git_repo, true);
  assert.equal(prepared.inbound_session_create_supported, false);
  assert.equal(prepared.outbound_mcp_supported, true);
});
