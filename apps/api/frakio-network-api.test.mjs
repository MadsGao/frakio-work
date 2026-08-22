import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return server.address().port;
}

test('Frakio network API serves weather, search, read and real capability status', async (t) => {
  const providerCalls = [];
  const provider = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    providerCalls.push({ method: req.method, url: req.url, body: raw });
    if (req.url.startsWith('/nominatim/search?')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ name: '金沙洲', display_name: '金沙洲, 白云区, 广州市, 广东省, 中国', lat: '23.1663', lon: '113.1943', type: 'island' }]));
      return;
    }
    if (req.url.startsWith('/open-meteo/v1/forecast?')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ timezone: 'Asia/Shanghai', daily: { time: ['2026-08-22'], weather_code: [95], temperature_2m_max: [32], temperature_2m_min: [27], precipitation_probability_max: [80], wind_speed_10m_max: [8], sunrise: ['2026-08-22T06:06'], sunset: ['2026-08-22T18:54'] } }));
      return;
    }
    if (req.url === '/exa') {
      const body = JSON.parse(raw || '{}');
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'network-api-session' });
        res.end('data: {"result":{},"jsonrpc":"2.0","id":1}\n\n');
        return;
      }
      const text = 'Title: Frakio Source\nURL: https://example.com/article\nPublished: 2026-08-22\nAuthor: N/A\nHighlights:\nVerified source.';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ result: { content: [{ type: 'text', text }] }, jsonrpc: '2.0', id: 2 })}\n\n`);
      return;
    }
    if (req.url.startsWith('/jina/')) {
      res.writeHead(200, { 'content-type': 'text/markdown' });
      res.end('Title: Example Article\n\nVerified article content.');
      return;
    }
    res.writeHead(404).end();
  });
  const providerPort = await listen(provider);
  t.after(() => provider.close());

  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-network-api-'));
  const home = path.join(root, '.frakio-work');
  await mkdir(path.join(home, 'data'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.FRAKIO_WORK_HOME = home;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.FRAKIO_NOMINATIM_URL = `http://127.0.0.1:${providerPort}/nominatim`;
  process.env.FRAKIO_OPEN_METEO_URL = `http://127.0.0.1:${providerPort}/open-meteo`;
  process.env.FRAKIO_EXA_MCP_URL = `http://127.0.0.1:${providerPort}/exa`;
  process.env.FRAKIO_JINA_READER_URL = `http://127.0.0.1:${providerPort}/jina/`;
  process.env.PORT = '0';

  const module = await import(`./server.mjs?frakio-network-api=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const api = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => api.once('listening', resolve));
  t.after(() => api.close());
  const base = `http://127.0.0.1:${api.address().port}`;
  const session = await fetch(`${base}/api/session`);
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const headers = { cookie, 'content-type': 'application/json', 'x-frakio-request': '1' };

  const weatherResponse = await fetch(`${base}/api/network/weather`, { method: 'POST', headers, body: JSON.stringify({ location: '金沙洲 广州', days: 7 }) });
  const weather = await weatherResponse.json();
  assert.equal(weatherResponse.status, 200, JSON.stringify(weather));
  assert.equal(weather.location.displayName, '金沙洲, 白云区, 广州市, 广东省, 中国');
  assert.equal(weather.days[0].condition, '雷雨');

  const searchResponse = await fetch(`${base}/api/network/search`, { method: 'POST', headers, body: JSON.stringify({ query: 'Frakio', numResults: 2 }) });
  const search = await searchResponse.json();
  assert.equal(searchResponse.status, 200, JSON.stringify(search));
  assert.equal(search.results[0].url, 'https://example.com/article');

  const readResponse = await fetch(`${base}/api/network/read`, { method: 'POST', headers, body: JSON.stringify({ url: 'https://example.com/article' }) });
  const read = await readResponse.json();
  assert.equal(readResponse.status, 200, JSON.stringify(read));
  assert.match(read.content, /Verified article content/);

  const statusResponse = await fetch(`${base}/api/tool-capabilities`, { headers: { cookie } });
  const status = await statusResponse.json();
  assert.equal(statusResponse.status, 200, JSON.stringify(status));
  assert.equal(status.weather.ready, true);
  assert.equal(status.webSearch.ready, true);
  assert.equal(status.webRead.ready, true);
  assert.equal(status.onlineReadReady, true);
  assert.ok(providerCalls.some((call) => call.url.startsWith('/open-meteo/v1/forecast?')));
});
