import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runJsonHandler } from '../../core/json-handler.mjs';
import { AutomationError } from '../../core/errors.mjs';
import { requireSubscriptionId } from '../../core/event-queue.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson } from '../../core/private-state.mjs';

export const LABEL = 'org.localautomation.local-automation.drive-comments';
export const LIMITS = Object.freeze({ threads: 1000, replies: 1000, text: 16000, stateBytes: 8 * 1024 * 1024,
  queued: 1000, handlerStdoutBytes: 16384, handlerMilliseconds: 20000 });
const HASH = /^[a-f0-9]{64}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const RECEIPT = /^[a-zA-Z0-9._:/-]{1,256}$/;
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && Object.keys(v).sort().join('\0') === [...keys].sort().join('\0');
const time = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v));
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export class MonitorError extends AutomationError {}
const fail = (code) => { throw new MonitorError(code, 'The Drive comments monitor could not safely complete this operation.'); };
const nativeId = (v) => typeof v === 'string' && /^[a-zA-Z0-9_.-]{1,256}$/.test(v);

export function defaultMonitorPaths() {
  const appDir = path.join(os.userInfo().homedir, 'Library', 'Application Support', 'Local Automation', 'drive-comments');
  return { appDir, configPath: path.join(appDir, 'config.json'), statePath: path.join(appDir, 'state.json'),
    lockPath: path.join(appDir, 'run.lock') };
}

export function validateConfig(v) {
  if (!exact(v, ['schemaVersion', 'subscriptionId', 'fileId', 'pollIntervalSeconds', 'handler'])
    || v.schemaVersion !== 1 || typeof v.fileId !== 'string' || !/^[a-zA-Z0-9_-]{10,128}$/.test(v.fileId)
    || v.pollIntervalSeconds !== 30) fail('INVALID_DRIVE_COMMENTS_CONFIG');
  try { requireSubscriptionId(v.subscriptionId); } catch { fail('INVALID_DRIVE_COMMENTS_CONFIG'); }
  if (!exact(v.handler, ['command', 'cwd']) || !Array.isArray(v.handler.command)
    || v.handler.command.length < 1 || v.handler.command.length > 20
    || v.handler.command.some((arg) => typeof arg !== 'string' || arg.length > 4096 || /[\x00-\x1f\x7f]/.test(arg))
    || !path.isAbsolute(v.handler.command[0]) || typeof v.handler.cwd !== 'string'
    || !path.isAbsolute(v.handler.cwd) || v.handler.cwd.length > 4096 || /[\x00-\x1f\x7f]/.test(v.handler.cwd)) {
    fail('INVALID_DRIVE_COMMENTS_CONFIG');
  }
  return { schemaVersion: 1, subscriptionId: v.subscriptionId, fileId: v.fileId, pollIntervalSeconds: 30,
    handler: { command: [...v.handler.command], cwd: v.handler.cwd } };
}

function normalizeItem(v, reply = false) {
  if (!object(v) || !nativeId(v.id) || typeof v.deleted !== 'boolean') fail('DRIVE_COMMENTS_SOURCE_INVALID');
  if (v.deleted) return { id: v.id, content: '', createdTime: null, modifiedTime: null,
    deleted: true, author: null, ...(reply ? { action: null } : { resolved: false }) };
  if (typeof v.content !== 'string' || v.content.length > LIMITS.text || !time(v.createdTime)
    || !time(v.modifiedTime) || !object(v.author) || typeof v.author.me !== 'boolean'
    || typeof v.author.displayName !== 'string' || v.author.displayName.length > 512
    || (reply ? ![null, undefined, 'resolve', 'reopen'].includes(v.action) : typeof v.resolved !== 'boolean')) {
    fail('DRIVE_COMMENTS_SOURCE_INVALID');
  }
  return { id: v.id, content: v.content, createdTime: v.createdTime, modifiedTime: v.modifiedTime,
    deleted: false, author: { displayName: v.author.displayName, me: v.author.me },
    ...(reply ? { action: v.action ?? null } : { resolved: v.resolved }) };
}

