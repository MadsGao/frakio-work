import { randomUUID } from 'node:crypto';
import { actorFromSourceProfile } from './actors.mjs';

export const GOAL_STATUSES = ['draft', 'pending_confirmation', 'active', 'at_risk', 'paused', 'achieved', 'cancelled'];
export const GOAL_PRIORITIES = ['low', 'normal', 'high', 'critical'];
const TERMINAL_STATUSES = new Set(['achieved', 'cancelled']);
const TRANSITIONS = {
  confirm: { from: new Set(['draft', 'pending_confirmation']), to: 'active', event: 'company.goal.confirmed' },
  pause: { from: new Set(['active', 'at_risk']), to: 'paused', event: 'company.goal.paused' },
  resume: { from: new Set(['paused']), to: 'active', event: 'company.goal.resumed' },
  risk: { from: new Set(['active']), to: 'at_risk', event: 'company.goal.risk_marked' },
  clearRisk: { from: new Set(['at_risk']), to: 'active', event: 'company.goal.risk_cleared' },
  cancel: { from: new Set(['draft', 'pending_confirmation', 'active', 'at_risk', 'paused']), to: 'cancelled', event: 'company.goal.cancelled' },
  achieve: { from: new Set(['active', 'at_risk']), to: 'achieved', event: 'company.goal.achieved' },
};

function problem(message, code, status = 400, details = {}) {
  return Object.assign(new Error(message), { code, status, details });
}

function text(value, max = 10000) {
  return String(value || '').trim().slice(0, max);
}

function isoDate(value, field) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const timestamp = Date.parse(String(value));
  if (!Number.isFinite(timestamp)) throw problem(`${field} 不是有效日期。`, 'GOAL_DATE_INVALID');
  return new Date(timestamp).toISOString();
}

export function normalizeGoalMetrics(metrics = []) {
  if (!Array.isArray(metrics)) throw problem('目标指标必须是数组。', 'GOAL_METRICS_INVALID');
  if (metrics.length > 24) throw problem('一个目标最多包含 24 个结果指标。', 'GOAL_METRICS_LIMIT');
  const ids = new Set();
  return metrics.map((metric, index) => {
    const name = text(metric?.name, 120);
    if (!name) throw problem(`第 ${index + 1} 个指标缺少名称。`, 'GOAL_METRIC_NAME_REQUIRED');
    const current = Number(metric?.current ?? 0);
    const target = Number(metric?.target);
    const weight = Number(metric?.weight ?? 1);
    if (!Number.isFinite(current) || current < 0) throw problem(`${name} 的当前值必须是不小于 0 的数字。`, 'GOAL_METRIC_CURRENT_INVALID');
    if (!Number.isFinite(target) || target <= 0) throw problem(`${name} 的目标值必须是大于 0 的数字。`, 'GOAL_METRIC_TARGET_INVALID');
    if (!Number.isFinite(weight) || weight <= 0) throw problem(`${name} 的权重必须是大于 0 的数字。`, 'GOAL_METRIC_WEIGHT_INVALID');
    let id = text(metric?.id, 100) || `metric_${randomUUID()}`;
    if (ids.has(id)) id = `metric_${randomUUID()}`;
    ids.add(id);
    return { id, name, current, target, unit: text(metric?.unit, 40), weight };
  });
}

function weightedProgress(entries, value) {
  const valid = entries.filter((entry) => Number(entry.weight) > 0);
  const totalWeight = valid.reduce((sum, entry) => sum + Number(entry.weight), 0);
  if (!totalWeight) return null;
  const result = valid.reduce((sum, entry) => sum + Math.max(0, Math.min(100, Number(value(entry)) || 0)) * Number(entry.weight), 0) / totalWeight;
  return Math.round(result * 10) / 10;
}

export function goalProgress(goal, projectLinks = []) {
  const metricProgress = goal.metrics?.length
    ? weightedProgress(goal.metrics, (metric) => (metric.current / metric.target) * 100)
    : null;
  const projectProgress = projectLinks.length
    ? weightedProgress(projectLinks, (link) => link.progress)
    : null;
  const calculated = metricProgress ?? projectProgress ?? 0;
  return {
    progress: goal.status === 'achieved' ? 100 : calculated,
    metricProgress,
    projectProgress,
  };
}

export function publicGoal(store, goal) {
  if (!goal) return null;
  const projectLinks = store.listGoalProjectLinks(goal.id);
  return { ...goal, ...goalProgress(goal, projectLinks), projectLinks };
}

