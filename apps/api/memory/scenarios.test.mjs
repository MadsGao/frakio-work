import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRuntimeStore } from '../runtime/store.mjs';
import { createMemoryLedger } from './ledger.mjs';
import { createMemoryService } from './service.mjs';

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frakio-scenario-memory-'));
  const store = createRuntimeStore(path.join(root, 'runtime.db'));
  return { root, store, service: createMemoryService({ ledger: createMemoryLedger({ store }), store }) };
}

test('trusted scenarios activate automatically while inferred scenarios await review', async (t) => {
  const { root, store, service } = await fixture();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const trusted = service.scenarios.propose({ scope: 'user', subjectId: 'default', title: '月度会员欢迎信', trigger: '发送月度会员欢迎邮件', response: '复用已经确认的收件人、会员类型和正文', userConfirmed: true, confidence: 0.95 });
  const inferred = service.scenarios.propose({ scope: 'user', subjectId: 'default', title: '可能的偏好', trigger: '写邮件', response: '猜测用户喜欢长邮件', confidence: 0.9 });
  assert.equal(trusted.status, 'active');
  assert.equal(inferred.status, 'candidate');
  assert.deepEqual(service.scenarios.search({ userId: 'default', query: '月度会员欢迎邮件' }).scenarios.map((item) => item.id), [trusted.id]);
});

test('hybrid retrieval preserves scope isolation and exposes structured traces', async (t) => {
  const { root, store, service } = await fixture();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const projectA = service.scenarios.propose({ scope: 'project', subjectId: 'project-a', title: '南沙发布流程', trigger: '南沙版本发布', response: '先运行动画验收再发布', projectVerified: true, confidence: 0.95 });
  service.scenarios.propose({ scope: 'project', subjectId: 'project-b', title: '机密供应商流程', trigger: '南沙版本发布', response: '联系 B 项目供应商', projectVerified: true, confidence: 0.95 });
  const result = service.scenarios.search({ projectId: 'project-a', query: '南沙发布' });
  assert.deepEqual(result.scenarios.map((item) => item.id), [projectA.id]);
  assert.equal(result.retrievalTrace.candidateCount, 1);
  assert.equal(result.retrievalTrace.lexicalCount, 1);
  assert.equal(result.retrievalTrace.ranked[0].factors.lexical > 0, true);
});

test('offline FTS retrieval meets the stage-four recall and precision gates', async (t) => {
  const { root, store, service } = await fixture();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const cases = [
    ['火山咖啡退款', '处理火山咖啡退款时核对订单号'], ['极光相机保修', '极光相机保修需要购买凭证'], ['青竹发票抬头', '青竹发票抬头使用公司全称'],
    ['海盐会员欢迎', '海盐会员欢迎信使用简短格式'], ['星轨项目发布', '星轨项目发布前执行回归'], ['银杏供应商付款', '银杏供应商付款需要财务批准'],
    ['云帆库存盘点', '云帆库存盘点每周五进行'], ['赤霞广告复盘', '赤霞广告复盘关注转化成本'], ['月桂招聘面试', '月桂招聘面试由负责人复核'],
    ['琥珀数据导出', '琥珀数据导出必须脱敏'],
  ];
  const expected = new Map();
  for (const [query, response] of cases) {
    const item = service.scenarios.propose({ scope: 'user', subjectId: 'default', title: query, trigger: query, response, userConfirmed: true, confidence: 0.95 });
    expected.set(query, item.id);
  }
  let recalled = 0;
  let relevantReturned = 0;
  let totalReturned = 0;
  for (const [query] of cases) {
    const result = service.scenarios.search({ userId: 'default', query, limit: 10 });
    const ids = result.scenarios.map((item) => item.id);
    if (ids.includes(expected.get(query))) recalled += 1;
    relevantReturned += ids.filter((id) => id === expected.get(query)).length;
    totalReturned += ids.length;
  }
  const recallAt10 = recalled / cases.length;
  const precisionAt10 = relevantReturned / totalReturned;
  assert.equal(recallAt10 >= 0.9, true, `Recall@10=${recallAt10}`);
  assert.equal(precisionAt10 >= 0.85, true, `Precision@10=${precisionAt10}`);
});

test('an explicit correction pauses recalled memory and creates a governed replacement', async (t) => {
  const { root, store, service } = await fixture();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const old = service.propose({ scope: 'user', userId: 'default', fact: '欢迎邮件使用长格式', origin: 'user', userConfirmed: true, confidence: 0.95, sourceMessageId: 'old' });
  const result = service.recordRecallOutcome({ memoryId: old.id, threadId: 'thread-1', outcome: 'corrected', correction: '欢迎邮件使用简短格式', scope: 'user', userId: 'default', sourceMessageId: 'correction' });
  assert.equal(store.getMemory(old.id).status, 'paused');
  assert.equal(result.replacement.fact, '欢迎邮件使用简短格式');
  assert.equal(result.replacement.status, 'candidate');
  assert.equal(store.listMemoryRecallOutcomes({ threadId: 'thread-1' }).length, 1);
});
