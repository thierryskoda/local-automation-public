import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../../core/errors.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson } from '../../core/private-state.mjs';
import { chatKey, inspectChat, reconcileChat } from '../../agents/chat.mjs';
import { listThreadJobs, prepareThreadJob, releaseThreadClaim, rememberJobThread } from './jobs.mjs';
import { readProjectPost, readProjectReply } from './project-source.mjs';

const SCHEMA = 'slack-project-delivery/v1';
const EVENT_ID = /^(?:slack:C[A-Z0-9]{8,32}|slack-job:[a-zA-Z0-9/_-]{1,80}):(?:0|[1-9][0-9]{0,17})\.[0-9]{1,6}$/;
const CLI = fileURLToPath(new URL('../../bin/local-automation.mjs', import.meta.url));
const MAX_RESULT_BYTES = 128 * 1024;

function keyFor(eventId) { return createHash('sha256').update(eventId).digest('hex').slice(0, 32); }
function receiptFile(statePath, key) { return path.join(path.dirname(statePath), 'project-deliveries', `${key}.json`); }
function lockFile(statePath, key) { return path.join(path.dirname(statePath), 'project-deliveries', `${key}.lock`); }
function saved(file, receipt, patch) {
  const next = { ...receipt, ...patch, updatedAt: new Date().toISOString() };
  writePrivateJson(file, next);
  return next;
}

function safe(receipt) {
  return { status: receipt.state === 'done' ? receipt.result.status
    : receipt.state === 'uncertain' ? 'ATTENTION' : 'WAITING',
    eventId: receipt.eventId, receiptKey: receipt.key,
    ...(receipt.state === 'done' ? { delivery: receipt.result.delivery ?? null,
      threadId: receipt.result.threadId ?? null } : {}) };
}

function requireRaw(raw, config) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || !EVENT_ID.test(raw.id ?? '') || !['message', 'thread_job'].includes(raw.event)
      || !Array.isArray(config?.handlerCommand) || config.handlerCommand.length < 2) {
    throw new AutomationError('SLACK_PROJECT_EVENT_INVALID', 'The Slack project event is invalid.');
  }
  if (raw.event === 'message' && (raw.channelId !== config.subscriptions[0].selector.conversationId
      || raw.id !== `slack:${raw.channelId}:${raw.ts}`)) {
    throw new AutomationError('SLACK_PROJECT_EVENT_INVALID', 'The Slack post is outside the configured channel.');
  }
  if (raw.event === 'thread_job' && raw.channelId !== config.subscriptions[0].selector.conversationId) {
    throw new AutomationError('SLACK_PROJECT_EVENT_INVALID', 'The watched reply is outside the configured channel.');
  }
  return raw;
}

export function acceptProjectDelivery(rawInput, { config, statePath,
  spawnImpl = spawn } = {}) {
  const raw = requireRaw(rawInput, config);
  const key = keyFor(raw.id);
  const file = receiptFile(statePath, key);
  const release = acquireProcessLock(lockFile(statePath, key));
  if (!release) return { status: 'WAITING', eventId: raw.id, receiptKey: key };
  let receipt;
  try {
    receipt = existsSync(file) ? readPrivateJson(file, 'SLACK_PROJECT_RECEIPT_INVALID') : null;
    if (receipt && (receipt.schema !== SCHEMA || receipt.eventId !== raw.id
        || receipt.key !== key || JSON.stringify(receipt.raw) !== JSON.stringify(raw)
        || JSON.stringify(receipt.handlerCommand) !== JSON.stringify(config.handlerCommand))) {
      throw new AutomationError('SLACK_PROJECT_RECEIPT_MISMATCH', 'A Slack source receipt belongs to another event.');
    }
    if (receipt?.state === 'uncertain') {
      throw new AutomationError('SLACK_PROJECT_UNCERTAIN', 'Slack delivery may already have reached Codex.');
    }
    if (receipt?.state === 'done') return safe(receipt);
    receipt = saved(file, receipt || {
      schema: SCHEMA, eventId: raw.id, key, raw,
      handlerCommand: config.handlerCommand,
      createdAt: new Date().toISOString(),
    }, receipt?.state === 'delivering' ? {} : { state: 'pending' });
  } finally { release(); }
  const child = spawnImpl(process.execPath, [CLI, 'slack', 'project-work', key], {
    detached: true, stdio: 'ignore',
  });
  child.on?.('error', () => {});
  child.unref?.();
  return safe(receipt);
}

