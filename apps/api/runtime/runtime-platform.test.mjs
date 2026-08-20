import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createRuntimeStore } from './store.mjs';
import { createMemoryLedger } from '../memory/ledger.mjs';
import { createKnowledgeGateway } from '../knowledge/gateway.mjs';
import { createRuntimeRegistry, normalizeRuntimePolicy, runtimeForAgent } from './registry.mjs';
import { createPiBridge } from './pi-bridge.mjs';
import { createWorkScheduler } from './work-scheduler.mjs';
import { createWorktreeManager } from './worktree-manager.mjs';
import { createCodexAppServerBridge } from './codex-app-server.mjs';
import { createClaudeAgentSdkBridge } from './claude-agent-sdk.mjs';

const execFileAsync = promisify(execFile);
const runtimeTestDirectory = path.dirname(fileURLToPath(import.meta.url));
const developmentPiRoot = path.resolve(runtimeTestDirectory, '../../..');
const bundledPiAvailable = await access(path.join(developmentPiRoot, 'node_modules/@earendil-works/pi-coding-agent/package.json')).then(() => true).catch(() => false);
const developmentPiBinding = { runtimeId: 'pi', runtimeVersion: '0.83.0', runtimeBuildId: 'pi-development-test', runtimeDir: developmentPiRoot, adapterProtocolVersion: 1 };

test('runtime store keeps separate native sessions for one Agent across runtimes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-runtime-store-'));
  const store = createRuntimeStore(path.join(root, 'frakio.db'));
  const hermes = store.upsertSession({ runtimeId: 'hermes', threadId: 'thread-1', agentId: 'ares', workspaceId: 'workspace-1', nativeSessionId: 'hermes-native' });
  const pi = store.upsertSession({ runtimeId: 'pi', threadId: 'thread-1', agentId: 'ares', workspaceId: 'workspace-1', nativeSessionId: 'pi-native' });
  assert.notEqual(hermes.id, pi.id);
  assert.equal(store.listSessions({ threadId: 'thread-1' }).length, 2);
  const run = store.createRun({ sessionId: pi.id, runtimeId: 'pi', threadId: 'thread-1', agentId: 'ares', turnId: 'turn-1', status: 'running' });
  assert.equal(store.appendEvent({ runId: run.id, type: 'run.started', payload: {} }).cursor, 1);
  assert.equal(store.appendEvent({ runId: run.id, type: 'message.delta', payload: { delta: 'hi' } }).cursor, 2);
  assert.deepEqual(store.eventsAfter(run.id, 1).map((event) => event.type), ['message.delta']);
  store.close();
});

test('runtime store bounds oversized events and caps accumulated presentation content', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-runtime-limits-'));
  const store = createRuntimeStore(path.join(root, 'frakio.db'));
  const session = store.upsertSession({ runtimeId: 'pi', threadId: 'thread-limits', agentId: 'ares', workspaceId: 'workspace-limits' });
  const oversizedRun = store.createRun({ sessionId: session.id, runtimeId: 'pi', threadId: 'thread-limits', agentId: 'ares', turnId: 'turn-oversized', status: 'running' });
  const oversized = store.appendEvent({
    runId: oversizedRun.id,
    type: 'tool.completed',
    payload: { output: 'x'.repeat(400_000) },
  });
  assert.equal(oversized.payload.truncated, true);
  assert.ok(oversized.payload.originalBytes > 256 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(oversized.payload)) <= 256 * 1024);

  const presentationRun = store.createRun({ sessionId: session.id, runtimeId: 'pi', threadId: 'thread-limits', agentId: 'ares', turnId: 'turn-presentation', status: 'running' });
  for (let index = 0; index < 6; index += 1) {
    store.appendEvent({ runId: presentationRun.id, type: 'message.delta', payload: { delta: String(index).repeat(200_000) } });
  }
  const presentation = store.getRunPresentation(presentationRun.id);
  assert.ok(presentation.content.length < 1_000_200);
  assert.match(presentation.content, /输出已达到 Frakio 单次展示上限/);
  store.close();
});

