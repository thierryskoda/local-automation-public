import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { CHAT_RECEIPT_SCHEMA, acceptChat, chatKey, deliverChat } from '../agents/chat.mjs';
import { createClaudeAgent, parseClaudeStream } from '../agents/claude-agent.mjs';
import { writePrivateJson } from '../core/private-state.mjs';
import { TRIGGERS_SCHEMA, matchFingerprint, validateTriggers } from '../triggers/config.mjs';
import { handOffToDesktop, notify } from '../triggers/desktop.mjs';
import { fetchReviewRequests, reviewRequestEvents, searchQuery } from '../triggers/github.mjs';
import { chatRequest, dryRun, fire, setTriggers, status, tick, triggerPaths } from '../triggers/runner.mjs';

function withDir(run) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'triggers-test-')));
  return Promise.resolve().then(() => run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function trigger(cwd, overrides = {}) {
  return {
    id: 'review-claude', enabled: true, source: 'github',
    match: { kind: 'review_requested', orgs: ['ExampleOrg'], teams: ['ExampleOrg/platform-team'] },
    run: { app: 'claude', cwd, model: 'claude-opus-5-5', reasoning: 'high',
      name: 'Review {repo}#{number}', prompt: 'Review {url}; asked: {requested}.', timeout_minutes: 120 },
    ...overrides,
  };
}

function pr(number, requests, extra = {}) {
  return {
    id: `PR_${number}`, number, url: `https://github.com/ExampleOrg/workspace/pull/${number}`, isDraft: false,
    repository: { nameWithOwner: 'ExampleOrg/workspace' }, author: { login: 'colleague' },
    // By default every request in the timeline is still waiting.
    reviewRequests: { nodes: requests.map((request) => ({ requestedReviewer: request.requestedReviewer })) },
    timelineItems: { nodes: requests }, ...extra,
  };
}

const team = (slug, id, createdAt) => ({ id, createdAt,
  requestedReviewer: { __typename: 'Team', slug, organization: { login: 'ExampleOrg' } } });
const user = (login, id, createdAt) => ({ id, createdAt, requestedReviewer: { __typename: 'User', login } });
const page = (...nodes) => [{ viewer: { login: 'examplereviewer' },
  search: { issueCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } }];

test('the triggers file accepts a valid trigger and rejects unknown placeholders and efforts', () => withDir((dir) => {
  const valid = { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir)] };
  assert.equal(validateTriggers(valid), valid);
  const bad = (change) => assert.throws(() => validateTriggers({ schema: TRIGGERS_SCHEMA, triggers: [change(trigger(dir))] }),
    { code: 'TRIGGERS_CONFIG_INVALID' });
  bad((t) => ({ ...t, run: { ...t.run, prompt: 'Review {title}' } }));
  bad((t) => ({ ...t, run: { ...t.run, app: 'codex', reasoning: 'max' } }));
  bad((t) => ({ ...t, run: { ...t.run, cwd: `${dir}/` } }));
  bad((t) => ({ ...t, run: { ...t.run, cwd: os.tmpdir() === realpathSync(os.tmpdir()) ? '/nonexistent' : os.tmpdir() } }));
  bad((t) => ({ ...t, match: { ...t.match, kind: 'mentioned' } }));
  bad((t) => ({ ...t, surprise: true }));
  assert.throws(() => validateTriggers({ schema: TRIGGERS_SCHEMA, triggers: [trigger(dir), trigger(dir)] }),
    { code: 'TRIGGERS_CONFIG_INVALID' });
}));

