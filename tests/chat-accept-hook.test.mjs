import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acceptChat, chatKey } from '../agents/chat.mjs';
import { acquireProcessLock, writePrivateJson } from '../core/private-state.mjs';

function fixture(t) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'chat-accept-hook-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const eventId = 'client-hook-test:one';
  const request = { schema: 'local-automation-chat/v1', key: chatKey(eventId, 'client-comment-review'),
    eventId, workflow: 'client-comment-review', profile: 'read-only-apps', model: 'gpt-6-sol',
    cwd: '/Users/example/Coding/project', name: 'Test startup accounting', text: 'Test only.' };
  const file = path.join(stateDir, 'receipts', `${request.key}.json`);
  const lock = path.join(stateDir, 'locks', `${request.key}.lock`);
  const calls = { starts: 0, spawns: 0 };
  const options = { stateDir, beforeStart: () => {
    calls.starts++;
    assert.equal(acquireProcessLock(lock), null, 'account startup under the transport lock');
  }, spawnImpl: () => {
    assert.equal(calls.starts, calls.spawns + 1, 'persist accounting before launching');
    assert.equal(JSON.parse(readFileSync(file)).request.key, request.key);
    calls.spawns++;
    return { pid: 999999, on() {}, unref() {} };
  } };
  return { stateDir, request, file, lock, calls, options };
}

test('startup accounting runs under custody lock before each eligible dispatch', (t) => {
  const f = fixture(t);
  assert.equal(acceptChat(f.request, f.options).state, 'pending');
  assert.deepEqual(f.calls, { starts: 1, spawns: 1 });
  assert.equal(acceptChat(f.request, f.options).state, 'pending');
  assert.deepEqual(f.calls, { starts: 2, spawns: 2 });
});

test('busy or completed deliveries cannot consume another startup attempt', (t) => {
  const f = fixture(t);
  acceptChat(f.request, f.options);
  const release = acquireProcessLock(f.lock);
  assert.ok(release);
  try { assert.equal(acceptChat(f.request, f.options).state, 'pending'); }
  finally { release(); }
  assert.deepEqual(f.calls, { starts: 1, spawns: 1 });
  writePrivateJson(f.file, { ...JSON.parse(readFileSync(f.file)), state: 'done' });
  assert.equal(acceptChat(f.request, f.options).state, 'done');
  assert.deepEqual(f.calls, { starts: 1, spawns: 1 });
});

test('failed durable startup accounting prevents request storage and process launch', (t) => {
  const f = fixture(t);
  assert.throws(() => acceptChat(f.request, { ...f.options, beforeStart: () => { throw new Error('state save failed'); } }), /state save failed/);
  assert.equal(existsSync(f.file), false);
  assert.deepEqual(f.calls, { starts: 0, spawns: 0 });
  const release = acquireProcessLock(f.lock);
  assert.ok(release);
  release();
});
