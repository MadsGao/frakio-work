import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { normalizeRuntimeAdapter } from './adapter-contract.mjs';
import { compileContextDelta, contextPacketForAdapter } from './context-compiler.mjs';
import { createToolIntent, decideToolIntent, permissionPolicySnapshot, shellCommandIsReadOnly } from './permission-broker.mjs';
import { createRuntimePlatform } from './platform.mjs';
import { createRuntimeHostController } from './host-controller.mjs';
import { createRuntimeExecutionRealm } from './execution-realm.mjs';
import { resolveSkillSet } from './skill-projector.mjs';
import { createRuntimeStore } from './store.mjs';

async function storeFixture(prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  return { root, store: createRuntimeStore(path.join(root, 'frakio.db')) };
}

test('Session V2 isolates chat and parallel work-task lanes', async (t) => {
  const { store } = await storeFixture('frakio-runtime-lanes-');
  t.after(() => store.close());
  const shared = { runtimeId: 'codex', threadId: 'thread-1', agentId: 'iris', workspaceId: 'workspace-1' };
  const chat = store.upsertSession({ ...shared, laneType: 'chat', laneId: 'thread-1', nativeSessionId: 'native-chat' });
  const taskA = store.upsertSession({ ...shared, laneType: 'work_task', laneId: 'task-a', worktreeId: 'tree-a', nativeSessionId: 'native-a' });
  const taskB = store.upsertSession({ ...shared, laneType: 'work_task', laneId: 'task-b', worktreeId: 'tree-b', nativeSessionId: 'native-b' });

  assert.equal(new Set([chat.id, taskA.id, taskB.id]).size, 3);
  assert.equal(store.findSession({ ...shared, laneType: 'work_task', laneId: 'task-a' }).nativeSessionId, 'native-a');
  assert.deepEqual(store.listSessions({ threadId: 'thread-1' }).map((item) => item.laneId).sort(), ['task-a', 'task-b', 'thread-1']);
});

test('Runtime Adapter contract is complete and reports unsupported capabilities structurally', async () => {
  const adapter = normalizeRuntimeAdapter('example', {});
  for (const method of ['probe', 'startRun', 'steer', 'cancel', 'resolveApproval', 'disposeSession', 'closeRealm']) {
    assert.equal(typeof adapter[method], 'function');
  }
  assert.deepEqual(await adapter.run({}), { status: 'unsupported', capability: 'run' });
  assert.deepEqual(await adapter.resume({}), { status: 'unsupported', capability: 'resume' });
});

test('Runtime Host Controller creates the Host Run before starting the native runtime', async (t) => {
  const { store } = await storeFixture('frakio-host-controller-');
  t.after(() => store.close());
  let observedStartingRun = null;
  const adapter = {
    async startRun(input) {
      observedStartingRun = store.getRun(input.runId);
      return { nativeRunId: 'native-run', nativeSessionId: 'native-session', nativeTurnId: 'native-turn' };
    },
  };
  const registry = {
    get: () => ({ id: 'hermes', capabilities: { streaming: true, tools: true, approvals: true } }),
    detect: async () => ({ status: 'ready', installed: true, version: '1.0.0', checkedAt: new Date().toISOString() }),
  };
  const platform = createRuntimePlatform({
    store, registry, adapters: new Map([['hermes', adapter]]),
    contextFactory: async () => ({ memory: [], handoff: { recentConversation: [] } }), skillResolver: async () => ({}),
  });
  const controller = createRuntimeHostController({ platform, store });
  const hosted = await controller.begin({
    state: { features: {} }, threadId: 'thread-host', thread: { id: 'thread-host' },
    agent: { id: 'agent-host', name: 'Host Agent', runtimePolicy: {} }, runtimeId: 'hermes', workspace: null,
    profileSnapshot: { revision: 'profile-host' }, message: 'hello', permissionMode: 'smart',
    modelRoute: { routeRevision: 'route-host', providerCredentialRevision: 'credential-host', modelId: 'model-host' },
  }, { turnId: 'turn-host', modelId: 'model-host', companyProjectId: 'project-host' });
  assert.equal(hosted.run.status, 'queued');
  assert.equal(hosted.run.companyProjectId, 'project-host');
  assert.equal(hosted.run.metadata.agentName, 'Host Agent');
  assert.match(hosted.run.id, /^runtime_run_/);
  const started = await controller.dispatch(hosted.prepared, hosted.run, { prompt: 'hello' });
  assert.equal(observedStartingRun.status, 'queued');
  assert.equal(started.run.nativeRunId, 'native-run');
  assert.equal(started.run.nativeTurnId, 'native-turn');
});

