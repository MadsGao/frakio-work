import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { assertBillingAllowed, billingScopeSummary, pricingSnapshot, recordBillingBlock, recordBillingUsage, usageCost } from './company/billing.mjs';
import { defaultFounderAgents, ensureCompanyDomain } from './company/domain.mjs';
import { createRuntimeStore } from './runtime/store.mjs';

async function billingFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-billing-'));
  const databasePath = path.join(root, 'frakio.db');
  const store = createRuntimeStore(databasePath);
  const state = {
    companyBootstrap: { source: 'fresh_install' },
    agents: defaultFounderAgents(),
    models: [{ id: 'model-priced', name: 'Priced', provider: 'Test', providerKey: 'test', model: 'priced-v1', pricing: { currency: 'USD', input: 1, output: 2, cacheRead: 0.5, cacheCreation: 4 } }],
  };
  ensureCompanyDomain({ store, state });
  const project = store.createCompanyProject({ id: 'project-billing', title: '成本项目', status: 'active', workspaceIds: ['workspace-billing'] });
  const firstGoal = store.createCompanyGoal({ id: 'goal-billing-a', title: '目标 A', status: 'active' });
  const secondGoal = store.createCompanyGoal({ id: 'goal-billing-b', title: '目标 B', status: 'active' });
  store.upsertGoalProjectLink({ goalId: firstGoal.id, projectId: project.id, weight: 3 });
  store.upsertGoalProjectLink({ goalId: secondGoal.id, projectId: project.id, weight: 1 });
  return { root, databasePath, store, state, project, firstGoal, secondGoal, iris: store.getEmployeeByAgentId('iris') };
}

test('billing uses all token classes, keeps the first price snapshot and attributes cost by project, goal and employee', async (t) => {
  const fixture = await billingFixture();
  t.after(() => fixture.store.close());
  const run = { id: 'run-billing', threadId: 'thread-billing', agentId: 'iris', modelId: 'priced-v1', runtimeId: 'pi', metadata: {} };
  const thread = { id: 'thread-billing', workspaceId: 'workspace-billing' };
  const first = recordBillingUsage({ store: fixture.store, state: fixture.state, run, thread, modelProfileId: 'model-priced', usage: { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 250_000, cacheWriteTokens: 100_000 }, idempotencyKey: 'billing-run:run-billing' });
  assert.equal(first.pricingStatus, 'known');
  assert.equal(first.costTotal, 2.525);
  assert.deepEqual(usageCost({ inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 250_000, cacheWriteTokens: 100_000 }, pricingSnapshot(fixture.state.models[0])), { pricingStatus: 'known', costTotal: 2.525 });

  fixture.state.models[0].pricing = { currency: 'USD', input: 99, output: 99, cacheRead: 99, cacheCreation: 99 };
  const updated = recordBillingUsage({ store: fixture.store, state: fixture.state, run, thread, modelProfileId: 'model-priced', usage: { inputTokens: 2_000_000, outputTokens: 500_000, cacheReadTokens: 250_000, cacheWriteTokens: 100_000 }, idempotencyKey: 'billing-run:run-billing' });
  assert.equal(updated.pricing.input, 1);
  assert.equal(updated.inputTokens, 2_000_000);
  assert.equal(updated.costTotal, 3.525);
  assert.equal(fixture.store.listBillingUsage().length, 1);

  assert.equal(billingScopeSummary(fixture.store, 'company').spent, 3.525);
  assert.equal(billingScopeSummary(fixture.store, 'project', fixture.project.id).spent, 3.525);
  assert.equal(billingScopeSummary(fixture.store, 'employee', fixture.iris.id).spent, 3.525);
  assert.equal(billingScopeSummary(fixture.store, 'goal', fixture.firstGoal.id).spent, 2.64375);
  assert.equal(billingScopeSummary(fixture.store, 'goal', fixture.secondGoal.id).spent, 0.88125);
});

test('unknown prices stay unknown and hard budgets reject missing prices or exhausted scopes', async (t) => {
  const fixture = await billingFixture();
  t.after(() => fixture.store.close());
  fixture.state.models.push({ id: 'model-unknown', name: 'Unknown', providerKey: 'test', model: 'unknown-v1', pricing: {} });
  const unknown = recordBillingUsage({ store: fixture.store, state: fixture.state, run: { id: 'run-unknown', threadId: 'thread-unknown', agentId: 'max', modelId: 'unknown-v1' }, thread: { id: 'thread-unknown' }, modelProfileId: 'model-unknown', usage: { inputTokens: 1000 }, idempotencyKey: 'billing-run:run-unknown' });
  assert.equal(unknown.pricingStatus, 'unknown');
  assert.equal(unknown.costTotal, null);
  fixture.store.upsertBillingBudget({ scopeType: 'company', period: 'lifetime', currency: 'USD', hardLimit: 100, hardEnabled: true, status: 'active' });
  assert.throws(() => assertBillingAllowed(fixture.store, { upcomingPricing: pricingSnapshot(fixture.state.models[0]) }), (error) => error.code === 'BILLING_PRICE_REQUIRED');

  const projectBudget = fixture.store.upsertBillingBudget({ scopeType: 'project', scopeId: fixture.project.id, period: 'lifetime', currency: 'USD', softLimit: 2, hardLimit: 3, hardEnabled: true, status: 'active' });
  fixture.store.upsertBillingBudget({ ...fixture.store.getBillingBudget('company'), status: 'disabled' }, { expectedRevision: 1 });
  recordBillingUsage({ store: fixture.store, state: fixture.state, run: { id: 'run-limit', threadId: 'thread-limit', agentId: 'iris', modelId: 'priced-v1' }, thread: { id: 'thread-limit', workspaceId: 'workspace-billing' }, modelProfileId: 'model-priced', usage: { inputTokens: 3_000_000 }, idempotencyKey: 'billing-run:run-limit' });
  const summary = billingScopeSummary(fixture.store, 'project', fixture.project.id);
  assert.equal(summary.softExceeded, true);
  assert.equal(summary.hardExceeded, true);
  assert.equal(projectBudget.revision, 1);
  assert.throws(() => assertBillingAllowed(fixture.store, { projectId: fixture.project.id, upcomingPricing: pricingSnapshot(fixture.state.models[0]) }), (error) => error.code === 'BUDGET_HARD_LIMIT_REACHED');
});