test('Memory Ledger deduplicates candidates and only injects accepted valid facts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-memory-ledger-'));
  const store = createRuntimeStore(path.join(root, 'frakio.db'));
  const ledger = createMemoryLedger({ store });
  const first = ledger.propose({ scope: 'agent', subjectId: 'ares', fact: 'The user prefers concise status updates.', confidence: 0.6, provenance: [{ source: 'test' }] });
  const duplicate = ledger.propose({ scope: 'agent', subjectId: 'ares', fact: '  The user prefers concise status updates.  ', confidence: 0.8, provenance: [{ source: 'test-2' }] });
  assert.equal(first.id, duplicate.id);
  assert.equal(ledger.packet({ agentId: 'ares' }).length, 0);
  ledger.accept(first.id);
  assert.deepEqual(ledger.packet({ agentId: 'ares' }).map((entry) => entry.fact), ['The user prefers concise status updates.']);
  store.putMemory({ scope: 'workspace', subjectId: 'workspace-1', fact: 'Legacy project rule.', status: 'accepted' });
  assert.equal(store.migrateWorkspaceMemoryScopes([{ id: 'workspace-1', vaultId: 'vault-1' }]), 1);
  assert.deepEqual(store.listMemory({ scope: 'vault', subjectId: 'vault-1' }).map((entry) => entry.fact), ['Legacy project rule.']);
  store.close();
});

test('Knowledge Gateway writes run-owned drafts and publishes reviewed Markdown', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-knowledge-'));
  const store = createRuntimeStore(path.join(root, 'frakio.db'));
  const gateway = createKnowledgeGateway({ store });
  const workspace = { id: 'workspace-1' };
  const vault = { id: 'vault-1', path: path.join(root, 'vault'), kind: 'project', trustedRulePaths: ['FRAKIO.md'] };
  await gateway.initializeVault(vault);
  const draft = await gateway.draftWrite({ workspace, vault, runId: 'run-1', relativePath: 'research/result.md', content: '# Result\n\nVerified.' });
  assert.equal(draft.relativePath, '.frakio/drafts/run-1/research/result.md');
  const published = await gateway.publish({ workspace, vault, runId: 'run-1', draftPath: draft.relativePath });
  assert.equal(published.relativePath, '知识/research/result.md');
  assert.match(await readFile(path.join(vault.path, published.relativePath), 'utf8'), /Verified/);
  assert.equal(await readFile(path.join(vault.path, 'AGENTS.md'), 'utf8').catch(() => ''), '');
  await gateway.index(vault);
  assert.equal((await gateway.search(vault, 'Verified'))[0]?.relativePath, '知识/research/result.md');
  await assert.rejects(() => gateway.read(vault, '../outside.md'), /超出当前 Workspace Root/);
  store.close();
});

test('runtime policy keeps identity independent from runtime choice', () => {
  const policy = normalizeRuntimePolicy({ defaultRuntimeId: 'pi', allowedRuntimeIds: ['pi', 'hermes'], defaultModelByRuntime: { pi: 'legacy-model' } }, { hasHermesProfile: true });
  const agent = { id: 'ares', profileName: 'ares', runtimePolicy: policy };
  assert.equal('defaultModelByRuntime' in policy, false);
  assert.equal(runtimeForAgent(agent), 'pi');
  assert.equal(runtimeForAgent(agent, 'hermes'), 'hermes');
  assert.equal(runtimeForAgent(agent, 'codex'), 'pi');
});

test('runtime registry exposes stable cards before independent detection completes', async () => {
  let resolveHermes;
  const registry = createRuntimeRegistry({
    bindingStatus: async (runtimeId) => ({ activeBinding: runtimeId === 'pi' ? { runtimeVersion: '0.83.0', source: 'managed', availability: 'ready' } : null }),
    hermesStatus: () => new Promise((resolve) => { resolveHermes = resolve; }),
  });
  assert.deepEqual(registry.snapshot().map((runtime) => runtime.id), ['hermes', 'pi', 'codex', 'claude']);
  assert.equal(registry.snapshot().find((runtime) => runtime.id === 'pi').installation.status, 'checking');
  const pi = await registry.refresh('pi');
  assert.equal(pi.installation.status, 'ready');
  const hermes = registry.refresh('hermes');
  resolveHermes({ ready: true, version: '0.19.0' });
  assert.equal((await hermes).installation.status, 'ready');
});

