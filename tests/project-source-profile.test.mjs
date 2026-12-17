import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createCodexAgent, verifyProjectSourceDirectory } from '../agents/app-server.mjs';

// A fresh module captures the test HOME; production still has one fixed state root.
const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'project-source-profile-')));
const previousHome = process.env.HOME;
process.env.HOME = home;
const { CHAT_RECEIPT_SCHEMA, DEFAULT_CHAT_STATE_DIR, chatKey, deliverChat } = await import('../agents/chat.mjs?project-source-profile');
if (previousHome === undefined) delete process.env.HOME;
else process.env.HOME = previousHome;
test.after(() => rmSync(home, { recursive: true, force: true }));

let sequence = 0;
function sourceRequest() {
  const eventId = `sheets:client:revision-${++sequence}`;
  const workflow = 'client-page-update';
  const key = chatKey(eventId, workflow);
  const cwd = path.join(DEFAULT_CHAT_STATE_DIR, 'workspaces', key, 'source');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(path.join(`${cwd}.git`, 'info'), { recursive: true });
  writeFileSync(path.join(cwd, '.git'), `gitdir: ${cwd}.git\n`);
  return { schema: CHAT_RECEIPT_SCHEMA, eventId, workflow, key, cwd,
    profile: 'project-source-worktree', name: 'Update client page', text: 'Source data: checked client revision.' };
}

test('project source delivery uses the normal receipt and starts only once', async () => {
  const request = sourceRequest();
  let starts = 0;
  const agent = { async startThread(input) {
    starts += 1;
    assert.equal(input.projectSourceWorktree, true);
    assert.equal(input.readOnlyTask, false);
    assert.equal(input.fixWriter, false);
    assert.equal(input.cwd, request.cwd);
    input.onInvoking?.();
    input.onCreated('00000000-0000-7000-8000-000000000000');
    return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'Source ready for project verification.' };
  } };
  const result = await deliverChat(request, { agent });
  assert.equal(result.state, 'done');
  assert.equal(result.delivery, 'started');
  assert.deepEqual(await deliverChat(request, { agent }), result);
  assert.equal(starts, 1);
});

test('project source delivery rejects another workflow, path, key, or continuation before invoking the agent', async () => {
  const request = sourceRequest();
  const badWorkflow = 'other-project-work';
  const cases = [
    { ...request, cwd: home },
    { ...request, cwd: `${request.cwd}/..` },
    { ...request, key: chatKey('sheets:another-event', request.workflow) },
    { ...request, eventId: 'sheets:another-event', key: chatKey('sheets:another-event', request.workflow) },
    { ...request, workflow: badWorkflow, key: chatKey(request.eventId, badWorkflow) },
    { ...request, threadId: '00000000-0000-7000-8000-000000000000' },
  ];
  for (const input of cases) {
    await assert.rejects(deliverChat(input, { agent: {} }),
      { code: input.key !== chatKey(input.eventId, input.workflow) ? 'CHAT_REQUEST_INVALID' : 'CHAT_POLICY_UNSUPPORTED' });
  }
});

test('project source delivery rejects linked paths, embedded Git data, and invalid sidecar pointers', async () => {
  for (const shape of ['source-link', 'parent-link', 'git-link', 'wrong-pointer', 'no-newline', 'no-git',
    'embedded-git', 'shared-git', 'sidecar-link', 'missing-sidecar']) {
    const request = sourceRequest();
    const pointer = path.join(request.cwd, '.git');
    const sidecar = `${request.cwd}.git`;
    if (shape === 'source-link') {
      rmSync(request.cwd, { recursive: true });
      symlinkSync(home, request.cwd);
    } else if (shape === 'parent-link') {
      const parent = path.dirname(request.cwd);
      rmSync(parent, { recursive: true });
      const elsewhere = path.join(home, `elsewhere-${sequence}`);
      mkdirSync(path.join(elsewhere, 'source'), { recursive: true });
      symlinkSync(elsewhere, parent);
    } else if (shape === 'shared-git') {
      writeFileSync(path.join(sidecar, 'commondir'), '/another/repository');
    } else if (['sidecar-link', 'missing-sidecar'].includes(shape)) {
      rmSync(sidecar, { recursive: true });
      if (shape === 'sidecar-link') symlinkSync(home, sidecar);
    } else {
      rmSync(pointer);
      if (shape === 'git-link') symlinkSync(path.join(sidecar, 'config'), pointer);
      if (shape === 'wrong-pointer') writeFileSync(pointer, 'gitdir: /another/repository\n');
      if (shape === 'no-newline') writeFileSync(pointer, `gitdir: ${sidecar}`);
      if (shape === 'embedded-git') mkdirSync(pointer);
    }
    await assert.rejects(deliverChat(request, { agent: {} }), { code: 'CHAT_POLICY_UNSUPPORTED' }, shape);
  }
});

