import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireProcessLock, writePrivateJson } from '../core/private-state.mjs';
import { doctor, enqueueMessage, intervalsFor, invokeHandler, reconcileEvent, resumeSeed, retryFailedEvent, runMonitor, safeStatus, seedMonitor, validateConfig, validateEvent } from '../connectors/gmail/monitor.mjs';

const receipt = 'a'.repeat(64);
function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gmail-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { schemaVersion: 1, subscriptionId: 'project/mail', account: 'owner@example.test', pollIntervalSeconds: 60,
    handler: { command: [process.execPath, '/tmp/project-handler.mjs'], cwd: '/tmp' } };
  let clock = Date.parse('2026-10-20T12:00:00.500Z');
  let ids = [];
  let calls = [];
  const options = { config, statePath: path.join(dir, 'state.json'), lockPath: path.join(dir, 'run.lock'),
    now: () => clock, checkAccount: async () => {}, readIds: async () => ids,
    handle: async (event) => { calls.push(event); return { status: 'complete' }; } };
  return { dir, config, options, calls, setIds: (value) => { ids = value; }, setTime: (value) => { clock = Date.parse(value); },
    state: () => JSON.parse(readFileSync(options.statePath, 'utf8')) };
}

test('strict config keeps account private and requires absolute static node/script arguments', () => {
  const c = { schemaVersion: 1, subscriptionId: 'p/mail', account: 'a@b.test', pollIntervalSeconds: 60,
    handler: { command: ['/usr/bin/node', '/tmp/handler.mjs'], cwd: '/tmp' } };
  assert.deepEqual(validateConfig(c), c);
  for (const bad of [{ ...c, unexpected: true }, { ...c, pollIntervalSeconds: 30 }, { ...c, account: 'a\n@b.test' },
    { ...c, handler: { ...c.handler, command: ['node', '/tmp/a'] } }, { ...c, handler: { ...c.handler, command: ['/bin/sh', '-c', 'mail text'] } }]) {
    assert.throws(() => validateConfig(bad), { code: 'INVALID_GMAIL_CONFIG' });
  }
});
test('doctor does not seed and a seed records activation before reads without swallowing race arrivals', async (t) => {
  const f = fixture(t);
  await doctor(f.options);
  assert.throws(f.state);
  f.options.checkAccount = async () => {
    assert.equal(f.state().activatedAt, '2026-10-20T12:00:00.500Z');
    assert.equal(f.state().ready, false);
  };
  f.setIds(['a']);
  await seedMonitor(f.options);
  assert.equal(f.state().seen.length, 0);
  f.options.checkAccount = async () => {};
  await runMonitor(f.options);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].messageId, 'a');
  assert.equal(f.calls[0].activatedAt, '2026-10-20T12:00:00.500Z');
  assert.equal(f.calls[0].createdAt, '2026-10-20T12:00:00.500Z');
  assert.equal(statSync(f.options.statePath).mode & 0o777, 0o600);
  assert.equal(statSync(f.dir).mode & 0o777, 0o700);
  await assert.rejects(seedMonitor(f.options), { code: 'GMAIL_ALREADY_SEEDED' });
});
test('failed account proof leaves activation saved but cannot dispatch or reseed', async (t) => {
  const f = fixture(t);
  f.options.checkAccount = async () => { throw Object.assign(new Error(), { code: 'GMAIL_ACCOUNT_MISMATCH' }); };
  await assert.rejects(seedMonitor(f.options), { code: 'GMAIL_ACCOUNT_MISMATCH' });
  assert.equal(safeStatus(f.options).status, 'initializing');
  await assert.rejects(runMonitor(f.options), { code: 'GMAIL_SEED_INCOMPLETE' });
  await assert.rejects(seedMonitor(f.options), { code: 'GMAIL_ALREADY_SEEDED' });
  assert.equal(f.calls.length, 0);
});
test('historical query starts at activation second and duplicates never replay', async (t) => {
  const f = fixture(t);
  let interval;
  f.options.readIds = async (input) => { interval = input; return []; };
  await seedMonitor(f.options);
  assert.equal(interval.after, Math.floor(Date.parse(f.state().activatedAt) / 1000) - 1);
  f.options.readIds = async () => ['a'];
  await runMonitor(f.options);
  await runMonitor(f.options);
  enqueueMessage({ ...f.options, messageId: 'a' });
  assert.equal(f.calls.length, 1);
  assert.equal(f.state().terminalCount, 1);
  assert.deepEqual(f.state().seen, ['a']);
  assert.equal(JSON.stringify(safeStatus(f.options)).includes(f.config.account), false);
});
test('older buckets are reconciled indefinitely, recovering delayed indexing after a long sleep', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.setTime('2026-10-25T12:00:00.000Z');
  const olderDays = [];
  f.options.readIds = async (interval) => {
    olderDays.push(interval.after);
    return interval.after === Date.parse('2026-10-21T00:00:00.000Z') / 1000 - 1 ? ['de1a'] : [];
  };
  for (let i = 0; i < 9; i++) await runMonitor(f.options);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].messageId, 'de1a');
  assert(olderDays.filter((value) => value === Date.parse('2026-10-21T00:00:00.000Z') / 1000 - 1).length >= 2);
  assert.equal(intervalsFor(f.state(), '2026-10-25T12:00:00.000Z').intervals.length, 2);
});
test('incomplete second bucket, bounds and clock rollback do not advance state or start delivery', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  const before = readFileSync(f.options.statePath, 'utf8');
  f.setTime('2026-10-25T12:00:00.000Z');
  let count = 0;
  f.options.readIds = async () => { if (++count === 2) throw new Error('incomplete'); return ['a']; };
  await assert.rejects(runMonitor(f.options));
  assert.equal(readFileSync(f.options.statePath, 'utf8'), before);
  f.options.readIds = async () => Array.from({ length: 501 }, (_, i) => i.toString(16));
  await assert.rejects(runMonitor(f.options), { code: 'GMAIL_QUEUE_FULL' });
  assert.equal(readFileSync(f.options.statePath, 'utf8'), before);
  f.setTime('2026-10-19T12:00:00.000Z');
  await assert.rejects(runMonitor(f.options), { code: 'GMAIL_CLOCK_ROLLBACK' });
  assert.throws(() => enqueueMessage({ ...f.options, messageId: 'b' }), { code: 'GMAIL_CLOCK_ROLLBACK' });
  assert.equal(readFileSync(f.options.statePath, 'utf8'), before);
  assert.equal(f.calls.length, 0);
});
test('configuration changes and overlapping polls block state reuse', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  assert.throws(() => safeStatus({ ...f.options, config: { ...f.config, account: 'other@example.test' } }), { code: 'GMAIL_STATE_INVALID' });
  const release = acquireProcessLock(f.options.lockPath);
  assert.equal((await runMonitor(f.options)).code, 'GMAIL_POLL_BUSY');
  assert.equal(enqueueMessage({ ...f.options, messageId: 'a' }).code, 'GMAIL_POLL_BUSY');
  release();
});
test('running receipt is reconciled serially while polling keeps queueing later mail', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.setIds(['a']);
  f.options.handle = async (event) => {
    f.calls.push(event);
    validateEvent(event, f.config);
    assert.equal(f.state().queue[0].delivery.status, 'uncertain');
    return { status: 'running', receipt };
  };
  await runMonitor(f.options);
  f.setIds(['a', 'b']);
  await runMonitor(f.options);
  assert.equal(f.state().queue.length, 2);
  assert.equal(f.calls[1].delivery.receipt, receipt);
  assert.equal(f.calls[1].delivery.status, 'running');
  assert.equal(f.calls[1].delivery.attempts, 1);
  f.options.handle = async (event) => { f.calls.push(event); return { status: 'complete', receipt: event.messageId === 'a' ? receipt : undefined, code: 'PROJECT_REJECTED' }; };
  await runMonitor(f.options);
  assert.equal(f.state().queue[0].event.messageId, 'b');
  await runMonitor(f.options);
  assert.equal(f.state().terminalCount, 2);
  assert.equal(JSON.parse(readFileSync(`${f.options.statePath}.receipts/a.json`)).code, 'PROJECT_REJECTED');
});
test('crash, invalid output and changed running receipts block replay despite later polls', async (t) => {
  for (const handler of [async () => { throw new Error('lost'); }, async () => ({ status: 'running' }), async () => ({ status: 'complete', text: 'unsafe' })]) {
    const f = fixture(t);
    await seedMonitor(f.options);
    f.setIds(['a']);
    let deliveries = 0;
    f.options.handle = async () => { deliveries++; return handler(); };
    await runMonitor(f.options);
    await runMonitor(f.options);
    assert.equal(deliveries, 1);
    assert.equal(safeStatus(f.options).status, 'uncertain');
    assert.throws(() => retryFailedEvent({ ...f.options, messageId: 'a' }), { code: 'GMAIL_RETRY_NOT_AVAILABLE' });
  }
  const f = fixture(t);
  await seedMonitor(f.options);
  f.setIds(['a']);
  f.options.handle = async () => ({ status: 'running', receipt });
  await runMonitor(f.options);
  f.options.handle = async () => ({ status: 'complete', receipt: 'b'.repeat(64) });
  await runMonitor(f.options);
  assert.equal(safeStatus(f.options).status, 'uncertain');
});
test('explicit failure has three bounded attempts and retry requires the exact exhausted message', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  enqueueMessage({ ...f.options, messageId: 'ca1' });
  f.options.handle = async () => { f.calls.push(true); return { status: 'failed', code: 'KNOWN_FAILURE' }; };
  await runMonitor(f.options);
  f.setTime('2026-10-20T12:01:01.000Z');
  await runMonitor(f.options);
  f.setTime('2026-10-20T12:03:02.000Z');
  await runMonitor(f.options);
  f.setTime('2026-10-20T12:30:00.000Z');
  await runMonitor(f.options);
  assert.equal(f.calls.length, 3);
  assert.throws(() => retryFailedEvent({ ...f.options, messageId: 'bad' }), { code: 'GMAIL_RETRY_NOT_AVAILABLE' });
  assert.equal(retryFailedEvent({ ...f.options, messageId: 'ca1' }).status, 'queued');
});
test('busy handler does not consume attempts and uncertainty persisted before a simulated crash cannot replay', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.setIds(['a']);
  f.options.handle = async () => ({ status: 'busy' });
  assert.equal((await runMonitor(f.options)).attempts, 0);
  const state = f.state();
  Object.assign(state.queue[0].delivery, { status: 'uncertain', attempts: 1 });
  writePrivateJson(f.options.statePath, state);
  f.options.handle = async () => { throw new Error('must not be called'); };
  assert.equal((await runMonitor(f.options)).status, 'uncertain');
});

