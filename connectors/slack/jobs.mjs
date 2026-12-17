import { existsSync } from 'node:fs';
import path from 'node:path';

import { AutomationError } from '../../core/errors.mjs';
import { requireSubscriptionId } from '../../core/event-queue.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson } from '../../core/private-state.mjs';
import { compareSlackTs, requireConversationId, requireSlackTs } from './client.mjs';

const SCHEMA_VERSION = 1;
const MAX_JOBS = 10;
const MAX_RETAINED_JOBS = 20;
const MAX_BACKLOG = 100;
const MAX_GOAL_CHARS = 2000;
const MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const JOB_KEYS = [
  'backlog', 'claimAt', 'closedAt', 'closedReason', 'conversationId', 'cursor', 'displayName',
  'expiresAt', 'goal', 'jobId', 'startEventId', 'status', 'threadId', 'threadTs',
];

function invalid(message) {
  return new AutomationError('JOB_INVALID', message);
}

function requirePlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('A thread watch is invalid.');
  return value;
}

function requireLabel(value) {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0
    || value.length > 80 || /[\0\r\n]/.test(value)) {
    throw invalid('A thread watch needs a short display name.');
  }
  return value;
}

function requireGoal(value) {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0
    || value.length > MAX_GOAL_CHARS || /[\u0000-\u0008\u000B-\u001F\u007F]/.test(value)) {
    throw invalid('A thread watch needs a goal of at most 2000 characters.');
  }
  return value;
}

function requireTime(value, field) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw invalid(`${field} is invalid.`);
  return value;
}

function requireThreadId(value) {
  if (value === null || value === 'pending') return value;
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || /[\0\r\n\s]/.test(value)) {
    throw invalid('A thread watch has an invalid Codex thread id.');
  }
  return value;
}

export function threadJobEventId(jobId, ts) {
  return `slack-job:${requireSubscriptionId(jobId)}:${requireSlackTs(ts, 'JOB_INVALID')}`;
}

function requireJob(input) {
  const job = requirePlainObject(input);
  const keys = Object.keys(job).sort();
  if (keys.length !== JOB_KEYS.length || keys.some((key, index) => key !== JOB_KEYS[index])) {
    throw invalid('A thread watch has an unexpected field.');
  }
  const jobId = requireSubscriptionId(job.jobId);
  if (!['open', 'done'].includes(job.status)) throw invalid('A thread watch status is invalid.');
  if (!(job.closedReason === null || job.closedReason === 'finished' || job.closedReason === 'expired')) {
    throw invalid('A thread watch close reason is invalid.');
  }
  if (!Array.isArray(job.backlog) || job.backlog.length > MAX_BACKLOG
    || job.backlog.some((ts, index) => requireSlackTs(ts, 'JOB_INVALID') && job.backlog.indexOf(ts) !== index)) {
    throw invalid('A thread watch backlog is invalid.');
  }
  if (job.status === 'done' && job.closedAt === null) throw invalid('A closed thread watch needs a close time.');
  if (job.status === 'open' && (job.closedAt !== null || job.closedReason !== null)) {
    throw invalid('An open thread watch cannot have a close time.');
  }
  if (job.threadId === 'pending' && (job.startEventId === null || job.claimAt === null)) {
    throw invalid('A thread watch claim is incomplete.');
  }
  if (job.threadId !== 'pending' && (job.startEventId !== null || job.claimAt !== null)) {
    throw invalid('A thread watch claim is incomplete.');
  }
  return {
    jobId,
    displayName: requireLabel(job.displayName),
    conversationId: requireConversationId(job.conversationId),
    threadTs: requireSlackTs(job.threadTs, 'JOB_INVALID'),
    goal: requireGoal(job.goal),
    expiresAt: requireTime(job.expiresAt, 'expiresAt'),
    status: job.status,
    threadId: requireThreadId(job.threadId),
    startEventId: storedStartEventId(jobId, job.startEventId),
    claimAt: job.claimAt === null ? null : requireTime(job.claimAt, 'claimAt'),
    cursor: requireSlackTs(job.cursor, 'JOB_INVALID'),
    backlog: job.backlog.map((ts) => requireSlackTs(ts, 'JOB_INVALID')),
    closedAt: job.closedAt === null ? null : requireTime(job.closedAt, 'closedAt'),
    closedReason: job.closedReason,
  };
}

// startEventId stores the full event id. The split-and-rebuild above is fragile if the
// job id itself contains colons. Job ids cannot contain colons (subscription id charset),
// and the event id is `slack-job:${jobId}:${ts}`, so the timestamp is the last colon piece.
function storedStartEventId(jobId, eventId) {
  if (eventId === null) return null;
  const prefix = `slack-job:${jobId}:`;
  if (!eventId.startsWith(prefix)) throw invalid('A thread watch claim names a different watch.');
  requireSlackTs(eventId.slice(prefix.length), 'JOB_INVALID');
  return eventId;
}

