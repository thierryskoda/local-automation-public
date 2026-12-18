import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { writePrivateJson } from '../core/private-state.mjs';
import { LocalStoreError } from '../connectors/whatsapp/local-store.mjs';
import {
  configureCapture,
  runCapture,
  safeCaptureStatus,
  seedCapture,
} from '../connectors/whatsapp/capture-worker.mjs';

function fixture(t, names = ['chat']) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'whatsapp-capture-test-'));
  const destinationRoot = path.join(root, 'repo');
  mkdirSync(path.join(destinationRoot, '.git'), { recursive: true });
  const paths = {
    configPath: path.join(root, 'config.json'),
    statePath: path.join(root, 'state.json'),
    lockPath: path.join(root, 'capture.lock'),
    monitorConfigPath: path.join(root, 'monitor.json'),
  };
  writePrivateJson(paths.monitorConfigPath, {
    schemaVersion: 1,
    pollIntervalSeconds: 5,
    notificationTitle: 'Safe title',
    subscriptions: names.map((name) => ({
      subscriptionId: `project/${name}`, displayName: 'Safe Chat',
      selector: { expectedChatName: `Private exact ${name}` },
    })),
  });
  configureCapture({
    configPath: paths.configPath,
    config: {
      schemaVersion: 1,
      pollIntervalSeconds: 15,
      sinkId: 'private-project/whatsapp',
      destinationRoot,
      destinationRelativeDirectory: 'evidence/whatsapp-inbox',
      timeZone: 'America/New_York',
      subscriptions: names.map((name) => `project/${name}`),
    },
  });
  seedCapture({
    configPath: paths.configPath,
    statePath: paths.statePath,
    initialCursors: Object.fromEntries(names.map((name) => [`project/${name}`, 10])),
    now: () => '2026-09-17T12:00:00.000Z',
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { paths, destinationRoot };
}

test('capture worker writes raw content without selectors and advances only after persistence', async (t) => {
  const { paths, destinationRoot } = fixture(t);
  const pages = [
    {
      nextLocalSequence: 11, newestLocalSequence: 12, hasMore: true,
      messages: [{
        messageId: 'message-11', localSequence: 11, direction: 'incoming', sender: 'Safe Chat',
        text: 'First exact body', textTruncated: false, timestamp: '2026-09-17T14:00:00.000Z', media: null,
      }],
    },
    {
      nextLocalSequence: 12, newestLocalSequence: 12, hasMore: false,
      messages: [{
        messageId: 'message-12', localSequence: 12, direction: 'outgoing', sender: 'You',
        text: 'Reply context', textTruncated: false, timestamp: '2026-09-17T14:01:00.000Z', media: null,
      }],
    },
  ];
  const result = await runCapture({
    ...paths,
    readAfter: async () => pages.shift(),
    now: () => '2026-09-17T14:02:00.000Z',
  });

  assert.equal(result.capturedMessageCount, 2);
  const artifact = readFileSync(path.join(destinationRoot, 'evidence/whatsapp-inbox/2026-09-17.jsonl'), 'utf8');
  assert.match(artifact, /First exact body/);
  assert.match(artifact, /Reply context/);
  assert.doesNotMatch(artifact, /Private exact chat/);
  assert.equal(statSync(path.join(destinationRoot, 'evidence/whatsapp-inbox/2026-09-17.jsonl')).mode & 0o777, 0o600);
  const state = JSON.parse(readFileSync(paths.statePath, 'utf8'));
  assert.equal(state.cursors['project/chat'], 12);
});

test('capture worker is idempotent when a persisted batch is replayed', async (t) => {
  const { paths, destinationRoot } = fixture(t);
  const page = {
    nextLocalSequence: 11, newestLocalSequence: 11, hasMore: false,
    messages: [{
      messageId: 'message-11', localSequence: 11, direction: 'incoming', sender: 'Safe Chat',
      text: 'One body', textTruncated: false, timestamp: '2026-09-17T14:00:00.000Z', media: null,
    }],
  };
  await runCapture({ ...paths, readAfter: async () => page, now: () => '2026-09-17T14:02:00.000Z' });
  const state = JSON.parse(readFileSync(paths.statePath, 'utf8'));
  state.cursors['project/chat'] = 10;
  writePrivateJson(paths.statePath, state);
  await runCapture({ ...paths, readAfter: async () => page, now: () => '2026-09-17T14:03:00.000Z' });

  const lines = readFileSync(path.join(destinationRoot, 'evidence/whatsapp-inbox/2026-09-17.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
});

test('capture worker saves healthy evidence during a missing binding and resumes the exact cursor on recovery', async (t) => {
  const { paths, destinationRoot } = fixture(t, ['missing', 'chat']);
  const seededAt = '2026-09-17T12:00:00.000Z';
  const captureFile = path.join(destinationRoot, 'evidence/whatsapp-inbox/2026-09-17.jsonl');
  let missing = true;
  const readAfter = ({ expectedChatName, afterLocalSequence }) => {
    if (missing && expectedChatName === 'Private exact missing') {
      throw new LocalStoreError('CHAT_NOT_FOUND', 'Private lookup failure');
    }
    const messages = afterLocalSequence === 10 ? [{
      messageId: 'message-11', localSequence: 11, direction: 'incoming', sender: 'Safe Chat',
      text: 'Fixture message', textTruncated: false, timestamp: '2026-09-17T14:00:00.000Z', media: null,
    }] : [];
    return { nextLocalSequence: 11, newestLocalSequence: 11, hasMore: false, messages };
  };
  const run = () => runCapture({ ...paths, readAfter, now: () => '2026-09-17T14:02:00.000Z' });
  assert.deepEqual(await run(), {
    status: 'PARTIAL', code: 'CAPTURE_PARTIAL', capturedMessageCount: 1,
    unavailableSubscriptionIds: ['project/missing'],
  });
  const partial = safeCaptureStatus(paths);
  assert.equal(partial.status, 'PARTIAL');
  assert.equal(partial.healthy, false);
  assert.equal(partial.lastSuccessfulCaptureAt, seededAt);
  assert.ok(partial.lastPartialCaptureAt > seededAt);
  assert.deepEqual(JSON.parse(readFileSync(paths.statePath, 'utf8')).cursors, { 'project/missing': 10, 'project/chat': 11 });
  assert.equal((await run()).capturedMessageCount, 0);
  assert.equal(readFileSync(captureFile, 'utf8').trim().split('\n').length, 1);

  const blocked = await runCapture({ ...paths, readAfter: () => {
    throw new LocalStoreError('CHAT_NOT_FOUND', 'Private lookup failure');
  } });
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(safeCaptureStatus(paths).status, 'BLOCKED');
  assert.equal(safeCaptureStatus(paths).lastSuccessfulCaptureAt, seededAt);

  missing = false;
  const recovered = await run();
  assert.deepEqual(recovered, { status: 'OK', code: 'CAPTURE_OK', capturedMessageCount: 1 });
  const rows = readFileSync(captureFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(({ subscriptionId }) => subscriptionId), ['project/chat', 'project/missing']);
  const complete = safeCaptureStatus(paths);
  assert.equal(complete.lastError, null);
  assert.equal(complete.lastPartialCaptureAt, null);
  assert.ok(complete.lastSuccessfulCaptureAt > seededAt);
});

test('capture worker copies available media under a neutral private filename', async (t) => {
  const { paths, destinationRoot } = fixture(t);
  const source = path.join(path.dirname(paths.configPath), 'private-whatsapp-path', 'voice.opus');
  mkdirSync(path.dirname(source), { recursive: true });
  writeFileSync(source, 'voice bytes');
  const page = {
    nextLocalSequence: 11, newestLocalSequence: 11, hasMore: false,
    messages: [{
      messageId: 'voice-11', localSequence: 11, direction: 'incoming', sender: 'Safe Chat',
      text: null, textTruncated: false, timestamp: '2026-09-17T14:00:00.000Z',
      media: { kind: 'audio', available: true, localPath: source, fileSize: 11, durationSeconds: 2, title: 'Voice note' },
    }],
  };
  await runCapture({ ...paths, readAfter: async () => page, now: () => '2026-09-17T14:02:00.000Z' });

  const [event] = readFileSync(path.join(destinationRoot, 'evidence/whatsapp-inbox/2026-09-17.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(event.media.availableAtCapture, true);
  assert.doesNotMatch(JSON.stringify(event), /private-whatsapp-path/);
  const artifact = path.join(destinationRoot, 'evidence/whatsapp-inbox', event.media.artifact);
  assert.equal(readFileSync(artifact, 'utf8'), 'voice bytes');
  assert.equal(statSync(artifact).mode & 0o777, 0o600);
});
