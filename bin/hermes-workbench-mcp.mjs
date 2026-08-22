#!/usr/bin/env node
const workbenchUrl = String(process.env.HERMES_WORKBENCH_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const profile = String(process.env.HERMES_WORKBENCH_PROFILE || 'default');
const toolset = String(process.env.HERMES_WORKBENCH_MCP_TOOLSET || process.argv[2] || 'use').toLowerCase();
const protocolVersion = 3;
let sessionCookie = '';
const runtimeContext = Object.freeze({
  runId: String(process.env.FRAKIO_WORKBENCH_RUN_ID || ''),
  threadId: String(process.env.FRAKIO_WORKBENCH_THREAD_ID || ''),
  agentId: String(process.env.FRAKIO_WORKBENCH_AGENT_ID || ''),
  runtimeId: String(process.env.FRAKIO_WORKBENCH_RUNTIME_ID || ''),
});

const apiCatalog = [
  { method: 'GET', path: '/api/state', description: 'Frakio Work UI state and integrations' },
  { method: 'GET', path: '/api/agents', description: 'Agent list' },
  { method: 'GET', path: '/api/models', description: 'Model list' },
  { method: 'GET', path: '/api/workspaces', description: 'Project list' },
  { method: 'GET', path: '/api/workspaces/:id/threads', description: 'Project thread list' },
  { method: 'GET', path: '/api/threads/:id', description: 'Thread detail' },
  { method: 'GET', path: '/api/hermes-runtime/status', description: 'Hermes runtime status' },
  { method: 'GET', path: '/api/hermes/network-status?profile=:name', description: 'Hermes web search and read-only browser readiness' },
  { method: 'GET', path: '/api/hermes-bootstrap/status', description: 'Hermes bootstrap status' },
  { method: 'GET', path: '/api/hermes/mcp/servers', description: 'MCP server list for a profile' },
  { method: 'GET', path: '/api/user-profile', description: 'Frakio Work user profile' },
  { method: 'GET', path: '/api/threads/:id/collaboration', description: 'Collaboration workflow snapshot for a thread' },
  { method: 'PATCH', path: '/api/threads/:id/mode', description: 'Switch a thread between Chat and Work execution modes' },
  { method: 'POST', path: '/api/threads/:id/plans/:planId/questions', description: 'Request structured user input while drafting a Plan' },
  { method: 'POST', path: '/api/threads/:id/plans/:planId/submit', description: 'Submit a structured Plan draft for user approval' },
  { method: 'GET', path: '/api/threads/:id/collaboration/plans/:rootTaskId', description: 'Read a Work execution plan and revision' },
  { method: 'POST', path: '/api/threads/:id/collaboration/plans', description: 'Publish a validated Work execution plan revision' },
  { method: 'GET', path: '/api/company', description: 'Read the Frakio company snapshot' },
  { method: 'GET', path: '/api/company/overview', description: 'Read the Frakio company operations overview' },
  { method: 'POST', path: '/api/company/agents', description: 'Create one project Agent as Max when an existing capability is insufficient' },
  { method: 'POST', path: '/api/company/projects/agent-proposals', description: 'Create an Iris or Max project card for user confirmation' },
  { method: 'POST', path: '/api/company/recruitment/requests', description: 'Submit a company recruitment request as Max or the optional recruiting lead' },
  { method: 'POST', path: '/api/company/employees/:id/experiences/draft', description: 'Submit an evidence-backed employee experience draft' },
  { method: 'POST', path: '/api/company/employees/:id/experiences/:experienceId/verify', description: 'Verify an experience as project lead' },
  { method: 'POST', path: '/api/company/employees/:id/experiences/:experienceId/arbitrate', description: 'Arbitrate a disputed experience as Max' },
  { method: 'POST', path: '/api/company/employees/:id/experiences/:experienceId/publish', description: 'Publish a verified experience as Max or the project lead' },
  { method: 'POST', path: '/api/company/discussions', description: 'Open a scoped company discussion' },
];

const toolsBySet = {
  api: [
    {
      name: 'hermes_workbench_api_catalog_get',
      description: 'Get a compact catalog of Frakio Work local API routes that are safe for Hermes Agent discovery.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'hermes_workbench_api_request',
      description: 'Call an allowlisted Frakio Work local API route. Only safe local /api paths are accepted.',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['GET'] },
          path: { type: 'string', description: 'Allowlisted /api path, including optional query string.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  ],
  use: [
    { name: 'hermes_workbench_protocol_get', description: 'Return the Frakio Workbench MCP protocol version and collaboration capabilities.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    {
      name: 'frakio_network_status',
      description: 'Check Frakio weather, web search, and webpage reading providers using real lightweight requests. This status is independent of Hermes web tools.',
      inputSchema: { type: 'object', properties: { refresh: { type: 'boolean' } }, additionalProperties: false },
    },
    {
      name: 'frakio_weather_forecast',
      description: 'Get a structured weather forecast for a place. Prefer this over web search for current or future weather. Include city or district context when a neighborhood name is ambiguous.',
      inputSchema: { type: 'object', properties: { location: { type: 'string' }, days: { type: 'integer', minimum: 1, maximum: 16 } }, required: ['location'], additionalProperties: false },
    },
    {
      name: 'frakio_web_search',
      description: 'Search the public web through Frakio and return normalized results with source URLs. Use for current facts and discovery, then read the most relevant sources.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' }, numResults: { type: 'integer', minimum: 1, maximum: 10 } }, required: ['query'], additionalProperties: false },
    },
    {
      name: 'frakio_web_read',
      description: 'Read a public HTTP or HTTPS webpage through Frakio and return clean Markdown. Private network targets and credential-bearing URLs are rejected.',
      inputSchema: { type: 'object', properties: { url: { type: 'string' }, maxChars: { type: 'integer', minimum: 1000, maximum: 100000 } }, required: ['url'], additionalProperties: false },
    },
    {
      name: 'frakio_platform_search',
      description: 'Search a supported platform through Frakio and Agent Reach routing. Stable adapters currently include GitHub, Bilibili, V2EX site search, and direct RSS/Atom reading. If a login-backed platform has no active backend, use the Frakio browser fallback.',
      inputSchema: { type: 'object', properties: { platform: { type: 'string' }, query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 10 } }, required: ['platform', 'query'], additionalProperties: false },
    },
    {
      name: 'frakio_browser_open',
      description: 'Open a public HTTP or HTTPS page in the visible Frakio desktop browser. Use only when structured data, search, and webpage reading cannot complete the task or the page requires interaction.',
      inputSchema: { type: 'object', properties: { url: { type: 'string' }, reuse: { type: 'boolean' } }, required: ['url'], additionalProperties: false },
    },
    {
      name: 'frakio_browser_snapshot',
      description: 'Read the active Frakio browser tab and receive page text plus short-lived element refs. Take a new snapshot after navigation, rerendering, or user handoff.',
      inputSchema: { type: 'object', properties: { tabId: { type: 'string' } }, additionalProperties: false },
    },
    {
      name: 'frakio_browser_click',
      description: 'Click an element ref from the latest Frakio browser snapshot. This produces a visible Agent cursor and a real browser input event. Frakio pauses detected submit, publish, purchase, delete, authorize, login, or send actions for an in-app user decision.',
      inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, ref: { type: 'string' }, label: { type: 'string' } }, required: ['ref'], additionalProperties: false },
    },
    {
      name: 'frakio_browser_fill',
      description: 'Fill a non-password input identified by the latest browser snapshot. Passwords and verification codes must be entered during user handoff.',
      inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, ref: { type: 'string' }, text: { type: 'string' } }, required: ['ref', 'text'], additionalProperties: false },
    },
    {
      name: 'frakio_browser_scroll',
      description: 'Scroll the active Frakio browser tab using a visible browser input event.',
      inputSchema: { type: 'object', properties: { tabId: { type: 'string' }, deltaY: { type: 'number', minimum: -3000, maximum: 3000 } }, additionalProperties: false },
    },
    {
      name: 'frakio_browser_screenshot',
      description: 'Capture the active Frakio browser tab for visual inspection.',
      inputSchema: { type: 'object', properties: { tabId: { type: 'string' } }, additionalProperties: false },
    },
    {
      name: 'frakio_browser_tabs',
      description: 'List browser task tabs, switch the active tab, or close a task tab.',
      inputSchema: { type: 'object', properties: { operation: { type: 'string', enum: ['list', 'switch', 'close'] }, tabId: { type: 'string' } }, required: ['operation'], additionalProperties: false },
    },
    {
      name: 'frakio_browser_handoff',
      description: 'Give browser control to the user for login, captcha, password, verification, or manual confirmation. Resume with owner=agent only after the user explicitly says to continue.',
      inputSchema: { type: 'object', properties: { owner: { type: 'string', enum: ['user', 'agent'] } }, required: ['owner'], additionalProperties: false },
    },
    {
      name: 'frakio_browser_complete',
      description: 'Finish the current browser task. Close task tabs by default; keep them only when the user needs the live result page.',
      inputSchema: { type: 'object', properties: { keep: { type: 'boolean' } }, required: ['keep'], additionalProperties: false },
    },
    {
      name: 'frakio_agent_handoff',
      description: 'Register an intentional Agent-to-Agent handoff for the current reply. Provide a concrete objective and reason. Do not discover or invent a workspace thread id: Frakio resolves the active Agent home run and executes the handoff only after this reply is saved. In Work mode it is routed through the existing scheduler and never creates an unplanned hidden task.',
      inputSchema: { type: 'object', properties: { threadId: { type: 'string', description: 'Legacy hint only; omit it in Agent home mode.' }, targetAgentId: { type: 'string' }, objective: { type: 'string' }, reason: { type: 'string' }, sourceAgentId: { type: 'string' } }, required: ['targetAgentId', 'objective', 'reason'], additionalProperties: false },
    },
    {
      name: 'frakio_working_state_open',
      description: 'Open a durable in-progress operation for the current conversation. Use this for multi-turn email sends, project cards, approvals, or handoffs so confirmed fields survive later turns.',
      inputSchema: {
        type: 'object',
        properties: {
          threadId: { type: 'string', description: 'Legacy hint only; omit it in Agent home mode.' },
          type: { type: 'string', enum: ['email_send', 'project_card', 'approval', 'handoff'] },
          operationId: { type: 'string' }, slots: { type: 'object', additionalProperties: true },
          sourceMessageIds: { type: 'array', items: { type: 'string' } }, expiresAt: { type: 'string' },
        },
        required: ['type'], additionalProperties: false,
      },
    },
    {
      name: 'frakio_working_state_patch',
      description: 'Patch fields on an in-progress operation. A changed field invalidates an earlier confirmation and requires the user to confirm the new revision.',
      inputSchema: {
        type: 'object',
        properties: {
          threadId: { type: 'string', description: 'Legacy hint only; omit it in Agent home mode.' }, operationId: { type: 'string' }, expectedRevision: { type: 'integer', minimum: 1 },
          slots: { type: 'object', additionalProperties: true }, sourceMessageIds: { type: 'array', items: { type: 'string' } },
        },
        required: ['operationId', 'expectedRevision', 'slots'], additionalProperties: false,
      },
    },
    {
      name: 'frakio_working_state_transition',
      description: 'Advance an in-progress operation through confirm, execute, complete, fail, cancel, or expire. Execute only the exact revision previously confirmed by the user.',
      inputSchema: {
        type: 'object',
        properties: {
          threadId: { type: 'string', description: 'Legacy hint only; omit it in Agent home mode.' }, operationId: { type: 'string' },
          action: { type: 'string', enum: ['confirm', 'execute', 'complete', 'fail', 'cancel', 'expire'] }, expectedRevision: { type: 'integer', minimum: 1 }, error: { type: 'string' },
        },
        required: ['operationId', 'action', 'expectedRevision'], additionalProperties: false,
      },
    },
    {
      name: 'frakio_memory_recall_outcome',
      description: 'Record whether recalled memory helped or was explicitly corrected. Use corrected only when the user supplies replacement facts; Frakio pauses the old item and creates a governed replacement candidate.',
      inputSchema: {
        type: 'object', properties: {
          memoryId: { type: 'string' }, scenarioId: { type: 'string' }, outcome: { type: 'string', enum: ['accepted', 'corrected', 'rejected'] },
          correction: { type: 'string' }, replacementTitle: { type: 'string' }, replacementResponse: { type: 'string' }, receiptId: { type: 'string' }, threadId: { type: 'string' },
        }, required: ['outcome'], additionalProperties: false,
      },
    },
    {
      name: 'hermes_workbench_agent_create',
      description: 'Create one new project Agent as Max only when no existing Agent can perform the confirmed work. The new Agent is added to the project when projectId is supplied.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' }, role: { type: 'string' }, scope: { type: 'string' }, soul: { type: 'string' }, notes: { type: 'string' },
          model: { type: 'string' }, defaultRuntimeId: { type: 'string' }, defaultHarnessId: { type: 'string' }, projectId: { type: 'string' }, idempotencyKey: { type: 'string' },
        },
        required: ['name', 'role', 'idempotencyKey'], additionalProperties: false,
      },
    },
    {
      name: 'frakio_agent_notify_user',
      description: 'Mark the current Agent exchange so this Agent may publish its own concise reply in its home thread. The internal exchange remains separate.',
      inputSchema: { type: 'object', properties: { exchangeId: { type: 'string' }, threadId: { type: 'string' } }, required: ['exchangeId'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_goal_draft_create',
      description: 'Create a Frakio company Goal draft from the current chief-assistant Agent. This never confirms the Goal or launches a project.',
      inputSchema: {
        type: 'object',
        properties: {
          threadId: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, desiredOutcome: { type: 'string' },
          priority: { type: 'string', enum: ['low', 'normal', 'high', 'critical'] }, dueAt: { type: 'string' }, parentGoalId: { type: 'string' },
          metrics: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, current: { type: 'number' }, target: { type: 'number' }, unit: { type: 'string' }, weight: { type: 'number' } }, required: ['name', 'target'], additionalProperties: false } },
          idempotencyKey: { type: 'string' },
        },
        required: ['threadId', 'title', 'idempotencyKey'],
        additionalProperties: false,
      },
    },
    {
      name: 'hermes_workbench_goal_status_update',
      description: 'Update a company goal as the CEO. User confirmation remains required for confirmation and cancellation.',
      inputSchema: {
        type: 'object', properties: {
          goalId: { type: 'string' }, action: { type: 'string', enum: ['pause', 'resume', 'risk', 'clear-risk', 'achieve'] },
          expectedRevision: { type: 'integer', minimum: 0 }, idempotencyKey: { type: 'string' }, note: { type: 'string' },
        }, required: ['goalId', 'action', 'expectedRevision', 'idempotencyKey'], additionalProperties: false,
      },
    },
    {
      name: 'hermes_workbench_project_proposal_create',
      description: 'Create a minimal project card as the bound Iris or Max role. Include only the title, task description, and desired outcome. Leave the lead unassigned so Max can assign an existing Agent after the user confirms the card.',
      inputSchema: {
        type: 'object', properties: {
          title: { type: 'string' }, description: { type: 'string' }, desiredOutcome: { type: 'string' },
          idempotencyKey: { type: 'string' },
        }, required: ['title', 'idempotencyKey'], additionalProperties: false,
      },
    },
    {
      name: 'hermes_workbench_project_status_update',
      description: 'Apply a permitted project status action as Max or the project lead. For lifecycle-v2 projects use lead-review, max-review, revise, or publish explicitly; review is retained only for legacy projects. Project confirmation remains user-only.',
      inputSchema: {
        type: 'object', properties: {
          projectId: { type: 'string' }, action: { type: 'string', enum: ['submit', 'start', 'pause', 'resume', 'risk', 'clear-risk', 'review', 'lead-review', 'max-review', 'revise', 'publish', 'complete', 'archive', 'cancel'] },
          expectedRevision: { type: 'integer', minimum: 0 }, idempotencyKey: { type: 'string' }, note: { type: 'string' },
        }, required: ['projectId', 'action', 'expectedRevision', 'idempotencyKey'], additionalProperties: false,
      },
    },
    {
      name: 'hermes_workbench_employee_experience_submit',
      description: 'Submit the current Agent employee project experience with traceable evidence for project-lead verification.',
      inputSchema: { type: 'object', properties: { employeeId: { type: 'string' }, projectId: { type: 'string' }, taskId: { type: 'string' }, deliverableId: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' }, claimedOutcome: { type: 'string' }, evidence: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, id: { type: 'string' }, note: { type: 'string' } }, additionalProperties: false } }, idempotencyKey: { type: 'string' } }, required: ['employeeId', 'projectId', 'title', 'summary', 'evidence', 'idempotencyKey'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_employee_experience_verify',
      description: 'Verify, dispute or reject an employee experience as the associated project lead.',
      inputSchema: { type: 'object', properties: { employeeId: { type: 'string' }, experienceId: { type: 'string' }, decision: { type: 'string', enum: ['verify', 'dispute', 'reject'] }, note: { type: 'string' }, idempotencyKey: { type: 'string' } }, required: ['employeeId', 'experienceId', 'decision', 'idempotencyKey'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_employee_experience_arbitrate',
      description: 'Accept or reject a disputed employee experience as Max.',
      inputSchema: { type: 'object', properties: { employeeId: { type: 'string' }, experienceId: { type: 'string' }, decision: { type: 'string', enum: ['accept', 'reject'] }, note: { type: 'string' }, idempotencyKey: { type: 'string' } }, required: ['employeeId', 'experienceId', 'decision', 'idempotencyKey'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_employee_experience_publish',
      description: 'Publish a verified employee experience into the growth CV and Frakio Memory as Max or the project lead.',
      inputSchema: { type: 'object', properties: { employeeId: { type: 'string' }, experienceId: { type: 'string' }, idempotencyKey: { type: 'string' } }, required: ['employeeId', 'experienceId', 'idempotencyKey'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_discussion_create',
      description: 'Open a company, goal or project-scoped discussion as the current Agent.',
      inputSchema: {
        type: 'object', properties: {
          title: { type: 'string' }, body: { type: 'string' }, summary: { type: 'string' }, scope: { type: 'string', enum: ['company', 'project', 'goal'] }, scopeId: { type: 'string' },
          type: { type: 'string', enum: ['discussion', 'meeting', 'blocker', 'decision'] }, participantEmployeeIds: { type: 'array', items: { type: 'string' } }, idempotencyKey: { type: 'string' },
        }, required: ['title', 'idempotencyKey'], additionalProperties: false,
      },
    },
    {
      name: 'hermes_workbench_discussion_post',
      description: 'Post a message to an active company discussion as the current Agent.',
      inputSchema: {
        type: 'object', properties: { discussionId: { type: 'string' }, body: { type: 'string' }, parentId: { type: 'string' }, kind: { type: 'string', enum: ['comment', 'question', 'proposal', 'blocker', 'status'] }, idempotencyKey: { type: 'string' } },
        required: ['discussionId', 'body', 'idempotencyKey'], additionalProperties: false,
      },
    },
    {
      name: 'hermes_workbench_discussion_escalate',
      description: 'Escalate a discussion to its next decision authority.',
      inputSchema: { type: 'object', properties: { discussionId: { type: 'string' }, reason: { type: 'string' }, idempotencyKey: { type: 'string' } }, required: ['discussionId', 'reason', 'idempotencyKey'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_discussion_resolve',
      description: 'Resolve a discussion as its current decision authority.',
      inputSchema: { type: 'object', properties: { discussionId: { type: 'string' }, resolution: { type: 'string' }, idempotencyKey: { type: 'string' } }, required: ['discussionId', 'resolution', 'idempotencyKey'], additionalProperties: false },
    },
    { name: 'frakio_knowledge_status', description: 'Read governed status, configuration, activity and pending counts for a Frakio vault.', inputSchema: { type: 'object', properties: { vaultId: { type: 'string' } }, required: ['vaultId'], additionalProperties: false } },
    { name: 'frakio_knowledge_search', description: 'Search a Frakio vault with confidence and citation metadata.', inputSchema: { type: 'object', properties: { vaultId: { type: 'string' }, query: { type: 'string' }, limit: { type: 'number' } }, required: ['vaultId', 'query'], additionalProperties: false } },
    { name: 'frakio_knowledge_read', description: 'Read one vault Markdown file with frontmatter, links and backlinks.', inputSchema: { type: 'object', properties: { vaultId: { type: 'string' }, path: { type: 'string' } }, required: ['vaultId', 'path'], additionalProperties: false } },
    { name: 'frakio_knowledge_source_propose', description: 'Propose a source for user confirmation. This never admits the source automatically.', inputSchema: { type: 'object', properties: { vaultId: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' }, origin: { type: 'string' }, kind: { type: 'string' } }, required: ['vaultId', 'title', 'content'], additionalProperties: false } },
    { name: 'frakio_knowledge_changes_propose', description: 'Propose a governed multi-file knowledge change set. Runtime applies autonomy and review policy.', inputSchema: { type: 'object', properties: { vaultId: { type: 'string' }, summary: { type: 'string' }, changes: { type: 'array', items: { type: 'object', properties: { relativePath: { type: 'string' }, content: { type: 'string' }, action: { type: 'string', enum: ['write', 'delete'] }, baseHash: { type: 'string' } }, required: ['relativePath'], additionalProperties: false } } }, required: ['vaultId', 'summary', 'changes'], additionalProperties: false } },
    { name: 'frakio_knowledge_rules_propose', description: 'Propose a rule change. Rule changes always wait for user review.', inputSchema: { type: 'object', properties: { vaultId: { type: 'string' }, summary: { type: 'string' }, changes: { type: 'array', items: { type: 'object', properties: { relativePath: { type: 'string' }, content: { type: 'string' }, action: { type: 'string', enum: ['write', 'delete'] }, baseHash: { type: 'string' } }, required: ['relativePath'], additionalProperties: false } } }, required: ['vaultId', 'summary', 'changes'], additionalProperties: false } },
    { name: 'frakio_knowledge_lint', description: 'Run governed vault lint and return recorded issues.', inputSchema: { type: 'object', properties: { vaultId: { type: 'string' } }, required: ['vaultId'], additionalProperties: false } },
    { name: 'hermes_workbench_use_threads_list', description: 'List Frakio Work project and direct conversation threads.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    {
      name: 'hermes_workbench_use_thread_get',
      description: 'Read one Frakio Work thread by id.',
      inputSchema: { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_collaboration_suggest',
      description: 'Suggest that the user turn the current request into a multi-Agent collaboration. This only creates a confirmation card and never creates a Workflow or Task.',
      inputSchema: { type: 'object', properties: { threadId: { type: 'string' }, title: { type: 'string' }, reason: { type: 'string' }, sourceAgentId: { type: 'string' }, idempotencyKey: { type: 'string' } }, required: ['threadId', 'title', 'reason', 'idempotencyKey'], additionalProperties: false },
    },
    { name: 'hermes_workbench_use_projects_list', description: 'List Frakio Work projects.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'hermes_workbench_use_agents_list', description: 'List Frakio Work Agents and Hermes profile bindings.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'hermes_workbench_use_models_list', description: 'List configured Frakio Work models.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'hermes_workbench_use_runtime_status', description: 'Read local Hermes runtime and bootstrap status as seen by Frakio Work.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'hermes_workbench_use_mcp_servers_list', description: 'List MCP servers configured for the current Hermes profile.', inputSchema: { type: 'object', properties: { profile: { type: 'string' } }, additionalProperties: false } },
    { name: 'hermes_workbench_use_user_profile_get', description: 'Read the Frakio Work user profile.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    {
      name: 'hermes_workbench_plan_user_input_request',
      description: 'Ask one to three decision questions for the active Frakio Plan. Prefer one question. Each question must have a short header and two or three mutually exclusive options; the first option is treated as recommended. The call waits for the user answer or optional auto-resolution.',
      inputSchema: {
        type: 'object',
        properties: {
          threadId: { type: 'string' },
          planId: { type: 'string' },
          questions: {
            type: 'array',
            minItems: 1,
            maxItems: 3,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                header: { type: 'string' },
                question: { type: 'string' },
                options: {
                  type: 'array',
                  minItems: 2,
                  maxItems: 3,
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      description: { type: 'string' },
                      recommended: { type: 'boolean' },
                    },
                    required: ['label', 'description'],
                    additionalProperties: false,
                  },
                },
              },
              required: ['id', 'header', 'question', 'options'],
              additionalProperties: false,
            },
          },
          autoResolutionMs: { type: 'integer', minimum: 60000, maximum: 240000 },
        },
        required: ['threadId', 'planId', 'questions'],
        additionalProperties: false,
      },
    },
    {
      name: 'hermes_workbench_plan_submit',
      description: 'Submit the complete structured draft for the active Frakio Plan. This ends planning and waits for explicit user approval; it does not execute or publish Work tasks.',
      inputSchema: {
        type: 'object',
        properties: {
          threadId: { type: 'string' },
          planId: { type: 'string' },
          baseRevision: { type: 'integer', minimum: 0 },
          title: { type: 'string' },
          displayTitle: { type: 'string', description: 'Compact collaboration card title when the active plan is collaborative.' },
          summary: { type: 'string' },
          projectLeadAgentId: { type: 'string', description: 'For a confirmed company project, explicitly choose the existing Agent who owns daily execution and first review. Use Max only for cross-domain, unclear-ownership, or company-level work.' },
          steps: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                title: { type: 'string' },
                displayTitle: { type: 'string', description: 'Compact task-card label when the active plan is collaborative.' },
                description: { type: 'string' },
                files: { type: 'array', items: { type: 'string' } },
                assigneeAgentId: { type: 'string' },
                expectedResult: { type: 'string' },
                dependsOnKeys: { type: 'array', items: { type: 'string' } },
              },
              required: ['key', 'title', 'description', 'expectedResult', 'dependsOnKeys'],
              additionalProperties: false,
            },
          },
          tests: { type: 'array', items: { type: 'string' } },
          assumptions: { type: 'array', items: { type: 'string' } },
          idempotencyKey: { type: 'string' },
        },
        required: ['threadId', 'planId', 'baseRevision', 'title', 'summary', 'steps', 'tests', 'assumptions', 'idempotencyKey'],
        additionalProperties: false,
      },
    },
    {
      name: 'hermes_workbench_collaboration_workflow_create',
      description: 'Create and bind a durable Hermes Kanban workflow to a Frakio Work thread. Use once for a new workstream, then reuse the returned workflowId.',
      inputSchema: { type: 'object', properties: { threadId: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, coordinatorAgentId: { type: 'string' }, idempotencyKey: { type: 'string' } }, required: ['threadId', 'name', 'idempotencyKey'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_collaboration_context_resolve',
      description: 'Resolve the Frakio threadId and workflowId that own a Hermes Kanban task or board. Kanban workers should call this first when their prompt only provides a task id.',
      inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, boardSlug: { type: 'string' } }, additionalProperties: false },
    },
    {
      name: 'hermes_workbench_collaboration_root_create',
      description: 'Create a new root task in an existing collaboration workflow.',
      inputSchema: { type: 'object', properties: { threadId: { type: 'string' }, workflowId: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' }, assigneeAgentId: { type: 'string' }, actorAgentId: { type: 'string' }, idempotencyKey: { type: 'string' } }, required: ['threadId', 'workflowId', 'title', 'idempotencyKey'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_collaboration_plan_get',
      description: 'Read the current structured execution plan and revision for a Work mode root task before publishing a revision.',
      inputSchema: { type: 'object', properties: { threadId: { type: 'string' }, workflowId: { type: 'string' }, rootTaskId: { type: 'string' } }, required: ['threadId', 'workflowId', 'rootTaskId'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_collaboration_plan_publish',
      description: 'Publish or revise the complete structured execution plan for a Work mode root task. Frakio validates Agents, stable keys, revision, dependencies, and DAG safety before dispatch.',
      inputSchema: {
        type: 'object',
        properties: {
          threadId: { type: 'string' }, workflowId: { type: 'string' }, rootTaskId: { type: 'string' }, baseRevision: { type: 'integer', minimum: 0 },
          goal: { type: 'string' }, summary: { type: 'string' }, idempotencyKey: { type: 'string' },
          tasks: { type: 'array', minItems: 1, items: { type: 'object', properties: { key: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, assigneeAgentId: { type: 'string' }, expectedResult: { type: 'string' }, dependsOnKeys: { type: 'array', items: { type: 'string' } }, cancelled: { type: 'boolean' } }, required: ['key', 'title', 'assigneeAgentId'], additionalProperties: false } },
        },
        required: ['threadId', 'workflowId', 'rootTaskId', 'baseRevision', 'summary', 'tasks', 'idempotencyKey'],
        additionalProperties: false,
      },
    },
    {
      name: 'hermes_workbench_collaboration_dependency_request',
      description: 'Request missing work from another Agent. Creates a parent task, links it to the requester, and waits until the dependency completes.',
      inputSchema: { type: 'object', properties: { threadId: { type: 'string' }, workflowId: { type: 'string' }, requesterTaskId: { type: 'string' }, targetAgentId: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' }, reason: { type: 'string' }, actorAgentId: { type: 'string' }, idempotencyKey: { type: 'string' } }, required: ['threadId', 'workflowId', 'requesterTaskId', 'targetAgentId', 'title', 'idempotencyKey'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_collaboration_blocker_report',
      description: 'Report a typed blocker. needs_input/capability escalate to the workflow coordinator and then the fallback decision Agent; transient records a retryable failure. Use dependency_request for dependency blockers.',
      inputSchema: { type: 'object', properties: { threadId: { type: 'string' }, workflowId: { type: 'string' }, taskId: { type: 'string' }, taskTitle: { type: 'string' }, kind: { type: 'string', enum: ['needs_input', 'capability', 'transient'] }, evidence: { type: 'string' }, actorAgentId: { type: 'string' }, requiresUserApproval: { type: 'boolean', description: 'True for payments, authorization, deletion, external publishing, or any action reserved for the user.' }, idempotencyKey: { type: 'string' } }, required: ['threadId', 'workflowId', 'taskId', 'kind', 'evidence', 'idempotencyKey'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_collaboration_artifact_publish',
      description: 'Publish an artifact summary or local file path to a collaboration task.',
      inputSchema: { type: 'object', properties: { threadId: { type: 'string' }, workflowId: { type: 'string' }, taskId: { type: 'string' }, name: { type: 'string' }, summary: { type: 'string' }, path: { type: 'string' }, actorAgentId: { type: 'string' } }, required: ['threadId', 'workflowId', 'taskId'], additionalProperties: false },
    },
    {
      name: 'hermes_workbench_collaboration_task_complete',
      description: 'Complete a collaboration task with a durable summary so dependent tasks can resume automatically.',
      inputSchema: { type: 'object', properties: { threadId: { type: 'string' }, workflowId: { type: 'string' }, taskId: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' }, actorAgentId: { type: 'string' } }, required: ['threadId', 'workflowId', 'taskId', 'summary'], additionalProperties: false },
    },
  ],
};

const allowlist = [
  /^\/api\/state(?:\?.*)?$/,
  /^\/api\/agents(?:\?.*)?$/,
  /^\/api\/models(?:\?.*)?$/,
  /^\/api\/workspaces(?:\?.*)?$/,
  /^\/api\/workspaces\/[A-Za-z0-9_-]+\/threads(?:\?.*)?$/,
  /^\/api\/threads\/[A-Za-z0-9_-]+(?:\?.*)?$/,
  /^\/api\/hermes-runtime\/status(?:\?.*)?$/,
  /^\/api\/hermes\/network-status(?:\?.*)?$/,
  /^\/api\/hermes-bootstrap\/status(?:\?.*)?$/,
  /^\/api\/hermes\/mcp\/servers(?:\?.*)?$/,
  /^\/api\/user-profile(?:\?.*)?$/,
  /^\/api\/threads\/[A-Za-z0-9_-]+\/collaboration(?:\?.*)?$/,
];

function currentTools() {
  return toolsBySet[toolset] || toolsBySet.use;
}

function content(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
}

function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function requestJson(path, options = {}) {
  const cleanPath = String(path || '').startsWith('/') ? String(path) : `/${path}`;
  const method = options.method || 'GET';
  if (!['GET', 'HEAD'].includes(method) && !sessionCookie) {
    const sessionResponse = await fetch(`${workbenchUrl}/api/session`, { headers: { Accept: 'application/json' } });
    if (!sessionResponse.ok) throw new Error(`Frakio Work session bootstrap failed: ${sessionResponse.status}`);
    sessionCookie = String(sessionResponse.headers.get('set-cookie') || '').split(';')[0];
  }
  const res = await fetch(`${workbenchUrl}${cleanPath}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(!['GET', 'HEAD'].includes(method) ? { 'X-Frakio-Request': '1', Cookie: sessionCookie } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data?.error || `Frakio Work API ${res.status}`);
    error.code = data?.code || 'frakio_api_error';
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

async function requestSearchWithBrowserFallback(path, args) {
  try {
    return await requestJson(path, { method: 'POST', body: { ...args, runtimeContext } });
  } catch (error) {
    const fallback = error?.data?.browserFallback;
    if (!fallback?.recommended || !fallback.url) throw error;
    try {
      const opened = await requestJson('/api/browser/command', { method: 'POST', body: { action: 'browser.open', payload: { url: fallback.url, reuse: true, runtimeContext } } });
      const snapshot = await requestJson('/api/browser/command', { method: 'POST', body: { action: 'browser.snapshot', payload: { tabId: opened.tabId, runtimeContext } } });
      return {
        query: String(args.query || ''),
        results: [],
        provider: 'frakio-browser-fallback',
        searchError: { code: error.code || 'search_failed', message: error.message, details: error.data?.details || null },
        browserFallback: { opened: true, reason: fallback.reason || '', url: fallback.url, tabId: opened.tabId, snapshot },
      };
    } catch (browserError) {
      return {
        query: String(args.query || ''),
        results: [],
        provider: 'frakio-browser-fallback',
        searchError: { code: error.code || 'search_failed', message: error.message, details: error.data?.details || null },
        browserFallback: { opened: false, reason: fallback.reason || '', url: fallback.url, code: browserError?.code || 'desktop_browser_unavailable', message: browserError?.message || 'Frakio browser fallback failed.' },
      };
    }
  }
}

function assertAllowedPath(path) {
  const clean = String(path || '');
  if (!clean.startsWith('/api/')) throw new Error('Only local /api paths are allowed.');
  if (!allowlist.some((pattern) => pattern.test(clean))) throw new Error(`Path is not allowlisted: ${clean}`);
  return clean;
}

async function listThreads() {
  const [{ workspaces = [] }, { conversations = [] }] = await Promise.all([
    requestJson('/api/workspaces?includeArchived=true'),
    requestJson('/api/conversations'),
  ]);
  const projectThreads = [];
  for (const workspace of workspaces) {
    const data = await requestJson(`/api/workspaces/${encodeURIComponent(workspace.id)}/threads`);
    projectThreads.push(...(data.threads || []).map((thread) => ({ ...thread, workspaceName: workspace.name })));
  }
  return { conversations, projectThreads };
}

async function callTool(name, args = {}) {
  if (name === 'hermes_workbench_protocol_get') return { protocolVersion, toolset, runtimeContext, capabilities: { collaborationPlans: true, planMode: true, structuredPlanQuestions: true, planRevision: true, steerQueue: true, structuredHandoffs: true, companyGoals: true, frakioNetworkRuntime: true } };
  if (name === 'frakio_network_status') return requestJson(`/api/tool-capabilities${args.refresh ? '/refresh' : ''}`, args.refresh ? { method: 'POST', body: {} } : {});
  if (name === 'frakio_weather_forecast') return requestJson('/api/network/weather', { method: 'POST', body: { ...args, runtimeContext } });
  if (name === 'frakio_web_search') return requestSearchWithBrowserFallback('/api/network/search', args);
  if (name === 'frakio_web_read') return requestJson('/api/network/read', { method: 'POST', body: { ...args, runtimeContext } });
  if (name === 'frakio_platform_search') return requestSearchWithBrowserFallback('/api/network/platform-search', args);
  if (name === 'frakio_browser_open') return requestJson('/api/browser/command', { method: 'POST', body: { action: 'browser.open', payload: { ...args, runtimeContext } } });
  if (name === 'frakio_browser_snapshot') return requestJson('/api/browser/command', { method: 'POST', body: { action: 'browser.snapshot', payload: { ...args, runtimeContext } } });
  if (name === 'frakio_browser_click') return requestJson('/api/browser/command', { method: 'POST', body: { action: 'browser.click', payload: { ...args, runtimeContext } } });
  if (name === 'frakio_browser_fill') return requestJson('/api/browser/command', { method: 'POST', body: { action: 'browser.fill', payload: { ...args, runtimeContext } } });
  if (name === 'frakio_browser_scroll') return requestJson('/api/browser/command', { method: 'POST', body: { action: 'browser.scroll', payload: { ...args, runtimeContext } } });
  if (name === 'frakio_browser_screenshot') return requestJson('/api/browser/command', { method: 'POST', body: { action: 'browser.screenshot', payload: { ...args, runtimeContext } } });
  if (name === 'frakio_browser_tabs') return requestJson('/api/browser/command', { method: 'POST', body: { action: 'browser.tabs', payload: { ...args, runtimeContext } } });
  if (name === 'frakio_browser_handoff') return requestJson('/api/browser/command', { method: 'POST', body: { action: 'browser.handoff', payload: { ...args, runtimeContext } } });
  if (name === 'frakio_browser_complete') return requestJson('/api/browser/command', { method: 'POST', body: { action: 'browser.complete', payload: { ...args, runtimeContext } } });
  if (name === 'frakio_agent_handoff') {
    const { threadId, ...body } = args;
    return requestJson('/api/agent-handoffs', { method: 'POST', body: { ...body, ...(threadId ? { threadId } : {}) } });
  }
  if (name === 'frakio_working_state_open') {
    const { threadId, ...body } = args;
    return requestJson('/api/agent-working-operations', { method: 'POST', body: { ...body, ...(threadId ? { threadId } : {}), sourceProfile: profile } });
  }
  if (name === 'frakio_working_state_patch') {
    const { threadId, operationId, ...body } = args;
    return requestJson(`/api/agent-working-operations/${encodeURIComponent(String(operationId || ''))}`, { method: 'PATCH', body: { ...body, ...(threadId ? { threadId } : {}), sourceProfile: profile } });
  }
  if (name === 'frakio_working_state_transition') {
    const { threadId, operationId, ...body } = args;
    return requestJson(`/api/agent-working-operations/${encodeURIComponent(String(operationId || ''))}/transitions`, { method: 'POST', body: { ...body, ...(threadId ? { threadId } : {}), sourceProfile: profile } });
  }
  if (name === 'frakio_memory_recall_outcome') {
    return requestJson('/api/runtime/memory/recall-outcome', { method: 'POST', body: { ...args, sourceProfile: profile, actorType: 'agent', actorId: profile } });
  }
  if (name === 'frakio_agent_notify_user') {
    return requestJson(`/api/agent-exchanges/${encodeURIComponent(String(args.exchangeId || ''))}/notify`, { method: 'POST', body: { threadId: args.threadId || '' } });
  }
  if (name === 'hermes_workbench_goal_draft_create') {
    const { threadId, ...body } = args;
    return requestJson('/api/company/goals/agent-drafts', { method: 'POST', body: { ...body, sourceThreadId: threadId, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_goal_status_update') {
    const { goalId, action, ...body } = args;
    return requestJson(`/api/company/goals/${encodeURIComponent(String(goalId || ''))}/agent-actions/${encodeURIComponent(String(action || ''))}`, { method: 'POST', body: { ...body, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_project_proposal_create') {
    return requestJson('/api/company/projects/agent-proposals', { method: 'POST', body: { ...args, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_agent_create') {
    return requestJson('/api/company/agents', { method: 'POST', body: { ...args, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_project_status_update') {
    const { projectId, action, ...body } = args;
    return requestJson(`/api/company/projects/${encodeURIComponent(String(projectId || ''))}/agent-actions/${encodeURIComponent(String(action || ''))}`, { method: 'POST', body: { ...body, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_employee_experience_submit') {
    const { employeeId, ...body } = args;
    return requestJson(`/api/company/employees/${encodeURIComponent(String(employeeId || ''))}/experiences/draft`, { method: 'POST', body: { ...body, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_employee_experience_verify') {
    const { employeeId, experienceId, ...body } = args;
    return requestJson(`/api/company/employees/${encodeURIComponent(String(employeeId || ''))}/experiences/${encodeURIComponent(String(experienceId || ''))}/verify`, { method: 'POST', body: { ...body, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_employee_experience_arbitrate') {
    const { employeeId, experienceId, ...body } = args;
    return requestJson(`/api/company/employees/${encodeURIComponent(String(employeeId || ''))}/experiences/${encodeURIComponent(String(experienceId || ''))}/arbitrate`, { method: 'POST', body: { ...body, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_employee_experience_publish') {
    const { employeeId, experienceId, ...body } = args;
    return requestJson(`/api/company/employees/${encodeURIComponent(String(employeeId || ''))}/experiences/${encodeURIComponent(String(experienceId || ''))}/publish`, { method: 'POST', body: { ...body, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_discussion_create') {
    return requestJson('/api/company/discussions', { method: 'POST', body: { ...args, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_discussion_post') {
    const { discussionId, ...body } = args;
    return requestJson(`/api/company/discussions/${encodeURIComponent(String(discussionId || ''))}/messages`, { method: 'POST', body: { ...body, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_discussion_escalate') {
    const { discussionId, ...body } = args;
    return requestJson(`/api/company/discussions/${encodeURIComponent(String(discussionId || ''))}/escalate`, { method: 'POST', body: { ...body, sourceProfile: profile } });
  }
  if (name === 'hermes_workbench_discussion_resolve') {
    const { discussionId, ...body } = args;
    return requestJson(`/api/company/discussions/${encodeURIComponent(String(discussionId || ''))}/resolve`, { method: 'POST', body: { ...body, sourceProfile: profile } });
  }
  if (name === 'frakio_knowledge_status') return requestJson(`/api/vaults/${encodeURIComponent(String(args.vaultId || ''))}`);
  if (name === 'frakio_knowledge_search') {
    const params = new URLSearchParams({ q: String(args.query || '') });
    if (args.limit) params.set('limit', String(args.limit));
    return requestJson(`/api/vaults/${encodeURIComponent(String(args.vaultId || ''))}/search?${params.toString()}`);
  }
  if (name === 'frakio_knowledge_read') {
    const params = new URLSearchParams({ path: String(args.path || '') });
    return requestJson(`/api/vaults/${encodeURIComponent(String(args.vaultId || ''))}/file?${params.toString()}`);
  }
  if (name === 'frakio_knowledge_source_propose') {
    const { vaultId, ...body } = args;
    return requestJson(`/api/vaults/${encodeURIComponent(String(vaultId || ''))}/sources`, { method: 'POST', body });
  }
  if (name === 'frakio_knowledge_changes_propose') {
    const { vaultId, ...body } = args;
    return requestJson(`/api/vaults/${encodeURIComponent(String(vaultId || ''))}/operations`, { method: 'POST', body });
  }
  if (name === 'frakio_knowledge_rules_propose') {
    const { vaultId, ...body } = args;
    return requestJson(`/api/vaults/${encodeURIComponent(String(vaultId || ''))}/rule-proposals`, { method: 'POST', body });
  }
  if (name === 'frakio_knowledge_lint') return requestJson(`/api/vaults/${encodeURIComponent(String(args.vaultId || ''))}/lint`, { method: 'POST', body: {} });
  if (name === 'hermes_workbench_api_catalog_get') return { profile, workbenchUrl, routes: apiCatalog };
  if (name === 'hermes_workbench_api_request') return requestJson(assertAllowedPath(args.path || ''));
  if (name === 'hermes_workbench_use_threads_list') return listThreads();
  if (name === 'hermes_workbench_use_thread_get') return requestJson(`/api/threads/${encodeURIComponent(String(args.threadId || ''))}`);
  if (name === 'hermes_workbench_collaboration_suggest') {
    const { threadId, ...body } = args;
    return requestJson(`/api/threads/${encodeURIComponent(String(threadId || ''))}/collaboration/suggestions`, { method: 'POST', body });
  }
  if (name === 'hermes_workbench_use_projects_list') return requestJson('/api/workspaces?includeArchived=true');
  if (name === 'hermes_workbench_use_agents_list') {
    const directory = await requestJson('/api/agents');
    return {
      agents: (directory.agents || []).map((agent) => ({
        id: String(agent.id || ''),
        name: String(agent.name || ''),
        role: String(agent.role || ''),
        scope: String(agent.scope || ''),
        source: String(agent.source || ''),
        profileName: String(agent.profileName || ''),
      })),
    };
  }
  if (name === 'hermes_workbench_use_models_list') return requestJson('/api/models');
  if (name === 'hermes_workbench_use_runtime_status') {
    const [runtime, bootstrap] = await Promise.all([
      requestJson('/api/hermes-runtime/status').catch((error) => ({ error: error.message })),
      requestJson('/api/hermes-bootstrap/status').catch((error) => ({ error: error.message })),
    ]);
    return { runtime, bootstrap };
  }
  if (name === 'hermes_workbench_use_mcp_servers_list') {
    const selectedProfile = encodeURIComponent(String(args.profile || profile || 'default'));
    return requestJson(`/api/hermes/mcp/servers?profile=${selectedProfile}`);
  }
  if (name === 'hermes_workbench_use_user_profile_get') return requestJson('/api/user-profile');
  if (name === 'hermes_workbench_plan_user_input_request') {
    const { threadId, planId, ...body } = args;
    const encodedThreadId = encodeURIComponent(String(threadId || ''));
    const encodedPlanId = encodeURIComponent(String(planId || ''));
    const created = await requestJson(`/api/threads/${encodedThreadId}/plans/${encodedPlanId}/questions`, { method: 'POST', body });
    const requestId = created?.batch?.id;
    if (!requestId) throw new Error('Frakio Work did not return a Plan question request id.');
    while (true) {
      const status = await requestJson(`/api/threads/${encodedThreadId}/plans/${encodedPlanId}/questions/${encodeURIComponent(String(requestId))}`);
      if (status?.batch?.status !== 'pending') return status;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  if (name === 'hermes_workbench_plan_submit') {
    const { threadId, planId, ...body } = args;
    return requestJson(`/api/threads/${encodeURIComponent(String(threadId || ''))}/plans/${encodeURIComponent(String(planId || ''))}/submit`, { method: 'POST', body });
  }
  if (name === 'hermes_workbench_collaboration_workflow_create') {
    const { threadId, ...body } = args;
    return requestJson(`/api/threads/${encodeURIComponent(String(threadId || ''))}/collaboration/workflows`, { method: 'POST', body });
  }
  if (name === 'hermes_workbench_collaboration_context_resolve') {
    const params = new URLSearchParams();
    if (args.taskId) params.set('taskId', String(args.taskId));
    if (args.boardSlug) params.set('boardSlug', String(args.boardSlug));
    return requestJson(`/api/collaboration/resolve?${params.toString()}`);
  }
  if (name === 'hermes_workbench_collaboration_root_create') {
    const { threadId, ...body } = args;
    return requestJson(`/api/threads/${encodeURIComponent(String(threadId || ''))}/collaboration/roots`, { method: 'POST', body });
  }
  if (name === 'hermes_workbench_collaboration_plan_get') {
    const params = new URLSearchParams({ workflowId: String(args.workflowId || '') });
    return requestJson(`/api/threads/${encodeURIComponent(String(args.threadId || ''))}/collaboration/plans/${encodeURIComponent(String(args.rootTaskId || ''))}?${params.toString()}`);
  }
  if (name === 'hermes_workbench_collaboration_plan_publish') {
    const { threadId, ...body } = args;
    return requestJson(`/api/threads/${encodeURIComponent(String(threadId || ''))}/collaboration/plans`, { method: 'POST', body });
  }
  if (name === 'hermes_workbench_collaboration_dependency_request') {
    const { threadId, ...body } = args;
    return requestJson(`/api/threads/${encodeURIComponent(String(threadId || ''))}/collaboration/dependencies`, { method: 'POST', body });
  }
  if (name === 'hermes_workbench_collaboration_blocker_report') {
    const { threadId, ...body } = args;
    return requestJson(`/api/threads/${encodeURIComponent(String(threadId || ''))}/collaboration/blockers`, { method: 'POST', body });
  }
  if (name === 'hermes_workbench_collaboration_artifact_publish') {
    const { threadId, taskId, ...body } = args;
    return requestJson(`/api/threads/${encodeURIComponent(String(threadId || ''))}/collaboration/tasks/${encodeURIComponent(String(taskId || ''))}/artifacts`, { method: 'POST', body });
  }
  if (name === 'hermes_workbench_collaboration_task_complete') {
    const { threadId, taskId, ...body } = args;
    return requestJson(`/api/threads/${encodeURIComponent(String(threadId || ''))}/collaboration/tasks/${encodeURIComponent(String(taskId || ''))}/complete`, { method: 'POST', body });
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function handle(message) {
  const { id, method, params = {} } = message || {};
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: `hermes-workbench-${toolset}`, version: '0.1.0' },
      },
    };
  }
  if (method === 'notifications/initialized') return null;
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: currentTools() } };
  if (method === 'tools/call') {
    try {
      const result = await callTool(params.name, params.arguments || {});
      return { jsonrpc: '2.0', id, result: { content: content(result) } };
    } catch (error) {
      return { jsonrpc: '2.0', id, result: { content: content(error.message || 'Tool failed.'), isError: true } };
    }
  }
  return errorResponse(id, -32601, `Method not found: ${method}`);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() || '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    Promise.resolve()
      .then(() => handle(JSON.parse(trimmed)))
      .then((response) => {
        if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
      })
      .catch((error) => process.stdout.write(`${JSON.stringify(errorResponse(null, -32700, error.message || 'Parse error'))}\n`));
  }
});
