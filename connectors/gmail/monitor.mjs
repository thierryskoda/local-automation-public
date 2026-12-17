import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runJsonHandler } from '../../core/json-handler.mjs';
import { AutomationError } from '../../core/errors.mjs';
import { requireSubscriptionId } from '../../core/event-queue.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson } from '../../core/private-state.mjs';
import { MESSAGE_ID, validateQuery } from './client.mjs';

export const LABEL = 'org.localautomation.local-automation.gmail';
export const LIMITS = Object.freeze({ seen: 100000, queued: 500, stateBytes: 8 * 1024 * 1024,
  handlerStdoutBytes: 16384, handlerMilliseconds: 20000 });
const DAY = 86400;
const HASH = /^[a-f0-9]{64}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && Object.keys(v).sort().join('\0') === [...keys].sort().join('\0');
const time = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fail = (code) => { throw new AutomationError(code, 'The Gmail monitor could not safely complete this operation.'); };
const timestamp = (now) => new Date(now()).toISOString();
const dayOf = (value) => Math.floor(Date.parse(value) / 1000 / DAY);
const queued = () => ({ status: 'queued', attempts: 0, receipt: null, nextAttemptAt: null, code: null });

export function validateInstance(instance) {
  if (typeof instance !== 'string' || instance.length > 48 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(instance)) fail('INVALID_GMAIL_INSTANCE');
  return instance;
}
export function gmailLabel(instance = null) {
  return instance === null ? LABEL : `${LABEL}.${validateInstance(instance)}`;
}

export function defaultMonitorPaths(instance = null) {
  const root = path.join(os.userInfo().homedir, 'Library', 'Application Support', 'Local Automation', 'gmail');
  const appDir = instance === null ? root : path.join(root, 'instances', validateInstance(instance));
  return { ...(instance === null ? {} : { instance }), appDir, configPath: path.join(appDir, 'config.json'), statePath: path.join(appDir, 'state.json'),
    lockPath: path.join(appDir, 'run.lock') };
}

export function validateConfig(v) {
  if ((!exact(v, ['schemaVersion', 'subscriptionId', 'account', 'pollIntervalSeconds', 'handler'])
      && !exact(v, ['schemaVersion', 'subscriptionId', 'account', 'pollIntervalSeconds', 'handler', 'query']))
    || v.schemaVersion !== 1 || typeof v.account !== 'string' || v.account.length > 254
    || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v.account) || v.pollIntervalSeconds !== 60) fail('INVALID_GMAIL_CONFIG');
  try {
    requireSubscriptionId(v.subscriptionId);
    if (Object.hasOwn(v, 'query')) validateQuery(v.query);
  } catch { fail('INVALID_GMAIL_CONFIG'); }
  if (!exact(v.handler, ['command', 'cwd']) || !Array.isArray(v.handler.command) || v.handler.command.length !== 2
    || v.handler.command.some((arg) => typeof arg !== 'string' || !path.isAbsolute(arg)
      || arg.length > 4096 || /[\x00-\x1f\x7f]/.test(arg))
    || typeof v.handler.cwd !== 'string' || !path.isAbsolute(v.handler.cwd)
    || v.handler.cwd.length > 4096 || /[\x00-\x1f\x7f]/.test(v.handler.cwd)) fail('INVALID_GMAIL_CONFIG');
  return { schemaVersion: 1, subscriptionId: v.subscriptionId, account: v.account, pollIntervalSeconds: 60,
    ...(Object.hasOwn(v, 'query') ? { query: v.query } : {}),
    handler: { command: [...v.handler.command], cwd: v.handler.cwd } };
}
const loadConfig = (options) => validateConfig(options.config ?? readPrivateJson(options.configPath, 'GMAIL_CONFIG_UNAVAILABLE', 65536));
const save = (file, state) => {
  if (Buffer.byteLength(JSON.stringify(state, null, 2)) > LIMITS.stateBytes - 1) fail('GMAIL_STATE_TOO_LARGE');
  writePrivateJson(file, state);
};