test('Work scheduler promotes dependencies, enforces per-Agent concurrency, and recovers expired leases', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-work-scheduler-'));
  const store = createRuntimeStore(path.join(root, 'frakio.db'));
  const workflowId = 'workflow-1';
  const first = store.upsertWorkTask({
    workflowId,
    title: 'First',
    assigneeAgentId: 'ares',
    runtimeId: 'pi',
    dependencies: [],
    status: 'ready',
    idempotencyKey: 'first',
  });
  const second = store.upsertWorkTask({
    workflowId,
    title: 'Second',
    assigneeAgentId: 'ares',
    runtimeId: 'hermes',
    dependencies: [],
    status: 'ready',
    idempotencyKey: 'second',
  });
  const dependent = store.upsertWorkTask({
    workflowId,
    title: 'Dependent',
    assigneeAgentId: 'iris',
    runtimeId: 'hermes',
    dependencies: [first.id],
    status: 'waiting_dependency',
    idempotencyKey: 'dependent',
  });
  const scheduler = createWorkScheduler({ store, defaultConcurrency: 4, leaseMs: 30000 });
  assert.deepEqual(scheduler.runnable(workflowId).map((task) => task.id), [first.id]);
  assert.deepEqual(scheduler.runnable(workflowId, { occupiedAgentIds: ['ares'] }).map((task) => task.id), []);
  const claimed = scheduler.claim(first.id);
  assert.equal(claimed.status, 'running');
  assert.equal(claimed.attempt, 1);
  assert.equal(scheduler.runnable(workflowId).some((task) => task.id === second.id), false);
  const waiting = store.upsertWorkTask({ ...claimed, status: 'waiting_input', idempotencyKey: claimed.idempotencyKey });
  assert.equal(scheduler.runnable(workflowId).some((task) => task.id === second.id), false);
  store.upsertWorkTask({ ...waiting, status: 'completed', leaseExpiresAt: null, leaseToken: '', idempotencyKey: waiting.idempotencyKey });
  scheduler.reconcile(workflowId);
  assert.equal(store.getWorkTask(dependent.id).status, 'ready');
  const expired = scheduler.claim(second.id);
  store.upsertWorkTask({ ...expired, leaseExpiresAt: new Date(Date.now() - 1000).toISOString(), idempotencyKey: expired.idempotencyKey });
  assert.deepEqual(scheduler.reconcile(workflowId).recovered.map((task) => task.id), [second.id]);
  assert.equal(store.getWorkTask(second.id).status, 'ready');
  store.close();
});

test('Work task claims are lease-bound, dependency-safe, and reject cycles', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-work-claim-safety-'));
  const store = createRuntimeStore(path.join(root, 'frakio.db'));
  const parent = store.upsertWorkTask({ workflowId: 'workflow-safe', title: 'Parent', assigneeAgentId: 'ares', status: 'ready', idempotencyKey: 'parent' });
  const child = store.upsertWorkTask({ workflowId: 'workflow-safe', title: 'Child', assigneeAgentId: 'iris', dependencies: [parent.id], status: 'ready', idempotencyKey: 'child' });
  assert.equal(store.claimWorkTask(child.id), null);
  const claimed = store.claimWorkTask(parent.id);
  assert.ok(claimed?.leaseToken);
  assert.equal(store.claimWorkTask(parent.id), null);
  assert.equal(store.heartbeatWorkTask(parent.id, { leaseToken: 'wrong' }), null);
  assert.ok(store.heartbeatWorkTask(parent.id, { leaseToken: claimed.leaseToken }));
  store.upsertWorkTask({ ...claimed, status: 'completed', acceptanceState: 'accepted', leaseToken: '', leaseExpiresAt: null, idempotencyKey: claimed.idempotencyKey });
  assert.equal(store.claimWorkTask(child.id)?.status, 'running');
  assert.throws(() => store.upsertWorkTask({ ...child, id: child.id, dependencies: [child.id], idempotencyKey: child.idempotencyKey }), /循环/);
  store.close();
});

test('Work scheduler drains 50 Tasks without duplicate claims or active Agent lanes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-work-pressure-'));
  const store = createRuntimeStore(path.join(root, 'frakio.db'));
  const workflowId = 'workflow-pressure';
  for (let index = 0; index < 50; index += 1) {
    store.upsertWorkTask({ workflowId, title: `Task ${index + 1}`, assigneeAgentId: `agent-${index % 10}`, runtimeId: 'hermes', status: 'ready', idempotencyKey: `task-${index + 1}` });
  }
  const scheduler = createWorkScheduler({ store, defaultConcurrency: 16, leaseMs: 30000 });
  const claimedIds = new Set();
  while (claimedIds.size < 50) {
    const runnable = scheduler.runnable(workflowId, { concurrency: 16 });
    assert.ok(runnable.length > 0);
    assert.equal(new Set(runnable.map(task => task.assigneeAgentId)).size, runnable.length);
    for (const task of runnable) {
      const claimed = scheduler.claim(task.id);
      assert.ok(claimed);
      assert.equal(claimedIds.has(claimed.id), false);
      claimedIds.add(claimed.id);
      assert.equal(scheduler.claim(task.id), null);
      store.upsertWorkTask({ ...claimed, status: 'completed', acceptanceState: 'accepted', leaseToken: '', leaseExpiresAt: null, idempotencyKey: claimed.idempotencyKey });
    }
  }
  assert.equal(store.listWorkTasks(workflowId, ['completed']).length, 50);
  store.close();
});

