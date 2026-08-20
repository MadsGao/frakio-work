import { createHash, randomUUID } from 'node:crypto';
import { actorFromSourceProfile } from './actors.mjs';

const REQUEST_STATUSES = new Set(['pending_approval', 'approved', 'onboarding', 'hired', 'rejected', 'cancelled', 'failed']);
const CANDIDATE_STATUSES = new Set(['proposed', 'selected', 'rejected', 'hired']);
const FIRST_NAMES = ['Nova', 'Elena', 'Mira', 'Soren', 'Theo', 'Lena', 'Nora', 'Felix', 'Avery', 'Rowan', 'Celia', 'Dorian'];
const LAST_NAMES = ['Lin', 'Chen', 'Morgan', 'Park', 'Reed', 'Sato', 'Wang', 'Klein', 'Zhou', 'Blake', 'Xu', 'Stone'];
const PERSONALITIES = ['沉稳、重视证据与交付边界', '善于拆解问题，沟通直接', '节奏敏捷，习惯先验证再扩展', '关注用户体验，也能守住工程约束', '擅长跨角色协作，遇到风险会主动升级'];
const DIMENSIONS = ['analysis', 'creativity', 'execution', 'risk', 'collaboration', 'learning'];

function problem(message, code, status = 400, details = {}) {
  return Object.assign(new Error(message), { code, status, details });
}

function text(value, max = 1000) {
  return String(value || '').trim().slice(0, max);
}

function stableNumber(seed, offset = 0) {
  const digest = createHash('sha256').update(`${seed}:${offset}`).digest();
  return digest.readUInt32BE(0);
}

function stableCandidate(request, index) {
  const seed = `${request.id}:${index + 1}`;
  const first = FIRST_NAMES[stableNumber(seed, 1) % FIRST_NAMES.length];
  const last = LAST_NAMES[stableNumber(seed, 2) % LAST_NAMES.length];
  const dimensions = Object.fromEntries(DIMENSIONS.map((key, dimensionIndex) => [key, 48 + (stableNumber(seed, dimensionIndex + 10) % 39)]));
  const strongest = [...DIMENSIONS].sort((left, right) => dimensions[right] - dimensions[left]).slice(0, 2);
  return {
    id: `candidate_${createHash('sha256').update(seed).digest('hex').slice(0, 24)}`,
    requestId: request.id,
    seed,
    name: `${first} ${last} ${createHash('sha256').update(seed).digest('hex').slice(0, 3).toUpperCase()}`,
    role: request.role,
    status: 'proposed',
    profile: {
      identity: {
        genderPresentation: ['female', 'male', 'neutral'][stableNumber(seed, 3) % 3],
        ageBand: ['20s', '30s', '40s'][stableNumber(seed, 4) % 3],
        personality: PERSONALITIES[stableNumber(seed, 5) % PERSONALITIES.length],
      },
      workDimensions: dimensions,
      companyFamiliarity: 0,
      verifiedPerformance: 0,
      capacity: 100,
      presenceOverride: 'auto',
    },
    cv: {
      version: 1,
      authoredByRole: 'recruiting_lead',
      summary: `${request.role}候选员工。能力画像由公司流程根据岗位需求生成，入职后从真实交付中成长。`,
      strengths: strongest.map((key) => ({ dimension: key, score: dimensions[key] })),
      requirements: request.requirements,
      projectExperience: [],
      verifiedProjectExperience: [],
      companyFamiliarity: 0,
      verifiedPerformance: 0,
      evidenceNote: '新员工尚无 Frakio 公司项目经验，不生成虚构履历。',
    },
  };
}

function recruitingLead(store) {
  const role = store.getCompanyRole('recruiting_lead');
  return role?.employeeId ? store.getEmployee(role.employeeId) : null;
}

function assertRecruiter(store, actor) {
  if (actor.type !== 'agent') return;
  const employee = recruitingLead(store);
  if (employee?.employmentStatus === 'active' && employee.agentId === actor.id) return;
  const ceo = store.getCompanyRole('ceo');
  const ceoEmployee = ceo?.employeeId ? store.getEmployee(ceo.employeeId) : null;
  if ((!employee || employee.employmentStatus !== 'active') && ceoEmployee?.employmentStatus === 'active' && ceoEmployee.agentId === actor.id) return;
  throw problem('只有招聘负责人或 Max 可以发起招聘。', 'RECRUITMENT_ROLE_REQUIRED', 403);
}

