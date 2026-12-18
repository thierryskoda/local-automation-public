#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../../core/errors.mjs';
import {
  enqueueEvents,
  markDeliveryAttempt,
  pendingEvents,
  requireSubscriptionId,
  retryFailedEvent,
  validateEventQueue,
} from '../../core/event-queue.mjs';
import {
  acquireProcessLock,
  readPrivateJson,
  writePrivateJson,
  writePrivateText,
} from '../../core/private-state.mjs';
import {
  inspectLocalStore,
  LocalStoreError,
  pollLocalChats,
  readLocalChat,
} from './local-store.mjs';

export const LABEL = 'org.localautomation.local-automation.whatsapp';
export const LEGACY_LABEL = 'org.localautomation.whatsapp-agent-monitor';
const STATE_VERSION = 1;
const CONFIG_VERSION = 1;
const MAX_INPUT_BYTES = 64 * 1024;
const ERROR_REMINDER_MS = 24 * 60 * 60_000;
const SHA256_RE = /^[a-f0-9]{64}$/;
const RUNTIME_VERSION = '0.2.0';
const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export class MonitorError extends AutomationError {}

export function defaultMonitorPaths() {
  const home = os.userInfo().homedir;
  const appDir = path.join(home, 'Library', 'Application Support', 'Local Automation', 'whatsapp');
  return {
    appDir,
    configPath: path.join(appDir, 'config.json'),
    statePath: path.join(appDir, 'state.json'),
    lockPath: path.join(appDir, 'run.lock'),
    stdoutPath: path.join(appDir, 'monitor.out.log'),
    stderrPath: path.join(appDir, 'monitor.err.log'),
    plistPath: path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`),
  };
}

export function defaultLegacyPaths() {
  const home = os.userInfo().homedir;
  const appDir = path.join(home, 'Library', 'Application Support', 'WhatsApp Agent Monitor');
  return {
    configPath: path.join(appDir, 'config.json'),
    statePath: path.join(appDir, 'state.json'),
    plistPath: path.join(home, 'Library', 'LaunchAgents', `${LEGACY_LABEL}.plist`),
  };
}

function requirePlainObject(value, code = 'INVALID_MONITOR_CONFIG') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new MonitorError(code, 'The WhatsApp connector configuration is invalid.');
  }
  return value;
}

function requireSafeLabel(value, field, maxBytes = 100) {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0
    || /[\0\r\n]/.test(value) || Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new MonitorError('INVALID_MONITOR_CONFIG', `${field} is invalid.`);
  }
  return value;
}

function validateSelector(input) {
  const selector = requirePlainObject(input);
  const keys = Object.keys(selector).sort();
  if (keys.length === 1 && keys[0] === 'expectedChatName') {
    return { expectedChatName: requireSafeLabel(selector.expectedChatName, 'expectedChatName', 200) };
  }
  const expectedKeys = ['expectedChatIdentitySha256', 'expectedChatLabel', 'expectedChatSessionId'];
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
    throw new MonitorError('INVALID_MONITOR_CONFIG', 'Each selector must be exact-name or complete opaque-session form.');
  }
  if (!Number.isSafeInteger(selector.expectedChatSessionId) || selector.expectedChatSessionId < 1
    || typeof selector.expectedChatIdentitySha256 !== 'string' || !SHA256_RE.test(selector.expectedChatIdentitySha256)) {
    throw new MonitorError('INVALID_MONITOR_CONFIG', 'The opaque chat selector is invalid.');
  }
  return {
    expectedChatSessionId: selector.expectedChatSessionId,
    expectedChatIdentitySha256: selector.expectedChatIdentitySha256,
    expectedChatLabel: requireSafeLabel(selector.expectedChatLabel, 'expectedChatLabel', 200),
  };
}

export function validateMonitorConfig(input) {
  const config = requirePlainObject(input);
  const keys = Object.keys(config).sort();
  const expectedKeys = ['notificationTitle', 'pollIntervalSeconds', 'schemaVersion', 'subscriptions'];
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])
    || config.schemaVersion !== CONFIG_VERSION || config.pollIntervalSeconds !== 5
    || !Array.isArray(config.subscriptions) || config.subscriptions.length < 1 || config.subscriptions.length > 10) {
    throw new MonitorError('INVALID_MONITOR_CONFIG', 'The WhatsApp connector configuration has an invalid shape.');
  }
  const seen = new Set();
  const subscriptions = config.subscriptions.map((entry) => {
    const subscription = requirePlainObject(entry);
    const subscriptionKeys = Object.keys(subscription).sort();
    const expectedSubscriptionKeys = ['displayName', 'selector', 'subscriptionId'];
    if (subscriptionKeys.length !== expectedSubscriptionKeys.length
      || subscriptionKeys.some((key, index) => key !== expectedSubscriptionKeys[index])) {
      throw new MonitorError('INVALID_MONITOR_CONFIG', 'A subscription has unexpected fields.');
    }
    const subscriptionId = requireSubscriptionId(subscription.subscriptionId);
    if (seen.has(subscriptionId)) throw new MonitorError('INVALID_MONITOR_CONFIG', 'Each subscriptionId must be unique.');
    seen.add(subscriptionId);
    return {
      subscriptionId,
      displayName: requireSafeLabel(subscription.displayName, 'displayName', 80),
      selector: validateSelector(subscription.selector),
    };
  });
  return {
    schemaVersion: CONFIG_VERSION,
    pollIntervalSeconds: 5,
    notificationTitle: requireSafeLabel(config.notificationTitle, 'notificationTitle', 100),
    subscriptions,
  };
}

function configFingerprint(config) {
  return createHash('sha256').update(JSON.stringify(config), 'utf8').digest('hex');
}

function validTimestamp(value) {
  return typeof value === 'string' && !Number.isNaN(new Date(value).getTime());
}

function validateState(input, config) {
  const state = requirePlainObject(input, 'MONITOR_STATE_INVALID');
  if (state.schemaVersion !== STATE_VERSION || state.configFingerprint !== configFingerprint(config)
    || !validTimestamp(state.seededAt) || !validTimestamp(state.lastSuccessfulPollAt)
    || !state.cursors || Array.isArray(state.cursors) || typeof state.cursors !== 'object'
    || !(state.lastErrorFingerprint === null
      || (typeof state.lastErrorFingerprint === 'string' && SHA256_RE.test(state.lastErrorFingerprint)))
    || !(state.lastErrorAlertAt === undefined || state.lastErrorAlertAt === null || validTimestamp(state.lastErrorAlertAt))) {
    throw new MonitorError('MONITOR_STATE_INVALID', 'The WhatsApp connector state is invalid or does not match its config.');
  }
  const expectedIds = config.subscriptions.map(({ subscriptionId }) => subscriptionId).sort();
  const actualIds = Object.keys(state.cursors).sort();
  if (expectedIds.length !== actualIds.length || expectedIds.some((id, index) => id !== actualIds[index])) {
    throw new MonitorError('MONITOR_STATE_MISMATCH', 'The connector state does not match its subscriptions.');
  }
  const unavailable = state.unavailableSubscriptionIds ?? [];
  if (!Array.isArray(unavailable) || new Set(unavailable).size !== unavailable.length
    || unavailable.some((id) => !expectedIds.includes(id))
    || !(state.lastPartialPollAt == null || validTimestamp(state.lastPartialPollAt))) {
    throw new MonitorError('MONITOR_STATE_INVALID', 'The WhatsApp connector failure state is invalid.');
  }
  for (const value of Object.values(state.cursors)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new MonitorError('MONITOR_STATE_INVALID', 'A WhatsApp cursor is invalid.');
  }
  validateEventQueue(state.queue, { source: 'whatsapp' });
  return state;
}

function loadConfig(configPath) {
  return validateMonitorConfig(readPrivateJson(configPath, 'MONITOR_CONFIG_UNAVAILABLE', MAX_INPUT_BYTES));
}

function loadState(statePath, config) {
  return validateState(readPrivateJson(statePath, 'MONITOR_NOT_SEEDED'), config);
}

export function configureMonitor({ config, configPath, replace = false }) {
  const validated = validateMonitorConfig(config);
  if (existsSync(configPath) && !replace) {
    const current = loadConfig(configPath);
    if (JSON.stringify(current) !== JSON.stringify(validated)) {
      throw new MonitorError('MONITOR_CONFIG_EXISTS', 'A different configuration already exists; explicit replacement is required.');
    }
    return current;
  }
  writePrivateJson(configPath, validated);
  return validated;
}

function pollRequest(config, cursors) {
  return {
    subscriptions: config.subscriptions.map(({ subscriptionId, selector }) => ({
      sourceId: subscriptionId,
      ...selector,
      afterLocalSequence: cursors === null ? null : cursors[subscriptionId],
    })),
  };
}

function validatePollResults(output, config, cursors = null) {
  if (output === null || typeof output !== 'object' || !Array.isArray(output.results)
    || output.results.length !== config.subscriptions.length) {
    throw new MonitorError('MONITOR_POLL_INVALID', 'The local-store poll returned an invalid result.');
  }
  const byId = new Map(output.results.map((result) => [result?.sourceId, result]));
  if (byId.size !== config.subscriptions.length) throw new MonitorError('MONITOR_POLL_INVALID', 'The poll returned incomplete results.');
  return config.subscriptions.map(({ subscriptionId }) => {
    const result = byId.get(subscriptionId);
    if (cursors !== null && result?.errorCode === 'CHAT_NOT_FOUND') {
      return { sourceId: subscriptionId, errorCode: result.errorCode };
    }
    if (!result || result.errorCode !== undefined
      || !Number.isSafeInteger(result.newestLocalSequence) || result.newestLocalSequence < 0
      || (cursors !== null && result.newestLocalSequence < cursors[subscriptionId])
      || !Number.isSafeInteger(result.newIncomingCount) || result.newIncomingCount < 0) {
      throw new MonitorError('MONITOR_POLL_INVALID', 'The poll returned invalid markers.');
    }
    return result;
  });
}

function isoNow(now) {
  const value = now();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new MonitorError('MONITOR_CLOCK_INVALID', 'The connector clock is invalid.');
  return date.toISOString();
}

export async function seedMonitor({ configPath, statePath, lockPath, poll = pollLocalChats, now = () => new Date().toISOString() }) {
  const release = lockPath ? acquireProcessLock(lockPath) : () => {};
  if (release === null) throw new MonitorError('MONITOR_ALREADY_RUNNING', 'A poll is running; retry the seed in a few seconds.');
  try {
    return await seedUnlocked({ configPath, statePath, poll, now });
  } finally {
    release();
  }
}

async function seedUnlocked({ configPath, statePath, poll, now }) {
  const config = loadConfig(configPath);
  const results = validatePollResults(await poll(pollRequest(config, null)), config);
  const timestamp = isoNow(now);
  const state = {
    schemaVersion: STATE_VERSION,
    configFingerprint: configFingerprint(config),
    seededAt: timestamp,
    lastSuccessfulPollAt: timestamp,
    cursors: Object.fromEntries(results.map((result) => [result.sourceId, result.newestLocalSequence])),
    queue: [],
    lastErrorFingerprint: null,
    lastErrorAlertAt: null,
  };
  writePrivateJson(statePath, state);
  return state;
}

function notificationBody(config, events) {
  return events.map((event) => {
    const subscription = config.subscriptions.find(({ subscriptionId }) => subscriptionId === event.subscriptionId);
    const count = event.payload.incomingCount;
    return `${count} new ${count === 1 ? 'message' : 'messages'} from ${subscription.displayName}`;
  }).join('; ');
}

async function defaultNotify(title, body) {
  const script = 'on run argv\n display notification (item 2 of argv) with title (item 1 of argv)\nend run';
  const result = spawnSync('/usr/bin/osascript', ['-e', script, '--', title, body], {
    encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) throw new MonitorError('NOTIFICATION_FAILED', 'macOS did not accept the notification.');
}

async function deliverPending({ config, state, statePath, notify, now }) {
  const pending = pendingEvents(state.queue);
  if (pending.length === 0) return state;
  const attemptedAt = isoNow(now);
  try {
    await notify(config.notificationTitle, notificationBody(config, pending));
    const next = { ...state, queue: markDeliveryAttempt(state.queue, pending.map(({ eventId }) => eventId), attemptedAt, true) };
    writePrivateJson(statePath, next);
    return next;
  } catch (error) {
    const next = { ...state, queue: markDeliveryAttempt(state.queue, pending.map(({ eventId }) => eventId), attemptedAt, false) };
    writePrivateJson(statePath, next);
    throw error;
  }
}

async function recordPollFailure({ error, config, state, statePath, notify, now }) {
  const fingerprint = createHash('sha256').update(String(error?.code || error?.name || 'ERROR')).digest('hex');
  const firstOccurrence = state.lastErrorFingerprint !== fingerprint;
  const alertedAt = Date.parse(state.lastErrorAlertAt ?? '');
  const reminderDue = !firstOccurrence && !(Date.parse(isoNow(now)) - alertedAt < ERROR_REMINDER_MS);
  let lastErrorAlertAt = state.lastErrorAlertAt ?? null;
  if (firstOccurrence || reminderDue) {
    await notify(config.notificationTitle, firstOccurrence ? 'WhatsApp monitoring needs attention' : 'WhatsApp monitoring still needs attention');
    lastErrorAlertAt = isoNow(now);
  }
  writePrivateJson(statePath, { ...state, lastErrorFingerprint: fingerprint, lastErrorAlertAt });
  error.monitorFirstOccurrence = firstOccurrence;
}

export async function runMonitor({ configPath, statePath, lockPath, poll = pollLocalChats, notify = defaultNotify, now = () => new Date().toISOString() }) {
  const release = acquireProcessLock(lockPath);
  if (release === null) return { status: 'BUSY', code: 'MONITOR_ALREADY_RUNNING' };
  try {
    const config = loadConfig(configPath);
    let state = loadState(statePath, config);
    state = await deliverPending({ config, state, statePath, notify, now });
    let results;
    try {
      results = validatePollResults(await poll(pollRequest(config, state.cursors)), config, state.cursors);
    } catch (error) {
      await recordPollFailure({ error, config, state: {
        ...state,
        unavailableSubscriptionIds: [],
        lastPartialPollAt: null,
      }, statePath, notify, now });
      throw error;
    }
    const checked = results.filter(({ errorCode }) => errorCode === undefined);
    const unavailableSubscriptionIds = results.filter(({ errorCode }) => errorCode === 'CHAT_NOT_FOUND').map(({ sourceId }) => sourceId);
    const covered = unavailableSubscriptionIds.length === 0;
    const timestamp = isoNow(now);
    const candidates = checked.filter(({ newIncomingCount }) => newIncomingCount > 0).map((result) => ({
      eventId: `whatsapp:${result.sourceId}:${result.newestLocalSequence}`,
      source: 'whatsapp', kind: 'messages.available', subscriptionId: result.sourceId,
      observedAt: timestamp, payload: { incomingCount: result.newIncomingCount },
    }));
    state = {
      ...state,
      lastSuccessfulPollAt: covered ? timestamp : state.lastSuccessfulPollAt,
      lastPartialPollAt: !covered && checked.length > 0 ? timestamp : null,
      unavailableSubscriptionIds,
      cursors: { ...state.cursors, ...Object.fromEntries(checked.map((result) => [result.sourceId, result.newestLocalSequence])) },
      queue: enqueueEvents(state.queue, candidates),
      lastErrorFingerprint: covered ? null : state.lastErrorFingerprint,
      lastErrorAlertAt: covered ? null : state.lastErrorAlertAt,
    };
    writePrivateJson(statePath, state);
    try {
      state = await deliverPending({ config, state, statePath, notify, now });
    } catch (error) {
      await recordPollFailure({ error, config, state: loadState(statePath, config), statePath, notify, now });
      throw error;
    }
    if (!covered) {
      const error = new LocalStoreError('CHAT_NOT_FOUND', 'No local-store chat matches a configured selector.');
      await recordPollFailure({ error, config, state, statePath, notify, now });
      if (checked.length === 0) throw error;
    }
    return {
      status: covered ? 'OK' : 'PARTIAL',
      code: covered ? 'MONITOR_POLL_OK' : 'MONITOR_POLL_PARTIAL',
      newIncomingCount: checked.reduce((sum, result) => sum + result.newIncomingCount, 0),
      queuedEventCount: candidates.length,
      ...(covered ? {} : { unavailableSubscriptionIds }),
    };
  } finally {
    release();
  }
}

function delay(milliseconds) { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }

export async function watchMonitor({ paths, run = runMonitor, sleep = delay, intervalMilliseconds = 5_000, maxIterations = Number.POSITIVE_INFINITY, reportError = (error) => {
  if (error?.monitorFirstOccurrence !== false) process.stderr.write(`${JSON.stringify({ status: error?.status || 'BLOCKED', code: error?.code || 'MONITOR_FAILED' })}\n`);
} }) {
  if (intervalMilliseconds !== 5_000 || !(maxIterations === Number.POSITIVE_INFINITY || (Number.isSafeInteger(maxIterations) && maxIterations > 0))) {
    throw new MonitorError('INVALID_WATCH_LOOP', 'The connector watch-loop configuration is invalid.');
  }
  let lastReportedCode = null;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    try {
      const result = await run(paths);
      const partial = result?.status === 'PARTIAL';
      if (partial && result.code !== lastReportedCode) reportError(result);
      lastReportedCode = partial ? result.code : null;
    } catch (error) {
      const code = error?.code || 'MONITOR_FAILED';
      if (error?.monitorFirstOccurrence !== false && code !== lastReportedCode) reportError(error);
      lastReportedCode = code;
    }
    if (iteration + 1 < maxIterations) await sleep(intervalMilliseconds);
  }
}

function escapeXml(value) { return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); }

export function renderLaunchAgent({ nodePath, scriptPath, stdoutPath, stderrPath }) {
  for (const value of [nodePath, scriptPath, stdoutPath, stderrPath]) {
    if (typeof value !== 'string' || value.length === 0 || /[\0\r\n]/.test(value)) throw new MonitorError('INVALID_LAUNCH_AGENT', 'A LaunchAgent path is invalid.');
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${escapeXml(nodePath)}</string><string>${escapeXml(scriptPath)}</string><string>whatsapp</string><string>watch</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>5</integer><key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${escapeXml(stdoutPath)}</string>
<key>StandardErrorPath</key><string>${escapeXml(stderrPath)}</string>
</dict></plist>\n`;
}

function runLaunchctl(args) { return spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 10_000 }); }
function pause(milliseconds) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds); }

