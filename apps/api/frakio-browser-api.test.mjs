import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createBrowserBroker } = require('../desktop/browser-broker.cjs');

test('browser API relays authenticated commands through the desktop broker', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-browser-api-'));
  const home = path.join(root, '.frakio-work');
  await mkdir(path.join(home, 'data'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  let broker;
  const sent = [];
  const window = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send(_channel, command) {
        sent.push(command);
        queueMicrotask(() => broker.rendererResponse({ requestId: command.requestId, ok: true, result: { tabId: 'tab-api-1', received: command } }));
      },
    },
  };
  broker = createBrowserBroker({ home, getWindow: () => window });
  await broker.start();
  t.after(() => broker.stop());

  process.env.FRAKIO_WORK_HOME = home;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.PORT = '0';
  const module = await import(`./server.mjs?frakio-browser-api=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const api = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => api.once('listening', resolve));
  t.after(() => api.close());

  const base = `http://127.0.0.1:${api.address().port}`;
  const session = await fetch(`${base}/api/session`);
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const response = await fetch(`${base}/api/browser/command`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-frakio-request': '1' },
    body: JSON.stringify({ action: 'browser.open', payload: { url: 'https://example.com/', runtimeContext: { runId: 'run-api', threadId: 'thread-api', agentId: 'iris', runtimeId: 'codex' } } }),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.tabId, 'tab-api-1');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'browser.open');
  assert.equal(sent[0].payload.runtimeContext.threadId, 'thread-api');
});
