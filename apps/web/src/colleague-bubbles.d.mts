export type ColleagueBubblePosition = 'single' | 'start' | 'middle' | 'end';

export function buildColleagueBubblePositions(items: Array<{
  key: string;
  senderId: string;
  connectable: boolean;
}>): Record<string, ColleagueBubblePosition>;

export function isColleagueTextBubble(kind: string, content: string): boolean;

export function shouldStartColleagueNewBoundary(lastActivityAt: number, nextActivityAt: number, idleMs?: number): boolean;
