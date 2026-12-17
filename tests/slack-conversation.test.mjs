import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { writePrivateJson, writePrivateText } from '../core/private-state.mjs';
import { acquireProcessLock } from '../core/private-state.mjs';
import { readSlackConversation } from '../connectors/slack/client.mjs';
import { doctor, invokeHandler, migrateAttachmentBaseline, reconcileEvent, resolveNoAction, retryFailedEvent, runMonitor, safeStatus, seedMonitor, validateConfig, validateEvent } from '../connectors/slack/conversation.mjs';
import { legacyTextVersion } from '../connectors/slack/message.mjs';
import { conversationStatus } from '../connectors/slack/conversation-cli.mjs';

const token = 'xoxp-fixture-not-a-real-token-000000000000';
const channel = 'C0123456789';
const own = 'U0123456789';
const other = 'U9999999999';
const receipt = 'f'.repeat(64);
const config = { schemaVersion: 1, mode: 'conversation-batch', subscriptionId: 'example/conversation', conversationId: channel,
  pollIntervalSeconds: 30, quietPeriodSeconds: 60, maxBatchWaitSeconds: 300,
  handler: { command: [process.execPath, '/tmp/static-handler.mjs'], cwd: '/tmp' } };
const message = (ts, text, patch = {}) => ({ type: 'message', ts, text, user: own, ...patch });
const ok = (payload) => ({ ok: true, status: 200, json: async () => ({ ok: true, ...payload }) });
function fixture(t, initial = []) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'slack-conversation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-10-30T10:00:00.000Z');
  let messages = initial;
  const events = [];
  const options = { config, statePath: path.join(dir, 'state.json'), credentialsPath: path.join(dir, 'credentials.json'),
    now: () => now, inspect: async () => ({ identitySha256: 'a'.repeat(64), userId: own }),
    readSnapshot: async () => structuredClone(messages), handle: async (event) => { events.push(event); return { status: 'complete' }; } };
  writePrivateJson(options.credentialsPath, { schemaVersion: 1, token });
  return { options, events, dir, advance: (seconds) => { now += seconds * 1000; }, messages: (value) => { messages = value; },
    state: () => JSON.parse(readFileSync(options.statePath)),
    batch: (ref) => ({ event: JSON.parse(readFileSync(path.join(`${options.statePath}.batches`, `${ref.eventId.slice('slack-batch:'.length)}.json`))), delivery: ref.delivery }),
    run: (patch = {}) => runMonitor({ ...options, ...patch }) };
}

const hashFixture = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function retainLegacyState(f) {
  const s = f.state();
  const legacy = ({ files, ...message }) => ({ ...message, version: legacyTextVersion(message) });
  s.schemaVersion = 1;
  delete s.unresolved;
  delete s.pendingTimes;
  s.messages = s.messages.map(legacy);
  s.pending = s.pending.map(legacy);
  for (const m of [...s.messages, ...s.pending]) s.seen[m.ts] = m.version;
  if (s.active) {
    s.active.event.schemaVersion = 1;
    s.active.event.messages = s.active.event.messages.map(legacy);
    s.active.event.changed = s.active.event.changed.map(({ ts }) => ({ ts, version: s.active.event.messages.find((m) => m.ts === ts).version }));
    const { eventId, ...content } = s.active.event;
    s.active.event.eventId = `slack-batch:${hashFixture(content)}`;
  }
  writePrivateJson(f.options.statePath, s);
  return s;
}

test('explicit attachment migration baselines only unchanged seen text, preserves newest pending and text edits, and dispatches no history', async (t) => {
  const file = { id: 'F0123456789', name: 'notes.txt', mimetype: 'text/plain', updated: 1 };
  const f = fixture(t, [message('1.0', 'baseline', { files: [file] }), message('2.0', 'editable')]);
  await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'baseline'), message('2.0', 'editable'), message('3.0', 'pending')]); await f.run();
  const legacy = retainLegacyState(f);
  const originalStateJson = readFileSync(f.options.statePath, 'utf8');
  assert.equal(safeStatus(f.options).pendingChangeCount, 2);
  await assert.rejects(f.run(), { code: 'SLACK_BATCH_MIGRATION_REQUIRED' });
  assert.equal((await doctor(f.options)).status, 'READY');
  f.advance(30);
  f.messages([message('1.0', 'baseline', { files: [{ ...file, updated: 99 }] }), message('2.0', 'new text'),
    message('3.0', 'latest pending text', { files: [file] }), message('4.0', 'new during pause', { files: [file] })]);
  const migrated = await migrateAttachmentBaseline(f.options);
  assert.equal(migrated.migration.status, 'migrated');
  assert.equal(migrated.migration.preCutoverAttachmentChanges, 'not-reconstructable');
  assert.equal(f.events.length, 0);
  const state = f.state();
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.activatedAt, legacy.activatedAt);
  assert.equal(state.terminalCount, legacy.terminalCount);
  assert.equal(state.firstPendingAt, legacy.firstPendingAt);
  assert.deepEqual(state.pending.map((m) => m.ts), ['1.0', '2.0', '3.0', '4.0']);
  assert.equal(state.pending.find((m) => m.ts === '3.0').text, 'latest pending text');
  assert.equal(state.pending.find((m) => m.ts === '3.0').files[0].id, file.id);
  const archive = JSON.parse(readFileSync(migrated.migration.backupPath, 'utf8'));
  assert.equal(archive.originalStateJson, originalStateJson);
  assert.equal(statSync(migrated.migration.backupPath).mode & 0o777, 0o600);
  f.advance(60); await f.run();
  assert.deepEqual(f.events[0].changed.map((m) => m.ts), ['1.0', '2.0', '3.0', '4.0']);
});

