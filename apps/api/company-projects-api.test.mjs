import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createProjectChangeRequest, retryProjectLaunch, settleProjectLaunchPlanningRun, transitionProject, updateProject } from './company/projects.mjs';
import { createRuntimeStore } from './runtime/store.mjs';

async function startApp(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-projects-api-'));
  process.env.FRAKIO_WORK_HOME = path.join(parent, '.frakio-work');
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?company-projects=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const session = await fetch(`${baseUrl}/api/session`);
  const headers = { cookie: session.headers.get('set-cookie')?.split(';')[0] || '', 'x-frakio-request': '1', 'content-type': 'application/json' };
  return { baseUrl, headers };
}

async function request(ctx, route, { method = 'GET', body } = {}) {
  const response = await fetch(`${ctx.baseUrl}${route}`, { method, headers: ctx.headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { response, data: await response.json() };
}

async function founders(ctx) {
  const company = await request(ctx, '/api/company');
  return Object.fromEntries(company.data.employees.map((employee) => [employee.agentId, employee]));
}

test('Iris and Max create project cards while other agents cannot bypass intake', async (t) => {
  const ctx = await startApp(t);
  const freyaAgent = await request(ctx, '/api/agents', { method: 'POST', body: { name: 'Freya', role: '招聘负责人' } });
  assert.equal(freyaAgent.response.status, 200, JSON.stringify(freyaAgent.data));
  const freyaId = freyaAgent.data.agent.id;
  const employees = await founders(ctx);
  const goal = await request(ctx, '/api/company/goals', {
    method: 'POST', body: { idempotencyKey: 'project-parent-goal', title: '建设数码配件独立站' },
  });
  assert.equal(goal.response.status, 201, JSON.stringify(goal.data));

  const input = {
    sourceProfile: 'iris', agentId: 'max', idempotencyKey: 'iris-project-card-1', title: '独立站首发项目', description: '完成设计、开发和上架',
    desiredOutcome: '独立站可以对外销售', size: 'large', priority: 'high', leadEmployeeId: employees.max.id,
    members: [{ employeeId: employees.iris.id, role: 'member' }],
    milestones: [{ id: 'build', title: '完成网站', progress: 40, status: 'active' }],
    deliverables: [{ id: 'site', title: '独立站', status: 'in_progress', ownerEmployeeId: employees.max.id }],
    goalLinks: [{ goalId: goal.data.goal.id, weight: 2 }],
  };
  const created = await request(ctx, '/api/company/projects/agent-proposals', { method: 'POST', body: input });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.project.status, 'pending_confirmation');
  assert.equal(created.data.project.source, 'iris');
  assert.equal(created.data.project.createdByActorId, 'iris');
  assert.equal(created.data.project.capacityPoints, 60);
  assert.equal(created.data.project.progress, 0);
  assert.equal(created.data.memberships.find((membership) => membership.employeeId === employees.max.id).role, 'lead');
  assert.equal(created.data.memberships.every((membership) => membership.status === 'proposed'), true);
  assert.equal(created.data.goalLinks[0].goalId, goal.data.goal.id);

  const replay = await request(ctx, '/api/company/projects/agent-proposals', { method: 'POST', body: input });
  assert.equal(replay.data.idempotentReplay, true);
  assert.equal(replay.data.project.id, created.data.project.id);

  const maxCreated = await request(ctx, '/api/company/projects/agent-proposals', {
    method: 'POST',
    body: { sourceProfile: 'max', idempotencyKey: 'max-internal-project-card', title: '公司内部项目' },
  });
  assert.equal(maxCreated.response.status, 201, JSON.stringify(maxCreated.data));
  assert.equal(maxCreated.data.project.source, 'max');
  assert.equal(maxCreated.data.project.createdByActorId, 'max');

  const rejected = await request(ctx, '/api/company/projects/agent-proposals', { method: 'POST', body: { ...input, sourceProfile: freyaId, idempotencyKey: 'freya-project-card' } });
  assert.equal(rejected.response.status, 403);
  assert.equal(rejected.data.code, 'PROJECT_PROPOSAL_ROLE_REQUIRED');

  let revision = created.data.project.revision;
  for (const [action, expectedStatus] of [
    ['confirm', 'starting'], ['start', 'running'], ['block', 'blocked'],
    ['unblock', 'running'], ['pause', 'paused'], ['resume', 'running'],
    ['lead-review', 'lead_review'], ['max-review', 'max_review'],
    ['publish', 'publishing'], ['complete', 'completed'], ['archive', 'archived'],
  ]) {
    const result = await request(ctx, `/api/company/projects/${created.data.project.id}/${action}`, {
      method: 'POST', body: { idempotencyKey: `project-${action}-1`, expectedRevision: revision },
    });
    assert.equal(result.response.status, 200, `${action}: ${JSON.stringify(result.data)}`);
    assert.equal(result.data.project.status, expectedStatus);
    revision = result.data.project.revision;
    if (action === 'confirm') {
      assert.equal(result.data.launchOperation.status, 'pending');
      assert.equal(result.data.launchOperation.phase, 'project_confirmed');
    }
  }

  const archived = await request(ctx, `/api/company/projects/${created.data.project.id}`);
  assert.equal(archived.data.project.progress, 100);
  assert.equal(archived.data.revisions.length, 12);
  assert.equal(archived.data.events.at(-1).type, 'company.project.archived');

  const refreshedGoal = await request(ctx, `/api/company/goals/${goal.data.goal.id}`);
  assert.equal(refreshedGoal.data.goal.projectProgress, 100);
  assert.equal(refreshedGoal.data.goal.progress, 100);

  const terminalEdit = await request(ctx, `/api/company/projects/${created.data.project.id}`, {
    method: 'PATCH', body: { idempotencyKey: 'project-terminal-edit', expectedRevision: revision, title: '不能修改' },
  });
  assert.equal(terminalEdit.response.status, 409);
  assert.equal(terminalEdit.data.code, 'PROJECT_TERMINAL');
});

test('project confirmation supports Max assignment without capacity scoring', async (t) => {
  const ctx = await startApp(t);
  const employees = await founders(ctx);
  const automatic = await request(ctx, '/api/company/projects', {
    method: 'POST', body: { idempotencyKey: 'automatic-lead', title: '自动分配负责人项目', assignmentMode: 'auto' },
  });
  assert.equal(automatic.response.status, 201, JSON.stringify(automatic.data));
  assert.equal(automatic.data.project.leadEmployeeId, '');
  assert.equal(automatic.data.project.load, undefined);
  const confirmedAutomatic = await request(ctx, `/api/company/projects/${automatic.data.project.id}/confirm`, {
    method: 'POST', body: { idempotencyKey: 'automatic-lead-confirm', expectedRevision: 0 },
  });
  assert.equal(confirmedAutomatic.response.status, 200, JSON.stringify(confirmedAutomatic.data));
  assert.equal(confirmedAutomatic.data.project.status, 'starting');
  assert.equal(confirmedAutomatic.data.events.at(-1).payload.automaticAssignment, true);
  assert.equal(confirmedAutomatic.data.launchOperation.projectId, automatic.data.project.id);

  const invalidManual = await request(ctx, '/api/company/projects', {
    method: 'POST', body: { idempotencyKey: 'manual-lead-missing', title: '缺少手动负责人', assignmentMode: 'manual' },
  });
  assert.equal(invalidManual.response.status, 400);
  assert.equal(invalidManual.data.code, 'PROJECT_LEAD_REQUIRED');

  for (const [index, size] of ['large', 'large', 'large'].entries()) {
    const created = await request(ctx, '/api/company/projects', {
      method: 'POST', body: { idempotencyKey: `shared-lead-${index}`, title: `共用负责人项目 ${index + 1}`, size, assignmentMode: 'manual', leadEmployeeId: employees.max.id },
    });
    const confirmed = await request(ctx, `/api/company/projects/${created.data.project.id}/confirm`, {
      method: 'POST', body: { idempotencyKey: `shared-lead-${index}-confirm`, expectedRevision: 0 },
    });
    assert.equal(confirmed.response.status, 200, JSON.stringify(confirmed.data));
    assert.equal(confirmed.data.project.status, 'starting');
    assert.equal(confirmed.data.project.load, undefined);
  }
});

test('manual project intake creates and confirms exactly once with one request', async (t) => {
  const ctx = await startApp(t);
  const input = {
    idempotencyKey: 'manual-create-and-start-once',
    title: '一键启动项目',
    description: '验证项目创建后直接进入 Max 规划。',
    desiredOutcome: '只创建一个项目和一个启动操作。',
    assignmentMode: 'auto',
  };
  const first = await request(ctx, '/api/company/projects/start', { method: 'POST', body: input });
  assert.equal(first.response.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.project.status, 'starting');
  assert.equal(first.data.launchOperation.status, 'pending');
  const replay = await request(ctx, '/api/company/projects/start', { method: 'POST', body: input });
  assert.equal(replay.response.status, 201, JSON.stringify(replay.data));
  assert.equal(replay.data.idempotentReplay, true);
  assert.equal(replay.data.project.id, first.data.project.id);
  const projects = await request(ctx, '/api/company/projects');
  assert.equal(projects.data.projects.filter((project) => project.title === input.title).length, 1);
  const events = replay.data.events;
  assert.equal(events.filter((event) => event.type === 'company.project.proposed').length, 1);
  assert.equal(events.filter((event) => event.type === 'company.project.confirmed').length, 1);
});

test('project lead owns daily execution while Max owns final review', async (t) => {
  const ctx = await startApp(t);
  const freyaAgent = await request(ctx, '/api/agents', { method: 'POST', body: { name: 'Freya', role: '招聘负责人' } });
  assert.equal(freyaAgent.response.status, 200, JSON.stringify(freyaAgent.data));
  const freyaId = freyaAgent.data.agent.id;
  const employees = await founders(ctx);
  const created = await request(ctx, '/api/company/projects', {
    method: 'POST',
    body: {
      idempotencyKey: 'separated-project-authority',
      title: '项目负责人权限验证',
      assignmentMode: 'manual',
      leadEmployeeId: employees[freyaId].id,
    },
  });
  const confirmed = await request(ctx, `/api/company/projects/${created.data.project.id}/confirm`, {
    method: 'POST', body: { idempotencyKey: 'separated-confirm', expectedRevision: created.data.project.revision },
  });
  const started = await request(ctx, `/api/company/projects/${created.data.project.id}/start`, {
    method: 'POST', body: { idempotencyKey: 'separated-start', expectedRevision: confirmed.data.project.revision },
  });
  let revision = started.data.project.revision;

  const maxDailyAction = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/pause`, {
    method: 'POST', body: { sourceProfile: 'max', idempotencyKey: 'max-cannot-pause', expectedRevision: revision },
  });
  assert.equal(maxDailyAction.response.status, 403);
  assert.equal(maxDailyAction.data.code, 'PROJECT_AGENT_AUTHORITY_REQUIRED');

  for (const [action, status] of [['pause', 'paused'], ['resume', 'running'], ['block', 'blocked'], ['unblock', 'running'], ['lead-review', 'lead_review']]) {
    const result = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/${action}`, {
      method: 'POST', body: { sourceProfile: freyaId, idempotencyKey: `lead-${action}`, expectedRevision: revision },
    });
    assert.equal(result.response.status, 200, `${action}: ${JSON.stringify(result.data)}`);
    assert.equal(result.data.project.status, status);
    revision = result.data.project.revision;
  }

  const leadFinalReview = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/max-review`, {
    method: 'POST', body: { sourceProfile: freyaId, idempotencyKey: 'lead-cannot-final-review', expectedRevision: revision },
  });
  assert.equal(leadFinalReview.response.status, 403);
  assert.equal(leadFinalReview.data.code, 'PROJECT_AGENT_AUTHORITY_REQUIRED');

  const maxReview = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/max-review`, {
    method: 'POST', body: { sourceProfile: 'max', idempotencyKey: 'max-final-review', expectedRevision: revision },
  });
  assert.equal(maxReview.response.status, 200, JSON.stringify(maxReview.data));
  revision = maxReview.data.project.revision;

  const reviseWithoutReason = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/revise`, {
    method: 'POST', body: { sourceProfile: 'max', idempotencyKey: 'max-revise-without-reason', expectedRevision: revision },
  });
  assert.equal(reviseWithoutReason.response.status, 400);
  assert.equal(reviseWithoutReason.data.code, 'PROJECT_REVISION_REASON_REQUIRED');

  const revised = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/revise`, {
    method: 'POST', body: { sourceProfile: 'max', idempotencyKey: 'max-revise', expectedRevision: revision, note: '交付物缺少可追溯证据。' },
  });
  assert.equal(revised.response.status, 200, JSON.stringify(revised.data));
  assert.equal(revised.data.project.status, 'running');
  assert.equal(revised.data.project.leadReviewedAt, null);
  assert.equal(revised.data.project.maxReviewedAt, null);
  assert.equal(revised.data.events.at(-1).type, 'company.project.revision_requested');
  assert.equal(revised.data.events.at(-1).payload.note, '交付物缺少可追溯证据。');

  const reviewedAgain = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/lead-review`, {
    method: 'POST', body: { sourceProfile: freyaId, idempotencyKey: 'lead-review-after-rework', expectedRevision: revised.data.project.revision },
  });
  const maxApproved = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/max-review`, {
    method: 'POST', body: { sourceProfile: 'max', idempotencyKey: 'max-review-after-rework', expectedRevision: reviewedAgain.data.project.revision },
  });
  const published = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/publish`, {
    method: 'POST', body: { sourceProfile: 'max', idempotencyKey: 'max-publish-after-review', expectedRevision: maxApproved.data.project.revision },
  });
  assert.equal(published.response.status, 200, JSON.stringify(published.data));
  assert.equal(published.data.project.status, 'completed');
  assert.ok(published.data.project.publishedAt);
  assert.ok(published.data.project.completedAt);
  assert.deepEqual(published.data.events.slice(-2).map((event) => event.type), ['company.project.publishing_started', 'company.project.completed']);
});

test('workflow projects cannot publish without verifiable delivery evidence', async (t) => {
  const ctx = await startApp(t);
  const employees = await founders(ctx);
  const created = await request(ctx, '/api/company/projects', {
    method: 'POST',
    body: { idempotencyKey: 'evidence-required-project', title: '证据闸门项目', assignmentMode: 'manual', leadEmployeeId: employees.max.id, workflowId: 'workflow-without-evidence' },
  });
  const confirmed = await request(ctx, `/api/company/projects/${created.data.project.id}/confirm`, { method: 'POST', body: { idempotencyKey: 'evidence-confirm', expectedRevision: created.data.project.revision } });
  const started = await request(ctx, `/api/company/projects/${created.data.project.id}/start`, { method: 'POST', body: { idempotencyKey: 'evidence-start', expectedRevision: confirmed.data.project.revision } });
  const reviewed = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/lead-review`, { method: 'POST', body: { sourceProfile: 'max', idempotencyKey: 'evidence-lead-review', expectedRevision: started.data.project.revision } });
  const maxReviewed = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/max-review`, { method: 'POST', body: { sourceProfile: 'max', idempotencyKey: 'evidence-max-review', expectedRevision: reviewed.data.project.revision } });
  const published = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/publish`, { method: 'POST', body: { sourceProfile: 'max', idempotencyKey: 'evidence-publish', expectedRevision: maxReviewed.data.project.revision } });
  assert.equal(published.response.status, 409, JSON.stringify(published.data));
  assert.equal(published.data.code, 'PROJECT_EVIDENCE_REQUIRED');
});

