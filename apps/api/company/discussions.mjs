import { randomUUID } from 'node:crypto';
import { actorFromSourceProfile } from './actors.mjs';

const SCOPES = new Set(['company', 'project', 'goal']);
const TYPES = new Set(['discussion', 'meeting', 'blocker', 'decision']);
const MESSAGE_KINDS = new Set(['comment', 'question', 'proposal', 'blocker', 'decision', 'status']);
const TERMINAL = new Set(['resolved', 'closed']);

function problem(message, code, status = 400, details = {}) {
  return Object.assign(new Error(message), { code, status, details });
}

function text(value, max = 1000) {
  return String(value || '').trim().slice(0, max);
}

function actorFrom(input = {}) {
  return { type: input.actorType === 'agent' ? 'agent' : 'user', id: text(input.actorId, 180) || 'default' };
}

function activeAgentEmployee(store, agentId) {
  const employee = store.getEmployeeByAgentId(agentId);
  return employee?.employmentStatus === 'active' && employee.agentId ? employee : null;
}

function roleEmployee(store, slug) {
  const role = store.getCompanyRole(slug);
  return role?.employeeId ? store.getEmployee(role.employeeId) : null;
}

function authorityActor(store, discussion) {
  if (discussion.decisionAuthority === 'user') return { type: 'user', id: 'default', employee: null };
  if (discussion.decisionAuthority === 'lead') {
    const project = discussion.projectId ? store.getCompanyProject(discussion.projectId) : null;
    const employee = project?.leadEmployeeId ? store.getEmployee(project.leadEmployeeId) : null;
    return { type: 'agent', id: employee?.agentId || '', employee };
  }
  const employee = roleEmployee(store, 'ceo');
  return { type: 'agent', id: employee?.agentId || '', employee };
}

function canParticipate(store, discussion, actor) {
  if (actor.type === 'user') return { allowed: true, employee: null };
  const employee = activeAgentEmployee(store, actor.id);
  if (!employee) return { allowed: false, employee: null };
  if (store.listDiscussionParticipants(discussion.id).some((item) => item.status === 'active' && item.actorType === 'agent' && item.actorId === actor.id)) return { allowed: true, employee };
  if (discussion.scope !== 'project') return { allowed: true, employee };
  const founder = store.listCompanyRoles().some((role) => role.employeeId === employee.id);
  const member = store.listProjectMemberships(discussion.projectId, { statuses: ['active', 'proposed'] }).some((item) => item.employeeId === employee.id);
  return { allowed: founder || member, employee };
}

function participantRecord(store, participant) {
  const employee = participant.employeeId ? store.getEmployee(participant.employeeId) : participant.actorType === 'agent' ? store.getEmployeeByAgentId(participant.actorId) : null;
  return { ...participant, employee };
}

function messageRecord(store, message) {
  const employee = message.employeeId ? store.getEmployee(message.employeeId) : message.actorType === 'agent' ? store.getEmployeeByAgentId(message.actorId) : null;
  return { ...message, employee };
}

export function discussionDetail(store, discussionOrId) {
  const discussion = typeof discussionOrId === 'string' ? store.getDiscussion(discussionOrId) : discussionOrId;
  if (!discussion) return null;
  return {
    discussion,
    participants: store.listDiscussionParticipants(discussion.id).map((item) => participantRecord(store, item)),
    messages: store.listDiscussionMessages(discussion.id).map((item) => messageRecord(store, item)),
    authority: authorityActor(store, discussion),
    events: store.companyEventsAfter(0, { aggregateType: 'discussion', aggregateId: discussion.id, limit: 500 }),
  };
}

function assertScope(store, scope, scopeId) {
  if (scope === 'project' && !store.getCompanyProject(scopeId)) throw problem('讨论关联项目不存在。', 'DISCUSSION_PROJECT_NOT_FOUND', 404);
  if (scope === 'goal' && !store.getCompanyGoal(scopeId)) throw problem('讨论关联目标不存在。', 'DISCUSSION_GOAL_NOT_FOUND', 404);
}