test('idle V1 migration suppresses pre-cutover attachments without advancing activation or terminal counters', async (t) => {
  const f = fixture(t, [message('1.0', 'historical')]); await seedMonitor(f.options);
  const legacy = retainLegacyState(f);
  legacy.terminalCount = 7; writePrivateJson(f.options.statePath, legacy);
  f.advance(300); f.messages([message('1.0', 'historical', { files: [{ id: 'F0123456789' }] })]);
  const result = await migrateAttachmentBaseline(f.options);
  assert.equal(result.pendingChangeCount, 0);
  assert.equal(result.terminalCount, 7);
  assert.equal(result.activatedAt, legacy.activatedAt);
  assert.equal(f.state().messages[0].files.length, 1);
  f.advance(300); await f.run(); assert.equal(f.events.length, 0);
  f.advance(30); f.messages([message('1.0', 'historical', { files: [{ id: 'F0123456789', updated: 1 }] })]); await f.run();
  f.advance(60); await f.run(); assert.equal(f.events.length, 1);
  await assert.rejects(migrateAttachmentBaseline(f.options), { code: 'SLACK_BATCH_MIGRATION_NOT_REQUIRED' });
});

test('migration refuses active V1 delivery, identity/config mismatch, missing pending sources and unsafe archive without changing state', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'pending')]); await f.run(); f.advance(60);
  await f.run({ handle: async () => ({ status: 'running', receipt }) });
  retainLegacyState(f);
  let before = readFileSync(f.options.statePath, 'utf8');
  const legacyEvent = { ...f.state().active.event, delivery: f.state().active.delivery };
  assert.deepEqual(validateEvent(legacyEvent, config), legacyEvent);
  await assert.rejects(migrateAttachmentBaseline(f.options), { code: 'SLACK_BATCH_MIGRATION_ACTIVE' });
  assert.equal(readFileSync(f.options.statePath, 'utf8'), before);
  const state = f.state(); state.pending = state.active.event.messages; state.active = null;
  state.firstPendingAt = state.lastSuccessfulPollAt; state.lastChangeAt = state.lastSuccessfulPollAt;
  writePrivateJson(f.options.statePath, state); before = readFileSync(f.options.statePath, 'utf8');
  await assert.rejects(migrateAttachmentBaseline({ ...f.options, inspect: async () => ({ identitySha256: 'b'.repeat(64) }) }), { code: 'SLACK_BATCH_IDENTITY_CHANGED' });
  await assert.rejects(migrateAttachmentBaseline({ ...f.options, config: { ...config, subscriptionId: 'other/conversation' } }), { code: 'SLACK_BATCH_STATE_INVALID' });
  await assert.rejects(migrateAttachmentBaseline({ ...f.options, readSnapshot: async () => [] }), { code: 'SLACK_BATCH_MIGRATION_SOURCE_MISSING' });
  writePrivateJson(`${f.options.statePath}.attachment-baseline-v2.json`, { untrusted: true });
  await assert.rejects(migrateAttachmentBaseline(f.options), { code: 'SLACK_BATCH_MIGRATION_BACKUP_INVALID' });
  assert.equal(readFileSync(f.options.statePath, 'utf8'), before);
  assert.equal(f.events.length, 0);
});

test('migration uses the poll lock, archives before state replacement and safely retries the same original baseline', async (t) => {
  const f = fixture(t, [message('1.0', 'baseline')]); await seedMonitor(f.options); retainLegacyState(f);
  const original = readFileSync(f.options.statePath, 'utf8');
  const release = acquireProcessLock(`${f.options.statePath}.lock`);
  assert.equal((await migrateAttachmentBaseline(f.options)).status, 'busy'); release();
  assert.equal(existsSync(`${f.options.statePath}.attachment-baseline-v2.json`), false);
  await assert.rejects(migrateAttachmentBaseline({ ...f.options, migrationPath: path.join(f.options.statePath, 'archive.json') }));
  assert.equal(readFileSync(f.options.statePath, 'utf8'), original);
  const first = await migrateAttachmentBaseline(f.options);
  const archiveBefore = readFileSync(first.migration.backupPath, 'utf8');
  writePrivateText(f.options.statePath, original);
  f.advance(30); f.messages([message('1.0', 'edited after interrupted cutover')]);
  const retry = await migrateAttachmentBaseline(f.options);
  assert.equal(retry.pendingChangeCount, 1);
  assert.equal(f.state().pending[0].text, 'edited after interrupted cutover');
  assert.equal(readFileSync(first.migration.backupPath, 'utf8'), archiveBefore);
  const differentState = JSON.parse(original); differentState.messages[0].text = 'different valid legacy state';
  differentState.messages[0].version = legacyTextVersion(differentState.messages[0]);
  differentState.seen['1.0'] = differentState.messages[0].version;
  writePrivateJson(f.options.statePath, differentState);
  const changedOriginal = readFileSync(f.options.statePath, 'utf8');
  await assert.rejects(migrateAttachmentBaseline(f.options), { code: 'SLACK_BATCH_MIGRATION_BACKUP_INVALID' });
  assert.equal(readFileSync(f.options.statePath, 'utf8'), changedOriginal);
  assert.equal(readFileSync(first.migration.backupPath, 'utf8'), archiveBefore);
});

test('migration retains absent seen identities and treats their later reappearance as a changed source', async (t) => {
  const f = fixture(t, [message('1.0', 'temporarily absent'), message('2.0', 'still here')]);
  await seedMonitor(f.options); retainLegacyState(f);
  const legacyHash = f.state().seen['1.0'];
  f.advance(30); f.messages([message('2.0', 'still here')]);
  const result = await migrateAttachmentBaseline(f.options);
  assert.equal(result.pendingChangeCount, 0);
  assert.equal(f.state().seen['1.0'], legacyHash);
  f.advance(30); f.messages([message('1.0', 'temporarily absent', { files: [{ id: 'F0123456789' }] }), message('2.0', 'still here')]);
  await f.run(); f.advance(60); await f.run();
  assert.deepEqual(f.events[0].changed.map((m) => m.ts), ['1.0']);
});

