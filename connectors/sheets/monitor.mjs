import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runJsonHandler } from '../../core/json-handler.mjs';
import { AutomationError } from '../../core/errors.mjs';
import { requireSubscriptionId } from '../../core/event-queue.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson } from '../../core/private-state.mjs';

export const LABEL = 'org.localautomation.local-automation.sheets';
export const LIMITS = Object.freeze({
  rows: 200, batchRows: 5, columns: 64, cellCharacters: 8000, selectedCharacters: 100000,
  sourceCharacters: 300000, stateBytes: 2 * 1024 * 1024,
  handlerStdoutBytes: 16384, handlerMilliseconds: 20000, terminalSummaries: 50, reobservations: 3,
});
const HASH = /^[a-f0-9]{64}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const RECEIPT = /^[a-zA-Z0-9._:/-]{1,256}$/;
export class MonitorError extends AutomationError {}
const fail = (code) => { throw new MonitorError(code, 'The Sheets monitor could not safely complete this operation.'); };
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasExactKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const validTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const normalizeKey = (value) => String(value).normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();

export function defaultMonitorPaths() {
  const appDir = path.join(os.userInfo().homedir, 'Library', 'Application Support', 'Local Automation', 'sheets');
  return { appDir, configPath: path.join(appDir, 'config.json'), statePath: path.join(appDir, 'state.json'),
    lockPath: path.join(appDir, 'run.lock') };
}

export function validateConfig(value) {
  const keys = ['schemaVersion', 'subscriptionId', 'spreadsheetId', 'sheetId', 'sheetName', 'headers',
    'inputHeaders', 'keyHeader', 'pollIntervalSeconds', 'settleSeconds', 'handler'];
  if (!hasExactKeys(value, keys) || value.schemaVersion !== 1
    || typeof value.spreadsheetId !== 'string' || !/^[a-zA-Z0-9_-]{10,128}$/.test(value.spreadsheetId)
    || !Number.isSafeInteger(value.sheetId) || value.sheetId < 0
    || typeof value.sheetName !== 'string' || value.sheetName.length < 1 || value.sheetName.length > 200
    || /[\x00-\x1f\x7f]/.test(value.sheetName)
    || value.pollIntervalSeconds !== 30 || value.settleSeconds !== 30) fail('INVALID_SHEETS_CONFIG');
  let subscriptionId;
  try { subscriptionId = requireSubscriptionId(value.subscriptionId); } catch { fail('INVALID_SHEETS_CONFIG'); }
  for (const headers of [value.headers, value.inputHeaders]) {
    if (!Array.isArray(headers) || headers.length < 1 || headers.length > LIMITS.columns
      || headers.some((header) => typeof header !== 'string' || !header || header.trim() !== header
        || header.length > 200 || /[\x00-\x1f\x7f]/.test(header))
      || new Set(headers).size !== headers.length) fail('INVALID_SHEETS_CONFIG');
  }
  if (!value.inputHeaders.includes(value.keyHeader)
    || value.inputHeaders.some((header) => !value.headers.includes(header))) fail('INVALID_SHEETS_CONFIG');
  const handler = value.handler;
  if (!hasExactKeys(handler, ['command', 'cwd']) || !Array.isArray(handler.command)
    || handler.command.length < 1 || handler.command.length > 20
    || handler.command.some((arg) => typeof arg !== 'string' || arg.length > 4096 || /[\x00-\x1f\x7f]/.test(arg))
    || !path.isAbsolute(handler.command[0]) || typeof handler.cwd !== 'string'
    || !path.isAbsolute(handler.cwd) || handler.cwd.length > 4096 || /[\x00-\x1f\x7f]/.test(handler.cwd)) {
    fail('INVALID_SHEETS_CONFIG');
  }
  return { schemaVersion: 1, subscriptionId, spreadsheetId: value.spreadsheetId, sheetId: value.sheetId,
    sheetName: value.sheetName, headers: [...value.headers], inputHeaders: [...value.inputHeaders],
    keyHeader: value.keyHeader, pollIntervalSeconds: 30, settleSeconds: 30,
    handler: { command: [...handler.command], cwd: handler.cwd } };
}

