import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { AutomationError } from '../core/errors.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson } from '../core/private-state.mjs';
import { acceptChat, CHAT_RECEIPT_SCHEMA, chatKey, inspectChat, settleAbandonedChat } from '../agents/chat.mjs';
import { DEFAULT_TRIGGERS_DIR, matchFingerprint, renderTemplate, validateTriggers } from './config.mjs';
import { fetchReviewRequests, reviewRequestEvents } from './github.mjs';
import { handOffToDesktop, notify } from './desktop.mjs';

export const TRIGGERS_STATE_SCHEMA = 'local-automation-triggers-state/v1';
// Forget an event only after it has been absent from GitHub's answer this long, so a
// request still pending for months is never mistaken for a new one.
const FORGET_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const KEEP_FINISHED_RUNS_MS = 30 * 24 * 60 * 60 * 1000;
const APP_LABEL = { codex: 'Codex', claude: 'Claude' };
const MAX_START_ATTEMPTS = 3;
const RETRY_BASE_MS = 5 * 60 * 1000;
// A laptop waking from sleep fails a few checks while the network returns; only an
// outage that lasts this long is worth a notification.
const OUTAGE_ALERT_MS = 15 * 60 * 1000;

export function triggerPaths(dir = DEFAULT_TRIGGERS_DIR) {
  return {
    dir,
    config: path.join(dir, 'triggers.json'),
    state: path.join(dir, 'state.json'),
    lock: path.join(dir, 'tick.lock'),
    // What a local status viewer reads: the same shape as `triggers status`,
    // rewritten after every tick so a viewer needs no Node, no PATH and no access to state.json.
    status: path.join(dir, 'status.json'),
  };
}

export function loadTriggers(paths) {
  if (!existsSync(paths.config)) return null;
  return validateTriggers(readPrivateJson(paths.config, 'TRIGGERS_CONFIG_INVALID'));
}

const MAX_STATE_BYTES = 4 * 1024 * 1024;

function saveState(paths, state) {
  if (Buffer.byteLength(JSON.stringify(state, null, 2)) + 1 > MAX_STATE_BYTES) {
    throw new AutomationError('TRIGGERS_STATE_FULL', 'Trigger state is full. Review retained runs before continuing.');
  }
  writePrivateJson(paths.state, state);
}

export function setTriggers(paths, config) {
  validateTriggers(config);
  const release = acquireProcessLock(paths.lock);
  if (!release) throw new AutomationError('TRIGGERS_BUSY', 'A trigger check is running. Retry after it finishes.');
  try {
    // Persist a pause even if both edits happen between scheduled ticks.
    const state = loadState(paths);
    for (const [id, entry] of Object.entries(state.triggers)) {
      const next = config.triggers.find(item => item.id === id);
      if (!next?.enabled || entry.fingerprint !== matchFingerprint(next)) delete entry.fingerprint;
    }
    if (existsSync(paths.state)) saveState(paths, state);
    writePrivateJson(paths.config, config);
  } finally { release(); }
}

function loadState(paths) {
  if (!existsSync(paths.state)) return { schema: TRIGGERS_STATE_SCHEMA, triggers: {} };
  const state = readPrivateJson(paths.state, 'TRIGGERS_STATE_INVALID', MAX_STATE_BYTES);
  if (state?.schema !== TRIGGERS_STATE_SCHEMA || typeof state.triggers !== 'object') {
    throw new AutomationError('TRIGGERS_STATE_INVALID', 'The trigger state file is not recognized.');
  }
  return state;
}

export function chatRequest(trigger, event) {
  const workflow = `trigger-${trigger.id}`;
  const values = { url: event.url, repo: event.repo, number: event.number, requested: event.requested };
  return {
    schema: CHAT_RECEIPT_SCHEMA,
    key: chatKey(event.eventId, workflow),
    eventId: event.eventId,
    workflow,
    profile: 'project-agent',
    cwd: trigger.run.cwd,
    name: renderTemplate(trigger.run.name, values).slice(0, 120),
    text: renderTemplate(trigger.run.prompt, values),
    model: trigger.run.model,
    reasoningEffort: trigger.run.reasoning,
    timeoutMs: (trigger.run.timeout_minutes ?? 0) * 60_000,
    ...(trigger.run.app === 'claude' ? { app: 'claude' } : {}),
  };
}

function binding(trigger, viewer, event) {
  return createHash('sha256').update(JSON.stringify([
    viewer, matchFingerprint(trigger), chatRequest(trigger, event),
  ])).digest('hex');
}

