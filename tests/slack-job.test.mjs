import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { isThreadJobReply, pollThreadJobReplies } from '../connectors/slack/client.mjs';
import {
  addThreadJob, finishThreadJob, listThreadJobs, planThreadJob, prepareThreadJob, publicThreadJob,
  recordJobPoll, rememberJobThread, threadJobEventId,
} from '../connectors/slack/jobs.mjs';
import {
  configureCredentials, configureMonitor, runMonitor, safeStatus, seedMonitor,
} from '../connectors/slack/monitor.mjs';
import { writePrivateJson } from '../core/private-state.mjs';

const token = 'xoxp-1234567890-1234567890-aaaaaaaaaaaaaaaaaaaaaaaa';
const identitySha256 = 'b'.repeat(64);
const owner = 'U0123456789';
const channel = 'C0123456789';
const threadTs = '1710000000.000100';
const now = '2099-10-08T15:00:00.000Z';
const later = '2099-10-09T15:00:00.000Z';

function temp(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'slack-job-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function request(jobId = 'exampleorg/recording') {
  return {
    conversationId: channel, displayName: 'Recording watch', expiresAt: later,
    goal: 'Capture the recording when it is posted.', jobId, threadTs,
  };
}

function add(root, jobId) {
  return addThreadJob({
    jobsPath: path.join(root, 'jobs.json'), input: request(jobId), cursor: '1710000001.000000', now,
  });
}

function reply(ts, extra = {}) {
  return { type: 'message', thread_ts: threadTs, ts, user: 'U999999999', text: 'the recording', ...extra };
}

test('a thread reply keeps file shares and bots, and drops the owner, edits, and the parent', () => {
  const scope = { threadTs, userId: owner };
  assert.equal(isThreadJobReply(reply('1710000002.000000'), scope), true);
  assert.equal(isThreadJobReply(reply('1710000002.000000', { subtype: 'file_share', files: [{ id: 'F1' }] }), scope), true);
  assert.equal(isThreadJobReply(reply('1710000002.000000', { user: undefined, bot_id: 'B012345678' }), scope), true);
  assert.equal(isThreadJobReply(reply('1710000002.000000', { user: owner }), scope), false);
  assert.equal(isThreadJobReply(reply('1710000002.000000', { subtype: 'message_changed' }), scope), false);
  assert.equal(isThreadJobReply(reply('1710000002.000000', { subtype: 'message_deleted' }), scope), false);
  assert.equal(isThreadJobReply(reply(threadTs), scope), false);
});

test('polling a thread skips the owner and refuses a truncated page', async () => {
  const fetchImpl = async () => ({
    ok: true, status: 200, json: async () => ({ ok: true, messages: [
      reply(threadTs, { user: owner, text: 'question' }),
      reply('1710000002.000000', { user: owner, text: 'mine' }),
      reply('1710000003.000000', { subtype: 'file_share', text: 'recording' }),
    ] }),
  });
  const page = await pollThreadJobReplies({
    token, userId: owner, conversationId: channel, threadTs, oldest: '1710000001.000000', fetchImpl,
  });
  assert.deepEqual(page.timestamps, ['1710000003.000000']);
  await assert.rejects(() => pollThreadJobReplies({
    token, userId: owner, conversationId: channel, threadTs, oldest: '1710000001.000000',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, has_more: true, messages: [] }) }),
  }), { code: 'SLACK_POLL_INCOMPLETE' });
});

test('one reply starts the watch and a burst waits until that chat exists', (t) => {
  const root = temp(t);
  const job = add(root);
  const first = planThreadJob(job, new Set(), ['1710000003.000000', '1710000002.000000'], '1710000003.000000');
  assert.deepEqual(first.events, [threadJobEventId(job.jobId, '1710000002.000000')]);
  assert.deepEqual(first.job.backlog, ['1710000002.000000', '1710000003.000000']);
  const queued = new Set(first.events);
  const held = planThreadJob({ ...first.job, threadId: 'pending' }, queued, [], '1710000003.000000');
  assert.deepEqual(held.events, []);
  const ready = planThreadJob({ ...held.job, threadId: 'codex-1' }, queued, ['1710000004.000000'], '1710000004.000000');
  assert.deepEqual(ready.events, [
    threadJobEventId(job.jobId, '1710000003.000000'),
    threadJobEventId(job.jobId, '1710000004.000000'),
  ]);
  assert.throws(() => planThreadJob(job, new Set(), [], '1710000000.000100'), { code: 'JOB_INVALID' });
});

