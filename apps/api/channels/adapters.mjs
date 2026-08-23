import { randomBytes, randomUUID } from 'node:crypto';

const DEFAULT_WEIXIN_BASE_URL = 'https://ilinkai.weixin.qq.com';
const DEFAULT_CHANNEL_VERSION = 'frakio-work-channel/1';

// Channel SDKs are optional at runtime. Loading them only when an account is
// connected keeps a missing platform package from taking down Frakio sessions.
async function loadChannelSdk(packageName) {
  try {
    return await import(packageName);
  } catch (error) {
    throw Object.assign(new Error(`频道 Adapter 依赖未安装：${packageName}`), {
      code: 'CHANNEL_ADAPTER_DEPENDENCY_MISSING',
      packageName,
      cause: error,
    });
  }
}

function clean(value, limit = 2000) {
  return String(value ?? '').trim().slice(0, limit);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
  });
}

function wechatUin() {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString('base64');
}

async function requestJson(url, { method = 'GET', body, token, timeoutMs = 15000, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abortParent = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', abortParent, { once: true });
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) {
    headers.authorization = `Bearer ${token}`;
    headers.authorizationtype = 'ilink_bot_token';
    headers['x-wechat-uin'] = wechatUin();
  }
  try {
    const response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 1000) }; }
    if (!response.ok) throw Object.assign(new Error(`Channel API ${response.status}`), { status: response.status, data });
    return data;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abortParent);
  }
}

function extractText(message) {
  for (const item of message?.item_list || []) {
    if (Number(item?.type) === 1 && item?.text_item?.text) return String(item.text_item.text);
    if (Number(item?.type) === 3 && item?.voice_item?.text) return String(item.voice_item.text);
  }
  return '';
}

/**
 * Transport-neutral contract used by Frakio. Adapters own credentials,
 * cursors, retries and platform payloads; the rest of the app only sees
 * normalized inbound events and sendText.
 */
export class ChannelAdapter {
  constructor({ account, runtimeStore, onMessage, onStatus }) {
    this.account = account;
    this.runtimeStore = runtimeStore;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
  }
  async connect() { throw new Error('Adapter connect is not implemented.'); }
  async disconnect() {}
  async healthCheck() { return { status: 'disconnected' }; }
  async sendText() { throw new Error('Adapter sendText is not implemented.'); }
}

export class WeixinAdapter extends ChannelAdapter {
  constructor(options) {
    super(options);
    this.token = clean(options.token);
    this.baseUrl = clean(options.baseUrl) || DEFAULT_WEIXIN_BASE_URL;
    this.abortController = null;
    this.running = false;
  }