test('a frozen rotation horizon revisits old days even when the Mac wakes once per day', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  const firstAfter = Math.floor(Date.parse(f.state().activatedAt) / 1000) - 1;
  const older = [];
  for (let day = 21; day <= 29; day++) {
    f.setTime(`2026-10-${day}T12:00:00.000Z`);
    let read = 0;
    f.options.readIds = async (interval) => {
      if (++read === 2) older.push(interval.after);
      return interval.after === firstAfter && day >= 26 ? ['dead'] : [];
    };
    await runMonitor(f.options);
  }
  assert(older.filter((value) => value === firstAfter).length >= 3);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].messageId, 'dead');
});

test('static process handler receives the event on stdin; invalid output stays uncertain', async (t) => {
  const f = fixture(t);
  const script = path.join(f.dir, 'handler.mjs');
  const config = { ...f.config, handler: { command: [process.execPath, script], cwd: f.dir } };
  const event = { schemaVersion: 1, source: 'gmail', eventId: 'gmail:project/mail:a', subscriptionId: 'project/mail',
    account: f.config.account, messageId: 'a', activatedAt: '2026-10-20T12:00:00.500Z', createdAt: '2026-10-20T12:00:00.500Z',
    delivery: { status: 'queued', attempts: 1, receipt: null, nextAttemptAt: null, code: null } };
  writeFileSync(script, `let input = ''; for await (const chunk of process.stdin) input += chunk;
const event = JSON.parse(input);
console.error('private handler diagnostics');
console.log(JSON.stringify({ status: event.messageId === 'a' ? 'complete' : 'failed', code: 'CHECKED' }));`);
  assert.deepEqual(await invokeHandler(event, config), { status: 'complete', code: 'CHECKED' });
  writeFileSync(script, "process.stdout.write('bad output');");
  await assert.rejects(invokeHandler(event, config), { code: 'GMAIL_HANDLER_UNCERTAIN' });
  assert.deepEqual(await invokeHandler(event, { ...config, handler: { ...config.handler, command: ['/no/such/node', script] } }),
    { status: 'failed', code: 'GMAIL_HANDLER_START_FAILED' });
});

