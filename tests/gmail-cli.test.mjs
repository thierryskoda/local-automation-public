import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultGmailPaths, gmailMain, gmailStatus, installGmailLaunchAgent, renderGmailLaunchAgent, watchGmail } from '../connectors/gmail/cli.mjs';
import { writePrivateJson } from '../core/private-state.mjs';
import { defaultMonitorPaths, gmailLabel, runMonitor, seedMonitor } from '../connectors/gmail/monitor.mjs';

function fixture(t) {
  const appDir = mkdtempSync(path.join(os.tmpdir(), 'gmail-cli-'));
  t.after(() => rmSync(appDir, { recursive: true, force: true }));
  const paths = Object.fromEntries(['config', 'state', 'health'].map((k) => [`${k}Path`, path.join(appDir, `${k}.json`)]));
  Object.assign(paths, { appDir, lockPath: path.join(appDir, 'run.lock'), watchLockPath: path.join(appDir, 'watch.lock'),
    stdoutPath: path.join(appDir, 'stdout.log'), stderrPath: path.join(appDir, 'stderr.log'), plistPath: path.join(appDir, 'agent.plist') });
  const config = { schemaVersion: 1, subscriptionId: 'project/mail', account: 'owner@example.test', pollIntervalSeconds: 60,
    handler: { command: [process.execPath, '/tmp/handler.mjs'], cwd: '/tmp' } };
  const readerFactory = () => ({ checkAccount: async () => {}, readIds: async () => [], close() {} });
  const seed = () => seedMonitor({ ...paths, config, checkAccount: async () => {}, readIds: async () => [] });
  return { paths, config, readerFactory, seed };
}

test('CLI config is private, replacement explicit, doctor leaves seed absent, enqueue is idempotent', async (t) => {
  const f = fixture(t);
  const output = [];
  const options = { ...f, readInput: () => f.config, write: (value) => output.push(value) };
  await gmailMain(['configure'], options);
  assert.equal(statSync(f.paths.configPath).mode & 0o777, 0o600);
  await assert.rejects(gmailMain(['configure'], options), { code: 'GMAIL_ALREADY_CONFIGURED' });
  await gmailMain(['doctor'], options);
  assert.equal(existsSync(f.paths.statePath), false);
  await gmailMain(['seed'], options);
  await gmailMain(['enqueue', 'abc'], options);
  await gmailMain(['enqueue', 'abc'], options);
  assert.equal(gmailStatus(f.paths).queuedCount, 1);
  assert.equal(JSON.stringify(output).includes(f.config.account), false);
  await gmailMain(['configure', '--replace'], { ...options, readInput: () => ({ ...f.config, account: 'other@example.test' }) });
  assert.throws(() => gmailStatus(f.paths), { code: 'GMAIL_STATE_INVALID' });
});
test('installation refuses an absent or incomplete seed before any launchctl call', async (t) => {
  const f = fixture(t);
  writePrivateJson(f.paths.configPath, f.config);
  let calls = 0;
  const launchctl = () => { calls++; return { status: 0 }; };
  assert.throws(() => installGmailLaunchAgent(f.paths, { launchctl }));
  await assert.rejects(seedMonitor({ ...f.paths, config: f.config, checkAccount: async () => { throw new Error(); }, readIds: async () => [] }));
  assert.throws(() => installGmailLaunchAgent(f.paths, { launchctl }), { code: 'GMAIL_SEED_INCOMPLETE' });
  assert.equal(calls, 0);
});
test('Gmail has its own static LaunchAgent and private logs', async (t) => {
  const f = fixture(t);
  writePrivateJson(f.paths.configPath, f.config);
  await f.seed();
  const calls = [];
  const result = installGmailLaunchAgent(f.paths, { launchctl: (args) => { calls.push(args); return { status: args[0] === 'print' && calls.length === 1 ? 1 : 0 }; }, pause: () => {}, uid: 501 });
  assert.equal(result.code, 'GMAIL_INSTALLED');
  assert(calls.some((args) => args[0] === 'bootstrap'));
  const plist = readFileSync(f.paths.plistPath, 'utf8');
  assert(plist.includes('org.localautomation.local-automation.gmail'));
  assert(plist.includes('<string>gmail</string><string>watch</string>'));
  assert(!plist.includes(f.config.account));
  assert.equal(statSync(f.paths.stdoutPath).mode & 0o777, 0o600);
  assert.equal(statSync(f.paths.stderrPath).mode & 0o777, 0o600);
  assert.throws(() => renderGmailLaunchAgent({ nodePath: 'relative' }));
});
test('watcher persists sanitized failures and detects a changed private config', async (t) => {
  const f = fixture(t);
  writePrivateJson(f.paths.configPath, f.config);
  await f.seed();
  const controller = new AbortController();
  const results = [];
  let ticks = 0;
  await watchGmail({ paths: f.paths, readerFactory: f.readerFactory, signal: controller.signal,
    write: (v) => results.push(v), sleep: async () => {
      if (++ticks === 1) writePrivateJson(f.paths.configPath, { ...f.config, account: 'other@example.test' });
      else controller.abort();
    } });
  assert.equal(results.length, 2);
  assert.equal(results[1].code, 'GMAIL_STATE_INVALID');
  assert.equal(results[1].watcher.consecutiveFailures, 1);
  assert.equal(JSON.stringify(results).includes('example.test'), false);
  assert.equal(existsSync(f.paths.watchLockPath), false);
});

