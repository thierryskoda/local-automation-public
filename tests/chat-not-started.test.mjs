import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCodexAgent } from '../agents/app-server.mjs';
import { CHAT_RECEIPT_SCHEMA, acceptChat, chatKey, deliverChat, reconcileChat } from '../agents/chat.mjs';
import { SessionRecorder } from '../agents/session-records.mjs';
import { acquireProcessLock, writePrivateJson } from '../core/private-state.mjs';

const threadId = '00000000-0000-7000-8000-000000000018';
const runId = '00000000-0000-4000-8000-000000000020';
const request = { schema: CHAT_RECEIPT_SCHEMA, key: chatKey('github:ci:3444:test', 'pr-ci-repair'),
  eventId: 'github:ci:3444:test', workflow: 'pr-ci-repair', profile: 'project-agent',
  cwd: '/private/tmp', name: 'Investigate CI', text: 'Inspect the current CI failure.' };
const timeout = () => Object.assign(new Error('timeout'), { code: 'CODEX_TIMEOUT' });
const emptyClient = () => ({ async initialize() {}, close() {},
  async request() { return { data: [], nextCursor: null }; } });

async function fixture(run) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'chat-not-started-'));
  try { await run(stateDir); } finally { rmSync(stateDir, { recursive: true, force: true }); }
}

function failingAgent(failedMethod, observed = []) {
  return createCodexAgent({ clientFactory: () => ({ async initialize() {}, close() {},
    async request(method) {
      observed.push(method);
      if (method === failedMethod) throw timeout();
      if (method === 'thread/start') return { thread: { id: threadId },
        approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' };
      return {};
    },
  }) });
}

test('a naming timeout is recovered and the unchanged request starts exactly one replacement turn', () => fixture(async stateDir => {
  const methods = [];
  await assert.rejects(deliverChat(request, { stateDir, agent: failingAgent('thread/name/set', methods) }),
    { code: 'CODEX_TIMEOUT' });
  assert.equal(methods.includes('turn/start'), false);
  const recovered = await reconcileChat(request.key, { stateDir, clientFactory: emptyClient });
  assert.equal(recovered.state, 'pending');
  assert.equal(recovered.threadId, null);
  const raw = JSON.parse(readFileSync(path.join(stateDir, 'receipts', `${request.key}.json`)));
  assert.equal(raw.undispatched[0].threadId, threadId);
  let turns = 0;
  const agent = { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000019');
    input.onTurnInvoking(); turns += 1; input.onTurnStarted('replacement');
    return { threadId: '00000000-0000-7000-8000-000000000019', reply: 'Investigated.' };
  } };
  await deliverChat(request, { stateDir, agent });
  await deliverChat(request, { stateDir, agent });
  assert.equal(turns, 1);
}));

test('a turn/start timeout stays uncertain even when native history is empty', () => fixture(async stateDir => {
  await assert.rejects(deliverChat(request, { stateDir, agent: failingAgent('turn/start') }),
    { code: 'CODEX_TIMEOUT' });
  assert.equal((await reconcileChat(request.key, { stateDir, clientFactory: emptyClient })).state, 'uncertain');
}));

test('failure to persist the dispatch marker prevents the turn RPC', async () => {
  const methods = [];
  await assert.rejects(failingAgent('unused', methods).startThread({ cwd: '/private/tmp',
    name: 'test', text: 'test', onTurnInvoking() { throw new Error('disk failed'); } }), /disk failed/);
  assert.equal(methods.includes('turn/start'), false);
});

async function legacy(stateDir, mutate = () => {}) {
  acceptChat(request, { stateDir, spawnImpl: () => ({ on() {}, unref() {} }) });
  const file = path.join(stateDir, 'receipts', `${request.key}.json`);
  const receipt = JSON.parse(readFileSync(file));
  writePrivateJson(file, { ...receipt, state: 'uncertain', threadId, errorCode: 'CODEX_TIMEOUT' });
  const sessionRoot = path.join(stateDir, 'sessions');
  const recorder = new SessionRecorder({ root: sessionRoot, id: runId, context: {
    operation: 'chat-start', receiptKey: request.key, eventId: request.eventId,
    workflow: request.workflow, profile: request.profile, cwd: request.cwd,
  } });
  recorder.request(1, 'thread/start', { cwd: request.cwd });
  recorder.response({ id: 1, result: { thread: { id: threadId } } });
  recorder.request(2, 'thread/name/set', { threadId, name: request.name });
  mutate(recorder);
  await recorder.finish({ async request() { return { data: [], nextCursor: null }; } }, 'CODEX_TIMEOUT');
  return { stateDir, sessionRoot, sessionRunId: runId, clientFactory: emptyClient };
}

test('a legacy empty thread remains uncertain without its exact completed launch journal', () => fixture(async stateDir => {
  const options = await legacy(stateDir);
  assert.equal((await reconcileChat(request.key, { stateDir, clientFactory: emptyClient })).state, 'uncertain');
  const result = await reconcileChat(request.key, options);
  assert.equal(result.state, 'pending');
  const raw = JSON.parse(readFileSync(path.join(stateDir, 'receipts', `${request.key}.json`)));
  assert.equal(raw.undispatched[0].sessionRunId, runId);
  assert.match(raw.undispatched[0].evidenceSha256, /^[a-f0-9]{64}$/);
}));

test('legacy recovery refuses any turn/start evidence, wrong identity or unfinished archive', () => fixture(async stateDir => {
  for (const variation of ['dispatch', 'identity', 'unfinished', 'request', 'marker']) {
    const dir = path.join(stateDir, variation); mkdirSync(dir);
    const options = await legacy(dir, recorder => {
      if (variation === 'dispatch') recorder.request(3, 'turn/start', { threadId, input: [] });
      if (variation === 'identity') recorder.manifest.context.receiptKey = 'wrong';
    });
    const manifestPath = path.join(options.sessionRoot, runId, 'manifest.json');
    if (variation === 'unfinished') {
      const manifest = JSON.parse(readFileSync(manifestPath)); delete manifest.finishedAt;
      writePrivateJson(manifestPath, manifest);
    }
    if (variation === 'request') {
      const receiptPath = path.join(dir, 'receipts', `${request.key}.json`);
      const receipt = JSON.parse(readFileSync(receiptPath)); receipt.request.text = 'Changed prompt';
      writePrivateJson(receiptPath, receipt);
    }
    if (variation === 'marker') {
      const receiptPath = path.join(dir, 'receipts', `${request.key}.json`);
      const receipt = JSON.parse(readFileSync(receiptPath)); receipt.turnDispatchAttempted = true;
      writePrivateJson(receiptPath, receipt);
    }
    await assert.rejects(reconcileChat(request.key, options));
  }
}));

test('native nonempty history, incomplete pages and worker locks prevent legacy recovery', () => fixture(async stateDir => {
  const options = await legacy(stateDir);
  await assert.rejects(reconcileChat(request.key, { ...options, clientFactory: () => ({
    ...emptyClient(), async request() { return { data: [{ id: 'other', items: [] }], nextCursor: null }; },
  }) }), { code: 'CHAT_NOT_STARTED_UNVERIFIED' });
  await assert.rejects(reconcileChat(request.key, { ...options, clientFactory: () => ({
    ...emptyClient(), async request() { return { data: [], nextCursor: 'same' }; },
  }) }), { code: 'CHAT_RECONCILE_INVALID' });
  const release = acquireProcessLock(path.join(stateDir, 'locks', `${request.key}.lock`));
  try { await assert.rejects(reconcileChat(request.key, options), { code: 'CHAT_DELIVERY_BUSY' }); }
  finally { release(); }
}));
