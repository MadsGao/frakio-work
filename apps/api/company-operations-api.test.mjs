import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCompanyOperations, reconcileCompanyInbox, scheduleCompanyOperationRecovery } from './company/operations.mjs';
import { defaultCompanyPolicy } from './company/domain.mjs';
import { createRuntimeStore } from './runtime/store.mjs';

async function companyFixture(t, { model = 'model_test' } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-operations-'));
  const store = createRuntimeStore(path.join(root, 'frakio.db'));
  t.after(() => store.close());
  store.ensureCompany({ status: 'ready', policy: defaultCompanyPolicy('UTC') });
  store.updateCompany('company_default', { status: 'ready', policy: defaultCompanyPolicy('UTC') });
  const employees = {};
  for (const [slug, agentId] of [['chief_assistant', 'iris'], ['ceo', 'max'], ['recruiting_lead', 'freya']]) {
    store.ensureCompanyRole({ slug, name: slug, required: true });
    employees[agentId] = store.upsertEmployee({ agentId, name: agentId, role: slug, employmentStatus: 'active', profile: { model, capacity: 100 } });
    store.bindCompanyRole(slug, employees[agentId].id);
  }
  const state = {
    features: { companyAutonomyV1: true },
    agents: Object.keys(employees).map((id) => ({ id, name: id, model, runtimePolicy: { defaultRuntimeId: 'pi', allowedRuntimeIds: ['pi'], defaultHarnessId: 'native' } })),
    threads: [],
  };
  return { store, state, employees };
}

test('company events enqueue one durable outbox record and stale claims recover', async (t) => {
  const { store } = await companyFixture(t);
  const event = store.appendCompanyEvent({ idempotencyKey: 'goal-confirmed-once', type: 'company.goal.confirmed', aggregateType: 'goal', aggregateId: 'goal-1' });
  store.appendCompanyEvent({ idempotencyKey: 'goal-confirmed-once', type: 'company.goal.confirmed', aggregateType: 'goal', aggregateId: 'goal-1' });
  assert.equal(store.listOutboxEvents({ topic: 'company.goal.confirmed' }).length, 1);
  const first = store.claimOutboxEvents({ now: '2030-01-01T00:00:00.000Z', staleBefore: '2029-12-31T23:55:00.000Z' });
  assert.equal(first.length, 1);
  assert.equal(first[0].payload.eventId, event.id);
  const recovered = store.claimOutboxEvents({ now: '2030-01-01T00:10:00.000Z', staleBefore: '2030-01-01T00:05:00.000Z' });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].id, first[0].id);
  assert.equal(recovered[0].attempts, 2);
});

