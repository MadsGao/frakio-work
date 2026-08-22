import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRuntimeStore } from './store.mjs';
import { createWorkingStateService } from './working-state.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-working-state-'));
  const store = createRuntimeStore(path.join(root, 'runtime.sqlite'));
  t.after(() => store.close());
  let tick = 0;
  const service = createWorkingStateService({ store, clock: () => new Date(1_700_000_000_000 + tick++ * 1000).toISOString() });
  return { store, service };
}

test('email operation survives service recreation and protects sensitive slots', async (t) => {
  const { store, service } = await fixture(t);
  const opened = service.open({ threadId: 'thread-email', type: 'email_send', slots: { recipient: 'member@example.test', subject: 'Welcome', body: 'Hello' } }, { type: 'agent', id: 'iris' });
  const confirmed = service.transition(opened.id, 'confirm', { threadId: opened.threadId, expectedRevision: opened.revision }, { type: 'user', id: 'default' });
  const restored = createWorkingStateService({ store }).get(opened.threadId, opened.id);
  assert.equal(restored.status, 'confirmed');
  assert.equal(restored.slots.recipient.value, 'member@example.test');
  assert.equal(service.public(restored).slots.recipient.value, '[sensitive]');
  assert.equal(service.public(restored, { includeSensitive: true }).slots.recipient.value, 'member@example.test');
  assert.equal(confirmed.confirmationRevision, confirmed.revision);
});

test('editing a confirmed operation invalidates confirmation and stale revisions cannot execute', async (t) => {
  const { service } = await fixture(t);
  const opened = service.open({ threadId: 'thread-edit', type: 'email_send', slots: { recipient: 'a@example.test', subject: 'One', body: 'Body' } });
  const confirmed = service.transition(opened.id, 'confirm', { threadId: opened.threadId, expectedRevision: opened.revision }, { type: 'user' });
  const edited = service.patch(opened.id, { threadId: opened.threadId, expectedRevision: confirmed.revision, slots: { recipient: 'b@example.test' } }, { type: 'user' });
  assert.equal(edited.status, 'open');
  assert.equal(edited.confirmationRevision, null);
  assert.throws(() => service.transition(opened.id, 'execute', { threadId: opened.threadId, expectedRevision: confirmed.revision }), { code: 'WORKING_OPERATION_REVISION_CONFLICT' });
});

test('required slots, thread isolation and lifecycle transitions are enforced', async (t) => {
  const { service } = await fixture(t);
  const opened = service.open({ threadId: 'thread-a', type: 'handoff', slots: { targetAgentId: 'max', objective: 'Review' } });
  assert.throws(() => service.transition(opened.id, 'confirm', { threadId: 'thread-a', expectedRevision: 1 }), { code: 'WORKING_OPERATION_INCOMPLETE' });
  assert.equal(service.get('thread-b', opened.id), null);
  const patched = service.patch(opened.id, { threadId: 'thread-a', expectedRevision: 1, slots: { reason: 'Need a decision' } });
  const confirmed = service.transition(opened.id, 'confirm', { threadId: 'thread-a', expectedRevision: patched.revision }, { type: 'user' });
  const executing = service.transition(opened.id, 'execute', { threadId: 'thread-a', expectedRevision: confirmed.revision });
  const completed = service.transition(opened.id, 'complete', { threadId: 'thread-a', expectedRevision: executing.revision });
  assert.equal(completed.status, 'completed');
  assert.equal(service.list('thread-a', { includeTerminal: false }).length, 0);
});
