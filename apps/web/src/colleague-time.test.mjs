import assert from 'node:assert/strict';
import test from 'node:test';
import { formatColleagueTime } from './colleague-time.mjs';

const now = new Date('2026-08-16T10:30:00+08:00');

test('同事列表今天只显示时间', () => {
  assert.equal(formatColleagueTime('2026-08-16T08:05:00+08:00', now), '08:05');
});

test('同事列表本周较早消息只显示星期', () => {
  assert.equal(formatColleagueTime('2026-08-14T18:20:00+08:00', now), '周五');
});

test('同事列表跨周消息只显示日期', () => {
  assert.equal(formatColleagueTime('2026-08-09T18:20:00+08:00', now), '08/09');
});

test('同事列表不会把未来时间误判为本周消息', () => {
  assert.equal(formatColleagueTime('2026-08-17T08:20:00+08:00', now), '08/17');
});

test('非法时间原样返回', () => {
  assert.equal(formatColleagueTime('not-a-date', now), 'not-a-date');
});