test('legacy Max complete action closes every lifecycle v2 review stage in one call', async (t) => {
  const ctx = await startApp(t);
  const employees = await founders(ctx);
  const created = await request(ctx, '/api/company/projects', {
    method: 'POST',
    body: { idempotencyKey: 'compat-complete-project', title: '兼容完成动作验收', assignmentMode: 'manual', leadEmployeeId: employees.max.id },
  });
  const confirmed = await request(ctx, `/api/company/projects/${created.data.project.id}/confirm`, {
    method: 'POST', body: { idempotencyKey: 'compat-complete-confirm', expectedRevision: created.data.project.revision },
  });
  const started = await request(ctx, `/api/company/projects/${created.data.project.id}/start`, {
    method: 'POST', body: { idempotencyKey: 'compat-complete-start', expectedRevision: confirmed.data.project.revision },
  });
  const leadReviewed = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/lead-review`, {
    method: 'POST', body: { sourceProfile: 'max', idempotencyKey: 'compat-complete-lead-review', expectedRevision: started.data.project.revision },
  });
  const completed = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/complete`, {
    method: 'POST', body: { sourceProfile: 'max', idempotencyKey: 'compat-complete-once', expectedRevision: leadReviewed.data.project.revision },
  });

  assert.equal(completed.response.status, 200, JSON.stringify(completed.data));
  assert.equal(completed.data.project.status, 'completed');
  assert.ok(completed.data.project.maxReviewedAt);
  assert.ok(completed.data.project.publishedAt);
  assert.ok(completed.data.project.completedAt);
  assert.deepEqual(completed.data.events.slice(-3).map((event) => event.type), [
    'company.project.max_review_requested',
    'company.project.publishing_started',
    'company.project.completed',
  ]);
});

