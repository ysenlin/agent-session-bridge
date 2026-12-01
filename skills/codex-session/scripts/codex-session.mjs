#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

async function runCommand(program, args, timeout = 15000) {
  try {
    return await execute(program, args, { timeout, maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    if (error?.code === 'ENOENT') throw new CodexSessionError('DEPENDENCY_MISSING', `Required binary "${program}" was not found in PATH.`);
    const detail = (error?.stderr || error?.stdout || '').toString().trim().slice(0, 300);
    throw new CodexSessionError('COMMAND_FAILED', detail || `Command "${program}" failed.`);
  }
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
  const { stdout = '', stderr = '' } = await run('codex', args, 15000);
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

export async function resumeThread(input, {
  message, replyTo, timeoutMs = 120000, codexHome = defaultCodexHome(), run = runCommand, exists = existsSync,
} = {}) {
  const threadId = normalizeThreadId(input);
  if (typeof message !== 'string' || message.trim().length === 0 || message.length > 100000 || message.includes('\0')) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'message must contain 1 to 100000 non-empty characters without NUL.');
  }
  const target = await inspectThread(threadId, { codexHome, run, exists });
  if (!target.top_level || target.archived) {
    throw new CodexSessionError('INVALID_ARGUMENT', 'Resume only an active top-level Codex thread.');
  }
  const fullMessage = `${message}${formatCallbackHint(replyTo)}`;
  const { stdout = '' } = await run('codex', ['exec', 'resume', threadId, fullMessage], timeoutMs);
  return {
    status: 'completed',
    thread_id: threadId,
    uri: `codex://threads/${threadId}`,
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
    else if (arg === '--limit') opts.limit = Number(rest[++i]);
    else if (arg === '--cwd') opts.cwd = rest[++i];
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
  else if (command === 'send') result = await queueMessage(positional[0], opts);
  else if (command === 'resume') result = await resumeThread(positional[0], opts);
  else throw new CodexSessionError('INVALID_ARGUMENT', 'Usage: codex-session.mjs <list|inspect|send|resume> ...');
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const safe = error instanceof CodexSessionError
      ? { code: error.code, message: error.message }
      : { code: 'INTERNAL_ERROR', message: 'Codex session operation failed.' };
    console.error(JSON.stringify(safe));
    process.exitCode = 1;
  });
}