test('goal confirmation wakes the bound CEO once and projects idempotent inbox state', async (t) => {
  const { store, state } = await companyFixture(t);
  const calls = [];
  const operations = createCompanyOperations({
    store,
    readState: async () => state,
    ensureThread: async () => ({ id: 'company-operations-thread' }),
    invokeRun: async (threadId, body) => { calls.push({ threadId, body }); return { status: 202, payload: { runId: 'run-max-1' } }; },
  });
  store.appendCompanyEvent({ idempotencyKey: 'goal-confirmed-wake', type: 'company.goal.confirmed', aggregateType: 'goal', aggregateId: 'goal-1', payload: { title: '独立站', sourceThreadId: '' } });
  const result = await operations.drain();
  assert.deepEqual(result, { claimed: 1, processed: 1, delayed: 0, busy: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.targetAgentId, 'max');
  assert.match(calls[0].body.message, /制定可审批的项目/);
  assert.equal(store.listOutboxEvents({ status: 'processed' }).length, 1);
  await operations.drain();
  assert.equal(calls.length, 1);
  assert.equal(store.listInboxItems().filter((item) => item.idempotencyKey === 'company-goal-confirmed:goal-1').length, 1);
});

test('project confirmation prepares one launch operation when the outbox is drained repeatedly', async (t) => {
  const { store, state } = await companyFixture(t);
  const launches = [];
  const operations = createCompanyOperations({
    store,
    readState: async () => state,
    ensureThread: async () => ({ id: 'company-operations-thread' }),
    invokeRun: async () => { throw new Error('project confirmation uses the dedicated launch path'); },
    prepareProjectLaunch: async (projectId, options) => {
      launches.push({ projectId, options });
      return { projectId, status: 'running', phase: 'dispatched' };
    },
  });
  store.appendCompanyEvent({ idempotencyKey: 'project-confirmed-launch-once', type: 'company.project.confirmed', aggregateType: 'project', aggregateId: 'project-launch-once' });
  const first = await operations.drain();
  const second = await operations.drain();
  assert.deepEqual(first, { claimed: 1, processed: 1, delayed: 0, busy: false });
  assert.deepEqual(second, { claimed: 0, processed: 0, delayed: 0, busy: false });
  assert.equal(launches.length, 1);
  assert.equal(launches[0].projectId, 'project-launch-once');
});

test('lead review wakes Max for one short final audit in the project thread', async (t) => {
  const { store, state, employees } = await companyFixture(t);
  const project = store.createCompanyProject({ title: '待终审项目', status: 'lead_review', lifecycleVersion: 2, leadEmployeeId: employees.iris.id, threadId: 'project-review-thread' });
  state.threads.push({ id: 'project-review-thread', archivedAt: null });
  const calls = [];
  const operations = createCompanyOperations({
    store,
    readState: async () => state,
    ensureThread: async () => ({ id: 'fallback-thread' }),
    invokeRun: async (threadId, body) => { calls.push({ threadId, body }); return { status: 202, payload: { runId: 'max-review-run' } }; },
  });
  store.appendCompanyEvent({ idempotencyKey: 'lead-review-wake-max', type: 'company.project.lead_review_requested', aggregateType: 'project', aggregateId: project.id, payload: { sourceThreadId: 'project-review-thread' } });
  const result = await operations.drain();
  assert.equal(result.processed, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].threadId, 'project-review-thread');
  assert.equal(calls[0].body.targetAgentId, 'max');
  assert.equal(calls[0].body._companyOperation.topic, 'company.project.lead_review_requested');
  assert.equal(calls[0].body._companyOperation.aggregateId, project.id);
  assert.match(calls[0].body.message, new RegExp(`当前项目修订号为 ${project.revision}`));
  assert.match(calls[0].body.message, /先调用项目状态工具执行 max-review/);
  assert.match(calls[0].body.message, /根据工具返回的新修订号再执行 publish/);
  assert.match(calls[0].body.message, /需要返工时调用 revise/);
});

test('a failed native session requeues its company wake once', async (t) => {
  const { store } = await companyFixture(t);
  const run = {
    id: 'run-stale-session',
    metadata: {
      companyOperation: {
        eventId: 'event-lead-review',
        topic: 'company.project.lead_review_requested',
        aggregateType: 'project',
        aggregateId: 'project-review',
        payload: { eventId: 'event-lead-review', sourceThreadId: 'thread-review' },
        retryCount: 0,
      },
    },
  };
  const queued = scheduleCompanyOperationRecovery(store, run, 'No conversation found with session ID: stale', { retryMs: 0 });
  const duplicate = scheduleCompanyOperationRecovery(store, run, 'No conversation found with session ID: stale', { retryMs: 0 });
  assert.equal(queued.id, duplicate.id);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.payload.wakeRetryCount, 1);
  assert.equal(queued.payload.sourceThreadId, 'thread-review');
  assert.equal(scheduleCompanyOperationRecovery(store, { ...run, metadata: { companyOperation: { ...run.metadata.companyOperation, retryCount: 1 } } }, 'still stale'), null);
});

test('company operations exposes meaningful events to the knowledge projection', async (t) => {
  const { store, state } = await companyFixture(t);
  const projected = [];
  const operations = createCompanyOperations({
    store,
    readState: async () => state,
    ensureThread: async () => ({ id: 'company-operations-thread' }),
    invokeRun: async () => ({ status: 202, payload: {} }),
    onKnowledgeEvent: async (event) => { projected.push(event.topic || event.type); },
  });
  store.appendCompanyEvent({ idempotencyKey: 'project-started-knowledge', type: 'company.project.started', aggregateType: 'project', aggregateId: 'project-1' });
  await operations.drain({ wakeAgents: false });
  assert.deepEqual(projected, ['company.project.started']);
  await operations.drain({ wakeAgents: false });
  assert.deepEqual(projected, ['company.project.started']);
});