test('billing blocks become idempotent company events for operational visibility', async (t) => {
  const fixture = await billingFixture();
  t.after(() => fixture.store.close());
  const thread = { id: 'thread-block', workspaceId: 'workspace-billing' };
  const agent = { id: 'iris' };
  const context = { projectId: fixture.project.id, employeeId: fixture.iris.id, goalIds: [fixture.firstGoal.id] };
  const error = Object.assign(new Error('预算已达到上限。'), { code: 'BUDGET_HARD_LIMIT_REACHED' });
  const first = recordBillingBlock({ store: fixture.store, thread, agent, context, selection: { selectedName: 'priced-v1' }, error });
  const replay = recordBillingBlock({ store: fixture.store, thread, agent, context, selection: { selectedName: 'priced-v1' }, error });
  assert.equal(first.type, 'company.billing.hard_limit_reached');
  assert.deepEqual(replay, first);
  assert.equal(fixture.store.companyEventsAfter(0, { aggregateType: 'project', aggregateId: fixture.project.id, limit: 20 }).filter((event) => event.type === 'company.billing.hard_limit_reached').length, 1);
});

async function startApp(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-billing-api-'));
  const home = path.join(parent, '.frakio-work');
  await mkdir(path.join(home, 'data'), { recursive: true });
  await writeFile(path.join(home, 'data', 'workbench-state.json'), JSON.stringify({ version: 10, companyBootstrap: { source: 'fresh_install' }, ui: {}, agents: defaultFounderAgents(), models: [], spaces: [], workspaces: [], vaults: [], threads: [] }));
  process.env.FRAKIO_WORK_HOME = home;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?company-billing=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const session = await fetch(`${baseUrl}/api/session`);
  const headers = { cookie: session.headers.get('set-cookie')?.split(';')[0] || '', 'x-frakio-request': '1', 'content-type': 'application/json' };
  return { baseUrl, headers, home };
}

async function request(ctx, route, { method = 'GET', body } = {}) {
  const response = await fetch(ctx.baseUrl + route, { method, headers: ctx.headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { response, data: await response.json() };
}

test('billing API persists budgets, replays idempotently and rejects stale revisions', async (t) => {
  const ctx = await startApp(t);
  const initial = await request(ctx, '/api/company/billing');
  assert.equal(initial.response.status, 200, JSON.stringify(initial.data));
  assert.equal(initial.data.company.spent, 0);

  const body = { idempotencyKey: 'company-budget-once', scopeType: 'company', period: 'monthly', currency: 'CNY', softLimit: 50, hardLimit: 80, hardEnabled: true };
  const created = await request(ctx, '/api/company/billing/budgets', { method: 'POST', body });
  assert.equal(created.response.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.budget.revision, 1);
  const replay = await request(ctx, '/api/company/billing/budgets', { method: 'POST', body });
  assert.equal(replay.data.idempotentReplay, true);
  assert.equal(replay.data.budget.id, created.data.budget.id);

  const conflict = await request(ctx, '/api/company/billing/budgets', { method: 'POST', body: { ...body, idempotencyKey: 'company-budget-stale', expectedRevision: 0, softLimit: 60 } });
  assert.equal(conflict.response.status, 409);
  assert.equal(conflict.data.code, 'REVISION_CONFLICT');
  const persisted = createRuntimeStore(path.join(ctx.home, 'data', 'frakio.db'));
  assert.equal(persisted.getBillingBudget('company', '', 'monthly').hardLimit, 80);
  persisted.close();
});

test('schema 27 to 28 migration creates a backup and restores billing tables', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-billing-schema-'));
  const databasePath = path.join(root, 'runtime.db');
  const initial = createRuntimeStore(databasePath);
  initial.close();
  const legacy = new DatabaseSync(databasePath);
  legacy.exec("DROP TABLE billing_usage_entries; DROP TABLE billing_budgets; UPDATE schema_meta SET value='27' WHERE key='schema_version';");
  legacy.close();
  const migrated = createRuntimeStore(databasePath);
  assert.equal(migrated.schemaVersion, 32);
  assert.match(migrated.migrationBackupPath, /schema-v27-\d+\.bak$/);
  await access(migrated.migrationBackupPath);
  assert.equal(migrated.listBillingUsage().length, 0);
  assert.equal(migrated.listBillingBudgets().length, 0);
  migrated.close();
});
