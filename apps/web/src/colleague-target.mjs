function firstString(...values) {
  return values.map((value) => String(value || '').trim()).find(Boolean) || '';
}

export function resolveColleagueComposerAgentId(thread, fallbackAgentId = '') {
  if (!thread) return String(fallbackAgentId || '');
  if (thread.threadKind === 'home') {
    return firstString(
      thread.ownerAgentId,
      thread.primaryAgentId,
      thread.activeAgentId,
      thread.defaultAgentId,
      fallbackAgentId,
    );
  }
  return firstString(
    thread.activeAgentId,
    thread.collaboration?.activeAgentId,
    thread.defaultAgentId,
    thread.primaryAgentId,
    fallbackAgentId,
  );
}