test('a synchronous native failure cannot be revived by the start acceptance callback', async (t) => {
  const { store } = await storeFixture('frakio-host-terminal-before-acceptance-');
  t.after(() => store.close());
  let controller;
  const adapter = {
    async startRun(input) {
      controller.finish(input.runId, 'failed', { error: 'native session expired', nativeTerminal: true });
      return { nativeRunId: 'late-native-run', nativeSessionId: 'late-native-session', nativeTurnId: 'late-native-turn' };
    },
  };
  const registry = {
    get: () => ({ id: 'claude', capabilities: { streaming: true, tools: true, approvals: true } }),
    detect: async () => ({ status: 'ready', installed: true, version: '1.0.0', checkedAt: new Date().toISOString() }),
  };
  const platform = createRuntimePlatform({
    store, registry, adapters: new Map([['claude', adapter]]),
    contextFactory: async () => ({ memory: [], handoff: { recentConversation: [] } }), skillResolver: async () => ({}),
  });
  controller = createRuntimeHostController({ platform, store });
  const hosted = await controller.begin({
    state: { features: {} }, threadId: 'thread-terminal-race', thread: { id: 'thread-terminal-race' },
    agent: { id: 'max', name: 'Max', runtimePolicy: {} }, runtimeId: 'claude', workspace: null,
    profileSnapshot: { revision: 'profile-terminal-race' }, message: 'review', permissionMode: 'smart',
    modelRoute: { routeRevision: 'route-terminal-race', providerCredentialRevision: 'credential-terminal-race', modelId: 'model-terminal-race' },
  }, { turnId: 'turn-terminal-race', modelId: 'model-terminal-race' });

  const dispatched = await controller.dispatch(hosted.prepared, hosted.run, { prompt: 'review' });
  assert.equal(dispatched.run.status, 'failed');
  assert.equal(dispatched.run.error, 'native session expired');
  assert.equal(dispatched.run.nativeRunId, '');
  assert.equal(store.getSession(hosted.run.sessionId).nativeSessionId, '');
});

test('Host interruption is durable before a native Run ID exists and terminal state is single-writer', async (t) => {
  const { store } = await storeFixture('frakio-host-interrupt-');
  t.after(() => store.close());
  let cancelled = 0;
  const adapter = { cancel: async () => { cancelled += 1; } };
  const registry = {
    get: () => ({ id: 'hermes', capabilities: { streaming: true, tools: true, approvals: true } }),
    detect: async () => ({ status: 'ready', installed: true, version: '1.0.0', checkedAt: new Date().toISOString() }),
  };
  const platform = createRuntimePlatform({
    store, registry, adapters: new Map([['hermes', adapter]]),
    contextFactory: async () => ({ memory: [], handoff: { recentConversation: [] } }), skillResolver: async () => ({}),
  });
  const controller = createRuntimeHostController({ platform, store });
  const hosted = await controller.begin({
    state: { features: {} }, threadId: 'thread-stop', thread: { id: 'thread-stop' },
    agent: { id: 'agent-stop', runtimePolicy: {} }, runtimeId: 'hermes', workspace: null,
    profileSnapshot: { revision: 'profile-stop' }, message: 'hello', permissionMode: 'smart',
    modelRoute: { routeRevision: 'route-stop', providerCredentialRevision: 'credential-stop', modelId: 'model-stop' },
  }, { turnId: 'turn-stop', modelId: 'model-stop' });
  const interrupted = await controller.interrupt(hosted.run.id, { timeoutMs: 25 });
  assert.equal(interrupted.status, 'interrupting');
  assert.equal(interrupted.stopRequestedAt !== null, true);
  const first = controller.finish(hosted.run.id, 'cancelled');
  const second = controller.finish(hosted.run.id, 'failed', { error: 'late native failure' });
  assert.equal(first.status, 'cancelled');
  assert.equal(second.status, 'cancelled');
  assert.equal(cancelled, 1);
  assert.equal(store.eventsAfter(hosted.run.id).filter((event) => ['run.completed', 'run.failed', 'run.cancelled'].includes(event.type)).length, 1);
});

test('Host interruption waits for the real terminal event when cancellation is unsupported', async (t) => {
  const { store } = await storeFixture('frakio-host-interrupt-unsupported-');
  t.after(() => store.close());
  let cancelled = 0;
  const adapter = { cancel: async () => { cancelled += 1; } };
  const registry = {
    get: () => ({ id: 'example', capabilities: { cancellation: false } }),
    detect: async () => ({ status: 'ready', installed: true, version: '1.0.0', checkedAt: new Date().toISOString() }),
  };
  const platform = createRuntimePlatform({
    store, registry, adapters: new Map([['example', adapter]]),
    contextFactory: async () => ({ memory: [], handoff: { recentConversation: [] } }), skillResolver: async () => ({}),
  });
  const controller = createRuntimeHostController({ platform, store });
  const hosted = await controller.begin({
    state: { features: {} }, threadId: 'thread-stop-unsupported', thread: { id: 'thread-stop-unsupported' },
    agent: { id: 'agent-stop', runtimePolicy: {} }, runtimeId: 'example', workspace: null,
    profileSnapshot: { revision: 'profile-stop' }, message: 'hello', permissionMode: 'smart',
    modelRoute: { routeRevision: 'route-stop', providerCredentialRevision: 'credential-stop', modelId: 'model-stop' },
  }, { turnId: 'turn-stop', modelId: 'model-stop' });
  const interrupted = await controller.interrupt(hosted.run.id, { timeoutMs: 25 });
  assert.equal(interrupted.status, 'interrupting');
  assert.equal(interrupted.metadata.cancellationDeferred, true);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(store.getRun(hosted.run.id).status, 'interrupting');
  assert.equal(cancelled, 0);
  const event = store.eventsAfter(hosted.run.id).find((item) => item.type === 'run.interrupting');
  assert.equal(event.payload.deferred, true);
  controller.finish(hosted.run.id, 'completed', { nativeTerminal: true });
  assert.equal(store.getRun(hosted.run.id).status, 'completed');
});