function loadFile(jobsPath) {
  if (!existsSync(jobsPath)) return { schemaVersion: SCHEMA_VERSION, jobs: [] };
  const parsed = requirePlainObject(readPrivateJson(jobsPath, 'JOBS_UNAVAILABLE'));
  if (parsed.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.jobs) || parsed.jobs.length > MAX_RETAINED_JOBS) {
    throw invalid('The thread-watch file is invalid.');
  }
  const ids = new Set();
  const jobs = parsed.jobs.map((job) => {
    const validated = requireJob(job);
    if (ids.has(validated.jobId)) throw invalid('A thread watch id is duplicated.');
    ids.add(validated.jobId);
    return validated;
  });
  return { schemaVersion: SCHEMA_VERSION, jobs };
}

function saveFile(jobsPath, file) {
  // Retain recent closed watches for status while keeping the private file bounded.
  const open = file.jobs.filter((job) => job.status === 'open');
  const done = file.jobs.filter((job) => job.status === 'done')
    .sort((left, right) => Date.parse(right.closedAt) - Date.parse(left.closedAt))
    .slice(0, MAX_JOBS);
  const saved = { ...file, jobs: [...open, ...done] };
  writePrivateJson(jobsPath, saved);
  return saved;
}

function withJobs(jobsPath, update) {
  if (typeof jobsPath !== 'string' || !path.isAbsolute(jobsPath) || path.normalize(jobsPath) !== jobsPath) {
    throw invalid('The thread-watch file path is invalid.');
  }
  const release = acquireProcessLock(`${jobsPath}.lock`);
  if (release === null) return null;
  try {
    return update(loadFile(jobsPath));
  } finally {
    release();
  }
}

export function listThreadJobs(jobsPath) {
  if (!existsSync(jobsPath)) return [];
  return loadFile(jobsPath).jobs;
}

export function publicThreadJob(job) {
  return {
    jobId: job.jobId,
    displayName: job.displayName,
    status: job.status,
    expiresAt: job.expiresAt,
    waitingForThread: job.threadId === 'pending',
    closedReason: job.closedReason,
  };
}

function expireJobs(jobs, now) {
  const at = requireTime(now, 'now');
  let changed = false;
  const next = jobs.map((job) => {
    if (job.status !== 'open' || Date.parse(job.expiresAt) > Date.parse(at)) return job;
    changed = true;
    return {
      ...job, status: 'done', closedAt: at, closedReason: 'expired', backlog: [],
      threadId: job.threadId === 'pending' ? null : job.threadId, startEventId: null, claimAt: null,
    };
  });
  return { jobs: next, changed };
}

export function addThreadJob({ jobsPath, input, cursor, now }) {
  const request = requirePlainObject(input);
  const allowed = ['conversationId', 'displayName', 'expiresAt', 'goal', 'jobId', 'threadTs'];
  const keys = Object.keys(request).sort();
  if (keys.length !== allowed.length || keys.some((key, index) => key !== allowed[index])) {
    throw invalid('A thread watch request has an unexpected field.');
  }
  const at = requireTime(now, 'now');
  const expiresAt = requireTime(request.expiresAt, 'expiresAt');
  const lifetime = Date.parse(expiresAt) - Date.parse(at);
  if (lifetime <= 0 || lifetime > MAX_LIFETIME_MS) {
    throw invalid('A thread watch must expire within 30 days.');
  }
  const job = {
    jobId: requireSubscriptionId(request.jobId),
    displayName: requireLabel(request.displayName),
    conversationId: requireConversationId(request.conversationId),
    threadTs: requireSlackTs(request.threadTs, 'JOB_INVALID'),
    goal: requireGoal(request.goal),
    expiresAt,
    status: 'open',
    threadId: null,
    startEventId: null,
    claimAt: null,
    cursor: requireSlackTs(cursor, 'JOB_INVALID'),
    backlog: [],
    closedAt: null,
    closedReason: null,
  };
  const saved = withJobs(jobsPath, (file) => {
    if (file.jobs.filter((existing) => existing.status === 'open').length >= MAX_JOBS) {
      throw invalid('Too many open thread watches.');
    }
    if (file.jobs.some((existing) => existing.jobId === job.jobId)) {
      throw new AutomationError('JOB_EXISTS', 'A thread watch with that id already exists.');
    }
    if (file.jobs.some((existing) => existing.status === 'open'
      && existing.conversationId === job.conversationId && existing.threadTs === job.threadTs)) {
      throw new AutomationError('JOB_EXISTS', 'That Slack thread already has an open watch.');
    }
    saveFile(jobsPath, { ...file, jobs: [...file.jobs, job] });
    return job;
  });
  if (saved === null) throw new AutomationError('JOB_BUSY', 'The thread-watch file is busy.');
  return saved;
}

