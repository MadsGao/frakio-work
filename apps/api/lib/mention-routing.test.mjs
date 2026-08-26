import test from 'node:test';
import assert from 'node:assert/strict';
import { mentionDepthAllows, mentionRouteId, normalizeAgentMentionMaxDepth, registerMentionEdge, resolveDirectContactAgents, resolveMentionedAgents } from './mention-routing.mjs';

const agents = [
  { id: 'director', name: '设计总监', profileName: 'design-director' },
  { id: 'max', name: 'Max', profileName: 'commander' },
  { id: 'maxwell', name: 'Maxwell' },
];

test('mentions work directly after CJK and before continuing CJK text', () => {
  assert.deepEqual(resolveMentionedAgents('你@设计总监出来打个招呼', agents).map((agent) => agent.id), ['director']);
});

test('ASCII email-style text and prefix collisions do not cause false matches', () => {
  assert.deepEqual(resolveMentionedAgents('mail user@max.example', agents), []);
  assert.deepEqual(resolveMentionedAgents('@Maxwell hello', agents).map((agent) => agent.id), ['maxwell']);
});

test('multiple mentions route once and exclude the sender', () => {
  assert.deepEqual(resolveMentionedAgents('@Max @设计总监 @Max', agents, { senderAgentId: 'director' }).map((agent) => agent.id), ['max']);
});

test('@all wakes every available team agent except the sender', () => {
  assert.deepEqual(resolveMentionedAgents('@all hello', agents, { selectedAgentIds: ['max'], senderAgentId: 'max' }).map((agent) => agent.id), ['director', 'maxwell']);
});

test('mention depth setting accepts zero, positive integers, and unlimited', () => {
  assert.equal(normalizeAgentMentionMaxDepth(undefined), 2);
  assert.equal(normalizeAgentMentionMaxDepth(-1), 2);
  assert.equal(normalizeAgentMentionMaxDepth(0), 0);
  assert.equal(normalizeAgentMentionMaxDepth(3.9), 3);
  assert.equal(normalizeAgentMentionMaxDepth('unlimited'), 'unlimited');
  assert.equal(mentionDepthAllows(1, 0), false);
  assert.equal(mentionDepthAllows(2, 2), true);
  assert.equal(mentionDepthAllows(200, 'unlimited'), true);
});

test('the same directed mention edge is routed only once per turn', () => {
  const edges = new Set();
  assert.equal(registerMentionEdge(edges, 'a', 'b'), true);
  assert.equal(registerMentionEdge(edges, 'b', 'a'), true);
  assert.equal(registerMentionEdge(edges, 'a', 'b'), false);
});

test('mentions inside quoted message blocks do not trigger routing', () => {
  assert.deepEqual(resolveMentionedAgents(
    '<quoted_message sender=\"Iris\">@Max 这是旧消息</quoted_message>\\n没有新的提及',
    agents,
  ), []);
});

test('mentions are case-insensitive and remain intact beside emoji and punctuation', () => {
  assert.deepEqual(resolveMentionedAgents('👋@mAx，please join @设计总监。', agents).map((agent) => agent.id), ['max', 'director']);
});

test('mentions in code, inline code, and Markdown quotes are inert', () => {
  assert.deepEqual(resolveMentionedAgents('```md\n@Max example\n```\n`@设计总监`\n> @Max old quote', agents), []);
});

test('explicit natural-language contact instructions resolve a colleague without requiring @', () => {
  assert.deepEqual(resolveDirectContactAgents('请联系 Max，让他只回复“完成”', agents).map((agent) => agent.id), ['max']);
  assert.deepEqual(resolveDirectContactAgents('测试一下，你叫一下设计总监出来打个招呼', agents).map((agent) => agent.id), ['director']);
  assert.deepEqual(resolveDirectContactAgents('麻烦帮我找一下 Maxwell', agents).map((agent) => agent.id), ['maxwell']);
});

test('ordinary statements and quoted contact instructions do not create a direct contact route', () => {
  assert.deepEqual(resolveDirectContactAgents('我昨天联系 Max 了', agents), []);
  assert.deepEqual(resolveDirectContactAgents('讨论一下 Max 的方案', agents), []);
  assert.deepEqual(resolveDirectContactAgents('请 Iris 让 Kai、Victor、Max 确认。', agents), []);
  assert.deepEqual(resolveDirectContactAgents('> 请联系 Max\n这只是引用', agents), []);
});

test('route ids are scoped to the source message and target', () => {
  assert.notEqual(mentionRouteId('turn-1', 'message-1', 'max'), mentionRouteId('turn-1', 'message-2', 'max'));
  assert.equal(mentionRouteId('turn-1', 'message-1', 'max'), mentionRouteId('turn-1', 'message-1', 'max'));
});
