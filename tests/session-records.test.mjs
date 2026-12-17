import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { AppServerClient } from '../agents/app-server.mjs';
import { SessionRecorder, listSessionRuns, readSessionRun, recordEvidenceDelivery, repairEphemeralRun,
  reviewSessionRun, sessionEvidencePage } from '../agents/session-records.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'automation-sessions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, recorder: new SessionRecorder({ root, context: { operation: 'test' } }) };
}

function nativeClient({ childStatus = 'completed' } = {}) {
  return { async request(method, params) {
    const parent = params.threadId === 'parent';
    if (method === 'thread/turns/list') return { data: [{ id: parent ? 'parent-turn' : 'child-turn',
      status: parent ? 'completed' : childStatus }], nextCursor: null };
    if (method === 'thread/items/list') return { data: [
      { turnId: params.turnId, item: { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'Read the input.' }] } },
      { turnId: params.turnId, item: { id: 'tool', type: 'commandExecution', command: 'node --version', aggregatedOutput: 'v26.10.0' } },
      ...(parent ? [{ turnId: params.turnId, item: { id: 'child-start', type: 'subAgentActivity',
        kind: 'started', agentThreadId: 'child', agentPath: '/root/check' } }] : []),
      { turnId: params.turnId, item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Observed.' } },
    ], nextCursor: null };
    throw new Error('unexpected method: ' + method);
  } };
}

function deliverAll(id, root) {
  const first = sessionEvidencePage(id, 0, { root });
  for (let page = 0; page < first.pages; page += 1) {
    recordEvidenceDelivery(sessionEvidencePage(id, page, { root }), { root });
  }
  return { runId: id, evidenceSha256: first.evidenceSha256, sessionIds: first.sessionIds,
    coverage: 'complete', summary: 'Read the full source and child tool trace.', findings: [] };
}

test('a review cutoff excludes an older recorded run even if it was imported later', (t) => {
  const f = fixture(t);
  f.recorder.manifest.startedAt = '2026-11-08T23:00:00.000Z';
  // Import refreshes finishedAt; it is not the time of the original activity.
  f.recorder.manifest.finishedAt = '2026-11-09T15:00:00.000Z';
  f.recorder.save();
  writeFileSync(path.join(f.recorder.directory, 'events.jsonl'),
    JSON.stringify({ at: '2026-11-09T04:59:00.000Z', type: 'finished' }) + '\n');
  assert.deepEqual(listSessionRuns({ root: f.root, since: '2026-11-09T05:00:00Z' }), []);
  assert.equal(listSessionRuns({ root: f.root })[0].reviewState, 'pending');
});

test('an imported native history is selected by original activity, not import time', (t) => {
  const f = fixture(t);
  const legacy = new SessionRecorder({ root: f.root, context: { operation: 'native-history' } });
  legacy.manifest.startedAt = '2026-11-09T14:00:00.000Z';
  legacy.manifest.finishedAt = '2026-11-09T14:01:00.000Z';
  const trace = 'threads/' + 'a'.repeat(64) + '.jsonl';
  legacy.session('native-parent', { trace });
  mkdirSync(path.join(legacy.directory, 'threads'), { mode: 0o700 });
  writeFileSync(path.join(legacy.directory, trace), JSON.stringify({ timestamp: '2026-11-08T23:00:00.000Z' }) + '\n', { mode: 0o600 });
  assert.equal(listSessionRuns({ root: f.root, since: '2026-11-09T05:00:00Z' }).some((run) => run.id === legacy.manifest.id), false);
});

test('the cutoff retains cross-boundary work and runs whose activity is unknown', (t) => {
  const f = fixture(t);
  f.recorder.manifest.startedAt = '2026-11-08T23:00:00.000Z';
  f.recorder.manifest.finishedAt = '2026-11-09T15:00:00.000Z';
  f.recorder.save();
  const journal = path.join(f.recorder.directory, 'events.jsonl');
  writeFileSync(journal, JSON.stringify({ at: '2026-11-09T05:00:00.000Z' }) + '\n');
  assert.equal(listSessionRuns({ root: f.root, since: '2026-11-09T05:00:00Z' }).some((run) => run.id === f.recorder.manifest.id), true);
  writeFileSync(journal, 'activity time unavailable\n');
  assert.equal(listSessionRuns({ root: f.root, since: '2026-11-09T05:00:00Z' }).some((run) => run.id === f.recorder.manifest.id), true);
  assert.throws(() => listSessionRuns({ root: f.root, since: 'yesterday' }), { code: 'SESSION_SINCE_INVALID' });
});

