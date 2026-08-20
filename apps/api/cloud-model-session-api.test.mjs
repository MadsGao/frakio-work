import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('authenticated desktop session injects Cloud models without persisting them', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-cloud-models-'));
  const hermesHome = path.join(root, '.hermes');
  await mkdir(hermesHome, { recursive: true });
  const sessionPath = path.join(root, 'cloud-session.json');
  await writeFile(sessionPath, JSON.stringify({ authenticated: true, baseUrl: 'http://127.0.0.1:54321/v1', models: [
    { id: 'gpt-5.5', enabled: true, prices: { inputMicroyuanPerMillion: '2500000', outputMicroyuanPerMillion: '15000000', cacheReadMicroyuanPerMillion: '250000' } },
    { id: 'gpt-5.6-sol', enabled: true, prices: { inputMicroyuanPerMillion: '2500000', outputMicroyuanPerMillion: '20000000', cacheReadMicroyuanPerMillion: '250000' } },
    { id: 'gpt-5.6-terra', enabled: true, prices: { inputMicroyuanPerMillion: '1000000', outputMicroyuanPerMillion: '8000000', cacheReadMicroyuanPerMillion: '100000' } },
  ] }));
  process.env.FRAKIO_WORK_HOME = root;
  process.env.FRAKIO_CLOUD_SESSION_PATH = sessionPath;
  process.env.HERMES_HOME = hermesHome;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?cloud-model-session=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => { server.close(); await rm(root, { recursive: true, force: true }); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const sessionResponse = await fetch(`${baseUrl}/api/session`);
  const headers = { cookie: sessionResponse.headers.get('set-cookie')?.split(';')[0] || '', 'x-frakio-request': '1', 'content-type': 'application/json' };
  const payload = await fetch(`${baseUrl}/api/models`, { headers }).then((response) => response.json());
  const cloud = payload.models.find((model) => model.id === 'model_frakio_cloud');
  assert.equal(cloud.name, 'Frakio Work 官方');
  assert.deepEqual(cloud.models, ['gpt-5.5', 'gpt-5.6-sol', 'gpt-5.6-terra']);
  assert.equal(cloud.baseUrl, 'http://127.0.0.1:54321/v1');
  assert.equal(payload.models[0].id, 'model_frakio_cloud');
  assert.equal(cloud.capabilityMode, 'manual');
  assert.deepEqual(cloud.capabilityOverrides['gpt-5.6-terra'].reasoningMap, {
    off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', ultra: 'ultra',
  });
  const agents = await fetch(`${baseUrl}/api/agents`, { headers }).then((response) => response.json());
  const agentId = agents.agents[0].id;
  const createdResponse = await fetch(`${baseUrl}/api/conversations`, {
    method: 'POST', headers,
    body: JSON.stringify({ primaryAgentId: agentId, agentModelOverrides: { [agentId]: 'model_frakio_cloud::gpt-5.6-terra' } }),
  });
  assert.equal(createdResponse.status, 200);
  const created = await createdResponse.json();
  assert.equal(created.thread.agentModelOverrides[agentId], 'model_frakio_cloud::gpt-5.6-terra');
  const reread = await fetch(`${baseUrl}/api/threads/${created.thread.id}`, { headers }).then((response) => response.json());
  assert.equal(reread.thread.agentModelOverrides[agentId], 'model_frakio_cloud::gpt-5.6-terra');
  const persisted = JSON.parse(await readFile(path.join(root, 'data', 'workbench-state.json'), 'utf8'));
  assert.equal(persisted.models.some((model) => model.source === 'cloud'), false);
  assert.equal(persisted.threads.find((thread) => thread.id === created.thread.id).agentModelOverrides[agentId], 'model_frakio_cloud::gpt-5.6-terra');
});