export async function workProjectDelivery(key, { statePath, runHandler = spawnSync,
  readMessage = readProjectPost, readJob = readProjectReply } = {}) {
  if (!/^[0-9a-f]{32}$/.test(key)) throw new AutomationError('SLACK_PROJECT_KEY_INVALID', 'The receipt key is invalid.');
  const file = receiptFile(statePath, key);
  const release = acquireProcessLock(lockFile(statePath, key));
  if (!release) return { status: 'WAITING' };
  try {
    let receipt = readPrivateJson(file, 'SLACK_PROJECT_RECEIPT_INVALID');
    if (receipt.schema !== SCHEMA || receipt.key !== key || keyFor(receipt.eventId) !== key
        || !['pending', 'preparing', 'delivering', 'done', 'uncertain'].includes(receipt.state)) {
      throw new AutomationError('SLACK_PROJECT_RECEIPT_INVALID', 'The Slack source receipt is invalid.');
    }
    if (receipt.state === 'delivering') {
      return safe(saved(file, receipt, { state: 'uncertain', workerPid: null,
        errorCode: 'SLACK_PROJECT_DELIVERY_UNCERTAIN' }));
    }
    // Source reads and watched-thread preparation have no Codex side effect.
    // A previous worker that stopped here can safely repeat this phase.
    if (receipt.state !== 'pending' && receipt.state !== 'preparing') return safe(receipt);
    const raw = receipt.raw;
    let invoked = false;
    receipt = saved(file, receipt, { state: 'preparing', workerPid: process.pid });
    try {
      if (raw.event === 'thread_job') {
        const plan = prepareThreadJob(raw);
        if (plan.status === 'WAITING') {
          receipt = saved(file, receipt, { state: 'pending', workerPid: null });
          return safe(receipt);
        }
        if (plan.status === 'OBSOLETE') {
          receipt = saved(file, receipt, { state: 'done', result: { status: 'OBSOLETE' } });
          return safe(receipt);
        }
      }
      const event = raw.event === 'thread_job' ? await readJob(raw) : await readMessage(raw);
      receipt = saved(file, receipt, { state: 'delivering', sourceEvent: event });
      invoked = true;
      const result = runHandler(receipt.handlerCommand[0], receipt.handlerCommand.slice(1), {
        input: JSON.stringify(event), encoding: 'utf8', timeout: 7 * 60 * 60_000,
        maxBuffer: MAX_RESULT_BYTES, stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (result.error || result.status !== 0) {
        throw new AutomationError('SLACK_PROJECT_HANDLER_FAILED', 'The project handler did not accept the event.');
      }
      let outcome;
      try { outcome = JSON.parse(result.stdout); }
      catch { throw new AutomationError('SLACK_PROJECT_HANDLER_INVALID', 'The project handler returned invalid JSON.'); }
      if (!outcome || outcome.eventId !== raw.id
          || !['ACCEPTED', 'DUPLICATE', 'blocked', 'OBSOLETE', 'WAITING'].includes(outcome.status)) {
        throw new AutomationError('SLACK_PROJECT_HANDLER_INVALID', 'The project handler returned an invalid result.');
      }
      if (raw.event === 'thread_job') {
        if (outcome.status === 'blocked') releaseThreadClaim({ jobsPath: raw.jobsPath,
          jobId: raw.jobId, eventId: raw.id });
        else if (outcome.threadId) rememberJobThread({ jobsPath: raw.jobsPath,
          jobId: raw.jobId, threadId: outcome.threadId });
      }
      if (outcome.status === 'WAITING') {
        receipt = saved(file, receipt, { state: 'pending', workerPid: null });
        return safe(receipt);
      }
      receipt = saved(file, receipt, { state: 'done', result: outcome, workerPid: null });
      return safe(receipt);
    } catch (error) {
      receipt = saved(file, receipt, { state: invoked ? 'uncertain' : 'pending',
        workerPid: null, errorCode: error?.code || 'SLACK_PROJECT_DELIVERY_FAILED' });
      throw error;
    }
  } finally { release(); }
}

export function inspectProjectDelivery(eventId, { statePath } = {}) {
  if (!EVENT_ID.test(eventId ?? '')) throw new AutomationError('SLACK_PROJECT_EVENT_INVALID', 'The event ID is invalid.');
  const file = receiptFile(statePath, keyFor(eventId));
  if (!existsSync(file)) return null;
  const receipt = readPrivateJson(file, 'SLACK_PROJECT_RECEIPT_INVALID');
  if (receipt.eventId !== eventId) throw new AutomationError('SLACK_PROJECT_RECEIPT_MISMATCH', 'The source receipt changed.');
  return safe(receipt);
}

export function inspectProjectClaim(eventId, { statePath } = {}) {
  const result = inspectProjectDelivery(eventId, { statePath });
  if (!result) return { status: 'MISSING' };
  if (result.status === 'ATTENTION') return { status: 'ATTENTION' };
  if (result.status === 'WAITING') return { status: 'SAVED' };
  return { status: 'DONE', threadId: result.threadId };
}

export async function reconcileProjectDelivery(eventId, { statePath,
  inspect = inspectChat, reconcile = reconcileChat,
  runHandler = spawnSync,
  remember = rememberJobThread, listJobs = listThreadJobs } = {}) {
  if (!EVENT_ID.test(eventId ?? '')) throw new AutomationError('SLACK_PROJECT_EVENT_INVALID', 'The event ID is invalid.');
  const key = keyFor(eventId);
  const file = receiptFile(statePath, key);
  const release = acquireProcessLock(lockFile(statePath, key));
  if (!release) throw new AutomationError('SLACK_PROJECT_BUSY', 'The source delivery is still running.');
  try {
    const receipt = readPrivateJson(file, 'SLACK_PROJECT_RECEIPT_INVALID');
    if (receipt.schema !== SCHEMA || receipt.eventId !== eventId || receipt.key !== key
        || receipt.raw?.id !== eventId
        || !['message', 'thread_job'].includes(receipt.raw?.event)) {
      throw new AutomationError('SLACK_PROJECT_RECEIPT_INVALID', 'The source receipt changed.');
    }
    if (receipt.state === 'done') return safe(receipt);
    if (receipt.state !== 'uncertain') return safe(receipt);
    const workflow = receipt.raw.event === 'thread_job' ? 'slack-watch' : 'sdk-alert';
    const chatReceiptKey = chatKey(eventId, workflow);
    let chat = inspect(chatReceiptKey);
    if (chat && ['uncertain', 'queued', 'delivering'].includes(chat.state)) {
      chat = await reconcile(chatReceiptKey);
    }
    if (!chat || chat.eventId !== eventId || chat.workflow !== workflow || chat.state !== 'done'
        || !/^[0-9a-f-]{36}$/.test(chat.threadId ?? '')) return safe(receipt);
    if (receipt.raw.event === 'thread_job') {
      // A completed chat is not proof that the project closed a completed watch.
      // Re-enter its idempotent handler before declaring the source delivered.
      const job = listJobs(receipt.raw.jobsPath).find((item) => item.jobId === receipt.raw.jobId);
      if (job?.status !== 'done' || job.closedReason !== 'finished') {
        if (job?.status !== 'open') return safe(receipt);
        const event = receipt.sourceEvent;
        if (!event || event.id !== eventId || event.kind !== 'thread_job') return safe(receipt);
        const result = runHandler(receipt.handlerCommand[0], receipt.handlerCommand.slice(1), {
          input: JSON.stringify(event), encoding: 'utf8', timeout: 7 * 60 * 60_000,
          maxBuffer: MAX_RESULT_BYTES, stdio: ['pipe', 'pipe', 'pipe'],
        });
        if (result.error || result.status !== 0) return safe(receipt);
        let outcome;
        try { outcome = JSON.parse(result.stdout); } catch { return safe(receipt); }
        if (outcome?.eventId !== eventId || outcome.status !== 'ACCEPTED'
            || outcome.threadId !== chat.threadId) return safe(receipt);
        remember({ jobsPath: receipt.raw.jobsPath,
          jobId: receipt.raw.jobId, threadId: chat.threadId });
      }
    }
    return safe(saved(file, receipt, { state: 'done', workerPid: null,
      result: { status: 'ACCEPTED', eventId, threadId: chat.threadId,
        delivery: chat.delivery }, errorCode: null }));
  } finally { release(); }
}
