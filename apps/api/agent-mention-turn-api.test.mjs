import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function closeServer(server, sockets = new Set()) {
  for (const socket of sockets) socket.destroy();
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function startMentionBridge(t, profiles = {}) {
  const chats = [];
  let runSequence = 0;
  const profileCalls = new Map();
  const runs = new Map();
  const sockets = new Set();
  const server = net.createServer((socket) => {
    let input = '';
    socket.on('data', (chunk) => {
      input += chunk.toString('utf8');
      const lineEnd = input.indexOf('\n');
      if (lineEnd < 0) return;
      const request = JSON.parse(input.slice(0, lineEnd));
      let response;
      if (request.action === 'ping') {
        response = { ok: true, broker: { pid: process.pid }, workers: {}, worker_details: {} };
      } else if (request.action === 'chat') {
        runSequence += 1;
        const runId = `mention-run-${runSequence}`;
        chats.push({ runId, profile: request.profile, message: request.message, sessionId: request.session_id, conversationHistory: request.conversation_history || [] });
        const profile = profiles[request.profile] || {};
        const callIndex = profileCalls.get(request.profile) || 0;
        profileCalls.set(request.profile, callIndex + 1);
        const output = Array.isArray(profile.output) ? profile.output[Math.min(callIndex, profile.output.length - 1)] : profile.output;
        const delayPolls = Array.isArray(profile.delayPolls) ? profile.delayPolls[Math.min(callIndex, profile.delayPolls.length - 1)] : profile.delayPolls;
        const fallbackOutput = request.profile === 'iris' ? '@Victor 请接着说明。' : '收到，我是 Victor。';
        runs.set(runId, { profile: request.profile, output: Object.hasOwn(profile, 'output') ? output : fallbackOutput, delayPolls: Number(delayPolls || 0), polls: 0 });
        response = { ok: true, run_id: runId, session_id: request.session_id, status: 'started' };
      } else if (request.action === 'get_output') {
        const run = runs.get(request.run_id);
        run.polls += 1;
        const output = run?.output || '';
        if (run.polls <= run.delayPolls) {
          response = { ok: true, run_id: request.run_id, status: 'running', done: false, cursor: 0, event_cursor: 0, delta: '', output: '', events: [], result: {} };
          socket.end(`${JSON.stringify(response)}\n`);
          return;
        }
        response = {
          ok: true,
          run_id: request.run_id,
          status: 'complete',
          done: true,
          cursor: output ? 1 : 0,
          event_cursor: 1,
          delta: '',
          output,
          events: [{ event: 'run.completed', run_id: request.run_id, output }],
          result: { final_response: output },
        };
      } else {
        response = { ok: false, error: `Unsupported fake action: ${request.action}` };
      }
      socket.end(`${JSON.stringify(response)}\n`);
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.unref();
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  server.unref();
  t.after(() => closeServer(server, sockets));
  return { endpoint: `tcp://127.0.0.1:${server.address().port}`, chats };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for Agent mention turn.');
}

test('Chat routes each mentioned Agent once, then permits one explicit structured re-entry', async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-agent-mention-turn-'));
  const home = path.join(parent, '.frakio-work');
  const hermesHome = path.join(parent, '.hermes');
  await mkdir(path.join(home, 'data'), { recursive: true });
  for (const profile of ['iris', 'kai', 'victor', 'max']) {
    const profileHome = path.join(hermesHome, 'profiles', profile);
    await mkdir(profileHome, { recursive: true });
    await writeFile(path.join(profileHome, 'profile.yaml'), `name: ${profile[0].toUpperCase()}${profile.slice(1)}\nrole: Test Agent\n`);
    await writeFile(path.join(profileHome, 'config.yaml'), '{}\n');
  }

  const bridge = await startMentionBridge(t, {
    'iris-2': { output: '@Kai @Victor @Max 请分别确认。' },
    kai: { output: 'Kai 已完成首次确认。' },
    victor: { output: 'Victor 已完成首次确认。' },
    'max-2': { output: '@Kai @Victor 请再次确认。', delayPolls: 20 },
  });
  process.env.FRAKIO_WORK_HOME = home;
  process.env.HERMES_HOME = hermesHome;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.HERMES_AGENT_BRIDGE_ENDPOINT = bridge.endpoint;
  process.env.PORT = '0';

  const module = await import(`./server.mjs?agent-mention-turn=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  server.unref();
  t.after(() => closeServer(server));

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const sessionResponse = await fetch(`${baseUrl}/api/session`);
  const cookie = sessionResponse.headers.get('set-cookie')?.split(';')[0];
  const headers = { cookie, 'x-frakio-request': '1', 'content-type': 'application/json' };
  assert.equal((await fetch(`${baseUrl}/api/hermes-bootstrap/import`, { method: 'POST', headers })).status, 200);
  const modelResponse = await fetch(`${baseUrl}/api/models`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'Local test model',
      provider: 'Local',
      kind: 'local',
      protocol: 'OpenAI Compatible',
      apiMode: 'chat_completions',
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'test-model',
      models: ['test-model'],
    }),
  });
  assert.equal(modelResponse.status, 200);
  const model = (await modelResponse.json()).model;
  for (const agentId of ['iris', 'kai', 'victor', 'max']) {
    assert.equal((await fetch(`${baseUrl}/api/agents/${agentId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        model: `${model.id}::test-model`,
        runtimePolicy: { defaultRuntimeId: 'hermes', allowedRuntimeIds: ['hermes'], defaultHarnessId: 'hermes' },
      }),
    })).status, 200);
  }
  const conversationResponse = await fetch(`${baseUrl}/api/conversations`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'Mention routing', primaryAgentId: 'iris' }),
  });
  const { thread } = await conversationResponse.json();
  const rootResponse = await fetch(`${baseUrl}/api/threads/${thread.id}/runs`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      message: '请 Iris 让 Kai、Victor、Max 确认。',
      selectedAgents: ['iris'],
      targetAgentId: 'iris',
      turnId: 'turn-agent-mention',
    }),
  });
  assert.equal(rootResponse.status, 202, JSON.stringify(await rootResponse.clone().json().catch(() => ({}))));
  assert.equal((await rootResponse.json()).turnId, 'turn-agent-mention');

  const maxRunning = await waitFor(async () => {
    const response = await fetch(`${baseUrl}/api/threads/${thread.id}`).then((item) => item.json());
    return response.thread.activeRunAgentId === 'max'
      && response.thread.messages.some((message) => message.agentId === 'kai')
      && response.thread.messages.some((message) => message.agentId === 'victor')
      ? response.thread
      : null;
  });
  assert.equal(maxRunning.messages.filter((message) => message.agentId === 'kai').length, 1);
  const rejectedHandoff = await fetch(`${baseUrl}/api/threads/${thread.id}/handoffs`, { method: 'POST', headers, body: JSON.stringify({ targetAgentId: 'kai', reason: '需要复核' }) });
  assert.equal(rejectedHandoff.status, 400);
  const handoff = { targetAgentId: 'kai', objective: '复核金沙洲坐标是否正确。', reason: 'Max 需要确认天气定位。' };
  assert.equal((await fetch(`${baseUrl}/api/threads/${thread.id}/handoffs`, { method: 'POST', headers, body: JSON.stringify(handoff) })).status, 202);
  assert.equal((await fetch(`${baseUrl}/api/threads/${thread.id}/handoffs`, { method: 'POST', headers, body: JSON.stringify(handoff) })).status, 202);

  const completed = await waitFor(async () => {
    const response = await fetch(`${baseUrl}/api/threads/${thread.id}`).then((item) => item.json());
    return response.thread.runStatus === 'idle' && response.thread.messages.filter((message) => message.agentId === 'kai').length === 2 ? response.thread : null;
  });
  assert.deepEqual(bridge.chats.map((chat) => chat.profile), ['iris-2', 'kai', 'victor', 'max-2', 'kai']);
  assert.deepEqual(completed.selectedAgents.sort(), ['iris', 'kai', 'max', 'victor']);
  assert.equal(completed.messages.filter((message) => message.agentId === 'user').length, 1);
  assert.equal(completed.messages.some((message) => message.agentId === 'user' && message.content.startsWith('群聊系统：')), false);
  assert.equal(completed.messages.filter((message) => message.agentId === 'victor').length, 1);
  assert.equal(completed.messages.filter((message) => message.agentId === 'max').length, 1);
  assert.equal(completed.messages.filter((message) => message.agentId === 'kai').length, 2);
  const iris = completed.messages.find((message) => message.agentId === 'iris');
  const max = completed.messages.find((message) => message.agentId === 'max');
  const kaiReplies = completed.messages.filter((message) => message.agentId === 'kai');
  assert.equal(iris.handoffs.length, 3);
  assert.equal(max.handoffs.filter((item) => item.targetAgentId === 'kai').length, 1);
  assert.equal(kaiReplies[1].parentMessageId, max.id);
  assert.equal(kaiReplies[1].routeReason, 'structured_handoff');
  assert.equal(kaiReplies[1].handoff.objective, handoff.objective);
  assert.equal(completed.activeRunGroup.routes.filter((route) => route.targetAgentId === 'kai').length, 2);
  assert.equal(completed.activeRunGroup.routes.filter((route) => route.reason === 'structured_handoff').length, 1);
  assert.equal(completed.runStatus, 'idle');

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(bridge.chats.map((chat) => chat.profile), ['iris-2', 'kai', 'victor', 'max-2', 'kai']);

  const eventText = await fetch(`${baseUrl}/api/threads/${thread.id}/turns/turn-agent-mention/events`, {
    headers: { cookie },
  }).then((response) => response.text());
  const events = eventText
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
  assert.equal(events.filter((event) => event.event === 'run.started').length, 5);
  assert.equal(events.filter((event) => event.event === 'run.completed').length, 5);
  assert.equal(events.filter((event) => event.event === 'turn.completed').length, 1);
  assert.deepEqual(events.filter((event) => event.event === 'run.started').map((event) => event.agentId), ['iris', 'kai', 'victor', 'max', 'kai']);

  const irisHomeResponse = await fetch(`${baseUrl}/api/agents/iris/home-thread`);
  const irisHome = await irisHomeResponse.json();
  const kaiHome = await fetch(`${baseUrl}/api/agents/kai/home-thread`).then((response) => response.json());
  assert.equal(irisHomeResponse.status, 200);
  assert.equal(irisHome.thread.threadKind, 'home');
  assert.equal(irisHome.thread.ownerAgentId, 'iris');
  assert.ok(irisHome.thread.id !== kaiHome.thread.id);
  assert.equal((await fetch(`${baseUrl}/api/agents/iris/home-thread`).then((response) => response.json())).thread.id, irisHome.thread.id);
  const exchanges = await fetch(`${baseUrl}/api/agent-exchanges?agentId=iris`).then((response) => response.json());
  assert.ok(exchanges.exchanges.some((exchange) => exchange.sourceAgentId === 'iris' && exchange.targetAgentId === 'kai' && exchange.status === 'completed'));
  const kaiHomeThread = await fetch(`${baseUrl}/api/threads/${kaiHome.thread.id}`).then((response) => response.json());
  assert.ok(kaiHomeThread.thread.messages.some((message) => message.routeReason === 'agent_exchange'));
  const inbox = await fetch(`${baseUrl}/api/inbox`).then((response) => response.json());
  assert.ok(inbox.items.some((item) => item.type === 'agent_exchange'));

  const finalCursor = Math.max(...events.map((event) => Number(event.cursor || 0)));
  const replayAfterCompletion = await fetch(`${baseUrl}/api/threads/${thread.id}/turns/turn-agent-mention/events?cursor=${finalCursor}`, {
    headers: { cookie },
  });
  assert.equal(replayAfterCompletion.status, 200);
  assert.equal(await replayAfterCompletion.text(), '');
});

