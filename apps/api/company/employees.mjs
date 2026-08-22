import { randomUUID } from 'node:crypto';
import { actorFromSourceProfile } from './actors.mjs';
import { companySnapshot } from './domain.mjs';
import { leadLoad } from './projects.mjs';

export const WORK_DIMENSIONS = ['analysis', 'creativity', 'execution', 'risk', 'collaboration', 'learning'];
const PRESENCE_OVERRIDES = new Set(['auto', 'paused', 'offline']);
const AGE_BANDS = new Set(['', '20s', '30s', '40s', '50s_plus']);
const GENDER_PRESENTATIONS = new Set(['', 'female', 'male', 'neutral']);
const HAIR_STYLES = new Set(['short', 'wave', 'crop', 'bob']);
const ACCESSORIES = new Set(['none', 'glasses', 'headset']);
const SKIN_TONES = new Set(['#f2c6a0', '#dca47c', '#b97850', '#75452f']);
const HAIR_COLORS = new Set(['#1f2937', '#5b3a29', '#9a5b35', '#d7b56d']);
const AVATAR_BACKGROUNDS = new Set(['#dce8e3', '#e8dfd5', '#dce3ed', '#eadde2', '#e5e3d5']);

function clampScore(value, fallback = 50) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(0, Math.min(100, Math.round(numeric))) : fallback;
}

function stableIndex(value, length, offset = 0) {
  const seed = Array.from(String(value || 'employee')).reduce((sum, character) => sum + character.charCodeAt(0), offset);
  return Math.abs(seed) % length;
}

export function defaultAvatarConfig(employee) {
  const skins = Array.from(SKIN_TONES);
  const hairs = Array.from(HAIR_COLORS);
  const backgrounds = Array.from(AVATAR_BACKGROUNDS);
  const styles = Array.from(HAIR_STYLES);
  const seed = employee.agentId || employee.sourceAgentId || employee.id;
  return {
    skinTone: skins[stableIndex(seed, skins.length)],
    hairColor: hairs[stableIndex(seed, hairs.length, 7)],
    hairStyle: styles[stableIndex(seed, styles.length, 13)],
    accessory: 'none',
    background: backgrounds[stableIndex(seed, backgrounds.length, 19)],
  };
}

function allowed(value, values, fallback) {
  return values.has(String(value || '')) ? String(value || '') : fallback;
}

export function normalizeEmployeeProfile(profile = {}, employee = {}) {
  const current = profile && typeof profile === 'object' ? profile : {};
  const identity = current.identity && typeof current.identity === 'object' ? current.identity : {};
  const avatar = { ...defaultAvatarConfig(employee), ...(current.avatarConfig && typeof current.avatarConfig === 'object' ? current.avatarConfig : {}) };
  const dimensions = current.workDimensions && typeof current.workDimensions === 'object' ? current.workDimensions : {};
  return {
    ...current,
    identity: {
      genderPresentation: allowed(identity.genderPresentation, GENDER_PRESENTATIONS, ''),
      ageBand: allowed(identity.ageBand, AGE_BANDS, ''),
      personality: String(identity.personality || '').trim().slice(0, 240),
    },
    workDimensions: Object.fromEntries(WORK_DIMENSIONS.map((key) => [key, clampScore(dimensions[key], 50)])),
    companyFamiliarity: clampScore(current.companyFamiliarity, 0),
    verifiedPerformance: clampScore(current.verifiedPerformance, 0),
    capacity: Math.max(20, clampScore(current.capacity, 100)),
    presenceOverride: allowed(current.presenceOverride, PRESENCE_OVERRIDES, 'auto'),
    avatarConfig: {
      skinTone: allowed(avatar.skinTone, SKIN_TONES, defaultAvatarConfig(employee).skinTone),
      hairColor: allowed(avatar.hairColor, HAIR_COLORS, defaultAvatarConfig(employee).hairColor),
      hairStyle: allowed(avatar.hairStyle, HAIR_STYLES, defaultAvatarConfig(employee).hairStyle),
      accessory: allowed(avatar.accessory, ACCESSORIES, 'none'),
      background: allowed(avatar.background, AVATAR_BACKGROUNDS, defaultAvatarConfig(employee).background),
    },
  };
}

function activeRuns(store, agentId) {
  if (!agentId) return [];
  return store.listRuns({ agentId, limit: 50 }).filter((run) => ['queued', 'starting', 'running', 'interrupting', 'waiting_approval'].includes(run.status));
}

