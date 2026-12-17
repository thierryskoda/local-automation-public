import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { acceptProjectDelivery, inspectProjectDelivery, reconcileProjectDelivery,
  workProjectDelivery } from '../connectors/slack/project-delivery.mjs';
import { writePrivateJson } from '../core/private-state.mjs';

const channel = 'C0123456789';
const ts = '1710000000.000001';
const event = { event: 'message', id: `slack:${channel}:${ts}`, channelId: channel, ts };
const config = { subscriptions: [{ selector: { kind: 'conversation', conversationId: channel } }],
  handlerCommand: ['/usr/bin/node', '/tmp/project-handler.mjs'] };

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'slack-project-delivery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { statePath: path.join(root, 'state.json') };
}

test('an accepted source event runs once and retains its completed chat identity', async (t) => {
  const paths = fixture(t);
  const spawned = [];
  const first = acceptProjectDelivery(event, { ...paths, config,
    spawnImpl: (...args) => { spawned.push(args); return { on() {}, unref() {} }; } });
  assert.equal(first.status, 'WAITING');
  assert.equal(spawned.length, 1);
  let calls = 0;
  const result = await workProjectDelivery(first.receiptKey, { ...paths,
    readMessage: async () => ({ id: event.id, text: 'release' }),
    runHandler: (binary, args, options) => {
      calls += 1;
      assert.deepEqual([binary, ...args], config.handlerCommand);
      assert.equal(JSON.parse(options.input).id, event.id);
      return { status: 0, stdout: JSON.stringify({ status: 'ACCEPTED', eventId: event.id,
        threadId: '00000000-0000-7000-8000-000000000000' }) };
    },
  });
  assert.equal(result.status, 'ACCEPTED');
  assert.equal(inspectProjectDelivery(event.id, paths).threadId, result.threadId);
  assert.equal(acceptProjectDelivery(event, { ...paths, config, spawnImpl: () => {
    throw new Error('replayed');
  } }).status, 'ACCEPTED');
  assert.equal(calls, 1);
});

test('an invalid source identity never launches a worker', (t) => {
  const paths = fixture(t);
  assert.throws(() => acceptProjectDelivery({ ...event, channelId: 'C9999999999' }, {
    ...paths, config, spawnImpl: () => { throw new Error('launched'); },
  }), { code: 'SLACK_PROJECT_EVENT_INVALID' });
});

test('a handler failure after invocation holds the event for manual reconciliation', async (t) => {
  const paths = fixture(t);
  const accepted = acceptProjectDelivery(event, { ...paths, config,
    spawnImpl: () => ({ on() {}, unref() {} }) });
  await assert.rejects(() => workProjectDelivery(accepted.receiptKey, { ...paths,
    readMessage: async () => ({ id: event.id, text: 'source' }),
    runHandler: () => ({ status: 1, stdout: '' }),
  }), { code: 'SLACK_PROJECT_HANDLER_FAILED' });
  assert.equal(inspectProjectDelivery(event.id, paths).status, 'ATTENTION');
  assert.throws(() => acceptProjectDelivery(event, { ...paths, config,
    spawnImpl: () => { throw new Error('replayed'); },
  }), { code: 'SLACK_PROJECT_UNCERTAIN' });
  const recovered = await reconcileProjectDelivery(event.id, { ...paths,
    inspect: () => ({ state: 'done', eventId: event.id, workflow: 'sdk-alert',
      threadId: '00000000-0000-7000-8000-000000000000', delivery: 'started' }),
  });
  assert.equal(recovered.status, 'ACCEPTED');
  assert.equal(acceptProjectDelivery(event, { ...paths, config,
    spawnImpl: () => { throw new Error('replayed'); },
  }).status, 'ACCEPTED');
});

test('a stopped pre-handler source read can retry without a second Codex call', async (t) => {
  const paths = fixture(t);
  const accepted = acceptProjectDelivery(event, { ...paths, config,
    spawnImpl: () => ({ on() {}, unref() {} }) });
  const file = path.join(path.dirname(paths.statePath), 'project-deliveries', `${accepted.receiptKey}.json`);
  writePrivateJson(file, { ...JSON.parse(readFileSync(file, 'utf8')), state: 'preparing' });
  let calls = 0;
  const result = await workProjectDelivery(accepted.receiptKey, { ...paths,
    readMessage: async () => ({ id: event.id, text: 'source' }),
    runHandler: () => {
      calls += 1;
      return { status: 0, stdout: JSON.stringify({ status: 'blocked', eventId: event.id }) };
    },
  });
  assert.equal(result.status, 'blocked');
  assert.equal(calls, 1);
});

test('reconciliation does not mark a watch delivered until its project handler closes it', async (t) => {
  const paths = fixture(t);
  const watch = { event: 'thread_job', id: 'slack-job:watch_42:1710000001.000001',
    channelId: channel, ts: '1710000001.000001', jobId: 'watch_42',
    jobsPath: path.join(path.dirname(paths.statePath), 'jobs.json') };
  const first = acceptProjectDelivery(watch, { ...paths, config,
    spawnImpl: () => ({ on() {}, unref() {} }) });
  const file = path.join(path.dirname(paths.statePath), 'project-deliveries', `${first.receiptKey}.json`);
  writePrivateJson(file, { ...JSON.parse(readFileSync(file, 'utf8')), state: 'uncertain',
    sourceEvent: { id: watch.id, kind: 'thread_job', text: 'watched reply' } });
  const threadId = '00000000-0000-7000-8000-000000000000';
  const options = { ...paths,
    inspect: () => ({ state: 'done', eventId: watch.id, workflow: 'slack-watch',
      threadId, delivery: 'started' }),
    remember: () => {},
    listJobs: () => [{ jobId: 'watch_42', status: 'open' }],
  };
  const held = await reconcileProjectDelivery(watch.id, { ...options,
    runHandler: () => ({ status: 1, stdout: '' }) });
  assert.equal(held.status, 'ATTENTION');
  const completed = await reconcileProjectDelivery(watch.id, { ...options,
    runHandler: () => ({ status: 0, stdout: JSON.stringify({ status: 'ACCEPTED',
      eventId: watch.id, threadId }) }) });
  assert.equal(completed.status, 'ACCEPTED');
  writePrivateJson(file, { ...JSON.parse(readFileSync(file, 'utf8')), state: 'uncertain' });
  const alreadyClosed = await reconcileProjectDelivery(watch.id, { ...options,
    listJobs: () => [{ jobId: 'watch_42', status: 'done', closedReason: 'finished' }],
    runHandler: () => { throw new Error('must not replay a closed watch'); } });
  assert.equal(alreadyClosed.status, 'ACCEPTED');
});
