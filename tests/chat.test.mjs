import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const testHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'chat-home-')));
test.after(() => rmSync(testHome, { recursive: true, force: true }));
const originalHome = process.env.HOME;
process.env.HOME = testHome;
const { DEFAULT_CHAT_STATE_DIR, CHAT_RECEIPT_SCHEMA, acceptChat, cancelPendingChat, chatKey, deliverChat, inspectChat, listChats, reconcileChat, workChat } = await import('../agents/chat.mjs');
if (originalHome === undefined) delete process.env.HOME;
else process.env.HOME = originalHome;
const testWorktree = path.join(DEFAULT_CHAT_STATE_DIR, 'worktrees', 'main');
mkdirSync(path.join(testWorktree, '.git'), { recursive: true });
import { createCodexAgent, readSupervisorTrace, readTurnTrace } from '../agents/app-server.mjs';
import { acquireProcessLock, writePrivateJson } from '../core/private-state.mjs';

const request = {
  schema: CHAT_RECEIPT_SCHEMA,
  key: chatKey('github:review:42:v1', 'pr-research'),
  eventId: 'github:review:42:v1', workflow: 'pr-research',
  profile: 'read-only-apps', cwd: '/private/tmp', name: 'Research PR #42', text: 'Inspect source 42.',
};

function fixture(run) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'chat-delivery-test-'));
  return Promise.resolve().then(() => run(stateDir)).finally(() => rmSync(stateDir, { recursive: true, force: true }));
}

test('cancelling a pending receipt prevents its detached worker from starting a chat', () => fixture(async (stateDir) => {
  let spawns = 0, starts = 0;
  acceptChat(request, { stateDir, spawnImpl: () => { spawns += 1; return { on() {}, unref() {} }; } });
  assert.equal(cancelPendingChat(request, { stateDir }).state, 'superseded');
  const result = await workChat(request.key, { stateDir, agent: { startThread() { starts += 1; } } });
  acceptChat(request, { stateDir, spawnImpl: () => { spawns += 1; return { on() {}, unref() {} }; } });
  assert.equal(result.state, 'superseded');
  assert.equal(starts, 0);
  assert.equal(spawns, 1);
}));

test('pending cancellation cannot bypass an active worker or a different request', () => fixture(async (stateDir) => {
  acceptChat(request, { stateDir, spawnImpl: () => ({ on() {}, unref() {} }) });
  const release = acquireProcessLock(path.join(stateDir, 'locks', `${request.key}.lock`));
  assert.throws(() => cancelPendingChat(request, { stateDir }), { code: 'CHAT_DELIVERY_BUSY' });
  release();
  assert.throws(() => cancelPendingChat({ ...request, text: 'Different input.' }, { stateDir }),
    { code: 'CHAT_RECEIPT_MISMATCH' });
  assert.equal(inspectChat(request.key, { stateDir }).state, 'pending');
  assert.equal(cancelPendingChat(request, { stateDir }).state, 'superseded');
}));

test('a replay returns the completed chat without starting another turn', () => fixture(async (stateDir) => {
  let starts = 0;
  const agent = { async startThread(input) {
    starts += 1;
    assert.equal(input.readOnlyTask, true);
    input.onCreated('00000000-0000-7000-8000-000000000000');
    input.onTurnStarted('turn-1');
    return { threadId: '00000000-0000-7000-8000-000000000000', turnId: 'turn-1', reply: 'checked' };
  } };
  const first = await deliverChat(request, { stateDir, agent });
  const second = await deliverChat(request, { stateDir, agent });
  assert.equal(starts, 1);
  assert.equal(first.state, 'done');
  assert.deepEqual(first, second);
  assert.equal(inspectChat(request.key, { stateDir }).replySha256.length, 64);
  assert.deepEqual(listChats({ stateDir, limit: 1 }), [first]);
  const raw = JSON.parse(readFileSync(path.join(stateDir, 'receipts', `${request.key}.json`)));
  assert.equal(raw.reply, 'checked');
  assert.equal(raw.turnId, 'turn-1');
}));

test('author self-review grants only GitHub read tools and cannot continue automatically', () => fixture(async (stateDir) => {
  const github = { ...request, workflow: 'pr-self-review',
    key: chatKey(request.eventId, 'pr-self-review'), profile: 'read-only-github' };
  const result = await deliverChat(github, { stateDir, agent: {
    async startThread(input) {
      assert.equal(input.readOnlyTask, true);
      assert.equal(input.githubOnlyRead, true);
      assert.equal(input.networkAccess, false);
      input.onCreated('00000000-0000-7000-8000-000000000000');
      return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'sourced' };
    },
  } });
  assert.equal(result.state, 'done');
  await assert.rejects(deliverChat({ ...github, workflow: 'slack-watch',
    key: chatKey(request.eventId, 'slack-watch') }, { stateDir, agent: {} }),
  { code: 'CHAT_POLICY_UNSUPPORTED' });
  await assert.rejects(deliverChat({ ...github, eventId: 'github:next',
    key: chatKey('github:next', 'pr-self-review'), threadId: result.threadId },
  { stateDir, agent: {} }), { code: 'CHAT_POLICY_UNSUPPORTED' });
}));