test('Execution Realm changes when Provider credentials or Runtime Build changes', () => {
  const input = { runtimeId: 'codex', runtimeBinding: { runtimeBuildId: 'build-a' }, modelRoute: { providerId: 'provider-a', credentialRevision: 'credential-a' }, agentId: 'agent-a', skillSetRevision: 'skills-a', runtimeConfigRevision: 'config-a' };
  const first = createRuntimeExecutionRealm(input);
  const credentialChanged = createRuntimeExecutionRealm({ ...input, modelRoute: { ...input.modelRoute, credentialRevision: 'credential-b' } });
  const buildChanged = createRuntimeExecutionRealm({ ...input, runtimeBinding: { runtimeBuildId: 'build-b' } });
  assert.notEqual(first.revision, credentialChanged.revision);
  assert.notEqual(first.revision, buildChanged.revision);
});

test('Execution Realm changes when protocol bridge or capability path changes', () => {
  const input = {
    runtimeId: 'codex', runtimeBinding: { runtimeBuildId: 'build-a' }, agentId: 'agent-a', skillSetRevision: 'skills-a', runtimeConfigRevision: 'config-a',
    modelRoute: { providerId: 'provider-a', credentialRevision: 'credential-a', routeRevision: 'route-a', harnessApiMode: 'openai_responses', upstreamApiMode: 'chat_completions', bridgeId: 'responses-chat-v1', capabilities: { tools: 'bridge' } },
  };
  const first = createRuntimeExecutionRealm(input);
  const bridgeChanged = createRuntimeExecutionRealm({ ...input, modelRoute: { ...input.modelRoute, bridgeId: 'responses-chat-v2' } });
  const capabilityChanged = createRuntimeExecutionRealm({ ...input, modelRoute: { ...input.modelRoute, capabilities: { tools: 'unsupported' } } });
  assert.notEqual(first.revision, bridgeChanged.revision);
  assert.notEqual(first.revision, capabilityChanged.revision);
});

test('a model route change opens a fresh native session in the same Harness', async (t) => {
  const { store } = await storeFixture('frakio-runtime-model-route-change-');
  t.after(() => store.close());
  const skillSetRevision = resolveSkillSet().revision;
  const oldRoute = { providerId: 'provider-a', credentialRevision: 'credential-a', routeRevision: 'route-old', harnessApiMode: 'openai_responses', upstreamApiMode: 'chat_completions' };
  const oldRealm = createRuntimeExecutionRealm({ runtimeId: 'codex', modelRoute: oldRoute, agentId: 'iris', skillSetRevision });
  store.upsertSession({
    runtimeId: 'codex', threadId: 'thread-model-change', agentId: 'iris', workspaceId: 'workspace-1', laneType: 'chat', laneId: 'thread-model-change',
    nativeSessionId: 'old-native', profileRevision: 'profile-1', executionRealmRevision: oldRealm.revision, modelRouteRevision: oldRoute.routeRevision,
    metadata: { executionRealm: oldRealm, modelRoute: oldRoute },
  });
  let disposed = false;
  const adapter = { async disposeSession() { disposed = true; } };
  const registry = {
    get() { return { id: 'codex', capabilities: { tools: true, approvals: true } }; },
    async detect() { return { installed: true, status: 'ready', checkedAt: new Date().toISOString() }; },
  };
  const platform = createRuntimePlatform({
    store, registry, adapters: new Map([['codex', adapter]]),
    contextFactory: async () => ({ memory: [], handoff: { recentConversation: [] } }),
    skillResolver: async () => ({}),
  });
  const prepared = await platform.prepare({
    runtimeId: 'codex', threadId: 'thread-model-change', agent: { id: 'iris', runtimePolicy: {} }, workspace: { id: 'workspace-1' },
    profileSnapshot: { revision: 'profile-1' }, permissionMode: 'smart',
    modelRoute: { ...oldRoute, routeRevision: 'route-new' },
  });
  assert.equal(disposed, true);
  assert.equal(prepared.session.nativeSessionId, '');
  assert.equal(prepared.session.checkpoint.reason, 'execution_realm_changed');
  assert.notEqual(prepared.executionRealm.revision, oldRealm.revision);
});

test('switching Harness creates an independent session lane for the same Agent', async (t) => {
  const { store } = await storeFixture('frakio-runtime-harness-switch-');
  t.after(() => store.close());
  const codex = store.upsertSession({ runtimeId: 'codex', threadId: 'thread-switch', agentId: 'iris', workspaceId: 'workspace-1', laneType: 'chat', laneId: 'thread-switch', nativeSessionId: 'codex-native' });
  const claude = store.upsertSession({ runtimeId: 'claude', threadId: 'thread-switch', agentId: 'iris', workspaceId: 'workspace-1', laneType: 'chat', laneId: 'thread-switch', nativeSessionId: 'claude-native' });
  assert.notEqual(codex.id, claude.id);
  assert.equal(store.findSession({ runtimeId: 'codex', threadId: 'thread-switch', agentId: 'iris', workspaceId: 'workspace-1', laneType: 'chat', laneId: 'thread-switch' }).nativeSessionId, 'codex-native');
  assert.equal(store.findSession({ runtimeId: 'claude', threadId: 'thread-switch', agentId: 'iris', workspaceId: 'workspace-1', laneType: 'chat', laneId: 'thread-switch' }).nativeSessionId, 'claude-native');
});

