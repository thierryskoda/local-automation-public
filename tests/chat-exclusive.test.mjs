import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acceptChat, cancelPendingChat, chatKey, deliverChat, workChat } from '../agents/chat.mjs';
import { acquireAdmissionLock, normalizeExclusive } from '../agents/chat-exclusive.mjs';
import { writePrivateJson } from '../core/private-state.mjs';

const policy = { group: 'test-repository', legacyWorkflows: ['test-feedback', 'test-docs'] };
const fakeSpawn = () => ({ on() {}, unref() {} });

function fixture(t) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'chat-exclusive-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return stateDir;
}

function request(eventId, workflow = 'test-feedback') {
  return { schema: 'local-automation-chat/v1', key: chatKey(eventId, workflow), eventId, workflow,
    profile: 'read-only-apps', cwd: '/private/tmp', name: 'Test coordinated chat', text: 'Inspect the fixture.' };
}

test('one group admits only one pending turn and cancellation releases it', t => {
  const stateDir = fixture(t), first = request('one'), second = request('two', 'test-docs');
  assert.equal(acceptChat(first, { stateDir, exclusive: policy, spawnImpl: fakeSpawn }).state, 'pending');
  assert.throws(() => acceptChat(second, { stateDir, exclusive: policy, spawnImpl: fakeSpawn }),
    { code: 'CHAT_EXCLUSIVE_BUSY' });
  assert.equal(cancelPendingChat(first, { stateDir }).state, 'superseded');
  assert.equal(acceptChat(second, { stateDir, exclusive: policy, spawnImpl: fakeSpawn }).state, 'pending');
});

test('separate groups stay independent and a receipt cannot change its group', t => {
  const stateDir = fixture(t), first = request('one'), second = request('two');
  acceptChat(first, { stateDir, exclusive: policy, spawnImpl: fakeSpawn });
  const other = { ...policy, group: 'another-repository' };
  assert.equal(acceptChat(second, { stateDir, exclusive: other, spawnImpl: fakeSpawn }).state, 'pending');
  assert.throws(() => acceptChat(first, { stateDir, exclusive: other, spawnImpl: fakeSpawn }),
    { code: 'CHAT_EXCLUSIVE_MISMATCH' });
});

test('legacy pending and uncertain deliveries hold the group until resolved', t => {
  const stateDir = fixture(t), legacy = request('old'), next = request('new', 'test-docs');
  acceptChat(legacy, { stateDir, spawnImpl: fakeSpawn });
  assert.throws(() => acceptChat(next, { stateDir, exclusive: policy, spawnImpl: fakeSpawn }),
    { code: 'CHAT_EXCLUSIVE_BUSY' });
  const file = path.join(stateDir, 'receipts', `${legacy.key}.json`);
  writePrivateJson(file, { ...JSON.parse(readFileSync(file)), state: 'uncertain' });
  assert.throws(() => acceptChat(next, { stateDir, exclusive: policy, spawnImpl: fakeSpawn }),
    { code: 'CHAT_EXCLUSIVE_BUSY' });
  writePrivateJson(file, { ...JSON.parse(readFileSync(file)), state: 'done' });
  assert.equal(acceptChat(next, { stateDir, exclusive: policy, spawnImpl: fakeSpawn }).state, 'pending');
});

test('the detached worker keeps the saved policy and releases after its turn', async t => {
  const stateDir = fixture(t), first = request('one'), second = request('two');
  acceptChat(first, { stateDir, exclusive: policy, spawnImpl: fakeSpawn });
  let finish, entered;
  const running = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { finish = resolve; });
  const worker = workChat(first.key, { stateDir, agent: { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000'); entered(); await wait;
    return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'done' };
  } } });
  await running;
  assert.throws(() => acceptChat(second, { stateDir, exclusive: policy, spawnImpl: fakeSpawn }),
    { code: 'CHAT_EXCLUSIVE_BUSY' });
  finish();
  assert.equal((await worker).state, 'done');
  assert.equal(acceptChat(second, { stateDir, exclusive: policy, spawnImpl: fakeSpawn }).state, 'pending');
});