test('supervisor due wakes start separate GitHub read-only chats and reject same-thread continuation', () => fixture(async (stateDir) => {
  const starts = [];
  const agent = { async startThread(input) {
    starts.push(input);
    assert.equal(input.readOnlyTask, true);
    assert.equal(input.githubOnlyRead, true);
    assert.equal(input.networkAccess, false);
    const threadId = `00000000-0000-7000-8000-00000000000${starts.length}`;
    input.onCreated(threadId);
    assert.equal(input.auditTrace, true);
    return { threadId, reply: 'PARTIAL', trace: { threadId, turnId: `turn-${starts.length}`,
      items: [{ id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: input.text }] },
        { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'PARTIAL' }] } };
  } };
  const first = { ...request, eventId: 'github:supervisor:42:change', workflow: 'pr-review-supervisor',
    key: chatKey('github:supervisor:42:change', 'pr-review-supervisor'), profile: 'read-only-github' };
  const resumed = { ...first, eventId: 'github:supervisor:42:continue:1',
    key: chatKey('github:supervisor:42:continue:1', 'pr-review-supervisor') };
  const one = await deliverChat(first, { stateDir, agent });
  const two = await deliverChat(resumed, { stateDir, agent });
  assert.equal(starts.length, 2);
  assert.notEqual(one.threadId, two.threadId);
  assert.equal(one.traceItemCount, 2);
  assert.equal(two.traceSha256.length, 64);
  const trace = readFileSync(path.join(stateDir, 'traces', `${one.key}.json`));
  assert.equal(createHash('sha256').update(trace).digest('hex'), one.traceSha256);
  await assert.rejects(deliverChat({ ...resumed, eventId: 'github:supervisor:42:continue:2',
    key: chatKey('github:supervisor:42:continue:2', 'pr-review-supervisor'), threadId: one.threadId },
  { stateDir, agent }), { code: 'CHAT_POLICY_UNSUPPORTED' });
}));

test('offline supervisor replay disables connected apps and automatic continuation', () => fixture(async (stateDir) => {
  const offline = { ...request, workflow: 'pr-review-supervisor',
    key: chatKey(request.eventId, 'pr-review-supervisor'), profile: 'offline-pr-review' };
  const result = await deliverChat(offline, { stateDir, agent: { async startThread(input) {
    assert.equal(input.readOnlyTask, true);
    assert.equal(input.offlineReadOnly, true);
    assert.equal(input.githubOnlyRead, false);
    assert.equal(input.networkAccess, false);
    input.onCreated('00000000-0000-7000-8000-000000000000');
    return { threadId: '00000000-0000-7000-8000-000000000000', reply: '{}',
      trace: { threadId: '00000000-0000-7000-8000-000000000000', turnId: 'turn',
        items: [{ id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: input.text }] },
          { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '{}' }] } };
  } } });
  assert.equal(result.state, 'done');
  await assert.rejects(deliverChat({ ...offline, eventId: 'github:later',
    key: chatKey('github:later', 'pr-review-supervisor'), threadId: result.threadId },
  { stateDir, agent: {} }), { code: 'CHAT_POLICY_UNSUPPORTED' });
}));

test('offline supervisor verifies MCP and plugin tool exposure before and after its turn', async () => {
  for (const exposedAt of [1, 2]) {
    let checks = 0;
    let turnStarts = 0;
    const client = {
      async initialize() {}, close() {},
      async request(method, params) {
        if (method === 'config/read') return { config: { plugins: { example: {} } } };
        if (method === 'thread/start') {
          assert.equal(params.sandbox, 'read-only');
          assert.equal(params.approvalPolicy, 'never');
          assert.equal(params.config['features.plugins'], false);
          assert.equal(params.config['plugins.example.enabled'], false);
          return { thread: { id: 'thread-1' } };
        }
        if (method === 'thread/name/set') return {};
        if (method === 'mcpServerStatus/list') {
          checks += 1;
          return { data: [{ name: 'plugin-example', tools: checks === exposedAt ? { read: {} } : {},
            resources: [], resourceTemplates: [], runtimeStatus: checks === exposedAt ? 'ready' : 'disabled' }],
          nextCursor: null };
        }
        if (method === 'turn/start') {
          assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
          assert.equal(params.approvalPolicy, 'never');
          turnStarts += 1;
          return { turn: { id: 'turn-1' } };
        }
        if (method === 'thread/items/list') return { data: [{ turnId: 'turn-1', item: {
          id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '{}' } }], nextCursor: null };
        throw new Error(`unexpected ${method}`);
      },
      async waitForTurn() { return { items: [{ type: 'agentMessage', phase: 'final_answer', text: '{}' }] }; },
    };
    const agent = createCodexAgent({ clientFactory: () => client });
    await assert.rejects(agent.startThread({ cwd: '/private/tmp', name: 'offline probe', text: '{}',
      readOnlyTask: true, offlineReadOnly: true, auditTrace: true }),
    { code: 'CODEX_LOCKDOWN_FAILED' });
    assert.equal(turnStarts, exposedAt === 1 ? 0 : 1);
  }
});

test('supervisor turn trace checks every paginated item and rejects a stalled cursor', async () => {
  const pages = [
    { data: [{ turnId: 'turn-1', item: { id: 'source', type: 'mcpToolCall', tool: 'read' } }], nextCursor: 'page-2' },
    { data: [{ turnId: 'turn-1', item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '{}' } }], nextCursor: null },
  ];
  const trace = await readTurnTrace({ async request(method, params) {
    assert.equal(method, 'thread/items/list');
    assert.equal(params.turnId, 'turn-1');
    return pages.shift();
  } }, 'thread-1', 'turn-1');
  assert.deepEqual(trace.items.map((item) => item.id), ['source', 'answer']);
  await assert.rejects(readTurnTrace({ async request() {
    return { data: [], nextCursor: 'same' };
  } }, 'thread-1', 'turn-1'), { code: 'CODEX_TRACE_INCOMPLETE' });
});

test('supervisor trace reads a completed native child and its source calls', async () => {
  const calls = [];
  const trace = await readSupervisorTrace({ async request(method, params) {
    calls.push([method, params.threadId]);
    if (method === 'thread/turns/list') return { data: [{ id: 'child-turn', status: 'completed' }], nextCursor: null };
    if (params.threadId === 'parent') return { data: [
      { turnId: 'parent-turn', item: { id: 'started', type: 'subAgentActivity', kind: 'started', agentPath: '/root/scout', agentThreadId: 'child' } },
      { turnId: 'parent-turn', item: { id: 'completed', type: 'subAgentActivity', kind: 'completed', agentPath: '/root/scout', agentThreadId: 'child' } },
      { turnId: 'parent-turn', item: { id: 'final', type: 'agentMessage', phase: 'final_answer', text: '{}' } },
    ], nextCursor: null };
    return { data: [
      { turnId: 'child-turn', item: { id: 'source', type: 'commandExecution', command: 'python sources.py open', exitCode: 0 } },
      { turnId: 'child-turn', item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'checked' } },
    ], nextCursor: null };
  } }, 'parent', 'parent-turn');
  assert.equal(trace.children[0].agentPath, '/root/scout');
  assert.equal(trace.children[0].turns[0].items[0].type, 'commandExecution');
  assert.deepEqual(calls, [['thread/items/list', 'parent'], ['thread/turns/list', 'child'], ['thread/items/list', 'child']]);
});

