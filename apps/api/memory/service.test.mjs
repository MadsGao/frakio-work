import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRuntimeStore } from '../runtime/store.mjs';
import { createMemoryLedger } from './ledger.mjs';
import { createMemoryService } from './service.mjs';

test('memory service owns idempotent writes, receipts, and forgotten tombstones', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-memory-service-'));
  const store = createRuntimeStore(path.join(root, 'runtime.db'));
  const service = createMemoryService({ ledger: createMemoryLedger({ store }), store });
  const input = { fact: '请记住我喜欢简短回答', origin: 'user', userId: 'default', userConfirmed: true, sourceMessageId: 'message-1', threadId: 'thread-1', sourceRuntimeId: 'hermes' };
  const first = service.propose(input);
  const replay = service.propose(input);
  assert.equal(replay.id, first.id);
  assert.equal(service.events(first.id).filter((event) => event.type === 'memory.proposed').length, 1);
  const selected = service.search({ userId: 'default', threadId: 'thread-1', runtimeId: 'pi', query: '回答' });
  assert.deepEqual(selected.entries.map((entry) => entry.id), [first.id]);
  assert.equal(service.receipts('thread-1').length, 1);
  assert.equal(service.forget(first.id).status, 'forgotten');
  assert.equal(service.search({ userId: 'default', threadId: 'thread-1', runtimeId: 'codex', query: '回答' }).entries.length, 0);
  store.close();
  await rm(root, { recursive: true, force: true });
});

test('project memory overrides company memory without leaking across projects', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-company-memory-'));
  const store = createRuntimeStore(path.join(root, 'runtime.db'));
  const service = createMemoryService({ ledger: createMemoryLedger({ store }), store });
  const company = service.propose({ scope: 'company', subjectId: 'company_default', companyId: 'company_default', fact: '交付规则：发布前必须通过验收', kind: 'company_rule', origin: 'user', userConfirmed: true, confidence: 0.95, sourceMessageId: 'company-rule' });
  const projectA = service.propose({ scope: 'project', subjectId: 'project-a', companyId: 'company_default', projectId: 'project-a', fact: '交付规则：发布前必须通过验收', kind: 'project_rule', origin: 'user', userConfirmed: true, confidence: 0.95, sourceMessageId: 'project-a-rule' });
  const privateA = service.propose({ scope: 'project', subjectId: 'project-a', companyId: 'company_default', projectId: 'project-a', fact: 'A 项目使用未公开供应商', kind: 'project_fact', origin: 'user', userConfirmed: true, confidence: 0.95, sourceMessageId: 'project-a-private' });
  const packetA = service.search({ companyId: 'company_default', projectId: 'project-a', query: '', limit: 20 });
  assert.equal(packetA.entries.some((entry) => entry.id === projectA.id), true);
  assert.equal(packetA.entries.some((entry) => entry.id === company.id), false);
  assert.equal(packetA.entries.some((entry) => entry.id === privateA.id), true);
  const packetB = service.search({ companyId: 'company_default', projectId: 'project-b', query: '', limit: 20 });
  assert.equal(packetB.entries.some((entry) => entry.id === company.id), true);
  assert.equal(packetB.entries.some((entry) => entry.id === projectA.id), false);
  assert.equal(packetB.entries.some((entry) => entry.id === privateA.id), false);
  store.close();
  await rm(root, { recursive: true, force: true });
});
