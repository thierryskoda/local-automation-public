import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import test, { mock } from 'node:test';

import { canonicalizeRows, invokeHandler, LIMITS, reconcileEvent, retryFailedEvent, runMonitor, safeStatus,
  seedMonitor, validateConfig } from '../connectors/sheets/monitor.mjs';
import { acquireProcessLock, writePrivateJson } from '../core/private-state.mjs';

function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'sheets-monitor-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = { schemaVersion: 1, subscriptionId: 'project/clients', spreadsheetId: 'sheet-private-id',
    sheetId: 42, sheetName: 'Tracker', headers: ['Client', 'Feedback', 'Mockup link'],
    inputHeaders: ['Client', 'Feedback'], keyHeader: 'Client', pollIntervalSeconds: 30, settleSeconds: 30,
    handler: { command: [process.execPath, '-e', 'process.stdin.resume()'], cwd: directory } };
  let milliseconds = Date.parse('2026-10-27T16:00:00Z');
  let source = { sheetId: 42, title: 'Tracker', rows: [config.headers, ['Alpha', 'first', 'private-output']] };
  const events = [];
  let handler = (event) => { events.push(event); return { status: 'complete' }; };
  const options = { config, statePath: path.join(directory, 'state.json'), lockPath: path.join(directory, 'run.lock'),
    readRows: () => structuredClone(source), now: () => milliseconds, handle: (event) => handler(event) };
  return { options, config, events, state: () => JSON.parse(readFileSync(options.statePath, 'utf8')),
    text: () => readFileSync(options.statePath, 'utf8'),
    advance: (seconds = 30) => { milliseconds += seconds * 1000; },
    rows: (rows) => { source.rows = [config.headers, ...rows]; },
    source: (next) => { source = next; }, handler: (next) => { handler = next; } };
}

async function observeAndSettle(fixture) {
  await runMonitor(fixture.options);
  fixture.advance();
  return runMonitor(fixture.options);
}

test('seed is private and never replays historical rows; repeated seed fails closed', async (t) => {
  const f = fixture(t);
  assert.equal((await seedMonitor(f.options)).status, 'idle');
  assert.equal((await runMonitor(f.options)).status, 'idle');
  assert.equal(f.events.length, 0);
  assert.equal(f.state().sequence, 0);
  assert.equal(statSync(f.options.statePath).mode & 0o777, 0o600);
  assert.equal(f.text().includes('private-output'), false);
  await assert.rejects(seedMonitor(f.options), { code: 'SHEETS_ALREADY_SEEDED' });
});

test('new, edited and removed client rows produce bounded selected before/after data', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.rows([['Alpha', 'edited', 'output-secret'], ['Beta', 'new', '']]);
  assert.equal((await runMonitor(f.options)).status, 'pending');
  assert.equal(f.events.length, 0);
  f.advance();
  await runMonitor(f.options);
  assert.deepEqual(f.events[0].changes, [
    { key: 'alpha', before: { Client: 'Alpha', Feedback: 'first' }, after: { Client: 'Alpha', Feedback: 'edited' } },
    { key: 'beta', before: null, after: { Client: 'Beta', Feedback: 'new' } },
  ]);
  assert.equal(JSON.stringify(f.events).includes('output-secret'), false);
  f.rows([['Beta', 'new', '']]);
  await observeAndSettle(f);
  assert.deepEqual(f.events[1].changes, [
    { key: 'alpha', before: { Client: 'Alpha', Feedback: 'edited' }, after: null },
  ]);
  assert.equal(f.state().terminal[0].delivery, 'accepted');
  assert.equal(f.state().terminal[0].outcome, 'complete');
  assert.equal(JSON.stringify(f.state().terminal).includes('Alpha'), false);
});

test('sorting, output links, tab rename and column reordering do not wake a handler', async (t) => {
  const f = fixture(t);
  f.rows([['Beta', 'same', 'link'], ['Alpha', 'first', 'link']]);
  await seedMonitor(f.options);
  f.source({ sheetId: 42, title: 'Renamed tab', rows: [
    ['Extra', 'Feedback', 'Mockup link', 'Client'],
    ['unused', 'first', 'new link', 'Alpha'], ['unused', 'same', 'another link', 'Beta'],
  ] });
  await runMonitor(f.options);
  f.advance(60);
  assert.equal((await runMonitor(f.options)).sequence, 0);
  assert.equal(f.events.length, 0);
});

