import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AutomationError } from '../../core/errors.mjs';
import { requireSubscriptionId } from '../../core/event-queue.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson } from '../../core/private-state.mjs';
import { compareSlackTs, inspectSlackAuth, readSlackConversation, requireConversationId, requireSlackTs, requireUserToken } from './client.mjs';
import { MESSAGE_LIMITS, legacyTextVersion, normalizeMessage, validateMessage } from './message.mjs';

export const LIMITS = Object.freeze({ messages: 3000, seen: 10000, textCharacters: MESSAGE_LIMITS.textCharacters,
  eventBytes: 2 * 1024 * 1024, stateBytes: 12 * 1024 * 1024, handlerMilliseconds: 20000, handlerStdoutBytes: 16384 });
const HASH = /^[a-f0-9]{64}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const HANDLER_FAILURES = new Set(['SLACK_BATCH_HANDLER_TIMEOUT', 'SLACK_BATCH_HANDLER_OUTPUT_BOUND',
  'SLACK_BATCH_HANDLER_EXITED', 'SLACK_BATCH_HANDLER_INVALID']);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && Object.keys(v).sort().join('\0') === [...keys].sort().join('\0');
const reviewText = (value) => typeof value === 'string' && value.trim() === value && value.length >= 12
  && value.length <= 1000 && !/[\x00-\x1f\x7f]/.test(value);
const time = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const batchPath = (file, id) => path.join(`${file}.batches`, `${id.slice('slack-batch:'.length)}.json`);
const fail = (code) => { throw new AutomationError(code, 'The Slack conversation monitor could not safely complete this operation.'); };
const at = (options) => new Date((options.now ?? Date.now)()).toISOString();
const queued = () => ({ status: 'queued', attempts: 0, receipt: null, nextAttemptAt: null, code: null });
const fields = ['schemaVersion', 'source', 'eventId', 'subscriptionId', 'conversationId', 'activatedAt', 'createdAt', 'messages', 'changed'];

export function validateConfig(v) {
  if (!exact(v, ['schemaVersion', 'mode', 'subscriptionId', 'conversationId', 'pollIntervalSeconds', 'quietPeriodSeconds', 'maxBatchWaitSeconds', 'handler'])
    || v.schemaVersion !== 1 || v.mode !== 'conversation-batch' || v.pollIntervalSeconds !== 30
    || v.quietPeriodSeconds !== 60 || v.maxBatchWaitSeconds !== 300) fail('SLACK_BATCH_CONFIG_INVALID');
  try { requireSubscriptionId(v.subscriptionId); requireConversationId(v.conversationId); }
  catch { fail('SLACK_BATCH_CONFIG_INVALID'); }
  if (!exact(v.handler, ['command', 'cwd']) || !Array.isArray(v.handler.command) || v.handler.command.length !== 2
    || [...v.handler.command, v.handler.cwd].some((arg) => typeof arg !== 'string' || !path.isAbsolute(arg)
      || path.normalize(arg) !== arg || arg.length > 4096 || /[\x00-\x1f\x7f]/.test(arg))) fail('SLACK_BATCH_CONFIG_INVALID');
  return structuredClone(v);
}
const configFor = (options) => validateConfig(options.config ?? readPrivateJson(options.configPath, 'SLACK_BATCH_CONFIG_UNAVAILABLE', 65536));

