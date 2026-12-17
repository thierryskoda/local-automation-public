import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readPrivateJson, writePrivateJson } from '../core/private-state.mjs';
import { defaultMonitorPaths, LABEL } from '../connectors/slack/monitor.mjs';
import { runMonitor, seedMonitor } from '../connectors/slack/conversation.mjs';
import { legacyTextVersion } from '../connectors/slack/message.mjs';
import { conversationMain, conversationStatus, defaultConversationPaths, installConversationLaunchAgent, renderConversationLaunchAgent, watchConversation } from '../connectors/slack/conversation-cli.mjs';

const config = { schemaVersion: 1, mode: 'conversation-batch', subscriptionId: 'example/conversation', conversationId: 'C0123456789',
  pollIntervalSeconds: 30, quietPeriodSeconds: 60, maxBatchWaitSeconds: 300,
  handler: { command: [process.execPath, '/tmp/static-handler.mjs'], cwd: '/tmp' } };
function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'slack-instance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { instance: 'test-group', label: `${LABEL}.test-group`, appDir: dir,
    ...Object.fromEntries(['config', 'state', 'credentials', 'health'].map((name) => [`${name}Path`, path.join(dir, `${name}.json`)])),
    lockPath: path.join(dir, 'run.lock'), watchLockPath: path.join(dir, 'watch.lock'),
    stdoutPath: path.join(dir, 'stdout.log'), stderrPath: path.join(dir, 'stderr.log'), plistPath: path.join(dir, 'instance.plist') };
  const runtimeOptions = { now: () => Date.parse('2026-10-30T10:00:00Z'), inspect: async () => ({ identitySha256: 'a'.repeat(64) }), readSnapshot: async () => [] };
  writePrivateJson(paths.credentialsPath, { schemaVersion: 1, token: 'xoxp-fixture-not-a-real-token-000000000000' });
  return { paths, runtimeOptions, dir };
}

test('named instances isolate config/state/locks/health/launch labels but reference existing credentials', () => {
  const legacy = defaultMonitorPaths();
  const first = defaultConversationPaths('first-group');
  const second = defaultConversationPaths('second-group');
  assert.equal(first.credentialsPath, legacy.credentialsPath);
  assert.equal(second.credentialsPath, legacy.credentialsPath);
  for (const key of ['configPath', 'statePath', 'lockPath', 'stdoutPath', 'stderrPath', 'plistPath']) {
    assert.notEqual(first[key], legacy[key]); assert.notEqual(first[key], second[key]);
  }
  assert.equal(first.label, `${LABEL}.first-group`);
  for (const invalid of ['default', '', '../unsafe', 'unsafe/name', '--instance', 'Upper']) assert.throws(() => defaultConversationPaths(invalid), { code: 'SLACK_INSTANCE_INVALID' });
});

test('LaunchAgent has exact named CLI argv and no native conversation selector or credentials', () => {
  const plist = renderConversationLaunchAgent({ instance: 'test-group', nodePath: '/usr/local/node',
    scriptPath: '/runtime/bin/local-automation.mjs', repositoryRoot: '/runtime', stdoutPath: '/private/log&out', stderrPath: '/private/err' });
  const args = plist.match(/<key>ProgramArguments<\/key><array>(.*?)<\/array>/s)[1];
  assert.deepEqual([...args.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1]),
    ['/usr/local/node', '/runtime/bin/local-automation.mjs', 'slack', '--instance', 'test-group', 'watch']);
  assert.match(plist, /org.localautomation.local-automation.slack.test-group/);
  assert.match(plist, /log&amp;out/);
  assert.equal(plist.includes('C0123456789'), false);
  assert.equal(plist.includes('credentials'), false);
});

test('CLI requires opt-in name, configures idempotently, seeds without handler and blocks active replacement', async (t) => {
  const f = fixture(t); const output = [];
  const options = { ...f, readInput: () => config, write: (value) => output.push(value) };
  await assert.rejects(conversationMain(['configure'], options), { code: 'SLACK_INSTANCE_INVALID' });
  await conversationMain(['--instance', 'test-group', 'configure'], options);
  await conversationMain(['--instance', 'test-group', 'configure'], options);
  await conversationMain(['--instance', 'test-group', 'seed'], options);
  assert.equal(output.at(-1).observedMessageCount, 0);
  await assert.rejects(conversationMain(['--instance', 'test-group', 'configure', '--replace'],
    { ...options, readInput: () => ({ ...config, conversationId: 'C9999999999' }) }), { code: 'SLACK_BATCH_ALREADY_CONFIGURED' });
  await assert.rejects(conversationMain(['--instance', 'test-group', 'configure-credentials'], options), { code: 'SLACK_BATCH_COMMAND_INVALID' });
  await assert.rejects(conversationMain(['--instance', 'test-group', 'status', '--extra'], options), { code: 'SLACK_BATCH_COMMAND_INVALID' });
  assert.equal(readPrivateJson(f.paths.configPath).conversationId, config.conversationId);
});

