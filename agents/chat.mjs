import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../core/errors.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson } from '../core/private-state.mjs';
import { AppServerClient, assertLockedDown, codexCapacityErrorInfo, createCodexAgent, finalAnswer, readSupervisorTrace } from './app-server.mjs';
import { resolveExclusive, withAdmissionLock, withExclusiveAdmission } from './chat-exclusive.mjs';
import { createClaudeAgent } from './claude-agent.mjs';
import { readSessionRun } from './session-records.mjs';

import { CHAT_RECEIPT_SCHEMA, KEY, THREAD_ID, assertExclusiveFresh, chatKey, digest,
  clientCaseSequence, receiptRule, resolveRequest } from './chat-policy.mjs';
import { continuationOptions, startOptions } from './chat-options.ts';

export { CHAT_RECEIPT_SCHEMA, chatKey };
export { isChatProfile } from './chat-options.ts';
export const DEFAULT_CHAT_STATE_DIR = path.join(process.env.HOME || '', 'Library',
  'Application Support', 'Local Automation', 'chats');

const MAX_RECEIPT_BYTES = 512 * 1024;
const MAX_REPLY_BYTES = 192 * 1024;
const MAX_RECONCILE_PAGES = 20;
const CLI = fileURLToPath(new URL('../bin/local-automation.mjs', import.meta.url));

// The rule names each validated request resolved to, read once so that a policy edit during
// a delivery cannot change the options or checks of a turn already admitted.
const RESOLVED = new WeakMap();

function requireRequest(input) {
  const { request, ...resolved } = resolveRequest(input, DEFAULT_CHAT_STATE_DIR);
  RESOLVED.set(request, resolved);
  return request;
}

// The request as the policy rules read it; receipts keep the project's own names.
function ruleView(request) {
  return { ...request, ...RESOLVED.get(request).rule };
}

function requireCasePredecessor(request, stateDir) {
  const { names } = RESOLVED.get(request);
  if (ruleView(request).workflow !== 'client-case-review' || clientCaseSequence(request, names) === 1) return;
  const previousSequence = clientCaseSequence(request, names) - 1;
  const previousEvent = `${request.eventId.split(':', 1)[0]}:${request.caseId}:turn:${previousSequence}`;
  const expectedKey = chatKey(previousEvent, request.workflow);
  const file = receiptFile(stateDir, expectedKey);
  const previous = existsSync(file) ? readPrivateJson(file, 'CHAT_RECEIPT_INVALID', MAX_RECEIPT_BYTES) : null;
  const previousRequest = previous?.request;
  if (request.predecessorKey !== expectedKey || previous?.schema !== CHAT_RECEIPT_SCHEMA
      || previous.key !== expectedKey || previous.state !== 'done' || !previousRequest
      || previousRequest.schema !== CHAT_RECEIPT_SCHEMA || previousRequest.key !== expectedKey
      || previous.workflow !== request.workflow || previous.profile !== request.profile
      || previous.requestSha256 !== digest(JSON.stringify(previousRequest))
      || previous.eventId !== previousEvent || previousRequest.eventId !== previousEvent
      || previous.threadId !== request.threadId
      || ['workflow', 'profile', 'cwd', 'caseId', 'model'].some((field) =>
        previousRequest[field] !== request[field])) {
    throw new AutomationError('CHAT_CASE_PREDECESSOR_INVALID', 'The client case needs its completed matching predecessor.');
  }
}

function receiptFile(stateDir, key) {
  return path.join(stateDir, 'receipts', `${key}.json`);
}

function assertMatchingReceipt(receipt, request, identity) {
  if (receipt && (receipt.schema !== CHAT_RECEIPT_SCHEMA || receipt.key !== request.key
      || receipt.requestSha256 !== identity)) {
    throw new AutomationError('CHAT_RECEIPT_MISMATCH', 'A chat receipt belongs to a different request.');
  }
}

