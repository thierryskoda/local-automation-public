import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  acknowledgeEvent,
  configureCredentials,
  configureMonitor,
  installLaunchAgent,
  renderLaunchAgent,
  runMonitor,
  requireDispatchJobChannel,
  safeStatus,
  seedMonitor,
  validateMonitorConfig,
  watchMonitor,
} from '../connectors/slack/monitor.mjs';
import { writePrivateJson } from '../core/private-state.mjs';
import { enqueueEvents } from '../core/event-queue.mjs';
import { addThreadJob, listThreadJobs, rememberJobThread } from '../connectors/slack/jobs.mjs';

const identitySha256 = 'a'.repeat(64);
const token = 'xoxp-1234567890-1234567890-aaaaaaaaaaaaaaaaaaaaaaaa';

function makeFixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'slack-monitor-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    configPath: path.join(root, 'config.json'),
    credentialsPath: path.join(root, 'credentials.json'),
    statePath: path.join(root, 'state.json'),
    lockPath: path.join(root, 'run.lock'),
  };
}

function config() {
  return {
    schemaVersion: 1,
    pollIntervalSeconds: 30,
    notificationTitle: 'Project Slack',
    subscriptions: [
      { subscriptionId: 'project/design', displayName: 'Design', selector: { kind: 'conversation', conversationId: 'C0123456789' } },
      { subscriptionId: 'project/dms', displayName: 'Direct messages', selector: { kind: 'ims' } },
    ],
  };
}

function inspect() {
  return { teamId: 'T0123456789', userId: 'U0123456789', identitySha256 };
}

function prepare(paths) {
  configureMonitor({ config: config(), configPath: paths.configPath });
  configureCredentials({ credentials: { schemaVersion: 1, token }, credentialsPath: paths.credentialsPath });
}

test('seedMonitor stores private cursors without notifying or replaying history', async (t) => {
  const paths = makeFixture(t);
  prepare(paths);
  const notifications = [];
  const state = await seedMonitor({
    ...paths,
    inspect,
    now: () => '2026-09-17T16:00:00.000Z',
    poll: () => ({
      results: [
        { sourceId: 'project/design', newestCursor: '1710000005.000000', newIncomingCount: 0, eventId: 'slack:project/design:1710000005.000000' },
        { sourceId: 'project/dms', newestCursor: { D0123456789: '1710000010.000000' }, newIncomingCount: 0, eventId: 'slack:project/dms:abcd1234abcd1234' },
      ],
    }),
  });

  assert.deepEqual(state.cursors['project/design'], '1710000005.000000');
  assert.equal(state.identitySha256, identitySha256);
  assert.equal(notifications.length, 0);
  assert.equal(statSync(paths.configPath).mode & 0o777, 0o600);
  assert.equal(statSync(paths.credentialsPath).mode & 0o777, 0o600);
  assert.equal(statSync(paths.statePath).mode & 0o777, 0o600);
  assert.equal(readFileSync(paths.statePath, 'utf8').includes(token), false);
  assert.equal(readFileSync(paths.statePath, 'utf8').includes('C0123456789'), false);
});

test('runMonitor notifies once for a batch and advances every cursor', async (t) => {
  const paths = makeFixture(t);
  prepare(paths);
  await seedMonitor({
    ...paths,
    inspect,
    poll: () => ({ results: [
      { sourceId: 'project/design', newestCursor: '1710000005.000000', newIncomingCount: 0, eventId: 'slack:project/design:1710000005.000000' },
      { sourceId: 'project/dms', newestCursor: { D0123456789: '1710000010.000000' }, newIncomingCount: 0, eventId: 'slack:project/dms:seeded' },
    ] }),
  });
  const notifications = [];
  const pollResults = [
    { results: [
      { sourceId: 'project/design', newestCursor: '1710000008.000000', newIncomingCount: 2, eventId: 'slack:project/design:1710000008.000000' },
      { sourceId: 'project/dms', newestCursor: { D0123456789: '1710000010.000000' }, newIncomingCount: 0, eventId: 'slack:project/dms:same' },
    ] },
    { results: [
      { sourceId: 'project/design', newestCursor: '1710000008.000000', newIncomingCount: 0, eventId: 'slack:project/design:1710000008.000000' },
      { sourceId: 'project/dms', newestCursor: { D0123456789: '1710000010.000000' }, newIncomingCount: 0, eventId: 'slack:project/dms:same' },
    ] },
  ];
  const poll = () => pollResults.shift();
  const notify = async (title, body) => notifications.push({ title, body });

  await runMonitor({ ...paths, inspect, poll, notify, now: () => '2026-09-17T16:00:30.000Z' });
  await runMonitor({ ...paths, inspect, poll, notify, now: () => '2026-09-17T16:01:00.000Z' });

  assert.deepEqual(notifications, [{ title: 'Project Slack', body: '2 new messages from Design' }]);
  const state = JSON.parse(readFileSync(paths.statePath, 'utf8'));
  assert.equal(state.cursors['project/design'], '1710000008.000000');
  assert.equal(state.queue[0].status, 'delivered');
  assert.equal(state.queue[0].source, 'slack');
  assert.equal(JSON.stringify(state).includes('secret'), false);
  assert.deepEqual(safeStatus(paths).recentDeliveries, [{
    subscriptionId: 'project/design',
    displayName: 'Design',
    incomingCount: 2,
    deliveredAt: '2026-09-17T16:00:30.000Z',
  }]);
  assert.equal(JSON.stringify(safeStatus(paths)).includes('C0123456789'), false);
});