test('review requests count only by name or through a listed team, newest request first', () => {
  const match = { kind: 'review_requested', orgs: ['ExampleOrg'], teams: ['ExampleOrg/platform-team'], exclude_authors: ['dependabot[bot]'] };
  const events = reviewRequestEvents(page(
    pr(1, [team('platform-team', 'RRE_a', '2026-12-01T00:00:00Z'), team('platform-team', 'RRE_b', '2026-12-03T00:00:00Z')]),
    pr(2, [team('docs-team', 'RRE_c', '2026-12-01T00:00:00Z')]),
    pr(3, [user('ExampleReviewer', 'RRE_d', '2026-12-02T00:00:00Z')]),
    pr(4, [team('platform-team', 'RRE_e', '2026-12-02T00:00:00Z')], { isDraft: true }),
    // GraphQL drops the [bot] suffix the website shows.
    pr(5, [team('platform-team', 'RRE_f', '2026-12-02T00:00:00Z')], { author: { login: 'dependabot' } }),
    pr(6, [team('platform-team', 'RRE_g', '2026-12-02T00:00:00Z')], { url: 'https://evil.example/pull/6' }),
    // Reviewed by name long ago; only an unlisted team is waiting now.
    pr(8, [user('examplereviewer', 'RRE_h', '2026-11-20T00:00:00Z'), team('docs-team', 'RRE_i', '2026-12-04T00:00:00Z')],
      { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'Team', slug: 'docs-team', organization: { login: 'ExampleOrg' } } }] } }),
    // The newer by-name request was answered; the team request still waits.
    pr(9, [team('platform-team', 'RRE_j', '2026-12-01T00:00:00Z'), user('examplereviewer', 'RRE_k', '2026-12-05T00:00:00Z')],
      { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'Team', slug: 'platform-team', organization: { login: 'ExampleOrg' } } }] } }),
  ), match);
  assert.deepEqual(events.map((event) => [event.number, event.requested, event.eventId]), [
    [1, 'ExampleOrg/platform-team', 'github-review:ExampleOrg/workspace#1:RRE_b'],
    [3, 'me by name', 'github-review:ExampleOrg/workspace#3:RRE_d'],
    [9, 'ExampleOrg/platform-team', 'github-review:ExampleOrg/workspace#9:RRE_j'],
  ]);
  assert.match(searchQuery(match, 'ExampleOrg'), /review-requested:@me org:ExampleOrg/);
  assert.match(searchQuery({ ...match, teams: [] }, 'ExampleOrg'), /user-review-requested:@me/);
});

test('the GitHub search reads every page and fails rather than truncate', async () => {
  const match = { kind: 'review_requested', orgs: ['ExampleOrg'], teams: [] };
  const answer = (hasNextPage, endCursor, nodes = []) => JSON.stringify({ data: { viewer: { login: 'examplereviewer' },
    search: { issueCount: 99, pageInfo: { hasNextPage, endCursor }, nodes } } });
  const asked = [];
  const twoPages = (command, args, options, done) => {
    asked.push(args);
    done(null, asked.length === 1 ? answer(true, 'CUR1', [pr(1, [])]) : answer(false, null, [pr(2, [])]));
  };
  const pages = await fetchReviewRequests(match, { execFileImpl: twoPages });
  assert.deepEqual(pages.map((item) => item.search.nodes[0].number), [1, 2]);
  assert.ok(!asked[0].some((arg) => arg.startsWith('after=')));
  assert.ok(asked[1].includes('after=CUR1'));
  const endless = (command, args, options, done) => done(null, answer(true, 'MORE'));
  await assert.rejects(fetchReviewRequests(match, { execFileImpl: endless }), { code: 'GITHUB_SEARCH_TRUNCATED' });
});

function harness(dir, { pages, receipts = {}, settled = {} } = {}) {
  const paths = triggerPaths(path.join(dir, 'state'));
  const calls = { accept: [], alerts: [], handoffs: [] };
  let clock = Date.parse('2026-12-08T10:00:00Z');
  const options = {
    paths,
    now: () => new Date(clock),
    sources: { github: async () => pages() },
    accept: (request) => { calls.accept.push(request); if (options.acceptError) throw options.acceptError; return { state: 'pending' }; },
    inspect: (key) => receipts[key] ?? { state: 'pending' },
    settle: (key) => settled[key] ?? null,
    handoff: (threadId) => { calls.handoffs.push(threadId); return { ok: true, refocused: true }; },
    alert: (title, message) => calls.alerts.push(message),
  };
  return { paths, calls, options, advance: (ms) => { clock += ms; } };
}