test('failed planning runs expose one durable failure and project launch retries are idempotent', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-project-launch-retry-'));
  const store = createRuntimeStore(path.join(root, 'frakio.db'));
  store.ensureCompany({ status: 'ready' });
  const project = store.createCompanyProject({ title: '启动恢复验收', status: 'starting', lifecycleVersion: 2, threadId: 'thread-launch-retry' });
  store.upsertProjectLaunchOperation({
    projectId: project.id,
    idempotencyKey: `project-launch:${project.id}`,
    status: 'running',
    phase: 'dispatched',
    attempt: 1,
    metadata: { planningRunId: 'run-planning-failed' },
  });

  const failed = settleProjectLaunchPlanningRun(store, { id: 'run-planning-failed', companyProjectId: project.id }, 'failed', '模型余额不足');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.phase, 'planning_failed');
  assert.match(failed.lastError, /模型余额不足/);
  settleProjectLaunchPlanningRun(store, { id: 'run-planning-failed', companyProjectId: project.id }, 'failed', '重复终态');
  assert.equal(store.companyEventsAfter(0, { aggregateType: 'project', aggregateId: project.id, limit: 100 }).filter((event) => event.type === 'company.project.launch_failed').length, 1);

  let retries = 0;
  const retry = async () => {
    retries += 1;
    const operation = store.getProjectLaunchOperationByProject(project.id);
    store.upsertProjectLaunchOperation({ ...operation, status: 'running', phase: 'dispatched', attempt: operation.attempt + 1, lastError: '', metadata: { ...(operation.metadata || {}), planningRunId: 'run-planning-retry' } });
  };
  const input = { idempotencyKey: 'retry-once', expectedRevision: project.revision };
  const retried = await retryProjectLaunch(store, project.id, input, retry);
  assert.equal(retried.launchOperation.status, 'running');
  assert.equal(retried.launchOperation.attempt, 2);
  const replayed = await retryProjectLaunch(store, project.id, input, retry);
  assert.equal(replayed.idempotentReplay, true);
  assert.equal(retries, 1);
  store.close();
});