function recruitmentSnapshot(store) {
  const requests = store.listRecruitmentRequests({ limit: 500 });
  return {
    company: store.getCompany(),
    requests: requests.map((request) => ({
      ...request,
      candidates: store.listRecruitmentCandidates(request.id),
      attempts: store.listOnboardingAttempts(request.id),
    })),
  };
}

function assertPolicy(store, request, input) {
  const company = store.getCompany();
  const policy = company?.policy?.recruitment || {};
  const activeEmployees = store.listEmployees({ includeArchived: false });
  if (policy.maxEmployees !== null && policy.maxEmployees !== undefined && Number.isFinite(Number(policy.maxEmployees)) && activeEmployees.length >= Number(policy.maxEmployees)) {
    throw problem('已达到公司员工上限。', 'RECRUITMENT_EMPLOYEE_LIMIT', 409);
  }
  const model = text(input.model, 240);
  if (model && Array.isArray(policy.allowedModelIds) && policy.allowedModelIds.length && !policy.allowedModelIds.includes(model)) {
    throw problem('该模型不在公司招聘策略允许范围内。', 'RECRUITMENT_MODEL_NOT_ALLOWED', 409);
  }
  if (request.projectId && policy.maxNewEmployeesPerProject !== null && policy.maxNewEmployeesPerProject !== undefined && Number.isFinite(Number(policy.maxNewEmployeesPerProject))) {
    const hired = store.listRecruitmentRequests({ projectId: request.projectId, limit: 500 }).filter((item) => item.status === 'hired').length;
    if (hired >= Number(policy.maxNewEmployeesPerProject)) throw problem('该项目已达到新员工招聘上限。', 'RECRUITMENT_PROJECT_EMPLOYEE_LIMIT', 409);
  }
}

