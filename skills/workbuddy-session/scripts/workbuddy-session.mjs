#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { prepareWorkspace } from '../../../src/workspace.js';
import { SessionError } from '../../../src/rpc.js';

const execute = promisify(execFile);
const ID = /^[a-zA-Z0-9_-]{1,200}$/;
const PROBE_PORTS = [18488, 18489, 18490];

export class WorkBuddySessionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function normalizeSessionId(input) {
  if (typeof input !== 'string') throw new WorkBuddySessionError('INVALID_ARGUMENT', 'session_id must be a WorkBuddy session ID or workbuddy://chat/<id>.');
  const trimmed = input.trim();
  const match = trimmed.match(/^workbuddy:\/\/chat\/([^?#]+)$/i);
  const raw = match ? decodeURIComponent(match[1]) : trimmed;
  if (!ID.test(raw)) throw new WorkBuddySessionError('INVALID_ARGUMENT', 'session_id contains invalid characters.');
  return raw;
}

export function defaultWorkBuddyHome() {
  return process.env.WORKBUDDY_CONFIG_DIR?.trim() || join(homedir(), '.workbuddy');
}

async function runCommand(program, args, timeout = 5000) {
  try {
    return await execute(program, args, { timeout, maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    if (error?.code === 'ENOENT') throw new WorkBuddySessionError('DEPENDENCY_MISSING', `Required binary "${program}" was not found.`);
    throw new WorkBuddySessionError('COMMAND_FAILED', `Command "${program}" failed.`);
  }
}

async function querySqlite(dbPath, sql, { run = runCommand, exists = existsSync } = {}) {
  if (!exists(dbPath)) throw new WorkBuddySessionError('STATE_NOT_FOUND', 'WorkBuddy local database was not found.');
  const { stdout } = await run('sqlite3', ['-readonly', '-json', dbPath, sql], 5000);
  const text = stdout.trim();
  if (!text) return [];
  let rows;
  try { rows = JSON.parse(text); }
  catch { throw new WorkBuddySessionError('SCHEMA_CHANGED', 'Unexpected SQLite JSON output.'); }
  if (!Array.isArray(rows)) throw new WorkBuddySessionError('SCHEMA_CHANGED', 'Unexpected SQLite JSON output.');
  return rows;
}

function httpGetJson(port, path, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET', timeout: timeoutMs }, res => {
      let body = '';
      res.on('data', chunk => { if (body.length < 16384) body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new WorkBuddySessionError('PROBE_FAILED', `Probe HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(body)); }
        catch { reject(new WorkBuddySessionError('SCHEMA_CHANGED', 'Invalid probe JSON.')); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new WorkBuddySessionError('PROBE_TIMEOUT', 'Probe timed out.')); });
    req.on('error', () => reject(new WorkBuddySessionError('PROBE_UNAVAILABLE', 'WorkBuddy local probe is unavailable.')));
    req.end();
  });
}

export async function probeDesktop({ ports = PROBE_PORTS, request = httpGetJson } = {}) {
  for (const port of ports) {
    try {
      const data = await request(port, '/workbuddy/probe', 1500);
      if (data && data.ok === true && typeof data.app === 'string') {
        return {
          running: true,
          port,
          app: data.app,
          version: typeof data.version === 'string' ? data.version : null,
          platform: typeof data.platform === 'string' ? data.platform : null,
          inbound_send_supported: false,
          outbound_mcp_supported: true,
        };
      }
    } catch { continue; }
  }
  return {
    running: false,
    port: null,
    app: 'workbuddy-desktop',
    version: null,
    platform: null,
    inbound_send_supported: false,
    outbound_mcp_supported: true,
  };
}

export async function listSessions({
  limit = 20, includeDeleted = false, cwd, home = defaultWorkBuddyHome(), run = runCommand, exists = existsSync,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new WorkBuddySessionError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 200.');
  }
  const dbPath = join(home, 'workbuddy.db');
  const fetchLimit = cwd ? 200 : limit;
  const whereClause = includeDeleted ? '' : 'WHERE deleted_at IS NULL OR deleted_at = -1';
  const sql = `SELECT id, cwd, title, custom_title, status, model, transport, created_at, updated_at, last_activity_at, deleted_at
FROM sessions
${whereClause}
ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC, id DESC
LIMIT ${fetchLimit};`;
  const rows = await querySqlite(dbPath, sql, { run, exists });
  const filtered = cwd ? rows.filter(row => row.cwd === cwd) : rows;
  const sessions = filtered.slice(0, limit).map(row => ({
    session_id: row.id,
    uri: `workbuddy://chat/${encodeURIComponent(row.id)}`,
    title: row.custom_title || row.title || '',
    cwd: row.cwd || '',
    status: row.status || 'Unknown',
    model: row.model || null,
    transport: row.transport || 'local',
    deleted: row.deleted_at !== null && row.deleted_at !== -1,
    updated_at: row.last_activity_at ?? row.updated_at ?? row.created_at ?? null,
  }));
  return { total: sessions.length, sessions };
}

export async function inspectSession(input, { home = defaultWorkBuddyHome(), run = runCommand, exists = existsSync } = {}) {
  const sessionId = normalizeSessionId(input);
  const dbPath = join(home, 'workbuddy.db');
  const rows = await querySqlite(dbPath, `SELECT id, cwd, title, custom_title, status, model, transport, mode, project_id, created_at, updated_at, last_activity_at, deleted_at, unread
FROM sessions WHERE id = '${sessionId}' LIMIT 1;`, { run, exists });
  if (rows.length === 0) throw new WorkBuddySessionError('NOT_FOUND', 'WorkBuddy session was not found.');
  const row = rows[0];
  return {
    session_id: row.id,
    uri: `workbuddy://chat/${encodeURIComponent(row.id)}`,
    title: row.custom_title || row.title || '',
    cwd: row.cwd || '',
    status: row.status || 'Unknown',
    model: row.model || null,
    mode: row.mode || null,
    transport: row.transport || 'local',
    project_id: row.project_id || null,
    unread: Boolean(row.unread),
    deleted: row.deleted_at !== null && row.deleted_at !== -1,
    updated_at: row.last_activity_at ?? row.updated_at ?? row.created_at ?? null,
    inbound_send_supported: false,
  };
}

export async function prepareWorkBuddyWorkspace({
  cwd, workspaceMode = 'existing', gitRepo, branch, initGit = false,
} = {}, { workspacePrep = prepareWorkspace } = {}) {
  try {
    const workspace = await workspacePrep({
      workspace_path: cwd,
      workspace_mode: workspaceMode,
      git_repo_path: gitRepo,
      branch,
      init_git: Boolean(initGit),
    });
    return {
      status: 'prepared',
      ...workspace,
      inbound_session_create_supported: false,
      outbound_mcp_supported: true,
      next_step: 'Open workspace_path in WorkBuddy desktop or delegate session creation from WorkBuddy via outbound MCP.',
    };
  } catch (error) {
    if (error instanceof SessionError) throw new WorkBuddySessionError(error.code, error.message);
    throw error;
  }
}

export function parseCli(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--include-deleted') opts.includeDeleted = true;
    else if (arg === '--init-git') opts.initGit = true;
    else if (arg === '--limit') opts.limit = Number(rest[++i]);
    else if (arg === '--cwd') opts.cwd = rest[++i];
    else if (arg === '--workspace-mode') opts.workspaceMode = rest[++i];
    else if (arg === '--git-repo') opts.gitRepo = rest[++i];
    else if (arg === '--branch') opts.branch = rest[++i];
    else if (arg.startsWith('--')) throw new WorkBuddySessionError('INVALID_ARGUMENT', `Unknown option: ${arg}`);
    else positional.push(arg);
  }
  return { command, positional, opts };
}

async function main() {
  const { command, positional, opts } = parseCli(process.argv.slice(2));
  let result;
  if (command === 'probe') result = await probeDesktop();
  else if (command === 'list') result = await listSessions(opts);
  else if (command === 'inspect') result = await inspectSession(positional[0]);
  else if (command === 'prepare-workspace') result = await prepareWorkBuddyWorkspace(opts);
  else throw new WorkBuddySessionError('INVALID_ARGUMENT', 'Usage: workbuddy-session.mjs <probe|list|inspect|prepare-workspace> ...');
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(error => {
    const safe = error instanceof WorkBuddySessionError
      ? { code: error.code, message: error.message }
      : { code: 'INTERNAL_ERROR', message: 'WorkBuddy session operation failed.' };
    console.error(JSON.stringify(safe));
    process.exitCode = 1;
  });
}