test('project change requests preserve revisions and require user decisions', async (t) => {
  const ctx = await startApp(t);
  const employees = await founders(ctx);
  const created = await request(ctx, '/api/company/projects', {
    method: 'POST', body: { idempotencyKey: 'change-project', title: '内容站项目', size: 'small', leadEmployeeId: employees.max.id },
  });
  const confirmed = await request(ctx, `/api/company/projects/${created.data.project.id}/confirm`, {
    method: 'POST', body: { idempotencyKey: 'change-project-confirm', expectedRevision: 0 },
  });
  assert.equal(confirmed.data.project.revision, 1);

  const proposed = await request(ctx, `/api/company/projects/${created.data.project.id}/change-requests`, {
    method: 'POST', body: { idempotencyKey: 'change-request-1', title: '扩大交付范围', reason: '增加商品详情页', patch: { size: 'normal', desiredOutcome: '交付内容站和商品详情页' } },
  });
  assert.equal(proposed.response.status, 201, JSON.stringify(proposed.data));
  assert.equal(proposed.data.changeRequest.status, 'pending_confirmation');

  const approved = await request(ctx, `/api/company/projects/${created.data.project.id}/change-requests/${proposed.data.changeRequest.id}/approve`, {
    method: 'POST', body: { idempotencyKey: 'change-request-approve', expectedRevision: 0, expectedProjectRevision: 1 },
  });
  assert.equal(approved.response.status, 200, JSON.stringify(approved.data));
  assert.equal(approved.data.project.size, 'normal');
  assert.equal(approved.data.project.capacityPoints, 35);
  assert.equal(approved.data.project.desiredOutcome, '交付内容站和商品详情页');
  assert.equal(approved.data.changeRequests[0].status, 'approved');
  assert.equal(approved.data.revisions[0].reason, `change_request:${proposed.data.changeRequest.id}`);

  const duplicate = await request(ctx, `/api/company/projects/${created.data.project.id}/change-requests/${proposed.data.changeRequest.id}/approve`, {
    method: 'POST', body: { idempotencyKey: 'change-request-approve-again', expectedRevision: 1, expectedProjectRevision: 2 },
  });
  assert.equal(duplicate.response.status, 409);
  assert.equal(duplicate.data.code, 'PROJECT_CHANGE_TERMINAL');
});

