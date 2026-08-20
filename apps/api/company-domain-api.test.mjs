import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

async function startApp(t, seed = null) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-domain-'));
  const home = path.join(parent, '.frakio-work');
  if (seed) {
    await mkdir(path.join(home, 'data'), { recursive: true });
    await writeFile(path.join(home, 'data', 'workbench-state.json'), JSON.stringify(seed));
  }
  process.env.FRAKIO_WORK_HOME = home;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?company-domain=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const session = await fetch(`${baseUrl}/api/session`);
  const headers = { cookie: session.headers.get('set-cookie')?.split(';')[0] || '', 'x-frakio-request': '1', 'content-type': 'application/json' };
  return { baseUrl, headers };
}

test('fresh install creates and binds only Iris and Max without models', async (t) => {
  const ctx = await startApp(t);
  const agents = await fetch(`${ctx.baseUrl}/api/agents`, { headers: ctx.headers }).then((response) => response.json());
  assert.deepEqual(agents.agents.map((agent) => agent.id), ['iris', 'max']);
  assert.equal(agents.agents.every((agent) => agent.model === ''), true);
  assert.equal(agents.agents.every((agent) => agent.runtimePolicy.defaultRuntimeId === 'pi' && agent.runtimePolicy.defaultHarnessId === 'native'), true);

  const snapshot = await fetch(`${ctx.baseUrl}/api/company`, { headers: ctx.headers }).then((response) => response.json());
  assert.equal(snapshot.company.status, 'ready');
  assert.equal(snapshot.employees.length, 2);
  assert.deepEqual(snapshot.roles.filter((role) => role.required).map((role) => role.employee.agentId).sort(), ['iris', 'max']);
  assert.equal(snapshot.roles.find((role) => role.slug === 'recruiting_lead').employeeId, '');
});

test('legacy upgrade requires Iris and Max, keeps Freya optional, and archives deleted identity', async (t) => {
  const runtimePolicy = { defaultRuntimeId: 'pi', allowedRuntimeIds: ['pi'], defaultHarnessId: 'native', permissionProfileId: 'default' };
  const ctx = await startApp(t, {
    version: 9,
    ui: { defaultAgentId: 'iris', fallbackDecisionAgentId: 'max' },
    agents: [
      { id: 'iris', name: 'Iris', role: 'Assistant', model: '', color: '#2563eb', soul: 'Existing Iris', scope: 'Help', source: 'frakio-agent', profileName: '', runtimePolicy },
      { id: 'max', name: 'Max', role: 'Manager', model: '', color: '#111827', soul: 'Existing Max', scope: 'Manage', source: 'frakio-agent', profileName: '', runtimePolicy },
    ],
    models: [], spaces: [], workspaces: [], vaults: [], threads: [],
  });

  const preview = await fetch(`${ctx.baseUrl}/api/company/migration/preview`, { headers: ctx.headers }).then((response) => response.json());
  assert.equal(preview.source, 'legacy_upgrade');
  assert.equal(preview.employees.length, 2);
  assert.equal(preview.roles.every((role) => role.employeeId === ''), true);
  assert.deepEqual(preview.suggestions, { chief_assistant: 'iris', ceo: 'max', recruiting_lead: '' });

  const committedResponse = await fetch(`${ctx.baseUrl}/api/company/migration/commit`, {
    method: 'POST', headers: ctx.headers,
    body: JSON.stringify({ idempotencyKey: 'legacy-founder-bindings', bindings: { chief_assistant: 'iris', ceo: 'max' } }),
  });
  const committed = await committedResponse.json();
  assert.equal(committedResponse.status, 200, JSON.stringify(committed));
  assert.equal(committed.employees.length, 2);
  assert.equal(committed.roles.find((role) => role.slug === 'chief_assistant').employee.agentId, 'iris');
  assert.equal(committed.roles.find((role) => role.slug === 'ceo').employee.agentId, 'max');
  assert.equal(committed.company.status, 'ready');
  assert.equal(committed.roles.find((role) => role.slug === 'recruiting_lead').required, false);

  const duplicateRole = await fetch(`${ctx.baseUrl}/api/company/roles/recruiting_lead`, {
    method: 'PATCH', headers: ctx.headers,
    body: JSON.stringify({ idempotencyKey: 'reuse-max', agentId: 'max', expectedRevision: 0 }),
  });
  assert.equal(duplicateRole.status, 409);
  assert.equal((await duplicateRole.json()).code, 'EMPLOYEE_ALREADY_ASSIGNED');

  const deletion = await fetch(`${ctx.baseUrl}/api/agents/iris`, { method: 'DELETE', headers: ctx.headers });
  assert.equal(deletion.status, 200, await deletion.text());
  const after = await fetch(`${ctx.baseUrl}/api/company`, { headers: ctx.headers }).then((response) => response.json());
  assert.equal(after.roles.find((role) => role.slug === 'chief_assistant').employeeId, '');
  assert.equal(after.company.status, 'setup_required');
  const archived = after.employees.find((employee) => employee.sourceAgentId === 'iris');
  assert.equal(archived.employmentStatus, 'archived');
  assert.equal(archived.agentId, '');
});