function validDelivery(d, { persisted = true } = {}) {
  return exact(d, ['status', 'attempts', 'receipt', 'nextAttemptAt', 'code'])
    && (persisted ? ['queued', 'running', 'failed', 'uncertain'] : ['queued', 'running', 'failed']).includes(d.status)
    && Number.isSafeInteger(d.attempts) && d.attempts >= (persisted ? 0 : 1) && d.attempts <= 3
    && (d.receipt === null || (typeof d.receipt === 'string' && HASH.test(d.receipt)))
    && (d.code === null || (typeof d.code === 'string' && CODE.test(d.code)))
    && (d.nextAttemptAt === null || time(d.nextAttemptAt))
    && (d.status !== 'queued' || (d.attempts < (persisted ? 3 : 4) && d.receipt === null && d.nextAttemptAt === null))
    && (d.status !== 'running' || (d.attempts > 0 && d.receipt !== null && d.nextAttemptAt === null))
    && (d.status !== 'failed' || (d.attempts > 0 && d.receipt === null && d.nextAttemptAt !== null))
    && (d.status !== 'uncertain' || d.attempts > 0);
}

function validEvent(event, config) {
  return exact(event, ['schemaVersion', 'source', 'eventId', 'subscriptionId', 'account', 'messageId', 'activatedAt', 'createdAt'])
    && event.schemaVersion === 1 && event.source === 'gmail' && event.account === config.account
    && event.subscriptionId === config.subscriptionId && typeof event.messageId === 'string' && MESSAGE_ID.test(event.messageId)
    && event.eventId === `gmail:${config.subscriptionId}:${event.messageId}`
    && time(event.activatedAt) && time(event.createdAt) && Date.parse(event.createdAt) >= Date.parse(event.activatedAt);
}
export function validateEvent(value, inputConfig) {
  const config = validateConfig(inputConfig);
  if (!object(value)) fail('GMAIL_EVENT_INVALID');
  const { delivery, ...event } = value;
  if (!validEvent(event, config) || !validDelivery(delivery, { persisted: false })) fail('GMAIL_EVENT_INVALID');
  return structuredClone(value);
}

function loadState(file, config, { ready = true } = {}) {
  const s = readPrivateJson(file, 'GMAIL_STATE_UNAVAILABLE', LIMITS.stateBytes);
  if (!exact(s, ['schemaVersion', 'identitySha256', 'activatedAt', 'ready', 'lastSuccessfulPollAt', 'reconcileDay', 'reconcileUntilDay', 'seen', 'queue', 'terminalCount'])
    || s.schemaVersion !== 1 || s.identitySha256 !== hash(config) || !time(s.activatedAt) || typeof s.ready !== 'boolean'
    || !(s.lastSuccessfulPollAt === null || (time(s.lastSuccessfulPollAt) && Date.parse(s.lastSuccessfulPollAt) >= Date.parse(s.activatedAt)))
    || !Number.isSafeInteger(s.reconcileDay) || s.reconcileDay < dayOf(s.activatedAt)
    || !Number.isSafeInteger(s.reconcileUntilDay) || s.reconcileUntilDay < s.reconcileDay
    || s.reconcileUntilDay > dayOf(s.lastSuccessfulPollAt ?? s.activatedAt)
    || !Array.isArray(s.seen) || s.seen.length > LIMITS.seen || new Set(s.seen).size !== s.seen.length
    || s.seen.some((id) => typeof id !== 'string' || !MESSAGE_ID.test(id))
    || !Array.isArray(s.queue) || s.queue.length > LIMITS.queued
    || !Number.isSafeInteger(s.terminalCount) || s.terminalCount < 0
    || s.seen.length !== s.queue.length + s.terminalCount) fail('GMAIL_STATE_INVALID');
  const seen = new Set(s.seen);
  const jobs = new Set();
  for (const job of s.queue) {
    if (!exact(job, ['event', 'delivery']) || !validEvent(job.event, config)
      || job.event.activatedAt !== s.activatedAt || !seen.has(job.event.messageId) || jobs.has(job.event.messageId)
      || !validDelivery(job.delivery) || (job !== s.queue[0] && job.delivery.status !== 'queued')) fail('GMAIL_STATE_INVALID');
    jobs.add(job.event.messageId);
  }
  if (ready && !s.ready) fail('GMAIL_SEED_INCOMPLETE');
  return s;
}