test('complete activation baseline suppresses existing own posts, old replies and edited versions', async (t) => {
  const f = fixture(t, [message('1.0', 'old parent'), message('2.0', 'old reply', { thread_ts: '1.0' }), message('3.0', 'edited', { edited: { ts: '4.0' } })]);
  await seedMonitor(f.options);
  f.advance(90);
  assert.equal((await f.run()).status, 'idle');
  assert.equal(f.events.length, 0);
  assert.equal(f.state().seen['3.0'].length, 64);
  assert.equal(statSync(f.options.statePath).mode & 0o777, 0o600);
  await assert.rejects(seedMonitor(f.options), { code: 'SLACK_BATCH_ALREADY_SEEDED' });
});

test('own posts and replies to an old parent join one batch only after a trailing quiet minute', async (t) => {
  const parent = message('1.0', 'old');
  const f = fixture(t, [parent]);
  await seedMonitor(f.options);
  f.advance(30); f.messages([parent, message('2.0', 'mine')]);
  assert.equal((await f.run()).pendingChangeCount, 1);
  f.advance(30); f.messages([parent, message('2.0', 'mine'), message('3.0', 'reply', { thread_ts: '1.0', user: other })]);
  await f.run();
  f.advance(59); await f.run(); assert.equal(f.events.length, 0);
  f.advance(1); await f.run();
  assert.equal(f.events.length, 1);
  assert.deepEqual(f.events[0].changed.map((m) => m.ts), ['2.0', '3.0']);
  assert.equal(f.events[0].messages[1].user, own);
  assert.equal(f.events[0].messages[2].threadTs, '1.0');
  assert.deepEqual(validateEvent(f.events[0], config), f.events[0]);
  f.advance(60); await f.run(); assert.equal(f.events.length, 1);
});

test('continuous changes flush at five minutes even without a quiet period', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  const messages = [];
  for (let n = 1; n <= 11; n++) {
    f.advance(30); messages.push(message(`${n}.0`, `message ${n}`)); f.messages([...messages]); await f.run();
    assert.equal(f.events.length, n === 11 ? 1 : 0);
  }
  assert.equal(f.events[0].changed.length, 11);
});

test('running delivery preserves its exact version while unrelated later messages proceed', async (t) => {
  const f = fixture(t, [message('1.0', 'baseline')]);
  await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'baseline'), message('2.0', 'first')]); await f.run();
  const received = [];
  const handle = async (event) => {
    received.push(event);
    return received.length < 3 ? { status: 'running', receipt } : { status: 'complete', receipt };
  };
  f.advance(60); assert.equal((await f.run({ handle })).status, 'running');
  const originalId = received[0].eventId;
  f.advance(30); f.messages([message('1.0', 'baseline'), message('2.0', 'edited later', { edited: { ts: '5.0' } }), message('3.0', 'late')]);
  const queued = await f.run({ handle });
  assert.equal(queued.pendingChangeCount, 2);
  assert.equal(queued.unresolved[0].eventId, originalId);
  assert.equal(received[1].messages[1].text, 'first');
  assert.deepEqual(received[1].changed, received[0].changed);
  assert.deepEqual({ ...received[1], delivery: undefined }, { ...received[0], delivery: undefined });
  f.advance(60); await f.run({ handle });
  assert.equal(f.state().active, null);
  assert.deepEqual(received[2].changed.map((m) => m.ts), ['3.0']);
  assert.deepEqual(f.state().pending.map((m) => m.ts), ['2.0']);
  f.advance(30); await f.run();
  assert.deepEqual(f.events[0].changed.map((m) => m.ts), ['2.0']);
  assert.notEqual(f.events[0].eventId, originalId);
});

test('only meaningful text edits reset grouping; metadata alone does not replay a version', async (t) => {
  const f = fixture(t, [message('1.0', 'old')]);
  await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'new', { edited: { ts: '3.0' } })]); await f.run();
  const changedAt = f.state().lastChangeAt;
  f.advance(30); f.messages([message('1.0', 'new', { edited: { ts: '4.0' }, reply_count: 1, reactions: [{ name: 'smile' }] })]); await f.run();
  assert.equal(f.state().lastChangeAt, changedAt);
  f.advance(30); await f.run();
  assert.equal(f.events.length, 1);
  f.advance(30); f.messages([message('1.0', 'newer', { edited: { ts: '5.0' } })]); await f.run();
  f.advance(30); f.messages([message('1.0', 'latest', { edited: { ts: '6.0' } })]); await f.run();
  assert.equal(f.state().pending.length, 1);
  f.advance(60); await f.run();
  assert.equal(f.events[1].messages[0].text, 'latest');
});

test('native attachments reach the handler and file-only edits dispatch after the baseline', async (t) => {
  const file = { id: 'F0123456789', name: 'notes.txt', mimetype: 'text/plain', size: 10, updated: 1 };
  const f = fixture(t, [message('1.0', 'old', { files: [file] })]);
  await seedMonitor(f.options);
  assert.equal(f.state().messages[0].files[0].id, file.id);
  f.advance(30); f.messages([message('1.0', 'old', { files: [{ ...file, updated: 2 }] })]); await f.run();
  assert.equal(f.state().pending.length, 1);
  f.advance(60); await f.run();
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].schemaVersion, 2);
  assert.equal(f.events[0].messages[0].files[0].updated, 2);
  f.advance(30); f.messages([message('1.0', 'old', { files: [{ ...file, updated: 2, url_private: 'https://changed' }], edited: { ts: '5.0' } })]); await f.run();
  f.advance(60); await f.run();
  assert.equal(f.events.length, 1);
  f.advance(30); f.messages([message('1.0', 'old')]); await f.run();
  f.advance(60); await f.run();
  assert.equal(f.events.length, 2);
  assert.deepEqual(f.events[1].messages[0].files, []);
});

