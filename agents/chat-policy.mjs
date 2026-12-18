import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { AutomationError } from '../core/errors.mjs';
import { readPrivateJson } from '../core/private-state.mjs';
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

// Workflows the rules below name. A project may call them, and the writer profiles, by
// its own names through the private `policy.json` beside the receipts. A local name only
// selects an existing rule: receipts and keys keep the name the project sent.
const RULE_WORKFLOWS = new Set([...OFFLINE_WORKFLOWS, ...GITHUB_READ_WORKFLOWS, 'pr-review-fix',
  'slack-watch', 'client-case-review', 'client-case-check', 'client-page-update',
  'client-page-check', 'client-comment-review']);
const NAME = /^[a-z][a-z0-9-]{1,63}$/;
const POLICY_FIELDS = new Set(['schemaVersion', 'worktreeRoot', 'profileNames', 'workflowNames', 'eventNames']);

function localNameMap(value, isRule) {
  if (value === undefined) return Object.create(null);
  const entries = value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : null;
  if (!entries || entries.length > 64
      || entries.some(([local, rule]) => !NAME.test(local) || isRule(local) || !isRule(rule))) {
    throw new AutomationError('CHAT_POLICY_INVALID', 'The private chat policy file is invalid.');
  }
  return Object.assign(Object.create(null), Object.fromEntries(entries));
}

export function loadLocalNames(stateDir) {
  const file = path.join(stateDir, 'policy.json');
  // A relative state folder would resolve inside whichever folder a chat runs in.
  const policy = path.isAbsolute(stateDir) && lstatSync(file, { throwIfNoEntry: false })
    ? readPrivateJson(file, 'CHAT_POLICY_INVALID', 64 * 1024) : { schemaVersion: 1 };
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) || policy.schemaVersion !== 1
      || Object.keys(policy).some((field) => !POLICY_FIELDS.has(field))
      || (policy.worktreeRoot !== undefined && (typeof policy.worktreeRoot !== 'string'
        || !path.isAbsolute(policy.worktreeRoot) || /[\u0000-\u001f\u007f]/.test(policy.worktreeRoot)
        || path.resolve(policy.worktreeRoot) !== policy.worktreeRoot
        || [path.parse(policy.worktreeRoot).root, process.env.HOME].includes(policy.worktreeRoot)))) {
    throw new AutomationError('CHAT_POLICY_INVALID', 'The private chat policy file is invalid.');
  }
  return {
    worktreeRoot: policy.worktreeRoot,
    profileNames: localNameMap(policy.profileNames, isChatProfile),
    workflowNames: localNameMap(policy.workflowNames, (name) => RULE_WORKFLOWS.has(name)),
    eventNames: localNameMap(policy.eventNames, (name) => name === 'client-case'),
  };
}

// The request as the rules read it. Everything stored or compared with a receipt uses the
// request itself.
export function policyView(request, names) {
  return { ...request,
    profile: (typeof request.profile === 'string' && names.profileNames[request.profile]) || request.profile,
    workflow: (typeof request.workflow === 'string' && names.workflowNames[request.workflow]) || request.workflow };
}

// The rule names a saved receipt ran under. A receipt made under a local name records them,
// so a later policy edit cannot change how its turn is reconciled or archived. An older
// receipt is read through the current names and must still resolve to a built-in profile.
export function receiptRule(receipt, stateDir) {
  const view = policyView(receipt, loadLocalNames(stateDir));
  const rule = { profile: receipt.ruleProfile ?? view.profile, workflow: receipt.ruleWorkflow ?? view.workflow };
  if (!isChatProfile(rule.profile)) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'The chat receipt names no known capability profile.');
  }
  return rule;
}

export function validateRequest(request, stateDir) {
  return resolveRequest(request, stateDir).request;
}

