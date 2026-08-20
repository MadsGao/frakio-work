import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archiveLegacyCompanyKnowledge, backfillCompanyKnowledgeEvents } from './company/knowledge-recovery.mjs';
import { projectKnowledgePrefix } from './company/knowledge.mjs';
import { createRuntimeStore } from './runtime/store.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-knowledge-recovery-'));
  const vaultPath = path.join(root, 'vault');
  await mkdir(vaultPath, { recursive: true });
  const store = createRuntimeStore(path.join(root, 'runtime.db'));
  t.after(() => store.close());
  return { root, vaultPath, vault: { id: 'vault_company_test', path: vaultPath, kind: 'company' }, store };
}

test('company knowledge backfill pages beyond 200 events and retries isolated failures', async (t) => {
  const { store } = await fixture(t);
  for (let index = 1; index <= 450; index += 1) {
    store.appendCompanyEvent({ idempotencyKey: `recovery-event-${index}`, type: 'company.project.started', aggregateType: 'project', aggregateId: `project_${index}`, payload: { index } });
  }
  const calls = [];
  let failOnce = true;
  const first = await backfillCompanyKnowledgeEvents({
    store,
    batchSize: 200,
    projectEvent: async (event) => {
      calls.push(event.cursor);
      if (event.cursor === 205 && failOnce) {
        failOnce = false;
        throw new Error('isolated projection failure');
      }
    },
  });
  assert.equal(first.cursor, 450);
  assert.deepEqual(first.failedCursors, [205]);
  assert.equal(calls.includes(450), true);

  const second = await backfillCompanyKnowledgeEvents({ store, batchSize: 200, projectEvent: async (event) => calls.push(event.cursor) });
  assert.equal(second.cursor, 450);
  assert.deepEqual(second.failedCursors, []);
  assert.equal(second.retried, 1);
  assert.equal(calls.filter((cursor) => cursor === 205).length, 2);
  assert.equal(store.getCompanyMigrationMarker('company-knowledge-backfill-v2').value.cursor, 450);
});

test('legacy project directories move to archive once when a stable id directory exists', async (t) => {
  const { store, vault, vaultPath } = await fixture(t);
  const project = { id: 'project_1234567890abcdef', title: '同名历史项目' };
  const stableRelative = projectKnowledgePrefix(project.title, project.id);
  const legacyRelative = '03_项目/同名历史项目';
  await mkdir(path.join(vaultPath, stableRelative), { recursive: true });
  await mkdir(path.join(vaultPath, legacyRelative), { recursive: true });
  await writeFile(path.join(vaultPath, legacyRelative, '旧记录.md'), '# old\n', 'utf8');

  const first = await archiveLegacyCompanyKnowledge({ store, vault, projects: [project], now: () => '2026-08-19T00:00:00.000Z' });
  assert.equal(first.movedProjectDirectories, 1);
  assert.equal(await stat(path.join(vaultPath, stableRelative)).then((entry) => entry.isDirectory()), true);
  assert.equal(await stat(path.join(vaultPath, first.records[0].to, '旧记录.md')).then((entry) => entry.isFile()), true);
  assert.match(await readFile(path.join(vaultPath, '99_归档/恢复记录.md'), 'utf8'), /project_1234567890abcdef/);

  const second = await archiveLegacyCompanyKnowledge({ store, vault, projects: [project] });
  assert.equal(second.movedProjectDirectories, 0);
  assert.equal(second.records.length, 0);
});

test('duplicate accepted sources keep one canonical record and archive the rest idempotently', async (t) => {
  const { store, vault, vaultPath } = await fixture(t);
  await mkdir(path.join(vaultPath, '来源/对话'), { recursive: true });
  const canonical = store.putKnowledgeSource({ id: 'source_canonical', vaultId: vault.id, kind: 'conversation', title: '同一事实', origin: 'event:1', relativePath: '来源/对话/事实-a.md', contentHash: 'same-hash', status: 'accepted', createdAt: '2026-08-19T00:00:00.000Z', acceptedAt: '2026-08-19T00:00:00.000Z' });
  const duplicate = store.putKnowledgeSource({ id: 'source_duplicate', vaultId: vault.id, kind: 'conversation', title: '同一事实', origin: 'event:2', relativePath: '来源/对话/事实-b.md', contentHash: 'same-hash', status: 'accepted', createdAt: '2026-08-19T00:00:01.000Z', acceptedAt: '2026-08-19T00:00:01.000Z' });
  await writeFile(path.join(vaultPath, canonical.relativePath), '# same\n', 'utf8');
  await writeFile(path.join(vaultPath, duplicate.relativePath), '# same\n', 'utf8');

  const first = await archiveLegacyCompanyKnowledge({ store, vault, now: () => '2026-08-19T00:00:02.000Z' });
  assert.equal(first.archivedDuplicateSources, 1);
  const archived = store.getKnowledgeSource(duplicate.id);
  assert.equal(archived.status, 'archived_duplicate');
  assert.equal(archived.metadata.canonicalSourceId, canonical.id);
  assert.equal(await stat(path.join(vaultPath, archived.relativePath)).then((entry) => entry.isFile()), true);
  assert.equal(store.getKnowledgeSource(canonical.id).status, 'accepted');

  const second = await archiveLegacyCompanyKnowledge({ store, vault });
  assert.equal(second.archivedDuplicateSources, 0);
  assert.equal(second.records.length, 0);
});
