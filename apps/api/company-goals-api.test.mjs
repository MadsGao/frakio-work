import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { goalProgress } from './company/goals.mjs';
import { createRuntimeStore } from './runtime/store.mjs';

async function startApp(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-goals-api-'));
  process.env.FRAKIO_WORK_HOME = path.join(parent, '.frakio-work');
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?company-goals=${Date.now()}-${Math.random()}`);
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

test('company goals enforce draft permissions, idempotency, revisions and lifecycle transitions', async (t) => {
  const ctx = await startApp(t);
  const irisDraft = {
    sourceProfile: 'iris', agentId: 'max', sourceThreadId: 'thread_goal_source', idempotencyKey: 'iris-goal-1',
    title: '建设数码配件独立站', description: '面向海外市场', desiredOutcome: '完成可运营的网站', priority: 'high',
    metrics: [
      { id: 'launch', name: '页面完成数', current: 3, target: 10, unit: '页', weight: 2 },
      { id: 'products', name: '上架产品数', current: 5, target: 10, unit: '款', weight: 1 },
    ],
  };
  const created = await request(ctx, '/api/company/goals/agent-drafts', { method: 'POST', body: irisDraft });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.goal.status, 'draft');
  assert.equal(created.data.goal.source, 'iris');
  assert.equal(created.data.goal.sourceThreadId, 'thread_goal_source');
  assert.equal(created.data.goal.progress, 36.7);
  assert.equal(created.data.revisions.length, 1);
  assert.equal(created.data.events[0].type, 'company.goal.draft.created');

  const replay = await request(ctx, '/api/company/goals/agent-drafts', { method: 'POST', body: irisDraft });
  assert.equal(replay.response.status, 201);
  assert.equal(replay.data.idempotentReplay, true);
  assert.equal(replay.data.goal.id, created.data.goal.id);

  const rejected = await request(ctx, '/api/company/goals/agent-drafts', {
    method: 'POST', body: { ...irisDraft, sourceProfile: 'max', agentId: 'iris', idempotencyKey: 'max-goal-1' },
  });
  assert.equal(rejected.response.status, 403);
  assert.equal(rejected.data.code, 'GOAL_DRAFT_ROLE_REQUIRED');

  const updated = await request(ctx, `/api/company/goals/${created.data.goal.id}`, {
    method: 'PATCH',
    body: { idempotencyKey: 'goal-edit-1', expectedRevision: 0, desiredOutcome: '完成网站并交付运营手册', reason: 'scope_refined' },
  });
  assert.equal(updated.response.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.goal.revision, 1);
  assert.equal(updated.data.revisions.length, 2);

  const stale = await request(ctx, `/api/company/goals/${created.data.goal.id}`, {
    method: 'PATCH', body: { idempotencyKey: 'goal-edit-stale', expectedRevision: 0, title: '过期写入' },
  });
  assert.equal(stale.response.status, 409);
  assert.equal(stale.data.code, 'REVISION_CONFLICT');

  const confirmed = await request(ctx, `/api/company/goals/${created.data.goal.id}/confirm`, {
    method: 'POST', body: { idempotencyKey: 'goal-confirm-1', expectedRevision: 1 },
  });
  assert.equal(confirmed.response.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.goal.status, 'active');
  assert.ok(confirmed.data.goal.confirmedAt);

  const risk = await request(ctx, `/api/company/goals/${created.data.goal.id}/risk`, {
    method: 'POST', body: { idempotencyKey: 'goal-risk-1', expectedRevision: 2, note: '域名审批等待中' },
  });
  assert.equal(risk.data.goal.status, 'at_risk');
  const paused = await request(ctx, `/api/company/goals/${created.data.goal.id}/pause`, {
    method: 'POST', body: { idempotencyKey: 'goal-pause-1', expectedRevision: 3 },
  });
  assert.equal(paused.data.goal.status, 'paused');
  const resumed = await request(ctx, `/api/company/goals/${created.data.goal.id}/resume`, {
    method: 'POST', body: { idempotencyKey: 'goal-resume-1', expectedRevision: 4 },
  });
  assert.equal(resumed.data.goal.status, 'active');
  const achieved = await request(ctx, `/api/company/goals/${created.data.goal.id}/achieve`, {
    method: 'POST', body: { idempotencyKey: 'goal-achieve-1', expectedRevision: 5 },
  });
  assert.equal(achieved.data.goal.status, 'achieved');
  assert.equal(achieved.data.goal.progress, 100);
  assert.equal(achieved.data.revisions.length, 7);

  const terminalEdit = await request(ctx, `/api/company/goals/${created.data.goal.id}`, {
    method: 'PATCH', body: { idempotencyKey: 'goal-terminal-edit', expectedRevision: 6, title: '不能修改' },
  });
  assert.equal(terminalEdit.response.status, 409);
  assert.equal(terminalEdit.data.code, 'GOAL_TERMINAL');
  const invalidResume = await request(ctx, `/api/company/goals/${created.data.goal.id}/resume`, {
    method: 'POST', body: { idempotencyKey: 'goal-terminal-resume', expectedRevision: 6 },
  });
  assert.equal(invalidResume.response.status, 409);
  assert.equal(invalidResume.data.code, 'GOAL_TRANSITION_INVALID');

  const list = await request(ctx, '/api/company/goals?status=achieved');
  assert.equal(list.response.status, 200);
  assert.deepEqual(list.data.goals.map((goal) => goal.id), [created.data.goal.id]);
});

test('manual goals can be cancelled but never resumed', async (t) => {
  const ctx = await startApp(t);
  const created = await request(ctx, '/api/company/goals', {
    method: 'POST', body: { idempotencyKey: 'manual-goal-1', title: '评估新市场', status: 'pending_confirmation' },
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.data.goal.status, 'pending_confirmation');
  const cancelled = await request(ctx, `/api/company/goals/${created.data.goal.id}/cancel`, {
    method: 'POST', body: { idempotencyKey: 'manual-goal-cancel', expectedRevision: 0 },
  });
  assert.equal(cancelled.data.goal.status, 'cancelled');
  const resumed = await request(ctx, `/api/company/goals/${created.data.goal.id}/resume`, {
    method: 'POST', body: { idempotencyKey: 'manual-goal-resume', expectedRevision: 1 },
  });
  assert.equal(resumed.response.status, 409);
});

test('goal progress uses metrics first and project weights only without metrics', () => {
  const links = [{ weight: 1, progress: 20 }, { weight: 3, progress: 60 }];
  assert.deepEqual(goalProgress({ status: 'active', metrics: [] }, links), { progress: 50, metricProgress: null, projectProgress: 50 });
  assert.deepEqual(goalProgress({ status: 'active', metrics: [{ current: 1, target: 4, weight: 1 }] }, links), { progress: 25, metricProgress: 25, projectProgress: 50 });
});

test('schema 22 upgrades to schema 25 with goal persistence', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-goals-schema-'));
  const databasePath = path.join(root, 'frakio.db');
  const initial = createRuntimeStore(databasePath);
  initial.close();
  const legacy = new DatabaseSync(databasePath);
  legacy.prepare("UPDATE schema_meta SET value='22' WHERE key='schema_version'").run();
  legacy.close();
  const store = createRuntimeStore(databasePath);
  assert.equal(store.schemaVersion, 30);
  assert.ok(store.migrationBackupPath);
  store.ensureCompany({});
  const goal = store.createCompanyGoal({ title: '持久化目标', metrics: [{ id: 'm1', name: '完成率', current: 1, target: 2, unit: '', weight: 1 }] });
  store.upsertGoalProjectLink({ goalId: goal.id, projectId: 'future_project', weight: 2, progress: 40 });
  assert.equal(store.getCompanyGoal(goal.id).title, '持久化目标');
  assert.equal(store.listGoalProjectLinks(goal.id)[0].progress, 40);
  store.close();
  const reopened = createRuntimeStore(databasePath);
  assert.equal(reopened.getCompanyGoal(goal.id).metrics[0].target, 2);
  reopened.close();
});
