import assert from 'node:assert/strict';
import test from 'node:test';
import { buildColleagueBubblePositions, isColleagueTextBubble, shouldStartColleagueNewBoundary } from './colleague-bubbles.mjs';

test('连续同发送者形成首中尾消息串', () => {
  assert.deepEqual(buildColleagueBubblePositions([
    { key: 'a', senderId: 'iris', connectable: true },
    { key: 'b', senderId: 'iris', connectable: true },
    { key: 'c', senderId: 'iris', connectable: true },
    { key: 'd', senderId: 'iris', connectable: true },
  ]), { a: 'start', b: 'middle', c: 'middle', d: 'end' });
});

test('发送者和结构化内容会切断消息串', () => {
  assert.deepEqual(buildColleagueBubblePositions([
    { key: 'a', senderId: 'iris', connectable: true },
    { key: 'table', senderId: 'iris', connectable: false },
    { key: 'b', senderId: 'iris', connectable: true },
    { key: 'user', senderId: 'user', connectable: true },
  ]), { a: 'single', table: 'single', b: 'single', user: 'single' });
});

test('只有普通行内文本能够成为单行胶囊候选', () => {
  assert.equal(isColleagueTextBubble('text', 'Max 当前没有可用会话，消息尚未送达。'), true);
  assert.equal(isColleagueTextBubble('text', '- 第一项\n- 第二项'), false);
  assert.equal(isColleagueTextBubble('table', '日期 | 天气'), false);
});

test('同事会话静置五分钟后才开始新的消息边界', () => {
  const now = Date.now();
  assert.equal(shouldStartColleagueNewBoundary(now, now + 299_999), false);
  assert.equal(shouldStartColleagueNewBoundary(now, now + 300_000), true);
  assert.equal(shouldStartColleagueNewBoundary(now, now - 1), false);
});
