import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('employee center derives presence and keeps profile revisions idempotent', async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-employee-center-'));
  process.env.FRAKIO_WORK_HOME = path.join(parent, '.frakio-work');
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?employee-center=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const session = await fetch(`${baseUrl}/api/session`);
  const headers = { cookie: session.headers.get('set-cookie')?.split(';')[0] || '', 'x-frakio-request': '1', 'content-type': 'application/json' };

  const initialResponse = await fetch(`${baseUrl}/api/company/employees`, { headers });
  const initial = await initialResponse.json();
  assert.equal(initialResponse.status, 200);
  assert.equal(initial.employees.length, 2);
  assert.equal(initial.employees.every((employee) => employee.presence === 'waiting_config'), true);
  assert.equal(initial.employees.every((employee) => employee.load.capacity === 100 && employee.load.assigned === 0), true);
  const iris = initial.employees.find((employee) => employee.agentId === 'iris');
  assert.deepEqual(Object.keys(iris.profile.workDimensions), ['analysis', 'creativity', 'execution', 'risk', 'collaboration', 'learning']);
  assert.ok(iris.profile.avatarConfig.background);

  const updatePayload = {
    idempotencyKey: 'iris-profile-v1',
    expectedRevision: iris.revision,
    reason: 'identity_setup',
    profile: {
      identity: { genderPresentation: 'female', ageBand: '20s', personality: '冷静、细致' },
      workDimensions: { analysis: 82, creativity: 64, execution: 76, risk: 71, collaboration: 88, learning: 80 },
      capacity: 90,
      presenceOverride: 'paused',
      avatarConfig: { hairStyle: 'wave', accessory: 'headset' },
    },
  };
  const updatedResponse = await fetch(`${baseUrl}/api/company/employees/${iris.id}`, { method: 'PATCH', headers, body: JSON.stringify(updatePayload) });
  const updated = await updatedResponse.json();
  assert.equal(updatedResponse.status, 200, JSON.stringify(updated));
  assert.equal(updated.employee.revision, 1);
  assert.equal(updated.employee.presence, 'paused');
  assert.equal(updated.employee.profile.identity.ageBand, '20s');
  assert.equal(updated.employee.profile.workDimensions.analysis, 82);
  assert.equal(updated.employee.profile.capacity, 90);
  assert.equal(updated.revisions.length, 1);
  assert.equal(updated.revisions[0].reason, 'identity_setup');

  const replayResponse = await fetch(`${baseUrl}/api/company/employees/${iris.id}`, { method: 'PATCH', headers, body: JSON.stringify(updatePayload) });
  const replay = await replayResponse.json();
  assert.equal(replayResponse.status, 200);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.employee.revision, 1);

  const conflictResponse = await fetch(`${baseUrl}/api/company/employees/${iris.id}`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ ...updatePayload, idempotencyKey: 'iris-profile-stale', profile: { capacity: 80 } }),
  });
  assert.equal(conflictResponse.status, 409);
  assert.equal((await conflictResponse.json()).code, 'REVISION_CONFLICT');

  const detail = await fetch(`${baseUrl}/api/company/employees/${iris.id}`, { headers }).then((response) => response.json());
  assert.equal(detail.employee.revision, 1);
  assert.equal(detail.revisions.length, 1);
});

test('employee detail presents factual CV fields without first-version simulation traits', async () => {
  const source = await readFile(new URL('../web/src/company-center.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('employee-detail-backdrop');
  const end = source.indexOf("</div></> : section === 'goals'", start);
  assert.ok(start > 0 && end > start);
  const detail = source.slice(start, end);
  for (const label of ['入职时间', '已验证项目', '做事方式（Agent Soul）', '成长 CV', '验证方', '项证据']) assert.match(detail, new RegExp(label));
  assert.match(source, /publishedExperiences\.map/);
  for (const excluded of ['年龄', '性别', '六维', '能力评分', '年龄段']) assert.doesNotMatch(detail, new RegExp(excluded));
});