test('busy agents are delayed without duplicate runs and retry after becoming idle', async (t) => {
  const { store, state } = await companyFixture(t);
  const originalListRuns = store.listRuns;
  let busy = true;
  store.listRuns = () => busy ? [{ id: 'active-run', status: 'running' }] : [];
  const calls = [];
  const operations = createCompanyOperations({
    store, readState: async () => state, ensureThread: async () => ({ id: 'ops-thread' }),
    invokeRun: async (_threadId, body) => { calls.push(body); return { status: 202, payload: { runId: 'run-after-idle' } }; },
  });
  store.appendCompanyEvent({ idempotencyKey: 'busy-goal', type: 'company.goal.confirmed', aggregateType: 'goal', aggregateId: 'goal-busy' });
  const delayed = await operations.drain();
  assert.equal(delayed.delayed, 1);
  assert.equal(calls.length, 0);
  const queued = store.listOutboxEvents({ status: 'queued' })[0];
  assert.match(queued.lastError, /COMPANY_AGENT_BUSY/);
  assert.equal(store.getInboxItemByIdempotencyKey(`company-operation-blocked:${queued.payload.eventId}`).actionRequired, false);
  busy = false;
  store.listRuns = originalListRuns;
  store.failOutboxEvent(queued.id, queued.lastError, { retryAt: new Date(0).toISOString() });
  const retried = await operations.drain();
  assert.equal(retried.processed, 1);
  assert.equal(calls.length, 1);
  assert.ok(store.getInboxItemByIdempotencyKey(`company-operation-blocked:${queued.payload.eventId}`).resolvedAt);
});

test('missing model creates an actionable configuration reminder and preserves the event for retry', async (t) => {
  const { store, state } = await companyFixture(t, { model: '' });
  const operations = createCompanyOperations({
    store, readState: async () => state, ensureThread: async () => ({ id: 'ops-thread' }),
    invokeRun: async () => { throw new Error('must not run'); },
  });
  store.appendCompanyEvent({ idempotencyKey: 'model-missing-goal', type: 'company.goal.confirmed', aggregateType: 'goal', aggregateId: 'goal-model' });
  const result = await operations.drain();
  assert.equal(result.delayed, 1);
  const queued = store.listOutboxEvents({ status: 'queued' })[0];
  assert.match(queued.lastError, /COMPANY_AGENT_MODEL_REQUIRED/);
  const item = store.getInboxItemByIdempotencyKey(`company-operation-blocked:${queued.payload.eventId}`);
  assert.equal(item.actionRequired, true);
  assert.equal(item.metadata.code, 'COMPANY_AGENT_MODEL_REQUIRED');
});

test('pending company entities reconcile into one inbox item each after upgrade', async (t) => {
  const { store } = await companyFixture(t);
  const goal = store.createCompanyGoal({ title: '待确认目标', status: 'pending_confirmation', sourceThreadId: 'thread-source' });
  const project = store.createCompanyProject({ title: '待批准项目', status: 'pending_confirmation' });
  const request = store.createRecruitmentRequest({ idempotencyKey: 'pending-hire', title: '招募设计师', role: '设计师', status: 'pending_approval' });
  reconcileCompanyInbox(store);
  reconcileCompanyInbox(store);
  assert.equal(store.listInboxItems().filter((item) => item.actionRequired).length, 3);
  assert.ok(store.getInboxItemByIdempotencyKey(`company-goal-confirm:${goal.id}`));
  assert.ok(store.getInboxItemByIdempotencyKey(`company-project-approval:${project.id}`));
  assert.ok(store.getInboxItemByIdempotencyKey(`company-recruitment-approval:${request.id}`));
});

test('completed projects request evidence-backed CV drafts from each project employee once', async (t) => {
  const { store, state, employees } = await companyFixture(t);
  const project = store.createCompanyProject({ title: '已完成项目', status: 'completed', leadEmployeeId: employees.max.id });
  store.upsertProjectMembership({ projectId: project.id, employeeId: employees.max.id, role: 'lead', status: 'active' });
  store.upsertProjectMembership({ projectId: project.id, employeeId: employees.iris.id, role: 'member', status: 'active' });
  const event = store.appendCompanyEvent({ idempotencyKey: 'project-completed-cv', type: 'company.project.completed', aggregateType: 'project', aggregateId: project.id });
  const operations = createCompanyOperations({ store, readState: async () => state, ensureThread: async () => ({ id: 'ops-thread' }), invokeRun: async () => ({ status: 202, payload: {} }) });
  await operations.processEvent({ ...event, topic: event.type, payload: { ...event.payload, eventId: event.id } }, { wakeAgents: false });
  await operations.processEvent({ ...event, topic: event.type, payload: { ...event.payload, eventId: event.id } }, { wakeAgents: false });
  const requests = store.companyEventsAfter(0, { limit: 100 }).filter((item) => item.type === 'company.employee.experience.requested');
  assert.deepEqual(requests.map((item) => item.payload.employeeId).sort(), [employees.iris.id, employees.max.id].sort());
});