export function goalDetail(store, id) {
  const goal = publicGoal(store, store.getCompanyGoal(id));
  if (!goal) return null;
  return {
    goal,
    revisions: store.listGoalRevisions(goal.id),
    events: store.companyEventsAfter(0, { aggregateType: 'goal', aggregateId: goal.id, limit: 500 }),
  };
}

function assertEmployee(store, employeeId) {
  if (!employeeId) return '';
  const employee = store.getEmployee(employeeId);
  if (!employee || employee.employmentStatus !== 'active') throw problem('目标负责人不是在职员工。', 'GOAL_OWNER_INVALID', 409);
  return employee.id;
}

function assertParent(store, parentGoalId, currentGoalId = '') {
  if (!parentGoalId) return '';
  const parent = store.getCompanyGoal(parentGoalId);
  if (!parent) throw problem('父目标不存在。', 'GOAL_PARENT_NOT_FOUND', 409);
  if (parent.id === currentGoalId) throw problem('目标不能成为自己的父目标。', 'GOAL_PARENT_CYCLE', 409);
  let cursor = parent;
  const visited = new Set([currentGoalId]);
  while (cursor?.parentGoalId) {
    if (visited.has(cursor.parentGoalId)) throw problem('目标层级形成了循环。', 'GOAL_PARENT_CYCLE', 409);
    visited.add(cursor.parentGoalId);
    cursor = store.getCompanyGoal(cursor.parentGoalId);
  }
  return parent.id;
}

function replayFromEvent(store, eventKey) {
  const event = store.getCompanyEventByIdempotencyKey(eventKey);
  if (!event?.aggregateId) return null;
  const detail = goalDetail(store, event.aggregateId);
  return detail ? { ...detail, idempotentReplay: true } : null;
}

export function createGoal(store, input = {}, actor = { type: 'user', id: 'default' }) {
  const idempotencyKey = text(input.idempotencyKey, 200);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `goal-create:${idempotencyKey}`;
  const replay = replayFromEvent(store, eventKey);
  if (replay) return replay;
  const title = text(input.title, 180);
  if (!title) throw problem('目标标题不能为空。', 'GOAL_TITLE_REQUIRED');
  const source = actor.type === 'agent' ? 'iris' : (['manual', 'conversation', 'import'].includes(input.source) ? input.source : 'manual');
  const status = actor.type === 'agent' ? 'draft' : (input.status === 'pending_confirmation' ? 'pending_confirmation' : 'draft');
  const priority = GOAL_PRIORITIES.includes(input.priority) ? input.priority : 'normal';
  const metrics = normalizeGoalMetrics(input.metrics || []);
  const goalId = `goal_${randomUUID()}`;
  return store.transaction((transaction) => {
    const goal = transaction.createCompanyGoal({
      id: goalId,
      title,
      description: text(input.description, 12000),
      desiredOutcome: text(input.desiredOutcome, 6000),
      source,
      sourceThreadId: text(input.sourceThreadId, 160),
      parentGoalId: assertParent(transaction, text(input.parentGoalId, 160), goalId),
      ownerEmployeeId: assertEmployee(transaction, text(input.ownerEmployeeId, 160)),
      status,
      priority,
      dueAt: isoDate(input.dueAt, '截止时间') ?? null,
      metrics,
      createdByActorType: actor.type,
      createdByActorId: actor.id,
    });
    const snapshot = publicGoal(transaction, goal);
    transaction.appendGoalRevision(goal.id, snapshot, { reason: 'created', actorType: actor.type, actorId: actor.id, createdAt: goal.createdAt });
    transaction.appendCompanyEvent({
      idempotencyKey: eventKey,
      type: 'company.goal.draft.created',
      aggregateType: 'goal',
      aggregateId: goal.id,
      actorType: actor.type,
      actorId: actor.id,
      payload: { source, status, title: goal.title, sourceThreadId: goal.sourceThreadId },
    });
    return goalDetail(transaction, goal.id);
  });
}

export function chiefAssistantForAgent(store, agentId) {
  const role = store.getCompanyRole('chief_assistant');
  const employee = role?.employeeId ? store.getEmployee(role.employeeId) : null;
  return employee?.employmentStatus === 'active' && employee.agentId === String(agentId || '') ? employee : null;
}

export function createAgentGoalDraft(store, input = {}, context = {}) {
  const employee = chiefAssistantForAgent(store, context.agentId);
  if (!employee) throw problem('只有当前首席助理岗位绑定的 Agent 可以创建目标草稿。', 'GOAL_DRAFT_ROLE_REQUIRED', 403);
  return createGoal(store, {
    ...input,
    sourceThreadId: input.sourceThreadId || context.threadId || '',
    ownerEmployeeId: input.ownerEmployeeId || employee.id,
  }, { type: 'agent', id: employee.agentId });
}