test('A to B to A creates distinct occurrences even when fingerprints repeat', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.rows([['Alpha', 'B', '']]);
  await observeAndSettle(f);
  f.rows([['Alpha', 'first', '']]);
  await observeAndSettle(f);
  assert.deepEqual(f.events.map((event) => event.sequence), [1, 2]);
  assert.notEqual(f.events[0].eventId, f.events[1].eventId);
  assert.equal(f.events[1].changes[0].after.Feedback, 'first');
});

test('duplicate normalized keys and incomplete reads do not advance any state', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  const before = f.text();
  f.advance();
  f.rows([[' Alpha ', 'one', ''], ['ＡＬＰＨＡ', 'two', '']]);
  await assert.rejects(runMonitor(f.options), { code: 'SHEETS_DUPLICATE_KEY' });
  assert.equal(f.text(), before);
  f.source({ sheetId: 43, title: 'Tracker', rows: [f.config.headers] });
  await assert.rejects(runMonitor(f.options), { code: 'SHEETS_SOURCE_INVALID' });
  assert.equal(f.text(), before);
  await assert.rejects(runMonitor({ ...f.options, readRows: () => { throw new Error('sensitive source error'); } }));
  assert.equal(f.text(), before);
});

test('concurrent polls acquire one handler and one cursor update', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.rows([['Alpha', 'changed', '']]);
  await runMonitor(f.options);
  f.advance();
  let release;
  let started;
  const began = new Promise((resolve) => { started = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  f.handler(async (event) => { f.events.push(event); started(); await wait; return { status: 'complete' }; });
  const first = runMonitor(f.options);
  await began;
  assert.equal((await runMonitor(f.options)).status, 'busy');
  release();
  await first;
  assert.equal(f.events.length, 1);
  assert.equal(f.state().terminal.length, 1);
});

test('running receipt checks do not create new attempts and pending changes coalesce to latest', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  let finish = false;
  f.handler((event) => {
    f.events.push(event);
    return finish ? { status: 'complete' } : { status: 'running', receipt: 'receipt-1' };
  });
  f.rows([['Alpha', 'B', '']]);
  await observeAndSettle(f);
  assert.equal(f.state().active.delivery.attempts, 1);
  f.rows([['Alpha', 'C', '']]);
  f.advance(); await runMonitor(f.options);
  f.rows([['Alpha', 'D', '']]);
  f.advance(); await runMonitor(f.options);
  assert.equal(f.state().pending.sequence, 3);
  assert.equal(f.state().active.event.sequence, 1);
  assert.equal(f.state().active.delivery.attempts, 1);
  assert.equal(f.events.at(-1).delivery.receipt, 'receipt-1');
  finish = true;
  f.advance(); await runMonitor(f.options);
  assert.equal(f.state().active, null);
  await runMonitor(f.options);
  assert.equal(f.events.at(-1).sequence, 3);
  assert.equal(f.events.at(-1).changes[0].before.Feedback, 'B');
  assert.equal(f.events.at(-1).changes[0].after.Feedback, 'D');
});