test('collaboration domain records revisions, interventions, events, and task Run bindings', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-collaboration-domain-'));
  const store = createRuntimeStore(path.join(root, 'frakio.db'));
  const workflow = store.upsertCollaborationWorkflow({ id: 'workflow-domain', conversationId: 'thread-domain', coordinatorAgentId: 'max', status: 'pending_confirmation' });
  assert.equal(workflow.status, 'pending_confirmation');
  const first = store.upsertWorkTask({ id: 'task-domain-a', workflowId: workflow.id, title: 'A', status: 'ready', idempotencyKey: 'task-a' });
  const second = store.upsertWorkTask({ id: 'task-domain-b', workflowId: workflow.id, title: 'B', status: 'waiting_dependency', dependencies: [first.id], idempotencyKey: 'task-b' });
  store.putCollaborationDependency({ parentTaskId: first.id, childTaskId: second.id, createdByTaskId: second.id, reason: '资料依赖' });
  assert.equal(store.listCollaborationDependencies(second.id)[0].parentTaskId, first.id);
  const plan = store.putPlanRevision({ workflowId: workflow.id, revision: 1, content: { tasks: [first.id, second.id] }, status: 'pending_confirmation' });
  assert.equal(store.confirmPlanRevision(workflow.id, plan.revision, 'user').status, 'active');
  const intervention = store.putCollaborationIntervention({ workflowId: workflow.id, taskId: second.id, status: 'queued', message: '补充资料', idempotencyKey: 'guide-1' });
  assert.equal(store.putCollaborationIntervention({ workflowId: workflow.id, taskId: second.id, status: 'queued', message: '重复', idempotencyKey: 'guide-1' }).id, intervention.id);
  assert.deepEqual(store.listCollaborationInterventions({ workflowId: workflow.id, taskId: second.id, statuses: ['queued'] }).map((item) => item.id), [intervention.id]);
  assert.equal(store.updateCollaborationIntervention(intervention.id, 'delivered').status, 'delivered');
  store.bindTaskRun({ taskId: first.id, runId: 'run-domain', leaseToken: 'lease-domain' });
  const event = store.appendCollaborationEvent({ id: 'event-domain', type: 'task.started', workflowId: workflow.id, taskId: first.id, runId: 'run-domain' });
  assert.equal(store.appendCollaborationEvent({ id: 'event-domain', type: 'task.started', workflowId: workflow.id }).cursor, event.cursor);
  assert.deepEqual(store.collaborationEventsAfter(workflow.id, 0).map((item) => item.id), ['event-domain']);
  store.close();
});

test('code task worktrees are isolated from the main repository', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-worktree-'));
  const repository = path.join(root, 'repository');
  await mkdir(repository, { recursive: true });
  await execFileAsync('git', ['init'], { cwd: repository });
  await execFileAsync('git', ['config', 'user.email', 'frakio@example.invalid'], { cwd: repository });
  await execFileAsync('git', ['config', 'user.name', 'Frakio Test'], { cwd: repository });
  await writeFile(path.join(repository, 'README.md'), '# Main\n');
  await execFileAsync('git', ['add', 'README.md'], { cwd: repository });
  await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: repository });
  const manager = createWorktreeManager({ root: path.join(root, 'worktrees'), execFile: execFileAsync });
  const created = await manager.create({ repositoryPath: repository, workspaceId: 'workspace-1', taskId: 'task-1' });
  await writeFile(path.join(created.worktreePath, 'README.md'), '# Task\n');
  assert.equal(await readFile(path.join(repository, 'README.md'), 'utf8'), '# Main\n');
  assert.equal(created.branch, 'frakio/task-task-1');
});

