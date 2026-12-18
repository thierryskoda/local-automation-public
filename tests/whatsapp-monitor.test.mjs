import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { acquireProcessLock } from '../core/private-state.mjs';

import {
  configureMonitor,
  installLaunchAgent,
  renderLaunchAgent,
  runMonitor,
  safeStatus,
  seedMonitor,
  watchMonitor,
  migrateLegacyState,
} from '../connectors/whatsapp/monitor.mjs';

function makeFixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'whatsapp-monitor-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    configPath: path.join(root, 'config.json'),
    statePath: path.join(root, 'state.json'),
    lockPath: path.join(root, 'run.lock'),
  };
}

function config() {
  return {
    schemaVersion: 1,
    pollIntervalSeconds: 5,
    notificationTitle: 'Project WhatsApp',
    subscriptions: [
      { subscriptionId: 'project/lp', displayName: 'LP', selector: { expectedChatName: 'Exact Chat' } },
      {
        subscriptionId: 'project/developer',
        displayName: 'Developer',
        selector: {
          expectedChatSessionId: 7,
          expectedChatIdentitySha256: 'a'.repeat(64),
          expectedChatLabel: 'Developer',
        },
      },
    ],
  };
}

test('seedMonitor stores private cursors without notifying or replaying history', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({ config: config(), configPath: paths.configPath });
  const notifications = [];
  const state = await seedMonitor({
    configPath: paths.configPath,
    statePath: paths.statePath,
    now: () => '2026-09-17T12:00:00.000Z',
    notify: async (...args) => notifications.push(args),
    poll: () => ({
      results: [
        { sourceId: 'project/lp', newestLocalSequence: 12, newIncomingCount: 0 },
        { sourceId: 'project/developer', newestLocalSequence: 8, newIncomingCount: 0 },
      ],
    }),
  });

  assert.deepEqual(state.cursors, { 'project/lp': 12, 'project/developer': 8 });
  assert.equal(state.seededAt, '2026-09-17T12:00:00.000Z');
  assert.equal(notifications.length, 0);
  assert.equal(statSync(paths.configPath).mode & 0o777, 0o600);
  assert.equal(statSync(paths.statePath).mode & 0o777, 0o600);
  assert.equal(readFileSync(paths.statePath, 'utf8').includes('Exact Chat'), false);
  assert.equal(readFileSync(paths.statePath, 'utf8').includes('a'.repeat(64)), false);
});

test('runMonitor notifies once for a batch and advances every cursor', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({ config: config(), configPath: paths.configPath });
  await seedMonitor({
    configPath: paths.configPath,
    statePath: paths.statePath,
    poll: () => ({ results: [
      { sourceId: 'project/lp', newestLocalSequence: 12, newIncomingCount: 0 },
      { sourceId: 'project/developer', newestLocalSequence: 8, newIncomingCount: 0 },
    ] }),
  });
  const notifications = [];
  const pollResults = [
    { results: [
      { sourceId: 'project/lp', newestLocalSequence: 14, newIncomingCount: 2 },
      { sourceId: 'project/developer', newestLocalSequence: 9, newIncomingCount: 0 },
    ] },
    { results: [
      { sourceId: 'project/lp', newestLocalSequence: 14, newIncomingCount: 0 },
      { sourceId: 'project/developer', newestLocalSequence: 9, newIncomingCount: 0 },
    ] },
  ];
  const poll = () => pollResults.shift();
  const notify = async (title, body) => notifications.push({ title, body });

  await runMonitor({ ...paths, poll, notify, now: () => '2026-09-17T12:00:05.000Z' });
  await runMonitor({ ...paths, poll, notify, now: () => '2026-09-17T12:00:10.000Z' });

  assert.deepEqual(notifications, [{ title: 'Project WhatsApp', body: '2 new messages from LP' }]);
  const state = JSON.parse(readFileSync(paths.statePath, 'utf8'));
  assert.deepEqual(state.cursors, { 'project/lp': 14, 'project/developer': 9 });
  assert.equal(state.queue.length, 1);
  assert.equal(state.queue[0].status, 'delivered');
});