test('three failed attempts stop, retain active and newest input, and allow explicit retry', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.handler((event) => { f.events.push(event); return { status: 'failed', code: 'PROOF_FAILED' }; });
  f.rows([['Alpha', 'B', '']]);
  await observeAndSettle(f);
  await runMonitor(f.options);
  assert.equal(f.events.length, 1);
  f.rows([['Alpha', 'C', '']]);
  f.advance(); await runMonitor(f.options);
  assert.equal(f.events.length, 2);
  f.advance(); await runMonitor(f.options);
  assert.equal(f.events.length, 2);
  f.rows([['Alpha', 'D', '']]);
  f.advance(); await runMonitor(f.options);
  f.advance(1000); await runMonitor(f.options);
  assert.equal(f.events.length, 3);
  assert.equal(f.state().active.delivery.attempts, 3);
  assert.equal(f.state().observedRows[0].values[1], 'D');
  assert.equal(f.state().terminal.at(-1).outcome, 'failed');
  const failedState = f.text();
  assert.throws(() => retryFailedEvent({ ...f.options, eventId: 'sheets:project/clients:999' }),
    { code: 'SHEETS_RETRY_NOT_AVAILABLE' });
  assert.equal(f.text(), failedState);
  retryFailedEvent({ ...f.options, eventId: f.state().active.event.eventId });
  f.handler((event) => { f.events.push(event); return { status: 'complete' }; });
  await runMonitor(f.options);
  await runMonitor(f.options);
  assert.equal(f.events.at(-1).changes[0].after.Feedback, 'D');
  assert.equal(f.state().active, null);
  assert.equal(f.state().pending, null);
});

test('superseded unpublished work keeps the completed baseline and queues every latest change', async (t) => {
  const f = fixture(t);
  f.rows([['Alpha', 'first', ''], ['Beta', 'first', '']]);
  await seedMonitor(f.options);
  f.handler((event) => { f.events.push(event); return { status: 'running', receipt: 'unpublished-job' }; });
  f.rows([['Alpha', 'alpha-edit', ''], ['Beta', 'first', '']]);
  await observeAndSettle(f);
  const staleId = f.state().active.event.eventId;
  f.rows([['Alpha', 'alpha-edit', ''], ['Beta', 'beta-edit', '']]);
  f.handler((event) => { f.events.push(event); return { status: 'superseded', code: 'INPUT_CHANGED' }; });
  f.advance();
  assert.equal((await runMonitor(f.options)).status, 'pending');
  assert.equal(f.state().active, null);
  assert.equal(f.state().appliedRows[0].values[1], 'first');
  assert.equal(f.state().appliedRows[1].values[1], 'first');
  assert.equal(f.state().terminal.at(-1).outcome, 'superseded');
  assert.equal(f.state().terminal.at(-1).delivery, 'accepted');
  f.handler((event) => { f.events.push(event); return { status: 'complete' }; });
  f.advance();
  await runMonitor(f.options);
  const latest = f.events.at(-1);
  assert.notEqual(latest.eventId, staleId);
  assert.equal(latest.sequence, 2);
  assert.deepEqual(latest.changes, [
    { key: 'alpha', before: { Client: 'Alpha', Feedback: 'first' }, after: { Client: 'Alpha', Feedback: 'alpha-edit' } },
    { key: 'beta', before: { Client: 'Beta', Feedback: 'first' }, after: { Client: 'Beta', Feedback: 'beta-edit' } },
  ]);
  assert.equal(safeStatus(f.options).status, 'idle');
});

test('superseded before the poll observes newer input rechecks and preserves all unpublished changes', async (t) => {
  const f = fixture(t);
  f.rows([['Alpha', 'first', ''], ['Beta', 'first', '']]);
  await seedMonitor(f.options);
  f.handler((event) => { f.events.push(event); return { status: 'superseded' }; });
  f.rows([['Alpha', 'alpha-edit', ''], ['Beta', 'first', '']]);
  assert.equal((await observeAndSettle(f)).status, 'pending');
  assert.equal(f.state().appliedRows[0].values[1], 'first');
  assert.equal(f.state().active, null);
  const staleId = f.events[0].eventId;
  f.rows([['Alpha', 'alpha-edit', ''], ['Beta', 'beta-edit', '']]);
  f.handler((event) => { f.events.push(event); return { status: 'complete' }; });
  f.advance();
  await runMonitor(f.options);
  assert.equal(f.events.length, 1);
  f.advance();
  await runMonitor(f.options);
  assert.notEqual(f.events.at(-1).eventId, staleId);
  assert.deepEqual(f.events.at(-1).changes.map((change) => change.key), ['alpha', 'beta']);
  assert.deepEqual(f.events.at(-1).changes.map((change) => change.before.Feedback), ['first', 'first']);
  assert.deepEqual(f.state().appliedRows, f.state().observedRows);
});

