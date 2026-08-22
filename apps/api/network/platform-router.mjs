import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { NetworkServiceError } from './service.mjs';

const execFileDefault = promisify(execFileCallback);
const BILIBILI_SEARCH_URL = 'https://api.bilibili.com/x/web-interface/search/type';

function platformSearchUrl(platform, query) {
  const encoded = encodeURIComponent(query);
  const routes = {
    github: `https://github.com/search?q=${encoded}&type=repositories`,
    twitter: `https://x.com/search?q=${encoded}&src=typed_query`,
    x: `https://x.com/search?q=${encoded}&src=typed_query`,
    reddit: `https://www.reddit.com/search/?q=${encoded}`,
    linkedin: `https://www.linkedin.com/search/results/all/?keywords=${encoded}`,
    instagram: `https://www.instagram.com/explore/search/keyword/?q=${encoded}`,
    facebook: `https://www.facebook.com/search/top?q=${encoded}`,
    youtube: `https://www.youtube.com/results?search_query=${encoded}`,
    xiaohongshu: `https://www.xiaohongshu.com/search_result?keyword=${encoded}`,
    小红书: `https://www.xiaohongshu.com/search_result?keyword=${encoded}`,
  };
  return routes[platform] || `https://www.google.com/search?q=${encodeURIComponent(`${query} site:${platform}`)}`;
}

function parseStructuredOutput(stdout, platform) {
  const text = String(stdout || '').trim();
  if (!text) return [];
  let value;
  try { value = JSON.parse(text); }
  catch {
    try { value = YAML.parse(text); }
    catch (error) { throw new NetworkServiceError('platform_invalid_response', `${platform} returned invalid structured output.`, { provider: platform, cause: error }); }
  }
  if (Array.isArray(value)) return value;
  for (const key of ['results', 'items', 'posts', 'notes', 'videos', 'users', 'data']) {
    if (Array.isArray(value?.[key])) return value[key];
    if (value?.[key] && typeof value[key] === 'object') {
      const nested = Object.values(value[key]).find(Array.isArray);
      if (nested) return nested;
    }
  }
  return value && typeof value === 'object' ? [value] : [];
}

