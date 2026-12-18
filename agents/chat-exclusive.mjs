import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { AutomationError } from '../core/errors.mjs';
import { acquireFileLock, readPrivateJson } from '../core/private-state.mjs';

const GROUP = /^[a-z][a-z0-9._:-]{1,119}$/;
const WORKFLOW = /^[a-z][a-z0-9-]{1,63}$/;
const RECEIPT = /^[0-9a-f]{32,64}\.json$/;
const TERMINAL = new Set(['done', 'failed', 'superseded']);
const MAX_RECEIPT_BYTES = 512 * 1024;
export function acquireAdmissionLock(file) {
  try { return acquireFileLock(file); }
  catch { throw new AutomationError('CHAT_EXCLUSIVE_LOCK_UNAVAILABLE', 'Chat coordination lock is unavailable.'); }
}

export function normalizeExclusive(value) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['group', 'legacyWorkflows'].includes(key))
      || typeof value.group !== 'string' || !GROUP.test(value.group) || !Array.isArray(value.legacyWorkflows)
      || value.legacyWorkflows.length > 32 || [...value.legacyWorkflows].some(name => typeof name !== 'string' || !WORKFLOW.test(name))
      || new Set(value.legacyWorkflows).size !== value.legacyWorkflows.length) {
    throw new AutomationError('CHAT_EXCLUSIVE_INVALID', 'The chat coordination policy is invalid.');
  }
  return { group: value.group, legacyWorkflows: [...value.legacyWorkflows].sort() };
}

export function resolveExclusive(proposed, saved) {
  const input = normalizeExclusive(proposed), prior = normalizeExclusive(saved);
  if (input && prior && JSON.stringify(input) !== JSON.stringify(prior)) {
    throw new AutomationError('CHAT_EXCLUSIVE_MISMATCH', 'This delivery already has a different coordination policy.');
  }
  return prior ?? input;
}

// The durable chat receipt is the reservation. The short admission lock also covers
// ungrouped legacy callers, so either their pending receipt appears first or they see
// and adopt an active policy. It is never held while a native turn runs.
export function withAdmissionLock(stateDir, operation) {
  let release;
  for (let attempt = 0; attempt < 8 && !release; attempt += 1) {
    release = acquireAdmissionLock(path.join(stateDir, 'exclusive-locks', 'admission.flock'));
    if (!release) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  if (!release) throw new AutomationError('CHAT_EXCLUSIVE_BUSY', 'Another coordinated chat is being admitted.');
  try { return operation(); } finally { release(); }
}

// `sameRule` maps a project's local workflow name to its built-in rule, so one rule reached
// under two names is still one participant.
export function withExclusiveAdmission(stateDir, key, policy, workflow, sameRule, reserve) {
  return withAdmissionLock(stateDir, () => {
    const folder = path.join(stateDir, 'receipts');
    const ownFile = path.join(folder, `${key}.json`);
    let own = null;
    if (existsSync(ownFile)) {
      try { own = readPrivateJson(ownFile, 'CHAT_EXCLUSIVE_STATE_INVALID', MAX_RECEIPT_BYTES); }
      catch { throw new AutomationError('CHAT_EXCLUSIVE_STATE_INVALID', 'A chat receipt cannot be inspected safely.'); }
    }
    const others = [];
    let malformed = false;
    for (const name of existsSync(folder) ? readdirSync(folder).filter(name => RECEIPT.test(name)) : []) {
      if (name === `${key}.json`) continue;
      let other;
      try { other = readPrivateJson(path.join(folder, name), 'CHAT_EXCLUSIVE_STATE_INVALID', MAX_RECEIPT_BYTES); }
      catch { malformed = true; continue; }
      let otherPolicy;
      try { otherPolicy = normalizeExclusive(other?.exclusive); }
      catch { malformed = true; continue; }
      others.push({ name, other, policy: otherPolicy });
    }
    let effective = resolveExclusive(policy, own?.exclusive);
    if (!effective) {
      const inherited = others.filter(item => item.policy && !TERMINAL.has(item.other?.state)
        && item.policy.legacyWorkflows.map(sameRule).includes(sameRule(workflow))).map(item => item.policy);
      const groups = new Set(inherited.map(item => item.group));
      if (groups.size > 1) throw new AutomationError('CHAT_EXCLUSIVE_STATE_INVALID', 'Legacy chat coordination is ambiguous.');
      effective = inherited[0] ?? null;
    }
    if (effective && malformed) {
      throw new AutomationError('CHAT_EXCLUSIVE_STATE_INVALID', 'A chat receipt cannot be inspected safely.');
    }
    for (const item of others) {
      const { name, other, policy: otherPolicy } = item;
      const matches = effective && (otherPolicy?.group === effective.group
        || (!otherPolicy && effective.legacyWorkflows.map(sameRule).includes(other?.ruleWorkflow ?? sameRule(other?.workflow))));
      if (matches) {
        if (other?.schema !== 'local-automation-chat/v1' || other.key !== name.slice(0, -5)
            || !['pending', 'delivering', 'queued', 'uncertain', 'done', 'failed', 'superseded'].includes(other.state)) {
          throw new AutomationError('CHAT_EXCLUSIVE_STATE_INVALID', 'A coordinated chat receipt is invalid.');
        }
        if (!TERMINAL.has(other.state)) {
          throw new AutomationError('CHAT_EXCLUSIVE_BUSY', 'Another coordinated chat has not finished.');
        }
      }
    }
    return reserve(effective, own);
  });
}