test('repeated superseded responses stop after three jobs and resume when the observed source changes', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.handler((event) => { f.events.push(event); return { status: 'superseded' }; });
  f.rows([['Alpha', 'unpublished', '']]);
  await observeAndSettle(f);
  for (let index = 0; index < 8; index++) {
    f.advance(); await runMonitor(f.options);
  }
  assert.equal(f.events.length, 3);
  assert.equal(new Set(f.events.map((event) => event.eventId)).size, 3);
  assert.equal(safeStatus(f.options).status, 'blocked');
  assert.equal(safeStatus(f.options).code, 'SHEETS_REOBSERVATION_EXHAUSTED');
  assert.equal(f.state().appliedRows[0].values[1], 'first');
  f.rows([['Alpha', 'newly-observed', '']]);
  f.handler((event) => { f.events.push(event); return { status: 'complete' }; });
  await runMonitor(f.options);
  assert.equal(safeStatus(f.options).status, 'pending');
  f.advance(); await runMonitor(f.options);
  assert.equal(f.events.length, 4);
  assert.equal(safeStatus(f.options).status, 'idle');
  assert.equal(f.state().appliedRows[0].values[1], 'newly-observed');
});

for (const count of [6, 12]) {
  test(`${count} changed rows are delivered in bounded batches with unique ids and full-table revision`, async (t) => {
    const f = fixture(t);
    await seedMonitor(f.options);
    const rows = Array.from({ length: count }, (_, index) => [`Client ${String(index).padStart(2, '0')}`, 'new', '']);
    f.rows([['Alpha', 'first', ''], ...rows]);
    const expectedRevision = canonicalizeRows({ sheetId: 42, title: 'Tracker', rows: [f.config.headers,
      ['Alpha', 'first', ''], ...rows] }, f.config).fingerprint;
    await runMonitor(f.options);
    while (f.state().pending || f.state().active) {
      f.advance();
      await runMonitor(f.options);
    }
    assert.equal(f.events.length, Math.ceil(count / 5));
    assert.ok(f.events.every((event) => event.changes.length <= 5));
    assert.equal(new Set(f.events.map((event) => event.eventId)).size, f.events.length);
    assert.ok(f.events.every((event) => event.revisionSha256 === expectedRevision));
    assert.equal(f.events.flatMap((event) => event.changes).length, count);
    assert.deepEqual(f.state().appliedRows, f.state().observedRows);
    assert.equal(f.state().terminal.at(-1).outcome, 'complete');
  });
}

test('new source changes during an active batch do not advance or lose its undelivered rows', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  const rows = Array.from({ length: 12 }, (_, index) => [`Client ${String(index).padStart(2, '0')}`, 'initial', '']);
  f.rows([['Alpha', 'first', ''], ...rows]);
  let checking = false;
  f.handler((event) => {
    f.events.push(event);
    if (!checking) return { status: 'running', receipt: 'batch-1' };
    return { status: 'complete' };
  });
  await observeAndSettle(f);
  assert.equal(f.state().appliedRows.length, 1);
  assert.equal(f.state().active.event.changes.length, 5);
  rows[0][1] = 'changed-again';
  rows[11][1] = 'latest';
  rows.push(['Client 12', 'newer', '']);
  f.rows([['Alpha', 'first', ''], ...rows]);
  checking = true;
  f.advance();
  await runMonitor(f.options);
  assert.equal(f.state().appliedRows.length, 6);
  assert.equal(f.state().appliedRows.find((row) => row.key === 'client 00').values[1], 'initial');
  while (f.state().pending || f.state().active) {
    f.advance(); await runMonitor(f.options);
  }
  assert.ok(f.events.every((event) => event.changes.length <= 5));
  assert.deepEqual(f.state().appliedRows, f.state().observedRows);
  assert.equal(f.state().appliedRows.find((row) => row.key === 'client 00').values[1], 'changed-again');
  assert.equal(f.state().appliedRows.find((row) => row.key === 'client 11').values[1], 'latest');
  assert.equal(f.state().appliedRows.length, 14);
  const accepted = f.state().terminal.filter((entry) => entry.outcome === 'complete');
  assert.equal(new Set(accepted.map((entry) => entry.sequence)).size, accepted.length);
});

