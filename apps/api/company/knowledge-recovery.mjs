import { appendFile, mkdir, readdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { resolveInsideRoot } from '../lib/path-boundary.mjs';
import { projectKnowledgePrefix } from './knowledge.mjs';

export const COMPANY_KNOWLEDGE_BACKFILL_MARKER = 'company-knowledge-backfill-v2';

function positiveCursor(value) {
  return Math.max(0, Math.floor(Number(value) || 0));
}

function sortedCursors(values) {
  return Array.from(new Set((Array.isArray(values) ? values : []).map(positiveCursor).filter(Boolean))).sort((a, b) => a - b);
}

function safeSegment(value, fallback = 'archive') {
  return String(value || fallback).trim().replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').slice(0, 120).replace(/[. ]+$/g, '') || fallback;
}

async function exists(target) {
  return stat(target).then(() => true).catch(() => false);
}

async function eventAtCursor(store, cursor) {
  const event = store.companyEventsAfter(Math.max(0, cursor - 1), { limit: 1 })[0] || null;
  return Number(event?.cursor || 0) === cursor ? event : null;
}

export async function backfillCompanyKnowledgeEvents({
  store,
  projectEvent,
  markerKey = COMPANY_KNOWLEDGE_BACKFILL_MARKER,
  batchSize = 200,
  now = () => new Date().toISOString(),
} = {}) {
  if (!store?.companyEventsAfter || !store?.setCompanyMigrationMarker || typeof projectEvent !== 'function') {
    throw new Error('Company knowledge backfill dependencies are incomplete.');
  }
  const previous = store.getCompanyMigrationMarker(markerKey)?.value || {};
  let cursor = positiveCursor(previous.cursor);
  const failures = new Set(sortedCursors(previous.failedCursors));
  let projected = 0;
  let retried = 0;

  for (const failedCursor of [...failures]) {
    const event = await eventAtCursor(store, failedCursor);
    if (!event) {
      failures.delete(failedCursor);
      continue;
    }
    try {
      await projectEvent(event);
      failures.delete(failedCursor);
      projected += 1;
      retried += 1;
    } catch {
      // Keep the cursor for the next startup. One bad event must not block newer facts.
    }
  }

  const safeBatchSize = Math.max(1, Math.min(1000, Number(batchSize) || 200));
  while (true) {
    const events = store.companyEventsAfter(cursor, { limit: safeBatchSize });
    if (!events.length) break;
    for (const event of events) {
      try {
        await projectEvent(event);
        failures.delete(event.cursor);
        projected += 1;
      } catch {
        failures.add(event.cursor);
      }
      cursor = Math.max(cursor, positiveCursor(event.cursor));
    }
    store.setCompanyMigrationMarker(markerKey, {
      cursor,
      failedCursors: sortedCursors([...failures]),
      updatedAt: now(),
      stats: { projected, retried },
    });
    if (events.length < safeBatchSize) break;
  }

  const marker = store.setCompanyMigrationMarker(markerKey, {
    cursor,
    failedCursors: sortedCursors([...failures]),
    updatedAt: now(),
    stats: { projected, retried },
  });
  return { cursor, failedCursors: sortedCursors([...failures]), projected, retried, marker };
}

async function moveToArchive(root, sourceRelativePath, destinationRelativePath) {
  const source = resolveInsideRoot(root, path.join(root, sourceRelativePath));
  if (!(await exists(source))) return null;
  let relativePath = destinationRelativePath;
  let destination = resolveInsideRoot(root, path.join(root, relativePath));
  let attempt = 1;
  while (await exists(destination)) {
    attempt += 1;
    const parsed = path.posix.parse(destinationRelativePath);
    relativePath = path.posix.join(parsed.dir, `${parsed.name}-${attempt}${parsed.ext}`);
    destination = resolveInsideRoot(root, path.join(root, relativePath));
  }
  await mkdir(path.dirname(destination), { recursive: true });
  await rename(source, destination);
  return relativePath;
}

async function appendRecoveryRecord(root, records, now) {
  if (!records.length) return '';
  const relativePath = '99_归档/恢复记录.md';
  const target = resolveInsideRoot(root, path.join(root, relativePath));
  await mkdir(path.dirname(target), { recursive: true });
  const lines = records.map((record) => `- ${record.kind}：\`${record.from}\` -> \`${record.to}\`${record.projectIds?.length ? `；项目：${record.projectIds.map((id) => `\`${id}\``).join('、')}` : ''}${record.canonicalSourceId ? `；保留来源：\`${record.canonicalSourceId}\`` : ''}`);
  await appendFile(target, `\n## ${now()} · 历史资料恢复\n\n${lines.join('\n')}\n`, 'utf8');
  return relativePath;
}

export async function archiveLegacyCompanyKnowledge({ store, vault, projects = [], now = () => new Date().toISOString() } = {}) {
  if (!store?.listKnowledgeSources || !store?.updateKnowledgeSource || !vault?.path || !vault?.id) {
    throw new Error('Company knowledge archive dependencies are incomplete.');
  }
  const root = path.resolve(vault.path);
  const records = [];
  const projectRoot = resolveInsideRoot(root, path.join(root, '03_项目'));
  const projectEntries = new Set((await readdir(projectRoot, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  const legacyGroups = new Map();

  for (const project of projects) {
    const stableName = path.posix.basename(projectKnowledgePrefix(project.title, project.id));
    const legacyName = stableName.replace(/--[A-Za-z0-9]{1,8}$/, '');
    if (legacyName === stableName || !projectEntries.has(legacyName) || !projectEntries.has(stableName)) continue;
    const group = legacyGroups.get(legacyName) || { legacyName, projectIds: [], stableNames: [] };
    group.projectIds.push(String(project.id || ''));
    group.stableNames.push(stableName);
    legacyGroups.set(legacyName, group);
  }

  for (const group of [...legacyGroups.values()].sort((a, b) => a.legacyName.localeCompare(b.legacyName, 'zh-CN'))) {
    const identity = safeSegment(group.projectIds[0], 'project').replace(/^project_/, '').slice(0, 16);
    const from = `03_项目/${group.legacyName}`;
    const to = await moveToArchive(root, from, `99_归档/历史项目资料/${safeSegment(group.legacyName)}--legacy-${identity}`);
    if (to) records.push({ kind: '旧项目目录', from, to, projectIds: group.projectIds.sort() });
  }

  const sources = store.listKnowledgeSources(vault.id, { limit: 500 })
    .filter((source) => source.status === 'accepted' && source.contentHash && source.relativePath)
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id).localeCompare(String(b.id)));
  const byHash = new Map();
  for (const source of sources) {
    const group = byHash.get(source.contentHash) || [];
    group.push(source);
    byHash.set(source.contentHash, group);
  }
  for (const group of byHash.values()) {
    if (group.length < 2) continue;
    const canonical = group[0];
    for (const duplicate of group.slice(1)) {
      const parsed = path.posix.parse(duplicate.relativePath);
      const identity = safeSegment(duplicate.id, 'source').slice(-24);
      const to = await moveToArchive(root, duplicate.relativePath, `99_归档/重复来源/${safeSegment(parsed.name)}--${identity}${parsed.ext || '.md'}`);
      if (!to) continue;
      const archivedAt = now();
      store.updateKnowledgeSource(duplicate.id, {
        status: 'archived_duplicate',
        relativePath: to,
        metadata: {
          ...(duplicate.metadata || {}),
          canonicalSourceId: canonical.id,
          archivedAt,
          recoveryReason: 'duplicate_content_hash',
        },
      });
      records.push({ kind: '重复来源', from: duplicate.relativePath, to, canonicalSourceId: canonical.id });
    }
  }

  const recordPath = await appendRecoveryRecord(root, records, now);
  return {
    movedProjectDirectories: records.filter((record) => record.kind === '旧项目目录').length,
    archivedDuplicateSources: records.filter((record) => record.kind === '重复来源').length,
    recordPath,
    records,
  };
}

export async function recoverCompanyKnowledge(options = {}) {
  const backfill = await backfillCompanyKnowledgeEvents(options);
  const archive = await archiveLegacyCompanyKnowledge(options);
  if (archive.records.length && options.knowledgeGateway?.index) await options.knowledgeGateway.index(options.vault);
  return { backfill, archive };
}
