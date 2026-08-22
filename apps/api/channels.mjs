import { randomUUID } from 'node:crypto';

const platformCapabilities = {
  // The current official OpenClaw/iLink Weixin channel exposes one active bot account.
  // Keep the domain model account-based so a future multi-account adapter does not
  // require a schema change, but advertise the current runtime limit accurately.
  weixin: { accountMultiplicity: 'single', conversationTypes: ['direct'], supportsInbound: true, supportsOutbound: true, supportsMedia: true, supportsStreaming: false, supportsQrLogin: true },
  feishu: { accountMultiplicity: 'multiple', conversationTypes: ['direct', 'group'], supportsInbound: true, supportsOutbound: true, supportsMedia: true, supportsStreaming: true, supportsQrLogin: false },
  telegram: { accountMultiplicity: 'multiple', conversationTypes: ['direct', 'group', 'topic'], supportsInbound: true, supportsOutbound: true, supportsMedia: true, supportsStreaming: true, supportsQrLogin: false },
  qqbot: { accountMultiplicity: 'multiple', conversationTypes: ['direct', 'group'], supportsInbound: true, supportsOutbound: true, supportsMedia: true, supportsStreaming: true, supportsQrLogin: false },
  discord: { accountMultiplicity: 'multiple', conversationTypes: ['direct', 'group', 'channel'], supportsInbound: true, supportsOutbound: true, supportsMedia: true, supportsStreaming: true, supportsQrLogin: false },
  slack: { accountMultiplicity: 'multiple', conversationTypes: ['direct', 'group', 'channel'], supportsInbound: true, supportsOutbound: true, supportsMedia: true, supportsStreaming: true, supportsQrLogin: false },
  whatsapp: { accountMultiplicity: 'multiple', conversationTypes: ['direct', 'group'], supportsInbound: true, supportsOutbound: true, supportsMedia: true, supportsStreaming: false, supportsQrLogin: true },
  matrix: { accountMultiplicity: 'multiple', conversationTypes: ['direct', 'group', 'channel'], supportsInbound: true, supportsOutbound: true, supportsMedia: true, supportsStreaming: false, supportsQrLogin: false },
  dingtalk: { accountMultiplicity: 'multiple', conversationTypes: ['direct', 'group'], supportsInbound: true, supportsOutbound: true, supportsMedia: true, supportsStreaming: true, supportsQrLogin: false },
  wecom: { accountMultiplicity: 'multiple', conversationTypes: ['direct', 'group'], supportsInbound: true, supportsOutbound: true, supportsMedia: true, supportsStreaming: true, supportsQrLogin: false },
};

const allowedTypes = new Set(Object.keys(platformCapabilities));
for (const [type, capabilities] of Object.entries(platformCapabilities)) capabilities.nativeAdapter = ['weixin', 'telegram', 'feishu', 'qqbot', 'discord', 'slack', 'matrix', 'whatsapp', 'dingtalk', 'wecom'].includes(type) ? 'ready' : 'planned';
const statuses = new Set(['draft', 'connecting', 'connected', 'degraded', 'disconnected', 'error']);

function clean(value, limit = 240) {
  return String(value || '').trim().slice(0, limit);
}

function channelPayload(input = {}) {
  const type = clean(input.type, 40).toLowerCase();
  if (!allowedTypes.has(type)) throw Object.assign(new Error('不支持的频道类型。'), { code: 'CHANNEL_TYPE_UNSUPPORTED', status: 400 });
  const capabilities = { ...platformCapabilities[type], ...(input.capabilities || {}) };
  return { type, name: clean(input.name, 120) || type, capabilities };
}

async function assertAgent(readState, agentId) {
  const id = clean(agentId, 160);
  if (!id) throw Object.assign(new Error('必须选择一个 Frakio Agent。'), { code: 'CHANNEL_AGENT_REQUIRED', status: 400 });
  const state = await readState();
  const agent = (state.agents || []).find((item) => item.id === id);
  if (!agent) throw Object.assign(new Error('未找到要绑定的 Frakio Agent。'), { code: 'CHANNEL_AGENT_NOT_FOUND', status: 404 });
  return agent;
}

function accountPayload(input = {}, channel) {
  const accountKey = clean(input.accountKey, 240);
  if (!accountKey) throw Object.assign(new Error('频道账号标识不能为空。'), { code: 'CHANNEL_ACCOUNT_KEY_REQUIRED', status: 400 });
  return {
    id: clean(input.id, 160) || `channel_account_${randomUUID()}`,
    channelId: channel.id,
    accountKey,
    displayName: clean(input.displayName, 160) || accountKey,
    status: statuses.has(input.status) ? input.status : 'draft',
    defaultAgentId: clean(input.defaultAgentId, 160),
    credentialRef: clean(input.credentialRef, 400),
    capabilities: channel.capabilities,
  };
}

export const channelPlatformCapabilities = platformCapabilities;

