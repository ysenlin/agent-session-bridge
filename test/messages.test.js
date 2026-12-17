import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionAdapter } from '../src/sessions.js';
import { SessionError } from '../src/rpc.js';
import { createHash } from 'node:crypto';

const sessionId = 'synthetic-session';
const requestId = '33333333-3333-4333-8333-333333333333';
const args = { request_id: requestId, session_id: sessionId, message: 'Synthetic prompt' };
const input = (text = args.message) => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }] } });
const hash = text => createHash('sha256').update(text).digest('hex');
const queryArgs = () => ({ session_id: sessionId, from_step: 0, message_sha256: hash(args.message) });
const response = (text, status = 'DONE') => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
  status: `CORTEX_STEP_STATUS_${status}`, plannerResponse: { response: text, thinking: 'private reasoning' } });
function fixture() {
  const calls = [];
  const state = { status: 'CASCADE_RUN_STATUS_IDLE', steps: [],
    summary: { trajectoryType: 'CORTEX_TRAJECTORY_TYPE_CASCADE' },
    models: { clientModelConfigs: [
      { modelId: 'synthetic-default', label: 'Synthetic default', modelOrAlias: { model: 'MODEL_SYNTHETIC' } },
      { modelId: 'synthetic-disabled', label: 'Disabled', modelOrAlias: { model: 'MODEL_DISABLED' }, disabled: true },
      { modelId: 'synthetic-other', label: 'Other', modelOrAlias: { model: 'MODEL_OTHER' } },
    ], defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_SYNTHETIC' } } } };
  const adapter = new SessionAdapter({ allowWrites: true, discovery: async () => ({ version: '2.19.1' }),
    call: async (_connection, method, body) => {
      calls.push({ method, body });
      if (method === state.fail) throw new SessionError('RPC_TIMEOUT', 'Synthetic timeout');
      if (method === 'GetAllCascadeTrajectories') return { trajectorySummaries: state.summary ? { [sessionId]: state.summary } : {} };
      if (method === 'GetConversation') throw new SessionError('RPC_REJECTED', 'Not found');
      if (method === 'GetCascadeModelConfigData') return state.models;
      if (method === 'GetCascadeTrajectory') return { status: state.status, numTotalSteps: state.count ?? state.steps.length,
        trajectory: { cascadeId: state.returnedId ?? sessionId, steps: structuredClone(state.steps) } };
      if (method === 'SendUserCascadeMessage') return state.sendResponse ?? {};
      if (method === 'CancelCascadeInvocation') { if (state.afterStop) state.status = state.afterStop; return {}; }
      throw new Error('Unexpected method');
    } });
  return { adapter, state, calls };
}

test('models lists enabled desktop models and identifies the default without exposing disabled ones', async () => {
  const f = fixture();
  const listed = await f.adapter.models();
  assert.equal(listed.desktop_version, '2.19.1');
  assert.equal(listed.default_model_id, 'synthetic-default');
  assert.equal(listed.total, 2);
  assert.deepEqual(listed.models, [
    { model_id: 'synthetic-default', label: 'Synthetic default', is_default: true },
    { model_id: 'synthetic-other', label: 'Other', is_default: false },
  ]);
  await assert.rejects(f.adapter.models({ extra: true }), { code: 'INVALID_ARGUMENT' });
});

test('idle send resolves a live default and records a baseline; replay sends only once', async () => {
  const f = fixture(); f.state.steps = [input(), response('Old reply')];
  const sent = await f.adapter.send(args);
  assert.equal(sent.status, 'accepted'); assert.equal(sent.model, 'synthetic-default');
  assert.deepEqual(sent.reply_query, { ...queryArgs(), from_step: 2 });
  assert.equal(sent.retry_allowed, false);
  const request = f.calls.find(call => call.method === 'SendUserCascadeMessage').body;
  assert.deepEqual(request.items, [{ text: args.message }]);
  assert.equal(request.deliveryStrategy, 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE');
  assert.equal(request.cascadeConfig.plannerConfig.toolConfig, undefined);
  assert.equal(request.cascadeConfig.executorConfig.useCoreDirect, true);
  assert.deepEqual(await f.adapter.send({ message: args.message, session_id: sessionId, request_id: requestId }), sent);
  assert.equal(f.calls.filter(call => call.method === 'SendUserCascadeMessage').length, 1);
  await assert.rejects(f.adapter.send({ ...args, message: 'Different' }), { code: 'INVALID_ARGUMENT' });
});

test('idle send accepts an explicit available model and authorized tool mode', async () => {
  const f = fixture();
  const result = await f.adapter.send({ ...args, model: 'synthetic-other', allow_tools: true });
  assert.equal(result.model, 'synthetic-other'); assert.equal(result.allow_tools, true);
  const config = f.calls.find(call => call.method === 'SendUserCascadeMessage').body.cascadeConfig;
  assert.equal(config.plannerConfig.planModel, 'MODEL_OTHER');
  assert.equal(config.plannerConfig.toolConfig.forceDisableToolCalling, false);
});

test('public model IDs may contain version dots unlike opaque session IDs', async () => {
  const f = fixture(); f.state.models.clientModelConfigs[0].modelId = 'synthetic-3.8-flash';
  assert.equal((await f.adapter.send({ ...args, model: 'synthetic-3.8-flash' })).model, 'synthetic-3.8-flash');
});

test('controller can deliberately change a running model or tool mode', async () => {
  const f = fixture(); f.state.status = 'CASCADE_RUN_STATUS_RUNNING';
  const sent = await f.adapter.send({ ...args, delivery: 'interrupt', model: 'synthetic-other', allow_tools: false });
  assert.equal(sent.configuration, 'updated');
  const config = f.calls.find(call => call.method === 'SendUserCascadeMessage').body.cascadeConfig;
  assert.equal(config.plannerConfig.planModel, 'MODEL_OTHER');
  assert.equal(config.plannerConfig.toolConfig.forceDisableToolCalling, true);
  assert.equal(config.executorConfig, undefined);
});

test('running tasks support queue or native correction while preserving active configuration', async () => {
  for (const [delivery, expected] of [['when_idle', 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE'], ['interrupt', 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION']]) {
    const f = fixture(); f.state.status = 'CASCADE_RUN_STATUS_RUNNING';
    const sent = await f.adapter.send({ ...args, delivery });
    assert.equal(sent.status, 'accepted'); assert.equal(sent.configuration, 'preserved');
    const request = f.calls.find(call => call.method === 'SendUserCascadeMessage').body;
    assert.equal(request.deliveryStrategy, expected); assert.equal(request.cascadeConfig, undefined);
    assert.ok(f.calls.every(call => call.method !== 'GetCascadeModelConfigData'));
    await assert.rejects(f.adapter.send({ ...args, delivery: delivery === 'interrupt' ? 'when_idle' : 'interrupt' }), { code: 'INVALID_ARGUMENT' });
  }
});

test('invalid arguments, disabled writes, wrong target/model/state fail before sending', async () => {
  const cases = [
    [f => { f.adapter.allowWrites = false; }, args, 'WRITES_DISABLED'],
    [() => {}, { ...args, message: ' ' }, 'INVALID_ARGUMENT'],
    [() => {}, { ...args, request_id: 'not-a-uuid' }, 'INVALID_ARGUMENT'],
    [() => {}, { ...args, delivery: 'kill' }, 'INVALID_ARGUMENT'],
    [() => {}, { ...args, model: 'synthetic-disabled' }, 'INVALID_ARGUMENT'],
    [f => { f.state.summary = undefined; }, args, 'NOT_FOUND'],
    [f => { f.state.summary.trajectoryMetadata = { parentConversationId: 'synthetic-parent' }; }, args, 'INVALID_ARGUMENT'],
    [f => { f.state.summary.source = 17; }, args, 'INVALID_ARGUMENT'],
    [f => { f.state.summary.annotations = { archived: true }; }, args, 'INVALID_ARGUMENT'],
    [f => { f.state.status = 'UNRECOGNIZED_STATUS'; }, args, 'SCHEMA_CHANGED'],
    [f => { f.state.returnedId = 'wrong-session'; }, args, 'SCHEMA_CHANGED'],
    [f => { f.state.fail = 'GetCascadeTrajectory'; }, args, 'RPC_TIMEOUT'],
  ];
  for (const [configure, value, code] of cases) {
    const f = fixture(); configure(f);
    await assert.rejects(f.adapter.send(value), { code });
    assert.ok(f.calls.every(call => call.method !== 'SendUserCascadeMessage'));
  }
});

test('uncertain sends retain the baseline and cache; they never resend', async () => {
  for (const configure of [f => { f.state.fail = 'SendUserCascadeMessage'; }, f => { f.state.sendResponse = { renamedField: true }; }]) {
    const f = fixture(); configure(f);
    const sent = await f.adapter.send(args);
    assert.equal(sent.status, 'unknown'); assert.equal(sent.from_step, 0); assert.equal(sent.next_action, 'query_reply');
    assert.equal(sent.retry_allowed, false); assert.deepEqual(await f.adapter.send(args), sent);
    assert.equal(f.calls.filter(call => call.method === 'SendUserCascadeMessage').length, 1);
  }
});

test('reply requires the new user input, a done response and idle runtime; excludes reasoning', async () => {
  const f = fixture(); const query = queryArgs();
  assert.equal((await f.adapter.reply(query)).status, 'waiting');
  f.state.steps = [response('Prior turn finishing')];
  assert.deepEqual((await f.adapter.reply(query)).responses, []);
  f.state.steps.push(input(), response('New partial', 'GENERATING'));
  f.state.status = 'CASCADE_RUN_STATUS_RUNNING';
  assert.equal((await f.adapter.reply(query)).status, 'waiting');
  f.state.steps[2] = response('New reply');
  assert.equal((await f.adapter.reply(query)).status, 'waiting');
  f.state.status = 'CASCADE_RUN_STATUS_IDLE';
  const reply = await f.adapter.reply(query);
  assert.equal(reply.status, 'completed'); assert.deepEqual(reply.responses, [{ text: 'New reply', complete: true }]);
  assert.doesNotMatch(JSON.stringify(reply), /private reasoning|Prior turn finishing/);
  f.state.steps.push({ type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_WAITING' });
  assert.equal((await f.adapter.reply(query)).status, 'waiting');
});

test('reply ignores prior-turn interruptions and reports current failure or ambiguous ownership', async () => {
  const f = fixture(); const query = queryArgs();
  f.state.steps = [response('Old canceled reply', 'INTERRUPTED'), input(), response('Correction reply')];
  assert.equal((await f.adapter.reply(query)).status, 'completed');
  f.state.steps[2] = response('Failed reply', 'ERROR');
  assert.equal((await f.adapter.reply(query)).status, 'failed');
  f.state.steps = [input(), response('First'), input(), response('Second')];
  assert.equal((await f.adapter.reply(query)).status, 'unknown');
});

test('reply rejects incomplete/mismatched schema and never sends or wakes a model', async () => {
  const f = fixture(); const query = queryArgs();
  await assert.rejects(f.adapter.reply({ session_id: sessionId }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.adapter.reply({ ...query, from_step: 3 }), { code: 'INVALID_ARGUMENT' });
  f.state.count = 2;
  await assert.rejects(f.adapter.reply(query), { code: 'SCHEMA_CHANGED' });
  f.state.count = undefined; f.state.status = 999;
  await assert.rejects(f.adapter.reply(query), { code: 'SCHEMA_CHANGED' });
  f.state.status = 1; f.state.steps = [{ ...input(), type: 14, status: 3 }, { type: 15, status: 3, plannerResponse: { response: 'Numeric enums' } }];
  assert.equal((await f.adapter.reply(query)).status, 'completed');
  assert.ok(f.calls.every(call => ['GetAllCascadeTrajectories', 'GetCascadeTrajectory'].includes(call.method)));
});

test('correction query matches its own prompt even when the earlier input was not yet persisted at send time', async () => {
  const f = fixture();
  f.state.steps = [input('Earlier pending prompt'), response('Old output'), input(), response('Corrective output')];
  const result = await f.adapter.reply(queryArgs());
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.responses, [{ text: 'Corrective output', complete: true }]);
  f.state.steps = [input('Earlier pending prompt'), response('Old output')];
  assert.equal((await f.adapter.reply(queryArgs())).status, 'waiting');
});

test('runtime inspection supplies task context without internal reasoning', async () => {
  const f = fixture();
  f.state.steps = [{ ...input(), userInput: { items: [{ text: 'Current task' }] } }, response('Visible answer'),
    { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_RUNNING' }];
  f.state.status = 'CASCADE_RUN_STATUS_RUNNING';
  const result = await f.adapter.get({ session_id: sessionId, include_runtime: true });
  assert.equal(result.runtime.run_status, 'RUNNING');
  assert.equal(result.runtime.last_user_message, 'Current task');
  assert.equal(result.runtime.last_model_response, 'Visible answer');
  assert.equal(result.runtime.recent_steps.at(-1).type, 'CORTEX_STEP_TYPE_RUN_COMMAND');
  assert.doesNotMatch(JSON.stringify(result), /private reasoning/);
  assert.ok(f.calls.every(call => ['GetAllCascadeTrajectories', 'GetCascadeTrajectory'].includes(call.method)));
});

test('native stop preserves background work unless explicitly requested and reports acknowledgement honestly', async () => {
  const f = fixture(); f.state.status = 'CASCADE_RUN_STATUS_RUNNING';
  const stopArgs = { request_id: requestId, session_id: sessionId };
  const result = await f.adapter.stop(stopArgs);
  assert.equal(result.status, 'stop_requested'); assert.equal(result.model_idle_observed, false);
  assert.deepEqual(result.session_query, { session_id: sessionId, include_runtime: true });
  assert.deepEqual(f.calls.find(call => call.method === 'CancelCascadeInvocation').body,
    { cascadeId: sessionId, killBackgroundTasks: false, notifyParent: false });
  assert.deepEqual(await f.adapter.stop(stopArgs), result);
  assert.equal(f.calls.filter(call => call.method === 'CancelCascadeInvocation').length, 1);
  await assert.rejects(f.adapter.stop({ ...stopArgs, kill_background_tasks: true }), { code: 'INVALID_ARGUMENT' });
  const kill = fixture(); kill.state.afterStop = 'CASCADE_RUN_STATUS_IDLE';
  assert.equal((await kill.adapter.stop({ ...stopArgs, kill_background_tasks: true })).model_idle_observed, true);
  assert.equal(kill.calls.find(call => call.method === 'CancelCascadeInvocation').body.killBackgroundTasks, true);
});

test('uncertain stop is not retried; disabled stop makes no RPC', async () => {
  const f = fixture(); f.state.fail = 'CancelCascadeInvocation';
  const stopArgs = { request_id: requestId, session_id: sessionId };
  assert.equal((await f.adapter.stop(stopArgs)).status, 'unknown');
  await f.adapter.stop(stopArgs);
  assert.equal(f.calls.filter(call => call.method === 'CancelCascadeInvocation').length, 1);
  const disabled = fixture(); disabled.adapter.allowWrites = false;
  await assert.rejects(disabled.adapter.stop(stopArgs), { code: 'WRITES_DISABLED' });
  assert.equal(disabled.calls.length, 0);
});
