import { billingSnapshot } from './billing.mjs';
import { employeeCenterSnapshot, publishEmployeeExperience } from './employees.mjs';
import { publicGoal } from './goals.mjs';
import { publicProject } from './projects.mjs';

const ACTIVE_RUN_STATUSES = new Set(['queued', 'starting', 'running', 'waiting_approval', 'interrupting']);
const RETRYABLE_CONFIGURATION_CODES = new Set(['COMPANY_AGENT_BUSY', 'COMPANY_AGENT_MODEL_REQUIRED', 'COMPANY_AGENT_UNAVAILABLE']);
const MAX_RECOVERABLE_WAKE_RETRIES = 1;

function retryError(message, code, retryMs, details = {}) {
  return Object.assign(new Error(message), { code, retryAt: new Date(Date.now() + retryMs).toISOString(), details });
}

function companyNavigation(tab, entityId = '') {
  return { nav: 'company', tab, entityId };
}

function inboxSpecification(event) {
  const payload = event.payload || {};
  const common = { threadId: payload.sourceThreadId || '', priority: 'important', type: 'company_update' };
  if (event.topic === 'company.goal.draft.created' && payload.status !== 'active') return {
    ...common, idempotencyKey: `company-goal-confirm:${event.aggregateId}`, type: 'approval_required', actionRequired: true,
    title: `确认目标：${payload.title || '新目标'}`, summary: 'Iris 已整理目标草案。确认后 Max 才会开始制定项目方案。', metadata: { company: companyNavigation('goals', event.aggregateId), eventId: payload.eventId },
  };
  if (event.topic === 'company.goal.confirmed') return {
    ...common, idempotencyKey: `company-goal-confirmed:${event.aggregateId}`, actionRequired: false,
    title: '目标已确认', summary: '目标已经进入公司执行流程，Max 将开始制定项目方案。', metadata: { company: companyNavigation('goals', event.aggregateId), eventId: payload.eventId },
  };
  if (event.topic === 'company.project.submitted' || (event.topic === 'company.project.proposed' && payload.status === 'pending_confirmation')) return {
    ...common, idempotencyKey: `company-project-approval:${event.aggregateId}`, type: 'approval_required', actionRequired: true,
    title: `批准项目方案：${payload.title || '新项目'}`, summary: '项目、人员、时间和交付方案正在等待用户批准。', metadata: { company: companyNavigation('projects', event.aggregateId), eventId: payload.eventId },
  };
  if (event.topic === 'company.project.confirmed') return {
    ...common, idempotencyKey: `company-project-confirmed:${event.aggregateId}`, actionRequired: false,
    title: '项目已确认', summary: 'Max 将规划任务、分配负责人并启动执行。', metadata: { company: companyNavigation('projects', event.aggregateId), eventId: payload.eventId },
  };
  if (event.topic === 'company.project.launch_failed') return {
    ...common, idempotencyKey: `company-project-launch-failed:${event.aggregateId}`, type: 'workflow_failed', actionRequired: true, priority: 'urgent',
    title: '项目启动失败', summary: payload.error || 'Max 没有完成项目规划。请检查模型配置后重试。', metadata: { company: companyNavigation('projects', event.aggregateId), eventId: payload.eventId, code: 'PROJECT_LAUNCH_FAILED' },
  };
  if (event.topic === 'company.project.change_requested') return {
    ...common, idempotencyKey: `company-project-change:${payload.changeRequestId}`, type: 'approval_required', actionRequired: true,
    title: `项目变更待批准：${payload.title || '范围调整'}`, summary: '变更可能影响范围、负责人、时间或资源。', metadata: { company: companyNavigation('projects', event.aggregateId), eventId: payload.eventId, changeRequestId: payload.changeRequestId },
  };
    if (event.topic === 'company.recruitment.requested' && payload.mode === 'manual') return {
    ...common, idempotencyKey: `company-recruitment-approval:${event.aggregateId}`, type: 'approval_required', actionRequired: true,
    title: `招聘待批准：${payload.role || '新员工'}`, summary: '公司招聘流程已准备候选人资料，请选择模型与内核后批准入职。', metadata: { company: companyNavigation('recruitment', event.aggregateId), eventId: payload.eventId },
  };
  if (event.topic === 'company.recruitment.onboarding_failed') return {
    ...common, idempotencyKey: `company-recruitment-failed:${event.aggregateId}`, type: 'workflow_failed', actionRequired: true, priority: 'urgent',
    title: '员工入职失败', summary: payload.error || '创建 Agent 或绑定项目时失败，请检查配置后重试。', metadata: { company: companyNavigation('recruitment', event.aggregateId), eventId: payload.eventId },
  };
  if (event.topic === 'company.discussion.escalated' && payload.to === 'user') return {
    ...common, idempotencyKey: `company-discussion-user:${event.aggregateId}`, type: 'answer_required', actionRequired: true, priority: 'urgent',
    title: '公司讨论等待你的决定', summary: payload.reason || '负责人和 Max 无法在授权范围内形成结论。', metadata: { company: companyNavigation('discussions', event.aggregateId), eventId: payload.eventId },
  };
  if (event.topic === 'company.role.vacated') return {
    ...common, idempotencyKey: `company-role-vacant:${event.aggregateId}`, type: 'approval_required', actionRequired: true, priority: 'urgent',
    title: '创始岗位空缺', summary: '岗位槽会保留。绑定合适员工后，对应公司流程才会恢复。', metadata: { company: companyNavigation('organization'), eventId: payload.eventId, roleSlug: event.aggregateId },
  };
  if (event.topic === 'company.billing.hard_limit_reached') return {
    ...common, idempotencyKey: `company-budget-blocked:${payload.scopeType || 'company'}:${payload.scopeId || ''}`, type: 'approval_required', actionRequired: true, priority: 'urgent',
    title: '预算硬限制已停止执行', summary: payload.message || '需要调整预算或模型价格后才能继续运行。', metadata: { company: companyNavigation('billing', payload.scopeId || ''), eventId: payload.eventId },
  };
  return null;
}