export function createDiscussion(store, input = {}, context = {}) {
  const idempotencyKey = text(input.idempotencyKey, 180);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const previous = store.getDiscussionByIdempotencyKey(idempotencyKey);
  if (previous) return { ...discussionDetail(store, previous), idempotentReplay: true };
  const actor = context.actor || actorFrom(input);
  const actorEmployee = actor.type === 'agent' ? activeAgentEmployee(store, actor.id) : null;
  if (actor.type === 'agent' && !actorEmployee) throw problem('只有在职 Agent 可以发起讨论。', 'DISCUSSION_AGENT_NOT_ACTIVE', 403);
  const scope = SCOPES.has(input.scope) ? input.scope : 'company';
  const scopeId = text(input.scopeId || input.projectId || input.goalId, 180) || 'company_default';
  assertScope(store, scope, scopeId);
  const title = text(input.title, 180);
  if (!title) throw problem('讨论标题不能为空。', 'DISCUSSION_TITLE_REQUIRED');
  const projectId = scope === 'project' ? scopeId : '';
  const goalId = scope === 'goal' ? scopeId : '';
  const project = projectId ? store.getCompanyProject(projectId) : null;
  const maxRounds = Math.max(1, Math.min(50, Number(input.maxRounds || store.getCompany()?.policy?.autonomy?.maxMeetingRounds || 12)));
  const discussion = store.createDiscussion({
    id: `discussion_${randomUUID()}`, idempotencyKey, scope, scopeId, projectId, goalId,
    type: TYPES.has(input.type) ? input.type : 'discussion', title, summary: text(input.summary, 8000),
    decisionAuthority: project?.leadEmployeeId ? 'lead' : 'max', maxRounds, openedBy: actor,
  });
  if (actor.type === 'agent') store.upsertDiscussionParticipant({ discussionId: discussion.id, employeeId: actorEmployee.id, actorType: 'agent', actorId: actor.id, role: 'initiator' });
  else store.upsertDiscussionParticipant({ discussionId: discussion.id, actorType: 'user', actorId: actor.id, role: 'initiator' });
  const decisionOwner = authorityActor(store, discussion);
  if (decisionOwner.type === 'agent' && decisionOwner.id) store.upsertDiscussionParticipant({ discussionId: discussion.id, employeeId: decisionOwner.employee?.id || '', actorType: 'agent', actorId: decisionOwner.id, role: 'decision_owner' });
  for (const employeeId of [...new Set(Array.isArray(input.participantEmployeeIds) ? input.participantEmployeeIds.map((item) => text(item, 180)).filter(Boolean) : [])].slice(0, 50)) {
    const employee = store.getEmployee(employeeId);
    if (employee?.employmentStatus === 'active' && employee.agentId) store.upsertDiscussionParticipant({ discussionId: discussion.id, employeeId: employee.id, actorType: 'agent', actorId: employee.agentId, role: 'participant' });
  }
  const body = text(input.body, 20000);
  if (body) postDiscussionMessage(store, discussion.id, { idempotencyKey: `${idempotencyKey}:opening`, body, kind: input.kind || 'comment' }, { actor });
  store.appendCompanyEvent({ idempotencyKey: `discussion-opened:${discussion.id}`, type: 'company.discussion.opened', aggregateType: 'discussion', aggregateId: discussion.id, actorType: actor.type, actorId: actor.id, payload: { scope, scopeId, type: discussion.type, decisionAuthority: discussion.decisionAuthority } });
  return discussionDetail(store, discussion.id);
}