test('runMonitor keeps cursors and deduplicates a repeated poll failure alert', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({ config: config(), configPath: paths.configPath });
  await seedMonitor({
    configPath: paths.configPath,
    statePath: paths.statePath,
    poll: () => ({ results: [
      { sourceId: 'project/lp', newestLocalSequence: 12, newIncomingCount: 0 },
      { sourceId: 'project/developer', newestLocalSequence: 8, newIncomingCount: 0 },
    ] }),
  });
  const notifications = [];
  const poll = () => { throw Object.assign(new Error('private database detail'), { code: 'STORE_CHANGED' }); };
  const notify = async (title, body) => notifications.push({ title, body });

  await assert.rejects(() => runMonitor({ ...paths, poll, notify }), /private database detail/);
  await assert.rejects(() => runMonitor({ ...paths, poll, notify }), /private database detail/);

  assert.deepEqual(notifications, [{ title: 'Project WhatsApp', body: 'WhatsApp monitoring needs attention' }]);
  const state = JSON.parse(readFileSync(paths.statePath, 'utf8'));
  assert.deepEqual(state.cursors, { 'project/lp': 12, 'project/developer': 8 });
  assert.equal(state.lastErrorFingerprint.length, 64);
  assert.equal(readFileSync(paths.statePath, 'utf8').includes('private database detail'), false);
});

test('runMonitor delivers a healthy source once and retains missing cursors until exact recovery', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({ config: config(), configPath: paths.configPath });
  const seededAt = '2026-12-13T18:00:00.000Z';
  await seedMonitor({ ...paths, now: () => seededAt, poll: () => ({ results: [
    { sourceId: 'project/lp', newestLocalSequence: 12, newIncomingCount: 0 },
    { sourceId: 'project/developer', newestLocalSequence: 8, newIncomingCount: 0 },
  ] }) });

  const notifications = [];
  const notify = async (_title, body) => notifications.push(body);
  const missing = { sourceId: 'project/lp', errorCode: 'CHAT_NOT_FOUND' };
  const healthy = { sourceId: 'project/developer', newestLocalSequence: 10, newIncomingCount: 2 };
  const first = await runMonitor({ ...paths, notify, poll: () => ({ results: [missing, healthy] }) });
  assert.deepEqual(first, {
    status: 'PARTIAL', code: 'MONITOR_POLL_PARTIAL', newIncomingCount: 2,
    queuedEventCount: 1, unavailableSubscriptionIds: ['project/lp'],
  });
  const second = await runMonitor({ ...paths, notify, poll: ({ subscriptions }) => {
    assert.deepEqual(subscriptions.map(({ afterLocalSequence }) => afterLocalSequence), [12, 10]);
    return { results: [missing, { ...healthy, newIncomingCount: 0 }] };
  } });
  assert.equal(second.newIncomingCount, 0);
  assert.deepEqual(notifications, ['2 new messages from Developer', 'WhatsApp monitoring needs attention']);
  const degraded = safeStatus(paths);
  assert.equal(degraded.status, 'PARTIAL');
  assert.equal(degraded.healthy, false);
  assert.equal(degraded.lastSuccessfulPollAt, seededAt);
  assert.ok(degraded.lastPartialPollAt > seededAt);
  assert.deepEqual(degraded.unavailableSubscriptionIds, ['project/lp']);

  await assert.rejects(runMonitor({ ...paths, notify, poll: () => ({ results: [
    missing, { sourceId: 'project/developer', errorCode: 'CHAT_NOT_FOUND' },
  ] }) }), { code: 'CHAT_NOT_FOUND' });
  assert.equal(safeStatus(paths).status, 'BLOCKED');
  assert.equal(safeStatus(paths).lastSuccessfulPollAt, seededAt);

  const recovered = await runMonitor({ ...paths, notify, poll: ({ subscriptions }) => {
    assert.deepEqual(subscriptions.map(({ afterLocalSequence }) => afterLocalSequence), [12, 10]);
    return { results: [
      { sourceId: 'project/lp', newestLocalSequence: 13, newIncomingCount: 1 },
      { ...healthy, newIncomingCount: 0 },
    ] };
  } });
  assert.equal(recovered.status, 'OK');
  assert.equal(notifications.at(-1), '1 new message from LP');
  const ready = safeStatus(paths);
  assert.equal(ready.status, 'READY');
  assert.equal(ready.lastPartialPollAt, null);
  assert.ok(ready.lastSuccessfulPollAt > seededAt);
  assert.deepEqual(ready.unavailableSubscriptionIds, []);
});

