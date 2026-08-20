import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRuntimeStore } from './runtime/store.mjs';
import { normalizeCompanyKnowledgeEvent, projectKnowledgePrefix } from './company/knowledge.mjs';

test('company knowledge event projection removes retry transport fields', () => {
  const raw = normalizeCompanyKnowledgeEvent({
    id: 'company-event-1', type: 'company.project.confirmed', aggregateType: 'project', aggregateId: 'project-1',
    actorType: 'user', actorId: 'default', createdAt: '2026-08-18T12:00:00.000Z', payload: { note: '已确认' },
  });
  const replay = normalizeCompanyKnowledgeEvent({
    id: 'outbox-1', topic: 'company.project.confirmed', aggregateType: 'project', aggregateId: 'project-1',
    createdAt: '2026-08-18T12:00:00.000Z', payload: {
      eventId: 'company-event-1', eventCursor: 8, eventIdempotencyKey: 'confirm-1', actorType: 'user', actorId: 'default',
      wakeRetryCount: 2, recoveredFromRunId: 'run-old', recoveryReason: 'restart', note: '已确认',
    },
  });
  assert.deepEqual(replay, raw);
});

test('project knowledge paths stay readable and unique for projects with the same title', () => {
  assert.equal(projectKnowledgePrefix('同名项目', 'project_12345678-aaaa'), '03_项目/同名项目--12345678');
  assert.notEqual(projectKnowledgePrefix('同名项目', 'project_12345678-aaaa'), projectKnowledgePrefix('同名项目', 'project_87654321-bbbb'));
});

async function startApp(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-knowledge-api-'));
  const home = path.join(parent, '.frakio-work');
  const sourcePath = path.join(home, 'legacy-project-vault');
  await mkdir(path.join(home, 'data'), { recursive: true });
  await mkdir(sourcePath, { recursive: true });
  await writeFile(path.join(sourcePath, 'private.md'), '# 项目 A 供应商\n\n只有项目 A 可以使用蓝海供应商。\n');
  await writeFile(path.join(home, 'data', 'workbench-state.json'), JSON.stringify({
    version: 10,
    features: { companyMemoryV1: true },
    ui: {}, agents: [], models: [], spaces: [], workspaces: [], threads: [],
    companyBootstrap: { source: 'legacy_upgrade', setupStatus: 'roles_required' },
    vaults: [{ id: 'vault-legacy-project', name: '旧项目库', path: sourcePath, kind: 'project', manifestPath: '.frakio/vault.json', trustedRulePaths: ['FRAKIO.md'], indexVersion: 2 }],
  }));
  process.env.FRAKIO_WORK_HOME = home;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?company-knowledge=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const session = await fetch(`${baseUrl}/api/session`);
  const headers = { cookie: session.headers.get('set-cookie')?.split(';')[0] || '', 'x-frakio-request': '1', 'content-type': 'application/json' };
  return { baseUrl, headers, home, sourcePath };
}

