import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

async function startFakeHermesBridge(t, output) {
  const runs = new Map();
  let sequence = 0;
  const server = net.createServer((socket) => {
    let input = '';
    socket.on('data', (chunk) => {
      input += chunk.toString('utf8');
      const lineEnd = input.indexOf('\n');
      if (lineEnd < 0) return;
      const request = JSON.parse(input.slice(0, lineEnd));
      const action = request.action;
      let response = { ok: true };
      if (action === 'ping') {
        response = { ok: true, broker: { pid: process.pid }, workers: {}, worker_details: {} };
      } else if (action === 'chat') {
        const runId = `channel-run-${++sequence}`;
        runs.set(runId, true);
        response = { ok: true, run_id: runId, session_id: request.session_id, status: 'started' };
      } else if (action === 'get_output') {
        const runId = String(request.run_id || '');
        response = {
          ok: true,
          run_id: runId,
          status: 'complete',
          done: Boolean(runs.get(runId)),
          cursor: 1,
          event_cursor: 1,
          delta: '',
          output,
          events: [{ event: 'run.completed', run_id: runId, output }],
          result: { final_response: output },
        };
      }
      socket.end(`${JSON.stringify(response)}\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return `tcp://127.0.0.1:${server.address().port}`;
}

async function waitFor(predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for native channel run.');
}

async function startApp(t) {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-channel-native-api-'));
  const home = path.join(parent, '.frakio-work');
  const hermesHome = path.join(parent, '.hermes');
  await mkdir(home, { recursive: true });
  await mkdir(hermesHome, { recursive: true });
  process.env.FRAKIO_WORK_HOME = home;
  process.env.HERMES_HOME = hermesHome;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.HERMES_BIN = path.join(parent, 'missing-hermes');
  process.env.PORT = '0';
  const module = await import(`./server.mjs?channel-native-api=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await module.closeRuntimeServices();
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const session = await fetch(`${baseUrl}/api/session`);
  const cookie = session.headers.get('set-cookie')?.split(';')[0] || '';
  return { baseUrl, home, hermesHome, module, headers: { cookie, 'x-frakio-request': '1', 'content-type': 'application/json' } };
}

async function request(ctx, route, { method = 'GET', body } = {}) {
  const response = await fetch(`${ctx.baseUrl}${route}`, { method, headers: ctx.headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { response, data: await response.json() };
}

test('native channel API exposes the platform matrix and enforces account cardinality without verification codes', async (t) => {
  const ctx = await startApp(t);
  const capabilityResult = await request(ctx, '/api/channels/capabilities');
  assert.equal(capabilityResult.response.status, 200);
  const capabilities = capabilityResult.data.capabilities;
  assert.deepEqual(Object.keys(capabilities).sort(), ['dingtalk', 'discord', 'feishu', 'matrix', 'qqbot', 'slack', 'telegram', 'wecom', 'weixin', 'whatsapp']);
  assert.ok(Object.values(capabilities).every((item) => item.nativeAdapter === 'ready'));
  assert.equal(capabilities.weixin.accountMultiplicity, 'single');
  assert.equal(capabilities.whatsapp.supportsQrLogin, true);

  const agents = await request(ctx, '/api/agents');
  const agentId = agents.data.agents[0].id;
  assert.ok(agentId);

  await request(ctx, '/api/channels', { method: 'POST', body: { type: 'weixin', name: '微信' } });
  const firstWeixin = await request(ctx, '/api/channels/channel_weixin/accounts', { method: 'POST', body: { accountKey: 'wx-1', defaultAgentId: agentId, status: 'disconnected' } });
  assert.equal(firstWeixin.response.status, 201);
  const secondWeixin = await request(ctx, '/api/channels/channel_weixin/accounts', { method: 'POST', body: { accountKey: 'wx-2', defaultAgentId: agentId, status: 'disconnected', capabilities: { accountMultiplicity: 'multiple' } } });
  assert.equal(secondWeixin.response.status, 409);
  assert.equal(secondWeixin.data.code, 'CHANNEL_ACCOUNT_LIMIT');

  await request(ctx, '/api/channels', { method: 'POST', body: { type: 'telegram', name: 'Telegram' } });
  const firstTelegram = await request(ctx, '/api/channels/channel_telegram/accounts', { method: 'POST', body: { accountKey: 'tg-1', defaultAgentId: agentId, status: 'disconnected' } });
  const secondTelegram = await request(ctx, '/api/channels/channel_telegram/accounts', { method: 'POST', body: { accountKey: 'tg-2', defaultAgentId: agentId, status: 'disconnected' } });
  assert.equal(firstTelegram.response.status, 201);
  assert.equal(secondTelegram.response.status, 201);

  const pairing = await request(ctx, `/api/channel-accounts/${firstTelegram.data.account.id}/pairing`);
  assert.equal(pairing.data.pairing.verification, 'none');
  assert.equal('code' in pairing.data.pairing, false);
  assert.equal('verificationCode' in pairing.data.pairing, false);

  const dingTalk = await request(ctx, '/api/channel-accounts', { method: 'POST', body: { type: 'dingtalk', defaultAgentId: agentId, credentials: { clientId: 'ding-client' } } });
  assert.equal(dingTalk.response.status, 400);
  assert.equal(dingTalk.data.code, 'CHANNEL_CREDENTIAL_MISSING');
  const weCom = await request(ctx, '/api/channel-accounts', { method: 'POST', body: { type: 'wecom', defaultAgentId: agentId, credentials: { botId: 'wecom-bot' } } });
  assert.equal(weCom.response.status, 400);
  assert.equal(weCom.data.code, 'CHANNEL_CREDENTIAL_MISSING');
});

test('Weixin QR status polling sends the required iLink client version header', async (t) => {
  const ctx = await startApp(t);
  const nativeFetch = globalThis.fetch;
  let clientVersion = '';
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status')) {
      clientVersion = new Headers(init?.headers).get('ilink-app-clientversion') || '';
      return new Response(JSON.stringify({ status: 'wait' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return nativeFetch(input, init);
  };
  t.after(() => { globalThis.fetch = nativeFetch; });

  const result = await request(ctx, '/api/channel-auth/weixin/qrcode/status?qrcode=qr-test');
  assert.equal(result.response.status, 200);
  assert.equal(result.data.status, 'wait');
  assert.equal(clientVersion, '1');
});

test('Weixin QR confirmation uses a route outside the dynamic channel resource', async (t) => {
  const ctx = await startApp(t);
  const agents = await request(ctx, '/api/agents');
  const agentId = agents.data.agents[0].id;
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/ilink/bot/getupdates')) return new Response(JSON.stringify({ ret: -14 }), { status: 200, headers: { 'content-type': 'application/json' } });
    return nativeFetch(input, init);
  };
  t.after(() => { globalThis.fetch = nativeFetch; });

  const first = await request(ctx, '/api/channel-auth/weixin/connect', { method: 'POST', body: { accountId: 'wx-first', token: 'token-first', defaultAgentId: agentId } });
  assert.equal(first.response.status, 201);
  assert.equal(first.data.pairing.verification, 'none');
  const second = await request(ctx, '/api/channel-auth/weixin/connect', { method: 'POST', body: { accountId: 'wx-reconnected', token: 'token-reconnected', defaultAgentId: agentId } });
  assert.equal(second.response.status, 201);
  assert.equal(second.data.account.id, first.data.account.id);
  assert.equal(second.data.account.accountKey, 'wx-reconnected');
  const channels = await request(ctx, '/api/channels');
  const weixin = channels.data.channels.find((channel) => channel.type === 'weixin');
  assert.equal(weixin.accounts.length, 1);
  assert.equal(weixin.accounts[0].defaultAgentId, agentId);
});

test('closing runtime services stops native channel polling', async (t) => {
  const ctx = await startApp(t);
  const agents = await request(ctx, '/api/agents');
  const agentId = agents.data.agents[0].id;
  const nativeFetch = globalThis.fetch;
  let pollingStarted = false;
  let pollingAborted = false;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/ilink/bot/getupdates')) {
      pollingStarted = true;
      await new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          pollingAborted = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
      return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200 });
    }
    return nativeFetch(input, init);
  };
  t.after(() => { globalThis.fetch = nativeFetch; });

  const connected = await request(ctx, '/api/channel-auth/weixin/connect', {
    method: 'POST',
    body: { accountId: 'wx-close-runtime', token: 'test-token', defaultAgentId: agentId },
  });
  assert.equal(connected.response.status, 201, JSON.stringify(connected.data));
  await waitFor(() => pollingStarted);
  await Promise.race([
    ctx.module.closeRuntimeServices(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('channel polling did not stop')), 5000)),
  ]);
  assert.equal(pollingAborted, true);
});

test('a failed native channel does not block an ordinary Thread reply', async (t) => {
  const previousEndpoint = process.env.HERMES_AGENT_BRIDGE_ENDPOINT;
  const bridgeEndpoint = await startFakeHermesBridge(t, '普通会话仍然可用');
  process.env.HERMES_AGENT_BRIDGE_ENDPOINT = bridgeEndpoint;
  t.after(() => {
    if (previousEndpoint === undefined) delete process.env.HERMES_AGENT_BRIDGE_ENDPOINT;
    else process.env.HERMES_AGENT_BRIDGE_ENDPOINT = previousEndpoint;
  });

  const ctx = await startApp(t);
  const nativeFetch = globalThis.fetch;
  let channelPollObserved = false;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/ilink/bot/getupdates')) {
      channelPollObserved = true;
      return new Response(JSON.stringify({ ret: -14 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return nativeFetch(input, init);
  };
  t.after(() => { globalThis.fetch = nativeFetch; });

  const agents = await request(ctx, '/api/agents');
  const agentId = agents.data.agents[0].id;
  const model = (await request(ctx, '/api/models', {
    method: 'POST',
    body: { name: 'Channel isolation model', provider: 'Local', kind: 'local', protocol: 'OpenAI Compatible', apiMode: 'chat_completions', baseUrl: 'http://127.0.0.1:1234/v1', model: 'test-model', models: ['test-model'] },
  })).data.model;
  const patched = await request(ctx, `/api/agents/${agentId}`, {
    method: 'PATCH',
    body: { model: `${model.id}::test-model`, runtimePolicy: { defaultRuntimeId: 'hermes', allowedRuntimeIds: ['hermes'], defaultHarnessId: 'hermes' } },
  });
  assert.equal(patched.response.status, 200);

  const connected = await request(ctx, '/api/channel-auth/weixin/connect', {
    method: 'POST',
    body: { accountId: 'wx-failed-channel', token: 'test-token', defaultAgentId: agentId },
  });
  assert.equal(connected.response.status, 201, JSON.stringify(connected.data));
  await waitFor(() => channelPollObserved);

  const created = await request(ctx, '/api/conversations', { method: 'POST', body: { title: '普通会话隔离', primaryAgentId: agentId } });
  assert.equal(created.response.status, 200, JSON.stringify(created.data));
  const run = await request(ctx, `/api/threads/${created.data.thread.id}/runs`, {
    method: 'POST',
    body: { message: '频道失败后请继续回复', selectedAgents: [agentId], targetAgentId: agentId, turnId: 'channel-failure-isolation' },
  });
  assert.equal(run.response.status, 202, JSON.stringify(run.data));
  await waitFor(async () => {
    const state = JSON.parse(await readFile(path.join(ctx.home, 'data', 'workbench-state.json'), 'utf8'));
    const thread = state.threads.find((item) => item.id === created.data.thread.id);
    return thread?.messages.some((message) => message.content === '普通会话仍然可用') ? thread : null;
  });
});

test('external messages create one visible Frakio Thread and reuse it for the same conversation', async (t) => {
  const ctx = await startApp(t);
  const agents = await request(ctx, '/api/agents');
  const agentId = agents.data.agents[0].id;
  await request(ctx, '/api/channels', { method: 'POST', body: { type: 'telegram', name: 'Telegram' } });
  const created = await request(ctx, '/api/channels/channel_telegram/accounts', { method: 'POST', body: { accountKey: 'bot-thread-test', defaultAgentId: agentId, status: 'disconnected' } });
  const accountId = created.data.account.id;
  for (const [messageId, text] of [['external-1', '第一条外部消息'], ['external-2', '第二条外部消息']]) {
    await request(ctx, `/api/channels/channel_telegram/accounts/${accountId}/events`, { method: 'POST', body: { externalConversationId: 'chat-stable', externalMessageId: messageId, conversationKind: 'direct', conversationTitle: '外部测试会话', text } });
  }

  const state = JSON.parse(await readFile(path.join(ctx.home, 'data', 'workbench-state.json'), 'utf8'));
  const externalThreads = state.threads.filter((thread) => thread.source === 'external_channel' && thread.channelAccountId === accountId && thread.externalConversationId === 'chat-stable');
  assert.equal(externalThreads.length, 1);
  assert.equal(externalThreads[0].title, '外部测试会话');
  assert.equal(externalThreads[0].defaultAgentId, agentId);
  const conversations = await request(ctx, '/api/conversations');
  assert.equal(conversations.data.conversations.some((thread) => thread.id === externalThreads[0].id), true);
});

test('native Weixin inbound messages complete through a Frakio Thread and deliver the reply', async (t) => {
  const previousEndpoint = process.env.HERMES_AGENT_BRIDGE_ENDPOINT;
  const bridgeEndpoint = await startFakeHermesBridge(t, 'Frakio 频道回复');
  process.env.HERMES_AGENT_BRIDGE_ENDPOINT = bridgeEndpoint;
  t.after(() => {
    if (previousEndpoint === undefined) delete process.env.HERMES_AGENT_BRIDGE_ENDPOINT;
    else process.env.HERMES_AGENT_BRIDGE_ENDPOINT = previousEndpoint;
  });

  const ctx = await startApp(t);
  const nativeFetch = globalThis.fetch;
  let pollCount = 0;
  let outbound = null;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/ilink/bot/getupdates')) {
      pollCount += 1;
      const body = pollCount === 1
        ? { ret: 0, get_updates_buf: '', msgs: [{ from_user_id: 'wx-user', message_id: 'wx-in-1', context_token: 'ctx-1', item_list: [{ type: 1, text_item: { text: '来自微信的测试消息' } }] }] }
        : { ret: 0, get_updates_buf: '', msgs: [] };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/ilink/bot/sendmessage')) {
      outbound = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ ret: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return nativeFetch(input, init);
  };
  t.after(() => { globalThis.fetch = nativeFetch; });

  const agents = await request(ctx, '/api/agents');
  const agentId = agents.data.agents[0].id;
  const model = (await request(ctx, '/api/models', {
    method: 'POST',
    body: { name: 'Channel integration model', provider: 'Local', kind: 'local', protocol: 'OpenAI Compatible', apiMode: 'chat_completions', baseUrl: 'http://127.0.0.1:1234/v1', model: 'test-model', models: ['test-model'] },
  })).data.model;
  const patched = await request(ctx, `/api/agents/${agentId}`, {
    method: 'PATCH',
    body: { model: `${model.id}::test-model`, runtimePolicy: { defaultRuntimeId: 'hermes', allowedRuntimeIds: ['hermes'], defaultHarnessId: 'hermes' } },
  });
  assert.equal(patched.response.status, 200);

  const connected = await request(ctx, '/api/channel-auth/weixin/connect', {
    method: 'POST',
    body: { accountId: 'wx-integration', token: 'test-token', defaultAgentId: agentId },
  });
  assert.equal(connected.response.status, 201, JSON.stringify(connected.data));
  assert.equal(connected.data.pairing.verification, 'none');
  const accountId = connected.data.account.id;
  const thread = await waitFor(async () => {
    const state = JSON.parse(await readFile(path.join(ctx.home, 'data', 'workbench-state.json'), 'utf8'));
    return state.threads.find((item) => item.source === 'external_channel' && item.channelAccountId === accountId && item.externalConversationId === 'wx-user');
  });
  const completed = await waitFor(async () => {
    const state = JSON.parse(await readFile(path.join(ctx.home, 'data', 'workbench-state.json'), 'utf8'));
    const current = state.threads.find((item) => item.id === thread.id);
    return current?.messages.some((message) => message.content === 'Frakio 频道回复') ? current : null;
  });
  assert.equal(completed.defaultAgentId, agentId);
  assert.ok(outbound);
  assert.equal(outbound.msg.to_user_id, 'wx-user');
  assert.equal(outbound.msg.context_token, 'ctx-1');
  assert.equal(outbound.msg.item_list[0].text_item.text, 'Frakio 频道回复');

  const disconnected = await request(ctx, `/api/channels/${connected.data.account.channelId}/accounts/${accountId}/disconnect`, { method: 'POST' });
  assert.equal(disconnected.response.status, 200);
});

test('Hermes channel credentials migrate once and are never used as a runtime fallback', async (t) => {
  const ctx = await startApp(t);
  await request(ctx, '/api/agents');
  const statePath = path.join(ctx.home, 'data', 'workbench-state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.agents[0].profileName = 'legacy-channel';
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

  const profileDir = path.join(ctx.hermesHome, 'profiles', 'legacy-channel');
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(profileDir, '.env'), 'TELEGRAM_BOT_TOKEN=legacy-token-once\n', 'utf8');

  const firstMigration = await request(ctx, '/api/channels/migrate/hermes', { method: 'POST' });
  assert.equal(firstMigration.response.status, 200);
  assert.equal(firstMigration.data.imported, 1);
  assert.equal(firstMigration.data.alreadyMigrated, false);
  const account = firstMigration.data.accounts[0];
  assert.equal(account.status, 'disconnected');

  const secretsPath = path.join(ctx.home, 'data', 'model-secrets.json');
  const migratedSecrets = JSON.parse(await readFile(secretsPath, 'utf8'));
  assert.equal(migratedSecrets.channelMigrationVersion, 1);
  assert.equal(migratedSecrets.channels[account.credentialRef].token, 'legacy-token-once');

  await writeFile(path.join(profileDir, '.env'), 'TELEGRAM_BOT_TOKEN=changed-after-migration\n', 'utf8');
  const secondMigration = await request(ctx, '/api/channels/migrate/hermes', { method: 'POST' });
  assert.equal(secondMigration.response.status, 200);
  assert.equal(secondMigration.data.alreadyMigrated, true);
  assert.equal(secondMigration.data.imported, 0);
  const unchangedSecrets = JSON.parse(await readFile(secretsPath, 'utf8'));
  assert.equal(unchangedSecrets.channels[account.credentialRef].token, 'legacy-token-once');

  delete unchangedSecrets.channels[account.credentialRef];
  await writeFile(secretsPath, `${JSON.stringify(unchangedSecrets, null, 2)}\n`, 'utf8');
  const connection = await request(ctx, `/api/channels/${account.channelId}/accounts/${account.id}/connect`, { method: 'POST' });
  assert.equal(connection.response.status, 500);
  assert.match(connection.data.error, /token/i);
});
