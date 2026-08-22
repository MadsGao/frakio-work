import { createHash } from 'node:crypto';

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function sourceVersion(entry = {}) {
  return String(entry.updatedAt || entry.hash || digest(entry.content ?? entry.fact ?? entry).slice(0, 20));
}

function sourceIds(packet = {}) {
  return Array.from(new Set([
    ...(packet.memory || []).map((entry) => `memory:${entry.id}:${sourceVersion(entry)}`),
    ...(packet.personalKnowledge || []).map((entry) => `personal:${packet.personalVault?.id || 'personal'}:${entry.relativePath}:${sourceVersion(entry)}`),
    ...(packet.projectKnowledge || packet.knowledge || []).map((entry) => `project:${packet.vault?.id || 'project'}:${entry.relativePath}:${sourceVersion(entry)}`),
    ...(packet.projectRules || []).map((entry) => `rule:${packet.vault?.id || 'project'}:${entry.relativePath}:${sourceVersion(entry)}`),
    ...(packet.companyKnowledge || []).map((entry) => `company:${packet.companyVault?.id || 'company'}:${entry.relativePath}:${sourceVersion(entry)}`),
    ...(packet.companyRules || []).map((entry) => `company-rule:${packet.companyVault?.id || 'company'}:${entry.relativePath}:${sourceVersion(entry)}`),
    ...(packet.handoff?.recentConversation || []).map((entry) => `message:${entry.messageId || ''}`),
    ...(packet.handoff?.acceptedDecisions || []).map((entry) => `decision:${entry.messageId || ''}`),
    ...Object.entries(packet.sharedState || {}).flatMap(([kind, entries]) => (entries || []).map((entry) => `state:${kind}:${entry.id}:${entry.revision || 0}:${entry.status || 'active'}:${entry.scope || 'thread'}:${entry.authority || 'inferred'}`)),
    ...(packet.workingState || []).map((operation) => `operation:${operation.id}:${operation.revision || 0}:${operation.status || 'open'}`),
    ...(packet.scenarioMemory || []).map((scenario) => `scenario:${scenario.id}:${sourceVersion(scenario)}:${scenario.status || 'active'}`),
    ...(packet.recentConversation || []).map((entry) => `message:${entry.messageId || ''}`),
    ...(packet.relevantHistory || []).map((entry) => `history:${entry.messageId || ''}`),
    ...(packet.artifactReferences || []).map((entry) => `artifact:${entry.id || entry.path || ''}`),
  ].filter(Boolean))).sort();
}

function deltaPacket(packet, previousIds) {
  const include = (prefix, id) => !previousIds.has(`${prefix}${id}`);
  return {
    ...packet,
    memory: (packet.memory || []).filter((entry) => include('memory:', `${entry.id}:${sourceVersion(entry)}`)),
    personalKnowledge: (packet.personalKnowledge || []).filter((entry) => include('personal:', `${packet.personalVault?.id || 'personal'}:${entry.relativePath}:${sourceVersion(entry)}`)),
    projectKnowledge: (packet.projectKnowledge || packet.knowledge || []).filter((entry) => include('project:', `${packet.vault?.id || 'project'}:${entry.relativePath}:${sourceVersion(entry)}`)),
    knowledge: (packet.projectKnowledge || packet.knowledge || []).filter((entry) => include('project:', `${packet.vault?.id || 'project'}:${entry.relativePath}:${sourceVersion(entry)}`)),
    projectRules: (packet.projectRules || []).filter((entry) => include('rule:', `${packet.vault?.id || 'project'}:${entry.relativePath}:${sourceVersion(entry)}`)),
    companyKnowledge: (packet.companyKnowledge || []).filter((entry) => include('company:', `${packet.companyVault?.id || 'company'}:${entry.relativePath}:${sourceVersion(entry)}`)),
    companyRules: (packet.companyRules || []).filter((entry) => include('company-rule:', `${packet.companyVault?.id || 'company'}:${entry.relativePath}:${sourceVersion(entry)}`)),
    handoff: {
      ...(packet.handoff || {}),
      recentConversation: (packet.handoff?.recentConversation || []).filter((entry) => include('message:', entry.messageId || '')),
      acceptedDecisions: (packet.handoff?.acceptedDecisions || []).filter((entry) => include('decision:', entry.messageId || '')),
    },
    sharedState: Object.fromEntries(Object.entries(packet.sharedState || {}).map(([kind, entries]) => [kind, (entries || []).filter((entry) => include('state:', `${kind}:${entry.id}:${entry.revision || 0}:${entry.status || 'active'}:${entry.scope || 'thread'}:${entry.authority || 'inferred'}`))])),
    workingState: (packet.workingState || []).filter((operation) => include('operation:', `${operation.id}:${operation.revision || 0}:${operation.status || 'open'}`)),
    scenarioMemory: (packet.scenarioMemory || []).filter((scenario) => include('scenario:', `${scenario.id}:${sourceVersion(scenario)}:${scenario.status || 'active'}`)),
    recentConversation: (packet.recentConversation || []).filter((entry) => include('message:', entry.messageId || '')),
    relevantHistory: (packet.relevantHistory || []).filter((entry) => include('history:', entry.messageId || '')),
    artifactReferences: (packet.artifactReferences || []).filter((entry) => include('artifact:', entry.id || entry.path || '')),
  };
}

