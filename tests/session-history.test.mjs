import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { importSessionHistory } from '../agents/session-history.mjs';
import { listSessionRuns, readSessionRun, recordEvidenceDelivery, reviewSessionRun, sessionEvidencePage, SessionRecorder } from '../agents/session-records.mjs';

function fixture(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'automation-history-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const options = { home, root: path.join(home, 'runs'), runtimeRoot: path.join(home, 'runtime'),
    receiptsDir: path.join(home, 'receipts') };
  for (const directory of ['.codex/sessions', '.codex/archived_sessions', 'receipts']) mkdirSync(path.join(home, directory), { recursive: true });
  const db = new DatabaseSync(path.join(home, '.codex/state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT, cwd TEXT, source TEXT); CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT)');
  db.close();
  return options;
}

function native(options, id, { parent = null, cwd = '/sample/project' } = {}) {
  const file = path.join(options.home, '.codex/sessions/rollout-' + id + '.jsonl');
  writeFileSync(file, [
    { type: 'session_meta', payload: { id, cwd, parent_thread_id: parent } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'exec', arguments: 'node --version' } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
  ].map((record) => JSON.stringify(record)).join('\n') + '\n');
  const db = new DatabaseSync(path.join(options.home, '.codex/state_5.sqlite'));
  db.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(id, file, cwd, parent ? 'subagent' : 'cli');
  db.close();
  return file;
}

test('history import retains exact receipt-linked parents and children, and growing evidence reopens review', (t) => {
  const options = fixture(t);
  const file = native(options, 'parent');
  native(options, 'child', { parent: 'parent' });
  native(options, 'unrelated');
  writeFileSync(path.join(options.receiptsDir, 'a'.repeat(32) + '.json'), JSON.stringify({
    schema: 'local-automation-chat/v1', key: 'a'.repeat(32), threadId: 'parent',
    workflow: 'synthetic', eventId: 'fixture:1', state: 'done',
  }), { mode: 0o600 });
  assert.equal(importSessionHistory(options).imported, 1);
  const row = listSessionRuns(options)[0];
  assert.deepEqual(row.sessionIds, ['parent', 'child']);
  assert.equal(row.archiveComplete, true);
  assert.match(readSessionRun(row.id, options).evidence.map((entry) => entry.text).join(''), /node --version/);
  assert.equal(importSessionHistory(options).unchanged, 1);
  appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n');
  assert.equal(importSessionHistory(options).imported, 1);
  assert.equal(listSessionRuns(options)[0].archiveComplete, false);
  assert.notEqual(listSessionRuns(options)[0].evidenceSha256, row.evidenceSha256);
});

test('the native reviewer is imported from its exact project and its active session stays outside the review batch', (t) => {
  const options = fixture(t);
  const file = native(options, 'daily-review', { cwd: options.runtimeRoot });
  importSessionHistory(options);
  assert.equal(listSessionRuns(options)[0].active, false);
  appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n');
  importSessionHistory(options);
  assert.equal(listSessionRuns(options)[0].archiveComplete, false);
  const previous = process.env.CODEX_THREAD_ID;
  try {
    process.env.CODEX_THREAD_ID = 'daily-review';
    assert.equal(listSessionRuns(options)[0].active, true);
  } finally {
    if (previous === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = previous;
  }
});

test('a fully recorded new native launch is not imported as a duplicate history run', async (t) => {
  const options = fixture(t);
  native(options, 'new-parent', { cwd: options.runtimeRoot });
  const recorder = new SessionRecorder({ root: options.root });
  recorder.session('new-parent');
  await recorder.finish({ async request() { return { data: [], nextCursor: null }; } });
  assert.equal(importSessionHistory(options).imported, 0);
  assert.equal(listSessionRuns(options).length, 1);
});

test('internal approval agents missing from spawn edges augment the original recorded run', async (t) => {
  const options = fixture(t);
  native(options, 'new-parent', { cwd: options.runtimeRoot });
  native(options, 'approval-agent', { parent: 'new-parent', cwd: options.runtimeRoot });
  const recorder = new SessionRecorder({ root: options.root });
  recorder.session('new-parent');
  await recorder.finish({ async request() { return { data: [], nextCursor: null }; } });
  assert.equal(importSessionHistory(options).imported, 1);
  const runs = listSessionRuns(options);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, recorder.manifest.id);
  assert.deepEqual(runs[0].sessionIds, ['new-parent', 'approval-agent']);
  assert.equal(runs[0].archiveComplete, true);
});

test('the process adapter archives Cursor tool events while preserving the final-result JSON contract', (t) => {
  const options = fixture(t);
  const fake = path.join(options.home, 'cursor-fixture.mjs');
  writeFileSync(fake, [
    "process.stdin.resume(); process.stdin.on('end', () => {",
    "console.log(JSON.stringify({type:'system',session_id:'fixture-session'}));",
    "console.log(JSON.stringify({type:'tool_call',command:'node --version',output:'v26.10.0'}));",
    "process.stderr.write('Bearer abcdef'); process.stderr.write('ghijklmnop\\n');",
    "console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'Observed v26.10.0',session_id:'fixture-session'}));",
    "});",
  ].join('\n'));
  const moduleUrl = new URL('../agents/session-cli.mjs', import.meta.url).href;
  const script = 'import {recordCliProcess} from ' + JSON.stringify(moduleUrl) + '; process.exitCode=await recordCliProcess('
    + ['cursor-routine', 'synthetic-review', options.home, [process.execPath, fake, '--output-format', 'json']]
    .map((value) => JSON.stringify(value)).join(',') + ',{ownsProcessGroup:true,root:' + JSON.stringify(options.root) + '});';
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { input: 'Read the version.', encoding: 'utf8', detached: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).result, 'Observed v26.10.0');
  const run = readSessionRun(listSessionRuns(options)[0].id, options);
  const text = run.evidence.map((entry) => entry.text).join('');
  assert.match(text, /tool_call/);
  assert.match(text, /node --version/);
  assert.equal(text.includes('abcdefghijklmnop'), false);
  assert.equal(run.manifest.archiveComplete, true);
});

