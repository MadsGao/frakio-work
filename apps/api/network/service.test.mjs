import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPublicWebUrl, createNetworkService, parseExaSearchText } from './service.mjs';

function response(body, options = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status: options.status || 200,
    headers: options.headers || { 'content-type': 'application/json' },
  });
}

test('weather resolves an ambiguous neighborhood before requesting forecast coordinates', async () => {
  const calls = [];
  const service = createNetworkService({
    now: () => new Date('2026-08-22T00:00:00.000Z'),
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).includes('/search?')) return response([{ name: '金沙洲', display_name: '金沙洲, 白云区, 广州市, 广东省, 中国', lat: '23.1663217', lon: '113.1942965', type: 'island' }]);
      return response({ timezone: 'Asia/Shanghai', daily_units: { temperature_2m_max: '°C' }, daily: { time: ['2026-08-22'], weather_code: [61], temperature_2m_max: [30], temperature_2m_min: [25], precipitation_probability_max: [70], wind_speed_10m_max: [18], sunrise: ['2026-08-22T06:05'], sunset: ['2026-08-22T18:52'] } });
    },
  });
  const result = await service.weatherForecast({ location: '金沙洲 广州', days: 7 });
  assert.equal(result.location.displayName, '金沙洲, 白云区, 广州市, 广东省, 中国');
  assert.equal(result.days[0].condition, '小雨');
  assert.match(calls[1], /latitude=23\.1663217/);
  assert.match(calls[1], /longitude=113\.1942965/);
});

test('Exa MCP search initializes a session and returns normalized sources', async () => {
  const calls = [];
  const service = createNetworkService({
    now: () => new Date('2026-08-22T00:00:00.000Z'),
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      calls.push({ body, headers: options.headers });
      if (body.method === 'initialize') return response('event: message\ndata: {"result":{"protocolVersion":"2025-03-26"},"jsonrpc":"2.0","id":1}\n\n', { headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1' } });
      const text = 'Title: Frakio Work\nURL: https://example.com/frakio\nPublished: 2026-08-22\nAuthor: Mads\nHighlights:\nA multi-agent workbench.';
      return response(`event: message\ndata: ${JSON.stringify({ result: { content: [{ type: 'text', text }] }, jsonrpc: '2.0', id: 2 })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const result = await service.webSearch({ query: 'Frakio Work', numResults: 3 });
  assert.equal(result.provider, 'exa');
  assert.deepEqual(result.results[0], { title: 'Frakio Work', url: 'https://example.com/frakio', publishedAt: '2026-08-22', author: 'Mads', snippet: 'A multi-agent workbench.' });
  assert.equal(calls[1].headers['Mcp-Session-Id'], 'session-1');
});

test('Exa text parser discards malformed sources', () => {
  const parsed = parseExaSearchText('Title: Good\nURL: https://example.com\nHighlights:\nUseful\n---\nTitle: Bad\nURL: javascript:alert(1)');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, 'Good');
});

test('web reader blocks credentials and private network targets before fetching', async () => {
  await assert.rejects(() => assertPublicWebUrl('http://127.0.0.1/admin'), { code: 'unsafe_url' });
  await assert.rejects(() => assertPublicWebUrl('https://user:pass@example.com'), { code: 'unsafe_url' });
  const publicUrl = await assertPublicWebUrl('https://example.com/article', async () => [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(publicUrl.hostname, 'example.com');
});

test('capability status performs real provider probes and caches the result', async () => {
  let calls = 0;
  const service = createNetworkService({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (url, options = {}) => {
      calls += 1;
      if (String(url).includes('nominatim')) return response([{ name: '金沙洲', display_name: '金沙洲, 广州市', lat: '23.16', lon: '113.19', type: 'island' }]);
      if (String(url).includes('open-meteo')) return response({ timezone: 'Asia/Shanghai', daily: { time: ['2026-08-22'], weather_code: [0] } });
      if (String(url).includes('mcp.exa.ai') && JSON.parse(options.body).method === 'initialize') return response('data: {"result":{},"jsonrpc":"2.0","id":1}\n', { headers: { 'mcp-session-id': 's1' } });
      if (String(url).includes('mcp.exa.ai')) return response(`data: ${JSON.stringify({ result: { content: [{ type: 'text', text: 'Title: Result\nURL: https://example.com/result\nHighlights:\nReady' }] }, jsonrpc: '2.0', id: 2 })}\n`);
      return response('Title: Example\n\nContent');
    },
  });
  const first = await service.status();
  const firstCalls = calls;
  const second = await service.status();
  assert.equal(first.weather.ready, true);
  assert.equal(first.webSearch.ready, true);
  assert.equal(first.webRead.ready, true);
  assert.equal(second.onlineReadReady, true);
  assert.equal(calls, firstCalls);
});

test('web search falls back to user-configured SearXNG when Exa fails', async () => {
  const calls = [];
  const service = createNetworkService({
    searxngEndpoint: 'https://search.example.com',
    fetchImpl: async (url, options = {}) => {
      calls.push(String(url));
      if (String(url).includes('mcp.exa.ai')) return response({ error: 'unavailable' }, { status: 503 });
      assert.match(String(url), /search\.example\.com\/search\?/);
      return response({ results: [{ title: 'Fallback result', url: 'https://example.com/fallback', content: 'From SearXNG' }] });
    },
  });
  const result = await service.webSearch({ query: 'fallback query', numResults: 2 });
  assert.equal(result.provider, 'searxng');
  assert.deepEqual(result.attempts, [{ provider: 'exa', code: 'provider_http_error' }]);
  assert.equal(result.results[0].title, 'Fallback result');
  assert.equal(calls.length, 2);
});

test('web search opens a short Exa circuit after repeated provider failures', async () => {
  let exaCalls = 0;
  const service = createNetworkService({
    searxngEndpoint: 'https://search.example.com',
    fetchImpl: async (url) => {
      if (String(url).includes('mcp.exa.ai')) {
        exaCalls += 1;
        return response({}, { status: 503 });
      }
      return response({ results: [{ title: 'Fallback', url: 'https://example.com', content: 'ok' }] });
    },
  });
  await service.webSearch({ query: 'one' });
  await service.webSearch({ query: 'two' });
  await service.webSearch({ query: 'three' });
  assert.equal(exaCalls, 2);
});

test('failed search returns a deterministic visible-browser fallback', async () => {
  const service = createNetworkService({ fetchImpl: async () => response({}, { status: 503 }) });
  await assert.rejects(
    () => service.webSearch({ query: 'Frakio browser fallback' }),
    (error) => {
      assert.equal(error.code, 'all_search_providers_failed');
      assert.equal(error.browserFallback.recommended, true);
      assert.match(error.browserFallback.url, /^https:\/\/www\.google\.com\/search\?/);
      assert.deepEqual(error.details.attempts, [{ provider: 'exa', code: 'provider_http_error' }]);
      return true;
    },
  );
});
