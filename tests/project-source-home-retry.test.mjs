import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createCodexAgent } from '../agents/app-server.mjs';

function fixture(t) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'project-home-retry-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'source');
  const info = path.join(`${cwd}.git`, 'info');
  mkdirSync(cwd);
  mkdirSync(info, { recursive: true });
  writeFileSync(path.join(cwd, '.git'), `gitdir: ${cwd}.git\n`);
  const home = path.join(cwd, '.automation-home');
  return { root, cwd, home, tmp: path.join(home, 'tmp'), exclude: path.join(info, 'exclude') };
}

function fakeClient({ failFirstStart = false } = {}) {
  let starts = 0;
  const calls = [];
  return { calls, async initialize() {}, close() {},
    async request(method) {
      calls.push(method);
      if (method === 'config/read') return { config: {} };
      if (method === 'app/list') return { data: [{ id: 'drive', name: 'Google Drive', isEnabled: true, isAccessible: true }], nextCursor: null };
      if (method === 'app/read') return { data: [{ id: 'drive', name: 'Google Drive',
        toolSummaries: [{ name: 'read', isEnabled: true, isReadOnly: true }] }] };
      if (method === 'thread/start') {
        if (++starts === 1 && failFirstStart) throw Object.assign(new Error('Fake server rejected before creating a thread.'), { code: 'CODEX_REQUEST_FAILED' });
        return { thread: { id: 'fixture-thread' } };
      }
      if (method === 'thread/name/set') return {};
      if (method === 'turn/start') return { turn: { id: 'fixture-turn' } };
      throw new Error(`Unexpected fake request ${method}`);
    },
    async waitForTurn() { return { items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Fixture source ready.' }] }; },
  };
}

test('a known-not-created thread start retries with the same private source home and one Git exclusion', async (t) => {
  const f = fixture(t);
  writeFileSync(f.exclude, 'existing-pattern');
  const client = fakeClient({ failFirstStart: true });
  const agent = createCodexAgent({ clientFactory: () => client });
  let created = 0;
  const request = { cwd: f.cwd, name: 'Fixture source', text: 'Fixture data', projectSourceWorktree: true, onCreated: () => created++ };
  await assert.rejects(agent.startThread(request), { code: 'CODEX_REQUEST_FAILED' });
  assert.equal(created, 0);
  assert.equal(statSync(f.home).mode & 0o777, 0o700);
  assert.equal(statSync(f.tmp).mode & 0o777, 0o700);
  writeFileSync(path.join(f.home, 'preserved'), 'home evidence');
  writeFileSync(path.join(f.tmp, 'preserved'), 'temp evidence');
  const result = await agent.startThread(request);
  assert.equal(result.reply, 'Fixture source ready.');
  assert.equal(created, 1);
  assert.equal(client.calls.filter((method) => method === 'thread/start').length, 2);
  assert.equal(readFileSync(path.join(f.home, 'preserved'), 'utf8'), 'home evidence');
  assert.equal(readFileSync(path.join(f.tmp, 'preserved'), 'utf8'), 'temp evidence');
  assert.equal(readFileSync(f.exclude, 'utf8'), 'existing-pattern\n/.automation-home/\n');
});

test('a private partially-created home can finish initialization without deleting evidence', async (t) => {
  const f = fixture(t);
  mkdirSync(f.home, { mode: 0o700 });
  writeFileSync(path.join(f.home, 'preserved'), 'partial evidence');
  const result = await createCodexAgent({ clientFactory: () => fakeClient() }).startThread({ cwd: f.cwd, projectSourceWorktree: true });
  assert.equal(result.threadId, 'fixture-thread');
  assert.equal(statSync(f.tmp).mode & 0o777, 0o700);
  assert.equal(readFileSync(path.join(f.home, 'preserved'), 'utf8'), 'partial evidence');
});

test('source-home retries reject linked, non-directory and non-private home or temp paths before starting a thread', async (t) => {
  for (const shape of ['home-link', 'tmp-link', 'home-file', 'tmp-file', 'home-public', 'tmp-public']) {
    const f = fixture(t);
    const target = shape.startsWith('home') ? f.home : f.tmp;
    if (shape.startsWith('tmp')) mkdirSync(f.home, { mode: 0o700 });
    const elsewhere = path.join(f.root, 'untouched');
    mkdirSync(elsewhere, { mode: 0o700 });
    writeFileSync(path.join(elsewhere, 'preserved'), 'untouched');
    if (shape.endsWith('link')) symlinkSync(elsewhere, target);
    else if (shape.endsWith('file')) writeFileSync(target, 'untouched');
    else { mkdirSync(target, { mode: 0o700 }); chmodSync(target, 0o755); }
    const client = fakeClient();
    await assert.rejects(createCodexAgent({ clientFactory: () => client }).startThread({ cwd: f.cwd, projectSourceWorktree: true }),
      { code: 'CHAT_POLICY_UNSUPPORTED' }, shape);
    assert.equal(client.calls.includes('thread/start'), false, shape);
    assert.equal(readFileSync(path.join(elsewhere, 'preserved'), 'utf8'), 'untouched', shape);
  }
});
