import { randomUUID } from 'node:crypto';
import { actorFromSourceProfile } from './actors.mjs';

export const PROJECT_STATUSES = [
  'draft', 'pending_confirmation', 'starting', 'running', 'blocked', 'lead_review', 'max_review', 'publishing',
  'completed', 'failed', 'paused', 'cancelled', 'archived',
  'proposal', 'planning', 'active', 'at_risk', 'in_review',
];
export const PROJECT_SIZES = ['small', 'normal', 'large'];
export const PROJECT_PRIORITIES = ['low', 'normal', 'high', 'critical'];
export const PROJECT_CAPACITY_POINTS = { small: 15, normal: 35, large: 60 };

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'archived']);
const LEAD_LOAD_STATUSES = new Set(['planning', 'active', 'at_risk', 'in_review']);
const LEGACY_TRANSITIONS = {
  submit: { from: new Set(['proposal']), to: 'pending_confirmation', event: 'company.project.submitted' },
  confirm: { from: new Set(['proposal', 'pending_confirmation']), to: 'planning', event: 'company.project.confirmed' },
  start: { from: new Set(['planning']), to: 'active', event: 'company.project.started' },
  pause: { from: new Set(['planning', 'active', 'at_risk', 'in_review']), to: 'paused', event: 'company.project.paused' },
  resume: { from: new Set(['paused']), to: 'active', event: 'company.project.resumed' },
  risk: { from: new Set(['active']), to: 'at_risk', event: 'company.project.risk_marked' },
  clearRisk: { from: new Set(['at_risk']), to: 'active', event: 'company.project.risk_cleared' },
  review: { from: new Set(['active', 'at_risk']), to: 'in_review', event: 'company.project.review_requested' },
  complete: { from: new Set(['in_review']), to: 'completed', event: 'company.project.completed' },
  cancel: { from: new Set(['proposal', 'pending_confirmation', 'planning', 'active', 'at_risk', 'paused', 'in_review']), to: 'cancelled', event: 'company.project.cancelled' },
  archive: { from: new Set(['completed', 'cancelled']), to: 'archived', event: 'company.project.archived' },
};
const PROJECT_TRANSITIONS = {
  submit: { from: new Set(['draft']), to: 'pending_confirmation', event: 'company.project.submitted' },
  confirm: { from: new Set(['draft', 'pending_confirmation']), to: 'starting', event: 'company.project.confirmed' },
  start: { from: new Set(['starting']), to: 'running', event: 'company.project.started' },
  pause: { from: new Set(['starting', 'running', 'blocked']), to: 'paused', event: 'company.project.paused' },
  resume: { from: new Set(['paused']), to: 'running', event: 'company.project.resumed' },
  block: { from: new Set(['running']), to: 'blocked', event: 'company.project.blocked' },
  unblock: { from: new Set(['blocked']), to: 'running', event: 'company.project.unblocked' },
  leadReview: { from: new Set(['running', 'blocked']), to: 'lead_review', event: 'company.project.lead_review_requested' },
  maxReview: { from: new Set(['lead_review']), to: 'max_review', event: 'company.project.max_review_requested' },
  revise: { from: new Set(['lead_review', 'max_review']), to: 'running', event: 'company.project.revision_requested' },
  publish: { from: new Set(['max_review']), to: 'publishing', event: 'company.project.publishing_started' },
  complete: { from: new Set(['publishing']), to: 'completed', event: 'company.project.completed' },
  fail: { from: new Set(['starting', 'running', 'blocked', 'lead_review', 'max_review', 'publishing']), to: 'failed', event: 'company.project.failed' },
  cancel: { from: new Set(['draft', 'pending_confirmation', 'starting', 'running', 'blocked', 'lead_review', 'max_review', 'publishing', 'paused']), to: 'cancelled', event: 'company.project.cancelled' },
  archive: { from: new Set(['completed', 'failed', 'cancelled']), to: 'archived', event: 'company.project.archived' },
};

function canonicalProjectAction(project, action) {
  if (Number(project?.lifecycleVersion || 1) < 2) return action;
  return { risk: 'block', clearRisk: 'unblock', review: 'leadReview' }[action] || action;
}

function transitionsFor(project) {
  return Number(project?.lifecycleVersion || 1) >= 2 ? PROJECT_TRANSITIONS : LEGACY_TRANSITIONS;
}

function routeProjectAction(value) {
  return { 'clear-risk': 'clearRisk', 'lead-review': 'leadReview', 'max-review': 'maxReview' }[value] || value;
}

function projectActionRoute(value) {
  return { clearRisk: 'clear-risk', leadReview: 'lead-review', maxReview: 'max-review' }[value] || value;
}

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
  if (!Number.isFinite(timestamp)) throw problem(`${field} 不是有效日期。`, 'PROJECT_DATE_INVALID');
  return new Date(timestamp).toISOString();
}

function uniqueIds(values = [], max = 100) {
  if (!Array.isArray(values)) throw problem('关联 ID 必须是数组。', 'PROJECT_RELATION_IDS_INVALID');
  return [...new Set(values.map((value) => text(value, 180)).filter(Boolean))].slice(0, max);
}

function normalizeMilestones(values = []) {
  if (!Array.isArray(values) || values.length > 50) throw problem('项目里程碑必须是不超过 50 项的数组。', 'PROJECT_MILESTONES_INVALID');
  return values.map((item, index) => {
    const title = text(item?.title, 180);
    if (!title) throw problem(`第 ${index + 1} 个里程碑缺少标题。`, 'PROJECT_MILESTONE_TITLE_REQUIRED');
    const status = ['pending', 'active', 'completed', 'cancelled'].includes(item?.status) ? item.status : 'pending';
    return {
      id: text(item?.id, 120) || `milestone_${randomUUID()}`,
      title,
      dueAt: isoDate(item?.dueAt, '里程碑截止时间') ?? null,
      status,
      progress: status === 'completed' ? 100 : Math.max(0, Math.min(100, Number(item?.progress || 0))),
    };
  });
}

function normalizeDeliverables(values = []) {
  if (!Array.isArray(values) || values.length > 100) throw problem('项目交付物必须是不超过 100 项的数组。', 'PROJECT_DELIVERABLES_INVALID');
  return values.map((item, index) => {
    const title = text(item?.title, 180);
    if (!title) throw problem(`第 ${index + 1} 个交付物缺少标题。`, 'PROJECT_DELIVERABLE_TITLE_REQUIRED');
    return {
      id: text(item?.id, 120) || `deliverable_${randomUUID()}`,
      title,
      description: text(item?.description, 4000),
      status: ['pending', 'in_progress', 'in_review', 'accepted', 'rejected'].includes(item?.status) ? item.status : 'pending',
      ownerEmployeeId: text(item?.ownerEmployeeId, 180),
    };
  });
}