function resolveInboxForEvent(store, event) {
  const payload = event.payload || {};
  const keys = [];
  if (event.topic === 'company.goal.confirmed' || event.topic === 'company.goal.cancelled') keys.push(`company-goal-confirm:${event.aggregateId}`);
  if (['company.project.confirmed', 'company.project.cancelled'].includes(event.topic)) keys.push(`company-project-approval:${event.aggregateId}`);
  if (['company.project.launch_retry_requested', 'company.project.workflow_published', 'company.project.started', 'company.project.cancelled'].includes(event.topic)) keys.push(`company-project-launch-failed:${event.aggregateId}`);
  if (['company.project.change_approved', 'company.project.change_rejected'].includes(event.topic)) keys.push(`company-project-change:${payload.changeRequestId}`);
  if (event.topic === 'company.recruitment.hired') keys.push(`company-recruitment-approval:${event.aggregateId}`, `company-recruitment-failed:${event.aggregateId}`);
  if (event.topic === 'company.recruitment.candidate_rejected') {
    const request = store.getRecruitmentRequest(event.aggregateId);
    if (request && ['rejected', 'cancelled'].includes(request.status)) keys.push(`company-recruitment-approval:${event.aggregateId}`);
  }
  if (event.topic === 'company.discussion.resolved') keys.push(`company-discussion-user:${event.aggregateId}`);
  if (event.topic === 'company.role.assigned') keys.push(`company-role-vacant:${event.aggregateId}`);
  for (const key of keys) {
    const item = store.getInboxItemByIdempotencyKey(key);
    if (item && !item.resolvedAt) store.updateInboxItem(item.id, { resolved: true });
  }
}