async function onboard(store, createAgent, requestId, input = {}) {
  const request = store.getRecruitmentRequest(requestId);
  if (!request) throw problem('招聘申请不存在。', 'RECRUITMENT_NOT_FOUND', 404);
  if (request.status === 'hired') return { request, attempt: store.listOnboardingAttempts(request.id)[0] || null, idempotentReplay: true };
  const candidateId = text(input.candidateId || request.selectedCandidateId, 180);
  const candidate = store.getRecruitmentCandidate(candidateId);
  if (!candidate || candidate.requestId !== request.id || candidate.status === 'rejected') throw problem('候选人不可用于本次入职。', 'RECRUITMENT_CANDIDATE_INVALID', 409);
  assertPolicy(store, request, input);
  const idempotencyKey = `recruitment-onboarding:${request.id}:${candidate.id}`;
  const previous = store.getOnboardingAttemptByKey(idempotencyKey);
  if (previous?.status === 'completed') return { request: store.getRecruitmentRequest(request.id), candidate: store.getRecruitmentCandidate(candidate.id), attempt: previous, idempotentReplay: true };
  const startedAt = new Date().toISOString();
  let attempt = store.upsertOnboardingAttempt({
    ...(previous || {}), requestId: request.id, candidateId: candidate.id, idempotencyKey,
    status: 'running', attempts: Number(previous?.attempts || 0) + 1, error: '', startedAt,
    input: { model: text(input.model, 240), defaultRuntimeId: text(input.defaultRuntimeId, 40) || 'pi', defaultHarnessId: text(input.defaultHarnessId, 40) || 'native' },
  });
  store.updateRecruitmentRequest(request.id, { status: 'onboarding', selectedCandidateId: candidate.id, onboardingConfig: attempt.input, error: '', approvedAt: request.approvedAt || startedAt });
  store.upsertRecruitmentCandidate({ ...candidate, status: 'selected' });
  try {
    const created = await createAgent({
      requestId: idempotencyKey,
      name: candidate.name,
      role: request.role,
      model: attempt.input.model,
      soul: `你是 ${candidate.name}，担任${request.role}。你的履历只承认 Frakio 中可验证的项目结果。`,
      scope: request.description || request.role,
      notes: candidate.cv.evidenceNote,
      runtimePolicy: { defaultRuntimeId: attempt.input.defaultRuntimeId, allowedRuntimeIds: [attempt.input.defaultRuntimeId], defaultHarnessId: attempt.input.defaultHarnessId, permissionProfileId: 'default' },
    });
    const employee = store.getEmployeeByAgentId(created.agent.id);
    if (!employee) throw problem('Agent 已创建，但员工记录同步失败。', 'RECRUITMENT_EMPLOYEE_SYNC_FAILED', 500);
    const updatedEmployee = store.updateEmployee(employee.id, {
      profile: { ...employee.profile, ...candidate.profile, recruitmentRequestId: request.id, candidateId: candidate.id },
      reason: 'recruitment_onboarding',
    });
    let membership = null;
    if (request.projectId) {
      const project = store.getCompanyProject(request.projectId);
      if (!project) throw problem('招聘关联项目不存在。', 'RECRUITMENT_PROJECT_NOT_FOUND', 409);
      membership = store.upsertProjectMembership({ projectId: project.id, employeeId: updatedEmployee.id, role: 'member', status: 'active', allocationPoints: 0 });
    }
    const completedAt = new Date().toISOString();
    store.upsertRecruitmentCandidate({ ...candidate, status: 'hired' });
    const hiredRequest = store.updateRecruitmentRequest(request.id, { status: 'hired', selectedCandidateId: candidate.id, error: '', completedAt });
    attempt = store.upsertOnboardingAttempt({ ...attempt, status: 'completed', agentId: created.agent.id, employeeId: updatedEmployee.id, projectMembershipId: membership?.id || '', output: { agentId: created.agent.id, employeeId: updatedEmployee.id, projectMembershipId: membership?.id || '' }, error: '', completedAt });
    store.appendCompanyEvent({ idempotencyKey: `recruitment-hired:${request.id}:${candidate.id}`, type: 'company.recruitment.hired', aggregateType: 'recruitment', aggregateId: request.id, actorType: 'system', actorId: 'onboarding', payload: { candidateId: candidate.id, agentId: created.agent.id, employeeId: updatedEmployee.id, projectId: request.projectId } });
    return { request: hiredRequest, candidate: store.getRecruitmentCandidate(candidate.id), attempt, employee: updatedEmployee, agent: created.agent };
  } catch (error) {
    attempt = store.upsertOnboardingAttempt({ ...attempt, status: 'failed', error: error.message || String(error) });
    store.updateRecruitmentRequest(request.id, { status: 'failed', selectedCandidateId: candidate.id, error: error.message || String(error) });
    store.appendCompanyEvent({ idempotencyKey: `recruitment-failed:${request.id}:${candidate.id}:${attempt.attempts}`, type: 'company.recruitment.onboarding_failed', aggregateType: 'recruitment', aggregateId: request.id, actorType: 'system', actorId: 'onboarding', payload: { candidateId: candidate.id, attempt: attempt.attempts, error: error.message || String(error) } });
    throw error;
  }
}

export async function createRecruitmentRequest(store, createAgent, input = {}, actor = { type: 'user', id: 'default' }) {
  const idempotencyKey = text(input.idempotencyKey, 180);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const previous = store.getRecruitmentRequestByIdempotencyKey(idempotencyKey);
  if (previous) return { ...recruitmentSnapshot(store), request: previous, idempotentReplay: true };
  assertRecruiter(store, actor);
  const role = text(input.role, 120);
  if (!role) throw problem('招聘岗位不能为空。', 'RECRUITMENT_ROLE_REQUIRED');
  const projectId = text(input.projectId, 180);
  if (projectId && !store.getCompanyProject(projectId)) throw problem('招聘关联项目不存在。', 'RECRUITMENT_PROJECT_NOT_FOUND', 404);
  const automatic = store.getCompany()?.policy?.recruitment?.mode === 'automatic';
  const request = store.createRecruitmentRequest({
    id: `recruitment_${randomUUID()}`, idempotencyKey, projectId,
    title: text(input.title, 180) || `招募${role}`, role,
    description: text(input.description, 4000), headcount: 1,
    status: automatic ? 'approved' : 'pending_approval',
    requirements: Array.isArray(input.requirements) ? input.requirements.map((item) => text(item, 240)).filter(Boolean).slice(0, 20) : [],
    requestedBy: actor,
  });
  for (let index = 0; index < 3; index += 1) store.upsertRecruitmentCandidate(stableCandidate(request, index));
  store.appendCompanyEvent({ idempotencyKey: `recruitment-requested:${request.id}`, type: 'company.recruitment.requested', aggregateType: 'recruitment', aggregateId: request.id, actorType: actor.type, actorId: actor.id, payload: { role, projectId, mode: automatic ? 'automatic' : 'manual' } });
  if (!automatic) return { ...recruitmentSnapshot(store), request: store.getRecruitmentRequest(request.id) };
  const candidate = store.listRecruitmentCandidates(request.id)[0];
  const result = await onboard(store, createAgent, request.id, { candidateId: candidate.id, model: input.model, defaultRuntimeId: input.defaultRuntimeId, defaultHarnessId: input.defaultHarnessId });
  return { ...recruitmentSnapshot(store), ...result, automatic: true };
}

