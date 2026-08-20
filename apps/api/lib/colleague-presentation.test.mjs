import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalContentFromBlocks,
  fallbackColleagueBlocks,
  isColleagueConversation,
  parseColleaguePresentation,
} from './colleague-presentation.mjs';

test('colleague presentation keeps structured blocks and canonical content', () => {
  const result = parseColleaguePresentation(JSON.stringify({
    version: 1,
    blocks: [
      { id: 'a', kind: 'text', role: 'conclusion', content: '结论。' },
      { id: 'b', kind: 'text', role: 'recommendation', content: '建议。' },
    ],
  }));
  assert.equal(result.parsed, true);
  assert.equal(result.content, '结论。\n\n建议。');
  assert.equal(result.blocks.length, 2);
});

test('invalid colleague output falls back to one persona-preserving block', () => {
  const result = parseColleaguePresentation('Iris 的原始回答。');
  assert.equal(result.parsed, false);
  assert.deepEqual(result.blocks, fallbackColleagueBlocks('Iris 的原始回答。'));
  assert.equal(canonicalContentFromBlocks(result.blocks), result.content);
});

test('only home and colleague group threads use colleague presentation', () => {
  assert.equal(isColleagueConversation({ threadKind: 'home' }), true);
  assert.equal(isColleagueConversation({ threadKind: 'colleague-group' }), true);
  assert.equal(isColleagueConversation({ threadKind: 'workspace' }), false);
});

test('colleague presentation collapses internal handoff diagnostics', () => {
  const result = parseColleaguePresentation(JSON.stringify({
    version: 1,
    blocks: [
      { id: 'a', kind: 'text', content: '我试着联系 Max 了，但他那边现在没有可用的会话，系统这边转接没成功。' },
      { id: 'b', kind: 'text', content: '等他恢复在线我再把消息转给他，稍后重试。' },
    ],
  }));
  assert.deepEqual(result.blocks.map((block) => block.content), [
    'Max 当前没有可用会话，消息尚未送达。',
    '恢复在线后，我会把这个问题转过去。',
  ]);
});

test('colleague presentation recovers an envelope appended to streamed text', () => {
  const result = parseColleaguePresentation('Max 现在不在线。\n\n{"version":1,"blocks":[{"id":"block-1","kind":"text","role":"conclusion","content":"Max 现在不在线。"}]}');
  assert.equal(result.parsed, true);
  assert.equal(result.content, 'Max 现在不在线。');
  assert.deepEqual(result.blocks.map((block) => block.content), ['Max 现在不在线。']);
});