test('a source watcher accepts quickly and a detached worker delivers once', () => fixture(async (stateDir) => {
  let spawns = 0;
  const spawnImpl = (_command, args, options) => {
    spawns += 1;
    assert.deepEqual(args.slice(1), ['chat', 'work', request.key]);
    assert.equal(options.detached, true);
    return { on() {}, unref() {} };
  };
  const accepted = acceptChat(request, { stateDir, spawnImpl });
  assert.equal(accepted.state, 'pending');
  const agent = { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'checked' };
  } };
  assert.equal((await workChat(request.key, { stateDir, agent })).state, 'done');
  assert.equal(acceptChat(request, { stateDir, spawnImpl }).state, 'done');
  assert.equal(spawns, 1);
}));

test('a source poll sees a running chat receipt without turning it uncertain', () => fixture(async (stateDir) => {
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let finish;
  const hold = new Promise((resolve) => { finish = resolve; });
  const agent = { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    entered();
    await hold;
    return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'checked' };
  } };
  const running = deliverChat(request, { stateDir, agent });
  await started;
  const observed = acceptChat(request, { stateDir, spawnImpl: () => {
    throw new Error('replayed');
  } });
  assert.equal(observed.state, 'delivering');
  finish();
  assert.equal((await running).state, 'done');
}));

test('a crash after a chat is created stays uncertain and cannot replay', () => fixture(async (stateDir) => {
  let starts = 0;
  const agent = { async startThread(input) {
    starts += 1;
    input.onCreated('00000000-0000-7000-8000-000000000000');
    throw Object.assign(new Error('client exited'), { code: 'CODEX_EXITED' });
  } };
  await assert.rejects(deliverChat(request, { stateDir, agent }), /client exited/);
  assert.equal(inspectChat(request.key, { stateDir }).state, 'uncertain');
  await deliverChat(request, { stateDir, agent });
  assert.equal(starts, 1);
}));

test('a provider failure before thread/start leaves a retryable pending receipt', () => fixture(async (stateDir) => {
  let calls = 0;
  const agent = { async startThread(input) {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('unavailable'), { code: 'CODEX_UNAVAILABLE' });
    input.onInvoking();
    input.onCreated('00000000-0000-7000-8000-000000000000');
    return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'checked' };
  } };
  await assert.rejects(deliverChat(request, { stateDir, agent }), { code: 'CODEX_UNAVAILABLE' });
  assert.equal(inspectChat(request.key, { stateDir }).state, 'pending');
  assert.equal((await deliverChat(request, { stateDir, agent })).state, 'done');
  assert.equal(calls, 2);
}));

test('a provider failure after thread/start remains uncertain without an ID', () => fixture(async (stateDir) => {
  const agent = { async startThread(input) {
    input.onInvoking();
    throw Object.assign(new Error('unavailable'), { code: 'CODEX_UNAVAILABLE' });
  } };
  await assert.rejects(deliverChat(request, { stateDir, agent }), { code: 'CODEX_UNAVAILABLE' });
  assert.equal(inspectChat(request.key, { stateDir }).state, 'uncertain');
}));

test('a process lost during delivery turns its saved receipt into uncertain', () => fixture(async (stateDir) => {
  const file = path.join(stateDir, 'receipts', `${request.key}.json`);
  writePrivateJson(file, { schema: CHAT_RECEIPT_SCHEMA, key: request.key,
    eventId: request.eventId, workflow: request.workflow, profile: request.profile,
    requestSha256: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
    state: 'delivering', threadId: '00000000-0000-7000-8000-000000000000' });
  const result = await deliverChat(request, { stateDir, agent: {} });
  assert.equal(result.state, 'uncertain');
  assert.equal(result.errorCode, 'CHAT_DELIVERY_UNCERTAIN');
}));

test('reconciliation verifies the exact user turn and final answer before completing an uncertain receipt', () => fixture(async (stateDir) => {
  const agent = { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    throw Object.assign(new Error('client exited'), { code: 'CODEX_EXITED' });
  } };
  await assert.rejects(deliverChat(request, { stateDir, agent }));
  const clientFactory = () => ({
    async initialize() {}, close() {},
    async request(method, params) {
      assert.equal(method, 'thread/turns/list');
      assert.equal(params.itemsView, 'full');
      return { data: [{ id: 'turn-1', status: 'completed', items: [
        { type: 'userMessage', content: [{ type: 'text', text: request.text }] },
        { type: 'agentMessage', phase: 'final_answer', text: 'checked' },
      ] }], nextCursor: null };
    },
  });
  const result = await reconcileChat(request.key, { stateDir, clientFactory });
  assert.equal(result.state, 'done');
  assert.equal(result.delivery, 'started');
  assert.equal(result.replySha256.length, 64);
  const raw = JSON.parse(readFileSync(path.join(stateDir, 'receipts', `${request.key}.json`)));
  assert.equal(raw.turnId, undefined);
}));