// Every post-activation UTC day is rescanned forever: delayed indexing cannot fall
// behind a moving timestamp watermark or a fixed lookback window.
export function intervalsFor(state, now) {
  const currentDay = dayOf(now);
  const firstDay = dayOf(state.activatedAt);
  if (Date.parse(now) < Date.parse(state.activatedAt) || currentDay < firstDay || (state.lastSuccessfulPollAt && Date.parse(now) < Date.parse(state.lastSuccessfulPollAt))) fail('GMAIL_CLOCK_ROLLBACK');
  const older = state.reconcileDay;
  const days = currentDay > firstDay ? [currentDay, older] : [currentDay];
  // Freeze each rotation's final older day. Otherwise a Mac waking only once a
  // day can chase the expanding horizon forever and never revisit its first day.
  const cycleDone = older >= state.reconcileUntilDay;
  return { intervals: days.map((day) => ({ after: day === firstDay ? Math.floor(Date.parse(state.activatedAt) / 1000) - 1 : day * DAY - 1,
    before: (day + 1) * DAY })),
  reconcileDay: cycleDone ? firstDay : older + 1,
  reconcileUntilDay: cycleDone ? Math.max(firstDay, currentDay - 1) : state.reconcileUntilDay };
}

export async function doctor(options) {
  const config = loadConfig(options);
  const activatedAt = timestamp(options.now ?? Date.now);
  await options.checkAccount(config);
  const { intervals } = intervalsFor({ activatedAt, reconcileDay: dayOf(activatedAt), reconcileUntilDay: dayOf(activatedAt) }, activatedAt);
  const ids = await options.readIds({ ...intervals[0], ...(config.query === undefined ? {} : { query: config.query }) });
  validateIds(ids);
  return { status: 'READY', code: 'GMAIL_DOCTOR_OK', candidateCount: ids.length };
}
function validateIds(ids) {
  if (!Array.isArray(ids) || ids.length > 1000 || new Set(ids).size !== ids.length
    || ids.some((id) => typeof id !== 'string' || !MESSAGE_ID.test(id))) fail('GMAIL_SOURCE_INVALID');
}

export async function seedMonitor(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'GMAIL_POLL_BUSY' };
  try {
    if (existsSync(options.statePath)) fail('GMAIL_ALREADY_SEEDED');
    const activatedAt = timestamp(options.now ?? Date.now);
    const state = { schemaVersion: 1, identitySha256: hash(config), activatedAt, ready: false,
      lastSuccessfulPollAt: null, reconcileDay: dayOf(activatedAt), reconcileUntilDay: dayOf(activatedAt), seen: [], queue: [], terminalCount: 0 };
    // Persist activation before provider access. Do not baseline IDs returned during
    // this read: arrivals racing setup must still reach the project guard.
    save(options.statePath, state);
    return await finishSeed(state, config, options);
  } finally { release(); }
}

async function finishSeed(state, config, options) {
  const now = timestamp(options.now ?? Date.now);
  const { intervals } = intervalsFor(state, now);
  await options.checkAccount(config);
  for (const interval of intervals) validateIds(await options.readIds({ ...interval, ...(config.query === undefined ? {} : { query: config.query }) }));
  // Keep both the original activation and every ID eligible for normal detection.
  state.ready = true;
  state.lastSuccessfulPollAt = now;
  save(options.statePath, state);
  return safeStatus(state);
}
export async function resumeSeed(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'GMAIL_POLL_BUSY' };
  try {
    const state = loadState(options.statePath, config, { ready: false });
    if (state.ready || state.seen.length || state.queue.length || state.terminalCount) fail('GMAIL_SEED_RESUME_NOT_AVAILABLE');
    return await finishSeed(state, config, options);
  } finally { release(); }
}

