import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlatformRouter } from './platform-router.mjs';

test('platform doctor reports only active Agent Reach backends', async () => {
  const router = createPlatformRouter({
    now: () => new Date('2026-08-22T00:00:00.000Z'),
    execFileImpl: async (command, args) => {
      assert.equal(command, 'agent-reach');
      assert.deepEqual(args, ['doctor', '--json']);
      return { stdout: JSON.stringify({ github: { status: 'ok', active_backend: 'gh CLI' }, twitter: { status: 'off', active_backend: null } }) };
    },
  });
  const status = await router.doctor();
  assert.equal(status.ready, true);
  assert.deepEqual(status.channels, [{ id: 'github', backend: 'gh CLI' }]);
});

test('GitHub platform search uses structured gh JSON output', async () => {
  const router = createPlatformRouter({
    execFileImpl: async (command, args) => {
      assert.equal(command, 'gh');
      assert.deepEqual(args.slice(0, 3), ['search', 'repos', 'frakio work']);
      return { stdout: JSON.stringify([{ fullName: 'MadsGao/frakio-work', description: 'Workbench', url: 'https://github.com/MadsGao/frakio-work', updatedAt: '2026-08-21T00:00:00Z', stargazersCount: 204 }]) };
    },
  });
  const result = await router.search({ platform: 'github', query: 'frakio work', limit: 2 });
  assert.equal(result.backend, 'gh-cli');
  assert.equal(result.results[0].metadata.stars, 204);
});

test('Bilibili platform search normalizes public API results', async () => {
  const router = createPlatformRouter({
    fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: { result: [{ title: '<em class="keyword">AI</em> Agent', bvid: 'BV123', description: 'Demo', pubdate: 1780410053, author: 'Creator', play: 10, duration: '03:00' }] } }), { status: 200 }),
  });
  const result = await router.search({ platform: 'bilibili', query: 'AI Agent' });
  assert.equal(result.results[0].title, 'AI Agent');
  assert.equal(result.results[0].url, 'https://www.bilibili.com/video/BV123');
});

test('Agent Reach active backend is used for login-backed platform search', async () => {
  const calls = [];
  const router = createPlatformRouter({
    execFileImpl: async (command, args) => {
      calls.push([command, args]);
      if (command === 'agent-reach') return { stdout: JSON.stringify({ reddit: { status: 'ok', active_backend: 'OpenCLI' } }) };
      assert.equal(command, 'opencli');
      assert.deepEqual(args, ['reddit', 'search', 'local agents', '-f', 'yaml']);
      return { stdout: '- title: Local agent discussion\n  url: https://www.reddit.com/r/LocalLLaMA/comments/abc/local_agents\n  description: Browser-backed result\n  author: user1\n' };
    },
  });
  const result = await router.search({ platform: 'reddit', query: 'local agents', limit: 3 });
  assert.equal(result.backend, 'agent-reach:OpenCLI');
  assert.equal(result.results[0].title, 'Local agent discussion');
  assert.equal(result.results[0].author, 'user1');
  assert.equal(calls.length, 2);
});

test('unsupported platforms return a browser-routable backend error', async () => {
  const router = createPlatformRouter({ execFileImpl: async () => ({ stdout: '{}' }) });
  await assert.rejects(() => router.search({ platform: 'twitter', query: 'Frakio' }), (error) => {
    assert.equal(error.code, 'platform_backend_unavailable');
    assert.equal(error.browserFallback.recommended, true);
    assert.match(error.browserFallback.url, /^https:\/\/x\.com\/search\?/);
    return true;
  });
});