test('receipt-only reconcile recovers a transient running check without redelivering fresh work', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.setIds(['a']);
  const delivered = [];
  f.options.handle = async (event) => { delivered.push(event); return { status: 'running', receipt }; };
  await runMonitor(f.options);
  f.options.handle = async (event) => { delivered.push(event); throw new Error('transient receipt read'); };
  await runMonitor(f.options);
  assert.equal(safeStatus(f.options).status, 'uncertain');
  await runMonitor(f.options);
  assert.equal(delivered.length, 2);
  await assert.rejects(reconcileEvent({ ...f.options, messageId: 'b' }), { code: 'GMAIL_RECONCILE_NOT_AVAILABLE' });
  for (const result of [{ status: 'busy' }, { status: 'failed', code: 'TRANSIENT' }]) {
    f.options.handle = async (event) => { delivered.push(event); return result; };
    const resultStatus = await reconcileEvent({ ...f.options, messageId: 'a' });
    assert.equal(resultStatus.status, 'uncertain');
    assert.equal(resultStatus.activeReceipt, receipt);
    assert.equal(resultStatus.attempts, 1);
  }
  f.options.handle = async (event) => { delivered.push(event); return { status: 'complete', receipt }; };
  assert.equal((await reconcileEvent({ ...f.options, messageId: 'a' })).status, 'idle');
  assert.equal(f.state().terminalCount, 1);
  assert.equal(delivered[0].delivery.status, 'queued');
  for (const event of delivered.slice(1)) {
    assert.equal(event.delivery.status, 'running');
    assert.equal(event.delivery.receipt, receipt);
    assert.equal(event.delivery.attempts, 1);
    validateEvent(event, f.config);
  }
  await runMonitor(f.options);
  assert.equal(f.state().terminalCount, 1);
});
test('uncertain original invocation without a saved receipt cannot reconcile', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.setIds(['a']);
  let calls = 0;
  f.options.handle = async () => { calls++; throw new Error('original outcome unknown'); };
  await runMonitor(f.options);
  await assert.rejects(reconcileEvent({ ...f.options, messageId: 'a' }), { code: 'GMAIL_RECONCILE_NOT_AVAILABLE' });
  assert.equal(calls, 1);
  assert.equal(safeStatus(f.options).status, 'uncertain');
});
test('a full queue checks active completion before adding a newly observed ID', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  const state = f.state();
  state.seen = Array.from({ length: 500 }, (_, i) => (i + 1000).toString(16));
  state.queue = state.seen.map((messageId) => ({ event: { schemaVersion: 1, source: 'gmail',
    eventId: `gmail:project/mail:${messageId}`, subscriptionId: f.config.subscriptionId, account: f.config.account,
    messageId, activatedAt: state.activatedAt, createdAt: state.activatedAt },
    delivery: { status: 'queued', attempts: 0, receipt: null, nextAttemptAt: null, code: null } }));
  state.queue[0].delivery = { status: 'running', attempts: 1, receipt, nextAttemptAt: null, code: null };
  writePrivateJson(f.options.statePath, state);
  f.options.handle = async (event) => { f.calls.push(event); return { status: 'complete', receipt }; };
  f.setIds(['ffff']);
  await runMonitor(f.options);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].delivery.status, 'running');
  assert.equal(f.state().queue.length, 500);
  assert.equal(f.state().seen.length, 501);
  assert.equal(f.state().terminalCount, 1);
  assert.equal(f.state().queue.at(-1).event.messageId, 'ffff');
});
test('overflow drains completed work but never marks partially enqueued source IDs seen', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  const state = f.state();
  state.seen = Array.from({ length: 500 }, (_, i) => (i + 1000).toString(16));
  state.queue = state.seen.map((messageId) => ({ event: { schemaVersion: 1, source: 'gmail',
    eventId: `gmail:project/mail:${messageId}`, subscriptionId: f.config.subscriptionId, account: f.config.account,
    messageId, activatedAt: state.activatedAt, createdAt: state.activatedAt },
    delivery: { status: 'queued', attempts: 0, receipt: null, nextAttemptAt: null, code: null } }));
  writePrivateJson(f.options.statePath, state);
  f.setIds(['fffe', 'ffff']);
  await assert.rejects(runMonitor(f.options), { code: 'GMAIL_QUEUE_FULL' });
  assert.equal(f.state().queue.length, 499);
  assert.equal(f.state().terminalCount, 1);
  assert.equal(f.state().seen.includes('fffe'), false);
  assert.equal(f.state().seen.includes('ffff'), false);
  assert.equal(f.state().lastSuccessfulPollAt, state.lastSuccessfulPollAt);
  await runMonitor(f.options);
  assert.equal(f.state().queue.length, 500);
  assert.equal(f.state().terminalCount, 2);
  assert(f.state().seen.includes('fffe'));
  assert(f.state().seen.includes('ffff'));
});
test('resume-seed re-proves source while preserving original activation and racing IDs', async (t) => {
  const f = fixture(t);
  f.options.readIds = async () => { throw new Error('transient source failure'); };
  await assert.rejects(seedMonitor(f.options));
  const original = f.state().activatedAt;
  f.setTime('2026-10-21T12:00:00.000Z');
  let reads = [];
  f.options.readIds = async (interval) => { reads.push(interval); return ['a']; };
  await resumeSeed(f.options);
  assert.equal(reads.length, 2);
  assert.equal(reads[1].after, Math.floor(Date.parse(original) / 1000) - 1);
  assert.equal(f.state().activatedAt, original);
  assert.equal(f.state().ready, true);
  assert.deepEqual(f.state().seen, []);
  await runMonitor(f.options);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].activatedAt, original);
  assert.equal(f.calls[0].messageId, 'a');
  await assert.rejects(resumeSeed(f.options), { code: 'GMAIL_SEED_RESUME_NOT_AVAILABLE' });
});

