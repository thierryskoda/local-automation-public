import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../core/errors.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson } from '../core/private-state.mjs';
import { AppServerClient, assertLockedDown, cloneGitDir, codexCapacityErrorInfo, createCodexAgent, finalAnswer, readSupervisorTrace, verifyProjectSourceDirectory } from './app-server.mjs';
import { resolveExclusive, withAdmissionLock, withExclusiveAdmission } from './chat-exclusive.mjs';
import { CLAUDE_EFFORTS, createClaudeAgent } from './claude-agent.mjs';
import { readSessionRun } from './session-records.mjs';

// A delivery receipt never certifies the research or authorizes a GitHub effect.
export const CHAT_RECEIPT_SCHEMA = 'local-automation-chat/v1';
export const DEFAULT_CHAT_STATE_DIR = path.join(process.env.HOME || '', 'Library',
  'Application Support', 'Local Automation', 'chats');

const KEY = /^[0-9a-f]{32,64}$/;
const THREAD_ID = /^[0-9a-f-]{36}$/;
const PROFILES = new Set(['read-only-apps', 'read-only-github', 'offline-pr-review',
  'offline-workspace-worktree', 'source-workspace-worktree', 'workspace-pr-fix', 'project-source-worktree', 'project-agent']);
export function isChatProfile(value) { return PROFILES.has(value); }
const OFFLINE_WORKTREES = path.join(DEFAULT_CHAT_STATE_DIR, 'worktrees');
const OFFLINE_WORKFLOWS = new Set(['pr-bot-fix', 'pr-check-fix']);
const FIX_CLONES = `${OFFLINE_WORKTREES}/cursor-fix`;
const GITHUB_READ_WORKFLOWS = new Set(['pr-self-review', 'pr-review-supervisor']);
const REQUEST_FIELDS = new Set(['schema', 'key', 'eventId', 'workflow', 'profile', 'cwd', 'name', 'text', 'threadId', 'model', 'reasoningEffort', 'caseId', 'predecessorKey', 'timeoutMs', 'app']);
const MAX_RECEIPT_BYTES = 512 * 1024;
const MAX_REPLY_BYTES = 192 * 1024;
const MAX_RECONCILE_PAGES = 20;
const CLI = fileURLToPath(new URL('../bin/local-automation.mjs', import.meta.url));

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function chatKey(eventId, workflow) {
  return digest(`${eventId}\n${workflow}`).slice(0, 32);
}

function requireRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new AutomationError('CHAT_REQUEST_INVALID', 'The project chat request is invalid.');
  }
  // Callers and startup hooks must not change the request after its identity is saved.
  request = { ...request };
  if (request.schema !== CHAT_RECEIPT_SCHEMA || !KEY.test(request.key)
      || Object.keys(request).some((field) => !REQUEST_FIELDS.has(field))
      || typeof request.eventId !== 'string' || !request.eventId || request.eventId.length > 300
      || /[\u0000-\u001f\u007f]/.test(request.eventId)
      || typeof request.workflow !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(request.workflow)
      || request.key !== chatKey(request.eventId, request.workflow)
      || !isChatProfile(request.profile) || typeof request.cwd !== 'string'
      || !path.isAbsolute(request.cwd) || /[\u0000-\u001f\u007f]/.test(request.cwd)
      || typeof request.name !== 'string' || /[\u0000-\u001f\u007f]/.test(request.name)
      || !request.name || request.name.length > 120 || typeof request.text !== 'string'
      || !request.text || Buffer.byteLength(request.text) > 64 * 1024
      || (request.threadId !== undefined && !THREAD_ID.test(request.threadId))
      || (request.model !== undefined && (typeof request.model !== 'string'
        || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(request.model)))) {
    throw new AutomationError('CHAT_REQUEST_INVALID', 'The project chat request is invalid.');
  }
  // Claude runs only fresh project-agent tasks: the other profiles are Codex sandbox policies.
  if (request.app !== undefined && !(request.app === 'codex'
      || (request.app === 'claude' && request.profile === 'project-agent'
        && (request.reasoningEffort === undefined || CLAUDE_EFFORTS.has(request.reasoningEffort))))) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Claude chats require a fresh project agent with a Claude effort level.');
  }
  if (request.reasoningEffort !== undefined && (request.profile !== 'project-agent'
      || !['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(request.reasoningEffort))) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Reasoning effort requires a supported project agent setting.');
  }
  if (request.model !== undefined
      && !(request.profile === 'project-agent'
        || (request.profile === 'project-source-worktree' && request.workflow === 'client-page-update')
        || (request.profile === 'read-only-apps'
          && ['client-page-check', 'client-comment-review', 'client-case-review', 'client-case-check'].includes(request.workflow)))) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'An explicit chat model requires a supported capability profile.');
  }
  if (request.profile === 'read-only-github' && !GITHUB_READ_WORKFLOWS.has(request.workflow)) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'The GitHub read profile is reserved for PR research and review.');
  }
  if (request.profile === 'offline-pr-review' && request.workflow !== 'pr-review-supervisor') {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Offline PR review is reserved for the supervisor.');
  }
  if (request.profile === 'project-agent') {
    let canonical;
    try { canonical = statSync(request.cwd).isDirectory() && realpathSync(request.cwd); } catch { canonical = null; }
    if (canonical !== request.cwd
        || ['threadId', 'caseId', 'predecessorKey'].some((field) => request[field] !== undefined)
        || (request.timeoutMs !== undefined && (!Number.isSafeInteger(request.timeoutMs)
          || request.timeoutMs < 0 || request.timeoutMs > 2_147_483_647))) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Project agents require a fresh task in an existing canonical project directory; timeoutMs is zero for no deadline or a positive Node timer duration.');
    }
  }
  if (request.workflow === 'client-case-review') {
    const sequence = clientCaseSequence(request);
    let canonical;
    try { canonical = realpathSync(request.cwd); } catch { canonical = null; }
    if (request.profile !== 'read-only-apps' || request.model !== 'gpt-6-sol'
        || canonical !== request.cwd || !Number.isSafeInteger(request.timeoutMs)
        || request.timeoutMs < 1 || request.timeoutMs > 15 * 60_000
        || (sequence === 1 ? request.threadId !== undefined || request.predecessorKey !== undefined
          : !request.threadId || !KEY.test(request.predecessorKey ?? ''))) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Client case turns require the bound read-only case policy.');
    }
  } else if (request.workflow === 'client-case-check') {
    if (request.profile !== 'read-only-apps' || request.model !== 'gpt-6-sol'
        || !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 15 * 60_000
        || ['caseId', 'predecessorKey', 'threadId'].some((field) => request[field] !== undefined)) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Client case checks require one fresh bounded read-only turn.');
    }
  } else if (['client-page-update', 'client-page-check'].includes(request.workflow)
      && request.timeoutMs !== undefined) {
    const writer = request.workflow === 'client-page-update';
    if (request.profile !== (writer ? 'project-source-worktree' : 'read-only-apps')
        || request.model !== 'gpt-6-sol' || !Number.isSafeInteger(request.timeoutMs)
        || request.timeoutMs < 1 || request.timeoutMs > (writer ? 45 : 15) * 60_000
        || ['caseId', 'predecessorKey', 'threadId'].some((field) => request[field] !== undefined)) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Bounded client page work requires its named fresh capability.');
    }
  } else if (request.profile !== 'project-agent'
      && ['caseId', 'predecessorKey', 'timeoutMs'].some((field) => request[field] !== undefined)) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Case continuation fields are reserved for client case review.');
  }
  if (request.threadId && ['read-only-apps', 'read-only-github', 'offline-pr-review'].includes(request.profile)
      && !['slack-watch', 'client-case-review'].includes(request.workflow)) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Read-only research cannot be continued automatically.');
  }
  if (['offline-workspace-worktree', 'source-workspace-worktree'].includes(request.profile)) {
    let resolved;
    let relative;
    try {
      resolved = realpathSync(request.cwd);
      relative = path.relative(realpathSync(OFFLINE_WORKTREES), resolved);
    } catch { resolved = null; }
    if (!OFFLINE_WORKFLOWS.has(request.workflow)
        || (request.profile === 'source-workspace-worktree' && request.workflow !== 'pr-check-fix')
        || (request.profile === 'offline-workspace-worktree' && request.workflow !== 'pr-bot-fix')
        || (request.threadId && request.workflow !== 'pr-bot-fix')
        || !resolved || resolved !== request.cwd
        || !relative || relative === '..' || relative.startsWith(`..${path.sep}`)
        || path.isAbsolute(relative)
        || !existsSync(path.join(resolved, '.git'))) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'The offline writer requires one verified workspace worktree.');
    }
  }
  if (request.profile === 'project-source-worktree') {
    const expected = path.join(DEFAULT_CHAT_STATE_DIR, 'workspaces', request.key, 'source');
    if (request.workflow !== 'client-page-update' || request.threadId || request.cwd !== expected) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Project source edits require a fresh client-page update in its event workspace.');
    }
    verifyProjectSourceDirectory(request.cwd);
  }
  // The PR fix writer pushes, so it is reserved for one workflow, starts fresh in one
  // project-made clone (`cursor-fix/pr-<n>-<review>` beside its `<clone>.git`), and is never
  // continued.
  if (request.profile === 'workspace-pr-fix') {
    let resolved;
    try {
      resolved = realpathSync(request.cwd);
      cloneGitDir(resolved);
    } catch { resolved = null; }
    if (request.workflow !== 'pr-review-fix' || request.threadId || !resolved || resolved !== request.cwd
        || path.dirname(resolved) !== FIX_CLONES || !/^pr-[1-9][0-9]*-[1-9][0-9]*$/.test(path.basename(resolved))) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'The PR fix writer needs its own workflow and one project-made clone.');
    }
  }
  return request;
}

