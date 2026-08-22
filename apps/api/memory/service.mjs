import { createHash, randomUUID } from 'node:crypto';
import { routeMemoryCandidate } from './router.mjs';
import { createScenarioMemoryService } from './scenarios.mjs';

function stableKey(parts) {
  return createHash('sha256').update(parts.map((value) => String(value || '')).join('\0')).digest('hex');
}

export function createMemoryService({ ledger, store }) {
  const scenarios = createScenarioMemoryService({ store });
  function event(type, memoryId, input = {}) {
    return store.putMemoryEvent({
      idempotencyKey: input.idempotencyKey || stableKey([type, memoryId, input.actorType, input.actorId, input.revision, input.reason]),
      memoryId,
      type,
      actorType: input.actorType || 'system',
      actorId: input.actorId || '',
      payload: input.payload || {},
      status: input.status || 'completed',
      error: input.error || '',
    });
  }

  return {
    revision(input = {}) {
      return store.memoryRevision(input);
    },
    propose(input = {}) {
      const sourceHash = input.sourceHash || stableKey([input.origin, input.sourceRuntimeId, input.sourceSessionId, input.sourceMessageId, input.threadId, input.fact]);
      const entry = routeMemoryCandidate(ledger, { ...input, sourceHash });
      const recorded = store.updateMemory(entry.id, {
        sourceRuntimeId: input.sourceRuntimeId || '',
        sourceSessionId: input.sourceSessionId || '',
        sourceMessageId: input.sourceMessageId || '',
        createdRevision: input.createdRevision || store.memoryRevision(),
      });
      event('memory.proposed', recorded.id, {
        idempotencyKey: input.idempotencyKey || `propose:${sourceHash}`,
        actorType: input.origin === 'user' ? 'user' : 'runtime',
        actorId: input.sourceRuntimeId || input.sourceAgentId || '',
        payload: { scope: recorded.scope, status: recorded.status, sourceHash },
      });
      if (recorded.status === 'accepted') event('memory.accepted', recorded.id, { idempotencyKey: `auto-accept:${sourceHash}`, actorType: 'policy' });
      return recorded;
    },
    importCandidate(input = {}) {
      if (!['user', 'agent'].includes(input.scope)) throw new Error('Imported Hermes memory must target user or agent scope.');
      const subjectId = input.scope === 'user' ? String(input.userId || 'default') : String(input.subjectId || input.sourceAgentId || input.agentId || '');
      if (!subjectId) throw new Error('Imported memory subject is required.');
      const sourceHash = input.sourceHash || stableKey(['import', input.profileName, input.scope, input.fact]);
      const entry = ledger.propose({
        scope: input.scope,
        subjectId,
        fact: input.fact,
        kind: input.kind || (input.scope === 'user' ? 'personal_fact' : 'agent_experience'),
        origin: input.origin || 'hermes-import',
        sourceAgentId: input.sourceAgentId || '',
        sourceHash,
        confidence: Number(input.confidence ?? 0.55),
        reason: input.reason || 'Imported from Hermes and awaiting confirmation',
        statusReason: 'import_waiting_confirmation',
        provenance: input.provenance || [],
      });
      const recorded = store.updateMemory(entry.id, { sourceRuntimeId: 'hermes', createdRevision: store.memoryRevision() });
      event('memory.proposed', recorded.id, { idempotencyKey: input.idempotencyKey || `import:${sourceHash}`, actorType: 'system', actorId: input.profileName || 'hermes', payload: { scope: recorded.scope, status: 'candidate', imported: true } });
      return recorded;
    },
    search(input = {}) {
      const selection = ledger.packetWithReceipt(input);
      if (selection.entries.length) store.touchMemoryRecall(selection.entries.map((entry) => entry.id));
      const revision = store.memoryRevision();
      const scenarioSelection = scenarios.search({ ...input, limit: Math.min(8, Number(input.scenarioLimit || 8)) });
      const receipt = input.threadId ? store.putMemoryReceipt({
        id: input.receiptId || `memory_receipt_${randomUUID()}`,
        threadId: input.threadId,
        runId: input.runId || '',
        runtimeId: input.runtimeId || '',
        agentId: input.agentId || '',
        query: input.query || '',
        memoryRevision: revision,
        included: [
          ...selection.entries.map((entry) => ({ id: entry.id, scope: entry.scope, kind: entry.kind, reason: 'hybrid_rank' })),
          ...scenarioSelection.scenarios.map((entry) => ({ id: entry.id, scope: entry.scope, kind: 'scenario', reason: 'hybrid_rank' })),
        ],
        excluded: selection.excluded,
      }) : null;
      return { ...selection, scenarios: scenarioSelection.scenarios, scenarioRetrievalTrace: scenarioSelection.retrievalTrace, revision, receipt };
    },
    recordRecallOutcome(input = {}) {
      const outcome = ['accepted', 'corrected', 'rejected'].includes(input.outcome) ? input.outcome : 'accepted';
      const targetId = String(input.memoryId || input.scenarioId || '');
      if (!targetId) throw new Error('A recalled memory or scenario is required.');
      let replacement = null;
      if (outcome === 'corrected') {
        if (input.memoryId) {
          const current = store.getMemory(input.memoryId);
          if (!current) throw new Error('The recalled memory does not exist.');
          ledger.pause(input.memoryId);
          const sourceHash = stableKey(['recall-correction', input.memoryId, input.correction]);
          replacement = ledger.propose({
            ...current,
            fact: input.correction,
            origin: 'user',
            authority: 'user_confirmed',
            confidence: 0.95,
            sourceHash,
            supersedesId: input.memoryId,
            reason: 'User corrected recalled memory',
            statusReason: 'correction_waiting_confirmation',
          });
          replacement = store.updateMemory(replacement.id, { sourceMessageId: input.sourceMessageId || '', sourceRuntimeId: input.sourceRuntimeId || '', createdRevision: store.memoryRevision() });
          event('memory.proposed', replacement.id, { idempotencyKey: `recall-correction:${sourceHash}`, actorType: 'user', actorId: input.actorId || 'default', payload: { supersedesId: input.memoryId, correction: true } });
        } else if (input.scenarioId) {
          scenarios.pause(input.scenarioId);
          replacement = scenarios.propose({ ...input, title: input.replacementTitle || input.correction, summary: input.correction, response: input.replacementResponse || input.correction, userConfirmed: true, confidence: 0.95, authority: 'user_confirmed' });
        }
      }
      const recorded = store.putMemoryRecallOutcome({ ...input, outcome, replacementId: replacement?.id || '' });
      return { ...recorded, replacement };
    },
    confirm(id, input = {}) {
      const entry = ledger.accept(id, { confidence: input.confidence, supersedesId: input.supersedesId || null });
      if (!entry) return null;
      event('memory.accepted', id, { idempotencyKey: input.idempotencyKey || `confirm:${id}`, actorType: 'user', actorId: input.actorId || 'default' });
      return entry;
    },
    update(id, input = {}) {
      const current = store.getMemory(id);
      if (!current) return null;
      const replacement = ledger.propose({
        ...current,
        fact: input.fact,
        kind: input.kind || current.kind,
        origin: 'user',
        sourceHash: stableKey(['update', id, input.fact]),
        confidence: Number(input.confidence ?? current.confidence),
        companyId: input.companyId === undefined ? current.companyId : input.companyId,
        projectId: input.projectId === undefined ? current.projectId : input.projectId,
        authority: input.authority === undefined ? current.authority : input.authority,
        conflictIds: input.conflictIds === undefined ? current.conflictIds : input.conflictIds,
        supersedesId: id,
      });
      const accepted = ledger.accept(replacement.id, { confidence: Number(input.confidence ?? current.confidence), supersedesId: id });
      event('memory.updated', accepted.id, { idempotencyKey: input.idempotencyKey || `update:${id}:${accepted.id}`, actorType: 'user', payload: { supersedesId: id } });
      return accepted;
    },
    forget(id, input = {}) {
      const current = store.getMemory(id);
      if (!current) return null;
      const deletedAt = new Date().toISOString();
      const entry = store.updateMemory(id, { status: 'forgotten', statusReason: 'forgotten', deletedAt, deletionReason: input.reason || 'user_requested' });
      event('memory.forgotten', id, { idempotencyKey: input.idempotencyKey || `forget:${id}`, actorType: 'user', actorId: input.actorId || 'default', reason: input.reason });
      return entry;
    },
    purge(id, input = {}) {
      const current = store.getMemory(id);
      if (!current) return false;
      event('memory.purged', id, { idempotencyKey: input.idempotencyKey || `purge:${id}:${Date.now()}`, actorType: 'user', payload: { scope: current.scope, subjectId: current.subjectId } });
      return store.deleteMemory(id);
    },
    receipts(threadId, limit = 100) {
      return store.listMemoryReceipts({ threadId, limit });
    },
    events(memoryId = '', limit = 100) {
      return store.listMemoryEvents({ memoryId, limit });
    },
    scenarios,
  };
}