function assertCeoAgent(store, agentId) {
  const role = store.getCompanyRole('ceo');
  const employee = role?.employeeId ? store.getEmployee(role.employeeId) : null;
  if (!employee || employee.employmentStatus !== 'active' || employee.agentId !== String(agentId || '')) throw problem('只有当前 CEO 岗位绑定的 Agent 可以更新公司目标。', 'GOAL_CEO_ROLE_REQUIRED', 403);
  return employee;
}

export function transitionAgentGoal(store, id, action, input = {}, agentId = '') {
  const allowed = new Set(['pause', 'resume', 'risk', 'clearRisk', 'achieve']);
  if (!allowed.has(action)) throw problem('这个目标动作必须由用户完成。', 'GOAL_USER_ACTION_REQUIRED', 403);
  const employee = assertCeoAgent(store, agentId);
  return transitionGoal(store, id, action, input, { type: 'agent', id: employee.agentId });
}

export function updateGoal(store, id, input = {}, actor = { type: 'user', id: 'default' }) {
  const idempotencyKey = text(input.idempotencyKey, 200);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `goal-update:${id}:${idempotencyKey}`;
  const replay = replayFromEvent(store, eventKey);
  if (replay) return replay;
  const current = store.getCompanyGoal(id);
  if (!current) throw problem('目标不存在。', 'GOAL_NOT_FOUND', 404);
  if (TERMINAL_STATUSES.has(current.status)) throw problem('已结束的目标不能再修改。', 'GOAL_TERMINAL', 409);
  if (!Number.isFinite(Number(input.expectedRevision))) throw problem('expectedRevision 不能为空。', 'EXPECTED_REVISION_REQUIRED');
  const patch = {};
  if (input.title !== undefined) {
    patch.title = text(input.title, 180);
    if (!patch.title) throw problem('目标标题不能为空。', 'GOAL_TITLE_REQUIRED');
  }
  if (input.description !== undefined) patch.description = text(input.description, 12000);
  if (input.desiredOutcome !== undefined) patch.desiredOutcome = text(input.desiredOutcome, 6000);
  if (input.priority !== undefined) {
    if (!GOAL_PRIORITIES.includes(input.priority)) throw problem('目标优先级无效。', 'GOAL_PRIORITY_INVALID');
    patch.priority = input.priority;
  }
  if (input.dueAt !== undefined) patch.dueAt = isoDate(input.dueAt, '截止时间');
  if (input.metrics !== undefined) patch.metrics = normalizeGoalMetrics(input.metrics);
  if (input.ownerEmployeeId !== undefined) patch.ownerEmployeeId = assertEmployee(store, text(input.ownerEmployeeId, 160));
  if (input.parentGoalId !== undefined) patch.parentGoalId = assertParent(store, text(input.parentGoalId, 160), current.id);
  return store.transaction((transaction) => {
    const updated = transaction.updateCompanyGoal(current.id, patch, { expectedRevision: input.expectedRevision });
    if (updated?.conflict) throw problem('目标已被其他操作更新。', 'REVISION_CONFLICT', 409, { current: publicGoal(transaction, updated.current) });
    const snapshot = publicGoal(transaction, updated);
    transaction.appendGoalRevision(updated.id, snapshot, { reason: text(input.reason, 200) || 'updated', actorType: actor.type, actorId: actor.id });
    transaction.appendCompanyEvent({
      idempotencyKey: eventKey,
      type: 'company.goal.updated',
      aggregateType: 'goal',
      aggregateId: updated.id,
      actorType: actor.type,
      actorId: actor.id,
      payload: { revision: updated.revision, reason: text(input.reason, 200) || 'updated' },
    });
    return goalDetail(transaction, updated.id);
  });
}

