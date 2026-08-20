function firstAgentForIds(ids, agents) {
  for (const id of ids) {
    const agent = agents.find((item) => item.id === id);
    if (agent) return agent;
  }
  return null;
}

export function resolveAgentExchangeMarker(message, agents, messages = []) {
  const exchangeMessages = messages.filter((item) => item.exchangeId && item.exchangeId === message.exchangeId);
  const haystack = exchangeMessages.map((item) => `${item.content || ''} ${item.handoff?.objective || ''}`).join(' ');
  const mentionedIds = agents.filter((agent) => haystack.includes(agent.name) || haystack.includes(agent.id)).map((agent) => agent.id);
  const targetIds = [
    message.targetAgentId,
    message.handoff?.targetAgentId,
    ...exchangeMessages.flatMap((item) => [item.targetAgentId, item.handoff?.targetAgentId]),
    ...mentionedIds,
  ].filter(Boolean).map(String);
  const sourceIds = [
    message.sourceAgentId,
    message.handoff?.sourceAgentId,
    ...exchangeMessages.flatMap((item) => [item.sourceAgentId, item.handoff?.sourceAgentId]),
    ...mentionedIds,
  ].filter(Boolean).map(String);
  const kind = String(message.messageKind || '');
  const isReceived = kind === 'exchange_received';
  const agent = firstAgentForIds(isReceived ? sourceIds : targetIds, agents);
  return {
    prefix: kind === 'exchange_started' ? 'Message to' : isReceived ? 'Message from' : '2 messages with',
    agent,
    name: agent?.name || 'Agent',
  };
}
