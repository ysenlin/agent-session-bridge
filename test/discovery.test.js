import test from 'node:test';
import assert from 'node:assert/strict';
import { discover, processes, flag, listeningPorts, appConfig, daemonRecord, windowsProcesses, windowsListeningPorts } from '../src/discovery.js';

const processTable = '10 1 /Applications/Antigravity.app/Contents/MacOS/Antigravity\n11 10 /Applications/Antigravity.app/Contents/Resources/bin/language_server\n12 1 /tmp/language_server\n';
function fixture({ version = '2.19.1', configVersion = version, configToken = 'synthetic-token', table = processTable } = {}) {
  const probes = [];
  return { probes, platform: 'darwin', run: async (command, args) => {
    if (command === 'lsof') return 'p11\nn127.0.0.1:42001\nn127.0.0.1:42002\nn*:42003\n';
    if (args[0] === '-axo') return table;
    return `--https_server_port 0 --csrf_token synthetic-token --override_ide_version ${version}`;
  }, request: async port => {
    probes.push(port);
    if (port === 42002) { const error = new Error(); error.code = 'RPC_UNAVAILABLE'; throw error; }
    return { status: 200, contentType: 'text/html', text: `window.__APP_CONFIG__ = ${JSON.stringify({ productName: 'antigravity', appVersion: configVersion, csrfToken: configToken })};` };
  } };
}

test('discovers actual PID-owned loopback port despite configured port 0', async () => {
  const f = fixture(); const result = await discover(f);
  assert.equal(result.port, 42001); assert.equal(result.pid, 11); assert.deepEqual(f.probes, [42001, 42002]);
  assert.equal(processes(processTable).length, 3);
  assert.equal(flag('--csrf_token=synthetic-token', 'csrf_token'), 'synthetic-token');
  assert.deepEqual(listeningPorts('n127.0.0.1:9\nn*:10\nn127.0.0.1:9'), [9]);
});

test('accepts newer and previously unchecked versions with matching endpoint identity', async () => {
  for (const version of ['2.22.0', '99.0.0-preview.1']) {
    const f = fixture({ version });
    assert.equal((await discover(f)).version, version);
    assert.deepEqual(f.probes, [42001, 42002]);
  }
});

test('rejects missing version metadata and process-endpoint version mismatch', async () => {
  const f = fixture(); const run = f.run;
  await assert.rejects(discover({ ...f, run: (command, args) =>
    command === 'ps' && args[0] === '-p' ? '--csrf_token synthetic-token' : run(command, args) }),
  { code: 'DISCOVERY_FAILED' });
  assert.deepEqual(f.probes, []);
  await assert.rejects(discover(fixture({ version: '2.22.0', configVersion: '2.19.1' })),
    { code: 'DISCOVERY_FAILED' });
  assert.throws(() => appConfig('window.__APP_CONFIG__ = {"productName":"antigravity","csrfToken":"synthetic-token"};'),
    { code: 'SCHEMA_CHANGED' });
});

test('rejects ambiguous desktops, allows selecting a verified PID', async () => {
  const f = fixture({ table: processTable + '13 10 /Applications/Antigravity.app/Contents/Resources/bin/language_server\n' });
  await assert.rejects(discover(f), { code: 'DISCOVERY_AMBIGUOUS' });
  assert.equal((await discover({ ...f, pid: 11 })).pid, 11);
  await assert.rejects(discover({ ...f, pid: 12 }), { code: 'DISCOVERY_AMBIGUOUS' });
});

test('token or HTML identity mismatch fails closed without exposing credentials', async () => {
  await assert.rejects(discover(fixture({ configToken: 'different-secret' })), error => {
    assert.equal(error.code, 'DISCOVERY_FAILED'); assert.doesNotMatch(error.message, /synthetic-token|different-secret/); return true;
  });
  assert.throws(() => appConfig('window.__APP_CONFIG__ = {"productName":"other","csrfToken":"secret"};'), { code: 'SCHEMA_CHANGED' });
  assert.throws(() => appConfig('<html>new format</html>'), { code: 'SCHEMA_CHANGED' });
  await assert.rejects(discover({ platform: 'linux' }), { code: 'UNSUPPORTED_PLATFORM' });
});

