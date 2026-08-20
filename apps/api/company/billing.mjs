const COMPANY_ID = 'company_default';
const SCOPE_TYPES = new Set(['company', 'project', 'goal', 'employee']);
const PERIODS = new Set(['lifetime', 'monthly']);

function problem(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function price(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function pricingSnapshot(model = {}, capturedAt = new Date().toISOString(), modelId = '') {
  const selectedModelId = String(modelId || model.model || '').trim();
  const pricing = model.pricingByModel?.[selectedModelId] || model.pricing || {};
  return {
    input: price(pricing.input),
    output: price(pricing.output),
    cacheRead: price(pricing.cacheRead),
    cacheWrite: price(pricing.cacheCreation ?? pricing.cacheWrite),
    unit: 'million_tokens',
    currency: String(pricing.currency || 'USD').toUpperCase(),
    capturedAt,
  };
}

export function usageCost(tokens = {}, pricing = {}) {
  const rows = [
    [Math.max(0, Number(tokens.inputTokens || 0)), price(pricing.input)],
    [Math.max(0, Number(tokens.outputTokens || 0)), price(pricing.output)],
    [Math.max(0, Number(tokens.cacheReadTokens || 0)), price(pricing.cacheRead)],
    [Math.max(0, Number(tokens.cacheWriteTokens || 0)), price(pricing.cacheWrite)],
  ];
  const missing = rows.filter(([count, unitPrice]) => count > 0 && unitPrice === null).length;
  const configured = rows.filter(([, unitPrice]) => unitPrice !== null).length;
  const pricingStatus = missing ? (configured ? 'partial' : 'unknown') : configured ? 'known' : 'unknown';
  if (missing || (!configured && rows.some(([count]) => count > 0))) return { pricingStatus, costTotal: null };
  const costTotal = rows.reduce((sum, [count, unitPrice]) => sum + (count / 1_000_000) * Number(unitPrice || 0), 0);
  return { pricingStatus, costTotal: Math.round(costTotal * 100000000) / 100000000 };
}

export function projectForThread(store, state, thread) {
  if (!thread) return null;
  const explicit = String(thread.companyProjectId || thread.projectId || '').trim();
  if (explicit) return store.getCompanyProject(explicit);
  return store.listCompanyProjects({ companyId: COMPANY_ID, limit: 1000 }).find((project) => (project.workspaceIds || []).includes(thread.workspaceId)) || null;
}

export function billingContext(store, state, thread, agentId = '') {
  const project = projectForThread(store, state, thread);
  const employee = store.listEmployees().find((item) => item.agentId === String(agentId || '')) || null;
  return { projectId: project?.id || '', employeeId: employee?.id || '', goalIds: goalAllocationsForProject(store, project?.id || '').map((item) => item.goalId) };
}

function goalAllocationsForProject(store, projectId) {
  if (!projectId) return [];
  const links = store.listCompanyGoals({ companyId: COMPANY_ID, limit: 1000 })
    .flatMap((goal) => store.listGoalProjectLinks(goal.id).filter((link) => link.projectId === projectId).map((link) => ({ goalId: goal.id, weight: Math.max(0, Number(link.weight || 0)) })));
  const total = links.reduce((sum, link) => sum + link.weight, 0);
  return links.map((link) => ({ ...link, weight: total > 0 ? link.weight / total : 1 / Math.max(1, links.length) }));
}

export function recordBillingUsage({ store, state, run = {}, thread = null, usage = {}, modelProfileId = '', providerId = '', modelId = '', source = 'runtime', idempotencyKey = '' }) {
  const resolvedKey = idempotencyKey || `billing-run:${run.id || usage.runId}`;
  const existing = store.getBillingUsageByKey(resolvedKey);
  const agentId = String(run.agentId || usage.agentId || '');
  const employee = store.listEmployees().find((item) => item.agentId === agentId) || null;
  const project = projectForThread(store, state, thread);
  const profileId = String(modelProfileId || run.metadata?.modelProfileId || '');
  const model = (state.models || []).find((item) => item.id === profileId)
    || (state.models || []).find((item) => [item.model, item.name].includes(modelId || run.modelId))
    || {};
  const resolvedModelId = String(modelId || run.modelId || model.model || '');
  const snapshot = existing?.pricing && Object.keys(existing.pricing).length ? existing.pricing : pricingSnapshot(model, undefined, resolvedModelId);
  const tokens = {
    inputTokens: Math.max(Number(existing?.inputTokens || 0), Number(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? 0), 0),
    outputTokens: Math.max(Number(existing?.outputTokens || 0), Number(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? 0), 0),
    cacheReadTokens: Math.max(Number(existing?.cacheReadTokens || 0), Number(usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? usage.cached_input_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0), 0),
    cacheWriteTokens: Math.max(Number(existing?.cacheWriteTokens || 0), Number(usage.cacheWriteTokens ?? usage.cache_creation_input_tokens ?? usage.input_tokens_details?.cache_creation_tokens ?? 0), 0),
  };
  const totalTokens = Math.max(Number(existing?.totalTokens || 0), Number(usage.totalTokens ?? usage.total_tokens ?? tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens), 0);
  const cost = usageCost(tokens, snapshot);
  const task = run.metadata?.taskId ? store.getWorkTask(run.metadata.taskId) : null;
  return store.upsertBillingUsage({
    idempotencyKey: resolvedKey,
    companyId: COMPANY_ID,
    runId: String(run.id || usage.runId || ''),
    threadId: String(run.threadId || thread?.id || ''),
    workflowId: String(task?.workflowId || ''),
    taskId: String(run.metadata?.taskId || ''),
    agentId,
    employeeId: employee?.id || '',
    projectId: project?.id || '',
    goalAllocations: goalAllocationsForProject(store, project?.id || ''),
    providerId: String(providerId || model.providerKey || model.provider || run.runtimeId || ''),
    modelProfileId: profileId || model.id || '',
    modelId: resolvedModelId,
    currency: snapshot.currency,
    pricingStatus: cost.pricingStatus,
    pricing: snapshot,
    ...tokens,
    totalTokens,
    costTotal: cost.costTotal,
    estimated: Boolean(usage.estimated),
    source,
  });
}

function inPeriod(entry, period, at = new Date()) {
  if (period !== 'monthly') return true;
  const created = new Date(entry.createdAt);
  return created.getUTCFullYear() === at.getUTCFullYear() && created.getUTCMonth() === at.getUTCMonth();
}

function entryAllocation(entry, scopeType, scopeId) {
  if (scopeType === 'company') return 1;
  if (scopeType === 'project') return entry.projectId === scopeId ? 1 : 0;
  if (scopeType === 'employee') return entry.employeeId === scopeId ? 1 : 0;
  if (scopeType === 'goal') return Number(entry.goalAllocations.find((item) => item.goalId === scopeId)?.weight || 0);
  return 0;
}

export function billingScopeSummary(store, scopeType, scopeId = '', period = 'lifetime') {
  const budget = store.getBillingBudget(scopeType, scopeId, period, COMPANY_ID);
  const activeBudget = budget?.status === 'active' ? budget : null;
  const entries = store.listBillingUsage({ companyId: COMPANY_ID, limit: 5000 }).filter((entry) => inPeriod(entry, period));
  let spent = 0; let tokenTotal = 0; let usageCount = 0; let unknownPriceCount = 0;
  for (const entry of entries) {
    const allocation = entryAllocation(entry, scopeType, scopeId);
    if (!allocation) continue;
    usageCount += 1;
    tokenTotal += entry.totalTokens * allocation;
    if (entry.costTotal === null || (activeBudget && entry.currency !== activeBudget.currency)) unknownPriceCount += 1;
    else spent += entry.costTotal * allocation;
  }
  spent = Math.round(spent * 100000000) / 100000000;
  const softExceeded = activeBudget?.softLimit !== null && activeBudget?.softLimit !== undefined && spent >= activeBudget.softLimit;
  const hardExceeded = Boolean(activeBudget?.hardEnabled && activeBudget?.hardLimit !== null && activeBudget?.hardLimit !== undefined && spent >= activeBudget.hardLimit);
  return { scopeType, scopeId, period, currency: budget?.currency || entries.find((entry) => entryAllocation(entry, scopeType, scopeId))?.currency || 'USD', spent, tokenTotal: Math.round(tokenTotal), usageCount, unknownPriceCount, softExceeded, hardExceeded, budget: budget || null };
}

export function billingSnapshot(store, filters = {}) {
  const budgets = store.listBillingBudgets({ companyId: COMPANY_ID });
  const company = billingScopeSummary(store, 'company', '', filters.period || 'lifetime');
  const projects = store.listCompanyProjects({ companyId: COMPANY_ID, limit: 1000 }).map((project) => ({ ...billingScopeSummary(store, 'project', project.id, filters.period || 'lifetime'), title: project.title }));
  const goals = store.listCompanyGoals({ companyId: COMPANY_ID, limit: 1000 }).map((goal) => ({ ...billingScopeSummary(store, 'goal', goal.id, filters.period || 'lifetime'), title: goal.title }));
  const employees = store.listEmployees().filter((employee) => employee.employmentStatus !== 'archived').map((employee) => ({ ...billingScopeSummary(store, 'employee', employee.id, filters.period || 'lifetime'), title: employee.name }));
  return { company, projects, goals, employees, budgets, recent: store.listBillingUsage({ companyId: COMPANY_ID, limit: 100 }) };
}

export function assertBillingAllowed(store, { projectId = '', employeeId = '', goalIds = [], upcomingPricing = null } = {}) {
  const checks = [billingScopeSummary(store, 'company', '')];
  if (projectId) checks.push(billingScopeSummary(store, 'project', projectId));
  if (employeeId) checks.push(billingScopeSummary(store, 'employee', employeeId));
  for (const goalId of goalIds) checks.push(billingScopeSummary(store, 'goal', goalId));
  const hardBudget = checks.find((summary) => summary.budget?.status === 'active' && summary.budget?.hardEnabled);
  if (hardBudget && upcomingPricing && [upcomingPricing.input, upcomingPricing.output, upcomingPricing.cacheRead, upcomingPricing.cacheWrite].some((value) => value === null)) {
    throw problem('硬预算已启用，当前模型需要先配置完整的输入、输出和缓存价格。', 'BILLING_PRICE_REQUIRED', 409);
  }
  const unknown = checks.find((summary) => summary.budget?.status === 'active' && summary.budget?.hardEnabled && summary.unknownPriceCount > 0);
  if (unknown) throw problem('硬预算已启用，但存在未配置价格的模型用量。', 'BILLING_PRICE_REQUIRED', 409);
  const exceeded = checks.find((summary) => summary.hardExceeded);
  if (exceeded) throw problem('当前范围已达到硬预算上限，需要用户调整预算后继续。', 'BUDGET_HARD_LIMIT_REACHED', 409);
  return { allowed: true, checks };
}

export function recordBillingBlock({ store, thread = {}, agent = {}, context = {}, selection = {}, error, period = 'lifetime' } = {}) {
  if (!['BILLING_PRICE_REQUIRED', 'BUDGET_HARD_LIMIT_REACHED'].includes(error?.code)) return null;
  const type = error.code === 'BUDGET_HARD_LIMIT_REACHED'
    ? 'company.billing.hard_limit_reached'
    : 'company.billing.price_required';
  return store.appendCompanyEvent({
    idempotencyKey: `billing-block:${thread.id}:${agent.id}:${type}:${period}`,
    type,
    aggregateType: context.projectId ? 'project' : 'thread',
    aggregateId: context.projectId || thread.id,
    actorType: 'system',
    actorId: 'billing_guard',
    payload: {
      threadId: thread.id,
      agentId: agent.id,
      employeeId: context.employeeId || '',
      projectId: context.projectId || '',
      goalIds: context.goalIds || [],
      modelId: selection.selectedName || '',
      code: error.code,
      period,
      message: error.message || '',
    },
  });
}

function validateScope(store, scopeType, scopeId) {
  if (!SCOPE_TYPES.has(scopeType)) throw problem('预算范围无效。', 'BUDGET_SCOPE_INVALID');
  if (scopeType === 'project' && !store.getCompanyProject(scopeId)) throw problem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
  if (scopeType === 'goal' && !store.getCompanyGoal(scopeId)) throw problem('目标不存在。', 'GOAL_NOT_FOUND', 404);
  if (scopeType === 'employee' && !store.getEmployee(scopeId)) throw problem('员工不存在。', 'EMPLOYEE_NOT_FOUND', 404);
}

export function mountBillingRoutes(app, { runtimeStore }) {
  app.get('/api/company/billing', (req, res) => {
    try { res.json(billingSnapshot(runtimeStore, { period: PERIODS.has(req.query?.period) ? req.query.period : 'lifetime' })); }
    catch (error) { res.status(error.status || 500).json({ error: error.message || '成本账本读取失败。', code: error.code || 'BILLING_READ_FAILED' }); }
  });

  app.post('/api/company/billing/budgets', (req, res) => {
    try {
      const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
      if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
      const scopeType = String(req.body?.scopeType || 'company');
      const scopeId = scopeType === 'company' ? '' : String(req.body?.scopeId || '');
      validateScope(runtimeStore, scopeType, scopeId);
      const period = PERIODS.has(req.body?.period) ? req.body.period : 'lifetime';
      const softLimit = req.body?.softLimit === '' || req.body?.softLimit === null ? null : Number(req.body?.softLimit);
      const hardLimit = req.body?.hardLimit === '' || req.body?.hardLimit === null ? null : Number(req.body?.hardLimit);
      if (req.body?.hardEnabled && !Number.isFinite(hardLimit)) throw problem('启用硬限制时必须设置硬预算。', 'BUDGET_HARD_LIMIT_REQUIRED');
      if (Number.isFinite(softLimit) && Number.isFinite(hardLimit) && softLimit > hardLimit) throw problem('提醒阈值不能高于硬预算。', 'BUDGET_LIMIT_ORDER_INVALID');
      const eventKey = `billing-budget:${scopeType}:${scopeId}:${period}:${idempotencyKey}`;
      const prior = runtimeStore.getCompanyEventByIdempotencyKey(eventKey);
      if (prior) return res.json({ budget: runtimeStore.getBillingBudget(scopeType, scopeId, period), summary: billingScopeSummary(runtimeStore, scopeType, scopeId, period), idempotentReplay: true });
      const budget = runtimeStore.upsertBillingBudget({ companyId: COMPANY_ID, scopeType, scopeId, period, currency: String(req.body?.currency || 'USD').toUpperCase(), softLimit, hardLimit, hardEnabled: Boolean(req.body?.hardEnabled), status: req.body?.status === 'disabled' ? 'disabled' : 'active' }, { expectedRevision: req.body?.expectedRevision });
      if (budget?.conflict) return res.status(409).json({ error: '预算已被其他操作更新。', code: 'REVISION_CONFLICT', current: budget.current });
      runtimeStore.appendCompanyEvent({ idempotencyKey: eventKey, type: 'company.billing.budget_updated', aggregateType: 'billing_budget', aggregateId: budget.id, actorType: 'user', actorId: 'default', payload: { scopeType, scopeId, period, softLimit, hardLimit, hardEnabled: budget.hardEnabled } });
      res.json({ budget, summary: billingScopeSummary(runtimeStore, scopeType, scopeId, period), idempotentReplay: false });
    } catch (error) { res.status(error.status || 400).json({ error: error.message || '预算保存失败。', code: error.code || 'BUDGET_WRITE_FAILED' }); }
  });
}