test('handler mode sends one event per Slack post and no arrival notification', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({
    config: {
      schemaVersion: 1, pollIntervalSeconds: 30, notificationTitle: 'Project Slack', delivery: 'handler', handlerCommand: ['/usr/bin/node', '/tmp/slack-event.mjs'],
      subscriptions: [{ subscriptionId: 'project/alerts', displayName: 'Project alerts', selector: { kind: 'conversation', conversationId: 'C0123456789' } }],
    },
    configPath: paths.configPath,
  });
  configureCredentials({ credentials: { schemaVersion: 1, token }, credentialsPath: paths.credentialsPath });
  await seedMonitor({ ...paths, inspect, poll: () => ({ results: [
    { sourceId: 'project/alerts', newestCursor: '1710000001.000000', newIncomingCount: 0, messageTimestamps: [], eventId: 'seed' },
  ] }) });
  const dispatched = [];
  const notifications = [];
  await runMonitor({
    ...paths, inspect,
    poll: () => ({ results: [{
      sourceId: 'project/alerts', newestCursor: '1710000003.000000', newIncomingCount: 2,
      messageTimestamps: ['1710000002.000000', '1710000003.000000'], eventId: 'batch',
    }] }),
    projectDelivery: async (event) => { dispatched.push(event); return { status: 'ACCEPTED' }; },
    notify: async (...args) => notifications.push(args),
  });
  assert.deepEqual(dispatched.map((event) => event.ts), ['1710000002.000000', '1710000003.000000']);
  assert.deepEqual(notifications, []);
  const state = JSON.parse(readFileSync(paths.statePath, 'utf8'));
  assert.deepEqual(state.queue.map((event) => event.status), ['delivered', 'delivered']);
  assert.equal(JSON.stringify(state).includes('attachments'), false);
  assert.equal(safeStatus(paths).delivery, 'handler');
});

test('thread watches require handler mode and their configured channel', () => {
  const handler = {
    ...config(), delivery: 'handler', handlerCommand: ['/usr/bin/node', '/tmp/slack-event.mjs'],
    subscriptions: [{ subscriptionId: 'project/alerts', displayName: 'Alerts', selector: { kind: 'conversation', conversationId: 'C0123456789' } }],
  };
  assert.equal(requireDispatchJobChannel(handler, 'C0123456789'), 'C0123456789');
  assert.throws(() => requireDispatchJobChannel(handler, 'C9876543210'), { code: 'JOB_CHANNEL_NOT_CONFIGURED' });
  assert.throws(() => requireDispatchJobChannel(config(), 'C0123456789'), { code: 'JOB_CHANNEL_NOT_CONFIGURED' });

});

