export type AgentExchangeMarkerAgent = { id: string; name: string };
export type AgentExchangeMarkerMessage = {
  exchangeId?: string;
  messageKind?: string;
  targetAgentId?: string;
  sourceAgentId?: string;
  content?: string;
  handoff?: { targetAgentId?: string; sourceAgentId?: string; objective?: string };
};

export function resolveAgentExchangeMarker(
  message: AgentExchangeMarkerMessage,
  agents: AgentExchangeMarkerAgent[],
  messages?: AgentExchangeMarkerMessage[],
): { prefix: string; agent: AgentExchangeMarkerAgent | null; name: string };
