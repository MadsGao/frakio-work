import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

async function startTestApp(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-colleague-groups-'));
  const home = path.join(parent, '.frakio-work');
  const hermesHome = path.join(parent, '.hermes');
  await Promise.all([mkdir(home, { recursive: true }), mkdir(hermesHome, { recursive: true })]);
  process.env.FRAKIO_WORK_HOME = home;
  process.env.HERMES_HOME = hermesHome;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.HERMES_BIN = path.join(parent, 'missing-hermes');
  process.env.PORT = '0';
  const appModule = await import(`./server.mjs?colleague-groups=${Date.now()}-${Math.random()}`);
  const app = await appModule.createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await appModule.closeRuntimeServices();
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const session = await fetch(`${baseUrl}/api/session`);
  const cookie = session.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  return { baseUrl, headers: { cookie, 'x-frakio-request': '1', 'content-type': 'application/json' } };
}

test('colleague groups have their own user-managed lifecycle', async (t) => {
  const ctx = await startTestApp(t);
  const agents = await fetch(`${ctx.baseUrl}/api/agents`).then((response) => response.json());
  const selectedAgents = agents.agents.slice(0, 2).map((agent) => agent.id);
  assert.equal(selectedAgents.length, 2);

  const createdResponse = await fetch(`${ctx.baseUrl}/api/conversations`, {
    method: 'POST',
    headers: ctx.headers,
    body: JSON.stringify({
      title: '测试同事群',
      primaryAgentId: selectedAgents[0],
      selectedAgents,
      threadKind: 'colleague-group',
    }),
  });
  assert.equal(createdResponse.status, 200);
  const created = await createdResponse.json();
  assert.equal(created.thread.threadKind, 'colleague-group');
  assert.equal(created.thread.spaceId, null);
  assert.equal(created.thread.workspaceId, null);
  assert.equal(created.thread.vaultId, null);
  assert.equal(created.thread.systemManaged, false);

  const workbench = await fetch(`${ctx.baseUrl}/api/conversations`).then((response) => response.json());
  assert.equal(workbench.conversations.some((thread) => thread.id === created.thread.id), false);

  const colleagueGroups = await fetch(`${ctx.baseUrl}/api/conversations?kind=colleague-group`).then((response) => response.json());
  assert.equal(colleagueGroups.conversations.some((thread) => thread.id === created.thread.id), true);

  const archivedResponse = await fetch(`${ctx.baseUrl}/api/threads/${created.thread.id}`, {
    method: 'PATCH',
    headers: ctx.headers,
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(archivedResponse.status, 200);

  const visibleGroups = await fetch(`${ctx.baseUrl}/api/conversations?kind=colleague-group`).then((response) => response.json());
  assert.equal(visibleGroups.conversations.some((thread) => thread.id === created.thread.id), false);
  const archived = await fetch(`${ctx.baseUrl}/api/threads/archived`).then((response) => response.json());
  assert.equal(archived.threads.find((thread) => thread.id === created.thread.id)?.threadKind, 'colleague-group');

  const invalidAvatar = await fetch(`${ctx.baseUrl}/api/agents/${selectedAgents[0]}/avatar`, {
    method: 'POST',
    headers: ctx.headers,
    body: JSON.stringify({ data: 'data:image/png;base64,bm90LWEtcG5n', mimeType: 'image/png' }),
  });
  assert.equal(invalidAvatar.status, 400);
  const pngData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const validAvatar = await fetch(`${ctx.baseUrl}/api/agents/${selectedAgents[0]}/avatar`, {
    method: 'POST',
    headers: ctx.headers,
    body: JSON.stringify({ data: `data:image/png;base64,${pngData}`, mimeType: 'image/png' }),
  });
  assert.equal(validAvatar.status, 200, await validAvatar.text());
  const fetchedAvatar = await fetch(`${ctx.baseUrl}/api/agents/${selectedAgents[0]}/avatar`);
  assert.equal(fetchedAvatar.status, 200);
  assert.equal(fetchedAvatar.headers.get('content-type'), 'image/png');
});

test('Agent home entry restores an archived canonical thread and recreates a deleted one', async (t) => {
  const ctx = await startTestApp(t);
  const agents = await fetch(`${ctx.baseUrl}/api/agents`).then((response) => response.json());
  const agentId = agents.agents[0].id;
  const first = await fetch(`${ctx.baseUrl}/api/agents/${agentId}/home-thread`).then((response) => response.json());
  assert.ok(first.thread?.id);

  const archived = await fetch(`${ctx.baseUrl}/api/threads/${first.thread.id}`, {
    method: 'PATCH',
    headers: ctx.headers,
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(archived.status, 200);
  const restored = await fetch(`${ctx.baseUrl}/api/agents/${agentId}/home-thread`).then((response) => response.json());
  assert.equal(restored.thread.id, first.thread.id);
  assert.equal(restored.thread.archivedAt, null);

  const deleted = await fetch(`${ctx.baseUrl}/api/threads/${first.thread.id}`, { method: 'DELETE', headers: ctx.headers });
  assert.equal(deleted.status, 200);
  const recreated = await fetch(`${ctx.baseUrl}/api/agents/${agentId}/home-thread`).then((response) => response.json());
  assert.ok(recreated.thread?.id);
  assert.notEqual(recreated.thread.id, first.thread.id);
  assert.equal(recreated.thread.threadKind, 'home');
  assert.equal(recreated.thread.ownerAgentId, agentId);
});