test('handler mode leaves a queued chat event pending until the worker finishes', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({ config: {
    schemaVersion: 1, pollIntervalSeconds: 30, notificationTitle: 'Project Slack', delivery: 'handler',
    handlerCommand: ['/usr/bin/node', '/tmp/slack-event.mjs'],
    subscriptions: [{ subscriptionId: 'project/alerts', displayName: 'Alerts',
      selector: { kind: 'conversation', conversationId: 'C0123456789' } }],
  }, configPath: paths.configPath });
  configureCredentials({ credentials: { schemaVersion: 1, token }, credentialsPath: paths.credentialsPath });
  await seedMonitor({ ...paths, inspect, poll: () => ({ results: [{
    sourceId: 'project/alerts', newestCursor: '1710000001.000000', newIncomingCount: 0,
    messageTimestamps: [], eventId: 'seed',
  }] }) });
  let completed = false;
  const deliveries = [];
  const projectDelivery = (raw) => {
    deliveries.push(raw.id);
    return { status: completed ? 'ACCEPTED' : 'WAITING' };
  };
  await runMonitor({ ...paths, inspect, projectDelivery, poll: () => ({ results: [{
    sourceId: 'project/alerts', newestCursor: '1710000002.000000', newIncomingCount: 1,
    messageTimestamps: ['1710000002.000000'], eventId: 'poll',
  }] }) });
  assert.equal(JSON.parse(readFileSync(paths.statePath, 'utf8')).queue[0].status, 'pending');
  completed = true;
  await runMonitor({ ...paths, inspect, projectDelivery, poll: () => ({ results: [{
    sourceId: 'project/alerts', newestCursor: '1710000002.000000', newIncomingCount: 0,
    messageTimestamps: [], eventId: 'same',
  }] }) });
  assert.deepEqual(deliveries, ['slack:C0123456789:1710000002.000000',
    'slack:C0123456789:1710000002.000000']);
  assert.equal(JSON.parse(readFileSync(paths.statePath, 'utf8')).queue[0].status, 'delivered');
});

test('a screened-out Slack post needs review while later posts still dispatch', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({
    config: {
      schemaVersion: 1, pollIntervalSeconds: 30, notificationTitle: 'Project Slack', delivery: 'handler', handlerCommand: ['/usr/bin/node', '/tmp/slack-event.mjs'],
      subscriptions: [{ subscriptionId: 'project/alerts', displayName: 'Project alerts', selector: { kind: 'conversation', conversationId: 'C0123456789' } }],
    },
    configPath: paths.configPath,
  });
  configureCredentials({ credentials: { schemaVersion: 1, token }, credentialsPath: paths.credentialsPath });
  await seedMonitor({ ...paths, inspect, poll: () => ({ results: [
    { sourceId: 'project/alerts', newestCursor: '1710000001.000000', newIncomingCount: 0, messageTimestamps: [], eventId: 'seed' },
  ] }) });
  const notifications = [];
  const dispatched = [];
  await runMonitor({
    ...paths, inspect,
    poll: () => ({ results: [{
      sourceId: 'project/alerts', newestCursor: '1710000003.000000', newIncomingCount: 2,
      messageTimestamps: ['1710000002.000000', '1710000003.000000'], eventId: 'batch',
    }] }),
    projectDelivery: async (event) => { dispatched.push(event.ts); return { status: event.ts === '1710000002.000000' ? 'blocked' : 'ACCEPTED' }; },
    notify: async (...args) => notifications.push(args),
  });
  assert.deepEqual(dispatched, ['1710000002.000000', '1710000003.000000']);
  assert.deepEqual(notifications, []);
  assert.deepEqual(JSON.parse(readFileSync(paths.statePath, 'utf8')).queue.map(({ status }) => status), ['delivered']);
  assert.equal(safeStatus(paths).status, 'STALE');
  assert.equal(safeStatus(paths).blockedEventCount, 1);
  assert.equal(safeStatus(paths).failedEventCount, 1);
  assert.equal(safeStatus(paths).recentDeliveries.length, 1);
  const blockedId = 'slack:C0123456789:1710000002.000000';
  const receiptKey = createHash('sha256').update(blockedId).digest('hex').slice(0, 32);
  const receiptPath = path.join(paths.root, 'project-deliveries', `${receiptKey}.json`);
  assert.throws(() => acknowledgeEvent(paths, blockedId), { code: 'EVENT_NOT_BLOCKED' });
  writePrivateJson(receiptPath, { eventId: blockedId, state: 'done', result: { status: 'blocked' } });
  assert.deepEqual(acknowledgeEvent(paths, blockedId), {
    status: 'ACKNOWLEDGED', code: 'BLOCKED_EVENT_ACKNOWLEDGED', eventId: 'slack:C0123456789:1710000002.000000',
  });
  assert.equal(safeStatus(paths).blockedEventCount, 0);
  assert.equal(JSON.parse(readFileSync(receiptPath, 'utf8')).result.status, 'blocked');
});