function fakeClient({ withDrive = true, onWait } = {}) {
  const calls = [];
  const waits = [];
  const apps = [
    { id: 'drive', name: 'Google Drive' },
    { id: 'github', name: 'GitHub' },
    { id: 'mail', name: 'Gmail' },
    { id: 'calendar', name: 'Google Calendar' },
    { id: 'sites', name: 'Sites' },
  ].filter((app) => withDrive || app.id !== 'drive');
  return { calls, waits, async initialize() {}, close() {},
    async request(method, params) {
      calls.push([method, params]);
      if (method === 'config/read') return { config: { mcp_servers: { unrelated: {} }, plugins: { unrelated: {} } } };
      if (method === 'app/list') return { data: apps.map((app) => ({ ...app, isEnabled: true, isAccessible: true })), nextCursor: null };
      if (method === 'app/read') return { data: apps.map((app) => ({ ...app,
        toolSummaries: [
          { name: 'read', isEnabled: true, isReadOnly: true },
          { name: 'publish', isEnabled: true, isReadOnly: false },
          { name: 'unknown', isEnabled: true },
          { name: 'disabled', isEnabled: false, isReadOnly: true },
        ] })) };
      if (method === 'thread/start') return { thread: { id: 'project-thread' } };
      if (method === 'thread/name/set') return {};
      if (method === 'turn/start') return { turn: { id: 'project-turn' } };
      throw new Error(`Unexpected request ${method}`);
    },
    async waitForTurn(id, timeout) {
      waits.push([id, timeout]);
      onWait?.();
      return { items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Source updated.' }] };
    },
  };
}

test('project source thread and turn retain source-only writes, read-only apps, isolated home, and bounded deadline', async () => {
  const request = sourceRequest();
  writeFileSync(path.join(`${request.cwd}.git`, 'info', 'exclude'), 'existing-pattern');
  const client = fakeClient();
  const result = await createCodexAgent({ clientFactory: () => client }).startThread({
    cwd: request.cwd, name: request.name, text: request.text, projectSourceWorktree: true,
  });
  assert.equal(result.reply, 'Source updated.');
  const thread = client.calls.find(([method]) => method === 'thread/start')[1];
  const turn = client.calls.find(([method]) => method === 'turn/start')[1];
  assert.equal(thread.sandbox, 'workspace-write');
  assert.equal(thread.approvalPolicy, 'never');
  assert.deepEqual(turn.sandboxPolicy, { type: 'workspaceWrite', writableRoots: [request.cwd],
    networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true });
  assert.equal(turn.approvalPolicy, 'never');
  assert.equal(turn.sandboxPolicy.writableRoots.includes(`${request.cwd}.git`), false);
  for (const [name, value] of Object.entries({ writable_roots: [request.cwd], network_access: true,
    exclude_tmpdir_env_var: true, exclude_slash_tmp: true })) {
    assert.deepEqual(thread.config[`sandbox_workspace_write.${name}`], value);
  }
  const config = thread.config;
  assert.equal(config.web_search, 'live');
  assert.equal(config['features.apps'], true);
  assert.equal(config['apps.mail.enabled'], false);
  assert.equal(config['apps.calendar.enabled'], false);
  for (const id of ['drive', 'github', 'sites']) {
    assert.equal(config[`apps.${id}.tools.read.approval_mode`], 'auto');
    for (const name of ['publish', 'unknown', 'disabled']) {
      assert.equal(config[`apps.${id}.tools.${name}.approval_mode`], 'approve');
    }
  }
  assert.equal(config['mcp_servers.unrelated.enabled'], false);
  assert.equal(config['plugins.unrelated.enabled'], false);
  for (const feature of ['plugins', 'browser_use', 'browser_use_external', 'computer_use', 'hooks', 'in_app_browser', 'js_repl', 'memories']) {
    assert.equal(config[`features.${feature}`], false);
  }
  assert.deepEqual(config.notify, []);
  assert.equal(config['shell_environment_policy.inherit'], 'none');
  assert.deepEqual(config['shell_environment_policy.set'], {
    HOME: path.join(request.cwd, '.automation-home'), TMPDIR: path.join(request.cwd, '.automation-home', 'tmp'),
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  });
  assert.equal(statSync(path.join(request.cwd, '.automation-home')).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(request.cwd, '.automation-home', 'tmp')).mode & 0o777, 0o700);
  assert.equal(readFileSync(path.join(`${request.cwd}.git`, 'info', 'exclude'), 'utf8'), 'existing-pattern\n/.automation-home/\n');
  assert.deepEqual(client.waits, [['project-turn', 45 * 60_000]]);
});

