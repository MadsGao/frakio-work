import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntimeStore } from './runtime/store.mjs';

test('channel accounts persist, respect capability cardinality, and bind an Agent', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-channel-store-'));
  const databasePath = path.join(root, 'runtime.db');
  const store = createRuntimeStore(databasePath);
  const channel = store.upsertChannel({
    id: 'channel-weixin',
    type: 'weixin',
    name: '微信',
    capabilities: { accountMultiplicity: 'single', conversationTypes: ['direct'] },
  });
  const account = store.upsertChannelAccount({ channelId: channel.id, accountKey: 'wx-a', defaultAgentId: 'iris', credentialRef: 'credential:wx-a' });
  assert.equal(account.defaultAgentId, 'iris');
  assert.equal(store.listChannelAccounts({ agentId: 'iris' }).length, 1);
  assert.throws(() => store.upsertChannelAccount({ channelId: channel.id, accountKey: 'wx-b', defaultAgentId: 'max' }), (error) => error.code === 'CHANNEL_ACCOUNT_LIMIT');
  assert.throws(() => store.upsertChannelAccount({ channelId: channel.id, accountKey: 'wx-b', defaultAgentId: 'max', capabilities: { accountMultiplicity: 'multiple' } }), (error) => error.code === 'CHANNEL_ACCOUNT_LIMIT');
  const reconnected = store.upsertChannelAccount({ ...account, id: account.id, channelId: channel.id, accountKey: 'wx-reconnected', credentialRef: 'credential:wx-reconnected' });
  assert.equal(reconnected.id, account.id);
  assert.equal(reconnected.accountKey, 'wx-reconnected');
  assert.equal(store.listChannelAccounts({ channelId: channel.id }).length, 1);
  const upgradedChannel = store.upsertChannel({ ...channel, capabilities: { ...channel.capabilities, supportsStreaming: true } });
  assert.equal(upgradedChannel.capabilities.supportsStreaming, true);
  assert.equal(store.getChannelAccount(account.id).capabilities.supportsStreaming, true);
  store.close();
  const reopened = createRuntimeStore(databasePath);
  assert.equal(reopened.getChannelAccount(account.id).credentialRef, 'credential:wx-reconnected');
  reopened.close();
});

test('channel event enqueue is idempotent and conversation mapping is stable', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-channel-events-'));
  const store = createRuntimeStore(path.join(root, 'runtime.db'));
  store.upsertChannel({ id: 'channel-telegram', type: 'telegram', name: 'Telegram', capabilities: { accountMultiplicity: 'multiple' } });
  const account = store.upsertChannelAccount({ channelId: 'channel-telegram', accountKey: 'bot-a', defaultAgentId: 'iris' });
  const conversation = store.upsertChannelConversation({ channelAccountId: account.id, externalConversationId: 'chat-1', kind: 'direct', threadId: 'thread-1' });
  assert.equal(store.getChannelConversation(account.id, 'chat-1').threadId, 'thread-1');
  const first = store.enqueueChannelEvent({ channelAccountId: account.id, externalConversationId: conversation.externalConversationId, externalMessageId: 'msg-1', idempotencyKey: 'telegram:bot-a:msg-1', payload: { text: 'hello' } });
  const second = store.enqueueChannelEvent({ channelAccountId: account.id, externalConversationId: conversation.externalConversationId, externalMessageId: 'msg-1', idempotencyKey: 'telegram:bot-a:msg-1', payload: { text: 'duplicate' } });
  assert.equal(second.id, first.id);
  assert.equal(store.listChannelEvents({ channelAccountId: account.id }).length, 1);
  assert.equal(store.updateChannelEvent(first.id, { status: 'processed', processedAt: new Date().toISOString() }).status, 'processed');
  store.close();
});
