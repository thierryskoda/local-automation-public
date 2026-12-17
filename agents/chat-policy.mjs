import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { AutomationError } from '../core/errors.mjs';
import { cloneGitDir, verifyProjectSourceDirectory } from './app-server.mjs';
import { CLAUDE_EFFORTS } from './claude-agent.mjs';
import { isChatProfile } from './chat-options.ts';

// A delivery receipt never certifies the research or authorizes a GitHub effect.
export const CHAT_RECEIPT_SCHEMA = 'local-automation-chat/v1';
export const KEY = /^[0-9a-f]{32,64}$/;
export const THREAD_ID = /^[0-9a-f-]{36}$/;
const OFFLINE_WORKFLOWS = new Set(['pr-bot-fix', 'pr-check-fix']);
const GITHUB_READ_WORKFLOWS = new Set(['pr-self-review', 'pr-review-supervisor']);
const REQUEST_FIELDS = new Set(['schema', 'key', 'eventId', 'workflow', 'profile', 'cwd', 'name', 'text', 'threadId', 'model', 'reasoningEffort', 'caseId', 'predecessorKey', 'timeoutMs', 'app']);

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function chatKey(eventId, workflow) {
  return digest(`${eventId}\n${workflow}`).slice(0, 32);
}

export function validateRequest(request, stateDir) {
  const OFFLINE_WORKTREES = path.join(stateDir, 'worktrees');
  const FIX_CLONES = `${OFFLINE_WORKTREES}/cursor-fix`;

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
    const expected = path.join(stateDir, 'workspaces', request.key, 'source');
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

export function assertExclusiveFresh(request, policy) {
  if (policy && request.threadId) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Coordinated chats must start a fresh task.');
  }
}

// A deterministic event key and completed predecessor keep one case from selecting an
// unrelated chat or branching its conversation into overlapping successor turns.
export function clientCaseSequence(request) {
  const match = /^client-case:([0-9a-f]{64}):turn:([1-9][0-9]*)$/.exec(request.eventId);
  const sequence = Number(match?.[2]);
  if (!match || request.caseId !== match[1] || !Number.isSafeInteger(sequence)) {
    throw new AutomationError('CHAT_REQUEST_INVALID', 'The client case event identity is invalid.');
  }
  return sequence;
}