function append(state, config, ids, now) {
  const seen = new Set(state.seen);
  for (const messageId of ids) {
    if (seen.has(messageId)) continue;
    if (seen.size >= LIMITS.seen) fail('GMAIL_SEEN_FULL');
    if (state.queue.length >= LIMITS.queued) fail('GMAIL_QUEUE_FULL');
    seen.add(messageId);
    state.seen.push(messageId);
    state.queue.push({ event: { schemaVersion: 1, source: 'gmail', eventId: `gmail:${config.subscriptionId}:${messageId}`,
      subscriptionId: config.subscriptionId, account: config.account, messageId, activatedAt: state.activatedAt,
      createdAt: now }, delivery: queued() });
  }
}
function validateResult(result) {
  if (!object(result) || Object.keys(result).some((k) => !['status', 'receipt', 'code'].includes(k))
    || !['complete', 'running', 'failed', 'busy'].includes(result.status)
    || (result.receipt !== undefined && (typeof result.receipt !== 'string' || !HASH.test(result.receipt)))
    || (result.status === 'running' && !result.receipt)
    || (result.code !== undefined && (typeof result.code !== 'string' || !CODE.test(result.code)))) fail('GMAIL_HANDLER_INVALID');
  return result;
}
async function handleActive(state, config, options, now) {
  const active = state.queue[0];
  if (!active || (active.delivery.status === 'uncertain' && !options.reconcileOnlyReceipt)) return;
  if (options.reconcileOnlyReceipt && !active.delivery.receipt) fail('GMAIL_RECONCILE_NOT_AVAILABLE');
  const d = active.delivery;
  if (d.status === 'failed' && (d.attempts >= 3 || Date.parse(d.nextAttemptAt) > Date.parse(now))) return;
  const priorStatus = d.status;
  const checking = priorStatus === 'running' || (priorStatus === 'uncertain' && options.reconcileOnlyReceipt);
  if (!checking) d.attempts++;
  d.status = 'uncertain';
  save(options.statePath, state);
  let result;
  try {
    result = validateResult(await (options.handle ?? invokeHandler)({ ...structuredClone(active.event),
      delivery: { ...d, status: checking ? 'running' : priorStatus } }, config));
    if (checking && result.receipt !== undefined && result.receipt !== d.receipt) fail('GMAIL_RECEIPT_CHANGED');
  } catch { d.code = 'GMAIL_DELIVERY_UNCERTAIN'; return; }
  if (result.status === 'complete') {
    writePrivateJson(path.join(`${options.statePath}.receipts`, `${active.event.messageId}.json`), {
      schemaVersion: 1, eventId: active.event.eventId, messageId: active.event.messageId,
      receipt: result.receipt ?? d.receipt, code: result.code ?? null, attempts: d.attempts, finishedAt: now,
    });
    state.queue.shift();
    state.terminalCount++;
  } else if (checking && (result.status === 'failed' || (options.reconcileOnlyReceipt && result.status === 'busy'))) {
    // A failed receipt read is not evidence that the original work never ran.
    d.code = result.code ?? 'GMAIL_DELIVERY_UNCERTAIN';
  } else if (result.status === 'running' || (checking && result.status === 'busy')) {
    Object.assign(d, { status: 'running', receipt: result.receipt ?? d.receipt, nextAttemptAt: null, code: result.code ?? null });
  } else if (result.status === 'busy') {
    Object.assign(d, queued(), { attempts: d.attempts - 1 });
  } else {
    Object.assign(d, { status: 'failed', receipt: null, code: result.code ?? null,
      nextAttemptAt: new Date(Date.parse(now) + 60000 * 2 ** (d.attempts - 1)).toISOString() });
  }
}