test('schema 24 upgrades to schema 30 and preserves legacy projects', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-projects-schema-'));
  const databasePath = path.join(root, 'frakio.db');
  const initial = createRuntimeStore(databasePath);
  initial.close();
  const legacy = new DatabaseSync(databasePath);
  legacy.prepare("UPDATE schema_meta SET value='24' WHERE key='schema_version'").run();
  legacy.close();

  const store = createRuntimeStore(databasePath);
  assert.equal(store.schemaVersion, 30);
  assert.ok(store.migrationBackupPath);
  store.ensureCompany({});
  const employee = store.upsertEmployee({ agentId: 'lead', name: 'Lead', profile: { capacity: 100 } });
  const project = store.createCompanyProject({ title: '持久化项目', leadEmployeeId: employee.id, size: 'normal', capacityPoints: 35 });
  assert.equal(project.lifecycleVersion, 1);
  assert.throws(
    () => updateProject(store, project.id, { idempotencyKey: 'legacy-update', expectedRevision: project.revision, title: '不应修改' }),
    (error) => error.code === 'PROJECT_LEGACY_READ_ONLY',
  );
  assert.throws(
    () => transitionProject(store, project.id, 'confirm', { idempotencyKey: 'legacy-confirm', expectedRevision: project.revision }),
    (error) => error.code === 'PROJECT_LEGACY_READ_ONLY',
  );
  assert.throws(
    () => createProjectChangeRequest(store, project.id, { idempotencyKey: 'legacy-change', title: '不应创建', patch: { size: 'large' } }),
    (error) => error.code === 'PROJECT_LEGACY_READ_ONLY',
  );
  store.upsertProjectMembership({ projectId: project.id, employeeId: employee.id, role: 'lead' });
  const change = store.createProjectChangeRequest({ projectId: project.id, title: '调整项目', patch: { size: 'large' } });
  const launch = store.upsertProjectLaunchOperation({ projectId: project.id, idempotencyKey: `project-launch:${project.id}`, status: 'pending', phase: 'project_confirmed' });
  assert.equal(store.listProjectMemberships(project.id)[0].employeeId, employee.id);
  assert.equal(store.getProjectChangeRequest(change.id).patch.size, 'large');
  assert.equal(store.getProjectLaunchOperationByProject(project.id).id, launch.id);
  store.close();

  const reopened = createRuntimeStore(databasePath);
  assert.equal(reopened.getCompanyProject(project.id).title, '持久化项目');
  reopened.close();
});