function wakeTarget(store, event) {
  const payload = event.payload || {};
  if (event.topic === 'company.goal.confirmed') return { role: 'ceo', prompt: `目标 ${event.aggregateId} 已由用户确认。请读取目标，制定可审批的项目、人员、时间和成本方案。` };
  if (event.topic === 'company.project.confirmed') return { role: 'ceo', prompt: `项目 ${event.aggregateId} 已由用户确认。请规划可执行任务，优先匹配现有 Agent，指定一名项目负责人并启动协作。只有确实缺少能力时才创建新 Agent。` };
  if (event.topic === 'company.project.started') {
    const project = store.getCompanyProject(event.aggregateId);
    return project?.leadEmployeeId ? { employeeId: project.leadEmployeeId, prompt: `项目 ${event.aggregateId} 已启动。请按已批准范围组织执行、讨论、验收和阻塞升级。` } : null;
  }
  if (event.topic === 'company.project.lead_review_requested') {
    const project = store.getCompanyProject(event.aggregateId);
    if (project?.status !== 'lead_review') return null;
    return { role: 'ceo', prompt: `项目 ${event.aggregateId} 已通过负责人初验，当前项目修订号为 ${project.revision}。请只核对项目摘要、真实交付文件和证据。通过时先调用项目状态工具执行 max-review，并使用修订号 ${project.revision}；根据工具返回的新修订号再执行 publish。系统会自动归档并完成项目。需要返工时调用 revise，并写明具体原因。不要参与日常执行。` };
  }
  if (event.topic === 'company.project.max_review_requested') {
    const project = store.getCompanyProject(event.aggregateId);
    if (project?.status !== 'max_review') return null;
    return { role: 'ceo', prompt: `项目 ${event.aggregateId} 正在等待最终审核结论，当前项目修订号为 ${project.revision}。交付通过时调用项目状态工具执行 publish，并使用修订号 ${project.revision}；需要返工时调用 revise 并写明具体原因。` };
  }
  if (event.topic === 'company.project.revision_requested') {
    const project = store.getCompanyProject(event.aggregateId);
    if (project?.status !== 'running' || !project.leadEmployeeId) return null;
    return { employeeId: project.leadEmployeeId, prompt: `项目 ${event.aggregateId} 被 Max 退回。返工任务已经创建，请按退回原因修订真实交付物；完成后由项目负责人重新初验。退回原因：${payload.note || '请查看项目动态。'}` };
  }
  if (event.topic === 'company.employee.experience.requested') return { employeeId: payload.employeeId, prompt: `项目 ${payload.projectId} 已完成。请只根据真实交付和可追溯证据，使用已注入的 Frakio 公司工具 frakio_employee_experience_submit 提交你的项目经历草稿；没有有效证据时不要创建经历。不要安装或调用 workctl，也不要寻找外部公司工具。` };
  if (event.topic === 'company.employee.experience.submitted') {
    const experience = store.getEmployeeExperience(event.aggregateId);
    if (!experience || !['pending_verification', 'disputed'].includes(experience.status)) return null;
    const project = payload.projectId ? store.getCompanyProject(payload.projectId) : null;
    return project?.leadEmployeeId ? { employeeId: project.leadEmployeeId, prompt: `员工 ${payload.employeeId || '未知'} 的经历 ${event.aggregateId} 正在等待验证。请使用已注入的 Frakio 公司工具 frakio_employee_experience_verify；employeeId 必须使用 ${payload.employeeId || '事件中的经历所属员工 ID'}，不要使用你自己的员工 ID。请核对项目、任务、交付物和实际结果；确认、驳回或标记争议。不要安装或调用 workctl。` } : null;
  }
  if (event.topic === 'company.employee.experience.disputed') return { role: 'ceo', prompt: `员工经历 ${event.aggregateId} 存在事实争议，经历所属员工 ID 是 ${payload.employeeId || '事件 payload 中的 employeeId'}。请使用这个 employeeId（不要使用你自己的 Max 员工 ID）和 experienceId ${event.aggregateId}，读取项目证据与负责人意见后，调用已注入的 Frakio 公司工具 frakio_employee_experience_arbitrate 完成仲裁。不要安装或调用 workctl。` };
  if (event.topic === 'company.employee.experience.verified' || event.topic === 'company.employee.experience.arbitrated') return null;
  if (event.topic === 'company.recruitment.requested' && event.payload?.actorType === 'user') return { role: 'recruiting_lead', fallbackRole: 'ceo', prompt: `招聘申请 ${event.aggregateId} 已创建。请审阅岗位要求与候选人，补充人员建议并等待用户审批。` };
  if (event.topic === 'company.discussion.opened' || event.topic === 'company.discussion.blocker_posted' || (event.topic === 'company.discussion.escalated' && payload.to === 'max')) {
    const discussion = store.getDiscussion(event.aggregateId);
    if (!discussion || discussion.decisionAuthority === 'user') return null;
    if (discussion.decisionAuthority === 'max') return { role: 'ceo', prompt: `讨论 ${event.aggregateId} 正在等待 CEO 裁决。请阅读讨论上下文，形成结论或升级给用户。` };
    const project = discussion.projectId ? store.getCompanyProject(discussion.projectId) : null;
    return project?.leadEmployeeId ? { employeeId: project.leadEmployeeId, prompt: `项目讨论 ${event.aggregateId} 需要负责人处理。请阅读发言，形成结论或按层级升级。` } : null;
  }
  return null;
}