test('partial source, malformed source, identity changes and clock rollback cannot advance state or deliver', async (t) => {
  const f = fixture(t, [message('1.0', 'baseline')]); await seedMonitor(f.options);
  const baseline = readFileSync(f.options.statePath, 'utf8');
  f.advance(30);
  await assert.rejects(f.run({ readSnapshot: async () => { throw Object.assign(new Error(), { code: 'SLACK_POLL_INCOMPLETE' }); } }), { code: 'SLACK_POLL_INCOMPLETE' });
  f.messages([message('2.0', 'bad', { thread_ts: '3.0' })]);
  await assert.rejects(f.run(), { code: 'SLACK_BATCH_SOURCE_INVALID' });
  await assert.rejects(f.run({ inspect: async () => ({ identitySha256: 'b'.repeat(64) }) }), { code: 'SLACK_BATCH_IDENTITY_CHANGED' });
  await assert.rejects(f.run({ now: () => Date.parse('2026-10-29T10:00:00Z') }), { code: 'SLACK_BATCH_CLOCK_ROLLBACK' });
  assert.equal(readFileSync(f.options.statePath, 'utf8'), baseline);
  assert.equal(f.events.length, 0);
});

test('overlap lock excludes concurrent seed/poll and source bounds leave no partial baseline', async (t) => {
  const f = fixture(t);
  const release = acquireProcessLock(`${f.options.statePath}.lock`);
  assert.equal((await seedMonitor(f.options)).status, 'busy'); release();
  await assert.rejects(seedMonitor({ ...f.options, readSnapshot: async () => Array.from({ length: 3001 }, (_, n) => message(`${n + 1}.0`, 'bound')) }), { code: 'SLACK_BATCH_SOURCE_BOUND' });
  await seedMonitor(f.options);
  const releasePoll = acquireProcessLock(`${f.options.statePath}.lock`);
  assert.equal((await f.run()).status, 'busy'); releasePoll();
});

test('lost or malformed handler results persist uncertainty and never blindly replay', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'private body')]); await f.run(); f.advance(60);
  let calls = 0;
  assert.equal((await f.run({ handle: async () => { calls++; throw new Error('private source secret'); } })).status, 'uncertain');
  f.advance(120); await f.run({ handle: async () => { calls++; return { status: 'complete' }; } });
  assert.equal(calls, 1);
  const status = JSON.stringify(safeStatus(f.options));
  for (const privateValue of ['private body', channel, own, token, '"1.0"']) assert.equal(status.includes(privateValue), false);
  await assert.rejects(reconcileEvent({ ...f.options, eventId: f.state().unresolved[0].eventId }), { code: 'SLACK_BATCH_RECONCILE_NOT_AVAILABLE' });
});

test('an uncertain handoff does not prevent a later unrelated message from reaching the handler', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  const received = [];
  const handler = async (event) => {
    const changes = event.changed.map(({ ts }) => ts);
    received.push(changes);
    if (changes.includes('1.0')) throw new Error('handoff outcome unknown');
    return { status: 'complete' };
  };
  f.advance(30);
  f.messages([message('1.0', 'earlier')]);
  await f.run({ handle: handler });
  f.advance(60);
  await f.run({ handle: handler });
  const original = f.state().active;
  f.advance(30);
  f.messages([message('1.0', 'earlier'), message('2.0', 'independent later request', { user: other })]);
  await f.run({ handle: handler });
  f.advance(60);
  await f.run({ handle: handler });
  assert.deepEqual(received, [['1.0'], ['2.0']]);
  assert.deepEqual(f.batch(f.state().unresolved[0]), original);
  f.advance(30);
  await f.run({ handle: handler });
  assert.deepEqual(received, [['1.0'], ['2.0']]);
});

test('existing version-two uncertainty and pending changes survive an atomic upgrade', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'old handoff')]); await f.run(); f.advance(60);
  await f.run({ handle: async () => { throw new Error('lost handoff'); } });
  const before = f.state();
  const original = structuredClone(before.active);
  before.schemaVersion = 2;
  delete before.unresolved;
  delete before.pendingTimes;
  writePrivateJson(f.options.statePath, before);
  f.advance(30); f.messages([message('1.0', 'old handoff'), message('2.0', 'later request')]); await f.run();
  let after = f.state();
  assert.equal(after.schemaVersion, 3);
  assert.deepEqual(f.batch(after.unresolved[0]), original);
  assert.deepEqual(after.pending.map(({ ts }) => ts), ['2.0']);
  assert.equal(after.activatedAt, before.activatedAt);
  assert.equal(after.terminalCount, before.terminalCount);
  f.advance(60); await f.run();
  after = f.state();
  assert.deepEqual(f.events.map((event) => event.changed.map(({ ts }) => ts)), [['2.0']]);
  assert.deepEqual(f.batch(after.unresolved[0]), original);
});

test('a saved completion receipt repairs a crash before the state update without another handoff', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'request')]); await f.run(); f.advance(60);
  await f.run({ handle: async () => { throw new Error('simulated crash'); } });
  const active = f.state().active;
  const key = active.event.eventId.slice('slack-batch:'.length);
  writePrivateJson(path.join(`${f.options.statePath}.receipts`, `${key}.json`), {
    schemaVersion: 1, eventId: active.event.eventId, receipt, attempts: active.delivery.attempts,
    code: 'CAPTURED', finishedAt: new Date(f.options.now()).toISOString(),
  });
  f.advance(30);
  const status = await f.run({ handle: async () => assert.fail('The saved completion must not be resent') });
  assert.equal(status.unresolvedCount, 0);
  assert.equal(status.terminalCount, 1);
  assert.equal(status.lastOutcomeCode, 'CAPTURED');
});

test('an explicitly reviewed no-action handoff is archived without starting or replaying work', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'acknowledgement')]); await f.run(); f.advance(60);
  await f.run({ handle: async () => { throw new Error('lost response'); } });
  const original = f.state().active;
  f.advance(30); await f.run({ handle: async () => assert.fail('Must not replay') });
  const review = { eventId: original.event.eventId,
    reason: 'The complete current thread confirms this acknowledgement needs no action.',
    source: 'https://example.com/thread/1' };
  const beforeReview = f.state();
  assert.throws(() => resolveNoAction({ ...f.options, ...review, reason: 'short' }), { code: 'SLACK_BATCH_REVIEW_INVALID' });
  const status = resolveNoAction({ ...f.options, ...review });
  assert.equal(status.unresolvedCount, 0);
  assert.equal(status.terminalCount, 1);
  assert.equal(status.lastOutcomeCode, 'REVIEWED_NO_ACTION');
  const archive = JSON.parse(readFileSync(path.join(`${f.options.statePath}.reviews`, `${original.event.eventId.slice('slack-batch:'.length)}.json`)));
  assert.deepEqual(archive.batch, original);
  assert.equal(archive.reason, review.reason);
  assert.equal(archive.source, review.source);
  assert.equal(resolveNoAction({ ...f.options, ...review }).terminalCount, 1);
  // A crash after writing the archive but before the state replacement is safe to repeat.
  writePrivateJson(f.options.statePath, beforeReview);
  assert.equal(resolveNoAction({ ...f.options, ...review }).terminalCount, 1);
});