test('experience verification tells the project lead which employee owns the draft', async (t) => {
  const { store, state, employees } = await companyFixture(t);
  const calls = [];
  const project = store.createCompanyProject({ title: '经历验证项目', status: 'completed', leadEmployeeId: employees.max.id });
  store.createEmployeeExperience({
    id: 'experience-owner-context', employeeId: employees.iris.id, projectId: project.id,
    status: 'pending_verification', title: '待验证经历', summary: '包含真实交付证据。', evidence: [{ type: 'task', id: 'task-owner-context' }],
  });
  const event = store.appendCompanyEvent({
    idempotencyKey: 'experience-submitted-owner-context',
    type: 'company.employee.experience.submitted',
    aggregateType: 'employee_experience',
    aggregateId: 'experience-owner-context',
    payload: { projectId: project.id, employeeId: employees.iris.id },
  });
  const operations = createCompanyOperations({
    store,
    readState: async () => state,
    ensureThread: async () => ({ id: 'ops-thread' }),
    invokeRun: async (threadId, body) => { calls.push({ threadId, body }); return { status: 202, payload: { runId: 'verify-run' } }; },
  });
  await operations.drain();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.targetAgentId, 'max');
  assert.match(calls[0].body.message, new RegExp(`employeeId 必须使用 ${employees.iris.id}`));
  assert.match(calls[0].body.message, /experience-owner-context/);
  assert.match(calls[0].body.message, /frakio_employee_experience_verify/);
  assert.match(calls[0].body.message, /不要安装或调用 workctl/);
});

test('experience arbitration tells Max which employee owns the disputed draft', async (t) => {
  const { store, state, employees } = await companyFixture(t);
  const calls = [];
  const project = store.createCompanyProject({ title: '经历仲裁项目', status: 'completed', leadEmployeeId: employees.max.id, maxReviewedAt: new Date().toISOString() });
  const experience = store.createEmployeeExperience({
    id: 'experience-dispute-owner-context', employeeId: employees.iris.id, projectId: project.id,
    status: 'disputed', title: '存在争议的经历', summary: '需要 Max 仲裁。', evidence: [{ type: 'task', id: 'task-dispute-context' }],
  });
  const event = store.appendCompanyEvent({
    idempotencyKey: 'experience-disputed-owner-context', type: 'company.employee.experience.disputed',
    aggregateType: 'employee_experience', aggregateId: experience.id,
    payload: { projectId: project.id, employeeId: employees.iris.id },
  });
  const operations = createCompanyOperations({
    store, readState: async () => state, ensureThread: async () => ({ id: 'ops-thread' }),
    invokeRun: async (threadId, body) => { calls.push({ threadId, body }); return { status: 202, payload: { runId: 'arbitrate-run' } }; },
  });
  await operations.drain();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.targetAgentId, 'max');
  assert.match(calls[0].body.message, new RegExp(employees.iris.id));
  assert.match(calls[0].body.message, new RegExp(experience.id));
  assert.match(calls[0].body.message, /frakio_employee_experience_arbitrate/);
  assert.match(calls[0].body.message, /不要安装或调用 workctl/);
});

test('company overview aggregates live organization, queue, approval and cost signals', async (t) => {
  const { store } = await companyFixture(t);
  const operations = createCompanyOperations({ store, readState: async () => ({ features: { companyAutonomyV1: true }, agents: [] }), ensureThread: async () => ({ id: 'ops-thread' }), invokeRun: async () => ({ status: 202, payload: {} }) });
  const overview = operations.overview();
  assert.equal(overview.roles.total, 3);
  assert.equal(overview.roles.filled, 3);
  assert.equal(overview.employees.active, 3);
  assert.ok(overview.billing);
  assert.ok(Array.isArray(overview.recentEvents));
  assert.ok(overview.operations.queued >= 0);
});
