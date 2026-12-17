import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { defaultSheetsPaths, installSheetsLaunchAgent, renderSheetsLaunchAgent, sheetsMain, sheetsStatus, watchSheets } from '../connectors/sheets/cli.mjs';
import { runMonitor, seedMonitor } from '../connectors/sheets/monitor.mjs';
import { writePrivateJson } from '../core/private-state.mjs';

function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'sheets-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = Object.fromEntries(['config', 'state', 'health'].map((name) => [`${name}Path`, path.join(directory, `${name}.json`)]));
  Object.assign(paths, { appDir: directory, lockPath: path.join(directory, 'run.lock'), watchLockPath: path.join(directory, 'watch.lock'),
    stdoutPath: path.join(directory, 'stdout.log'), stderrPath: path.join(directory, 'stderr.log'),
    plistPath: path.join(directory, 'LaunchAgents', 'org.localautomation.local-automation.sheets.plist') });
  const config = { schemaVersion: 1, subscriptionId: 'project/clients', spreadsheetId: 'private-sheet-identity',
    sheetId: 42, sheetName: 'Private tracker title', headers: ['Client', 'Feedback', 'Output'],
    inputHeaders: ['Client', 'Feedback'], keyHeader: 'Client', pollIntervalSeconds: 30, settleSeconds: 30,
    handler: { command: [process.execPath, '-e', 'process.stdout.write(JSON.stringify({status:"complete"}))'], cwd: directory } };
  const source = { sheetId: 42, title: config.sheetName,
    rows: [config.headers, ['private-client-name', 'private-feedback', 'private-link']] };
  const outputs = [];
  let now = Date.now();
  let reads = 0;
  let closes = 0;
  let creations = 0;
  const readerFactory = () => {
    creations += 1;
    return { readRows: async () => { reads += 1; return structuredClone(source); }, close: () => { closes += 1; } };
  };
  const dependencies = { paths, readerFactory, readInput: () => structuredClone(config), write: (value) => outputs.push(value) };
  return { directory, paths, config, source, outputs, dependencies, readerFactory,
    now: () => now, advance: (ms) => { now += ms; }, counts: () => ({ reads, closes, creations }),
    seed: async () => {
      writePrivateJson(paths.configPath, config);
      await seedMonitor({ ...paths, config, readRows: async () => structuredClone(source), now: () => now });
    } };
}

test('default Sheets paths stay in one private connector folder and the standard LaunchAgents folder', () => {
  const paths = defaultSheetsPaths();
  assert.equal(path.basename(paths.appDir), 'sheets');
  assert.equal(path.dirname(paths.configPath), paths.appDir);
  assert.equal(path.dirname(paths.statePath), paths.appDir);
  assert.equal(path.dirname(paths.healthPath), paths.appDir);
  assert.equal(path.dirname(paths.plistPath), path.join(os.userInfo().homedir, 'Library', 'LaunchAgents'));
});

test('configure validates exact structured input, writes private config, and requires explicit replacement', async (t) => {
  const f = fixture(t);
  for (const config of [{ ...f.config, handler: { command: ['node', 'unsafe'], cwd: f.directory } },
    { ...f.config, pollIntervalSeconds: 1 }, { ...f.config, extra: 'secret' }]) {
    await assert.rejects(sheetsMain(['configure'], { ...f.dependencies, readInput: () => config }), { code: 'INVALID_SHEETS_CONFIG' });
    assert.equal(existsSync(f.paths.configPath), false);
  }
  await sheetsMain(['configure'], f.dependencies);
  assert.equal(statSync(f.paths.configPath).mode & 0o777, 0o600);
  assert.equal(statSync(f.directory).mode & 0o777, 0o700);
  await assert.rejects(sheetsMain(['configure'], f.dependencies), { code: 'SHEETS_ALREADY_CONFIGURED' });
  await sheetsMain(['configure', '--replace'], f.dependencies);
  assert.deepEqual(f.outputs, [{ status: 'CONFIGURED', code: 'SHEETS_CONFIGURED' }, { status: 'CONFIGURED', code: 'SHEETS_CONFIGURED' }]);
  assert.deepEqual(f.counts(), { reads: 0, closes: 0, creations: 0 });
});