test('Pi Worker runs an installed SDK in isolation and emits canonical stream events', { skip: !bundledPiAvailable }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-pi-worker-'));
  const requestBodies = [];
  const provider = http.createServer((request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404).end();
      return;
    }
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      requestBodies.push(JSON.parse(body));
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      response.write(`data: ${JSON.stringify({
        id: 'chatcmpl-frakio',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'frakio-test',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Pi Worker' }, finish_reason: null }],
      })}\n\n`);
      response.write(`data: ${JSON.stringify({
        id: 'chatcmpl-frakio',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'frakio-test',
        choices: [{ index: 0, delta: { content: ' ready' }, finish_reason: 'stop' }],
      })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await new Promise((resolve) => provider.once('listening', resolve));
  t.after(() => provider.close());

  const bridge = createPiBridge({ runtimeBinding: developmentPiBinding, toolHandler: async () => ({ ok: true }) });
  t.after(() => bridge.close());
  const events = [];
  const completed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Pi Worker did not finish.')), 20000);
    bridge.on('event', ({ runId, event }) => {
      if (runId !== 'run-pi-test') return;
      events.push(event);
      if (event.type === 'run.completed' || event.type === 'run.failed') {
        clearTimeout(timer);
        resolve(event);
      }
    });
  });
  const accepted = await bridge.startRun({
    runId: 'run-pi-test',
    sessionId: 'session-pi-test',
    threadId: 'thread-pi-test',
    agentId: 'ares',
    workspaceId: 'workspace-pi-test',
    cwd: root,
    agentDir: path.join(root, 'agent'),
    sessionRoot: path.join(root, 'sessions'),
    profileSnapshot: {
      id: 'ares',
      name: 'Ares',
      role: 'Research Agent',
      soul: 'Be precise.',
      scope: 'Complete the assigned task.',
      userProfile: '',
      revision: 'revision-test',
    },
    contextPacket: { memory: [], knowledge: [] },
    model: {
      providerId: 'test',
      providerName: 'Test Provider',
      modelId: 'frakio-test',
      modelName: 'Frakio Test',
      apiMode: 'openai_chat',
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
      apiKey: 'test-key',
      reasoning: true,
      compat: { thinkingFormat: 'openai', supportsReasoningEffort: true, thinkingLevelMap: { high: 'high' } },
      contextWindow: 32000,
      maxTokens: 2048,
    },
    thinkingLevel: 'off',
    permissionMode: 'off',
    prompt: 'Reply with the test phrase.',
  });
  assert.equal(accepted.nativeSessionId.length > 0, true);
  assert.equal(accepted.sessionFile.length > 0, true);
  const terminalEvent = await completed;
  assert.equal(terminalEvent.type, 'run.completed');
  assert.equal(terminalEvent.payload.output, 'Pi Worker ready');
  assert.equal(events.some((event) => event.type === 'message.delta'), true);
  assert.equal(requestBodies.some((body) => body.reasoning_effort === 'none'), false);
});

test('Pi Worker converts a provider model error into run.failed instead of an empty completion', { skip: !bundledPiAvailable }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-pi-worker-error-'));
  const provider = http.createServer((request, response) => {
    request.resume();
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'reasoning_effort is not supported' } }));
  });
  provider.listen(0, '127.0.0.1');
  await new Promise((resolve) => provider.once('listening', resolve));
  t.after(() => provider.close());

  const bridge = createPiBridge({ runtimeBinding: developmentPiBinding, toolHandler: async () => ({ ok: true }) });
  t.after(() => bridge.close());
  const events = [];
  const terminal = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Pi Worker error was not surfaced.')), 20000);
    bridge.on('event', ({ runId, event }) => {
      if (runId !== 'run-pi-error') return;
      events.push(event);
      if (event.type === 'run.failed' || event.type === 'run.completed') {
        clearTimeout(timer);
        resolve(event);
      }
    });
  });
  await bridge.startRun({
    runId: 'run-pi-error', sessionId: 'session-pi-error', threadId: 'thread-pi-error', agentId: 'ares', workspaceId: 'workspace-pi-error',
    cwd: root, agentDir: path.join(root, 'agent'), sessionRoot: path.join(root, 'sessions'),
    profileSnapshot: { id: 'ares', name: 'Ares', role: 'Research Agent', soul: 'Be precise.', scope: 'Complete the assigned task.', userProfile: '', revision: 'revision-test' },
    contextPacket: { memory: [], knowledge: [] },
    model: { providerId: 'test', providerName: 'Test Provider', modelId: 'frakio-test', modelName: 'Frakio Test', apiMode: 'chat_completions', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: 'test-key', reasoning: false, contextWindow: 32000, maxTokens: 2048 },
    thinkingLevel: 'off', permissionMode: 'off', prompt: 'Reply with the test phrase.',
  });
  const terminalEvent = await terminal;
  assert.equal(terminalEvent.type, 'run.failed');
  assert.equal(terminalEvent.payload.code, 'PI_MODEL_FAILED');
  assert.match(terminalEvent.payload.error, /reasoning_effort is not supported/);
  assert.equal(events.some((event) => event.type === 'run.completed'), false);
});

test('Pi Gemini Code Assist provider reads its OAuth credential through Frakio IPC and does not persist it', { skip: !bundledPiAvailable }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-pi-gemini-oauth-'));
  const requests = [];
  const provider = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ url: request.url, headers: request.headers, body: JSON.parse(body || '{}') });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'Gemini shared OAuth ready' }] }, finishReason: 'STOP' }] } }));
  });
  provider.listen(0, '127.0.0.1');
  await new Promise((resolve) => provider.once('listening', resolve));
  t.after(() => provider.close());
  const bridge = createPiBridge({
    runtimeBinding: developmentPiBinding,
    env: { FRAKIO_WORK_GEMINI_CODE_ASSIST_URL: `http://127.0.0.1:${provider.address().port}/v1internal` },
    toolHandler: async () => ({ ok: true }),
    credentialHandler: async (operation, providerId) => {
      assert.equal(providerId, 'frakio-gemini-code-assist');
      assert.equal(operation, 'read');
      return { type: 'oauth', access: 'gemini-frakio-token', refresh: 'refresh-token', expires: Date.now() + 3600000 };
    },
  });
  t.after(() => bridge.close());
  const terminal = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Pi Gemini OAuth Worker did not finish.')), 20000);
    bridge.on('event', ({ runId, event }) => {
      if (runId !== 'run-pi-gemini-oauth') return;
      if (event.type === 'run.completed' || event.type === 'run.failed') {
        clearTimeout(timer);
        resolve(event);
      }
    });
  });
  const agentDir = path.join(root, 'agent');
  await bridge.startRun({
    runId: 'run-pi-gemini-oauth', sessionId: 'session-pi-gemini-oauth', threadId: 'thread-pi-gemini-oauth', agentId: 'ares', workspaceId: 'workspace-pi-gemini-oauth',
    cwd: root, agentDir, sessionRoot: path.join(root, 'sessions'),
    profileSnapshot: { id: 'ares', name: 'Ares', role: 'Research Agent', soul: 'Be precise.', scope: 'Complete the assigned task.', userProfile: '', revision: 'revision-test' },
    contextPacket: { memory: [], knowledge: [] },
    model: { providerId: 'frakio-gemini-code-assist', providerName: 'Gemini Code Assist', modelId: 'gemini-test', modelName: 'Gemini Test', authMode: 'oauth', apiMode: 'chat_completions', geminiProjectId: 'project-test', reasoning: false, contextWindow: 32000, maxTokens: 2048 },
    thinkingLevel: 'off', permissionMode: 'off', prompt: 'Reply with the test phrase.',
  });
  const result = await terminal;
  assert.equal(result.type, 'run.completed');
  assert.equal(result.payload.output, 'Gemini shared OAuth ready');
  assert.equal(requests[0].headers.authorization, 'Bearer gemini-frakio-token');
  assert.equal(requests[0].body.project, 'project-test');
  await assert.rejects(() => readFile(path.join(agentDir, 'auth.json'), 'utf8'), /ENOENT/);
});