test('reconciliation binds a known dispatched turn even when an older prompt is identical', () => fixture(async (stateDir) => {
  const agent = { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    input.onTurnStarted('new-turn');
    throw Object.assign(new Error('client exited'), { code: 'CODEX_EXITED' });
  } };
  await assert.rejects(deliverChat(request, { stateDir, agent }));
  const clientFactory = () => ({ async initialize() {}, close() {}, async request() {
    return { data: ['old-turn', 'new-turn'].map(id => ({ id, status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: request.text }] },
      { type: 'agentMessage', phase: 'final_answer', text: 'checked' },
    ] })), nextCursor: null };
  } });
  assert.equal((await reconcileChat(request.key, { stateDir, clientFactory })).state, 'done');
  const raw = JSON.parse(readFileSync(path.join(stateDir, 'receipts', `${request.key}.json`)));
  assert.equal(raw.turnId, 'new-turn');
}));

test('uncertain supervisor reconciliation saves the authenticated parent and child trace', () => fixture(async (stateDir) => {
  const supervisor = { ...request, workflow: 'pr-review-supervisor',
    key: chatKey(request.eventId, 'pr-review-supervisor'), profile: 'offline-pr-review' };
  await assert.rejects(deliverChat(supervisor, { stateDir, agent: { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    throw Object.assign(new Error('lost after turn'), { code: 'CODEX_EXITED' });
  } } }));
  const clientFactory = () => ({
    async initialize() {}, close() {},
    async request(method, params) {
      if (method === 'mcpServerStatus/list') return { data: [], nextCursor: null };
      if (method === 'thread/turns/list' && params.threadId.endsWith('0000')) {
        return { data: [{ id: 'parent-turn', status: 'completed', items: [
          { type: 'userMessage', content: [{ type: 'text', text: supervisor.text }] },
          { type: 'agentMessage', phase: 'final_answer', text: '{}' },
        ] }], nextCursor: null };
      }
      if (method === 'thread/turns/list' && params.threadId === 'child-thread') {
        return { data: [{ id: 'child-turn', status: 'completed' }], nextCursor: null };
      }
      if (method === 'thread/items/list' && params.threadId.endsWith('0000')) return { data: [
        { turnId: 'parent-turn', item: { id: 'prompt', type: 'userMessage',
          content: [{ type: 'text', text: supervisor.text }] } },
        { turnId: 'parent-turn', item: { id: 'start', type: 'subAgentActivity',
          kind: 'started', agentPath: '/root/scout', agentThreadId: 'child-thread' } },
        { turnId: 'parent-turn', item: { id: 'finish', type: 'subAgentActivity',
          kind: 'completed', agentPath: '/root/scout', agentThreadId: 'child-thread' } },
        { turnId: 'parent-turn', item: { id: 'final', type: 'agentMessage',
          phase: 'final_answer', text: '{}' } },
      ], nextCursor: null };
      if (method === 'thread/items/list' && params.threadId === 'child-thread') return { data: [
        { turnId: 'child-turn', item: { id: 'child-final', type: 'agentMessage',
          phase: 'final_answer', text: 'checked' } },
      ], nextCursor: null };
      throw new Error(`unexpected ${method}`);
    },
  });
  const result = await reconcileChat(supervisor.key, { stateDir, clientFactory });
  assert.equal(result.state, 'done');
  assert.equal(result.traceItemCount, 4);
  const trace = readFileSync(path.join(stateDir, 'traces', `${supervisor.key}.json`));
  assert.equal(createHash('sha256').update(trace).digest('hex'), result.traceSha256);
  assert.equal(JSON.parse(trace).children[0].agentPath, '/root/scout');
  const replay = await deliverChat(supervisor, { stateDir, agent: { async startThread() {
    throw new Error('duplicate turn');
  } } });
  assert.equal(replay.state, 'done');
}));

for (const terminalStatus of ['failed', 'interrupted']) {
test(`a matching ${terminalStatus} supervisor turn is terminal and cannot replay under its key`, () => fixture(async (stateDir) => {
  const supervisor = { ...request, workflow: 'pr-review-supervisor',
    key: chatKey(request.eventId, 'pr-review-supervisor'), profile: 'offline-pr-review' };
  await assert.rejects(deliverChat(supervisor, { stateDir, agent: { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    throw Object.assign(new Error('provider denied turn'), { code: 'CODEX_TURN_FAILED' });
  } } }));
  const clientFactory = () => ({ async initialize() {}, close() {},
    async request(method) {
      assert.equal(method, 'thread/turns/list');
      return { data: [{ id: 'failed-turn', status: terminalStatus, items: [
        { type: 'userMessage', content: [{ type: 'text', text: supervisor.text }] },
      ] }], nextCursor: null };
    },
  });
  const result = await reconcileChat(supervisor.key, { stateDir, clientFactory });
  assert.equal(result.state, 'failed');
  assert.equal(result.errorCode, 'CODEX_TURN_FAILED');
  assert.equal(JSON.parse(readFileSync(path.join(stateDir, 'receipts', `${supervisor.key}.json`))).failedTurnId,
    'failed-turn');
  const replay = await deliverChat(supervisor, { stateDir, agent: { async startThread() {
    throw new Error('duplicate turn');
  } } });
  assert.equal(replay.state, 'failed');
}));
}

test('a usage failure keeps its safe native reason during delivery and reconciliation without authorizing replay', () => fixture(async (stateDir) => {
  await assert.rejects(deliverChat(request, { stateDir, agent: { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    input.onTurnStarted('failed-turn');
    throw Object.assign(new Error('private provider message'), {
      code: 'CODEX_TURN_FAILED', codexErrorInfo: 'usageLimitExceeded',
    });
  } } }));
  const uncertain = inspectChat(request.key, { stateDir });
  assert.equal(uncertain.state, 'uncertain');
  assert.equal(uncertain.codexErrorInfo, 'usageLimitExceeded');
  const clientFactory = () => ({ async initialize() {}, close() {},
    async request() { return { data: [{ id: 'failed-turn', status: 'failed',
      error: { message: 'private provider message' }, items: [
        { type: 'userMessage', content: [{ type: 'text', text: request.text }] },
      ] }], nextCursor: null }; },
  });
  const reconciled = await reconcileChat(request.key, { stateDir, clientFactory });
  assert.equal(reconciled.state, 'failed');
  assert.equal(reconciled.codexErrorInfo, 'usageLimitExceeded');
  assert.doesNotMatch(readFileSync(path.join(stateDir, 'receipts', `${request.key}.json`), 'utf8'), /private provider/);
  const replay = await deliverChat(request, { stateDir, agent: { async startThread() {
    throw new Error('duplicate turn');
  } } });
  assert.equal(replay.state, 'failed');
}));

