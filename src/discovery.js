import { execFile } from 'node:child_process';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { localRequest, object, SessionError } from './rpc.js';

const execute = promisify(execFile);
const APP = '/Applications/Antigravity.app/Contents/MacOS/Antigravity';
const LS = '/Applications/Antigravity.app/Contents/Resources/bin/language_server';
const WIN_APP = /(?:^|[\\/])antigravity\.exe$/i;
const WIN_LS = /(?:^|[\\/])language_server(?:_[a-z0-9_]+)?\.exe$/i;
const WIN_PS = 'powershell.exe';
const WIN_PROC_CMD = "$p = Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq 'Antigravity.exe' -or $_.Name -ilike 'language_server*.exe' } | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine; if ($null -eq $p) { '[]' } else { $p | ConvertTo-Json -Compress }";
const TOKEN = /^[\x21-\x7e]{1,1024}$/;
const APP_DATA_DIR = /^[a-zA-Z0-9._-]+$/;

async function command(program, args, timeout = 3000) {
  try { return (await execute(program, args, { timeout, maxBuffer: 2 * 1024 * 1024 })).stdout; }
  catch { throw new SessionError('DISCOVERY_FAILED', 'Local process discovery failed.'); }
}

async function readDaemonRecords(appDataDir) {
  if (!appDataDir || !APP_DATA_DIR.test(appDataDir) || appDataDir === '.' || appDataDir === '..') {
    throw new SessionError('DISCOVERY_FAILED', 'Desktop data directory metadata is missing or invalid.');
  }
  const dir = join(homedir(), '.gemini', appDataDir, 'daemon');
  let entries;
  try { entries = await readdir(dir); }
  catch { throw new SessionError('DISCOVERY_FAILED', 'Desktop authentication configuration is missing or invalid.'); }
  const records = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.size > 64 * 1024) continue;
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      if (object(parsed)) records.push(parsed);
    } catch { continue; }
  }
  return records;
}

export function daemonRecord(records, pid, version, ports) {
  const portSet = new Set(ports);
  const forPid = records.filter(record => object(record) && record.pid === pid);
  if (forPid.length === 0) throw new SessionError('DISCOVERY_FAILED', 'Desktop authentication configuration is missing or invalid.');
  // Windows and macOS reuse PIDs across restarts; ignore stale daemon files whose ports are no longer owned by this PID.
  const live = forPid.filter(record =>
    (Number.isInteger(record.httpsPort) && record.httpsPort > 0 && portSet.has(record.httpsPort)) ||
    (record.httpsPort === 0 && Number.isInteger(record.httpPort) && portSet.has(record.httpPort))
  );
  if (live.length === 0) throw new SessionError('DISCOVERY_FAILED', 'Desktop process and daemon configuration disagree.');
  if (live.length !== 1) throw new SessionError('DISCOVERY_AMBIGUOUS', 'Expected one desktop daemon discovery record for the running process.');
  const record = live[0];
  if (record.lsVersion !== version || typeof record.csrfToken !== 'string' || !TOKEN.test(record.csrfToken) ||
    (record.httpPort !== undefined && (!Number.isInteger(record.httpPort) || !portSet.has(record.httpPort)))) {
    throw new SessionError('DISCOVERY_FAILED', 'Desktop process and daemon configuration disagree.');
  }
  if (record.httpsPort > 0) return { port: record.httpsPort, token: record.csrfToken };
  return { port: record.httpPort, protocol: 'http', token: record.csrfToken };
}

export function processes(text) {
  return text.split('\n').flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), path: match[3] }] : [];
  });
}

export function flag(args, name) {
  const match = args.match(new RegExp(`(?:^|\\s)--${name}(?:=|\\s+)(?:"([^"\\r\\n]+)"|([^\\s]+))`));
  return match?.[1] ?? match?.[2];
}

export function listeningPorts(text) {
  return [...new Set([...text.matchAll(/^n127\.0\.0\.1:(\d+)$/gm)].map(match => Number(match[1])))];
}

export function windowsProcesses(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  let parsed;
  try { parsed = JSON.parse(trimmed); }
  catch { throw new SessionError('DISCOVERY_FAILED', 'Windows process discovery output was not recognized.'); }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.flatMap(row => {
    if (!object(row)) return [];
    const pid = Number(row.ProcessId);
    const parent = Number(row.ParentProcessId);
    const path = typeof row.ExecutablePath === 'string' && row.ExecutablePath ? row.ExecutablePath : (typeof row.Name === 'string' ? row.Name : '');
    const commandLine = typeof row.CommandLine === 'string' ? row.CommandLine : '';
    return Number.isInteger(pid) && pid > 0 && Number.isInteger(parent) && parent >= 0 && path
      ? [{ pid, parent, path, commandLine }]
      : [];
  });
}

export function windowsListeningPorts(text, pid) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') || /^\d+$/.test(trimmed)) {
    let parsed;
    try { parsed = JSON.parse(trimmed); }
    catch { throw new SessionError('DISCOVERY_FAILED', 'Windows port discovery output was not recognized.'); }
    const values = Array.isArray(parsed) ? parsed : [parsed];
    return [...new Set(values.map(Number).filter(port => Number.isInteger(port) && port >= 1 && port <= 65535))];
  }
  const ports = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
    if (!match) continue;
    if (pid !== undefined && Number(match[2]) !== pid) continue;
    ports.push(Number(match[1]));
  }
  return [...new Set(ports)];
}