test('a trigger starts from now, starts each new request once, and follows it to the desktop app', () => withDir(async (dir) => {
  let nodes = [pr(1, [team('platform-team', 'RRE_old', '2026-12-01T00:00:00Z')])];
  const receipts = {};
  const h = harness(dir, { pages: () => page(...nodes), receipts });
  writePrivateJson(h.paths.config, { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir)] });

  assert.deepEqual(await tick(h.options), { status: 'OK', started: 0, finished: 0, errors: 0 });
  assert.equal(h.calls.accept.length, 0, 'requests waiting before the trigger existed are the baseline');

  nodes = [...nodes, pr(2, [team('platform-team', 'RRE_new', '2026-12-08T10:00:30Z')])];
  h.advance(60_000);
  assert.equal((await tick(h.options)).started, 1);
  const request = h.calls.accept[0];
  assert.equal(request.eventId, 'github-review:ExampleOrg/workspace#2:RRE_new');
  assert.equal(request.app, 'claude');
  assert.equal(request.text, 'Review https://github.com/ExampleOrg/workspace/pull/2; asked: ExampleOrg/platform-team.');
  assert.equal(request.key, chatKey(request.eventId, 'trigger-review-claude'));

  h.advance(60_000);
  await tick(h.options);
  assert.equal(h.calls.accept.length, 1, 'a running chat is not started again');

  receipts[request.key] = { state: 'done', threadId: '00000000-0000-4000-8000-000000000030' };
  h.advance(60_000);
  assert.equal((await tick(h.options)).finished, 1);
  h.advance(60_000);
  await tick(h.options);
  assert.deepEqual(h.calls.handoffs, ['00000000-0000-4000-8000-000000000030']);
  assert.equal(h.calls.alerts.length, 2);
  assert.match(h.calls.alerts[1], /^Ready: review-claude, ExampleOrg\/workspace#2 in Claude$/);
  const run = status({ paths: h.paths }).triggers[0].runs[0];
  assert.equal(run.phase, 'done');
  assert.equal(run.handoff, 'opened, focus restored');
  const written = JSON.parse(readFileSync(h.paths.status, 'utf8'));
  assert.deepEqual(written, status({ paths: h.paths }), 'every tick leaves the status a viewer reads');
  assert.equal(written.triggers[0].source, 'github');
  assert.equal(written.triggers[0].match.kind, 'review_requested');
}));

test('a paused trigger starts nothing new but follows its running chat to the end', () => withDir(async (dir) => {
  let nodes = [];
  const receipts = {};
  const h = harness(dir, { pages: () => page(...nodes), receipts });
  writePrivateJson(h.paths.config, { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir)] });
  await tick(h.options);
  nodes = [pr(2, [team('platform-team', 'RRE_a', '2026-12-08T10:00:30Z')])];
  h.advance(60_000);
  assert.equal((await tick(h.options)).started, 1);
  const running = h.calls.accept[0];

  writePrivateJson(h.paths.config, { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir, { enabled: false })] });
  nodes = [...nodes, pr(3, [team('platform-team', 'RRE_b', '2026-12-08T10:02:30Z')])];
  receipts[running.key] = { state: 'done', threadId: 'thread-a' };
  h.advance(60_000);
  assert.equal((await tick(h.options)).finished, 1, 'the chat that was running still finishes');
  assert.equal(h.calls.accept.length, 1, 'nothing new starts while paused');
  const runs = status({ paths: h.paths }).triggers[0].runs;
  assert.deepEqual(runs.map((run) => run.phase), ['done']);
}));