test('home handoff runs in the target home and returns a source-owned summary', async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'frakio-home-exchange-'));
  const home = path.join(parent, '.frakio-work');
  const hermesHome = path.join(parent, '.hermes');
  await mkdir(path.join(home, 'data'), { recursive: true });
  for (const profile of ['iris', 'max']) {
    const profileHome = path.join(hermesHome, 'profiles', profile);
    await mkdir(profileHome, { recursive: true });
    await writeFile(path.join(profileHome, 'profile.yaml'), `name: ${profile[0].toUpperCase()}${profile.slice(1)}\nrole: Test Agent\n`);
    await writeFile(path.join(profileHome, 'config.yaml'), '{}\n');
  }
  const bridge = await startMentionBridge(t, {
    iris: { output: ['Iris 已收到任务。', 'Iris 总结：Max 已确认双视图方案可以落地。', 'Iris 已发起失败链路验收。', 'Iris 已发起用户通知验收。', 'Iris 总结：Max 已直接通知用户。'], delayPolls: [8, 0, 8, 8, 0] },
    'iris-2': { output: ['Iris 已收到任务。', 'Iris 总结：Max 已确认双视图方案可以落地。', 'Iris 已发起失败链路验收。', 'Iris 已发起用户通知验收。', 'Iris 总结：Max 已直接通知用户。'], delayPolls: [8, 0, 8, 8, 0] },
    max: { output: ['Max 的内部决策：双视图方案可以落地。', '', 'Max 面向用户的通知。'], delayPolls: [0, 0, 8] },
    'max-2': { output: ['Max 的内部决策：双视图方案可以落地。', '', 'Max 面向用户的通知。'], delayPolls: [0, 0, 8] },
  });
  process.env.FRAKIO_WORK_HOME = home;
  process.env.HERMES_HOME = hermesHome;
  process.env.FRAKIO_WORK_DISABLE_AUTOSTART = '1';
  process.env.FRAKIO_WORK_SKIP_MCP_RUNTIME_CHECK = '1';
  process.env.HERMES_AGENT_BRIDGE_ENDPOINT = bridge.endpoint;
  process.env.PORT = '0';

  const module = await import(`./server.mjs?home-exchange=${Date.now()}-${Math.random()}`);
  const app = await module.createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  server.unref();
  t.after(() => closeServer(server));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const sessionResponse = await fetch(`${baseUrl}/api/session`);
  const cookie = sessionResponse.headers.get('set-cookie')?.split(';')[0];
  const headers = { cookie, 'x-frakio-request': '1', 'content-type': 'application/json' };
  assert.equal((await fetch(`${baseUrl}/api/hermes-bootstrap/import`, { method: 'POST', headers })).status, 200);
  const model = (await (await fetch(`${baseUrl}/api/models`, {
    method: 'POST', headers,
    body: JSON.stringify({ name: 'Home exchange model', provider: 'Local', kind: 'local', protocol: 'OpenAI Compatible', apiMode: 'chat_completions', baseUrl: 'http://127.0.0.1:1234/v1', model: 'test-model', models: ['test-model'] }),
  })).json()).model;
  for (const agentId of ['iris', 'max']) {
    assert.equal((await fetch(`${baseUrl}/api/agents/${agentId}`, {
      method: 'PATCH', headers,
      body: JSON.stringify({ model: `${model.id}::test-model`, runtimePolicy: { defaultRuntimeId: 'hermes', allowedRuntimeIds: ['hermes'], defaultHarnessId: 'hermes' } }),
    })).status, 200);
  }
  const irisHome = (await (await fetch(`${baseUrl}/api/agents/iris/home-thread`)).json()).thread;
  const maxHome = (await (await fetch(`${baseUrl}/api/agents/max/home-thread`)).json()).thread;
  const root = await fetch(`${baseUrl}/api/threads/${irisHome.id}/runs`, {
    method: 'POST', headers,
    body: JSON.stringify({ message: '请和 Max 讨论双视图方案。', targetAgentId: 'iris', selectedAgents: ['iris'], turnId: 'home-exchange-turn' }),
  });
  assert.equal(root.status, 202, JSON.stringify(await root.clone().json().catch(() => ({}))));
  const active = await waitFor(async () => {
    const snapshot = await fetch(`${baseUrl}/api/threads/${irisHome.id}`).then((response) => response.json());
    return snapshot.thread?.runStatus === 'running' ? snapshot.thread : null;
  });
  const handoffResponse = await fetch(`${baseUrl}/api/agent-handoffs`, {
    method: 'POST', headers,
    body: JSON.stringify({ runId: active.activeRunId, sourceAgentId: 'iris', targetAgentId: 'max', objective: '评估双视图方案。', reason: '需要 Max 做最终判断。' }),
  });
  assert.equal(handoffResponse.status, 202, await handoffResponse.text());
  const startedSnapshot = await waitFor(async () => {
    const snapshot = await fetch(`${baseUrl}/api/threads/${irisHome.id}`).then((response) => response.json());
    return snapshot.thread?.messages?.some((message) => message.messageKind === 'exchange_started') ? snapshot.thread : null;
  });
  assert.ok(startedSnapshot.messages.some((message) => message.messageKind === 'exchange_started'));
  const completed = await waitFor(async () => {
    const snapshot = await fetch(`${baseUrl}/api/threads/${irisHome.id}`).then((response) => response.json());
    const exchanges = await fetch(`${baseUrl}/api/agent-exchanges`).then((response) => response.json());
    return snapshot.thread?.runStatus === 'idle' && exchanges.exchanges?.some((exchange) => exchange.status === 'completed' && exchange.messages?.length >= 2) ? snapshot.thread : null;
  }, 10000).catch(async (error) => {
    const debug = await fetch(`${baseUrl}/api/agent-exchanges`).then((response) => response.json());
    throw new Error(`${error.message} ${JSON.stringify({ chats: bridge.chats, exchanges: debug.exchanges })}`);
  });
  const maxSnapshot = await fetch(`${baseUrl}/api/threads/${maxHome.id}`).then((response) => response.json());
  const targetMessages = maxSnapshot.thread.messages.filter((message) => message.exchangeId);
  assert.ok(targetMessages.some((message) => message.messageKind === 'exchange_received' && message.content === 'Message from Iris'));
  assert.equal(targetMessages.some((message) => message.content.includes('评估双视图方案')), false);
  assert.equal(targetMessages.some((message) => message.agentId === 'max' && message.content.includes('Max 的内部决策')), false);
  const exchange = (await (await fetch(`${baseUrl}/api/agent-exchanges`)).json()).exchanges[0];
  assert.equal(exchange.sourceHomeThreadId, irisHome.id);
  assert.equal(exchange.targetHomeThreadId, maxHome.id);
  assert.equal(exchange.status, 'completed');
  assert.ok(exchange.messages.some((message) => message.fromAgentId === 'iris' && message.toAgentId === 'max'));
  assert.ok(exchange.messages.some((message) => message.fromAgentId === 'max' && message.toAgentId === 'iris' && message.content.includes('Max 的内部决策')));
  const summary = completed.messages.find((message) => message.routeReason === 'agent_exchange_summary' && message.agentId === 'iris');
  assert.equal(summary.agentId, 'iris');
  assert.equal(summary.messageKind, 'normal');
  assert.equal(summary.content, 'Iris 总结：Max 已确认双视图方案可以落地。');
  const summaryChat = bridge.chats.find((chat) => chat.message.includes('正在向用户汇报一次已经完成的内部通讯'));
  assert.match(summaryChat.sessionId, /^exchange-summary-/);
  assert.deepEqual(summaryChat.conversationHistory, []);
  assert.match(summaryChat.message, /目标 Agent 只有：Max/);
  assert.equal(completed.messages.some((message) => message.content === 'Max 的内部决策：双视图方案可以落地。'), false);
  const events = await (await fetch(`${baseUrl}/api/agent-exchanges/${exchange.id}/events`)).json();
  assert.equal(events.events.length, 2);

  const failedRoot = await fetch(`${baseUrl}/api/threads/${irisHome.id}/runs`, {
    method: 'POST', headers,
    body: JSON.stringify({ message: '请联系 Max 验收空回复失败链路。', targetAgentId: 'iris', selectedAgents: ['iris'], turnId: 'home-exchange-failure-turn' }),
  });
  assert.equal(failedRoot.status, 202, JSON.stringify(await failedRoot.clone().json().catch(() => ({}))));
  const failedActive = await waitFor(async () => {
    const snapshot = await fetch(`${baseUrl}/api/threads/${irisHome.id}`).then((response) => response.json());
    return snapshot.thread?.runStatus === 'running' && snapshot.thread.activeRunTurnId === 'home-exchange-failure-turn' ? snapshot.thread : null;
  });
  const failedHandoff = await fetch(`${baseUrl}/api/agent-handoffs`, {
    method: 'POST', headers,
    body: JSON.stringify({ runId: failedActive.activeRunId, sourceAgentId: 'iris', targetAgentId: 'max', objective: '只测试空回复。', reason: '验证通讯失败状态。' }),
  });
  assert.equal(failedHandoff.status, 202, await failedHandoff.text());
  const failedExchange = await waitFor(async () => {
    const exchanges = await fetch(`${baseUrl}/api/agent-exchanges`).then((response) => response.json());
    return exchanges.exchanges?.find((item) => item.id !== exchange.id && item.status === 'failed') || null;
  }, 10000);
  assert.match(failedExchange.error, /没有返回有效回复/);
  assert.equal(failedExchange.messages.length, 1);
  const failedSource = await fetch(`${baseUrl}/api/threads/${irisHome.id}`).then((response) => response.json());
  assert.ok(failedSource.thread.messages.some((message) => message.exchangeId === failedExchange.id && message.messageKind === 'exchange_started'));
  assert.ok(failedSource.thread.messages.some((message) => message.exchangeId === failedExchange.id && message.messageKind === 'exchange_result' && /没有返回有效回复/.test(message.content)));

  await waitFor(async () => {
    const snapshot = await fetch(`${baseUrl}/api/threads/${irisHome.id}`).then((response) => response.json());
    return snapshot.thread?.runStatus === 'idle' ? snapshot.thread : null;
  });
  const notifyRoot = await fetch(`${baseUrl}/api/threads/${irisHome.id}/runs`, {
    method: 'POST', headers,
    body: JSON.stringify({ message: '请联系 Max 验收主动通知用户。', targetAgentId: 'iris', selectedAgents: ['iris'], turnId: 'home-exchange-notify-turn' }),
  });
  assert.equal(notifyRoot.status, 202, JSON.stringify(await notifyRoot.clone().json().catch(() => ({}))));
  const notifyActive = await waitFor(async () => {
    const snapshot = await fetch(`${baseUrl}/api/threads/${irisHome.id}`).then((response) => response.json());
    return snapshot.thread?.runStatus === 'running' && snapshot.thread.activeRunTurnId === 'home-exchange-notify-turn' ? snapshot.thread : null;
  });
  const notifyHandoff = await fetch(`${baseUrl}/api/agent-handoffs`, {
    method: 'POST', headers,
    body: JSON.stringify({ runId: notifyActive.activeRunId, sourceAgentId: 'iris', targetAgentId: 'max', objective: '请直接通知用户。', reason: '验证主动通知能力。' }),
  });
  assert.equal(notifyHandoff.status, 202, await notifyHandoff.text());
  const notifyExchange = await waitFor(async () => {
    const exchanges = await fetch(`${baseUrl}/api/agent-exchanges`).then((response) => response.json());
    return exchanges.exchanges?.find((item) => item.id !== exchange.id && item.id !== failedExchange.id && item.status === 'running') || null;
  });
  const notifyResponse = await waitFor(async () => {
    const response = await fetch(`${baseUrl}/api/agent-exchanges/${notifyExchange.id}/notify`, { method: 'POST', headers, body: '{}' });
    return response.status === 202 ? response : null;
  });
  assert.equal(notifyResponse.status, 202);
  await waitFor(async () => {
    const exchanges = await fetch(`${baseUrl}/api/agent-exchanges`).then((response) => response.json());
    return exchanges.exchanges?.find((item) => item.id === notifyExchange.id && item.status === 'completed') || null;
  }, 10000);
  const notifiedTarget = await fetch(`${baseUrl}/api/threads/${maxHome.id}`).then((response) => response.json());
  assert.ok(notifiedTarget.thread.messages.some((message) => message.exchangeId === notifyExchange.id && message.messageKind === 'agent_user_notification' && message.content === 'Max 面向用户的通知。'));
});