export function postDiscussionMessage(store, discussionId, input = {}, context = {}) {
  const discussion = store.getDiscussion(discussionId);
  if (!discussion) throw problem('讨论不存在。', 'DISCUSSION_NOT_FOUND', 404);
  if (TERMINAL.has(discussion.status)) throw problem('已结束的讨论不能继续发言。', 'DISCUSSION_TERMINAL', 409);
  const idempotencyKey = text(input.idempotencyKey, 180);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const previous = store.getDiscussionMessageByIdempotencyKey(idempotencyKey);
  if (previous) return { ...discussionDetail(store, discussion.id), message: messageRecord(store, previous), idempotentReplay: true };
  const actor = context.actor || actorFrom(input);
  const participation = canParticipate(store, discussion, actor);
  if (!participation.allowed) throw problem('该 Agent 不是此讨论的参与者或项目成员。', 'DISCUSSION_PARTICIPATION_REQUIRED', 403);
  const body = text(input.body, 20000);
  if (!body) throw problem('发言内容不能为空。', 'DISCUSSION_MESSAGE_REQUIRED');
  const parentId = text(input.parentId, 180);
  if (parentId) {
    const parent = store.getDiscussionMessage(parentId);
    if (!parent || parent.discussionId !== discussion.id) throw problem('回复目标不属于当前讨论。', 'DISCUSSION_PARENT_INVALID', 409);
  }
  let round = discussion.currentRound;
  if (discussion.type === 'meeting' && actor.type === 'agent') {
    if (discussion.currentRound >= discussion.maxRounds) throw problem('会议已达到最大讨论轮次，需要当前裁决人总结或升级。', 'DISCUSSION_ROUND_LIMIT', 409, { maxRounds: discussion.maxRounds, authority: discussion.decisionAuthority });
    round += 1;
  }
  const employee = participation.employee;
  if (actor.type === 'agent') store.upsertDiscussionParticipant({ discussionId: discussion.id, employeeId: employee.id, actorType: 'agent', actorId: actor.id, role: 'participant' });
  const kind = MESSAGE_KINDS.has(input.kind) ? input.kind : 'comment';
  const message = store.createDiscussionMessage({ discussionId: discussion.id, parentId, actorType: actor.type, actorId: actor.id, employeeId: employee?.id || '', kind, body, round, idempotencyKey, metadata: input.metadata || {} });
  store.updateDiscussion(discussion.id, { currentRound: round, status: kind === 'blocker' ? 'open' : discussion.status });
  store.appendCompanyEvent({ idempotencyKey: `discussion-message:${message.id}`, type: kind === 'blocker' ? 'company.discussion.blocker_posted' : 'company.discussion.message_posted', aggregateType: 'discussion', aggregateId: discussion.id, actorType: actor.type, actorId: actor.id, payload: { messageId: message.id, kind, round } });
  return { ...discussionDetail(store, discussion.id), message: messageRecord(store, message) };
}

export function escalateDiscussion(store, discussionId, input = {}, context = {}) {
  const discussion = store.getDiscussion(discussionId);
  if (!discussion) throw problem('讨论不存在。', 'DISCUSSION_NOT_FOUND', 404);
  if (TERMINAL.has(discussion.status)) throw problem('已结束的讨论不能升级。', 'DISCUSSION_TERMINAL', 409);
  const idempotencyKey = text(input.idempotencyKey, 180);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `discussion-escalated:${discussion.id}:${idempotencyKey}`;
  if (store.getCompanyEventByIdempotencyKey(eventKey)) return { ...discussionDetail(store, discussion.id), idempotentReplay: true };
  const actor = context.actor || actorFrom(input);
  const authority = authorityActor(store, discussion);
  if (actor.type !== 'user' && (authority.type !== 'agent' || authority.id !== actor.id)) throw problem('只有当前裁决人可以把讨论升级到上一级。', 'DISCUSSION_ESCALATION_AUTHORITY_REQUIRED', 403);
  if (discussion.decisionAuthority === 'user') throw problem('讨论已经升级给用户。', 'DISCUSSION_ALREADY_AT_USER', 409);
  const nextAuthority = discussion.decisionAuthority === 'lead' ? 'max' : 'user';
  const updated = store.updateDiscussion(discussion.id, { status: 'escalated', decisionAuthority: nextAuthority, escalationLevel: discussion.escalationLevel + 1, summary: text(input.reason, 8000) || discussion.summary });
  const nextOwner = authorityActor(store, updated);
  if (nextOwner.type === 'agent' && nextOwner.id) store.upsertDiscussionParticipant({ discussionId: discussion.id, employeeId: nextOwner.employee?.id || '', actorType: 'agent', actorId: nextOwner.id, role: 'decision_owner' });
  if (input.reason) store.createDiscussionMessage({ discussionId: discussion.id, actorType: actor.type, actorId: actor.id, employeeId: actor.type === 'agent' ? activeAgentEmployee(store, actor.id)?.id || '' : '', kind: 'status', body: text(input.reason, 20000), round: discussion.currentRound, idempotencyKey: `${eventKey}:message`, metadata: { escalation: nextAuthority } });
  store.appendCompanyEvent({ idempotencyKey: eventKey, type: 'company.discussion.escalated', aggregateType: 'discussion', aggregateId: discussion.id, actorType: actor.type, actorId: actor.id, payload: { from: discussion.decisionAuthority, to: nextAuthority, reason: text(input.reason, 1000) } });
  return discussionDetail(store, discussion.id);
}