test('a saved no-action review survives a crash before state replacement and prevents an automatic retry', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'acknowledgement')]); await f.run(); f.advance(60);
  await f.run({ handle: async () => ({ status: 'failed', code: 'TRY_AGAIN' }) });
  const beforeReview = f.state();
  const review = { eventId: beforeReview.active.event.eventId,
    reason: 'The complete current thread confirms this acknowledgement needs no action.',
    source: 'https://example.com/thread/1' };
  resolveNoAction({ ...f.options, ...review });
  writePrivateJson(f.options.statePath, beforeReview);
  f.advance(60);
  const result = await f.run({ handle: async () => assert.fail('A saved review must prevent an automatic retry') });
  assert.equal(result.terminalCount, 1);
  assert.equal(result.lastOutcomeCode, 'REVIEWED_NO_ACTION');
  assert.equal(f.state().active, null);
});

test('a saved no-action review takes precedence over an explicit retry or receipt check', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'acknowledgement')]); await f.run(); f.advance(60);
  const handle = async () => ({ status: 'failed', code: 'TRY_AGAIN' });
  await f.run({ handle }); f.advance(60); await f.run({ handle }); f.advance(120); await f.run({ handle });
  const before = f.state();
  const review = { eventId: before.active.event.eventId,
    reason: 'The complete current thread confirms this acknowledgement needs no action.', source: 'https://example.com/thread/1' };
  resolveNoAction({ ...f.options, ...review });
  writePrivateJson(f.options.statePath, before);
  assert.equal(retryFailedEvent({ ...f.options, eventId: review.eventId }).lastOutcomeCode, 'REVIEWED_NO_ACTION');
  writePrivateJson(f.options.statePath, before);
  const result = await reconcileEvent({ ...f.options, eventId: review.eventId,
    handle: async () => assert.fail('A saved review must prevent a receipt check') });
  assert.equal(result.lastOutcomeCode, 'REVIEWED_NO_ACTION');
});

test('a still-running handoff cannot be marked no-action', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'request')]); await f.run(); f.advance(60);
  await f.run({ handle: async () => ({ status: 'running', receipt }) });
  assert.throws(() => resolveNoAction({ ...f.options, eventId: f.state().active.event.eventId,
    reason: 'The earlier request no longer appears necessary.', source: 'https://example.com/thread/1' }),
  { code: 'SLACK_BATCH_REVIEW_NOT_AVAILABLE' });
});

test('later replies to an unresolved thread wait while a different thread proceeds', async (t) => {
  const f = fixture(t), first = message('1.0', 'original');
  await seedMonitor(f.options);
  let finished = false;
  const received = [];
  const handler = async (event) => {
    const changed = event.changed.map(({ ts }) => ts);
    received.push({ changed, delivery: event.delivery.status });
    if (changed.includes('1.0')) return finished ? { status: 'complete', receipt } : { status: 'running', receipt };
    return { status: 'complete' };
  };
  f.advance(30); f.messages([first]); await f.run({ handle: handler }); f.advance(60); await f.run({ handle: handler });
  f.advance(30);
  f.messages([first, message('2.0', 'reply to original', { thread_ts: '1.0', user: other }), message('3.0', 'different request')]);
  await f.run({ handle: handler }); f.advance(60); await f.run({ handle: handler });
  assert(received.some((item) => item.changed.includes('3.0')));
  assert(!received.some((item) => item.changed.includes('2.0')));
  assert.deepEqual(f.state().pending.map(({ ts }) => ts), ['2.0']);
  finished = true;
  f.advance(30); await f.run({ handle: handler });
  f.advance(30); await f.run({ handle: handler });
  assert.equal(received.filter((item) => item.changed.includes('2.0')).length, 1);
  assert.equal(f.state().unresolved.length, 0);
});

test('multiple uncertain handoffs remain visible without replay while a later request proceeds', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  const calls = [];
  const handler = async (event) => {
    const ts = event.changed[0].ts;
    calls.push(ts);
    if (ts !== '3.0') throw new Error('unknown handoff');
    return { status: 'complete' };
  };
  const messages = [];
  for (const ts of ['1.0', '2.0', '3.0']) {
    f.advance(30); messages.push(message(ts, `request ${ts}`)); f.messages([...messages]); await f.run({ handle: handler });
    f.advance(60); await f.run({ handle: handler });
  }
  f.advance(30); const status = await f.run({ handle: handler });
  assert.deepEqual(calls, ['1.0', '2.0', '3.0']);
  assert.equal(status.unresolvedCount, 2);
  assert.deepEqual(status.unresolved.map((item) => item.status), ['uncertain', 'uncertain']);
  assert.equal(status.terminalCount, 1);
  assert.equal(JSON.stringify(status).includes('request 1.0'), false);
});

test('large unresolved conversation snapshots do not fill the main state and stop unrelated intake', async (t) => {
  const messages = Array.from({ length: 1000 }, (_, index) => message(`${index + 1}.0`, 'x'.repeat(1300)));
  const f = fixture(t, messages); await seedMonitor(f.options);
  const calls = [];
  const handle = async (event) => { calls.push(event.changed[0].ts); throw new Error('unknown handoff'); };
  for (let index = 1001; index <= 1007; index++) {
    f.advance(30); messages.push(message(`${index}.0`, 'independent request')); f.messages([...messages]); await f.run({ handle });
    f.advance(60); await f.run({ handle });
  }
  assert.equal(calls.length, 7);
  assert.equal(f.state().unresolved.length, 6);
  assert(statSync(f.options.statePath).size < 5 * 1024 * 1024);
  assert.deepEqual(f.batch(f.state().unresolved[0]).event.changed.map(({ ts }) => ts), ['1001.0']);
});