export function finishThreadJob({ jobsPath, jobId, now }) {
  const id = requireSubscriptionId(jobId);
  const at = requireTime(now, 'now');
  const saved = withJobs(jobsPath, (file) => {
    const current = file.jobs.find((job) => job.jobId === id);
    if (!current) throw new AutomationError('JOB_NOT_FOUND', 'No thread watch has that id.');
    if (current.status !== 'open') return current;
    const next = {
      ...current, status: 'done', closedAt: at, closedReason: 'finished', backlog: [],
      threadId: current.threadId === 'pending' ? null : current.threadId, startEventId: null, claimAt: null,
    };
    saveFile(jobsPath, { ...file, jobs: file.jobs.map((job) => (job.jobId === id ? next : job)) });
    return next;
  });
  if (saved === null) throw new AutomationError('JOB_BUSY', 'The thread-watch file is busy.');
  return saved;
}

export function rememberJobThread({ jobsPath, jobId, threadId }) {
  const id = requireSubscriptionId(jobId);
  const codexThreadId = requireThreadId(threadId);
  if (codexThreadId === null || codexThreadId === 'pending') throw invalid('A Codex thread id is required.');
  const saved = withJobs(jobsPath, (file) => {
    const current = file.jobs.find((job) => job.jobId === id);
    if (!current || current.status !== 'open') return current ?? null;
    if (current.threadId !== 'pending' && current.threadId !== codexThreadId) return current;
    const next = { ...current, threadId: codexThreadId, startEventId: null, claimAt: null };
    saveFile(jobsPath, { ...file, jobs: file.jobs.map((job) => (job.jobId === id ? next : job)) });
    return next;
  });
  if (saved === null) throw new AutomationError('JOB_BUSY', 'The thread-watch file is busy.');
  return saved;
}

function claimStart(jobsPath, job, eventId, now) {
  const saved = withJobs(jobsPath, (file) => {
    const current = file.jobs.find((item) => item.jobId === job.jobId);
    if (!current || current.status !== 'open' || Date.parse(current.expiresAt) <= Date.parse(now)) {
      return { status: 'OBSOLETE' };
    }
    if (typeof current.threadId === 'string' && current.threadId !== 'pending') {
      return { status: 'READY', action: 'send', threadId: current.threadId, goal: current.goal,
        displayName: current.displayName, expiresAt: current.expiresAt };
    }
    if (current.threadId === 'pending' && current.startEventId !== eventId) return { status: 'WAITING' };
    if (current.threadId === 'pending' && current.startEventId === eventId) {
      return { status: 'READY', action: 'start', threadId: null, goal: current.goal,
        displayName: current.displayName, expiresAt: current.expiresAt };
    }
    const next = { ...current, threadId: 'pending', startEventId: storedStartEventId(current.jobId, eventId), claimAt: now };
    saveFile(jobsPath, { ...file, jobs: file.jobs.map((item) => (item.jobId === current.jobId ? next : item)) });
    return { status: 'READY', action: 'start', threadId: null, goal: current.goal,
      displayName: current.displayName, expiresAt: current.expiresAt };
  });
  if (saved === null) throw new AutomationError('JOB_BUSY', 'The thread-watch file is busy.');
  return saved;
}

export function prepareThreadJob(raw, now = new Date().toISOString()) {
  const job = readJobForEvent(raw);
  if (!job) return { status: 'OBSOLETE' };
  return claimStart(raw.jobsPath, job, raw.id, requireTime(now, 'now'));
}

export function releaseThreadClaim({ jobsPath, jobId, eventId }) {
  const id = requireSubscriptionId(jobId);
  const saved = withJobs(jobsPath, (file) => {
    const current = file.jobs.find((job) => job.jobId === id);
    if (!current || current.threadId !== 'pending' || current.startEventId !== eventId) return current ?? null;
    const next = { ...current, threadId: null, startEventId: null, claimAt: null };
    saveFile(jobsPath, { ...file, jobs: file.jobs.map((job) => (job.jobId === id ? next : job)) });
    return next;
  });
  if (saved === null) throw new AutomationError('JOB_BUSY', 'The thread-watch file is busy.');
  return saved;
}