  endpoint(pathname) { return new URL(pathname, this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`).toString(); }

  async connect() {
    if (this.running) return { status: 'connected', adapter: 'weixin-ilink' };
    if (!this.token) throw Object.assign(new Error('微信账号凭据为空。'), { code: 'CHANNEL_CREDENTIAL_MISSING' });
    this.abortController = new AbortController();
    this.running = true;
    this.runtimeStore.updateChannelAccountStatus(this.account.id, 'connected', { lastError: '' });
    this.onStatus?.('connected');
    void this.pollLoop(this.abortController.signal);
    return { status: 'connected', adapter: 'weixin-ilink' };
  }

  async disconnect() {
    this.abortController?.abort();
    this.abortController = null;
    this.running = false;
    this.onStatus?.('disconnected');
    return { status: 'disconnected', adapter: 'weixin-ilink' };
  }

  async healthCheck() {
    return { status: this.running ? 'connected' : 'disconnected', adapter: 'weixin-ilink' };
  }

  async pollLoop(signal) {
    let state = this.runtimeStore.getChannelAccountState(this.account.id);
    let cursor = clean(state.syncBuf, 100000);
    let failures = 0;
    while (!signal.aborted) {
      try {
        const payload = await requestJson(this.endpoint('ilink/bot/getupdates'), {
          method: 'POST', token: this.token, timeoutMs: 40000, signal,
          body: { get_updates_buf: cursor, base_info: { channel_version: DEFAULT_CHANNEL_VERSION } },
        });
        if (payload.ret && payload.ret !== 0 || payload.errcode && payload.errcode !== 0) {
          const code = Number(payload.errcode ?? payload.ret);
          if (code === -14) throw Object.assign(new Error('微信会话已过期。'), { code: 'CHANNEL_SESSION_EXPIRED' });
          throw new Error(payload.errmsg || '微信长轮询失败。');
        }
        failures = 0;
        if (payload.get_updates_buf) {
          cursor = String(payload.get_updates_buf);
          state = this.runtimeStore.patchChannelAccountState(this.account.id, { syncBuf: cursor });
        }
        for (const message of payload.msgs || []) await this.handleMessage(message);
        // A mocked or cached transport can resolve synchronously. Yield once
        // so disconnects, timers and the renderer event loop are not starved.
        await new Promise((resolve) => setImmediate(resolve));
      } catch (error) {
        if (signal.aborted) break;
        if (error?.code === 'CHANNEL_SESSION_EXPIRED') {
          const message = error.message || '微信会话已过期。';
          this.running = false;
          this.abortController = null;
          this.runtimeStore.updateChannelAccountStatus(this.account.id, 'degraded', { lastError: message });
          this.onStatus?.('degraded', message);
          break;
        }
        failures += 1;
        const message = error?.message || String(error);
        this.runtimeStore.updateChannelAccountStatus(this.account.id, failures >= 3 ? 'degraded' : 'connected', { lastError: message.slice(0, 500) });
        this.onStatus?.(failures >= 3 ? 'degraded' : 'connected', message);
        try { await sleep(failures >= 3 ? 30000 : 2000, signal); } catch { break; }
      }
    }
  }

  async handleMessage(message) {
    const conversationId = clean(message?.group_id || message?.from_user_id, 500);
    const text = extractText(message);
    if (!conversationId || !text) return;
    const state = this.runtimeStore.getChannelAccountState(this.account.id);
    const contextTokens = { ...(state.contextTokens || {}) };
    if (message.context_token) contextTokens[conversationId] = String(message.context_token);
    this.runtimeStore.patchChannelAccountState(this.account.id, { contextTokens });
    await this.onMessage?.({
      channelAccountId: this.account.id,
      externalConversationId: conversationId,
      externalMessageId: clean(message.message_id || message.client_id || `${message.seq || ''}:${message.create_time_ms || ''}`),
      conversationKind: message.group_id ? 'group' : 'direct',
      text,
      payload: message,
    });
  }

  async sendText(conversationId, text) {
    const state = this.runtimeStore.getChannelAccountState(this.account.id);
    const contextToken = clean(state.contextTokens?.[conversationId], 10000);
    if (!contextToken) throw Object.assign(new Error('微信会话尚未建立 context_token。'), { code: 'CHANNEL_CONTEXT_MISSING' });
    const clientId = `frakio-${randomUUID()}`;
    await requestJson(this.endpoint('ilink/bot/sendmessage'), {
      method: 'POST', token: this.token, timeoutMs: 30000,
      body: { base_info: { channel_version: DEFAULT_CHANNEL_VERSION }, msg: {
        from_user_id: '', to_user_id: conversationId, client_id: clientId,
        message_type: 2, message_state: 2, context_token: contextToken,
        item_list: [{ type: 1, text_item: { text: String(text) } }],
      } },
    });
    return clientId;
  }
}

export class TelegramAdapter extends ChannelAdapter {
  constructor(options) {
    super(options);
    this.token = clean(options.token);
    this.abortController = null;
    this.running = false;
  }

  endpoint(method) { return `https://api.telegram.org/bot${this.token}/${method}`; }

  async telegram(method, body, timeoutMs = 15000, signal) {
    const result = await requestJson(this.endpoint(method), { method: 'POST', body, timeoutMs, signal });
    if (!result.ok) throw new Error(result.description || `Telegram ${method} failed.`);
    return result.result;
  }

  async connect() {
    if (this.running) return { status: 'connected', adapter: 'telegram-bot-api' };
    if (!this.token) throw Object.assign(new Error('Telegram Bot Token 为空。'), { code: 'CHANNEL_CREDENTIAL_MISSING' });
    await this.telegram('getMe', {}, 10000);
    this.abortController = new AbortController();
    this.running = true;
    this.runtimeStore.updateChannelAccountStatus(this.account.id, 'connected', { lastError: '' });
    void this.pollLoop(this.abortController.signal);
    return { status: 'connected', adapter: 'telegram-bot-api' };
  }

  async disconnect() {
    this.abortController?.abort();
    this.abortController = null;
    this.running = false;
    return { status: 'disconnected', adapter: 'telegram-bot-api' };
  }

  async pollLoop(signal) {
    const state = this.runtimeStore.getChannelAccountState(this.account.id);
    let offset = Number(state.offset || 0);
    let failures = 0;
    while (!signal.aborted) {
      try {
        const updates = await this.telegram('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] }, 40000, signal);
        failures = 0;
        for (const update of updates || []) {
          offset = Math.max(offset, Number(update.update_id || 0) + 1);
          this.runtimeStore.patchChannelAccountState(this.account.id, { offset });
          const message = update.message;
          const text = clean(message?.text || message?.caption);
          const conversationId = clean(message?.chat?.id);
          if (!conversationId || !text) continue;
          await this.onMessage?.({ channelAccountId: this.account.id, externalConversationId: conversationId, externalMessageId: clean(message.message_id || update.update_id), conversationKind: message.chat?.type === 'private' ? 'direct' : 'group', text, payload: update });
        }
        await new Promise((resolve) => setImmediate(resolve));
      } catch (error) {
        if (signal.aborted) break;
        failures += 1;
        this.runtimeStore.updateChannelAccountStatus(this.account.id, failures >= 3 ? 'degraded' : 'connected', { lastError: String(error.message || error).slice(0, 500) });
        try { await sleep(failures >= 3 ? 30000 : 2000, signal); } catch { break; }
      }
    }
  }

  async sendText(conversationId, text) {
    return this.telegram('sendMessage', { chat_id: conversationId, text: String(text) });
  }
}

function feishuText(message) {
  const raw = String(message?.body?.content || '');
  try {
    const content = JSON.parse(raw);
    return clean(content?.text || content?.title || raw);
  } catch {
    return clean(raw);
  }
}

export class FeishuAdapter extends ChannelAdapter {
  constructor(options) {
    super(options);
    this.appId = clean(options.appId);
    this.appSecret = clean(options.appSecret);
    this.encryptKey = clean(options.encryptKey);
    this.verificationToken = clean(options.verificationToken);
    this.domainName = options.domain === 'lark' ? 'lark' : 'feishu';
    this.domain = null;
    this.client = null;
    this.wsClient = null;
    this.running = false;
  }

  async connect() {
    if (this.running) return { status: 'connected', adapter: 'feishu-websocket' };
    if (!this.appId || !this.appSecret) throw Object.assign(new Error('飞书 App ID 或 App Secret 为空。'), { code: 'CHANNEL_CREDENTIAL_MISSING' });
    const Lark = await loadChannelSdk('@larksuiteoapi/node-sdk');
    this.domain = this.domainName === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu;
    this.client = new Lark.Client({ appId: this.appId, appSecret: this.appSecret, appType: Lark.AppType.SelfBuild, domain: this.domain });
    const dispatcher = new Lark.EventDispatcher({ encryptKey: this.encryptKey || undefined, verificationToken: this.verificationToken || undefined }).register({
      'im.message.receive_v1': async (event) => this.handleMessage(event),
    });
    this.wsClient = new Lark.WSClient({ appId: this.appId, appSecret: this.appSecret, domain: this.domain, loggerLevel: Lark.LoggerLevel.error, autoReconnect: true });
    this.running = true;
    this.runtimeStore.updateChannelAccountStatus(this.account.id, 'connected', { lastError: '' });
    this.onStatus?.('connected');
    Promise.resolve(this.wsClient.start({ eventDispatcher: dispatcher })).catch((error) => {
      if (!this.running) return;
      this.runtimeStore.updateChannelAccountStatus(this.account.id, 'degraded', { lastError: String(error.message || error).slice(0, 500) });
      this.onStatus?.('degraded', error.message || String(error));
    });
    return { status: 'connected', adapter: 'feishu-websocket' };
  }

  async disconnect() {
    this.running = false;
    this.wsClient?.close();
    this.wsClient = null;
    this.client = null;
    return { status: 'disconnected', adapter: 'feishu-websocket' };
  }

  async handleMessage(event) {
    const message = event?.message || {};
    const sender = event?.sender || {};
    const text = feishuText(message);
    const conversationId = clean(message.chat_id || sender?.sender_id?.open_id);
    const messageId = clean(message.message_id);
    if (!text || !conversationId || !messageId) return;
    await this.onMessage?.({ channelAccountId: this.account.id, externalConversationId: conversationId, externalMessageId: messageId, conversationKind: message.chat_type === 'p2p' ? 'direct' : 'group', conversationTitle: message.chat_id || '', text, payload: event });
  }

  async sendText(conversationId, text) {
    if (!this.client) throw Object.assign(new Error('飞书账号尚未连接。'), { code: 'CHANNEL_NOT_CONNECTED' });
    const result = await this.client.im.message.create({ params: { receive_id_type: conversationId.startsWith('oc_') ? 'chat_id' : 'open_id' }, data: { receive_id: conversationId, msg_type: 'text', content: JSON.stringify({ text: String(text) }) } });
    if (result?.code) throw new Error(result.msg || `Feishu send failed: ${result.code}`);
    return result?.data?.message_id || '';
  }
}

class ChannelStateKVStore {
  constructor(runtimeStore, accountId) { this.runtimeStore = runtimeStore; this.accountId = accountId; }
  snapshot() { return this.runtimeStore.getChannelAccountState(this.accountId).qqKv || {}; }
  get(key) {
    const entry = this.snapshot()[key];
    if (!entry) return undefined;
    if (entry.expiresAt && entry.expiresAt <= Date.now()) { this.delete(key); return undefined; }
    return entry.value;
  }
  set(key, value, ttlMs) {
    const qqKv = { ...this.snapshot(), [key]: { value, expiresAt: ttlMs ? Date.now() + ttlMs : 0 } };
    this.runtimeStore.patchChannelAccountState(this.accountId, { qqKv });
  }
  delete(key) {
    const qqKv = { ...this.snapshot() };
    const existed = key in qqKv;
    delete qqKv[key];
    this.runtimeStore.patchChannelAccountState(this.accountId, { qqKv });
    return existed;
  }
}

export class QQBotAdapter extends ChannelAdapter {
  constructor(options) {
    super(options);
    this.appId = clean(options.appId);
    this.appSecret = clean(options.appSecret || options.clientSecret);
    this.bot = null;
    this.abortController = null;
    this.running = false;
  }

  async connect() {
    if (this.running) return { status: 'connected', adapter: 'qqbot-official-gateway' };
    if (!this.appId || !this.appSecret) throw Object.assign(new Error('QQ Bot AppID 或 AppSecret 为空。'), { code: 'CHANNEL_CREDENTIAL_MISSING' });
    const { QQBot, kvSessionPersistence } = await loadChannelSdk('@tencent-connect/qqbot-nodejs');
    this.abortController = new AbortController();
    this.bot = new QQBot({
      appId: this.appId,
      appSecret: this.appSecret,
      accountId: this.account.id,
      transport: 'websocket',
      tokenPrefetch: 'sync',
      sessionPersistence: kvSessionPersistence({ store: new ChannelStateKVStore(this.runtimeStore, this.account.id), accountId: this.account.id }),
    });
    this.bot.on('ready', () => {
      this.runtimeStore.updateChannelAccountStatus(this.account.id, 'connected', { lastError: '' });
      this.onStatus?.('connected');
    });
    this.bot.on('resumed', () => this.onStatus?.('connected'));
    this.bot.on('error', (error) => {
      if (!this.running) return;
      this.runtimeStore.updateChannelAccountStatus(this.account.id, 'degraded', { lastError: String(error.message || error).slice(0, 500) });
      this.onStatus?.('degraded', error.message || String(error));
    });
    this.bot.on('message', async (_context, message) => this.handleMessage(message));
    this.running = true;
    Promise.resolve(this.bot.start(this.abortController.signal)).catch((error) => {
      if (!this.running) return;
      this.runtimeStore.updateChannelAccountStatus(this.account.id, 'degraded', { lastError: String(error.message || error).slice(0, 500) });
    });
    return { status: 'connected', adapter: 'qqbot-official-gateway' };
  }

  async disconnect() {
    this.running = false;
    this.abortController?.abort();
    this.abortController = null;
    this.bot?.stop();
    this.bot = null;
    return { status: 'disconnected', adapter: 'qqbot-official-gateway' };
  }

  async handleMessage(message) {
    const target = message?.replyTarget;
    const targetId = clean(target?.targetId);
    const scope = target?.scope === 'group' ? 'group' : 'c2c';
    const conversationId = targetId ? `${scope}:${targetId}` : '';
    const text = clean(message?.content || message?.attachments?.find((item) => item.asr_refer_text)?.asr_refer_text);
    if (!conversationId || !message?.messageId || !text) return;
    const state = this.runtimeStore.getChannelAccountState(this.account.id);
    this.runtimeStore.patchChannelAccountState(this.account.id, { qqTargets: { ...(state.qqTargets || {}), [conversationId]: { scope, targetId, msgId: message.messageId } } });
    await this.onMessage?.({ channelAccountId: this.account.id, externalConversationId: conversationId, externalMessageId: String(message.messageId), conversationKind: scope === 'group' ? 'group' : 'direct', text, payload: message });
  }

  async sendText(conversationId, text) {
    if (!this.bot) throw Object.assign(new Error('QQ Bot 尚未连接。'), { code: 'CHANNEL_NOT_CONNECTED' });
    const target = this.runtimeStore.getChannelAccountState(this.account.id).qqTargets?.[conversationId];
    if (!target) throw Object.assign(new Error('QQ 会话目标不存在。'), { code: 'CHANNEL_CONTEXT_MISSING' });
    const result = await this.bot.sendText(target, String(text));
    return result?.id || '';
  }
}

export class DiscordAdapter extends ChannelAdapter {
  constructor(options) {
    super(options);
    this.token = clean(options.token);
    this.client = null;
    this.running = false;
  }

  async connect() {
    if (this.running) return { status: 'connected', adapter: 'discord-gateway' };
    if (!this.token) throw Object.assign(new Error('Discord Bot Token 为空。'), { code: 'CHANNEL_CREDENTIAL_MISSING' });
    const { Client: DiscordClient, Events: DiscordEvents, GatewayIntentBits, Partials } = await loadChannelSdk('discord.js');
    this.client = new DiscordClient({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent], partials: [Partials.Channel] });
    this.client.on(DiscordEvents.MessageCreate, async (message) => this.handleMessage(message));
    this.client.on(DiscordEvents.Error, (error) => {
      if (this.running) this.runtimeStore.updateChannelAccountStatus(this.account.id, 'degraded', { lastError: String(error.message || error).slice(0, 500) });
    });
    await this.client.login(this.token);
    this.running = true;
    this.runtimeStore.updateChannelAccountStatus(this.account.id, 'connected', { lastError: '' });
    return { status: 'connected', adapter: 'discord-gateway' };
  }

  async handleMessage(message) {
    if (message.author?.bot || message.author?.id === this.client?.user?.id) return;
    if (message.guildId && this.client?.user && !message.mentions?.has(this.client.user)) return;
    const conversationId = message.guildId ? `channel:${message.channelId}` : `dm:${message.author.id}`;
    const userId = this.client?.user?.id || '';
    const text = clean(message.content).replace(userId ? new RegExp(`<@!?${userId}>`, 'g') : /$^/, '').trim();
    if (!text) return;
    const state = this.runtimeStore.getChannelAccountState(this.account.id);
    this.runtimeStore.patchChannelAccountState(this.account.id, { discordTargets: { ...(state.discordTargets || {}), [conversationId]: { channelId: message.channelId } } });
    await this.onMessage?.({ channelAccountId: this.account.id, externalConversationId: conversationId, externalMessageId: message.id, conversationKind: message.guildId ? 'channel' : 'direct', conversationTitle: message.channel?.name || '', text, payload: { id: message.id, channelId: message.channelId, guildId: message.guildId, authorId: message.author.id } });
  }

  async disconnect() {
    this.running = false;
    this.client?.destroy();
    this.client = null;
    return { status: 'disconnected', adapter: 'discord-gateway' };
  }

  async sendText(conversationId, text) {
    if (!this.client) throw Object.assign(new Error('Discord Bot 尚未连接。'), { code: 'CHANNEL_NOT_CONNECTED' });
    const channelId = this.runtimeStore.getChannelAccountState(this.account.id).discordTargets?.[conversationId]?.channelId || conversationId.split(':').slice(1).join(':');
    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isTextBased() || !('send' in channel)) throw Object.assign(new Error('Discord 会话不可发送文本。'), { code: 'CHANNEL_CONTEXT_MISSING' });
    const result = await channel.send(String(text));
    return result.id;
  }
}

export class SlackAdapter extends ChannelAdapter {
  constructor(options) {
    super(options);
    this.botToken = clean(options.botToken || options.token);
    this.appToken = clean(options.appToken);
    this.slack = null;
    this.running = false;
  }

