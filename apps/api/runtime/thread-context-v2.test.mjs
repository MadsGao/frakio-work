import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRuntimeStore } from './store.mjs';
import { compileThreadContextV2, compileThreadContextV3, projectThreadState, publicThreadView, syncThreadContextEvents, validateContextPacketV3 } from './thread-context-v2.mjs';
import { evaluateContextReplay } from './context-replay-eval.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-context-v2-'));
  const store = createRuntimeStore(path.join(root, 'runtime.sqlite'));
  t.after(() => store.close());
  return store;
}

function message(id, agentId, content, extra = {}) {
  return { id, agentId, agentName: agentId === 'user' ? '你' : agentId, role: agentId === 'user' ? 'Workspace Owner' : 'Agent', content, createdAt: new Date(1_700_000_000_000 + Number(id.replace(/\D/g, '') || 0)).toISOString(), ...extra };
}

test('thread context events are append-only, idempotent, and snapshots use CAS', async (t) => {
  const store = await fixture(t);
  const first = store.putThreadContextEvent({ threadId: 'thread-1', eventType: 'message.created', actorType: 'user', actorId: 'user', sourceId: 'message-1', payload: { message: message('message-1', 'user', '确认决定使用 V2。') } });
  const repeated = store.putThreadContextEvent({ threadId: 'thread-1', eventType: 'message.created', actorType: 'user', actorId: 'user', sourceId: 'message-1', payload: {} });
  assert.equal(first.id, repeated.id);
  assert.equal(store.listThreadContextEvents('thread-1').length, 1);
  const saved = store.putThreadStateSnapshot({ threadId: 'thread-1', revision: 1, throughCursor: 1, state: { items: {} }, contentHash: 'one' }, 0);
  assert.equal(saved.revision, 1);
  assert.equal(store.putThreadStateSnapshot({ threadId: 'thread-1', revision: 2, throughCursor: 1, state: { items: {} }, contentHash: 'stale' }, 0), null);
});

test('V2 retains an early confirmed decision outside the recent tail and writes a receipt', async (t) => {
  const store = await fixture(t);
  const messages = [message('message-1', 'user', '确认决定：发布前必须经过人工审核。')];
  for (let index = 2; index <= 500; index += 1) messages.push(message(`message-${index}`, index % 2 ? 'iris' : 'user', `普通协作消息 ${index}`));
  const thread = { id: 'thread-long', messages, workflowState: [], artifacts: [], updatedAt: new Date().toISOString() };
  const { packet, receipt } = compileThreadContextV2({
    store, thread, agent: { id: 'victor', role: 'Technical Director', profileRevision: 'profile-1', runtimePolicy: { permissionProfileId: 'default' } }, runtimeId: 'codex', query: '发布审核', basePacket: { memory: [], personalKnowledge: [], projectKnowledge: [], projectRules: [], memorySelection: {} }, contextWindow: 128000,
  });
  assert.equal(packet.schemaVersion, 2);
  assert.equal(packet.recentConversation.length, 12);
  assert.ok(packet.sharedState.decisions.some((item) => item.sourceMessageIds.includes('message-1') && item.authority === 'user_confirmed'));
  assert.ok(packet.relevantHistory.some((item) => item.messageId === 'message-1'));
  assert.equal(receipt.packetHash, packet.packetHash);
  assert.equal(store.listContextReceipts({ threadId: thread.id, limit: 1 })[0].id, receipt.id);
});

test('legacy internal relays are hidden only when followed by the matching routed Agent reply', async (t) => {
  const store = await fixture(t);
  const thread = {
    id: 'thread-relay', updatedAt: new Date().toISOString(), workflowState: [], artifacts: [],
    messages: [
      message('message-source', 'iris', '@Victor 请继续。'),
      message('message-relay', 'user', '群聊系统：Iris 在对话中提及了你（Victor），请基于当前上下文直接回复。\n\n原始消息：请继续。'),
      message('message-target', 'victor', '收到。', { agentName: 'Victor', routeReason: 'agent_mention', parentMessageId: 'message-source' }),
      message('message-user-copy', 'user', '群聊系统：Iris 在对话中提及了你（Victor），这只是用户粘贴的文本。'),
      message('message-normal', 'iris', '正常回复。'),
    ],
  };
  syncThreadContextEvents(store, thread);
  assert.deepEqual(publicThreadView(thread).messages.map((row) => row.id), ['message-source', 'message-target', 'message-user-copy', 'message-normal']);
  assert.equal(store.listThreadContextEvents(thread.id, { visibility: 'internal' }).filter((event) => event.eventType === 'message.created').length, 1);
});

test('state projection rebuild is deterministic', async (t) => {
  const store = await fixture(t);
  const thread = { id: 'thread-rebuild', messages: [message('message-1', 'user', '确认决定：使用稳定 cursor。'), message('message-2', 'iris', '风险：旧摘要可能遗漏来源。')], workflowState: [], artifacts: [], updatedAt: new Date().toISOString() };
  syncThreadContextEvents(store, thread);
  const first = projectThreadState(store, thread.id);
  store.deleteThreadStateSnapshot(thread.id);
  const rebuilt = projectThreadState(store, thread.id, { force: true });
  assert.equal(rebuilt.contentHash, first.contentHash);
  assert.deepEqual(rebuilt.state, first.state);
});

