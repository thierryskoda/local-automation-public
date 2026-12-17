import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isHandler } from '../core/json-handler.ts';
import { validateConfig } from '../connectors/gmail/monitor.mjs';

test('a static handler requires a bounded argument list and absolute executable and cwd', () => {
  const handler = { command: ['/bin/echo', 'literal argument'], cwd: '/tmp' };
  assert.equal(isHandler(handler), true);
  for (const command of [
    [],
    ['echo'],
    ['/bin/echo', 'a\nb'],
    Array(2),
    Array(21).fill('/bin/echo'),
  ]) {
    assert.equal(isHandler({ ...handler, command }), false);
  }
  assert.equal(isHandler({ ...handler, cwd: '.' }), false);
  assert.equal(isHandler({ ...handler, shell: true }), false);
});

test('Gmail keeps its stricter two absolute paths rule', () => {
  const config = {
    schemaVersion: 1,
    subscriptionId: 'mail/test',
    account: 'test@example.invalid',
    pollIntervalSeconds: 60,
    handler: { cwd: '/tmp', command: ['/bin/echo', '/tmp/job'] },
  };
  assert.deepEqual(validateConfig(config), config);
  for (const command of [
    ['/bin/echo'],
    ['/bin/echo', 'relative'],
    ['/bin/echo', '/tmp/job', '/tmp/extra'],
  ]) {
    assert.throws(() => validateConfig({ ...config, handler: { ...config.handler, command } }), {
      code: 'INVALID_GMAIL_CONFIG',
    });
  }
});