function assertExclusiveFresh(request, policy) {
  if (policy && request.threadId) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Coordinated chats must start a fresh task.');
  }
}

// A deterministic event key and completed predecessor keep one case from selecting an
// unrelated chat or branching its conversation into overlapping successor turns.
function clientCaseSequence(request) {
  const match = /^client-case:([0-9a-f]{64}):turn:([1-9][0-9]*)$/.exec(request.eventId);
  const sequence = Number(match?.[2]);
  if (!match || request.caseId !== match[1] || !Number.isSafeInteger(sequence)) {
    throw new AutomationError('CHAT_REQUEST_INVALID', 'The client case event identity is invalid.');
  }
  return sequence;
}

function requireCasePredecessor(request, stateDir) {
  if (request.workflow !== 'client-case-review' || clientCaseSequence(request) === 1) return;
  const previousSequence = clientCaseSequence(request) - 1;
  const previousEvent = `client-case:${request.caseId}:turn:${previousSequence}`;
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
    ...(request.workflow === 'client-case-review' || request.profile === 'project-agent' ? { request } : {}),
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
      receipt = withExclusiveAdmission(stateDir, request.key, policy, request.workflow, (admitted, own) => {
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
      receipt = withExclusiveAdmission(stateDir, request.key, resolveExclusive(policy, receipt?.exclusive), request.workflow, (admitted, own) => {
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
              ...(request.workflow === 'client-case-review'
                ? { model: request.model, timeoutMs: request.timeoutMs } : {}),
              readOnlyTask: ['read-only-apps', 'read-only-github', 'offline-pr-review'].includes(request.profile),
              githubOnlyRead: request.profile === 'read-only-github', networkAccess: false,
              offlineReadOnly: request.profile === 'offline-pr-review',
              offlineWorktree: ['offline-workspace-worktree', 'source-workspace-worktree'].includes(request.profile),
              appReadWorktree: request.profile === 'source-workspace-worktree',
              offlineBotRuns: request.profile === 'offline-workspace-worktree' && request.workflow === 'pr-bot-fix' });
          } catch (error) {
            if (error?.code !== 'CODEX_THREAD_BUSY'
                || !['read-only-apps', 'offline-workspace-worktree', 'source-workspace-worktree'].includes(request.profile)) throw error;
            // Desktop's queue drops sandbox overrides. A rejected turn can be
            // retried after Desktop releases the thread.
            receipt = save(file, receipt, { state: 'pending', errorCode: 'CHAT_THREAD_BUSY' });
            return safeReceipt(receipt);
          }
        } else {
          delivered = await agent.startThread({ cwd: request.cwd, name: request.name,
            ...(request.model === undefined ? {} : { model: request.model }),
            ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
            ...(request.timeoutMs !== undefined
              && (request.profile === 'project-agent'
                || ['client-case-review', 'client-case-check', 'client-page-update', 'client-page-check'].includes(request.workflow))
              ? { timeoutMs: request.timeoutMs } : {}),
            text: request.text, readOnlyTask: ['read-only-apps', 'read-only-github', 'offline-pr-review'].includes(request.profile),
            ...(request.profile === 'project-agent' ? { peerChatReads: true } : {}),
            githubOnlyRead: request.profile === 'read-only-github',
            offlineReadOnly: request.profile === 'offline-pr-review',
            auditTrace: request.workflow === 'pr-review-supervisor',
            networkAccess: false,
            offlineWorktree: ['offline-workspace-worktree', 'source-workspace-worktree'].includes(request.profile),
            appReadWorktree: request.profile === 'source-workspace-worktree',
            offlineBotRuns: request.profile === 'offline-workspace-worktree' && request.workflow === 'pr-bot-fix',
            fixWriter: request.profile === 'workspace-pr-fix',
            projectSourceWorktree: request.profile === 'project-source-worktree',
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
      if (request.workflow === 'client-case-review'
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
      if (request.workflow === 'pr-review-supervisor') {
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
    receipt = withExclusiveAdmission(stateDir, request.key, policy, request.workflow, (admitted, own) => {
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
    if (receipt.profile === 'offline-pr-review' && receipt.errorCode === 'CODEX_LOCKDOWN_FAILED') {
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
      const trace = receipt.workflow === 'pr-review-supervisor'
        ? await readSupervisorTrace(client, receipt.threadId, turn.id) : null;
      if (receipt.profile === 'offline-pr-review') await assertLockedDown(client, receipt.threadId);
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
