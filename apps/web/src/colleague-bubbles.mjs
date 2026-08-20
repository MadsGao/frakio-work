export function buildColleagueBubblePositions(items) {
  const positions = {};
  items.forEach((item, index) => {
    if (!item.connectable) {
      positions[item.key] = 'single';
      return;
    }
    const previous = items[index - 1];
    const next = items[index + 1];
    const connectsPrevious = Boolean(previous?.connectable && previous.senderId === item.senderId);
    const connectsNext = Boolean(next?.connectable && next.senderId === item.senderId);
    positions[item.key] = connectsPrevious
      ? connectsNext ? 'middle' : 'end'
      : connectsNext ? 'start' : 'single';
  });
  return positions;
}

export function isColleagueTextBubble(kind, content) {
  if (kind !== 'text') return false;
  const value = String(content || '').trim();
  if (!value) return false;
  return !/(^|\n)\s*(?:[-*+] |\d+[.)] |#{1,6} |>|```|\|)/.test(value);
}

export function shouldStartColleagueNewBoundary(lastActivityAt, nextActivityAt, idleMs = 300_000) {
  const previous = Number(lastActivityAt);
  const next = Number(nextActivityAt);
  return Number.isFinite(previous) && Number.isFinite(next) && next >= previous && next - previous >= idleMs;
}
