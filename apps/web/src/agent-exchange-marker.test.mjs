import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAgentExchangeMarker, resolveAgentExchangePresentation, selectAgentExchangeMarkerMessageIds } from './agent-exchange-marker.mjs';

const agents = [
  { id: 'iris', name: 'Iris' },
  { id: 'max', name: 'Max' },
];

test('exchange start shows the target agent after Message to', () => {
  const marker = resolveAgentExchangeMarker({ messageKind: 'exchange_started', targetAgentId: 'max' }, agents);
  assert.deepEqual(marker, { prefix: 'Message to', agent: agents[1], name: 'Max' });
});

test('exchange receipt shows the source agent after Message from', () => {
  const marker = resolveAgentExchangeMarker({ messageKind: 'exchange_received', sourceAgentId: 'max' }, agents);
  assert.deepEqual(marker, { prefix: 'Message from', agent: agents[1], name: 'Max' });
});

test('exchange results prefer the target agent and recover a mentioned agent', () => {
  const marker = resolveAgentExchangeMarker(
    { exchangeId: 'exchange-1', messageKind: 'exchange_result', targetAgentId: 'max' },
    agents,
    [{ exchangeId: 'exchange-1', content: 'Max has replied.' }],
  );
  assert.deepEqual(marker, { prefix: '2 messages with', agent: agents[1], name: 'Max' });
});

test('unknown historical events do not fabricate an agent avatar', () => {
  const marker = resolveAgentExchangeMarker({ messageKind: 'exchange_result' }, agents);
  assert.equal(marker.prefix, '2 messages with');
  assert.equal(marker.agent, null);
  assert.equal(marker.name, 'Agent');
});

test('one exchange keeps a single marker anchored at its first lifecycle message', () => {
  assert.deepEqual(selectAgentExchangeMarkerMessageIds([
    { id: 'normal', messageKind: 'normal' },
    { id: 'start', exchangeId: 'exchange-1', messageKind: 'exchange_started' },
    { id: 'result', exchangeId: 'exchange-1', messageKind: 'exchange_result' },
    { id: 'other', exchangeId: 'exchange-2', messageKind: 'exchange_received' },
  ]), ['start', 'other']);
});

test('exchange presentation uses metadata for counterpart and lifecycle copy', () => {
  const exchange = { sourceAgentId: 'iris', targetAgentId: 'max', status: 'running', messages: [{}, {}] };
  assert.deepEqual(resolveAgentExchangePresentation(exchange, 'iris', agents), {
    agent: agents[1], name: 'Max', status: 'running', active: true, prefix: '正在与 Max 通讯', showAgentName: false,
  });
  assert.equal(resolveAgentExchangePresentation({ ...exchange, status: 'summarizing' }, 'iris', agents).prefix, 'Max 已回复，正在整理结果');
  assert.equal(resolveAgentExchangePresentation({ ...exchange, status: 'completed' }, 'iris', agents).prefix, '2 messages with');
  assert.equal(resolveAgentExchangePresentation({ ...exchange, status: 'failed' }, 'max', agents).prefix, '与 Iris 的通讯失败');
});
