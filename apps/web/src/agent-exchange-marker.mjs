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

export function selectAgentExchangeMarkerMessageIds(messages = []) {
  const selected = [];
  const represented = new Set();
  for (const message of messages) {
    const exchangeId = String(message?.exchangeId || '');
    const kind = String(message?.messageKind || '');
    if (!exchangeId || represented.has(exchangeId) || !['exchange_started', 'exchange_received', 'exchange_result'].includes(kind)) continue;
    represented.add(exchangeId);
    selected.push(String(message.id || ''));
  }
  return selected.filter(Boolean);
}

export function resolveAgentExchangePresentation(exchange, viewerAgentId, agents = [], fallback = {}) {
  const counterpartId = exchange
    ? (viewerAgentId === exchange.targetAgentId ? exchange.sourceAgentId : exchange.targetAgentId)
    : fallback.agent?.id;
  const agent = agents.find((item) => item.id === counterpartId) || fallback.agent || null;
  const name = agent?.name || fallback.name || 'Agent';
  const status = exchange?.status || fallback.status || 'running';
  const active = ['created', 'delivered', 'running', 'summarizing'].includes(status);
  const prefix = status === 'summarizing'
    ? `${name} 已回复，正在整理结果`
    : status === 'completed'
      ? `${exchange?.messages?.length || 2} messages with`
      : status === 'failed' || status === 'cancelled'
        ? `与 ${name} 的通讯失败`
        : `正在与 ${name} 通讯`;
  return { agent, name, status, active, prefix, showAgentName: status === 'completed' };
}
