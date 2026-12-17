import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CHAT_RECEIPT_SCHEMA, acceptChat, chatKey, deliverChat, inspectChat, workChat } from '../agents/chat.mjs';
import { createCodexAgent } from '../agents/app-server.mjs';
import { PEER_CHAT_TOOLS } from '../agents/peer-chats.mjs';

const threadId = '00000000-0000-7000-8000-000000000000';
const longTimeout = 6 * 60 * 60_000;

function fixture(t) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'project-agent-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project');
  mkdirSync(cwd);
  const workflow = 'project-task';
  const eventId = 'synthetic:project-task:1';
  return { root, stateDir: path.join(root, 'state'), request: {
    schema: CHAT_RECEIPT_SCHEMA, key: chatKey(eventId, workflow), eventId, workflow,
    profile: 'project-agent', cwd, name: 'Project task', text: 'Inspect the project and complete the requested work.',
  } };
}

function nativeClient({ response = {}, onWait } = {}) {
  const calls = [];
  return { calls, async initialize() {}, close() {},
    async request(method, params) {
      calls.push([method, params]);
      if (method === 'thread/start') return { thread: { id: threadId }, cwd: params.cwd,
        approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', model: params.model ?? 'configured-model', reasoningEffort: params.config?.model_reasoning_effort ?? null, ...response };
      if (method === 'thread/name/set') return {};
      if (method === 'turn/start') return { turn: { id: 'native-turn' } };
      throw new Error(`Unexpected request ${method}`);
    },
    async waitForTurn(id, timeoutMs) {
      assert.equal(id, 'native-turn');
      onWait?.(timeoutMs);
      return { items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Completed the requested project work.' }] };
    },
  };
}

test('project-agent accepts a detached fresh task, stores its private result, and never replays a completed delivery', async (t) => {
  const f = fixture(t);
  const request = { ...f.request, model: 'gpt-6.1-terra', reasoningEffort: 'xhigh', timeoutMs: 1234 };
  let starts = 0;
  const accepted = acceptChat(request, { stateDir: f.stateDir, spawnImpl(command, args, options) {
    starts += 1;
    assert.equal(options.cwd, request.cwd);
    assert.equal(options.detached, true);
    assert.equal(args.at(-1), request.key);
    return { on() {}, unref() {} };
  } });
  assert.equal(accepted.state, 'pending');
  const client = nativeClient({ onWait: (timeoutMs) => assert.equal(timeoutMs, 1234) });
  const agent = createCodexAgent({ clientFactory: () => client });
  const completed = await workChat(request.key, { stateDir: f.stateDir, agent });
  assert.equal(completed.state, 'done');
  assert.equal(completed.threadId, threadId);
  assert.deepEqual(await deliverChat(request, { stateDir: f.stateDir, agent: {} }), completed);
  assert.equal(starts, 1);
  assert.equal(client.calls.filter(([method]) => method === 'turn/start').length, 1);
  assert.equal(client.calls.find(([method]) => method === 'turn/start')[1].model, request.model);
  assert.equal(client.calls.find(([method]) => method === 'turn/start')[1].effort, 'xhigh');
  assert.equal(client.calls.find(([method]) => method === 'thread/start')[1].config.model_reasoning_effort, 'xhigh');
  const raw = JSON.parse(readFileSync(path.join(f.stateDir, 'receipts', `${request.key}.json`)));
  assert.equal(raw.reply, 'Completed the requested project work.');
  assert.equal(raw.turnId, 'native-turn');
  const status = JSON.stringify(inspectChat(request.key, { stateDir: f.stateDir }));
  for (const privateText of [request.text, raw.reply, request.cwd]) assert.equal(status.includes(privateText), false);
});

test('direct project-agent delivery retains the exact request and turn for a later archive check', async (t) => {
  const f = fixture(t);
  const agent = createCodexAgent({ clientFactory: () => nativeClient() });
  assert.equal((await deliverChat(f.request, { stateDir: f.stateDir, agent })).state, 'done');
  const receipt = JSON.parse(readFileSync(path.join(f.stateDir, 'receipts', `${f.request.key}.json`)));
  assert.deepEqual(receipt.request, f.request);
  assert.equal(receipt.turnId, 'native-turn');
});

test('project-agent rejects continuation, case fields, noncanonical directories, invalid deadlines, and configuration overrides before delivery', async (t) => {
  const f = fixture(t);
  const link = path.join(f.root, 'project-link');
  symlinkSync(f.request.cwd, link);
  const file = path.join(f.root, 'file');
  writeFileSync(file, 'sample');
  const invalid = [
    { threadId }, { caseId: 'a'.repeat(64) }, { predecessorKey: 'a'.repeat(32) },
    { cwd: link }, { cwd: `${f.request.cwd}/../project` }, { cwd: path.join(f.root, 'missing') }, { cwd: file },
    { timeoutMs: -1 }, { timeoutMs: null }, { timeoutMs: 1.5 }, { timeoutMs: Infinity }, { timeoutMs: 2 ** 31 },
    { config: {} }, { approvalPolicy: 'never' }, { approvalsReviewer: 'user' },
  ];
  for (const fields of invalid) {
    await assert.rejects(deliverChat({ ...f.request, ...fields }, { stateDir: f.stateDir, agent: {} }),
      (error) => ['CHAT_POLICY_UNSUPPORTED', 'CHAT_REQUEST_INVALID'].includes(error.code), JSON.stringify(fields));
    assert.equal(inspectChat(f.request.key, { stateDir: f.stateDir }), null);
  }
});

test('project-agent inherits native tools and instructions with confirmed approvals and plain text at thread and turn boundaries', async (t) => {
  const f = fixture(t);
  for (const timeoutMs of [undefined, 0, 1, longTimeout]) {
    const client = nativeClient({ onWait: (actual) => assert.equal(actual, timeoutMs ?? 0) });
    await deliverChat({ ...f.request, eventId: `synthetic:deadline:${timeoutMs}`,
      key: chatKey(`synthetic:deadline:${timeoutMs}`, f.request.workflow),
      ...(timeoutMs === undefined ? {} : { timeoutMs }) }, {
      stateDir: f.stateDir, agent: createCodexAgent({ clientFactory: () => client }),
    });
    assert.deepEqual(client.calls.map(([method]) => method), ['thread/start', 'thread/name/set', 'turn/start']);
    assert.deepEqual(client.calls[0][1], { cwd: f.request.cwd, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', dynamicTools: PEER_CHAT_TOOLS });
    assert.equal(client.peerChatThreadId, threadId);
    assert.deepEqual(client.calls[2][1], { threadId, cwd: f.request.cwd, input: [{ type: 'text', text: f.request.text }] });
  }
});

test('project-agent confirms an explicit native model and fails closed before a turn when approval support or model is missing', async (t) => {
  const f = fixture(t);
  for (const response of [
    { approvalPolicy: 'never' }, { approvalsReviewer: 'user' }, { approvalsReviewer: undefined }, { model: 'different-model' },
  ]) {
    const client = nativeClient({ response });
    const code = response.model ? 'CODEX_MODEL_MISMATCH' : 'CODEX_APPROVAL_POLICY_UNSUPPORTED';
    const stateDir = path.join(f.root, String(Object.keys(response)[0]), String(Object.values(response)[0]));
    await assert.rejects(deliverChat({ ...f.request, model: 'gpt-6-sol' }, {
      stateDir,
      agent: createCodexAgent({ clientFactory: () => client }),
    }), { code });
    assert.deepEqual(client.calls.map(([method]) => method), ['thread/start']);
    assert.equal(client.calls[0][1].model, 'gpt-6-sol');
    const receipt = inspectChat(f.request.key, { stateDir });
    assert.equal(receipt.state, 'uncertain');
    assert.equal(receipt.threadId, threadId);
    assert.equal(receipt.errorCode, code);
    assert.deepEqual(await deliverChat({ ...f.request, model: 'gpt-6-sol' }, { stateDir, agent: {} }), receipt);
  }
});


test('peer chat capability cannot be combined with a restricted profile', async () => {
  const client = nativeClient();
  await assert.rejects(createCodexAgent({ clientFactory: () => client }).startThread({
    cwd: '/project', name: 'Read only', text: 'Inspect only', peerChatReads: true, readOnlyTask: true,
  }), { code: 'CHAT_POLICY_UNSUPPORTED' });
  assert.equal(client.calls.length, 0);
});

test('project agent refuses to run when Codex does not confirm requested reasoning effort', async (t) => {
  const f = fixture(t);
  const client = nativeClient({ response: { reasoningEffort: 'high' } });
  await assert.rejects(deliverChat({ ...f.request, model: 'gpt-6.1-terra', reasoningEffort: 'xhigh' }, {
    stateDir: f.stateDir, agent: createCodexAgent({ clientFactory: () => client }),
  }), { code: 'CODEX_EFFORT_MISMATCH' });
  assert.deepEqual(client.calls.map(([method]) => method), ['thread/start']);
});