test('Context Delta only projects sources added after the applied watermark', () => {
  const firstPacket = {
    memory: [{ id: 'memory-a', updatedAt: '1', fact: 'A' }],
    projectKnowledge: [{ relativePath: 'guide.md', updatedAt: '1', content: 'v1' }],
    handoff: { recentConversation: [{ messageId: 'message-a', content: 'hello' }], acceptedDecisions: [] },
  };
  const first = compileContextDelta(firstPacket, null, { profileRevision: 'profile-1' });
  const session = {
    contextWatermark: first.toWatermark,
    profileRevision: 'profile-1',
    metadata: { contextSourceIds: first.sourceIds },
  };
  const secondPacket = {
    ...firstPacket,
    memory: [...firstPacket.memory, { id: 'memory-b', updatedAt: '1', fact: 'B' }],
    handoff: { recentConversation: [...firstPacket.handoff.recentConversation, { messageId: 'message-b', content: 'next' }], acceptedDecisions: [] },
  };
  const second = compileContextDelta(secondPacket, session, { profileRevision: 'profile-1' });
  const projected = contextPacketForAdapter(second, secondPacket);

  assert.equal(first.full, true);
  assert.equal(second.full, false);
  assert.deepEqual(projected.memory.map((item) => item.id), ['memory-b']);
  assert.deepEqual(projected.projectKnowledge, []);
  assert.deepEqual(projected.handoff.recentConversation.map((item) => item.messageId), ['message-b']);
});

test('Context Delta redelivers Working State only when its revision changes', () => {
  const operation = { id: 'operation-email', type: 'email_send', status: 'open', revision: 1, slots: { recipient: { value: '[sensitive]' } } };
  const firstPacket = { memory: [], handoff: { recentConversation: [], acceptedDecisions: [] }, workingState: [operation] };
  const first = compileContextDelta(firstPacket, null, { profileRevision: 'profile-working-state' });
  const session = { contextWatermark: first.toWatermark, profileRevision: 'profile-working-state', metadata: { contextSourceIds: first.sourceIds } };
  const unchanged = compileContextDelta(firstPacket, session, { profileRevision: 'profile-working-state' });
  const updatedPacket = { ...firstPacket, workingState: [{ ...operation, revision: 2, slots: { ...operation.slots, subject: { value: 'Welcome' } } }] };
  const updated = compileContextDelta(updatedPacket, session, { profileRevision: 'profile-working-state' });

  assert.equal(unchanged.changed, false);
  assert.deepEqual(contextPacketForAdapter(updated, updatedPacket).workingState.map((item) => [item.id, item.revision]), [['operation-email', 2]]);
});

test('Context Packet V3 keeps semantic content separate from its delivery plan', () => {
  const packet = {
    schemaVersion: 3, packetId: 'packet-v3', threadId: 'thread-v3', targetAgentId: 'iris', runtimeId: 'codex',
    identity: { agentId: 'iris' }, memory: [], scenarioMemory: [{ id: 'scenario-1', updatedAt: '1', status: 'active' }], workingState: [],
    recentConversation: [], relevantHistory: [], retrievalTrace: { query: 'welcome' }, deliveryPlan: { strategy: 'semantic', mode: 'colleague' }, handoff: {},
  };
  const fullDelta = compileContextDelta(packet, null, { profileRevision: 'profile-v3' });
  const full = contextPacketForAdapter(fullDelta, packet);
  const session = { contextWatermark: fullDelta.toWatermark, profileRevision: 'profile-v3', metadata: { contextSourceIds: fullDelta.sourceIds } };
  const reused = contextPacketForAdapter(compileContextDelta(packet, session, { profileRevision: 'profile-v3' }), packet);
  assert.equal(full.deliveryPlan.strategy, 'full');
  assert.equal(reused.deliveryPlan.strategy, 'native_session');
  assert.equal(reused.schemaVersion, 3);
  assert.deepEqual(reused.scenarioMemory, []);
});

