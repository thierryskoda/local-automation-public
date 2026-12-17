#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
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
  requeueDeliveredEvent,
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
  inspectSlackAuth,
  listSlackConversations,
  pollSlackDispatchMessages,
  pollSlackSubscriptions,
  latestThreadTs,
  pollThreadJobReplies,
  requireConversationId,
  requireSlackTs,
  requireUserToken,
  SlackClientError,
} from './client.mjs';
import { acceptProjectDelivery, inspectProjectClaim, inspectProjectDelivery,
  reconcileProjectDelivery, workProjectDelivery } from './project-delivery.mjs';
import {
  addThreadJob,
  dropBacklogTimestamp,
  finishThreadJob,
  listThreadJobs,
  parseThreadJobEventId,
  publicThreadJob,
  recordJobPoll,
  releaseThreadClaim,
} from './jobs.mjs';

export const LABEL = 'org.localautomation.local-automation.slack';
const STATE_VERSION = 1;
const CONFIG_VERSION = 1;
const CREDENTIALS_VERSION = 1;
const MAX_INPUT_BYTES = 64 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;
const RUNTIME_VERSION = '0.2.0';
const POLL_INTERVAL_SECONDS = 30;
const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const usesEventDelivery = (config) => config.delivery === 'handler';

function blockedDirectory(statePath) { return path.join(path.dirname(statePath), 'blocked'); }

function blockedMarkerPath(statePath, eventId) {
  const key = createHash('sha256').update(eventId).digest('hex').slice(0, 32);
  return path.join(blockedDirectory(statePath), `${key}.json`);
}

function blockedMarkers(statePath) {
  const directory = blockedDirectory(statePath);
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => /^[a-f0-9]{32}\.json$/.test(name))
    .map((name) => readPrivateJson(path.join(directory, name), 'MONITOR_STATE_INVALID'));
}

function recordBlockedMarker(statePath, eventId, subscriptionId, at) {
  const file = blockedMarkerPath(statePath, eventId);
  if (existsSync(file)) {
    const saved = readPrivateJson(file, 'MONITOR_STATE_INVALID');
    if (saved.eventId !== eventId) throw new MonitorError('MONITOR_STATE_INVALID', 'A blocked Slack marker does not match its event.');
    return;
  }
  writePrivateJson(file, { eventId, subscriptionId, blockedAt: at });
}

export class MonitorError extends AutomationError {}

