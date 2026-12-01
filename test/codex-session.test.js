import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeThreadId,
  formatCallbackHint,
  listThreads,
  inspectThread,
  queueMessage,
  resumeThread,
  parseCli,
} from '../skills/codex-session/scripts/codex-session.mjs';

const ACTIVE_ID = '11111111-1111-4111-8111-111111111111';
const ARCHIVED_ID = '22222222-2222-4222-8222-222222222222';
const CHILD_ID = '33333333-3333-4333-8333-333333333333';

function createSyntheticCodexHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-session-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateDb = join(dir, 'state_5.sqlite');
  const queueDb = join(dir, 'queue_1.sqlite');
  execFileSync('sqlite3', [stateDb, `
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      name TEXT,
      cwd TEXT NOT NULL,
      source TEXT NOT NULL,
      model TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      preview TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      updated_at_ms INTEGER,
      recency_at_ms INTEGER NOT NULL DEFAULT 0,
      attached_thread_parent_id TEXT
    );
    INSERT INTO threads VALUES ('${ACTIVE_ID}', 'Synthetic active', NULL, '/tmp/proj-a', 'vscode', 'gpt-test', 0, 'hello', 1700000002, 1700000002000, 1700000002000, NULL);
    INSERT INTO threads VALUES ('${ARCHIVED_ID}', 'Synthetic archived', NULL, '/tmp/proj-a', 'cli', 'gpt-test', 1, 'old', 1700000003, 1700000003000, 1700000003000, NULL);
    INSERT INTO threads VALUES ('${CHILD_ID}', 'Synthetic child', NULL, '/tmp/proj-a', 'vscode', 'gpt-test', 0, 'sub', 1700000004, 1700000004000, 1700000004000, '${ACTIVE_ID}');
  `]);
  execFileSync('sqlite3', [queueDb, `
    CREATE TABLE queued_items (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      queue_order INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    INSERT INTO queued_items VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '${ACTIVE_ID}', '{}', 1, 1, 1);
  `]);
  return dir;
}

test('normalizes codex thread URIs and rejects malformed IDs or callback URIs', () => {
  assert.equal(normalizeThreadId(`codex://threads/${ACTIVE_ID.toUpperCase()}`), ACTIVE_ID);
  assert.equal(normalizeThreadId(`codex://${ACTIVE_ID}`), ACTIVE_ID);
  assert.equal(normalizeThreadId(ACTIVE_ID), ACTIVE_ID);
  for (const bad of ['', 'not-a-uuid', `codex://threads/${ACTIVE_ID}'; DROP TABLE threads;--`]) {
    assert.throws(() => normalizeThreadId(bad), { code: 'INVALID_ARGUMENT' });
  }
  assert.match(formatCallbackHint('antigravity://aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), /antigravity_send_message/);
  assert.throws(() => formatCallbackHint('javascript:alert(1)'), { code: 'INVALID_ARGUMENT' });
});

test('lists and inspects synthetic Codex top-level threads using readonly SQLite', async t => {
  const codexHome = createSyntheticCodexHome(t);
  const listed = await listThreads({ codexHome, limit: 10 });
  assert.equal(listed.total, 1);
  assert.equal(listed.threads[0].thread_id, ACTIVE_ID);
  assert.equal(listed.threads[0].uri, `codex://threads/${ACTIVE_ID}`);

  const withArchived = await listThreads({ codexHome, includeArchived: true, cwd: '/tmp/proj-a' });
  assert.equal(withArchived.total, 2);

  const inspected = await inspectThread(`codex://threads/${ACTIVE_ID}`, { codexHome });
  assert.equal(inspected.top_level, true);
  assert.equal(inspected.archived, false);
  assert.equal(inspected.queued_messages, 1);

  await assert.rejects(inspectThread('99999999-9999-4999-8999-999999999999', { codexHome }), { code: 'NOT_FOUND' });
});

test('queues messages with callback hints and refuses archived or child threads', async t => {
  const codexHome = createSyntheticCodexHome(t);
  const calls = [];
  const run = async (program, args) => {
    calls.push({ program, args });
    if (program === 'sqlite3') {
      const stdout = execFileSync(program, args, { encoding: 'utf8' });
      return { stdout, stderr: '' };
    }
    if (program === 'codex' && args[0] === 'queue') {
      return {
        stdout: `Queued message 44444444-4444-4444-8444-444444444444 for thread ${ACTIVE_ID}.\n`,
        stderr: `Warning: message was queued, but could not resume thread ${ACTIVE_ID}: start a local daemon or specify a server with --remote\n`,
      };
    }
    if (program === 'codex' && args[0] === 'exec') {
      return { stdout: 'synthetic resume output\n', stderr: '' };
    }
    throw new Error(`Unexpected binary ${program}`);
  };

  const sent = await queueMessage(`codex://threads/${ACTIVE_ID}`, {
    message: 'Run synthetic check',
    replyTo: 'antigravity://aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    codexHome,
    run,
  });
  assert.equal(sent.status, 'queued');
  assert.equal(sent.queued_message_id, '44444444-4444-4444-8444-444444444444');
  assert.equal(sent.daemon_resumed, false);
  assert.equal(sent.retry_allowed, false);
  const codexCall = calls.find(c => c.program === 'codex');
  assert.equal(codexCall.args[0], 'queue');
  assert.match(codexCall.args[4], /antigravity_send_message/);

  const resumed = await resumeThread(ACTIVE_ID, { message: 'Sync ping', codexHome, run });
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.output, 'synthetic resume output');

  await assert.rejects(queueMessage(ARCHIVED_ID, { message: 'No', codexHome, run }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(queueMessage(CHILD_ID, { message: 'No', codexHome, run }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(parseCli(['list', '--limit', '5', '--include-archived']), {
    command: 'list',
    positional: [],
    opts: { limit: 5, includeArchived: true },
  });
});