test('a direct delivery cannot bypass an existing group', async t => {
  const stateDir = fixture(t), first = request('one'), second = request('two');
  acceptChat(first, { stateDir, exclusive: policy, spawnImpl: fakeSpawn });
  await assert.rejects(deliverChat(second, { stateDir, exclusive: policy, agent: {} }),
    { code: 'CHAT_EXCLUSIVE_BUSY' });
});

test('two processes cannot both reserve a group', async t => {
  const stateDir = fixture(t);
  const moduleUrl = new URL('../agents/chat.mjs', import.meta.url).href;
  const program = `import {acceptChat,chatKey} from ${JSON.stringify(moduleUrl)};
    const eventId=process.argv[2],workflow='test-feedback';
    const request={schema:'local-automation-chat/v1',key:chatKey(eventId,workflow),eventId,workflow,
      profile:'read-only-apps',cwd:'/private/tmp',name:'Fixture',text:'Fixture.'};
    try { acceptChat(request,{stateDir:process.argv[1],exclusive:${JSON.stringify(policy)},
      spawnImpl:()=>({on(){},unref(){}})}); process.stdout.write('accepted'); }
    catch(e) { process.stdout.write(e.code || 'unexpected'); }`;
  const run = eventId => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program, stateDir, eventId]);
    let out = ''; child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`exit ${code}`)));
  });
  const outcomes = await Promise.all([run('one'), run('two')]);
  assert.deepEqual(outcomes.sort(), ['CHAT_EXCLUSIVE_BUSY', 'accepted']);
});

test('a repository module cannot replace the operating system lock', t => {
  const directory = fixture(t), marker = path.join(directory, 'shadow-loaded');
  writeFileSync(path.join(directory, 'fcntl.py'), `open(${JSON.stringify(marker)}, 'w').write('loaded')\nLOCK_EX=1\nLOCK_NB=2\ndef flock(*args): pass\n`);
  const moduleUrl = new URL('../agents/chat-exclusive.mjs', import.meta.url).href;
  const code = `import {acquireAdmissionLock} from ${JSON.stringify(moduleUrl)};
    const first=acquireAdmissionLock(process.argv[1]), second=acquireAdmissionLock(process.argv[1]);
    process.stdout.write(JSON.stringify([Boolean(first),Boolean(second)])); first?.(); second?.();`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code, path.join(directory, 'lock')], {
    cwd: directory, env: { ...process.env, PYTHONPATH: directory }, encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [true, false]);
  assert.equal(existsSync(marker), false);
});

test('a legacy and a coordinated process cannot reserve the same group together', async t => {
  const stateDir = fixture(t);
  const moduleUrl = new URL('../agents/chat.mjs', import.meta.url).href;
  const program = `import {acceptChat,chatKey} from ${JSON.stringify(moduleUrl)};
    const eventId=process.argv[2],workflow='test-feedback';
    const req={schema:'local-automation-chat/v1',key:chatKey(eventId,workflow),eventId,workflow,
      profile:'read-only-apps',cwd:'/private/tmp',name:'Fixture',text:'Fixture.'};
    try { acceptChat(req,{stateDir:process.argv[1],exclusive:process.argv[3]==='grouped'?${JSON.stringify(policy)}:null,
      spawnImpl:()=>({on(){},unref(){}})}); process.stdout.write('accepted'); }
    catch(e) { process.stdout.write(e.code || 'unexpected'); }`;
  const run = (eventId, kind) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program, stateDir, eventId, kind]);
    let out = ''; child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`exit ${code}`)));
  });
  const outcomes = await Promise.all([run('legacy', 'legacy'), run('coordinated', 'grouped')]);
  assert.deepEqual(outcomes.sort(), ['CHAT_EXCLUSIVE_BUSY', 'accepted']);
});