test('project source API rejects continuation and conflicting capabilities', async () => {
  const agent = createCodexAgent({ clientFactory: () => fakeClient() });
  await assert.rejects(agent.sendToThread({ threadId: 'existing', projectSourceWorktree: true }),
    { code: 'CHAT_POLICY_UNSUPPORTED' });
  const request = sourceRequest();
  await assert.rejects(agent.startThread({ cwd: request.cwd, projectSourceWorktree: true, fixWriter: true }),
    { code: 'CHAT_POLICY_UNSUPPORTED' });
});

test('project source initialization refuses reused homes and linked Git exclusion files', async () => {
  for (const shape of ['existing-home', 'linked-info', 'linked-exclude']) {
    const request = sourceRequest();
    const info = path.join(`${request.cwd}.git`, 'info');
    if (shape === 'existing-home') mkdirSync(path.join(request.cwd, '.automation-home'));
    if (shape === 'linked-info') {
      rmSync(info, { recursive: true });
      symlinkSync(home, info);
    }
    if (shape === 'linked-exclude') {
      const target = path.join(home, `exclude-${sequence}`);
      writeFileSync(target, 'untouched');
      symlinkSync(target, path.join(info, 'exclude'));
    }
    const client = fakeClient();
    await assert.rejects(createCodexAgent({ clientFactory: () => client }).startThread({
      cwd: request.cwd, projectSourceWorktree: true,
    }), { code: 'CHAT_POLICY_UNSUPPORTED' });
    assert.equal(client.calls.some(([method]) => method === 'thread/start'), false);
  }
});

test('project source tasks fail before thread creation when Google Drive reads are unavailable', async () => {
  const request = sourceRequest();
  const client = fakeClient({ withDrive: false });
  await assert.rejects(createCodexAgent({ clientFactory: () => client }).startThread({
    cwd: request.cwd, projectSourceWorktree: true,
  }), { code: 'CODEX_READ_ONLY_POLICY_FAILED' });
  assert.equal(client.calls.some(([method]) => method === 'thread/start'), false);
});

test('project source completion rejects a pointer the agent rewrote before host publication', async () => {
  const request = sourceRequest();
  const client = fakeClient({ onWait: () => {
    writeFileSync(path.join(request.cwd, '.git'), 'gitdir: /another/repository\n');
  } });
  await assert.rejects(createCodexAgent({ clientFactory: () => client }).startThread({
    cwd: request.cwd, name: request.name, text: request.text, projectSourceWorktree: true,
  }), { code: 'CHAT_POLICY_UNSUPPORTED' });
  assert.throws(() => verifyProjectSourceDirectory(request.cwd), { code: 'CHAT_POLICY_UNSUPPORTED' });
});

