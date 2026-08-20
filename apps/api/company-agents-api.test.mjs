import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

async function startApp(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-agents-api-'));
  process.env.FRAKIO_WORK_HOME = path.join(parent, '.frakio-work');
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?company-agents=${Date.now()}-${Math.random()}`);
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

test('only Max can create one project Agent and replay it idempotently', async (t) => {
  const ctx = await startApp(t);
  const project = await request(ctx, '/api/company/projects', { method: 'POST', body: { idempotencyKey: 'agent-create-project', title: '能力补位项目' } });
  assert.equal(project.response.status, 201, JSON.stringify(project.data));

  const denied = await request(ctx, '/api/company/agents', {
    method: 'POST',
    body: { sourceProfile: 'iris', idempotencyKey: 'agent-create-denied', name: 'Nova', role: '数据研究', projectId: project.data.project.id },
  });
  assert.equal(denied.response.status, 403);
  assert.equal(denied.data.code, 'COMPANY_AGENT_CEO_REQUIRED');

  const created = await request(ctx, '/api/company/agents', {
    method: 'POST',
    body: { sourceProfile: 'max', idempotencyKey: 'agent-create-once', name: 'Nova', role: '数据研究', scope: '验证外部数据并提交证据', projectId: project.data.project.id },
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.employee.agentId, created.data.agent.id);
  assert.equal(created.data.membership.status, 'active');
  assert.equal(created.data.membership.allocationPoints, 0);
  assert.equal(created.data.employee.profile.identity, undefined);
  assert.equal(created.data.employee.profile.workDimensions, undefined);

  const replay = await request(ctx, '/api/company/agents', {
    method: 'POST',
    body: { sourceProfile: 'max', idempotencyKey: 'agent-create-once', name: 'Nova', role: '数据研究', projectId: project.data.project.id },
  });
  assert.equal(replay.response.status, 200, JSON.stringify(replay.data));
  assert.equal(replay.data.idempotentReplay, true);
  assert.equal(replay.data.agent.id, created.data.agent.id);
  const detail = await request(ctx, `/api/company/projects/${project.data.project.id}`);
  assert.equal(detail.data.memberships.filter((item) => item.employeeId === created.data.employee.id).length, 1);
  assert.ok(detail.data.events.some((event) => event.type === 'company.project.member_assigned' && event.payload.source === 'max_direct_agent_create'));
});

test('first-version UI and runtimes expose direct Agent creation without candidate simulation', async () => {
  const [companyCenter, piWorker, hermesBridge] = await Promise.all([
    readFile(new URL('../web/src/company-center.tsx', import.meta.url), 'utf8'),
    readFile(new URL('./runtime/workers/pi-worker.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../../bin/hermes-workbench-mcp.mjs', import.meta.url), 'utf8'),
  ]);
  assert.match(companyCenter, /initialTab === 'recruitment' \? 'organization'/);
  assert.doesNotMatch(companyCenter, /RecruitmentCenter|candidate\.profile\.identity\.ageBand|candidate-dimensions|位候选人/);
  assert.match(piWorker, /frakio_agent_create/);
  assert.doesNotMatch(piWorker, /frakio_recruitment_request_create/);
  assert.match(hermesBridge, /hermes_workbench_agent_create/);
  assert.doesNotMatch(hermesBridge, /hermes_workbench_recruitment_request_create/);
});
