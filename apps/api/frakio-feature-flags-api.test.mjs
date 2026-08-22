import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('Frakio feature flags disable network probes and browser commands', async (t) => {
  let providerCalls = 0;
  const provider = createServer((_req, res) => {
    providerCalls += 1;
    res.writeHead(500).end();
  });
  provider.listen(0, '127.0.0.1');
  await new Promise((resolve) => provider.once('listening', resolve));
  t.after(() => provider.close());

  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-feature-flags-'));
  const home = path.join(root, '.frakio-work');
  const data = path.join(home, 'data');
  await mkdir(data, { recursive: true });
  await writeFile(path.join(data, 'workbench-state.json'), JSON.stringify({
    version: 10,
    features: {
      frakioNetworkRuntime: false,
      frakioBrowserRuntime: false,
      frakioBrowserVisuals: false,
    },
  }));
  t.after(() => rm(root, { recursive: true, force: true }));

  const providerBase = `http://127.0.0.1:${provider.address().port}`;
  process.env.FRAKIO_WORK_HOME = home;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.FRAKIO_NOMINATIM_URL = providerBase;
  process.env.FRAKIO_OPEN_METEO_URL = providerBase;
  process.env.FRAKIO_EXA_MCP_URL = providerBase;
  process.env.FRAKIO_JINA_READER_URL = `${providerBase}/`;
  process.env.PORT = '0';

  const module = await import(`./server.mjs?frakio-feature-flags=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const api = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => api.once('listening', resolve));
  t.after(() => api.close());

  const base = `http://127.0.0.1:${api.address().port}`;
  const session = await fetch(`${base}/api/session`);
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const headers = { cookie, 'content-type': 'application/json', 'x-frakio-request': '1' };

  const capabilitiesResponse = await fetch(`${base}/api/tool-capabilities`, { headers: { cookie } });
  const capabilities = await capabilitiesResponse.json();
  assert.equal(capabilitiesResponse.status, 200, JSON.stringify(capabilities));
  assert.deepEqual(capabilities.features, {
    frakioNetworkRuntime: false,
    frakioBrowserRuntime: false,
    frakioBrowserVisuals: false,
  });
  assert.equal(capabilities.weather.detail, 'feature_disabled');
  assert.equal(capabilities.webSearch.detail, 'feature_disabled');
  assert.equal(capabilities.webRead.detail, 'feature_disabled');
  assert.equal(capabilities.platformSearch.detail, 'feature_disabled');
  assert.equal(capabilities.desktopBrowser.detail, 'feature_disabled');
  assert.equal(providerCalls, 0);

  const searchResponse = await fetch(`${base}/api/network/search`, {
    method: 'POST', headers, body: JSON.stringify({ query: 'Frakio' }),
  });
  assert.equal(searchResponse.status, 503);
  assert.equal((await searchResponse.json()).code, 'feature_disabled');

  const browserResponse = await fetch(`${base}/api/browser/command`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'browser.open', payload: { url: 'https://example.com/' } }),
  });
  assert.equal(browserResponse.status, 503);
  assert.equal((await browserResponse.json()).code, 'feature_disabled');
  assert.equal(providerCalls, 0);
});
