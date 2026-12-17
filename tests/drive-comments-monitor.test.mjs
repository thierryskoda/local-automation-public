import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runMonitor, seedMonitor, retryFailedEvent, safeStatus, validateEvent, invokeHandler } from '../connectors/drive-comments/monitor.mjs';

const item = (id, content, me = false) => ({ id, content, deleted: false,
  createdTime: '2026-10-29T12:00:00Z', modifiedTime: '2026-10-29T12:00:00Z', author: { displayName: 'Private person', me } });
const thread = (id, content, me = false) => ({ ...item(id, content, me), resolved: false,
  quotedFileContent: { mimeType: 'text/plain', value: 'Private quoted context' }, replies: [] });
function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'drive-comments-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = { schemaVersion: 1, subscriptionId: 'project/comments', fileId: 'private-file-identity',
    pollIntervalSeconds: 30, handler: { command: [process.execPath, '-e', 'process.stdout.write(JSON.stringify({status:"complete"}))'], cwd: directory } };
  const source = { fileId: config.fileId, comments: [thread('doco.thread1', 'private baseline')] };
  const events = [];
  let clock = Date.parse('2026-10-30T12:00:00Z');
  const options = { config, statePath: path.join(directory, 'state.json'),
    now: () => clock, readComments: async () => structuredClone(source),
    handle: async (event) => { events.push(event); return { status: 'complete' }; } };
  return { config, source, events, options, directory, advance: (ms = 30000) => { clock += ms; },
    saved: () => JSON.parse(readFileSync(options.statePath, 'utf8')) };
}

test('baseline existing threads/replies produces zero replay and unchanged polls never call an agent', async (t) => {
  const f = fixture(t); f.source.comments[0].replies.push(item('reply0', 'existing reply'));
  await seedMonitor(f.options); f.advance(); await runMonitor(f.options);
  assert.equal(f.events.length, 0); assert.equal(f.saved().sequence, 0);
  assert.equal(f.saved().lastSuccessfulPollAt, new Date(f.options.now()).toISOString());
  assert.equal(statSync(f.options.statePath).mode & 0o777, 0o600);
  await assert.rejects(seedMonitor(f.options), { code: 'DRIVE_COMMENTS_ALREADY_SEEDED' });
});

test('new/edited comments and replies retain native identity, full context, and all authors', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.source.comments[0].content = 'private edit without timestamp change';
  await runMonitor(f.options);
  assert.deepEqual(f.events[0].activity, ['comment:doco.thread1']);
  assert.equal(f.events[0].thread.quotedFileContent.value, 'Private quoted context');
  assert.deepEqual(validateEvent(f.events[0], f.config), f.events[0]);
  // The same Google account may be the reviewer: runtime must preserve these comments too.
  f.source.comments[0].replies.push(item('selfReply', 'own actionable question', true));
  await runMonitor(f.options); await runMonitor(f.options);
  assert.equal(f.events.length, 2);
  assert.equal(f.events[1].thread.replies[0].author.me, true);
  f.source.comments[0].replies.push(item('doco.externalReply', 'follow-up after completion'));
  await runMonitor(f.options);
  assert.deepEqual(f.events[2].activity, ['reply:doco.thread1:doco.externalReply']);
  f.source.comments[0].replies[1].content = 'edited follow-up';
  await runMonitor(f.options);
  assert.deepEqual(f.events[3].activity, ['reply:doco.thread1:doco.externalReply']);
  assert.equal(f.saved().terminalCount, 4);
  await assert.rejects(runMonitor({ ...f.options, config: { ...f.config, fileId: 'different-file-id' } }), { code: 'DRIVE_COMMENTS_CONFIG_CHANGED' });
});

test('active receipt stays immutable and edits arriving while running remain queued for later delivery', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.source.comments[0].content = 'first';
  const calls = [];
  const options = { ...f.options, handle: async (event) => {
    calls.push(event);
    if (calls.length === 1) return { status: 'running', receipt: 'receipt-1' };
    if (calls.length === 2) return { status: 'busy' };
    return { status: 'complete', receipt: 'receipt-1' };
  } };
  await runMonitor(options);
  f.source.comments[0].replies.push(item('reply2', 'arrived while active'));
  await runMonitor(options);
  assert.equal(f.saved().queue.length, 2);
  assert.equal(f.saved().queue[0].delivery.receipt, 'receipt-1');
  assert.equal(calls[1].delivery.status, 'running');
  assert.equal(calls[1].delivery.receipt, 'receipt-1');
  assert.deepEqual(calls[1].thread.replies, []);
  await runMonitor(options); await runMonitor(options);
  assert.equal(calls[3].eventId, 'drive-comments:project/comments:2');
  assert.deepEqual(calls[3].activity, ['reply:doco.thread1:reply2']);
  await runMonitor(options); assert.equal(calls.length, 4);
});