test('a native history with recent or missing child evidence stays in the cutoff set', (t) => {
  const f = fixture(t);
  const legacy = new SessionRecorder({ root: f.root, context: { operation: 'native-history' } });
  legacy.manifest.finishedAt = '2026-11-09T15:00:00.000Z';
  const trace = 'threads/' + 'a'.repeat(64) + '.jsonl';
  legacy.session('native-parent', { trace });
  mkdirSync(path.join(legacy.directory, 'threads'), { mode: 0o700 });
  writeFileSync(path.join(legacy.directory, trace), JSON.stringify({ timestamp: '2026-11-09T05:00:00.000Z' }) + '\n', { mode: 0o600 });
  assert.equal(listSessionRuns({ root: f.root, since: '2026-11-09T05:00:00Z' }).some((run) => run.id === legacy.manifest.id), true);
  writeFileSync(path.join(legacy.directory, trace), JSON.stringify({ timestamp: '2026-11-08T23:00:00.000Z' }) + '\n');
  legacy.session('missing-child');
  assert.equal(listSessionRuns({ root: f.root, since: '2026-11-09T05:00:00Z' }).some((run) => run.id === legacy.manifest.id), true);
});

test('an older capture is retained when imported native activity continued after the cutoff', (t) => {
  const f = fixture(t);
  f.recorder.manifest.startedAt = '2026-11-08T23:00:00.000Z';
  f.recorder.manifest.finishedAt = '2026-11-09T15:00:00.000Z';
  const trace = 'threads/' + 'b'.repeat(64) + '.jsonl';
  f.recorder.session('continued-parent', { trace });
  mkdirSync(path.join(f.recorder.directory, 'threads'), { mode: 0o700 });
  writeFileSync(path.join(f.recorder.directory, trace), JSON.stringify({ timestamp: '2026-11-09T06:00:00.000Z' }) + '\n', { mode: 0o600 });
  writeFileSync(path.join(f.recorder.directory, 'events.jsonl'), JSON.stringify({ at: '2026-11-08T23:30:00.000Z' }) + '\n');
  assert.equal(listSessionRuns({ root: f.root, since: '2026-11-09T05:00:00Z' }).some((run) => run.id === f.recorder.manifest.id), true);
});

test('an older capture with an unavailable child stays eligible because its activity is unknown', (t) => {
  const f = fixture(t);
  f.recorder.manifest.startedAt = '2026-11-08T23:00:00.000Z';
  f.recorder.manifest.finishedAt = '2026-11-09T15:00:00.000Z';
  f.recorder.session('missing-child', { parentId: 'parent', complete: false, errorCode: 'NATIVE_HISTORY_UNAVAILABLE' });
  writeFileSync(path.join(f.recorder.directory, 'events.jsonl'), JSON.stringify({ at: '2026-11-08T23:30:00.000Z' }) + '\n');
  assert.equal(listSessionRuns({ root: f.root, since: '2026-11-09T05:00:00Z' }).some((run) => run.id === f.recorder.manifest.id), true);
  const trace = 'threads/' + 'c'.repeat(64) + '.json';
  mkdirSync(path.join(f.recorder.directory, 'threads'), { mode: 0o700 });
  writeFileSync(path.join(f.recorder.directory, trace), '{}\n', { mode: 0o600 });
  f.recorder.session('missing-child', { trace });
  assert.equal(listSessionRuns({ root: f.root, since: '2026-11-09T05:00:00Z' }).some((run) => run.id === f.recorder.manifest.id), true);
});

test('the transport records work before dispatch, retains tool events and archives child sessions', async (t) => {
  const f = fixture(t);
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => child.stdout.end();
  let recordingSeenBeforeWrite = false;
  child.stdin.on('data', (chunk) => {
    const sent = JSON.parse(chunk.toString());
    if (sent.method === 'thread/start') {
      recordingSeenBeforeWrite = readFileSync(path.join(f.recorder.directory, 'events.jsonl'), 'utf8').includes('thread/start');
      child.stdout.write(JSON.stringify({ id: sent.id, result: { thread: { id: 'parent' } } }) + '\n');
    }
  });
  const client = new AppServerClient({ spawnImpl: () => child, recorder: f.recorder });
  try {
    await client.request('thread/start', { cwd: '/private/tmp', ephemeral: false,
      config: { secret: 'must-never-be-recorded' } });
    assert.equal(recordingSeenBeforeWrite, true);
    child.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: 'parent',
      item: { type: 'commandExecution', aggregatedOutput: 'observed command output' } } }) + '\n');
    await f.recorder.finish(nativeClient());
    const run = readSessionRun(f.recorder.manifest.id, { root: f.root });
    assert.equal(run.manifest.archiveComplete, true);
    assert.deepEqual(run.manifest.sessions.map((entry) => [entry.id, entry.parentId]), [['parent', null], ['child', 'parent']]);
    const bytes = run.evidence.map((entry) => entry.text).join('\n');
    assert.match(bytes, /observed command output/);
    assert.match(bytes, /node --version/);
    assert.equal(bytes.includes('must-never-be-recorded'), false);
    assert.equal(statSync(f.recorder.directory).mode & 0o077, 0);
    assert.equal(statSync(path.join(f.recorder.directory, 'events.jsonl')).mode & 0o077, 0);
  } finally {
    client.close();
  }
});

