export function cloneColleagueSections(sections) {
  return sections.map((section) => ({ ...section, itemIds: [...section.itemIds], agentIds: undefined }));
}

export function sectionIdForColleagueItem(sections, itemId) {
  return sections.find((section) => section.itemIds.includes(itemId))?.id || 'unassigned';
}

export function placeColleagueItem(sections, itemId, sectionId, beforeItemId) {
  const next = cloneColleagueSections(sections).map((section) => ({ ...section, itemIds: section.itemIds.filter((id) => id !== itemId) }));
  const target = next.find((section) => section.id === sectionId) || next.find((section) => section.id === 'unassigned');
  if (!target) return next;
  const targetIndex = beforeItemId ? target.itemIds.indexOf(beforeItemId) : -1;
  target.itemIds.splice(targetIndex >= 0 ? targetIndex : target.itemIds.length, 0, itemId);
  return [...next.filter((section) => section.id !== 'unassigned'), ...next.filter((section) => section.id === 'unassigned')];
}