export function projectProgress(project) {
  const milestones = Array.isArray(project?.milestones) ? project.milestones : [];
  const deliverables = Array.isArray(project?.deliverables) ? project.deliverables : [];
  if (project?.status === 'completed' || project?.status === 'archived') return 100;
  if (Number(project?.lifecycleVersion || 1) >= 2 && ['draft', 'pending_confirmation'].includes(project?.status)) return 0;
  if (Number(project?.lifecycleVersion || 1) >= 2 && project?.status === 'starting') return 5;
  if (milestones.length) return Math.round((milestones.reduce((sum, item) => sum + Math.max(0, Math.min(100, Number(item.progress || (item.status === 'completed' ? 100 : 0)))), 0) / milestones.length) * 10) / 10;
  if (deliverables.length) {
    const value = { pending: 0, in_progress: 35, in_review: 75, accepted: 100, rejected: 20 };
    return Math.round((deliverables.reduce((sum, item) => sum + (value[item.status] ?? 0), 0) / deliverables.length) * 10) / 10;
  }
  return 0;
}

function employeeCapacity(store, employeeId) {
  const employee = store.getEmployee(employeeId);
  return Math.max(20, Math.min(100, Number(employee?.profile?.capacity || 100)));
}

export function leadLoad(store, employeeId, { excludeProjectId = '' } = {}) {
  if (!employeeId) return { assigned: 0, capacity: 100, available: 100, utilization: 0 };
  const capacity = employeeCapacity(store, employeeId);
  const assigned = store.listCompanyProjects({ leadEmployeeId: employeeId, limit: 1000 })
    .filter((project) => project.id !== excludeProjectId && LEAD_LOAD_STATUSES.has(project.status))
    .reduce((sum, project) => sum + Number(project.capacityPoints || 0), 0);
  return { assigned, capacity, available: Math.max(0, capacity - assigned), utilization: Math.round((assigned / Math.max(1, capacity)) * 1000) / 10 };
}

function assertActiveEmployee(store, employeeId, label = '员工') {
  if (!employeeId) return null;
  const employee = store.getEmployee(employeeId);
  if (!employee || employee.employmentStatus !== 'active' || !employee.agentId) throw problem(`${label}不是在职员工。`, 'PROJECT_EMPLOYEE_INVALID', 409);
  return employee;
}

function assertCurrentProject(project) {
  if (Number(project?.lifecycleVersion || 1) < 2) throw problem('这是旧版历史项目，只能查看。', 'PROJECT_LEGACY_READ_ONLY', 409);
  return project;
}

function assertProjectIntakeAgent(store, agentId) {
  for (const slug of ['chief_assistant', 'ceo']) {
    const role = store.getCompanyRole(slug);
    const employee = role?.employeeId ? store.getEmployee(role.employeeId) : null;
    if (employee?.employmentStatus === 'active' && employee.agentId === String(agentId || '')) {
      return { employee, source: slug === 'chief_assistant' ? 'iris' : 'max' };
    }
  }
  throw problem('只有当前首席助理或 CEO 岗位绑定的 Agent 可以创建待确认项目卡。', 'PROJECT_PROPOSAL_ROLE_REQUIRED', 403);
}

function agentProjectAuthority(store, project, agentId, action) {
  const ceoRole = store.getCompanyRole('ceo');
  const ceo = ceoRole?.employeeId ? store.getEmployee(ceoRole.employeeId) : null;
  const isCeo = ceo?.employmentStatus === 'active' && ceo.agentId === String(agentId || '');
  const lead = project.leadEmployeeId ? store.getEmployee(project.leadEmployeeId) : null;
  const isLead = lead?.employmentStatus === 'active' && lead.agentId === String(agentId || '');
  const leadActions = new Set(['pause', 'resume', 'block', 'unblock', 'leadReview']);
  const ceoActions = new Set(['submit', 'maxReview', 'publish', 'fail', 'archive', 'cancel']);
  if (action === 'revise') {
    if (project.status === 'lead_review' && isLead) return lead;
    if (project.status === 'max_review' && isCeo) return ceo;
  }
  if (isLead && leadActions.has(action)) return lead;
  if (isCeo && ceoActions.has(action)) return ceo;
  throw problem('当前 Agent 没有执行这个项目动作的权限。', 'PROJECT_AGENT_AUTHORITY_REQUIRED', 403);
}

function hasVerifiedProjectEvidence(store, project) {
  if (!project?.workflowId) return true;
  const artifacts = store.listCollaborationArtifacts({ companyProjectId: project.id }) || [];
  if (artifacts.some((artifact) => artifact.status === 'published' || artifact.publishedAt)) return true;
  const tasks = store.listProjectWorkTasks(project.id) || [];
  return tasks.some((task) => ['completed', 'done'].includes(task.status)
    && (task.acceptanceState === 'accepted' || task.metadata?.acceptanceSummary || task.metadata?.summary));
}