test('a blocked reply cannot age the quiet period for a new unrelated request', async (t) => {
  const f = fixture(t), first = message('1.0', 'original'); await seedMonitor(f.options);
  const calls = [];
  const handle = async (event) => { calls.push(event.changed.map(({ ts }) => ts)); throw new Error('unknown handoff'); };
  f.advance(30); f.messages([first]); await f.run({ handle }); f.advance(60); await f.run({ handle });
  const reply = message('2.0', 'blocked reply', { thread_ts: '1.0' });
  f.advance(30); f.messages([first, reply]); await f.run({ handle });
  f.advance(600); await f.run({ handle });
  f.advance(30); f.messages([first, reply, message('3.0', 'new unrelated request')]); await f.run({ handle });
  assert.deepEqual(calls, [['1.0']]);
  f.advance(59); await f.run({ handle }); assert.deepEqual(calls, [['1.0']]);
  f.advance(1); await f.run({ handle }); assert.deepEqual(calls, [['1.0'], ['3.0']]);
});

test('an unresolved handoff keeps health red even while a later handoff is running', async (t) => {
  const f = fixture(t);
  const configPath = path.join(f.dir, 'config.json');
  writePrivateJson(configPath, config);
  await seedMonitor(f.options);
  const handler = async (event) => {
    if (event.changed[0].ts === '1.0') throw new Error('lost response');
    return { status: 'running', receipt };
  };
  f.advance(30); f.messages([message('1.0', 'first')]); await f.run({ handle: handler }); f.advance(60); await f.run({ handle: handler });
  f.advance(30); f.messages([message('1.0', 'first'), message('2.0', 'second')]); await f.run({ handle: handler });
  f.advance(60); await f.run({ handle: handler });
  const status = conversationStatus({ ...f.options, configPath, healthPath: path.join(f.dir, 'health.json'),
    instance: 'test-group', label: 'org.localautomation.local-automation.slack.test-group' }, { now: f.options.now });
  assert.equal(status.status, 'running');
  assert.equal(status.attentionCount, 1);
  assert.equal(status.healthy, false);
});

test('uncertain known receipt can reconcile only that frozen event and receipt', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'new')]); await f.run(); f.advance(60);
  await f.run({ handle: async () => ({ status: 'running', receipt }) }); f.advance(30);
  await f.run({ handle: async () => { throw new Error('lost receipt read'); } });
  const id = f.state().active.event.eventId;
  assert.equal(f.state().active.delivery.status, 'uncertain');
  f.advance(30); await f.run({ handle: async () => assert.fail('Uncertain work cannot be replayed') });
  assert.equal(f.state().unresolved[0].delivery.status, 'uncertain');
  await assert.rejects(reconcileEvent({ ...f.options, eventId: 'slack-batch:' + '0'.repeat(64) }), { code: 'SLACK_BATCH_RECONCILE_NOT_AVAILABLE' });
  await reconcileEvent({ ...f.options, eventId: id, handle: async () => ({ status: 'complete' }) });
  assert.equal(f.state().unresolved[0].delivery.status, 'uncertain');
  await reconcileEvent({ ...f.options, eventId: id, handle: async (event) => {
    assert.equal(event.delivery.status, 'running'); assert.equal(event.delivery.receipt, receipt);
    return { status: 'complete', receipt: 'e'.repeat(64) };
  } });
  assert.equal(f.state().unresolved[0].delivery.status, 'uncertain');
  await reconcileEvent({ ...f.options, eventId: id, handle: async () => ({ status: 'complete', receipt }) });
  assert.equal(f.state().terminalCount, 1);
});

test('only proven failures retry three times; busy consumes no attempts and blocked remains visible', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'new')]); await f.run(); f.advance(60);
  assert.equal((await f.run({ handle: async () => ({ status: 'busy' }) })).attempts, 0);
  let calls = 0;
  const handle = async () => { calls++; return { status: 'failed', code: 'SAFE_FAILURE' }; };
  await f.run({ handle }); f.advance(60); await f.run({ handle }); f.advance(120); await f.run({ handle });
  f.advance(1000); await f.run({ handle });
  assert.equal(calls, 3);
  assert.equal(f.state().unresolved[0].delivery.attempts, 3);
  const eventId = f.state().unresolved[0].eventId;
  retryFailedEvent({ ...f.options, eventId });
  const status = await f.run({ handle: async () => ({ status: 'blocked', code: 'REVIEW_REQUIRED' }) });
  assert.equal(status.status, 'blocked');
  await f.run({ handle: async () => { throw new Error('must not run'); } });
  assert.equal(f.state().unresolved[0].delivery.status, 'blocked');
});

test('definite archive or removal disables only this instance; transient denied access remains an error', async (t) => {
  const f = fixture(t); await seedMonitor(f.options); f.advance(30);
  await assert.rejects(f.run({ readSnapshot: async () => { throw Object.assign(new Error(), { code: 'SLACK_SCOPE_FAILED' }); } }), { code: 'SLACK_SCOPE_FAILED' });
  assert.equal(f.state().disabled, false);
  const disabled = await f.run({ readSnapshot: async () => { throw Object.assign(new Error(), { code: 'SLACK_CONVERSATION_INACTIVE' }); } });
  assert.equal(disabled.status, 'disabled');
  assert.equal((await f.run({ inspect: async () => { throw new Error('must not access provider'); } })).status, 'disabled');
});