test('a later verified completion clears an earlier capacity diagnostic', () => fixture(async (stateDir) => {
  await assert.rejects(deliverChat(request, { stateDir, agent: { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    input.onTurnStarted('turn-1');
    throw Object.assign(new Error('lost result'), {
      code: 'CODEX_TURN_FAILED', codexErrorInfo: 'rateLimitExceeded',
    });
  } } }));
  const clientFactory = () => ({ async initialize() {}, close() {},
    async request() { return { data: [{ id: 'turn-1', status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: request.text }] },
      { type: 'agentMessage', phase: 'final_answer', text: 'Done.' },
    ] }], nextCursor: null }; },
  });
  const reconciled = await reconcileChat(request.key, { stateDir, clientFactory });
  assert.equal(reconciled.state, 'done');
  assert.equal(reconciled.codexErrorInfo, undefined);
  assert.equal(JSON.parse(readFileSync(path.join(stateDir, 'receipts', `${request.key}.json`))).codexErrorInfo, null);
}));

test('supervisor reconciliation leaves an incomplete trace uncertain', () => fixture(async (stateDir) => {
  const supervisor = { ...request, workflow: 'pr-review-supervisor',
    key: chatKey(request.eventId, 'pr-review-supervisor'), profile: 'offline-pr-review' };
  await assert.rejects(deliverChat(supervisor, { stateDir, agent: { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    throw Object.assign(new Error('lost after turn'), { code: 'CODEX_EXITED' });
  } } }));
  const clientFactory = () => ({ async initialize() {}, close() {},
    async request(method) {
      if (method === 'mcpServerStatus/list') return { data: [], nextCursor: null };
      if (method === 'thread/turns/list') return { data: [{ id: 'turn', status: 'completed', items: [
        { type: 'userMessage', content: [{ type: 'text', text: supervisor.text }] },
        { type: 'agentMessage', phase: 'final_answer', text: '{}' },
      ] }], nextCursor: null };
      if (method === 'thread/items/list') return { data: [{ turnId: 'turn', item: {
        id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: supervisor.text }] } }], nextCursor: null };
      throw new Error(`unexpected ${method}`);
    },
  });
  await assert.rejects(reconcileChat(supervisor.key, { stateDir, clientFactory }),
    { code: 'CODEX_TRACE_INCOMPLETE' });
  assert.equal(inspectChat(supervisor.key, { stateDir }).state, 'uncertain');
}));

test('offline reconciliation rejects tools attached after the original turn', () => fixture(async (stateDir) => {
  const supervisor = { ...request, workflow: 'pr-review-supervisor',
    key: chatKey(request.eventId, 'pr-review-supervisor'), profile: 'offline-pr-review' };
  await assert.rejects(deliverChat(supervisor, { stateDir, agent: { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    throw Object.assign(new Error('lost after turn'), { code: 'CODEX_EXITED' });
  } } }));
  const clientFactory = () => ({ async initialize() {}, close() {},
    async request(method) {
      if (method === 'thread/turns/list') return { data: [{ id: 'turn', status: 'completed', items: [
        { type: 'userMessage', content: [{ type: 'text', text: supervisor.text }] },
        { type: 'agentMessage', phase: 'final_answer', text: '{}' },
      ] }], nextCursor: null };
      if (method === 'thread/items/list') return { data: [
        { turnId: 'turn', item: { id: 'prompt', type: 'userMessage',
          content: [{ type: 'text', text: supervisor.text }] } },
        { turnId: 'turn', item: { id: 'final', type: 'agentMessage', phase: 'final_answer', text: '{}' } },
      ], nextCursor: null };
      if (method === 'mcpServerStatus/list') return { data: [{ name: 'late-plugin',
        tools: { read: {} }, resources: [], resourceTemplates: [], runtimeStatus: 'ready' }], nextCursor: null };
      throw new Error(`unexpected ${method}`);
    },
  });
  await assert.rejects(reconcileChat(supervisor.key, { stateDir, clientFactory }),
    { code: 'CODEX_LOCKDOWN_FAILED' });
  assert.equal(inspectChat(supervisor.key, { stateDir }).state, 'uncertain');
  assert.equal(readFileSync(path.join(stateDir, 'receipts', `${supervisor.key}.json`), 'utf8').includes('traceSha256'), false);
}));

test('read-only research cannot use Desktop queue or automatic continuation', () => fixture(async (stateDir) => {
  const continued = { ...request, threadId: '00000000-0000-7000-8000-000000000000' };
  await assert.rejects(deliverChat(continued, { stateDir, agent: {} }),
    (error) => error.code === 'CHAT_POLICY_UNSUPPORTED');
  assert.equal(inspectChat(request.key, { stateDir }), null);
}));

test('offline PR writer accepts only a verified workspace worktree', () => fixture(async (stateDir) => {
  const writing = { ...request, workflow: 'pr-bot-fix',
    key: chatKey(request.eventId, 'pr-bot-fix'), profile: 'offline-workspace-worktree',
    cwd: testWorktree };
  const agent = { async startThread(input) {
    assert.equal(input.offlineWorktree, true);
    assert.equal(input.networkAccess, false);
    input.onCreated('00000000-0000-7000-8000-000000000000');
    return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'local only' };
  } };
  assert.equal((await deliverChat(writing, { stateDir, agent })).state, 'done');
  const wrongRoot = { ...writing, cwd: '/private/tmp',
    key: chatKey('github:review:43:v1', 'pr-bot-fix'), eventId: 'github:review:43:v1' };
  await assert.rejects(deliverChat(wrongRoot, { stateDir, agent }),
    { code: 'CHAT_POLICY_UNSUPPORTED' });
  const wrongWorkflow = { ...writing, workflow: 'sdk-alert',
    key: chatKey(writing.eventId, 'sdk-alert') };
  await assert.rejects(deliverChat(wrongWorkflow, { stateDir, agent }),
    { code: 'CHAT_POLICY_UNSUPPORTED' });
}));