test('a hidden child reopens every affected capture of a continued native thread', async (t) => {
  const options = fixture(t);
  native(options, 'continued-parent', { cwd: options.runtimeRoot });
  native(options, 'hidden-child', { parent: 'continued-parent', cwd: options.runtimeRoot });
  const first = new SessionRecorder({ root: options.root, context: { operation: 'chat-start' } });
  first.session('continued-parent');
  await first.finish({ async request() { return { data: [], nextCursor: null }; } });
  const continuation = new SessionRecorder({ root: options.root, context: { operation: 'chat-continue' } });
  continuation.session('continued-parent');
  await continuation.finish({ async request() { return { data: [], nextCursor: null }; } });
  assert.equal(importSessionHistory(options).imported, 2);
  const runs = listSessionRuns(options);
  assert.equal(runs.length, 2);
  for (const run of runs) assert.deepEqual(run.sessionIds, ['continued-parent', 'hidden-child']);
});

test('new continuation capture does not hide changes to an existing historical parent bundle', async (t) => {
  const options = fixture(t);
  native(options, 'historical-parent', { cwd: options.runtimeRoot });
  importSessionHistory(options);
  const oldId = listSessionRuns(options)[0].id;
  const continuation = new SessionRecorder({ root: options.root, context: { operation: 'chat-continue' } });
  continuation.session('historical-parent');
  await continuation.finish({ async request() { return { data: [], nextCursor: null }; } });
  native(options, 'new-child', { parent: 'historical-parent', cwd: options.runtimeRoot });
  importSessionHistory(options);
  const runs = listSessionRuns(options);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.find((run) => run.id === oldId).sessionIds, ['historical-parent', 'new-child']);
  assert.deepEqual(runs.find((run) => run.id === continuation.manifest.id).sessionIds, ['historical-parent', 'new-child']);
});

test('older native history cannot complete a capture whose dispatched turn is still missing', async (t) => {
  const options = fixture(t);
  const file = native(options, 'continued-parent', { cwd: options.runtimeRoot });
  const recorder = new SessionRecorder({ root: options.root, context: { operation: 'chat-continue' } });
  recorder.request(1, 'turn/start', { threadId: 'continued-parent', input: [{ type: 'text', text: 'New task.' }] });
  recorder.response({ id: 1, result: { turn: { id: 'missing-dispatched-turn' } } });
  await recorder.finish({ async request() { return { data: [], nextCursor: null }; } });
  importSessionHistory(options);
  const run = readSessionRun(recorder.manifest.id, options);
  assert.equal(run.manifest.archiveComplete, false);
  assert.deepEqual(run.manifest.sessions[0].expectedTurnIds, ['missing-dispatched-turn']);
  const first = sessionEvidencePage(recorder.manifest.id, 0, options);
  for (let page = 0; page < first.pages; page += 1) recordEvidenceDelivery(sessionEvidencePage(first.runId, page, options), options);
  assert.throws(() => reviewSessionRun({ runId: first.runId, evidenceSha256: first.evidenceSha256,
    sessionIds: first.sessionIds, coverage: 'complete', summary: 'Old history only.', findings: [] }, options),
  { code: 'SESSION_REVIEW_INVALID' });
  appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'missing-dispatched-turn' } }) + '\n');
  importSessionHistory(options);
  assert.equal(listSessionRuns(options)[0].archiveComplete, true);
});

test('mid-stream recording failure terminates the recorded CLI and its tool subprocess', async (t) => {
  const options = fixture(t);
  const marker = path.join(options.home, 'orphan-tool-marker');
  const fake = path.join(options.home, 'failing-recorder-fixture.mjs');
  writeFileSync(fake, [
    "import {spawn} from 'node:child_process';",
    "import {readdirSync,rmSync,mkdirSync} from 'node:fs';",
    "import path from 'node:path';",
    "process.stdin.resume();process.stdin.on('end',()=>{",
    "spawn(process.execPath,['-e', " + JSON.stringify("setTimeout(()=>require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",'escaped'),600)") + "],{stdio:'ignore'});",
    "const root=" + JSON.stringify(options.root) + ";",
    "const dir=path.join(root,readdirSync(root).find(x=>!x.startsWith('.')));",
    "rmSync(path.join(dir,'events.jsonl'));mkdirSync(path.join(dir,'events.jsonl'));",
    "console.log(JSON.stringify({type:'system',session_id:'failing-fixture'}));",
    "setTimeout(()=>{},10000);",
    "});",
  ].join('\n'));
  const moduleUrl = new URL('../agents/session-cli.mjs', import.meta.url).href;
  const script = 'import {recordCliProcess} from ' + JSON.stringify(moduleUrl) + '; await recordCliProcess('
    + ['cursor-routine', 'synthetic-failure', options.home, [process.execPath, fake, '--output-format', 'json']]
      .map((value) => JSON.stringify(value)).join(',') + ',{ownsProcessGroup:true,root:' + JSON.stringify(options.root) + '});';
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    input: 'Synthetic recording failure.', encoding: 'utf8', detached: true, timeout: 3000,
  });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal((await import('node:fs')).existsSync(marker), false);
});