test('Codex channel uses app-server JSON-RPC and preserves the native thread id', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-codex-bridge-'));
  const bridge = createCodexAppServerBridge({
    runtimeHomeRoot: path.join(root, 'codex-home'),
    commandArgsFactory: () => [path.join(runtimeTestDirectory, 'fixtures', 'fake-codex-app-server.mjs')],
  });
  t.after(() => bridge.close());
  const events = [];
  const completed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Codex fake turn did not finish.')), 5000);
    bridge.on('event', ({ runId, event }) => {
      if (runId !== 'codex-run-test') return;
      events.push(event);
      if (event.type === 'run.completed') {
        clearTimeout(timer);
        resolve(event);
      }
    });
  });
  const accepted = await bridge.startRun({
    runId: 'codex-run-test',
    sessionId: 'codex-session-test',
    cwd: root,
    model: 'fake-codex-model',
    permissionMode: 'off',
    profileSnapshot: { name: 'Ares', role: 'Engineer', soul: 'Be precise.', scope: 'Finish the task.' },
    contextPacket: { memory: [], knowledge: [] },
    prompt: 'Reply with the test phrase.',
    runtimeBinding: { runtimeVersion: '1.0.0', runtimeBuildId: 'codex-test-build', executablePath: process.execPath },
    executionRealm: { revision: 'codex-test-realm' },
    launchSpec: { baseUrl: 'http://127.0.0.1:8787/frakio', token: 'realm-token', modelId: 'fake-codex-model' },
  });
  assert.equal(accepted.nativeSessionId, 'codex-thread-1');
  const terminal = await completed;
  assert.equal(terminal.payload.output, 'Codex ready');
  assert.equal(events.some((event) => event.type === 'message.delta'), true);
});

