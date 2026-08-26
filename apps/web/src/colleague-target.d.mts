export function resolveColleagueComposerAgentId(thread: {
  threadKind?: string;
  ownerAgentId?: string | null;
  primaryAgentId?: string | null;
  activeAgentId?: string | null;
  defaultAgentId?: string | null;
  collaboration?: { activeAgentId?: string | null };
} | null | undefined, fallbackAgentId?: string): string;
