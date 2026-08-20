import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

function timestampId(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

function inside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function copyIfPresent(source, target) {
  if (!(await exists(source))) return false;
  await mkdir(path.dirname(target), { recursive: true });
  await cp(source, target, { recursive: true, force: false, errorOnExist: true, dereference: false });
  return true;
}

async function regularFiles(root, relative = '') {
  const directory = path.join(root, relative);
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...await regularFiles(root, child));
    else if (entry.isFile()) files.push(child);
  }
  return files;
}

async function checksum(filePath) {
  return createHash('sha256').update(await readFile(filePath)).digest('hex');
}

export async function createCompanyBackup({ home, statePath, attachmentRoot, runtimeStore, state = {}, now = new Date() }) {
  const backupRoot = path.join(home, 'backups', 'company');
  const id = `company-backup-${timestampId(now)}`;
  const temporaryPath = path.join(backupRoot, `.${id}.${process.pid}.tmp`);
  const backupPath = path.join(backupRoot, id);
  await mkdir(backupRoot, { recursive: true });
  await rm(temporaryPath, { recursive: true, force: true });
  await mkdir(temporaryPath, { recursive: true });

  const included = [];
  const skipped = [];
  try {
    if (await copyIfPresent(statePath, path.join(temporaryPath, 'data', 'workbench-state.json'))) included.push('data/workbench-state.json');
    runtimeStore.exportDatabase(path.join(temporaryPath, 'data', 'frakio.db'));
    included.push('data/frakio.db');
    if (await copyIfPresent(attachmentRoot, path.join(temporaryPath, 'attachments'))) included.push('attachments');

    const internalVaults = [];
    for (const vault of state.vaults || []) {
      if (!vault?.path) continue;
      if (!inside(home, vault.path)) {
        skipped.push({ kind: 'external_vault', id: vault.id || '', path: vault.path });
        continue;
      }
      const resolved = path.resolve(vault.path);
      const relative = path.relative(home, resolved);
      if (!relative || relative.startsWith('backups')) continue;
      internalVaults.push({ vault, resolved, relative });
    }

    internalVaults.sort((left, right) => left.resolved.length - right.resolved.length);
    const copiedVaultRoots = [];
    for (const entry of internalVaults) {
      if (copiedVaultRoots.some((root) => inside(root, entry.resolved))) continue;
      if (await copyIfPresent(entry.resolved, path.join(temporaryPath, 'home', entry.relative))) {
        included.push(`home/${entry.relative}`);
        copiedVaultRoots.push(entry.resolved);
      }
    }

    const files = await regularFiles(temporaryPath);
    const fileChecksums = {};
    for (const relative of files) fileChecksums[relative] = await checksum(path.join(temporaryPath, relative));
    const manifest = {
      format: 'frakio-company-backup',
      version: 1,
      id,
      createdAt: now.toISOString(),
      sourceSchemaVersion: runtimeStore.schemaVersion,
      includesSecrets: false,
      included,
      skipped,
      files: fileChecksums,
    };
    await writeFile(path.join(temporaryPath, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temporaryPath, backupPath);
    return { ...manifest, path: backupPath };
  } catch (error) {
    await rm(temporaryPath, { recursive: true, force: true });
    throw error;
  }
}

export async function validateCompanyBackup(backupPath) {
  const manifestPath = path.join(backupPath, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.format !== 'frakio-company-backup' || Number(manifest.version) !== 1) throw new Error('Unsupported Frakio company backup.');
  const failures = [];
  for (const [relative, expected] of Object.entries(manifest.files || {})) {
    const target = path.join(backupPath, relative);
    const info = await lstat(target).catch(() => null);
    if (!info?.isFile() || await checksum(target) !== expected) failures.push(relative);
  }
  return { valid: failures.length === 0, failures, manifest };
}

export async function listCompanyBackups(home) {
  const root = path.join(home, 'backups', 'company');
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const backups = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const backupPath = path.join(root, entry.name);
    try {
      const validation = await validateCompanyBackup(backupPath);
      backups.push({ ...validation.manifest, path: backupPath, valid: validation.valid, failures: validation.failures });
    } catch {
      backups.push({ id: entry.name, path: backupPath, valid: false, failures: ['manifest.json'] });
    }
  }
  return backups.sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));
}