function employeeForTarget(store, target) {
  if (!target) return null;
  if (target.employeeId) return store.getEmployee(target.employeeId);
  const role = store.getCompanyRole(target.role);
  const direct = role?.employeeId ? store.getEmployee(role.employeeId) : null;
  if (direct) return direct;
  const fallback = target.fallbackRole ? store.getCompanyRole(target.fallbackRole) : null;
  return fallback?.employeeId ? store.getEmployee(fallback.employeeId) : null;
}

function upsertWakeFailureInbox(store, event, employee, error) {
  const code = String(error.code || 'COMPANY_AGENT_WAKE_FAILED');
  const item = store.putInboxItem({
    idempotencyKey: `company-operation-blocked:${event.payload?.eventId || event.id}`,
    threadId: event.payload?.sourceThreadId || '', type: 'workflow_failed', priority: code === 'COMPANY_AGENT_BUSY' ? 'normal' : 'urgent', actionRequired: code !== 'COMPANY_AGENT_BUSY',
    title: code === 'COMPANY_AGENT_MODEL_REQUIRED' ? `${employee?.name || 'Agent'} 等待模型配置` : code === 'COMPANY_AGENT_BUSY' ? `${employee?.name || 'Agent'} 正在忙碌` : '公司自动执行未能启动',
    summary: String(error.message || error).slice(0, 1000),
    metadata: { company: companyNavigation('organization', employee?.id || ''), eventId: event.payload?.eventId || '', code },
  });
  return item;
}

function resolveWakeFailureInbox(store, event) {
  const item = store.getInboxItemByIdempotencyKey(`company-operation-blocked:${event.payload?.eventId || event.id}`);
  if (item && !item.resolvedAt) store.updateInboxItem(item.id, { resolved: true });
}

export function reconcileCompanyInbox(store) {
  let projected = 0;
  const project = (topic, aggregateType, aggregateId, payload = {}) => {
    const specification = inboxSpecification({ topic, aggregateType, aggregateId, payload: { eventId: `reconcile:${topic}:${aggregateId}`, ...payload } });
    if (!specification) return;
    store.putInboxItem(specification);
    projected += 1;
  };
  for (const goal of store.listCompanyGoals({ limit: 1000 })) {
    if (['draft', 'pending_confirmation'].includes(goal.status)) project('company.goal.draft.created', 'goal', goal.id, { status: goal.status, title: goal.title, sourceThreadId: goal.sourceThreadId });
  }
  for (const item of store.listCompanyProjects({ limit: 1000 })) {
    if (item.status === 'pending_confirmation') project('company.project.submitted', 'project', item.id, { title: item.title, sourceThreadId: item.sourceThreadId });
    for (const change of store.listProjectChangeRequests(item.id)) {
      if (change.status === 'pending_confirmation') project('company.project.change_requested', 'project', item.id, { changeRequestId: change.id, title: change.title, sourceThreadId: item.sourceThreadId });
    }
  }
  for (const request of store.listRecruitmentRequests({ limit: 1000 })) {
    if (request.status === 'pending_approval') project('company.recruitment.requested', 'recruitment', request.id, { mode: 'manual', role: request.role, projectId: request.projectId });
    if (request.status === 'failed') project('company.recruitment.onboarding_failed', 'recruitment', request.id, { error: request.error });
  }
  for (const discussion of store.listDiscussions({ limit: 1000 })) {
    if (!['resolved', 'closed'].includes(discussion.status) && discussion.decisionAuthority === 'user') project('company.discussion.escalated', 'discussion', discussion.id, { to: 'user', reason: discussion.summary });
  }
  for (const role of store.listCompanyRoles()) {
    if (!role.employeeId) project('company.role.vacated', 'company_role', role.slug, {});
  }
  return projected;
}