export async function runMonitor(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'GMAIL_POLL_BUSY' };
  try {
    const state = loadState(options.statePath, config);
    const now = timestamp(options.now ?? Date.now);
    const { intervals, reconcileDay, reconcileUntilDay } = intervalsFor(state, now);
    await options.checkAccount(config);
    const hadActive = state.queue.length > 0;
    if (hadActive) {
      // Reconcile/drain existing work before new source IDs compete for queue space.
      // A later incomplete read leaves these delivery outcomes durable, while
      // source cursors and unqueued IDs remain unchanged for the next full scan.
      await handleActive(state, config, options, now);
      save(options.statePath, state);
    }
    const ids = new Set();
    for (const interval of intervals) {
      const page = await options.readIds({ ...interval, ...(config.query === undefined ? {} : { query: config.query }) });
      validateIds(page);
      for (const id of page) ids.add(id);
    }
    append(state, config, ids, now);
    state.reconcileDay = reconcileDay;
    state.reconcileUntilDay = reconcileUntilDay;
    state.lastSuccessfulPollAt = now;
    save(options.statePath, state);
    if (!hadActive) await handleActive(state, config, options, now);
    save(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}

export async function reconcileEvent(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'GMAIL_POLL_BUSY' };
  try {
    const state = loadState(options.statePath, config);
    const active = state.queue[0];
    if (active?.delivery.status !== 'uncertain' || !active.delivery.receipt
      || options.messageId !== active.event.messageId) fail('GMAIL_RECONCILE_NOT_AVAILABLE');
    const now = timestamp(options.now ?? Date.now);
    intervalsFor(state, now);
    await handleActive(state, config, { ...options, reconcileOnlyReceipt: true }, now);
    save(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}

export function enqueueMessage(options) {
  const config = loadConfig(options);
  if (typeof options.messageId !== 'string' || !MESSAGE_ID.test(options.messageId)) fail('GMAIL_MESSAGE_ID_INVALID');
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'GMAIL_POLL_BUSY' };
  try {
    const state = loadState(options.statePath, config);
    const now = timestamp(options.now ?? Date.now);
    intervalsFor(state, now);
    append(state, config, [options.messageId], now);
    save(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}
export function retryFailedEvent(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'GMAIL_POLL_BUSY' };
  try {
    const state = loadState(options.statePath, config);
    const active = state.queue[0];
    if (active?.delivery.status !== 'failed' || active.delivery.attempts !== 3
      || options.messageId !== active.event.messageId) fail('GMAIL_RETRY_NOT_AVAILABLE');
    active.delivery = queued();
    save(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}
export function safeStatus(input) {
  const s = input.statePath ? loadState(input.statePath, loadConfig(input), { ready: false }) : input;
  const active = s.queue[0];
  return { status: s.ready ? active?.delivery.status ?? 'idle' : 'initializing', activatedAt: s.activatedAt,
    lastSuccessfulPollAt: s.lastSuccessfulPollAt, observedMessageCount: s.seen.length,
    queuedCount: s.queue.length, terminalCount: s.terminalCount, activeMessageId: active?.event.messageId ?? null,
    activeReceipt: active?.delivery.receipt ?? null, attempts: active?.delivery.attempts ?? 0,
    nextAttemptAt: active?.delivery.nextAttemptAt ?? null, code: active?.delivery.code ?? null };
}

// The static local process gets identity metadata only. A successful process exit
// needs a validated project outcome; malformed or lost output remains uncertain.
export async function invokeHandler(event, inputConfig) {
  const config = validateConfig(inputConfig);
  const input = JSON.stringify(event);
  return runJsonHandler(config.handler, input, LIMITS, {
    validate: validateResult,
    startFailure: { status: 'failed', code: 'GMAIL_HANDLER_START_FAILED' },
    uncertain: new AutomationError('GMAIL_HANDLER_UNCERTAIN', 'The Gmail delivery requires reconciliation.'),
  });
}
