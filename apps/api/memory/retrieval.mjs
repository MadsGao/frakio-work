const SCOPE_WEIGHT = { project: 1, vault: 0.92, company: 0.84, agent: 0.76, user: 0.7, thread: 0.62 };
const AUTHORITY_WEIGHT = { user_confirmed: 1, system_verified: 0.96, project_verified: 0.94, policy: 0.9, agent_proposed: 0.45, inferred: 0.35 };

function recency(updatedAt, at = Date.now()) {
  const ageDays = Math.max(0, (at - Date.parse(updatedAt || 0)) / 86400000);
  return Math.exp(-ageDays / 180);
}

function normalizedRank(rank, position) {
  if (Number.isFinite(rank)) return 1 / (1 + Math.abs(rank));
  return 1 / (60 + Number(position || 1));
}

export function reciprocalRankFusion(channels = [], k = 60) {
  const scores = new Map();
  for (const channel of channels) {
    for (const [index, item] of (channel || []).entries()) {
      const id = typeof item === 'string' ? item : item.id;
      if (id) scores.set(id, (scores.get(id) || 0) + 1 / (k + index + 1));
    }
  }
  return scores;
}

export function rankMemoryCandidates(entries = [], { query = '', lexical = [], semantic = [], limit = 24, at = Date.now() } = {}) {
  const lexicalById = new Map(lexical.map((item) => [item.id, normalizedRank(item.rank, item.position)]));
  const semanticById = new Map(semantic.map((item, index) => [item.id, Number(item.score ?? 1 / (index + 1))]));
  const rrf = reciprocalRankFusion([lexical, semantic]);
  const hasQuery = Boolean(String(query || '').trim());
  const trace = [];
  const ranked = entries.map((entry) => {
    const lexicalScore = lexicalById.get(entry.id) || 0;
    const semanticScore = semanticById.get(entry.id) || 0;
    const factors = {
      lexical: lexicalScore,
      semantic: semanticScore,
      fusion: rrf.get(entry.id) || 0,
      scope: SCOPE_WEIGHT[entry.scope] || 0.4,
      authority: AUTHORITY_WEIGHT[entry.authority] || 0.4,
      confidence: Number(entry.confidence || 0),
      recency: recency(entry.updatedAt, at),
    };
    const score = (hasQuery ? lexicalScore * 0.48 + semanticScore * 0.14 + factors.fusion * 3 : 0)
      + factors.scope * 0.12 + factors.authority * 0.12 + factors.confidence * 0.1 + factors.recency * 0.04;
    trace.push({ id: entry.id, score, factors, included: !hasQuery || lexicalScore > 0 || semanticScore > 0 });
    return { entry, score, factors };
  }).filter((item) => !hasQuery || item.factors.lexical > 0 || item.factors.semantic > 0)
    .sort((left, right) => right.score - left.score || right.entry.confidence - left.entry.confidence || right.entry.updatedAt.localeCompare(left.entry.updatedAt));
  return { entries: ranked.slice(0, limit).map((item) => item.entry), trace: trace.sort((left, right) => right.score - left.score) };
}

export function rankScenarioCandidates(scenarios = [], options = {}) {
  const asEntries = scenarios.map((scenario) => ({ ...scenario, fact: `${scenario.title} ${scenario.summary} ${scenario.trigger} ${scenario.response}` }));
  const ranked = rankMemoryCandidates(asEntries, options);
  return { scenarios: ranked.entries, trace: ranked.trace };
}