test('superseded first batch retains every unpublished change for later batches', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  const rows = Array.from({ length: 12 }, (_, index) => [`Client ${String(index).padStart(2, '0')}`, 'initial', '']);
  f.rows([['Alpha', 'first', ''], ...rows]);
  f.handler((event) => { f.events.push(event); return { status: 'running', receipt: 'stale-batch' }; });
  await observeAndSettle(f);
  const staleId = f.state().active.event.eventId;
  rows[11][1] = 'latest';
  f.rows([['Alpha', 'first', ''], ...rows]);
  f.handler(() => ({ status: 'superseded' }));
  f.advance(); await runMonitor(f.options);
  assert.equal(f.state().appliedRows.length, 1);
  f.handler((event) => { f.events.push(event); return { status: 'complete' }; });
  while (f.state().pending || f.state().active) {
    f.advance(); await runMonitor(f.options);
  }
  const completed = f.state().terminal.filter((entry) => entry.outcome === 'complete');
  assert.equal(completed.length, 3);
  assert.equal(completed.reduce((sum, entry) => sum + entry.changedCount, 0), 12);
  assert.ok(f.events.filter((event) => event.eventId !== staleId).every((event) => event.changes.length <= 5));
  assert.deepEqual(f.state().appliedRows, f.state().observedRows);
  assert.equal(f.state().appliedRows.at(-1).values[1], 'latest');
});

test('row replacements at the table limit remove old keys before adding new ones', async (t) => {
  const f = fixture(t);
  const rows = Array.from({ length: LIMITS.rows }, (_, index) => [`Zclient ${String(index).padStart(3, '0')}`, 'first', '']);
  f.rows(rows);
  await seedMonitor(f.options);
  f.rows([...rows.slice(6), ...Array.from({ length: 6 }, (_, index) => [`Aclient ${index}`, 'replacement', ''])]);
  await runMonitor(f.options);
  while (f.state().pending || f.state().active) {
    f.advance(); await runMonitor(f.options);
    assert.ok(f.state().appliedRows.length <= LIMITS.rows);
  }
  assert.ok(f.events[0].changes.every((change) => change.after === null));
  assert.equal(f.state().appliedRows.length, LIMITS.rows);
  assert.equal(safeStatus(f.options).status, 'idle');
});

test('shrinking edits precede growing edits so partial batches respect the selected text limit', async (t) => {
  const f = fixture(t);
  const rows = Array.from({ length: 20 }, (_, index) => [`Client ${String(index).padStart(2, '0')}`, 'x'.repeat(4900), '']);
  f.rows(rows);
  await seedMonitor(f.options);
  for (let index = 0; index < 6; index++) rows[index][1] = 'x'.repeat(5400);
  rows[19][1] = 'x'.repeat(1900);
  f.rows(rows);
  await runMonitor(f.options);
  while (f.state().pending || f.state().active) {
    f.advance(); await runMonitor(f.options);
    assert.equal(safeStatus(f.options).code, null);
  }
  assert.equal(f.events.length, 2);
  assert.equal(f.events[0].changes[0].key, 'client 19');
  assert.deepEqual(f.state().appliedRows, f.state().observedRows);
});

test('uncertain callback failure is persisted and never automatically replays', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  let calls = 0;
  f.handler(() => { calls++; throw new Error('secret source body'); });
  f.rows([['Alpha', 'B', '']]);
  const result = await observeAndSettle(f);
  assert.equal(result.status, 'uncertain');
  assert.equal(result.code, 'SHEETS_DELIVERY_UNCERTAIN');
  f.advance(1000); await runMonitor(f.options);
  assert.equal(calls, 1);
  assert.equal(f.text().includes('secret source body'), false);
  assert.throws(() => retryFailedEvent(f.options), { code: 'SHEETS_RETRY_NOT_AVAILABLE' });
});

