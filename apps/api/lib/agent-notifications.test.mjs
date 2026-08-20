import assert from 'node:assert/strict';
import test from 'node:test';
import { agentCompletionNotificationsEnabled } from './agent-notifications.mjs';

test('completion notification preference only suppresses ordinary completion notices', () => {
  const agents = [{ id: 'max', notifications: false }, { id: 'iris', notifications: true }];
  assert.equal(agentCompletionNotificationsEnabled(agents, 'max'), false);
  assert.equal(agentCompletionNotificationsEnabled(agents, 'iris'), true);
  assert.equal(agentCompletionNotificationsEnabled(agents, 'missing'), true);
  assert.equal(agentCompletionNotificationsEnabled(agents, ''), true);
});
