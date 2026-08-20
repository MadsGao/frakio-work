export const FOUNDING_ROLES = [
  { slug: 'chief_assistant', name: '首席助理', defaultAgentId: 'iris', required: true },
  { slug: 'ceo', name: 'CEO', defaultAgentId: 'max', required: true },
  { slug: 'recruiting_lead', name: '招聘负责人', defaultAgentId: 'freya', required: false },
];

export function defaultFounderAgents() {
  const runtimePolicy = { defaultRuntimeId: 'pi', allowedRuntimeIds: ['pi'], defaultHarnessId: 'native', permissionProfileId: 'default' };
  return [
    { id: 'iris', name: 'Iris', role: '首席助理', model: '', color: '#2563eb', soul: '冷静、细致，把用户的想法整理成清晰目标，但不替用户决定是否立项。', scope: '日常沟通、需求澄清、目标草稿和用户待办。', source: 'frakio-founder', profileName: '', notes: '', avatarUrl: '', runtimePolicy: { ...runtimePolicy } },
    { id: 'max', name: 'Max', role: 'CEO', model: '', color: '#111827', soul: '负责全局经营、项目组合和资源协调，以可验证交付为准。', scope: '立项规划、资源统筹、项目变更、跨项目裁决和最终汇报。', source: 'frakio-founder', profileName: '', notes: '', avatarUrl: '', runtimePolicy: { ...runtimePolicy } },
  ];
}

export function defaultCompanyPolicy(timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC') {
  return {
    instructionPrecedence: ['system', 'user', 'company_policy', 'company_role', 'project', 'employee_profile'],
    autonomy: { mode: 'event_driven', reviewIntervalMinutes: 30, maxActionsPerCycle: 20, maxMeetingRounds: 12, maxActiveRunsPerAgent: 1 },
    recruitment: { mode: 'manual', maxEmployees: null, allowedModelIds: [], maxNewEmployeesPerProject: null },
    approvals: { goalConfirmation: 'user', projectLaunch: 'user', externalActions: 'user', destructiveActions: 'user', budgetIncrease: 'user' },
    billing: { baseCurrency: 'CNY', acceptedPriceCurrencies: ['CNY', 'USD'], hardBudgetDefault: false },
    timezone,
  };
}

function employeeProfile(agent) {
  return {
    color: agent.color || '',
    avatarUrl: agent.avatarUrl || '',
    soul: agent.soul || '',
    scope: agent.scope || '',
    model: agent.model || '',
    runtimePolicy: agent.runtimePolicy || {},
    source: agent.source || '',
  };
}

export function syncCompanyStatus(store) {
  const roles = store.listCompanyRoles();
  const ready = roles.filter((role) => role.required).every((role) => role.employeeId);
  const company = store.getCompany();
  if (!company || company.status === (ready ? 'ready' : 'setup_required')) return company;
  return store.updateCompany(company.id, { status: ready ? 'ready' : 'setup_required' });
}