export function mountChannelRoutes(app, { runtimeStore, readState, onDeleteAccount }) {
  app.get('/api/channels/capabilities', (_req, res) => res.json({ capabilities: platformCapabilities }));

  app.get('/api/channels', (_req, res) => {
    const channels = runtimeStore.listChannels().map((channel) => ({ ...channel, accounts: runtimeStore.listChannelAccounts({ channelId: channel.id }) }));
    res.json({ channels });
  });

  app.post('/api/channels', async (req, res) => {
    try {
      const payload = channelPayload(req.body || {});
      const channel = runtimeStore.upsertChannel({ id: clean(req.body?.id, 160) || `channel_${payload.type}`, ...payload, status: 'disconnected' });
      res.status(201).json({ channel, accounts: runtimeStore.listChannelAccounts({ channelId: channel.id }) });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '频道创建失败。', code: error.code || '' });
    }
  });

  app.get('/api/channels/:id', (req, res) => {
    const channel = runtimeStore.getChannel(req.params.id);
    if (!channel) return res.status(404).json({ error: '频道不存在。', code: 'CHANNEL_NOT_FOUND' });
    res.json({ channel, accounts: runtimeStore.listChannelAccounts({ channelId: channel.id }) });
  });

  app.patch('/api/channels/:id', async (req, res) => {
    try {
      const current = runtimeStore.getChannel(req.params.id);
      if (!current) return res.status(404).json({ error: '频道不存在。', code: 'CHANNEL_NOT_FOUND' });
      const payload = channelPayload({ ...current, ...(req.body || {}) });
      const channel = runtimeStore.upsertChannel({ ...current, ...payload, id: current.id, status: statuses.has(req.body?.status) ? req.body.status : current.status });
      res.json({ channel, accounts: runtimeStore.listChannelAccounts({ channelId: channel.id }) });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '频道更新失败。', code: error.code || '' });
    }
  });

  app.post('/api/channels/:id/accounts', async (req, res) => {
    try {
      const channel = runtimeStore.getChannel(req.params.id);
      if (!channel) return res.status(404).json({ error: '频道不存在。', code: 'CHANNEL_NOT_FOUND' });
      await assertAgent(readState, req.body?.defaultAgentId);
      const account = runtimeStore.upsertChannelAccount(accountPayload(req.body || {}, channel));
      res.status(201).json({ account });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '频道账号创建失败。', code: error.code || '' });
    }
  });

  app.patch('/api/channels/:id/accounts/:accountId', async (req, res) => {
    try {
      const channel = runtimeStore.getChannel(req.params.id);
      const current = runtimeStore.getChannelAccount(req.params.accountId);
      if (!channel || !current || current.channelId !== channel.id) return res.status(404).json({ error: '频道账号不存在。', code: 'CHANNEL_ACCOUNT_NOT_FOUND' });
      if (req.body?.defaultAgentId !== undefined && req.body.defaultAgentId !== current.defaultAgentId && !['disconnected', 'error'].includes(current.status)) return res.status(409).json({ error: '请先断开频道，再更换绑定 Agent。', code: 'CHANNEL_REBIND_REQUIRES_DISCONNECT' });
      if (req.body?.defaultAgentId !== undefined) await assertAgent(readState, req.body.defaultAgentId);
      const account = runtimeStore.upsertChannelAccount(accountPayload({ ...current, ...(req.body || {}), id: current.id }, channel));
      res.json({ account });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '频道账号更新失败。', code: error.code || '' });
    }
  });

  app.delete('/api/channels/:id/accounts/:accountId', async (req, res) => {
    const channel = runtimeStore.getChannel(req.params.id);
    const account = runtimeStore.getChannelAccount(req.params.accountId);
    if (!channel || !account || account.channelId !== channel.id) return res.status(404).json({ error: '频道账号不存在。', code: 'CHANNEL_ACCOUNT_NOT_FOUND' });
    if (!['disconnected', 'error'].includes(account.status)) return res.status(409).json({ error: '请先断开频道，再删除账号。', code: 'CHANNEL_ACCOUNT_ACTIVE' });
    try {
      const deleted = runtimeStore.deleteChannelAccount(account.id);
      await onDeleteAccount?.(deleted);
      res.json({ account: deleted });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || '频道账号删除失败。', code: error.code || 'CHANNEL_ACCOUNT_DELETE_ERROR' });
    }
  });

  app.get('/api/channels/:id/accounts/:accountId/health', (req, res) => {
    const account = runtimeStore.getChannelAccount(req.params.accountId);
    if (!account || account.channelId !== req.params.id) return res.status(404).json({ error: '频道账号不存在。', code: 'CHANNEL_ACCOUNT_NOT_FOUND' });
    res.json({ account, health: { status: account.status, lastConnectedAt: account.lastConnectedAt, lastError: account.lastError || '' } });
  });
}