test('Agent context cursors persist per Thread, Agent, and Harness', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-context-cursor-'));
  const store = createRuntimeStore(path.join(root, 'runtime.sqlite'));
  try {
    store.upsertAgentContextCursor({ threadId: 'thread-1', agentId: 'victor', harnessId: 'native', sessionId: 'session-1', eventCursor: 12, stateRevision: 3, profileRevision: 'p1', memoryRevision: 'm1', sourceIds: ['message:a'] });
    const cursor = store.getAgentContextCursor('thread-1', 'victor', 'pi');
    assert.equal(cursor.harnessId, 'native');
    assert.equal(cursor.eventCursor, 12);
    store.upsertAgentContextCursor({ threadId: 'thread-1', agentId: 'victor', harnessId: 'native', sessionId: 'session-1', eventCursor: 8, stateRevision: 4, profileRevision: 'p2', memoryRevision: 'm2', sourceIds: ['message:b'] });
    assert.equal(store.getAgentContextCursor('thread-1', 'victor', 'native').eventCursor, 12);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('removing a recalled memory opens a fresh native session', async (t) => {
  const { store } = await storeFixture('frakio-runtime-memory-removal-');
  t.after(() => store.close());
  store.upsertSession({
    runtimeId: 'codex', threadId: 'thread-1', agentId: 'iris', workspaceId: 'workspace-1', laneType: 'chat', laneId: 'thread-1',
    nativeSessionId: 'old-native', profileRevision: 'profile-1', metadata: { contextMemoryEntryIds: ['memory-forgotten'] },
  });
  let disposed = false;
  const adapter = { async disposeSession() { disposed = true; } };
  const registry = {
    get() { return { id: 'codex', capabilities: { tools: true, approvals: true } }; },
    async detect() { return { installed: true, status: 'ready', checkedAt: new Date().toISOString() }; },
  };
  const platform = createRuntimePlatform({
    store, registry, adapters: new Map([['codex', adapter]]),
    contextFactory: async () => ({ memory: [], handoff: { recentConversation: [] } }),
    skillResolver: async () => ({}),
  });
  const prepared = await platform.prepare({
    runtimeId: 'codex', threadId: 'thread-1', agent: { id: 'iris', runtimePolicy: {} }, workspace: { id: 'workspace-1' },
    profileSnapshot: { revision: 'profile-1' }, permissionMode: 'smart',
  });
  assert.equal(disposed, true);
  assert.equal(prepared.session.nativeSessionId, '');
  assert.equal(prepared.session.checkpoint.reason, 'memory_context_removed');
  assert.equal(prepared.contextDelta.full, true);
  assert.equal(prepared.executionRealm.runtimeId, 'codex');
  assert.equal(typeof prepared.modelRoute, 'object');
});

test('Permission Broker preserves product semantics and hard boundaries', () => {
  const command = { category: 'command', action: 'shell', mutating: true, target: '/workspace' };
  assert.equal(decideToolIntent(command, permissionPolicySnapshot({ mode: 'manual' })).decision, 'ask');
  assert.equal(decideToolIntent(command, permissionPolicySnapshot({ mode: 'smart' })).decision, 'ask');
  assert.equal(decideToolIntent(command, permissionPolicySnapshot({ mode: 'off' })).decision, 'allow');
  assert.equal(decideToolIntent({ category: 'payment', action: 'pay' }, permissionPolicySnapshot({ mode: 'off' })).decision, 'ask');
  assert.equal(decideToolIntent(command, permissionPolicySnapshot({ mode: 'off', planMode: true })).decision, 'deny');
  const webRead = { category: 'network', action: 'web_search', networked: true, effect: 'observe' };
  const browserInput = { category: 'network', action: 'browser_type', networked: true, effect: 'research_interaction' };
  const frakioBrowserInput = { category: 'network', action: 'frakio_browser_fill', networked: true, effect: 'research_interaction' };
  assert.equal(decideToolIntent(webRead, permissionPolicySnapshot({ mode: 'manual', planMode: true })).decision, 'allow');
  assert.equal(decideToolIntent(browserInput, permissionPolicySnapshot({ mode: 'manual', planMode: true })).decision, 'allow');
  assert.equal(decideToolIntent(frakioBrowserInput, permissionPolicySnapshot({ mode: 'manual', planMode: true })).decision, 'allow');
  assert.equal(decideToolIntent({ category: 'publish', action: 'send', effect: 'persistent_mutation' }, permissionPolicySnapshot({ mode: 'off', planMode: true })).decision, 'deny');
});

test('Permission Broker recognizes local inspection commands without weakening shell boundaries', () => {
  assert.equal(shellCommandIsReadOnly('find /workspace/deliverables -maxdepth 2 -type f -print'), true);
  assert.equal(shellCommandIsReadOnly('git -C /workspace status --short'), true);
  assert.equal(shellCommandIsReadOnly("sed -n '1,80p' /workspace/result.md"), true);
  assert.equal(shellCommandIsReadOnly("test -f /workspace/result.md && printf 'ok\\n' && grep -q '^# ' /workspace/result.md"), true);
  assert.equal(shellCommandIsReadOnly('find /workspace -type f -delete'), false);
  assert.equal(shellCommandIsReadOnly('cat result.md > copy.md'), false);
  assert.equal(shellCommandIsReadOnly('rg TODO . | head'), false);
  const inspection = { category: 'command', action: 'Bash', effect: 'observe', mutating: false };
  assert.equal(decideToolIntent(inspection, permissionPolicySnapshot({ mode: 'smart' })).decision, 'allow');
});

test('Permission Broker treats Frakio project artifact registration as an internal write', () => {
  const intent = createToolIntent({
    action: 'mcp__frakio__hermes_workbench_collaboration_artifact_publish',
    category: 'publish',
    effect: 'persistent_mutation',
  });
  assert.equal(intent.category, 'write');
  assert.equal(intent.externalPublish, false);
  assert.equal(intent.irreversible, false);
  assert.equal(decideToolIntent(intent, permissionPolicySnapshot({ mode: 'smart' })).decision, 'allow');
});

test('Event Journal storage deduplicates retried native events', async (t) => {
  const { store } = await storeFixture('frakio-runtime-events-');
  t.after(() => store.close());
  const session = store.upsertSession({ runtimeId: 'pi', threadId: 'thread-1', agentId: 'iris', laneType: 'chat', laneId: 'thread-1' });
  const run = store.createRun({ sessionId: session.id, runtimeId: 'pi', threadId: 'thread-1', agentId: 'iris', turnId: 'turn-1' });
  const first = store.appendEvent({ runId: run.id, nativeEventKey: 'native-1', type: 'message.delta', payload: { delta: 'A' } });
  const duplicate = store.appendEvent({ runId: run.id, nativeEventKey: 'native-1', type: 'message.delta', payload: { delta: 'A' } });
  const next = store.appendEvent({ runId: run.id, nativeEventKey: 'native-2', type: 'run.completed', payload: {} });

  assert.equal(first.id, duplicate.id);
  assert.equal(next.cursor, 2);
  assert.equal(store.eventsAfter(run.id).length, 2);
  assert.deepEqual(store.getRunPresentation(run.id), {
    runId: run.id,
    revision: 2,
    lastCursor: 2,
    status: 'completed',
    phase: 'opening',
    content: 'A',
    activityGroups: [],
    approval: null,
    clarification: null,
    compaction: null,
    error: '',
    updatedAt: next.createdAt,
  });
});

test('late native events cannot move a terminal Run back to running', async (t) => {
  const { store } = await storeFixture('frakio-runtime-terminal-late-event-');
  t.after(() => store.close());
  const session = store.upsertSession({ runtimeId: 'claude', threadId: 'thread-terminal', agentId: 'max', laneType: 'chat', laneId: 'thread-terminal' });
  const run = store.createRun({ sessionId: session.id, runtimeId: 'claude', threadId: 'thread-terminal', agentId: 'max', turnId: 'turn-terminal', status: 'running' });
  const platform = createRuntimePlatform({
    store,
    registry: { get: () => ({ id: 'claude', capabilities: {} }), detect: async () => ({ installed: true, status: 'ready' }) },
    contextFactory: async () => ({ memory: [], handoff: {} }),
    skillResolver: async () => ({}),
  });
  createRuntimeHostController({ platform, store });

  platform.ingestEvent(run.id, { event: { type: 'run.failed', payload: { error: 'No conversation found with session ID: stale' } } });
  platform.ingestEvent(run.id, { event: { type: 'approval.requested', payload: { approvalId: 'late-approval' } } });

  assert.equal(store.getRun(run.id).status, 'failed');
  assert.equal(store.eventsAfter(run.id).filter((event) => event.type === 'approval.requested').length, 0);
});

test('approval presentation exposes one normalized identifier after native replay', async (t) => {
  const { store } = await storeFixture('frakio-runtime-approval-presentation-');
  t.after(() => store.close());
  const session = store.upsertSession({ runtimeId: 'hermes', threadId: 'thread-approval', agentId: 'iris', laneType: 'chat', laneId: 'thread-approval' });
  const run = store.createRun({ sessionId: session.id, runtimeId: 'hermes', threadId: 'thread-approval', agentId: 'iris', turnId: 'turn-approval' });
  const first = store.appendEvent({ runId: run.id, nativeEventKey: 'approval-native-1', type: 'approval.requested', payload: { approval_id: 'approval-1', title: '允许命令' } });
  const duplicate = store.appendEvent({ runId: run.id, nativeEventKey: 'approval-native-1', type: 'approval.requested', payload: { approval_id: 'approval-1', title: '允许命令' } });
  const presentation = store.getRunPresentation(run.id);

  assert.equal(first.id, duplicate.id);
  assert.equal(presentation.revision, 1);
  assert.equal(presentation.approval.id, 'approval-1');
  assert.equal(presentation.approval.approvalId, 'approval-1');
});

test('restart recovery trusts adapter inspection and Host Controller owns terminal state', async (t) => {
  const { store } = await storeFixture('frakio-runtime-restart-');
  t.after(() => store.close());
  const session = store.upsertSession({ runtimeId: 'hermes', threadId: 'thread-restart', agentId: 'iris', laneType: 'chat', laneId: 'thread-restart', nativeSessionId: 'native-session' });
  const running = store.createRun({ sessionId: session.id, runtimeId: 'hermes', threadId: 'thread-restart', agentId: 'iris', turnId: 'turn-running', nativeRunId: 'native-running', status: 'running' });
  const missing = store.createRun({ sessionId: session.id, runtimeId: 'codex', threadId: 'thread-restart-2', agentId: 'iris', turnId: 'turn-missing', nativeRunId: 'native-missing', status: 'running' });
  const registry = { get: (id) => ({ id, capabilities: {} }), detect: async () => ({ installed: true, status: 'ready', checkedAt: new Date().toISOString() }) };
  const platform = createRuntimePlatform({
    store, registry,
    adapters: new Map([
      ['hermes', { inspectRun: async () => ({ status: 'running' }) }],
      ['codex', { inspectRun: async () => ({ status: 'missing' }) }],
    ]),
    contextFactory: async () => ({ memory: [], handoff: {} }),
  });
  const controller = createRuntimeHostController({ platform, store });
  await controller.reconcileAfterRestart();
  assert.equal(store.getRun(running.id).status, 'running');
  assert.equal(store.getRun(missing.id).status, 'failed');
  assert.equal(store.getRun(missing.id).metadata.errorCode, 'HOST_RESTART_INTERRUPTED');
  assert.equal(store.eventsAfter(missing.id).filter((event) => event.type === 'run.failed').length, 1);
});

test('Runtime Platform falls back within the selected runtime when native resume fails', async (t) => {
  const { store } = await storeFixture('frakio-runtime-fallback-');
  t.after(() => store.close());
  store.upsertSession({
    runtimeId: 'codex', threadId: 'thread-1', agentId: 'iris', workspaceId: 'workspace-1',
    laneType: 'chat', laneId: 'thread-1', nativeSessionId: 'missing-native', profileRevision: 'profile-1',
  });
  const calls = [];
  const adapter = {
    async startRun(input) {
      calls.push(input);
      if (input.nativeSessionId) throw new Error('native session not found');
      return { nativeSessionId: 'replacement-native', nativeTurnId: 'native-turn-2' };
    },
    async disposeSession() {},
  };
  const runtime = { id: 'codex', capabilities: { streaming: true, tools: true, approvals: true } };
  const registry = {
    get(id) { return id === 'codex' ? runtime : null; },
    async detect() { return { installed: true, status: 'ready', checkedAt: new Date().toISOString(), version: '1.0.0' }; },
  };
  const platform = createRuntimePlatform({
    store,
    registry,
    adapters: new Map([['codex', adapter]]),
    contextFactory: async () => ({
      memory: [{ id: 'memory-a', updatedAt: '1', fact: 'Accepted fact' }],
      handoff: { recentConversation: [{ messageId: 'message-a', content: 'Earlier context' }], acceptedDecisions: [] },
    }),
    skillResolver: async () => ({}),
  });
  const prepared = await platform.prepare({
    runtimeId: 'codex', threadId: 'thread-1', agent: { id: 'iris', runtimePolicy: {} }, workspace: { id: 'workspace-1' },
    profileSnapshot: { revision: 'profile-1' }, permissionMode: 'smart',
  });
  const run = platform.createRun(prepared, { id: 'run-1', turnId: 'turn-1' });
  const accepted = await platform.dispatch(prepared, run, { message: 'Continue' });
  const active = platform.markStarted(prepared, run, accepted);
  store.updateRun(run.id, { status: 'completed' });
  const receipt = platform.receipt(run.id, { status: 'completed' });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].nativeSessionId, '');
  assert.equal(calls[1].contextPacket.contextDelta.full, true);
  assert.equal(active.nativeSessionId, 'replacement-native');
  assert.equal(receipt.resumeStrategy, 'handoff_resumed');
  assert.deepEqual(receipt.memoryEntryIds, ['memory-a']);
  assert.deepEqual(store.eventsAfter(run.id).map((item) => item.type), [
    'run.accepted', 'permission.coverage_changed', 'session.resume_started', 'session.resume_failed', 'session.recovered', 'session.resumed', 'context.delta_applied',
  ]);
});

