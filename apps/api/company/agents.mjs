import { actorFromSourceProfile } from './actors.mjs';

function problem(message, code, status = 400, details = {}) {
  return Object.assign(new Error(message), { code, status, details });
}

function text(value, max = 1000) {
  return String(value || '').trim().slice(0, max);
}

function ceoEmployee(store) {
  const role = store.getCompanyRole('ceo');
  return role?.employeeId ? store.getEmployee(role.employeeId) : null;
}

function assertCeo(store, actor) {
  if (actor?.type !== 'agent') throw problem('创建公司 Agent 必须由 Max 执行。', 'COMPANY_AGENT_CEO_REQUIRED', 403);
  const employee = ceoEmployee(store);
  if (!employee || employee.employmentStatus !== 'active' || employee.agentId !== actor.id) {
    throw problem('只有当前 CEO（Max）可以按项目需要创建 Agent。', 'COMPANY_AGENT_CEO_REQUIRED', 403);
  }
  return employee;
}

export async function createCompanyAgent({ store, createAgent, input = {}, actor = { type: 'user', id: 'default' } }) {
  const ceo = assertCeo(store, actor);
  const idempotencyKey = text(input.idempotencyKey, 180);
  if (!idempotencyKey) throw problem('idempotencyKey 不能为空。', 'IDEMPOTENCY_KEY_REQUIRED');
  const name = text(input.name, 80);
  const role = text(input.role, 120);
  if (!name) throw problem('Agent 名称不能为空。', 'AGENT_NAME_REQUIRED');
  if (!role) throw problem('Agent 职责不能为空。', 'AGENT_ROLE_REQUIRED');

  const projectId = text(input.projectId, 180);
  const project = projectId ? store.getCompanyProject(projectId) : null;
  if (projectId && !project) throw problem('关联项目不存在。', 'PROJECT_NOT_FOUND', 404);
  if (project && ['completed', 'failed', 'cancelled', 'archived'].includes(project.status)) {
    throw problem('已结束的项目不能新增执行 Agent。', 'PROJECT_TERMINAL', 409);
  }

  const requestId = `company-agent:${idempotencyKey}`;
  const created = await createAgent({
    ...input,
    requestId,
    name,
    role,
    scope: text(input.scope || input.description || role, 1200),
    soul: text(input.soul || `你是 ${name}，负责${role}。只提交可验证的交付结果。`, 12000),
    notes: text(input.notes, 4000),
  });
  const agent = created?.agent;
  if (!agent?.id) throw problem('Agent 创建没有返回有效身份。', 'COMPANY_AGENT_CREATE_FAILED', 500);
  const employee = store.getEmployeeByAgentId(agent.id);
  if (!employee) throw problem('Agent 已创建，但员工档案没有同步。', 'COMPANY_AGENT_EMPLOYEE_SYNC_FAILED', 500);

  let membership = null;
  if (project) {
    const eventKey = `company-agent-project:${project.id}:${agent.id}:${idempotencyKey}`;
    const previous = store.getCompanyEventByIdempotencyKey(eventKey);
    if (!previous) {
      membership = store.transaction((transaction) => {
        const row = transaction.upsertProjectMembership({ projectId: project.id, employeeId: employee.id, role: 'member', status: 'active', allocationPoints: 0 });
        transaction.appendCompanyEvent({
          idempotencyKey: eventKey,
          type: 'company.project.member_assigned',
          aggregateType: 'project',
          aggregateId: project.id,
          actorType: 'agent',
          actorId: ceo.agentId,
          payload: { employeeId: employee.id, agentId: agent.id, role: 'member', source: 'max_direct_agent_create' },
        });
        return row;
      });
    } else {
      membership = store.listProjectMemberships(project.id).find((row) => row.employeeId === employee.id) || null;
    }
  }
  return {
    agent,
    employee,
    membership,
    project: project ? store.getCompanyProject(project.id) : null,
    idempotentReplay: Boolean(created.idempotentReplay),
  };
}

export function mountCompanyAgentRoutes(app, { runtimeStore, readState, createAgent }) {
  app.post('/api/company/agents', async (req, res) => {
    try {
      const actor = actorFromSourceProfile(await readState(), req.body?.sourceProfile);
      const result = await createCompanyAgent({ store: runtimeStore, createAgent, input: req.body || {}, actor });
      res.status(result.idempotentReplay ? 200 : 201).json(result);
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '公司 Agent 创建失败。', code: error.code || 'COMPANY_AGENT_CREATE_FAILED', details: error.details || {} });
    }
  });
}