// One read of the local names decides every rule for a request: `rule` carries the built-in
// profile and workflow, and `sameRule` maps any workflow name the same way.
export function resolveRequest(request, stateDir) {
  const names = loadLocalNames(stateDir);
  const OFFLINE_WORKTREES = names.worktreeRoot ?? path.join(stateDir, 'worktrees');
  let worktreeRoot = OFFLINE_WORKTREES;
  try { worktreeRoot = realpathSync(OFFLINE_WORKTREES); } catch { /* A missing root fails the checks below. */ }
  const FIX_CLONES = path.join(worktreeRoot, 'cursor-fix');

  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new AutomationError('CHAT_REQUEST_INVALID', 'The project chat request is invalid.');
  }
  // Callers and startup hooks must not change the request after its identity is saved.
  request = { ...request };
  const view = policyView(request, names);
  if (request.schema !== CHAT_RECEIPT_SCHEMA || !KEY.test(request.key)
      || Object.keys(request).some((field) => !REQUEST_FIELDS.has(field))
      || typeof request.eventId !== 'string' || !request.eventId || request.eventId.length > 300
      || /[\u0000-\u001f\u007f]/.test(request.eventId)
      || typeof request.workflow !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(request.workflow)
      || request.key !== chatKey(request.eventId, request.workflow)
      || typeof request.profile !== 'string' || !isChatProfile(view.profile) || typeof request.cwd !== 'string'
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
      || (request.app === 'claude' && view.profile === 'project-agent'
        && (request.reasoningEffort === undefined || CLAUDE_EFFORTS.has(request.reasoningEffort))))) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Claude chats require a fresh project agent with a Claude effort level.');
  }
  if (request.reasoningEffort !== undefined && (view.profile !== 'project-agent'
      || !['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(request.reasoningEffort))) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Reasoning effort requires a supported project agent setting.');
  }
  if (request.model !== undefined
      && !(view.profile === 'project-agent'
        || (view.profile === 'project-source-worktree' && view.workflow === 'client-page-update')
        || (view.profile === 'read-only-apps'
          && ['client-page-check', 'client-comment-review', 'client-case-review', 'client-case-check'].includes(view.workflow)))) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'An explicit chat model requires a supported capability profile.');
  }
  if (view.profile === 'read-only-github' && !GITHUB_READ_WORKFLOWS.has(view.workflow)) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'The GitHub read profile is reserved for PR research and review.');
  }
  if (view.profile === 'offline-pr-review' && view.workflow !== 'pr-review-supervisor') {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Offline PR review is reserved for the supervisor.');
  }
  if (view.profile === 'project-agent') {
    let canonical;
    try { canonical = statSync(request.cwd).isDirectory() && realpathSync(request.cwd); } catch { canonical = null; }
    if (canonical !== request.cwd
        || ['threadId', 'caseId', 'predecessorKey'].some((field) => request[field] !== undefined)
        || (request.timeoutMs !== undefined && (!Number.isSafeInteger(request.timeoutMs)
          || request.timeoutMs < 0 || request.timeoutMs > 2_147_483_647))) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Project agents require a fresh task in an existing canonical project directory; timeoutMs is zero for no deadline or a positive Node timer duration.');
    }
  }
  if (view.workflow === 'client-case-review') {
    const sequence = clientCaseSequence(request, names);
    let canonical;
    try { canonical = realpathSync(request.cwd); } catch { canonical = null; }
    if (view.profile !== 'read-only-apps' || request.model !== 'gpt-6-sol'
        || canonical !== request.cwd || !Number.isSafeInteger(request.timeoutMs)
        || request.timeoutMs < 1 || request.timeoutMs > 15 * 60_000
        || (sequence === 1 ? request.threadId !== undefined || request.predecessorKey !== undefined
          : !request.threadId || !KEY.test(request.predecessorKey ?? ''))) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Client case turns require the bound read-only case policy.');
    }
  } else if (view.workflow === 'client-case-check') {
    if (view.profile !== 'read-only-apps' || request.model !== 'gpt-6-sol'
        || !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 15 * 60_000
        || ['caseId', 'predecessorKey', 'threadId'].some((field) => request[field] !== undefined)) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Client case checks require one fresh bounded read-only turn.');
    }
  } else if (['client-page-update', 'client-page-check'].includes(view.workflow)
      && request.timeoutMs !== undefined) {
    const writer = view.workflow === 'client-page-update';
    if (view.profile !== (writer ? 'project-source-worktree' : 'read-only-apps')
        || request.model !== 'gpt-6-sol' || !Number.isSafeInteger(request.timeoutMs)
        || request.timeoutMs < 1 || request.timeoutMs > (writer ? 45 : 15) * 60_000
        || ['caseId', 'predecessorKey', 'threadId'].some((field) => request[field] !== undefined)) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Bounded client page work requires its named fresh capability.');
    }
  } else if (view.profile !== 'project-agent'
      && ['caseId', 'predecessorKey', 'timeoutMs'].some((field) => request[field] !== undefined)) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Case continuation fields are reserved for client case review.');
  }
  if (request.threadId && ['read-only-apps', 'read-only-github', 'offline-pr-review'].includes(view.profile)
      && !['slack-watch', 'client-case-review'].includes(view.workflow)) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Read-only research cannot be continued automatically.');
  }
  if (['offline-workspace-worktree', 'source-workspace-worktree'].includes(view.profile)) {
    let resolved;
    let relative;
    try {
      resolved = realpathSync(request.cwd);
      relative = path.relative(realpathSync(OFFLINE_WORKTREES), resolved);
    } catch { resolved = null; }
    if (!OFFLINE_WORKFLOWS.has(view.workflow)
        || (view.profile === 'source-workspace-worktree' && view.workflow !== 'pr-check-fix')
        || (view.profile === 'offline-workspace-worktree' && view.workflow !== 'pr-bot-fix')
        || (request.threadId && view.workflow !== 'pr-bot-fix')
        || !resolved || resolved !== request.cwd
        || !relative || relative === '..' || relative.startsWith(`..${path.sep}`)
        || path.isAbsolute(relative)
        || !existsSync(path.join(resolved, '.git'))) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'The offline writer requires one verified workspace worktree.');
    }
  }
  if (view.profile === 'project-source-worktree') {
    const expected = path.join(stateDir, 'workspaces', request.key, 'source');
    if (view.workflow !== 'client-page-update' || request.threadId || request.cwd !== expected) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Project source edits require a fresh client-page update in its event workspace.');
    }
    verifyProjectSourceDirectory(request.cwd);
  }
  // The PR fix writer pushes, so it is reserved for one workflow, starts fresh in one
  // project-made clone (`cursor-fix/pr-<n>-<review>` beside its `<clone>.git`), and is never
  // continued.
  if (view.profile === 'workspace-pr-fix') {
    let resolved;
    try {
      resolved = realpathSync(request.cwd);
      cloneGitDir(resolved);
    } catch { resolved = null; }
    if (view.workflow !== 'pr-review-fix' || request.threadId || !resolved || resolved !== request.cwd
        || path.dirname(resolved) !== FIX_CLONES || !/^pr-[1-9][0-9]*-[1-9][0-9]*$/.test(path.basename(resolved))) {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'The PR fix writer needs its own workflow and one project-made clone.');
    }
  }
  return { request, names, rule: { profile: view.profile, workflow: view.workflow },
    sameRule: (workflow) => names.workflowNames[workflow] ?? workflow };
}

export function assertExclusiveFresh(request, policy) {
  if (policy && request.threadId) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Coordinated chats must start a fresh task.');
  }
}

// A deterministic event key and completed predecessor keep one case from selecting an
// unrelated chat or branching its conversation into overlapping successor turns.
export function clientCaseSequence(request, names) {
  const match = /^([a-z][a-z0-9-]{1,63}):([0-9a-f]{64}):turn:([1-9][0-9]*)$/.exec(request.eventId);
  const sequence = Number(match?.[3]);
  if (!match || (names.eventNames[match[1]] ?? match[1]) !== 'client-case'
      || request.caseId !== match[2] || !Number.isSafeInteger(sequence)) {
    throw new AutomationError('CHAT_REQUEST_INVALID', 'The client case event identity is invalid.');
  }
  return sequence;
}
