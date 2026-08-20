export function agentFromSourceProfile(state, sourceProfile) {
  const profile = String(sourceProfile || '').trim();
  if (!profile) return null;
  return (state.agents || []).find((agent) => agent.profileName === profile || agent.id === profile) || null;
}

export function actorFromSourceProfile(state, sourceProfile) {
  const profile = String(sourceProfile || '').trim();
  if (!profile) return { type: 'user', id: 'default' };
  const agent = agentFromSourceProfile(state, profile);
  if (!agent) throw Object.assign(new Error('当前 Runtime Profile 没有对应的 Frakio Agent。'), { status: 403, code: 'COMPANY_AGENT_IDENTITY_REQUIRED' });
  return { type: 'agent', id: agent.id, agent };
}