  async connect() {
    if (this.running) return { status: 'connected', adapter: 'slack-socket-mode' };
    if (!this.botToken || !this.appToken) throw Object.assign(new Error('Slack Bot Token 或 App Token 为空。'), { code: 'CHANNEL_CREDENTIAL_MISSING' });
    const { App: SlackApp } = await loadChannelSdk('@slack/bolt');
    this.slack = new SlackApp({ token: this.botToken, appToken: this.appToken, socketMode: true });
    this.slack.message(async ({ message }) => this.handleMessage(message));
    await this.slack.start();
    this.running = true;
    this.runtimeStore.updateChannelAccountStatus(this.account.id, 'connected', { lastError: '' });
    return { status: 'connected', adapter: 'slack-socket-mode' };
  }

  async handleMessage(message) {
    if (!message || message.subtype || !('text' in message) || !('user' in message) || !message.user) return;
    const conversationId = String(message.channel);
    const text = clean(message.text);
    if (!text) return;
    await this.onMessage?.({ channelAccountId: this.account.id, externalConversationId: conversationId, externalMessageId: String(message.ts), conversationKind: message.channel_type === 'im' ? 'direct' : 'channel', text, payload: message });
  }

  async disconnect() {
    this.running = false;
    await this.slack?.stop();
    this.slack = null;
    return { status: 'disconnected', adapter: 'slack-socket-mode' };
  }