test('without a triggers file the status still says so', () => withDir(async (dir) => {
  const h = harness(dir, { pages: () => page() });
  assert.deepEqual(await tick(h.options), { status: 'NO_CONFIG' });
  const written = JSON.parse(readFileSync(h.paths.status, 'utf8'));
  assert.equal(written.configured, false);
  assert.deepEqual(written.triggers, []);
}));

test('a failing start backs off, then asks for a look instead of looping', () => withDir(async (dir) => {
  let nodes = [];
  const h = harness(dir, { pages: () => page(...nodes) });
  writePrivateJson(h.paths.config, { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir)] });
  await tick(h.options);
  nodes = [pr(7, [user('examplereviewer', 'RRE_x', '2026-12-08T10:00:10Z')])];
  h.options.acceptError = Object.assign(new Error('no'), { code: 'CHAT_REQUEST_INVALID' });
  for (const wait of [60_000, 60_000, 5 * 60_000, 10 * 60_000, 60_000]) {
    h.advance(wait);
    await tick(h.options);
  }
  assert.equal(h.calls.accept.length, 3);
  assert.equal(status({ paths: h.paths }).triggers[0].runs[0].phase, 'accepting', 'the last attempt gets its full wait');
  h.advance(20 * 60_000);
  await tick(h.options);
  assert.equal(h.calls.accept.length, 3);
  const run = status({ paths: h.paths }).triggers[0].runs[0];
  assert.equal(run.phase, 'attention');
  assert.equal(run.error, 'CHAT_REQUEST_INVALID');
}));

test('a chat whose worker died is flagged once instead of waiting forever', () => withDir(async (dir) => {
  let nodes = [];
  const receipts = {};
  const settled = {};
  const h = harness(dir, { pages: () => page(...nodes), receipts, settled });
  writePrivateJson(h.paths.config, { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir)] });
  await tick(h.options);
  nodes = [pr(3, [user('examplereviewer', 'RRE_w', '2026-12-08T10:00:20Z')])];
  h.advance(60_000);
  await tick(h.options);
  const key = h.calls.accept[0].key;
  receipts[key] = { state: 'delivering' };
  h.advance(60_000);
  await tick(h.options);
  assert.equal(status({ paths: h.paths }).triggers[0].runs[0].phase, 'pending', 'a live worker keeps its run');
  settled[key] = { state: 'uncertain', errorCode: 'CHAT_WORKER_LOST' };
  h.advance(60_000);
  await tick(h.options);
  h.advance(60_000);
  await tick(h.options);
  const run = status({ paths: h.paths }).triggers[0].runs[0];
  assert.equal(run.phase, 'attention');
  assert.equal(run.error, 'CHAT_WORKER_LOST');
  assert.equal(h.calls.alerts.filter((message) => /CHAT_WORKER_LOST/.test(message)).length, 1);
  assert.equal(h.calls.accept.length, 1, 'an unknown outcome is never replayed');
}));

test('old requests, a new GitHub account and a long outage never start runs; the outage is reported once', () => withDir(async (dir) => {
  let login = 'examplereviewer';
  let fail = false;
  let nodes = [];
  const h = harness(dir, { pages: () => {
    if (fail) throw Object.assign(new Error('x'), { code: 'GITHUB_SEARCH_FAILED' });
    return page(...nodes).map((item) => ({ ...item, viewer: { login } }));
  } });
  writePrivateJson(h.paths.config, { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir)] });
  await tick(h.options);
  // A request from before listening began, first visible now (it left draft).
  nodes = [pr(4, [user('examplereviewer', 'RRE_old', '2026-12-07T09:00:00Z')])];
  h.advance(60_000);
  await tick(h.options);
  assert.equal(h.calls.accept.length, 0);

  fail = true;
  for (let minute = 0; minute < 20; minute += 1) { h.advance(60_000); await tick(h.options); }
  fail = false;
  h.advance(60_000);
  await tick(h.options);
  assert.deepEqual(h.calls.alerts, [
    'review-claude: GITHUB_SEARCH_FAILED. New requests wait until this clears.',
    'review-claude recovered.',
  ]);

  login = 'someone-else';
  nodes = [...nodes, pr(5, [user('someone-else', 'RRE_other', '2026-12-08T11:00:00Z')])];
  h.advance(60_000);
  await tick(h.options);
  assert.equal(h.calls.accept.length, 0, 'another account starts from now');
}));