test('offline bot revision resumes with the same bounded profile', () => fixture(async (stateDir) => {
  const eventId = 'github:bot:42:round:2';
  const revision = { ...request, eventId, workflow: 'pr-bot-fix',
    key: chatKey(eventId, 'pr-bot-fix'), profile: 'offline-workspace-worktree',
    cwd: testWorktree,
    threadId: '00000000-0000-7000-8000-000000000000' };
  const result = await deliverChat(revision, { stateDir, agent: {
    async sendToThread(input) {
      assert.equal(input.offlineWorktree, true);
      assert.equal(input.offlineBotRuns, true);
      assert.equal(input.networkAccess, false);
      return { threadId: revision.threadId, reply: 'revised' };
    },
  } });
  assert.equal(result.state, 'done');
  assert.equal(result.delivery, 'sent');
}));

test('failed-check writer gets a verified worktree and read-only connected apps', () => fixture(async (stateDir) => {
  const eventId = 'github:checks:42:head:abc';
  const checking = { ...request, eventId, workflow: 'pr-check-fix',
    key: chatKey(eventId, 'pr-check-fix'), profile: 'source-workspace-worktree',
    cwd: testWorktree };
  const result = await deliverChat(checking, { stateDir, agent: {
    async startThread(input) {
      assert.equal(input.readOnlyTask, false);
      assert.equal(input.appReadWorktree, true);
      assert.equal(input.offlineWorktree, true);
      assert.equal(input.networkAccess, false);
      input.onCreated('00000000-0000-7000-8000-000000000000');
      return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'checked' };
    },
  } });
  assert.equal(result.state, 'done');
  await assert.rejects(deliverChat({ ...checking, workflow: 'pr-bot-fix',
    key: chatKey(eventId, 'pr-bot-fix') }, { stateDir, agent: {} }),
  { code: 'CHAT_POLICY_UNSUPPORTED' });
}));

test('a read-only Desktop-busy watched reply waits without queuing a weaker turn', () => fixture(async (stateDir) => {
  let queues = 0;
  const watched = { ...request, profile: 'read-only-apps', workflow: 'slack-watch',
    key: chatKey(request.eventId, 'slack-watch'),
    threadId: '00000000-0000-7000-8000-000000000000' };
  const agent = {
    async sendToThread(input) {
      assert.equal(input.readOnlyTask, true);
      throw Object.assign(new Error('busy'), { code: 'CODEX_THREAD_BUSY' });
    },
    async queueToThread(input) { queues += 1; return { threadId: input.threadId }; },
  };
  const first = await deliverChat(watched, { stateDir, agent });
  const replay = await deliverChat(watched, { stateDir, agent });
  assert.equal(first.state, 'pending');
  assert.equal(replay.state, 'pending');
  assert.equal(queues, 0);
}));

test('an unrestricted network-write profile is refused', () => fixture(async (stateDir) => {
  const eventId = 'github:bot:42:v2';
  const writable = { ...request, key: chatKey(eventId, 'pr-bot-fix'), eventId,
    workflow: 'pr-bot-fix', profile: 'network-write',
    threadId: '00000000-0000-7000-8000-000000000000' };
  await assert.rejects(deliverChat(writable, { stateDir, agent: {} }),
    { code: 'CHAT_REQUEST_INVALID' });
  assert.equal(inspectChat(writable.key, { stateDir }), null);
}));

test('one event key cannot be reused with changed text', () => fixture(async (stateDir) => {
  const agent = { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    return { threadId: '00000000-0000-7000-8000-000000000000', reply: '' };
  } };
  await deliverChat(request, { stateDir, agent });
  await assert.rejects(deliverChat({ ...request, text: 'changed' }, { stateDir, agent }),
    (error) => error.code === 'CHAT_RECEIPT_MISMATCH');
}));

test('an oversized answer stays private and cannot be treated as a completed result', () => fixture(async (stateDir) => {
  const agent = { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000');
    return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'x'.repeat(192 * 1024 + 1) };
  } };
  await assert.rejects(deliverChat(request, { stateDir, agent }),
    (error) => error.code === 'CHAT_REPLY_INVALID');
  assert.equal(inspectChat(request.key, { stateDir }).state, 'uncertain');
}));

const caseId = 'a'.repeat(64);
function caseRequest(sequence, fields = {}) {
  const eventId = `client-case:${caseId}:turn:${sequence}`;
  return { ...request, eventId, key: chatKey(eventId, 'client-case-review'),
    workflow: 'client-case-review', caseId, model: 'gpt-6-sol', timeoutMs: 60_000, ...fields };
}
const caseThread = '00000000-0000-7000-8000-000000000000';
const caseAgent = { async startThread(input) {
  input.onCreated(caseThread);
  return { threadId: caseThread, reply: 'first complete' };
} };

test('a client case continues only its completed predecessor and replays neither turn', () => fixture(async (stateDir) => {
  const first = caseRequest(1);
  await deliverChat(first, { stateDir, agent: caseAgent });
  const second = caseRequest(2, { predecessorKey: first.key, threadId: caseThread, text: 'Next evidence.' });
  let sends = 0;
  const agent = { async sendToThread(input) {
    sends += 1;
    assert.equal(input.threadId, caseThread);
    assert.equal(input.cwd, first.cwd);
    assert.equal(input.model, 'gpt-6-sol');
    assert.equal(input.timeoutMs, 60_000);
    assert.equal(input.readOnlyTask, true);
    return { threadId: caseThread, reply: 'second complete' };
  } };
  assert.equal((await deliverChat(second, { stateDir, agent })).state, 'done');
  assert.equal((await deliverChat(second, { stateDir, agent })).state, 'done');
  assert.equal(sends, 1);
  await assert.rejects(deliverChat({ ...second, text: 'Fork' }, { stateDir, agent }),
    { code: 'CHAT_RECEIPT_MISMATCH' });
  const raw = JSON.parse(readFileSync(path.join(stateDir, 'receipts', `${second.key}.json`)));
  assert.deepEqual(raw.request, second);
  assert.equal(raw.reply, 'second complete');
}));

