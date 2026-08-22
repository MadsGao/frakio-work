import dns from 'node:dns/promises';
import net from 'node:net';

const DEFAULT_EXA_ENDPOINT = 'https://mcp.exa.ai/mcp';
const DEFAULT_JINA_ENDPOINT = 'https://r.jina.ai/';
const DEFAULT_NOMINATIM_ENDPOINT = 'https://nominatim.openstreetmap.org';
const DEFAULT_OPEN_METEO_ENDPOINT = 'https://api.open-meteo.com';
const USER_AGENT = 'Frakio-Work/1.4 (+https://github.com/MadsGao/frakio-work)';
const MCP_PROTOCOL_VERSION = '2025-03-26';

export class NetworkServiceError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'NetworkServiceError';
    this.code = code;
    this.provider = options.provider || '';
    this.status = Number(options.status || 502);
    this.retryable = options.retryable !== false;
    this.details = options.details || null;
    this.browserFallback = options.browserFallback || null;
  }
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}

function withTimeout(signal, timeoutMs) {
  if (signal) return { signal, cleanup: () => {} };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return { signal: controller.signal, cleanup: () => clearTimeout(timer) };
}

async function fetchResponse(fetchImpl, url, options, { provider, timeoutMs = 15000 } = {}) {
  const timeout = withTimeout(options?.signal, timeoutMs);
  try {
    const response = await fetchImpl(url, { ...options, signal: timeout.signal });
    if (!response.ok) {
      throw new NetworkServiceError(
        response.status === 429 ? 'provider_rate_limited' : 'provider_http_error',
        `${provider || 'Network provider'} returned HTTP ${response.status}.`,
        { provider, status: response.status === 429 ? 429 : 502 },
      );
    }
    return response;
  } catch (error) {
    if (error instanceof NetworkServiceError) throw error;
    const aborted = error?.name === 'AbortError';
    throw new NetworkServiceError(
      aborted ? 'provider_timeout' : 'provider_unreachable',
      aborted ? `${provider || 'Network provider'} timed out.` : `${provider || 'Network provider'} is unreachable.`,
      { provider, status: 503, cause: error },
    );
  } finally {
    timeout.cleanup();
  }
}

function ssePayload(text) {
  const data = String(text || '').split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
    .join('\n');
  if (!data) throw new NetworkServiceError('provider_invalid_response', 'MCP provider returned no data.', { provider: 'exa' });
  try {
    const payload = JSON.parse(data);
    if (payload.error) throw new Error(payload.error.message || 'MCP request failed.');
    return payload.result;
  } catch (error) {
    if (error instanceof NetworkServiceError) throw error;
    throw new NetworkServiceError('provider_invalid_response', 'MCP provider returned invalid data.', { provider: 'exa', cause: error });
  }
}

export function parseExaSearchText(value) {
  const sections = String(value || '').split(/\n---\n+/).map((item) => item.trim()).filter(Boolean);
  return sections.map((section) => {
    const field = (name) => section.match(new RegExp(`^${name}:\\s*(.*)$`, 'mi'))?.[1]?.trim() || '';
    const title = field('Title');
    const url = field('URL');
    const publishedAt = field('Published');
    const author = field('Author');
    const highlightMarker = section.match(/^Highlights:\s*$/mi);
    const snippet = highlightMarker ? section.slice(highlightMarker.index + highlightMarker[0].length).trim() : '';
    return { title, url, publishedAt: publishedAt === 'N/A' ? '' : publishedAt, author: author === 'N/A' ? '' : author, snippet };
  }).filter((item) => item.title && /^https?:\/\//i.test(item.url));
}

function privateAddress(address) {
  const clean = String(address || '').replace(/^::ffff:/, '');
  if (net.isIP(clean) === 4) {
    const [a, b] = clean.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  const lower = clean.toLowerCase();
  return net.isIP(lower) === 6 && (lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || /^fe[89ab]/.test(lower));
}

export async function assertPublicWebUrl(value, lookup = dns.lookup) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    throw new NetworkServiceError('invalid_url', 'A valid web URL is required.', { status: 400, retryable: false });
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new NetworkServiceError('unsafe_url', 'Only public HTTP and HTTPS URLs are supported.', { status: 400, retryable: false });
  }
  if (url.hostname === 'localhost' || url.hostname.endsWith('.local') || privateAddress(url.hostname)) {
    throw new NetworkServiceError('unsafe_url', 'Private network URLs are not available to web reading tools.', { status: 400, retryable: false });
  }
  try {
    const resolved = await lookup(url.hostname, { all: true, verbatim: true });
    if (!resolved.length || resolved.some((entry) => privateAddress(entry.address))) {
      throw new NetworkServiceError('unsafe_url', 'Private network URLs are not available to web reading tools.', { status: 400, retryable: false });
    }
  } catch (error) {
    if (error instanceof NetworkServiceError) throw error;
    throw new NetworkServiceError('url_resolution_failed', 'The target website could not be resolved.', { status: 400, retryable: false, cause: error });
  }
  return url;
}

