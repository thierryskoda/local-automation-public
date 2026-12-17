import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireAdmissionLock } from '../agents/chat-exclusive.mjs';
import { acquireProcessLock, writePrivateJson } from '../core/private-state.mjs';

test('only one stale-lock cleaner may remove an abandoned owner', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'stale-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'test.lock');
  writePrivateJson(lock, { pid: 0, token: 'old' });
  const unlock = acquireAdmissionLock(path.join(dir, '.recovery.flock'));
  try {
    assert.equal(acquireProcessLock(lock), null);
    assert.equal(JSON.parse(readFileSync(lock)).token, 'old');
  } finally { unlock(); }
  const release = acquireProcessLock(lock);
  assert.equal(acquireProcessLock(lock), null);
  release();
});

test('a delayed cleaner leaves a replacement owner alone', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lock-replace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'test.lock');
  writePrivateJson(file, { pid: 123456789, token: 'old' });
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid !== 123456789) return kill(pid, signal);
    writePrivateJson(file, { pid: process.pid, token: 'new' });
    throw Object.assign(new Error(), { code: 'ESRCH' });
  });
  assert.equal(acquireProcessLock(file), null);
  assert.equal(JSON.parse(readFileSync(file)).token, 'new');
});