export function transitionAgentProject(store, id, action, input = {}, agentId = '') {
  if (action === 'confirm') throw problem('项目批准必须由用户完成。', 'PROJECT_USER_APPROVAL_REQUIRED', 403);
  const project = store.getCompanyProject(id);
  if (!project) throw problem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
  const canonicalAction = canonicalProjectAction(project, action);

  // Older Max profiles used `complete` for the final project decision. Keep
  // that call compatible with lifecycle v2 by replaying the explicit review
  // sequence and preserving the lead/CEO boundary in the recorded events.
  if (Number(project.lifecycleVersion || 1) >= 2 && canonicalAction === 'complete') {
    if (!hasVerifiedProjectEvidence(store, project)) {
      throw problem('项目缺少可追溯交付证据，不能通过最终审核。', 'PROJECT_EVIDENCE_REQUIRED', 409);
    }
    const leadEmployee = project.leadEmployeeId ? store.getEmployee(project.leadEmployeeId) : null;
    const leadAgentId = leadEmployee?.agentId || '';
    let current = project;
    if (['running', 'blocked'].includes(current.status)) {
      if (!leadAgentId) throw problem('项目负责人尚未完成初验。', 'PROJECT_LEAD_REVIEW_REQUIRED', 409);
      current = transitionProject(store, id, 'leadReview', {
        idempotencyKey: `${text(input.idempotencyKey, 160)}:compat-lead-review`,
        expectedRevision: current.revision,
        note: '兼容旧版 complete 调用：已根据真实交付证据记录负责人初验。',
      }, { type: 'agent', id: leadAgentId }).project;
    }
    if (current.status === 'lead_review') {
      current = transitionProject(store, id, 'maxReview', {
        idempotencyKey: `${text(input.idempotencyKey, 160)}:compat-max-review`,
        expectedRevision: current.revision,
        note: '兼容旧版 complete 调用：Max 已完成最终审核。',
      }, { type: 'agent', id: agentId }).project;
    }
    if (current.status === 'max_review') {
      current = transitionProject(store, id, 'publish', {
        idempotencyKey: `${text(input.idempotencyKey, 160)}:compat-publish`,
        expectedRevision: current.revision,
        note: '兼容旧版 complete 调用：Max 审核通过，项目交付已归档。',
      }, { type: 'agent', id: agentId }).project;
    }
    if (current.status === 'publishing') {
      return transitionProject(store, id, 'complete', {
        idempotencyKey: `${text(input.idempotencyKey, 160)}:compat-complete`,
        expectedRevision: current.revision,
        note: '兼容旧版 complete 调用：项目交付已归档。',
      }, { type: 'system', id: 'project_orchestrator' });
    }
    throw problem(`项目不能从 ${current.status} 执行 complete。`, 'PROJECT_TRANSITION_INVALID', 409, { currentStatus: current.status, action: canonicalAction });
  }
  if (canonicalAction === 'publish' && !hasVerifiedProjectEvidence(store, project)) {
    throw problem('项目缺少可追溯交付证据，不能通过最终审核。', 'PROJECT_EVIDENCE_REQUIRED', 409);
  }
  const employee = agentProjectAuthority(store, project, agentId, canonicalAction);
  const result = transitionProject(store, id, canonicalAction, input, { type: 'agent', id: employee.agentId });
  if (canonicalAction !== 'publish') return result;
  return transitionProject(store, id, 'complete', {
    idempotencyKey: `${text(input.idempotencyKey, 160)}:auto-complete`,
    expectedRevision: result.project.revision,
    note: 'Max 已通过最终审核，项目交付已归档。',
  }, { type: 'system', id: 'project_orchestrator' });
}

function projectGoalLinks(store, projectId) {
  return store.listCompanyGoals({ limit: 1000 }).flatMap((goal) => store.listGoalProjectLinks(goal.id).filter((link) => link.projectId === projectId));
}

export function publicProject(store, project) {
  if (!project) return null;
  const legacy = Number(project.lifecycleVersion || 1) < 2;
  const load = legacy
    ? (project.leadEmployeeId ? leadLoad(store, project.leadEmployeeId) : { assigned: 0, capacity: 100, available: 100, utilization: 0 })
    : undefined;
  return { ...project, legacy, progress: projectProgress(project), ...(load ? { load } : {}), collaborationThreadId: project.threadId || project.sourceThreadId || '' };
}

export function projectDetail(store, id) {
  const project = publicProject(store, store.getCompanyProject(id));
  if (!project) return null;
  return {
    project,
    launchOperation: store.getProjectLaunchOperationByProject(project.id),
    workflow: project.workflowId ? store.getCollaborationWorkflow(project.workflowId) : null,
    tasks: project.workflowId ? store.listProjectWorkTasks(project.id) : [],
    artifacts: project.workflowId ? store.listCollaborationArtifacts({ companyProjectId: project.id }) : [],
    revisions: store.listProjectRevisions(project.id),
    memberships: store.listProjectMemberships(project.id).map((membership) => ({ ...membership, employee: store.getEmployee(membership.employeeId) })),
    changeRequests: store.listProjectChangeRequests(project.id),
    goalLinks: projectGoalLinks(store, project.id),
    events: store.companyEventsAfter(0, { aggregateType: 'project', aggregateId: project.id, limit: 500 }),
  };
}

function replay(store, eventKey) {
  const event = store.getCompanyEventByIdempotencyKey(eventKey);
  if (!event?.aggregateId) return null;
  const detail = projectDetail(store, event.aggregateId);
  return detail ? { ...detail, idempotentReplay: true } : null;
}

function normalizedProjectInput(store, input, current = null) {
  const size = input.size === undefined ? current?.size || 'normal' : input.size;
  if (!PROJECT_SIZES.includes(size)) throw problem('项目规模无效。', 'PROJECT_SIZE_INVALID');
  const priority = input.priority === undefined ? current?.priority || 'normal' : input.priority;
  if (!PROJECT_PRIORITIES.includes(priority)) throw problem('项目优先级无效。', 'PROJECT_PRIORITY_INVALID');
  const leadEmployeeId = input.leadEmployeeId === undefined ? current?.leadEmployeeId || '' : text(input.leadEmployeeId, 180);
  if (leadEmployeeId) assertActiveEmployee(store, leadEmployeeId, '项目负责人');
  const assignmentMode = input.assignmentMode === undefined
    ? current?.assignmentMode || (leadEmployeeId ? 'manual' : 'auto')
    : input.assignmentMode;
  if (!['auto', 'manual'].includes(assignmentMode)) throw problem('负责人分配模式无效。', 'PROJECT_ASSIGNMENT_MODE_INVALID');
  if (assignmentMode === 'manual' && !leadEmployeeId) throw problem('手动分配负责人时必须选择在职员工。', 'PROJECT_LEAD_REQUIRED');
  const workspaceId = input.workspaceId === undefined
    ? current?.workspaceId || current?.workspaceIds?.[0] || ''
    : text(input.workspaceId, 180);
  return {
    title: input.title === undefined ? current?.title || '' : text(input.title, 180),
    description: input.description === undefined ? current?.description || '' : text(input.description, 12000),
    desiredOutcome: input.desiredOutcome === undefined ? current?.desiredOutcome || '' : text(input.desiredOutcome, 6000),
    sourceThreadId: input.sourceThreadId === undefined ? current?.sourceThreadId || '' : text(input.sourceThreadId, 180),
    assignmentMode,
    threadId: input.threadId === undefined ? current?.threadId || '' : text(input.threadId, 180),
    workspaceId,
    workflowId: input.workflowId === undefined ? current?.workflowId || '' : text(input.workflowId, 180),
    size,
    capacityPoints: PROJECT_CAPACITY_POINTS[size],
    priority,
    dueAt: input.dueAt === undefined ? current?.dueAt || null : isoDate(input.dueAt, '项目截止时间'),
    leadEmployeeId,
    workspaceIds: input.workspaceIds === undefined
      ? [...new Set([...(current?.workspaceIds || []), workspaceId].filter(Boolean))]
      : uniqueIds(input.workspaceIds),
    milestones: input.milestones === undefined ? current?.milestones || [] : normalizeMilestones(input.milestones),
    deliverables: input.deliverables === undefined ? current?.deliverables || [] : normalizeDeliverables(input.deliverables),
  };
}

