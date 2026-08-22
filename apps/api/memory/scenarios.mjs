import { randomUUID } from 'node:crypto';
import { rankScenarioCandidates } from './retrieval.mjs';

function scopedScenarios(store, input = {}) {
  const pairs = [
    ['user', input.userId || 'default'], ['agent', input.agentId], ['company', input.companyId], ['project', input.projectId],
    ['vault', input.vaultId || input.workspaceId], ['thread', input.threadId],
  ].filter(([, subjectId]) => subjectId);
  return pairs.flatMap(([scope, subjectId]) => store.listMemoryScenarios({ scope, subjectId, status: 'active', limit: 500 }));
}

export function createScenarioMemoryService({ store }) {
  return {
    propose(input = {}) {
      const authority = input.authority || (input.userConfirmed ? 'user_confirmed' : input.systemVerified ? 'system_verified' : input.projectVerified ? 'project_verified' : 'inferred');
      const confidence = Math.max(0, Math.min(1, Number(input.confidence ?? 0.5)));
      const trusted = ['user_confirmed', 'system_verified', 'project_verified'].includes(authority) && confidence >= 0.85;
      return store.putMemoryScenario({ ...input, id: input.id || `memory_scenario_${randomUUID()}`, authority, confidence, status: input.status || (trusted ? 'active' : 'candidate') });
    },
    activate(id) {
      return store.updateMemoryScenario(id, { status: 'active', authority: 'user_confirmed', confidence: 1 });
    },
    pause(id) {
      return store.updateMemoryScenario(id, { status: 'paused' });
    },
    search(input = {}) {
      const candidates = scopedScenarios(store, input);
      const allowed = new Set(candidates.map((item) => item.id));
      const lexical = store.searchMemoryScenariosLexical({ query: input.query, limit: 500 }).filter((item) => allowed.has(item.id));
      const ranked = rankScenarioCandidates(candidates, { query: input.query, lexical, semantic: input.semantic || [], limit: input.limit || 8 });
      return { ...ranked, retrievalTrace: { query: input.query || '', candidateCount: candidates.length, lexicalCount: lexical.length, semanticCount: input.semantic?.length || 0, ranked: ranked.trace } };
    },
    list(input = {}) {
      return store.listMemoryScenarios(input);
    },
  };
}