export function companyOverview(store) {
  const employees = employeeCenterSnapshot(store);
  const goals = store.listCompanyGoals({ limit: 1000 }).map((goal) => publicGoal(store, goal));
  const projects = store.listCompanyProjects({ limit: 1000 }).map((project) => publicProject(store, project));
  const recruitments = store.listRecruitmentRequests({ limit: 500 });
  const inbox = store.listInboxItems({ unresolvedOnly: true, limit: 500 });
  const events = store.companyEventsAfter(0, { limit: 1000 }).slice(-20).reverse();
  const billing = billingSnapshot(store, { period: 'monthly' });
  const outbox = store.listOutboxEvents({ limit: 2000 });
  return {
    company: employees.company,
    roles: { filled: employees.roles.filter((role) => role.required && role.employeeId).length, total: employees.roles.filter((role) => role.required).length, items: employees.roles },
    employees: { active: employees.employees.filter((employee) => employee.employmentStatus !== 'archived').length, working: employees.employees.filter((employee) => employee.presence === 'working').length, blocked: employees.employees.filter((employee) => ['waiting_config', 'paused', 'offline'].includes(employee.presence)).length, items: employees.employees },
    goals: { active: goals.filter((goal) => ['active', 'at_risk', 'paused'].includes(goal.status)).length, atRisk: goals.filter((goal) => goal.status === 'at_risk').length, items: goals.filter((goal) => !['achieved', 'cancelled'].includes(goal.status)).slice(0, 8) },
    projects: { active: projects.filter((project) => ['starting', 'running', 'blocked', 'lead_review', 'max_review', 'publishing', 'paused', 'planning', 'active', 'at_risk', 'in_review'].includes(project.status)).length, atRisk: projects.filter((project) => ['blocked', 'at_risk'].includes(project.status)).length, items: projects.filter((project) => !['archived', 'cancelled'].includes(project.status)).slice(0, 8) },
    recruitment: { pending: recruitments.filter((request) => ['pending_approval', 'approved', 'onboarding', 'failed'].includes(request.status)).length, items: recruitments.filter((request) => !['hired', 'rejected', 'cancelled'].includes(request.status)).slice(0, 8) },
    inbox: { pending: inbox.length, urgent: inbox.filter((item) => item.priority === 'urgent').length, items: inbox.slice(0, 8) },
    operations: { queued: outbox.filter((item) => item.status === 'queued').length, processing: outbox.filter((item) => item.status === 'processing').length, failedAttempts: outbox.filter((item) => item.lastError).length },
    billing: billing.company,
    recentEvents: events,
  };
}