function validateMembers(store, members = [], leadEmployeeId = '') {
  if (!Array.isArray(members) || members.length > 100) throw problem('项目成员必须是不超过 100 人的数组。', 'PROJECT_MEMBERS_INVALID');
  const normalized = members.map((member) => {
    const employee = assertActiveEmployee(store, text(member?.employeeId, 180), '项目成员');
    const role = ['lead', 'member', 'reviewer'].includes(member?.role) ? member.role : 'member';
    return { employeeId: employee.id, role, allocationPoints: Math.max(0, Math.min(100, Number(member?.allocationPoints || 0))), status: member?.status === 'paused' ? 'paused' : 'proposed' };
  });
  if (leadEmployeeId && !normalized.some((member) => member.employeeId === leadEmployeeId)) normalized.unshift({ employeeId: leadEmployeeId, role: 'lead', allocationPoints: 0, status: 'proposed' });
  return [...new Map(normalized.map((member) => [member.employeeId, member])).values()].map((member) => member.employeeId === leadEmployeeId ? { ...member, role: 'lead' } : member);
}

export function createProject(store, input = {}, actor = { type: 'user', id: 'default' }) {
  const idempotencyKey = text(input.idempotencyKey, 200);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `project-create:${idempotencyKey}`;
  const replayed = replay(store, eventKey);
  if (replayed) return replayed;
  const normalized = normalizedProjectInput(store, input);
  if (!normalized.title) throw problem('项目标题不能为空。', 'PROJECT_TITLE_REQUIRED');
  const source = actor.type === 'agent'
    ? (['iris', 'max'].includes(input.source) ? input.source : 'max')
    : (['manual', 'goal', 'conversation', 'import'].includes(input.source) ? input.source : 'manual');
  const status = input.status === 'draft' ? 'draft' : 'pending_confirmation';
  const members = validateMembers(store, input.members || [], normalized.leadEmployeeId);
  return store.transaction((transaction) => {
    const project = transaction.createCompanyProject({
      ...normalized, source, status, lifecycleVersion: 2, createdByActorType: actor.type, createdByActorId: actor.id,
    });
    for (const member of members) transaction.upsertProjectMembership({ projectId: project.id, ...member });
    for (const link of Array.isArray(input.goalLinks) ? input.goalLinks : []) {
      const goal = transaction.getCompanyGoal(link?.goalId);
      if (!goal) throw problem('关联目标不存在。', 'PROJECT_GOAL_NOT_FOUND', 409);
      transaction.upsertGoalProjectLink({ goalId: goal.id, projectId: project.id, weight: Number(link?.weight || 1), progress: projectProgress(project) });
    }
    const snapshot = publicProject(transaction, project);
    transaction.appendProjectRevision(project.id, snapshot, { reason: 'created', actorType: actor.type, actorId: actor.id, createdAt: project.createdAt });
    transaction.appendCompanyEvent({ idempotencyKey: eventKey, type: 'company.project.proposed', aggregateType: 'project', aggregateId: project.id, actorType: actor.type, actorId: actor.id, payload: { title: project.title, source, status, lifecycleVersion: 2, assignmentMode: project.assignmentMode, leadEmployeeId: project.leadEmployeeId } });
    return projectDetail(transaction, project.id);
  });
}

export function createAgentProjectProposal(store, input = {}) {
  const { employee, source } = assertProjectIntakeAgent(store, input.agentId);
  return createProject(store, { ...input, source, status: input.status || 'pending_confirmation' }, { type: 'agent', id: employee.agentId });
}

export function createAndConfirmProject(store, input = {}, actor = { type: 'user', id: 'default' }) {
  const idempotencyKey = text(input.idempotencyKey, 200);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  if (!text(input.description, 12000)) throw problem('任务内容不能为空。', 'PROJECT_DESCRIPTION_REQUIRED');
  if (!text(input.desiredOutcome, 6000)) throw problem('期望结果不能为空。', 'PROJECT_OUTCOME_REQUIRED');
  const created = createProject(store, { ...input, idempotencyKey, status: 'pending_confirmation' }, actor);
  const project = created.project;
  if (!project) throw problem('项目创建失败。', 'PROJECT_CREATE_FAILED', 500);
  if (project.status !== 'pending_confirmation') return { ...projectDetail(store, project.id), idempotentReplay: true };
  const confirmed = transitionProject(store, project.id, 'confirm', {
    idempotencyKey: `create-and-confirm:${idempotencyKey}`,
    expectedRevision: project.revision,
  }, actor);
  return { ...confirmed, idempotentReplay: Boolean(created.idempotentReplay || confirmed.idempotentReplay) };
}

