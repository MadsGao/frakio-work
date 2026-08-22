import test from 'node:test';
import assert from 'node:assert/strict';
import { mountChannelRoutes } from './channels.mjs';

function harness() {
  const routes = new Map();
  const app = { get(path, handler) { routes.set(`GET ${path}`, handler); }, post(path, handler) { routes.set(`POST ${path}`, handler); }, patch(path, handler) { routes.set(`PATCH ${path}`, handler); }, delete(path, handler) { routes.set(`DELETE ${path}`, handler); } };
  const channels = new Map();
  const accounts = new Map();
  const runtimeStore = {
    listChannels: () => [...channels.values()],
    listChannelAccounts: ({ channelId } = {}) => [...accounts.values()].filter((item) => !channelId || item.channelId === channelId),
    getChannel: (id) => channels.get(id) || null,
    upsertChannel(input) { const item = { ...input, id: input.id || 'channel_weixin' }; channels.set(item.id, item); return item; },
    getChannelAccount: (id) => accounts.get(id) || null,
    getChannelAccountByKey: (channelId, key) => [...accounts.values()].find((item) => item.channelId === channelId && item.accountKey === key) || null,
    upsertChannelAccount(input) { const item = { ...input, id: input.id || `account_${accounts.size + 1}` }; accounts.set(item.id, item); return item; },
    deleteChannelAccount(id) { const item = accounts.get(id) || null; accounts.delete(id); return item; },
  };
  mountChannelRoutes(app, { runtimeStore, readState: async () => ({ agents: [{ id: 'iris', name: 'Iris' }] }) });
  return { routes, runtimeStore };
}

function response() {
  return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test('channel API creates a Frakio channel and binds only an existing Agent', async () => {
  const { routes } = harness();
  const createChannel = routes.get('POST /api/channels');
  const createAccount = routes.get('POST /api/channels/:id/accounts');
  const channelResponse = response();
  await createChannel({ body: { type: 'weixin', name: '微信' } }, channelResponse);
  assert.equal(channelResponse.statusCode, 201);
  const accountResponse = response();
  await createAccount({ params: { id: 'channel_weixin' }, body: { accountKey: 'wx-a', defaultAgentId: 'iris' } }, accountResponse);
  assert.equal(accountResponse.statusCode, 201);
  assert.equal(accountResponse.body.account.defaultAgentId, 'iris');
  const invalidResponse = response();
  await createAccount({ params: { id: 'channel_weixin' }, body: { accountKey: 'wx-b', defaultAgentId: 'missing' } }, invalidResponse);
  assert.equal(invalidResponse.statusCode, 404);
  assert.equal(invalidResponse.body.code, 'CHANNEL_AGENT_NOT_FOUND');
});

test('active channel accounts must disconnect before rebinding or deletion', async () => {
  const { routes, runtimeStore } = harness();
  const createChannel = routes.get('POST /api/channels');
  const createAccount = routes.get('POST /api/channels/:id/accounts');
  const patchAccount = routes.get('PATCH /api/channels/:id/accounts/:accountId');
  const deleteAccount = routes.get('DELETE /api/channels/:id/accounts/:accountId');
  await createChannel({ body: { type: 'telegram' } }, response());
  const created = response();
  await createAccount({ params: { id: 'channel_telegram' }, body: { accountKey: 'bot-a', defaultAgentId: 'iris', status: 'connected' } }, created);
  const accountId = created.body.account.id;
  const rebinding = response();
  await patchAccount({ params: { id: 'channel_telegram', accountId }, body: { defaultAgentId: 'max' } }, rebinding);
  assert.equal(rebinding.statusCode, 409);
  const deletion = response();
  await deleteAccount({ params: { id: 'channel_telegram', accountId } }, deletion);
  assert.equal(deletion.statusCode, 409);
  runtimeStore.upsertChannelAccount({ ...created.body.account, status: 'disconnected' });
  const rebound = response();
  await patchAccount({ params: { id: 'channel_telegram', accountId }, body: { defaultAgentId: 'iris' } }, rebound);
  assert.equal(rebound.statusCode, 200);
});
