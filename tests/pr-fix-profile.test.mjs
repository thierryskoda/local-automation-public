import assert from 'node:assert/strict';
import fs from 'node:fs';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import test, { mock } from 'node:test';

import { cloneGitDir, createCodexAgent, fixWriterEnvironment, fixWriterPolicy } from '../agents/app-server.mjs';
import { DEFAULT_CHAT_STATE_DIR, CHAT_RECEIPT_SCHEMA, chatKey, deliverChat, inspectChat } from '../agents/chat.mjs';

const THREAD = '00000000-0000-7000-8000-000000000000';
const WORKTREES = path.join(DEFAULT_CHAT_STATE_DIR, 'worktrees');
const CLONES = `${WORKTREES}/cursor-fix`;

function temporary(run) {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pr-fix-profile-')));
  return Promise.resolve().then(() => run(base)).finally(() => rmSync(base, { recursive: true, force: true }));
}

// A checkout whose Git folder sits beside it as `<checkout>.git`, the layout the project makes.
function clone(parent, name = 'pr-1234-1234567890') {
  const tree = path.join(parent, name);
  mkdirSync(tree, { recursive: true });
  mkdirSync(`${tree}.git`);
  writeFileSync(path.join(tree, '.git'), `gitdir: ${tree}.git\n`);
  return tree;
}

// Exercise the exact production path guard using a test-only filesystem mapping.
// Never create fixtures in a user's real project or require an old macOS username.
function realClone(run) {
  return temporary(async (base) => {
    const physical = path.join(base, 'clones');
    const map = (value) => typeof value === 'string' && (value === CLONES || value.startsWith(`${CLONES}/`))
      ? physical + value.slice(CLONES.length) : value;
    const restore = [];
    for (const name of ['mkdirSync', 'lstatSync', 'readFileSync', 'writeFileSync', 'rmSync', 'realpathSync', 'symlinkSync']) {
      const original = fs[name];
      const replacement = mock.method(fs, name, (...args) => {
        args[0] = map(args[0]);
        if (name === 'symlinkSync') args[1] = map(args[1]);
        const result = original(...args);
        return name === 'realpathSync' && typeof result === 'string'
          && (result === physical || result.startsWith(`${physical}/`)) ? CLONES + result.slice(physical.length) : result;
      });
      restore.push(() => replacement.mock.restore());
    }
    syncBuiltinESMExports();
    try {
      mkdirSync(CLONES, { recursive: true });
      return await run(clone(CLONES, `pr-9${process.pid}-1`));
    } finally {
      for (const reset of restore) reset();
      syncBuiltinESMExports();
    }
  });
}

function fixRequest(cwd, overrides = {}) {
  const eventId = 'cursor-review:ExampleOrg/workspace#1234:1234567890';
  const workflow = overrides.workflow ?? 'pr-review-fix';
  return { schema: CHAT_RECEIPT_SCHEMA, eventId, workflow, key: chatKey(eventId, workflow),
    profile: 'workspace-pr-fix', cwd, name: 'Fix Cursor findings on workspace #1234',
    text: 'Use pr-review under comment-routing.md.', ...overrides };
}

test('the PR fix writer starts one writer chat per review in a project-made clone and replays its receipt', () => temporary((stateDir) => realClone(async (tree) => {
  let starts = 0;
  const agent = { async startThread(input) {
    starts += 1;
    assert.equal(input.fixWriter, true);
    assert.equal(input.readOnlyTask, false);
    assert.equal(input.cwd, tree);
    input.onCreated(THREAD);
    return { threadId: THREAD, reply: 'RESULT: handed back' };
  } };
  const request = fixRequest(tree);
  const first = await deliverChat(request, { stateDir, agent });
  const replay = await deliverChat(request, { stateDir, agent });
  assert.equal(first.state, 'done');
  assert.deepEqual(replay, first);
  assert.equal(starts, 1);
})));