test('a changed projected Skill opens a fresh native session before becoming applied', async (t) => {
  const { store } = await storeFixture('frakio-runtime-skill-restart-');
  t.after(() => store.close());
  store.upsertSession({
    runtimeId: 'codex', threadId: 'thread-1', agentId: 'iris', workspaceId: 'workspace-1', laneType: 'chat', laneId: 'thread-1',
    nativeSessionId: 'old-native', profileRevision: 'profile-1', skillSetRevision: 'old-skill-revision', checkpoint: { nativeTurnId: 'old-turn' },
  });
  let disposed = false;
  const adapter = {
    skillHotReload: false,
    async disposeSession() { disposed = true; },
    async applySkills({ skills }) { return { applications: skills.map((skill) => ({ skillId: skill.id, status: 'projecting', loadMethod: 'test_projection' })) }; },
    async startRun(input) {
      assert.equal(input.nativeSessionId, '');
      return { nativeSessionId: 'new-native', nativeTurnId: 'new-turn' };
    },
  };
  const registry = {
    get() { return { id: 'codex', capabilities: { tools: true, approvals: true } }; },
    async detect() { return { installed: true, status: 'ready', checkedAt: new Date().toISOString() }; },
  };
  const platform = createRuntimePlatform({ store, registry, adapters: new Map([['codex', adapter]]), contextFactory: async () => ({ memory: [], handoff: {} }) });
  const skillSet = resolveSkillSet({ teamSkills: [{ id: 'research', name: 'Research', version: '2', contentHash: 'new', scope: 'team' }] });
  const prepared = await platform.prepare({
    runtimeId: 'codex', threadId: 'thread-1', agent: { id: 'iris', runtimePolicy: {} }, workspace: { id: 'workspace-1' },
    profileSnapshot: { revision: 'profile-1' }, permissionMode: 'smart', skillSet, requiredSkillIds: ['research'],
  });
  assert.equal(disposed, true);
  assert.equal(prepared.session.nativeSessionId, '');
  assert.equal(prepared.handoffCandidate, true);
  assert.equal(prepared.skillApplications[0].status, 'projecting');
  const run = platform.createRun(prepared, { id: 'run-skill', turnId: 'turn-skill' });
  const accepted = await platform.dispatch(prepared, run, {});
  platform.markStarted(prepared, run, accepted);
  assert.equal(store.listSkillApplications({ sessionId: prepared.session.id })[0].status, 'applied');
  assert.equal(store.getSession(prepared.session.id).resumeStrategy, 'handoff_resumed');
});