  async sendText(conversationId, text) {
    if (!this.slack) throw Object.assign(new Error('Slack App 尚未连接。'), { code: 'CHANNEL_NOT_CONNECTED' });
    const result = await this.slack.client.chat.postMessage({ channel: conversationId, text: String(text) });
    return result.ts || '';
  }
}

export class MatrixAdapter extends ChannelAdapter {
  constructor(options) {
    super(options);
    this.homeserver = clean(options.homeserver);
    this.accessToken = clean(options.accessToken || options.token);
    this.userId = clean(options.userId);
    this.client = null;
    this.running = false;
  }

  async connect() {
    if (this.running) return { status: 'connected', adapter: 'matrix-sync' };
    if (!this.homeserver || !this.accessToken) throw Object.assign(new Error('Matrix Homeserver 或 Access Token 为空。'), { code: 'CHANNEL_CREDENTIAL_MISSING' });
    const { ClientEvent: MatrixClientEvent, RoomEvent: MatrixRoomEvent, createClient: createMatrixClient } = await loadChannelSdk('matrix-js-sdk');
    this.client = createMatrixClient({ baseUrl: this.homeserver, accessToken: this.accessToken, userId: this.userId || undefined });
    this.client.on(MatrixRoomEvent.Timeline, async (event, room, toStartOfTimeline) => {
      if (!toStartOfTimeline) await this.handleMessage(event, room);
    });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Matrix 初始同步超时。')), 30000);
      const onSync = (state) => {
        if (state === 'PREPARED' || state === 'SYNCING') { clearTimeout(timer); this.client?.off(MatrixClientEvent.Sync, onSync); resolve(); }
        if (state === 'ERROR') { clearTimeout(timer); this.client?.off(MatrixClientEvent.Sync, onSync); reject(new Error('Matrix 初始同步失败。')); }
      };
      this.client.on(MatrixClientEvent.Sync, onSync);
    });
    this.client.startClient({ initialSyncLimit: 20 });
    await ready;
    this.running = true;
    this.runtimeStore.updateChannelAccountStatus(this.account.id, 'connected', { lastError: '' });
    return { status: 'connected', adapter: 'matrix-sync' };
  }

  async disconnect() {
    this.running = false;
    this.client?.stopClient();
    this.client = null;
    return { status: 'disconnected', adapter: 'matrix-sync' };
  }

  async handleMessage(event, room) {
    if (event?.getType?.() !== 'm.room.message' || event?.getSender?.() === this.client?.getUserId()) return;
    const content = event.getContent?.() || {};
    const text = clean(content.body);
    const roomId = clean(room?.roomId || event.getRoomId?.());
    const eventId = clean(event.getId?.());
    if (!text || !roomId || !eventId) return;
    const memberCount = Number(room?.getJoinedMemberCount?.() || 0);
    await this.onMessage?.({ channelAccountId: this.account.id, externalConversationId: roomId, externalMessageId: eventId, conversationKind: memberCount > 2 ? 'group' : 'direct', conversationTitle: room?.name || '', text, payload: { type: event.getType(), sender: event.getSender(), content } });
  }

  async sendText(conversationId, text) {
    if (!this.client) throw Object.assign(new Error('Matrix 账号尚未连接。'), { code: 'CHANNEL_NOT_CONNECTED' });
    const result = await this.client.sendTextMessage(conversationId, String(text));
    return result?.event_id || '';
  }
}