test('client case continuation rejects missing, uncertain, or mismatched predecessors before delivery', () => fixture(async (stateDir) => {
  const first = caseRequest(1);
  const second = caseRequest(2, { predecessorKey: first.key, threadId: caseThread });
  await assert.rejects(deliverChat(second, { stateDir, agent: {} }), { code: 'CHAT_CASE_PREDECESSOR_INVALID' });
  await deliverChat(first, { stateDir, agent: caseAgent });
  for (const fields of [
    { predecessorKey: 'b'.repeat(32) }, { threadId: '00000000-0000-7000-8000-000000000001' },
    { cwd: '/private' },
  ]) {
    assert.throws(() => acceptChat({ ...second, ...fields }, { stateDir, spawnImpl() {
      throw new Error('must not start');
    } }), { code: 'CHAT_CASE_PREDECESSOR_INVALID' });
  }
  const file = path.join(stateDir, 'receipts', `${first.key}.json`);
  const raw = JSON.parse(readFileSync(file));
  for (const state of ['pending', 'delivering', 'uncertain', 'failed']) {
    writePrivateJson(file, { ...raw, state });
    await assert.rejects(deliverChat(second, { stateDir, agent: {} }), { code: 'CHAT_CASE_PREDECESSOR_INVALID' });
  }
  writePrivateJson(file, { ...raw, request: { ...raw.request, model: 'other-model' } });
  await assert.rejects(deliverChat(second, { stateDir, agent: {} }), { code: 'CHAT_CASE_PREDECESSOR_INVALID' });
  assert.equal(inspectChat(second.key, { stateDir }), null);
}));

test('client case policy rejects arbitrary identities, models, deadlines, and initial chat selection', () => fixture(async (stateDir) => {
  for (const fields of [
    { model: 'gpt-6-luna' }, { timeoutMs: 900_001 }, { timeoutMs: undefined },
    { caseId: 'b'.repeat(64) }, { threadId: caseThread }, { predecessorKey: 'b'.repeat(32) },
    { profile: 'project-source-worktree' },
  ]) {
    await assert.rejects(deliverChat(caseRequest(1, fields), { stateDir, agent: {} }));
  }
  const skipped = caseRequest(3, { predecessorKey: caseRequest(1).key, threadId: caseThread });
  await assert.rejects(deliverChat(skipped, { stateDir, agent: {} }), { code: 'CHAT_CASE_PREDECESSOR_INVALID' });
}));

test('a client case refuses a provider result for another thread', () => fixture(async (stateDir) => {
  const first = caseRequest(1);
  await deliverChat(first, { stateDir, agent: caseAgent });
  const second = caseRequest(2, { predecessorKey: first.key, threadId: caseThread });
  await assert.rejects(deliverChat(second, { stateDir, agent: { async sendToThread() {
    return { threadId: '00000000-0000-7000-8000-000000000001', reply: 'wrong chat' };
  } } }), { code: 'CHAT_THREAD_MISMATCH' });
  assert.equal(inspectChat(second.key, { stateDir }).state, 'uncertain');
}));

test('a lost client continuation stays uncertain and cannot dispatch again', () => fixture(async (stateDir) => {
  const first = caseRequest(1);
  await deliverChat(first, { stateDir, agent: caseAgent });
  const second = caseRequest(2, { predecessorKey: first.key, threadId: caseThread });
  let calls = 0;
  const agent = { async sendToThread() {
    calls += 1;
    throw Object.assign(new Error('response lost'), { code: 'CODEX_TURN_TIMEOUT' });
  } };
  await assert.rejects(deliverChat(second, { stateDir, agent }), { code: 'CODEX_TURN_TIMEOUT' });
  assert.equal((await deliverChat(second, { stateDir, agent })).state, 'uncertain');
  assert.equal(calls, 1);
}));