test('the PR fix writer refuses another workflow, a continuation, or any folder but a project-made clone', () => temporary((base) => realClone(async (tree) => {
  const stateDir = path.join(base, 'state');
  const elsewhere = clone(base);
  const wrongName = clone(CLONES, `x-${process.pid}`);
  const pointer = clone(CLONES, `pr-8${process.pid}-1`);
  writeFileSync(path.join(pointer, '.git'), `gitdir: ${pointer}.git/../..\n`);
  const noReview = clone(CLONES, `pr-7${process.pid}`);
  const linkedGit = clone(CLONES, `pr-6${process.pid}-1`);
  rmSync(`${linkedGit}.git`, { recursive: true });
  symlinkSync(base, `${linkedGit}.git`);
  const linked = path.join(base, 'link');
  symlinkSync(tree, linked);
  try {
    for (const request of [
      fixRequest(tree, { workflow: 'pr-bot-fix' }),
      fixRequest(tree, { threadId: THREAD }),
      fixRequest('/Users/example/Coding/project'),
      fixRequest('/Users/example/Coding/project/working-repos/workspace'),
      fixRequest(`${WORKTREES}/main`),
      fixRequest(CLONES),
      fixRequest(`${tree}/../${path.basename(tree)}`),
      fixRequest(linked),
      fixRequest(elsewhere),
      fixRequest(wrongName),
      fixRequest(pointer),
      fixRequest(noReview),
      fixRequest(linkedGit),
    ]) {
      await assert.rejects(deliverChat(request, { stateDir, agent: {} }), { code: 'CHAT_POLICY_UNSUPPORTED' });
      assert.equal(inspectChat(request.key, { stateDir }), null);
    }
  } finally {
    for (const made of [wrongName, pointer, noReview, linkedGit]) {
      rmSync(made, { recursive: true, force: true });
      rmSync(`${made}.git`, { recursive: true, force: true });
    }
  }
})));

// A stand-in for the user's home with the Gradle downloads the writer's home starts from.
function realHomeWithGradle(base) {
  const realHome = path.join(base, 'real');
  for (const folder of ['Library/Keychains', '.gradle/wrapper/dists/gradle-8', '.gradle/jdks/jbr', '.gradle/caches/modules-2/files-2.1']) {
    mkdirSync(path.join(realHome, folder), { recursive: true });
  }
  writeFileSync(path.join(realHome, '.gradle/wrapper/dists/gradle-8/gradle.zip'), 'dist');
  writeFileSync(path.join(realHome, '.gradle/jdks/jbr/release'), 'jdk');
  writeFileSync(path.join(realHome, '.gradle/caches/modules-2/files-2.1/lib.jar'), 'jar');
  writeFileSync(path.join(realHome, '.gradle/caches/modules-2/modules-2.lock'), 'lock');
  writeFileSync(path.join(realHome, '.gradle/caches/modules-2/gc.properties'), 'gc');
  writeFileSync(path.join(realHome, '.gradle/gradle.properties'), 'org.gradle.daemon=true\n');
  return realHome;
}