test('configuration and frozen event boundaries reject tampering', async (t) => {
  for (const patch of [{ conversationId: '*'}, { pollIntervalSeconds: 60 }, { handler: { command: ['node', '/tmp/script'], cwd: '/tmp' } }, { unexpected: true }]) {
    assert.throws(() => validateConfig({ ...config, ...patch }), { code: 'SLACK_BATCH_CONFIG_INVALID' });
  }
  const f = fixture(t); await seedMonitor(f.options); f.advance(30); f.messages([message('1.0', 'new')]); await f.run(); f.advance(60); await f.run();
  const event = f.events[0];
  assert.throws(() => validateEvent({ ...event, conversationId: 'C9999999999' }, config), { code: 'SLACK_BATCH_EVENT_INVALID' });
  assert.throws(() => validateEvent({ ...event, messages: [{ ...event.messages[0], text: 'changed' }] }, config), { code: 'SLACK_BATCH_EVENT_INVALID' });
  const s = f.state(); s.seen['1.0'] = 'f'.repeat(64); writePrivateJson(f.options.statePath, s);
  assert.throws(() => safeStatus(f.options), { code: 'SLACK_BATCH_STATE_INVALID' });
});

test('snapshot reader completes cursor paging and revisits old threaded parents including own replies', async () => {
  const calls = [];
  const result = await readSlackConversation({ token, conversationId: channel, fetchImpl: async (url, init) => {
    const p = new URLSearchParams(init.body); calls.push([url.split('/').at(-1), p.get('cursor'), p.get('ts')]);
    assert.equal(p.get('channel'), channel);
    if (url.endsWith('conversations.info')) return ok({ channel: { id: channel, is_member: true, is_archived: false } });
    if (url.endsWith('conversations.history')) return p.get('cursor') === null
      ? ok({ messages: [message('4.0', 'latest')], has_more: true, response_metadata: { next_cursor: 'older' } })
      : ok({ messages: [message('1.0', 'old parent', { reply_count: 2 })], has_more: false });
    return p.get('cursor') === null
      ? ok({ messages: [message('1.0', 'old parent', { thread_ts: '1.0', reply_count: 2 }), message('2.0', 'old reply', { thread_ts: '1.0' })], response_metadata: { next_cursor: 'later' }, has_more: true })
      : ok({ messages: [message('3.0', 'own new reply', { thread_ts: '1.0' })], has_more: false });
  } });
  assert.deepEqual(result.map((m) => m.ts), ['1.0', '2.0', '3.0', '4.0']);
  assert.equal(result[2].user, own);
  assert.deepEqual(calls.map((c) => c[1]), [null, null, 'older', null, 'later']);
});

test('snapshot reader rejects missing/repeated cursors, page bounds, malformed messages and inactive source', async () => {
  for (const response of [
    { messages: [message('1.0', 'partial')], has_more: true },
    { messages: [message('1.0', 'loop')], has_more: true, response_metadata: { next_cursor: 'same' } },
    { messages: [{ type: 'message', ts: 'malformed' }] },
  ]) {
    await assert.rejects(readSlackConversation({ token, conversationId: channel, fetchImpl: async (url) => url.endsWith('conversations.info')
      ? ok({ channel: { id: channel, is_member: true } }) : ok(response) }), (e) => ['SLACK_POLL_INCOMPLETE', 'SLACK_RESPONSE_INVALID'].includes(e.code));
  }
  await assert.rejects(readSlackConversation({ token, conversationId: channel, limits: { pages: 1, messages: 3000, threads: 50 }, fetchImpl: async (url) => url.endsWith('conversations.info')
    ? ok({ channel: { id: channel, is_member: true } }) : ok({ messages: [message('1.0', 'old', { reply_count: 1 })] }) }), { code: 'SLACK_SNAPSHOT_BOUND' });
  for (const inactive of [{ is_archived: true }, { is_member: false }]) {
    await assert.rejects(readSlackConversation({ token, conversationId: channel, fetchImpl: async () => ok({ channel: { id: channel, ...inactive } }) }), { code: 'SLACK_CONVERSATION_INACTIVE' });
  }
});

test('doctor reads the exact complete source without state or handler effects', async (t) => {
  const f = fixture(t, [message('1.0', 'baseline')]);
  assert.equal((await doctor(f.options)).messageCount, 1);
  assert.equal(f.events.length, 0);
});


test('slow source scans start the quiet window at observed completion', async (t) => {
  const f = fixture(t); await seedMonitor(f.options); f.advance(30);
  await f.run({ readSnapshot: async () => { f.advance(90); return [message('1.0', 'new')]; } });
  assert.equal(f.state().lastChangeAt, '2026-10-30T10:02:00.000Z');
  f.advance(59); await f.run({ readSnapshot: async () => [message('1.0', 'new')] });
  assert.equal(f.events.length, 0);
  f.advance(1); await f.run({ readSnapshot: async () => [message('1.0', 'new')] });
  assert.equal(f.events.length, 1);
});

test('static handler receives source only on stdin, with no credential environment or shell interpolation', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  const text = 'untrusted $(touch should-never-exist) `source` ; exit';
  f.advance(30); f.messages([message('1.0', text)]); await f.run(); f.advance(60); await f.run();
  const script = path.join(f.dir, 'static handler.mjs');
  const captured = path.join(f.dir, 'captured.json');
  writePrivateText(script, `import { readFileSync, writeFileSync } from 'node:fs';
const event = JSON.parse(readFileSync(0, 'utf8'));
writeFileSync(${JSON.stringify(captured)}, JSON.stringify({ event, argv: process.argv.slice(2), env: Object.keys(process.env) }));
process.stdout.write(JSON.stringify({ status: 'complete', code: 'HANDLER_CHECKED' }));
`);
  const result = await invokeHandler(f.events[0], { ...config, handler: { command: [process.execPath, script], cwd: f.dir } });
  assert.equal(result.status, 'complete');
  const seen = JSON.parse(readFileSync(captured));
  assert.deepEqual(seen.argv, []);
  assert.equal(seen.event.messages[0].text, text);
  // macOS may inject its own text-encoding metadata into the child.
  assert.equal(seen.env.every((key) => ['HOME', 'PATH', '__CF_USER_TEXT_ENCODING'].includes(key)), true);
});


