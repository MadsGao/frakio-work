import { randomUUID } from 'node:crypto';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'expired']);
const ACTIVE_STATUSES = new Set(['open', 'confirmed', 'executing']);

export const WORKING_OPERATION_SCHEMAS = Object.freeze({
  email_send: { requiredSlots: ['recipient', 'subject', 'body'], sensitiveSlots: ['recipient', 'cc', 'bcc'] },
  project_card: { requiredSlots: ['title', 'description', 'desiredOutcome'], sensitiveSlots: [] },
  approval: { requiredSlots: ['approvalId', 'decision'], sensitiveSlots: [] },
  handoff: { requiredSlots: ['targetAgentId', 'objective', 'reason'], sensitiveSlots: [] },
});

function problem(message, code, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

function schemaFor(type) {
  const schema = WORKING_OPERATION_SCHEMAS[String(type || '')];
  if (!schema) throw problem(`Unsupported working operation type: ${type}`, 'WORKING_OPERATION_TYPE_INVALID', 400);
  return schema;
}

function slotValue(slot) {
  return slot && typeof slot === 'object' && 'value' in slot ? slot.value : slot;
}

function hasValue(slot) {
  const value = slotValue(slot);
  return value !== null && value !== undefined && String(value).trim() !== '';
}

function normalizeSlots(type, slots = {}, sourceMessageIds = [], at = new Date().toISOString()) {
  const schema = schemaFor(type);
  return Object.fromEntries(Object.entries(slots || {}).flatMap(([key, input]) => {
    const detail = input && typeof input === 'object' && 'value' in input ? input : { value: input };
    if (detail.value === undefined) return [];
    return [[key, {
      value: detail.value,
      sensitive: detail.sensitive === true || schema.sensitiveSlots.includes(key),
      confidence: Math.max(0, Math.min(1, Number(detail.confidence ?? 1))),
      sourceMessageIds: [...new Set([...(detail.sourceMessageIds || []), ...sourceMessageIds].filter(Boolean))],
      updatedAt: detail.updatedAt || at,
    }]];
  }));
}

function missingSlots(operation) {
  return operation.requiredSlots.filter((key) => !hasValue(operation.slots?.[key]));
}

function publicOperation(operation, { includeSensitive = false } = {}) {
  return {
    ...operation,
    slots: Object.fromEntries(Object.entries(operation.slots || {}).map(([key, slot]) => [key, {
      ...slot,
      value: slot.sensitive && !includeSensitive ? '[sensitive]' : slot.value,
    }])),
    missingSlots: missingSlots(operation),
  };
}

function projectOperations(store, threadId, { includeTerminal = true } = {}) {
  const latest = new Map();
  for (const event of store.listThreadContextEvents(threadId, { limit: 50000 })) {
    if (!String(event.eventType || '').startsWith('operation.')) continue;
    const operation = event.payload?.operation;
    if (!operation?.id) continue;
    const current = latest.get(operation.id);
    if (!current || Number(operation.revision || 0) >= Number(current.revision || 0)) latest.set(operation.id, operation);
  }
  return [...latest.values()]
    .filter((operation) => includeTerminal || ACTIVE_STATUSES.has(operation.status))
    .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
}

export function createWorkingStateService({ store, clock = () => new Date().toISOString() } = {}) {
  function list(threadId, options = {}) {
    return projectOperations(store, threadId, options);
  }

  function get(threadId, operationId) {
    return list(threadId).find((operation) => operation.id === operationId) || null;
  }

  function append(operation, eventType, actor = {}) {
    store.putThreadContextEvent({
      threadId: operation.threadId,
      eventType,
      actorType: actor.type || 'system',
      actorId: actor.id || '',
      sourceId: operation.id,
      sourceRevision: operation.revision,
      visibility: 'internal',
      authority: actor.authority || (actor.type === 'user' ? 'user_confirmed' : 'system_recorded'),
      payload: { operation },
      createdAt: operation.updatedAt,
    });
    return operation;
  }

  function open(input = {}, actor = {}) {
    const type = String(input.type || '');
    const schema = schemaFor(type);
    const at = clock();
    const operationId = String(input.operationId || `operation_${randomUUID()}`);
    const existing = get(input.threadId, operationId);
    if (existing) return existing;
    const operation = {
      id: operationId,
      threadId: String(input.threadId || ''),
      type,
      status: 'open',
      requiredSlots: [...schema.requiredSlots],
      slots: normalizeSlots(type, input.slots, input.sourceMessageIds, at),
      confirmationRevision: null,
      ownerAgentId: String(input.ownerAgentId || actor.id || ''),
      sourceMessageIds: [...new Set(input.sourceMessageIds || [])],
      expiresAt: input.expiresAt || null,
      revision: 1,
      createdAt: at,
      updatedAt: at,
      error: '',
    };
    if (!operation.threadId) throw problem('Working operation thread is required.', 'WORKING_OPERATION_THREAD_REQUIRED', 400);
    return append(operation, 'operation.opened', actor);
  }

  function patch(operationId, input = {}, actor = {}) {
    const current = get(input.threadId, operationId);
    if (!current) throw problem('Working operation does not exist.', 'WORKING_OPERATION_NOT_FOUND', 404);
    if (TERMINAL_STATUSES.has(current.status) || current.status === 'executing') throw problem('Working operation can no longer be edited.', 'WORKING_OPERATION_NOT_EDITABLE');
    if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== current.revision) throw problem('Working operation revision is stale.', 'WORKING_OPERATION_REVISION_CONFLICT');
    const at = clock();
    const patchSlots = normalizeSlots(current.type, input.slots, input.sourceMessageIds, at);
    const changed = Object.entries(patchSlots).some(([key, slot]) => JSON.stringify(slot.value) !== JSON.stringify(current.slots?.[key]?.value));
    const operation = {
      ...current,
      slots: { ...current.slots, ...patchSlots },
      sourceMessageIds: [...new Set([...(current.sourceMessageIds || []), ...(input.sourceMessageIds || [])])],
      status: changed && current.status === 'confirmed' ? 'open' : current.status,
      confirmationRevision: changed && current.status === 'confirmed' ? null : current.confirmationRevision,
      revision: current.revision + 1,
      updatedAt: at,
      error: '',
    };
    return append(operation, 'operation.patched', actor);
  }

  function transition(operationId, action, input = {}, actor = {}) {
    const current = get(input.threadId, operationId);
    if (!current) throw problem('Working operation does not exist.', 'WORKING_OPERATION_NOT_FOUND', 404);
    if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== current.revision) throw problem('Working operation revision is stale.', 'WORKING_OPERATION_REVISION_CONFLICT');
    const normalizedAction = String(action || '');
    const allowed = {
      confirm: ['open'], execute: ['confirmed'], complete: ['executing'], fail: ['confirmed', 'executing'], cancel: ['open', 'confirmed'], expire: ['open', 'confirmed'],
    }[normalizedAction] || [];
    if (!allowed.includes(current.status)) throw problem(`Cannot ${normalizedAction} an operation in ${current.status}.`, 'WORKING_OPERATION_TRANSITION_INVALID');
    const missing = missingSlots(current);
    if (normalizedAction === 'confirm' && missing.length) throw Object.assign(problem('Working operation is missing required slots.', 'WORKING_OPERATION_INCOMPLETE'), { details: { missingSlots: missing } });
    if (normalizedAction === 'execute' && current.confirmationRevision !== current.revision) throw problem('Working operation confirmation is stale.', 'WORKING_OPERATION_CONFIRMATION_STALE');
    const status = { confirm: 'confirmed', execute: 'executing', complete: 'completed', fail: 'failed', cancel: 'cancelled', expire: 'expired' }[normalizedAction];
    const at = clock();
    const operation = {
      ...current,
      status,
      revision: current.revision + 1,
      confirmationRevision: normalizedAction === 'confirm' ? current.revision + 1 : current.confirmationRevision,
      updatedAt: at,
      error: normalizedAction === 'fail' ? String(input.error || 'Operation failed.').slice(0, 2000) : '',
    };
    return append(operation, `operation.${status}`, actor);
  }

  function expireDue(threadId, at = Date.now()) {
    const expired = [];
    for (const operation of list(threadId, { includeTerminal: false })) {
      if (operation.expiresAt && Date.parse(operation.expiresAt) <= at) expired.push(transition(operation.id, 'expire', { threadId, expectedRevision: operation.revision }, { type: 'system' }));
    }
    return expired;
  }

  return { open, patch, transition, get, list, expireDue, public: publicOperation };
}