export function defaultMonitorPaths() {
  const home = os.userInfo().homedir;
  const appDir = path.join(home, 'Library', 'Application Support', 'Local Automation', 'slack');
  return {
    appDir,
    configPath: path.join(appDir, 'config.json'),
    credentialsPath: path.join(appDir, 'credentials.json'),
    statePath: path.join(appDir, 'state.json'),
    jobsPath: path.join(appDir, 'jobs.json'),
    lockPath: path.join(appDir, 'run.lock'),
    stdoutPath: path.join(appDir, 'monitor.out.log'),
    stderrPath: path.join(appDir, 'monitor.err.log'),
    plistPath: path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`),
  };
}

function requirePlainObject(value, code = 'INVALID_MONITOR_CONFIG') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new MonitorError(code, 'The Slack connector configuration is invalid.');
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
  if (keys.length === 1 && keys[0] === 'kind' && selector.kind === 'ims') {
    return { kind: 'ims' };
  }
  if (keys.length === 2 && keys[0] === 'conversationId' && keys[1] === 'kind' && selector.kind === 'conversation') {
    return { kind: 'conversation', conversationId: requireConversationId(selector.conversationId) };
  }
  if (keys.length === 3 && keys[0] === 'conversationId' && keys[1] === 'kind' && keys[2] === 'threadTs' && selector.kind === 'thread') {
    return {
      kind: 'thread',
      conversationId: requireConversationId(selector.conversationId),
      threadTs: requireSlackTs(selector.threadTs, 'INVALID_SLACK_SELECTOR'),
    };
  }
  throw new MonitorError('INVALID_MONITOR_CONFIG', 'Each Slack selector must be conversation, thread, or ims.');
}

export function validateMonitorConfig(input) {
  const config = requirePlainObject(input);
  const keys = Object.keys(config).sort();
  const expectedKeys = ['notificationTitle', 'pollIntervalSeconds', 'schemaVersion', 'subscriptions'];
  if (!expectedKeys.every((key) => keys.includes(key))
    || keys.some((key) => !expectedKeys.includes(key) && key !== 'delivery' && key !== 'handlerCommand')
    || config.schemaVersion !== CONFIG_VERSION || config.pollIntervalSeconds !== POLL_INTERVAL_SECONDS
    || !Array.isArray(config.subscriptions) || config.subscriptions.length < 1 || config.subscriptions.length > 10
    || (config.delivery !== undefined && config.delivery !== 'handler')
    || (config.delivery !== 'handler' && config.handlerCommand !== undefined)
    || (config.delivery === 'handler' && (!Array.isArray(config.handlerCommand)
      || config.handlerCommand.length !== 2
      || config.handlerCommand.some((part) => typeof part !== 'string' || !path.isAbsolute(part)
        || /[\u0000-\u001f\u007f]/.test(part))))) {
    throw new MonitorError('INVALID_MONITOR_CONFIG', 'The Slack connector configuration has an invalid shape.');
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
  if (usesEventDelivery(config) && (subscriptions.length !== 1 || subscriptions[0].selector.kind !== 'conversation')) {
    throw new MonitorError('INVALID_MONITOR_CONFIG', 'Slack event delivery requires one exact conversation selector.');
  }
  return {
    schemaVersion: CONFIG_VERSION,
    pollIntervalSeconds: POLL_INTERVAL_SECONDS,
    notificationTitle: requireSafeLabel(config.notificationTitle, 'notificationTitle', 100),
    subscriptions,
    ...(config.delivery === 'handler' ? { delivery: 'handler', handlerCommand: config.handlerCommand } : {}),
  };
}

export function requireDispatchJobChannel(config, conversationId) {
  const channel = requireConversationId(conversationId);
  if (!usesEventDelivery(config) || config.subscriptions[0]?.selector.kind !== 'conversation'
      || config.subscriptions[0].selector.conversationId !== channel) {
    throw new MonitorError('JOB_CHANNEL_NOT_CONFIGURED', 'A thread watch must use the configured Slack event conversation.');
  }
  return channel;
}

function configFingerprint(config) {
  return createHash('sha256').update(JSON.stringify(config), 'utf8').digest('hex');
}

function validTimestamp(value) {
  return typeof value === 'string' && !Number.isNaN(new Date(value).getTime());
}

function validateCursor(value, selector) {
  if (selector.kind === 'ims') {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 50) {
      throw new MonitorError('MONITOR_STATE_INVALID', 'A Slack cursor is invalid.');
    }
    for (const [conversationId, cursor] of Object.entries(value)) {
      requireConversationId(conversationId);
      requireSlackTs(cursor);
    }
    return value;
  }
  return requireSlackTs(value);
}

function validateState(input, config) {
  const state = requirePlainObject(input, 'MONITOR_STATE_INVALID');
  if (state.schemaVersion !== STATE_VERSION || state.configFingerprint !== configFingerprint(config)
    || typeof state.identitySha256 !== 'string' || !SHA256_RE.test(state.identitySha256)
    || !validTimestamp(state.seededAt) || !validTimestamp(state.lastSuccessfulPollAt)
    || !state.cursors || Array.isArray(state.cursors) || typeof state.cursors !== 'object'
    || !(state.lastErrorFingerprint === null
      || (typeof state.lastErrorFingerprint === 'string' && SHA256_RE.test(state.lastErrorFingerprint)))) {
    throw new MonitorError('MONITOR_STATE_INVALID', 'The Slack connector state is invalid or does not match its config.');
  }
  const expectedIds = config.subscriptions.map(({ subscriptionId }) => subscriptionId).sort();
  const actualIds = Object.keys(state.cursors).sort();
  if (expectedIds.length !== actualIds.length || expectedIds.some((id, index) => id !== actualIds[index])) {
    throw new MonitorError('MONITOR_STATE_MISMATCH', 'The connector state does not match its subscriptions.');
  }
  for (const subscription of config.subscriptions) {
    validateCursor(state.cursors[subscription.subscriptionId], subscription.selector);
  }
  validateEventQueue(state.queue, { source: 'slack' });
  return state;
}

function loadConfig(configPath) {
  return validateMonitorConfig(readPrivateJson(configPath, 'MONITOR_CONFIG_UNAVAILABLE', MAX_INPUT_BYTES));
}

export function validateCredentials(input) {
  const credentials = requirePlainObject(input, 'INVALID_SLACK_CREDENTIALS');
  const keys = Object.keys(credentials).sort();
  if (keys.length !== 2 || keys[0] !== 'schemaVersion' || keys[1] !== 'token' || credentials.schemaVersion !== CREDENTIALS_VERSION) {
    throw new MonitorError('INVALID_SLACK_CREDENTIALS', 'The Slack connector requires a user token in a private credentials file.');
  }
  return { schemaVersion: CREDENTIALS_VERSION, token: requireUserToken(credentials.token) };
}

function loadCredentials(credentialsPath) {
  return validateCredentials(readPrivateJson(credentialsPath, 'SLACK_CREDENTIALS_UNAVAILABLE', MAX_INPUT_BYTES));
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

export function configureCredentials({ credentials, credentialsPath, replace = false }) {
  const validated = validateCredentials(credentials);
  if (existsSync(credentialsPath) && !replace) {
    const current = loadCredentials(credentialsPath);
    if (current.token !== validated.token) {
      throw new MonitorError('SLACK_CREDENTIALS_EXIST', 'Different Slack credentials already exist; explicit replacement is required.');
    }
    return { status: 'CONFIGURED', code: 'SLACK_CREDENTIALS_CONFIGURED' };
  }
  writePrivateJson(credentialsPath, validated);
  return { status: 'CONFIGURED', code: 'SLACK_CREDENTIALS_CONFIGURED' };
}

function isoNow(now) {
  const value = now();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new MonitorError('MONITOR_CLOCK_INVALID', 'The connector clock is invalid.');
  return date.toISOString();
}

async function defaultPoll(token, identity, config, cursors) {
  if (usesEventDelivery(config)) {
    const subscription = config.subscriptions[0];
    const summary = await pollSlackDispatchMessages({
      token, conversationId: subscription.selector.conversationId,
      oldest: cursors === null ? '0.000000' : cursors[subscription.subscriptionId],
      seed: cursors === null,
    });
    return { results: [{
      sourceId: subscription.subscriptionId, newestCursor: summary.newestCursor,
      newIncomingCount: summary.messageTimestamps.length,
      messageTimestamps: summary.messageTimestamps,
      eventId: `slack:${subscription.subscriptionId}:${summary.newestCursor}`,
    }] };
  }
  return pollSlackSubscriptions({
    token,
    identity,
    subscriptions: config.subscriptions,
    cursors,
  });
}

function validatePollResults(output, config) {
  if (output === null || typeof output !== 'object' || !Array.isArray(output.results)) {
    throw new MonitorError('MONITOR_POLL_INVALID', 'The Slack poll returned an invalid result.');
  }
  const byId = new Map(output.results.map((result) => [result?.sourceId, result]));
  if (byId.size !== config.subscriptions.length) throw new MonitorError('MONITOR_POLL_INVALID', 'The poll returned incomplete results.');
  return config.subscriptions.map((subscription) => {
    const result = byId.get(subscription.subscriptionId);
    if (!result || !Number.isSafeInteger(result.newIncomingCount) || result.newIncomingCount < 0
      || typeof result.eventId !== 'string') {
      throw new MonitorError('MONITOR_POLL_INVALID', 'The poll returned invalid markers.');
    }
    validateCursor(result.newestCursor, subscription.selector);
    if (usesEventDelivery(config)
      && (!Array.isArray(result.messageTimestamps)
        || result.messageTimestamps.length !== result.newIncomingCount
        || result.messageTimestamps.some((ts) => { try { requireSlackTs(ts); return false; } catch { return true; } }))) {
      throw new MonitorError('MONITOR_POLL_INVALID', 'The Slack poll returned invalid message markers.');
    }
    return result;
  });
}

export async function seedMonitor({
  configPath,
  credentialsPath,
  statePath,
  inspect = inspectSlackAuth,
  poll,
  now = () => new Date().toISOString(),
}) {
  const config = loadConfig(configPath);
  const credentials = loadCredentials(credentialsPath);
  const identity = await inspect(credentials.token);
  const pollFn = poll || ((cursors) => defaultPoll(credentials.token, identity, config, cursors));
  const results = validatePollResults(await pollFn(null), config);
  const timestamp = isoNow(now);
  const state = {
    schemaVersion: STATE_VERSION,
    configFingerprint: configFingerprint(config),
    identitySha256: identity.identitySha256,
    seededAt: timestamp,
    lastSuccessfulPollAt: timestamp,
    cursors: Object.fromEntries(results.map((result) => [result.sourceId, result.newestCursor])),
    queue: [],
    lastErrorFingerprint: null,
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

function jobsFile(statePath, jobsPath) {
  return jobsPath ?? path.join(path.dirname(statePath), 'jobs.json');
}

function threadJobRaw(event, jobsPath, credentialsPath, userId) {
  const job = listThreadJobs(jobsPath).find((item) => item.jobId === event.payload.jobId);
  if (!job) return null;
  return {
    event: 'thread_job',
    id: event.eventId,
    jobId: job.jobId,
    channelId: job.conversationId,
    threadTs: job.threadTs,
    ts: event.payload.messageTs,
    jobsPath,
    credentialsPath,
    userId,
  };
}

function settleClosedJob(state, jobsPath, event, now) {
  const { jobId, ts } = parseThreadJobEventId(event.eventId);
  try { dropBacklogTimestamp(jobsPath, jobId, ts); } catch (error) {
    if (error?.code !== 'JOB_BUSY') throw error;
  }
  return { ...state, queue: markDeliveryAttempt(state.queue, [event.eventId], isoNow(now), true) };
}

async function deliverPending({
  config, state, statePath, jobsPath, credentialsPath, userId, notify, deliverEvent, now,
}) {
  const pending = pendingEvents(state.queue);
  if (pending.length === 0) return state;
  if (usesEventDelivery(config)) {
    const channelId = config.subscriptions[0].selector.conversationId;
    let next = state;
    for (const event of pending) {
      const jobEvent = Boolean(event.payload.jobId);
      const raw = jobEvent
        ? threadJobRaw(event, jobsPath, credentialsPath, userId)
        : {
          event: 'message', id: `slack:${channelId}:${event.payload.messageTs}`,
          channelId, ts: event.payload.messageTs,
        };
      if (jobEvent && !raw) {
        next = { ...next, queue: markDeliveryAttempt(next.queue, [event.eventId], isoNow(now), true) };
        writePrivateJson(statePath, next);
        continue;
      }
      try {
        const result = await deliverEvent(raw);
        if (result.status === 'BUSY' || result.status === 'ATTENTION') {
          throw new MonitorError(result.status === 'ATTENTION' ? 'PROJECT_DELIVERY_UNCERTAIN' : 'PROJECT_DELIVERY_BUSY',
            'The Slack delivery needs attention.');
        }
        if (result.status === 'WAITING') {
          break;
        }
        if (result.status === 'OBSOLETE') {
          next = settleClosedJob(next, jobsPath, event, now);
        } else if (result.status === 'blocked' || (result.status === 'DUPLICATE' && result.delivery === 'screened_out')) {
          recordBlockedMarker(statePath, raw.id, event.subscriptionId, isoNow(now));
          if (jobEvent) {
            const { jobId, ts } = parseThreadJobEventId(event.eventId);
            dropBacklogTimestamp(jobsPath, jobId, ts);
          }
          next = { ...next, queue: next.queue.filter(({ eventId }) => eventId !== event.eventId) };
        } else {
          next = { ...next, queue: markDeliveryAttempt(next.queue, [event.eventId], isoNow(now), true) };
        }
        writePrivateJson(statePath, next);
      } catch (error) {
        if (error?.code === 'JOB_BUSY') throw error;
        if (jobEvent && error?.code === 'JOB_NOT_OPEN') {
          next = settleClosedJob(next, jobsPath, event, now);
          writePrivateJson(statePath, next);
          continue;
        }
        next = { ...next, queue: markDeliveryAttempt(next.queue, [event.eventId], isoNow(now), false) };
        writePrivateJson(statePath, next);
        throw error;
      }
    }
    return next;
  }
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

export async function runMonitor({
  configPath,
  credentialsPath,
  statePath,
  lockPath,
  jobsPath,
  inspect = inspectSlackAuth,
  poll,
  pollJobs = pollThreadJobReplies,
  notify = defaultNotify,
  projectDelivery = acceptProjectDelivery,
  now = () => new Date().toISOString(),
}) {
  const release = acquireProcessLock(lockPath);
  if (release === null) return { status: 'BUSY', code: 'MONITOR_ALREADY_RUNNING' };
  const resolvedJobs = jobsFile(statePath, jobsPath);
  try {
    const config = loadConfig(configPath);
    const credentials = loadCredentials(credentialsPath);
    const identity = await inspect(credentials.token);
    let state = loadState(statePath, config);
    if (identity.identitySha256 !== state.identitySha256) {
      throw new MonitorError('SLACK_IDENTITY_CHANGED', 'The Slack account identity no longer matches the seeded connector.');
    }
    const deliver = (current) => deliverPending({
      config, state: current, statePath, jobsPath: resolvedJobs, credentialsPath,
      userId: identity.userId, notify,
      deliverEvent: (raw) => projectDelivery(raw, { config, statePath }), now,
    });
    state = await reconcileJobClaims({
      jobsPath: resolvedJobs, state, statePath,
    });
    const pollFn = poll || ((cursors) => defaultPoll(credentials.token, identity, config, cursors));
    state = await deliver(state);
    try {
      const results = validatePollResults(await pollFn(state.cursors), config);
      const timestamp = isoNow(now);
      const subscriptionCandidates = usesEventDelivery(config) ? results.flatMap((result) =>
        result.messageTimestamps.map((ts) => ({
          eventId: `slack:${result.sourceId}:${ts}`,
          source: 'slack', kind: 'messages.available',
          subscriptionId: result.sourceId, observedAt: timestamp, payload: { messageTs: ts },
        }))) : results.filter(({ newIncomingCount }) => newIncomingCount > 0).map((result) => ({
        eventId: result.eventId,
        source: 'slack',
        kind: 'messages.available',
        subscriptionId: result.sourceId,
        observedAt: timestamp,
        payload: { incomingCount: result.newIncomingCount },
      }));
      state = {
        ...state,
        lastSuccessfulPollAt: timestamp,
        cursors: Object.fromEntries(results.map((result) => [result.sourceId, result.newestCursor])),
        queue: enqueueEvents(state.queue, subscriptionCandidates),
        lastErrorFingerprint: null,
      };
      writePrivateJson(statePath, state);
      let jobCandidates = [];
      if (usesEventDelivery(config)) {
        try {
          jobCandidates = await collectJobCandidates({
            jobsPath: resolvedJobs, token: credentials.token, userId: identity.userId,
            pollJobs, queuedEventIds: new Set(state.queue.map(({ eventId }) => eventId)),
            observedAt: timestamp,
          });
          if (state.lastJobError) state = { ...state, lastJobError: null };
        } catch (error) {
          jobCandidates = [];
          state = { ...state, lastJobError: error?.code || 'JOB_POLL_FAILED' };
        }
      }
      if (jobCandidates.length > 0) {
        state = { ...state, queue: enqueueEvents(state.queue, jobCandidates) };
      }
      if (jobCandidates.length > 0 || Object.hasOwn(state, 'lastJobError')) writePrivateJson(statePath, state);
      state = await deliver(state);
      return {
        status: 'OK',
        code: 'MONITOR_POLL_OK',
        newIncomingCount: results.reduce((sum, result) => sum + result.newIncomingCount, 0),
        queuedEventCount: subscriptionCandidates.length + jobCandidates.length,
      };
    } catch (error) {
      const fingerprint = createHash('sha256').update(String(error?.code || error?.name || 'ERROR')).digest('hex');
      const firstOccurrence = state.lastErrorFingerprint !== fingerprint;
      if (firstOccurrence && !usesEventDelivery(config)) await notify(config.notificationTitle, 'Slack monitoring needs attention');
      writePrivateJson(statePath, { ...state, lastErrorFingerprint: fingerprint });
      error.monitorFirstOccurrence = firstOccurrence;
      throw error;
    }
  } finally {
    release();
  }
}

async function reconcileJobClaims({ jobsPath, state, statePath }) {
  if (!existsSync(jobsPath)) return state;
  let next = state;
  let changed = false;
  for (const job of listThreadJobs(jobsPath)) {
    if (job.status !== 'open' || job.threadId !== 'pending' || !job.startEventId) continue;
    const inspected = inspectProjectClaim(job.startEventId, { statePath });
    const queued = next.queue.find((event) => event.eventId === job.startEventId);
    if (inspected.status === 'MISSING') {
      releaseThreadClaim({ jobsPath, jobId: job.jobId, eventId: job.startEventId });
      if (queued?.status === 'delivered') {
        next = { ...next, queue: requeueDeliveredEvent(next.queue, job.startEventId) };
        changed = true;
      }
    } else if (inspected.status === 'DONE' && inspected.threadId) {
      rememberJobThread({ jobsPath, jobId: job.jobId, threadId: inspected.threadId });
    }
  }
  if (changed) writePrivateJson(statePath, next);
  return next;
}

async function collectJobCandidates({ jobsPath, token, userId, pollJobs, queuedEventIds, observedAt }) {
  if (!existsSync(jobsPath)) return [];
  const repliesByJobId = {};
  for (const job of listThreadJobs(jobsPath)) {
    if (job.status !== 'open' || Date.parse(job.expiresAt) <= Date.parse(observedAt)) continue;
    repliesByJobId[job.jobId] = await pollJobs({
      token, userId, conversationId: job.conversationId, threadTs: job.threadTs, oldest: job.cursor,
    });
  }
  const planned = recordJobPoll({ jobsPath, repliesByJobId, queuedEventIds, now: observedAt });
  return planned.events.map(({ eventId }) => {
    const { jobId, ts } = parseThreadJobEventId(eventId);
    return {
      eventId, source: 'slack', kind: 'messages.available',
      subscriptionId: jobId, observedAt, payload: { jobId, messageTs: ts },
    };
  });
}

function delay(milliseconds) { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }

export async function watchMonitor({ paths, run = runMonitor, sleep = delay, intervalMilliseconds = 30_000, maxIterations = Number.POSITIVE_INFINITY, reportError = (error) => {
  if (error?.monitorFirstOccurrence !== false) process.stderr.write(`${JSON.stringify({ status: 'BLOCKED', code: error?.code || 'MONITOR_FAILED' })}\n`);
} }) {
  if (intervalMilliseconds !== 30_000 || !(maxIterations === Number.POSITIVE_INFINITY || (Number.isSafeInteger(maxIterations) && maxIterations > 0))) {
    throw new MonitorError('INVALID_WATCH_LOOP', 'The connector watch-loop configuration is invalid.');
  }
  let lastReportedCode = null;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    try { await run(paths); lastReportedCode = null; } catch (error) {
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
  // The project handler starts Codex and needs Homebrew on PATH under launchd.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${escapeXml(nodePath)}</string><string>${escapeXml(scriptPath)}</string><string>slack</string><string>watch</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer><key>ProcessType</key><string>Background</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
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
  const blockedEventCount = blockedMarkers(paths.statePath).length;
  const failedEventCount = state.queue.filter(({ status }) => status === 'failed').length + blockedEventCount;
  const jobsPath = jobsFile(paths.statePath, paths.jobsPath);
  const jobs = existsSync(jobsPath) ? listThreadJobs(jobsPath) : [];
  const jobById = new Map(jobs.map((job) => [job.jobId, job]));
  const recentDeliveries = state.queue.filter(({ status }) => status === 'delivered').slice(-10).map((event) => {
    const subscription = config.subscriptions.find(({ subscriptionId }) => subscriptionId === event.subscriptionId);
    const job = jobById.get(event.subscriptionId);
    if (!subscription && !job) throw new MonitorError('MONITOR_STATE_MISMATCH', 'A Slack event does not match its subscription.');
    return {
      subscriptionId: event.subscriptionId,
      displayName: subscription?.displayName ?? job.displayName,
      incomingCount: event.payload.incomingCount ?? 1,
      deliveredAt: event.deliveredAt,
    };
  });
  const jobNeedsAttention = jobs.some((job) => job.status === 'open' && job.threadId === 'pending' && job.startEventId
    && inspectProjectClaim(job.startEventId, { statePath: paths.statePath }).status === 'ATTENTION');
  const jobPollFailed = typeof state.lastJobError === 'string' && state.lastJobError.length > 0;
  const healthy = heartbeatAgeSeconds <= 90 && queuedEventCount === 0 && failedEventCount === 0
    && state.lastErrorFingerprint === null && !jobNeedsAttention && !jobPollFailed;
  const revisionResult = spawnSync('/usr/bin/git', ['-C', REPOSITORY_ROOT, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const runtimeRevision = revisionResult.status === 0 && /^[a-f0-9]{40}$/.test(revisionResult.stdout.trim())
    ? revisionResult.stdout.trim()
    : null;
  return {
    status: healthy ? 'READY' : 'STALE', code: healthy ? 'MONITOR_READY' : 'MONITOR_STALE',
    label: LABEL, intervalSeconds: config.pollIntervalSeconds,
    delivery: config.delivery || 'notification',
    subscriptions: config.subscriptions.map(({ subscriptionId, displayName }) => ({ subscriptionId, displayName })),
    jobs: jobs.map(publicThreadJob),
    seededAt: state.seededAt, lastSuccessfulPollAt: state.lastSuccessfulPollAt, heartbeatAgeSeconds,
    healthy, queuedEventCount, failedEventCount, blockedEventCount, recentDeliveries,
    lastError: state.lastErrorFingerprint !== null, jobPollError: jobPollFailed ? state.lastJobError : null,
    runtimeVersion: RUNTIME_VERSION, runtimeRevision,
  };
}

export function installLaunchAgent(paths, options = {}) {
  const launchctl = options.runLaunchctl || runLaunchctl;
  const wait = options.pause || pause;
  loadCredentials(paths.credentialsPath);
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
      throw new MonitorError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not stop the previous Slack connector.');
    }
  }
  let bootstrap;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    bootstrap = launchctl(['bootstrap', domain, paths.plistPath]);
    if (bootstrap.status === 0) break;
    if (attempt < 19) wait(250);
  }
  if (bootstrap?.status !== 0 || launchctl(['print', service]).status !== 0) {
    throw new MonitorError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not retain the Slack connector.');
  }
  return safeStatus(paths);
}

function retryEvent(paths, eventId) {
  const config = loadConfig(paths.configPath);
  const state = loadState(paths.statePath, config);
  writePrivateJson(paths.statePath, { ...state, queue: retryFailedEvent(state.queue, eventId) });
  return { status: 'QUEUED', code: 'EVENT_RETRY_QUEUED', eventId };
}

export function acknowledgeEvent(paths, eventId) {
  const release = acquireProcessLock(paths.lockPath);
  if (release === null) throw new MonitorError('MONITOR_ALREADY_RUNNING', 'The Slack watcher is updating state.');
  try {
    const config = loadConfig(paths.configPath);
    const jobEvent = typeof eventId === 'string' && eventId.startsWith('slack-job:');
    let jobReply = null;
    if (jobEvent) {
      jobReply = parseThreadJobEventId(eventId);
      const job = listThreadJobs(jobsFile(paths.statePath, paths.jobsPath)).find((item) => item.jobId === jobReply.jobId);
      if (!usesEventDelivery(config) || !job) {
        throw new MonitorError('EVENT_NOT_BLOCKED', 'Use the exact blocked Slack event ID.');
      }
    } else {
      const match = /^slack:(C[A-Z0-9]{8,32}):((?:0|[1-9][0-9]{0,17})\.[0-9]{1,6})$/.exec(eventId ?? '');
      if (!usesEventDelivery(config) || !match || match[1] !== config.subscriptions[0].selector.conversationId) {
        throw new MonitorError('EVENT_NOT_BLOCKED', 'Use the exact blocked Slack event ID.');
      }
    }
    loadState(paths.statePath, config);
    const markerPath = blockedMarkerPath(paths.statePath, eventId);
    if (!existsSync(markerPath)) throw new MonitorError('EVENT_NOT_BLOCKED', 'No blocked Slack marker matches that event.');
    const result = inspectProjectDelivery(eventId, { statePath: paths.statePath });
    if (result?.status !== 'blocked') throw new MonitorError('EVENT_NOT_BLOCKED', 'The project screen did not block this event.');
    unlinkSync(markerPath);
    if (jobReply) dropBacklogTimestamp(jobsFile(paths.statePath, paths.jobsPath), jobReply.jobId, jobReply.ts);
    return { status: 'ACKNOWLEDGED', code: 'BLOCKED_EVENT_ACKNOWLEDGED', eventId };
  } finally {
    release();
  }
}

function readStdinJson() {
  const input = readFileSync(0);
  if (input.length > MAX_INPUT_BYTES) throw new MonitorError('INPUT_TOO_LARGE', 'The structured input is too large.');
  try { return JSON.parse(input.toString('utf8')); } catch { throw new MonitorError('INVALID_JSON', 'Expected one valid JSON object on stdin.'); }
}

function printJson(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }

async function doctor(paths, inspect = inspectSlackAuth) {
  if (existsSync(paths.configPath)) loadConfig(paths.configPath);
  const credentials = loadCredentials(paths.credentialsPath);
  await inspect(credentials.token);
  return { status: 'READY', code: 'MONITOR_DOCTOR_OK', tokenType: 'user' };
}

export async function main(argv = process.argv.slice(2)) {
  const paths = defaultMonitorPaths();
  const command = argv[0];
  if (command === 'configure') {
    const saved = configureMonitor({ config: readStdinJson(), configPath: paths.configPath, replace: argv.includes('--replace') });
    printJson({ status: 'CONFIGURED', code: 'MONITOR_CONFIGURED', subscriptionCount: saved.subscriptions.length });
    return;
  }
  if (command === 'configure-credentials') {
    printJson(configureCredentials({ credentials: readStdinJson(), credentialsPath: paths.credentialsPath, replace: argv.includes('--replace') }));
    return;
  }
  if (command === 'conversations') {
    const credentials = loadCredentials(paths.credentialsPath);
    printJson({ status: 'OK', code: 'SLACK_CONVERSATIONS_LISTED', conversations: await listSlackConversations(credentials.token) });
    return;
  }
  if (command === 'doctor') { printJson(await doctor(paths)); return; }
  if (command === 'seed') {
    const state = await seedMonitor({ ...paths });
    printJson({ status: 'SEEDED', code: 'MONITOR_SEEDED', seededAt: state.seededAt, subscriptionCount: Object.keys(state.cursors).length });
    return;
  }
  if (command === 'run') { const result = await runMonitor({ ...paths }); if (result.newIncomingCount > 0) printJson(result); return; }
  if (command === 'watch') { await watchMonitor({ paths }); return; }
  if (command === 'status') { printJson(safeStatus(paths)); return; }
  if (command === 'install') { printJson({ ...installLaunchAgent(paths), installed: true }); return; }
  if (command === 'test-notification') {
    const config = loadConfig(paths.configPath);
    await defaultNotify(config.notificationTitle, 'Slack monitoring is ready');
    printJson({ status: 'NOTIFIED', code: 'MONITOR_TEST_NOTIFICATION_SENT' });
    return;
  }
  if (command === 'retry') { printJson(retryEvent(paths, argv[1])); return; }
  if (command === 'project-work' && argv.length === 2) {
    printJson(await workProjectDelivery(argv[1], { statePath: paths.statePath })); return;
  }
  if (command === 'project-reconcile' && argv.length === 2) {
    printJson(await reconcileProjectDelivery(argv[1], { statePath: paths.statePath })); return;
  }
  if (command === 'blocked') { printJson({ status: 'OK', eventIds: blockedMarkers(paths.statePath).map(({ eventId }) => eventId) }); return; }
  if (command === 'acknowledge') { printJson(acknowledgeEvent(paths, argv[1])); return; }
  if (command === 'job') {
    const action = argv[1];
    const jobsPath = paths.jobsPath;
    if (action === 'status') {
      printJson({ status: 'OK', code: 'THREAD_JOBS', jobs: listThreadJobs(jobsPath).map(publicThreadJob) });
      return;
    }
    if (action === 'finish') {
      const job = finishThreadJob({ jobsPath, jobId: argv[2], now: new Date().toISOString() });
      printJson({ status: 'DONE', code: 'THREAD_JOB_FINISHED', job: publicThreadJob(job) });
      return;
    }
    if (action === 'add') {
      const input = readStdinJson();
      const config = loadConfig(paths.configPath);
      requireDispatchJobChannel(config, input.conversationId);
      const credentials = loadCredentials(paths.credentialsPath);
      const cursor = await latestThreadTs({
        token: credentials.token, conversationId: input.conversationId, threadTs: input.threadTs,
      });
      const job = addThreadJob({ jobsPath, input, cursor, now: new Date().toISOString() });
      printJson({ status: 'WATCHING', code: 'THREAD_JOB_ADDED', job: publicThreadJob(job) });
      return;
    }
    throw new MonitorError('UNKNOWN_MONITOR_COMMAND', 'Use slack job add, slack job finish JOB_ID, or slack job status.');
  }
  throw new MonitorError('UNKNOWN_MONITOR_COMMAND', 'Use configure, configure-credentials, conversations, doctor, seed, run, watch, status, install, test-notification, retry, blocked, acknowledge, or job.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    if (process.argv[2] === 'run' && error?.monitorFirstOccurrence === false) return;
    const known = error instanceof AutomationError || error instanceof SlackClientError;
    printJson({ status: 'BLOCKED', code: error?.code || 'MONITOR_FAILED', message: known ? error.message : 'The Slack connector failed safely.' });
    process.exitCode = 1;
  });
}