function ephemeralEvents(recorder, { missingItem = false } = {}) {
  recorder.session('temporary', { ephemeral: true, requiresTurn: true, expectedTurnIds: ['temporary-turn'] });
  recorder.notification({ method: 'turn/started', params: { threadId: 'temporary', turn: { id: 'temporary-turn', status: 'inProgress' } } });
  for (const item of [
    { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'Check the source.' }] },
    { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Observed.' },
  ]) {
    recorder.notification({ method: 'item/started', params: { threadId: 'temporary', turnId: 'temporary-turn', item } });
    if (!(missingItem && item.id === 'prompt')) recorder.notification({ method: 'item/completed',
      params: { threadId: 'temporary', turnId: 'temporary-turn', item } });
  }
  recorder.notification({ method: 'turn/completed', params: { threadId: 'temporary',
    turn: { id: 'temporary-turn', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Observed.' }] } } });
}

test('temporary sessions export all completed item events without calling the unavailable history API', async (t) => {
  const f = fixture(t);
  ephemeralEvents(f.recorder);
  await f.recorder.finish({ async request() { throw new Error('temporary history API unavailable'); } });
  const run = readSessionRun(f.recorder.manifest.id, { root: f.root });
  assert.equal(run.manifest.archiveComplete, true);
  assert.match(run.evidence.find((entry) => entry.file.startsWith('threads/')).text, /Check the source/);
});

test('a missing temporary item stays incomplete; repair uses the original journal and invalidates old review evidence', async (t) => {
  const f = fixture(t);
  ephemeralEvents(f.recorder, { missingItem: true });
  await f.recorder.finish({});
  const old = readSessionRun(f.recorder.manifest.id, { root: f.root });
  assert.equal(old.manifest.archiveComplete, false);
  assert.throws(() => repairEphemeralRun(f.recorder.manifest.id, { root: f.root }), { code: 'SESSION_STREAM_INCOMPLETE' });
  f.recorder.capturing = false;
  f.recorder.notification({ method: 'item/completed', params: { threadId: 'temporary', turnId: 'temporary-turn',
    item: { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'Check the source.' }] } } });
  assert.equal(repairEphemeralRun(f.recorder.manifest.id, { root: f.root }).archiveComplete, true);
  assert.notEqual(readSessionRun(f.recorder.manifest.id, { root: f.root }).evidenceSha256, old.evidenceSha256);
  assert.equal(repairEphemeralRun(f.recorder.manifest.id, { root: f.root }).changed, false);
});

test('an unfinished or failed child is retained instead of silently disappearing', async (t) => {
  for (const status of ['inProgress', 'failed']) {
    const f = fixture(t);
    f.recorder.session('parent');
    await f.recorder.finish(nativeClient({ childStatus: status }));
    const run = readSessionRun(f.recorder.manifest.id, { root: f.root });
    assert.equal(run.manifest.sessions.length, 2);
    assert.equal(run.manifest.archiveComplete, status === 'failed');
    assert.equal(run.manifest.sessions[1].outcome, status === 'failed' ? 'failed' : 'unfinished');
  }
});

test('a dispatched or unanswered model turn cannot become complete when native turns are missing', async (t) => {
  for (const answered of [false, true]) {
    const f = fixture(t);
    f.recorder.request(1, 'turn/start', { threadId: 'parent', input: [{ type: 'text', text: 'Check.' }] });
    if (answered) f.recorder.response({ id: 1, result: { turn: { id: 'dispatched-turn' } } });
    await f.recorder.finish({ async request() { return { data: [], nextCursor: null }; } });
    const run = readSessionRun(f.recorder.manifest.id, { root: f.root });
    assert.equal(run.manifest.archiveComplete, false);
    assert.equal(run.manifest.sessions[0].complete, false);
    const report = deliverAll(f.recorder.manifest.id, f.root);
    assert.throws(() => reviewSessionRun(report, { root: f.root }), { code: 'SESSION_REVIEW_INVALID' });
  }
});

test('an unanswered dispatch cannot use an older completed native turn as its result', async (t) => {
  const f = fixture(t);
  f.recorder.request(1, 'turn/start', { threadId: 'parent', input: [{ type: 'text', text: 'New task.' }] });
  await f.recorder.finish(nativeClient());
  assert.equal(readSessionRun(f.recorder.manifest.id, { root: f.root }).manifest.archiveComplete, false);
});

test('reviews require all evidence pages, exact child coverage and an unchanged fingerprint', async (t) => {
  const f = fixture(t);
  f.recorder.session('parent');
  f.recorder.event('large-evidence', { text: 'x'.repeat(30000) });
  await f.recorder.finish(nativeClient());
  const first = sessionEvidencePage(f.recorder.manifest.id, 0, { root: f.root });
  const report = { runId: first.runId, evidenceSha256: first.evidenceSha256,
    sessionIds: first.sessionIds, coverage: 'complete', summary: 'Reviewed source.', findings: [] };
  assert.throws(() => reviewSessionRun(report, { root: f.root }), { code: 'SESSION_REVIEW_INVALID' });
  recordEvidenceDelivery(first, { root: f.root });
  assert.throws(() => reviewSessionRun(report, { root: f.root }), { code: 'SESSION_REVIEW_INVALID' });
  const delivered = deliverAll(first.runId, f.root);
  assert.throws(() => reviewSessionRun({ ...delivered, sessionIds: ['parent'] }, { root: f.root }), { code: 'SESSION_REVIEW_INVALID' });
  reviewSessionRun(delivered, { root: f.root });
  assert.equal(listSessionRuns({ root: f.root })[0].reviewState, 'reviewed');
  appendFileSync(path.join(f.recorder.directory, 'events.jsonl'), '{"type":"late-evidence"}\n');
  assert.equal(listSessionRuns({ root: f.root })[0].reviewState, 'pending');
  assert.throws(() => reviewSessionRun(delivered, { root: f.root }), { code: 'SESSION_REVIEW_INVALID' });
});

test('one reviewer cannot acknowledge evidence pages delivered only to another native session', async (t) => {
  const f = fixture(t);
  f.recorder.session('parent');
  await f.recorder.finish(nativeClient());
  const previous = process.env.CODEX_THREAD_ID;
  try {
    process.env.CODEX_THREAD_ID = 'reviewer-one';
    const report = deliverAll(f.recorder.manifest.id, f.root);
    process.env.CODEX_THREAD_ID = 'reviewer-two';
    assert.throws(() => reviewSessionRun(report, { root: f.root }), { code: 'SESSION_REVIEW_INVALID' });
    process.env.CODEX_THREAD_ID = 'reviewer-one';
    assert.equal(reviewSessionRun(report, { root: f.root }).reviewerSessionId, 'reviewer-one');
  } finally {
    if (previous === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = previous;
  }
});

test('partial archives remain explicitly limited and cannot claim complete review', async (t) => {
  const f = fixture(t);
  f.recorder.session('parent');
  await f.recorder.finish({ async request() { throw new Error('gone'); } }, 'CODEX_EXITED');
  const report = deliverAll(f.recorder.manifest.id, f.root);
  assert.throws(() => reviewSessionRun(report, { root: f.root }), { code: 'SESSION_REVIEW_INVALID' });
  reviewSessionRun({ ...report, coverage: 'limited', findings: [
    { title: 'Native evidence unavailable', evidence: 'manifest.json: parent snapshot failed', action: 'Inspect native logs; never rerun the effect.' },
  ] }, { root: f.root });
  assert.equal(listSessionRuns({ root: f.root })[0].reviewState, 'limited');
});

test('delta fragments and credential-shaped fields never reach saved evidence', async (t) => {
  const f = fixture(t);
  const secret = 'sk-proj-abcdefghijklmnopqrstuvwx';
  for (const text of [secret.slice(0, 13), secret.slice(13)]) {
    f.recorder.notification({ method: 'item/agentMessage/delta', params: { threadId: 'parent', delta: text } });
  }
  f.recorder.notification({ method: 'item/completed', params: { threadId: 'parent',
    item: { type: 'agentMessage', text: secret, authorization: 'private credential' } } });
  await f.recorder.finish(nativeClient());
  const text = readSessionRun(f.recorder.manifest.id, { root: f.root }).evidence.map((entry) => entry.text).join('');
  for (const forbidden of [secret, secret.slice(0, 13), secret.slice(13), 'private credential']) assert.equal(text.includes(forbidden), false);
  assert.match(text, /REDACTED/);
});

test('independent overlapping launches retain separate records and a dead owner remains discoverable', async (t) => {
  const f = fixture(t);
  const second = new SessionRecorder({ root: f.root });
  second.manifest.pid = 2147483647;
  second.save();
  const rows = listSessionRuns({ root: f.root });
  assert.equal(rows.length, 2);
  assert.equal(rows.find((entry) => entry.id === f.recorder.manifest.id).active, true);
  assert.equal(rows.find((entry) => entry.id === second.manifest.id).reviewState, 'pending');
  assert.equal(readdirSync(f.root).length, 2);
});

test('an unavailable store prevents any session launch', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'automation-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'not-a-directory');
  writeFileSync(file, 'unavailable');
  assert.throws(() => new SessionRecorder({ root: file }), { code: 'SESSION_STORE_UNSAFE' });
});