test('a duplicate screened-out receipt restores the blocked marker after restart', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({
    config: {
      schemaVersion: 1, pollIntervalSeconds: 30, notificationTitle: 'Project Slack', delivery: 'handler', handlerCommand: ['/usr/bin/node', '/tmp/slack-event.mjs'],
      subscriptions: [{ subscriptionId: 'project/alerts', displayName: 'Project alerts', selector: { kind: 'conversation', conversationId: 'C0123456789' } }],
    }, configPath: paths.configPath,
  });
  configureCredentials({ credentials: { schemaVersion: 1, token }, credentialsPath: paths.credentialsPath });
  await seedMonitor({ ...paths, inspect, poll: () => ({ results: [
    { sourceId: 'project/alerts', newestCursor: '1710000001.000000', newIncomingCount: 0, messageTimestamps: [], eventId: 'seed' },
  ] }) });
  await runMonitor({
    ...paths, inspect,
    poll: () => ({ results: [{ sourceId: 'project/alerts', newestCursor: '1710000002.000000', newIncomingCount: 1,
      messageTimestamps: ['1710000002.000000'], eventId: 'batch' }] }),
    projectDelivery: async () => ({ status: 'DUPLICATE', delivery: 'screened_out' }),
    notify: async () => { throw new Error('no arrival banner'); },
  });
  assert.equal(safeStatus(paths).blockedEventCount, 1);
  assert.equal(safeStatus(paths).recentDeliveries.length, 0);
  assert.deepEqual(JSON.parse(readFileSync(paths.statePath, 'utf8')).queue, []);
});

test('many blocked alerts remain readable without filling the normal queue', async (t) => {
  const paths = makeFixture(t);
  configureMonitor({ config: {
    schemaVersion: 1, pollIntervalSeconds: 30, notificationTitle: 'Project Slack', delivery: 'handler', handlerCommand: ['/usr/bin/node', '/tmp/slack-event.mjs'],
    subscriptions: [{ subscriptionId: 'project/alerts', displayName: 'Project alerts', selector: { kind: 'conversation', conversationId: 'C0123456789' } }],
  }, configPath: paths.configPath });
  configureCredentials({ credentials: { schemaVersion: 1, token }, credentialsPath: paths.credentialsPath });
  await seedMonitor({ ...paths, inspect, poll: () => ({ results: [
    { sourceId: 'project/alerts', newestCursor: '1710000001.000000', newIncomingCount: 0, messageTimestamps: [], eventId: 'seed' },
  ] }) });
  for (let index = 1; index <= 800; index += 1) {
    const ts = `1710000002.${String(index).padStart(6, '0')}`;
    const eventId = `slack:C0123456789:${ts}`;
    const key = createHash('sha256').update(eventId).digest('hex').slice(0, 32);
    writePrivateJson(path.join(paths.root, 'blocked', `${key}.json`), { eventId, subscriptionId: 'project/alerts', blockedAt: '2026-10-08T12:00:00Z' });
  }
  assert.equal(safeStatus(paths).blockedEventCount, 800);
  assert.ok(statSync(paths.statePath).size < 256 * 1024);
  await runMonitor({ ...paths, inspect, poll: () => ({ results: [
    { sourceId: 'project/alerts', newestCursor: '1710000001.000000', newIncomingCount: 0, messageTimestamps: [], eventId: 'same' },
  ] }), dispatch: async () => { throw new Error('nothing to dispatch'); } });
  assert.equal(safeStatus(paths).blockedEventCount, 800);
});