function whatsappText(message = {}) {
  const body = message.ephemeralMessage?.message || message.viewOnceMessage?.message || message;
  return clean(body.conversation || body.extendedTextMessage?.text || body.imageMessage?.caption || body.videoMessage?.caption);
}

export class WhatsAppAdapter extends ChannelAdapter {
  constructor(options) {
    super(options);
    this.socket = null;
    this.running = false;
    this.qrCodeUrl = '';
    this.connectionStatus = 'disconnected';
    this.baileys = null;
    this.qrCode = null;
  }

  authState() {
    const { BufferJSON: WhatsAppBufferJSON, initAuthCreds } = this.baileys || {};
    if (!WhatsAppBufferJSON || !initAuthCreds) throw Object.assign(new Error('WhatsApp Adapter 尚未初始化。'), { code: 'CHANNEL_ADAPTER_NOT_READY' });
    const stored = this.runtimeStore.getChannelAccountState(this.account.id).waAuthJson;
    const data = stored ? JSON.parse(stored, WhatsAppBufferJSON.reviver) : { creds: initAuthCreds(), keys: {} };
    const save = () => this.runtimeStore.patchChannelAccountState(this.account.id, { waAuthJson: JSON.stringify(data, WhatsAppBufferJSON.replacer) });
    return {
      state: {
        creds: data.creds,
        keys: {
          get: (type, ids) => Object.fromEntries(ids.filter((id) => data.keys?.[type]?.[id] !== undefined).map((id) => [id, data.keys[type][id]])),
          set: async (updates) => {
            data.keys = data.keys || {};
            for (const [type, entries] of Object.entries(updates || {})) {
              data.keys[type] = data.keys[type] || {};
              for (const [id, value] of Object.entries(entries || {})) value === null ? delete data.keys[type][id] : data.keys[type][id] = value;
            }
            save();
          },
        },
      },
      save,
    };
  }