export function resolveDiscussion(store, discussionId, input = {}, context = {}) {
  const discussion = store.getDiscussion(discussionId);
  if (!discussion) throw problem('讨论不存在。', 'DISCUSSION_NOT_FOUND', 404);
  const idempotencyKey = text(input.idempotencyKey, 180);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `discussion-resolved:${discussion.id}:${idempotencyKey}`;
  if (store.getCompanyEventByIdempotencyKey(eventKey)) return { ...discussionDetail(store, discussion.id), idempotentReplay: true };
  if (TERMINAL.has(discussion.status)) throw problem('讨论已经结束。', 'DISCUSSION_TERMINAL', 409);
  const actor = context.actor || actorFrom(input);
  const authority = authorityActor(store, discussion);
  if (actor.type !== 'user' && (authority.type !== 'agent' || authority.id !== actor.id)) throw problem('只有当前裁决人可以形成结论。', 'DISCUSSION_RESOLUTION_AUTHORITY_REQUIRED', 403);
  if (discussion.decisionAuthority === 'user' && actor.type !== 'user') throw problem('该讨论等待用户决策。', 'DISCUSSION_USER_DECISION_REQUIRED', 403);
  const resolution = text(input.resolution, 8000);
  if (!resolution) throw problem('结论不能为空。', 'DISCUSSION_RESOLUTION_REQUIRED');
  const resolvedAt = new Date().toISOString();
  store.createDiscussionMessage({ discussionId: discussion.id, actorType: actor.type, actorId: actor.id, employeeId: actor.type === 'agent' ? activeAgentEmployee(store, actor.id)?.id || '' : '', kind: 'decision', body: resolution, round: discussion.currentRound, idempotencyKey: `${eventKey}:message`, metadata: { authority: discussion.decisionAuthority } });
  store.updateDiscussion(discussion.id, { status: 'resolved', resolution, resolvedBy: actor, resolvedAt });
  store.appendCompanyEvent({ idempotencyKey: eventKey, type: 'company.discussion.resolved', aggregateType: 'discussion', aggregateId: discussion.id, actorType: actor.type, actorId: actor.id, payload: { authority: discussion.decisionAuthority, resolution } });
  return discussionDetail(store, discussion.id);
}

function sendError(res, error, fallback) {
  res.status(error.status || 500).json({ error: error.message || fallback, code: error.code || 'DISCUSSION_FAILED', details: error.details || {} });
}

export function mountDiscussionRoutes(app, { runtimeStore, readState }) {
  app.get('/api/company/discussions', (req, res) => {
    const discussions = runtimeStore.listDiscussions({ scope: text(req.query.scope, 20), scopeId: text(req.query.scopeId, 180), projectId: text(req.query.projectId, 180), status: text(req.query.status, 40), limit: req.query.limit });
    res.json({ discussions: discussions.map((item) => ({ ...item, messageCount: runtimeStore.listDiscussionMessages(item.id).length, participantCount: runtimeStore.listDiscussionParticipants(item.id).length })) });
  });
  app.get('/api/company/discussions/:id', (req, res) => {
    const detail = discussionDetail(runtimeStore, req.params.id);
    return detail ? res.json(detail) : res.status(404).json({ error: '讨论不存在。', code: 'DISCUSSION_NOT_FOUND' });
  });
  app.post('/api/company/discussions', async (req, res) => {
    try {
      const body = req.body || {};
      const actor = actorFromSourceProfile(await readState(), body.sourceProfile);
      res.status(201).json(createDiscussion(runtimeStore, body, { actor }));
    } catch (error) { sendError(res, error, '讨论创建失败。'); }
  });
  app.post('/api/company/discussions/:id/messages', async (req, res) => {
    try {
      const body = req.body || {};
      const actor = actorFromSourceProfile(await readState(), body.sourceProfile);
      res.status(201).json(postDiscussionMessage(runtimeStore, req.params.id, body, { actor }));
    } catch (error) { sendError(res, error, '发言失败。'); }
  });
  app.post('/api/company/discussions/:id/escalate', async (req, res) => {
    try {
      const body = req.body || {};
      const actor = actorFromSourceProfile(await readState(), body.sourceProfile);
      res.json(escalateDiscussion(runtimeStore, req.params.id, body, { actor }));
    } catch (error) { sendError(res, error, '讨论升级失败。'); }
  });
  app.post('/api/company/discussions/:id/resolve', async (req, res) => {
    try {
      const body = req.body || {};
      const actor = actorFromSourceProfile(await readState(), body.sourceProfile);
      res.json(resolveDiscussion(runtimeStore, req.params.id, body, { actor }));
    } catch (error) { sendError(res, error, '讨论结论保存失败。'); }
  });
}