async function request(ctx, route, { method = 'GET', body } = {}) {
  const response = await fetch(`${ctx.baseUrl}${route}`, { method, headers: ctx.headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { response, data: await response.json() };
}

test('company knowledge initializes once and keeps project sources isolated', async (t) => {
  const ctx = await startApp(t);
  const first = await request(ctx, '/api/company/knowledge');
  const second = await request(ctx, '/api/company/knowledge');
  assert.equal(first.response.status, 200, JSON.stringify(first.data));
  assert.equal(second.data.binding.revision, first.data.binding.revision);
  for (const directory of ['00_公司治理', '01_员工档案', '02_招聘与组织', '03_项目', '04_公司知识', '05_重要记录', '06_模板', '99_归档']) await access(path.join(first.data.vault.path, directory));

  const projectA = await request(ctx, '/api/company/projects', { method: 'POST', body: { idempotencyKey: 'knowledge-project-a', title: '资料隔离 A', size: 'small' } });
  const projectB = await request(ctx, '/api/company/projects', { method: 'POST', body: { idempotencyKey: 'knowledge-project-b', title: '资料隔离 B', size: 'small' } });
  assert.equal(projectA.response.status, 201);
  assert.equal(projectB.response.status, 201);

  const preview = await request(ctx, '/api/company/knowledge/migration/preview');
  assert.equal(preview.data.entries.some((entry) => entry.vaultId === 'vault-legacy-project'), true);
  const connected = await request(ctx, '/api/company/knowledge/migration/commit', { method: 'POST', body: { idempotencyKey: 'connect-legacy-project', sources: [{ vaultId: 'vault-legacy-project', scope: 'project', projectId: projectA.data.project.id }] } });
  assert.equal(connected.response.status, 200, JSON.stringify(connected.data));
  assert.equal(connected.data.connected[0].mode, 'read_only');
  const replay = await request(ctx, '/api/company/knowledge/migration/commit', { method: 'POST', body: { idempotencyKey: 'connect-legacy-project', sources: [{ vaultId: 'vault-legacy-project', scope: 'project', projectId: projectA.data.project.id }] } });
  assert.equal(replay.data.connected[0].id, connected.data.connected[0].id);

  const visibleA = await request(ctx, `/api/company/knowledge/search?q=${encodeURIComponent('蓝海供应商')}&projectId=${encodeURIComponent(projectA.data.project.id)}`);
  const hiddenB = await request(ctx, `/api/company/knowledge/search?q=${encodeURIComponent('蓝海供应商')}&projectId=${encodeURIComponent(projectB.data.project.id)}`);
  assert.equal(visibleA.data.results.some((entry) => entry.sourceVaultId === 'vault-legacy-project'), true);
  assert.equal(hiddenB.data.results.some((entry) => entry.sourceVaultId === 'vault-legacy-project'), false);

  const disconnected = await request(ctx, `/api/company/knowledge/sources/${connected.data.connected[0].id}/disconnect`, { method: 'POST', body: {} });
  assert.equal(disconnected.data.source.status, 'disconnected');
  const afterDisconnect = await request(ctx, `/api/company/knowledge/search?q=${encodeURIComponent('蓝海供应商')}&projectId=${encodeURIComponent(projectA.data.project.id)}`);
  assert.equal(afterDisconnect.data.results.some((entry) => entry.sourceVaultId === 'vault-legacy-project'), false);
});

test('project lifecycle writes a compact, auditable project knowledge bundle', async (t) => {
  const ctx = await startApp(t);
  const created = await request(ctx, '/api/company/projects/start', {
    method: 'POST',
    body: {
      idempotencyKey: 'project-knowledge-bundle',
      title: '资料归档验收项目',
      description: '验证项目启动后资料自动归档。',
      desiredOutcome: '项目目录包含说明、协作规则、记录、交付物索引和总结。',
      assignmentMode: 'auto',
    },
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));
  const drained = await request(ctx, '/api/company/operations/drain', { method: 'POST', body: { limit: 20 } });
  assert.equal(drained.response.status, 200, JSON.stringify(drained.data));
  const knowledge = await request(ctx, `/api/company/knowledge/search?q=${encodeURIComponent('资料归档验收项目')}&projectId=${encodeURIComponent(created.data.project.id)}`);
  assert.equal(knowledge.response.status, 200, JSON.stringify(knowledge.data));
  const paths = knowledge.data.results.map((entry) => entry.relativePath);
  assert.equal(paths.some((item) => item.endsWith('/项目说明.md')), true);
  assert.equal(paths.some((item) => item.endsWith('/协作规则.md')), true);
  assert.equal(paths.some((item) => item.endsWith('/项目记录.md')), true);
  assert.equal(paths.some((item) => item.endsWith('/交付物索引.md')), true);
  assert.equal(paths.some((item) => item.endsWith('/项目总结.md')), true);
  const projectDocument = knowledge.data.results.find((entry) => entry.relativePath.endsWith('/项目说明.md'));
  const recordDocument = knowledge.data.results.find((entry) => entry.relativePath.endsWith('/项目记录.md'));
  const latestProjects = await request(ctx, '/api/company/projects');
  const latestProject = latestProjects.data.projects.find((entry) => entry.id === created.data.project.id);
  assert.match(projectDocument.relativePath, new RegExp(`--${created.data.project.id.replace(/^project_/, '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}/项目说明\\.md$`));
  assert.equal(projectDocument.citation, `[[${projectDocument.relativePath.replace(/\.md$/i, '')}]]`);
  assert.equal(projectDocument.frontmatter.project_id, created.data.project.id);
  assert.equal(Number(projectDocument.frontmatter.project_revision), latestProject.revision);
  assert.equal(Number(recordDocument.frontmatter.project_revision), latestProject.revision);
  assert.equal(recordDocument.frontmatter.project_status, latestProject.status);

  const failed = await request(ctx, `/api/company/projects/${created.data.project.id}/fail`, {
    method: 'POST',
    body: { idempotencyKey: 'project-knowledge-failed', expectedRevision: latestProject.revision, note: '验证异常状态仍同步资料。' },
  });
  assert.equal(failed.response.status, 200, JSON.stringify(failed.data));
  await request(ctx, '/api/company/operations/drain', { method: 'POST', body: { limit: 20 } });
  const failedKnowledge = await request(ctx, `/api/company/knowledge/search?q=${encodeURIComponent('验证异常状态仍同步资料')}&projectId=${encodeURIComponent(created.data.project.id)}`);
  const failedRecord = failedKnowledge.data.results.find((entry) => entry.relativePath.endsWith('/项目记录.md'));
  assert.equal(Number(failedRecord.frontmatter.project_revision), failed.data.project.revision);
  assert.equal(failedRecord.frontmatter.project_status, 'failed');
});

test('knowledge center refreshes the file tree when project scope changes', async () => {
  const source = await import('node:fs/promises').then(({ readFile }) => readFile(new URL('../web/src/company-center.tsx', import.meta.url), 'utf8'));
  const center = source.match(/function KnowledgeCenter\(\)[\s\S]*?(?=\nconst discussionStatusLabels)/)?.[0] || '';
  assert.match(center, /\[snapshot\?\.vault\.id, snapshot\?\.vault\.lastIndexedAt, projectId\]/);
  assert.match(center, /<strong>\{visibleFiles\.length\}<\/strong><small>\{projectId \? '当前项目范围'/);
});

test('same-title project searches cannot cross project knowledge boundaries', async (t) => {
  const ctx = await startApp(t);
  const create = (key) => request(ctx, '/api/company/projects/start', {
    method: 'POST',
    body: { idempotencyKey: key, title: '同名资料项目', description: `只属于 ${key}`, desiredOutcome: `检索只能返回 ${key}`, assignmentMode: 'auto' },
  });
  const first = await create('same-title-alpha');
  const second = await create('same-title-beta');
  await request(ctx, '/api/company/operations/drain', { method: 'POST', body: { limit: 100 } });
  const alpha = await request(ctx, `/api/company/knowledge/search?q=${encodeURIComponent('same-title-alpha')}&projectId=${encodeURIComponent(first.data.project.id)}`);
  const betaLeak = await request(ctx, `/api/company/knowledge/search?q=${encodeURIComponent('same-title-alpha')}&projectId=${encodeURIComponent(second.data.project.id)}`);
  assert.equal(alpha.data.results.some((entry) => entry.relativePath.includes(`--${first.data.project.id.replace(/^project_/, '').slice(0, 8)}/`)), true);
  assert.equal(betaLeak.data.results.some((entry) => entry.relativePath.includes(`--${first.data.project.id.replace(/^project_/, '').slice(0, 8)}/`)), false);
});

test('company memories keep provenance, review state and same-scope supersession', async (t) => {
  const ctx = await startApp(t);
  const accepted = await request(ctx, '/api/company/knowledge/memories', { method: 'POST', body: { idempotencyKey: 'company-memory-accepted', scope: 'company', fact: '公司发布必须有回滚方案', kind: 'company_rule', origin: 'user', userConfirmed: true, confidence: 0.95, source: 'acceptance-test' } });
  assert.equal(accepted.response.status, 201, JSON.stringify(accepted.data));
  assert.equal(accepted.data.memory.status, 'accepted');
  assert.equal(accepted.data.memory.companyId, 'company_default');
  assert.equal(accepted.data.memory.provenance[0].source, 'acceptance-test');

  const candidate = await request(ctx, '/api/company/knowledge/memories', { method: 'POST', body: { idempotencyKey: 'company-memory-candidate', scope: 'company', fact: '下次发布或许可以不做回归', kind: 'company_fact', origin: 'agent', userConfirmed: false, confidence: 0.7, sourceAgentId: 'max', threadId: 'thread-memory-test' } });
  assert.equal(candidate.data.memory.status, 'candidate');
  assert.equal(candidate.data.memory.authority, 'agent_proposed');
  const confirmed = await request(ctx, `/api/company/knowledge/memories/${candidate.data.memory.id}/confirm`, { method: 'POST', body: { confidence: 0.92, supersedesId: accepted.data.memory.id } });
  assert.equal(confirmed.response.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.memory.status, 'accepted');
  assert.equal(confirmed.data.memory.supersedesId, accepted.data.memory.id);

  const project = await request(ctx, '/api/company/projects', { method: 'POST', body: { idempotencyKey: 'knowledge-memory-project', title: '记忆项目', size: 'small' } });
  const projectMemory = await request(ctx, '/api/company/knowledge/memories', { method: 'POST', body: { idempotencyKey: 'project-memory-candidate', scope: 'project', projectId: project.data.project.id, fact: '项目只在周五发布', kind: 'project_rule', origin: 'agent', userConfirmed: false, confidence: 0.7 } });
  const crossScope = await request(ctx, `/api/company/knowledge/memories/${projectMemory.data.memory.id}/confirm`, { method: 'POST', body: { confidence: 0.9, supersedesId: confirmed.data.memory.id } });
  assert.equal(crossScope.response.status, 409);
  assert.equal(crossScope.data.code, 'MEMORY_SCOPE_CONFLICT');

  const store = createRuntimeStore(path.join(ctx.home, 'data', 'frakio.db'));
  assert.equal(store.getMemory(accepted.data.memory.id).status, 'superseded');
  assert.equal(store.getMemory(projectMemory.data.memory.id).status, 'candidate');
  store.close();
});

test('Agent home threads inherit company knowledge without leaking project knowledge', async (t) => {
  const ctx = await startApp(t);
  const knowledge = await request(ctx, '/api/company/knowledge');
  assert.equal(knowledge.response.status, 200, JSON.stringify(knowledge.data));

  const project = await request(ctx, '/api/company/projects', {
    method: 'POST',
    body: { idempotencyKey: 'home-context-project', title: '主线隔离项目', size: 'small' },
  });
  assert.equal(project.response.status, 201, JSON.stringify(project.data));

  const sharedDirectory = path.join(knowledge.data.vault.path, '04_公司知识');
  const projectPrefix = projectKnowledgePrefix(project.data.project.title, project.data.project.id);
  const projectDirectory = path.join(knowledge.data.vault.path, ...projectPrefix.split('/'));
  await Promise.all([mkdir(sharedDirectory, { recursive: true }), mkdir(projectDirectory, { recursive: true })]);
  await writeFile(path.join(sharedDirectory, 'shared-context.md'), '# 公司共享口令\n\n公司共享口令是 ORCHID-SHARED-771。\n');
  await writeFile(path.join(projectDirectory, 'private-context.md'), '# 项目私有口令\n\n项目私有口令是 COBALT-PROJECT-992。\n');
  const indexed = await request(ctx, `/api/vaults/${knowledge.data.vault.id}/index`, { method: 'POST', body: {} });
  assert.equal(indexed.response.status, 200, JSON.stringify(indexed.data));

  const createdAgent = await request(ctx, '/api/agents', {
    method: 'POST',
    body: { name: '资料边界 Agent', role: '测试', requestId: 'context-boundary-agent' },
  });
  assert.equal(createdAgent.response.status, 200, JSON.stringify(createdAgent.data));
  const agentId = createdAgent.data.agent.id;
  const home = await request(ctx, `/api/agents/${encodeURIComponent(agentId)}/home-thread`);
  assert.equal(home.response.status, 200, JSON.stringify(home.data));
  const homePreview = await request(ctx, `/api/threads/${home.data.thread.id}/context-preview`, {
    method: 'POST',
    body: { agentId, query: 'ORCHID-SHARED-771 COBALT-PROJECT-992' },
  });
  assert.equal(homePreview.response.status, 200, JSON.stringify(homePreview.data));
  assert.equal(homePreview.data.retrievedPaths.some((entry) => entry.endsWith('04_公司知识/shared-context.md')), true);
  assert.equal(homePreview.data.retrievedPaths.some((entry) => entry.includes('private-context.md')), false);

  const workspace = await request(ctx, '/api/workspaces', {
    method: 'POST',
    body: { name: '资料边界工作区', mode: 'create', parentPath: ctx.home },
  });
  assert.equal(workspace.response.status, 200, JSON.stringify(workspace.data));
  const linked = await request(ctx, `/api/company/projects/${project.data.project.id}/workspaces`, {
    method: 'POST',
    body: { workspaceId: workspace.data.workspace.id, expectedRevision: project.data.project.revision, idempotencyKey: 'link-context-workspace' },
  });
  assert.equal(linked.response.status, 200, JSON.stringify(linked.data));
  const projectPreview = await request(ctx, `/api/threads/${workspace.data.thread.id}/context-preview`, {
    method: 'POST',
    body: { agentId, query: 'COBALT-PROJECT-992' },
  });
  assert.equal(projectPreview.response.status, 200, JSON.stringify(projectPreview.data));
  assert.equal(projectPreview.data.retrievedPaths.some((entry) => entry.endsWith(`${projectPrefix}/private-context.md`)), true);
});
