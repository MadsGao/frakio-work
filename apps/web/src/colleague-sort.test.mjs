import assert from 'node:assert/strict';
import test from 'node:test';
import { cloneColleagueSections, placeColleagueItem, sectionIdForColleagueItem } from './colleague-sort.mjs';

const sections = [
  { id: 'custom', name: '自定义', itemIds: ['agent:a', 'thread:g', 'agent:b'], collapsed: false },
  { id: 'unassigned', name: '未分组会话', itemIds: ['agent:c'], collapsed: false },
];

test('同一 Section 内可向上、向下移动并保持默认 Section 在末尾', () => {
  assert.deepEqual(placeColleagueItem(sections, 'agent:b', 'custom', 'agent:a').map((section) => section.itemIds), [['agent:b', 'agent:a', 'thread:g'], ['agent:c']]);
  assert.deepEqual(placeColleagueItem(sections, 'agent:a', 'custom').map((section) => section.itemIds), [['thread:g', 'agent:b', 'agent:a'], ['agent:c']]);
});

test('Agent 和群组可以跨 Section 移动、追加和移动回默认区域', () => {
  const moved = placeColleagueItem(sections, 'thread:g', 'unassigned');
  assert.deepEqual(moved.map((section) => section.itemIds), [['agent:a', 'agent:b'], ['agent:c', 'thread:g']]);
  assert.equal(sectionIdForColleagueItem(moved, 'thread:g'), 'unassigned');
  assert.deepEqual(placeColleagueItem(moved, 'thread:g', 'custom').map((section) => section.itemIds), [['agent:a', 'agent:b', 'thread:g'], ['agent:c']]);
});

test('取消拖拽可以通过起始快照恢复，且不会修改原列表', () => {
  const origin = cloneColleagueSections(sections);
  placeColleagueItem(origin, 'agent:a', 'unassigned');
  assert.deepEqual(sections.map((section) => section.itemIds), [['agent:a', 'thread:g', 'agent:b'], ['agent:c']]);
  assert.deepEqual(cloneColleagueSections(sections).map((section) => section.itemIds), [['agent:a', 'thread:g', 'agent:b'], ['agent:c']]);
});