export function employeeOperationalSnapshot(store, employee) {
  const profile = normalizeEmployeeProfile(employee.profile, employee);
  const runs = activeRuns(store, employee.agentId);
  const projectLoad = leadLoad(store, employee.id);
  let presence = 'available';
  if (employee.employmentStatus === 'archived') presence = 'archived';
  else if (profile.presenceOverride === 'paused') presence = 'paused';
  else if (profile.presenceOverride === 'offline') presence = 'offline';
  else if (!employee.agentId || !String(profile.model || '').trim()) presence = 'waiting_config';
  else if (runs.some((run) => run.phase === 'approval' || run.status === 'waiting_approval')) presence = 'waiting_approval';
  else if (runs.some((run) => run.status === 'interrupting')) presence = 'stopping';
  else if (runs.length) presence = 'working';
  return {
    ...employee,
    profile,
    presence,
    load: {
      capacity: profile.capacity,
      assigned: projectLoad.assigned,
      available: projectLoad.available,
      utilization: projectLoad.utilization,
      activeRuns: runs.length,
    },
  };
}

export function employeeCenterSnapshot(store) {
  const base = companySnapshot(store);
  const employees = base.employees.map((employee) => employeeOperationalSnapshot(store, employee));
  const byId = new Map(employees.map((employee) => [employee.id, employee]));
  return {
    ...base,
    employees,
    roles: base.roles.map((role) => ({ ...role, employee: role.employeeId ? byId.get(role.employeeId) || null : null })),
  };
}

function normalizePatch(current, input = {}) {
  const profile = normalizeEmployeeProfile(current.profile, current);
  const requested = input.profile && typeof input.profile === 'object' ? input.profile : {};
  const nextIdentity = requested.identity && typeof requested.identity === 'object'
    ? { ...profile.identity, ...requested.identity }
    : profile.identity;
  const nextDimensions = requested.workDimensions && typeof requested.workDimensions === 'object'
    ? { ...profile.workDimensions, ...requested.workDimensions }
    : profile.workDimensions;
  const nextAvatar = requested.avatarConfig && typeof requested.avatarConfig === 'object'
    ? { ...profile.avatarConfig, ...requested.avatarConfig }
    : profile.avatarConfig;
  return normalizeEmployeeProfile({
    ...profile,
    identity: nextIdentity,
    workDimensions: nextDimensions,
    avatarConfig: nextAvatar,
    capacity: requested.capacity === undefined ? profile.capacity : requested.capacity,
    presenceOverride: requested.presenceOverride === undefined ? profile.presenceOverride : requested.presenceOverride,
  }, current);
}

function text(value, max = 10000) {
  return String(value || '').trim().slice(0, max);
}

function experienceDetail(store, employeeId) {
  const employee = store.getEmployee(employeeId);
  if (!employee) return null;
  const experiences = store.listEmployeeExperiences(employee.id).map((experience) => ({
    ...experience,
    projectTitle: experience.projectId ? store.getCompanyProject(experience.projectId)?.title || '' : '',
    verifierName: experience.verifierEmployeeId ? store.getEmployee(experience.verifierEmployeeId)?.name || '' : '',
  }));
  return { employee: employeeOperationalSnapshot(store, employee), experiences };
}

async function requestActor(readState, req) {
  const sourceProfile = text(req.body?.sourceProfile || req.headers['x-frakio-source-profile'], 180);
  if (!sourceProfile) return { type: 'user', id: 'default' };
  return actorFromSourceProfile(await readState(), sourceProfile);
}

function roleEmployee(store, slug) {
  const role = store.getCompanyRole(slug);
  return role?.employeeId ? store.getEmployee(role.employeeId) : null;
}

function ceoEmployee(store) {
  return roleEmployee(store, 'ceo');
}

function assertExperienceActor(store, employee, actor, role) {
  if (actor.type !== 'agent') throw Object.assign(new Error('该操作必须由公司 Agent 完成。'), { status: 403, code: 'EMPLOYEE_EXPERIENCE_AGENT_REQUIRED' });
  const actorEmployee = store.getEmployeeByAgentId(actor.id);
  if (!actorEmployee || actorEmployee.employmentStatus !== 'active') throw Object.assign(new Error('只有在职 Agent 可以处理员工经历。'), { status: 403, code: 'EMPLOYEE_EXPERIENCE_AGENT_INACTIVE' });
  if (role === 'self' && actorEmployee.id !== employee.id) throw Object.assign(new Error('只能提交自己的项目经历。'), { status: 403, code: 'EMPLOYEE_EXPERIENCE_SELF_REQUIRED' });
  if (role && role !== 'self' && role !== 'project_lead') {
    const owner = roleEmployee(store, role);
    if (!owner || owner.id !== actorEmployee.id) throw Object.assign(new Error('当前 Agent 没有这个员工经历操作权限。'), { status: 403, code: 'EMPLOYEE_EXPERIENCE_ROLE_REQUIRED' });
  }
  return actorEmployee;
}

