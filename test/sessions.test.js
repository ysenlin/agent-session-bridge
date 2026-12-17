import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SessionAdapter, checkedSummary, checkedSummaries, safeError } from '../src/sessions.js';
import { SessionError } from '../src/rpc.js';

const requestId = '11111111-1111-4111-8111-111111111111';
const childId = '22222222-2222-4222-8222-222222222222';
const summary = (extra = {}) => ({ summary: 'Synthetic session', trajectoryType: 'CORTEX_TRAJECTORY_TYPE_CASCADE', ...extra });
function fixture({ fail, malformedStart = false, missingReadback = false } = {}) {
  const data = {}; const calls = [];
  const adapter = new SessionAdapter({ allowWrites: true, discovery: async () => ({ version: '2.19.1' }),
    call: async (_connection, method, body) => {
      calls.push({ method, body });
      if (method === fail) throw new SessionError('RPC_TIMEOUT', 'Local request timed out.');
      switch (method) {
        case 'GetAllCascadeTrajectories': return { trajectorySummaries: missingReadback ? {} : structuredClone(data) };
        case 'ListConversations':
        case 'GetConversation':
        case 'ListProjects': throw new SessionError('RPC_REJECTED', 'Unimplemented in legacy fixture.');
        case 'StartCascade': return { cascadeId: malformedStart ? childId : body.cascadeId,
          ...(body.projectEnvConfig ? { projectEnvInfo: { workspaceUris: [new URL('../', import.meta.url).href] } } : {}) };
        case 'JetboxWriteSummary': data[body.cascadeId] = structuredClone(body.summary); return {};
        case 'UpdateConversationAnnotations': for (const id of body.cascadeIds) if (data[id]) data[id].annotations = { ...data[id].annotations, ...body.annotations }; return {};
        case 'ReadProjects': return { projects: [{ id: 'synthetic-project', name: 'Synthetic project', projectResources: { resources: [{ folderUri: new URL('../', import.meta.url).href }] } }] };
        default: throw new Error('Unexpected method');
      }
    } });
  return { adapter, data, calls };
}

test('matches top-level exclusions for raw protobuf JSON and distinguishes sidebar candidate from UI', () => {
  for (const value of [summary({ trajectoryMetadata: { parentConversationId: requestId } }),
    summary({ trajectoryMetadata: { isBattleModeFork: true } }), summary({ trajectoryType: 22 }),
    summary({ trajectoryType: 'CORTEX_TRAJECTORY_TYPE_COMMIT_MESSAGE_GENERATION' }),
    summary({ trajectoryMetadata: { sourceMetadata: { tool: {} } } })]) assert.equal(checkedSummary(value).top_level, false);
  assert.equal(checkedSummary(summary()).sidebar_candidate, true);
  assert.equal(checkedSummary(summary({ annotations: { archived: true } })).sidebar_candidate, false);
  const cli = checkedSummary(summary({ source: 17 })); assert.equal(cli.top_level, true); assert.equal(cli.sidebar_candidate, false);
  assert.equal(cli.ui_visible, 'unverified');
});

test('schema changes reject an entire list rather than report false success', () => {
  for (const value of [{ trajectorySummaries: [] }, { renamedField: {} }, { trajectorySummaries: { x: summary({ trajectoryType: 999 }) } },
    { trajectorySummaries: { x: summary({ trajectoryMetadata: { sourceMetadata: { newPayload: {} } } }) } },
    { trajectorySummaries: { x: summary({ annotations: { archived: 'false' } }) } }]) {
    assert.throws(() => checkedSummaries(value), { code: 'SCHEMA_CHANGED' });
  }
  assert.deepEqual(checkedSummaries({}), {});
});