export function mountRecruitmentRoutes(app, { runtimeStore, createAgent, readState }) {
  app.get('/api/company/recruitment', (_req, res) => res.json(recruitmentSnapshot(runtimeStore)));

  app.post('/api/company/recruitment/requests', async (req, res) => {
    try {
      const actor = actorFromSourceProfile(await readState(), req.body?.sourceProfile);
      const result = await createRecruitmentRequest(runtimeStore, createAgent, req.body || {}, actor);
      res.status(201).json(result);
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '招聘申请创建失败。', code: error.code || 'RECRUITMENT_CREATE_FAILED', details: error.details || {} });
    }
  });

  app.post('/api/company/recruitment/requests/:id/approve', async (req, res) => {
    try {
      const request = runtimeStore.getRecruitmentRequest(req.params.id);
      if (!request) throw problem('招聘申请不存在。', 'RECRUITMENT_NOT_FOUND', 404);
      if (!['pending_approval', 'approved', 'failed'].includes(request.status)) throw problem('当前招聘状态不能批准。', 'RECRUITMENT_TRANSITION_INVALID', 409);
      const result = await onboard(runtimeStore, createAgent, request.id, req.body || {});
      res.json({ ...recruitmentSnapshot(runtimeStore), ...result });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '招聘审批失败。', code: error.code || 'RECRUITMENT_APPROVAL_FAILED', details: error.details || {} });
    }
  });

  app.post('/api/company/recruitment/requests/:id/retry', async (req, res) => {
    try {
      const request = runtimeStore.getRecruitmentRequest(req.params.id);
      if (!request) throw problem('招聘申请不存在。', 'RECRUITMENT_NOT_FOUND', 404);
      if (request.status !== 'failed') throw problem('只有失败的入职可以重试。', 'RECRUITMENT_RETRY_INVALID', 409);
      const result = await onboard(runtimeStore, createAgent, request.id, { ...request.onboardingConfig, ...(req.body || {}), candidateId: request.selectedCandidateId });
      res.json({ ...recruitmentSnapshot(runtimeStore), ...result });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '入职重试失败。', code: error.code || 'RECRUITMENT_RETRY_FAILED', details: error.details || {} });
    }
  });

  app.post('/api/company/recruitment/requests/:id/candidates/:candidateId/reject', (req, res) => {
    try {
      const request = runtimeStore.getRecruitmentRequest(req.params.id);
      const candidate = runtimeStore.getRecruitmentCandidate(req.params.candidateId);
      if (!request || !candidate || candidate.requestId !== request.id) throw problem('候选人不存在。', 'RECRUITMENT_CANDIDATE_NOT_FOUND', 404);
      if (!CANDIDATE_STATUSES.has(candidate.status) || candidate.status === 'hired') throw problem('当前候选人不能淘汰。', 'RECRUITMENT_CANDIDATE_TRANSITION_INVALID', 409);
      const updated = runtimeStore.upsertRecruitmentCandidate({ ...candidate, status: 'rejected' });
      if (runtimeStore.listRecruitmentCandidates(request.id).every((item) => item.status === 'rejected')) runtimeStore.updateRecruitmentRequest(request.id, { status: 'rejected' });
      runtimeStore.appendCompanyEvent({ idempotencyKey: `recruitment-candidate-rejected:${request.id}:${candidate.id}`, type: 'company.recruitment.candidate_rejected', aggregateType: 'recruitment', aggregateId: request.id, actorType: 'user', actorId: 'default', payload: { candidateId: candidate.id } });
      res.json({ ...recruitmentSnapshot(runtimeStore), candidate: updated });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '候选人淘汰失败。', code: error.code || 'RECRUITMENT_CANDIDATE_REJECT_FAILED' });
    }
  });
}

export { REQUEST_STATUSES };