function safeReceipt(receipt) {
  const codexErrorInfo = codexCapacityErrorInfo(receipt.codexErrorInfo);
  return {
    key: receipt.key, eventId: receipt.eventId, workflow: receipt.workflow,
    state: receipt.state, profile: receipt.profile, threadId: receipt.threadId ?? null,
    delivery: receipt.delivery ?? null, replySha256: receipt.replySha256 ?? null,
    updatedAt: receipt.updatedAt, errorCode: receipt.errorCode ?? null,
    ...(codexErrorInfo ? { codexErrorInfo } : {}),
    traceSha256: receipt.traceSha256 ?? null, traceItemCount: receipt.traceItemCount ?? null,
  };
}

function saveSupervisorTrace(stateDir, key, trace, threadId, reply, textSha256) {
  const prompts = (trace?.items || []).filter((item) => item?.type === 'userMessage')
    .flatMap((item) => item.content || [])
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text);
  if (trace?.threadId !== threadId || typeof trace.turnId !== 'string'
      || !Array.isArray(trace.items) || prompts.length !== 1 || digest(prompts[0]) !== textSha256
      || !trace.items.some((item) => item?.type === 'agentMessage'
        && item.phase === 'final_answer' && item.text === reply)) {
    throw new AutomationError('CHAT_TRACE_INVALID', 'The supervisor chat has no matching complete turn trace.');
  }
  const traceFile = path.join(stateDir, 'traces', `${key}.json`);
  writePrivateJson(traceFile, trace);
  return { traceSha256: digest(readFileSync(traceFile)), traceItemCount: trace.items.length };
}

function save(file, receipt, fields) {
  const next = { ...receipt, ...fields, updatedAt: new Date().toISOString() };
  writePrivateJson(file, next);
  return next;
}

function newReceipt(request, identity) {
  return {
    schema: CHAT_RECEIPT_SCHEMA, key: request.key, eventId: request.eventId,
    workflow: request.workflow, profile: request.profile,
    intent: request.threadId ? 'continue' : 'start', textSha256: digest(request.text),
    ...(ruleView(request).profile === request.profile ? {} : { ruleProfile: ruleView(request).profile }),
    ...(ruleView(request).workflow === request.workflow ? {} : { ruleWorkflow: ruleView(request).workflow }),
    ...(ruleView(request).workflow === 'client-case-review' || ruleView(request).profile === 'project-agent' ? { request } : {}),
    requestSha256: identity, createdAt: new Date().toISOString(), state: 'pending',
  };
}

export function inspectChat(key, { stateDir = DEFAULT_CHAT_STATE_DIR } = {}) {
  if (!KEY.test(key)) throw new AutomationError('CHAT_KEY_INVALID', 'The chat receipt key is invalid.');
  const file = receiptFile(stateDir, key);
  return existsSync(file) ? safeReceipt(readPrivateJson(file, 'CHAT_RECEIPT_INVALID', MAX_RECEIPT_BYTES)) : null;
}