function normalizeCliResults(platform, rows) {
  return rows.map((item) => {
    const authorValue = item.author || item.user || item.owner || item.username || item.screen_name || item.up_name || '';
    const author = typeof authorValue === 'object' ? String(authorValue.name || authorValue.username || authorValue.handle || '') : String(authorValue || '');
    const id = String(item.id || item.note_id || item.post_id || item.tweet_id || item.bvid || item.video_id || '');
    let url = String(item.url || item.link || item.permalink || item.share_url || item.web_url || '');
    if (url.startsWith('/')) url = platform === 'reddit' ? `https://www.reddit.com${url}` : url;
    if (!url && platform === 'twitter' && id) url = `https://x.com/${author.replace(/^@/, '') || 'i'}/status/${id}`;
    if (!url && platform === 'youtube' && id) url = `https://www.youtube.com/watch?v=${id}`;
    const title = String(item.title || item.name || item.full_text || item.text || item.content || item.description || '').replace(/\s+/g, ' ').trim();
    const snippet = String(item.description || item.summary || item.content || item.text || item.full_text || '').replace(/\s+/g, ' ').trim();
    return {
      title: title.slice(0, 500) || `${platform} ${id}`.trim(),
      url,
      snippet: snippet.slice(0, 3000),
      publishedAt: String(item.publishedAt || item.published_at || item.created_at || item.createdAt || item.date || ''),
      author,
      metadata: { id },
    };
  }).filter((item) => item.title && /^https?:\/\//i.test(item.url));
}

function cleanMarkup(value) {
  return String(value || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim();
}

function limitValue(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(10, Math.max(1, Math.round(number))) : 5;
}

function commandError(error, platform) {
  const missing = error?.code === 'ENOENT';
  return new NetworkServiceError(
    missing ? 'platform_backend_unavailable' : 'platform_search_failed',
    missing ? `${platform} search backend is not installed.` : `${platform} search backend failed.`,
    { provider: platform, status: missing ? 503 : 502, cause: error },
  );
}

export function createPlatformRouter(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const execFileImpl = options.execFileImpl || execFileDefault;
  const webSearch = options.webSearch;
  const webRead = options.webRead;
  const now = options.now || (() => new Date());
  let cachedDoctor = null;

  async function doctor({ refresh = false } = {}) {
    if (!refresh && cachedDoctor && Date.now() - Date.parse(cachedDoctor.checkedAt) < 5 * 60 * 1000) return cachedDoctor;
    const startedAt = Date.now();
    try {
      const { stdout } = await execFileImpl('agent-reach', ['doctor', '--json'], { timeout: 15000, maxBuffer: 1024 * 1024 });
      const channels = JSON.parse(String(stdout || '{}'));
      const ready = Object.entries(channels).filter(([, value]) => value?.status === 'ok' && value?.active_backend).map(([id, value]) => ({ id, backend: String(value.active_backend) }));
      cachedDoctor = { ready: ready.length > 0, provider: 'agent-reach', detail: ready.length ? 'ready' : 'no_platform_backends', latencyMs: Date.now() - startedAt, checkedAt: now().toISOString(), channels: ready };
      return cachedDoctor;
    } catch (error) {
      cachedDoctor = { ready: false, provider: 'agent-reach', detail: error?.code === 'ENOENT' ? 'agent_reach_missing' : 'platform_probe_failed', latencyMs: Date.now() - startedAt, checkedAt: now().toISOString(), channels: [] };
      return cachedDoctor;
    }
  }

  async function githubSearch(query, limit) {
    try {
      const { stdout } = await execFileImpl('gh', ['search', 'repos', query, '--limit', String(limit), '--json', 'fullName,description,url,updatedAt,stargazersCount'], { timeout: 20000, maxBuffer: 2 * 1024 * 1024 });
      return JSON.parse(String(stdout || '[]')).map((item) => ({
        title: String(item.fullName || ''), url: String(item.url || ''), snippet: String(item.description || ''),
        publishedAt: String(item.updatedAt || ''), author: String(item.fullName || '').split('/')[0] || '', metadata: { stars: Number(item.stargazersCount || 0) },
      }));
    } catch (error) {
      throw commandError(error, 'github');
    }
  }

  async function bilibiliSearch(query, limit, signal) {
    const params = new URLSearchParams({ search_type: 'video', keyword: query, page: '1', page_size: String(limit) });
    let response;
    try {
      response = await fetchImpl(`${BILIBILI_SEARCH_URL}?${params}`, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 Frakio-Work', Referer: 'https://search.bilibili.com/' }, signal });
    } catch (error) {
      throw new NetworkServiceError('platform_search_failed', 'Bilibili search request failed.', { provider: 'bilibili', status: 503, cause: error });
    }
    if (!response.ok) throw new NetworkServiceError('platform_search_failed', `Bilibili returned HTTP ${response.status}.`, { provider: 'bilibili' });
    const payload = await response.json();
    if (payload?.code !== 0 || !Array.isArray(payload?.data?.result)) throw new NetworkServiceError('platform_invalid_response', 'Bilibili returned no search result list.', { provider: 'bilibili' });
    return payload.data.result.slice(0, limit).map((item) => ({
      title: cleanMarkup(item.title), url: item.bvid ? `https://www.bilibili.com/video/${item.bvid}` : String(item.arcurl || ''),
      snippet: cleanMarkup(item.description), publishedAt: item.pubdate ? new Date(Number(item.pubdate) * 1000).toISOString() : '',
      author: String(item.author || ''), metadata: { bvid: String(item.bvid || ''), views: Number(item.play || 0), duration: String(item.duration || '') },
    })).filter((item) => item.title && item.url);
  }

  async function routedCliSearch(platform, query, limit, backend) {
    let command;
    let args;
    const lowerBackend = String(backend || '').toLowerCase();
    if (lowerBackend.includes('opencli')) {
      command = 'opencli';
      args = [platform, 'search', query, '-f', 'yaml'];
    } else if (platform === 'twitter' && lowerBackend.includes('twitter')) {
      command = 'twitter';
      args = ['search', query, '-n', String(limit), '--json'];
    } else if (platform === 'reddit' && lowerBackend.includes('rdt')) {
      command = 'rdt';
      args = ['search', query, '--limit', String(limit), '--yaml'];
    } else if (platform === 'youtube' && lowerBackend.includes('yt-dlp')) {
      command = 'yt-dlp';
      args = ['--dump-json', `ytsearch${limit}:${query}`];
    } else {
      throw new NetworkServiceError('platform_backend_unavailable', `${platform} backend ${backend} does not expose a stable Frakio search adapter.`, { provider: platform, status: 503 });
    }
    try {
      const { stdout } = await execFileImpl(command, args, { timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
      const rows = command === 'yt-dlp'
        ? String(stdout || '').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
        : parseStructuredOutput(stdout, platform);
      return normalizeCliResults(platform, rows).slice(0, limit);
    } catch (error) {
      if (error instanceof NetworkServiceError) throw error;
      throw commandError(error, platform);
    }
  }

  async function search(input = {}) {
    const platform = String(input.platform || '').trim().toLowerCase();
    const query = String(input.query || '').trim();
    const limit = limitValue(input.limit);
    if (!platform) throw new NetworkServiceError('platform_required', 'Platform is required.', { status: 400, retryable: false });
    if (!query) throw new NetworkServiceError('query_required', 'Platform search query is required.', { status: 400, retryable: false });
    let results;
    let backend;
    try {
      if (['github', 'gh'].includes(platform)) {
        results = await githubSearch(query, limit);
        backend = 'gh-cli';
      } else if (['bilibili', 'b站', 'bili'].includes(platform)) {
        results = await bilibiliSearch(query, limit, input.signal);
        backend = 'bilibili-public-api';
      } else if (platform === 'v2ex' && typeof webSearch === 'function') {
        const searched = await webSearch({ query: `${query} site:v2ex.com`, numResults: limit, signal: input.signal });
        results = searched.results;
        backend = `${searched.provider}:site-search`;
      } else if (['rss', 'atom'].includes(platform) && /^https?:\/\//i.test(query) && typeof webRead === 'function') {
        const read = await webRead({ url: query, maxChars: input.maxChars || 30000, signal: input.signal });
        results = [{ title: read.title, url: read.url, snippet: read.content, publishedAt: '', author: '' }];
        backend = read.provider;
      } else {
        const availability = await doctor();
        const normalizedPlatform = platform === 'x' ? 'twitter' : platform;
        const channel = availability.channels.find((item) => item.id === normalizedPlatform);
        if (!channel) throw new NetworkServiceError('platform_backend_unavailable', `${platform} has no active Agent Reach backend.`, { provider: platform, status: 503 });
        results = await routedCliSearch(normalizedPlatform, query, limit, channel.backend);
        backend = `agent-reach:${channel.backend}`;
      }
    } catch (error) {
      if (error instanceof NetworkServiceError) {
        error.browserFallback ||= { recommended: true, reason: error.code || 'platform_search_failed', url: platformSearchUrl(platform, query) };
        throw error;
      }
      throw error;
    }
    if (!results.length) throw new NetworkServiceError('search_no_results', `${platform} returned no usable results.`, { provider: backend, status: 404, retryable: false });
    return { platform, backend, query, fetchedAt: now().toISOString(), results: results.slice(0, limit) };
  }

  return { doctor, search };
}