export function ensureCompanyDomain({ store, state }) {
  const marker = store.getCompanyMigrationMarker('company-domain-v1');
  const bootstrapSource = state.companyBootstrap?.source === 'fresh_install' ? 'fresh_install' : 'legacy_upgrade';
  const timezone = String(state.companyBootstrap?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const policy = defaultCompanyPolicy(timezone);
  store.transaction((transaction) => {
    transaction.ensureCompany({ name: 'Frakio Company', status: 'setup_required', baseCurrency: 'CNY', timezone, policy });
    for (const role of FOUNDING_ROLES) transaction.ensureCompanyRole(role);
    for (const agent of state.agents || []) {
      transaction.upsertEmployee({ agentId: agent.id, sourceAgentId: agent.id, name: agent.name, role: agent.role, employmentStatus: 'active', profile: employeeProfile(agent) });
    }
    if (!marker && bootstrapSource === 'fresh_install') {
      for (const role of FOUNDING_ROLES) {
        const employee = transaction.getEmployeeByAgentId(role.defaultAgentId);
        if (employee) transaction.bindCompanyRole(role.slug, employee.id);
      }
    }
    if (!marker) {
      transaction.setCompanyMigrationMarker('company-domain-v1', { source: bootstrapSource, employeeCount: (state.agents || []).length, migratedAt: new Date().toISOString() });
      transaction.appendCompanyEvent({ idempotencyKey: `company-domain-v1:${bootstrapSource}`, type: 'company.domain.initialized', aggregateType: 'company', aggregateId: 'company_default', payload: { source: bootstrapSource, employeeCount: (state.agents || []).length } });
    }
  });
  return syncCompanyStatus(store);
}

export function companySnapshot(store) {
  const employees = store.listEmployees();
  const employeeById = new Map(employees.map((employee) => [employee.id, employee]));
  const roles = store.listCompanyRoles().map((role) => ({ ...role, employee: role.employeeId ? employeeById.get(role.employeeId) || null : null }));
  return { company: store.getCompany(), roles, employees };
}

export function migrationPreview(store, state) {
  const snapshot = companySnapshot(store);
  const agents = (state.agents || []).map((agent) => ({ id: agent.id, name: agent.name, role: agent.role || '', model: agent.model || '', avatarUrl: agent.avatarUrl || '' }));
  const suggestions = Object.fromEntries(FOUNDING_ROLES.map((role) => {
    const exact = agents.find((agent) => agent.id === role.defaultAgentId)
      || agents.find((agent) => agent.name.toLowerCase() === role.defaultAgentId.toLowerCase());
    return [role.slug, exact?.id || ''];
  }));
  return { source: state.companyBootstrap?.source || 'legacy_upgrade', ...snapshot, agents, suggestions };
}

export function bindRoleToAgent(store, slug, agentId, options = {}) {
  const employee = agentId ? store.getEmployeeByAgentId(agentId) : null;
  if (agentId && !employee) return { error: 'AGENT_NOT_EMPLOYEE' };
  const result = store.bindCompanyRole(slug, employee?.id || '', options);
  if (!result?.error && !result?.conflict) syncCompanyStatus(store);
  return result;
}

export function mountCompanyDomainRoutes(app, dependencies) {
  const { runtimeStore, readState, writeState } = dependencies;

  app.get('/api/company', (_req, res) => res.json(companySnapshot(runtimeStore)));
  app.get('/api/company/roles', (_req, res) => res.json({ roles: companySnapshot(runtimeStore).roles }));

  app.get('/api/company/migration/preview', async (_req, res) => {
    res.json(migrationPreview(runtimeStore, await readState()));
  });

  app.post('/api/company/migration/commit', async (req, res) => {
    try {
      const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
      if (!idempotencyKey) return res.status(400).json({ error: 'idempotencyKey 不能为空。', code: 'IDEMPOTENCY_KEY_REQUIRED' });
      const bindings = req.body?.bindings && typeof req.body.bindings === 'object' ? req.body.bindings : {};
      runtimeStore.transaction((store) => {
        for (const role of FOUNDING_ROLES) {
          if (!(role.slug in bindings)) continue;
          const result = bindRoleToAgent(store, role.slug, String(bindings[role.slug] || ''));
          if (result?.error) throw Object.assign(new Error(result.error), { code: result.error, status: 409 });
        }
        store.appendCompanyEvent({ idempotencyKey: `company-migration-commit:${idempotencyKey}`, type: 'company.roles.confirmed', aggregateType: 'company', aggregateId: 'company_default', actorType: 'user', actorId: 'default', payload: { bindings } });
      });
      const state = await readState();
      state.companyBootstrap = { ...(state.companyBootstrap || {}), setupStatus: runtimeStore.getCompany()?.status || 'setup_required', confirmedAt: new Date().toISOString() };
      await writeState(state);
      res.json(companySnapshot(runtimeStore));
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '公司岗位迁移失败。', code: error.code || 'COMPANY_MIGRATION_FAILED' });
    }
  });

  app.patch('/api/company/roles/:slug', async (req, res) => {
    const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
    if (!idempotencyKey) return res.status(400).json({ error: 'idempotencyKey 不能为空。', code: 'IDEMPOTENCY_KEY_REQUIRED' });
    try {
      const result = runtimeStore.transaction((store) => {
        const role = bindRoleToAgent(store, req.params.slug, String(req.body?.agentId || ''), { expectedRevision: req.body?.expectedRevision });
        if (role?.conflict) return role;
        if (role?.error) throw Object.assign(new Error(role.error), { code: role.error, status: 409 });
        store.appendCompanyEvent({ idempotencyKey: `company-role:${req.params.slug}:${idempotencyKey}`, type: role.employeeId ? 'company.role.assigned' : 'company.role.vacated', aggregateType: 'company_role', aggregateId: role.slug, actorType: 'user', actorId: 'default', payload: { employeeId: role.employeeId } });
        return role;
      });
      if (result?.conflict) return res.status(409).json({ error: '岗位已被其他操作更新。', code: 'REVISION_CONFLICT', current: result.current });
      res.json({ role: result, snapshot: companySnapshot(runtimeStore) });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '岗位绑定失败。', code: error.code || 'ROLE_BINDING_FAILED' });
    }
  });

  app.patch('/api/company', (req, res) => {
    const company = runtimeStore.updateCompany('company_default', {
      name: req.body?.name,
      timezone: req.body?.timezone,
      policy: req.body?.policy,
    }, { expectedRevision: req.body?.expectedRevision });
    if (company?.conflict) return res.status(409).json({ error: '公司设置已被其他操作更新。', code: 'REVISION_CONFLICT', current: company.current });
    res.json({ company });
  });
}