function weatherCodeLabel(code) {
  const labels = new Map([
    [0, '晴'], [1, '大致晴朗'], [2, '局部多云'], [3, '阴'], [45, '雾'], [48, '雾凇'],
    [51, '小毛毛雨'], [53, '毛毛雨'], [55, '强毛毛雨'], [61, '小雨'], [63, '中雨'], [65, '大雨'],
    [71, '小雪'], [73, '中雪'], [75, '大雪'], [80, '小阵雨'], [81, '阵雨'], [82, '强阵雨'],
    [95, '雷雨'], [96, '雷雨伴小冰雹'], [99, '雷雨伴冰雹'],
  ]);
  return labels.get(Number(code)) || `天气代码 ${code}`;
}

export function createNetworkService(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const now = options.now || (() => new Date());
  const lookup = options.lookup || dns.lookup;
  const endpoints = {
    exa: String(options.exaEndpoint || process.env.FRAKIO_EXA_MCP_URL || DEFAULT_EXA_ENDPOINT).replace(/\/+$/, ''),
    jina: String(options.jinaEndpoint || process.env.FRAKIO_JINA_READER_URL || DEFAULT_JINA_ENDPOINT),
    nominatim: String(options.nominatimEndpoint || process.env.FRAKIO_NOMINATIM_URL || DEFAULT_NOMINATIM_ENDPOINT).replace(/\/+$/, ''),
    openMeteo: String(options.openMeteoEndpoint || process.env.FRAKIO_OPEN_METEO_URL || DEFAULT_OPEN_METEO_ENDPOINT).replace(/\/+$/, ''),
    searxng: String(options.searxngEndpoint || process.env.FRAKIO_SEARXNG_URL || '').replace(/\/+$/, ''),
  };
  const healthCache = new Map();
  const providerFailures = new Map();

  function circuitOpen(provider) {
    const state = providerFailures.get(provider);
    return Boolean(state && state.count >= 2 && Date.now() - state.lastFailedAt < 60_000);
  }

  function markProviderSuccess(provider) {
    providerFailures.delete(provider);
  }

  function markProviderFailure(provider) {
    const current = providerFailures.get(provider) || { count: 0, lastFailedAt: 0 };
    providerFailures.set(provider, { count: current.count + 1, lastFailedAt: Date.now() });
  }

  async function geocode(location, signal) {
    const query = String(location || '').trim();
    if (!query) throw new NetworkServiceError('location_required', 'Location is required.', { status: 400, retryable: false });
    const params = new URLSearchParams({ format: 'jsonv2', q: query, limit: '5', 'accept-language': 'zh-CN' });
    const response = await fetchResponse(fetchImpl, `${endpoints.nominatim}/search?${params}`, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, signal,
    }, { provider: 'nominatim' });
    const results = await response.json().catch(() => []);
    const place = Array.isArray(results) ? results[0] : null;
    if (!place || !Number.isFinite(Number(place.lat)) || !Number.isFinite(Number(place.lon))) {
      throw new NetworkServiceError('location_not_found', `No location matched “${query}”.`, { provider: 'nominatim', status: 404, retryable: false });
    }
    return {
      name: String(place.name || query),
      displayName: String(place.display_name || place.name || query),
      latitude: Number(place.lat),
      longitude: Number(place.lon),
      type: String(place.type || ''),
    };
  }

  async function weatherForecast(input = {}) {
    const days = clamp(input.days, 1, 16, 7);
    const place = await geocode(input.location, input.signal);
    const params = new URLSearchParams({
      latitude: String(place.latitude), longitude: String(place.longitude), timezone: 'auto', forecast_days: String(days),
      daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max,sunrise,sunset',
    });
    const response = await fetchResponse(fetchImpl, `${endpoints.openMeteo}/v1/forecast?${params}`, { signal: input.signal }, { provider: 'open-meteo' });
    const payload = await response.json();
    const daily = payload?.daily || {};
    const dates = Array.isArray(daily.time) ? daily.time : [];
    if (!dates.length) throw new NetworkServiceError('provider_invalid_response', 'Open-Meteo returned no forecast days.', { provider: 'open-meteo' });
    return {
      provider: 'open-meteo', fetchedAt: now().toISOString(), location: place, timezone: String(payload.timezone || ''),
      units: payload.daily_units || {},
      days: dates.map((date, index) => ({
        date, weatherCode: Number(daily.weather_code?.[index]), condition: weatherCodeLabel(daily.weather_code?.[index]),
        temperatureMax: daily.temperature_2m_max?.[index], temperatureMin: daily.temperature_2m_min?.[index],
        precipitationProbabilityMax: daily.precipitation_probability_max?.[index], windSpeedMax: daily.wind_speed_10m_max?.[index],
        sunrise: daily.sunrise?.[index], sunset: daily.sunset?.[index],
      })),
      sources: [
        { title: 'OpenStreetMap Nominatim', url: 'https://nominatim.openstreetmap.org/', role: 'location' },
        { title: 'Open-Meteo', url: 'https://open-meteo.com/', role: 'forecast' },
      ],
    };
  }

  async function exaRequest(method, params, signal) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    const initialize = await fetchResponse(fetchImpl, endpoints.exa, {
      method: 'POST', headers, signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'frakio-work', version: '1.0.0' } } }),
    }, { provider: 'exa' });
    ssePayload(await initialize.text());
    const sessionId = initialize.headers.get('mcp-session-id');
    if (!sessionId) throw new NetworkServiceError('provider_invalid_response', 'Exa did not create an MCP session.', { provider: 'exa' });
    const response = await fetchResponse(fetchImpl, endpoints.exa, {
      method: 'POST', signal,
      headers: { ...headers, 'Mcp-Session-Id': sessionId, 'MCP-Protocol-Version': MCP_PROTOCOL_VERSION },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method, params }),
    }, { provider: 'exa' });
    return ssePayload(await response.text());
  }

  async function exaSearch(query, numResults, signal) {
    if (circuitOpen('exa')) throw new NetworkServiceError('provider_circuit_open', 'Exa is temporarily paused after repeated failures.', { provider: 'exa', status: 503 });
    try {
      const result = await exaRequest('tools/call', { name: 'web_search_exa', arguments: { query, numResults, type: 'auto', livecrawl: 'fallback' } }, signal);
      const text = (result?.content || []).filter((item) => item?.type === 'text').map((item) => item.text).join('\n---\n');
      const results = parseExaSearchText(text).slice(0, numResults);
      if (!results.length) throw new NetworkServiceError('search_no_results', 'Search completed without usable results.', { provider: 'exa', status: 404, retryable: false });
      markProviderSuccess('exa');
      return { provider: 'exa', results };
    } catch (error) {
      if (error?.retryable !== false) markProviderFailure('exa');
      throw error;
    }
  }

  async function searxngSearch(query, numResults, signal) {
    if (!endpoints.searxng) throw new NetworkServiceError('provider_not_configured', 'SearXNG is not configured.', { provider: 'searxng', status: 503, retryable: false });
    if (circuitOpen('searxng')) throw new NetworkServiceError('provider_circuit_open', 'SearXNG is temporarily paused after repeated failures.', { provider: 'searxng', status: 503 });
    const params = new URLSearchParams({ q: query, format: 'json', language: 'all', safesearch: '1' });
    try {
      const response = await fetchResponse(fetchImpl, `${endpoints.searxng}/search?${params}`, { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, signal }, { provider: 'searxng' });
      const payload = await response.json();
      const results = (Array.isArray(payload?.results) ? payload.results : []).slice(0, numResults).map((item) => ({
        title: String(item.title || '').trim(), url: String(item.url || '').trim(), publishedAt: String(item.publishedDate || '').trim(),
        author: '', snippet: String(item.content || '').trim(),
      })).filter((item) => item.title && /^https?:\/\//i.test(item.url));
      if (!results.length) throw new NetworkServiceError('search_no_results', 'SearXNG returned no usable results.', { provider: 'searxng', status: 404, retryable: false });
      markProviderSuccess('searxng');
      return { provider: 'searxng', results };
    } catch (error) {
      if (error?.retryable !== false) markProviderFailure('searxng');
      throw error;
    }
  }

  async function webSearch(input = {}) {
    const query = String(input.query || '').trim();
    if (!query) throw new NetworkServiceError('query_required', 'Search query is required.', { status: 400, retryable: false });
    const numResults = clamp(input.numResults, 1, 10, 5);
    const attempts = [];
    for (const provider of [exaSearch, ...(endpoints.searxng ? [searxngSearch] : [])]) {
      try {
        const result = await provider(query, numResults, input.signal);
        return { provider: result.provider, query, fetchedAt: now().toISOString(), results: result.results, attempts };
      } catch (error) {
        attempts.push({ provider: error?.provider || 'unknown', code: error?.code || 'provider_unavailable' });
      }
    }
    throw new NetworkServiceError('all_search_providers_failed', 'All configured web search providers failed.', {
      provider: attempts.map((item) => item.provider).join(','),
      status: 503,
      details: { attempts },
      browserFallback: { recommended: true, reason: 'search_providers_failed', url: `https://www.google.com/search?q=${encodeURIComponent(query)}` },
    });
  }

  async function webRead(input = {}) {
    const target = await assertPublicWebUrl(input.url, lookup);
    const readerUrl = `${endpoints.jina}${target.toString()}`;
    const response = await fetchResponse(fetchImpl, readerUrl, {
      headers: { Accept: 'text/markdown', 'User-Agent': USER_AGENT }, signal: input.signal,
    }, { provider: 'jina' });
    const content = (await response.text()).trim();
    if (!content) throw new NetworkServiceError('read_empty', 'The webpage reader returned no content.', { provider: 'jina', status: 404, retryable: false });
    const title = content.match(/^Title:\s*(.*)$/mi)?.[1]?.trim() || target.hostname;
    return { provider: 'jina', url: target.toString(), title, content: content.slice(0, clamp(input.maxChars, 1000, 100000, 30000)), fetchedAt: now().toISOString() };
  }

  async function providerHealth(name, run, { refresh = false } = {}) {
    const cached = healthCache.get(name);
    if (!refresh && cached && Date.now() - Date.parse(cached.checkedAt) < 5 * 60 * 1000) return cached;
    const startedAt = Date.now();
    try {
      await run();
      const status = { ready: true, provider: name, detail: 'ready', latencyMs: Date.now() - startedAt, checkedAt: now().toISOString() };
      healthCache.set(name, status);
      return status;
    } catch (error) {
      const status = { ready: false, provider: name, detail: error?.code || 'provider_unavailable', latencyMs: Date.now() - startedAt, checkedAt: now().toISOString() };
      healthCache.set(name, status);
      return status;
    }
  }

  async function status({ refresh = false } = {}) {
    const [weather, webSearchStatus, webReadStatus] = await Promise.all([
      providerHealth('open-meteo', () => weatherForecast({ location: '广州市金沙洲', days: 1 }), { refresh }),
      providerHealth(endpoints.searxng ? 'exa/searxng' : 'exa', () => webSearch({ query: 'Frakio connectivity check', numResults: 1 }), { refresh }),
      providerHealth('jina', () => webRead({ url: 'https://example.com', maxChars: 1000 }), { refresh }),
    ]);
    return { onlineReadReady: webSearchStatus.ready || webReadStatus.ready, weather, webSearch: webSearchStatus, webRead: webReadStatus, checkedAt: now().toISOString() };
  }

  return { geocode, status, weatherForecast, webRead, webSearch };
}
