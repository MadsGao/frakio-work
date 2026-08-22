function packetRecords(packet = {}) {
  return [...(packet.relevantHistory || []), ...(packet.recentConversation || [])];
}

function searchableText(records = []) {
  return records.map((record) => String(record?.content || '')).join('\n').toLowerCase();
}

export function evaluateContextReplay(packet = {}, expectations = {}) {
  const records = packetRecords(packet);
  const text = searchableText(records);
  const required = (expectations.mustContain || []).map((value) => String(value));
  const forbidden = (expectations.mustNotContain || []).map((value) => String(value));
  const present = required.filter((value) => text.includes(value.toLowerCase()));
  const leaked = forbidden.filter((value) => text.includes(value.toLowerCase()));
  return {
    requiredCount: required.length,
    presentCount: present.length,
    mustInformationCoverage: required.length ? present.length / required.length : 1,
    missing: required.filter((value) => !present.includes(value)),
    leaked,
    recordCount: records.length,
    recentCount: packet.recentConversation?.length || 0,
    relevantCount: packet.relevantHistory?.length || 0,
  };
}