test('seedMonitor refuses to overwrite state while a poll holds the lock', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({ config: config(), configPath: paths.configPath });
  const release = acquireProcessLock(paths.lockPath);
  const poll = () => ({ results: [
    { sourceId: 'project/lp', newestLocalSequence: 12, newIncomingCount: 0 },
    { sourceId: 'project/developer', newestLocalSequence: 8, newIncomingCount: 0 },
  ] });
  try {
    await assert.rejects(() => seedMonitor({ ...paths, poll }), { code: 'MONITOR_ALREADY_RUNNING' });
  } finally {
    release();
  }
  const state = await seedMonitor({ ...paths, poll });
  assert.deepEqual(state.cursors, { 'project/lp': 12, 'project/developer': 8 });
});

test('runMonitor reminds once a day while the same failure persists', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({ config: config(), configPath: paths.configPath });
  await seedMonitor({
    configPath: paths.configPath,
    statePath: paths.statePath,
    poll: () => ({ results: [
      { sourceId: 'project/lp', newestLocalSequence: 12, newIncomingCount: 0 },
      { sourceId: 'project/developer', newestLocalSequence: 8, newIncomingCount: 0 },
    ] }),
  });
  const notifications = [];
  const poll = () => { throw Object.assign(new Error('private database detail'), { code: 'STORE_CHANGED' }); };
  const notify = async (title, body) => notifications.push(body);
  const at = (hours) => () => new Date(Date.parse('2026-10-06T00:00:00Z') + hours * 3_600_000).toISOString();

  for (const hours of [0, 1, 23.9, 24, 30, 48.5]) {
    await assert.rejects(() => runMonitor({ ...paths, poll, notify, now: at(hours) }), /private database detail/);
  }
  assert.deepEqual(notifications, [
    'WhatsApp monitoring needs attention',
    'WhatsApp monitoring still needs attention',
    'WhatsApp monitoring still needs attention',
  ]);

  const ok = () => ({ results: [
    { sourceId: 'project/lp', newestLocalSequence: 12, newIncomingCount: 0 },
    { sourceId: 'project/developer', newestLocalSequence: 8, newIncomingCount: 0 },
  ] });
  await runMonitor({ ...paths, poll: ok, notify, now: at(49) });
  const state = JSON.parse(readFileSync(paths.statePath, 'utf8'));
  assert.equal(state.lastErrorFingerprint, null);
  assert.equal(state.lastErrorAlertAt, null);
});

test('runMonitor blocks a replaced config until it is explicitly reseeded', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({ config: config(), configPath: paths.configPath });
  await seedMonitor({
    configPath: paths.configPath,
    statePath: paths.statePath,
    poll: () => ({ results: [
      { sourceId: 'project/lp', newestLocalSequence: 12, newIncomingCount: 0 },
      { sourceId: 'project/developer', newestLocalSequence: 8, newIncomingCount: 0 },
    ] }),
  });
  configureMonitor({
    config: { ...config(), notificationTitle: 'Changed project title' },
    configPath: paths.configPath,
    replace: true,
  });

  await assert.rejects(
    () => runMonitor({ ...paths, poll: () => { throw new Error('must not poll'); } }),
    (error) => error.code === 'MONITOR_STATE_INVALID',
  );
});

test('watchMonitor runs the bounded poll loop at the configured interval', async () => {
  const calls = [];
  const sleeps = [];
  await watchMonitor({
    paths: { marker: 'safe' },
    run: async (paths) => calls.push(paths),
    sleep: async (milliseconds) => sleeps.push(milliseconds),
    intervalMilliseconds: 5_000,
    maxIterations: 2,
  });
  assert.deepEqual(calls, [{ marker: 'safe' }, { marker: 'safe' }]);
  assert.deepEqual(sleeps, [5_000]);
});

test('watchMonitor reports one repeated pre-poll failure until recovery', async () => {
  const reports = [];
  let calls = 0;
  await watchMonitor({
    paths: {},
    run: async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('private detail'), { code: 'MONITOR_STATE_INVALID' });
    },
    sleep: async () => {},
    intervalMilliseconds: 5_000,
    maxIterations: 3,
    reportError: (error) => reports.push(error.code),
  });
  assert.deepEqual(reports, ['MONITOR_STATE_INVALID']);
});

test('renderLaunchAgent supervises the persistent bounded watcher', () => {
  const plist = renderLaunchAgent({
    nodePath: '/opt/node',
    scriptPath: '/opt/whatsapp-monitor.mjs',
    stdoutPath: '/tmp/monitor.out',
    stderrPath: '/tmp/monitor.err',
  });
  assert.match(plist, /<integer>5<\/integer>/);
  assert.match(plist, /<string>\/opt\/node<\/string>/);
  assert.match(plist, /<string>watch<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key>/);
  assert.doesNotMatch(plist, /StartInterval/);
  assert.doesNotMatch(plist, /Private body|Exact Chat|expectedChatName/);
});