export function transitionGoal(store, id, action, input = {}, actor = { type: 'user', id: 'default' }) {
  const transition = TRANSITIONS[action];
  if (!transition) throw problem('目标状态操作无效。', 'GOAL_ACTION_INVALID');
  const idempotencyKey = text(input.idempotencyKey, 200);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `goal-${action}:${id}:${idempotencyKey}`;
  const replay = replayFromEvent(store, eventKey);
  if (replay) return replay;
  const current = store.getCompanyGoal(id);
  if (!current) throw problem('目标不存在。', 'GOAL_NOT_FOUND', 404);
  if (!transition.from.has(current.status)) throw problem(`目标不能从 ${current.status} 执行 ${action}。`, 'GOAL_TRANSITION_INVALID', 409);
  if (!Number.isFinite(Number(input.expectedRevision))) throw problem('expectedRevision 不能为空。', 'EXPECTED_REVISION_REQUIRED');
  const at = new Date().toISOString();
  const timestamps = {
    ...(action === 'confirm' ? { confirmedAt: at } : {}),
    ...(action === 'achieve' ? { achievedAt: at } : {}),
    ...(action === 'cancel' ? { cancelledAt: at } : {}),
  };
  return store.transaction((transaction) => {
    const updated = transaction.updateCompanyGoal(current.id, { status: transition.to, ...timestamps }, { expectedRevision: input.expectedRevision });
    if (updated?.conflict) throw problem('目标已被其他操作更新。', 'REVISION_CONFLICT', 409, { current: publicGoal(transaction, updated.current) });
    const snapshot = publicGoal(transaction, updated);
    transaction.appendGoalRevision(updated.id, snapshot, { reason: action, actorType: actor.type, actorId: actor.id });
    transaction.appendCompanyEvent({
      idempotencyKey: eventKey,
      type: transition.event,
      aggregateType: 'goal',
      aggregateId: updated.id,
      actorType: actor.type,
      actorId: actor.id,
      payload: { from: current.status, to: transition.to, revision: updated.revision, note: text(input.note, 2000) },
    });
    return goalDetail(transaction, updated.id);
  });
}

function sendGoalError(res, error) {
  res.status(error.status || 500).json({
    error: error.message || '目标操作失败。',
    code: error.code || 'GOAL_OPERATION_FAILED',
    ...(error.details && Object.keys(error.details).length ? { details: error.details } : {}),
  });
}

export function mountGoalRoutes(app, { runtimeStore, readState }) {
  app.get('/api/company/goals', (req, res) => {
    const status = text(req.query?.status, 40);
    if (status && !GOAL_STATUSES.includes(status)) return res.status(400).json({ error: '目标状态筛选无效。', code: 'GOAL_STATUS_INVALID' });
    const goals = runtimeStore.listCompanyGoals({ status, ownerEmployeeId: text(req.query?.ownerEmployeeId, 160) })
      .map((goal) => publicGoal(runtimeStore, goal));
    res.json({ goals });
  });

  app.get('/api/company/goals/:id', (req, res) => {
    const detail = goalDetail(runtimeStore, req.params.id);
    if (!detail) return res.status(404).json({ error: '目标不存在。', code: 'GOAL_NOT_FOUND' });
    res.json(detail);
  });

  app.post('/api/company/goals', (req, res) => {
    try {
      res.status(201).json(createGoal(runtimeStore, req.body, { type: 'user', id: 'default' }));
    } catch (error) {
      sendGoalError(res, error);
    }
  });

  app.post('/api/company/goals/agent-drafts', async (req, res) => {
    try {
      const state = await readState();
      const actor = actorFromSourceProfile(state, req.body?.sourceProfile);
      if (actor.type !== 'agent') throw problem('目标草稿工具只能由当前首席助理 Agent 调用。', 'GOAL_DRAFT_AGENT_REQUIRED', 403);
      res.status(201).json(createAgentGoalDraft(runtimeStore, req.body, { agentId: actor.id, threadId: req.body?.sourceThreadId }));
    } catch (error) {
      sendGoalError(res, error);
    }
  });

  app.post('/api/company/goals/:id/agent-actions/:action', async (req, res) => {
    try {
      const state = await readState();
      const actor = actorFromSourceProfile(state, req.body?.sourceProfile);
      if (actor.type !== 'agent') throw problem('目标 Agent 动作缺少 Runtime 身份。', 'GOAL_AGENT_REQUIRED', 403);
      const action = req.params.action === 'clear-risk' ? 'clearRisk' : req.params.action;
      res.json(transitionAgentGoal(runtimeStore, req.params.id, action, req.body || {}, actor.id));
    } catch (error) { sendGoalError(res, error); }
  });

  app.patch('/api/company/goals/:id', (req, res) => {
    try {
      res.json(updateGoal(runtimeStore, req.params.id, req.body, { type: 'user', id: 'default' }));
    } catch (error) {
      sendGoalError(res, error);
    }
  });

  const actions = { confirm: 'confirm', pause: 'pause', resume: 'resume', risk: 'risk', 'clear-risk': 'clearRisk', cancel: 'cancel', achieve: 'achieve' };
  for (const [route, action] of Object.entries(actions)) {
    app.post(`/api/company/goals/:id/${route}`, (req, res) => {
      try {
        res.json(transitionGoal(runtimeStore, req.params.id, action, req.body, { type: 'user', id: 'default' }));
      } catch (error) {
        sendGoalError(res, error);
      }
    });
  }
}
