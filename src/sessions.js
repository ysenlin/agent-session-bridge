import { stat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { discover } from './discovery.js';
import { rpc, object, SessionError } from './rpc.js';
import { prepareWorkspace, WORKSPACE_MODES } from './workspace.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID = /^[a-zA-Z0-9_-]{1,200}$/;
const digest = message => createHash('sha256').update(message).digest('hex');
const RUN_STATUSES = ['UNSPECIFIED', 'IDLE', 'RUNNING', 'CANCELING', 'BUSY'];
const STEP_STATUSES = new Map([[0, 'UNSPECIFIED'], [1, 'PENDING'], [2, 'RUNNING'], [3, 'DONE'],
  [4, 'INVALID'], [5, 'CLEARED'], [6, 'CANCELED'], [7, 'ERROR'], [8, 'GENERATING'],
  [9, 'WAITING'], [11, 'QUEUED'], [12, 'INTERRUPTED']]);
const TYPES = new Map([
  [0, 'UNSPECIFIED'], [1, 'USER_MAINLINE'], [2, 'USER_GRANULAR'], [3, 'SUPERCOMPLETE'],
  [4, 'CASCADE'], [6, 'CHECKPOINT'], [11, 'APPLIER'], [12, 'TOOL_CALL_PROPOSAL'],
  [13, 'TRAJECTORY_CHOICE'], [14, 'LLM_JUDGE'], [17, 'INTERACTIVE_CASCADE'],
  [16, 'BRAIN_UPDATE'], [22, 'SIDE_QUESTION'], [23, 'COMMIT_MESSAGE_GENERATION'],
  [20, 'BROWSER'], [21, 'KNOWLEDGE_GENERATION'],
]);
const SOURCES = ['UNSPECIFIED', 'CASCADE_CLIENT', 'EXPLAIN_PROBLEM', 'REFACTOR_FUNCTION', 'EVAL',
  'EVAL_TASK', 'ASYNC_PRR', 'ASYNC_CF', 'ASYNC_SL', 'ASYNC_PRD', 'ASYNC_CM', null,
  'INTERACTIVE_CASCADE', 'REPLAY', null, 'SDK', 'SUBAGENT', 'CLI', 'JETBOX', 'AGENT_API',
  'CIDER', 'GEMINI_APP', 'VSCODE', 'VISUAL_STUDIO'];

function schema(condition) {
  if (!condition) throw new SessionError('SCHEMA_CHANGED', 'Desktop response no longer matches the checked session schema.');
}
function argument(condition, message = 'Invalid tool arguments.') {
  if (!condition) throw new SessionError('INVALID_ARGUMENT', message);
}
function opaqueId(value) { argument(typeof value === 'string' && ID.test(value)); return value; }
function title(value) { argument(typeof value === 'string' && value.trim().length > 0 && value.length <= 70 && !/[\x00-\x1f\x7f]/.test(value), 'Title must contain 1 to 70 characters without control characters.'); return value; }
function fields(value, allowed, required = []) {
  argument(object(value) && Object.keys(value).every(key => allowed.includes(key)) && required.every(key => Object.hasOwn(value, key)));
}
function enumValue(value, prefix, values) {
  if (value === undefined) return 'UNSPECIFIED'; // Protobuf JSON omits default scalar fields.
  if (typeof value === 'number') { const found = values instanceof Map ? values.get(value) : values[value]; schema(!!found); return found; }
  schema(typeof value === 'string' && value.startsWith(prefix));
  const suffix = value.slice(prefix.length);
  schema((values instanceof Map ? [...values.values()] : values).includes(suffix));
  return suffix;
}

export function checkedSummary(value) {
  schema(object(value));
  for (const field of ['summary', 'trajectoryId', 'createdTime', 'lastModifiedTime', 'lastUserInputTime']) {
    schema(value[field] === undefined || typeof value[field] === 'string');
  }
  schema(value.stepCount === undefined || (Number.isInteger(value.stepCount) && value.stepCount >= 0));
  for (const field of ['annotations', 'trajectoryMetadata']) schema(value[field] === undefined || object(value[field]));
  const annotations = value.annotations ?? {};
  schema(annotations.title === undefined || typeof annotations.title === 'string');
  schema(annotations.archived === undefined || typeof annotations.archived === 'boolean');
  const meta = value.trajectoryMetadata ?? {};
  for (const field of ['parentConversationId', 'projectId', 'environmentId']) schema(meta[field] === undefined || typeof meta[field] === 'string');
  schema(meta.isBattleModeFork === undefined || typeof meta.isBattleModeFork === 'boolean');
  schema(meta.sourceMetadata === undefined || object(meta.sourceMetadata));
  const sourceMeta = meta.sourceMetadata ?? {};
  schema(Object.keys(sourceMeta).every(key => key === 'tool' || key === 'sidecar'));
  for (const item of Object.values(sourceMeta)) schema(object(item));
  schema(meta.workspaceUris === undefined || (Array.isArray(meta.workspaceUris) && meta.workspaceUris.every(uri => typeof uri === 'string')));
  const type = enumValue(value.trajectoryType, 'CORTEX_TRAJECTORY_TYPE_', TYPES);
  const source = enumValue(value.source, 'CORTEX_TRAJECTORY_SOURCE_', SOURCES);
  const topLevel = !meta.parentConversationId && !meta.isBattleModeFork &&
    !['SIDE_QUESTION', 'COMMIT_MESSAGE_GENERATION'].includes(type) && !Object.hasOwn(sourceMeta, 'tool');
  // Pn is only the top-level predicate. The frontend also separates local and external summaries.
  const sidebarCandidate = topLevel && ['UNSPECIFIED', 'JETBOX', 'CIDER'].includes(source) && !annotations.archived;
  return { title: annotations.title || value.summary || '', top_level: topLevel,
    sidebar_candidate: sidebarCandidate, ui_visible: 'unverified', archived: annotations.archived ?? false,
    project_id: meta.projectId ?? null, environment_id: meta.environmentId ?? null,
    workspace_uris: meta.workspaceUris ?? [], source, trajectory_type: type,
    created_at: value.createdTime ?? null, updated_at: value.lastModifiedTime ?? null,
    step_count: value.stepCount ?? 0 };
}

export function checkedSummaries(response) {
  // An empty protobuf map may be omitted, but unrelated keys indicate a protocol change.
  schema(object(response) && Object.keys(response).every(key => key === 'trajectorySummaries'));
  const entries = response.trajectorySummaries ?? {};
  schema(object(entries));
  return Object.fromEntries(Object.entries(entries).map(([id, value]) => {
    schema(ID.test(id)); return [id, { session_id: id, ...checkedSummary(value) }];
  }));
}

export function checkedConversationSummary(value) {
  schema(object(value) && typeof value.id === 'string' && ID.test(value.id));
  for (const field of ['metadata', 'annotations', 'state']) schema(value[field] === undefined || object(value[field]));
  const meta = value.metadata ?? {};
  for (const field of ['createTime', 'projectId', 'environmentId', 'parentConversationId', 'rootConversationId']) {
    schema(meta[field] === undefined || typeof meta[field] === 'string');
  }
  const annotations = value.annotations ?? {};
  schema(annotations.title === undefined || typeof annotations.title === 'string');
  schema(annotations.archived === undefined || typeof annotations.archived === 'boolean');
  const state = value.state ?? {};
  for (const field of ['summary', 'runState', 'updateTime']) {
    schema(state[field] === undefined || typeof state[field] === 'string');
  }
  const topLevel = !meta.parentConversationId;
  const archived = annotations.archived ?? false;
  return { session_id: value.id, title: annotations.title || state.summary || '',
    top_level: topLevel, sidebar_candidate: topLevel && !archived, ui_visible: 'unverified', archived,
    project_id: meta.projectId ?? null, environment_id: meta.environmentId ?? null,
    workspace_uris: [], source: 'UNSPECIFIED', trajectory_type: 'CASCADE',
    created_at: meta.createTime ?? null, updated_at: state.updateTime ?? null, step_count: 0 };
}

export function checkedConversations(response) {
  schema(object(response) && Object.keys(response).every(key => ['conversations', 'nextPageToken'].includes(key)));
  schema(response.conversations === undefined || Array.isArray(response.conversations));
  schema(response.nextPageToken === undefined || typeof response.nextPageToken === 'string');
  return {
    conversations: (response.conversations ?? []).map(checkedConversationSummary),
    nextPageToken: response.nextPageToken || '',
  };
}

function checkedProjectIds(response) {
  schema(object(response) && Object.keys(response).every(key => key === 'projectIds'));
  schema(response.projectIds === undefined || (Array.isArray(response.projectIds) && response.projectIds.every(id => typeof id === 'string' && ID.test(id))));
  return response.projectIds ?? [];
}

function checkedProjects(response) {
  schema(object(response) && Object.keys(response).every(key => ['projects', 'notFoundIds', 'failedIds', 'errorMessages'].includes(key)));
  schema(response.projects === undefined || Array.isArray(response.projects));
  for (const field of ['notFoundIds', 'failedIds']) schema(response[field] === undefined || (Array.isArray(response[field]) && response[field].every(id => typeof id === 'string')));
  return (response.projects ?? []).map(project => {
    schema(object(project) && typeof project.id === 'string' && ID.test(project.id) && typeof project.name === 'string');
    schema(project.archived === undefined || typeof project.archived === 'boolean');
    return project;
  });
}

function extractProjectWorkspaceUris(project) {
  const resources = project?.projectResources?.resources;
  if (!Array.isArray(resources)) return [];
  return resources
    .map(resource => (object(resource) ? (resource.folderUri ?? resource.gitFolder?.folderUri) : undefined))
    .filter(uri => typeof uri === 'string' && uri.length > 0);
}

async function localDirectory(path) {
  argument(typeof path === 'string' && isAbsolute(path), 'Workspace must be an absolute local directory.');
  try {
    const resolved = await realpath(path);
    argument((await stat(resolved)).isDirectory(), 'Workspace must be an existing local directory.');
    return pathToFileURL(resolved).href;
  } catch (error) {
    if (error instanceof SessionError) throw error;
    throw new SessionError('INVALID_ARGUMENT', 'Workspace must be an existing local directory.');
  }
}

async function projectWorkspaceUris(project) {
  schema(project.projectResources === undefined || object(project.projectResources));
  const resources = project.projectResources?.resources ?? [];
  schema(Array.isArray(resources));
  // Only existing folder resources are supported. Never request a new environment or clone.
  argument(resources.length > 0, 'Project default environment must reference existing local folders.');
  return Promise.all(resources.map(async resource => {
    argument(object(resource) && !resource.google3,
      'Only existing local folder resources are supported for project sessions.');
    const rawUri = resource.folderUri ?? resource.gitFolder?.folderUri;
    argument(typeof rawUri === 'string', 'Only existing local folder resources are supported for project sessions.');
    let url;
    try { url = new URL(rawUri); } catch { argument(false); }
    argument(url.protocol === 'file:' && !url.host && !url.search && !url.hash, 'Project resources must be local file URIs.');
    return localDirectory(fileURLToPath(url));
  }));
}

function checkedTrajectory(response, sessionId) {
  schema(object(response) && object(response.trajectory));
  schema(response.trajectory.cascadeId === sessionId);
  const steps = response.trajectory.steps ?? [];
  schema(Array.isArray(steps));
  const count = response.numTotalSteps ?? steps.length;
  // Never call an incomplete history a completed response.
  schema(Number.isInteger(count) && count === steps.length);
  const runStatus = enumValue(response.status, 'CASCADE_RUN_STATUS_', RUN_STATUSES);
  return { count, runStatus, steps: steps.map(step => {
    schema(object(step));
    schema(step.type === undefined || Number.isInteger(step.type) ||
      (typeof step.type === 'string' && step.type.startsWith('CORTEX_STEP_TYPE_')));
    schema(step.plannerResponse === undefined || object(step.plannerResponse));
    const reply = step.plannerResponse;
    for (const key of ['response', 'modifiedResponse']) schema(reply?.[key] === undefined || typeof reply[key] === 'string');
    schema(step.userInput === undefined || object(step.userInput));
    const items = step.userInput?.items ?? [];
    schema(Array.isArray(items) && items.every(item => object(item) && (item.text === undefined || typeof item.text === 'string')));
    return { type: step.type ?? 'CORTEX_STEP_TYPE_UNSPECIFIED',
      userInput: step.type === 14 || step.type === 'CORTEX_STEP_TYPE_USER_INPUT', userText: items.map(item => item.text ?? '').join(''),
      status: enumValue(step.status, 'CORTEX_STEP_STATUS_', STEP_STATUSES),
      text: reply ? (reply.modifiedResponse || reply.response || '') : '' };
  }) };
}

function checkedModels(response) {
  schema(object(response) && Array.isArray(response.clientModelConfigs));
  const models = response.clientModelConfigs.filter(model => {
    schema(object(model) && typeof model.modelId === 'string' && typeof model.label === 'string');
    schema(model.disabled === undefined || typeof model.disabled === 'boolean');
    schema(object(model.modelOrAlias) && typeof model.modelOrAlias.model === 'string');
    return !model.disabled;
  });
  const preferred = response.defaultOverrideModelConfig?.modelOrAlias?.model;
  const defaultModel = models.find(item => item.modelOrAlias.model === preferred) ?? null;
  return { models, defaultModel };
}

function selectedModel(response, requested) {
  const { models, defaultModel } = checkedModels(response);
  const model = requested === undefined ? defaultModel :
    models.find(item => item.modelId === requested);
  argument(!!model, `Choose an available model ID: ${models.map(item => item.modelId).join(', ')}. Omit model to use the desktop default.`);
  return model;
}

export class SessionAdapter {
  constructor({ allowWrites = false, pid, discovery = discover, call = rpc, workspacePrep = prepareWorkspace } = {}) {
    this.allowWrites = allowWrites; this.pid = pid; this.discovery = discovery; this.call = call;
    this.workspacePrep = workspacePrep;
    this.attempts = new Map(); this.writing = false;
  }
  async connect() { return this.discovery({ pid: this.pid }); }
  async summaries(connection) { return checkedSummaries(await this.call(connection, 'GetAllCascadeTrajectories', { excludeSubtrajectories: true })); }

  async allSummaries(connection) {
    const merged = await this.summaries(connection);
    let pageToken = '';
    for (let page = 0; page < 20; page++) {
      let result;
      try {
        result = checkedConversations(await this.call(connection, 'ListConversations', {
          pageSize: 100, includeArchived: true, ...(pageToken ? { pageToken } : {}),
        }));
      } catch (error) {
        if (page === 0 && error instanceof SessionError && error.code === 'RPC_REJECTED') return merged;
        throw error;
      }
      for (const item of result.conversations) {
        if (!Object.hasOwn(merged, item.session_id)) merged[item.session_id] = item;
      }
      if (!result.nextPageToken || result.nextPageToken === pageToken) break;
      pageToken = result.nextPageToken;
    }
    return merged;
  }

  async summaryById(connection, sessionId) {
    const loaded = (await this.summaries(connection))[sessionId];
    if (loaded) return loaded;
    try {
      const item = checkedConversationSummary(await this.call(connection, 'GetConversation', { conversationId: sessionId }));
      schema(item.session_id === sessionId);
      return item;
    } catch (error) {
      if (error instanceof SessionError && error.code === 'RPC_REJECTED') return undefined;
      throw error;
    }
  }

  async list(args = {}) {
    fields(args, ['limit', 'offset', 'include_archived', 'project_id']);
    const { limit = 50, offset = 0, include_archived = false, project_id } = args;
    argument(Number.isInteger(limit) && limit >= 1 && limit <= 200 && Number.isInteger(offset) && offset >= 0 && typeof include_archived === 'boolean');
    if (project_id !== undefined) opaqueId(project_id);
    const connection = await this.connect();
    const sessions = Object.values(await this.allSummaries(connection)).filter(item => item.top_level &&
      (include_archived || !item.archived) && (project_id === undefined || item.project_id === project_id));
    sessions.sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? '') || a.session_id.localeCompare(b.session_id));
    return { desktop_version: connection.version, total: sessions.length, sessions: sessions.slice(offset, offset + limit),
      next_offset: offset + limit < sessions.length ? offset + limit : null };
  }

  async get(args) {
    fields(args, ['session_id', 'include_runtime'], ['session_id']); opaqueId(args.session_id);
    argument(args.include_runtime === undefined || typeof args.include_runtime === 'boolean');
    const connection = await this.connect(); const summary = await this.summaryById(connection, args.session_id);
    if (!summary) throw new SessionError('NOT_FOUND', 'Session is absent from the desktop summary store; this does not prove a previous create did not run.');
    if (!args.include_runtime) return summary;
    const trajectory = await this.trajectory(connection, args.session_id);
    return { ...summary, runtime: { run_status: trajectory.runStatus, step_count: trajectory.count,
      recent_steps: trajectory.steps.slice(-5).map(step => ({ type: step.type, status: step.status })),
      last_user_message: trajectory.steps.findLast(step => step.userInput)?.userText ?? '',
      last_model_response: trajectory.steps.findLast(step => step.text)?.text ?? '' } };
  }

  async projects(args = {}) {
    fields(args, ['ids']);
    if (args.ids !== undefined) { argument(Array.isArray(args.ids) && args.ids.length >= 1 && args.ids.length <= 100); args.ids.forEach(opaqueId); }
    const connection = await this.connect();
    let ids = args.ids;
    let scope = 'requested_ids';
    if (ids === undefined) {
      try {
        ids = checkedProjectIds(await this.call(connection, 'ListProjects', {}));
        scope = 'all_local_projects';
      } catch (error) {
        if (error instanceof SessionError && error.code === 'RPC_REJECTED') {
          ids = [...new Set(Object.values(await this.allSummaries(connection)).map(summary => summary.project_id).filter(Boolean))];
          scope = 'projects_referenced_by_session_summaries';
        } else {
          throw error;
        }
      }
    }
    const projects = [];
    for (let index = 0; index < ids.length; index += 100) {
      projects.push(...checkedProjects(await this.call(connection, 'ReadProjects', { ids: ids.slice(index, index + 100) })));
    }
    return {
      scope,
      projects: projects.map(project => ({
        project_id: project.id,
        name: project.name,
        archived: project.archived ?? false,
        workspace_uris: extractProjectWorkspaceUris(project),
      })),
    };
  }

  async createProject(args) {
    fields(args, ['request_id', 'name', 'workspace_path', 'workspace_mode', 'git_repo_path', 'branch', 'init_git'], ['request_id', 'name', 'workspace_path']);
    argument(typeof args.request_id === 'string' && UUID.test(args.request_id), 'request_id must be a fresh UUID, retained for recovery.');
    title(args.name);
    const workspaceMode = args.workspace_mode ?? 'existing';
    argument(WORKSPACE_MODES.includes(workspaceMode), `workspace_mode must be one of: ${WORKSPACE_MODES.join(', ')}.`);
    argument(args.init_git === undefined || typeof args.init_git === 'boolean', 'init_git must be a boolean.');
    const key = `project:${args.request_id.toLowerCase()}`;
    const projectId = args.request_id.toLowerCase();
    const signature = JSON.stringify({
      request_id: projectId,
      name: args.name,
      workspace_path: args.workspace_path,
      workspace_mode: workspaceMode,
      git_repo_path: args.git_repo_path ?? null,
      branch: args.branch ?? null,
      init_git: args.init_git ?? false,
    });
    const prior = this.attempts.get(key);
    if (prior) { argument(prior.signature === signature, 'A request ID cannot be reused with different project arguments.'); return prior.result; }
    this.beginWrite();
    let phase = 'preflight';
    let createConfirmed = false;
    let mutated = false;
    let workspace = null;
    try {
      const connection = await this.connect();
      const existing = checkedProjects(await this.call(connection, 'ReadProjects', { ids: [projectId] }));
      if (existing.some(project => project.id === projectId)) {
        throw new SessionError('ID_CONFLICT', 'request_id already identifies an existing desktop project. Choose a fresh UUID.');
      }
      phase = 'workspace';
      workspace = await this.workspacePrep({
        workspace_path: args.workspace_path,
        workspace_mode: workspaceMode,
        git_repo_path: args.git_repo_path,
        branch: args.branch,
        init_git: args.init_git ?? false,
      });
      phase = 'create_project';
      mutated = true;
      const pending = {
        status: 'unknown',
        request_id: projectId,
        project_id: null,
        recovery_project_id: projectId,
        name: args.name,
        workspace_path: workspace.workspace_path,
        workspace_uri: workspace.workspace_uri,
        workspace_mode: workspace.workspace_mode,
        workspace_created: workspace.workspace_created,
        is_git_repo: workspace.is_git_repo,
        git_branch: workspace.git_branch,
        phase,
        retry_allowed: false,
        ui_visible: 'unverified',
      };
      this.attempts.set(key, { signature, result: pending });
      const resource = workspace.is_git_repo
        ? { gitFolder: { folderUri: workspace.workspace_uri, ...(workspace.git_branch ? { defaultBranch: workspace.git_branch } : {}) } }
        : { folderUri: workspace.workspace_uri };
      const created = await this.call(connection, 'CreateProject', {
        project: {
          id: projectId,
          name: args.name,
          projectResources: { resources: [resource] },
          isWorkspaceOnly: false,
          settings: {},
        },
      });
      schema(object(created));
      if (created.project !== undefined) {
        schema(object(created.project) && created.project.id === projectId);
      }
      createConfirmed = true;
      phase = 'readback';
      const readback = checkedProjects(await this.call(connection, 'ReadProjects', { ids: [projectId] }));
      const found = readback.find(project => project.id === projectId);
      let verified = false;
      if (found && !found.archived && found.name === args.name) {
        try {
          const uris = await projectWorkspaceUris(found);
          verified = uris.includes(workspace.workspace_uri);
        } catch {
          verified = false;
        }
      }
      const result = {
        ...pending,
        status: verified ? 'created' : 'partial',
        project_id: projectId,
        phase,
        summary_verified: verified,
      };
      this.attempts.set(key, { signature, result });
      return result;
    } catch (error) {
      if (!mutated) throw error;
      const result = {
        status: createConfirmed ? 'partial' : 'unknown',
        request_id: projectId,
        project_id: createConfirmed ? projectId : null,
        recovery_project_id: projectId,
        name: args.name,
        workspace_path: workspace?.workspace_path ?? null,
        workspace_uri: workspace?.workspace_uri ?? null,
        workspace_mode: workspace?.workspace_mode ?? workspaceMode,
        workspace_created: workspace?.workspace_created ?? false,
        is_git_repo: workspace?.is_git_repo ?? false,
        git_branch: workspace?.git_branch ?? null,
        phase,
        retry_allowed: false,
        ui_visible: 'unverified',
        error: safeError(error),
      };
      this.attempts.set(key, { signature, result });
      return result;
    } finally {
      this.writing = false;
    }
  }

  async models(args = {}) {
    fields(args, []);
    const connection = await this.connect();
    const { models, defaultModel } = checkedModels(await this.call(connection, 'GetCascadeModelConfigData', {}));
    return {
      desktop_version: connection.version,
      default_model_id: defaultModel?.modelId ?? null,
      total: models.length,
      models: models.map(item => ({
        model_id: item.modelId,
        label: item.label,
        is_default: item.modelId === defaultModel?.modelId,
      })),
    };
  }

  async trajectory(connection, sessionId) {
    return checkedTrajectory(await this.call(connection, 'GetCascadeTrajectory', {
      cascadeId: sessionId, trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI',
    }), sessionId);
  }

  async send(args) {
    fields(args, ['request_id', 'session_id', 'message', 'model', 'allow_tools', 'delivery'], ['request_id', 'session_id', 'message']);
    argument(typeof args.request_id === 'string' && UUID.test(args.request_id), 'Retain a fresh UUID request_id for this message.');
    opaqueId(args.session_id);
    argument(typeof args.message === 'string' && args.message.trim().length > 0 && args.message.length <= 100000 && !args.message.includes('\0'), 'message must contain 1 to 100000 characters without NUL.');
    if (args.model !== undefined) argument(typeof args.model === 'string' && args.model.length > 0 && args.model.length <= 200 && !/[\x00-\x1f\x7f]/.test(args.model), 'model must be a live model ID.');
    argument(args.allow_tools === undefined || typeof args.allow_tools === 'boolean');
    const delivery = args.delivery ?? 'when_idle';
    argument(['when_idle', 'interrupt'].includes(delivery), 'delivery must be when_idle or interrupt.');
    const key = `send:${args.request_id.toLowerCase()}`;
    const signature = JSON.stringify([args.session_id, args.message, args.model ?? null, args.allow_tools ?? null, delivery]);
    const prior = this.attempts.get(key);
    if (prior) { argument(prior.signature === signature, 'Do not change arguments for an existing message request ID.'); return prior.result; }
    this.beginWrite(); let pending;
    try {
      const connection = await this.connect();
      const summary = await this.summaryById(connection, args.session_id);
      if (!summary) throw new SessionError('NOT_FOUND', 'Desktop session was not found.');
      argument(summary.top_level && summary.sidebar_candidate, 'Send only to an active local top-level desktop session, not a subagent or CLI conversation.');
      const before = await this.trajectory(connection, args.session_id);
      const running = before.runStatus !== 'IDLE';
      const model = running && args.model === undefined ? null : selectedModel(await this.call(connection, 'GetCascadeModelConfigData', {}), args.model);
      const plannerConfig = { ...(model ? { planModel: model.modelOrAlias.model, requestedModel: model.modelOrAlias } : {}),
        ...(args.allow_tools === undefined ? {} : { toolConfig: { forceDisableToolCalling: !args.allow_tools } }) };
      const configure = Object.keys(plannerConfig).length > 0;
      pending = { status: 'unknown', request_id: args.request_id.toLowerCase(), session_id: args.session_id,
        from_step: before.count, model: model?.modelId ?? null, allow_tools: args.allow_tools ?? null,
        configuration: configure ? (running ? 'updated' : 'selected') : 'preserved', delivery, run_status_before: before.runStatus, retry_allowed: false,
        next_action: 'query_reply', reply_query: { session_id: args.session_id, from_step: before.count, message_sha256: digest(args.message) } };
      // Reserve before the only send attempt. The backend has no checked message idempotency key.
      this.attempts.set(key, { signature, result: pending });
      const response = await this.call(connection, 'SendUserCascadeMessage', {
        cascadeId: args.session_id, items: [{ text: args.message }],
        deliveryStrategy: delivery === 'interrupt' ? 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION' : 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',
        ...(configure ? { cascadeConfig: { plannerConfig, ...(!running ? { executorConfig: { useCoreDirect: true } } : {}) } } : {}),
      });
      schema(object(response) && Object.keys(response).length === 0);
      const result = { ...pending, status: 'accepted' };
      this.attempts.set(key, { signature, result }); return result;
    } catch (error) {
      if (!pending) throw error;
      const result = { ...pending, error: safeError(error) };
      this.attempts.set(key, { signature, result }); return result;
    } finally { this.writing = false; }
  }

  async reply(args) {
    fields(args, ['session_id', 'from_step', 'message_sha256'], ['session_id', 'from_step', 'message_sha256']); opaqueId(args.session_id);
    argument(Number.isInteger(args.from_step) && args.from_step >= 0, 'Copy from_step from the send result; never guess it.');
    argument(typeof args.message_sha256 === 'string' && /^[0-9a-f]{64}$/.test(args.message_sha256), 'Copy message_sha256 from send.reply_query.');
    const connection = await this.connect();
    const summary = await this.summaryById(connection, args.session_id);
    if (!summary) throw new SessionError('NOT_FOUND', 'Desktop session was not found.');
    argument(summary.top_level, 'Query replies only for independent top-level sessions.');
    const trajectory = await this.trajectory(connection, args.session_id);
    argument(args.from_step <= trajectory.count, 'from_step is beyond the current history. Keep the original send result and query again later.');
    const newSteps = trajectory.steps.slice(args.from_step);
    const matchingInputs = newSteps.filter(step => step.userInput && digest(step.userText) === args.message_sha256);
    const inputIndex = newSteps.findIndex(step => step.userInput && digest(step.userText) === args.message_sha256);
    // A running prior turn can finish after from_step. It is not this queued/corrective message's reply.
    const steps = inputIndex < 0 ? [] : newSteps.slice(inputIndex);
    const inputs = steps.filter(step => step.userInput).length;
    const responses = steps.filter(step => step.text).map(step => ({ text: step.text, complete: step.status === 'DONE' }));
    const failed = steps.some(step => ['ERROR', 'CANCELED', 'INTERRUPTED', 'INVALID'].includes(step.status));
    const completed = inputs === 1 && !failed && trajectory.runStatus === 'IDLE' &&
      responses.length > 0 && responses.every(reply => reply.complete) &&
      steps.every(step => ['DONE', 'CLEARED'].includes(step.status));
    const unknown = inputs > 1 || matchingInputs.length > 1 || trajectory.runStatus === 'UNSPECIFIED';
    const status = unknown ? 'unknown' : failed ? 'failed' : completed ? 'completed' : 'waiting';
    return { status, session_id: args.session_id, from_step: args.from_step, next_step: trajectory.count,
      run_status: trajectory.runStatus, user_input_observed: inputIndex >= 0, responses,
      retry_allowed: false, next_action: status === 'waiting' ? 'query_reply' : status === 'completed' ? 'report_reply' : 'report_status',
      ...(unknown ? { reason: inputs > 1 || matchingInputs.length > 1 ? 'Additional user inputs followed this message; response ownership is ambiguous. Inspect the session to decide next action.' : 'Desktop run state is unspecified.' } : {}),
      ...(status === 'waiting' ? { poll_after_ms: 3000 } : {}) };
  }

  async stop(args) {
    fields(args, ['request_id', 'session_id', 'kill_background_tasks'], ['request_id', 'session_id']);
    argument(typeof args.request_id === 'string' && UUID.test(args.request_id)); opaqueId(args.session_id);
    const killBackgroundTasks = args.kill_background_tasks ?? false; argument(typeof killBackgroundTasks === 'boolean');
    const key = `stop:${args.request_id.toLowerCase()}`;
    const signature = JSON.stringify([args.session_id, killBackgroundTasks]);
    const prior = this.attempts.get(key);
    if (prior) { argument(prior.signature === signature, 'Do not change arguments for an existing stop request ID.'); return prior.result; }
    this.beginWrite(); let pending;
    try {
      const connection = await this.connect();
      const summary = await this.summaryById(connection, args.session_id);
      if (!summary) throw new SessionError('NOT_FOUND', 'Desktop session was not found.');
      argument(summary.top_level, 'This adapter stops independent top-level sessions, not subagent trees.');
      pending = { status: 'unknown', request_id: args.request_id.toLowerCase(), session_id: args.session_id,
        kill_background_tasks: killBackgroundTasks, retry_allowed: false,
        next_action: 'query_session', session_query: { session_id: args.session_id, include_runtime: true } };
      this.attempts.set(key, { signature, result: pending });
      const canceled = await this.call(connection, 'CancelCascadeInvocation', {
        cascadeId: args.session_id, killBackgroundTasks, notifyParent: false,
      });
      schema(object(canceled) && Object.keys(canceled).length === 0);
      const after = await this.trajectory(connection, args.session_id);
      const result = { ...pending, status: 'stop_requested', run_status_after: after.runStatus,
        model_idle_observed: after.runStatus === 'IDLE' };
      this.attempts.set(key, { signature, result }); return result;
    } catch (error) {
      if (!pending) throw error;
      const result = { ...pending, error: safeError(error) };
      this.attempts.set(key, { signature, result }); return result;
    } finally { this.writing = false; }
  }

  beginWrite() {
    if (!this.allowWrites) throw new SessionError('WRITES_DISABLED', 'Start the server with --allow-writes only after authorizing desktop mutations.');
    if (this.writing) throw new SessionError('WRITE_BUSY', 'Another session write is in progress.');
    this.writing = true;
  }

  async create(args) {
    fields(args, ['request_id', 'title', 'workspace_path', 'project_id', 'workspace_mode', 'git_repo_path', 'branch', 'init_git'], ['request_id', 'title']);
    argument(typeof args.request_id === 'string' && UUID.test(args.request_id), 'request_id must be a fresh UUID, retained for recovery.');
    title(args.title);
    argument(!(args.workspace_path !== undefined && args.project_id !== undefined), 'Choose a workspace path or an existing project.');
    if (args.project_id !== undefined) {
      opaqueId(args.project_id);
      argument(args.workspace_mode === undefined && args.git_repo_path === undefined && args.branch === undefined && args.init_git === undefined,
        'workspace_mode, git_repo_path, branch, and init_git cannot be combined with project_id.');
    }
    if (args.workspace_path === undefined) {
      argument(args.workspace_mode === undefined && args.git_repo_path === undefined && args.branch === undefined && args.init_git === undefined,
        'workspace_path is required when configuring workspace_mode, git_repo_path, branch, or init_git.');
    }
    const key = args.request_id.toLowerCase(); const signature = JSON.stringify(args);
    const prior = this.attempts.get(key);
    if (prior) { argument(prior.signature === signature, 'A request ID cannot be reused with different arguments.'); return prior.result; }
    this.beginWrite();
    let phase = 'preflight'; let startConfirmed = false; let mutated = false;
    let preparedWorkspace = null;
    try {
      const connection = await this.connect();
      const before = await this.summaries(connection);
      if (before[key]) throw new SessionError('ID_CONFLICT', 'request_id already identifies a desktop session. Choose a fresh ID only for an intentional new creation.');
      let workspaceUris = [];
      let projectEnvConfig;
      if (args.workspace_path !== undefined) {
        if (args.workspace_mode === undefined && args.git_repo_path === undefined && args.branch === undefined && args.init_git === undefined) {
          workspaceUris = [await localDirectory(args.workspace_path)];
        } else {
          preparedWorkspace = await this.workspacePrep({
            workspace_path: args.workspace_path,
            workspace_mode: args.workspace_mode ?? 'existing',
            git_repo_path: args.git_repo_path,
            branch: args.branch,
            init_git: args.init_git ?? false,
          });
          workspaceUris = [preparedWorkspace.workspace_uri];
        }
      }
      if (args.project_id !== undefined) {
        const projects = checkedProjects(await this.call(connection, 'ReadProjects', { ids: [args.project_id] }));
        const project = projects.find(project => project.id === args.project_id);
        argument(project && !project.archived, 'Choose an existing active project.');
        workspaceUris = await projectWorkspaceUris(project);
        projectEnvConfig = { projectId: args.project_id, defaultProjectEnvironment: {} };
      }
      phase = 'start'; mutated = true;
      const pending = { status: 'unknown', request_id: key, session_id: null, recovery_session_id: key,
        phase, retry_allowed: false, ui_visible: 'unverified' };
      this.attempts.set(key, { signature, result: pending });
      const started = await this.call(connection, 'StartCascade', {
        cascadeId: key, source: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
        workspaceUris: projectEnvConfig ? [] : workspaceUris, overrideWorkspaceUris: [],
        ...(projectEnvConfig ? { projectEnvConfig } : {}),
      });
      schema(started.cascadeId === key); startConfirmed = true;
      if (projectEnvConfig) schema(object(started.projectEnvInfo));
      if (started.projectEnvInfo !== undefined) {
        schema(object(started.projectEnvInfo));
        const info = started.projectEnvInfo;
        schema(info.environmentId === undefined || typeof info.environmentId === 'string');
        schema(info.workspaceUris === undefined || (Array.isArray(info.workspaceUris) && info.workspaceUris.every(uri => typeof uri === 'string')));
        // Never manufacture a successful project association when the returned folders disagree.
        if (projectEnvConfig) {
          const returned = await Promise.all((info.workspaceUris ?? []).map(async uri => {
            let url;
            try { url = new URL(uri); } catch { schema(false); }
            schema(url.protocol === 'file:' && !url.host && !url.search && !url.hash);
            return localDirectory(fileURLToPath(url));
          }));
          schema(JSON.stringify(returned.sort()) === JSON.stringify([...workspaceUris].sort()));
        }
      }
      phase = 'summary';
      const now = new Date().toISOString();
      const written = await this.call(connection, 'JetboxWriteSummary', { cascadeId: key, summary: {
        summary: args.title, workspaces: workspaceUris.map(uri => ({ workspaceFolderAbsoluteUri: uri })),
        createdTime: now, lastUserInputTime: now,
        trajectoryMetadata: { workspaceUris, ...(args.project_id ? { projectId: args.project_id } : {}),
          ...(started.projectEnvInfo?.environmentId ? { environmentId: started.projectEnvInfo.environmentId } : {}) },
      } });
      schema(Object.keys(written).length === 0);
      phase = 'annotations';
      const annotated = await this.call(connection, 'UpdateConversationAnnotations', {
        cascadeIds: [key], annotations: { title: args.title, lastUserViewTime: now }, mergeAnnotations: true,
      });
      schema(Object.keys(annotated).length === 0);
      phase = 'readback';
      const summary = (await this.summaries(connection))[key];
      const verified = !!summary && summary.top_level && summary.sidebar_candidate && summary.title === args.title &&
        summary.project_id === (args.project_id ?? null);
      const result = { status: verified ? 'created' : 'partial', request_id: key, session_id: key,
        recovery_session_id: key, phase, summary_verified: verified, ui_visible: 'unverified', retry_allowed: false,
        ...(preparedWorkspace ? {
          workspace_path: preparedWorkspace.workspace_path,
          workspace_uri: preparedWorkspace.workspace_uri,
          workspace_mode: preparedWorkspace.workspace_mode,
          workspace_created: preparedWorkspace.workspace_created,
          git_branch: preparedWorkspace.git_branch,
        } : {}) };
      this.attempts.set(key, { signature, result }); return result;
    } catch (error) {
      if (!mutated) throw error;
      const result = { status: startConfirmed ? 'partial' : 'unknown', request_id: key,
        session_id: startConfirmed ? key : null, recovery_session_id: key, phase,
        retry_allowed: false, ui_visible: 'unverified',
        error: safeError(error) };
      this.attempts.set(key, { signature, result }); return result;
    } finally { this.writing = false; }
  }

  async rename(args) {
    fields(args, ['session_id', 'title'], ['session_id', 'title']); opaqueId(args.session_id); title(args.title);
    this.beginWrite(); let mutated = false;
    try {
      const connection = await this.connect();
      const before = await this.summaryById(connection, args.session_id);
      if (!before) throw new SessionError('NOT_FOUND', 'Desktop session was not found.');
      argument(before.top_level, 'Only independent top-level sessions can be renamed.');
      mutated = true;
      const result = await this.call(connection, 'UpdateConversationAnnotations', {
        cascadeIds: [args.session_id], annotations: { title: args.title }, mergeAnnotations: true,
      });
      schema(Object.keys(result).length === 0);
      const after = await this.summaryById(connection, args.session_id);
      return { status: after?.title === args.title ? 'renamed' : 'partial', session_id: args.session_id,
        summary_verified: after?.title === args.title, ui_visible: 'unverified', retry_allowed: false };
    } catch (error) {
      if (!mutated) throw error;
      return { status: 'unknown', session_id: args.session_id, retry_allowed: false, ui_visible: 'unverified', error: safeError(error) };
    } finally { this.writing = false; }
  }
}

export function safeError(error) {
  return error instanceof SessionError ? { code: error.code, message: error.message } :
    { code: 'INTERNAL_ERROR', message: 'Session operation failed. Raw desktop/process errors are suppressed.' };
}
