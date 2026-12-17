import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { AppServerClient } from '../agents/app-server.mjs';

function fixture(t) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => { child.stdout.end(); };
  const sent = [];
  child.stdin.on('data', (chunk) => sent.push(JSON.parse(chunk.toString('utf8'))));
  const client = new AppServerClient({ spawnImpl: () => child });
  t.after(() => client.close());
  return { child, client, sent, receive: (message) => child.stdout.write(`${JSON.stringify(message)}\n`) };
}

test('notification subscriptions receive parsed server notifications, exclude requests/replies, and unsubscribe', async (t) => {
  const f = fixture(t);
  const observed = [];
  const unsubscribe = f.client.onNotification((message) => observed.push(message));
  const reply = f.client.request('probe/read', {});
  f.receive({ id: f.sent[0].id, result: { checked: true } });
  assert.deepEqual(await reply, { checked: true });
  f.receive({ id: 99, method: 'item/tool/requestUserInput', params: { input: 'not a notification' } });
  assert.equal(f.sent.at(-1).id, 99);
  assert.equal(f.sent.at(-1).error.code, -32000);
  assert.deepEqual(observed, []);
  const receipt = { method: 'item/completed', params: { item: { type: 'mcpToolCall',
    result: { structuredContent: { archiveSha256: 'a'.repeat(64) } } } } };
  f.receive(receipt);
  assert.deepEqual(observed, [receipt]);
  unsubscribe();
  unsubscribe();
  f.receive({ method: 'item/completed', params: { item: { type: 'mcpToolCall' } } });
  assert.equal(observed.length, 1);
  f.receive(null);
  f.receive('not a notification');
  f.receive([]);
  assert.equal(observed.length, 1);
});

test('throwing or mutating observers cannot break other listeners, replies, or completed turns', async (t) => {
  const f = fixture(t);
  f.client.onNotification((message) => { message.method = 'changed'; message.params = {}; throw new Error('observer failed'); });
  f.client.onNotification(async () => { throw new Error('async observer failed'); });
  const observed = [];
  f.client.onNotification((message) => observed.push(message));
  const turn = { id: 'turn-completed-early', status: 'completed', items: [
    { type: 'agentMessage', phase: 'final_answer', text: 'Checked.' },
  ] };
  f.receive({ method: 'turn/completed', params: { turn } });
  assert.deepEqual(await f.client.waitForTurn(turn.id, 1000), turn);
  assert.equal(observed[0].method, 'turn/completed');
  assert.deepEqual(observed[0].params.turn, turn);
  const reply = f.client.request('probe/after', {});
  f.receive({ id: f.sent.at(-1).id, result: { stillWorking: true } });
  assert.deepEqual(await reply, { stillWorking: true });
});

test('failed turns expose only recognized capacity reasons without provider details', async (t) => {
  const f = fixture(t);
  for (const [info, expected] of [
    ['usageLimitExceeded', 'usageLimitExceeded'],
    ['rateLimitExceeded', 'rateLimitExceeded'],
    ['private provider detail', undefined],
    [{ message: 'private object' }, undefined],
  ]) {
    const pending = f.client.waitForTurn('failed-turn', 1000);
    f.receive({ method: 'turn/completed', params: { turn: { id: 'failed-turn', status: 'failed',
      error: { codexErrorInfo: info, message: 'private provider message', additionalDetails: 'private diagnostic' } } } });
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'CODEX_TURN_FAILED');
      assert.equal(error.codexErrorInfo, expected);
      assert.equal(error.message, 'The Codex turn did not complete.');
      assert.doesNotMatch(JSON.stringify(error), /private/);
      return true;
    });
  }
});

test('notification subscriptions validate listeners and are discarded when the client closes', (t) => {
  const f = fixture(t);
  assert.throws(() => f.client.onNotification(null), { code: 'CODEX_NOTIFICATION_LISTENER_INVALID' });
  let notifications = 0;
  const unsubscribe = f.client.onNotification(() => { notifications += 1; });
  f.client.close();
  assert.equal(f.client.notificationListeners.size, 0);
  unsubscribe();
  assert.equal(notifications, 0);
  assert.throws(() => f.client.onNotification(() => {}), { code: 'CODEX_EXITED' });
});