test('resume-seed is a supported CLI operation and reconcile refuses unreceipted work', async (t) => {
  const f = fixture(t);
  writePrivateJson(f.paths.configPath, f.config);
  await assert.rejects(seedMonitor({ ...f.paths, config: f.config, checkAccount: async () => { throw new Error(); }, readIds: async () => [] }));
  const original = JSON.parse(readFileSync(f.paths.statePath, 'utf8')).activatedAt;
  const output = [];
  await gmailMain(['resume-seed'], { paths: f.paths, readerFactory: f.readerFactory, write: (value) => output.push(value) });
  assert.equal(output[0].status, 'idle');
  assert.equal(output[0].activatedAt, original);
  await gmailMain(['enqueue', 'a'], { paths: f.paths, write: () => {} });
  await assert.rejects(gmailMain(['reconcile', 'a'], { paths: f.paths, write: () => {} }), { code: 'GMAIL_RECONCILE_NOT_AVAILABLE' });
});


test('default paths and launch identity remain stable while named paths isolate every private file', () => {
  const base = path.join(os.userInfo().homedir, 'Library', 'Application Support', 'Local Automation', 'gmail');
  const legacy = defaultGmailPaths();
  assert.equal(legacy.appDir, base);
  assert.equal(Object.hasOwn(legacy, 'instance'), false);
  assert.equal(legacy.plistPath, path.join(os.userInfo().homedir, 'Library', 'LaunchAgents', 'org.localautomation.local-automation.gmail.plist'));
  const named = defaultGmailPaths('example-reminders');
  assert.equal(named.instance, 'example-reminders');
  assert.equal(named.appDir, path.join(base, 'instances', 'example-reminders'));
  for (const key of ['configPath', 'statePath', 'lockPath', 'healthPath', 'watchLockPath', 'stdoutPath', 'stderrPath', 'plistPath']) {
    assert.notEqual(named[key], legacy[key]);
    assert.notEqual(named[key], defaultGmailPaths('other-instance')[key]);
  }
  assert.equal(named.plistPath, path.join(os.userInfo().homedir, 'Library', 'LaunchAgents', 'org.localautomation.local-automation.gmail.example-reminders.plist'));
  assert.equal(gmailLabel(), 'org.localautomation.local-automation.gmail');
  assert.equal(gmailLabel('example-reminders'), 'org.localautomation.local-automation.gmail.example-reminders');
  for (const invalid of ['', '../default', 'A', 'with_under', '-start', 'double--dash', 'end-', 'a'.repeat(49)]) {
    assert.throws(() => defaultMonitorPaths(invalid), { code: 'INVALID_GMAIL_INSTANCE' });
  }
});