test('runMonitor keeps cursors and deduplicates a repeated poll failure alert', async (t) => {
  const paths = makeFixture(t);
  prepare(paths);
  await seedMonitor({
    ...paths,
    inspect,
    poll: () => ({ results: [
      { sourceId: 'project/design', newestCursor: '1710000005.000000', newIncomingCount: 0, eventId: 'slack:project/design:1710000005.000000' },
      { sourceId: 'project/dms', newestCursor: { D0123456789: '1710000010.000000' }, newIncomingCount: 0, eventId: 'slack:project/dms:seeded' },
    ] }),
  });
  const notifications = [];
  const poll = () => { throw Object.assign(new Error('private slack body'), { code: 'SLACK_SCOPE_FAILED' }); };
  const notify = async (title, body) => notifications.push({ title, body });

  await assert.rejects(() => runMonitor({ ...paths, inspect, poll, notify }), /private slack body/);
  await assert.rejects(() => runMonitor({ ...paths, inspect, poll, notify }), /private slack body/);

  assert.deepEqual(notifications, [{ title: 'Project Slack', body: 'Slack monitoring needs attention' }]);
  const state = JSON.parse(readFileSync(paths.statePath, 'utf8'));
  assert.equal(state.cursors['project/design'], '1710000005.000000');
  assert.equal(readFileSync(paths.statePath, 'utf8').includes('private slack body'), false);
});

test('runMonitor blocks a changed Slack identity until it is explicitly reseeded', async (t) => {
  const paths = makeFixture(t);
  prepare(paths);
  await seedMonitor({
    ...paths,
    inspect,
    poll: () => ({ results: [
      { sourceId: 'project/design', newestCursor: '1710000005.000000', newIncomingCount: 0, eventId: 'slack:project/design:1710000005.000000' },
      { sourceId: 'project/dms', newestCursor: { D0123456789: '1710000010.000000' }, newIncomingCount: 0, eventId: 'slack:project/dms:seeded' },
    ] }),
  });

  await assert.rejects(
    () => runMonitor({
      ...paths,
      inspect: () => ({ ...inspect(), identitySha256: 'b'.repeat(64) }),
      poll: () => { throw new Error('must not poll'); },
    }),
    (error) => error.code === 'SLACK_IDENTITY_CHANGED',
  );
});

test('watchMonitor runs the bounded poll loop at the configured interval', async () => {
  const calls = [];
  const sleeps = [];
  await watchMonitor({
    paths: { marker: 'safe' },
    run: async (paths) => calls.push(paths),
    sleep: async (milliseconds) => sleeps.push(milliseconds),
    intervalMilliseconds: 30_000,
    maxIterations: 2,
  });
  assert.deepEqual(calls, [{ marker: 'safe' }, { marker: 'safe' }]);
  assert.deepEqual(sleeps, [30_000]);
});

test('renderLaunchAgent supervises the persistent bounded watcher', () => {
  const plist = renderLaunchAgent({
    nodePath: '/opt/node',
    scriptPath: '/opt/local-automation.mjs',
    stdoutPath: '/tmp/monitor.out',
    stderrPath: '/tmp/monitor.err',
  });
  assert.match(plist, /<integer>30<\/integer>/);
  assert.match(plist, /<string>slack<\/string>/);
  assert.match(plist, /<string>watch<\/string>/);
  assert.match(plist, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:/);
  assert.doesNotMatch(plist, /StartInterval/);
  assert.doesNotMatch(plist, /xoxp-|C0123456789|message body/);
});

test('installLaunchAgent retries bootstrap while launchd finishes an old-service bootout', async (t) => {
  const paths = makeFixture(t);
  paths.plistPath = path.join(paths.root, 'monitor.plist');
  paths.stdoutPath = path.join(paths.root, 'out.log');
  paths.stderrPath = path.join(paths.root, 'err.log');
  prepare(paths);
  await seedMonitor({
    ...paths,
    inspect,
    poll: () => ({ results: [
      { sourceId: 'project/design', newestCursor: '1710000005.000000', newIncomingCount: 0, eventId: 'slack:project/design:1710000005.000000' },
      { sourceId: 'project/dms', newestCursor: { D0123456789: '1710000010.000000' }, newIncomingCount: 0, eventId: 'slack:project/dms:seeded' },
    ] }),
  });
  let bootstrapAttempts = 0;
  const runLaunchctl = (args) => {
    if (args[0] === 'print') return { status: 0 };
    if (args[0] === 'bootout') return { status: 0 };
    if (args[0] === 'bootstrap') {
      bootstrapAttempts += 1;
      return { status: bootstrapAttempts === 1 ? 5 : 0 };
    }
    return { status: 0 };
  };
  writeFileSync(paths.plistPath, 'old plist', { mode: 0o600 });

  const result = installLaunchAgent(paths, { runLaunchctl, pause: () => {} });

  assert.equal(result.code, 'MONITOR_READY');
  assert.equal(bootstrapAttempts, 2);
});