  async connect() {
    if (this.running) return { status: this.connectionStatus, adapter: 'whatsapp-baileys', pairing: await this.pairing() };
    this.baileys = await loadChannelSdk('baileys');
    this.qrCode = await loadChannelSdk('qrcode');
    const { default: makeWASocket, fetchLatestBaileysVersion, DisconnectReason: WhatsAppDisconnectReason } = this.baileys;
    const auth = this.authState();
    const { version } = await fetchLatestBaileysVersion();
    this.socket = makeWASocket({ auth: auth.state, version, printQRInTerminal: false, markOnlineOnConnect: false, syncFullHistory: false, generateHighQualityLinkPreview: false });
    this.running = true;
    this.connectionStatus = 'connecting';
    this.socket.ev.on('creds.update', async () => auth.save());
    this.socket.ev.on('connection.update', async (update) => {
      if (update.qr) this.qrCodeUrl = await this.qrCode.default.toDataURL(update.qr, { margin: 1, width: 320 });
      if (update.connection === 'open') {
        this.qrCodeUrl = '';
        this.connectionStatus = 'connected';
        this.runtimeStore.updateChannelAccountStatus(this.account.id, 'connected', { lastConnectedAt: new Date().toISOString(), lastError: '' });
        this.onStatus?.('connected');
      }
      if (update.connection === 'close' && this.running) {
        const code = Number(update.lastDisconnect?.error?.output?.statusCode || update.lastDisconnect?.error?.statusCode || 0);
        this.connectionStatus = code === WhatsAppDisconnectReason.loggedOut ? 'error' : 'degraded';
        this.runtimeStore.updateChannelAccountStatus(this.account.id, this.connectionStatus, { lastError: code === WhatsAppDisconnectReason.loggedOut ? 'WhatsApp 设备已退出登录。' : 'WhatsApp 连接已断开。' });
      }
    });
    this.socket.ev.on('messages.upsert', async ({ messages }) => {
      for (const message of messages || []) await this.handleMessage(message);
    });
    return { status: 'connecting', adapter: 'whatsapp-baileys', pairing: { method: 'qr', verification: 'none' } };
  }

  async disconnect() {
    this.running = false;
    this.socket?.end(undefined);
    this.socket = null;
    this.connectionStatus = 'disconnected';
    this.qrCodeUrl = '';
    return { status: 'disconnected', adapter: 'whatsapp-baileys' };
  }

  async pairing() {
    return { method: 'qr', verification: 'none', status: this.connectionStatus, qrcodeUrl: this.qrCodeUrl };
  }

  async handleMessage(message) {
    const jid = clean(message?.key?.remoteJid);
    if (!jid || message?.key?.fromMe || jid === 'status@broadcast' || jid.endsWith('@broadcast')) return;
    const text = whatsappText(message.message);
    const messageId = clean(message?.key?.id);
    if (!text || !messageId) return;
    await this.onMessage?.({ channelAccountId: this.account.id, externalConversationId: jid, externalMessageId: messageId, conversationKind: jid.endsWith('@g.us') ? 'group' : 'direct', text, payload: { key: message.key, pushName: message.pushName || '' } });
  }

  async sendText(conversationId, text) {
    if (!this.socket || this.connectionStatus !== 'connected') throw Object.assign(new Error('WhatsApp 尚未连接。'), { code: 'CHANNEL_NOT_CONNECTED' });
    const result = await this.socket.sendMessage(conversationId, { text: String(text) });
    return result?.key?.id || '';
  }
}

function dingtalkText(message = {}) {
  if (message.msgtype === 'text') return clean(message.text?.content);
  return clean(message.text?.content || message.content);
}

export class DingTalkAdapter extends ChannelAdapter {
  constructor(options) {
    super(options);
    this.clientId = clean(options.clientId || options.appId);
    this.clientSecret = clean(options.clientSecret || options.appSecret);
    this.client = null;
    this.running = false;
    this.accessToken = '';
    this.accessTokenAt = 0;
  }