test('named CLI never reads the default config or state and keeps its own activation, watcher and launch service', async (t) => {
  const legacy = fixture(t);
  const named = fixture(t);
  named.paths.instance = 'example-reminders';
  const config = { ...named.config, subscriptionId: 'project/reminders', query: 'from:me to:me subject:"Reminder:"' };
  writePrivateJson(legacy.paths.configPath, legacy.config);
  await seedMonitor({ ...legacy.paths, config: legacy.config, checkAccount: async () => {}, readIds: async () => [],
    now: () => Date.parse('2026-01-01T00:00:00.000Z') });
  const legacyState = readFileSync(legacy.paths.statePath, 'utf8');
  const output = [];
  const sourceReads = [];
  const pathsFactory = (instance) => {
    assert.equal(instance, 'example-reminders');
    return named.paths;
  };
  const options = { pathsFactory, readInput: () => config, write: (value) => output.push(value),
    readerFactory: () => ({ checkAccount: async (actual) => assert.deepEqual(actual, config),
      readIds: async (interval) => { sourceReads.push(interval); return []; }, close() {} }) };
  const main = (command) => gmailMain(['--instance', 'example-reminders', command], options);
  await main('configure');
  assert.deepEqual(JSON.parse(readFileSync(legacy.paths.configPath)), legacy.config);
  await main('doctor');
  assert.equal(existsSync(named.paths.statePath), false);
  await main('seed');
  const activation = gmailStatus(named.paths).activatedAt;
  assert(Date.parse(activation) > Date.parse('2026-01-01T00:00:00.000Z'));
  await main('run');
  assert(sourceReads.every((interval) => interval.query === config.query));
  assert(sourceReads.every((interval) => interval.after >= Math.floor(Date.parse(activation) / 1000) - 1));
  const events = [];
  await runMonitor({ ...named.paths, config, checkAccount: async () => {}, readIds: async () => ['abc'],
    handle: async (event) => { events.push(event); return { status: 'complete' }; } });
  assert.equal(events[0].activatedAt, activation);
  assert.equal(events[0].subscriptionId, config.subscriptionId);
  assert.notEqual(events[0].activatedAt, JSON.parse(legacyState).activatedAt);
  await gmailMain(['--instance', 'example-reminders', 'watch'], { ...options, watch: async ({ paths: actualPaths }) => {
    assert.deepEqual(actualPaths, named.paths);
  } });
  await assert.rejects(main('seed'), { code: 'GMAIL_ALREADY_SEEDED' });
  await assert.rejects(main('resume-seed'), { code: 'GMAIL_SEED_RESUME_NOT_AVAILABLE' });
  await main('status');
  assert.equal(output.at(-1).instance, 'example-reminders');
  assert.equal(output.at(-1).label, 'org.localautomation.local-automation.gmail.example-reminders');
  assert.equal(output.at(-1).activatedAt, activation);
  const controller = new AbortController();
  await watchGmail({ paths: named.paths, readerFactory: options.readerFactory, signal: controller.signal,
    write: () => {}, sleep: async () => controller.abort() });
  assert.equal(existsSync(named.paths.healthPath), true);
  assert.equal(existsSync(legacy.paths.healthPath), false);
  const launchCalls = [];
  const installed = installGmailLaunchAgent(named.paths, { uid: 501, launchctl: (args) => { launchCalls.push(args); return { status: 0 }; }, pause() {} });
  assert.equal(installed.label, 'org.localautomation.local-automation.gmail.example-reminders');
  assert(launchCalls.some((args) => args[0] === 'bootout' && args[1] === 'gui/501/org.localautomation.local-automation.gmail.example-reminders'));
  assert(!launchCalls.some((args) => args.includes('gui/501/org.localautomation.local-automation.gmail')));
  const plist = readFileSync(named.paths.plistPath, 'utf8');
  assert(plist.includes('<string>gmail</string><string>--instance</string><string>example-reminders</string><string>watch</string>'));
  assert.equal(readFileSync(legacy.paths.statePath, 'utf8'), legacyState);
  assert.equal(existsSync(legacy.paths.plistPath), false);
  writePrivateJson(legacy.paths.configPath, { invalid: 'default config deliberately unavailable' });
  await main('status');
  assert.equal(output.at(-1).instance, 'example-reminders');
  assert.equal(JSON.stringify(output).includes(config.query), false);
  assert.equal(JSON.stringify(output).includes(config.account), false);
});

test('CLI rejects malformed names and accidental cross-instance path injection before any read or write', async (t) => {
  const f = fixture(t);
  const options = { paths: f.paths, readInput: () => { throw new Error('must not read input'); }, write() {} };
  await assert.rejects(gmailMain(['--instance', '../gmail', 'configure'], options), { code: 'INVALID_GMAIL_INSTANCE' });
  await assert.rejects(gmailMain(['--instance'], options), { code: 'INVALID_GMAIL_INSTANCE' });
  await assert.rejects(gmailMain(['--instance', 'example-reminders', 'configure'], options), { code: 'GMAIL_INSTANCE_PATH_MISMATCH' });
  await assert.rejects(gmailMain(['--instance', 'example-reminders', 'status'], { pathsFactory: () => f.paths }), { code: 'GMAIL_INSTANCE_PATH_MISMATCH' });
  await assert.rejects(gmailMain(['status'], { paths: { ...f.paths, instance: 'example-reminders' } }), { code: 'GMAIL_INSTANCE_PATH_MISMATCH' });
  assert.equal(existsSync(f.paths.configPath), false);
});