test('finish is idempotent and expiry closes a watch before a late reply is dispatched', (t) => {
  const root = temp(t);
  const jobsPath = path.join(root, 'jobs.json');
  const job = add(root);
  const finished = finishThreadJob({ jobsPath, jobId: job.jobId, now });
  const again = finishThreadJob({ jobsPath, jobId: job.jobId, now: later });
  assert.equal(again.status, 'done');
  assert.equal(again.closedReason, 'finished');
  assert.equal(again.closedAt, finished.closedAt);
  assert.equal(publicThreadJob(again).goal, undefined);

  const expiring = add(root, 'exampleorg/other');
  const polled = recordJobPoll({
    jobsPath, repliesByJobId: { [expiring.jobId]: { timestamps: ['1710000008.000000'], newestCursor: '1710000008.000000' } },
    queuedEventIds: new Set(), now: '2099-11-08T15:00:00.000Z',
  });
  assert.deepEqual(polled.events, []);
  assert.equal(polled.jobs.find((item) => item.jobId === expiring.jobId).closedReason, 'expired');
});

test('the first reply claims the only chat and a second reply waits', (t) => {
  const root = temp(t);
  const jobsPath = path.join(root, 'jobs.json');
  const job = add(root);
  const raw = (ts) => ({
    event: 'thread_job', id: threadJobEventId(job.jobId, ts), jobId: job.jobId,
    channelId: channel, threadTs, ts, jobsPath,
  });
  const first = prepareThreadJob(raw('1710000002.000000'), now);
  const second = prepareThreadJob(raw('1710000003.000000'), now);
  assert.equal(first.status, 'READY');
  assert.equal(first.action, 'start');
  assert.equal(second.status, 'WAITING');
  const saved = rememberJobThread({ jobsPath, jobId: job.jobId, threadId: 'codex-1' });
  assert.equal(saved.threadId, 'codex-1');
  assert.equal(prepareThreadJob(raw('1710000003.000000'), now).action, 'send');
  finishThreadJob({ jobsPath, jobId: job.jobId, now });
  assert.equal(prepareThreadJob(raw('1710000004.000000'), now).status, 'OBSOLETE');
});

function monitorPaths(root) {
  return {
    root,
    configPath: path.join(root, 'config.json'),
    credentialsPath: path.join(root, 'credentials.json'),
    statePath: path.join(root, 'state.json'),
    jobsPath: path.join(root, 'jobs.json'),
    lockPath: path.join(root, 'run.lock'),
  };
}

function inspect() {
  return { teamId: 'T0123456789', userId: owner, identitySha256 };
}

async function seeded(t) {
  const paths = monitorPaths(temp(t));
  configureMonitor({
    config: {
      schemaVersion: 1, pollIntervalSeconds: 30, notificationTitle: 'Project Slack', delivery: 'handler', handlerCommand: ['/usr/bin/node', '/tmp/slack-event.mjs'],
      subscriptions: [{ subscriptionId: 'project/alerts', displayName: 'Project alerts', selector: { kind: 'conversation', conversationId: 'C0123456789' } }],
    },
    configPath: paths.configPath,
  });
  configureCredentials({ credentials: { schemaVersion: 1, token }, credentialsPath: paths.credentialsPath });
  await seedMonitor({
    ...paths, inspect, now: () => new Date().toISOString(),
    poll: () => ({ results: [{ sourceId: 'project/alerts', newestCursor: '1710000001.000000', newIncomingCount: 0, messageTimestamps: [], eventId: 'seed' }] }),
  });
  return paths;
}

test('a project-handler poll with no jobs file still delivers channel posts', async (t) => {
  const paths = await seeded(t);
  const dispatched = [];
  await runMonitor({
    ...paths, inspect, now: () => new Date().toISOString(),
    pollJobs: () => { throw new Error('jobs should not be polled'); },
    poll: () => ({ results: [{
      sourceId: 'project/alerts', newestCursor: '1710000003.000000', newIncomingCount: 1,
      messageTimestamps: ['1710000003.000000'], eventId: 'batch',
    }] }),
    projectDelivery: async (event) => { dispatched.push(event); return { status: 'ACCEPTED' }; },
  });
  assert.deepEqual(dispatched.map((event) => event.event), ['message']);
  assert.equal(safeStatus(paths).jobs.length, 0);
});