test('explicit API removal durably disables a snapshot subscription at metadata, history or reply reads without advancing or dispatching', async (t) => {
  for (const removedMethod of ['conversations.info', 'conversations.history', 'conversations.replies']) {
    const f = fixture(t, [message('1.0', 'baseline parent')]);
    await seedMonitor(f.options);
    f.advance(30); f.messages([message('1.0', 'baseline parent'), message('2.0', 'pending before removal')]); await f.run();
    const before = f.state();
    f.advance(60);
    const result = await f.run({ readSnapshot: readSlackConversation, fetchImpl: async (url) => {
      const method = url.split('/').at(-1);
      if (method === removedMethod) return { ok: true, status: 200, json: async () => ({ ok: false, error: 'not_in_channel' }) };
      if (method === 'conversations.info') return ok({ channel: { id: channel, is_member: true } });
      return ok({ messages: [message('1.0', 'changed during incomplete scan', { reply_count: 1 }), message('3.0', 'new but incomplete')] });
    } });
    assert.equal(result.status, 'disabled', removedMethod);
    assert.equal(result.code, 'SLACK_CONVERSATION_INACTIVE', removedMethod);
    assert.deepEqual(f.state(), { ...before, disabled: true }, removedMethod);
    assert.equal(f.events.length, 0, removedMethod);
    assert.equal((await f.run({ inspect: async () => { throw new Error('disabled subscription must not call Slack'); } })).status, 'disabled');
  }
});

test('snapshot missing scopes or ambiguous missing conversation never imply removal', async (t) => {
  for (const error of ['missing_scope', 'channel_not_found']) {
    const f = fixture(t, [message('1.0', 'baseline')]); await seedMonitor(f.options);
    const before = f.state(); f.advance(60);
    await assert.rejects(f.run({ readSnapshot: readSlackConversation, fetchImpl: async () => ({ ok: true, status: 200,
      json: async () => ({ ok: false, error }) }) }), { code: 'SLACK_SCOPE_FAILED' });
    assert.deepEqual(f.state(), before);
    assert.equal(f.events.length, 0);
  }
});


test('real handler preserves uncertain delivery while unrelated later activity completes', async (t) => {
  const f = fixture(t);
  const script = path.join(f.dir, 'outcome-handler.mjs');
  const callsFile = path.join(f.dir, 'handler-calls.jsonl');
  writePrivateText(script, `import { appendFileSync, readFileSync } from 'node:fs';
const event = JSON.parse(readFileSync(0, 'utf8'));
const changed = event.messages.find((m) => event.changed.some((c) => c.ts === m.ts && c.version === m.version));
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ text: changed.text, eventId: event.eventId }) + String.fromCharCode(10));
if (changed.text === 'uncertain') process.exit(1);
process.stdout.write(JSON.stringify({ status: 'complete', code: changed.text === 'quarantine' ? 'SCREEN_REJECTED' : 'CAPTURED' }));
`);
  f.options.config = { ...config, handler: { command: [process.execPath, script], cwd: f.dir } };
  const configPath = path.join(f.dir, 'config.json');
  writePrivateJson(configPath, f.options.config);
  await seedMonitor(f.options);
  assert.equal(safeStatus(f.options).lastOutcomeCode, null);
  const messages = [];
  const flush = async (text) => {
    f.advance(30); messages.push(message(`${messages.length + 1}.0`, text)); f.messages([...messages]);
    await f.run({ handle: invokeHandler });
    f.advance(60);
    return f.run({ handle: invokeHandler });
  };
  const quarantined = await flush('quarantine');
  assert.equal(quarantined.status, 'idle');
  assert.equal(quarantined.lastOutcomeCode, 'SCREEN_REJECTED');
  assert.equal(quarantined.terminalCount, 1);
  assert.equal(f.state().lastOutcomeCode, 'SCREEN_REJECTED');
  const cliStatus = conversationStatus({ ...f.options, configPath, healthPath: path.join(f.dir, 'health.json'),
    instance: 'test-group', label: 'org.localautomation.local-automation.slack.test-group' }, { now: f.options.now });
  assert.equal(cliStatus.lastOutcomeCode, 'SCREEN_REJECTED');
  assert.equal(JSON.stringify(cliStatus).includes('quarantine'), false);
  const legitimate = await flush('legitimate');
  assert.equal(legitimate.status, 'idle');
  assert.equal(legitimate.lastOutcomeCode, 'CAPTURED');
  assert.equal(legitimate.terminalCount, 2);
  const uncertain = await flush('uncertain');
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(uncertain.code, 'SLACK_BATCH_HANDLER_EXITED');
  assert.equal(uncertain.lastOutcomeCode, 'CAPTURED');
  const blocked = await flush('later activity');
  assert.equal(blocked.status, 'uncertain');
  assert.equal(blocked.pendingChangeCount, 0);
  assert.equal(blocked.unresolvedCount, 1);
  assert.equal(blocked.terminalCount, 3);
  const calls = readFileSync(callsFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map((c) => c.text), ['quarantine', 'legitimate', 'uncertain', 'later activity']);
  assert.notEqual(calls[0].eventId, calls[1].eventId);
});

test('last completed outcome accepts only sanitized codes and clears when completion has no code', async (t) => {
  const f = fixture(t); await seedMonitor(f.options);
  f.advance(30); f.messages([message('1.0', 'new')]); await f.run(); f.advance(60);
  const completed = await f.run({ handle: async () => ({ status: 'complete', code: 'GENERIC_OUTCOME_42' }) });
  assert.equal(completed.lastOutcomeCode, 'GENERIC_OUTCOME_42');
  f.advance(30); f.messages([message('1.0', 'new'), message('2.0', 'later')]); await f.run(); f.advance(60);
  assert.equal((await f.run()).lastOutcomeCode, null);
  const state = f.state(); state.lastOutcomeCode = 'unsafe source text'; writePrivateJson(f.options.statePath, state);
  assert.throws(() => safeStatus(f.options), { code: 'SLACK_BATCH_STATE_INVALID' });
});