test('a source failure changes nothing, and a changed filter starts again from now', () => withDir(async (dir) => {
  let fail = false;
  let nodes = [pr(1, [team('platform-team', 'RRE_1', '2026-12-01T00:00:00Z')])];
  const h = harness(dir, { pages: () => { if (fail) throw Object.assign(new Error('x'), { code: 'GITHUB_SEARCH_FAILED' }); return page(...nodes); } });
  writePrivateJson(h.paths.config, { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir)] });
  await tick(h.options);
  fail = true;
  h.advance(60_000);
  assert.equal((await tick(h.options)).errors, 1);
  assert.equal(status({ paths: h.paths }).triggers[0].lastError.code, 'GITHUB_SEARCH_FAILED');
  fail = false;
  nodes = [...nodes, pr(2, [team('docs-team', 'RRE_2', '2026-12-08T10:01:00Z')])];
  const widened = trigger(dir, { match: { kind: 'review_requested', orgs: ['ExampleOrg'], teams: ['ExampleOrg/platform-team', 'ExampleOrg/docs-team'] } });
  assert.notEqual(matchFingerprint(widened), matchFingerprint(trigger(dir)));
  writePrivateJson(h.paths.config, { schema: TRIGGERS_SCHEMA, triggers: [widened] });
  h.advance(60_000);
  await tick(h.options);
  assert.equal(h.calls.accept.length, 0, 'what the old filter skipped becomes the new baseline');
  const preview = await dryRun({ paths: h.paths, sources: h.options.sources });
  assert.deepEqual(preview.triggers[0].matches.map((match) => match.wouldStart), [false, false]);
}));

test('the shared chat launcher takes Claude only for fresh project-agent tasks', () => withDir(async (dir) => {
  const request = chatRequest(trigger(dir), { eventId: 'github-review:ExampleOrg/workspace#9:RRE_9',
    repo: 'ExampleOrg/workspace', number: 9, url: 'https://github.com/ExampleOrg/workspace/pull/9', requested: 'me by name' });
  const stateDir = path.join(dir, 'chats');
  assert.equal(acceptChat(request, { stateDir, spawnImpl: () => ({ on() {}, unref() {} }) }).state, 'pending');
  assert.throws(() => acceptChat({ ...request, profile: 'read-only-apps', model: undefined, reasoningEffort: undefined, timeoutMs: undefined,
    key: chatKey('other', request.workflow), eventId: 'other' }, { stateDir }), { code: 'CHAT_POLICY_UNSUPPORTED' });
  assert.throws(() => acceptChat({ ...request, reasoningEffort: 'ultra', key: chatKey('u', request.workflow), eventId: 'u' }, { stateDir }),
    { code: 'CHAT_POLICY_UNSUPPORTED' });
  const order = [];
  const delivered = await deliverChat(request, { stateDir, agent: { async startThread(options) {
    options.onInvoking(); options.onCreated('00000000-0000-4000-8000-000000000030'); options.onTurnInvoking();
    options.onTurnStarted('00000000-0000-4000-8000-000000000030');
    order.push(options.model, options.reasoningEffort, options.timeoutMs);
    return { threadId: '00000000-0000-4000-8000-000000000030', reply: 'Not mine: shared lockfile only.' };
  } } });
  assert.equal(delivered.state, 'done');
  assert.deepEqual(order, ['claude-opus-5-5', 'high', 120 * 60_000]);
  assert.equal(request.schema, CHAT_RECEIPT_SCHEMA);
}));

