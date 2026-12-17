import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { archiveCompletedDelivery } from '../agents/chat-archive.mjs';
import { CHAT_RECEIPT_SCHEMA } from '../agents/chat.mjs';
import { acquireProcessLock, writePrivateJson } from '../core/private-state.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const key = 'a'.repeat(32);
const threadId = '00000000-0000-7000-8000-000000000000';
const prompt = 'Check this event.';
const reply = 'Verified and complete.';

function fixture() {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'chat-archive-test-'));
  const request = { key, profile: 'project-agent', cwd: '/private/tmp', text: prompt };
  const receipt = { schema: CHAT_RECEIPT_SCHEMA, key, state: 'done', threadId, turnId: 'turn-1',
    intent: 'start', profile: 'project-agent', request, requestSha256: digest(JSON.stringify(request)),
    textSha256: digest(prompt), replySha256: digest(reply), reply };
  const turn = { id: 'turn-1', status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: prompt }] },
    { type: 'agentMessage', phase: 'final_answer', text: reply },
  ] };
  const thread = { id: threadId, section: null, status: { type: 'notLoaded' } };
  let calls = [];
  let closed = false;
  const client = {
    async initialize() {},
    async request(method) {
      calls.push(method);
      if (method === 'config/read') return { config: {} };
      if (method === 'thread/resume') return { thread };
      if (method === 'thread/turns/list') return { data: [turn], nextCursor: null };
      if (method === 'thread/archive') return {};
      throw new Error(`unexpected ${method}`);
    },
    close() { closed = true; },
  };
  const save = () => writePrivateJson(path.join(stateDir, 'receipts', `${key}.json`), receipt);
  save();
  return { stateDir, receipt, thread, turn, client, save, calls: () => calls, closed: () => closed,
    run: () => archiveCompletedDelivery(key, { stateDir, clientFactory: () => client }),
    clean: () => rmSync(stateDir, { recursive: true, force: true }) };
}

test('archives only the exact completed event chat still carrying its original result', async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.run(), { status: 'archived', threadId });
    assert.deepEqual(f.calls(), ['config/read', 'thread/resume', 'thread/turns/list', 'thread/archive']);
    assert.equal(f.closed(), true);
  } finally { f.clean(); }
});

test('a project can archive an exact completed read-only event chat', async () => {
  const f = fixture();
  try {
    f.receipt.profile = f.receipt.request.profile = 'read-only-apps';
    f.receipt.requestSha256 = digest(JSON.stringify(f.receipt.request));
    f.save();
    assert.equal((await f.run()).status, 'archived');
  } finally { f.clean(); }
});

test('a project can archive a completed watched chat after its final continuation', async () => {
  const f = fixture();
  try {
    f.receipt.profile = f.receipt.request.profile = 'read-only-apps';
    f.receipt.intent = 'continue';
    f.receipt.request.threadId = threadId;
    f.receipt.requestSha256 = digest(JSON.stringify(f.receipt.request));
    f.save();
    assert.equal((await f.run()).status, 'archived');
  } finally { f.clean(); }
});

for (const [name, change] of [
  ['a pinned or otherwise organized chat', f => { f.thread.section = { id: 'pinned', name: 'Pinned' }; }],
  ['a chat without section metadata', f => { delete f.thread.section; }],
  ['a currently active chat', f => { f.thread.status = { type: 'active', activeFlags: [] }; }],
  ['a newer or different user request', f => { f.turn.items[0].content[0].text = 'New work'; }],
  ['a changed final answer', f => { f.turn.items[1].text = 'Needs attention'; }],
  ['a later turn with an identical prompt and answer', f => { f.turn.id = 'turn-2'; }],
  ['an incomplete turn', f => { f.turn.status = 'interrupted'; }],
  ['an unfinished receipt', f => { f.receipt.state = 'uncertain'; f.save(); }],
  ['a receipt without the exact turn identity', f => { delete f.receipt.turnId; f.save(); }],
  ['an unknown capability profile', f => { f.receipt.profile = f.receipt.request.profile = 'unknown';
    f.receipt.requestSha256 = digest(JSON.stringify(f.receipt.request)); f.save(); }],
  ['a fresh request that names a continued chat', f => { f.receipt.request.threadId = threadId;
    f.receipt.requestSha256 = digest(JSON.stringify(f.receipt.request)); f.save(); }],
  ['a continuation naming a different chat', f => { f.receipt.intent = 'continue';
    f.receipt.request.threadId = '00000000-0000-7000-8000-000000000001';
    f.receipt.requestSha256 = digest(JSON.stringify(f.receipt.request)); f.save(); }],
  ['a request whose saved text does not match the event turn', f => { f.receipt.request.text = 'Different request';
    f.receipt.requestSha256 = digest(JSON.stringify(f.receipt.request)); f.save(); }],
]) {
  test(`does not archive ${name}`, async () => {
    const f = fixture();
    try {
      change(f);
      await assert.rejects(f.run());
      assert.equal(f.calls().includes('thread/archive'), false);
    } finally { f.clean(); }
  });
}

test('does not race a Local Automation continuation using the same chat', async () => {
  const f = fixture();
  const release = acquireProcessLock(path.join(f.stateDir, 'thread-locks', `${threadId}.lock`));
  try {
    await assert.rejects(f.run(), { code: 'CHAT_THREAD_BUSY' });
    assert.deepEqual(f.calls(), []);
  } finally { release(); f.clean(); }
});

test('propagates Codex refusing an archive while another connection owns the chat', async () => {
  const f = fixture();
  const request = f.client.request;
  f.client.request = async method => {
    if (method === 'thread/archive') throw Object.assign(new Error('busy'), { code: 'CODEX_THREAD_BUSY' });
    return request(method);
  };
  try { await assert.rejects(f.run(), { code: 'CODEX_THREAD_BUSY' }); }
  finally { f.clean(); }
});