export function safeStatus(paths) {
  const config = loadConfig(paths.configPath);
  const state = loadState(paths.statePath, config);
  const heartbeatAgeSeconds = Math.max(0, Math.round((Date.now() - new Date(state.lastSuccessfulPollAt).getTime()) / 1000));
  const queuedEventCount = state.queue.filter(({ status }) => status === 'pending').length;
  const failedEventCount = state.queue.filter(({ status }) => status === 'failed').length;
  const unavailableSubscriptionIds = state.unavailableSubscriptionIds ?? [];
  const healthy = heartbeatAgeSeconds <= 15 && queuedEventCount === 0 && failedEventCount === 0
    && state.lastErrorFingerprint === null && unavailableSubscriptionIds.length === 0;
  const partial = unavailableSubscriptionIds.length > 0 && unavailableSubscriptionIds.length < config.subscriptions.length;
  const blocked = unavailableSubscriptionIds.length === config.subscriptions.length;
  const revisionResult = spawnSync('/usr/bin/git', ['-C', REPOSITORY_ROOT, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const runtimeRevision = revisionResult.status === 0 && /^[a-f0-9]{40}$/.test(revisionResult.stdout.trim())
    ? revisionResult.stdout.trim()
    : null;
  return {
    status: healthy ? 'READY' : partial ? 'PARTIAL' : blocked ? 'BLOCKED' : 'STALE',
    code: healthy ? 'MONITOR_READY' : partial ? 'MONITOR_PARTIAL' : blocked ? 'MONITOR_BLOCKED' : 'MONITOR_STALE',
    label: LABEL, intervalSeconds: config.pollIntervalSeconds,
    subscriptions: config.subscriptions.map(({ subscriptionId, displayName }) => ({ subscriptionId, displayName })),
    seededAt: state.seededAt, lastSuccessfulPollAt: state.lastSuccessfulPollAt, heartbeatAgeSeconds,
    lastPartialPollAt: state.lastPartialPollAt ?? null,
    unavailableSubscriptionIds,
    healthy, queuedEventCount, failedEventCount, lastError: state.lastErrorFingerprint !== null || unavailableSubscriptionIds.length > 0,
    runtimeVersion: RUNTIME_VERSION, runtimeRevision,
  };
}

export function installLaunchAgent(paths, options = {}) {
  const launchctl = options.runLaunchctl || runLaunchctl;
  const wait = options.pause || pause;
  loadState(paths.statePath, loadConfig(paths.configPath));
  const rootScript = path.join(REPOSITORY_ROOT, 'bin', 'local-automation.mjs');
  const plist = renderLaunchAgent({ nodePath: process.execPath, scriptPath: rootScript, stdoutPath: paths.stdoutPath, stderrPath: paths.stderrPath });
  const domain = `gui/${process.getuid()}`;
  const service = `${domain}/${LABEL}`;
  const wasRegistered = launchctl(['print', service]).status === 0;
  writePrivateText(paths.plistPath, plist, 0o600);
  if (wasRegistered) {
    const stopped = launchctl(['bootout', service]);
    if (stopped.status !== 0 && launchctl(['print', service]).status === 0) {
      throw new MonitorError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not stop the previous WhatsApp connector.');
    }
  }
  let bootstrap;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    bootstrap = launchctl(['bootstrap', domain, paths.plistPath]);
    if (bootstrap.status === 0) break;
    if (attempt < 19) wait(250);
  }
  if (bootstrap?.status !== 0 || launchctl(['print', service]).status !== 0) {
    throw new MonitorError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not retain the WhatsApp connector.');
  }
  return safeStatus(paths);
}

function validateLegacyConfig(input) {
  const old = requirePlainObject(input, 'LEGACY_CONFIG_INVALID');
  if (old.schemaVersion !== 1 || old.pollIntervalSeconds !== 5 || !Array.isArray(old.subscriptions)) {
    throw new MonitorError('LEGACY_CONFIG_INVALID', 'The legacy WhatsApp configuration is unsupported.');
  }
  return old;
}

export function migrateLegacyState({ paths, legacyPaths, mapping }) {
  const legacyConfig = validateLegacyConfig(readPrivateJson(legacyPaths.configPath, 'LEGACY_CONFIG_UNAVAILABLE', MAX_INPUT_BYTES));
  const legacyState = readPrivateJson(legacyPaths.statePath, 'LEGACY_STATE_UNAVAILABLE');
  const mapObject = requirePlainObject(mapping, 'MIGRATION_MAPPING_INVALID');
  const oldIds = legacyConfig.subscriptions.map(({ sourceId }) => sourceId).sort();
  if (Object.keys(mapObject).sort().join(',') !== oldIds.join(',')) {
    throw new MonitorError('MIGRATION_MAPPING_INVALID', 'The migration mapping must name every legacy source exactly once.');
  }
  if (legacyState.schemaVersion !== 1 || legacyState.pendingNotification !== null || !validTimestamp(legacyState.seededAt)
    || !validTimestamp(legacyState.lastSuccessfulPollAt) || !legacyState.cursors
    || legacyState.configFingerprint !== createHash('sha256').update(JSON.stringify(legacyConfig), 'utf8').digest('hex')
    || Object.keys(legacyState.cursors).sort().join(',') !== oldIds.join(',')) {
    throw new MonitorError('LEGACY_STATE_INVALID', 'The legacy monitor must be healthy with no pending notification before migration.');
  }
  const config = validateMonitorConfig({
    schemaVersion: 1, pollIntervalSeconds: 5, notificationTitle: legacyConfig.notificationTitle,
    subscriptions: legacyConfig.subscriptions.map(({ sourceId, displayName, selector }) => ({
      subscriptionId: requireSubscriptionId(mapObject[sourceId]), displayName, selector,
    })),
  });
  const state = validateState({
    schemaVersion: 1,
    configFingerprint: configFingerprint(config),
    seededAt: legacyState.seededAt,
    lastSuccessfulPollAt: legacyState.lastSuccessfulPollAt,
    cursors: Object.fromEntries(Object.entries(legacyState.cursors).map(([oldId, cursor]) => [mapObject[oldId], cursor])),
    queue: [], lastErrorFingerprint: legacyState.lastErrorFingerprint,
  }, config);
  const configExists = existsSync(paths.configPath);
  const stateExists = existsSync(paths.statePath);
  if (configExists) {
    const existing = loadConfig(paths.configPath);
    if (JSON.stringify(existing) !== JSON.stringify(config)) {
      throw new MonitorError('MIGRATION_TARGET_EXISTS', 'The existing target configuration does not match this migration.');
    }
  }
  if (stateExists) {
    const existing = loadState(paths.statePath, config);
    if (JSON.stringify(existing) !== JSON.stringify(state)) {
      throw new MonitorError('MIGRATION_TARGET_EXISTS', 'The existing target state does not match this migration.');
    }
  }
  if (!configExists) writePrivateJson(paths.configPath, config);
  if (!stateExists) writePrivateJson(paths.statePath, state);
  return {
    status: 'MIGRATED',
    code: configExists && stateExists ? 'LEGACY_STATE_ALREADY_MIGRATED' : 'LEGACY_STATE_MIGRATED',
    subscriptionCount: config.subscriptions.length,
    lastSuccessfulPollAt: state.lastSuccessfulPollAt,
  };
}

function retryEvent(paths, eventId) {
  const config = loadConfig(paths.configPath);
  const state = loadState(paths.statePath, config);
  writePrivateJson(paths.statePath, { ...state, queue: retryFailedEvent(state.queue, eventId) });
  return { status: 'QUEUED', code: 'EVENT_RETRY_QUEUED', eventId };
}

function readStdinJson() {
  const input = readFileSync(0);
  if (input.length > MAX_INPUT_BYTES) throw new MonitorError('INPUT_TOO_LARGE', 'The structured input is too large.');
  try { return JSON.parse(input.toString('utf8')); } catch { throw new MonitorError('INVALID_JSON', 'Expected one valid JSON object on stdin.'); }
}

function runLocalStoreRequest(request) {
  const input = requirePlainObject(request, 'INVALID_LOCAL_REQUEST');
  if (input.version !== 1) throw new MonitorError('INVALID_LOCAL_REQUEST', 'Local-store request version must be 1.');
  if (input.operation === 'localStatus') {
    if (Object.keys(input).sort().join(',') !== 'operation,version') {
      throw new MonitorError('INVALID_LOCAL_REQUEST', 'localStatus has unexpected fields.');
    }
    return inspectLocalStore();
  }
  if (input.operation === 'localRead') {
    const allowed = new Set([
      'version', 'operation', 'expectedChatName', 'expectedChatSessionId',
      'expectedChatIdentitySha256', 'expectedChatLabel', 'limit',
    ]);
    if (Object.keys(input).some((key) => !allowed.has(key))) {
      throw new MonitorError('INVALID_LOCAL_REQUEST', 'localRead has unexpected fields.');
    }
    return readLocalChat({
      expectedChatName: input.expectedChatName,
      expectedChatSessionId: input.expectedChatSessionId,
      expectedChatIdentitySha256: input.expectedChatIdentitySha256,
      expectedChatLabel: input.expectedChatLabel,
      limit: input.limit,
    });
  }
  throw new MonitorError('INVALID_LOCAL_REQUEST', 'Use localStatus or localRead.');
}

function printJson(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }

export async function main(argv = process.argv.slice(2)) {
  const paths = defaultMonitorPaths();
  const command = argv[0];
  if (command === 'local') { printJson(runLocalStoreRequest(readStdinJson())); return; }
  if (command === 'configure') { const saved = configureMonitor({ config: readStdinJson(), configPath: paths.configPath, replace: argv.includes('--replace') }); printJson({ status: 'CONFIGURED', code: 'MONITOR_CONFIGURED', subscriptionCount: saved.subscriptions.length }); return; }
  if (command === 'doctor') { inspectLocalStore(); printJson({ status: 'READY', code: 'MONITOR_DOCTOR_OK', readOnly: true }); return; }
  if (command === 'seed') { const state = await seedMonitor({ ...paths }); printJson({ status: 'SEEDED', code: 'MONITOR_SEEDED', seededAt: state.seededAt, subscriptionCount: Object.keys(state.cursors).length }); return; }
  if (command === 'run') {
    const result = await runMonitor({ ...paths });
    if (result.status === 'PARTIAL') process.exitCode = 1;
    if (result.status === 'PARTIAL' || result.newIncomingCount > 0) printJson(result);
    return;
  }
  if (command === 'watch') { await watchMonitor({ paths }); return; }
  if (command === 'status') { printJson(safeStatus(paths)); return; }
  if (command === 'install') { printJson({ ...installLaunchAgent(paths), installed: true }); return; }
  if (command === 'test-notification') { const config = loadConfig(paths.configPath); await defaultNotify(config.notificationTitle, 'WhatsApp monitoring is ready'); printJson({ status: 'NOTIFIED', code: 'MONITOR_TEST_NOTIFICATION_SENT' }); return; }
  if (command === 'retry') { printJson(retryEvent(paths, argv[1])); return; }
  if (command === 'migrate-legacy') { printJson(migrateLegacyState({ paths, legacyPaths: defaultLegacyPaths(), mapping: readStdinJson() })); return; }
  throw new MonitorError('UNKNOWN_MONITOR_COMMAND', 'Use local, configure, doctor, seed, run, watch, status, install, test-notification, retry, or migrate-legacy.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    if (process.argv[2] === 'run' && error?.monitorFirstOccurrence === false) return;
    const known = error instanceof AutomationError || error instanceof LocalStoreError;
    printJson({ status: 'BLOCKED', code: error?.code || 'MONITOR_FAILED', message: known ? error.message : 'The WhatsApp connector failed safely.' });
    process.exitCode = 1;
  });
}