test('Claude channel uses an isolated Agent SDK realm and canonical stream events', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-claude-bridge-'));
  let capturedOptions;
  const queryFactory = ({ options }) => {
    capturedOptions = options;
    const generator = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'claude-session-1' };
      yield {
        type: 'stream_event',
        session_id: 'claude-session-1',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Claude ready' } },
      };
      yield {
        type: 'result',
        subtype: 'success',
        session_id: 'claude-session-1',
        is_error: false,
        result: 'Claude ready',
        duration_ms: 12,
        total_cost_usd: 0,
      };
    })();
    generator.interrupt = async () => {};
    generator.close = () => {};
    return generator;
  };
  const bridge = createClaudeAgentSdkBridge({
    runtimeHomeRoot: path.join(root, 'claude-home'),
    queryFactory,
  });
  t.after(() => bridge.close());
  const events = [];
  const completed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Claude fake run did not finish.')), 5000);
    bridge.on('event', ({ runId, event }) => {
      if (runId !== 'claude-run-test') return;
      events.push(event);
      if (event.type === 'run.completed') {
        clearTimeout(timer);
        resolve(event);
      }
    });
  });
  const accepted = await bridge.startRun({
    runId: 'claude-run-test',
    sessionId: 'claude-frakio-session',
    cwd: root,
    permissionMode: 'off',
    profileSnapshot: { name: 'Ares', role: 'Engineer', soul: 'Be precise.', scope: 'Finish the task.' },
    contextPacket: { memory: [], knowledge: [] },
    prompt: 'Reply with the test phrase.',
    model: 'claude-test',
    runtimeBinding: { runtimeVersion: '2.1.0', runtimeBuildId: 'claude-test-build', executablePath: process.execPath },
    executionRealm: { revision: 'claude-test-realm' },
    launchSpec: { baseUrl: 'http://127.0.0.1:8787/frakio', token: 'realm-token', modelId: 'claude-test' },
  });
  assert.equal(accepted.nativeSessionId, 'claude-session-1');
  const terminal = await completed;
  assert.equal(terminal.payload.output, 'Claude ready');
  assert.equal(events.some((event) => event.type === 'message.delta'), true);
  assert.deepEqual(capturedOptions.settingSources, []);
  assert.equal(capturedOptions.env.CLAUDE_CONFIG_DIR, path.join(root, 'claude-home', 'claude-test-realm'));
  assert.equal(capturedOptions.env.ANTHROPIC_AUTH_TOKEN, 'realm-token');
});

test('Claude channel preserves the Provider failure returned by the SDK', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-claude-failure-'));
  const queryFactory = () => {
    const generator = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'claude-session-failed' };
      yield { type: 'result', subtype: 'error_during_execution', session_id: 'claude-session-failed', is_error: true, result: 'Provider rejected the request.' };
    })();
    generator.interrupt = async () => {};
    generator.close = () => {};
    return generator;
  };
  const bridge = createClaudeAgentSdkBridge({ runtimeHomeRoot: path.join(root, 'claude-home'), queryFactory });
  t.after(() => bridge.close());
  const terminal = new Promise((resolve) => bridge.on('event', ({ event }) => {
    if (event.type === 'run.failed') resolve(event);
  }));
  await bridge.startRun({
    runId: 'claude-run-failed', sessionId: 'claude-frakio-failed', cwd: root, permissionMode: 'manual',
    profileSnapshot: { name: 'Victor', role: 'Engineer' }, contextPacket: { memory: [], knowledge: [] }, prompt: 'Hello', model: 'claude-test',
    runtimeBinding: { executablePath: process.execPath }, executionRealm: { revision: 'claude-failed-realm' },
    launchSpec: { baseUrl: 'http://127.0.0.1:8787/frakio', token: 'realm-token', modelId: 'claude-test' },
  });
  assert.equal((await terminal).payload.error, 'Provider rejected the request.');
});

test('Claude channel does not emit a terminal event before a rejected start can fall back', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-claude-start-failure-'));
  const queryFactory = () => {
    const generator = (async function* () {
      throw new Error('No conversation found with session ID: stale');
    })();
    generator.interrupt = async () => {};
    generator.close = () => {};
    return generator;
  };
  const bridge = createClaudeAgentSdkBridge({ runtimeHomeRoot: path.join(root, 'claude-home'), queryFactory });
  t.after(() => bridge.close());
  const events = [];
  bridge.on('event', ({ event }) => events.push(event));

  await assert.rejects(bridge.startRun({
    runId: 'claude-run-start-failed', sessionId: 'claude-frakio-start-failed', nativeSessionId: 'stale', cwd: root, permissionMode: 'manual',
    profileSnapshot: { name: 'Kai', role: 'Marketing' }, contextPacket: { memory: [], knowledge: [] }, prompt: 'Hello', model: 'claude-test',
    runtimeBinding: { executablePath: process.execPath }, executionRealm: { revision: 'claude-start-failed-realm' },
    launchSpec: { baseUrl: 'http://127.0.0.1:8787/frakio', token: 'realm-token', modelId: 'claude-test' },
  }), /No conversation found/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.some((event) => ['run.failed', 'run.cancelled'].includes(event.type)), false);
});