test('a thread-watch poll failure still delivers channel posts and clears when the watch can be read', async (t) => {
  const paths = await seeded(t);
  add(paths.root);
  const dispatched = [];
  const channelPoll = () => ({ results: [{
    sourceId: 'project/alerts', newestCursor: '1710000003.000000', newIncomingCount: 1,
    messageTimestamps: ['1710000003.000000'], eventId: 'batch',
  }] });
  await runMonitor({
    ...paths, inspect, now: () => new Date().toISOString(),
    poll: channelPoll,
    pollJobs: async () => { throw Object.assign(new Error('channel missing'), { code: 'SLACK_SCOPE_FAILED' }); },
    projectDelivery: async (event) => { dispatched.push(event.event); return { status: 'ACCEPTED' }; },
  });
  assert.deepEqual(dispatched, ['message']);
  assert.equal(safeStatus(paths).jobPollError, 'SLACK_SCOPE_FAILED');
  assert.equal(safeStatus(paths).healthy, false);
  const recovered = [];
  await runMonitor({
    ...paths, inspect, now: () => new Date().toISOString(),
    poll: () => ({ results: [{ sourceId: 'project/alerts', newestCursor: '1710000003.000000', newIncomingCount: 0, messageTimestamps: [], eventId: 'same' }] }),
    pollJobs: async () => ({ newestCursor: '1710000001.000000', timestamps: [] }),
    projectDelivery: async (event) => { recovered.push(event); return { status: 'ACCEPTED' }; },
  });
  assert.deepEqual(recovered, []);
  assert.equal(safeStatus(paths).jobPollError, null);
  assert.equal(safeStatus(paths).healthy, true);
});

test('a reply that must wait keeps its queue attempt at zero', async (t) => {
  const paths = await seeded(t);
  add(paths.root);
  let calls = 0;
  const run = () => runMonitor({
    ...paths, inspect, now: () => new Date().toISOString(),
    pollJobs: async () => ({ newestCursor: '1710000002.000000', timestamps: ['1710000002.000000'] }),
    poll: () => ({ results: [{ sourceId: 'project/alerts', newestCursor: '1710000001.000000', newIncomingCount: 0, messageTimestamps: [], eventId: 'same' }] }),
    projectDelivery: async () => { calls += 1; return { status: 'WAITING' }; },
  });
  await run();
  await run();
  const queued = JSON.parse(readFileSync(paths.statePath, 'utf8')).queue.find((event) => event.payload.jobId);
  assert.equal(calls, 3);
  assert.equal(queued.status, 'pending');
  assert.equal(queued.attempts, 0);
});

test('a burst enqueues one reply until the chat exists, then sends the rest to that chat', async (t) => {
  const paths = await seeded(t);
  add(paths.root);
  const dispatched = [];
  const pollJobs = async () => ({ newestCursor: '1710000004.000000', timestamps: ['1710000002.000000', '1710000003.000000', '1710000004.000000'] });
  await runMonitor({
    ...paths, inspect, now: () => new Date().toISOString(), pollJobs,
    poll: () => ({ results: [{ sourceId: 'project/alerts', newestCursor: '1710000001.000000', newIncomingCount: 0, messageTimestamps: [], eventId: 'same' }] }),
    projectDelivery: async (event) => { dispatched.push(event.ts); return { status: 'ACCEPTED' }; },
  });
  assert.deepEqual(dispatched, ['1710000002.000000']);
  const waiting = JSON.parse(readFileSync(paths.statePath, 'utf8')).queue.filter((event) => event.payload.jobId);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].attempts, 1);

  await runMonitor({
    ...paths, inspect, now: () => new Date().toISOString(), pollJobs,
    poll: () => ({ results: [{ sourceId: 'project/alerts', newestCursor: '1710000001.000000', newIncomingCount: 0, messageTimestamps: [], eventId: 'same' }] }),
    projectDelivery: async (event) => { dispatched.push(`again:${event.ts}`); return { status: 'WAITING' }; },
  });
  assert.deepEqual(dispatched, ['1710000002.000000']);
  const still = JSON.parse(readFileSync(paths.statePath, 'utf8')).queue.find((event) => event.payload.jobId);
  assert.equal(still.status, 'delivered');

  const startId = threadJobEventId('exampleorg/recording', '1710000002.000000');
  prepareThreadJob({
    event: 'thread_job', id: startId, jobId: 'exampleorg/recording', channelId: channel, threadTs,
    ts: '1710000002.000000', jobsPath: paths.jobsPath,
  }, now);
  rememberJobThread({ jobsPath: paths.jobsPath, jobId: 'exampleorg/recording', threadId: 'codex-1' });
  await runMonitor({
    ...paths, inspect, now: () => new Date().toISOString(), pollJobs,
    poll: () => ({ results: [{ sourceId: 'project/alerts', newestCursor: '1710000001.000000', newIncomingCount: 0, messageTimestamps: [], eventId: 'same' }] }),
    projectDelivery: async (event) => { dispatched.push(event.ts); return { status: 'ACCEPTED' }; },
  });
  assert.deepEqual(dispatched, ['1710000002.000000', '1710000003.000000', '1710000004.000000']);
});
