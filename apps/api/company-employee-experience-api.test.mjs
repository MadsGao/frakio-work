import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { submitEmployeeExperience } from './company/employees.mjs';
import { defaultCompanyPolicy } from './company/domain.mjs';
import { createRuntimeStore } from './runtime/store.mjs';

async function startApp(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-employee-experience-'));
  process.env.FRAKIO_WORK_HOME = path.join(parent, '.frakio-work');
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?employee-experience=${Date.now()}-${Math.random()}`);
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

test('employee experience rejects a completed task owned by another Agent', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-employee-experience-task-owner-'));
  const store = createRuntimeStore(path.join(root, 'frakio.db'));
  t.after(() => store.close());
  store.ensureCompany({ status: 'ready', policy: defaultCompanyPolicy('UTC') });
  const max = store.upsertEmployee({ agentId: 'max', name: 'Max', employmentStatus: 'active', profile: { model: 'model-test' } });
  const kai = store.upsertEmployee({ agentId: 'kai', name: 'Kai', employmentStatus: 'active', profile: { model: 'model-test' } });
  const project = store.createCompanyProject({ title: '履历任务归属验收', status: 'completed', lifecycleVersion: 2, leadEmployeeId: max.id, workflowId: 'workflow-cv-owner' });
  store.upsertProjectMembership({ projectId: project.id, employeeId: kai.id, role: 'member', status: 'active' });
  store.upsertCollaborationWorkflow({ id: 'workflow-cv-owner', conversationId: 'thread-cv-owner', companyProjectId: project.id, coordinatorAgentId: 'max', status: 'completed' });
  store.upsertWorkTask({
    id: 'task-max-final-review', workflowId: 'workflow-cv-owner', companyProjectId: project.id,
    title: 'Max 最终审核', assigneeAgentId: 'max', status: 'completed', acceptanceState: 'accepted', idempotencyKey: 'task-max-final-review',
  });

  assert.throws(
    () => submitEmployeeExperience(store, {
      employeeId: kai.id,
      projectId: project.id,
      taskId: 'task-max-final-review',
      title: '冒领最终审核',
      summary: '把 Max 的最终审核写成 Kai 的经历。',
      evidence: [{ type: 'task', id: 'task-max-final-review' }],
      idempotencyKey: 'spoof-max-final-review',
    }, 'kai'),
    (error) => error.code === 'EMPLOYEE_EXPERIENCE_TASK_ASSIGNEE_REQUIRED',
  );
});

test('employee experience follows self submission, lead verification and Max publication', async (t) => {
  const ctx = await startApp(t);
  const company = await request(ctx, '/api/company');
  const employees = Object.fromEntries(company.data.employees.map((employee) => [employee.agentId, employee]));
  const project = await request(ctx, '/api/company/projects', { method: 'POST', body: { idempotencyKey: 'cv-project', title: '履历证据项目', leadEmployeeId: employees.max.id, members: [{ employeeId: employees.iris.id, role: 'member' }] } });
  assert.equal(project.response.status, 201, JSON.stringify(project.data));

  const spoofed = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/draft`, { method: 'POST', body: { idempotencyKey: 'cv-spoofed', sourceProfile: 'max', projectId: project.data.project.id, title: '伪造经历', summary: '不应写入', evidence: [{ type: 'deliverable', id: 'deliverable-1' }] } });
  assert.equal(spoofed.response.status, 403);
  assert.equal(spoofed.data.code, 'EMPLOYEE_EXPERIENCE_SELF_REQUIRED');

  const submitted = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/draft`, { method: 'POST', body: { idempotencyKey: 'cv-submit', sourceProfile: 'iris', projectId: project.data.project.id, taskId: 'task-1', deliverableId: 'deliverable-1', title: '完成需求梳理', summary: '整理独立站需求并形成可执行范围。', claimedOutcome: '项目方案一次通过', evidence: [{ type: 'deliverable', id: 'deliverable-1', note: '项目交付物' }] } });
  assert.equal(submitted.response.status, 201, JSON.stringify(submitted.data));
  assert.equal(submitted.data.experience.status, 'pending_verification');

  const invalidVerifier = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/${submitted.data.experience.id}/verify`, { method: 'POST', body: { idempotencyKey: 'cv-invalid-verifier', sourceProfile: 'iris', decision: 'verify' } });
  assert.equal(invalidVerifier.response.status, 403);
  assert.equal(invalidVerifier.data.code, 'EMPLOYEE_EXPERIENCE_PROJECT_LEAD_REQUIRED');

  const verified = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/${submitted.data.experience.id}/verify`, { method: 'POST', body: { idempotencyKey: 'cv-verify', sourceProfile: 'max', decision: 'verify', note: '交付物与项目记录一致。' } });
  assert.equal(verified.response.status, 200, JSON.stringify(verified.data));
  assert.equal(verified.data.experience.status, 'verified');

  const published = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/${submitted.data.experience.id}/publish`, { method: 'POST', body: { idempotencyKey: 'cv-publish', sourceProfile: 'max' } });
  assert.equal(published.response.status, 200, JSON.stringify(published.data));
  assert.equal(published.data.experience.status, 'published');
  assert.equal(published.data.experience.cvVersion, 1);
  assert.ok(published.data.experience.memoryId);
  assert.equal(published.data.employee.profile.cv.entries[0].projectId, project.data.project.id);
  assert.equal(published.data.employee.profile.verifiedPerformance, 5);

  const retracted = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/${submitted.data.experience.id}/retract`, {
    method: 'POST', body: { idempotencyKey: 'cv-retract', reason: '回归测试撤回错误履历。' },
  });
  assert.equal(retracted.response.status, 200, JSON.stringify(retracted.data));
  assert.equal(retracted.data.experience.status, 'rejected');
  assert.equal(retracted.data.employee.profile.cv.entries.length, 0);
  assert.equal(retracted.data.employee.profile.verifiedPerformance, 0);
  assert.equal(retracted.data.employee.profile.companyFamiliarity, 0);

  const memories = await request(ctx, `/api/memory?scope=agent&subjectId=iris&status=rejected`);
  assert.equal(memories.response.status, 200);
  assert.ok(memories.data.entries.some((entry) => entry.id === published.data.experience.memoryId && entry.kind === 'agent_experience'));
});

test('disputed experience requires Max arbitration before publication', async (t) => {
  const ctx = await startApp(t);
  const company = await request(ctx, '/api/company');
  const employees = Object.fromEntries(company.data.employees.map((employee) => [employee.agentId, employee]));
  const project = await request(ctx, '/api/company/projects', { method: 'POST', body: { idempotencyKey: 'cv-dispute-project', title: '争议履历项目', leadEmployeeId: employees.max.id, members: [{ employeeId: employees.iris.id, role: 'member' }] } });
  const submitted = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/draft`, { method: 'POST', body: { idempotencyKey: 'cv-dispute-submit', sourceProfile: 'iris', projectId: project.data.project.id, title: '争议交付', summary: '提交一项待核对交付。', evidence: [{ type: 'task', id: 'task-disputed' }] } });
  const disputed = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/${submitted.data.experience.id}/verify`, { method: 'POST', body: { idempotencyKey: 'cv-dispute', sourceProfile: 'max', decision: 'dispute', note: '证据与交付结果存在差异。' } });
  assert.equal(disputed.data.experience.status, 'disputed');

  const blocked = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/${submitted.data.experience.id}/publish`, { method: 'POST', body: { idempotencyKey: 'cv-publish-before-arbitration', sourceProfile: 'iris' } });
  assert.equal(blocked.response.status, 409);
  assert.equal(blocked.data.code, 'EMPLOYEE_EXPERIENCE_NOT_VERIFIED');

  const arbitrated = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/${submitted.data.experience.id}/arbitrate`, { method: 'POST', body: { idempotencyKey: 'cv-arbitrate', sourceProfile: 'max', decision: 'accept', note: '补充核对后确认交付成立。' } });
  assert.equal(arbitrated.response.status, 200, JSON.stringify(arbitrated.data));
  assert.equal(arbitrated.data.experience.status, 'verified');
});

test('project lead cannot self-verify and inherits Max final review after completion', async (t) => {
  const ctx = await startApp(t);
  const company = await request(ctx, '/api/company');
  const employees = Object.fromEntries(company.data.employees.map((employee) => [employee.agentId, employee]));
  const created = await request(ctx, '/api/company/projects', {
    method: 'POST',
    body: { idempotencyKey: 'lead-cv-project', title: '负责人终审履历项目', leadEmployeeId: employees.iris.id },
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));

  const confirmed = await request(ctx, `/api/company/projects/${created.data.project.id}/confirm`, {
    method: 'POST', body: { idempotencyKey: 'lead-cv-confirm', expectedRevision: created.data.project.revision },
  });
  const started = await request(ctx, `/api/company/projects/${created.data.project.id}/start`, {
    method: 'POST', body: { idempotencyKey: 'lead-cv-start', expectedRevision: confirmed.data.project.revision },
  });
  assert.equal(started.data.project.status, 'running');

  const pending = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/draft`, {
    method: 'POST',
    body: { idempotencyKey: 'lead-cv-pending', sourceProfile: 'iris', projectId: created.data.project.id, title: '负责人过程记录', summary: '完成项目日常推进。', evidence: [{ type: 'task', id: 'lead-task' }] },
  });
  const selfVerified = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/${pending.data.experience.id}/verify`, {
    method: 'POST', body: { idempotencyKey: 'lead-cv-self-verify', sourceProfile: 'iris', decision: 'verify' },
  });
  assert.equal(selfVerified.response.status, 403);
  assert.equal(selfVerified.data.code, 'EMPLOYEE_EXPERIENCE_SELF_VERIFICATION_FORBIDDEN');

  const leadReviewed = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/lead-review`, {
    method: 'POST', body: { idempotencyKey: 'lead-cv-lead-review', sourceProfile: 'iris', expectedRevision: started.data.project.revision },
  });
  const maxReviewed = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/max-review`, {
    method: 'POST', body: { idempotencyKey: 'lead-cv-max-review', sourceProfile: 'max', expectedRevision: leadReviewed.data.project.revision },
  });
  const completed = await request(ctx, `/api/company/projects/${created.data.project.id}/agent-actions/publish`, {
    method: 'POST', body: { idempotencyKey: 'lead-cv-publish', sourceProfile: 'max', expectedRevision: maxReviewed.data.project.revision },
  });
  assert.equal(completed.data.project.status, 'completed', JSON.stringify(completed.data));
  assert.ok(completed.data.project.maxReviewedAt);

  const inherited = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences/draft`, {
    method: 'POST',
    body: {
      idempotencyKey: 'lead-cv-inherited', sourceProfile: 'iris', projectId: created.data.project.id,
      title: '负责人最终交付', summary: '按项目目标完成交付并通过终审。', claimedOutcome: 'Max 最终审核通过',
      evidence: [{ type: 'deliverable', id: 'lead-deliverable', note: '负责人真实交付' }],
    },
  });
  assert.equal(inherited.response.status, 201, JSON.stringify(inherited.data));
  assert.equal(inherited.data.experience.status, 'verified');
  assert.equal(inherited.data.experience.verifierEmployeeId, employees.max.id);
  assert.ok(inherited.data.experience.evidence.some((item) => item.type === 'project_final_review'));

  const drained = await request(ctx, '/api/company/operations/drain', { method: 'POST', body: { limit: 50 } });
  assert.equal(drained.response.status, 200, JSON.stringify(drained.data));
  const projected = await request(ctx, '/api/company/operations/drain', { method: 'POST', body: { limit: 50 } });
  assert.equal(projected.response.status, 200, JSON.stringify(projected.data));
  const experiences = await request(ctx, `/api/company/employees/${employees.iris.id}/experiences`);
  const published = experiences.data.experiences.find((item) => item.id === inherited.data.experience.id);
  assert.equal(published.status, 'published', JSON.stringify(experiences.data));
  assert.equal(published.projectTitle, '负责人终审履历项目');
  assert.equal(published.verifierName, 'Max');

  let knowledge = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    knowledge = await request(ctx, `/api/company/knowledge/search?q=${encodeURIComponent('负责人最终交付')}`);
    if (knowledge.data.results?.some((item) => String(item.relativePath || item.path || '').startsWith('01_员工档案/'))) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(knowledge.response.status, 200, JSON.stringify(knowledge.data));
  assert.ok(knowledge.data.results.some((item) => String(item.relativePath || item.path || '').includes('01_员工档案/')));
  const verifierKnowledge = await request(ctx, `/api/company/knowledge/search?q=${encodeURIComponent('验证方：Max')}`);
  assert.ok(verifierKnowledge.data.results.some((item) => String(item.relativePath || item.path || '').includes('01_员工档案/')));
});
