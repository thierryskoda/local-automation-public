import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The launcher reads local names beside its default receipts, so this file gets its own home.
const testHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'chat-names-home-')));
test.after(() => rmSync(testHome, { recursive: true, force: true }));
const originalHome = process.env.HOME;
process.env.HOME = testHome;
const { DEFAULT_CHAT_STATE_DIR, CHAT_RECEIPT_SCHEMA, chatKey, deliverChat } = await import('../agents/chat.mjs');
if (originalHome === undefined) delete process.env.HOME;
else process.env.HOME = originalHome;
mkdirSync(DEFAULT_CHAT_STATE_DIR, { recursive: true, mode: 0o700 });
writeFileSync(path.join(DEFAULT_CHAT_STATE_DIR, 'policy.json'), JSON.stringify({ schemaVersion: 1,
  workflowNames: { 'acme-case-review': 'client-case-review' },
  eventNames: { 'acme-case': 'client-case' } }), { mode: 0o600 });

const caseId = 'c'.repeat(64);
const thread = '00000000-0000-7000-8000-000000000000';
function caseRequest(sequence, fields = {}) {
  const eventId = `acme-case:${caseId}:turn:${sequence}`;
  return { schema: CHAT_RECEIPT_SCHEMA, key: chatKey(eventId, 'acme-case-review'), eventId,
    workflow: 'acme-case-review', profile: 'read-only-apps', cwd: '/private/tmp', name: 'Synthetic case',
    text: 'Review the evidence.', caseId, model: 'gpt-6-sol', timeoutMs: 60_000, ...fields };
}

test('a case under local names continues its predecessor with the bound read-only policy', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'chat-names-delivery-'));
  try {
    const first = caseRequest(1);
    await deliverChat(first, { stateDir, agent: { async startThread(input) {
      assert.equal(input.readOnlyTask, true);
      assert.equal(input.timeoutMs, 60_000);
      input.onCreated(thread);
      return { threadId: thread, reply: 'first complete' };
    } } });
    const second = caseRequest(2, { predecessorKey: first.key, threadId: thread, text: 'Next evidence.' });
    let sends = 0;
    const agent = { async sendToThread(input) {
      sends += 1;
      assert.equal(input.model, 'gpt-6-sol');
      assert.equal(input.timeoutMs, 60_000);
      assert.equal(input.readOnlyTask, true);
      return { threadId: thread, reply: 'second complete' };
    } };
    assert.equal((await deliverChat(second, { stateDir, agent })).state, 'done');
    assert.equal((await deliverChat(second, { stateDir, agent })).state, 'done');
    assert.equal(sends, 1);
    const raw = JSON.parse(readFileSync(path.join(stateDir, 'receipts', `${second.key}.json`)));
    assert.equal(raw.workflow, 'acme-case-review');
    assert.deepEqual(raw.request, second);
    await assert.rejects(deliverChat(caseRequest(3, { predecessorKey: first.key, threadId: thread }),
      { stateDir, agent }), { code: 'CHAT_CASE_PREDECESSOR_INVALID' });
    await assert.rejects(deliverChat({ ...second, threadId: '00000000-0000-7000-8000-000000000001' },
      { stateDir, agent }), (error) => ['CHAT_CASE_PREDECESSOR_INVALID', 'CHAT_RECEIPT_MISMATCH'].includes(error.code));
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('removing the local names during a turn does not change that turn', async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'chat-names-delivery-'));
  const policyFile = path.join(DEFAULT_CHAT_STATE_DIR, 'policy.json');
  const otherCase = 'd'.repeat(64);
  const eventId = `acme-case:${otherCase}:turn:1`;
  const first = { ...caseRequest(1), eventId, caseId: otherCase, key: chatKey(eventId, 'acme-case-review') };
  try {
    const receipt = await deliverChat(first, { stateDir, agent: { async startThread(input) {
      assert.equal(input.readOnlyTask, true);
      renameSync(policyFile, `${policyFile}.away`);
      input.onCreated(thread);
      return { threadId: thread, reply: 'first complete' };
    } } });
    assert.equal(receipt.state, 'done');
    const raw = JSON.parse(readFileSync(path.join(stateDir, 'receipts', `${first.key}.json`)));
    assert.equal(raw.workflow, 'acme-case-review');
    assert.equal(raw.ruleWorkflow, 'client-case-review');
    // Only the case rule saves the whole request, so this shows the rule held to the end.
    assert.deepEqual(raw.request, first);
    // With the names gone, the same request is no longer accepted.
    await assert.rejects(deliverChat(first, { stateDir, agent: {} }), { code: 'CHAT_POLICY_UNSUPPORTED' });
  } finally {
    renameSync(`${policyFile}.away`, policyFile);
    rmSync(stateDir, { recursive: true, force: true });
  }
});
