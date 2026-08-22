const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, stat } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createBrowserBroker } = require('./browser-broker.cjs');

test('browser broker authenticates API commands and relays them to the renderer', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'frakio-browser-broker-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sent = [];
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (...args) => sent.push(args) } };
  const broker = createBrowserBroker({ home, getWindow: () => window, timeoutMs: 1000 });
  const descriptor = await broker.start();
  t.after(() => broker.stop());
  const descriptorFile = JSON.parse(await readFile(broker.descriptorPath, 'utf8'));
  assert.equal(descriptorFile.port, descriptor.port);
  if (process.platform !== 'win32') assert.equal((await stat(broker.descriptorPath)).mode & 0o777, 0o600);

  const { createBrowserClient } = await import('../api/browser/client.mjs');
  const client = createBrowserClient({ descriptorPath: broker.descriptorPath });
  assert.equal((await client.status()).ready, true);
  const pending = client.request('browser.open', { url: 'https://example.com' });
  while (!sent.length) await new Promise((resolve) => setTimeout(resolve, 5));
  const command = sent.at(-1)[1];
  assert.equal(command.action, 'browser.open');
  broker.rendererResponse({ requestId: command.requestId, ok: true, result: { tabId: 'tab-1' } });
  assert.deepEqual(await pending, { tabId: 'tab-1' });
});

test('browser client rejects an invalid descriptor without opening a socket', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'frakio-browser-client-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { createBrowserClient } = await import('../api/browser/client.mjs');
  const status = await createBrowserClient({ descriptorPath: path.join(home, 'missing.json') }).status();
  assert.equal(status.ready, false);
  assert.equal(status.detail, 'desktop_browser_disconnected');
});
