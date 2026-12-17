// @ts-check
/** @typedef {'whatsapp' | 'slack'} Source */
/**
 * @typedef {{eventId:string, kind:'messages.available', subscriptionId:string, observedAt:string} &
 * ({source:'whatsapp', payload:{incomingCount:number}} |
 * {source:'slack', payload:{incomingCount:number} | {messageTs:string, jobId?:string}})} Candidate
 * @typedef {Candidate & {status:'pending'|'failed'|'delivered', attempts:number,
 * lastAttemptAt:string|null, deliveredAt:string|null}} QueueEvent
 */
import { AutomationError } from './errors.mjs';

export const MAX_DELIVERY_ATTEMPTS = 3;
const MAX_TERMINAL_EVENTS = 200;
const EVENT_ID_RE = /^[a-z0-9][a-z0-9:/._-]{0,199}$/;
const SUBSCRIPTION_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}\/[a-z0-9][a-z0-9-]{0,31}$/;

function validTimestamp(value) {
  return typeof value === 'string' && !Number.isNaN(new Date(value).getTime());
}

export function requireSubscriptionId(value) {
  if (typeof value !== 'string' || !SUBSCRIPTION_ID_RE.test(value)) {
    throw new AutomationError('INVALID_SUBSCRIPTION_ID', 'subscriptionId must be a lowercase namespace/name pair.');
  }
  return value;
}

const ALLOWED_SOURCES = new Set(['whatsapp', 'slack']);
const SLACK_TS_RE = /^(?:0|[1-9][0-9]{0,17})\.[0-9]{1,6}$/;

function validPayload(event) {
  const payload = event.payload;
  if (!payload || Array.isArray(payload) || typeof payload !== 'object') return false;
  const keys = Object.keys(payload).sort().join(',');
  if (keys === 'incomingCount') {
    return Number.isSafeInteger(payload.incomingCount) && payload.incomingCount > 0;
  }
  if (typeof payload.messageTs !== 'string') return false;
  if (event.source === 'slack' && keys === 'messageTs') return SLACK_TS_RE.test(payload.messageTs);
  // A thread watch carries the job id beside the reply timestamp. The id is the
  // subscription id, so a queue event cannot name a job it does not belong to.
  return event.source === 'slack' && keys === 'jobId,messageTs'
    && payload.jobId === event.subscriptionId && SUBSCRIPTION_ID_RE.test(payload.jobId)
    && SLACK_TS_RE.test(payload.messageTs);
}

/**
 * @param {unknown} queue
 * @param {{source?:Source}} [options]
 * @returns {QueueEvent[]}
 */
export function validateEventQueue(queue, { source } = {}) {
  if (source !== undefined && !ALLOWED_SOURCES.has(source)) {
    throw new AutomationError('QUEUE_INVALID', 'The durable event queue is invalid.');
  }
  if (!Array.isArray(queue) || queue.length > 500) throw new AutomationError('QUEUE_INVALID', 'The durable event queue is invalid.');
  const ids = new Set();
  for (const event of queue) {
    if (!event || Array.isArray(event) || typeof event !== 'object'
      || typeof event.eventId !== 'string' || !EVENT_ID_RE.test(event.eventId) || ids.has(event.eventId)
      || !ALLOWED_SOURCES.has(event.source) || (source && event.source !== source)
      || event.kind !== 'messages.available'
      || requireSubscriptionId(event.subscriptionId) !== event.subscriptionId
      || !validTimestamp(event.observedAt)
      || !['pending', 'delivered', 'failed'].includes(event.status)
      || !Number.isSafeInteger(event.attempts) || event.attempts < 0 || event.attempts > MAX_DELIVERY_ATTEMPTS
      || !validPayload(event)
      || !(event.lastAttemptAt === null || validTimestamp(event.lastAttemptAt))
      || !(event.deliveredAt === null || validTimestamp(event.deliveredAt))) {
      throw new AutomationError('QUEUE_INVALID', 'The durable event queue contains an invalid event.');
    }
    ids.add(event.eventId);
  }
  return queue;
}

/**
 * @param {QueueEvent[]} queue
 * @param {Candidate[]} candidates
 * @returns {QueueEvent[]}
 */
export function enqueueEvents(queue, candidates) {
  validateEventQueue(queue);
  const ids = new Set(queue.map(({ eventId }) => eventId));
  const next = [...queue];
  for (const candidate of candidates) {
    if (ids.has(candidate.eventId)) continue;
    next.push({ ...candidate, status: 'pending', attempts: 0, lastAttemptAt: null, deliveredAt: null });
    ids.add(candidate.eventId);
  }
  return pruneQueue(validateEventQueue(next));
}

/**
 * @param {QueueEvent[]} queue
 * @returns {QueueEvent[]}
 */
export function pendingEvents(queue) {
  return validateEventQueue(queue).filter(({ status }) => status === 'pending');
}

/**
 * @param {QueueEvent[]} queue
 * @param {string[]} eventIds
 * @param {string} attemptedAt
 * @param {boolean} delivered
 * @returns {QueueEvent[]}
 */
export function markDeliveryAttempt(queue, eventIds, attemptedAt, delivered) {
  const selected = new Set(eventIds);
  /** @type {QueueEvent[]} */
  const next = validateEventQueue(queue).map((event) => {
    if (!selected.has(event.eventId) || event.status !== 'pending') return event;
    const attempts = event.attempts + 1;
    return {
      ...event,
      attempts,
      lastAttemptAt: attemptedAt,
      status: delivered ? 'delivered' : (attempts >= MAX_DELIVERY_ATTEMPTS ? 'failed' : 'pending'),
      deliveredAt: delivered ? attemptedAt : null,
    };
  });
  return pruneQueue(next);
}

/**
 * @param {QueueEvent[]} queue
 * @param {string} eventId
 * @returns {QueueEvent[]}
 */
export function requeueDeliveredEvent(queue, eventId) {
  let found = false;
  /** @type {QueueEvent[]} */
  const next = validateEventQueue(queue).map((event) => {
    if (event.eventId !== eventId) return event;
    found = true;
    if (event.status !== 'delivered') return event;
    return { ...event, status: 'pending', attempts: 0, lastAttemptAt: null, deliveredAt: null };
  });
  if (!found) throw new AutomationError('EVENT_NOT_FOUND', 'No retained queue event matches that exact ID.');
  return next;
}

/**
 * @param {QueueEvent[]} queue
 * @param {string} eventId
 * @returns {QueueEvent[]}
 */
export function retryFailedEvent(queue, eventId) {
  let found = false;
  /** @type {QueueEvent[]} */
  const next = validateEventQueue(queue).map((event) => {
    if (event.eventId !== eventId) return event;
    found = true;
    if (event.status !== 'failed') throw new AutomationError('EVENT_NOT_FAILED', 'Only a failed event can be retried manually.');
    return { ...event, status: 'pending', attempts: 0, lastAttemptAt: null, deliveredAt: null };
  });
  if (!found) throw new AutomationError('EVENT_NOT_FOUND', 'No retained queue event matches that exact ID.');
  return next;
}

/**
 * @param {QueueEvent[]} queue
 * @returns {QueueEvent[]}
 */
export function pruneQueue(queue) {
  const active = queue.filter(({ status }) => status === 'pending');
  const terminal = queue.filter(({ status }) => status !== 'pending').slice(-MAX_TERMINAL_EVENTS);
  return [...terminal, ...active];
}
