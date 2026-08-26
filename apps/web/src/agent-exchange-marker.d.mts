export type AgentExchangeMarkerAgent = { id: string; name: string };
export type AgentExchangeMarkerMessage = {
  id?: string;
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

export function selectAgentExchangeMarkerMessageIds(messages?: AgentExchangeMarkerMessage[]): string[];

export function resolveAgentExchangePresentation(
  exchange: { sourceAgentId: string; targetAgentId: string; status: string; messages?: unknown[] } | undefined,
  viewerAgentId: string | null | undefined,
  agents?: AgentExchangeMarkerAgent[],
  fallback?: { agent?: AgentExchangeMarkerAgent | null; name?: string; status?: string },
): { agent: AgentExchangeMarkerAgent | null; name: string; status: string; active: boolean; prefix: string; showAgentName: boolean };