  async connect() {
    if (this.running) return { status: 'connected', adapter: 'dingtalk-stream' };
    if (!this.clientId || !this.clientSecret) throw Object.assign(new Error('钉钉 Client ID 或 Client Secret 为空。'), { code: 'CHANNEL_CREDENTIAL_MISSING' });
    const { DWClient, TOPIC_ROBOT } = await loadChannelSdk('dingtalk-stream');
    this.client = new DWClient({ clientId: this.clientId, clientSecret: this.clientSecret, keepAlive: true });
    this.client.registerCallbackListener(TOPIC_ROBOT, async (event) => {
      try {
        await this.handleMessage(event);
      } catch (error) {
        if (!this.running) return;
        const message = String(error?.message || error).slice(0, 500);
        this.runtimeStore.updateChannelAccountStatus(this.account.id, 'degraded', { lastError: message });
        this.onStatus?.('degraded', message);
      }
    });
    await this.client.connect();
    this.running = true;
    this.runtimeStore.updateChannelAccountStatus(this.account.id, 'connected', { lastError: '' });
    this.onStatus?.('connected');
    return { status: 'connected', adapter: 'dingtalk-stream' };
  }

  async disconnect() {
    this.running = false;
    this.client?.disconnect();
    this.client = null;
    return { status: 'disconnected', adapter: 'dingtalk-stream' };
  }

  async handleMessage(event) {
    const payload = typeof event?.data === 'string' ? JSON.parse(event.data) : event?.data || event || {};
    const conversationId = clean(payload.conversationId || payload.senderStaffId || payload.senderId, 500);
    const messageId = clean(payload.msgId || event?.headers?.messageId);
    const text = dingtalkText(payload);
    if (!conversationId || !messageId || !text) return;
    const state = this.runtimeStore.getChannelAccountState(this.account.id);
    const webhook = clean(payload.sessionWebhook, 4000);
    this.runtimeStore.patchChannelAccountState(this.account.id, {
      dingtalkTargets: {
        ...(state.dingtalkTargets || {}),
        [conversationId]: { sessionWebhook: webhook, expiresAt: Number(payload.sessionWebhookExpiredTime || 0), senderStaffId: clean(payload.senderStaffId) },
      },
    });
    if (event?.headers?.messageId && this.client) this.client.socketCallBackResponse(event.headers.messageId, { status: 'SUCCESS' });
    await this.onMessage?.({
      channelAccountId: this.account.id,
      externalConversationId: conversationId,
      externalMessageId: messageId,
      conversationKind: String(payload.conversationType) === '2' ? 'group' : 'direct',
      conversationTitle: clean(payload.conversationTitle || payload.senderNick),
      text,
      payload,
    });
  }

  async token() {
    if (this.accessToken && Date.now() - this.accessTokenAt < 90 * 60 * 1000) return this.accessToken;
    if (!this.client) throw Object.assign(new Error('钉钉账号尚未连接。'), { code: 'CHANNEL_NOT_CONNECTED' });
    this.accessToken = clean(await this.client.getAccessToken(), 4000);
    this.accessTokenAt = Date.now();
    return this.accessToken;
  }

  async sendText(conversationId, text) {
    const target = this.runtimeStore.getChannelAccountState(this.account.id).dingtalkTargets?.[conversationId];
    if (!target?.sessionWebhook || target.expiresAt && target.expiresAt <= Date.now()) throw Object.assign(new Error('钉钉会话回复地址不存在或已过期。'), { code: 'CHANNEL_CONTEXT_MISSING' });
    const response = await fetch(target.sessionWebhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': await this.token() },
      body: JSON.stringify({ msgtype: 'text', text: { content: String(text) } }),
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`钉钉消息发送失败：${response.status} ${body.slice(0, 240)}`);
    return clean(JSON.parse(body || '{}')?.processQueryKey || body, 500);
  }
}

function wecomText(body = {}) {
  if (body.msgtype === 'mixed') return clean((body.mixed?.msg_item || []).filter((item) => item.msgtype === 'text').map((item) => item.text?.content || '').join('\n'));
  return clean(body.text?.content || body.voice?.content || body.image?.caption || body.video?.caption);
}

export class WeComAdapter extends ChannelAdapter {
  constructor(options) {
    super(options);
    this.botId = clean(options.botId || options.appId);
    this.secret = clean(options.secret || options.appSecret);
    this.websocketUrl = clean(options.websocketUrl);
    this.client = null;
    this.running = false;
    this.authenticated = false;
  }

  async connect() {
    if (this.running) return { status: this.authenticated ? 'connected' : 'connecting', adapter: 'wecom-aibot-websocket' };
    if (!this.botId || !this.secret) throw Object.assign(new Error('企业微信 Bot ID 或 Secret 为空。'), { code: 'CHANNEL_CREDENTIAL_MISSING' });
    const { WSClient: WeComWSClient } = await loadChannelSdk('@wecom/aibot-node-sdk');
    this.client = new WeComWSClient({ botId: this.botId, secret: this.secret, ...(this.websocketUrl ? { wsUrl: this.websocketUrl } : {}), scene: 1, plug_version: DEFAULT_CHANNEL_VERSION });
    this.client.on('authenticated', () => {
      if (!this.running) return;
      this.authenticated = true;
      this.runtimeStore.updateChannelAccountStatus(this.account.id, 'connected', { lastConnectedAt: new Date().toISOString(), lastError: '' });
      this.onStatus?.('connected');
    });
    this.client.on('message', async (frame) => this.handleMessage(frame));
    this.client.on('error', (error) => {
      if (!this.running) return;
      const message = String(error?.message || error).slice(0, 500);
      this.runtimeStore.updateChannelAccountStatus(this.account.id, 'degraded', { lastError: message });
      this.onStatus?.('degraded', message);
    });
    this.client.on('disconnected', (reason) => {
      if (!this.running) return;
      this.authenticated = false;
      this.runtimeStore.updateChannelAccountStatus(this.account.id, 'degraded', { lastError: clean(reason) || '企业微信连接已断开。' });
      this.onStatus?.('degraded', reason);
    });
    this.running = true;
    this.runtimeStore.updateChannelAccountStatus(this.account.id, 'connecting', { lastError: '' });
    this.client.connect();
    return { status: 'connecting', adapter: 'wecom-aibot-websocket', pairing: { method: 'credentials', verification: 'none' } };
  }