export function updateProject(store, id, input = {}, actor = { type: 'user', id: 'default' }) {
  const idempotencyKey = text(input.idempotencyKey, 200);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `project-update:${id}:${idempotencyKey}`;
  const replayed = replay(store, eventKey);
  if (replayed) return replayed;
  const current = store.getCompanyProject(id);
  if (!current) throw problem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
  if (Number(current.lifecycleVersion || 1) < 2) throw problem('这是旧版历史项目，只能查看。', 'PROJECT_LEGACY_READ_ONLY', 409);
  if (TERMINAL_STATUSES.has(current.status)) throw problem('已结束的项目不能直接修改。', 'PROJECT_TERMINAL', 409);
  if (!['draft', 'pending_confirmation'].includes(current.status)) throw problem('项目确认后由执行流程维护，不能直接修改。', 'PROJECT_CHANGE_REQUEST_REQUIRED', 409);
  if (!Number.isFinite(Number(input.expectedRevision))) throw problem('expectedRevision 不能为空。', 'EXPECTED_REVISION_REQUIRED');
  const normalized = normalizedProjectInput(store, input, current);
  if (!normalized.title) throw problem('项目标题不能为空。', 'PROJECT_TITLE_REQUIRED');
  return store.transaction((transaction) => {
    const updated = transaction.updateCompanyProject(id, normalized, { expectedRevision: input.expectedRevision });
    if (updated?.conflict) throw problem('项目已被其他操作更新。', 'REVISION_CONFLICT', 409, { current: updated.current });
    const snapshot = publicProject(transaction, updated);
    transaction.appendProjectRevision(updated.id, snapshot, { reason: text(input.reason, 200) || 'updated', actorType: actor.type, actorId: actor.id });
    transaction.appendCompanyEvent({ idempotencyKey: eventKey, type: 'company.project.updated', aggregateType: 'project', aggregateId: updated.id, actorType: actor.type, actorId: actor.id, payload: { revision: updated.revision, reason: text(input.reason, 200) || 'updated' } });
    const progress = projectProgress(updated);
    for (const link of projectGoalLinks(transaction, updated.id)) transaction.upsertGoalProjectLink({ ...link, progress });
    return projectDetail(transaction, updated.id);
  });
}

function validateLegacyLaunch(store, project, { allowOverCapacity = false } = {}) {
  const lead = assertActiveEmployee(store, project.leadEmployeeId, '项目负责人');
  if (!lead) throw problem('项目批准前必须指定项目负责人。', 'PROJECT_LEAD_REQUIRED', 409);
  const load = leadLoad(store, lead.id, { excludeProjectId: project.id });
  const projected = load.assigned + Number(project.capacityPoints || 0);
  if (projected > load.capacity && !allowOverCapacity) throw problem('项目负责人容量不足，需要 Max 调整负责人或由用户明确超额批准。', 'PROJECT_LEAD_OVER_CAPACITY', 409, { load, projected, projectCapacityPoints: project.capacityPoints });
  return { lead, load, projected, overCapacity: projected > load.capacity };
}

function validateProjectLaunch(store, project, action) {
  if (action === 'confirm' && project.assignmentMode === 'auto') return { lead: null, automaticAssignment: true };
  const lead = assertActiveEmployee(store, project.leadEmployeeId, '项目负责人');
  if (!lead) throw problem(action === 'confirm' ? '手动分配负责人时必须选择在职员工。' : '项目启动前必须由 Max 分配负责人。', 'PROJECT_LEAD_REQUIRED', 409);
  return { lead, automaticAssignment: false };
}

export function transitionProject(store, id, action, input = {}, actor = { type: 'user', id: 'default' }) {
  const idempotencyKey = text(input.idempotencyKey, 200);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const current = store.getCompanyProject(id);
  if (!current) throw problem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
  assertCurrentProject(current);
  const canonicalAction = canonicalProjectAction(current, action);
  const transition = transitionsFor(current)[canonicalAction];
  if (!transition) throw problem('项目动作无效。', 'PROJECT_ACTION_INVALID');
  const eventKey = `project-${canonicalAction}:${id}:${idempotencyKey}`;
  const replayed = replay(store, eventKey);
  if (replayed) return replayed;
  if (!transition.from.has(current.status)) throw problem(`项目不能从 ${current.status} 执行 ${canonicalAction}。`, 'PROJECT_TRANSITION_INVALID', 409, { currentStatus: current.status, action: canonicalAction });
  if (!Number.isFinite(Number(input.expectedRevision))) throw problem('expectedRevision 不能为空。', 'EXPECTED_REVISION_REQUIRED');
  if (canonicalAction === 'revise' && !text(input.note, 2000)) throw problem('退回修改时必须说明原因。', 'PROJECT_REVISION_REASON_REQUIRED');
  const legacy = Number(current.lifecycleVersion || 1) < 2;
  const launch = ['confirm', 'start'].includes(canonicalAction)
    ? legacy
      ? validateLegacyLaunch(store, current, { allowOverCapacity: actor.type === 'user' && input.allowOverCapacity === true })
      : validateProjectLaunch(store, current, canonicalAction)
    : null;
  const now = new Date().toISOString();
  const patch = { status: transition.to };
  if (canonicalAction === 'confirm') patch.confirmedAt = now;
  if (canonicalAction === 'start') patch.startedAt = now;
  if (canonicalAction === 'leadReview') patch.leadReviewedAt = now;
  if (canonicalAction === 'maxReview') patch.maxReviewedAt = now;
  if (canonicalAction === 'revise') {
    patch.leadReviewedAt = null;
    patch.maxReviewedAt = null;
  }
  if (canonicalAction === 'publish') patch.publishedAt = now;
  if (canonicalAction === 'complete') patch.completedAt = now;
  if (canonicalAction === 'fail') patch.failedAt = now;
  if (canonicalAction === 'cancel') patch.cancelledAt = now;
  return store.transaction((transaction) => {
    const updated = transaction.updateCompanyProject(id, patch, { expectedRevision: input.expectedRevision });
    if (updated?.conflict) throw problem('项目已被其他操作更新。', 'REVISION_CONFLICT', 409, { current: updated.current });
    if (canonicalAction === 'confirm' && legacy) {
      for (const membership of transaction.listProjectMemberships(updated.id)) transaction.upsertProjectMembership({ ...membership, status: membership.status === 'paused' ? 'paused' : 'active' });
      const leadMembership = transaction.listProjectMemberships(updated.id).find((membership) => membership.employeeId === updated.leadEmployeeId);
      if (!leadMembership) transaction.upsertProjectMembership({ projectId: updated.id, employeeId: updated.leadEmployeeId, role: 'lead', status: 'active', allocationPoints: 0 });
    }
    if (canonicalAction === 'confirm' && !legacy) {
      transaction.upsertProjectLaunchOperation({
        projectId: updated.id,
        idempotencyKey: `project-launch:${updated.id}`,
        status: 'pending',
        phase: 'project_confirmed',
        metadata: { assignmentMode: updated.assignmentMode, requestedBy: actor },
      });
    }
    if (canonicalAction === 'cancel') for (const membership of transaction.listProjectMemberships(updated.id)) transaction.upsertProjectMembership({ ...membership, status: 'removed' });
    const snapshot = publicProject(transaction, updated);
    transaction.appendProjectRevision(updated.id, snapshot, { reason: canonicalAction, actorType: actor.type, actorId: actor.id });
    transaction.appendCompanyEvent({ idempotencyKey: eventKey, type: transition.event, aggregateType: 'project', aggregateId: updated.id, actorType: actor.type, actorId: actor.id, payload: { from: current.status, to: updated.status, revision: updated.revision, lifecycleVersion: updated.lifecycleVersion, assignmentMode: updated.assignmentMode, automaticAssignment: Boolean(launch?.automaticAssignment), overCapacity: Boolean(launch?.overCapacity), note: text(input.note, 2000), sourceThreadId: updated.threadId || updated.sourceThreadId || '' } });
    const progress = projectProgress(updated);
    for (const link of projectGoalLinks(transaction, updated.id)) transaction.upsertGoalProjectLink({ ...link, progress });
    return projectDetail(transaction, updated.id);
  });
}

