import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { startOptions } from '../agents/chat-options.ts';
import { CHAT_RECEIPT_SCHEMA, chatKey, clientCaseSequence, loadLocalNames, policyView,
  validateRequest } from '../agents/chat-policy.mjs';

function fixture(policy, run) {
  const stateDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'chat-names-test-')));
  if (policy !== undefined) {
    writeFileSync(path.join(stateDir, 'policy.json'), JSON.stringify(policy), { mode: 0o600 });
  }
  try { return run(stateDir); } finally { rmSync(stateDir, { recursive: true, force: true }); }
}

function request(fields) {
  const base = { schema: CHAT_RECEIPT_SCHEMA, eventId: 'sheet:row:7:v1', workflow: 'pr-research',
    profile: 'read-only-apps', cwd: '/private/tmp', name: 'Synthetic task', text: 'Inspect row 7.', ...fields };
  return { ...base, key: chatKey(base.eventId, base.workflow) };
}

const NAMES = { schemaVersion: 1,
  profileNames: { 'acme-pr-writer': 'offline-workspace-worktree' },
  workflowNames: { 'acme-page-check': 'client-page-check', 'acme-case-review': 'client-case-review' },
  eventNames: { 'acme-case': 'client-case' } };

test('a local workflow name selects the existing rule and keeps the project name', () => {
  const local = request({ workflow: 'acme-page-check', model: 'gpt-6-sol', timeoutMs: 60_000 });
  fixture(undefined, (stateDir) => {
    assert.throws(() => validateRequest(local, stateDir), { code: 'CHAT_POLICY_UNSUPPORTED' });
  });
  fixture(NAMES, (stateDir) => {
    const accepted = validateRequest(local, stateDir);
    assert.equal(accepted.workflow, 'acme-page-check');
    assert.equal(accepted.key, chatKey(local.eventId, 'acme-page-check'));
    // The rule's own limits still apply under the local name.
    assert.throws(() => validateRequest({ ...local, timeoutMs: 16 * 60_000 }, stateDir),
      { code: 'CHAT_POLICY_UNSUPPORTED' });
    assert.throws(() => validateRequest({ ...local, model: 'other-model' }, stateDir),
      { code: 'CHAT_POLICY_UNSUPPORTED' });
    const names = loadLocalNames(stateDir);
    assert.deepEqual(startOptions(policyView(accepted, names)),
      startOptions({ ...accepted, workflow: 'client-page-check' }));
  });
});

test('a local profile name and worktree root bind the offline writer to that root', () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'chat-names-root-')));
  const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'chat-names-outside-')));
  try {
    for (const directory of [root, outside]) mkdirSync(path.join(directory, 'main', '.git'), { recursive: true });
    fixture({ ...NAMES, worktreeRoot: root }, (stateDir) => {
      const writer = request({ workflow: 'pr-bot-fix', profile: 'acme-pr-writer', cwd: path.join(root, 'main') });
      assert.equal(validateRequest(writer, stateDir).profile, 'acme-pr-writer');
      assert.equal(startOptions(policyView(writer, loadLocalNames(stateDir))).offlineBotRuns, true);
      assert.throws(() => validateRequest({ ...writer, cwd: path.join(outside, 'main') }, stateDir),
        { code: 'CHAT_POLICY_UNSUPPORTED' });
    });
    fixture(undefined, (stateDir) => {
      const writer = request({ workflow: 'pr-bot-fix', profile: 'acme-pr-writer', cwd: path.join(root, 'main') });
      assert.throws(() => validateRequest(writer, stateDir), { code: 'CHAT_REQUEST_INVALID' });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('a local case event name keeps the case sequence rule', () => {
  const caseId = 'a'.repeat(64);
  fixture(NAMES, (stateDir) => {
    const names = loadLocalNames(stateDir);
    assert.equal(clientCaseSequence({ eventId: `acme-case:${caseId}:turn:3`, caseId }, names), 3);
    assert.equal(clientCaseSequence({ eventId: `client-case:${caseId}:turn:2`, caseId }, names), 2);
    assert.throws(() => clientCaseSequence({ eventId: `other-case:${caseId}:turn:3`, caseId }, names),
      { code: 'CHAT_REQUEST_INVALID' });
    const first = request({ eventId: `acme-case:${caseId}:turn:1`, workflow: 'acme-case-review', caseId,
      model: 'gpt-6-sol', timeoutMs: 60_000, cwd: realpathSync('/private/tmp') });
    assert.equal(validateRequest(first, stateDir).workflow, 'acme-case-review');
  });
  fixture(undefined, (stateDir) => {
    assert.throws(() => clientCaseSequence({ eventId: `acme-case:${caseId}:turn:3`, caseId },
      loadLocalNames(stateDir)), { code: 'CHAT_REQUEST_INVALID' });
  });
});

test('an unsafe or widening policy file stops every request', () => {
  const plain = request({});
  const invalid = [
    { ...NAMES, schemaVersion: 2 },
    { ...NAMES, extra: true },
    { ...NAMES, worktreeRoot: 'relative/path' },
    { schemaVersion: 1, workflowNames: { 'client-page-check': 'slack-watch' } },
    { schemaVersion: 1, workflowNames: { 'acme-anything': 'not-a-rule' } },
    { schemaVersion: 1, profileNames: { 'project-agent': 'read-only-apps' } },
    { schemaVersion: 1, profileNames: { 'acme-agent': 'acme-other' } },
    { schemaVersion: 1, eventNames: { 'acme-case': 'pr-research' } },
    { schemaVersion: 1, profileNames: ['read-only-apps'] },
  ];
  for (const policy of invalid) {
    fixture(policy, (stateDir) => {
      assert.throws(() => validateRequest(plain, stateDir), { code: 'CHAT_POLICY_INVALID' }, JSON.stringify(policy));
    });
  }
  fixture(NAMES, (stateDir) => {
    chmodSync(path.join(stateDir, 'policy.json'), 0o644);
    assert.throws(() => validateRequest(plain, stateDir), { code: 'CHAT_POLICY_INVALID' });
  });
  fixture(NAMES, (stateDir) => assert.equal(validateRequest(plain, stateDir).workflow, 'pr-research'));
});

test('names that collide with object properties are not treated as local names', () => {
  fixture(undefined, (stateDir) => {
    const names = loadLocalNames(stateDir);
    assert.equal(policyView({ profile: 'constructor', workflow: 'toString' }, names).profile, 'constructor');
    assert.equal(policyView({ profile: 'constructor', workflow: 'toString' }, names).workflow, 'toString');
  });
});