test('named migration command upgrades the existing attachment baseline without reseeding or delivering history', async (t) => {
  const f = fixture(t); writePrivateJson(f.paths.configPath, config);
  const raw = { type: 'message', ts: '1.0', text: 'existing', user: 'U0123456789' };
  await seedMonitor({ ...f.paths, ...f.runtimeOptions, readSnapshot: async () => [raw] });
  const legacy = readPrivateJson(f.paths.statePath);
  legacy.schemaVersion = 1;
  delete legacy.unresolved;
  delete legacy.pendingTimes;
  legacy.terminalCount = 8;
  legacy.messages = legacy.messages.map(({ files, ...message }) => ({ ...message, version: legacyTextVersion(message) }));
  legacy.seen = Object.fromEntries(legacy.messages.map(({ ts, version }) => [ts, version]));
  writePrivateJson(f.paths.statePath, legacy);
  const original = readFileSync(f.paths.statePath, 'utf8');
  const output = [];
  const options = { ...f, write: (value) => output.push(value), runtimeOptions: { ...f.runtimeOptions,
    now: () => f.runtimeOptions.now() + 60000,
    readSnapshot: async () => [{ ...raw, files: [{ id: 'F0123456789', mimetype: 'text/plain' }] }],
    handle: async () => assert.fail('Migration cannot dispatch historical messages') } };
  await assert.rejects(conversationMain(['--instance', 'test-group', 'migrate-attachments', '--extra'], options),
    { code: 'SLACK_BATCH_COMMAND_INVALID' });
  await conversationMain(['--instance', 'test-group', 'migrate-attachments'], options);
  assert.equal(output.length, 1);
  assert.equal(output[0].migration.status, 'migrated');
  assert.equal(output[0].pendingChangeCount, 0);
  assert.equal(output[0].terminalCount, 8);
  const upgraded = readPrivateJson(f.paths.statePath);
  assert.equal(upgraded.schemaVersion, 2);
  assert.equal(upgraded.activatedAt, legacy.activatedAt);
  assert.equal(upgraded.messages[0].files[0].id, 'F0123456789');
  assert.equal(readPrivateJson(output[0].migration.backupPath).originalStateJson, original);
});

test('no-action review requires an exact event and structured evidence from stdin', async (t) => {
  const f = fixture(t), output = [];
  writePrivateJson(f.paths.configPath, config);
  let now = Date.parse('2026-10-30T10:00:00Z'), messages = [];
  const runtimeOptions = { ...f.runtimeOptions, now: () => now, readSnapshot: async () => messages,
    handle: async () => { throw new Error('lost response'); } };
  await seedMonitor({ ...f.paths, ...runtimeOptions });
  now += 30000; messages = [{ type: 'message', ts: '1.0', text: 'thanks', user: 'U0123456789' }];
  await runMonitor({ ...f.paths, ...runtimeOptions }); now += 60000;
  await runMonitor({ ...f.paths, ...runtimeOptions });
  const eventId = readPrivateJson(f.paths.statePath).active.event.eventId;
  const options = { ...f, runtimeOptions, write: (value) => output.push(value),
    readInput: () => ({ reason: 'The complete thread contains only an acknowledgement.', source: 'https://example.com/thread' }) };
  await assert.rejects(conversationMain(['--instance', 'test-group', 'review-no-action', eventId],
    { ...options, readInput: () => ({ reason: 'no evidence' }) }), { code: 'SLACK_BATCH_REVIEW_INVALID' });
  await conversationMain(['--instance', 'test-group', 'review-no-action', eventId], options);
  assert.equal(output.at(-1).lastOutcomeCode, 'REVIEWED_NO_ACTION');
  assert.equal(output.at(-1).terminalCount, 1);
});

test('install affects only the named service and renders actual CLI invocation', async (t) => {
  const f = fixture(t); writePrivateJson(f.paths.configPath, config);
  await seedMonitor({ ...f.paths, ...f.runtimeOptions });
  const calls = []; let registered = false;
  const result = installConversationLaunchAgent(f.paths, { uid: 123, repositoryRoot: '/runtime', nodePath: '/usr/local/node',
    pause: () => {}, launchctl: (args) => {
      calls.push(args);
      if (args[0] === 'bootstrap') { registered = true; return { status: 0 }; }
      return { status: registered ? 0 : 1 };
    } });
  assert.equal(result.installed, true);
  assert.deepEqual(calls, [ ['print', `gui/123/${LABEL}.test-group`], ['bootstrap', 'gui/123', f.paths.plistPath], ['print', `gui/123/${LABEL}.test-group`] ]);
  assert.match(readFileSync(f.paths.plistPath, 'utf8'), /<string>--instance<\/string><string>test-group<\/string><string>watch<\/string>/);
});

test('watch persists sanitized failure health, backs off, then recovers heartbeat without leaking source', async (t) => {
  const f = fixture(t); writePrivateJson(f.paths.configPath, config);
  await seedMonitor({ ...f.paths, ...f.runtimeOptions });
  const controller = new AbortController(); const output = []; const waits = []; let runs = 0;
  await watchConversation({ paths: f.paths, signal: controller.signal, now: f.runtimeOptions.now,
    run: async () => {
      if (++runs < 3) throw Object.assign(new Error('source secret C0123456789'), { code: 'SLACK_RATE_LIMITED' });
      return { status: 'idle', lastSuccessfulPollAt: '2026-10-30T10:00:00.000Z' };
    }, sleep: async (milliseconds) => { waits.push(milliseconds); if (runs === 3) controller.abort(); }, write: (v) => output.push(v) });
  assert.deepEqual(waits, [30000, 60000, 30000]);
  assert.equal(output[0].watcher.lastErrorCode, 'SLACK_RATE_LIMITED');
  assert.equal(output[2].watcher.consecutiveFailures, 0);
  assert.equal(JSON.stringify(output).includes('source secret'), false);
  assert.equal(conversationStatus(f.paths, { now: f.runtimeOptions.now }).healthy, true);
  assert.equal(conversationStatus(f.paths, { now: () => f.runtimeOptions.now() + 91000 }).healthy, false);
});
