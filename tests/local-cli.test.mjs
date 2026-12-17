import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'bin', 'local-automation.mjs');

function runLocal(request) {
  return spawnSync(process.execPath, [cli, 'whatsapp', 'local'], {
    input: JSON.stringify(request), encoding: 'utf8', timeout: 10_000,
  });
}

test('local CLI rejects path overrides before opening a database', () => {
  const result = runLocal({
    version: 1,
    operation: 'localRead',
    expectedChatName: 'Expected Chat',
    limit: 1,
    databasePath: '/tmp/untrusted.sqlite',
  });
  assert.equal(result.status, 1);
  const output = JSON.parse(result.stdout);
  assert.equal(output.code, 'INVALID_LOCAL_REQUEST');
  assert.equal(output.message, 'localRead has unexpected fields.');
});

test('local CLI rejects public polling requests', () => {
  const result = runLocal({ version: 1, operation: 'localPoll', subscriptions: [] });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).code, 'INVALID_LOCAL_REQUEST');
});

test('local CLI rejects unknown connector', () => {
  const result = spawnSync(process.execPath, [cli, 'unknown'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 1);
  const output = JSON.parse(result.stdout);
  assert.equal(output.code, 'UNKNOWN_CONNECTOR');
});

test('local CLI dispatches to github connector help', () => {
  const result = spawnSync(process.execPath, [cli, 'github', '--help'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /runner\.py/);
});

test('local CLI rejects unknown slack monitor commands without leaking input', () => {
  const result = spawnSync(process.execPath, [cli, 'slack', 'not-a-command'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 1);
  const output = JSON.parse(result.stdout);
  assert.equal(output.code, 'UNKNOWN_MONITOR_COMMAND');
  assert.equal(output.message.includes('not-a-command'), false);
});
