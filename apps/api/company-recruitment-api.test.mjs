import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createRuntimeStore } from './runtime/store.mjs';

async function startApp(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-recruitment-api-'));
  process.env.FRAKIO_WORK_HOME = path.join(parent, '.frakio-work');
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?company-recruitment=${Date.now()}-${Math.random()}`);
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

test('Max creates stable candidates without invented experience and manual approval hires once', async (t) => {
  const ctx = await startApp(t);
  const created = await request(ctx, '/api/company/recruitment/requests', {
    method: 'POST', body: { idempotencyKey: 'recruit-manual-1', sourceProfile: 'max', actorType: 'agent', actorId: 'iris', role: '独立站设计师', description: '负责独立站视觉和交互', requirements: ['视觉设计', '用户体验'] },
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.request.status, 'pending_approval');
  const record = created.data.requests.find((item) => item.id === created.data.request.id);
  assert.equal(record.candidates.length, 3);
  assert.equal(record.candidates.every((candidate) => candidate.cv.projectExperience.length === 0 && candidate.cv.verifiedProjectExperience.length === 0), true);
  assert.equal(record.candidates.every((candidate) => candidate.profile.companyFamiliarity === 0 && candidate.profile.verifiedPerformance === 0), true);

  const replay = await request(ctx, '/api/company/recruitment/requests', {
    method: 'POST', body: { idempotencyKey: 'recruit-manual-1', sourceProfile: 'max', actorType: 'agent', actorId: 'iris', role: '独立站设计师' },
  });
  assert.equal(replay.data.idempotentReplay, true);
  assert.deepEqual(replay.data.requests[0].candidates.map((item) => item.id), record.candidates.map((item) => item.id));

  const denied = await request(ctx, '/api/company/recruitment/requests', {
    method: 'POST', body: { idempotencyKey: 'recruit-denied', sourceProfile: 'iris', actorType: 'agent', actorId: 'max', role: '设计师' },
  });
  assert.equal(denied.response.status, 403);
  assert.equal(denied.data.code, 'RECRUITMENT_ROLE_REQUIRED');

  const candidate = record.candidates[0];
  const approved = await request(ctx, `/api/company/recruitment/requests/${record.id}/approve`, { method: 'POST', body: { candidateId: candidate.id } });
  assert.equal(approved.response.status, 200, JSON.stringify(approved.data));
  assert.equal(approved.data.request.status, 'hired');
  assert.equal(approved.data.attempt.status, 'completed');
  assert.equal(approved.data.employee.profile.companyFamiliarity, 0);
  assert.equal(approved.data.employee.profile.verifiedPerformance, 0);
  assert.equal(approved.data.agent.runtimePolicy.defaultRuntimeId, 'pi');
  assert.equal(approved.data.agent.runtimePolicy.defaultHarnessId, 'native');

  const duplicate = await request(ctx, `/api/company/recruitment/requests/${record.id}/approve`, { method: 'POST', body: { candidateId: candidate.id } });
  assert.equal(duplicate.response.status, 409);
  const snapshot = await request(ctx, '/api/company/recruitment');
  const final = snapshot.data.requests.find((item) => item.id === record.id);
  assert.equal(final.attempts.length, 1);
  assert.equal(final.attempts[0].attempts, 1);
});

test('automatic recruitment uses the same onboarding path and binds the employee to a project', async (t) => {
  const ctx = await startApp(t);
  const company = await request(ctx, '/api/company');
  const policy = { ...company.data.company.policy, recruitment: { ...company.data.company.policy.recruitment, mode: 'automatic' } };
  const patched = await request(ctx, '/api/company', { method: 'PATCH', body: { expectedRevision: company.data.company.revision, policy } });
  assert.equal(patched.response.status, 200);
  const project = await request(ctx, '/api/company/projects', { method: 'POST', body: { idempotencyKey: 'recruit-project', title: '招聘绑定项目', size: 'small' } });
  assert.equal(project.response.status, 201);

  const created = await request(ctx, '/api/company/recruitment/requests', {
    method: 'POST', body: { idempotencyKey: 'recruit-auto-1', sourceProfile: 'max', role: '前端工程师', projectId: project.data.project.id },
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.automatic, true);
  assert.equal(created.data.request.status, 'hired');
  assert.ok(created.data.attempt.projectMembershipId);
  const projectDetail = await request(ctx, `/api/company/projects/${project.data.project.id}`);
  assert.equal(projectDetail.data.memberships.some((item) => item.employeeId === created.data.employee.id && item.status === 'active'), true);
});

test('failed model selection is recoverable with the same onboarding idempotency key', async (t) => {
  const ctx = await startApp(t);
  const created = await request(ctx, '/api/company/recruitment/requests', {
    method: 'POST', body: { idempotencyKey: 'recruit-retry-1', sourceProfile: 'max', role: '研究员' },
  });
  const record = created.data.requests.find((item) => item.id === created.data.request.id);
  const failed = await request(ctx, `/api/company/recruitment/requests/${record.id}/approve`, { method: 'POST', body: { candidateId: record.candidates[0].id, model: 'model-that-does-not-exist' } });
  assert.equal(failed.response.status, 400);
  assert.equal(failed.data.code, 'AGENT_MODEL_INVALID');
  const afterFailure = await request(ctx, '/api/company/recruitment');
  assert.equal(afterFailure.data.requests.find((item) => item.id === record.id).status, 'failed');

  const retried = await request(ctx, `/api/company/recruitment/requests/${record.id}/retry`, { method: 'POST', body: { model: '' } });
  assert.equal(retried.response.status, 200, JSON.stringify(retried.data));
  assert.equal(retried.data.request.status, 'hired');
  assert.equal(retried.data.attempt.attempts, 2);
});

test('schema 24 upgrades to schema 25 and persists recruitment recovery records', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-recruitment-schema-'));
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
  const recruitment = store.createRecruitmentRequest({ idempotencyKey: 'schema-recruitment', title: '招募测试', role: '测试员' });
  const candidate = store.upsertRecruitmentCandidate({ requestId: recruitment.id, seed: 'stable', name: 'Stable Candidate', role: '测试员' });
  store.upsertOnboardingAttempt({ requestId: recruitment.id, candidateId: candidate.id, idempotencyKey: 'schema-attempt', status: 'failed', attempts: 1, error: 'test' });
  store.close();
  const reopened = createRuntimeStore(databasePath);
  assert.equal(reopened.listRecruitmentCandidates(recruitment.id)[0].id, candidate.id);
  assert.equal(reopened.listOnboardingAttempts(recruitment.id)[0].error, 'test');
  reopened.close();
});