export function normalizeThreads(source, config) {
  if (!object(source) || source.fileId !== config.fileId || !Array.isArray(source.comments)
    || source.comments.length > LIMITS.threads) fail('DRIVE_COMMENTS_SOURCE_INVALID');
  const ids = new Set();
  const threads = source.comments.map((raw) => {
    const item = normalizeItem(raw);
    if (ids.has(item.id)) fail('DRIVE_COMMENTS_SOURCE_INVALID');
    ids.add(item.id);
    const quoted = raw.quotedFileContent ?? null;
    if (quoted !== null && (!object(quoted) || typeof quoted.mimeType !== 'string'
      || quoted.mimeType.length > 128 || typeof quoted.value !== 'string' || quoted.value.length > LIMITS.text)) {
      fail('DRIVE_COMMENTS_SOURCE_INVALID');
    }
    const replies = raw.replies ?? [];
    if (!Array.isArray(replies) || replies.length > LIMITS.replies) fail('DRIVE_COMMENTS_SOURCE_INVALID');
    const replyIds = new Set();
    const normalizedReplies = replies.map((reply) => {
      const normalized = normalizeItem(reply, true);
      if (replyIds.has(normalized.id)) fail('DRIVE_COMMENTS_SOURCE_INVALID');
      replyIds.add(normalized.id);
      return normalized;
    }).sort((a, b) => a.id.localeCompare(b.id));
    return { ...item, quotedFileContent: quoted === null ? null : { mimeType: quoted.mimeType, value: quoted.value },
      replies: normalizedReplies };
  }).sort((a, b) => a.id.localeCompare(b.id));
  if (Buffer.byteLength(JSON.stringify(threads)) > LIMITS.stateBytes / 2) fail('DRIVE_COMMENTS_SOURCE_TOO_LARGE');
  return threads;
}

// Native item IDs and versions preserve every author; the project agent decides whether a reply needs action.
function versionsFor(threads) {
  return Object.fromEntries(threads.flatMap((thread) => [
    [`comment:${thread.id}`, hash({ ...thread, replies: undefined })],
    ...thread.replies.map((reply) => [`reply:${thread.id}:${reply.id}`, hash(reply)]),
  ]));
}

function changedItems(thread, before) {
  const items = [{ ...thread, itemId: `comment:${thread.id}`, replies: undefined },
    ...thread.replies.map((reply) => ({ ...reply, itemId: `reply:${thread.id}:${reply.id}` }))];
  return items.filter((item) => {
    const { itemId, ...version } = item;
    return !item.deleted && before[itemId] !== hash(version);
  }).map((item) => item.itemId);
}