test('Agent cursor remains a delivery watermark while conversation selection uses the canonical thread', async (t) => {
  const store = await fixture(t);
  const firstThread = {
    id: 'thread-cursor', workflowState: [], artifacts: [], updatedAt: new Date().toISOString(),
    messages: [
      message('message-1', 'user', '确认决定：所有发布都需要审批。'),
      message('message-2', 'iris', '第一轮回复。'),
    ],
  };
  const common = { store, agent: { id: 'victor', role: 'Technical Director', profileRevision: 'profile-1', runtimePolicy: {} }, runtimeId: 'native', query: '继续', basePacket: { memory: [], personalKnowledge: [], projectKnowledge: [], projectRules: [], memorySelection: {} }, writeReceipt: false };
  const first = compileThreadContextV2({ ...common, thread: firstThread });
  const nextThread = { ...firstThread, messages: [...firstThread.messages, message('message-3', 'user', '新增要求：保留审计记录。'), message('message-4', 'iris', '第二轮回复。')] };
  const next = compileThreadContextV2({ ...common, thread: nextThread, cursorFrom: first.packet.cursor.to });

  assert.deepEqual(next.packet.recentConversation.map((row) => row.messageId), ['message-1', 'message-2', 'message-3', 'message-4']);
  assert.equal(next.packet.relevantHistory.some((row) => row.messageId === 'message-1'), false);
  assert.ok(next.packet.sharedState.decisions.some((item) => item.sourceMessageIds.includes('message-1')));
  assert.equal(next.packet.cursor.from, first.packet.cursor.to);
  assert.ok(next.packet.cursor.to > next.packet.cursor.from);
});

test('desensitized colleague replay keeps recipient, membership and approval visible after the cursor', async (t) => {
  const store = await fixture(t);
  const replayPath = new URL('./testdata/context-replays/monthly-member-email.json', import.meta.url);
  const replay = JSON.parse(await readFile(replayPath, 'utf8'));
  const messages = replay.messages.map((row, index) => message(row.id, row.agentId, row.content, {
    createdAt: new Date(1_700_100_000_000 + index * 1000).toISOString(),
  }));
  const cursorThread = { id: `${replay.id}-cursor`, messages: messages.slice(0, 10), workflowState: [], artifacts: [], updatedAt: new Date().toISOString() };
  const common = {
    store,
    agent: { id: 'iris', role: 'Assistant', profileRevision: 'profile-replay', runtimePolicy: {} },
    runtimeId: 'hermes',
    query: replay.query,
    basePacket: { memory: [], personalKnowledge: [], projectKnowledge: [], projectRules: [], memorySelection: {} },
    writeReceipt: false,
  };
  const first = compileThreadContextV2({ ...common, thread: cursorThread });
  const legacyIncrementalText = messages.slice(10).map((row) => row.content).join('\n');
  assert.equal(replay.expectations.mustContain.every((value) => legacyIncrementalText.includes(value)), false);

  const fullThread = { ...cursorThread, messages };
  const next = compileThreadContextV2({ ...common, thread: fullThread, cursorFrom: first.packet.cursor.to });
  const result = evaluateContextReplay(next.packet, replay.expectations);
  assert.equal(result.mustInformationCoverage, 1);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.leaked, []);
  assert.ok(next.packet.cursor.from > 0);
});

test('V3 exposes the same semantic contract to all four Harnesses with mode-specific budgets', async (t) => {
  const store = await fixture(t);
  const thread = { id: 'thread-v3', threadKind: 'home', messages: [message('message-1', 'user', '确认发送月度会员欢迎信。')], workflowState: [], artifacts: [], updatedAt: new Date().toISOString() };
  const basePacket = {
    memory: [{ id: 'memory-1', fact: '用户喜欢简短邮件', scope: 'user', kind: 'preference' }],
    scenarioMemory: [{ id: 'scenario-1', title: '月度会员欢迎信', response: '复用确认字段', scope: 'user', authority: 'user_confirmed', status: 'active', updatedAt: '2026-08-21T00:00:00.000Z' }],
    retrievalTrace: { query: '发送邮件', memory: { ranked: [] }, scenarios: { ranked: [] } },
    workingState: [{ id: 'operation-1', type: 'email_send', status: 'confirmed', revision: 2, slots: {} }],
    personalKnowledge: [], projectKnowledge: [], projectRules: [], companyKnowledge: [], companyRules: [], memorySelection: {},
  };
  for (const runtimeId of ['hermes', 'pi', 'codex', 'claude']) {
    const { packet } = compileThreadContextV3({ store, thread: { ...thread, id: `${thread.id}-${runtimeId}` }, agent: { id: 'iris', role: 'Assistant', runtimePolicy: {} }, runtimeId, query: '发送邮件', basePacket, writeReceipt: false });
    assert.deepEqual(validateContextPacketV3(packet, runtimeId), { valid: true, runtimeId, missing: [] });
    assert.equal(packet.budget.mode, 'colleague');
    assert.equal(packet.deliveryPlan.strategy, 'semantic');
  }
  const workbench = compileThreadContextV3({ store, thread: { ...thread, id: 'thread-v3-workbench', threadKind: 'workspace' }, agent: { id: 'iris', runtimePolicy: {} }, runtimeId: 'codex', basePacket, writeReceipt: false }).packet;
  assert.equal(workbench.budget.mode, 'workbench');
  assert.ok(workbench.budget.softLimit < Math.floor(workbench.budget.effectiveLimit * 0.7));
});
