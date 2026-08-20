import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('../web/src/company-center.tsx', import.meta.url), 'utf8');
const styles = await readFile(new URL('../web/src/styles.css', import.meta.url), 'utf8');
const worker = await readFile(new URL('./runtime/workers/pi-worker.mjs', import.meta.url), 'utf8');
const server = await readFile(new URL('./server.mjs', import.meta.url), 'utf8');
const mcp = await readFile(new URL('../../bin/hermes-workbench-mcp.mjs', import.meta.url), 'utf8');

test('project creation keeps the first release input intentionally small', () => {
  const fields = source.match(/function ProjectFields\([\s\S]*?(?=\nfunction ProjectActions)/)?.[0] || '';
  for (const label of ['项目名称', '任务内容', '期望结果', '项目负责人', '由 Max 分配']) assert.match(fields, new RegExp(label));
  for (const removed of ['规模与容量', '优先级', '截止时间', '关联目标', '里程碑', '交付物']) assert.doesNotMatch(fields, new RegExp(removed));
  const center = source.match(/function ProjectCenter\([\s\S]*?(?=\nfunction projectOwnershipLabel)/)?.[0] || '';
  assert.match(center, /\/api\/company\/projects\/start/);
  assert.match(center, /确认并启动/);
  assert.match(center, /createInFlightRef/);
  assert.doesNotMatch(center, />创建提案</);
});

test('project detail renders live agent work and evidence instead of governance panels', () => {
  const center = source.match(/function ProjectCenter\([\s\S]*?(?=\nfunction projectOwnershipLabel)/)?.[0] || '';
  assert.match(center, /<ProjectRuntime detail=\{detail\}/);
  assert.match(source, /function ProjectRuntime/);
  assert.match(source, /实时执行/);
  assert.match(source, /交付证据/);
  assert.match(source, /ProjectDetailWorkspace/);
  assert.match(source, /ProjectTaskInspector/);
  assert.match(source, /ProjectArtifactInspector/);
  assert.match(source, /\/api\/workflows\/\$\{encodeURIComponent\(workflowId\)\}\/tasks/);
  assert.match(source, /\/api\/rich-preview/);
  assert.match(source, /const canGuide = Boolean\(project\.threadId\) && \['running', 'waiting_input'\]\.includes\(currentTaskStatus\)/);
  assert.match(source, /任务已完成，工作会话仅供查看。/);
  const runtime = source.match(/function ProjectRuntime\([\s\S]*?(?=\nfunction ProjectFields)/)?.[0] || '';
  assert.match(runtime, /onOpenTask/);
  assert.match(runtime, /onOpenArtifact/);
  assert.match(runtime, /aria-label=\{`打开 \$\{employee/);
  assert.doesNotMatch(runtime, /onOpenAgent/);
  assert.match(source, /window\.setInterval/);
  assert.match(source, /launchOperation\?\.status === 'failed'/);
  assert.match(source, /retry-launch/);
  assert.doesNotMatch(center, /ProjectChanges|ProjectDiscussionPanel|项目团队|业务关联|负责人负载/);
  assert.match(styles, /\.project-runtime-row/);
  assert.match(styles, /\.project-detail-workspace/);
  assert.match(styles, /\.project-inspector/);
  assert.match(styles, /\.project-brief-view/);
});

test('project detail keeps a fixed workbench and uses an in-memory resizable inspector', () => {
  const center = source.match(/function ProjectCenter\([\s\S]*?(?=\nfunction projectOwnershipLabel)/)?.[0] || '';
  const workspace = source.match(/function ProjectDetailWorkspace\([\s\S]*?(?=\nfunction ProjectTaskInspector)/)?.[0] || '';
  assert.match(center, /size="workspace"/);
  assert.doesNotMatch(center, /size=\{inspector \? 'workspace' : 'wide'\}/);
  assert.match(center, /const \[inspectorClosing, setInspectorClosing\]/);
  assert.match(center, /window\.setTimeout\([\s\S]*?180/);
  assert.match(workspace, /project-workspace-splitter/);
  assert.match(workspace, /setPointerCapture/);
  assert.match(workspace, /onPointerMove/);
  assert.match(workspace, /ArrowLeft[\s\S]*?ArrowRight/);
  assert.match(workspace, /480/);
  assert.match(workspace, /432/);
  assert.match(workspace, /24/);
  assert.match(workspace, /--project-workspace-left-width/);
  assert.match(styles, /width: min\(1320px, calc\(100vw - 48px\)\)/);
  assert.match(styles, /height: min\(760px, calc\(100dvh - 56px\)\)/);
  assert.match(styles, /\.project-detail-panel \{ left: 50%/);
  assert.match(styles, /\.project-detail-workspace\.has-inspector \.project-detail-panel/);
  assert.match(styles, /@media \(max-width: 1080px\)[\s\S]*?\.project-detail-workspace\.has-inspector \.project-detail-panel \{ display: none;/);
  assert.doesNotMatch(styles, /\.project-detail-card,/);
});

test('agent project intake stays simple and confirmed projects do not ask for a second approval', () => {
  const schema = worker.match(/frakio_project_proposal_create: Type\.Object\(\{[\s\S]*?\n  \}\),/)?.[0] || '';
  for (const field of ['title', 'description', 'desiredOutcome', 'idempotencyKey']) assert.match(schema, new RegExp(field));
  for (const removed of ['leadEmployeeId', 'priority', 'size', 'dueAt', 'members', 'milestones', 'deliverables', 'goalLinks']) assert.doesNotMatch(schema, new RegExp(removed));
  assert.match(worker, /Leave the project lead unassigned/);
  assert.match(server, /不创建 Goal，不指定负责人，不启动执行/);
  assert.match(server, /这是用户已经确认的公司项目/);
  assert.match(server, /提交计划后系统会直接创建任务并启动/);
  assert.match(server, /不要重复调用 runtime_status、threads_list、projects_list、agents_list、thread_get 或 protocol_get/);
  assert.match(server, /已批准项目任务的项目 Brief、任务描述、依赖关系和交付目录已经注入/);
  assert.match(server, /hermes_workbench_collaboration_context_resolve/);
  assert.match(server, /根任务不要重复调用 hermes_workbench_collaboration_artifact_publish/);
  assert.match(server, /不要创建项目负责人初验、Max 审核、发布、归档或完成步骤/);
  assert.match(server, /'hermes_workbench_project_proposal_create'/);
  assert.match(mcp, /Create a minimal project card as the bound Iris or Max role/);
});

test('project launch retries reuse durable runtime identity and a valid planning directory', () => {
  const normalizeWorkspace = server.match(/const normalizedWorkspaces = sourceWorkspaces\.map\([\s\S]*?\n  \}\);/)?.[0] || '';
  const workingDirectory = server.match(/function runtimeWorkingDirectory\([\s\S]*?\n\}/)?.[0] || '';
  const launch = server.match(/async function prepareCompanyProjectLaunch\([\s\S]*?(?=\nasync function ensureCompanyOperationsThread)/)?.[0] || '';
  const publishPlan = server.match(/async function publishApprovedWorkPlan\([\s\S]*?(?=\nfunction selectCompanyProjectLeadAgent)/)?.[0] || '';
  const externalRun = server.match(/async function startExternalChannelRunRequest\([\s\S]*?(?=\nasync function startRuntimeRunRequest)/)?.[0] || '';
  assert.match(normalizeWorkspace, /companyProjectId: String\(workspace\.companyProjectId \|\| ''\)/);
  assert.match(normalizeWorkspace, /systemManaged: Boolean\(workspace\.systemManaged\)/);
  assert.match(workingDirectory, /const recordedDeliveryPath = String\(task\?\.metadata\?\.deliveryPath \|\| ''\)\.trim\(\)/);
  assert.match(workingDirectory, /if \(recordedDeliveryPath\) return path\.resolve\(recordedDeliveryPath\)/);
  assert.match(workingDirectory, /if \(task && delivery\?\.deliveryPath\) return delivery\.deliveryPath/);
  assert.match(workingDirectory, /return workspace\?\.rootPath \|\| projectRoot/);
  assert.match(launch, /item\.id === project\.workspaceId/);
  assert.match(launch, /workspaceIds: \[prepared\.workspace\.id\]/);
  assert.match(launch, /当前可分配 Agent/);
  assert.match(launch, /duplicateWorkspaceIds/);
  assert.match(launch, /latestOperation = runtimeStore\.getProjectLaunchOperationByProject/);
  assert.match(launch, /launchMessageSeen/);
  assert.match(server, /function reconcileCompanyProjectPlanningRuns/);
  assert.match(server, /listProjectLaunchOperations\(\{ status: 'running'/);
  assert.match(externalRun, /existingUserMessage/);
  assert.match(publishPlan, /if \(delivery\) await mkdir\(delivery\.deliveryPath, \{ recursive: true \}\)/);
  assert.match(publishPlan, /void dispatchFrakioWorkflow\(workflow\.id, \{ concurrency \}\)\.catch/);
  assert.doesNotMatch(publishPlan, /await dispatchFrakioWorkflow/);
  assert.match(server, /const requestedLeadAgentId = String\(draft\?\.projectLeadAgentId \|\| ''\)/);
  assert.match(server, /assignedAgentIds\.some\(\(agentId\) => agentId !== maxAgentId\)/);
  assert.match(server, /单一专业、单一交付项目默认只创建一个执行步骤/);
  assert.match(server, /不得为了显得流程完整而拆出评审、润色、保存文件等额外 Agent 任务/);
  assert.match(server, /function advanceCompanyProjectAfterLeadReview/);
  assert.match(server, /async function createCompanyProjectReworkTask/);
  assert.match(server, /projectRework: true/);
  assert.match(server, /这是项目负责人的初验 Task/);
  assert.match(server, /currentTaskId=\$\{task\.id\}/);
  assert.match(server, /Never substitute a rootTaskId/);
  assert.match(mcp, /projectLeadAgentId/);
  assert.match(mcp, /agents: \(directory\.agents \|\| \[\]\)\.map/);
  assert.doesNotMatch(mcp, /hermes_workbench_use_agents_list'\) return requestJson\('\/api\/agents'\)/);
});

test('external project status tool exposes lifecycle-v2 review actions', () => {
  const tool = mcp.match(/name: 'hermes_workbench_project_status_update',[\s\S]*?additionalProperties: false,/)?.[0] || '';
  for (const action of ['lead-review', 'max-review', 'revise', 'publish']) assert.match(tool, new RegExp(`'${action}'`));
  assert.match(tool, /review is retained only for legacy projects/);
});