function loadConfig(options) {
  return validateConfig(options.config ?? readPrivateJson(options.configPath, 'DRIVE_COMMENTS_CONFIG_UNAVAILABLE', 65536));
}
function timestamp(now) {
  const value = new Date(now());
  if (!Number.isFinite(value.getTime())) fail('DRIVE_COMMENTS_CLOCK_INVALID');
  return value.toISOString();
}
async function readSource(options, config) {
  let source;
  try { source = await options.readComments(config); } catch { fail('DRIVE_COMMENTS_SOURCE_UNAVAILABLE'); }
  return normalizeThreads(source, config);
}
function saveState(statePath, state) {
  if (Buffer.byteLength(JSON.stringify(state, null, 2)) + 1 > LIMITS.stateBytes) fail('DRIVE_COMMENTS_STATE_TOO_LARGE');
  writePrivateJson(statePath, state);
}
function loadState(statePath, config) {
  return validateSavedState(readPrivateJson(statePath, 'DRIVE_COMMENTS_NOT_SEEDED', LIMITS.stateBytes), config);
}
function validateSavedState(s, config) {
  if (!exact(s, ['schemaVersion', 'identitySha256', 'seededAt', 'lastSuccessfulPollAt', 'sequence', 'versions', 'queue', 'terminalCount'])
    || s.schemaVersion !== 1 || !HASH.test(s.identitySha256) || !time(s.seededAt) || !time(s.lastSuccessfulPollAt)
    || !Number.isSafeInteger(s.sequence) || s.sequence < 0 || !Number.isSafeInteger(s.terminalCount)
    || s.terminalCount < 0 || !object(s.versions) || Object.keys(s.versions).length > LIMITS.threads * (LIMITS.replies + 1)
    || Object.entries(s.versions).some(([key, value]) => !/^(comment:[a-zA-Z0-9_.-]+|reply:[a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+)$/.test(key) || !HASH.test(value))
    || !Array.isArray(s.queue) || s.queue.length > LIMITS.queued) fail('DRIVE_COMMENTS_STATE_INVALID');
  if (s.identitySha256 !== hash(config)) fail('DRIVE_COMMENTS_CONFIG_CHANGED');
  let previous = 0;
  for (const job of s.queue) {
    if (!exact(job, ['event', 'delivery']) || !exact(job.event, ['schemaVersion', 'source', 'eventId', 'subscriptionId', 'sequence', 'fileId', 'createdAt', 'thread', 'activity'])
      || job.event.schemaVersion !== 1 || job.event.source !== 'drive-comments' || job.event.fileId !== config.fileId
      || job.event.subscriptionId !== config.subscriptionId || !Number.isSafeInteger(job.event.sequence)
      || job.event.sequence <= previous || job.event.sequence > s.sequence || !time(job.event.createdAt)
      || job.event.eventId !== `drive-comments:${config.subscriptionId}:${job.event.sequence}`) fail('DRIVE_COMMENTS_STATE_INVALID');
    previous = job.event.sequence;
    const normalized = normalizeThreads({ fileId: config.fileId, comments: [job.event.thread] }, config)[0];
    if (JSON.stringify(normalized) !== JSON.stringify(job.event.thread) || !Array.isArray(job.event.activity)
      || !job.event.activity.length || new Set(job.event.activity).size !== job.event.activity.length
      || job.event.activity.some((id) => !changedItems(normalized, {}).includes(id))) fail('DRIVE_COMMENTS_STATE_INVALID');
    const d = job.delivery;
    if (!exact(d, ['status', 'attempts', 'receipt', 'nextAttemptAt', 'code'])
      || !['queued', 'running', 'failed', 'uncertain'].includes(d.status)
      || !Number.isSafeInteger(d.attempts) || d.attempts < 0 || d.attempts > 3
      || !(d.receipt === null || (typeof d.receipt === 'string' && RECEIPT.test(d.receipt)))
      || !(d.code === null || (typeof d.code === 'string' && CODE.test(d.code)))
      || !(d.nextAttemptAt === null || time(d.nextAttemptAt))
      || (d.status === 'queued' && (d.attempts >= 3 || d.receipt !== null))
      || (d.status === 'running' && (!d.receipt || d.attempts < 1))
      || (d.status === 'failed' && (d.attempts < 1 || d.receipt !== null || !d.nextAttemptAt))
      || (d.status === 'uncertain' && d.attempts < 1)
      || (job !== s.queue[0] && d.status !== 'queued')) fail('DRIVE_COMMENTS_STATE_INVALID');
  }
  return s;
}

export async function seedMonitor(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'DRIVE_COMMENTS_POLL_BUSY' };
  try {
    if (existsSync(options.statePath)) fail('DRIVE_COMMENTS_ALREADY_SEEDED');
    const threads = await readSource(options, config);
    const now = timestamp(options.now ?? Date.now);
    const state = { schemaVersion: 1, identitySha256: hash(config), seededAt: now, lastSuccessfulPollAt: now,
      sequence: 0, versions: versionsFor(threads), queue: [], terminalCount: 0 };
    saveState(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}
function validateResult(result) {
  if (!object(result) || Object.keys(result).some((k) => !['status', 'receipt', 'code'].includes(k))
    || !['running', 'complete', 'blocked', 'busy', 'failed'].includes(result.status)
    || (result.receipt !== undefined && (typeof result.receipt !== 'string' || !RECEIPT.test(result.receipt)))
    || (['running', 'blocked'].includes(result.status) && !result.receipt)
    || (result.status === 'blocked' && !result.code)
    || (result.code !== undefined && (typeof result.code !== 'string' || !CODE.test(result.code)))) fail('DRIVE_COMMENTS_HANDLER_INVALID');
  return result;
}
function queuedDelivery() { return { status: 'queued', attempts: 0, receipt: null, nextAttemptAt: null, code: null }; }

async function handleActive(state, config, options, now) {
  const active = state.queue[0];
  if (!active || active.delivery.status === 'uncertain') return;
  const d = active.delivery;
  if (d.status === 'failed' && (d.attempts >= 3 || Date.parse(d.nextAttemptAt) > Date.parse(now))) return;
  const checking = d.status === 'running';
  const priorStatus = d.status;
  if (!checking) d.attempts += 1;
  // Persist uncertainty before a handler can act. A lost process cannot cause automatic replay.
  d.status = 'uncertain';
  saveState(options.statePath, state);
  let result;
  try {
    result = validateResult(await (options.handle ?? invokeHandler)(
      structuredClone({ ...active.event, delivery: { ...d, status: priorStatus } }), config));
  } catch {
    d.code = 'DRIVE_COMMENTS_DELIVERY_UNCERTAIN';
    return;
  }
  if (result.status === 'complete' || result.status === 'blocked') {
    writePrivateJson(path.join(`${options.statePath}.receipts`, `${active.event.sequence}.json`), {
      schemaVersion: 1, eventId: active.event.eventId, sequence: active.event.sequence,
      status: result.status, receipt: result.receipt ?? d.receipt, code: result.code ?? null,
      attempts: d.attempts, finishedAt: now,
    });
    state.queue.shift();
    state.terminalCount += 1;
    return { status: result.status, terminalEventId: active.event.eventId, code: result.code ?? null };
  } else if (result.status === 'running' || (checking && result.status === 'busy')) {
    d.status = 'running';
    d.receipt = result.receipt ?? d.receipt;
    d.nextAttemptAt = null;
    d.code = result.code ?? null;
  } else if (result.status === 'busy') {
    Object.assign(d, queuedDelivery(), { attempts: d.attempts - 1 });
  } else {
    d.status = 'failed';
    d.receipt = null;
    d.code = result.code ?? null;
    d.nextAttemptAt = new Date(Date.parse(now) + 30000 * 2 ** (d.attempts - 1)).toISOString();
  }
}

export async function runMonitor(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'DRIVE_COMMENTS_POLL_BUSY' };
  try {
    const state = loadState(options.statePath, config);
    const threads = await readSource(options, config);
    const now = timestamp(options.now ?? Date.now);
    if (Date.parse(now) < Date.parse(state.lastSuccessfulPollAt)) fail('DRIVE_COMMENTS_CLOCK_ROLLBACK');
    for (const thread of threads) {
      const activity = changedItems(thread, state.versions);
      if (!activity.length) continue;
      if (state.queue.length >= LIMITS.queued) fail('DRIVE_COMMENTS_QUEUE_FULL');
      if (state.sequence === Number.MAX_SAFE_INTEGER) fail('DRIVE_COMMENTS_SEQUENCE_EXHAUSTED');
      state.sequence += 1;
      state.queue.push({ event: { schemaVersion: 1, source: 'drive-comments',
        eventId: `drive-comments:${config.subscriptionId}:${state.sequence}`, subscriptionId: config.subscriptionId,
        sequence: state.sequence, fileId: config.fileId, createdAt: now, thread, activity }, delivery: queuedDelivery() });
    }
    // Retain disappeared IDs too: a temporarily omitted resolved thread cannot replay its old content.
    Object.assign(state.versions, versionsFor(threads));
    state.lastSuccessfulPollAt = now;
    saveState(options.statePath, state);
    const outcome = await handleActive(state, config, options, now);
    saveState(options.statePath, state);
    // A checked project refusal ends this event; transport failures and uncertainty still hold the queue.
    return { ...safeStatus(state), ...(outcome?.status === 'blocked' ? outcome : {}) };
  } finally { release(); }
}
export function retryFailedEvent(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'DRIVE_COMMENTS_POLL_BUSY' };
  try {
    const state = loadState(options.statePath, config);
    const active = state.queue[0];
    if (active?.delivery.status !== 'failed' || active.delivery.attempts !== 3
      || options.eventId !== active.event.eventId) fail('DRIVE_COMMENTS_RETRY_NOT_AVAILABLE');
    active.delivery = queuedDelivery();
    saveState(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}
export function safeStatus(input) {
  const s = input.statePath ? loadState(input.statePath, loadConfig(input)) : input;
  const active = s.queue[0];
  return { status: active?.delivery.status ?? 'idle', sequence: s.sequence,
    observedItemCount: Object.keys(s.versions).length, queuedCount: s.queue.length,
    activeSequence: active?.event.sequence ?? null, activeChangeCount: active?.event.activity.length ?? 0,
    nextAttemptAt: active?.delivery.nextAttemptAt ?? null, attempts: active?.delivery.attempts ?? 0,
    lastSuccessfulPollAt: s.lastSuccessfulPollAt, seededAt: s.seededAt, terminalCount: s.terminalCount,
    code: active?.delivery.code ?? null };
}
// A successful exit is only transport success; the consumer must return its checked outcome.
export async function invokeHandler(event, inputConfig) {
  const config = validateConfig(inputConfig);
  const input = JSON.stringify(event);
  if (Buffer.byteLength(input) > LIMITS.stateBytes) return { status: 'failed', code: 'DRIVE_COMMENTS_EVENT_TOO_LARGE' };
  return runJsonHandler(config.handler, input, LIMITS, {
    validate: validateResult,
    startFailure: { status: 'failed', code: 'DRIVE_COMMENTS_HANDLER_START_FAILED' },
    uncertain: new MonitorError('DRIVE_COMMENTS_HANDLER_UNCERTAIN', 'The Drive comments handler outcome requires reconciliation.'),
  });
}

export function validateEvent(value, inputConfig) {
  const config = validateConfig(inputConfig);
  if (!object(value)) fail('DRIVE_COMMENTS_EVENT_INVALID');
  const { delivery, ...event } = value;
  const state = { schemaVersion: 1, identitySha256: hash(config), seededAt: event.createdAt,
    lastSuccessfulPollAt: event.createdAt, sequence: event.sequence, versions: {},
    queue: [{ event, delivery: queuedDelivery() }], terminalCount: 0 };
  // Reuse the same validator used for persisted events, without reading or writing state.
  validateSavedState(state, config);
  if (delivery !== undefined && (!exact(delivery, ['status', 'attempts', 'receipt', 'nextAttemptAt', 'code'])
    || !['queued', 'running', 'failed'].includes(delivery.status)
    || !Number.isSafeInteger(delivery.attempts) || delivery.attempts < 1 || delivery.attempts > 3
    || !(delivery.receipt === null || (typeof delivery.receipt === 'string' && RECEIPT.test(delivery.receipt)))
    || !(delivery.nextAttemptAt === null || time(delivery.nextAttemptAt))
    || !(delivery.code === null || (typeof delivery.code === 'string' && CODE.test(delivery.code)))
    || (delivery.status === 'running' && !delivery.receipt))) fail('DRIVE_COMMENTS_EVENT_INVALID');
  return structuredClone(value);
}