test('Claude channel treats a pre-init failure result as a rejected start and releases the session', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-claude-pre-init-result-'));
  let callCount = 0;
  const queryFactory = () => {
    callCount += 1;
    const current = callCount;
    const generator = (async function* () {
      if (current === 1) {
        yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'No conversation found with session ID: stale' };
        return;
      }
      yield { type: 'system', subtype: 'init', session_id: 'claude-session-fresh' };
      yield { type: 'result', subtype: 'success', session_id: 'claude-session-fresh', is_error: false, result: 'Recovered' };
    })();
    generator.interrupt = async () => {};
    generator.close = () => {};
    return generator;
  };
  const bridge = createClaudeAgentSdkBridge({ runtimeHomeRoot: path.join(root, 'claude-home'), queryFactory });
  t.after(() => bridge.close());
  const events = [];
  bridge.on('event', ({ runId, event }) => events.push({ runId, event }));
  const shared = {
    sessionId: 'claude-frakio-pre-init-result', cwd: root, permissionMode: 'manual',
    profileSnapshot: { name: 'Max', role: 'CEO' }, contextPacket: { memory: [], knowledge: [] }, prompt: 'Review', model: 'claude-test',
    runtimeBinding: { executablePath: process.execPath }, executionRealm: { revision: 'claude-pre-init-result-realm' },
    launchSpec: { baseUrl: 'http://127.0.0.1:8787/frakio', token: 'realm-token', modelId: 'claude-test' },
  };

  await assert.rejects(bridge.startRun({ ...shared, runId: 'claude-run-stale', nativeSessionId: 'stale' }), /No conversation found/);
  assert.equal(events.some(({ runId, event }) => runId === 'claude-run-stale' && ['run.failed', 'run.cancelled'].includes(event.type)), false);

  const completed = new Promise((resolve) => bridge.on('event', ({ runId, event }) => {
    if (runId === 'claude-run-fresh' && event.type === 'run.completed') resolve(event);
  }));
  const accepted = await bridge.startRun({ ...shared, runId: 'claude-run-fresh', nativeSessionId: '' });
  assert.equal(accepted.nativeSessionId, 'claude-session-fresh');
  assert.equal((await completed).payload.output, 'Recovered');
});

test('Claude channel opens a fresh native session when the Execution Realm changes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-claude-realm-change-'));
  const taskDirectory = path.join(root, 'deliverables', 'task-a');
  const calls = [];
  const queryFactory = ({ options }) => {
    calls.push({ cwd: options.cwd, resume: options.resume, runtimeHome: options.env.CLAUDE_CONFIG_DIR });
    const nativeSessionId = `claude-native-${calls.length}`;
    const generator = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: nativeSessionId };
      yield { type: 'result', subtype: 'success', session_id: nativeSessionId, is_error: false, result: `Run ${calls.length} complete` };
    })();
    generator.interrupt = async () => {};
    generator.close = () => {};
    return generator;
  };
  const bridge = createClaudeAgentSdkBridge({ runtimeHomeRoot: path.join(root, 'claude-home'), queryFactory });
  t.after(() => bridge.close());

  const waitForRun = (runId) => new Promise((resolve) => {
    const listener = ({ runId: eventRunId, event }) => {
      if (eventRunId !== runId || event.type !== 'run.completed') return;
      bridge.off('event', listener);
      setImmediate(resolve);
    };
    bridge.on('event', listener);
  });
  const shared = {
    sessionId: 'claude-frakio-realm-change', cwd: taskDirectory, permissionMode: 'off',
    profileSnapshot: { name: 'Max', role: 'Project CEO' }, contextPacket: { memory: [], knowledge: [] }, prompt: 'Plan the project.', model: 'model-test',
    runtimeBinding: { executablePath: process.execPath },
    launchSpec: { baseUrl: 'http://127.0.0.1:8787/frakio', token: 'realm-token', modelId: 'model-test' },
  };

  const firstCompleted = waitForRun('claude-run-realm-a');
  const first = await bridge.startRun({ ...shared, runId: 'claude-run-realm-a', executionRealm: { revision: 'realm-a' } });
  await firstCompleted;
  const secondCompleted = waitForRun('claude-run-realm-b');
  const second = await bridge.startRun({
    ...shared,
    runId: 'claude-run-realm-b',
    nativeSessionId: first.nativeSessionId,
    executionRealm: { revision: 'realm-b' },
  });
  await secondCompleted;

  assert.equal(first.nativeSessionId, 'claude-native-1');
  assert.equal(second.nativeSessionId, 'claude-native-2');
  assert.equal(calls[0].cwd, taskDirectory);
  assert.equal(calls[1].cwd, taskDirectory);
  assert.equal((await stat(taskDirectory)).isDirectory(), true);
  assert.equal(calls[0].resume, undefined);
  assert.equal(calls[1].resume, undefined);
  assert.equal(calls[0].runtimeHome, path.join(root, 'claude-home', 'realm-a'));
  assert.equal(calls[1].runtimeHome, path.join(root, 'claude-home', 'realm-b'));
});