export function settleProjectLaunchPlanningRun(store, run, outcome, error = '') {
  const projectId = text(run?.companyProjectId, 180);
  const runId = text(run?.id, 180);
  if (!projectId || !runId || !['completed', 'failed', 'cancelled'].includes(outcome)) return null;
  const project = store.getCompanyProject(projectId);
  const operation = store.getProjectLaunchOperationByProject(projectId);
  if (!project || project.status !== 'starting' || operation?.status !== 'running') return null;
  if (text(operation.metadata?.planningRunId, 180) !== runId) return null;

  const message = outcome === 'completed'
    ? 'Max 已结束规划，但没有提交可执行计划。'
    : text(error, 1800) || (outcome === 'cancelled' ? 'Max 项目规划已取消。' : 'Max 项目规划运行失败。');
  const lastError = `PROJECT_PLANNING_${outcome === 'cancelled' ? 'CANCELLED' : outcome === 'completed' ? 'PLAN_NOT_SUBMITTED' : 'FAILED'}: ${message}`;
  return store.transaction((transaction) => {
    const latest = transaction.getProjectLaunchOperationByProject(projectId);
    if (latest?.status !== 'running' || text(latest.metadata?.planningRunId, 180) !== runId) return latest;
    const updated = transaction.upsertProjectLaunchOperation({
      ...latest,
      status: 'failed',
      phase: 'planning_failed',
      lastError,
      metadata: { ...(latest.metadata || {}), failedPlanningRunId: runId, failedOutcome: outcome },
    });
    transaction.appendCompanyEvent({
      idempotencyKey: `project-launch-failed:${projectId}:${runId}`,
      type: 'company.project.launch_failed',
      aggregateType: 'project',
      aggregateId: projectId,
      actorType: 'system',
      actorId: 'project_orchestrator',
      payload: { runId, outcome, error: message, sourceThreadId: project.threadId || project.sourceThreadId || '' },
    });
    return updated;
  });
}

export async function retryProjectLaunch(store, id, input = {}, onRetryLaunch = null, actor = { type: 'user', id: 'default' }) {
  const idempotencyKey = text(input.idempotencyKey, 200);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `project-launch-retry:${id}:${idempotencyKey}`;
  const replayed = replay(store, eventKey);
  if (replayed) return replayed;
  const project = store.getCompanyProject(id);
  if (!project) throw problem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
  assertCurrentProject(project);
  if (project.status !== 'starting') throw problem('只有启动失败的项目可以重试。', 'PROJECT_LAUNCH_RETRY_STATUS_INVALID', 409);
  if (!Number.isFinite(Number(input.expectedRevision))) throw problem('expectedRevision 不能为空。', 'EXPECTED_REVISION_REQUIRED');
  if (Number(input.expectedRevision) !== Number(project.revision)) throw problem('项目已被其他操作更新。', 'REVISION_CONFLICT', 409, { current: publicProject(store, project) });
  const operation = store.getProjectLaunchOperationByProject(id);
  if (operation?.status !== 'failed') throw problem('项目启动尚未失败，无需重试。', 'PROJECT_LAUNCH_RETRY_NOT_READY', 409);
  if (typeof onRetryLaunch !== 'function') throw problem('当前环境不能重试项目启动。', 'PROJECT_LAUNCH_RETRY_UNAVAILABLE', 503);

  await onRetryLaunch(id, { sourceEventId: `manual-retry:${idempotencyKey}` });
  return store.transaction((transaction) => {
    const latest = transaction.getProjectLaunchOperationByProject(id);
    transaction.appendCompanyEvent({
      idempotencyKey: eventKey,
      type: 'company.project.launch_retry_requested',
      aggregateType: 'project',
      aggregateId: id,
      actorType: actor.type,
      actorId: actor.id,
      payload: { attempt: latest?.attempt || 0, sourceThreadId: project.threadId || project.sourceThreadId || '' },
    });
    return projectDetail(transaction, id);
  });
}

export function linkProjectGoal(store, projectId, input = {}, actor = { type: 'user', id: 'default' }) {
  const project = store.getCompanyProject(projectId);
  if (!project) throw problem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
  assertCurrentProject(project);
  const goal = store.getCompanyGoal(input.goalId);
  if (!goal) throw problem('目标不存在。', 'PROJECT_GOAL_NOT_FOUND', 404);
  const idempotencyKey = text(input.idempotencyKey, 200);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  return store.transaction((transaction) => {
    transaction.upsertGoalProjectLink({ goalId: goal.id, projectId: project.id, weight: Math.max(0.01, Number(input.weight || 1)), progress: projectProgress(project) });
    transaction.appendCompanyEvent({ idempotencyKey: `project-goal-link:${project.id}:${goal.id}:${idempotencyKey}`, type: 'company.project.goal_linked', aggregateType: 'project', aggregateId: project.id, actorType: actor.type, actorId: actor.id, payload: { goalId: goal.id, weight: Math.max(0.01, Number(input.weight || 1)) } });
    return projectDetail(transaction, project.id);
  });
}

