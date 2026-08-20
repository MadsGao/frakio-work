import { randomUUID } from 'node:crypto';

const COMPANY_ID = 'company_default';

function errorWithStatus(message, status = 400, code = '') {
  return Object.assign(new Error(message), { status, code });
}

export function projectKnowledgePrefix(projectName, projectId = '') {
  const readable = String(projectName || '').trim().replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').slice(0, 100).replace(/[. ]+$/g, '');
  const fallback = String(projectId || '').replace(/[^A-Za-z0-9_-]/g, '_');
  const identity = String(projectId || '').replace(/^project_/, '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  return `03_项目/${readable || fallback || '未命名项目'}${identity ? `--${identity}` : ''}`;
}

export function employeeKnowledgePrefix(employeeName, employeeId = '') {
  const readable = String(employeeName || '').trim().replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').slice(0, 80).replace(/[. ]+$/g, '');
  const fallback = String(employeeId || '').replace(/[^A-Za-z0-9_-]/g, '_');
  const identity = String(employeeId || '').replace(/^employee_/, '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  return `01_员工档案/${readable || fallback || '未命名员工'}${identity ? `--${identity}` : ''}`;
}

export function normalizeCompanyKnowledgeEvent(event = {}) {
  const payload = { ...(event.payload || {}) };
  const eventId = String(payload.eventId || event.id || '').trim();
  const actorType = String(payload.actorType || event.actorType || 'system');
  const actorId = String(payload.actorId || event.actorId || '');
  for (const key of ['eventId', 'eventCursor', 'eventIdempotencyKey', 'actorType', 'actorId', 'wakeRetryCount', 'recoveredFromRunId', 'recoveryReason']) delete payload[key];
  return {
    id: eventId,
    type: String(event.topic || event.type || '').trim(),
    aggregateType: String(event.aggregateType || ''),
    aggregateId: String(event.aggregateId || ''),
    actorType,
    actorId,
    payload,
    createdAt: String(event.createdAt || ''),
  };
}

function publicVault(vault) {
  return {
    id: vault.id, name: vault.name, path: vault.path, kind: 'company', status: vault.status || 'indexed',
    documentCount: Number(vault.documentCount || 0), lastIndexedAt: vault.lastIndexedAt || null,
  };
}

function ensureProject(projects, projectId) {
  if (!projectId) return null;
  const project = projects.find((item) => item.id === projectId);
  if (!project) throw errorWithStatus('项目不存在。', 404, 'PROJECT_NOT_FOUND');
  return project;
}

export function companyKnowledgePrefixes(projectId = '', projects = []) {
  const project = projectId ? projects.find?.((item) => item.id === projectId) : null;
  return projectId
    ? ['00_公司治理', '04_公司知识', projectKnowledgePrefix(project?.title, projectId)]
    : ['00_公司治理', '01_员工档案', '04_公司知识', '05_重要记录', '06_模板'];
}

export function companyKnowledgeSnapshot({ binding, vault, sources, memories, pendingMemories }) {
  return {
    binding,
    vault: publicVault(vault),
    stats: {
      documents: Number(vault.documentCount || 0),
      memories: memories.length,
      pendingMemories: pendingMemories.length,
      connectedSources: sources.filter((source) => source.status === 'connected').length,
    },
    memories,
    sources,
  };
}

export function mountCompanyKnowledgeRoutes(app, dependencies) {
  const { runtimeStore, readState, writeState, memoryService, knowledgeGateway, ensureCompanyKnowledge } = dependencies;

  async function current() {
    const state = await readState();
    const ensured = await ensureCompanyKnowledge(state);
    if (ensured.changed) await writeState(state);
    return { state, vault: ensured.vault, binding: ensured.binding };
  }

  app.get('/api/company/knowledge', async (req, res) => {
    try {
      const { vault, binding } = await current();
      const projectId = String(req.query?.projectId || '').trim();
      if (projectId) ensureProject(runtimeStore.listCompanyProjects({ companyId: COMPANY_ID }), projectId);
      const sources = runtimeStore.listCompanyKnowledgeSources({ companyId: COMPANY_ID });
      const companyMemories = runtimeStore.listMemory({ scope: 'company', subjectId: COMPANY_ID, status: '', limit: 200 });
      const projectMemories = projectId ? runtimeStore.listMemory({ scope: 'project', subjectId: projectId, status: '', limit: 200 }) : [];
      const memories = [...projectMemories, ...companyMemories];
      const pendingMemories = memories.filter((entry) => entry.status === 'candidate');
      res.json({ ...companyKnowledgeSnapshot({ binding, vault, sources, memories, pendingMemories }), projectId });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '公司资料库读取失败。', code: error.code || 'COMPANY_KNOWLEDGE_READ_FAILED' });
    }
  });

  app.get('/api/company/knowledge/search', async (req, res) => {
    try {
      const { state, vault } = await current();
      const query = String(req.query?.q || '').trim();
      if (!query) return res.json({ results: [], projectId: String(req.query?.projectId || '') });
      const projectId = String(req.query?.projectId || '').trim();
      const projects = runtimeStore.listCompanyProjects({ companyId: COMPANY_ID });
      ensureProject(projects, projectId);
      const prefixes = companyKnowledgePrefixes(projectId, projects);
      const own = await knowledgeGateway.search(vault, query, { limit: Math.max(1, Math.min(50, Number(req.query?.limit || 20))), pathPrefixes: prefixes });
      const allowedSources = runtimeStore.listCompanyKnowledgeSources({ companyId: COMPANY_ID, status: 'connected', ...(projectId ? { projectId } : {}) });
      const sourceResults = await Promise.all(allowedSources.map(async (source) => {
        const sourceVault = state.vaults.find((item) => item.id === source.vaultId);
        if (!sourceVault || sourceVault.kind === 'personal' || (source.scope === 'project' && source.projectId !== projectId)) return [];
        return knowledgeGateway.search(sourceVault, query, { limit: 20 }).then((items) => items.map((item) => ({ ...item, sourceVaultId: sourceVault.id, sourceVaultName: sourceVault.name, sourceScope: source.scope, sourceProjectId: source.projectId }))).catch(() => []);
      }));
      res.json({ projectId, results: [...own.map((item) => ({ ...item, sourceVaultId: vault.id, sourceVaultName: vault.name, sourceScope: projectId ? 'project' : 'company', sourceProjectId: projectId })), ...sourceResults.flat()] });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '公司资料库检索失败。', code: error.code || 'COMPANY_KNOWLEDGE_SEARCH_FAILED' });
    }
  });

  app.get('/api/company/knowledge/rules', async (req, res) => {
    try {
      const { vault } = await current();
      const rules = await knowledgeGateway.trustedRules(vault);
      res.json({ rules });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '公司规则读取失败。' });
    }
  });

  app.post('/api/company/knowledge/memories', async (req, res) => {
    try {
      const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
      if (!idempotencyKey) throw errorWithStatus('idempotencyKey 不能为空。', 400, 'IDEMPOTENCY_KEY_REQUIRED');
      const scope = req.body?.scope === 'project' ? 'project' : 'company';
      const state = await readState();
      const projects = runtimeStore.listCompanyProjects({ companyId: COMPANY_ID });
      const projectId = String(req.body?.projectId || '').trim();
      if (scope === 'project') ensureProject(projects, projectId);
      const prior = runtimeStore.listMemory({ scope, subjectId: scope === 'project' ? projectId : COMPANY_ID, limit: 500 }).find((entry) => entry.sourceMessageId === idempotencyKey);
      if (prior) return res.status(201).json({ memory: prior, idempotentReplay: true });
      const memory = memoryService.propose({
        scope,
        subjectId: scope === 'project' ? projectId : COMPANY_ID,
        companyId: COMPANY_ID,
        projectId: scope === 'project' ? projectId : '',
        fact: String(req.body?.fact || '').trim(),
        kind: String(req.body?.kind || (scope === 'project' ? 'project_fact' : 'company_fact')),
        origin: String(req.body?.origin || 'user'),
        userConfirmed: req.body?.userConfirmed !== false,
        verifiedTask: Boolean(req.body?.verifiedTask),
        confidence: req.body?.confidence,
        sourceMessageId: idempotencyKey,
        sourceAgentId: String(req.body?.sourceAgentId || ''),
        threadId: String(req.body?.threadId || ''),
        vaultId: String(runtimeStore.getCompanyKnowledgeBinding(COMPANY_ID)?.vaultId || ''),
        provenance: [{ source: req.body?.source || 'company_knowledge_ui', sourceId: idempotencyKey, projectId, createdAt: new Date().toISOString() }],
        authority: req.body?.verifiedTask ? 'project_verified' : req.body?.origin === 'user' || req.body?.origin === undefined ? 'user_confirmed' : 'agent_proposed',
      });
      runtimeStore.appendCompanyEvent({ idempotencyKey: `company-memory:${idempotencyKey}`, type: memory.status === 'accepted' ? 'company.memory.accepted' : 'company.memory.proposed', aggregateType: 'memory', aggregateId: memory.id, actorType: 'user', actorId: 'default', payload: { scope, companyId: COMPANY_ID, projectId, status: memory.status } });
      res.status(201).json({ memory, idempotentReplay: false });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message || '公司记忆保存失败。', code: error.code || 'COMPANY_MEMORY_PROPOSE_FAILED' });
    }
  });

  app.post('/api/company/knowledge/memories/:id/confirm', (req, res) => {
    try {
      const current = runtimeStore.getMemory(req.params.id);
      if (!current || !['company', 'project'].includes(current.scope)) throw errorWithStatus('公司记忆不存在。', 404, 'MEMORY_NOT_FOUND');
      const supersedesId = String(req.body?.supersedesId || '').trim();
      if (supersedesId) {
        const prior = runtimeStore.getMemory(supersedesId);
        if (!prior || prior.scope !== current.scope || prior.companyId !== current.companyId || prior.projectId !== current.projectId) {
          throw errorWithStatus('只能替代同一公司或同一项目的记忆。', 409, 'MEMORY_SCOPE_CONFLICT');
        }
      }
      const memory = memoryService.confirm(req.params.id, { confidence: req.body?.confidence, supersedesId: supersedesId || null, actorId: 'default', idempotencyKey: `company-memory-confirm:${req.params.id}:${supersedesId}` });
      res.json({ memory });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message || '公司记忆确认失败。', code: error.code || 'COMPANY_MEMORY_CONFIRM_FAILED' });
    }
  });

  app.get('/api/company/knowledge/migration/preview', async (_req, res) => {
    try {
      const { state, vault } = await current();
      const projects = runtimeStore.listCompanyProjects({ companyId: COMPANY_ID });
      const entries = state.vaults.filter((item) => item.id !== vault.id).map((sourceVault) => {
        const project = projects.find((item) => item.workspaceIds.includes(sourceVault.id) || state.workspaces.some((workspace) => workspace.vaultId === sourceVault.id && item.workspaceIds.includes(workspace.id)));
        return { vaultId: sourceVault.id, name: sourceVault.name, kind: sourceVault.kind, path: sourceVault.path, suggestedScope: project ? 'project' : 'company', suggestedProjectId: project?.id || '', defaultMode: 'read_only' };
      });
      res.json({ companyVault: publicVault(vault), entries, connected: runtimeStore.listCompanyKnowledgeSources({ companyId: COMPANY_ID }) });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '资料库迁移预览失败。', code: 'COMPANY_KNOWLEDGE_MIGRATION_PREVIEW_FAILED' });
    }
  });

  app.post('/api/company/knowledge/migration/commit', async (req, res) => {
    try {
      const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
      if (!idempotencyKey) throw errorWithStatus('idempotencyKey 不能为空。', 400, 'IDEMPOTENCY_KEY_REQUIRED');
      const { state, vault } = await current();
      const rows = Array.isArray(req.body?.sources) ? req.body.sources : [];
      const connected = [];
      for (const row of rows) {
        const sourceVault = state.vaults.find((item) => item.id === String(row.vaultId || '') && item.id !== vault.id);
        if (!sourceVault) throw errorWithStatus('迁移来源资料库不存在。', 404, 'SOURCE_VAULT_NOT_FOUND');
        const scope = row.scope === 'project' ? 'project' : 'company';
        const projectId = scope === 'project' ? String(row.projectId || '') : '';
        if (scope === 'project') ensureProject(runtimeStore.listCompanyProjects({ companyId: COMPANY_ID }), projectId);
        connected.push(runtimeStore.upsertCompanyKnowledgeSource({ companyId: COMPANY_ID, vaultId: sourceVault.id, scope, projectId, idempotencyKey: `${idempotencyKey}:${sourceVault.id}:${scope}:${projectId}` }));
      }
      runtimeStore.appendCompanyEvent({ idempotencyKey: `company-knowledge-migration:${idempotencyKey}`, type: 'company.knowledge.sources.connected', aggregateType: 'company_knowledge', aggregateId: COMPANY_ID, actorType: 'user', actorId: 'default', payload: { count: connected.length, mode: 'read_only' } });
      res.json({ connected, binding: runtimeStore.getCompanyKnowledgeBinding(COMPANY_ID) });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message || '资料库迁移提交失败。', code: error.code || 'COMPANY_KNOWLEDGE_MIGRATION_FAILED' });
    }
  });

  app.post('/api/company/knowledge/sources/:id/disconnect', (req, res) => {
    const source = runtimeStore.updateCompanyKnowledgeSource(req.params.id, { status: 'disconnected' });
    if (!source) return res.status(404).json({ error: '资料库来源不存在。', code: 'SOURCE_NOT_FOUND' });
    res.json({ source });
  });
}