// Only selected input cells enter fingerprints, events, and recovery state.
export function canonicalizeRows(source, inputConfig) {
  const config = validateConfig(inputConfig);
  if (!isObject(source) || source.sheetId !== config.sheetId || typeof source.title !== 'string'
    || !source.title || source.title.length > 200
    || !Array.isArray(source.rows) || source.rows.length < 1 || source.rows.length > LIMITS.rows + 1) {
    fail('SHEETS_SOURCE_INVALID');
  }
  let sourceCharacters = 0;
  for (const row of source.rows) {
    if (!Array.isArray(row) || row.length > LIMITS.columns) fail('SHEETS_SOURCE_INVALID');
    for (const cell of row) {
      if (cell !== null && typeof cell !== 'string' && typeof cell !== 'boolean'
        && !(typeof cell === 'number' && Number.isFinite(cell))) fail('SHEETS_SOURCE_INVALID');
      const length = String(cell ?? '').length;
      sourceCharacters += length;
      if (length > LIMITS.cellCharacters || sourceCharacters > LIMITS.sourceCharacters) fail('SHEETS_SOURCE_TOO_LARGE');
    }
  }
  const actualHeaders = source.rows[0];
  if (actualHeaders.some((header) => typeof header !== 'string' || !header || header.trim() !== header)
    || new Set(actualHeaders).size !== actualHeaders.length
    || config.inputHeaders.some((header) => !actualHeaders.includes(header))) fail('SHEETS_HEADERS_CHANGED');
  if (source.rows.some((row) => row.length > actualHeaders.length)) fail('SHEETS_SOURCE_INVALID');
  const positions = config.inputHeaders.map((header) => actualHeaders.indexOf(header));
  const keyPosition = config.inputHeaders.indexOf(config.keyHeader);
  const rows = [];
  const seen = new Set();
  let selectedCharacters = 0;
  for (const raw of source.rows.slice(1)) {
    if (raw.every((cell) => cell === null || cell === '')) continue;
    const values = positions.map((position) => raw[position] ?? '');
    const key = normalizeKey(values[keyPosition]);
    if (!key) fail('SHEETS_KEY_MISSING');
    if (seen.has(key)) fail('SHEETS_DUPLICATE_KEY');
    seen.add(key);
    selectedCharacters += values.reduce((sum, cell) => sum + String(cell).length, 0);
    if (selectedCharacters > LIMITS.selectedCharacters) fail('SHEETS_SOURCE_TOO_LARGE');
    rows.push({ key, values });
  }
  rows.sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
  return { rows, fingerprint: hash(rows) };
}

function loadConfig(options) {
  return validateConfig(options.config ?? readPrivateJson(options.configPath, 'SHEETS_CONFIG_UNAVAILABLE', 65536));
}

async function readSource(options, config) {
  let source;
  try { source = await options.readRows(config); } catch { fail('SHEETS_SOURCE_UNAVAILABLE'); }
  return canonicalizeRows(source, config);
}

function nowIso(now) {
  const value = new Date(now());
  if (!Number.isFinite(value.getTime())) fail('SHEETS_CLOCK_INVALID');
  return value.toISOString();
}

function validateSavedRows(rows, config) {
  if (!Array.isArray(rows)) fail('SHEETS_STATE_INVALID');
  const source = { sheetId: config.sheetId, title: config.sheetName,
    rows: [config.headers, ...rows.map((row) => {
      if (!hasExactKeys(row, ['key', 'values']) || typeof row.key !== 'string'
        || !Array.isArray(row.values) || row.values.length !== config.inputHeaders.length) fail('SHEETS_STATE_INVALID');
      return config.headers.map((header) => {
        const position = config.inputHeaders.indexOf(header);
        return position === -1 ? '' : row.values[position];
      });
    })] };
  let canonical;
  try { canonical = canonicalizeRows(source, config); } catch { fail('SHEETS_STATE_INVALID'); }
  if (JSON.stringify(canonical.rows) !== JSON.stringify(rows)) fail('SHEETS_STATE_INVALID');
}