test('Skill resolution respects scope precedence and rejects same-scope content conflicts', () => {
  const team = { id: 'research', version: '1', contentHash: 'team', scope: 'team' };
  const workspace = { id: 'research', version: '2', contentHash: 'workspace', scope: 'workspace' };
  const agent = { id: 'research', version: '3', contentHash: 'agent', scope: 'agent' };
  const task = { id: 'research', version: '4', contentHash: 'task', scope: 'task' };
  assert.equal(resolveSkillSet({ teamSkills: [team], workspaceSkills: [workspace], agentSkills: [agent], taskSkills: [task] }).skills[0].version, '4');
  assert.throws(() => resolveSkillSet({ teamSkills: [team, { ...team, version: '2', contentHash: 'other' }] }), { code: 'SKILL_CONTENT_CONFLICT' });
});

test('schema v4 sessions migrate idempotently into chat lanes at the current schema', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-runtime-migration-'));
  const file = path.join(root, 'frakio.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE runtime_sessions (
      id TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, thread_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT '', native_session_id TEXT NOT NULL DEFAULT '', profile_revision TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'idle', metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(thread_id, agent_id, runtime_id, workspace_id)
    );
    CREATE TABLE runtime_runs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, runtime_id TEXT NOT NULL, thread_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      turn_id TEXT NOT NULL, profile_revision TEXT NOT NULL DEFAULT '', model_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
      error TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT '{}', started_at TEXT NOT NULL, completed_at TEXT
    );
    CREATE TABLE runtime_events (
      id TEXT PRIMARY KEY, cursor INTEGER NOT NULL, run_id TEXT NOT NULL, session_id TEXT NOT NULL, runtime_id TEXT NOT NULL,
      type TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, UNIQUE(run_id, cursor)
    );
    INSERT INTO runtime_sessions VALUES ('legacy-session', 'hermes', 'thread-1', 'iris', 'workspace-1', 'native-1', 'profile-1', 'active', '{}', '2026-01-01', '2026-01-01');
  `);
  legacy.close();

  const migrated = createRuntimeStore(file);
  assert.equal(migrated.schemaVersion, 32);
  assert.ok(migrated.migrationBackupPath);
  await access(migrated.migrationBackupPath);
  assert.equal(migrated.getSession('legacy-session').laneType, 'chat');
  assert.equal(migrated.getSession('legacy-session').laneId, 'thread-1');
  assert.equal(migrated.getSession('legacy-session').lifecycleState, 'recovering');
  migrated.close();

  const reopened = createRuntimeStore(file);
  assert.equal(reopened.listSessions().length, 1);
  reopened.close();
});

test('schema v17 Work Task states migrate to the collaboration contract at the current schema', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-work-task-status-migration-'));
  const file = path.join(root, 'frakio.db');
  const initial = createRuntimeStore(file);
  const planned = initial.upsertWorkTask({ workflowId: 'workflow-legacy', title: 'Planned', status: 'pending_confirmation', idempotencyKey: 'planned' });
  const blocked = initial.upsertWorkTask({ workflowId: 'workflow-legacy', title: 'Blocked', status: 'waiting_dependency', idempotencyKey: 'blocked' });
  initial.close();

  const legacy = new DatabaseSync(file);
  legacy.prepare("UPDATE schema_meta SET value='17' WHERE key='schema_version'").run();
  legacy.prepare("UPDATE work_tasks SET status='planned' WHERE id=?").run(planned.id);
  legacy.prepare("UPDATE work_tasks SET status='blocked' WHERE id=?").run(blocked.id);
  legacy.close();

  const migrated = createRuntimeStore(file);
  assert.equal(migrated.schemaVersion, 32);
  assert.equal(migrated.getWorkTask(planned.id).status, 'pending_confirmation');
  assert.equal(migrated.getWorkTask(blocked.id).status, 'waiting_dependency');
  assert.ok(migrated.migrationBackupPath);
  await access(migrated.migrationBackupPath);
  assert.throws(() => migrated.upsertWorkTask({ workflowId: 'workflow-legacy', title: 'Invalid', status: 'unknown', idempotencyKey: 'invalid' }), { code: 'WORK_TASK_STATUS_INVALID' });
  migrated.close();

  const reopened = createRuntimeStore(file);
  assert.equal(reopened.getWorkTask(blocked.id).status, 'waiting_dependency');
  reopened.close();
});