export function createCompanyOperations({ store, readState, ensureThread, invokeRun, prepareProjectLaunch = null, onKnowledgeEvent = null, memoryService = null, logger = console }) {
  let timer = null;
  let draining = false;

  async function processEvent(event, { wakeAgents = true } = {}) {
    resolveInboxForEvent(store, event);
    const inbox = inboxSpecification(event);
    if (typeof onKnowledgeEvent === 'function') {
      await onKnowledgeEvent(event).catch((error) => logger.warn('Company knowledge projection failed:', error?.message || error));
    }
    if (inbox) store.putInboxItem(inbox);
    if (event.topic === 'company.project.confirmed' && typeof prepareProjectLaunch === 'function') {
      const launch = await prepareProjectLaunch(event.aggregateId, { sourceEventId: event.payload?.eventId || event.id });
      return { event, inbox, wake: launch };
    }
    if (event.topic === 'company.project.completed') {
      const project = store.getCompanyProject(event.aggregateId);
      const employeeIds = new Set(store.listProjectMemberships(event.aggregateId, { statuses: ['active', 'paused'] }).map((item) => item.employeeId));
      if (project?.leadEmployeeId) employeeIds.add(project.leadEmployeeId);
      for (const employeeId of employeeIds) store.appendCompanyEvent({ idempotencyKey: `employee-experience-requested:${event.aggregateId}:${employeeId}`, type: 'company.employee.experience.requested', aggregateType: 'employee', aggregateId: employeeId, actorType: 'system', actorId: 'company_operations', payload: { projectId: event.aggregateId, employeeId, sourceEventId: event.payload?.eventId || event.id } });
    }
    if (['company.employee.experience.verified', 'company.employee.experience.arbitrated'].includes(event.topic)) {
      if (!memoryService) throw retryError('公司记忆服务尚未就绪，员工 CV 发布会稍后重试。', 'COMPANY_MEMORY_UNAVAILABLE', 5000);
      const published = publishEmployeeExperience(store, memoryService, {
        employeeId: event.payload?.employeeId || '',
        experienceId: event.aggregateId,
        idempotencyKey: `company-cv-publish:${event.aggregateId}:${event.payload?.sourceEventId || event.id}`,
        actor: { type: 'system', id: 'company_operations' },
      });
      return { event, inbox, cv: published, wake: null };
    }
    const target = wakeAgents ? wakeTarget(store, event) : null;
    if (!target) return { event, inbox, wake: null };
    const state = await readState();
    if (state.features?.companyAutonomyV1 !== true) return { event, inbox, wake: { skipped: 'feature_disabled' } };
    const company = store.getCompany();
    if (company?.status !== 'ready') throw retryError('公司创始岗位尚未配置完整，自治运行已暂停。', 'COMPANY_NOT_READY', 5 * 60 * 1000);
    const employee = employeeForTarget(store, target);
    const agent = employee?.agentId ? (state.agents || []).find((item) => item.id === employee.agentId) : null;
    if (!employee || employee.employmentStatus !== 'active' || !agent) throw retryError('目标岗位没有可运行的在职 Agent。', 'COMPANY_AGENT_UNAVAILABLE', 5 * 60 * 1000);
    if (!String(agent.model || employee.profile?.model || '').trim()) throw retryError(`${employee.name} 尚未配置模型，无法自动继续公司流程。`, 'COMPANY_AGENT_MODEL_REQUIRED', 5 * 60 * 1000, { employeeId: employee.id });
    const maxActive = Math.max(1, Number(company.policy?.autonomy?.maxActiveRunsPerAgent || 1));
    const activeRuns = store.listRuns({ agentId: agent.id, limit: 100 }).filter((run) => ACTIVE_RUN_STATUSES.has(run.status));
    if (activeRuns.length >= maxActive) throw retryError(`${employee.name} 当前已有运行中的工作，公司事件会在空闲后继续。`, 'COMPANY_AGENT_BUSY', 5000, { employeeId: employee.id });
    const sourceThreadId = String(event.payload?.sourceThreadId || '').trim();
    const sourceThread = sourceThreadId ? (state.threads || []).find((thread) => thread.id === sourceThreadId && !thread.archivedAt) : null;
    const thread = sourceThread || await ensureThread({ state, agentIds: [agent.id] });
    const result = await invokeRun(thread.id, {
      message: `[公司运营事件 ${event.topic}]\n${target.prompt}\n\n事件 ID：${event.payload?.eventId || event.id}\n关联对象：${event.aggregateType}/${event.aggregateId}\n请严格使用 Frakio 公司工具写入结果，不要只在回复中宣称已处理。`,
      targetAgentId: agent.id,
      selectedAgents: [agent.id],
      clientMessageId: `company-message-${event.payload?.eventId || event.id}`,
      turnId: `company-turn-${event.payload?.eventId || event.id}`,
      routeReason: 'company_event',
      _companyOperation: {
        eventId: event.payload?.eventId || event.id,
        outboxEventId: event.id,
        topic: event.topic,
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        payload: event.payload || {},
        retryCount: Math.max(0, Number(event.payload?.wakeRetryCount || 0)),
      },
    });
    if (Number(result?.status || 500) < 200 || Number(result?.status || 500) >= 300) {
      throw retryError(result?.payload?.error || `启动 ${employee.name} 失败。`, result?.payload?.code || 'COMPANY_AGENT_WAKE_FAILED', Math.min(5 * 60 * 1000, 5000 * (2 ** Math.min(6, event.attempts || 1))), { employeeId: employee.id, result });
    }
    resolveWakeFailureInbox(store, event);
    return { event, inbox, wake: { employeeId: employee.id, agentId: agent.id, threadId: thread.id, runId: result.payload?.runId || '' } };
  }

  async function drain({ limit, wakeAgents = true } = {}) {
    if (draining) return { claimed: 0, processed: 0, delayed: 0, busy: true };
    draining = true;
    let processed = 0;
    let delayed = 0;
    try {
      const company = store.getCompany();
      const actionLimit = Math.max(1, Math.min(100, Number(limit || company?.policy?.autonomy?.maxActionsPerCycle || 20)));
      const events = store.claimOutboxEvents({ limit: actionLimit });
      for (const event of events) {
        try {
          await processEvent(event, { wakeAgents });
          store.completeOutboxEvent(event.id);
          processed += 1;
        } catch (error) {
          const employeeId = error.details?.employeeId || '';
          const employee = employeeId ? store.getEmployee(employeeId) : null;
          upsertWakeFailureInbox(store, event, employee, error);
          const retryAt = error.retryAt || new Date(Date.now() + Math.min(5 * 60 * 1000, 5000 * (2 ** Math.min(6, event.attempts || 1)))).toISOString();
          store.failOutboxEvent(event.id, `${error.code || 'COMPANY_OPERATION_FAILED'}: ${error.message || error}`, { retryAt });
          delayed += 1;
        }
      }
      return { claimed: events.length, processed, delayed, busy: false };
    } finally {
      draining = false;
    }
  }

  function start(intervalMs = 1000) {
    if (timer) return;
    // Events created before the autonomy feature existed are history. Replaying
    // them as live commands would unexpectedly restart old company work.
    store.backfillCompanyOutboxEvents({ processed: true });
    reconcileCompanyInbox(store);
    const tick = () => void drain().catch((error) => logger.warn('Company operations cycle failed:', error?.message || error));
    timer = setInterval(tick, Math.max(250, Number(intervalMs || 1000)));
    timer.unref?.();
    tick();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { drain, processEvent, start, stop, overview: () => companyOverview(store) };
}

export function scheduleCompanyOperationRecovery(store, run, error, { retryMs = 1000 } = {}) {
  const operation = run?.metadata?.companyOperation;
  if (!operation?.eventId || !operation?.topic || !operation?.aggregateId) return null;
  const retryCount = Math.max(0, Number(operation.retryCount || 0));
  if (retryCount >= MAX_RECOVERABLE_WAKE_RETRIES) return null;
  return store.enqueueOutboxEvent({
    idempotencyKey: `company-run-recovery:${operation.eventId}:${run.id}`,
    topic: operation.topic,
    aggregateType: operation.aggregateType || '',
    aggregateId: operation.aggregateId,
    payload: {
      ...(operation.payload || {}),
      eventId: operation.eventId,
      wakeRetryCount: retryCount + 1,
      recoveredFromRunId: run.id,
      recoveryReason: String(error || '').slice(0, 1000),
    },
    availableAt: new Date(Date.now() + Math.max(0, Number(retryMs || 0))).toISOString(),
  });
}

export function mountCompanyOperationsRoutes(app, { operations }) {
  app.get('/api/company/overview', (_req, res) => res.json(operations.overview()));
  app.get('/api/company/operations', (_req, res) => {
    const queued = operations.overview().operations;
    res.json({ operations: queued });
  });
  app.post('/api/company/operations/drain', async (req, res) => {
    try { res.json(await operations.drain({ limit: req.body?.limit })); }
    catch (error) { res.status(500).json({ error: error.message || '公司运营事件处理失败。', code: error.code || 'COMPANY_OPERATIONS_FAILED' }); }
  });
}

export { RETRYABLE_CONFIGURATION_CODES };