test('client writer and checker accept explicit models while unrelated profiles and malformed names fail closed', async () => {
  for (const profile of ['project-source-worktree', 'read-only-apps']) {
    const base = sourceRequest();
    const workflow = profile === 'project-source-worktree' ? 'client-page-update' : 'client-page-check';
    const request = { ...base, profile, workflow, key: chatKey(base.eventId, workflow), model: 'gpt-6-sol' };
    await deliverChat(request, { agent: { async startThread(input) {
      assert.equal(input.model, 'gpt-6-sol');
      input.onCreated('00000000-0000-7000-8000-000000000000');
      return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'Checked.' };
    } } });
  }
  const base = sourceRequest();
  await assert.rejects(deliverChat({ ...base, model: 'model with spaces' }, { agent: {} }), { code: 'CHAT_REQUEST_INVALID' });
  await assert.rejects(deliverChat({ ...base, model: null }, { agent: {} }), { code: 'CHAT_REQUEST_INVALID' });
  await assert.rejects(deliverChat({ ...base, model: 'x'.repeat(81) }, { agent: {} }), { code: 'CHAT_REQUEST_INVALID' });
  await assert.rejects(deliverChat({ ...base, profile: 'read-only-apps', model: 'gpt-6-sol' }, { agent: {} }), { code: 'CHAT_POLICY_UNSUPPORTED' });
  const workflow = 'pr-self-review';
  await assert.rejects(deliverChat({ ...base, workflow, key: chatKey(base.eventId, workflow), profile: 'read-only-github', model: 'gpt-6-sol' },
    { agent: {} }), { code: 'CHAT_POLICY_UNSUPPORTED' });
});

test('thread start forwards a supplied model and leaves the installed default alone when omitted', async () => {
  for (const model of [undefined, 'gpt-6-sol']) {
    const request = sourceRequest();
    const client = fakeClient();
    await createCodexAgent({ clientFactory: () => client }).startThread({ cwd: request.cwd,
      name: request.name, text: request.text, projectSourceWorktree: true, ...(model ? { model } : {}) });
    const thread = client.calls.find(([method]) => method === 'thread/start')[1];
    assert.equal(thread.model, model);
    assert.equal(Object.hasOwn(thread, 'model'), model !== undefined);
    const turnOptions = client.calls.find(([method]) => method === 'turn/start')[1];
    assert.equal(turnOptions.model, model);
    assert.equal(Object.hasOwn(turnOptions, 'model'), model !== undefined);
  }
});

test('isolated source screening forwards its explicit model without weakening the locked policy', async () => {
  for (const model of [undefined, 'gpt-6-luna']) {
    const calls = [];
    const client = { async initialize() {}, close() {},
      async request(method, params) {
        calls.push([method, params]);
        if (method === 'config/read') return { config: {} };
        if (method === 'thread/start') return { thread: { id: 'screen-thread' } };
        if (method === 'mcpServerStatus/list') return { data: [], nextCursor: null };
        if (method === 'turn/start') return { turn: { id: 'screen-turn' } };
        throw new Error(`Unexpected ${method}`);
      }, async waitForTurn() { return { items: [{ type: 'agentMessage', phase: 'final_answer', text: '{"verdict":"safe"}' }] }; },
    };
    const answer = await createCodexAgent({ clientFactory: () => client }).decide({ cwd: home, text: 'Screen source data.',
      outputSchema: { type: 'object' }, ...(model ? { model } : {}) });
    assert.equal(answer, '{"verdict":"safe"}');
    const thread = calls.find(([method]) => method === 'thread/start')[1];
    assert.equal(thread.model, model);
    assert.equal(Object.hasOwn(thread, 'model'), model !== undefined);
    assert.equal(thread.sandbox, 'read-only');
    assert.equal(thread.approvalPolicy, 'never');
    const turn = calls.find(([method]) => method === 'turn/start')[1];
    assert.equal(turn.sandboxPolicy.type, 'readOnly');
    assert.notEqual(turn.sandboxPolicy.networkAccess, true);
    assert.equal(turn.model, model);
    assert.equal(Object.hasOwn(turn, 'model'), model !== undefined);
  }
});

test('client checker read-only turns receive the same explicit model as their thread', async () => {
  const client = fakeClient();
  await createCodexAgent({ clientFactory: () => client }).startThread({ cwd: home,
    name: 'Check client page', text: 'Inspect the fixed candidate.', readOnlyTask: true, model: 'gpt-6-astra' });
  const thread = client.calls.find(([method]) => method === 'thread/start')[1];
  const turn = client.calls.find(([method]) => method === 'turn/start')[1];
  assert.equal(thread.model, 'gpt-6-astra');
  assert.equal(turn.model, 'gpt-6-astra');
  assert.equal(turn.sandboxPolicy.type, 'readOnly');
  assert.notEqual(turn.sandboxPolicy.networkAccess, true);
  assert.equal(turn.approvalPolicy, 'never');
});