export function createProjectChangeRequest(store, projectId, input = {}, actor = { type: 'user', id: 'default' }) {
  const project = store.getCompanyProject(projectId);
  if (!project) throw problem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
  assertCurrentProject(project);
  if (TERMINAL_STATUSES.has(project.status) || project.status === 'completed') throw problem('已结束的项目不能提交变更申请。', 'PROJECT_TERMINAL', 409);
  const idempotencyKey = text(input.idempotencyKey, 200);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `project-change-create:${project.id}:${idempotencyKey}`;
  const existing = store.getCompanyEventByIdempotencyKey(eventKey);
  if (existing?.payload?.changeRequestId) return { ...projectDetail(store, project.id), changeRequest: store.getProjectChangeRequest(existing.payload.changeRequestId), idempotentReplay: true };
  const title = text(input.title, 180);
  if (!title) throw problem('变更申请标题不能为空。', 'PROJECT_CHANGE_TITLE_REQUIRED');
  if (!input.patch || typeof input.patch !== 'object' || Array.isArray(input.patch)) throw problem('变更申请内容无效。', 'PROJECT_CHANGE_PATCH_INVALID');
  return store.transaction((transaction) => {
    const request = transaction.createProjectChangeRequest({ projectId: project.id, title, reason: text(input.reason, 4000), patch: input.patch, requestedByActorType: actor.type, requestedByActorId: actor.id });
    transaction.appendCompanyEvent({ idempotencyKey: eventKey, type: 'company.project.change_requested', aggregateType: 'project', aggregateId: project.id, actorType: actor.type, actorId: actor.id, payload: { changeRequestId: request.id, title } });
    return { ...projectDetail(transaction, project.id), changeRequest: request };
  });
}

export function decideProjectChangeRequest(store, projectId, requestId, decision, input = {}, actor = { type: 'user', id: 'default' }) {
  if (!['approve', 'reject'].includes(decision)) throw problem('变更申请决定无效。', 'PROJECT_CHANGE_DECISION_INVALID');
  const idempotencyKey = text(input.idempotencyKey, 200);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `project-change-${decision}:${requestId}:${idempotencyKey}`;
  const replayed = store.getCompanyEventByIdempotencyKey(eventKey);
  if (replayed?.aggregateId) return { ...projectDetail(store, replayed.aggregateId), idempotentReplay: true };
  const request = store.getProjectChangeRequest(requestId);
  if (!request || request.projectId !== projectId) throw problem('变更申请不存在。', 'PROJECT_CHANGE_NOT_FOUND', 404);
  const currentProject = store.getCompanyProject(projectId);
  if (!currentProject) throw problem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
  assertCurrentProject(currentProject);
  if (request.status !== 'pending_confirmation') throw problem('变更申请已经处理。', 'PROJECT_CHANGE_TERMINAL', 409);
  return store.transaction((transaction) => {
    let project = transaction.getCompanyProject(projectId);
    if (decision === 'approve') {
      const expectedRevision = Number(input.expectedProjectRevision);
      if (!Number.isFinite(expectedRevision)) throw problem('expectedProjectRevision 不能为空。', 'EXPECTED_REVISION_REQUIRED');
      const normalized = normalizedProjectInput(transaction, request.patch, project);
      if (Number(project.lifecycleVersion || 1) < 2 && LEAD_LOAD_STATUSES.has(project.status)) {
        validateLegacyLaunch(transaction, { ...project, ...normalized }, { allowOverCapacity: actor.type === 'user' && input.allowOverCapacity === true });
      } else if (Number(project.lifecycleVersion || 1) >= 2 && !['draft', 'pending_confirmation'].includes(project.status)) {
        validateProjectLaunch(transaction, { ...project, ...normalized }, 'start');
      }
      const updated = transaction.updateCompanyProject(project.id, normalized, { expectedRevision });
      if (updated?.conflict) throw problem('项目已被其他操作更新，需要重新审核变更。', 'REVISION_CONFLICT', 409, { current: updated.current });
      project = updated;
      transaction.appendProjectRevision(project.id, publicProject(transaction, project), { reason: `change_request:${request.id}`, actorType: actor.type, actorId: actor.id });
    }
    const updatedRequest = transaction.updateProjectChangeRequest(request.id, { status: decision === 'approve' ? 'approved' : 'rejected', decidedByActorType: actor.type, decidedByActorId: actor.id }, { expectedRevision: input.expectedRevision ?? request.revision });
    if (updatedRequest?.conflict) throw problem('变更申请已被其他操作更新。', 'REVISION_CONFLICT', 409, { current: updatedRequest.current });
    transaction.appendCompanyEvent({ idempotencyKey: eventKey, type: decision === 'approve' ? 'company.project.change_approved' : 'company.project.change_rejected', aggregateType: 'project', aggregateId: project.id, actorType: actor.type, actorId: actor.id, payload: { changeRequestId: request.id, projectRevision: project.revision } });
    return projectDetail(transaction, project.id);
  });
}

function respondError(res, error, fallback) {
  res.status(error.status || 500).json({ error: error.message || fallback, code: error.code || 'PROJECT_OPERATION_FAILED', ...(error.details || {}) });
}