test('server approval requests stay declined with a safe diagnostic and expose no request payload', (t) => {
  const f = fixture(t);
  for (const method of ['item/commandExecution/requestApproval', 'item/mcpToolCall/requestApproval']) {
    f.receive({ id: 99, method, params: { command: 'private task content', tool: 'private tool arguments' } });
    assert.deepEqual(f.sent.at(-1), { id: 99, error: { code: -32000,
      message: 'CODEX_CLIENT_REQUEST_UNSUPPORTED: Declined by local-automation agent job.' } });
    assert.equal(JSON.stringify(f.sent.at(-1)).includes('private'), false);
  }
});

test('bound dynamic peer tools receive native reads while other threads, namespaces and tools stay declined', async (t) => {
  const f = fixture(t);
  f.client.peerChatThreadId = 'bound';
  for (const params of [
    { threadId: 'other', namespace: null, tool: 'codex_chats_list' },
    { threadId: 'bound', namespace: 'unexpected', tool: 'codex_chats_list' },
    { threadId: 'bound', namespace: null, tool: 'thread/archive' },
  ]) {
    f.receive({ id: 99, method: 'item/tool/call', params });
    assert.equal(f.sent.at(-1).error.code, -32000);
  }
  f.receive({ id: 100, method: 'item/tool/call', params: { threadId: 'bound', namespace: null,
    tool: 'codex_chats_list', arguments: { archived: true, cursor: null } } });
  const read = f.sent.at(-1);
  assert.equal(read.method, 'thread/list');
  assert.equal(read.params.archived, true);
  f.receive({ id: read.id, result: { data: [{ id: 'archived-hosting', name: 'Hosting' }], nextCursor: null } });
  await new Promise(resolve => setImmediate(resolve));
  const response = f.sent.at(-1);
  assert.equal(response.id, 100);
  assert.equal(response.result.success, true);
  assert.equal(JSON.parse(response.result.contentItems[0].text).chats[0].id, 'archived-hosting');
});

test('bound dynamic read failures return a safe failed response and do not strand the worker', async (t) => {
  const f = fixture(t);
  f.client.peerChatThreadId = 'bound';
  f.receive({ id: 100, method: 'item/tool/call', params: { threadId: 'bound', namespace: null,
    tool: 'codex_chat_read', arguments: { threadId: 'peer', cursor: null } } });
  const read = f.sent.at(-1);
  f.receive({ id: read.id, error: { code: -1, message: 'private provider failure detail' } });
  await new Promise(resolve => setImmediate(resolve));
  const response = f.sent.at(-1);
  assert.equal(response.id, 100);
  assert.equal(response.result.success, false);
  assert.equal(JSON.stringify(response).includes('private'), false);
  assert.equal(JSON.parse(response.result.contentItems[0].text).status, 'blocked');
});


test('unbounded turns register no deadline and settle on native completion', async (t) => {
  const f = fixture(t);
  const scheduled = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    scheduled.push(delay);
    return schedule(callback, delay, ...args);
  });
  const pending = f.client.waitForTurn('unbounded', 0);
  assert.deepEqual(scheduled, []);
  const turn = { id: 'unbounded', status: 'completed', items: [] };
  f.receive({ method: 'turn/completed', params: { turn } });
  assert.deepEqual(await pending, turn);
});

test('unbounded turns still report a disconnected native process', async (t) => {
  const f = fixture(t);
  const pending = f.client.waitForTurn('unbounded', 0);
  f.child.emit('exit', 1);
  await assert.rejects(pending, { code: 'CODEX_EXITED' });
});

test('an explicitly bounded turn still expires', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.client.waitForTurn('bounded', 1), { code: 'CODEX_TURN_TIMEOUT' });
});