export function readJobForEvent(raw) {
  if (!raw || raw.event !== 'thread_job') throw invalid('A thread-watch event is invalid.');
  const jobsPath = raw.jobsPath;
  if (typeof jobsPath !== 'string' || !path.isAbsolute(jobsPath) || path.normalize(jobsPath) !== jobsPath) {
    throw invalid('The thread-watch file path is invalid.');
  }
  const jobId = requireSubscriptionId(raw.jobId);
  if (raw.id !== threadJobEventId(jobId, raw.ts)) throw invalid('A thread-watch event id does not match its reply.');
  const job = loadFile(jobsPath).jobs.find((item) => item.jobId === jobId);
  if (!job || job.conversationId !== requireConversationId(raw.channelId)
    || job.threadTs !== requireSlackTs(raw.threadTs, 'JOB_INVALID')) {
    return null;
  }
  return job;
}

// One reply starts the Codex chat. Further replies seen before that chat exists stay
// in the backlog so a second poll cannot start a second chat for the same watch.
export function parseThreadJobEventId(eventId) {
  const prefix = 'slack-job:';
  if (typeof eventId !== 'string' || !eventId.startsWith(prefix)) throw invalid('A thread-watch event id is invalid.');
  const rest = eventId.slice(prefix.length);
  const splitAt = rest.lastIndexOf(':');
  const jobId = requireSubscriptionId(rest.slice(0, splitAt));
  const ts = requireSlackTs(rest.slice(splitAt + 1), 'JOB_INVALID');
  if (eventId !== threadJobEventId(jobId, ts)) throw invalid('A thread-watch event id is invalid.');
  return { jobId, ts };
}

export function planThreadJob(job, queuedEventIds, newTimestamps, newestCursor) {
  const cursor = requireSlackTs(newestCursor, 'JOB_INVALID');
  if (compareSlackTs(cursor, job.cursor) < 0) throw invalid('A thread-watch cursor moved backwards.');
  const seen = new Set(job.backlog.filter((ts) => !queuedEventIds.has(threadJobEventId(job.jobId, ts))));
  for (const ts of newTimestamps) {
    const stamp = requireSlackTs(ts, 'JOB_INVALID');
    if (!queuedEventIds.has(threadJobEventId(job.jobId, stamp))) seen.add(stamp);
  }
  const backlog = [...seen].sort(compareSlackTs);
  if (backlog.length > MAX_BACKLOG) throw invalid('A thread watch has too many replies waiting.');
  const next = { ...job, cursor, backlog };
  const threadReady = typeof job.threadId === 'string' && job.threadId !== 'pending';
  if (threadReady) {
    return { job: next, events: backlog.map((ts) => threadJobEventId(job.jobId, ts)) };
  }
  // The reply that starts the chat stays in the backlog until it is queued, so a
  // crash before the queue write still retries it. A second reply waits.
  const queuedForJob = [...queuedEventIds].some((eventId) => eventId.startsWith(`slack-job:${job.jobId}:`));
  if (job.threadId === 'pending' || queuedForJob || backlog.length === 0) return { job: next, events: [] };
  return { job: next, events: [threadJobEventId(job.jobId, backlog[0])] };
}

export function dropBacklogTimestamp(jobsPath, jobId, ts) {
  const id = requireSubscriptionId(jobId);
  const target = requireSlackTs(ts, 'JOB_INVALID');
  const saved = withJobs(jobsPath, (file) => {
    const current = file.jobs.find((job) => job.jobId === id);
    if (!current || !current.backlog.includes(target)) return current ?? null;
    const next = { ...current, backlog: current.backlog.filter((item) => item !== target) };
    saveFile(jobsPath, { ...file, jobs: file.jobs.map((job) => (job.jobId === id ? next : job)) });
    return next;
  });
  if (saved === null) throw new AutomationError('JOB_BUSY', 'The thread-watch file is busy.');
  return saved;
}

export function recordJobPoll({ jobsPath, repliesByJobId, queuedEventIds, now }) {
  const saved = withJobs(jobsPath, (file) => {
    const expired = expireJobs(file.jobs, now);
    const events = [];
    const jobs = expired.jobs.map((job) => {
      if (job.status !== 'open') return job;
      const reply = repliesByJobId[job.jobId];
      if (!reply) return job;
      const planned = planThreadJob(job, queuedEventIds, reply.timestamps, reply.newestCursor);
      events.push(...planned.events.map((eventId) => ({ eventId, job })));
      const sameBacklog = planned.job.cursor === job.cursor
        && planned.job.backlog.length === job.backlog.length
        && planned.job.backlog.every((ts, index) => ts === job.backlog[index]);
      return sameBacklog ? job : planned.job;
    });
    const changed = expired.changed || jobs.some((job, index) => job !== expired.jobs[index]);
    if (changed) saveFile(jobsPath, { ...file, jobs });
    return { jobs, events };
  });
  if (saved === null) throw new AutomationError('JOB_BUSY', 'The thread-watch file is busy.');
  return saved;
}
