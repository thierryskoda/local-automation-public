import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AutomationError } from '../core/errors.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson } from '../core/private-state.mjs';

const CONFIG_BYTES = 64 * 1024;
const STATE_BYTES = 8 * 1024 * 1024;
const OUTPUT_BYTES = 256 * 1024;
const PROOF_BYTES = 8192;
const MAX_INCIDENTS = 10000;
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const TARGET_ID = /^[a-z][a-z0-9-]{0,79}$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const ATTEMPT_ID = /^[a-f0-9-]{36}$/;
const OBSERVATIONS = new Set(['running', 'failed', 'blocked', 'uncertain', 'complete', 'superseded']);
const OUTCOMES = new Set(['running', 'complete', 'superseded', 'blocked', 'uncertain', 'retryable']);
const PHASES = new Set(['queued', 'intent', 'running', 'uncertain', 'blocked', 'retryable', 'complete', 'superseded', 'expired', 'exhausted']);
const TERMINAL = new Set(['complete', 'superseded']);

function invalid(code, message) { throw new AutomationError(code, message); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype; }
function exactKeys(value, required, optional = []) {
  return object(value) && required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}
function integer(value, minimum, maximum) { return Number.isSafeInteger(value) && value >= minimum && value <= maximum; }
function safeString(value, maximum) { return typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\x00-\x1f\x7f]/.test(value); }
// JavaScript's $ anchor also accepts a final newline; wire values must match in full.
function matches(value, pattern) { return typeof value === 'string' && pattern.exec(value)?.[0] === value; }
function timestamp(value) { return matches(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/)
  && Number.isFinite(Date.parse(value)); }