export function mountProjectRoutes(app, { runtimeStore, readState, onAgentAction = null, onRetryLaunch = null }) {
  app.get('/api/company/projects', (req, res) => {
    const projects = runtimeStore.listCompanyProjects({ status: text(req.query?.status, 60), leadEmployeeId: text(req.query?.leadEmployeeId, 180), limit: Number(req.query?.limit || 500) }).map((project) => publicProject(runtimeStore, project));
    res.json({ projects });
  });

  app.get('/api/company/projects/:id', (req, res) => {
    const detail = projectDetail(runtimeStore, req.params.id);
    if (!detail) return res.status(404).json({ error: '项目不存在。', code: 'PROJECT_NOT_FOUND' });
    res.json(detail);
  });

  app.post('/api/company/projects', (req, res) => {
    try { res.status(201).json(createProject(runtimeStore, req.body || {})); } catch (error) { respondError(res, error, '项目提案创建失败。'); }
  });

  app.post('/api/company/projects/start', (req, res) => {
    try { res.status(201).json(createAndConfirmProject(runtimeStore, req.body || {})); } catch (error) { respondError(res, error, '项目创建并启动失败。'); }
  });

  app.post('/api/company/projects/agent-proposals', async (req, res) => {
    try {
      const state = await readState();
      const actor = actorFromSourceProfile(state, req.body?.sourceProfile);
      if (actor.type !== 'agent') throw problem('项目提案工具缺少 Runtime 身份。', 'PROJECT_AGENT_REQUIRED', 403);
      res.status(201).json(createAgentProjectProposal(runtimeStore, { ...(req.body || {}), agentId: actor.id }));
    } catch (error) { respondError(res, error, '项目提案创建失败。'); }
  });

  app.post('/api/company/projects/:id/agent-actions/:action', async (req, res) => {
    try {
      const state = await readState();
      const actor = actorFromSourceProfile(state, req.body?.sourceProfile);
      if (actor.type !== 'agent') throw problem('项目 Agent 动作缺少 Runtime 身份。', 'PROJECT_AGENT_REQUIRED', 403);
      const action = routeProjectAction(req.params.action);
      const result = transitionAgentProject(runtimeStore, req.params.id, action, req.body || {}, actor.id);
      const followup = typeof onAgentAction === 'function'
        ? await onAgentAction({ state, projectId: req.params.id, action, input: req.body || {}, actor, result })
        : null;
      res.json(followup || result);
    } catch (error) { respondError(res, error, '项目状态更新失败。'); }
  });

  app.patch('/api/company/projects/:id', (req, res) => {
    try { res.json(updateProject(runtimeStore, req.params.id, req.body || {})); } catch (error) { respondError(res, error, '项目更新失败。'); }
  });

  app.post('/api/company/projects/:id/retry-launch', async (req, res) => {
    try { res.json(await retryProjectLaunch(runtimeStore, req.params.id, req.body || {}, onRetryLaunch)); } catch (error) { respondError(res, error, '项目启动重试失败。'); }
  });

  for (const action of new Set([...Object.keys(LEGACY_TRANSITIONS), ...Object.keys(PROJECT_TRANSITIONS)])) {
    const routeAction = projectActionRoute(action);
    app.post(`/api/company/projects/:id/${routeAction}`, (req, res) => {
      try { res.json(transitionProject(runtimeStore, req.params.id, action, req.body || {})); } catch (error) { respondError(res, error, '项目状态更新失败。'); }
    });
  }

  app.post('/api/company/projects/:id/goals', (req, res) => {
    try { res.json(linkProjectGoal(runtimeStore, req.params.id, req.body || {})); } catch (error) { respondError(res, error, '目标关联失败。'); }
  });

  app.post('/api/company/projects/:id/memberships', (req, res) => {
    try {
      const project = runtimeStore.getCompanyProject(req.params.id);
      if (!project) throw problem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
      assertCurrentProject(project);
      const employee = assertActiveEmployee(runtimeStore, req.body?.employeeId, '项目成员');
      const role = ['lead', 'member', 'reviewer'].includes(req.body?.role) ? req.body.role : 'member';
      const status = ['proposal', 'pending_confirmation'].includes(project.status) ? 'proposed' : 'active';
      const idempotencyKey = text(req.body?.idempotencyKey, 200);
      if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
      const eventKey = `project-member:${project.id}:${employee.id}:${idempotencyKey}`;
      if (runtimeStore.getCompanyEventByIdempotencyKey(eventKey)) return res.json({ ...projectDetail(runtimeStore, project.id), idempotentReplay: true });
      const detail = runtimeStore.transaction((transaction) => {
        transaction.upsertProjectMembership({ projectId: project.id, employeeId: employee.id, role, status, allocationPoints: Math.max(0, Math.min(100, Number(req.body?.allocationPoints || 0))) });
        transaction.appendCompanyEvent({ idempotencyKey: eventKey, type: 'company.project.member_assigned', aggregateType: 'project', aggregateId: project.id, actorType: 'user', actorId: 'default', payload: { employeeId: employee.id, role } });
        return projectDetail(transaction, project.id);
      });
      res.json(detail);
    } catch (error) { respondError(res, error, '项目成员更新失败。'); }
  });

  app.post('/api/company/projects/:id/memberships/:employeeId/remove', (req, res) => {
    try {
      const project = runtimeStore.getCompanyProject(req.params.id);
      if (!project) throw problem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
      assertCurrentProject(project);
      if (project.leadEmployeeId === req.params.employeeId) throw problem('项目负责人必须通过项目变更申请更换。', 'PROJECT_LEAD_CHANGE_REQUIRED', 409);
      const membership = runtimeStore.listProjectMemberships(project.id).find((item) => item.employeeId === req.params.employeeId);
      if (!membership) throw problem('项目成员不存在。', 'PROJECT_MEMBER_NOT_FOUND', 404);
      const idempotencyKey = text(req.body?.idempotencyKey, 200);
      if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
      const eventKey = `project-member-remove:${project.id}:${membership.employeeId}:${idempotencyKey}`;
      if (runtimeStore.getCompanyEventByIdempotencyKey(eventKey)) return res.json({ ...projectDetail(runtimeStore, project.id), idempotentReplay: true });
      const detail = runtimeStore.transaction((transaction) => {
        transaction.upsertProjectMembership({ ...membership, status: 'removed' });
        transaction.appendCompanyEvent({ idempotencyKey: eventKey, type: 'company.project.member_removed', aggregateType: 'project', aggregateId: project.id, actorType: 'user', actorId: 'default', payload: { employeeId: membership.employeeId } });
        return projectDetail(transaction, project.id);
      });
      res.json(detail);
    } catch (error) { respondError(res, error, '项目成员移除失败。'); }
  });

  app.post('/api/company/projects/:id/workspaces', async (req, res) => {
    try {
      const state = await readState();
      const workspaceId = text(req.body?.workspaceId, 180);
      if (!(state.workspaces || []).some((workspace) => workspace.id === workspaceId)) throw problem('Workspace 不存在。', 'PROJECT_WORKSPACE_NOT_FOUND', 404);
      const current = runtimeStore.getCompanyProject(req.params.id);
      if (!current) throw problem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
      res.json(updateProject(runtimeStore, current.id, { workspaceIds: [...new Set([...(current.workspaceIds || []), workspaceId])], expectedRevision: req.body?.expectedRevision, idempotencyKey: req.body?.idempotencyKey, reason: 'workspace_linked' }));
    } catch (error) { respondError(res, error, 'Workspace 关联失败。'); }
  });

  app.post('/api/company/projects/:id/change-requests', (req, res) => {
    try { res.status(201).json(createProjectChangeRequest(runtimeStore, req.params.id, req.body || {})); } catch (error) { respondError(res, error, '变更申请创建失败。'); }
  });

  app.post('/api/company/projects/:id/change-requests/:requestId/approve', (req, res) => {
    try { res.json(decideProjectChangeRequest(runtimeStore, req.params.id, req.params.requestId, 'approve', req.body || {})); } catch (error) { respondError(res, error, '变更申请批准失败。'); }
  });

  app.post('/api/company/projects/:id/change-requests/:requestId/reject', (req, res) => {
    try { res.json(decideProjectChangeRequest(runtimeStore, req.params.id, req.params.requestId, 'reject', req.body || {})); } catch (error) { respondError(res, error, '变更申请驳回失败。'); }
  });
}