function newRun(trigger, viewer, event, stamp) {
  return { key: chatRequest(trigger, event).key, app: trigger.run.app,
    repo: event.repo, number: event.number, url: event.url, requested: event.requested,
    requestedAt: event.requestedAt, cwd: trigger.run.cwd, phase: 'accepting', firstSeenAt: stamp,
    binding: binding(trigger, viewer, event) };
}

const defaultSources = { github: (match) => fetchReviewRequests(match) };

function describe(run) {
  return `${run.repo}#${run.number} in ${APP_LABEL[run.app]}`;
}

function viewerOf(pages) {
  return [...new Set(pages.map((page) => page.viewer.login.toLowerCase()))].sort().join(',');
}

// A pass only records what is already waiting on the first pass, after a filter
// change, or when a different GitHub account is signed in.
function isSeeding(entry, trigger, viewer) {
  return entry?.fingerprint !== matchFingerprint(trigger) || (entry?.viewer ?? viewer) !== viewer;
}

// A request made before the trigger started listening was already waiting, even when
// it first shows up later.
function predates(entry, event) {
  return Boolean(entry?.listeningSince) && Date.parse(event.requestedAt) < Date.parse(entry.listeningSince);
}

async function discover(trigger, entry, { sources, at, alert, summary }) {
  if (!trigger?.enabled) {
    delete entry.fingerprint;
    return null;
  }
  const stamp = at.toISOString();
  let events;
  let viewer;
  try {
    const pages = await sources[trigger.source](trigger.match);
    events = reviewRequestEvents(pages, trigger.match);
    viewer = viewerOf(pages);
  } catch (error) {
    const failure = entry.lastError ?? { since: stamp };
    entry.lastError = { ...failure, code: error?.code || 'TRIGGER_SOURCE_FAILED', at: stamp };
    if (!failure.alerted && at.getTime() - Date.parse(failure.since) >= OUTAGE_ALERT_MS) {
      entry.lastError.alerted = true;
      alert('Trigger cannot check GitHub', `${trigger.id}: ${entry.lastError.code}. New requests wait until this clears.`);
    }
    summary.errors += 1;
    return null;
  }
  if (entry.lastError?.alerted) alert('Trigger is checking GitHub again', `${trigger.id} recovered.`);
  delete entry.lastError;
  entry.lastCheckedAt = stamp;
  // What is already waiting at the start is the baseline, not news.
  const seeding = isSeeding(entry, trigger, viewer);
  for (const event of events) {
    const known = entry.seen[event.eventId];
    const old = !known && !seeding && predates(entry, event);
    entry.seen[event.eventId] = { firstSeenAt: known?.firstSeenAt ?? stamp, lastSeenAt: stamp,
      ...(known?.baseline || (seeding && !known) || old ? { baseline: true } : {}) };
    if (seeding || known || old || entry.runs[event.eventId]) continue;
    entry.runs[event.eventId] = newRun(trigger, viewer, event, stamp);
  }
  if (seeding) {
    entry.fingerprint = matchFingerprint(trigger);
    entry.listeningSince = stamp;
    for (const run of Object.values(entry.runs)) {
      if (!run.manual) delete run.binding;
    }
  }
  entry.viewer = viewer;
  return new Map(events.map(event => [event.eventId, event]));
}

function prune(entry, at) {
  const cutoff = at.getTime() - FORGET_AFTER_MS;
  for (const [eventId, seen] of Object.entries(entry.seen)) {
    if (Date.parse(seen.lastSeenAt) < cutoff && !['accepting', 'pending'].includes(entry.runs[eventId]?.phase)) {
      delete entry.seen[eventId];
    }
  }
  for (const [eventId, run] of Object.entries(entry.runs)) {
    if (['done', 'attention'].includes(run.phase) && !entry.seen[eventId]
        && Date.parse(run.finishedAt) < at.getTime() - KEEP_FINISHED_RUNS_MS) delete entry.runs[eventId];
  }
}

