export function agentCompletionNotificationsEnabled(agents = [], agentId = '') {
  if (!agentId) return true;
  const agent = agents.find((item) => item.id === agentId);
  return agent?.notifications !== false;
}
