import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateCompanyBackup } from './company/backup.mjs';

test('company foundation exposes schema status and creates a verified secret-free backup', async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-api-'));
  const home = path.join(parent, '.frakio-work');
  const data = path.join(home, 'data');
  const vaultPath = path.join(home, 'company-seed');
  const nestedVaultPath = path.join(vaultPath, 'nested');
  await mkdir(data, { recursive: true });
  await mkdir(vaultPath, { recursive: true });
  await mkdir(nestedVaultPath, { recursive: true });
  await mkdir(path.join(home, 'attachments'), { recursive: true });
  await writeFile(path.join(vaultPath, 'seed.md'), '# Company seed\n');
  await writeFile(path.join(nestedVaultPath, 'nested.md'), '# Nested seed\n');
  await writeFile(path.join(home, 'attachments', 'sample.txt'), 'attachment');
  await writeFile(path.join(data, 'model-secrets.json'), JSON.stringify({ models: { secret: 'never-copy' } }));
  await writeFile(path.join(data, 'workbench-state.json'), JSON.stringify({
    version: 9,
    ui: {},
    agents: [],
    models: [],
    spaces: [],
    workspaces: [],
    vaults: [
      { id: 'vault-seed', name: 'Seed', path: vaultPath, kind: 'project' },
      { id: 'vault-seed-duplicate', name: 'Duplicate seed', path: vaultPath, kind: 'company' },
      { id: 'vault-seed-nested', name: 'Nested seed', path: nestedVaultPath, kind: 'project' },
    ],
    threads: [],
  }));

  process.env.FRAKIO_WORK_HOME = home;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?company-foundation=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const session = await fetch(`${baseUrl}/api/session`);
  const headers = { cookie: session.headers.get('set-cookie')?.split(';')[0] || '', 'x-frakio-request': '1', 'content-type': 'application/json' };

  const systemResponse = await fetch(`${baseUrl}/api/company/system`, { headers });
  const system = await systemResponse.json();
  assert.equal(systemResponse.status, 200);
  assert.equal(system.enabled, true);
  assert.equal(system.stateVersion, 10);
  assert.equal(system.schemaVersion, 32);

  const backupResponse = await fetch(`${baseUrl}/api/company/backups`, { method: 'POST', headers, body: '{}' });
  const { backup } = await backupResponse.json();
  assert.equal(backupResponse.status, 200);
  assert.equal(backup.includesSecrets, false);
  const validation = await validateCompanyBackup(backup.path);
  assert.equal(validation.valid, true);
  await access(path.join(backup.path, 'data', 'workbench-state.json'));
  await access(path.join(backup.path, 'data', 'frakio.db'));
  await access(path.join(backup.path, 'attachments', 'sample.txt'));
  await access(path.join(backup.path, 'home', 'company-seed', 'seed.md'));
  await access(path.join(backup.path, 'home', 'company-seed', 'nested', 'nested.md'));
  assert.equal(backup.included.filter((entry) => entry === 'home/company-seed').length, 1);
  await assert.rejects(() => access(path.join(backup.path, 'data', 'model-secrets.json')));

  const eventPayload = await fetch(`${baseUrl}/api/company/events`, { headers }).then((response) => response.json());
  assert.equal(eventPayload.events.some((event) => event.type === 'company.backup.created'), true);
  assert.equal(JSON.parse(await readFile(path.join(home, 'data', 'workbench-state.json'), 'utf8')).version, 10);
});