function validMessages(messages, schemaVersion = 2) {
  return Array.isArray(messages) && messages.length <= LIMITS.messages && messages.every((message) => {
    try { validateMessage(message, { schemaVersion }); return true; } catch { return false; }
  })
    && new Set(messages.map((m) => m.ts)).size === messages.length;
}
function eventId(event) {
  const { eventId: ignored, ...content } = event;
  return `slack-batch:${hash(content)}`;
}
function validEvent(e, config) {
  if (!exact(e, fields) || ![1, 2].includes(e.schemaVersion) || e.source !== 'slack-conversation'
    || e.subscriptionId !== config.subscriptionId || e.conversationId !== config.conversationId
    || !time(e.activatedAt) || !time(e.createdAt) || Date.parse(e.createdAt) < Date.parse(e.activatedAt)
    || !validMessages(e.messages, e.schemaVersion) || !Array.isArray(e.changed) || e.changed.length === 0 || e.changed.length > LIMITS.messages
    || e.changed.some((item) => !exact(item, ['ts', 'version']) || !e.messages.some((m) => m.ts === item.ts && m.version === item.version))
    || new Set(e.changed.map((m) => m.ts)).size !== e.changed.length
    || e.eventId !== eventId(e) || Buffer.byteLength(JSON.stringify(e)) > LIMITS.eventBytes) return false;
  return true;
}
function validDelivery(d, persisted = true) {
  return exact(d, ['status', 'attempts', 'receipt', 'nextAttemptAt', 'code'])
    && (persisted ? ['queued', 'running', 'failed', 'uncertain', 'blocked'] : ['queued', 'running', 'failed']).includes(d.status)
    && Number.isSafeInteger(d.attempts) && d.attempts >= (persisted ? 0 : 1) && d.attempts <= 3
    && (d.receipt === null || (typeof d.receipt === 'string' && HASH.test(d.receipt)))
    && (d.code === null || (typeof d.code === 'string' && CODE.test(d.code)))
    && (d.nextAttemptAt === null || time(d.nextAttemptAt))
    && (d.status !== 'queued' || (d.receipt === null && d.nextAttemptAt === null && (persisted ? d.attempts < 3 : true)))
    && (d.status !== 'running' || (d.attempts > 0 && d.receipt !== null && d.nextAttemptAt === null))
    && (d.status !== 'failed' || (d.attempts > 0 && d.receipt === null && d.nextAttemptAt !== null))
    && (!['blocked', 'uncertain'].includes(d.status) || d.attempts > 0);
}
export function validateEvent(value, inputConfig) {
  const config = validateConfig(inputConfig);
  if (!object(value)) fail('SLACK_BATCH_EVENT_INVALID');
  const { delivery, ...event } = value;
  if (!validEvent(event, config) || !validDelivery(delivery, false)) fail('SLACK_BATCH_EVENT_INVALID');
  return structuredClone(value);
}
function save(file, state) {
  // Frozen snapshots are immutable and can be large. Save each before its reference,
  // so unrelated unresolved handoffs cannot fill the bounded main state file.
  const stored = state.schemaVersion === 3 ? { ...state, unresolved: state.unresolved.map(({ event, delivery }) =>
    ({ eventId: event.eventId, delivery })) } : state;
  if (Buffer.byteLength(JSON.stringify(stored, null, 2)) > LIMITS.stateBytes - 1) fail('SLACK_BATCH_STATE_BOUND');
  if (state.schemaVersion === 3) for (const { event } of state.unresolved) {
    const target = batchPath(file, event.eventId);
    if (existsSync(target)) {
      if (hash(readPrivateJson(target, 'SLACK_BATCH_SNAPSHOT_INVALID', LIMITS.stateBytes)) !== hash(event)) fail('SLACK_BATCH_SNAPSHOT_INVALID');
    } else writePrivateJson(target, event);
  }
  writePrivateJson(file, stored);
}
function load(options, config) {
  const s = readPrivateJson(options.statePath, 'SLACK_BATCH_STATE_UNAVAILABLE', LIMITS.stateBytes);
  const stateFields = ['schemaVersion', 'configSha256', 'identitySha256', 'activatedAt', 'lastSuccessfulPollAt', 'disabled', 'seen', 'messages', 'pending', 'firstPendingAt', 'lastChangeAt', 'active', 'terminalCount', 'lastOutcomeCode'];
  const messageVersion = s.schemaVersion === 3 ? 2 : s.schemaVersion;
  if (s.schemaVersion === 3 && Array.isArray(s.unresolved)) s.unresolved = s.unresolved.map((ref) => {
    if (!exact(ref, ['eventId', 'delivery']) || !/^slack-batch:[a-f0-9]{64}$/.test(ref.eventId)) fail('SLACK_BATCH_STATE_INVALID');
    const event = readPrivateJson(batchPath(options.statePath, ref.eventId), 'SLACK_BATCH_SNAPSHOT_INVALID', LIMITS.stateBytes);
    if (event?.eventId !== ref.eventId) fail('SLACK_BATCH_SNAPSHOT_INVALID');
    return { event, delivery: ref.delivery };
  });
  const validSavedBatch = (batch) => exact(batch, ['event', 'delivery']) && validEvent(batch.event, config)
    && batch.event.schemaVersion === messageVersion && batch.event.activatedAt === s.activatedAt && validDelivery(batch.delivery);
  if (!exact(s, s.schemaVersion === 3 ? [...stateFields, 'unresolved', 'pendingTimes'] : stateFields)
    || ![1, 2, 3].includes(s.schemaVersion) || s.configSha256 !== hash(config) || typeof s.identitySha256 !== 'string' || !HASH.test(s.identitySha256)
    || !time(s.activatedAt) || !time(s.lastSuccessfulPollAt) || Date.parse(s.lastSuccessfulPollAt) < Date.parse(s.activatedAt)
    || typeof s.disabled !== 'boolean' || !object(s.seen) || Object.keys(s.seen).length > LIMITS.seen
    || !validMessages(s.messages, messageVersion) || !validMessages(s.pending, messageVersion)
    || (s.schemaVersion === 3 && (!object(s.pendingTimes)
      || Object.keys(s.pendingTimes).length !== s.pending.length || s.pending.some(({ ts }) => {
        const timing = s.pendingTimes[ts];
        return !exact(timing, ['firstAt', 'lastAt']) || !time(timing.firstAt) || !time(timing.lastAt)
          || Date.parse(timing.firstAt) > Date.parse(timing.lastAt) || Date.parse(timing.firstAt) < Date.parse(s.activatedAt)
          || Date.parse(timing.lastAt) > Date.parse(s.lastSuccessfulPollAt);
      })))
    || !Number.isSafeInteger(s.terminalCount) || s.terminalCount < 0
    || !(s.lastOutcomeCode === null || (typeof s.lastOutcomeCode === 'string' && CODE.test(s.lastOutcomeCode)))
    || (s.pending.length === 0 ? s.firstPendingAt !== null || s.lastChangeAt !== null
      : !time(s.firstPendingAt) || !time(s.lastChangeAt) || Date.parse(s.firstPendingAt) > Date.parse(s.lastChangeAt)
        || Date.parse(s.firstPendingAt) < Date.parse(s.activatedAt) || Date.parse(s.lastChangeAt) > Date.parse(s.lastSuccessfulPollAt))
    || (s.active !== null && !validSavedBatch(s.active))
    || (s.schemaVersion === 3 && (!Array.isArray(s.unresolved) || s.unresolved.some((batch) => !validSavedBatch(batch)
      || !['queued', 'running', 'uncertain', 'blocked', 'failed'].includes(batch.delivery.status))
      || new Set([...(s.active ? [s.active] : []), ...s.unresolved].map((batch) => batch.event.eventId)).size
        !== (s.active ? 1 : 0) + s.unresolved.length))) fail('SLACK_BATCH_STATE_INVALID');
  for (const [ts, version] of Object.entries(s.seen)) {
    try { requireSlackTs(ts); } catch { fail('SLACK_BATCH_STATE_INVALID'); }
    if (typeof version !== 'string' || !HASH.test(version)) fail('SLACK_BATCH_STATE_INVALID');
  }
  if ([...s.messages, ...s.pending].some((m) => s.seen[m.ts] !== m.version)) fail('SLACK_BATCH_STATE_INVALID');
  return s;
}
function upgradeState(state) {
  if (state.schemaVersion !== 2) return;
  state.schemaVersion = 3;
  state.unresolved = [];
  state.pendingTimes = Object.fromEntries(state.pending.map(({ ts }) => [ts,
    { firstAt: state.firstPendingAt, lastAt: state.lastChangeAt }]));
}
async function source(options, config) {
  const credentials = readPrivateJson(options.credentialsPath, 'SLACK_CREDENTIALS_UNAVAILABLE', 65536);
  if (!exact(credentials, ['schemaVersion', 'token']) || credentials.schemaVersion !== 1) fail('SLACK_CREDENTIALS_INVALID');
  const token = requireUserToken(credentials.token);
  // A deadline bounds every provider call without changing legacy feed behavior.
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20000) }));
  const identity = await (options.inspect ?? inspectSlackAuth)(token, fetchImpl);
  if (typeof identity?.identitySha256 !== 'string' || !HASH.test(identity.identitySha256)) fail('SLACK_IDENTITY_INVALID');
  return { token, identity, fetchImpl };
}
async function snapshot(options, config, reader) {
  const raw = await (options.readSnapshot ?? readSlackConversation)({ ...reader, conversationId: config.conversationId });
  if (!Array.isArray(raw) || raw.length > LIMITS.messages) fail('SLACK_BATCH_SOURCE_BOUND');
  const messages = raw.map(normalizeMessage).sort((a, b) => compareSlackTs(a.ts, b.ts));
  if (!validMessages(messages)) fail('SLACK_BATCH_SOURCE_INVALID');
  return messages;
}
function checkClock(s, now) {
  if (Date.parse(now) < Date.parse(s.lastSuccessfulPollAt)) fail('SLACK_BATCH_CLOCK_ROLLBACK');
}
export async function doctor(options) {
  const config = configFor(options);
  const reader = await source(options, config);
  const messages = await snapshot(options, config, reader);
  return { status: 'READY', code: 'SLACK_BATCH_DOCTOR_OK', messageCount: messages.length };
}
export async function seedMonitor(options) {
  const config = configFor(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'SLACK_BATCH_POLL_BUSY' };
  try {
    if (existsSync(options.statePath)) fail('SLACK_BATCH_ALREADY_SEEDED');
    const reader = await source(options, config);
    const messages = await snapshot(options, config, reader);
    const activatedAt = at(options);
    const state = { schemaVersion: 3, configSha256: hash(config), identitySha256: reader.identity.identitySha256,
      activatedAt, lastSuccessfulPollAt: activatedAt, disabled: false,
      seen: Object.fromEntries(messages.map((m) => [m.ts, m.version])), messages, pending: [],
      firstPendingAt: null, lastChangeAt: null, pendingTimes: {}, active: null, unresolved: [], terminalCount: 0, lastOutcomeCode: null };
    save(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}

// V1 never recorded files. An explicit cutover pins current metadata only for
// already-seen, unchanged text, while preserving pending work and its latest edit.
export async function migrateAttachmentBaseline(options) {
  const config = configFor(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'SLACK_BATCH_POLL_BUSY' };
  try {
    const state = load(options, config);
    if (state.schemaVersion !== 1) fail('SLACK_BATCH_MIGRATION_NOT_REQUIRED');
    if (state.active !== null) fail('SLACK_BATCH_MIGRATION_ACTIVE');
    checkClock(state, at(options));
    const originalStateJson = readFileSync(options.statePath, 'utf8');
    const reader = await source(options, config);
    if (reader.identity.identitySha256 !== state.identitySha256) fail('SLACK_BATCH_IDENTITY_CHANGED');
    const messages = await snapshot(options, config, reader);
    const now = at(options);
    checkClock(state, now);
    const currentByTs = new Map(messages.map((message) => [message.ts, message]));
    if (state.pending.some((message) => !currentByTs.has(message.ts))) fail('SLACK_BATCH_MIGRATION_SOURCE_MISSING');
    const pendingTs = new Set(state.pending.map((message) => message.ts));
    const pending = messages.filter((message) => pendingTs.has(message.ts) || state.seen[message.ts] !== legacyTextVersion(message));
    const newlyObserved = pending.some((message) => !pendingTs.has(message.ts)
      || state.seen[message.ts] !== legacyTextVersion(message));
    const migrated = { ...state, schemaVersion: 2, messages, pending,
      seen: { ...state.seen, ...Object.fromEntries(messages.map((message) => [message.ts, message.version])) },
      firstPendingAt: pending.length ? state.firstPendingAt ?? now : null,
      lastChangeAt: pending.length ? newlyObserved ? now : state.lastChangeAt : null,
      lastSuccessfulPollAt: now };
    if (Object.keys(migrated.seen).length > LIMITS.seen
      || Buffer.byteLength(JSON.stringify(migrated, null, 2)) > LIMITS.stateBytes - 1) fail('SLACK_BATCH_STATE_BOUND');
    const backupPath = options.migrationPath ?? `${options.statePath}.attachment-baseline-v2.json`;
    if (typeof backupPath !== 'string' || !path.isAbsolute(backupPath)
      || [options.statePath, options.credentialsPath, options.configPath, options.lockPath ?? `${options.statePath}.lock`]
        .filter(Boolean).some((file) => path.resolve(file) === path.resolve(backupPath))) fail('SLACK_BATCH_MIGRATION_BACKUP_INVALID');
    const originalStateSha256 = createHash('sha256').update(originalStateJson).digest('hex');
    if (existsSync(backupPath)) {
      let archive;
      try { archive = readPrivateJson(backupPath, 'SLACK_BATCH_MIGRATION_BACKUP_INVALID', LIMITS.stateBytes * 2 + 65536); }
      catch { fail('SLACK_BATCH_MIGRATION_BACKUP_INVALID'); }
      if (!exact(archive, ['schemaVersion', 'kind', 'configSha256', 'identitySha256', 'startedAt', 'originalStateSha256', 'originalStateJson', 'preCutoverAttachmentChanges'])
        || archive.schemaVersion !== 1 || archive.kind !== 'slack-attachment-baseline-v2'
        || archive.configSha256 !== state.configSha256 || archive.identitySha256 !== state.identitySha256
        || !time(archive.startedAt) || archive.originalStateSha256 !== originalStateSha256 || archive.originalStateJson !== originalStateJson
        || archive.preCutoverAttachmentChanges !== 'not-reconstructable') fail('SLACK_BATCH_MIGRATION_BACKUP_INVALID');
    } else {
      writePrivateJson(backupPath, { schemaVersion: 1, kind: 'slack-attachment-baseline-v2',
        configSha256: state.configSha256, identitySha256: state.identitySha256, startedAt: now,
        originalStateSha256, originalStateJson, preCutoverAttachmentChanges: 'not-reconstructable' });
    }
    // The immutable private recovery record exists before the atomic replacement.
    save(options.statePath, migrated);
    return { ...safeStatus(migrated), migration: { status: 'migrated', backupPath,
      preCutoverAttachmentChanges: 'not-reconstructable' } };
  } finally { release(); }
}
function observe(state, messages, now) {
  const pending = new Map(state.pending.map((m) => [m.ts, m]));
  for (const message of messages) {
    if (state.seen[message.ts] === message.version) continue;
    pending.set(message.ts, message);
    state.pendingTimes[message.ts] = { firstAt: state.pendingTimes[message.ts]?.firstAt ?? now, lastAt: now };
    state.seen[message.ts] = message.version;
  }
  if (Object.keys(state.seen).length > LIMITS.seen || pending.size > LIMITS.messages) fail('SLACK_BATCH_STATE_BOUND');
  state.messages = messages;
  state.pending = [...pending.values()].sort((a, b) => compareSlackTs(a.ts, b.ts));
  updatePendingTimes(state);
  state.lastSuccessfulPollAt = now;
}
function updatePendingTimes(state) {
  const times = state.pending.map(({ ts }) => state.pendingTimes[ts]);
  state.firstPendingAt = times.length ? times.map(({ firstAt }) => firstAt).sort()[0] : null;
  state.lastChangeAt = times.length ? times.map(({ lastAt }) => lastAt).sort().at(-1) : null;
}
function changedRoots(event) {
  const changed = new Set(event.changed.map(({ ts }) => ts));
  return event.messages.filter((message) => changed.has(message.ts)).map((message) => message.threadTs ?? message.ts);
}
function parkStalled(state) {
  const delivery = state.active?.delivery;
  if (!delivery) return;
  const stalled = ['uncertain', 'blocked'].includes(delivery.status)
    || (delivery.status === 'failed' && delivery.attempts >= 3)
    || (delivery.status === 'running' && state.pending.length > 0);
  if (stalled) {
    state.unresolved.push(state.active);
    state.active = null;
  }
}
function freeze(state, config, now) {
  if (state.active || !state.pending.length) return;
  // Keep later activity in the same unresolved thread waiting; unrelated threads can proceed.
  const reserved = new Set(state.unresolved.flatMap(({ event }) => changedRoots(event)));
  const eligible = state.pending.filter((message) => !reserved.has(message.threadTs ?? message.ts));
  if (!eligible.length) return;
  const timings = eligible.map(({ ts }) => state.pendingTimes[ts]);
  const firstAt = timings.map(({ firstAt }) => firstAt).sort()[0];
  const lastAt = timings.map(({ lastAt }) => lastAt).sort().at(-1);
  const quiet = Date.parse(now) - Date.parse(lastAt) >= config.quietPeriodSeconds * 1000;
  const maximumWait = Date.parse(now) - Date.parse(firstAt) >= config.maxBatchWaitSeconds * 1000;
  if (!quiet && !maximumWait) return;
  const messages = new Map(state.messages.map((m) => [m.ts, m]));
  for (const message of state.pending) messages.set(message.ts, message);
  const event = { schemaVersion: 2, source: 'slack-conversation', eventId: null,
    subscriptionId: config.subscriptionId, conversationId: config.conversationId,
    activatedAt: state.activatedAt, createdAt: now,
    messages: [...messages.values()].sort((a, b) => compareSlackTs(a.ts, b.ts)),
    changed: eligible.map(({ ts, version }) => ({ ts, version })) };
  event.eventId = eventId(event);
  if (!validEvent(event, config)) fail('SLACK_BATCH_EVENT_BOUND');
  state.active = { event, delivery: queued() };
  const delivered = new Set(eligible.map(({ ts }) => ts));
  state.pending = state.pending.filter(({ ts }) => !delivered.has(ts));
  for (const ts of delivered) delete state.pendingTimes[ts];
  updatePendingTimes(state);
}
function validateResult(v) {
  if (!object(v) || Object.keys(v).some((k) => !['status', 'receipt', 'code'].includes(k))
    || !['complete', 'running', 'failed', 'busy', 'blocked'].includes(v.status)
    || (v.receipt !== undefined && (typeof v.receipt !== 'string' || !HASH.test(v.receipt)))
    || (v.status === 'running' && !v.receipt)
    || (v.code !== undefined && (typeof v.code !== 'string' || !CODE.test(v.code)))) fail('SLACK_BATCH_HANDLER_INVALID');
  return v;
}
function completeBatch(state, batch, code) {
  if (state.active === batch) state.active = null;
  else state.unresolved = state.unresolved.filter((item) => item !== batch);
  state.terminalCount++;
  state.lastOutcomeCode = code;
}
function recoverSavedCompletions(state, statePath) {
  for (const batch of [state.active, ...state.unresolved]) {
    if (!batch || batch.delivery.status !== 'uncertain') continue;
    const file = path.join(`${statePath}.receipts`, `${batch.event.eventId.slice('slack-batch:'.length)}.json`);
    if (!existsSync(file)) continue;
    const record = readPrivateJson(file, 'SLACK_BATCH_RECEIPT_INVALID', 16384);
    if (!exact(record, ['schemaVersion', 'eventId', 'receipt', 'attempts', 'code', 'finishedAt'])
      || record.schemaVersion !== 1 || record.eventId !== batch.event.eventId
      || record.attempts !== batch.delivery.attempts || !time(record.finishedAt)
      || !(record.receipt === null || (typeof record.receipt === 'string' && HASH.test(record.receipt)))
      || (batch.delivery.receipt !== null && record.receipt !== batch.delivery.receipt)
      || !(record.code === null || (typeof record.code === 'string' && CODE.test(record.code)))) fail('SLACK_BATCH_RECEIPT_INVALID');
    completeBatch(state, batch, record.code);
  }
}
function recoverSavedReviews(state, statePath) {
  const recovered = new Set();
  for (const batch of [state.active, ...state.unresolved]) {
    if (!batch) continue;
    const id = batch.event.eventId;
    const file = path.join(`${statePath}.reviews`, `${id.slice('slack-batch:'.length)}.json`);
    if (!existsSync(file)) continue;
    const saved = readPrivateJson(file, 'SLACK_BATCH_REVIEW_INVALID', LIMITS.stateBytes);
    if (!exact(saved, ['schemaVersion', 'batch', 'reason', 'source', 'reviewedAt']) || saved.schemaVersion !== 1
      || !['uncertain', 'blocked', 'failed'].includes(batch.delivery.status) || hash(saved.batch) !== hash(batch)
      || !reviewText(saved.reason) || !reviewText(saved.source) || !time(saved.reviewedAt)) fail('SLACK_BATCH_REVIEW_INVALID');
    completeBatch(state, batch, 'REVIEWED_NO_ACTION');
    recovered.add(id);
  }
  return recovered;
}
async function deliver(state, config, options, now, active = state.active) {
  if (!active || ['blocked', 'uncertain'].includes(active.delivery.status) && !options.reconcileOnlyReceipt) return;
  const d = active.delivery;
  if (d.status === 'failed' && (d.attempts >= 3 || Date.parse(d.nextAttemptAt) > Date.parse(now))) return;
  const checking = d.status === 'running' || options.reconcileOnlyReceipt;
  const priorStatus = d.status;
  if (!checking) d.attempts++;
  d.status = 'uncertain';
  d.code = 'SLACK_BATCH_DELIVERY_UNCERTAIN';
  // Persist uncertainty before process launch. A crash can never cause a blind resend.
  save(options.statePath, state);
  let result;
  try {
    result = validateResult(await (options.handle ?? invokeHandler)({ ...structuredClone(active.event),
      delivery: { ...d, status: checking ? 'running' : priorStatus } }, config));
    if (checking && ((result.receipt !== undefined && result.receipt !== d.receipt)
      || (result.status === 'complete' && result.receipt !== d.receipt))) fail('SLACK_BATCH_RECEIPT_CHANGED');
  } catch (error) {
    if (HANDLER_FAILURES.has(error?.code)) d.code = error.code;
    return;
  }
  if (result.status === 'complete') {
    writePrivateJson(path.join(`${options.statePath}.receipts`, `${active.event.eventId.slice('slack-batch:'.length)}.json`),
      { schemaVersion: 1, eventId: active.event.eventId, receipt: result.receipt ?? d.receipt,
        attempts: d.attempts, code: result.code ?? null, finishedAt: now });
    completeBatch(state, active, result.code ?? null);
  } else if (checking && ['failed', 'blocked'].includes(result.status)) {
    d.code = result.code ?? 'SLACK_BATCH_DELIVERY_UNCERTAIN';
  } else if (result.status === 'running' || (checking && result.status === 'busy')) {
    Object.assign(d, { status: 'running', receipt: result.receipt ?? d.receipt, nextAttemptAt: null, code: result.code ?? null });
  } else if (result.status === 'busy') {
    Object.assign(d, queued(), { attempts: d.attempts - 1 });
  } else if (result.status === 'blocked') {
    Object.assign(d, { status: 'blocked', receipt: result.receipt ?? null, nextAttemptAt: null, code: result.code ?? null });
  } else {
    Object.assign(d, { status: 'failed', receipt: null, code: result.code ?? null,
      nextAttemptAt: new Date(Date.parse(now) + 60000 * 2 ** (d.attempts - 1)).toISOString() });
  }
}
export async function runMonitor(options) {
  const config = configFor(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'SLACK_BATCH_POLL_BUSY' };
  try {
    const state = load(options, config);
    if (state.schemaVersion === 1) fail('SLACK_BATCH_MIGRATION_REQUIRED');
    upgradeState(state);
    if (state.disabled) return safeStatus(state);
    checkClock(state, at(options));
    const reader = await source(options, config);
    if (reader.identity.identitySha256 !== state.identitySha256) fail('SLACK_BATCH_IDENTITY_CHANGED');
    let messages;
    try { messages = await snapshot(options, config, reader); }
    catch (error) {
      if (error.code === 'SLACK_CONVERSATION_INACTIVE') {
        state.disabled = true;
        save(options.statePath, state);
        return safeStatus(state);
      }
      throw error;
    }
    // Quiet time starts when the complete scan observes a change, not when
    // a potentially slow sequence of provider requests began.
    const now = at(options);
    checkClock(state, now);
    observe(state, messages, now);
    recoverSavedCompletions(state, options.statePath);
    recoverSavedReviews(state, options.statePath);
    parkStalled(state);
    freeze(state, config, now);
    save(options.statePath, state);
    await deliver(state, config, options, now);
    // Recheck at most one known receipt or explicit retry per poll; uncertain work is never replayed.
    const waiting = state.unresolved.find((batch) => ['running', 'queued'].includes(batch.delivery.status)
      || (batch.delivery.status === 'failed' && batch.delivery.attempts < 3
        && Date.parse(batch.delivery.nextAttemptAt) <= Date.parse(now)));
    if (waiting) {
      await deliver(state, config, options, now, waiting);
      const index = state.unresolved.indexOf(waiting);
      if (index !== -1) state.unresolved.push(...state.unresolved.splice(index, 1));
    }
    save(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}
export async function reconcileEvent(options) {
  const config = configFor(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'SLACK_BATCH_POLL_BUSY' };
  try {
    const state = load(options, config);
    if (state.schemaVersion === 1) fail('SLACK_BATCH_MIGRATION_REQUIRED');
    upgradeState(state);
    const recovered = recoverSavedReviews(state, options.statePath);
    if (recovered.size) save(options.statePath, state);
    if (recovered.has(options.eventId)) return safeStatus(state);
    const target = [state.active, ...state.unresolved].find((batch) => batch?.event.eventId === options.eventId);
    if (state.disabled || target?.delivery.status !== 'uncertain' || !target.delivery.receipt) fail('SLACK_BATCH_RECONCILE_NOT_AVAILABLE');
    const now = at(options);
    checkClock(state, now);
    await deliver(state, config, { ...options, reconcileOnlyReceipt: true }, now, target);
    save(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}
// An operator may close a reviewed no-op without pretending the handler acknowledged it.
export function resolveNoAction(options) {
  const config = configFor(options);
  if (!/^slack-batch:[a-f0-9]{64}$/.test(options.eventId ?? '') || !reviewText(options.reason) || !reviewText(options.source)) {
    fail('SLACK_BATCH_REVIEW_INVALID');
  }
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'SLACK_BATCH_POLL_BUSY' };
  try {
    const state = load(options, config);
    if (state.schemaVersion === 1) fail('SLACK_BATCH_MIGRATION_REQUIRED');
    upgradeState(state);
    const batch = [state.active, ...state.unresolved].find((item) => item?.event.eventId === options.eventId);
    const file = path.join(`${options.statePath}.reviews`, `${options.eventId.slice('slack-batch:'.length)}.json`);
    const now = at(options);
    checkClock(state, now);
    if (existsSync(file)) {
      const saved = readPrivateJson(file, 'SLACK_BATCH_REVIEW_INVALID', LIMITS.stateBytes);
      if (!exact(saved, ['schemaVersion', 'batch', 'reason', 'source', 'reviewedAt']) || saved.schemaVersion !== 1
        || !validEvent(saved.batch?.event, config) || !validDelivery(saved.batch?.delivery)
        || saved.batch.event.eventId !== options.eventId || saved.reason !== options.reason || saved.source !== options.source
        || !time(saved.reviewedAt) || (batch && hash(batch) !== hash(saved.batch))) fail('SLACK_BATCH_REVIEW_INVALID');
      if (!batch) return safeStatus(state);
    } else {
      if (!batch || state.disabled || !['uncertain', 'blocked', 'failed'].includes(batch.delivery.status)) {
        fail('SLACK_BATCH_REVIEW_NOT_AVAILABLE');
      }
      writePrivateJson(file, { schemaVersion: 1, batch, reason: options.reason, source: options.source, reviewedAt: now });
    }
    completeBatch(state, batch, 'REVIEWED_NO_ACTION');
    save(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}
export function retryFailedEvent(options) {
  const config = configFor(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'SLACK_BATCH_POLL_BUSY' };
  try {
    const state = load(options, config);
    if (state.schemaVersion === 1) fail('SLACK_BATCH_MIGRATION_REQUIRED');
    upgradeState(state);
    const recovered = recoverSavedReviews(state, options.statePath);
    if (recovered.size) save(options.statePath, state);
    if (recovered.has(options.eventId)) return safeStatus(state);
    const target = [state.active, ...state.unresolved].find((batch) => batch?.event.eventId === options.eventId);
    if (state.disabled || target?.delivery.status !== 'failed' || target.delivery.attempts !== 3) fail('SLACK_BATCH_RETRY_NOT_AVAILABLE');
    target.delivery = queued();
    save(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}
export function safeStatus(input) {
  const s = input.statePath ? load(input, configFor(input)) : input;
  const unresolved = s.unresolved ?? [];
  const attentionCount = unresolved.filter(({ delivery }) => ['uncertain', 'blocked'].includes(delivery.status)
    || (delivery.status === 'failed' && delivery.attempts >= 3)).length;
  return { status: s.disabled ? 'disabled' : s.active?.delivery.status ?? unresolved[0]?.delivery.status ?? (s.pending.length ? 'collecting' : 'idle'),
    activatedAt: s.activatedAt, lastSuccessfulPollAt: s.lastSuccessfulPollAt,
    observedMessageCount: Object.keys(s.seen).length, pendingChangeCount: s.pending.length,
    activeChangeCount: s.active?.event.changed.length ?? 0, terminalCount: s.terminalCount,
    lastOutcomeCode: s.lastOutcomeCode,
    firstPendingAt: s.firstPendingAt, lastChangeAt: s.lastChangeAt,
    activeEventId: s.active?.event.eventId ?? null, activeReceipt: s.active?.delivery.receipt ?? null,
    unresolvedCount: unresolved.length, attentionCount,
    unresolved: unresolved.map(({ event, delivery }) => ({ eventId: event.eventId, status: delivery.status,
      receipt: delivery.receipt, code: delivery.code })),
    attempts: s.active?.delivery.attempts ?? 0, nextAttemptAt: s.active?.delivery.nextAttemptAt ?? null,
    code: s.disabled ? 'SLACK_CONVERSATION_INACTIVE' : s.active?.delivery.code ?? unresolved[0]?.delivery.code ?? null };
}
export async function invokeHandler(event, inputConfig) {
  const config = validateConfig(inputConfig);
  validateEvent(event, config);
  return new Promise((resolve, reject) => {
    let child;
    let stdout = '';
    let bytes = 0;
    let settled = false;
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const uncertain = (code) => {
      child?.kill('SIGKILL');
      finish(null, new AutomationError(code, 'The Slack batch requires reconciliation.'));
    };
    const timer = setTimeout(() => uncertain('SLACK_BATCH_HANDLER_TIMEOUT'), LIMITS.handlerMilliseconds);
    try {
      child = spawn(config.handler.command[0], config.handler.command.slice(1), {
        cwd: config.handler.cwd, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: os.userInfo().homedir },
      });
    } catch { finish({ status: 'failed', code: 'SLACK_BATCH_HANDLER_START_FAILED' }); return; }
    child.on('error', () => finish({ status: 'failed', code: 'SLACK_BATCH_HANDLER_START_FAILED' }));
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > LIMITS.handlerStdoutBytes) uncertain('SLACK_BATCH_HANDLER_OUTPUT_BOUND'); else stdout += chunk.toString('utf8');
    });
    child.stdin.on('error', () => {});
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) { uncertain('SLACK_BATCH_HANDLER_EXITED'); return; }
      try { finish(validateResult(JSON.parse(stdout))); } catch { uncertain('SLACK_BATCH_HANDLER_INVALID'); }
    });
    child.stdin.end(`${JSON.stringify(event)}\n`);
  });
}