test('busy is not a failed attempt; completion needs an explicit outcome', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  f.handler(() => ({ status: 'busy', receipt: 'not-an-accepted-delivery' }));
  f.rows([['Alpha', 'B', '']]);
  await observeAndSettle(f);
  assert.equal(f.state().active.delivery.attempts, 0);
  assert.equal(f.state().active.delivery.receipt, null);
  assert.equal(f.state().terminal.length, 0);
  f.handler(() => ({ status: 'running', receipt: 'checked-receipt' }));
  await runMonitor(f.options);
  assert.equal(f.state().terminal.length, 0);
});

test('changed scope or handler cannot reuse seeded state; corrupt state fails closed', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  for (const config of [
    { ...f.config, sheetId: 99 },
    { ...f.config, handler: { ...f.config.handler, command: [process.execPath, 'other-handler.mjs'] } },
  ]) await assert.rejects(runMonitor({ ...f.options, config }), { code: 'SHEETS_CONFIG_CHANGED' });
  const state = f.state();
  state.observedRows[0].key = 'forged';
  writePrivateJson(f.options.statePath, state);
  await assert.rejects(runMonitor(f.options), { code: 'SHEETS_STATE_INVALID' });
});

test('an existing seed without the optional reobservation counter starts at zero', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  const seeded = f.state();
  delete seeded.reobserveCount;
  writePrivateJson(f.options.statePath, seeded);
  const result = await runMonitor(f.options);
  assert.equal(result.status, 'idle');
  assert.equal(result.reobserveCount, 0);
  assert.equal(f.state().reobserveCount, 0);
  assert.equal(f.events.length, 0);
});

test('source bounds, required headers and strict config reject ambiguity', (t) => {
  const f = fixture(t);
  assert.throws(() => validateConfig({ ...f.config, token: 'secret' }), { code: 'INVALID_SHEETS_CONFIG' });
  assert.throws(() => validateConfig({ ...f.config, handler: { command: ['sh', '-c', 'oops'], cwd: '/tmp' } }),
    { code: 'INVALID_SHEETS_CONFIG' });
  for (const rows of [
    [['Client', 'Other'], ['Alpha', 'missing']],
    [f.config.headers, ...Array.from({ length: LIMITS.rows + 1 }, (_, i) => [`client-${i}`, '', ''])],
    [f.config.headers, ['Alpha', 'x'.repeat(LIMITS.cellCharacters + 1), '']],
  ]) assert.throws(() => canonicalizeRows({ sheetId: 42, title: 'Tracker', rows }, f.config));
});

test('status and retained terminal summaries never contain row bodies and history stays bounded', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  for (let index = 0; index < 53; index++) {
    f.rows([['Alpha', `private-body-${index}`, '']]);
    await observeAndSettle(f);
  }
  assert.equal(f.state().terminal.length, 50);
  const diagnostics = JSON.stringify({ status: safeStatus(f.options), terminal: f.state().terminal });
  assert.equal(diagnostics.includes('private-body'), false);
  assert.equal(diagnostics.includes('Alpha'), false);
});

test('static handler passes data through stdin without shell interpolation and checks JSON outcome', async (t) => {
  const f = fixture(t);
  const event = { eventId: 'sheets:project/clients:1', text: '$(touch /tmp/not-a-command); `id`', delivery: { receipt: null } };
  const command = [process.execPath, '-e',
    'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const e=JSON.parse(s);console.log(JSON.stringify({status:e.text.includes("touch")?"complete":"failed"}))})'];
  assert.deepEqual(await invokeHandler(event, { ...f.config, handler: { command, cwd: f.config.handler.cwd } }), { status: 'complete' });
  const noProof = [process.execPath, '-e', 'console.log("not a checked outcome")'];
  await assert.rejects(invokeHandler(event, { ...f.config, handler: { command: noProof, cwd: f.config.handler.cwd } }),
    { code: 'SHEETS_HANDLER_UNCERTAIN' });
  const tooMuchOutput = [process.execPath, '-e', `process.stdout.write('x'.repeat(${LIMITS.handlerStdoutBytes + 1}))`];
  await assert.rejects(invokeHandler(event, { ...f.config, handler: { command: tooMuchOutput, cwd: f.config.handler.cwd } }),
    { code: 'SHEETS_HANDLER_UNCERTAIN' });
  const notStarted = ['/definitely/missing/handler'];
  assert.equal((await invokeHandler(event, { ...f.config, handler: { command: notStarted, cwd: f.config.handler.cwd } })).status, 'failed');
});