// One pass: find new events, start one chat per event, then follow started chats to
// their end. Every step is safe to repeat: an event is started under a key derived
// from its identity, and a started chat is never started again.
export async function tick({
  paths = triggerPaths(),
  now = () => new Date(),
  sources = defaultSources,
  accept = acceptChat,
  inspect = inspectChat,
  settle = settleAbandonedChat,
  handoff = handOffToDesktop,
  alert = notify,
} = {}) {
  const release = acquireProcessLock(paths.lock);
  if (!release) return { status: 'BUSY' };
  try {
    const config = loadTriggers(paths);
    const state = loadState(paths);
    const save = () => saveState(paths, state);
    const summary = { status: 'OK', started: 0, finished: 0, errors: 0 };
    const at = now();
    const stamp = at.toISOString();
    const finish = (run, phase, error) => {
      run.phase = phase;
      run.finishedAt = stamp;
      // Reclaim retry-only fields before checkpointing the terminal receipt.
      delete run.binding;
      delete run.url;
      delete run.requestedAt;
      delete run.lastAttemptAt;
      delete run.cwd;
      if (error) run.error = error; else delete run.error;
    };

    // Receipts outlive the source and the configuration that admitted them.
    let capacityError;
    const configured = new Map((config?.triggers ?? []).map(trigger => [trigger.id, trigger]));
    for (const id of new Set([...configured.keys(), ...Object.keys(state.triggers)])) {
      const trigger = configured.get(id);
      if (!Object.hasOwn(state.triggers, id)) state.triggers[id] = { seen: {}, runs: {} };
      let entry = state.triggers[id];
      let eligible = await discover(trigger, entry, { sources, at, alert, summary });
      if (eligible || !trigger) prune(entry, at);
      // Do not admit unsaved events. A full poll must still let older chats settle.
      try { save(); }
      catch (error) {
        if (error.code !== 'TRIGGERS_STATE_FULL') throw error;
        capacityError = error;
        eligible = null;
        const previous = loadState(paths).triggers[id];
        if (!previous) { delete state.triggers[id]; continue; }
        state.triggers[id] = entry = previous;
      }

      for (const [eventId, run] of Object.entries(entry.runs)) {
        if (!['accepting', 'pending'].includes(run.phase)) continue;
        // A worker may have started just before the previous tick crashed.
        let receipt;
        try { receipt = inspect(run.key); }
        catch (error) { run.error = error?.code || 'CHAT_STATUS_FAILED'; summary.errors += 1; continue; }
        if (receipt?.state === 'delivering') {
          // Still running, unless its worker died; then the outcome is unknown.
          try { receipt = settle(run.key) ?? receipt; }
          catch (error) { run.error = error?.code || 'CHAT_STATUS_FAILED'; summary.errors += 1; continue; }
          if (receipt.state === 'delivering') continue;
        }
        // Start, or restart a chat whose worker failed before reaching the agent.
        // Retries back off and stop, so a broken setup cannot loop every minute.
        if (!receipt || receipt.state === 'pending') {
          if (!eligible) continue;
          const event = eligible.get(eventId);
          if (!event || run.binding !== binding(trigger, entry.viewer, event)) {
            finish(run, 'attention', 'TRIGGER_REQUEST_CHANGED');
            save();
            continue;
          }
          const attempts = run.attempts ?? 0;
          // The last attempt also gets its full wait before it is judged.
          if (attempts > 0 && at.getTime() - Date.parse(run.lastAttemptAt) < RETRY_BASE_MS * 2 ** (attempts - 1)) continue;
          if (attempts >= MAX_START_ATTEMPTS) {
            finish(run, 'attention', receipt?.errorCode || run.error || 'CHAT_NOT_STARTED');
            save();
            alert('Trigger needs a look', `${id}, ${describe(run)}: ${run.error}`);
            continue;
          }
          run.attempts = attempts + 1;
          run.lastAttemptAt = stamp;
          save();
          try {
            accept(chatRequest(trigger, event));
            if (run.phase === 'accepting') {
              summary.started += 1;
              alert('Trigger started', `Started ${id}: ${describe(run)}`);
            }
            run.phase = 'pending';
            delete run.error;
          } catch (error) {
            run.error = error?.code || 'CHAT_ACCEPT_FAILED';
            summary.errors += 1;
          }
          save();
          continue;
        }
        if (receipt.state === 'done') {
          const cwd = run.cwd ?? trigger?.run.cwd;
          run.threadId = receipt.threadId;
          finish(run, 'done');
          save();
          if (run.app === 'claude') {
            const handed = handoff(receipt.threadId, cwd);
            run.handoff = handed.ok ? (handed.refocused ? 'opened, focus restored' : 'opened') : handed.code;
            save();
          }
          summary.finished += 1;
          alert('Trigger finished', `Ready: ${id}, ${describe(run)}`);
        } else {
          finish(run, 'attention', receipt.errorCode || receipt.state);
          save();
          alert('Trigger needs a look', `${id}, ${describe(run)}: ${run.error}`);
        }
      }
    }
    if (capacityError) {
      writePrivateJson(paths.status, status({ paths }));
      throw capacityError;
    }
    state.lastTickAt = stamp;
    save();
    writePrivateJson(paths.status, status({ paths }));
    return config ? summary : { status: 'NO_CONFIG' };
  } finally {
    release();
  }
}