function changesBetween(beforeRows, afterRows, headers) {
  const before = new Map(beforeRows.map((row) => [row.key, row.values]));
  const after = new Map(afterRows.map((row) => [row.key, row.values]));
  const changes = [];
  const named = (values) => values ? Object.fromEntries(headers.map((header, index) => [header, values[index]])) : null;
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (JSON.stringify(before.get(key)) !== JSON.stringify(after.get(key))) {
      changes.push({ key, before: named(before.get(key)), after: named(after.get(key)) });
    }
  }
  // Apply removals and shrinking edits first so partial batches preserve the table's row/text bounds.
  const size = (row) => row === null ? 0 : Object.values(row).reduce((sum, value) => sum + String(value).length, 0);
  const group = (change) => change.after === null ? 0 : size(change.after) < size(change.before) ? 1 : 2;
  return changes.sort((left, right) => group(left) - group(right)
    || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

function makeEvent(state, config, timestamp) {
  const changes = changesBetween(state.appliedRows, state.observedRows, config.inputHeaders).slice(0, LIMITS.batchRows);
  return { schemaVersion: 1, source: 'sheets', eventId: `sheets:${config.subscriptionId}:${state.pending.sequence}`,
    subscriptionId: config.subscriptionId, sequence: state.pending.sequence,
    spreadsheetId: config.spreadsheetId, sheetId: config.sheetId, sheetName: config.sheetName,
    inputHeaders: config.inputHeaders, keyHeader: config.keyHeader,
    revisionSha256: hash(state.observedRows), detectedAt: state.pending.changedAt, createdAt: timestamp, changes };
}

function loadState(statePath, config) {
  const state = readPrivateJson(statePath, 'SHEETS_NOT_SEEDED', LIMITS.stateBytes);
  if (isObject(state) && !Object.hasOwn(state, 'reobserveCount')) state.reobserveCount = 0;
  if (!hasExactKeys(state, ['schemaVersion', 'identitySha256', 'seededAt', 'lastSuccessfulPollAt',
    'sequence', 'appliedRows', 'observedRows', 'active', 'pending', 'terminal', 'reobserveCount'])
    || state.schemaVersion !== 1 || !HASH.test(state.identitySha256)
    || !validTime(state.seededAt) || !validTime(state.lastSuccessfulPollAt)
    || !Number.isSafeInteger(state.sequence) || state.sequence < 0
    || !Number.isSafeInteger(state.reobserveCount) || state.reobserveCount < 0 || state.reobserveCount > LIMITS.reobservations
    || !Array.isArray(state.terminal) || state.terminal.length > LIMITS.terminalSummaries) fail('SHEETS_STATE_INVALID');
  if (state.identitySha256 !== hash(config)) fail('SHEETS_CONFIG_CHANGED');
  validateSavedRows(state.appliedRows, config);
  validateSavedRows(state.observedRows, config);
  if (state.pending !== null && (!hasExactKeys(state.pending, ['sequence', 'changedAt'])
    || !Number.isSafeInteger(state.pending.sequence) || state.pending.sequence < 1
    || state.pending.sequence !== state.sequence || !validTime(state.pending.changedAt))) fail('SHEETS_STATE_INVALID');
  if (state.reobserveCount === LIMITS.reobservations && (state.active !== null || state.pending === null)) fail('SHEETS_STATE_INVALID');
  if (state.active !== null) {
    const active = state.active;
    const delivery = active.delivery;
    if (!hasExactKeys(active, ['event', 'targetRows', 'delivery']) || !isObject(active.event)
      || !hasExactKeys(delivery, ['status', 'attempts', 'receipt', 'nextAttemptAt', 'code'])
      || !['queued', 'running', 'failed', 'uncertain'].includes(delivery.status)
      || !Number.isSafeInteger(delivery.attempts) || delivery.attempts < 0 || delivery.attempts > 3
      || !(delivery.receipt === null || (typeof delivery.receipt === 'string' && RECEIPT.test(delivery.receipt)))
      || !(delivery.code === null || (typeof delivery.code === 'string' && CODE.test(delivery.code)))
      || !(delivery.nextAttemptAt === null || validTime(delivery.nextAttemptAt))
      || !Number.isSafeInteger(active.event.sequence) || active.event.sequence < 1 || active.event.sequence > state.sequence
      || active.event.eventId !== `sheets:${config.subscriptionId}:${active.event.sequence}`
      || !validTime(active.event.detectedAt) || !validTime(active.event.createdAt)
      || (delivery.status === 'running' && (delivery.receipt === null || delivery.attempts < 1))
      || (delivery.status === 'queued' && (delivery.receipt !== null || delivery.attempts >= 3))
      || (delivery.status === 'failed' && (delivery.attempts < 1 || delivery.receipt !== null || delivery.nextAttemptAt === null))
      || (delivery.status === 'uncertain' && delivery.attempts < 1)
      || (state.pending && state.pending.sequence <= active.event.sequence)) fail('SHEETS_STATE_INVALID');
    validateSavedRows(active.targetRows, config);
    const expected = { ...makeEvent({ ...state, observedRows: active.targetRows,
      pending: { sequence: active.event.sequence, changedAt: active.event.detectedAt } }, config, active.event.createdAt) };
    if (JSON.stringify(expected) !== JSON.stringify(active.event) || !active.event.changes.length
      || (!state.pending && hash(active.targetRows) !== hash(state.observedRows))) fail('SHEETS_STATE_INVALID');
  }
  if (!state.active && !state.pending && hash(state.appliedRows) !== hash(state.observedRows)) fail('SHEETS_STATE_INVALID');
  for (const entry of state.terminal) {
    if (!hasExactKeys(entry, ['sequence', 'changedCount', 'attempts', 'finishedAt', 'delivery', 'outcome', 'code'])
      || !Number.isSafeInteger(entry.sequence) || entry.sequence < 1 || entry.sequence > state.sequence
      || !Number.isSafeInteger(entry.changedCount) || entry.changedCount < 1 || entry.changedCount > LIMITS.batchRows
      || !Number.isSafeInteger(entry.attempts) || entry.attempts < 1 || entry.attempts > 3
      || !validTime(entry.finishedAt) || !['accepted', 'failed'].includes(entry.delivery)
      || !['complete', 'superseded', 'failed'].includes(entry.outcome)
      || (entry.delivery === 'accepted') !== (entry.outcome !== 'failed')
      || !(entry.code === null || (typeof entry.code === 'string' && CODE.test(entry.code)))) fail('SHEETS_STATE_INVALID');
  }
  return state;
}

function saveState(statePath, state) {
  if (Buffer.byteLength(JSON.stringify(state, null, 2)) + 1 > LIMITS.stateBytes) fail('SHEETS_STATE_TOO_LARGE');
  writePrivateJson(statePath, state);
}

export async function seedMonitor(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'SHEETS_POLL_BUSY' };
  try {
    if (existsSync(options.statePath)) fail('SHEETS_ALREADY_SEEDED');
    const { rows } = await readSource(options, config);
    const timestamp = nowIso(options.now ?? Date.now);
    const state = { schemaVersion: 1, identitySha256: hash(config), seededAt: timestamp,
      lastSuccessfulPollAt: timestamp, sequence: 0, appliedRows: rows, observedRows: rows,
      active: null, pending: null, terminal: [], reobserveCount: 0 };
    saveState(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}

function validateResult(result) {
  if (!isObject(result) || Object.keys(result).some((key) => !['status', 'receipt', 'code'].includes(key))
    || !['running', 'complete', 'superseded', 'busy', 'failed'].includes(result.status)
    || (result.receipt !== undefined && (typeof result.receipt !== 'string' || !RECEIPT.test(result.receipt)))
    || (result.status === 'running' && !result.receipt)
    || (result.code !== undefined && (typeof result.code !== 'string' || !CODE.test(result.code)))) fail('SHEETS_HANDLER_INVALID');
  return result;
}

function recordTerminal(state, active, timestamp, outcome, code = null) {
  state.terminal.push({ sequence: active.event.sequence, changedCount: active.event.changes.length,
    attempts: active.delivery.attempts, finishedAt: timestamp,
    delivery: outcome === 'failed' ? 'failed' : 'accepted', outcome, code });
  state.terminal = state.terminal.slice(-LIMITS.terminalSummaries);
}

// Persist uncertainty before invoking a side-effecting consumer. A crash must not replay it.
async function handleActive(state, config, options, timestamp) {
  const active = state.active;
  if (!active || (active.delivery.status === 'uncertain' && !options.reconcileOnlyReceipt)) return;
  const delivery = active.delivery;
  if (delivery.status === 'failed' && (delivery.attempts >= 3 || Date.parse(delivery.nextAttemptAt) > Date.parse(timestamp))) return;
  const checkingReceipt = delivery.status === 'running' || options.reconcileOnlyReceipt;
  if (!checkingReceipt) delivery.attempts += 1;
  const priorStatus = checkingReceipt ? 'running' : delivery.status;
  delivery.status = 'uncertain';
  delivery.code = 'SHEETS_DELIVERY_UNCERTAIN';
  saveState(options.statePath, state);
  let result;
  try {
    result = validateResult(await (options.handle ?? invokeHandler)(
      structuredClone({ ...active.event, delivery: { ...delivery, status: priorStatus } }), config));
    if (checkingReceipt && result.receipt !== undefined && result.receipt !== delivery.receipt) {
      fail('SHEETS_RECEIPT_CHANGED');
    }
  } catch {
    delivery.code = 'SHEETS_DELIVERY_UNCERTAIN';
    saveState(options.statePath, state);
    return;
  }
  if (checkingReceipt && result.status === 'failed') {
    delivery.code = result.code ?? 'SHEETS_DELIVERY_UNCERTAIN';
    return;
  }
  if (checkingReceipt && result.status === 'busy') {
    delivery.status = 'running';
    delivery.nextAttemptAt = null;
    delivery.code = result.code ?? null;
    return;
  }
  if (result.receipt) delivery.receipt = result.receipt;
  delivery.code = result.code ?? null;
  if (result.status === 'complete') {
    state.reobserveCount = 0;
    recordTerminal(state, active, timestamp, 'complete');
    // Only acknowledged changes advance the baseline; the full observed snapshot still guards freshness.
    const applied = new Map(state.appliedRows.map((row) => [row.key, row]));
    for (const change of active.event.changes) {
      if (change.after === null) applied.delete(change.key);
      else applied.set(change.key, { key: change.key, values: config.inputHeaders.map((header) => change.after[header]) });
    }
    state.appliedRows = [...applied.values()].sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
    state.active = null;
    if (!state.pending && hash(state.appliedRows) !== hash(state.observedRows)) {
      if (state.sequence === Number.MAX_SAFE_INTEGER) fail('SHEETS_SEQUENCE_EXHAUSTED');
      state.sequence += 1;
      state.pending = { sequence: state.sequence, changedAt: active.event.detectedAt };
    }
  } else if (result.status === 'superseded') {
    // The stale target was never applied: compare the latest revision against the last completed one.
    recordTerminal(state, active, timestamp, 'superseded', delivery.code);
    state.active = null;
    if (!state.pending) {
      if (state.sequence === Number.MAX_SAFE_INTEGER) fail('SHEETS_SEQUENCE_EXHAUSTED');
      state.sequence += 1;
      state.reobserveCount += 1;
      state.pending = { sequence: state.sequence, changedAt: timestamp };
    }
  } else if (result.status === 'running') {
    delivery.status = 'running';
    delivery.nextAttemptAt = null;
  } else if (result.status === 'busy') {
    delivery.status = 'queued';
    delivery.attempts -= 1;
    delivery.receipt = null;
    delivery.nextAttemptAt = null;
  } else {
    delivery.status = 'failed';
    delivery.receipt = null;
    delivery.nextAttemptAt = new Date(Date.parse(timestamp) + 30000 * 2 ** (delivery.attempts - 1)).toISOString();
    if (delivery.attempts === 3) recordTerminal(state, active, timestamp, 'failed', delivery.code);
  }
}

export async function runMonitor(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'SHEETS_POLL_BUSY' };
  try {
    const state = loadState(options.statePath, config);
    // Validate the whole current table before changing either the cursor or delivery state.
    const current = await readSource(options, config);
    const timestamp = nowIso(options.now ?? Date.now);
    if (Date.parse(timestamp) < Date.parse(state.lastSuccessfulPollAt)) fail('SHEETS_CLOCK_ROLLBACK');
    if (current.fingerprint !== hash(state.observedRows)) {
      if (state.sequence === Number.MAX_SAFE_INTEGER) fail('SHEETS_SEQUENCE_EXHAUSTED');
      state.sequence += 1;
      state.reobserveCount = 0;
      state.observedRows = current.rows;
      state.pending = { sequence: state.sequence, changedAt: timestamp };
    }
    state.lastSuccessfulPollAt = timestamp;
    saveState(options.statePath, state);
    if (!state.active && state.pending && state.reobserveCount < LIMITS.reobservations
      && Date.parse(timestamp) - Date.parse(state.pending.changedAt) >= config.settleSeconds * 1000) {
      const event = makeEvent(state, config, timestamp);
      state.pending = null;
      if (event.changes.length) state.active = { event, targetRows: state.observedRows,
        delivery: { status: 'queued', attempts: 0, receipt: null, nextAttemptAt: null, code: null } };
    }
    await handleActive(state, config, options, timestamp);
    saveState(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}

// Only an operator may recheck existing custody after an uncertain delivery.
// Keeping its receipt and attempt count prevents reconciliation becoming a resend.
export async function reconcileEvent(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'SHEETS_POLL_BUSY' };
  try {
    const state = loadState(options.statePath, config);
    if (state.active?.event.eventId !== options.eventId
        || state.active?.delivery.status !== 'uncertain' || !state.active.delivery.receipt) {
      fail('SHEETS_RECONCILE_NOT_AVAILABLE');
    }
    const timestamp = nowIso(options.now ?? Date.now);
    if (Date.parse(timestamp) < Date.parse(state.lastSuccessfulPollAt)) fail('SHEETS_CLOCK_ROLLBACK');
    await handleActive(state, config, { ...options, reconcileOnlyReceipt: true }, timestamp);
    saveState(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}

export function retryFailedEvent(options) {
  const config = loadConfig(options);
  const release = acquireProcessLock(options.lockPath ?? `${options.statePath}.lock`);
  if (!release) return { status: 'busy', code: 'SHEETS_POLL_BUSY' };
  try {
    const state = loadState(options.statePath, config);
    if (state.active?.delivery.status !== 'failed' || state.active.delivery.attempts !== 3
      || options.eventId !== state.active.event.eventId) fail('SHEETS_RETRY_NOT_AVAILABLE');
    state.active.delivery = { status: 'queued', attempts: 0, receipt: null, nextAttemptAt: null, code: null };
    saveState(options.statePath, state);
    return safeStatus(state);
  } finally { release(); }
}

export function safeStatus(input) {
  const state = input.statePath ? loadState(input.statePath, loadConfig(input)) : input;
  const blocked = !state.active && state.reobserveCount >= LIMITS.reobservations;
  return { status: blocked ? 'blocked' : state.active?.delivery.status ?? (state.pending ? 'pending' : 'idle'),
    sequence: state.sequence, rowCount: state.observedRows.length,
    activeChangeCount: state.active?.event.changes.length ?? 0, activeSequence: state.active?.event.sequence ?? null,
    hasPending: state.pending !== null, nextAttemptAt: state.active?.delivery.nextAttemptAt ?? null,
    attempts: state.active?.delivery.attempts ?? 0, lastSuccessfulPollAt: state.lastSuccessfulPollAt,
    seededAt: state.seededAt, terminalCount: state.terminal.length, reobserveCount: state.reobserveCount,
    code: blocked ? 'SHEETS_REOBSERVATION_EXHAUSTED' : state.active?.delivery.code ?? null };
}

// A successful exit is only transport success; the consumer must return its checked outcome.
export async function invokeHandler(event, inputConfig) {
  const config = validateConfig(inputConfig);
  const input = JSON.stringify(event);
  if (Buffer.byteLength(input) > LIMITS.stateBytes) return { status: 'failed', code: 'SHEETS_EVENT_TOO_LARGE' };
  return runJsonHandler(config.handler, input, LIMITS, {
    validate: validateResult,
    startFailure: { status: 'failed', code: 'SHEETS_HANDLER_START_FAILED' },
    uncertain: new MonitorError('SHEETS_HANDLER_UNCERTAIN', 'The Sheets handler outcome requires reconciliation.'),
  });
}