function fakeClaude(lines, code = 0, { holdOpen = false } = {}) {
  const seen = { args: null, input: '' };
  const spawnImpl = (binary, args) => {
    seen.args = args;
    const child = new EventEmitter();
    // No real process group, so the group signals in the agent touch nothing.
    child.pid = undefined;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.on('data', (chunk) => { seen.input += chunk; });
    setImmediate(() => {
      child.stdout.write(lines.map((line) => JSON.stringify(line)).join('\n'));
      child.emit('exit', code);
      // A process Claude left behind can keep the output open, so close never comes.
      if (holdOpen) return;
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', code));
    });
    return child;
  };
  return { seen, spawnImpl };
}

test('the Claude agent saves the session before running and returns the final result', async () => {
  const id = '00000000-0000-4000-8000-000000000031';
  const { seen, spawnImpl } = fakeClaude([{ type: 'system', subtype: 'init', session_id: id },
    { type: 'result', subtype: 'success', is_error: false, result: 'Review drafted.', session_id: id, total_cost_usd: 2.5 }]);
  const events = [];
  const agent = createClaudeAgent({ spawnImpl, uuid: () => id, executable: '/opt/homebrew/bin/claude' });
  const result = await agent.startThread({ cwd: '/private/tmp', name: 'Review x', text: 'Review it.', model: 'claude-opus-5-5',
    reasoningEffort: 'high', onInvoking: () => events.push('invoking'), onCreated: (sessionId) => events.push(`created:${sessionId}`),
    onTurnInvoking: () => events.push('turn'), onTurnStarted: () => events.push('started') });
  assert.deepEqual(events, ['invoking', `created:${id}`, 'turn', 'started']);
  assert.equal(result.reply, 'Review drafted.');
  assert.equal(result.threadId, id);
  assert.equal(seen.input, 'Review it.');
  assert.deepEqual(seen.args.slice(seen.args.indexOf('--session-id'), seen.args.indexOf('--session-id') + 2), ['--session-id', id]);
  assert.ok(seen.args.includes('--permission-mode') && seen.args.includes('auto'));
  assert.deepEqual(seen.args.slice(seen.args.indexOf('--permission-prompts'), seen.args.indexOf('--permission-prompts') + 2),
    ['--permission-prompts', 'none'], 'an unattended run never waits on a prompt');

  const heldOpen = fakeClaude([{ type: 'result', subtype: 'success', is_error: false, result: 'Done anyway.', session_id: id }],
    0, { holdOpen: true });
  const held = await createClaudeAgent({ spawnImpl: heldOpen.spawnImpl, uuid: () => id, executable: '/x/claude', exitGraceMs: 20 })
    .startThread({ cwd: '/private/tmp', name: 'n', text: 't' });
  assert.equal(held.reply, 'Done anyway.', 'Claude exiting ends the run even if its output stays open');

  const failed = fakeClaude([{ type: 'result', subtype: 'error_max_turns', is_error: true }], 1);
  await assert.rejects(createClaudeAgent({ spawnImpl: failed.spawnImpl, executable: '/x/claude' })
    .startThread({ cwd: '/private/tmp', name: 'n', text: 't' }), { code: 'CLAUDE_TURN_FAILED' });
  let invoked = false;
  await assert.rejects(createClaudeAgent({ spawnImpl, executable: '/x/claude' }).startThread({ cwd: '/private/tmp',
    name: 'n', text: 't', reasoningEffort: 'ultra', onInvoking: () => { invoked = true; } }), { code: 'CLAUDE_EFFORT_UNSUPPORTED' });
  assert.equal(invoked, false);
  assert.equal(parseClaudeStream(['not json', JSON.stringify({ type: 'result', result: 'a' })]).result, 'a');
});