test('cancellation shares the delivery admission lock and cannot cancel a started turn', async t => {
  const stateDir = fixture(t), first = request('one');
  acceptChat(first, { stateDir, exclusive: policy, spawnImpl: fakeSpawn });
  const release = acquireAdmissionLock(path.join(stateDir, 'exclusive-locks', 'admission.flock'));
  assert.ok(release);
  try { assert.throws(() => cancelPendingChat(first, { stateDir }), { code: 'CHAT_EXCLUSIVE_BUSY' }); }
  finally { release(); }
  let finish, entered;
  const running = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { finish = resolve; });
  const worker = workChat(first.key, { stateDir, agent: { async startThread(input) {
    input.onCreated('00000000-0000-7000-8000-000000000000'); entered(); await wait;
    return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'done' };
  } } });
  await running;
  assert.throws(() => cancelPendingChat(first, { stateDir }), { code: 'CHAT_DELIVERY_BUSY' });
  finish();
  assert.equal((await worker).state, 'done');
  assert.equal(cancelPendingChat(first, { stateDir }).state, 'done');
});

test('unrelated uncoordinated chats can proceed past a malformed receipt', t => {
  const stateDir = fixture(t), bad = request('bad'), unrelated = request('unrelated', 'unrelated-job');
  acceptChat(bad, { stateDir, spawnImpl: fakeSpawn });
  const file = path.join(stateDir, 'receipts', `${bad.key}.json`);
  writePrivateJson(file, { ...JSON.parse(readFileSync(file)), exclusive: 'invalid' });
  assert.equal(acceptChat(unrelated, { stateDir, spawnImpl: fakeSpawn }).state, 'pending');
  assert.throws(() => acceptChat(request('grouped'), { stateDir, exclusive: policy, spawnImpl: fakeSpawn }),
    { code: 'CHAT_EXCLUSIVE_STATE_INVALID' });
});

test('coordination requires a well-formed policy and a fresh task', t => {
  assert.throws(() => normalizeExclusive({ group: 123, legacyWorkflows: [] }), { code: 'CHAT_EXCLUSIVE_INVALID' });
  assert.throws(() => normalizeExclusive({ group: 'test-group', legacyWorkflows: Array(1) }), { code: 'CHAT_EXCLUSIVE_INVALID' });
  const stateDir = fixture(t), continuation = { ...request('one', 'slack-watch'),
    threadId: '00000000-0000-7000-8000-000000000000' };
  assert.throws(() => acceptChat(continuation, { stateDir, exclusive: policy, spawnImpl: fakeSpawn }),
    { code: 'CHAT_POLICY_UNSUPPORTED' });
});

test('startup accounting cannot alter the request saved for delivery', t => {
  const stateDir = fixture(t), input = request('one');
  acceptChat(input, { stateDir, exclusive: policy, spawnImpl: fakeSpawn,
    beforeStart() { input.text = 'Changed after validation.'; } });
  const saved = JSON.parse(readFileSync(path.join(stateDir, 'receipts', `${input.key}.json`)));
  assert.equal(saved.request.text, 'Inspect the fixture.');
});

test('the operating system releases the admission lock after a process dies', async t => {
  const directory = fixture(t), lock = path.join(directory, 'lock');
  const moduleUrl = new URL('../agents/chat-exclusive.mjs', import.meta.url).href;
  const code = `import {acquireAdmissionLock} from ${JSON.stringify(moduleUrl)};
    if (!acquireAdmissionLock(process.argv[1])) process.exit(2);
    process.stdout.write('held'); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, lock]);
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve); child.once('error', reject);
    child.once('exit', code => reject(new Error(`holder exited early: ${code}`)));
  });
  assert.equal(acquireAdmissionLock(lock), null);
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
  const release = acquireAdmissionLock(lock);
  assert.ok(release);
  release();
});
