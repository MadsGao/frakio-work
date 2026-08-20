import assert from 'node:assert/strict';
import { access, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createRuntimeStore } from './store.mjs';

test('schema 27 persists idempotent company events and recoverable outbox work', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-foundation-'));
  const databasePath = path.join(root, 'frakio.db');
  const initial = createRuntimeStore(databasePath);
  initial.close();

  const legacy = new DatabaseSync(databasePath);
  legacy.prepare("UPDATE schema_meta SET value='20' WHERE key='schema_version'").run();
  legacy.close();

  const store = createRuntimeStore(databasePath);
  assert.equal(store.schemaVersion, 30);
  assert.ok(store.migrationBackupPath);
  await access(store.migrationBackupPath);

  const first = store.transaction((transaction) => {
    const event = transaction.appendCompanyEvent({
      idempotencyKey: 'company:test:1',
      type: 'company.tested',
      aggregateType: 'company',
      aggregateId: 'company_default',
      payload: { ok: true },
    });
    const outbox = transaction.enqueueOutboxEvent({
      idempotencyKey: 'company:test:notify:1',
      topic: 'company.tested',
      aggregateType: 'company',
      aggregateId: 'company_default',
      payload: { eventId: event.id },
    });
    return { event, outbox };
  });
  const duplicate = store.appendCompanyEvent({ idempotencyKey: 'company:test:1', type: 'company.changed' });
  assert.equal(duplicate.id, first.event.id);
  assert.equal(store.companyEventsAfter(0).length, 1);

  const claimed = store.claimOutboxEvents({ limit: 10 });
  assert.equal(claimed.length, 2);
  assert.equal(claimed.every((item) => item.attempts === 1), true);
  assert.equal(store.failOutboxEvent(claimed[0].id, 'transient'), true);
  assert.equal(store.completeOutboxEvent(claimed[1].id), true);
  const retried = store.claimOutboxEvents({ limit: 10 });
  assert.equal(retried.length, 1);
  assert.equal(retried[0].attempts, 2);
  assert.equal(store.completeOutboxEvent(retried[0].id), true);

  const exported = store.exportDatabase(path.join(root, 'backup', 'frakio.db'));
  await access(exported);
  store.close();

  const reopened = createRuntimeStore(databasePath);
  assert.equal(reopened.companyEventsAfter(0)[0].payload.ok, true);
  assert.deepEqual(reopened.claimOutboxEvents(), []);
  reopened.close();
});