function daemonFixture({ version = '2.36.0', configVersion = version, configToken = '',
  records = [
    { pid: 99, httpsPort: 41001, httpPort: 41002, lsVersion: '2.35.0', csrfToken: 'stale-token' },
    { pid: 11, httpsPort: 42001, httpPort: 42002, lsVersion: version, csrfToken: 'daemon-synthetic-token' },
  ], argsLine = `--https_server_port 0 --app_data_dir antigravity --override_ide_version ${version}` } = {}) {
  const probes = [];
  let requestedAppDataDir;
  return {
    probes,
    get requestedAppDataDir() { return requestedAppDataDir; },
    platform: 'darwin',
    run: async (command, args) => {
      if (command === 'lsof') return 'p11\nn127.0.0.1:42001\nn127.0.0.1:42002\nn*:42003\n';
      if (args[0] === '-axo') return processTable;
      return argsLine;
    },
    daemonRecords: async appDataDir => { requestedAppDataDir = appDataDir; return records; },
    request: async port => {
      probes.push(port);
      return { status: 200, contentType: 'text/html; charset=utf-8',
        text: `window.__APP_CONFIG__ = ${JSON.stringify({ productName: 'antigravity', appVersion: configVersion, csrfToken: configToken })};` };
    },
  };
}

test('discovers token and port from PID-matched daemon record when CLI csrf_token is absent', async () => {
  const f = daemonFixture();
  const result = await discover(f);
  assert.deepEqual(result, { pid: 11, port: 42001, token: 'daemon-synthetic-token', version: '2.36.0' });
  assert.equal(f.requestedAppDataDir, 'antigravity');
  assert.deepEqual(f.probes, [42001]);
});

test('daemon discovery fails closed on missing, ambiguous, mismatched, or conflicting config without leaking tokens', async () => {
  await assert.rejects(discover(daemonFixture({ records: [] })), { code: 'DISCOVERY_FAILED' });
  await assert.rejects(discover(daemonFixture({
    records: [
      { pid: 11, httpsPort: 42001, httpPort: 42002, lsVersion: '2.36.0', csrfToken: 'token-a' },
      { pid: 11, httpsPort: 42001, httpPort: 42002, lsVersion: '2.36.0', csrfToken: 'token-b' },
    ],
  })), { code: 'DISCOVERY_AMBIGUOUS' });
  await assert.rejects(discover(daemonFixture({
    records: [{ pid: 11, httpsPort: 42001, httpPort: 42002, lsVersion: '2.35.0', csrfToken: 'daemon-secret' }],
  })), error => {
    assert.equal(error.code, 'DISCOVERY_FAILED');
    assert.doesNotMatch(error.message, /daemon-secret/);
    return true;
  });
  await assert.rejects(discover(daemonFixture({
    records: [{ pid: 11, httpsPort: 49999, httpPort: 42002, lsVersion: '2.36.0', csrfToken: 'daemon-secret' }],
  })), { code: 'DISCOVERY_FAILED' });
  await assert.rejects(discover(daemonFixture({ configVersion: '2.35.0' })), { code: 'DISCOVERY_FAILED' });
  await assert.rejects(discover(daemonFixture({ configToken: 'other-secret' })), error => {
    assert.equal(error.code, 'DISCOVERY_FAILED');
    assert.doesNotMatch(error.message, /daemon-synthetic-token|other-secret/);
    return true;
  });
  assert.throws(() => daemonRecord([{ pid: 11, httpsPort: 42001, httpPort: 49999, lsVersion: '2.36.0', csrfToken: 'tok' }], 11, '2.36.0', [42001, 42002]),
    { code: 'DISCOVERY_FAILED' });
});