test('native case continuation pins its model and timeout while reapplying read-only policy', async () => {
  const requests = [];
  const agent = createCodexAgent({ clientFactory: () => ({
    async initialize() {}, close() {},
    async request(method, params) {
      requests.push({ method, params });
      if (method === 'config/read') return { config: {} };
      if (method === 'app/list') return { data: [{ id: 'read_app', isEnabled: true, isAccessible: true }] };
      if (method === 'app/read') return { data: [{ id: 'read_app', toolSummaries: [
        { name: 'read', isEnabled: true, isReadOnly: true },
        { name: 'write', isEnabled: true, isReadOnly: false },
      ] }] };
      if (method === 'turn/start') return { turn: { id: 'next-turn' } };
      return {};
    },
    async waitForTurn(turnId, timeoutMs) {
      assert.equal(turnId, 'next-turn');
      assert.equal(timeoutMs, 1000);
      return { items: [{ type: 'agentMessage', phase: 'final_answer', text: 'continued' }] };
    },
  }) });
  await agent.sendToThread({ threadId: caseThread, cwd: '/private/tmp', text: 'Continue',
    model: 'gpt-6-sol', timeoutMs: 1000, readOnlyTask: true });
  const resume = requests.find((entry) => entry.method === 'thread/resume').params;
  assert.equal(resume.model, 'gpt-6-sol');
  assert.equal(resume.sandbox, 'read-only');
  assert.equal(resume.approvalPolicy, 'never');
  assert.equal(resume.config['apps.read_app.tools.write.approval_mode'], 'approve');
  const turn = requests.find((entry) => entry.method === 'turn/start').params;
  assert.equal(turn.model, 'gpt-6-sol');
  assert.deepEqual(turn.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(turn.approvalPolicy, 'never');
});

test('a client case check enforces its deadline at the native wait and rejects broader profiles', () => fixture(async (stateDir) => {
  const eventId = 'synthetic:case-check:1';
  const check = { ...request, eventId, workflow: 'client-case-check',
    key: chatKey(eventId, 'client-case-check'), model: 'gpt-6-sol', timeoutMs: 1500 };
  for (const fields of [
    { profile: 'read-only-github' }, { profile: 'project-source-worktree' },
    { model: undefined }, { model: 'gpt-6-luna' }, { timeoutMs: undefined },
    { timeoutMs: 0 }, { timeoutMs: 900_001 }, { timeoutMs: Infinity },
    { threadId: caseThread }, { caseId }, { predecessorKey: 'b'.repeat(32) },
  ]) {
    await assert.rejects(deliverChat({ ...check, ...fields }, { stateDir, agent: {} }),
      { code: 'CHAT_POLICY_UNSUPPORTED' });
  }
  const requests = [];
  const agent = createCodexAgent({ clientFactory: () => ({
    async initialize() {}, close() {},
    async request(method, params) {
      requests.push({ method, params });
      if (method === 'config/read') return { config: {} };
      if (method === 'app/list') return { data: [{ id: 'read_app', isEnabled: true, isAccessible: true }] };
      if (method === 'app/read') return { data: [{ id: 'read_app', toolSummaries: [
        { name: 'read', isEnabled: true, isReadOnly: true },
      ] }] };
      if (method === 'thread/start') return { thread: { id: caseThread } };
      if (method === 'turn/start') return { turn: { id: 'check-turn' } };
      return {};
    },
    async waitForTurn(turnId, timeoutMs) {
      assert.equal(turnId, 'check-turn');
      assert.equal(timeoutMs, 1500);
      return { items: [{ type: 'agentMessage', phase: 'final_answer', text: 'checked' }] };
    },
  }) });
  assert.equal((await deliverChat(check, { stateDir, agent })).state, 'done');
  const turn = requests.find((entry) => entry.method === 'turn/start').params;
  assert.equal(turn.model, 'gpt-6-sol');
  assert.equal(turn.sandboxPolicy.type, 'readOnly');
  assert.equal(turn.approvalPolicy, 'never');
  assert.equal(requests.some((entry) => entry.method === 'thread/resume'), false);
}));

test('optional page deadlines reject unsupported capabilities and continuation fields', () => fixture(async (stateDir) => {
  for (const [workflow, profile, limit] of [
    ['client-page-update', 'project-source-worktree', 45 * 60_000],
    ['client-page-check', 'read-only-apps', 15 * 60_000],
  ]) {
    const eventId = `synthetic:${workflow}`;
    const bounded = { ...request, workflow, profile, eventId, key: chatKey(eventId, workflow),
      model: 'gpt-6-sol', timeoutMs: 1200 };
    for (const fields of [
      { profile: 'read-only-github' }, { model: undefined }, { model: 'gpt-6-luna' },
      { timeoutMs: 0 }, { timeoutMs: limit + 1 }, { timeoutMs: Infinity },
      { threadId: caseThread }, { caseId }, { predecessorKey: 'b'.repeat(32) },
    ]) {
      await assert.rejects(deliverChat({ ...bounded, ...fields }, { stateDir, agent: {} }),
        { code: 'CHAT_POLICY_UNSUPPORTED' });
    }
  }
}));

test('page writer and checker forward supplied native deadlines and preserve omitted defaults', () => fixture(async (stateDir) => {
  const privateHome = realpathSync(stateDir);
  const previousHome = process.env.HOME;
  let isolated;
  try {
    process.env.HOME = privateHome;
    isolated = await import('../agents/chat.mjs?page-native-deadlines');
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
  for (const [workflow, profile, defaultWait] of [
    ['client-page-update', 'project-source-worktree', 45 * 60_000],
    ['client-page-check', 'read-only-apps', 6 * 60 * 60_000],
  ]) {
    for (const timeoutMs of [undefined, 1200]) {
      const eventId = `synthetic:${workflow}:${timeoutMs ?? 'default'}`;
      const key = chatKey(eventId, workflow);
      const cwd = profile === 'project-source-worktree'
        ? path.join(isolated.DEFAULT_CHAT_STATE_DIR, 'workspaces', key, 'source') : privateHome;
      if (profile === 'project-source-worktree') {
        mkdirSync(cwd, { recursive: true });
        mkdirSync(`${cwd}.git`);
        writeFileSync(path.join(cwd, '.git'), `gitdir: ${cwd}.git\n`);
      }
      const agent = createCodexAgent({ clientFactory: () => ({
        async initialize() {}, close() {},
        async request(method) {
          if (method === 'config/read') return { config: {} };
          if (method === 'app/list') return { data: [{ id: 'drive', isEnabled: true, isAccessible: true }] };
          if (method === 'app/read') return { data: [{ id: 'drive', name: 'Google Drive', toolSummaries: [
            { name: 'read', isEnabled: true, isReadOnly: true },
          ] }] };
          if (method === 'thread/start') return { thread: { id: caseThread } };
          if (method === 'turn/start') return { turn: { id: 'page-turn' } };
          return {};
        },
        async waitForTurn(turnId, actualTimeout) {
          assert.equal(turnId, 'page-turn');
          assert.equal(actualTimeout, timeoutMs ?? defaultWait);
          return { items: [{ type: 'agentMessage', phase: 'final_answer', text: 'checked' }] };
        },
      }) });
      const pageRequest = { ...request, workflow, profile, eventId, key, cwd,
        ...(timeoutMs === undefined ? {} : { model: 'gpt-6-sol', timeoutMs }) };
      assert.equal((await isolated.deliverChat(pageRequest, { agent })).state, 'done');
    }
  }
}));