test('doctor reads and checks the exact live tab without seeding; seed refuses replay; status never opens a reader', async (t) => {
  const f = fixture(t);
  await sheetsMain(['configure'], f.dependencies);
  await sheetsMain(['doctor'], f.dependencies);
  assert.equal(existsSync(f.paths.statePath), false);
  assert.deepEqual(f.outputs.at(-1), { status: 'READY', code: 'SHEETS_DOCTOR_OK', rowCount: 1 });
  await sheetsMain(['seed'], f.dependencies);
  await assert.rejects(sheetsMain(['seed'], f.dependencies), { code: 'SHEETS_ALREADY_SEEDED' });
  await sheetsMain(['run'], f.dependencies);
  const before = f.counts();
  await sheetsMain(['status'], f.dependencies);
  assert.deepEqual(f.counts(), before);
  assert.equal(f.outputs.at(-1).status, 'idle');
  assert.equal(f.outputs.at(-1).activeEventId, null);
  const publicOutput = JSON.stringify(f.outputs);
  for (const secret of ['private-sheet-identity', 'private-client-name', 'private-feedback', 'private-link', 'Private tracker title']) {
    assert.equal(publicOutput.includes(secret), false);
  }
  assert.equal(before.closes, before.creations);
});

test('two unchanged watch ticks reuse one reader, advance heartbeat, and invoke no handler', async (t) => {
  const f = fixture(t);
  await f.seed();
  const controller = new AbortController();
  let handlers = 0;
  const waits = [];
  await watchSheets({ paths: f.paths, readerFactory: f.readerFactory, now: f.now, signal: controller.signal,
    run: (options) => runMonitor({ ...options, handle: () => { handlers += 1; return { status: 'complete' }; } }),
    sleep: async (ms) => { waits.push(ms); f.advance(ms); if (waits.length === 2) controller.abort(); },
    write: f.dependencies.write,
  });
  assert.deepEqual(waits, [30000, 30000]);
  assert.equal(handlers, 0);
  assert.deepEqual(f.counts(), { reads: 2, closes: 1, creations: 1 });
  assert.equal(f.outputs.length, 2);
  assert.equal(f.outputs.every((result) => result.status === 'idle'), true);
  const state = JSON.parse(readFileSync(f.paths.statePath, 'utf8'));
  assert.equal(state.lastSuccessfulPollAt, new Date(f.now() - 30000).toISOString());
  assert.equal(state.sequence, 0);
  assert.equal(sheetsStatus(f.paths, { now: f.now }).watcher.consecutiveFailures, 0);
  assert.equal(existsSync(f.paths.watchLockPath), false);
  assert.equal(JSON.stringify(f.outputs).includes('private-feedback'), false);
});

test('watch errors persist sanitized health with bounded backoff and leave the last good monitor state intact', async (t) => {
  const f = fixture(t);
  await f.seed();
  const original = readFileSync(f.paths.statePath, 'utf8');
  const controller = new AbortController();
  const waits = [];
  let closed = false;
  await watchSheets({ paths: f.paths, now: f.now, signal: controller.signal,
    readerFactory: () => ({ readRows: async () => { throw new Error('credential-and-private-source-text'); }, close: () => { closed = true; } }),
    sleep: async (ms) => { waits.push(ms); f.advance(ms); if (waits.length === 5) controller.abort(); },
    write: f.dependencies.write,
  });
  assert.deepEqual(waits, [30000, 60000, 120000, 240000, 300000]);
  assert.equal(readFileSync(f.paths.statePath, 'utf8'), original);
  assert.equal(JSON.stringify(f.outputs).includes('credential-and-private-source-text'), false);
  const status = sheetsStatus(f.paths, { now: f.now });
  assert.equal(status.healthy, false);
  assert.equal(status.watcher.consecutiveFailures, 5);
  assert.equal(status.watcher.lastErrorCode, 'SHEETS_SOURCE_UNAVAILABLE');
  assert.equal(closed, true);
  assert.equal(statSync(f.paths.healthPath).mode & 0o777, 0o600);
});

test('watch and install fail closed before opening a reader or launchd when seed is missing', async (t) => {
  const f = fixture(t);
  writePrivateJson(f.paths.configPath, f.config);
  await assert.rejects(watchSheets({ paths: f.paths, readerFactory: f.readerFactory }), { code: 'SHEETS_NOT_SEEDED' });
  let launches = 0;
  assert.throws(() => installSheetsLaunchAgent(f.paths, { launchctl: () => { launches += 1; return { status: 0 }; } }), { code: 'SHEETS_NOT_SEEDED' });
  assert.equal(launches, 0);
  assert.equal(f.counts().creations, 0);
  assert.equal(existsSync(f.paths.statePath), false);
});

