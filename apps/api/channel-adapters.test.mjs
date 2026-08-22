import test from 'node:test';
import assert from 'node:assert/strict';
import { createChannelAdapter, createChannelAdapterRegistry, DingTalkAdapter, DiscordAdapter, FeishuAdapter, MatrixAdapter, QQBotAdapter, SlackAdapter, WeComAdapter, WhatsAppAdapter } from './channels/adapters.mjs';

function response(payload) {
  return { ok: true, status: 200, async text() { return JSON.stringify(payload); } };
}

test('native Weixin adapter persists cursor and normalizes inbound messages', async () => {
  const state = { syncBuf: '', contextTokens: {} };
  const statuses = [];
  const messages = [];
  const account = { id: 'account-wx', channelId: 'channel-weixin', defaultAgentId: 'iris' };
  const store = {
    getChannelAccountState() { return { ...state, contextTokens: { ...state.contextTokens } }; },
    patchChannelAccountState(_id, patch) { Object.assign(state, patch); return state; },
    updateChannelAccountStatus(_id, status, patch) { statuses.push({ status, ...patch }); },
  };
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, options) => {
    calls += 1;
    if (String(url).includes('getupdates')) {
      if (calls === 1) return response({ ret: 0, get_updates_buf: 'cursor-1', msgs: [{ message_id: 7, from_user_id: 'wx-user', context_token: 'ctx-1', item_list: [{ type: 1, text_item: { text: '你好' } }] }] });
      return response({ ret: 0, get_updates_buf: 'cursor-2', msgs: [] });
    }
    if (String(url).includes('sendmessage')) return response({ ret: 0 });
    throw new Error(`unexpected ${url} ${options?.method || ''}`);
  };
  try {
    const adapter = createChannelAdapter({ account, channel: { type: 'weixin' }, credentials: { token: 'token', baseUrl: 'https://wx.test' }, runtimeStore: store, onMessage: async (message) => messages.push(message), onStatus: (status) => statuses.push({ status }) });
    await adapter.connect();
    await new Promise((resolve) => setTimeout(resolve, 25));
    await adapter.sendText('wx-user', '回复');
    await adapter.disconnect();
    assert.equal(messages[0].text, '你好');
    assert.equal(messages[0].externalConversationId, 'wx-user');
    assert.equal(state.syncBuf, 'cursor-2');
    assert.equal(state.contextTokens['wx-user'], 'ctx-1');
    assert.ok(statuses.some((item) => item.status === 'connected'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Weixin adapter stops immediately when the iLink session has expired', async () => {
  const statuses = [];
  const store = {
    getChannelAccountState() { return { syncBuf: '', contextTokens: {} }; },
    updateChannelAccountStatus(_id, status, patch) { statuses.push({ status, ...patch }); },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => response({ ret: -14, errmsg: 'expired' });
  try {
    const adapter = createChannelAdapter({ account: { id: 'account-wx-expired', channelId: 'channel-weixin', defaultAgentId: 'iris' }, channel: { type: 'weixin' }, credentials: { token: 'expired-token', baseUrl: 'https://wx.test' }, runtimeStore: store });
    await adapter.connect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await adapter.healthCheck()).status, 'disconnected');
    assert.equal(statuses.at(-1).status, 'degraded');
    assert.equal(statuses.at(-1).lastError, '微信会话已过期。');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('unsupported native adapters fail explicitly instead of falling back to Hermes', async () => {
  const adapter = createChannelAdapter({ account: { id: 'account-unknown', channelType: 'unknown' }, channel: { type: 'unknown' }, runtimeStore: {}, credentials: {} });
  await assert.rejects(() => adapter.connect(), (error) => error.code === 'CHANNEL_ADAPTER_UNAVAILABLE');
});

test('adapter registry removes a half-initialized adapter after connect failure', async () => {
  const account = { id: 'account-unsupported', channelId: 'channel-unsupported', channelType: 'unknown' };
  const registry = createChannelAdapterRegistry({
    runtimeStore: {
      getChannelAccount() { return account; },
      getChannel() { return { id: account.channelId, type: 'unknown', name: 'Unknown' }; },
    },
    getCredentials: async () => ({}),
  });
  await assert.rejects(() => registry.connect(account.id), (error) => error.code === 'CHANNEL_ADAPTER_UNAVAILABLE');
  assert.deepEqual(registry.listConnectedAccountIds(), []);
  assert.equal(registry.get(account.id), null);
});

test('Telegram adapter uses durable update offset and native sendMessage', async () => {
  const state = { offset: 0 };
  const messages = [];
  const store = {
    getChannelAccountState() { return state; },
    patchChannelAccountState(_id, patch) { Object.assign(state, patch); return state; },
    updateChannelAccountStatus() {},
  };
  const originalFetch = globalThis.fetch;
  let updates = true;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/getMe')) return response({ ok: true, result: { id: 1 } });
    if (String(url).includes('/getUpdates')) {
      if (updates) { updates = false; return response({ ok: true, result: [{ update_id: 10, message: { message_id: 3, chat: { id: 99, type: 'private' }, text: 'hello' } }] }); }
      return response({ ok: true, result: [] });
    }
    if (String(url).includes('/sendMessage')) return response({ ok: true, result: { message_id: 11 } });
    throw new Error(`unexpected ${url}`);
  };
  try {
    const adapter = createChannelAdapter({ account: { id: 'account-tg' }, channel: { type: 'telegram' }, credentials: { token: 'bot-token' }, runtimeStore: store, onMessage: async (message) => messages.push(message) });
    await adapter.connect();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await adapter.sendText('99', 'reply');
    await adapter.disconnect();
    assert.equal(messages[0].text, 'hello');
    assert.equal(state.offset, 11);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Feishu adapter normalizes official im.message.receive_v1 events', async () => {
  const messages = [];
  const adapter = new FeishuAdapter({ account: { id: 'account-fs' }, runtimeStore: {}, appId: 'app', appSecret: 'secret', onMessage: async (message) => messages.push(message) });
  await adapter.handleMessage({ sender: { sender_id: { open_id: 'ou-user' } }, message: { message_id: 'om-1', chat_id: 'oc-chat', chat_type: 'group', body: { content: JSON.stringify({ text: '飞书消息' }) } } });
  assert.equal(messages[0].externalConversationId, 'oc-chat');
  assert.equal(messages[0].externalMessageId, 'om-1');
  assert.equal(messages[0].conversationKind, 'group');
  assert.equal(messages[0].text, '飞书消息');
});

test('QQ Bot adapter preserves official reply targets for native outbound', async () => {
  const state = {};
  const messages = [];
  const store = {
    getChannelAccountState() { return state; },
    patchChannelAccountState(_id, patch) { Object.assign(state, patch); return state; },
  };
  const adapter = new QQBotAdapter({ account: { id: 'account-qq' }, runtimeStore: store, appId: 'app', appSecret: 'secret', onMessage: async (message) => messages.push(message) });
  await adapter.handleMessage({ messageId: 'qq-msg-1', content: 'QQ 消息', replyTarget: { scope: 'group', targetId: 'group-openid', msgId: 'qq-msg-1' } });
  assert.equal(messages[0].externalConversationId, 'group:group-openid');
  assert.equal(messages[0].conversationKind, 'group');
  assert.deepEqual(state.qqTargets['group:group-openid'], { scope: 'group', targetId: 'group-openid', msgId: 'qq-msg-1' });
});

test('Discord adapter maps DMs and guild channels into stable conversations', async () => {
  const state = {};
  const messages = [];
  const store = { getChannelAccountState() { return state; }, patchChannelAccountState(_id, patch) { Object.assign(state, patch); return state; } };
  const adapter = new DiscordAdapter({ account: { id: 'account-discord' }, runtimeStore: store, token: 'token', onMessage: async (message) => messages.push(message) });
  await adapter.handleMessage({ id: 'd-1', content: 'hello', guildId: null, channelId: 'dm-channel', author: { id: 'user-1', bot: false }, channel: {} });
  assert.equal(messages[0].externalConversationId, 'dm:user-1');
  assert.equal(state.discordTargets['dm:user-1'].channelId, 'dm-channel');
});

test('Slack adapter maps Socket Mode messages without pairing codes', async () => {
  const messages = [];
  const adapter = new SlackAdapter({ account: { id: 'account-slack' }, runtimeStore: {}, botToken: 'xoxb-test', appToken: 'xapp-test', onMessage: async (message) => messages.push(message) });
  await adapter.handleMessage({ channel: 'D123', channel_type: 'im', user: 'U123', ts: '1.2', text: 'slack hello' });
  assert.equal(messages[0].externalConversationId, 'D123');
  assert.equal(messages[0].conversationKind, 'direct');
});

test('Matrix adapter maps room timeline events with stable event IDs', async () => {
  const messages = [];
  const adapter = new MatrixAdapter({ account: { id: 'account-matrix' }, runtimeStore: {}, homeserver: 'https://matrix.test', accessToken: 'token', onMessage: async (message) => messages.push(message) });
  const event = { getType: () => 'm.room.message', getSender: () => '@user:test', getContent: () => ({ msgtype: 'm.text', body: 'matrix hello' }), getRoomId: () => '!room:test', getId: () => '$event' };
  const room = { roomId: '!room:test', name: 'Room', getJoinedMemberCount: () => 3 };
  await adapter.handleMessage(event, room);
  assert.equal(messages[0].externalConversationId, '!room:test');
  assert.equal(messages[0].externalMessageId, '$event');
  assert.equal(messages[0].conversationKind, 'group');
});

test('WhatsApp adapter accepts QR-linked messages without sender pairing', async () => {
  const messages = [];
  const adapter = new WhatsAppAdapter({ account: { id: 'account-wa' }, runtimeStore: {}, onMessage: async (message) => messages.push(message) });
  await adapter.handleMessage({ key: { id: 'wa-1', remoteJid: '15551234567@s.whatsapp.net', fromMe: false }, pushName: 'User', message: { conversation: 'whatsapp hello' } });
  assert.equal(messages[0].externalConversationId, '15551234567@s.whatsapp.net');
  assert.equal(messages[0].conversationKind, 'direct');
  assert.equal(messages[0].text, 'whatsapp hello');
});

test('DingTalk adapter stores reply context and accepts messages without pairing codes', async () => {
  const state = {};
  const messages = [];
  const acknowledgements = [];
  const store = {
    getChannelAccountState() { return state; },
    patchChannelAccountState(_id, patch) { Object.assign(state, patch); return state; },
  };
  const adapter = new DingTalkAdapter({ account: { id: 'account-ding' }, runtimeStore: store, clientId: 'client', clientSecret: 'secret', onMessage: async (message) => messages.push(message) });
  adapter.client = { socketCallBackResponse(messageId, payload) { acknowledgements.push({ messageId, payload }); } };
  await adapter.handleMessage({ headers: { messageId: 'stream-1' }, data: JSON.stringify({ msgId: 'ding-1', conversationId: 'cid-1', conversationType: '2', senderStaffId: 'user-1', sessionWebhook: 'https://ding.test/reply', sessionWebhookExpiredTime: Date.now() + 60_000, msgtype: 'text', text: { content: '钉钉消息' } }) });
  assert.equal(messages[0].externalConversationId, 'cid-1');
  assert.equal(messages[0].conversationKind, 'group');
  assert.equal(messages[0].text, '钉钉消息');
  assert.equal(state.dingtalkTargets['cid-1'].sessionWebhook, 'https://ding.test/reply');
  assert.equal(acknowledgements[0].messageId, 'stream-1');
});

test('DingTalk adapter sends through the stored official session webhook', async () => {
  const expiresAt = Date.now() + 60_000;
  const store = { getChannelAccountState() { return { dingtalkTargets: { 'cid-1': { sessionWebhook: 'https://ding.test/reply', expiresAt } } }; } };
  const adapter = new DingTalkAdapter({ account: { id: 'account-ding' }, runtimeStore: store, clientId: 'client', clientSecret: 'secret' });
  adapter.client = { async getAccessToken() { return 'access-token'; } };
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, options) => { request = { url, options }; return { ok: true, status: 200, async text() { return JSON.stringify({ processQueryKey: 'reply-1' }); } }; };
  try {
    assert.equal(await adapter.sendText('cid-1', '回复'), 'reply-1');
    assert.equal(request.url, 'https://ding.test/reply');
    assert.equal(request.options.headers['x-acs-dingtalk-access-token'], 'access-token');
    assert.deepEqual(JSON.parse(request.options.body), { msgtype: 'text', text: { content: '回复' } });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('WeCom adapter maps official WebSocket messages without secondary verification', async () => {
  const messages = [];
  const adapter = new WeComAdapter({ account: { id: 'account-wecom' }, runtimeStore: {}, botId: 'bot', secret: 'secret', onMessage: async (message) => messages.push(message) });
  await adapter.handleMessage({ headers: { req_id: 'req-1' }, body: { msgid: 'wecom-1', aibotid: 'bot', chattype: 'single', from: { userid: 'user-1' }, msgtype: 'text', text: { content: '企业微信消息' } } });
  assert.equal(messages[0].externalConversationId, 'user-1');
  assert.equal(messages[0].externalMessageId, 'wecom-1');
  assert.equal(messages[0].conversationKind, 'direct');
  assert.equal(messages[0].text, '企业微信消息');
});

test('WeCom adapter uses native proactive send for the mapped conversation', async () => {
  const sent = [];
  const adapter = new WeComAdapter({ account: { id: 'account-wecom' }, runtimeStore: {}, botId: 'bot', secret: 'secret' });
  adapter.authenticated = true;
  adapter.client = { async sendMessage(chatId, body) { sent.push({ chatId, body }); return { headers: { req_id: 'send-1' } }; } };
  assert.equal(await adapter.sendText('user-1', '回复'), 'send-1');
  assert.deepEqual(sent[0], { chatId: 'user-1', body: { msgtype: 'markdown', markdown: { content: '回复' } } });
});