// Starts a trigger on one pull request that matches it now, through the normal path,
// for trying a trigger out. It still runs at most once per review request.
export async function fire({ paths = triggerPaths(), triggerId, url, sources = defaultSources, ...tickOptions } = {}) {
  const release = acquireProcessLock(paths.lock);
  if (!release) return { status: 'BUSY' };
  try {
    const config = loadTriggers(paths);
    const trigger = config?.triggers.find((item) => item.id === triggerId);
    if (!trigger?.enabled) throw new AutomationError('TRIGGER_NOT_FOUND', 'No enabled trigger has that ID.');
    const pages = await sources[trigger.source](trigger.match);
    const event = reviewRequestEvents(pages, trigger.match)
      .find((item) => item.url === url);
    if (!event) throw new AutomationError('TRIGGER_NO_MATCH', 'That pull request does not match the trigger right now.');
    const state = loadState(paths);
    if (!Object.hasOwn(state.triggers, trigger.id)) state.triggers[trigger.id] = { seen: {}, runs: {} };
    const entry = state.triggers[trigger.id];
    const stamp = new Date().toISOString();
    entry.seen[event.eventId] ??= { firstSeenAt: stamp, lastSeenAt: stamp };
    entry.runs[event.eventId] ??= { ...newRun(trigger, viewerOf(pages), event, stamp), manual: true };
    saveState(paths, state);
  } finally {
    release();
  }
  const result = await tick({ paths, sources, ...tickOptions });
  // The run is saved; a scheduled pass that holds the lock right now will start it.
  return result.status === 'BUSY' ? { status: 'QUEUED' } : result;
}

// What would start right now, without starting anything or changing state.
export async function dryRun({ paths = triggerPaths(), sources = defaultSources } = {}) {
  const config = loadTriggers(paths);
  if (!config) return { status: 'NO_CONFIG' };
  const state = existsSync(paths.state) ? loadState(paths) : { triggers: {} };
  const report = [];
  for (const trigger of config.triggers) {
    const entry = state.triggers[trigger.id];
    const pages = await sources[trigger.source](trigger.match);
    const events = reviewRequestEvents(pages, trigger.match);
    const seeding = isSeeding(entry, trigger, viewerOf(pages));
    report.push({
      id: trigger.id, enabled: trigger.enabled, app: trigger.run.app, seeding,
      matches: events.map((event) => ({
        pr: `${event.repo}#${event.number}`, requested: event.requested, requestedAt: event.requestedAt,
        wouldStart: trigger.enabled && !seeding && !predates(entry, event)
          && !entry?.seen?.[event.eventId] && !entry?.runs?.[event.eventId],
      })),
    });
  }
  return { status: 'OK', triggers: report };
}

export const STATUS_SCHEMA = 'local-automation-triggers-status/v1';

export function status({ paths = triggerPaths() } = {}) {
  const config = loadTriggers(paths);
  const state = existsSync(paths.state) ? loadState(paths) : null;
  return {
    schema: STATUS_SCHEMA,
    configured: Boolean(config),
    lastTickAt: state?.lastTickAt ?? null,
    triggers: (config?.triggers ?? []).map((trigger) => {
      const entry = state?.triggers?.[trigger.id] ?? {};
      const runs = Object.values(entry.runs ?? {});
      return {
        id: trigger.id, enabled: trigger.enabled, app: trigger.run.app,
        source: trigger.source, match: trigger.match, prompt: trigger.run.prompt,
        listeningSince: entry.listeningSince ?? null, lastCheckedAt: entry.lastCheckedAt ?? null,
        lastError: entry.lastError ?? null, waitingNow: Object.values(entry.seen ?? {})
          .filter((seen) => seen.lastSeenAt === entry.lastCheckedAt).length,
        runs: runs.map((run) => ({ pr: `${run.repo}#${run.number}`, requested: run.requested,
          phase: run.phase, key: run.key, threadId: run.threadId ?? null, handoff: run.handoff ?? null,
          error: run.error ?? null, firstSeenAt: run.firstSeenAt, finishedAt: run.finishedAt ?? null })),
      };
    }),
  };
}