test('the desktop handoff gives focus back to the app that was in front', () => {
  const calls = [];
  const fronts = ['com.openai.codex', 'com.openai.codex', 'com.anthropic.claudefordesktop'];
  const result = handOffToDesktop('00000000-0000-4000-8000-000000000031', '/private/tmp', {
    claude: '/opt/homebrew/bin/claude', wait: () => {}, front: () => fronts.shift() ?? 'com.anthropic.claudefordesktop',
    spawnImpl: (command, args) => { calls.push([command, ...args]); return { status: 0 }; },
  });
  assert.deepEqual(result, { ok: true, refocused: true });
  assert.deepEqual(calls[0], ['script', '-q', '/dev/null', '/opt/homebrew/bin/claude', '--desktop', '--resume', '00000000-0000-4000-8000-000000000031']);
  assert.deepEqual(calls[1], ['open', '-b', 'com.openai.codex']);

  const sent = [];
  notify('Title', 'ExampleOrg/workspace#1" & do shell script "x', { spawnImpl: (command, args) => sent.push([command, ...args]) });
  assert.equal(sent[0].at(-1), 'ExampleOrg/workspace#1" & do shell script "x', 'text travels as an argument, never as script');
});

test('fire starts one matching pull request through the normal path, once', () => withDir(async (dir) => {
  const nodes = [pr(1, [team('platform-team', 'RRE_1', '2026-12-01T00:00:00Z')])];
  const h = harness(dir, { pages: () => page(...nodes) });
  writePrivateJson(h.paths.config, { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir)] });
  await tick(h.options);
  const { paths, now, accept, inspect, handoff, alert, sources } = h.options;
  const url = 'https://github.com/ExampleOrg/workspace/pull/1';
  assert.equal((await fire({ paths, now, accept, inspect, handoff, alert, sources, triggerId: 'review-claude', url })).started, 1);
  await fire({ paths, now, accept, inspect, handoff, alert, sources, triggerId: 'review-claude', url });
  assert.equal(h.calls.accept.length, 1);
  await assert.rejects(fire({ ...h.options, triggerId: 'review-claude', url: 'https://github.com/ExampleOrg/workspace/pull/2' }),
    { code: 'TRIGGER_NO_MATCH' });
}));

test('the public example triggers file is valid apart from its placeholder folder', () => withDir((dir) => {
  const example = JSON.parse(readFileSync(new URL('../triggers/triggers.example.json', import.meta.url), 'utf8'));
  example.triggers.forEach((item) => { item.run.cwd = dir; });
  assert.equal(validateTriggers(example), example);
}));

for (const change of ['withdrawn', 'viewer', 'prompt', 'outage', 'removed', 'crash', 'full']) {
  test(`trigger recovery after ${change}`, () => withDir(async (dir) => {
    let pages = page();
    const receipts = {};
    const h = harness(dir, { pages: () => pages, receipts });
    const config = { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir)] };
    writePrivateJson(h.paths.config, config);
    await tick(h.options);
    pages = page(pr(7, [team('platform-team', 'RRE_a', '2026-12-08T10:00:30Z')]));
    h.advance(60_000);
    await tick(h.options);
    const key = h.calls.accept[0].key;
    if (change === 'withdrawn') pages = page();
    if (change === 'viewer') pages[0].viewer.login = 'another';
    if (change === 'prompt') config.triggers[0].run.prompt = 'Changed {url}';
    if (change === 'full') pages = page(pr(8, [user('examplereviewer', 'x'.repeat(4300000), '2026-12-01T00:00:00Z')]));
    if (change === 'crash') {
      const state = JSON.parse(readFileSync(h.paths.state));
      const run = Object.values(state.triggers['review-claude'].runs)[0];
      run.phase = 'accepting';
      delete run.attempts;
      writePrivateJson(h.paths.state, state);
    }
    if (change === 'removed' || change === 'crash') config.triggers = [];
    if (change === 'outage') h.options.sources.github = async () => { throw new Error(); };
    const finished = ['outage', 'removed', 'crash', 'full'].includes(change);
    if (finished) receipts[key] = { state: 'done', threadId: 'finished' };
    writePrivateJson(h.paths.config, config);
    h.advance(360_000);
    if (change === 'full') {
      await assert.rejects(tick(h.options), { code: 'TRIGGERS_STATE_FULL' });
      assert.equal(JSON.parse(readFileSync(h.paths.status)).triggers[0].runs[0].phase, 'done');
    } else await tick(h.options);
    assert.equal(h.calls.accept.length, 1);
    assert.deepEqual(h.calls.handoffs, finished ? ['finished'] : []);
  }));
}