export function appConfig(html) {
  const match = html.match(/window\.__APP_CONFIG__\s*=\s*(\{[^<]*?\});/);
  if (!match) throw new SessionError('SCHEMA_CHANGED', 'Desktop HTML configuration was not recognized.');
  let config;
  try { config = JSON.parse(match[1]); }
  catch { throw new SessionError('SCHEMA_CHANGED', 'Desktop HTML configuration was not recognized.'); }
  if (!object(config) || config.productName !== 'antigravity' || typeof config.csrfToken !== 'string' ||
    typeof config.appVersion !== 'string' || !config.appVersion) {
    throw new SessionError('SCHEMA_CHANGED', 'Desktop identity was not recognized.');
  }
  return config;
}

export async function discover({ pid, platform = process.platform, run = command, request = localRequest, daemonRecords = readDaemonRecords } = {}) {
  if (platform !== 'darwin' && platform !== 'win32') {
    throw new SessionError('UNSUPPORTED_PLATFORM', 'Automatic discovery currently supports macOS and Windows only.');
  }
  let candidate;
  let args;
  let ports;
  if (platform === 'darwin') {
    const table = processes(await run('ps', ['-axo', 'pid=,ppid=,comm=']));
    const parents = new Set(table.filter(row => row.path === APP).map(row => row.pid));
    const candidates = table.filter(row => row.path === LS && parents.has(row.parent) && (pid === undefined || row.pid === pid));
    if (candidates.length !== 1) throw new SessionError('DISCOVERY_AMBIGUOUS', 'Expected one running Antigravity desktop language server. Select its PID if several are running.');
    candidate = candidates[0];
    args = await run('ps', ['-p', String(candidate.pid), '-o', 'args=']);
    // The current process requests port 0; discover actual listeners owned by that PID.
    ports = listeningPorts(await run('lsof', ['-nP', '-a', '-p', String(candidate.pid), '-iTCP', '-sTCP:LISTEN', '-Fn']));
  } else {
    const table = windowsProcesses(await run(WIN_PS, ['-NoProfile', '-NonInteractive', '-Command', WIN_PROC_CMD], 6000));
    const parents = new Set(table.filter(row => WIN_APP.test(row.path)).map(row => row.pid));
    const candidates = table.filter(row => WIN_LS.test(row.path) && parents.has(row.parent) && (pid === undefined || row.pid === pid));
    if (candidates.length !== 1) throw new SessionError('DISCOVERY_AMBIGUOUS', 'Expected one running Antigravity desktop language server. Select its PID if several are running.');
    candidate = candidates[0];
    args = candidate.commandLine;
    const portCmd = `$p = Get-NetTCPConnection -OwningProcess ${candidate.pid} -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -eq '127.0.0.1' -and ($_.State -eq 'Listen' -or ($_.RemoteAddress -eq '0.0.0.0' -and $_.RemotePort -eq 0 -and [int]$_.State -eq 0)) } | Select-Object -ExpandProperty LocalPort; if ($null -eq $p) { '[]' } else { $p | ConvertTo-Json -Compress }`;
    ports = windowsListeningPorts(await run(WIN_PS, ['-NoProfile', '-NonInteractive', '-Command', portCmd], 6000), candidate.pid);
  }
  const cliToken = flag(args, 'csrf_token');
  const version = flag(args, 'override_ide_version');
  if (!version) throw new SessionError('DISCOVERY_FAILED', 'Desktop version metadata is missing.');
  if (cliToken !== undefined && !TOKEN.test(cliToken)) throw new SessionError('DISCOVERY_FAILED', 'Desktop authentication configuration is missing or invalid.');
  if (cliToken !== undefined) {
    const matches = [];
    for (const port of ports) {
      let response;
      try { response = await request(port, '/', { timeoutMs: 2000, maxBytes: 1024 * 1024 }); }
      catch (error) { if (error.code === 'RPC_UNAVAILABLE' || error.code === 'RPC_TIMEOUT') continue; throw error; }
      if (response.status !== 200 || !/^text\/html\b/.test(response.contentType)) continue;
      const config = appConfig(response.text);
      if (config.appVersion !== version || config.csrfToken !== cliToken) {
        throw new SessionError('DISCOVERY_FAILED', 'Desktop process and endpoint configuration disagree.');
      }
      matches.push({ pid: candidate.pid, port, token: cliToken, version });
    }
    if (matches.length !== 1) throw new SessionError('DISCOVERY_AMBIGUOUS', 'Expected one authenticated desktop HTTPS endpoint.');
    return matches[0];
  }
  const appDataDir = flag(args, 'app_data_dir');
  const { port, protocol, token } = daemonRecord(await daemonRecords(appDataDir), candidate.pid, version, ports);
  let response;
  try { response = await request(port, '/', { timeoutMs: 2000, maxBytes: 1024 * 1024, ...(protocol ? { protocol } : {}) }); }
  catch (error) { if (error.code === 'RPC_UNAVAILABLE' || error.code === 'RPC_TIMEOUT') throw new SessionError('DISCOVERY_FAILED', 'Authenticated desktop endpoint is unavailable.'); throw error; }
  if (response.status !== 200 || !/^text\/html\b/.test(response.contentType)) {
    throw new SessionError('SCHEMA_CHANGED', 'Desktop HTML configuration was not recognized.');
  }
  const config = appConfig(response.text);
  if (config.appVersion !== version || (config.csrfToken !== '' && config.csrfToken !== token)) {
    throw new SessionError('DISCOVERY_FAILED', 'Desktop process and endpoint configuration disagree.');
  }
  return { pid: candidate.pid, port, token, version, ...(protocol ? { protocol } : {}) };
}