test('static handler passes the fixed supported CLI search path', async (t) => {
  const f = fixture(t);
  const expectedPath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  const originalSpawn = childProcess.spawn;
  const spawn = mock.method(childProcess, 'spawn', (program, args, options) => {
    assert.equal(program, '/usr/bin/env');
    assert.equal(args[0], 'node');
    assert.equal(options.env.PATH, expectedPath);
    // Resolve only this test's transport with the running Node. Do not require an
    // installation in the fixed production directories to check the environment.
    return originalSpawn(process.execPath, args.slice(1), options);
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const command = ['/usr/bin/env', 'node', '-e',
    `console.log(JSON.stringify({status:process.env.PATH===${JSON.stringify(expectedPath)}?'complete':'failed'}))`];
  assert.deepEqual(await invokeHandler({ eventId: 'path-proof' },
    { ...f.config, handler: { command, cwd: f.config.handler.cwd } }), { status: 'complete' });
});

async function uncertainReceipt(f, receipt = 'a'.repeat(64)) {
  await seedMonitor(f.options);
  f.handler(() => ({ status: 'running', receipt }));
  f.rows([['Alpha', 'edited', '']]);
  await observeAndSettle(f);
  f.handler(() => { throw new Error('readback lost'); });
  f.advance();
  await runMonitor(f.options);
  assert.equal(f.state().active.delivery.status, 'uncertain');
  return f.state().active.event.eventId;
}

for (const outcome of ['running', 'complete', 'superseded']) {
  test(`exact uncertain receipt reconciliation accepts ${outcome} while preserving baseline custody`, async (t) => {
    const f = fixture(t);
    const eventId = await uncertainReceipt(f);
    // The latest source is already observed, but the original event still owns its old target.
    f.rows([['Alpha', 'edited', ''], ['Beta', 'latest', '']]);
    f.advance();
    await runMonitor(f.options);
    const before = f.state();
    let calls = 0;
    f.handler((event) => {
      calls += 1;
      assert.equal(event.eventId, eventId);
      assert.equal(event.delivery.status, 'running');
      assert.equal(event.delivery.receipt, before.active.delivery.receipt);
      assert.equal(event.delivery.attempts, before.active.delivery.attempts);
      assert.equal(f.state().active.delivery.status, 'uncertain');
      return { status: outcome, receipt: event.delivery.receipt };
    });
    const result = await reconcileEvent({ ...f.options, eventId, readRows() { throw new Error('must not read source'); } });
    const after = f.state();
    assert.equal(calls, 1);
    assert.deepEqual(after.pending, before.pending);
    assert.deepEqual(after.observedRows, before.observedRows);
    assert.equal(after.sequence, before.sequence);
    assert.equal(after.seededAt, before.seededAt);
    assert.equal(after.lastSuccessfulPollAt, before.lastSuccessfulPollAt);
    if (outcome === 'running') {
      assert.equal(result.status, 'running');
      assert.equal(after.active.delivery.receipt, before.active.delivery.receipt);
      assert.equal(after.active.delivery.attempts, before.active.delivery.attempts);
      assert.deepEqual(after.appliedRows, before.appliedRows);
    } else {
      assert.equal(after.active, null);
      assert.equal(after.terminal.at(-1).outcome, outcome);
      assert.equal(after.terminal.at(-1).attempts, before.active.delivery.attempts);
      assert.equal(after.appliedRows[0].values[1], outcome === 'complete' ? 'edited' : 'first');
      assert.equal(after.appliedRows.some((row) => row.key === 'beta'), false);
    }
  });
}

test('reconciliation refuses wrong events, missing or malformed receipts, and non-uncertain state without invoking', async (t) => {
  const f = fixture(t);
  const eventId = await uncertainReceipt(f);
  let calls = 0;
  f.handler(() => { calls += 1; return { status: 'complete' }; });
  const original = f.text();
  for (const requested of [undefined, 'sheets:project/clients:999', `${eventId}x`]) {
    await assert.rejects(reconcileEvent({ ...f.options, eventId: requested }), { code: 'SHEETS_RECONCILE_NOT_AVAILABLE' });
    assert.equal(f.text(), original);
  }
  const state = f.state();
  for (const patch of [{ receipt: null }, { status: 'running' }]) {
    writePrivateJson(f.options.statePath, { ...state, active: { ...state.active,
      delivery: { ...state.active.delivery, ...patch } } });
    await assert.rejects(reconcileEvent({ ...f.options, eventId }), { code: 'SHEETS_RECONCILE_NOT_AVAILABLE' });
  }
  writePrivateJson(f.options.statePath, { ...state, active: { ...state.active,
    delivery: { ...state.active.delivery, receipt: 'invalid receipt' } } });
  await assert.rejects(reconcileEvent({ ...f.options, eventId }), { code: 'SHEETS_STATE_INVALID' });
  assert.equal(calls, 0);
});

for (const outcome of ['lost', 'changed', 'failed']) {
  test(`${outcome} reconciliation readback retains uncertainty, original receipt, baseline, and attempts`, async (t) => {
    const f = fixture(t);
    const eventId = await uncertainReceipt(f);
    const before = f.state();
    f.handler(() => {
      if (outcome === 'lost') throw new Error('readback lost');
      return outcome === 'changed' ? { status: 'complete', receipt: 'b'.repeat(64) }
        : { status: 'failed', code: 'SOURCE_CUSTODY_UNCERTAIN' };
    });
    assert.equal((await reconcileEvent({ ...f.options, eventId })).status, 'uncertain');
    const after = f.state();
    assert.equal(after.active.delivery.receipt, before.active.delivery.receipt);
    assert.equal(after.active.delivery.attempts, before.active.delivery.attempts);
    assert.deepEqual(after.appliedRows, before.appliedRows);
    assert.deepEqual(after.pending, before.pending);
    assert.deepEqual(after.terminal, before.terminal);
  });
}

test('reconciliation respects the poll lock and clock and never resets an exhausted attempt count', async (t) => {
  const f = fixture(t);
  await seedMonitor(f.options);
  let attempts = 0;
  f.handler(() => ++attempts < 3 ? { status: 'failed' } : { status: 'running', receipt: 'a'.repeat(64) });
  f.rows([['Alpha', 'edited', '']]);
  await observeAndSettle(f);
  f.advance(); await runMonitor(f.options);
  f.advance(60); await runMonitor(f.options);
  f.handler(() => { throw new Error('lost'); });
  f.advance(); await runMonitor(f.options);
  const eventId = f.state().active.event.eventId;
  assert.equal(f.state().active.delivery.attempts, 3);
  const before = f.text();
  const release = acquireProcessLock(f.options.lockPath);
  try {
    assert.deepEqual(await reconcileEvent({ ...f.options, eventId }), { status: 'busy', code: 'SHEETS_POLL_BUSY' });
  } finally { release(); }
  assert.equal(f.text(), before);
  await assert.rejects(reconcileEvent({ ...f.options, eventId, now: () => 0 }), { code: 'SHEETS_CLOCK_ROLLBACK' });
  assert.equal(f.text(), before);
  f.handler((event) => ({ status: 'running', receipt: event.delivery.receipt }));
  assert.equal((await reconcileEvent({ ...f.options, eventId })).attempts, 3);
  assert.equal(f.state().active.delivery.receipt, 'a'.repeat(64));
});

test('installed node is reachable through the production CLI search path', (t) => {
  const result = childProcess.spawnSync('/usr/bin/env', ['node', '-e', 'process.exit(0)'], {
    env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' }, encoding: 'utf8',
  });
  if (result.status === 127) return t.skip('Node is absent from fixed production paths; provision it before enabling a Sheets handler using env node.');
  assert.equal(result.status, 0, result.stderr);
});