function nullableTimestamp(value) { return value === null || timestamp(value); }
function validCode(value) { return value === null || matches(value, CODE); }
function hash(value) { return createHash('sha256').update(value).digest('hex'); }
function binding(target) { return hash(JSON.stringify({ command: target.command, cwd: target.cwd, timeoutSeconds: target.timeoutSeconds })); }
function incidentKey(targetId, id) { return hash(`${targetId}\0${id}`); }
// readPrivateJson bounds the file written by writePrivateJson, including indentation and newline.
function privateJsonBytes(value) { return Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`); }

export function safeSupervisorCode(error, fallback = 'SUPERVISOR_COMMAND_FAILED') {
  return matches(error?.code, CODE) ? error.code : fallback;
}

export function defaultSupervisorPaths() {
  const home = os.userInfo().homedir;
  const appDir = path.join(home, 'Library', 'Application Support', 'Local Automation', 'supervisor');
  return { appDir, configPath: path.join(appDir, 'config.json'), statePath: path.join(appDir, 'state.json'),
    healthPath: path.join(appDir, 'health.json'), lockPath: path.join(appDir, 'run.lock'), watchLockPath: path.join(appDir, 'watch.lock'),
    stdoutPath: path.join(appDir, 'stdout.log'), stderrPath: path.join(appDir, 'stderr.log'),
    plistPath: path.join(home, 'Library', 'LaunchAgents', 'org.localautomation.local-automation.supervisor.plist') };
}

export function validateConfig(value) {
  const fail = () => invalid('SUPERVISOR_CONFIG_INVALID', 'The supervisor configuration is invalid.');
  if (!exactKeys(value, ['schemaVersion', 'intervalSeconds', 'maxAttempts', 'recoveryTimeoutSeconds', 'targets'])
      || value.schemaVersion !== 1 || !integer(value.intervalSeconds, 15, 3600) || !integer(value.maxAttempts, 1, 2)
      || !integer(value.recoveryTimeoutSeconds, 60, 86400) || !Array.isArray(value.targets) || value.targets.length > 64) fail();
  const ids = new Set();
  for (const target of value.targets) {
    if (!exactKeys(target, ['id', 'command', 'cwd', 'timeoutSeconds']) || !matches(target.id, TARGET_ID)
        || ids.has(target.id) || !safeString(target.cwd, 4096) || !path.isAbsolute(target.cwd)
        || !integer(target.timeoutSeconds, 1, 120) || !Array.isArray(target.command)
        || target.command.length < 1 || target.command.length > 32
        || !target.command.every((arg) => safeString(arg, 4096)) || !path.isAbsolute(target.command[0])
        || JSON.stringify(target.command).length > 32768) fail();
    ids.add(target.id);
  }
  if (privateJsonBytes(value) > CONFIG_BYTES) fail();
  return structuredClone(value);
}

export function loadSupervisorConfig(paths) {
  return validateConfig(readPrivateJson(paths.configPath, 'SUPERVISOR_CONFIG_UNAVAILABLE', CONFIG_BYTES));
}

function validateProof(value) {
  if (!object(value) || Object.keys(value).length === 0) return false;
  try {
    const encoded = JSON.stringify(value);
    const parsed = JSON.parse(encoded);
    return Buffer.byteLength(encoded) <= PROOF_BYTES && object(parsed) && Object.keys(parsed).length > 0;
  } catch { return false; }
}

function validateInspect(value) {
  const fail = () => invalid('SUPERVISOR_RESPONSE_INVALID', 'A supervisor target returned an invalid response.');
  if (!exactKeys(value, ['schemaVersion', 'items']) || value.schemaVersion !== 1 || !Array.isArray(value.items) || value.items.length > 1000) fail();
  const ids = new Set();
  for (const item of value.items) {
    if (!exactKeys(item, ['id', 'fingerprint', 'status', 'code', 'recoverable', 'updatedAt'], ['proof'])
        || !safeString(item.id, 256) || ids.has(item.id) || !matches(item.fingerprint, FINGERPRINT)
        || !OBSERVATIONS.has(item.status) || !validCode(item.code) || typeof item.recoverable !== 'boolean'
        || !timestamp(item.updatedAt) || (Object.hasOwn(item, 'proof') && !validateProof(item.proof))
        || (TERMINAL.has(item.status) && !validateProof(item.proof))) fail();
    ids.add(item.id);
  }
  return value;
}

function validateOutcome(value) {
  if (!exactKeys(value, ['status'], ['code', 'proof', 'quiescent']) || !OUTCOMES.has(value.status)
      || (Object.hasOwn(value, 'code') && (value.code === null || !validCode(value.code)))
      || (Object.hasOwn(value, 'quiescent') && typeof value.quiescent !== 'boolean')
      || (Object.hasOwn(value, 'proof') && !validateProof(value.proof))
      || (TERMINAL.has(value.status) && !validateProof(value.proof))) {
    invalid('SUPERVISOR_RESPONSE_INVALID', 'A supervisor target returned an invalid response.');
  }
  return value;
}

function validateRequest(request) {
  const inspect = exactKeys(request, ['operation']) && request.operation === 'inspect';
  const action = exactKeys(request, ['operation', 'id', 'fingerprint', 'deadlineAt'], ['attemptId'])
    && ['recover', 'verify'].includes(request.operation) && safeString(request.id, 256)
    && matches(request.fingerprint, FINGERPRINT) && timestamp(request.deadlineAt)
    && (!Object.hasOwn(request, 'attemptId') || matches(request.attemptId, ATTEMPT_ID));
  if ((!inspect && !action) || Buffer.byteLength(JSON.stringify(request)) > 4096) {
    invalid('SUPERVISOR_REQUEST_INVALID', 'The supervisor target request is invalid.');
  }
}

// A target is a trusted static command; source identifiers travel only through bounded stdin.
export async function invokeTarget(target, request) {
  validateRequest(request);
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(target.command[0], target.command.slice(1), { cwd: target.cwd, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { reject(new AutomationError('SUPERVISOR_COMMAND_FAILED', 'A supervisor target command could not start.')); return; }
    let failure = null;
    let settled = false;
    let size = 0;
    const output = [];
    const stop = (code) => {
      failure ??= code;
      // Signal only this owned command, never processes found by name or its process group.
      child.kill('SIGKILL');
      // A descendant may inherit a pipe. Rejection must not wait for that unrelated process.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new AutomationError(failure, 'A supervisor target command failed safely.'));
      }
    };
    const timer = setTimeout(() => stop('SUPERVISOR_COMMAND_TIMEOUT'), target.timeoutSeconds * 1000);
    const collect = (chunk, keep) => {
      if (settled) return;
      size += chunk.length;
      if (size > OUTPUT_BYTES) stop('SUPERVISOR_OUTPUT_LIMIT');
      else if (keep) output.push(chunk);
    };
    child.stdout.on('data', (chunk) => collect(chunk, true));
    child.stderr.on('data', (chunk) => collect(chunk, false));
    child.stdin.on('error', () => {});
    child.on('error', () => { failure ??= 'SUPERVISOR_COMMAND_FAILED'; });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (failure || code !== 0) {
        reject(new AutomationError(failure ?? 'SUPERVISOR_COMMAND_FAILED', 'A supervisor target command failed safely.'));
        return;
      }
      try { resolve(JSON.parse(Buffer.concat(output).toString('utf8'))); }
      catch { reject(new AutomationError('SUPERVISOR_RESPONSE_INVALID', 'A supervisor target returned an invalid response.')); }
    });
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}

function emptyState() {
  return { schemaVersion: 1, lastRunAt: null, lastSuccessfulRunAt: null, targets: [], incidents: [] };
}

function loadState(paths, config) {
  if (!existsSync(paths.statePath)) return emptyState();
  const state = readPrivateJson(paths.statePath, 'SUPERVISOR_STATE_INVALID', STATE_BYTES);
  const fail = () => invalid('SUPERVISOR_STATE_INVALID', 'The supervisor incident state is invalid.');
  if (!exactKeys(state, ['schemaVersion', 'lastRunAt', 'lastSuccessfulRunAt', 'targets', 'incidents']) || state.schemaVersion !== 1
      || !nullableTimestamp(state.lastRunAt) || !nullableTimestamp(state.lastSuccessfulRunAt)
      || !Array.isArray(state.targets) || state.targets.length > 64 || !Array.isArray(state.incidents) || state.incidents.length > MAX_INCIDENTS) fail();
  const targetIds = new Set();
  for (const target of state.targets) {
    if (!exactKeys(target, ['id', 'lastInspectAt', 'lastSuccessAt', 'lastErrorCode', 'itemCount']) || !matches(target.id, TARGET_ID)
        || targetIds.has(target.id) || !nullableTimestamp(target.lastInspectAt) || !nullableTimestamp(target.lastSuccessAt)
        || !validCode(target.lastErrorCode) || !integer(target.itemCount, 0, 1000)) fail();
    targetIds.add(target.id);
  }
  const keys = new Set();
  for (const record of state.incidents) {
    if (!exactKeys(record, ['key', 'targetId', 'binding', 'id', 'fingerprint', 'failureFingerprint', 'createdAt', 'updatedAt',
      'deadlineAt', 'attempts', 'attemptId', 'attemptFingerprint', 'lastAttemptAt', 'nextAttemptAt', 'phase', 'code', 'quiescent',
      'verificationRequired'], ['proof'])
        || !matches(record.targetId, TARGET_ID) || !safeString(record.id, 256) || !matches(record.binding, FINGERPRINT)
        || !matches(record.fingerprint, FINGERPRINT) || !matches(record.failureFingerprint, FINGERPRINT)
        || record.key !== incidentKey(record.targetId, record.id) || keys.has(record.key)
        || !timestamp(record.createdAt) || !timestamp(record.updatedAt) || !timestamp(record.deadlineAt)
        || Date.parse(record.deadlineAt) < Date.parse(record.createdAt) || !integer(record.attempts, 0, 2)
        || !PHASES.has(record.phase) || !validCode(record.code) || !nullableTimestamp(record.lastAttemptAt)
        || typeof record.quiescent !== 'boolean' || (record.quiescent && record.phase !== 'blocked')
        || typeof record.verificationRequired !== 'boolean' || record.attempts > 0 && !record.verificationRequired
        || !nullableTimestamp(record.nextAttemptAt) || !(record.attemptId === null || matches(record.attemptId, ATTEMPT_ID))
        || !(record.attemptFingerprint === null || matches(record.attemptFingerprint, FINGERPRINT))
        || (record.attempts === 0 && [record.attemptId, record.attemptFingerprint, record.lastAttemptAt, record.nextAttemptAt].some((v) => v !== null))
        || (record.attempts > 0 && [record.attemptId, record.attemptFingerprint, record.lastAttemptAt, record.nextAttemptAt].some((v) => v === null))
        || (TERMINAL.has(record.phase) && !validateProof(record.proof))
        || (Object.hasOwn(record, 'proof') && !validateProof(record.proof))) fail();
    keys.add(record.key);
    const configured = config.targets.find((target) => target.id === record.targetId);
    if (!TERMINAL.has(record.phase) && (!configured || record.binding !== binding(configured))) {
      invalid('SUPERVISOR_TARGET_CHANGED', 'An unresolved incident belongs to a removed or changed supervisor target.');
    }
  }
  return state;
}

function saveState(paths, state) {
  if (state.incidents.length > MAX_INCIDENTS || privateJsonBytes(state) > STATE_BYTES) {
    invalid('SUPERVISOR_STATE_LIMIT', 'The supervisor receipt store is full; retained receipts require review.');
  }
  writePrivateJson(paths.statePath, state);
}

function newIncident(target, item, config, time) {
  return { key: incidentKey(target.id, item.id), targetId: target.id, binding: binding(target), id: item.id,
    fingerprint: item.fingerprint, failureFingerprint: item.fingerprint, createdAt: time, updatedAt: time,
    deadlineAt: new Date(Date.parse(time) + config.recoveryTimeoutSeconds * 1000).toISOString(), attempts: 0,
    attemptId: null, attemptFingerprint: null, lastAttemptAt: null, nextAttemptAt: null,
    phase: item.status === 'uncertain' ? 'uncertain' : item.status === 'failed' && item.recoverable ? 'queued' : 'blocked',
    code: item.code, quiescent: false, verificationRequired: item.status === 'uncertain' };
}

function settle(record, outcome, time, fromVerify) {
  record.updatedAt = time;
  record.code = outcome.code ?? null;
  // Only the project verifier can prove a blocked recovery has no remaining effects or workers.
  record.quiescent = fromVerify && outcome.status === 'blocked' && outcome.quiescent === true;
  if (TERMINAL.has(outcome.status)) {
    record.phase = outcome.status;
    record.proof = structuredClone(outcome.proof);
  } else if (outcome.status === 'retryable') {
    // Even an explicit recover rejection is reconciled before another dispatch.
    record.phase = fromVerify ? 'retryable' : 'uncertain';
  } else {
    record.phase = outcome.status;
  }
}

function actionRequest(record, operation) {
  return { operation, id: record.id, fingerprint: operation === 'verify' ? record.attemptFingerprint ?? record.fingerprint : record.fingerprint,
    deadlineAt: record.deadlineAt, ...(record.attemptId === null ? {} : { attemptId: record.attemptId }) };
}

function statusFromState(state, config, now) {
  const unresolved = state.incidents.filter((record) => !TERMINAL.has(record.phase));
  const uncertainCount = unresolved.filter((record) => ['intent', 'uncertain'].includes(record.phase)).length;
  const blockedCount = unresolved.filter((record) => ['blocked', 'expired', 'exhausted'].includes(record.phase)).length;
  const queuedCount = unresolved.filter((record) => ['queued', 'retryable'].includes(record.phase)).length;
  const activeCount = unresolved.filter((record) => !record.quiescent && record.verificationRequired).length;
  const targets = config.targets.map((target) => state.targets.find((entry) => entry.id === target.id)
    ?? { id: target.id, lastInspectAt: null, lastSuccessAt: null, lastErrorCode: null, itemCount: 0 });
  const targetFailure = targets.some((target) => target.lastErrorCode !== null);
  const status = uncertainCount ? 'uncertain' : blockedCount || targetFailure ? 'blocked' : unresolved.length ? 'running' : 'idle';
  const heartbeatAgeSeconds = state.lastSuccessfulRunAt === null ? null : Math.max(0, Math.floor((now() - Date.parse(state.lastSuccessfulRunAt)) / 1000));
  return { schemaVersion: 1, status, code: `SUPERVISOR_${status.toUpperCase()}`, healthy: heartbeatAgeSeconds !== null
      && heartbeatAgeSeconds <= config.intervalSeconds * 3 && !targetFailure && unresolved.length === 0
      && targets.every((target) => target.lastSuccessAt !== null),
    intervalSeconds: config.intervalSeconds, lastRunAt: state.lastRunAt, lastSuccessfulRunAt: state.lastSuccessfulRunAt,
    heartbeatAgeSeconds, targetCount: config.targets.length, incidentCount: state.incidents.length,
    activeCount, queuedCount, uncertainCount, blockedCount, heldCount: unresolved.filter((record) => record.quiescent).length,
    completedCount: state.incidents.filter((record) => record.phase === 'complete').length,
    supersededCount: state.incidents.filter((record) => record.phase === 'superseded').length, targets };
}

export function supervisorStatus(paths = defaultSupervisorPaths(), { now = Date.now } = {}) {
  const config = loadSupervisorConfig(paths);
  return statusFromState(loadState(paths, config), config, now);
}

export function validateSupervisorConfigChange(paths, config) {
  config = validateConfig(config);
  loadState(paths, config);
  return config;
}

export async function doctorSupervisor({ paths = defaultSupervisorPaths(), config = loadSupervisorConfig(paths), invoke = invokeTarget } = {}) {
  config = validateConfig(config);
  loadState(paths, config);
  const targets = [];
  for (const target of config.targets) {
    let code = null;
    let itemCount = 0;
    try {
      accessSync(target.command[0], constants.X_OK);
      if (!statSync(target.cwd).isDirectory()) throw new Error('not a directory');
      itemCount = validateInspect(await invoke(target, { operation: 'inspect' })).items.length;
    } catch (error) { code = safeSupervisorCode(error, 'SUPERVISOR_TARGET_UNAVAILABLE'); }
    targets.push({ id: target.id, available: code === null, code, itemCount });
  }
  return { schemaVersion: 1, status: targets.some((target) => !target.available) ? 'blocked' : 'ready',
    code: targets.some((target) => !target.available) ? 'SUPERVISOR_DOCTOR_FAILED' : 'SUPERVISOR_READY',
    healthy: targets.every((target) => target.available), targetCount: targets.length, targets };
}

export async function runSupervisor({ paths = defaultSupervisorPaths(), config, invoke = invokeTarget, now = Date.now } = {}) {
  const release = acquireProcessLock(paths.lockPath);
  if (!release) invalid('SUPERVISOR_BUSY', 'The supervisor is already running.');
  try {
    config = validateConfig(config ?? loadSupervisorConfig(paths));
    const state = loadState(paths, config);
    state.targets = state.targets.filter((entry) => config.targets.some((target) => target.id === entry.id));
    const observed = new Map();
    for (const target of config.targets) {
      let health = state.targets.find((entry) => entry.id === target.id);
      if (!health) {
        health = { id: target.id, lastInspectAt: null, lastSuccessAt: null, lastErrorCode: null, itemCount: 0 };
        state.targets.push(health);
      }
      health.lastInspectAt = new Date(now()).toISOString();
      try {
        const response = validateInspect(await invoke(target, { operation: 'inspect' }));
        health.lastSuccessAt = new Date(now()).toISOString();
        health.lastErrorCode = null;
        health.itemCount = response.items.length;
        for (const item of response.items) {
          const key = incidentKey(target.id, item.id);
          observed.set(key, item);
          let record = state.incidents.find((entry) => entry.key === key);
          if (record && TERMINAL.has(record.phase)) continue;
          if (!record && item.status === 'running') continue;
          const time = new Date(now()).toISOString();
          if (!record) { record = newIncident(target, item, config, time); state.incidents.push(record); }
          record.fingerprint = item.fingerprint;
          record.updatedAt = time;
          if (TERMINAL.has(item.status)) settle(record, item, time, true);
          else if (!record.quiescent && !record.verificationRequired) {
            record.code = item.code;
            record.phase = ['running', 'uncertain'].includes(item.status) ? 'uncertain'
              : item.status === 'failed' && item.recoverable ? 'queued' : 'blocked';
            if (record.phase === 'uncertain') record.verificationRequired = true;
          }
        }
      } catch (error) { health.lastErrorCode = safeSupervisorCode(error, 'SUPERVISOR_INSPECT_FAILED'); }
      saveState(paths, state);
    }
    for (const target of config.targets) {
      const outstanding = state.incidents.filter((record) => record.targetId === target.id && !TERMINAL.has(record.phase) && !record.quiescent)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const active = outstanding.find((record) => record.verificationRequired)
        ?? outstanding.find((record) => !observed.has(record.key));
      const record = active ?? outstanding.find((entry) => entry.phase === 'queued' && observed.has(entry.key));
      if (!record) continue;
      let mayRecover = !active && record.phase === 'queued' && record.attempts === 0;
      if (active) {
        // Source observations cannot erase custody once any verification was required.
        record.verificationRequired = true;
        saveState(paths, state);
        try {
          const outcome = validateOutcome(await invoke(target, actionRequest(record, 'verify')));
          settle(record, outcome, new Date(now()).toISOString(), true);
          mayRecover = outcome.status === 'retryable';
        } catch (error) {
          record.phase = 'uncertain';
          record.quiescent = false;
          record.code = safeSupervisorCode(error);
          record.updatedAt = new Date(now()).toISOString();
        }
        saveState(paths, state);
      }
      if (TERMINAL.has(record.phase) || record.quiescent) continue;
      const time = now();
      if (time >= Date.parse(record.deadlineAt)) {
        record.phase = 'expired';
        record.code = 'SUPERVISOR_RECOVERY_DEADLINE';
        record.updatedAt = new Date(time).toISOString();
        saveState(paths, state);
        continue;
      }
      if (!mayRecover) continue;
      if (record.attempts >= config.maxAttempts) {
        record.phase = 'exhausted';
        record.code = 'SUPERVISOR_ATTEMPTS_EXHAUSTED';
      } else if (record.nextAttemptAt === null || time >= Date.parse(record.nextAttemptAt)) {
        const item = observed.get(record.key);
        if (item?.recoverable && ['failed', 'uncertain'].includes(item.status)) {
          record.phase = 'intent';
          record.verificationRequired = true;
          record.attempts++;
          record.attemptId = randomUUID();
          record.attemptFingerprint = record.fingerprint;
          record.lastAttemptAt = new Date(time).toISOString();
          record.nextAttemptAt = new Date(time + Math.min(300, config.intervalSeconds * 2 ** (record.attempts - 1)) * 1000).toISOString();
          record.updatedAt = record.lastAttemptAt;
          record.code = null;
          // A crash or lost reply after this write must verify the same attempt, never replay it.
          saveState(paths, state);
          try { settle(record, validateOutcome(await invoke(target, actionRequest(record, 'recover'))), new Date(now()).toISOString(), false); }
          catch (error) {
            record.phase = 'uncertain';
            record.code = safeSupervisorCode(error);
            record.updatedAt = new Date(now()).toISOString();
          }
        }
      }
      saveState(paths, state);
    }
    state.lastRunAt = new Date(now()).toISOString();
    if (state.targets.every((target) => target.lastErrorCode === null)) state.lastSuccessfulRunAt = state.lastRunAt;
    saveState(paths, state);
    return statusFromState(state, config, now);
  } finally { release(); }
}