test('install renders static arguments and repository cwd, creates private files, and verifies launchd registration', async (t) => {
  const f = fixture(t);
  await f.seed();
  const calls = [];
  let bootstrap = 0;
  const result = installSheetsLaunchAgent(f.paths, { nodePath: '/opt/runtime/node', repositoryRoot: '/safe/repo & project', uid: 502,
    launchctl: (args) => { calls.push(args); if (args[0] === 'bootstrap') return { status: ++bootstrap === 1 ? 1 : 0 };
      return { status: bootstrap === 2 ? 0 : 1 }; }, pause: () => {},
  });
  assert.equal(result.installed, true);
  assert.deepEqual(calls, [['print', 'gui/502/org.localautomation.local-automation.sheets'],
    ['bootstrap', 'gui/502', f.paths.plistPath], ['bootstrap', 'gui/502', f.paths.plistPath],
    ['print', 'gui/502/org.localautomation.local-automation.sheets']]);
  const plist = readFileSync(f.paths.plistPath, 'utf8');
  assert.match(plist, /<key>ProgramArguments<\/key><array><string>\/opt\/runtime\/node<\/string><string>\/safe\/repo &amp; project\/bin\/local-automation.mjs<\/string><string>sheets<\/string><string>watch<\/string><\/array>/);
  assert.match(plist, /<key>WorkingDirectory<\/key><string>\/safe\/repo &amp; project<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.equal(plist.includes('/bin/sh'), false);
  for (const file of [f.paths.plistPath, f.paths.stdoutPath, f.paths.stderrPath]) assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(f.paths.plistPath)).mode & 0o777, 0o700);
  assert.throws(() => renderSheetsLaunchAgent({ nodePath: 'relative', scriptPath: '/x', repositoryRoot: '/x', stdoutPath: '/x', stderrPath: '/y' }), { code: 'INVALID_LAUNCH_AGENT' });
});

test('CLI retry requires the explicit active event identity and all commands reject extra arguments', async (t) => {
  const f = fixture(t);
  await f.seed();
  await assert.rejects(sheetsMain(['retry', 'sheets:project/clients:999'], f.dependencies), { code: 'SHEETS_RETRY_NOT_AVAILABLE' });
  await assert.rejects(sheetsMain(['status', '--config', '/private/other.json'], f.dependencies), { code: 'SHEETS_COMMAND_INVALID' });
  const script = fileURLToPath(new URL('../bin/local-automation.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, 'sheets', 'unknown'], { shell: false, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).code, 'SHEETS_COMMAND_INVALID');
});


test('advancing source polls do not report an exhausted delivery as healthy', async (t) => {
  const f = fixture(t); await f.seed();
  f.source.rows[1][1] = 'changed';
  const options = { ...f.paths, config: f.config, now: f.now,
    readRows: async () => structuredClone(f.source), handle: () => ({ status: 'superseded' }) };
  await runMonitor(options);
  for (let attempt = 0; attempt < 3; attempt++) { f.advance(30000); await runMonitor(options); }
  const status = sheetsStatus(f.paths, { now: f.now });
  assert.equal(status.status, 'blocked');
  assert.equal(status.code, 'SHEETS_REOBSERVATION_EXHAUSTED');
  assert.equal(status.heartbeatAgeSeconds, 0);
  assert.equal(status.healthy, false);
});

test('CLI exact reconciliation rechecks the static handler receipt without opening a source reader', async (t) => {
  const f = fixture(t);
  const receipt = 'a'.repeat(64);
  f.advance(-120000); // CLI uses the real clock; keep simulated observation times in its past.
  f.config.handler.command = [process.execPath, '-e', `let text='';process.stdin.on('data',c=>text+=c);process.stdin.on('end',()=>{const e=JSON.parse(text);if(e.delivery.status!=='running'||e.delivery.receipt!=='${receipt}')process.exit(2);process.stdout.write(JSON.stringify({status:'complete',receipt:e.delivery.receipt}));});`];
  await f.seed();
  f.source.rows[1][1] = 'changed';
  const options = { ...f.paths, config: f.config, now: f.now, readRows: async () => structuredClone(f.source),
    handle: () => ({ status: 'running', receipt }) };
  await runMonitor(options);
  f.advance(30000); await runMonitor(options);
  f.advance(30000);
  await runMonitor({ ...options, handle() { throw new Error('readback lost'); } });
  const state = JSON.parse(readFileSync(f.paths.statePath));
  const eventId = state.active.event.eventId;
  const before = f.counts();
  await assert.rejects(sheetsMain(['reconcile', `${eventId}x`], f.dependencies), { code: 'SHEETS_RECONCILE_NOT_AVAILABLE' });
  for (const args of [['reconcile'], ['reconcile', eventId, 'extra']]) {
    await assert.rejects(sheetsMain(args, f.dependencies), { code: 'SHEETS_COMMAND_INVALID' });
  }
  await sheetsMain(['reconcile', eventId], f.dependencies);
  assert.equal(f.outputs.at(-1).status, 'idle');
  assert.deepEqual(f.counts(), before);
  const after = JSON.parse(readFileSync(f.paths.statePath));
  assert.equal(after.terminal.at(-1).attempts, state.active.delivery.attempts);
  assert.equal(after.lastSuccessfulPollAt, state.lastSuccessfulPollAt);
  assert.equal(JSON.stringify(f.outputs).includes('private-feedback'), false);
});