test('resume-seed rejects same-day clock rollback without poisoning incomplete activation state', async (t) => {
  const f = fixture(t);
  f.options.checkAccount = async () => { throw new Error('transient initial account proof'); };
  await assert.rejects(seedMonitor(f.options));
  const before = readFileSync(f.options.statePath, 'utf8');
  f.setTime('2026-10-20T12:00:00.000Z');
  f.options.checkAccount = async () => { throw new Error('must reject rollback before provider read'); };
  await assert.rejects(resumeSeed(f.options), { code: 'GMAIL_CLOCK_ROLLBACK' });
  assert.equal(readFileSync(f.options.statePath, 'utf8'), before);
  assert.equal(safeStatus(f.options).status, 'initializing');
});


test('a query is optional trusted configuration and source operations bind it to the same activation', async (t) => {
  const f = fixture(t);
  const query = 'from:me to:me subject:"Reminder:"';
  f.options.config = { ...f.config, query };
  assert.equal(validateConfig(f.options.config).query, query);
  assert.equal(Object.hasOwn(validateConfig(f.config), 'query'), false);
  for (const bad of [undefined, null, '', 'x'.repeat(1025), 'from:me\n', ') OR in:trash (']) {
    assert.throws(() => validateConfig({ ...f.config, query: bad }), { code: 'INVALID_GMAIL_CONFIG' });
  }
  const intervals = [];
  f.options.readIds = async (interval) => { intervals.push(interval); return ['a']; };
  await doctor(f.options);
  await seedMonitor(f.options);
  await runMonitor(f.options);
  assert(intervals.every((interval) => interval.query === query));
  assert(intervals.every((interval) => interval.after === Math.floor(Date.parse(f.state().activatedAt) / 1000) - 1));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].activatedAt, f.state().activatedAt);
  assert(!Object.hasOwn(f.calls[0], 'query'));
  await assert.rejects(runMonitor({ ...f.options, config: { ...f.options.config, query: 'from:other' } }), { code: 'GMAIL_STATE_INVALID' });
});