test('create performs frontend summary/annotation sequence and replay makes no additional writes', async () => {
  const f = fixture(); const args = { request_id: requestId, title: 'Synthetic title' };
  const created = await f.adapter.create(args); assert.equal(created.status, 'created'); assert.equal(created.session_id, requestId);
  assert.equal(created.summary_verified, true); assert.equal(created.ui_visible, 'unverified');
  assert.deepEqual(f.calls.map(call => call.method), ['GetAllCascadeTrajectories', 'StartCascade', 'JetboxWriteSummary', 'UpdateConversationAnnotations', 'GetAllCascadeTrajectories']);
  const start = f.calls[1].body;
  assert.equal(start.source, 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT');
  assert.equal(start.parentConversationId, undefined); assert.equal(start.subagentDescriptor, undefined);
  const length = f.calls.length; assert.deepEqual(await f.adapter.create(args), created); assert.equal(f.calls.length, length);
  await assert.rejects(f.adapter.create({ ...args, title: 'Different title' }), { code: 'INVALID_ARGUMENT' });
});

test('writes disabled and invalid inputs never call RPC', async () => {
  const f = fixture(); f.adapter.allowWrites = false;
  await assert.rejects(f.adapter.create({ request_id: requestId, title: 'Synthetic' }), { code: 'WRITES_DISABLED' });
  await assert.rejects(f.adapter.rename({ session_id: requestId, title: 'Synthetic' }), { code: 'WRITES_DISABLED' });
  assert.equal(f.calls.length, 0);
  f.adapter.allowWrites = true;
  for (const args of [{ request_id: 'invalid', title: 'Synthetic' }, { request_id: requestId, title: ' ' },
    { request_id: requestId, title: 'Synthetic', initial_prompt: 'Run a model' },
    { request_id: requestId, title: 'Synthetic', project_id: 'p', workspace_path: '/tmp' }]) {
    await assert.rejects(f.adapter.create(args), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(f.calls.length, 0);
});

test('unknown StartCascade outcome never retries and retains recovery ID', async () => {
  const f = fixture({ fail: 'StartCascade' }); const args = { request_id: requestId, title: 'Synthetic' };
  const result = await f.adapter.create(args);
  assert.equal(result.status, 'unknown'); assert.equal(result.session_id, null); assert.equal(result.recovery_session_id, requestId); assert.equal(result.retry_allowed, false);
  await f.adapter.create(args); assert.equal(f.calls.filter(call => call.method === 'StartCascade').length, 1);
  await assert.rejects(f.adapter.get({ session_id: requestId }), { code: 'NOT_FOUND' });
});

test('failure after confirmed start returns partial and never recreates', async () => {
  for (const fail of ['JetboxWriteSummary', 'UpdateConversationAnnotations']) {
    const f = fixture({ fail }); const args = { request_id: requestId, title: 'Synthetic' };
    const result = await f.adapter.create(args); assert.equal(result.status, 'partial'); assert.equal(result.session_id, requestId);
    await f.adapter.create(args); assert.equal(f.calls.filter(call => call.method === 'StartCascade').length, 1);
  }
  const f = fixture({ missingReadback: true });
  assert.equal((await f.adapter.create({ request_id: requestId, title: 'Synthetic' })).status, 'partial');
  assert.equal((await fixture({ malformedStart: true }).adapter.create({ request_id: requestId, title: 'Synthetic' })).status, 'unknown');
});

test('ID collision, auth failure and schema drift stop before any mutation', async () => {
  const f = fixture(); f.data[requestId] = summary();
  await assert.rejects(f.adapter.create({ request_id: requestId, title: 'Synthetic' }), { code: 'ID_CONFLICT' });
  assert.deepEqual(f.calls.map(call => call.method), ['GetAllCascadeTrajectories']);
  for (const code of ['AUTH_FAILED', 'SCHEMA_CHANGED']) {
    f.adapter.call = async () => { throw new SessionError(code, 'Synthetic failure'); };
    await assert.rejects(f.adapter.create({ request_id: childId, title: 'Synthetic' }), { code });
  }
});

test('rename merges annotations without changing archive/pin and cannot rename a child', async () => {
  const f = fixture(); f.data[requestId] = summary({ annotations: { archived: false, pinned: true, tags: ['synthetic'] } });
  f.data[childId] = summary({ trajectoryMetadata: { parentConversationId: requestId } });
  assert.equal((await f.adapter.rename({ session_id: requestId, title: 'Renamed' })).status, 'renamed');
  assert.deepEqual(f.data[requestId].annotations, { archived: false, pinned: true, tags: ['synthetic'], title: 'Renamed' });
  const request = f.calls.find(call => call.method === 'UpdateConversationAnnotations');
  assert.equal(request.body.mergeAnnotations, true); assert.deepEqual(Object.keys(request.body.annotations), ['title']);
  await assert.rejects(f.adapter.rename({ session_id: childId, title: 'No' }), { code: 'INVALID_ARGUMENT' });
  const failed = fixture({ fail: 'UpdateConversationAnnotations' }); failed.data[requestId] = summary();
  assert.equal((await failed.adapter.rename({ session_id: requestId, title: 'Renamed' })).status, 'unknown');
});

test('existing local project uses default environment without worktree/clone requests', async () => {
  const f = fixture();
  assert.equal((await f.adapter.create({ request_id: requestId, title: 'Synthetic', project_id: 'synthetic-project' })).status, 'created');
  const start = f.calls.find(call => call.method === 'StartCascade').body;
  assert.deepEqual(start.projectEnvConfig, { projectId: 'synthetic-project', defaultProjectEnvironment: {} });
  assert.deepEqual(start.workspaceUris, []); assert.deepEqual(start.overrideWorkspaceUris, []);
  const unsafe = fixture(); const call = unsafe.adapter.call;
  unsafe.adapter.call = (connection, method, body) => method === 'ReadProjects' ? { projects: [{ id: 'p', name: 'Remote', projectResources: { resources: [{ gitFolder: {} }] } }] } : call(connection, method, body);
  await assert.rejects(unsafe.adapter.create({ request_id: requestId, title: 'Synthetic', project_id: 'p' }), { code: 'INVALID_ARGUMENT' });
  assert.ok(unsafe.calls.every(call => call.method === 'GetAllCascadeTrajectories'));
});

test('pagination/filtering and projects only from explicit IDs or referenced summaries', async () => {
  const f = fixture(); f.data[requestId] = summary({ trajectoryMetadata: { projectId: 'synthetic-project' } });
  f.data[childId] = summary({ annotations: { archived: true } });
  const listed = await f.adapter.list({ limit: 1 }); assert.equal(listed.total, 1); assert.equal(listed.sessions[0].session_id, requestId);
  assert.equal((await f.adapter.list({ include_archived: true, limit: 1 })).next_offset, 1);
  assert.equal((await f.adapter.projects()).scope, 'projects_referenced_by_session_summaries');
  assert.deepEqual(f.calls.find(call => call.method === 'ReadProjects').body, { ids: ['synthetic-project'] });
  await assert.rejects(f.adapter.list({ limit: 201 }), { code: 'INVALID_ARGUMENT' });
  assert.doesNotMatch(JSON.stringify(safeError(new Error('secret synthetic-token'))), /synthetic-token/);
});

test('merges cold ConversationService summaries with hot trajectories and resolves cold IDs via GetConversation', async () => {
  const coldId = '33333333-3333-4333-8333-333333333333';
  const archivedId = '44444444-4444-4444-8444-444444444444';
  const calls = [];
  const adapter = new SessionAdapter({
    discovery: async () => ({ version: '2.36.0' }),
    call: async (_connection, method, body) => {
      calls.push({ method, body });
      if (method === 'GetAllCascadeTrajectories') {
        return { trajectorySummaries: { [requestId]: summary({ summary: 'Hot title', stepCount: 9 }) } };
      }
      if (method === 'ListConversations') {
        return {
          conversations: [
            { id: requestId, annotations: { title: 'Stale cold title' }, state: { summary: 'Cold fallback', updateTime: '2026-11-30T01:00:00Z' } },
            { id: coldId, metadata: { projectId: 'cold-project', createTime: '2026-11-30T00:00:00Z' }, annotations: { title: 'Cold session' }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-30T02:00:00Z' } },
            { id: archivedId, annotations: { title: 'Archived cold', archived: true }, state: { updateTime: '2026-11-30T03:00:00Z' } },
          ],
        };
      }
      if (method === 'GetConversation') {
        if (body.conversationId === coldId) {
          return { id: coldId, metadata: { projectId: 'cold-project' }, annotations: { title: 'Cold session' }, state: { runState: 'RUN_STATE_IDLE' } };
        }
        throw new SessionError('RPC_REJECTED', 'Not found');
      }
      throw new Error(`Unexpected method ${method}`);
    },
  });
  const listed = await adapter.list();
  assert.equal(listed.total, 2);
  assert.deepEqual(listed.sessions.map(s => [s.session_id, s.title, s.step_count]), [
    [coldId, 'Cold session', 0],
    [requestId, 'Hot title', 9],
  ]);
  const hot = await adapter.get({ session_id: requestId });
  assert.equal(hot.title, 'Hot title');
  assert.equal(calls.filter(c => c.method === 'GetConversation').length, 0);
  const cold = await adapter.get({ session_id: coldId });
  assert.equal(cold.title, 'Cold session');
  assert.equal(cold.project_id, 'cold-project');
  await assert.rejects(adapter.get({ session_id: '55555555-5555-4555-8555-555555555555' }), { code: 'NOT_FOUND' });
});

test('projects prefers ListProjects when available and createProject prepares workspace, calls CreateProject, verifies readback, and caches retries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-project-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const targetDir = join(dir, 'new-project-space');
  const projectId = '66666666-6666-4666-8666-666666666666';
  const stored = new Map();
  const calls = [];
  const adapter = new SessionAdapter({
    allowWrites: true,
    discovery: async () => ({ version: '2.41.2' }),
    call: async (_connection, method, body) => {
      calls.push({ method, body });
      if (method === 'ListProjects') return { projectIds: [...stored.keys()] };
      if (method === 'ReadProjects') {
        const projects = body.ids.map(id => stored.get(id)).filter(Boolean);
        return { projects };
      }
      if (method === 'CreateProject') {
        stored.set(body.project.id, structuredClone(body.project));
        return { project: structuredClone(body.project) };
      }
      throw new Error(`Unexpected method ${method}`);
    },
  });

  const created = await adapter.createProject({
    request_id: projectId,
    name: 'Synthetic Workspace Project',
    workspace_path: targetDir,
    workspace_mode: 'create_dir',
    init_git: true,
  });
  assert.equal(created.status, 'created');
  assert.equal(created.project_id, projectId);
  assert.equal(created.workspace_created, true);
  assert.equal(created.is_git_repo, true);
  assert.equal(created.summary_verified, true);
  assert.equal(created.ui_visible, 'unverified');

  const createReq = calls.find(c => c.method === 'CreateProject').body;
  assert.equal(createReq.project.id, projectId);
  assert.equal(createReq.project.name, 'Synthetic Workspace Project');
  assert.equal(createReq.project.isWorkspaceOnly, false);
  assert.equal(createReq.project.projectResources.resources[0].gitFolder.folderUri, created.workspace_uri);

  // Replay with identical request_id returns cached result without calling CreateProject again
  const replayed = await adapter.createProject({
    request_id: projectId,
    name: 'Synthetic Workspace Project',
    workspace_path: targetDir,
    workspace_mode: 'create_dir',
    init_git: true,
  });
  assert.deepEqual(replayed, created);
  assert.equal(calls.filter(c => c.method === 'CreateProject').length, 1);

  // ListProjects now returns all local projects including newly created empty project
  const listed = await adapter.projects();
  assert.equal(listed.scope, 'all_local_projects');
  assert.equal(listed.projects.length, 1);
  assert.equal(listed.projects[0].project_id, projectId);
  assert.deepEqual(listed.projects[0].workspace_uris, [created.workspace_uri]);

  // Conflict check rejects reusing an already-existing project UUID on a fresh adapter instance
  const freshAdapter = new SessionAdapter({
    allowWrites: true,
    discovery: async () => ({ version: '2.41.2' }),
    call: adapter.call,
  });
  await assert.rejects(
    freshAdapter.createProject({ request_id: projectId, name: 'Duplicate', workspace_path: dir }),
    { code: 'ID_CONFLICT' },
  );

  // Standalone create also supports workspace_mode=create_dir
  const sessionDir = join(dir, 'standalone-space');
  const f = fixture();
  const standalone = await f.adapter.create({
    request_id: '77777777-7777-4777-8777-777777777777',
    title: 'Standalone Dir Session',
    workspace_path: sessionDir,
    workspace_mode: 'create_dir',
  });
  assert.equal(standalone.status, 'created');
  assert.equal(standalone.workspace_created, true);
  assert.equal(standalone.workspace_uri, pathToFileURL(standalone.workspace_path).href);
});