test('discovers Windows Antigravity desktop via PowerShell Win32_Process, Get-NetTCPConnection and daemon record', async () => {
  const winProcJson = JSON.stringify([
    { ProcessId: 100, ParentProcessId: 4, Name: 'Antigravity.exe', ExecutablePath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe', CommandLine: '"Antigravity.exe"' },
    { ProcessId: 200, ParentProcessId: 100, Name: 'language_server_windows_x64.exe', ExecutablePath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity\\resources\\bin\\language_server_windows_x64.exe', CommandLine: '"language_server_windows_x64.exe" --https_server_port 0 --app_data_dir="antigravity" --override_ide_version="2.36.0"' },
    { ProcessId: 300, ParentProcessId: 999, Name: 'language_server.exe', ExecutablePath: 'C:\\Temp\\language_server.exe', CommandLine: '--override_ide_version 2.36.0' },
  ]);
  const calls = [];
  const result = await discover({
    platform: 'win32',
    run: async (program, args) => {
      calls.push({ program, args });
      if (args.at(-1).includes('Win32_Process')) return winProcJson;
      if (args.at(-1).includes('Get-NetTCPConnection')) return '[51001,51002]';
      throw new Error('Unexpected command');
    },
    daemonRecords: async appDataDir => {
      assert.equal(appDataDir, 'antigravity');
      return [{ pid: 200, httpsPort: 51001, httpPort: 51002, lsVersion: '2.36.0', csrfToken: 'win-synthetic-token' }];
    },
    request: async port => {
      assert.equal(port, 51001);
      return { status: 200, contentType: 'text/html; charset=utf-8',
        text: 'window.__APP_CONFIG__ = {"productName":"antigravity","appVersion":"2.36.0","csrfToken":""};' };
    },
  });
  assert.deepEqual(result, { pid: 200, port: 51001, token: 'win-synthetic-token', version: '2.36.0' });
  assert.equal(calls.every(c => c.program === 'powershell.exe'), true);
  assert.match(calls[1].args.at(-1), /State -eq 'Listen'.*\[int\]\$_\.State -eq 0/);
  assert.equal(windowsProcesses(winProcJson).length, 3);
  assert.deepEqual(windowsListeningPorts('  TCP    127.0.0.1:51001   0.0.0.0:0   LISTENING   200\r\n  TCP    0.0.0.0:51003   0.0.0.0:0   LISTENING   200\r\n', 200), [51001]);
  assert.equal(flag('--override_ide_version="2.36.0"', 'override_ide_version'), '2.36.0');
});

test('falls back to daemon httpPort when httpsPort is 0 (Antigravity 2.42+/2.43+)', async () => {
  const probed = [];
  const f = daemonFixture({
    version: '2.43.0',
    records: [{ pid: 11, httpsPort: 0, httpPort: 42002, lsVersion: '2.43.0', csrfToken: 'daemon-http-token' }],
  });
  const baseRequest = f.request;
  f.request = async (port, path, options) => {
    probed.push({ port, protocol: options?.protocol });
    return baseRequest(port, path, options);
  };
  const result = await discover(f);
  assert.deepEqual(result, { pid: 11, port: 42002, protocol: 'http', token: 'daemon-http-token', version: '2.43.0' });
  assert.deepEqual(probed, [{ port: 42002, protocol: 'http' }]);
  assert.throws(() => daemonRecord([{ pid: 11, httpsPort: 0, httpPort: 49999, lsVersion: '2.43.0', csrfToken: 'tok' }], 11, '2.43.0', [42002]),
    { code: 'DISCOVERY_FAILED' });
  assert.throws(() => daemonRecord([{ pid: 11, httpsPort: 0, lsVersion: '2.43.0', csrfToken: 'tok' }], 11, '2.43.0', [42002]),
    { code: 'DISCOVERY_FAILED' });
});

test('ignores stale daemon records from reused PIDs when only one record matches live listening ports', async () => {
  const f = daemonFixture({
    version: '2.43.0',
    records: [
      { pid: 11, httpsPort: 54400, httpPort: 54401, lsVersion: '2.29.0', csrfToken: 'stale-reused-pid-token' },
      { pid: 11, httpsPort: 0, httpPort: 42002, lsVersion: '2.43.0', csrfToken: 'live-http-token' },
    ],
  });
  const result = await discover(f);
  assert.deepEqual(result, { pid: 11, port: 42002, protocol: 'http', token: 'live-http-token', version: '2.43.0' });
});