export function compileContextDelta(packet = {}, session = null, { profileRevision = '', forceFull = false } = {}) {
  const ids = sourceIds(packet);
  const packetHash = digest({
    profileRevision,
    ids,
    memory: (packet.memory || []).map((entry) => [entry.id, entry.updatedAt || '', entry.fact]),
    personalKnowledge: packet.personalKnowledge || [],
    projectKnowledge: packet.projectKnowledge || packet.knowledge || [],
    projectRules: packet.projectRules || [],
    companyKnowledge: packet.companyKnowledge || [],
    companyRules: packet.companyRules || [],
    handoff: { ...(packet.handoff || {}), createdAt: undefined },
    delivery: packet.delivery || null,
    schemaVersion: packet.schemaVersion || 1,
    sharedState: packet.sharedState || {},
    workingState: packet.workingState || [],
    scenarioMemory: packet.scenarioMemory || [],
    retrievalTrace: packet.retrievalTrace || null,
    recentConversation: packet.recentConversation || [],
    relevantHistory: packet.relevantHistory || [],
    conflicts: packet.conflicts || [],
  });
  const previous = String(session?.contextWatermark || session?.metadata?.contextWatermark || '');
  const changed = forceFull || !previous || previous !== packetHash || session?.profileRevision !== profileRevision;
  const full = forceFull || !previous;
  const previousIds = new Set(session?.metadata?.contextSourceIds || []);
  return {
    fromWatermark: previous,
    toWatermark: packetHash,
    changed,
    hash: packetHash,
    sourceIds: ids,
    packet: changed ? full ? packet : deltaPacket(packet, previousIds) : {},
    full,
  };
}

export function contextPacketForAdapter(delta, originalPacket = {}) {
  const strategy = !delta?.changed ? 'native_session' : delta.full ? 'full' : 'delta';
  const deliveryPlan = { ...(originalPacket.deliveryPlan || {}), strategy, fromWatermark: delta?.fromWatermark || '', toWatermark: delta?.toWatermark || '' };
  if (!delta?.changed) return {
    schemaVersion: originalPacket.schemaVersion,
    packetId: originalPacket.packetId,
    threadId: originalPacket.threadId,
    targetAgentId: originalPacket.targetAgentId,
    runtimeId: originalPacket.runtimeId,
    contextDelta: { ...delta, packet: undefined }, deliveryPlan,
    memory: [], scenarioMemory: [], workingState: [], personalKnowledge: [], projectKnowledge: [], projectRules: [], companyKnowledge: [], companyRules: [], handoff: originalPacket.handoff || {},
  };
  return { ...(delta.packet || originalPacket), deliveryPlan, contextDelta: { ...delta, packet: undefined } };
}