test('a pause and resume between checks establishes a new baseline', () => withDir(async dir => {
  let pages = page();
  const h = harness(dir, { pages: () => pages });
  const install = enabled => setTriggers(h.paths, { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir, { enabled })] });
  install(true);
  await tick(h.options);
  install(false);
  pages = page(pr(7, [user('examplereviewer', 'RRE_x', '2026-12-08T10:00:10Z')]));
  install(true);
  h.advance(60_000);
  await tick(h.options);
  assert.equal(h.calls.accept.length, 0);
}));

test('an oversized poll preserves the last readable trigger checkpoint', () => withDir(async dir => {
  let pages = page();
  const h = harness(dir, { pages: () => pages });
  writePrivateJson(h.paths.config, { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir)] });
  await tick(h.options);
  const previous = readFileSync(h.paths.state);
  pages = page(...Array.from({ length: 1000 }, (_, i) =>
    pr(i + 1, [user('examplereviewer', 'x'.repeat(4300) + i, '2026-12-01T00:00:00Z')])));
  await assert.rejects(tick(h.options), { code: 'TRIGGERS_STATE_FULL' });
  assert.deepEqual(readFileSync(h.paths.state), previous);
}));

test('incomplete reviewer lists and missing request history block a partial poll', () => {
  const match = trigger('/').match;
  const item = pr(1, [user('examplereviewer', 'a', '2026-12-01T00:00:00Z')]);
  item.reviewRequests.pageInfo = { hasNextPage: true };
  assert.throws(() => reviewRequestEvents(page(item), match), { code: 'GITHUB_SEARCH_TRUNCATED' });
  item.reviewRequests.pageInfo.hasNextPage = false;
  item.timelineItems = { nodes: [], pageInfo: { hasPreviousPage: true } };
  assert.throws(() => reviewRequestEvents(page(item), match), { code: 'GITHUB_SEARCH_TRUNCATED' });
});

test('settlement near capacity is durable before opening the desktop', () => withDir(async dir => {
  let pages = page();
  const receipts = {};
  const h = harness(dir, { pages: () => pages, receipts });
  setTriggers(h.paths, { schema: TRIGGERS_SCHEMA, triggers: [trigger(dir)] });
  await tick(h.options);
  pages = page(pr(7, [user('examplereviewer', 'RRE_x', '2026-12-08T10:00:10Z')]));
  h.advance(60_000);
  await tick(h.options);
  const state = JSON.parse(readFileSync(h.paths.state));
  const entry = state.triggers['review-claude'];
  entry.seen.placeholder = { lastSeenAt: entry.lastCheckedAt };
  const room = 4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(state, null, 2)) - 2;
  entry.seen['placeholder' + 'x'.repeat(room)] = entry.seen.placeholder;
  delete entry.seen.placeholder;
  writePrivateJson(h.paths.state, state);
  receipts[h.calls.accept[0].key] = { state: 'done', threadId: 'ready' };
  h.options.handoff = () => {
    assert.equal(status({ paths: h.paths }).triggers[0].runs[0].phase, 'done');
    return { ok: true };
  };
  assert.equal((await tick(h.options)).finished, 1);
  assert.equal((await tick(h.options)).finished, 0);
}));