test('installLaunchAgent retries bootstrap while launchd finishes an old-service bootout', async (t) => {
  const paths = makeFixture(t);
  paths.plistPath = path.join(paths.root, 'monitor.plist');
  paths.stdoutPath = path.join(paths.root, 'out.log');
  paths.stderrPath = path.join(paths.root, 'err.log');
  configureMonitor({ config: config(), configPath: paths.configPath });
  await seedMonitor({
    configPath: paths.configPath,
    statePath: paths.statePath,
    poll: () => ({ results: [
      { sourceId: 'project/lp', newestLocalSequence: 12, newIncomingCount: 0 },
      { sourceId: 'project/developer', newestLocalSequence: 8, newIncomingCount: 0 },
    ] }),
  });
  const calls = [];
  let bootstrapAttempts = 0;
  const runLaunchctl = (args) => {
    calls.push(args);
    if (args[0] === 'print') return { status: 0 };
    if (args[0] === 'bootout') return { status: 0 };
    if (args[0] === 'bootstrap') {
      bootstrapAttempts += 1;
      return { status: bootstrapAttempts === 1 ? 5 : 0 };
    }
    return { status: 0 };
  };
  // Force a plist change so installation must reload the registered service.
  writeFileSync(paths.plistPath, 'old plist', { mode: 0o600 });

  const result = installLaunchAgent(paths, { runLaunchctl, pause: () => {} });

  assert.equal(result.code, 'MONITOR_READY');
  assert.equal(bootstrapAttempts, 2);
  assert.equal(calls.some(([command]) => command === 'bootout'), true);
});

test('migrateLegacyState preserves cursors without replay and namespaces subscriptions', (t) => {
  const paths = makeFixture(t);
  const legacyRoot = path.join(paths.root, 'legacy');
  const legacyPaths = {
    configPath: path.join(legacyRoot, 'config.json'),
    statePath: path.join(legacyRoot, 'state.json'),
  };
  const legacyConfig = {
    schemaVersion: 1,
    pollIntervalSeconds: 5,
    notificationTitle: 'Project WhatsApp',
    subscriptions: [
      { sourceId: 'lp', displayName: 'LP', selector: { expectedChatName: 'Exact Chat' } },
      { sourceId: 'developer', displayName: 'Developer', selector: { expectedChatName: 'Exact Developer' } },
    ],
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(legacyConfig), 'utf8').digest('hex');
  mkdirSync(legacyRoot, { recursive: true, mode: 0o700 });
  writeFileSync(legacyPaths.configPath, `${JSON.stringify(legacyConfig)}\n`, { mode: 0o600 });
  writeFileSync(legacyPaths.statePath, `${JSON.stringify({
    schemaVersion: 1,
    configFingerprint: fingerprint,
    seededAt: '2026-09-17T12:00:00.000Z',
    lastSuccessfulPollAt: '2026-09-17T12:00:05.000Z',
    cursors: { lp: 12, developer: 8 },
    pendingNotification: null,
    lastErrorFingerprint: null,
  })}\n`, { mode: 0o600 });

  const result = migrateLegacyState({
    paths,
    legacyPaths,
    mapping: { lp: 'project/lp', developer: 'project/developer' },
  });

  assert.equal(result.code, 'LEGACY_STATE_MIGRATED');
  const migratedConfig = JSON.parse(readFileSync(paths.configPath, 'utf8'));
  const migratedState = JSON.parse(readFileSync(paths.statePath, 'utf8'));
  assert.deepEqual(migratedConfig.subscriptions.map(({ subscriptionId }) => subscriptionId), ['project/lp', 'project/developer']);
  assert.deepEqual(migratedState.cursors, { 'project/lp': 12, 'project/developer': 8 });
  assert.deepEqual(migratedState.queue, []);
  assert.equal(readFileSync(paths.statePath, 'utf8').includes('Exact Chat'), false);

  const repeated = migrateLegacyState({
    paths,
    legacyPaths,
    mapping: { lp: 'project/lp', developer: 'project/developer' },
  });
  assert.equal(repeated.code, 'LEGACY_STATE_ALREADY_MIGRATED');
});