function experienceProblem(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function assertExperienceTaskOwnership(store, employee, project, taskId = '') {
  const projectTasks = typeof store.listProjectWorkTasks === 'function' ? store.listProjectWorkTasks(project.id) : [];
  if (!projectTasks.length) return null;
  const requestedTaskId = text(taskId, 180);
  const task = requestedTaskId
    ? store.getWorkTask(requestedTaskId)
    : projectTasks.find((item) => item.assigneeAgentId === employee.agentId && item.status === 'completed' && item.acceptanceState === 'accepted');
  if (!task || task.companyProjectId !== project.id) {
    throw experienceProblem('项目经历必须关联该项目中的真实任务。', 'EMPLOYEE_EXPERIENCE_PROJECT_TASK_REQUIRED', 403);
  }
  if (task.assigneeAgentId !== employee.agentId) {
    throw experienceProblem('只能把本人实际负责的任务写入项目经历。', 'EMPLOYEE_EXPERIENCE_TASK_ASSIGNEE_REQUIRED', 403);
  }
  if (task.status !== 'completed' || task.acceptanceState !== 'accepted') {
    throw experienceProblem('只有已完成并验收通过的任务可以写入项目经历。', 'EMPLOYEE_EXPERIENCE_TASK_ACCEPTED_REQUIRED', 409);
  }
  return task;
}

export function submitEmployeeExperience(store, input = {}, agentId = '') {
  const employee = store.getEmployee(input.employeeId);
  if (!employee) throw experienceProblem('员工不存在。', 'EMPLOYEE_NOT_FOUND', 404);
  const actor = { type: 'agent', id: String(agentId || '') };
  assertExperienceActor(store, employee, actor, 'self');
  const project = store.getCompanyProject(text(input.projectId, 180));
  if (!project) throw experienceProblem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
  const membership = store.listProjectMemberships(project.id, { statuses: ['active', 'proposed', 'paused'] }).find((item) => item.employeeId === employee.id);
  if (!membership && project.leadEmployeeId !== employee.id) throw experienceProblem('员工不是该项目成员。', 'EMPLOYEE_EXPERIENCE_PROJECT_MEMBER_REQUIRED', 403);
  const task = assertExperienceTaskOwnership(store, employee, project, input.taskId);
  const title = text(input.title, 180);
  const summary = text(input.summary, 8000);
  if (!title || !summary) throw experienceProblem('经历标题和总结不能为空。', 'EMPLOYEE_EXPERIENCE_CONTENT_REQUIRED');
  const evidence = Array.isArray(input.evidence) ? input.evidence.slice(0, 30).map((item) => ({ type: text(item?.type, 40), id: text(item?.id, 180), note: text(item?.note, 1000) })).filter((item) => item.id || item.note) : [];
  if (!evidence.length) throw experienceProblem('项目经历必须包含可追溯证据。', 'EMPLOYEE_EXPERIENCE_EVIDENCE_REQUIRED');
  const idempotencyKey = text(input.idempotencyKey, 180);
  if (!idempotencyKey) throw experienceProblem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `employee-experience-draft:${employee.id}:${idempotencyKey}`;
  const replay = store.getCompanyEventByIdempotencyKey(eventKey);
  if (replay) return { experience: store.getEmployeeExperience(replay.aggregateId), idempotentReplay: true };
  const ceo = ceoEmployee(store);
  const inheritsFinalReview = project.leadEmployeeId === employee.id
    && project.status === 'completed'
    && Boolean(project.maxReviewedAt)
    && Boolean(ceo?.id);
  const experience = store.transaction((transaction) => {
    const inheritedEvidence = inheritsFinalReview
      ? [{ type: 'project_final_review', id: project.id, note: `继承 Max 最终审核：${project.maxReviewedAt}` }]
      : [];
    const created = transaction.createEmployeeExperience({
      id: `experience_${randomUUID()}`,
      employeeId: employee.id,
      projectId: project.id,
      taskId: task?.id || text(input.taskId, 180),
      deliverableId: text(input.deliverableId, 180),
      status: inheritsFinalReview ? 'verified' : 'pending_verification',
      title,
      summary,
      claimedOutcome: text(input.claimedOutcome, 8000),
      evidence: [{ idempotencyKey }, ...evidence, ...inheritedEvidence],
      verifierEmployeeId: inheritsFinalReview ? ceo.id : '',
      verifierNote: inheritsFinalReview ? '负责人经历继承 Max 对项目真实交付和证据的最终审核。' : '',
      verifiedAt: inheritsFinalReview ? new Date().toISOString() : null,
    });
    transaction.appendCompanyEvent({ idempotencyKey: eventKey, type: 'company.employee.experience.submitted', aggregateType: 'employee_experience', aggregateId: created.id, actorType: 'agent', actorId: actor.id, payload: { employeeId: employee.id, projectId: project.id, status: created.status } });
    if (inheritsFinalReview) transaction.appendCompanyEvent({
      idempotencyKey: `${eventKey}:inherited-final-review`,
      type: 'company.employee.experience.verified',
      aggregateType: 'employee_experience',
      aggregateId: created.id,
      actorType: 'system',
      actorId: 'company_operations',
      payload: { employeeId: employee.id, projectId: project.id, verifierEmployeeId: ceo.id, verificationSource: 'project_max_review' },
    });
    return created;
  });
  return { experience, idempotentReplay: false };
}

export function verifyEmployeeExperience(store, input = {}, agentId = '') {
  const employee = store.getEmployee(input.employeeId);
  const experience = store.getEmployeeExperience(input.experienceId);
  if (!employee || !experience || experience.employeeId !== employee.id) throw experienceProblem('员工经历不存在。', 'EMPLOYEE_EXPERIENCE_NOT_FOUND', 404);
  const actor = { type: 'agent', id: String(agentId || '') };
  const verifier = assertExperienceActor(store, employee, actor, 'project_lead');
  const project = experience.projectId ? store.getCompanyProject(experience.projectId) : null;
  if (!project) throw experienceProblem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
  if (employee.id === project.leadEmployeeId) {
    const ceo = ceoEmployee(store);
    if (verifier.id === employee.id) throw experienceProblem('项目负责人不能验证自己的经历。', 'EMPLOYEE_EXPERIENCE_SELF_VERIFICATION_FORBIDDEN', 403);
    if (!ceo || verifier.id !== ceo.id || !project.maxReviewedAt) throw experienceProblem('负责人经历只能由 Max 根据项目终审证据验证。', 'EMPLOYEE_EXPERIENCE_MAX_REVIEW_REQUIRED', 403);
  } else if (project.leadEmployeeId !== verifier.id) {
    throw experienceProblem('只有项目负责人可以验证该经历。', 'EMPLOYEE_EXPERIENCE_PROJECT_LEAD_REQUIRED', 403);
  }
  if (!['pending_verification', 'disputed'].includes(experience.status)) throw experienceProblem('当前经历不在待验证状态。', 'EMPLOYEE_EXPERIENCE_STATUS_INVALID', 409);
  const decision = ['verify', 'reject', 'dispute'].includes(input.decision) ? input.decision : 'verify';
  if (decision === 'verify') assertExperienceTaskOwnership(store, employee, project, experience.taskId);
  const idempotencyKey = text(input.idempotencyKey, 180);
  if (!idempotencyKey) throw experienceProblem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `employee-experience-verify:${experience.id}:${idempotencyKey}`;
  if (store.getCompanyEventByIdempotencyKey(eventKey)) return { experience: store.getEmployeeExperience(experience.id), idempotentReplay: true };
  const updated = store.transaction((transaction) => {
    const nextStatus = decision === 'verify' ? 'verified' : decision === 'dispute' ? 'disputed' : 'rejected';
    const next = transaction.updateEmployeeExperience(experience.id, { status: nextStatus, verifierEmployeeId: verifier.id, verifierNote: text(input.note, 4000), verifiedAt: decision === 'verify' ? new Date().toISOString() : null });
    transaction.appendCompanyEvent({ idempotencyKey: eventKey, type: `company.employee.experience.${decision === 'verify' ? 'verified' : decision === 'dispute' ? 'disputed' : 'rejected'}`, aggregateType: 'employee_experience', aggregateId: experience.id, actorType: 'agent', actorId: actor.id, payload: { employeeId: employee.id, projectId: project.id, verifierEmployeeId: verifier.id } });
    return next;
  });
  return { experience: updated, idempotentReplay: false };
}

export function arbitrateEmployeeExperience(store, input = {}, agentId = '') {
  const employee = store.getEmployee(input.employeeId);
  const experience = store.getEmployeeExperience(input.experienceId);
  if (!employee || !experience || experience.employeeId !== employee.id) throw experienceProblem('员工经历不存在。', 'EMPLOYEE_EXPERIENCE_NOT_FOUND', 404);
  const actor = { type: 'agent', id: String(agentId || '') };
  const max = assertExperienceActor(store, employee, actor, 'ceo');
  if (experience.status !== 'disputed') throw experienceProblem('只有存在冲突的经历需要 Max 仲裁。', 'EMPLOYEE_EXPERIENCE_DISPUTE_REQUIRED', 409);
  const decision = input.decision === 'reject' ? 'rejected' : 'verified';
  const idempotencyKey = text(input.idempotencyKey, 180);
  if (!idempotencyKey) throw experienceProblem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `employee-experience-arbitrate:${experience.id}:${idempotencyKey}`;
  if (store.getCompanyEventByIdempotencyKey(eventKey)) return { experience: store.getEmployeeExperience(experience.id), idempotentReplay: true };
  const updated = store.transaction((transaction) => {
    const next = transaction.updateEmployeeExperience(experience.id, { status: decision, arbitrationNote: text(input.note, 4000), verifiedAt: decision === 'verified' ? new Date().toISOString() : null, verifierEmployeeId: max.id });
    transaction.appendCompanyEvent({ idempotencyKey: eventKey, type: `company.employee.experience.${decision === 'verified' ? 'arbitrated' : 'arbitration_rejected'}`, aggregateType: 'employee_experience', aggregateId: experience.id, actorType: 'agent', actorId: actor.id, payload: { employeeId: employee.id, decision } });
    return next;
  });
  return { experience: updated, idempotentReplay: false };
}

export function publishEmployeeExperience(store, memoryService, input = {}, agentId = '') {
  const employee = store.getEmployee(input.employeeId);
  const experience = store.getEmployeeExperience(input.experienceId);
  if (!employee || !experience || experience.employeeId !== employee.id) throw experienceProblem('员工经历不存在。', 'EMPLOYEE_EXPERIENCE_NOT_FOUND', 404);
  const actor = input.actor && typeof input.actor === 'object'
    ? input.actor
    : { type: 'agent', id: String(agentId || '') };
  if (experience.status === 'published') return { experience, employee: employeeOperationalSnapshot(store, employee), idempotentReplay: true };
  if (experience.status !== 'verified') throw experienceProblem('只有已验证经历才能发布到 CV。', 'EMPLOYEE_EXPERIENCE_NOT_VERIFIED', 409);
  const project = experience.projectId ? store.getCompanyProject(experience.projectId) : null;
  if (!project) throw experienceProblem('项目不存在。', 'PROJECT_NOT_FOUND', 404);
  assertExperienceTaskOwnership(store, employee, project, experience.taskId);
  let publisher = null;
  if (actor.type === 'system') {
    publisher = { id: String(actor.id || 'company_operations'), agentId: '' };
  } else {
    if (actor.type !== 'agent') throw experienceProblem('员工 CV 发布必须由项目负责人、Max 或公司运营完成。', 'EMPLOYEE_EXPERIENCE_PUBLISHER_REQUIRED', 403);
    const actorEmployee = store.getEmployeeByAgentId(actor.id);
    const ceo = ceoEmployee(store);
    const isLead = Boolean(project?.leadEmployeeId && actorEmployee?.id === project.leadEmployeeId);
    const isCeo = Boolean(ceo?.id && actorEmployee?.id === ceo.id);
    if (!actorEmployee || actorEmployee.employmentStatus !== 'active' || (!isLead && !isCeo)) {
      throw experienceProblem('只有项目负责人或 Max 可以发布员工 CV。', 'EMPLOYEE_EXPERIENCE_PUBLISHER_REQUIRED', 403);
    }
    publisher = actorEmployee;
  }
  const idempotencyKey = text(input.idempotencyKey, 180);
  if (!idempotencyKey) throw experienceProblem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `employee-experience-publish:${experience.id}:${idempotencyKey}`;
  if (store.getCompanyEventByIdempotencyKey(eventKey)) return { experience: store.getEmployeeExperience(experience.id), employee: employeeOperationalSnapshot(store, employee), idempotentReplay: true };
  const fact = `${employee.name} 在项目 ${project?.title || experience.projectId} 中完成「${experience.title}」：${experience.summary}`;
  const memory = memoryService.propose({ scope: 'agent', sourceAgentId: employee.agentId, agentId: employee.agentId, companyId: 'company_default', projectId: experience.projectId, fact, kind: 'agent_experience', origin: actor.type === 'system' ? 'company_operations' : 'agent', verifiedTask: true, confidence: 0.95, authority: 'project_verified', provenance: [{ source: 'employee_experience', experienceId: experience.id, projectId: experience.projectId, verifierEmployeeId: experience.verifierEmployeeId || publisher.id }] });
  const skillCandidate = store.putSkillCandidate({ sourceExperienceId: experience.id, sourceAgentId: employee.agentId, title: experience.title, summary: experience.summary, evidence: experience.evidence, status: 'candidate' });
  const now = new Date().toISOString();
  const updated = store.transaction((transaction) => {
    const current = transaction.getEmployee(employee.id);
    const cv = current.profile?.cv && typeof current.profile.cv === 'object' ? current.profile.cv : { version: 0, entries: [] };
    const entry = { id: experience.id, projectId: experience.projectId, title: experience.title, summary: experience.summary, outcome: experience.claimedOutcome, evidence: experience.evidence.filter((item) => !item.idempotencyKey), verifierEmployeeId: experience.verifierEmployeeId, publishedAt: now };
    const nextProfile = { ...current.profile, cv: { version: Number(cv.version || 0) + 1, entries: [entry, ...(Array.isArray(cv.entries) ? cv.entries.filter((item) => item.id !== experience.id) : [])].slice(0, 100) }, verifiedPerformance: Math.min(100, Number(current.profile.verifiedPerformance || 0) + 5), companyFamiliarity: Math.min(100, Number(current.profile.companyFamiliarity || 0) + 3) };
    const nextEmployee = transaction.updateEmployee(current.id, { profile: nextProfile, reason: 'cv_published' });
    const nextExperience = transaction.updateEmployeeExperience(experience.id, { status: 'published', memoryId: memory.id, cvVersion: nextProfile.cv.version, publishedAt: now, updatedAt: now });
    transaction.appendCompanyEvent({ idempotencyKey: eventKey, type: 'company.employee.cv.published', aggregateType: 'employee_experience', aggregateId: experience.id, actorType: actor.type, actorId: actor.id, payload: { employeeId: employee.id, projectId: experience.projectId, memoryId: memory.id, cvVersion: nextProfile.cv.version, publisherEmployeeId: publisher.id } });
    return { employee: nextEmployee, experience: nextExperience };
  });
  return { ...updated, employee: employeeOperationalSnapshot(store, updated.employee), skillCandidate, idempotentReplay: false };
}

export function retractEmployeeExperience(store, input = {}, agentId = '') {
  const employee = store.getEmployee(input.employeeId);
  const experience = store.getEmployeeExperience(input.experienceId);
  if (!employee || !experience || experience.employeeId !== employee.id) throw experienceProblem('员工经历不存在。', 'EMPLOYEE_EXPERIENCE_NOT_FOUND', 404);
  const actor = input.actor && typeof input.actor === 'object'
    ? input.actor
    : { type: 'agent', id: String(agentId || '') };
  if (actor.type === 'agent') {
    const actorEmployee = store.getEmployeeByAgentId(actor.id);
    const ceo = ceoEmployee(store);
    if (!actorEmployee || !ceo || actorEmployee.id !== ceo.id) {
      throw experienceProblem('只有用户或 Max 可以撤回已发布履历。', 'EMPLOYEE_EXPERIENCE_RETRACTOR_REQUIRED', 403);
    }
  } else if (!['user', 'system'].includes(actor.type)) {
    throw experienceProblem('只有用户或 Max 可以撤回已发布履历。', 'EMPLOYEE_EXPERIENCE_RETRACTOR_REQUIRED', 403);
  }
  if (experience.status !== 'published') throw experienceProblem('只有已发布履历可以撤回。', 'EMPLOYEE_EXPERIENCE_RETRACT_STATUS_INVALID', 409);
  const reason = text(input.reason, 2000);
  if (!reason) throw experienceProblem('撤回原因不能为空。', 'EMPLOYEE_EXPERIENCE_RETRACT_REASON_REQUIRED');
  const idempotencyKey = text(input.idempotencyKey, 180);
  if (!idempotencyKey) throw experienceProblem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const eventKey = `employee-experience-retract:${experience.id}:${idempotencyKey}`;
  if (store.getCompanyEventByIdempotencyKey(eventKey)) return { experience: store.getEmployeeExperience(experience.id), employee: employeeOperationalSnapshot(store, employee), idempotentReplay: true };
  const now = new Date().toISOString();
  const updated = store.transaction((transaction) => {
    const current = transaction.getEmployee(employee.id);
    const cv = current.profile?.cv && typeof current.profile.cv === 'object' ? current.profile.cv : { version: 0, entries: [] };
    const entries = Array.isArray(cv.entries) ? cv.entries : [];
    const contained = entries.some((item) => item.id === experience.id);
    const nextProfile = {
      ...current.profile,
      cv: { version: Number(cv.version || 0) + 1, entries: entries.filter((item) => item.id !== experience.id) },
      verifiedPerformance: Math.max(0, Number(current.profile?.verifiedPerformance || 0) - (contained ? 5 : 0)),
      companyFamiliarity: Math.max(0, Number(current.profile?.companyFamiliarity || 0) - (contained ? 3 : 0)),
    };
    const nextEmployee = transaction.updateEmployee(current.id, { profile: nextProfile, reason: 'cv_retracted' });
    const nextExperience = transaction.updateEmployeeExperience(experience.id, {
      status: 'rejected',
      verifierNote: [experience.verifierNote, `已撤回：${reason}`].filter(Boolean).join('\n'),
      verifiedAt: null,
      publishedAt: null,
      updatedAt: now,
    });
    if (experience.memoryId && transaction.getMemory(experience.memoryId)) transaction.updateMemory(experience.memoryId, { status: 'rejected', statusReason: 'cv_retracted' });
    transaction.appendCompanyEvent({
      idempotencyKey: eventKey,
      type: 'company.employee.cv.retracted',
      aggregateType: 'employee_experience',
      aggregateId: experience.id,
      actorType: actor.type,
      actorId: actor.id,
      payload: { employeeId: employee.id, projectId: experience.projectId, memoryId: experience.memoryId, reason, cvVersion: nextProfile.cv.version },
    });
    return { employee: nextEmployee, experience: nextExperience };
  });
  return { ...updated, employee: employeeOperationalSnapshot(store, updated.employee), idempotentReplay: false };
}

export function mountEmployeeCenterRoutes(app, { runtimeStore, readState, memoryService }) {
  app.get('/api/company/employees', (_req, res) => res.json(employeeCenterSnapshot(runtimeStore)));

  app.get('/api/company/employees/:id', (req, res) => {
    const employee = runtimeStore.getEmployee(req.params.id);
    if (!employee) return res.status(404).json({ error: '员工不存在。', code: 'EMPLOYEE_NOT_FOUND' });
    res.json({ employee: employeeOperationalSnapshot(runtimeStore, employee), revisions: runtimeStore.listEmployeeIdentityRevisions(employee.id) });
  });

  app.get('/api/company/employees/:id/revisions', (req, res) => {
    const employee = runtimeStore.getEmployee(req.params.id);
    if (!employee) return res.status(404).json({ error: '员工不存在。', code: 'EMPLOYEE_NOT_FOUND' });
    res.json({ revisions: runtimeStore.listEmployeeIdentityRevisions(employee.id, { limit: req.query.limit }) });
  });

  app.get('/api/company/employees/:id/experiences', (req, res) => {
    const detail = experienceDetail(runtimeStore, req.params.id);
    if (!detail) return res.status(404).json({ error: '员工不存在。', code: 'EMPLOYEE_NOT_FOUND' });
    res.json(detail);
  });

  app.post('/api/company/employees/:id/experiences/draft', async (req, res) => {
    try {
      const employee = runtimeStore.getEmployee(req.params.id);
      if (!employee) return res.status(404).json({ error: '员工不存在。', code: 'EMPLOYEE_NOT_FOUND' });
      const actor = await requestActor(readState, req);
      const result = submitEmployeeExperience(runtimeStore, { ...(req.body || {}), employeeId: employee.id }, actor.type === 'agent' ? actor.id : '');
      res.status(result.idempotentReplay ? 200 : 201).json(result);
    } catch (error) { res.status(error.status || 500).json({ error: error.message || '员工经历提交失败。', code: error.code || 'EMPLOYEE_EXPERIENCE_DRAFT_FAILED' }); }
  });

  app.post('/api/company/employees/:employeeId/experiences/:experienceId/verify', async (req, res) => {
    try {
      const employee = runtimeStore.getEmployee(req.params.employeeId);
      const experience = runtimeStore.getEmployeeExperience(req.params.experienceId);
      if (!employee || !experience || experience.employeeId !== employee.id) return res.status(404).json({ error: '员工经历不存在。', code: 'EMPLOYEE_EXPERIENCE_NOT_FOUND' });
      const actor = await requestActor(readState, req);
      const result = verifyEmployeeExperience(runtimeStore, { ...(req.body || {}), employeeId: employee.id, experienceId: experience.id }, actor.type === 'agent' ? actor.id : '');
      res.json(result);
    } catch (error) { res.status(error.status || 500).json({ error: error.message || '员工经历验证失败。', code: error.code || 'EMPLOYEE_EXPERIENCE_VERIFY_FAILED' }); }
  });

  app.post('/api/company/employees/:employeeId/experiences/:experienceId/arbitrate', async (req, res) => {
    try {
      const employee = runtimeStore.getEmployee(req.params.employeeId);
      const experience = runtimeStore.getEmployeeExperience(req.params.experienceId);
      if (!employee || !experience || experience.employeeId !== employee.id) return res.status(404).json({ error: '员工经历不存在。', code: 'EMPLOYEE_EXPERIENCE_NOT_FOUND' });
      const actor = await requestActor(readState, req);
      const max = assertExperienceActor(runtimeStore, employee, actor, 'ceo');
      if (experience.status !== 'disputed') return res.status(409).json({ error: '只有存在冲突的经历需要 Max 仲裁。', code: 'EMPLOYEE_EXPERIENCE_DISPUTE_REQUIRED' });
      const decision = req.body?.decision === 'reject' ? 'rejected' : 'verified';
      const eventKey = `employee-experience-arbitrate:${experience.id}:${text(req.body?.idempotencyKey, 180)}`;
      if (eventKey.endsWith(':')) return res.status(400).json({ error: 'idempotencyKey 不能为空。', code: 'IDEMPOTENCY_KEY_REQUIRED' });
      if (runtimeStore.getCompanyEventByIdempotencyKey(eventKey)) return res.json({ experience: runtimeStore.getEmployeeExperience(experience.id), idempotentReplay: true });
      const updated = runtimeStore.transaction((store) => {
        const next = store.updateEmployeeExperience(experience.id, { status: decision, arbitrationNote: text(req.body?.note, 4000), verifiedAt: decision === 'verified' ? new Date().toISOString() : null, verifierEmployeeId: max.id });
        store.appendCompanyEvent({ idempotencyKey: eventKey, type: `company.employee.experience.${decision === 'verified' ? 'arbitrated' : 'arbitration_rejected'}`, aggregateType: 'employee_experience', aggregateId: experience.id, actorType: actor.type, actorId: actor.id, payload: { employeeId: employee.id, decision } });
        return next;
      });
      res.json({ experience: updated, idempotentReplay: false });
    } catch (error) { res.status(error.status || 500).json({ error: error.message || '员工经历仲裁失败。', code: error.code || 'EMPLOYEE_EXPERIENCE_ARBITRATION_FAILED' }); }
  });

  app.post('/api/company/employees/:employeeId/experiences/:experienceId/publish', async (req, res) => {
    try {
      const employee = runtimeStore.getEmployee(req.params.employeeId);
      const experience = runtimeStore.getEmployeeExperience(req.params.experienceId);
      if (!employee || !experience || experience.employeeId !== employee.id) return res.status(404).json({ error: '员工经历不存在。', code: 'EMPLOYEE_EXPERIENCE_NOT_FOUND' });
      const actor = await requestActor(readState, req);
      const result = publishEmployeeExperience(runtimeStore, memoryService, { ...(req.body || {}), employeeId: employee.id, experienceId: experience.id, actor }, '');
      res.json(result);
    } catch (error) { res.status(error.status || 500).json({ error: error.message || '员工 CV 发布失败。', code: error.code || 'EMPLOYEE_EXPERIENCE_PUBLISH_FAILED' }); }
  });

  app.post('/api/company/employees/:employeeId/experiences/:experienceId/retract', async (req, res) => {
    try {
      const employee = runtimeStore.getEmployee(req.params.employeeId);
      const experience = runtimeStore.getEmployeeExperience(req.params.experienceId);
      if (!employee || !experience || experience.employeeId !== employee.id) return res.status(404).json({ error: '员工经历不存在。', code: 'EMPLOYEE_EXPERIENCE_NOT_FOUND' });
      const actor = await requestActor(readState, req);
      const result = retractEmployeeExperience(runtimeStore, { ...(req.body || {}), employeeId: employee.id, experienceId: experience.id, actor }, '');
      res.json(result);
    } catch (error) { res.status(error.status || 500).json({ error: error.message || '员工 CV 撤回失败。', code: error.code || 'EMPLOYEE_EXPERIENCE_RETRACT_FAILED' }); }
  });

  app.patch('/api/company/employees/:id', (req, res) => {
    const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
    if (!idempotencyKey) return res.status(400).json({ error: 'idempotencyKey 不能为空。', code: 'IDEMPOTENCY_KEY_REQUIRED' });
    const eventKey = `employee-profile:${req.params.id}:${idempotencyKey}`;
    if (runtimeStore.getCompanyEventByIdempotencyKey(eventKey)) {
      const replay = runtimeStore.getEmployee(req.params.id);
      return replay
        ? res.json({ employee: employeeOperationalSnapshot(runtimeStore, replay), idempotentReplay: true })
        : res.status(404).json({ error: '员工不存在。', code: 'EMPLOYEE_NOT_FOUND' });
    }
    try {
      const updated = runtimeStore.transaction((store) => {
        const current = store.getEmployee(req.params.id);
        if (!current) return null;
        const result = store.updateEmployee(current.id, {
          profile: normalizePatch(current, req.body),
          reason: String(req.body?.reason || 'profile_updated'),
        }, { expectedRevision: req.body?.expectedRevision });
        if (result?.conflict) return result;
        store.appendCompanyEvent({
          idempotencyKey: eventKey,
          type: 'company.employee.profile.updated',
          aggregateType: 'employee',
          aggregateId: current.id,
          actorType: 'user',
          actorId: 'default',
          payload: { revision: result.revision, reason: String(req.body?.reason || 'profile_updated') },
        });
        return result;
      });
      if (!updated) return res.status(404).json({ error: '员工不存在。', code: 'EMPLOYEE_NOT_FOUND' });
      if (updated.conflict) return res.status(409).json({ error: '员工资料已被其他操作更新。', code: 'REVISION_CONFLICT', current: employeeOperationalSnapshot(runtimeStore, updated.current) });
      res.json({ employee: employeeOperationalSnapshot(runtimeStore, updated), revisions: runtimeStore.listEmployeeIdentityRevisions(updated.id) });
    } catch (error) {
      res.status(500).json({ error: error.message || '员工资料保存失败。', code: 'EMPLOYEE_UPDATE_FAILED' });
    }
  });
}