test('failed full read never advances versions or poll timestamp, even when a receipt is active', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.source.comments[0].content = 'first';
  await runMonitor({ ...f.options, handle: () => ({ status: 'running', receipt: 'receipt' }) });
  const before = readFileSync(f.options.statePath, 'utf8');
  f.advance();
  await assert.rejects(runMonitor({ ...f.options, readComments: async () => { throw new Error('private failure'); } }), { code: 'DRIVE_COMMENTS_SOURCE_UNAVAILABLE' });
  assert.equal(readFileSync(f.options.statePath, 'utf8'), before);
  assert.equal(JSON.stringify(safeStatus(f.options)).includes('private'), false);
});

test('uncertain delivery stops automatic replay while new source activity is still captured', async (t) => {
  const f = fixture(t); await seedMonitor(f.options); f.source.comments[0].content = 'changed';
  let calls = 0;
  const options = { ...f.options, handle: () => { calls++; throw new Error('lost transport'); } };
  await runMonitor(options); f.source.comments[0].replies.push(item('later', 'more context'));
  await runMonitor(options);
  assert.equal(calls, 1); assert.equal(f.saved().queue.length, 2);
  assert.equal(safeStatus(f.options).status, 'uncertain');
  assert.throws(() => retryFailedEvent({ ...f.options, eventId: f.saved().queue[0].event.eventId }), { code: 'DRIVE_COMMENTS_RETRY_NOT_AVAILABLE' });
});

test('known failure retries at most three times; explicit retry names the exhausted exact event', async (t) => {
  const f = fixture(t); await seedMonitor(f.options); f.source.comments[0].content = 'changed';
  let calls = 0;
  const options = { ...f.options, handle: () => { calls++; return { status: 'failed', code: 'PROJECT_FAILED' }; } };
  await runMonitor(options);
  f.source.comments.push(thread('doco.zz-later', 'independent request waits for failed transport'));
  f.advance(); await runMonitor(options); f.advance(60000); await runMonitor(options);
  f.advance(120000); await runMonitor(options);
  assert.equal(calls, 3); assert.equal(safeStatus(f.options).attempts, 3);
  assert.equal(f.saved().queue.length, 2);
  retryFailedEvent({ ...f.options, eventId: 'drive-comments:project/comments:1' });
  await runMonitor(f.options); assert.equal(f.events.length, 1);
});

test('static handler uses bounded stdin and checked outcomes; invalid stdout is uncertain', async (t) => {
  const f = fixture(t); await seedMonitor(f.options); f.source.comments[0].content = 'changed'; await runMonitor(f.options);
  assert.deepEqual(await invokeHandler(f.events[0], f.config), { status: 'complete' });
  const bad = { ...f.config, handler: { command: [process.execPath, '-e', 'console.log("private unstructured output")'], cwd: f.directory } };
  await assert.rejects(invokeHandler(f.events[0], bad), { code: 'DRIVE_COMMENTS_HANDLER_UNCERTAIN' });
});


test('checked blocked outcome preserves its receipt and code and allows later unrelated comments', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.source.comments[0].content = 'request that needs human attention';
  f.source.comments.push(thread('doco.unrelated', 'independent request'));
  const calls = [];
  const options = { ...f.options, handle: async (event) => {
    calls.push(event);
    return calls.length === 1 ? { status: 'blocked', receipt: 'attention-receipt-1', code: 'PROJECT_NEEDS_ATTENTION' }
      : { status: 'complete', receipt: 'done-receipt-2' };
  } };
  const blocked = await runMonitor(options);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.code, 'PROJECT_NEEDS_ATTENTION');
  assert.equal(blocked.terminalEventId, 'drive-comments:project/comments:1');
  assert.equal(f.saved().queue.length, 1);
  const receipt = JSON.parse(readFileSync(path.join(`${f.options.statePath}.receipts`, '1.json')));
  assert.equal(receipt.status, 'blocked');
  assert.equal(receipt.receipt, 'attention-receipt-1');
  assert.equal(receipt.code, 'PROJECT_NEEDS_ATTENTION');
  const next = await runMonitor(options);
  assert.equal(next.status, 'idle');
  assert.equal(next.terminalCount, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].thread.id, 'doco.unrelated');
  await runMonitor(options); assert.equal(calls.length, 2);
  assert.throws(() => retryFailedEvent({ ...f.options, eventId: blocked.terminalEventId }), { code: 'DRIVE_COMMENTS_RETRY_NOT_AVAILABLE' });
});

test('blocked without a durable attention receipt and safe reason is uncertain', async (t) => {
  for (const result of [{ status: 'blocked', code: 'PROJECT_NEEDS_ATTENTION' }, { status: 'blocked', receipt: 'attention' }]) {
    const f = fixture(t); await seedMonitor(f.options); f.source.comments[0].content = 'changed';
    const options = { ...f.options, handle: () => result };
    const outcome = await runMonitor(options);
    assert.equal(outcome.status, 'uncertain');
    assert.equal(f.saved().queue.length, 1);
  }
});