test('the writer thread gets a fresh home of its own, keeps read-only app tools minus Gmail and Calendar with hooks and notify off, and its turn writes only the clone, its Git folder and that home', () => temporary(async (base) => {
  const tree = clone(base);
  const home = `${tree}.home`;
  const realHome = realHomeWithGradle(base);
  const requests = [];
  const client = {
    async initialize() {},
    close() {},
    async request(method, params) {
      requests.push({ method, params });
      if (method === 'config/read') return { config: { mcp_servers: { node_repl: {} }, plugins: { 'slack@x': {} } } };
      if (method === 'app/list') return { data: ['github', 'gmail', 'calendar'].map((id) => ({ id, isEnabled: true, isAccessible: true })), nextCursor: null };
      if (method === 'app/read') return { data: [
        { id: 'github', name: 'GitHub', toolSummaries: [
          { name: 'get_pr', isEnabled: true, isReadOnly: true }, { name: 'add_comment', isEnabled: true, isReadOnly: false }] },
        { id: 'gmail', name: 'Gmail', toolSummaries: [{ name: 'search', isEnabled: true, isReadOnly: true }] },
        { id: 'calendar', name: 'Google Calendar', toolSummaries: [{ name: 'list', isEnabled: true, isReadOnly: true }] }] };
      if (method === 'thread/start') return { thread: { id: THREAD } };
      if (method === 'turn/start') return { turn: { id: 'turn-1' } };
      return {};
    },
    async waitForTurn() { return { status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'done' }] }; },
  };
  const agent = createCodexAgent({ clientFactory: () => client, realHome });
  const result = await agent.startThread({ cwd: tree, name: 'Fix', text: 'go', fixWriter: true });
  assert.equal(result.reply, 'done');
  assert.equal(requests.some((item) => item.method === 'command/exec'), false);

  assert.equal(lstatSync(home).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(home).sort(), ['.gradle', 'Library', 'tmp']);
  assert.equal(readlinkSync(path.join(home, 'Library/Keychains')), path.join(realHome, 'Library/Keychains'));
  assert.equal(readFileSync(path.join(home, '.gradle/gradle.properties'), 'utf8'),
    'org.gradle.daemon=false\nkotlin.compiler.execution.strategy=in-process\n');
  const init = readFileSync(path.join(home, '.gradle/init.d/byte-buddy-agent.gradle'), 'utf8');
  assert.match(init, /it\.name ==~ \/\(jetified-\)\?byte-buddy-agent-\[0-9\]\[0-9\.\]\*\\\.jar\//);
  assert.match(init, /test\.jvmArgs\("-javaagent:\$\{agent\.absolutePath\}"\)/);
  assert.equal(readFileSync(path.join(home, '.gradle/wrapper/dists/gradle-8/gradle.zip'), 'utf8'), 'dist');
  assert.equal(readFileSync(path.join(home, '.gradle/jdks/jbr/release'), 'utf8'), 'jdk');
  assert.deepEqual(readdirSync(path.join(home, '.gradle/caches/modules-2')), ['files-2.1']);
  assert.equal(readFileSync(path.join(home, '.gradle/caches/modules-2/files-2.1/lib.jar'), 'utf8'), 'jar');
  assert.deepEqual(readdirSync(path.join(home, '.gradle/caches')), ['modules-2']);

  const thread = requests.find((item) => item.method === 'thread/start').params;
  assert.equal(thread.sandbox, 'workspace-write');
  assert.equal(thread.approvalPolicy, 'never');
  assert.equal(thread.config['features.hooks'], false);
  assert.deepEqual(thread.config.notify, []);
  assert.equal(thread.config['apps.github.tools.get_pr.approval_mode'], 'auto');
  assert.equal(thread.config['apps.github.tools.add_comment.approval_mode'], 'approve');
  assert.equal(thread.config['apps.gmail.enabled'], false);
  assert.equal(thread.config['apps.calendar.enabled'], false);
  assert.equal(thread.config['apps.gmail.tools.search.approval_mode'], undefined);
  assert.equal(thread.config['mcp_servers.node_repl.enabled'], false);
  assert.equal(thread.config['plugins.slack@x.enabled'], false);
  assert.equal(thread.config['features.computer_use'], false);
  for (const [name, value] of Object.entries(fixWriterEnvironment(tree, { realHome }))) {
    assert.equal(thread.config[`shell_environment_policy.set.${name}`], value);
  }
  const turn = requests.find((item) => item.method === 'turn/start').params;
  assert.deepEqual(turn.sandboxPolicy, fixWriterPolicy(tree));
  assert.equal(turn.approvalPolicy, 'never');

  // A home is never reused, and nothing that already sits at its path is used as one.
  requests.length = 0;
  await assert.rejects(agent.startThread({ cwd: tree, name: 'Fix', text: 'go', fixWriter: true }), { code: 'CHAT_POLICY_UNSUPPORTED' });
  rmSync(home, { recursive: true });
  symlinkSync(path.join(base, 'elsewhere'), home);
  await assert.rejects(agent.startThread({ cwd: tree, name: 'Fix', text: 'go', fixWriter: true }), { code: 'CHAT_POLICY_UNSUPPORTED' });
  assert.equal(requests.some((item) => item.method === 'thread/start'), false);
}));

test('the writer policy is the clone, its Git folder and its own home, with both temp folders closed', () => temporary(async (base) => {
  const tree = clone(base);
  assert.equal(cloneGitDir(tree), `${tree}.git`);
  assert.deepEqual(fixWriterPolicy(tree), { type: 'workspaceWrite', networkAccess: true,
    excludeTmpdirEnvVar: true, excludeSlashTmp: true, writableRoots: [tree, `${tree}.git`, `${tree}.home`] });
  for (const pointer of [`gitdir: ${tree}.git/..`, `gitdir: ${base}/other.git`, `gitdir: ${tree}/../${path.basename(tree)}.git`, 'gitdir: relative']) {
    writeFileSync(path.join(tree, '.git'), `${pointer}\n`);
    assert.throws(() => cloneGitDir(tree), { code: 'CHAT_POLICY_UNSUPPORTED' }, pointer);
  }
}));

test('the writer environment points tools at its own home and reads git and gh settings from the real one', () => {
  assert.deepEqual(fixWriterEnvironment('/c/pr-1-2', { realHome: '/u' }), {
    HOME: '/c/pr-1-2.home', TMPDIR: '/c/pr-1-2.home/tmp',
    JAVA_TOOL_OPTIONS: '-Duser.home=/c/pr-1-2.home -Djava.io.tmpdir=/c/pr-1-2.home/tmp',
    GRADLE_USER_HOME: '/c/pr-1-2.home/.gradle', GH_CONFIG_DIR: '/u/.config/gh',
    GIT_CONFIG_GLOBAL: '/u/.gitconfig',
    JAVA_HOME: '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
    ANDROID_HOME: '/opt/homebrew/share/android-commandlinetools' });
});
