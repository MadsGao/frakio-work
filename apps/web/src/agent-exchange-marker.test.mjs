import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAgentExchangeMarker } from './agent-exchange-marker.mjs';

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