  async disconnect() {
    this.running = false;
    this.authenticated = false;
    this.client?.disconnect();
    this.client = null;
    return { status: 'disconnected', adapter: 'wecom-aibot-websocket' };
  }

  async handleMessage(frame) {
    const body = frame?.body || {};
    const senderId = clean(body.from?.userid);
    const conversationId = clean(body.chatid || senderId, 500);
    const messageId = clean(body.msgid || frame?.headers?.req_id);
    const text = wecomText(body);
    if (!conversationId || !messageId || !text) return;
    await this.onMessage?.({
      channelAccountId: this.account.id,
      externalConversationId: conversationId,
      externalMessageId: messageId,
      conversationKind: body.chattype === 'group' ? 'group' : 'direct',
      text,
      payload: { msgid: body.msgid, aibotid: body.aibotid, chatid: body.chatid, chattype: body.chattype, from: body.from, msgtype: body.msgtype },
    });
  }

  async sendText(conversationId, text) {
    if (!this.client || !this.authenticated) throw Object.assign(new Error('企业微信 Bot 尚未连接。'), { code: 'CHANNEL_NOT_CONNECTED' });
    const { generateReqId } = await loadChannelSdk('@wecom/aibot-node-sdk');
    const result = await this.client.sendMessage(conversationId, { msgtype: 'markdown', markdown: { content: String(text) } });
    return clean(result?.headers?.req_id || generateReqId('frakio'), 500);
  }
}

export class UnsupportedChannelAdapter extends ChannelAdapter {
  async connect() { throw Object.assign(new Error(`平台 ${this.account.channelType || 'unknown'} 尚未安装原生 Adapter。`), { code: 'CHANNEL_ADAPTER_UNAVAILABLE' }); }
  async healthCheck() { return { status: 'unavailable', adapter: 'pending' }; }
}

export function createChannelAdapter({ account, channel, credentials, runtimeStore, onMessage, onStatus }) {
  const options = { account: { ...account, channelType: channel.type }, runtimeStore, onMessage, onStatus, ...(credentials || {}) };
  if (channel.type === 'weixin') return new WeixinAdapter(options);
  if (channel.type === 'telegram') return new TelegramAdapter(options);
  if (channel.type === 'feishu') return new FeishuAdapter(options);
  if (channel.type === 'qqbot') return new QQBotAdapter(options);
  if (channel.type === 'discord') return new DiscordAdapter(options);
  if (channel.type === 'slack') return new SlackAdapter(options);
  if (channel.type === 'matrix') return new MatrixAdapter(options);
  if (channel.type === 'whatsapp') return new WhatsAppAdapter(options);
  if (channel.type === 'dingtalk') return new DingTalkAdapter(options);
  if (channel.type === 'wecom') return new WeComAdapter(options);
  return new UnsupportedChannelAdapter(options);
}

export function createChannelAdapterRegistry({ runtimeStore, getCredentials, onMessage, onStatus }) {
  const adapters = new Map();
  return {
    async connect(accountId) {
      const current = adapters.get(accountId);
      if (current) return current.connect();
      const account = runtimeStore.getChannelAccount(accountId);
      const channel = account && runtimeStore.getChannel(account.channelId);
      if (!account || !channel) throw Object.assign(new Error('频道账号不存在。'), { code: 'CHANNEL_ACCOUNT_NOT_FOUND', status: 404 });
      const adapter = createChannelAdapter({ account, channel, credentials: await getCredentials(account, channel), runtimeStore, onMessage, onStatus });
      adapters.set(account.id, adapter);
      try {
        return await adapter.connect();
      } catch (error) {
        adapters.delete(account.id);
        throw error;
      }
    },
    async disconnect(accountId) {
      const adapter = adapters.get(accountId);
      if (!adapter) return { status: 'disconnected' };
      const result = await adapter.disconnect();
      adapters.delete(accountId);
      return result;
    },
    async sendText(accountId, conversationId, text) {
      const adapter = adapters.get(accountId);
      if (!adapter) throw Object.assign(new Error('频道账号尚未连接。'), { code: 'CHANNEL_NOT_CONNECTED' });
      return adapter.sendText(conversationId, text);
    },
    async pairing(accountId) {
      const adapter = adapters.get(accountId);
      return adapter?.pairing ? adapter.pairing() : { method: 'none', verification: 'none', status: 'disconnected' };
    },
    async disconnectAll() {
      await Promise.all([...adapters.entries()].map(async ([accountId, adapter]) => {
        try { await adapter.disconnect(); } finally { adapters.delete(accountId); }
      }));
    },
    listConnectedAccountIds() { return [...adapters.keys()]; },
    get(accountId) { return adapters.get(accountId) || null; },
  };
}
