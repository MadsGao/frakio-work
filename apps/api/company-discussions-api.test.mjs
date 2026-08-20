import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createRuntimeStore } from './runtime/store.mjs';

async function startApp(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-discussions-api-'));
  process.env.FRAKIO_WORK_HOME = path.join(parent, '.frakio-work');
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?company-discussions=${Date.now()}-${Math.random()}`);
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

test('company and project discussions preserve replies, authority and escalation', async (t) => {
  const ctx = await startApp(t);
  const company = await request(ctx, '/api/company');
  const employees = Object.fromEntries(company.data.employees.map((employee) => [employee.agentId, employee]));
  const project = await request(ctx, '/api/company/projects', { method: 'POST', body: { idempotencyKey: 'discussion-project', title: '讨论验收项目', leadEmployeeId: employees.max.id, size: 'small' } });
  assert.equal(project.response.status, 201);
  const discussion = await request(ctx, '/api/company/discussions', { method: 'POST', body: { idempotencyKey: 'discussion-project-thread', scope: 'project', scopeId: project.data.project.id, title: '上线风险讨论', type: 'blocker', participantEmployeeIds: [employees.iris.id], body: '请确认上线前的回滚方案。' } });
  assert.equal(discussion.response.status, 201, JSON.stringify(discussion.data));
  assert.equal(discussion.data.discussion.decisionAuthority, 'lead');
  assert.equal(discussion.data.messages.length, 1);
  const reply = await request(ctx, `/api/company/discussions/${discussion.data.discussion.id}/messages`, { method: 'POST', body: { idempotencyKey: 'discussion-reply-1', sourceProfile: 'iris', actorType: 'agent', actorId: 'max', body: '回滚脚本已经准备好，建议先灰度。', kind: 'proposal', parentId: discussion.data.messages[0].id } });
  assert.equal(reply.response.status, 201, JSON.stringify(reply.data));
  assert.equal(reply.data.messages[1].employee.agentId, 'iris');
  const resolved = await request(ctx, `/api/company/discussions/${discussion.data.discussion.id}/resolve`, { method: 'POST', body: { idempotencyKey: 'discussion-resolve-1', sourceProfile: 'max', actorType: 'agent', actorId: 'iris', resolution: '采用灰度发布和回滚脚本，项目负责人跟进。' } });
  assert.equal(resolved.response.status, 200, JSON.stringify(resolved.data));
  assert.equal(resolved.data.discussion.status, 'resolved');
  assert.equal(resolved.data.discussion.resolvedBy.id, 'max');
  const duplicate = await request(ctx, `/api/company/discussions/${discussion.data.discussion.id}/resolve`, { method: 'POST', body: { idempotencyKey: 'discussion-resolve-1', sourceProfile: 'max', actorType: 'agent', actorId: 'iris', resolution: '相同结论' } });
  assert.equal(duplicate.data.idempotentReplay, true);

  const companyThread = await request(ctx, '/api/company/discussions', { method: 'POST', body: { idempotencyKey: 'discussion-company-thread', title: '跨项目资源冲突', type: 'decision' } });
  assert.equal(companyThread.data.discussion.decisionAuthority, 'max');
  const escalated = await request(ctx, `/api/company/discussions/${companyThread.data.discussion.id}/escalate`, { method: 'POST', body: { idempotencyKey: 'discussion-escalate-1', sourceProfile: 'max', actorType: 'agent', actorId: 'iris', reason: '需要用户决定是否扩大范围。' } });
  assert.equal(escalated.response.status, 200, JSON.stringify(escalated.data));
  assert.equal(escalated.data.discussion.decisionAuthority, 'user');
  const blocked = await request(ctx, `/api/company/discussions/${companyThread.data.discussion.id}/resolve`, { method: 'POST', body: { idempotencyKey: 'discussion-user-required', sourceProfile: 'max', actorType: 'agent', actorId: 'max', resolution: '不能替用户决定。' } });
  assert.equal(blocked.response.status, 403);
  const userResolution = await request(ctx, `/api/company/discussions/${companyThread.data.discussion.id}/resolve`, { method: 'POST', body: { idempotencyKey: 'discussion-user-resolve', resolution: '用户批准扩大范围。' } });
  assert.equal(userResolution.data.discussion.status, 'resolved');
});

test('meeting rounds are bounded and agent participation is scoped', async (t) => {
  const ctx = await startApp(t);
  const meeting = await request(ctx, '/api/company/discussions', { method: 'POST', body: { idempotencyKey: 'discussion-meeting', title: '项目例会', type: 'meeting', maxRounds: 1, participantEmployeeIds: [] } });
  const first = await request(ctx, `/api/company/discussions/${meeting.data.discussion.id}/messages`, { method: 'POST', body: { idempotencyKey: 'meeting-first', sourceProfile: 'iris', actorType: 'agent', actorId: 'max', body: '我建议先验证关键路径。', kind: 'proposal' } });
  assert.equal(first.response.status, 201);
  assert.equal(first.data.discussion.currentRound, 1);
  const second = await request(ctx, `/api/company/discussions/${meeting.data.discussion.id}/messages`, { method: 'POST', body: { idempotencyKey: 'meeting-second', sourceProfile: 'max', actorType: 'iris', body: '我补充风险检查。', kind: 'comment' } });
  assert.equal(second.response.status, 409);
  assert.equal(second.data.code, 'DISCUSSION_ROUND_LIMIT');
});

test('discussion HTTP routes ignore spoofed actor fields and require a valid source profile', async (t) => {
  const ctx = await startApp(t);
  const companyThread = await request(ctx, '/api/company/discussions', { method: 'POST', body: { idempotencyKey: 'discussion-identity-thread', title: '身份校验讨论' } });
  assert.equal(companyThread.response.status, 201);
  const id = companyThread.data.discussion.id;
  const spoofed = await request(ctx, `/api/company/discussions/${id}/escalate`, { method: 'POST', body: { idempotencyKey: 'discussion-identity-spoof', actorType: 'agent', actorId: 'max', sourceProfile: 'iris', reason: '伪造 CEO 身份。' } });
  assert.equal(spoofed.response.status, 403);
  assert.equal(spoofed.data.code, 'DISCUSSION_ESCALATION_AUTHORITY_REQUIRED');
  const invalid = await request(ctx, `/api/company/discussions/${id}/messages`, { method: 'POST', body: { idempotencyKey: 'discussion-identity-invalid', sourceProfile: 'missing-profile', body: '不应写入。' } });
  assert.equal(invalid.response.status, 403);
  assert.equal(invalid.data.code, 'COMPANY_AGENT_IDENTITY_REQUIRED');
});

test('schema 25 upgrades to schema 26 and persists discussion messages', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-discussions-schema-'));
  const databasePath = path.join(root, 'frakio.db');
  const initial = createRuntimeStore(databasePath);
  initial.close();
  const legacy = new DatabaseSync(databasePath);
  legacy.prepare("UPDATE schema_meta SET value='25' WHERE key='schema_version'").run();
  legacy.close();
  const store = createRuntimeStore(databasePath);
  assert.equal(store.schemaVersion, 30);
  store.ensureCompany({});
  const discussion = store.createDiscussion({ idempotencyKey: 'schema-discussion', title: '持久化讨论' });
  store.createDiscussionMessage({ discussionId: discussion.id, idempotencyKey: 'schema-discussion-message', body: '持久化发言' });
  store.close();
  const reopened = createRuntimeStore(databasePath);
  assert.equal(reopened.listDiscussionMessages(discussion.id)[0].body, '持久化发言');
  reopened.close();
});