export function listChats({ stateDir = DEFAULT_CHAT_STATE_DIR, limit = 20 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new AutomationError('CHAT_LIMIT_INVALID', 'The chat status limit must be 1 to 500.');
  }
  const directory = path.join(stateDir, 'receipts');
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => /^[0-9a-f]{32,64}\.json$/.test(name))
    .map((name) => safeReceipt(readPrivateJson(path.join(directory, name), 'CHAT_RECEIPT_INVALID', MAX_RECEIPT_BYTES)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}

// A delivering receipt whose worker died (reboot, logout, crash) would stay delivering
// forever, because only that worker or a later delivery attempt moves it on. Taking the
// worker's own lock proves it is gone; the outcome is then unknown, never replayed.
// Returns null while the worker still holds the lock.
export function settleAbandonedChat(key, { stateDir = DEFAULT_CHAT_STATE_DIR } = {}) {
  if (!KEY.test(key)) throw new AutomationError('CHAT_KEY_INVALID', 'The chat receipt key is invalid.');
  const release = acquireProcessLock(path.join(stateDir, 'locks', `${key}.lock`));
  if (!release) return null;
  try {
    const file = receiptFile(stateDir, key);
    if (!existsSync(file)) return null;
    let receipt = readPrivateJson(file, 'CHAT_RECEIPT_INVALID', MAX_RECEIPT_BYTES);
    if (receipt.state === 'delivering') {
      receipt = save(file, receipt, { state: 'uncertain', errorCode: 'CHAT_WORKER_LOST' });
    }
    return safeReceipt(receipt);
  } finally {
    release();
  }
}

// A pending receipt may already have a detached worker. Cancel under the same
// lock that worker uses before starting Codex, so a late worker becomes a no-op.
export function cancelPendingChat(input, { stateDir = DEFAULT_CHAT_STATE_DIR } = {}) {
  const request = requireRequest(input);
  const file = receiptFile(stateDir, request.key);
  const release = acquireProcessLock(path.join(stateDir, 'locks', `${request.key}.lock`));
  if (!release) throw new AutomationError('CHAT_DELIVERY_BUSY', 'This chat delivery is still running.');
  try {
    return withAdmissionLock(stateDir, () => {
      if (!existsSync(file)) return null;
      let receipt = readPrivateJson(file, 'CHAT_RECEIPT_INVALID', MAX_RECEIPT_BYTES);
      assertMatchingReceipt(receipt, request, digest(JSON.stringify(request)));
      if (receipt.state === 'pending') receipt = save(file, receipt, {
        state: 'superseded', errorCode: 'CHAT_SUPERSEDED_BEFORE_START',
      });
      return safeReceipt(receipt);
    });
  } finally {
    release();
  }
}

// A created thread is not a delivered prompt. Preserve its identity before a fresh start.
function retryUndispatched(receipt, file, evidence = {}) {
  const next = { ...receipt, state: 'pending', errorCode: 'CHAT_TURN_NOT_STARTED',
    undispatched: [...(receipt.undispatched ?? []), { threadId: receipt.threadId,
      errorCode: receipt.errorCode ?? null, recoveredAt: new Date().toISOString(), ...evidence }] };
  delete next.threadId;
  delete next.turnId;
  delete next.turnDispatchAttempted;
  return save(file, next, {});
}

// Legacy receipts have no dispatch marker; only the completed original journal can settle them.
function verifyUndispatchedRun(receipt, sessionRunId, sessionRoot) {
  const request = requireRequest(receipt.request);
  assertMatchingReceipt(receipt, request, digest(JSON.stringify(request)));
  if (digest(request.text) !== receipt.textSha256) {
    throw new AutomationError('CHAT_NOT_STARTED_UNVERIFIED', 'The saved prompt does not match its receipt.');
  }
  const run = readSessionRun(sessionRunId, sessionRoot ? { root: sessionRoot } : {});
  const { manifest } = run;
  const context = manifest.context;
  const session = manifest.sessions?.[0];
  const events = run.evidence.find(entry => entry.file === 'events.jsonl')?.text
    .trim().split('\n').map(line => JSON.parse(line));
  const snapshot = session?.trace && run.evidence.find(entry => entry.file === session.trace);
  const trace = snapshot && JSON.parse(snapshot.text);
  if (receipt.intent !== 'start' || receipt.turnId || receipt.turnDispatchAttempted === true
      || receipt.eventId !== request.eventId || receipt.workflow !== request.workflow
      || receipt.profile !== request.profile || request.threadId
      || run.active || !manifest.finishedAt || !manifest.archiveComplete
      || context?.operation !== 'chat-start' || context.receiptKey !== receipt.key
      || context.eventId !== receipt.eventId || context.workflow !== receipt.workflow
      || context.profile !== receipt.profile || context.cwd !== receipt.request.cwd
      || manifest.sessions.length !== 1 || session.id !== receipt.threadId || session.ephemeral
      || session.complete !== true || session.outcome !== 'not-started'
      || session.turnDispatchAttempted || session.requiresTurn || session.expectedTurnIds?.length
      || trace?.threadId !== receipt.threadId || !Array.isArray(trace.turns) || trace.turns.length
      || !events?.length || events.some((entry, index) => entry.sequence !== index + 1)
      || events.some(entry => entry.type === 'request' && entry.data?.method === 'turn/start')
      || !events.some(entry => entry.type === 'response' && entry.data?.method === 'thread/start'
        && entry.data.result?.threadId === receipt.threadId)) {
    throw new AutomationError('CHAT_NOT_STARTED_UNVERIFIED', 'The original launch does not prove that no turn was dispatched.');
  }
  return { sessionRunId, evidenceSha256: run.evidenceSha256 };
}

export async function deliverChat(input, {
  stateDir = DEFAULT_CHAT_STATE_DIR,
  agent = null,
  exclusive = null,
} = {}) {
  const request = requireRequest(input);
  agent ??= request.app === 'claude' ? createClaudeAgent()
    : createCodexAgent({ runContext: { eventId: request.eventId,
      workflow: request.workflow, profile: request.profile, receiptKey: request.key } });
  const file = receiptFile(stateDir, request.key);
  const identity = digest(JSON.stringify(request));
  const release = acquireProcessLock(path.join(stateDir, 'locks', `${request.key}.lock`));
  if (!release) throw new AutomationError('CHAT_DELIVERY_BUSY', 'This chat delivery is already running.');
  try {
    let receipt = existsSync(file) ? readPrivateJson(file, 'CHAT_RECEIPT_INVALID', MAX_RECEIPT_BYTES) : null;
    assertMatchingReceipt(receipt, request, identity);
    const policy = resolveExclusive(exclusive, receipt?.exclusive);
    assertExclusiveFresh(request, policy);
    if (receipt) {
      // A crash after invoking Codex cannot be distinguished from a completed turn.
      // Only a never-invoked pending request is safe to restart automatically.
      if (receipt.state === 'delivering') {
        return safeReceipt(save(file, receipt, { state: 'uncertain',
          errorCode: 'CHAT_DELIVERY_UNCERTAIN' }));
      }
      if (receipt.state !== 'pending') return safeReceipt(receipt);
    } else {
      requireCasePredecessor(request, stateDir);
      receipt = withExclusiveAdmission(stateDir, request.key, policy, request.workflow, RESOLVED.get(request).sameRule, (admitted, own) => {
        assertExclusiveFresh(request, admitted);
        assertMatchingReceipt(own, request, identity);
        return own ?? save(file, newReceipt(request, identity), admitted ? { exclusive: admitted } : {});
      });
    }

    let releaseThread = null;
    if (request.threadId) {
      releaseThread = acquireProcessLock(path.join(stateDir, 'thread-locks', `${request.threadId}.lock`));
      if (!releaseThread) throw new AutomationError('CHAT_THREAD_BUSY', 'Another event is using this chat.');
    }
    try {
      requireCasePredecessor(request, stateDir);
      let shouldStart = false;
      receipt = withExclusiveAdmission(stateDir, request.key, resolveExclusive(policy, receipt?.exclusive), request.workflow, RESOLVED.get(request).sameRule, (admitted, own) => {
        assertExclusiveFresh(request, admitted);
        assertMatchingReceipt(own, request, identity);
        if (own && own.state !== 'pending') return own;
        shouldStart = true;
        return save(file, own ?? receipt, { state: 'delivering', ...(admitted ? { exclusive: admitted } : {}),
          ...(request.threadId ? { threadId: request.threadId } : {}) });
      });
      if (!shouldStart) return safeReceipt(receipt);
      let delivered;
      let invoked = Boolean(request.threadId);
      try {
        if (request.threadId) {
          try {
            delivered = await agent.sendToThread({ threadId: request.threadId,
              cwd: request.cwd, text: request.text,
              onTurnStarted: (turnId) => { receipt = save(file, receipt, { turnId }); },
              ...continuationOptions(ruleView(request)) });
          } catch (error) {
            if (error?.code !== 'CODEX_THREAD_BUSY'
                || !['read-only-apps', 'offline-workspace-worktree', 'source-workspace-worktree'].includes(ruleView(request).profile)) throw error;
            // Desktop's queue drops sandbox overrides. A rejected turn can be
            // retried after Desktop releases the thread.
            receipt = save(file, receipt, { state: 'pending', errorCode: 'CHAT_THREAD_BUSY' });
            return safeReceipt(receipt);
          }
        } else {
          delivered = await agent.startThread({ cwd: request.cwd, name: request.name,
            text: request.text, ...startOptions(ruleView(request)),
            onInvoking: () => { invoked = true; },
            onCreated: (threadId) => {
              invoked = true;
              receipt = save(file, receipt, { threadId, turnDispatchAttempted: false });
            },
            onTurnInvoking: () => { receipt = save(file, receipt, { turnDispatchAttempted: true }); },
            onTurnStarted: (turnId) => { receipt = save(file, receipt, { turnId, turnDispatchAttempted: true }); } });
        }
      } catch (error) {
        // Initialization and policy checks precede thread/start. They are safe
        // to retry; once thread/start is requested, delivery is uncertain.
        receipt = save(file, receipt, { state: invoked ? 'uncertain' : 'pending',
          errorCode: error?.code || 'CHAT_DELIVERY_FAILED',
          codexErrorInfo: codexCapacityErrorInfo(error?.codexErrorInfo) });
        throw error;
      }
      if (ruleView(request).workflow === 'client-case-review'
          && (!THREAD_ID.test(delivered.threadId ?? '')
            || (request.threadId && delivered.threadId !== request.threadId))) {
        receipt = save(file, receipt, { state: 'uncertain', errorCode: 'CHAT_THREAD_MISMATCH' });
        throw new AutomationError('CHAT_THREAD_MISMATCH', 'The client case returned a different chat.');
      }
      if (typeof delivered.reply !== 'string' || Buffer.byteLength(delivered.reply) > MAX_REPLY_BYTES) {
        receipt = save(file, receipt, { state: 'uncertain', errorCode: 'CHAT_REPLY_INVALID' });
        throw new AutomationError('CHAT_REPLY_INVALID', 'The completed chat reply is missing or too large.');
      }
      let traceFields = {};
      if (ruleView(request).workflow === 'pr-review-supervisor') {
        try {
          traceFields = saveSupervisorTrace(stateDir, request.key, delivered.trace,
            delivered.threadId, delivered.reply, receipt.textSha256);
        } catch (error) {
          receipt = save(file, receipt, { state: 'uncertain', errorCode: 'CHAT_TRACE_INVALID' });
          throw error;
        }
      }
      receipt = save(file, receipt, { state: 'done', delivery: request.threadId ? 'sent' : 'started',
        threadId: delivered.threadId, replySha256: digest(delivered.reply),
        reply: delivered.reply, ...traceFields });
      return safeReceipt(receipt);
    } finally {
      releaseThread?.();
    }
  } finally {
    release();
  }
}

export function acceptChat(input, {
  stateDir = DEFAULT_CHAT_STATE_DIR,
  spawnImpl = spawn,
  beforeStart,
  exclusive = null,
} = {}) {
  if (beforeStart !== undefined && typeof beforeStart !== 'function') {
    throw new AutomationError('CHAT_START_HOOK_INVALID', 'Startup accounting must be a synchronous callback.');
  }
  const request = requireRequest(input);
  const file = receiptFile(stateDir, request.key);
  const identity = digest(JSON.stringify(request));
  const release = acquireProcessLock(path.join(stateDir, 'locks', `${request.key}.lock`));
  if (!release) {
    // A long worker owns this lock. The source poll can observe its matching
    // receipt and wait without starting another turn.
    const current = existsSync(file) ? readPrivateJson(file, 'CHAT_RECEIPT_INVALID', MAX_RECEIPT_BYTES) : null;
    assertMatchingReceipt(current, request, identity);
    const policy = resolveExclusive(exclusive, current?.exclusive);
    assertExclusiveFresh(request, policy);
    if (policy && !current?.exclusive) {
      throw new AutomationError('CHAT_EXCLUSIVE_BUSY', 'An earlier delivery must finish before coordination is adopted.');
    }
    return current ? safeReceipt(current) : safeReceipt(newReceipt(request, identity));
  }
  let receipt;
  try {
    receipt = existsSync(file) ? readPrivateJson(file, 'CHAT_RECEIPT_INVALID', MAX_RECEIPT_BYTES) : null;
    assertMatchingReceipt(receipt, request, identity);
    const policy = resolveExclusive(exclusive, receipt?.exclusive);
    assertExclusiveFresh(request, policy);
    if (receipt?.state !== 'pending' && receipt) return safeReceipt(receipt);
    requireCasePredecessor(request, stateDir);
    let shouldSpawn = false;
    receipt = withExclusiveAdmission(stateDir, request.key, policy, request.workflow, RESOLVED.get(request).sameRule, (admitted, own) => {
      assertExclusiveFresh(request, admitted);
      assertMatchingReceipt(own, request, identity);
      if (own && own.state !== 'pending') return own;
      // The task must save its startup budget under this lock before a worker can run.
      beforeStart?.();
      shouldSpawn = true;
      return save(file, own || newReceipt(request, identity), {
        request, ...(admitted ? { exclusive: admitted } : {}),
      });
    });
    if (!shouldSpawn) return safeReceipt(receipt);
  } finally {
    release();
  }
  // The worker owns the long turn. More than one accept may launch workers, but
  // their per-key process lock admits only one into Codex; no event is replayed.
  const child = spawnImpl(process.execPath, [CLI, 'chat', 'work', request.key], {
    cwd: request.cwd, detached: true, stdio: 'ignore',
  });
  child.on?.('error', () => {});
  child.unref?.();
  return safeReceipt(receipt);
}

export async function workChat(key, options = {}) {
  if (!KEY.test(key)) throw new AutomationError('CHAT_KEY_INVALID', 'The chat receipt key is invalid.');
  const stateDir = options.stateDir || DEFAULT_CHAT_STATE_DIR;
  const file = receiptFile(stateDir, key);
  const receipt = readPrivateJson(file, 'CHAT_RECEIPT_INVALID', MAX_RECEIPT_BYTES);
  if (receipt.schema !== CHAT_RECEIPT_SCHEMA || receipt.key !== key || !receipt.request) {
    throw new AutomationError('CHAT_RECEIPT_INVALID', 'The chat worker has no saved request.');
  }
  return deliverChat(receipt.request, options);
}

export async function reconcileChat(key, {
  stateDir = DEFAULT_CHAT_STATE_DIR,
  sessionRunId = null,
  sessionRoot,
  clientFactory = () => new AppServerClient(),
} = {}) {
  if (!KEY.test(key)) throw new AutomationError('CHAT_KEY_INVALID', 'The chat receipt key is invalid.');
  const file = receiptFile(stateDir, key);
  const release = acquireProcessLock(path.join(stateDir, 'locks', `${key}.lock`));
  if (!release) throw new AutomationError('CHAT_DELIVERY_BUSY', 'This chat delivery is still running.');
  try {
    if (!existsSync(file)) return null;
    let receipt = readPrivateJson(file, 'CHAT_RECEIPT_INVALID', MAX_RECEIPT_BYTES);
    if (receipt.schema !== CHAT_RECEIPT_SCHEMA || receipt.key !== key
        || !THREAD_ID.test(receipt.threadId ?? '') || !/^[0-9a-f]{64}$/.test(receipt.textSha256 ?? '')
        || !['start', 'continue'].includes(receipt.intent)) {
      throw new AutomationError('CHAT_RECEIPT_INVALID', 'The chat receipt cannot be reconciled safely.');
    }
    if (receipt.state === 'done') return safeReceipt(receipt);
    if (!['delivering', 'uncertain', 'queued'].includes(receipt.state)) return safeReceipt(receipt);
    if (receipt.request?.app === 'claude') {
      // Reconciliation reads Codex history; a Claude session has to be checked by hand.
      throw new AutomationError('CHAT_RECONCILE_UNSUPPORTED', 'Claude chats cannot be reconciled automatically; open the session to check it.');
    }
    if (receiptRule(receipt, DEFAULT_CHAT_STATE_DIR).profile === 'offline-pr-review' && receipt.errorCode === 'CODEX_LOCKDOWN_FAILED') {
      throw new AutomationError('CODEX_LOCKDOWN_FAILED', 'The offline turn exposed external tools.');
    }
    const client = clientFactory();
    try {
      await client.initialize();
      let cursor = null;
      const matches = [];
      let turnCount = 0;
      let complete = false;
      for (let page = 0; page < MAX_RECONCILE_PAGES; page += 1) {
        const result = await client.request('thread/turns/list', {
          threadId: receipt.threadId, limit: 50, cursor, itemsView: 'full', sortDirection: 'desc',
        });
        if (!Array.isArray(result?.data)) {
          throw new AutomationError('CHAT_RECONCILE_INVALID', 'Codex returned an invalid turn page.');
        }
        turnCount += result.data.length;
        for (const turn of result.data) {
          const prompts = (turn.items || []).filter((item) => item.type === 'userMessage')
            .flatMap((item) => item.content || [])
            .filter((part) => part.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text);
          if (prompts.some((text) => digest(text) === receipt.textSha256)
              && (!receipt.turnId || receipt.turnId === turn.id)) matches.push(turn);
        }
        if (result.nextCursor === null || result.nextCursor === undefined) {
          complete = true;
          break;
        }
        if (typeof result.nextCursor !== 'string' || result.nextCursor === cursor) {
          throw new AutomationError('CHAT_RECONCILE_INVALID', 'Codex turn pagination is invalid.');
        }
        cursor = result.nextCursor;
      }
      if (!complete) throw new AutomationError('CHAT_RECONCILE_INCOMPLETE', 'Codex turn history exceeds the reconciliation bound.');
      if (matches.length > 1) {
        throw new AutomationError('CHAT_RECONCILE_AMBIGUOUS', 'More than one matching Codex turn exists.');
      }
      const turn = matches[0];
      if (!turn) {
        if (turnCount === 0 && receipt.intent === 'start' && !receipt.turnId
            && (receipt.turnDispatchAttempted === false || sessionRunId)) {
          const evidence = sessionRunId ? verifyUndispatchedRun(receipt, sessionRunId, sessionRoot) : {};
          return safeReceipt(retryUndispatched(receipt, file, evidence));
        }
        if (sessionRunId) {
          throw new AutomationError('CHAT_NOT_STARTED_UNVERIFIED', 'The current thread is not a verified empty launch.');
        }
        return safeReceipt(receipt);
      }
      const hasFinalAnswer = (turn.items || []).some((item) =>
        item.type === 'agentMessage' && item.phase === 'final_answer' && typeof item.text === 'string');
      if (['failed', 'interrupted'].includes(turn.status) && typeof turn.id === 'string'
          && !hasFinalAnswer) {
        const codexErrorInfo = codexCapacityErrorInfo(turn.error?.codexErrorInfo)
          ?? (receipt.turnId === turn.id ? codexCapacityErrorInfo(receipt.codexErrorInfo) : null);
        receipt = save(file, receipt, { state: 'failed', failedTurnId: turn.id,
          errorCode: 'CODEX_TURN_FAILED', codexErrorInfo, reconciledAt: new Date().toISOString() });
        return safeReceipt(receipt);
      }
      if (turn.status !== 'completed') return safeReceipt(receipt);
      const reply = finalAnswer(turn);
      if (typeof reply !== 'string' || Buffer.byteLength(reply) > MAX_REPLY_BYTES) {
        throw new AutomationError('CHAT_REPLY_INVALID', 'The completed turn has no bounded final reply.');
      }
      const rule = receiptRule(receipt, DEFAULT_CHAT_STATE_DIR);
      const trace = rule.workflow === 'pr-review-supervisor'
        ? await readSupervisorTrace(client, receipt.threadId, turn.id) : null;
      if (rule.profile === 'offline-pr-review') await assertLockedDown(client, receipt.threadId);
      const traceFields = trace
        ? saveSupervisorTrace(stateDir, key, trace, receipt.threadId, reply, receipt.textSha256)
        : {};
      receipt = save(file, receipt, { state: 'done',
        delivery: receipt.intent === 'continue' ? 'sent' : 'started',
        reply, replySha256: digest(reply), ...traceFields,
        reconciledAt: new Date().toISOString(), errorCode: null, codexErrorInfo: null });
      return safeReceipt(receipt);
    } finally {
      client.close();
    }
  } finally {
    release();
  }
}
