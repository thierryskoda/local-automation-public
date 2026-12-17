import { execFile, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';

import { AutomationError } from '../core/errors.mjs';
import { SessionRecorder } from './session-records.mjs';
import { PEER_CHAT_TOOLS, callPeerChatTool } from './peer-chats.mjs';

const execFileAsync = promisify(execFile);
const REQUEST_TIMEOUT_MS = 60_000;
const TURN_TIMEOUT_MS = 6 * 60 * 60_000;
const PROJECT_SOURCE_TURN_TIMEOUT_MS = 45 * 60_000;
const DECIDE_TURN_TIMEOUT_MS = 15 * 60_000;
const MAX_STATUS_PAGES = 20;
const MAX_COMPLETED_TURNS = 32;
const ACTIVE_WRITER_RE = /already has an active writer/i;
const CAPACITY_ERROR_INFO = new Set(['usageLimitExceeded', 'rateLimitExceeded']);

// Provider messages can contain private details. Keep only the native enum values
// needed to recognize a capacity failure; this alone never authorizes a retry.
export function codexCapacityErrorInfo(value) {
  return CAPACITY_ERROR_INFO.has(value) ? value : null;
}
// `plugins` also covers remote plugins, which config/read does not list and whose MCP servers
// attach a few seconds after the thread starts.
const LOCKED_FEATURES = [
  'apps', 'browser_use', 'browser_use_external', 'chronicle', 'computer_use', 'hooks', 'in_app_browser', 'js_repl', 'memories', 'plugins',
  'remote_plugin', 'skill_mcp_dependency_install',
];
const INACTIVE_RUNTIME_STATUSES = new Set(['disabled', 'notStarted', null]);
const BOT_REVIEW_RUNS = path.join(os.homedir(), 'Library', 'Application Support', 'GitHub Local Runner', 'pr-comment-agent', 'runs');
// The PR fix writer works in a throwaway clone its project made for it: the checkout, its Git
// data in a sibling `<checkout>.git` folder, and a home made fresh for this chat in
// `<checkout>.home`, which also holds its temp folder. It may write those three folders and
// nothing else: the user's repositories, Git config, home, /tmp and the system temp folder stay
// read-only. Its project runs no Git on the clone once the chat starts, and deletes all three
// folders after it. Measured 2026-10-20: Gradle and the Kotlin daemon follow Java's user.home
// and java.io.tmpdir, not HOME; gh and git find the login keychain through HOME; SwiftPM
// ignores HOME and runs without its user cache. Mockito's inline mocks attach Byte Buddy's
// agent to the running test JVM, and that attach needs the system temp folder, so the home's
// Gradle init script loads the agent when each test JVM starts instead. A Gradle or Kotlin
// daemon keeps the sandbox of the chat that started it, so the home's Gradle settings turn
// both daemons off. `GRADLE_USER_HOME` is Gradle's default, set anyway: a rehearsal chat that
// saw it unset pointed Gradle at another folder and lost both settings.
const FIX_WRITER_JDK = '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home';
const FIX_WRITER_ANDROID_SDK = '/opt/homebrew/share/android-commandlinetools';
const FIX_WRITER_GRADLE_PROPERTIES = 'org.gradle.daemon=false\nkotlin.compiler.execution.strategy=in-process\n';
const FIX_WRITER_GRADLE_INIT = `allprojects {
  tasks.withType(Test).configureEach { test ->
    test.doFirst {
      def agent = test.classpath.find { it.name ==~ /(jetified-)?byte-buddy-agent-[0-9][0-9.]*\\.jar/ }
      if (agent != null) test.jvmArgs("-javaagent:\${agent.absolutePath}")
    }
  }
}
`;
// the user's Gradle downloads the home starts with, so a build need not fetch them again.
// Gradle's docs allow copying the dependency cache without its lock and gc files.
const FIX_WRITER_GRADLE_SEEDS = ['wrapper/dists', 'jdks', 'caches/modules-2'];

// The clone's Git folder must be exactly `<checkout>.git` and a real folder, so no pointer or
// link can widen the writable folders.
export function cloneGitDir(cwd) {
  const match = /^gitdir: (\/[^\n]+)\n?$/.exec(readFileSync(path.join(cwd, '.git'), 'utf8'));
  if (!match || path.normalize(match[1]) !== match[1] || match[1] !== `${cwd}.git`
      || !lstatSync(match[1]).isDirectory()) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'The PR fix writer needs a clone whose Git folder sits beside it.');
  }
  return match[1];
}

// Git metadata stays beside the source, outside its writable root. Otherwise source
// edits could plant hooks or configuration that the host publisher later executes.
export function verifyProjectSourceDirectory(cwd) {
  try {
    if (!path.isAbsolute(cwd) || realpathSync(cwd) !== cwd) throw new Error('noncanonical');
    for (let current = cwd;; current = path.dirname(current)) {
      if (!lstatSync(current).isDirectory()) throw new Error('not a directory');
      if (current === path.dirname(current)) break;
    }
    const pointer = path.join(cwd, '.git');
    if (!lstatSync(pointer).isFile() || readFileSync(pointer, 'utf8') !== `gitdir: ${cwd}.git\n`) {
      throw new Error('invalid git pointer');
    }
    const git = cloneGitDir(cwd);
    if (realpathSync(git) !== git || existsSync(path.join(git, 'commondir'))) throw new Error('shared git');
  } catch {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Project source edits require one source clone with an exact pointer to its protected Git sidecar.');
  }
}

function projectSourcePolicy(cwd) {
  verifyProjectSourceDirectory(cwd);
  return { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: true,
    excludeTmpdirEnvVar: true, excludeSlashTmp: true };
}

// This home is private to a single source task, including a safe pre-start retry;
// credentials and user caches are never copied. Exclusion keeps scratch out of packaging.
function createProjectSourceHome(cwd) {
  verifyProjectSourceDirectory(cwd);
  const home = path.join(cwd, '.automation-home');
  try {
    const info = path.join(cloneGitDir(cwd), 'info');
    if (!existsSync(info)) mkdirSync(info, { mode: 0o700 });
    if (!lstatSync(info).isDirectory()) throw new Error('linked info');
    const exclude = path.join(info, 'exclude');
    let previous = '';
    if (existsSync(exclude)) {
      if (!lstatSync(exclude).isFile()) throw new Error('linked exclude');
      previous = readFileSync(exclude, 'utf8');
    }
    for (const directory of [home, path.join(home, 'tmp')]) {
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const directoryInfo = lstatSync(directory);
      if (!directoryInfo.isDirectory() || directoryInfo.uid !== process.getuid()
          || (directoryInfo.mode & 0o7777) !== 0o700) throw new Error('unsafe scratch directory');
    }
    if (!previous.split(/\r?\n/).includes('/.automation-home/')) {
      writeFileSync(exclude, `${previous}${previous && !previous.endsWith('\n') ? '\n' : ''}/.automation-home/\n`, { mode: 0o600 });
    }
  } catch {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'The project source task needs private scratch directories and a regular Git exclusion file.');
  }
  return home;
}

export function fixWriterHome(cwd) {
  return `${cwd}.home`;
}

export function fixWriterPolicy(cwd) {
  return { type: 'workspaceWrite', networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true,
    writableRoots: [cwd, cloneGitDir(cwd), fixWriterHome(cwd)] };
}

export function fixWriterEnvironment(cwd, { realHome = os.homedir() } = {}) {
  const home = fixWriterHome(cwd);
  const temp = path.join(home, 'tmp');
  return { HOME: home, TMPDIR: temp, JAVA_TOOL_OPTIONS: `-Duser.home=${home} -Djava.io.tmpdir=${temp}`,
    GRADLE_USER_HOME: path.join(home, '.gradle'), GH_CONFIG_DIR: path.join(realHome, '.config/gh'), GIT_CONFIG_GLOBAL: path.join(realHome, '.gitconfig'),
    JAVA_HOME: FIX_WRITER_JDK, ANDROID_HOME: FIX_WRITER_ANDROID_SDK };
}

// Makes the chat's home outside the sandbox before the chat starts, so nothing one chat leaves
// in its home reaches another. The home must not exist yet, and no chat can write the clone's
// parent folder, so nothing can be planted in it first. The seeds are copy-on-write copies.
export async function createFixWriterHome(cwd, { realHome = os.homedir() } = {}) {
  const home = fixWriterHome(cwd);
  try {
    mkdirSync(home, { mode: 0o700 });
  } catch (error) {
    throw new AutomationError('CHAT_POLICY_UNSUPPORTED', `The PR fix writer's home could not be made (${error.code}).`);
  }
  for (const folder of ['tmp', 'Library', '.gradle/init.d']) mkdirSync(path.join(home, folder), { recursive: true });
  symlinkSync(path.join(realHome, 'Library/Keychains'), path.join(home, 'Library/Keychains'));
  writeFileSync(path.join(home, '.gradle/gradle.properties'), FIX_WRITER_GRADLE_PROPERTIES);
  writeFileSync(path.join(home, '.gradle/init.d/byte-buddy-agent.gradle'), FIX_WRITER_GRADLE_INIT);
  for (const seed of FIX_WRITER_GRADLE_SEEDS) {
    const from = path.join(realHome, '.gradle', seed);
    if (!existsSync(from)) continue;
    const to = path.join(home, '.gradle', seed);
    mkdirSync(path.dirname(to), { recursive: true });
    await execFileAsync('/bin/cp', ['-c', '-R', from, to], { timeout: 10 * 60_000 });
  }
  const cache = path.join(home, '.gradle/caches/modules-2');
  for (const name of existsSync(cache) ? readdirSync(cache) : []) {
    if (name.endsWith('.lock') || name === 'gc.properties') rmSync(path.join(cache, name));
  }
}

// Triage reads raw source text and only returns a decision, so its turn gets no tool that
// reaches outside the read-only sandbox, and that is verified before it starts.
export function lockdownConfig(effectiveConfig) {
  const config = { web_search: 'disabled' };
  for (const name of Object.keys(effectiveConfig?.mcp_servers || {})) config[`mcp_servers.${name}.enabled`] = false;
  for (const id of Object.keys(effectiveConfig?.plugins || {})) config[`plugins.${id}.enabled`] = false;
  for (const feature of LOCKED_FEATURES) config[`features.${feature}`] = false;
  return config;
}

function emptyList(value) {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

function inactiveServer(server) {
  if (!server || typeof server !== 'object' || Array.isArray(server) || typeof server.name !== 'string') return false;
  const { tools } = server;
  return tools !== null && typeof tools === 'object' && !Array.isArray(tools) && Object.keys(tools).length === 0
    && emptyList(server.resources) && emptyList(server.resourceTemplates)
    && (server.toolsError ?? null) === null
    && INACTIVE_RUNTIME_STATUSES.has(server.runtimeStatus ?? null);
}

// Checks one mcpServerStatus/list page. Anything unexpected counts as exposed.
export function assertNoExternalTools(page) {
  if (!Array.isArray(page?.data) || !page.data.every(inactiveServer)) {
    throw new AutomationError('CODEX_LOCKDOWN_FAILED', 'The read-only thread exposed MCP or plugin tools.');
  }
}

export async function assertLockedDown(client, threadId) {
  let cursor = null;
  for (let page = 0; page < MAX_STATUS_PAGES; page += 1) {
    const status = await client.request('mcpServerStatus/list', { threadId, detail: null, cursor });
    assertNoExternalTools(status);
    if (status.nextCursor === undefined || status.nextCursor === null) return;
    if (typeof status.nextCursor !== 'string' || status.nextCursor === cursor) break;
    cursor = status.nextCursor;
  }
  throw new AutomationError('CODEX_LOCKDOWN_FAILED', 'The Codex MCP and plugin server list could not be fully checked.');
}

export function finalAnswer(turn) {
  const messages = (turn?.items || []).filter((item) => item?.type === 'agentMessage' && typeof item.text === 'string');
  return (messages.find((item) => item.phase === 'final_answer') || messages.at(-1))?.text ?? null;
}

// A supervisor trace is read back from the installed App Server protocol after
// the turn completes. Unlike notification deltas, these paginated items can be
// checked for completeness before they become a review receipt.
export async function readTurnTrace(client, threadId, turnId) {
  const items = [];
  const seenIds = new Set();
  const seenCursors = new Set();
  let cursor = null;
  for (;;) {
    const page = await client.request('thread/items/list', {
      threadId, turnId, limit: 100, sortDirection: 'asc', cursor,
    });
    if (!Array.isArray(page?.data) || !page.data.every((entry) =>
      entry?.turnId === turnId && entry.item && typeof entry.item.id === 'string'
      && typeof entry.item.type === 'string')) {
      throw new AutomationError('CODEX_TRACE_INCOMPLETE', 'The supervisor turn item page is incomplete.');
    }
    for (const entry of page.data) {
      if (seenIds.has(entry.item.id)) {
        throw new AutomationError('CODEX_TRACE_INCOMPLETE', 'The supervisor turn repeated an item.');
      }
      seenIds.add(entry.item.id);
      items.push(entry.item);
    }
    if (page.nextCursor === null) break;
    if (typeof page.nextCursor !== 'string' || !page.nextCursor
        || page.nextCursor === cursor || seenCursors.has(page.nextCursor)) {
      throw new AutomationError('CODEX_TRACE_INCOMPLETE', 'The supervisor turn item cursor stalled.');
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  if (!items.some((item) => item.type === 'agentMessage' && item.phase === 'final_answer')) {
    throw new AutomationError('CODEX_TRACE_INCOMPLETE', 'The supervisor turn has no final answer item.');
  }
  return { threadId, turnId, items };
}

export async function readSupervisorTrace(client, threadId, turnId) {
  const parent = await readTurnTrace(client, threadId, turnId);
  const started = new Map();
  const completed = new Map();
  for (const item of parent.items) {
    if (item.type !== 'subAgentActivity' || typeof item.agentThreadId !== 'string'
        || typeof item.agentPath !== 'string') continue;
    if (item.kind === 'started') started.set(item.agentPath, item.agentThreadId);
    if (item.kind === 'completed') completed.set(item.agentPath, item.agentThreadId);
  }
  const children = [];
  for (const [agentPath, childThreadId] of started) {
    if (completed.get(agentPath) !== childThreadId) continue;
    const turns = [];
    const seen = new Set();
    let cursor = null;
    for (;;) {
      const page = await client.request('thread/turns/list', {
        threadId: childThreadId, limit: 100, sortDirection: 'asc', itemsView: 'notLoaded', cursor,
      });
      if (!Array.isArray(page?.data) || !page.data.every((turn) =>
        typeof turn?.id === 'string' && turn.status === 'completed')) {
        throw new AutomationError('CODEX_TRACE_INCOMPLETE', 'A supervisor child turn page is incomplete.');
      }
      for (const turn of page.data) turns.push(await readTurnTrace(client, childThreadId, turn.id));
      if (page.nextCursor === null) break;
      if (typeof page.nextCursor !== 'string' || !page.nextCursor
          || page.nextCursor === cursor || seen.has(page.nextCursor)) {
        throw new AutomationError('CODEX_TRACE_INCOMPLETE', 'A supervisor child turn cursor stalled.');
      }
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    if (turns.length === 0) {
      throw new AutomationError('CODEX_TRACE_INCOMPLETE', 'A completed supervisor child has no turn trace.');
    }
    children.push({ agentPath, threadId: childThreadId, turns });
  }
  return { ...parent, children };
}

function settleTurn(turn, resolve, reject) {
  if (turn.status === 'completed') resolve(turn);
  else {
    const error = new AutomationError('CODEX_TURN_FAILED', 'The Codex turn did not complete.');
    const info = codexCapacityErrorInfo(turn.error?.codexErrorInfo);
    if (info) error.codexErrorInfo = info;
    reject(error);
  }
}

export class AppServerClient {
  constructor({ command = 'codex', spawnImpl = spawn, recorder = null } = {}) {
    this.recorder = recorder;
    this.child = spawnImpl(command, ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.nextId = 1;
    this.pending = new Map();
    this.turnWaiters = new Map();
    this.notificationListeners = new Set();
    // turn/completed can arrive in the same chunk as the turn/start reply, before waitForTurn runs.
    this.completedTurns = new Map();
    this.closed = false;
    this.child.on('error', () => this.#failAll(new AutomationError('CODEX_UNAVAILABLE', 'The Codex app server could not be started.')));
    this.child.on('exit', () => this.#failAll(new AutomationError('CODEX_EXITED', 'The Codex app server exited unexpectedly.')));
    this.child.stdin.on('error', () => this.#failAll(new AutomationError('CODEX_EXITED', 'The Codex app server stopped accepting input.')));
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => this.#onLine(line));
  }

  async initialize() {
    await this.request('initialize', { clientInfo: { name: 'local-automation-agent-jobs', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false } });
    this.#write({ method: 'initialized', params: {} });
  }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (this.closed) return Promise.reject(new AutomationError('CODEX_EXITED', 'The Codex app server is closed.'));
    const id = this.nextId++;
    if (!this.#record(() => this.recorder?.request(id, method, params))) {
      return Promise.reject(new AutomationError('SESSION_RECORDING_FAILED', 'The session could not be recorded; no new request was sent.'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AutomationError('CODEX_TIMEOUT', `Codex did not answer ${method} in time.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.#write({ id, method, params });
    });
  }

  // Trusted callers select which receipts to retain and how to redact them. The
  // transport keeps listeners only, never a notification history.
  onNotification(listener) {
    if (typeof listener !== 'function') {
      throw new AutomationError('CODEX_NOTIFICATION_LISTENER_INVALID', 'A notification listener must be a function.');
    }
    if (this.closed) throw new AutomationError('CODEX_EXITED', 'The Codex app server is closed.');
    this.notificationListeners.add(listener);
    return () => { this.notificationListeners.delete(listener); };
  }

  waitForTurn(turnId, timeoutMs = TURN_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (this.completedTurns.has(turnId)) {
        const turn = this.completedTurns.get(turnId);
        this.completedTurns.delete(turnId);
        settleTurn(turn, resolve, reject);
        return;
      }
      if (this.closed) {
        reject(new AutomationError('CODEX_EXITED', 'The Codex app server exited unexpectedly.'));
        return;
      }
      // Zero means wait for native completion without an execution deadline.
      const timer = timeoutMs === 0 ? null : setTimeout(() => {
        this.turnWaiters.delete(turnId);
        reject(new AutomationError('CODEX_TURN_TIMEOUT', 'The Codex turn did not finish in time.'));
      }, timeoutMs);
      this.turnWaiters.set(turnId, { resolve, reject, timer });
    });
  }

  close() {
    this.closed = true;
    for (const { timer } of this.pending.values()) clearTimeout(timer);
    for (const { timer } of this.turnWaiters.values()) clearTimeout(timer);
    this.pending.clear();
    this.turnWaiters.clear();
    this.completedTurns.clear();
    this.notificationListeners.clear();
    this.child.kill();
  }

  async archive(errorCode = null) {
    if (this.recorder) await this.recorder.finish(this, errorCode);
  }

  #record(write) {
    try { write(); return true; }
    catch {
      this.#failAll(new AutomationError('SESSION_RECORDING_FAILED', 'Session recording failed; inspect the saved partial run.'));
      this.child.kill();
      return false;
    }
  }

  #write(message) {
    if (!this.closed) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #onLine(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    if (message.id !== undefined && message.method === undefined) {
      if (!this.#record(() => this.recorder?.response(message))) return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) {
        const text = String(message.error.message || '');
        waiter.reject(ACTIVE_WRITER_RE.test(text)
          ? new AutomationError('CODEX_THREAD_BUSY', 'The Codex thread is open in another Codex client.')
          : new AutomationError('CODEX_REQUEST_FAILED', `Codex rejected ${waiter.method}.`));
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    if (message.id !== undefined && message.method) {
      if (message.method === 'item/tool/call' && this.peerChatThreadId
          && message.params?.threadId === this.peerChatThreadId && message.params.namespace === null
          && PEER_CHAT_TOOLS.some(tool => tool.name === message.params.tool)) {
        const respond = (success, value) => {
          if (!this.#record(() => this.recorder?.event('peer-chat-tool', {
            threadId: this.peerChatThreadId, tool: message.params.tool, success,
            chatIds: value.chats?.map(chat => chat.id) ?? [],
            messageIds: value.turns?.flatMap(turn => turn.messages.map(item => item.id)) ?? [] }))) return;
          this.#write({ id: message.id, result: {
            contentItems: [{ type: 'inputText', text: JSON.stringify(value) }], success } });
        };
        void callPeerChatTool(this, message.params.tool, message.params.arguments).then(
          value => respond(true, value),
          error => respond(false, { status: 'blocked', code: /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code ?? '')
            ? error.code : 'CODEX_PEER_READ_FAILED' }));
        return;
      }
      // Approval, user-input and undeclared tool requests remain unsupported.
      this.#write({ id: message.id, error: { code: -32000,
        message: 'CODEX_CLIENT_REQUEST_UNSUPPORTED: Declined by local-automation agent job.' } });
      return;
    }
    if (message.id === undefined && typeof message.method === 'string' && message.method) {
      if (!this.#record(() => this.recorder?.notification(message))) return;
      for (const listener of [...this.notificationListeners]) {
        // Observers cannot alter the turn tracked below or interrupt its settlement.
        try {
          const outcome = listener(structuredClone(message));
          if (outcome && typeof outcome.then === 'function') Promise.resolve(outcome).catch(() => {});
        } catch { /* receipt observers are isolated */ }
      }
    }
    if (message.method === 'turn/completed') {
      const turn = message.params?.turn;
      if (typeof turn?.id !== 'string') return;
      const waiter = this.turnWaiters.get(turn.id);
      if (!waiter) {
        this.completedTurns.set(turn.id, turn);
        if (this.completedTurns.size > MAX_COMPLETED_TURNS) this.completedTurns.delete(this.completedTurns.keys().next().value);
        return;
      }
      this.turnWaiters.delete(turn.id);
      clearTimeout(waiter.timer);
      settleTurn(turn, waiter.resolve, waiter.reject);
    }
  }

  #failAll(error) {
    if (this.closed) return;
    try { this.recorder?.failure(error.code); } catch { /* The pre-launch bundle remains discoverable after a storage failure. */ }
    this.closed = true;
    for (const { reject, timer } of [...this.pending.values(), ...this.turnWaiters.values()]) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
    this.turnWaiters.clear();
    this.notificationListeners.clear();
  }
}

function threadSummary(thread) {
  return {
    id: thread.id,
    name: typeof thread.name === 'string' ? thread.name : null,
    preview: typeof thread.preview === 'string' ? thread.preview : '',
    updatedAt: Number.isFinite(thread.updatedAt) ? new Date(thread.updatedAt * 1000).toISOString() : null,
    originator: typeof thread.originator === 'string' ? thread.originator : null,
  };
}

function runQueue(threadId, message, execFileImpl) {
  return new Promise((resolve, reject) => {
    execFileImpl('codex', ['queue', '--thread', threadId, '--message', message], { timeout: REQUEST_TIMEOUT_MS }, (error) => {
      if (error) reject(new AutomationError('CODEX_QUEUE_FAILED', 'Codex could not queue the message.'));
      else resolve();
    });
  });
}

export function createCodexAgent({
  clientFactory = (context) => new AppServerClient({ recorder: context ? new SessionRecorder({ context }) : null }),
  execFileImpl = execFile, realHome = os.homedir(), runContext = {},
} = {}) {
  async function withClient(work, context = null) {
    const client = clientFactory(context ? { ...runContext, ...context } : null);
    let errorCode = null;
    try {
      await client.initialize();
      return await work(client);
    } catch (error) {
      errorCode = error?.code ?? 'CODEX_OPERATION_FAILED';
      throw error;
    } finally {
      try { await client.archive?.(errorCode); }
      finally { client.close(); }
    }
  }

  async function lockedTurn(client, { threadId, cwd, text, outputSchema, model, timeoutMs = TURN_TIMEOUT_MS }) {
    await assertLockedDown(client, threadId);
    const started = await client.request('turn/start', {
      threadId,
      cwd,
      input: [{ type: 'text', text }],
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      approvalPolicy: 'never',
      ...(outputSchema ? { outputSchema } : {}),
      ...(model === undefined ? {} : { model }),
    });
    const turn = await client.waitForTurn(started.turn.id, timeoutMs);
    // A server that attached during the turn voids its answer.
    await assertLockedDown(client, threadId);
    return finalAnswer(turn);
  }

  async function lockedThreadOptions(client, cwd) {
    const { config } = await client.request('config/read', { cwd });
    return { cwd, sandbox: 'read-only', approvalPolicy: 'never', config: lockdownConfig(config) };
  }

  async function readOnlyTaskOptions(client, cwd, { githubOnly = false, excludedApps = [], requiredApps = [] } = {}) {
    const { config } = await client.request('config/read', { cwd });
    const listed = await client.request('app/list', {});
    if (!Array.isArray(listed?.data) || listed.nextCursor) {
      throw new AutomationError('CODEX_READ_ONLY_POLICY_FAILED', 'The connected app list is incomplete.');
    }
    const ids = listed.data.filter((app) => app?.isEnabled && app?.isAccessible).map((app) => app.id);
    if (ids.length === 0 || ids.some((id) => typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id))) {
      throw new AutomationError('CODEX_READ_ONLY_POLICY_FAILED', 'No valid connected read apps are available.');
    }
    const details = await client.request('app/read', { appIds: ids, includeTools: true });
    const apps = details?.data ?? details?.apps;
    if (!Array.isArray(apps) || apps.length !== ids.length) {
      throw new AutomationError('CODEX_READ_ONLY_POLICY_FAILED',
        `Connected tool metadata is incomplete (${apps?.length ?? 'none'} of ${ids.length}).`);
    }
    if (githubOnly && apps.filter((app) => app?.name === 'GitHub').length !== 1) {
      throw new AutomationError('CODEX_READ_ONLY_POLICY_FAILED', 'Exactly one connected GitHub app is required.');
    }
    if (requiredApps.some((name) => apps.filter((app) => app?.name === name
        && Array.isArray(app.toolSummaries)
        && app.toolSummaries.some((tool) => tool?.isEnabled && tool.isReadOnly === true)).length !== 1)) {
      throw new AutomationError('CODEX_READ_ONLY_POLICY_FAILED', 'A required connected read app is unavailable.');
    }
    // Every discovered app tool gets an explicit rule. Only tools the provider marks
    // read-only run automatically; all others need approval, which this client declines.
    const policy = { 'apps._default.default_tools_approval_mode': 'approve' };
    for (const app of apps) {
      if (!ids.includes(app?.id) || !Array.isArray(app.toolSummaries)) {
        throw new AutomationError('CODEX_READ_ONLY_POLICY_FAILED', 'Connected tool metadata is incomplete.');
      }
      if ((githubOnly && app.name !== 'GitHub') || excludedApps.includes(app.name)) {
        policy[`apps.${app.id}.enabled`] = false;
        continue;
      }
      if (app.toolSummaries.length === 0) {
        policy[`apps.${app.id}.enabled`] = false;
        continue;
      }
      policy[`apps.${app.id}.default_tools_approval_mode`] = 'approve';
      for (const tool of app.toolSummaries) {
        if (typeof tool?.name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(tool.name)) {
          throw new AutomationError('CODEX_READ_ONLY_POLICY_FAILED', 'A connected tool has no valid name.');
        }
        policy[`apps.${app.id}.tools.${tool.name}.approval_mode`] = tool.isEnabled && tool.isReadOnly === true ? 'auto' : 'approve';
      }
    }
    for (const name of Object.keys(config?.mcp_servers || {})) {
      policy[`mcp_servers.${name}.enabled`] = false;
    }
    for (const id of Object.keys(config?.plugins || {})) policy[`plugins.${id}.enabled`] = false;
    for (const feature of LOCKED_FEATURES) if (feature !== 'apps') policy[`features.${feature}`] = false;
    return { cwd, sandbox: 'read-only', approvalPolicy: 'never', config: policy };
  }

  // The fix writer searches like a research chat: connected apps run only their read-only
  // tools; other MCP servers, plugins, browser and computer use stay off. Gmail and Calendar
  // are left out because outsiders can put text in them and a PR fix never needs them.
  // Hooks and the turn-end notify program stay off: both run outside the sandbox in the
  // chat's folder, and one of the user's hooks runs `git status` there, which would obey Git
  // config the chat can write. Its shell runs with its own home (fixWriterEnvironment).
  async function fixWriterThreadOptions(client, cwd) {
    await createFixWriterHome(cwd, { realHome });
    const options = await readOnlyTaskOptions(client, cwd, { excludedApps: ['Gmail', 'Google Calendar'] });
    const environment = Object.fromEntries(Object.entries(fixWriterEnvironment(cwd, { realHome }))
      .map(([name, value]) => [`shell_environment_policy.set.${name}`, value]));
    return { ...options, sandbox: 'workspace-write',
      config: { ...options.config, ...environment, notify: [], web_search: 'live' } };
  }

  async function projectSourceThreadOptions(client, cwd) {
    const options = await readOnlyTaskOptions(client, cwd, {
      excludedApps: ['Gmail', 'Google Calendar'], requiredApps: ['Google Drive'],
    });
    const home = createProjectSourceHome(cwd);
    return { ...options, sandbox: 'workspace-write', config: { ...options.config,
      'sandbox_workspace_write.writable_roots': [cwd],
      'sandbox_workspace_write.network_access': true,
      'sandbox_workspace_write.exclude_tmpdir_env_var': true,
      'sandbox_workspace_write.exclude_slash_tmp': true,
      'features.apps': true,
      'shell_environment_policy.inherit': 'none',
      'shell_environment_policy.set': { HOME: home, TMPDIR: path.join(home, 'tmp'),
        PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' },
      notify: [], web_search: 'live',
    } };
  }

  async function turn(client, { threadId, cwd, text, model, reasoningEffort, timeoutMs, onTurnStarted, networkAccess = false,
    offlineWorktree = false, offlineBotRuns = false, fixWriter = false, projectSourceWorktree = false }) {
    const started = await client.request('turn/start', { threadId, cwd, input: [{ type: 'text', text }],
      ...(model === undefined ? {} : { model }),
      ...(reasoningEffort === undefined ? {} : { effort: reasoningEffort }),
      ...(projectSourceWorktree ? { sandboxPolicy: projectSourcePolicy(cwd), approvalPolicy: 'never' }
        : fixWriter ? { sandboxPolicy: fixWriterPolicy(cwd), approvalPolicy: 'never' }
        : offlineWorktree ? { sandboxPolicy: { type: 'workspaceWrite',
        writableRoots: offlineBotRuns ? [cwd, BOT_REVIEW_RUNS] : [cwd],
        networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true }, approvalPolicy: 'never' }
        : networkAccess ? { sandboxPolicy: { type: 'workspaceWrite', networkAccess: true }, approvalPolicy: 'never' } : {}) });
    if (typeof started.turn?.id !== 'string' || !started.turn.id || started.turn.id.length > 200) {
      throw new AutomationError('CODEX_TURN_INVALID', 'Codex did not identify the started turn.');
    }
    onTurnStarted?.(started.turn.id);
    const completed = await client.waitForTurn(started.turn.id,
      timeoutMs ?? (projectSourceWorktree ? PROJECT_SOURCE_TURN_TIMEOUT_MS : TURN_TIMEOUT_MS));
    return { reply: finalAnswer(completed), turnId: started.turn.id };
  }

  async function lockedReadOnlyTaskTurn(client, { threadId, cwd, text, model, onTurnStarted, timeoutMs = TURN_TIMEOUT_MS }) {
    const started = await client.request('turn/start', {
      threadId, cwd, input: [{ type: 'text', text }],
      ...(model === undefined ? {} : { model }),
      sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never',
    });
    if (typeof started.turn?.id !== 'string' || !started.turn.id || started.turn.id.length > 200) {
      throw new AutomationError('CODEX_TURN_INVALID', 'Codex did not identify the started turn.');
    }
    onTurnStarted?.(started.turn.id);
    const completed = await client.waitForTurn(started.turn.id, timeoutMs);
    return { reply: finalAnswer(completed), turnId: started.turn.id };
  }

  return {
    async listThreads(cwd, limit) {
      return withClient(async (client) => {
        const result = await client.request('thread/list', { cwd, limit, sortKey: 'updated_at' });
        return (result?.data || []).filter((thread) => thread?.cwd === cwd && typeof thread.id === 'string').map(threadSummary);
      });
    },

    async startThread({ cwd, name, text, model, reasoningEffort, timeoutMs, onCreated, onInvoking, onTurnInvoking, onTurnStarted, readOnlyTask = false, githubOnlyRead = false,
      networkAccess = false, offlineWorktree = false, offlineBotRuns = false,
      appReadWorktree = false, offlineReadOnly = false, auditTrace = false, fixWriter = false,
      projectSourceWorktree = false, peerChatReads = false }) {
      return withClient(async (client) => {
        if (peerChatReads && (readOnlyTask || githubOnlyRead || offlineReadOnly || offlineWorktree
            || offlineBotRuns || appReadWorktree || fixWriter || projectSourceWorktree || auditTrace)) {
          throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Peer chat reads require an ordinary project agent.');
        }
        if (projectSourceWorktree && (readOnlyTask || githubOnlyRead || offlineReadOnly
            || offlineWorktree || offlineBotRuns || appReadWorktree || fixWriter || auditTrace)) {
          throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Project source capability cannot be combined with another profile.');
        }
        const options = projectSourceWorktree
          ? await projectSourceThreadOptions(client, cwd)
          : fixWriter
          ? await fixWriterThreadOptions(client, cwd)
          : offlineReadOnly
          ? await lockedThreadOptions(client, cwd)
          : readOnlyTask || appReadWorktree
          ? await readOnlyTaskOptions(client, cwd, { githubOnly: appReadWorktree || githubOnlyRead })
          : offlineWorktree ? await lockedThreadOptions(client, cwd)
          : { cwd, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' };
        const nativeProjectTask = options.approvalsReviewer === 'auto_review';
        onInvoking?.();
        const started = await client.request('thread/start', { ...options, ...(model === undefined ? {} : { model }),
          ...(reasoningEffort === undefined ? {} : { config: { model_reasoning_effort: reasoningEffort } }),
          ...(peerChatReads ? { dynamicTools: PEER_CHAT_TOOLS } : {}) });
        const threadId = started.thread.id;
        onCreated?.(threadId);
        if (nativeProjectTask && (started.approvalPolicy !== 'on-request'
            || started.approvalsReviewer !== 'auto_review')) {
          throw new AutomationError('CODEX_APPROVAL_POLICY_UNSUPPORTED', 'Codex did not confirm native automatic approval review; the project task did not run.');
        }
        if (nativeProjectTask && model !== undefined && started.model !== model) {
          throw new AutomationError('CODEX_MODEL_MISMATCH', 'Codex did not confirm the requested project agent model; the task did not run.');
        }
        if (reasoningEffort !== undefined && started.reasoningEffort !== reasoningEffort) {
          throw new AutomationError('CODEX_EFFORT_MISMATCH', 'Codex did not confirm the requested reasoning effort; the task did not run.');
        }
        if (peerChatReads) client.peerChatThreadId = threadId;
        await client.request('thread/name/set', { threadId, name });
        if ((offlineWorktree && !appReadWorktree) || offlineReadOnly) await assertLockedDown(client, threadId);
        onTurnInvoking?.();
        const outcome = readOnlyTask
          ? await lockedReadOnlyTaskTurn(client, { threadId, cwd, text, model, timeoutMs, onTurnStarted })
          : await turn(client, { threadId, cwd, text, model, reasoningEffort, onTurnStarted,
            timeoutMs: timeoutMs ?? (nativeProjectTask ? 0 : undefined),
            networkAccess, offlineWorktree, offlineBotRuns, fixWriter, projectSourceWorktree });
        if (projectSourceWorktree) verifyProjectSourceDirectory(cwd);
        const trace = auditTrace ? await readSupervisorTrace(client, threadId, outcome.turnId) : undefined;
        if ((offlineWorktree && !appReadWorktree) || offlineReadOnly) await assertLockedDown(client, threadId);
        return { threadId, turnId: outcome.turnId, reply: outcome.reply, ...(trace ? { trace } : {}) };
      }, { operation: 'chat-start', cwd, name, model });
    },

    async sendToThread({ threadId, cwd, text, model, timeoutMs, onTurnStarted, networkAccess = false,
      readOnlyTask = false, githubOnlyRead = false, offlineWorktree = false, offlineBotRuns = false,
      appReadWorktree = false, offlineReadOnly = false, projectSourceWorktree = false }) {
      if (projectSourceWorktree) {
        throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Project source tasks cannot continue an existing thread.');
      }
      return withClient(async (client) => {
        await client.request('thread/resume', offlineReadOnly
          ? { threadId, ...(await lockedThreadOptions(client, cwd)) }
          : readOnlyTask || appReadWorktree
          ? { threadId, ...(await readOnlyTaskOptions(client, cwd, { githubOnly: appReadWorktree || githubOnlyRead })),
              ...(model === undefined ? {} : { model }) }
          : offlineWorktree ? { threadId, ...(await lockedThreadOptions(client, cwd)) }
            : { threadId });
        if ((offlineWorktree && !appReadWorktree) || offlineReadOnly) await assertLockedDown(client, threadId);
        const outcome = readOnlyTask
          ? await lockedReadOnlyTaskTurn(client, { threadId, cwd, text, model, timeoutMs, onTurnStarted })
          : await turn(client, { threadId, cwd, text, onTurnStarted, networkAccess, offlineWorktree, offlineBotRuns });
        if ((offlineWorktree && !appReadWorktree) || offlineReadOnly) await assertLockedDown(client, threadId);
        return { threadId, turnId: outcome.turnId, reply: outcome.reply };
      }, { operation: 'chat-continue', cwd, threadId, model });
    },

    async queueToThread({ threadId, text }) {
      await runQueue(threadId, text, execFileImpl);
      return { threadId };
    },

    async decide({ cwd, text, outputSchema, model, timeoutMs = DECIDE_TURN_TIMEOUT_MS }) {
      return withClient(async (client) => {
        const started = await client.request('thread/start', { ...(await lockedThreadOptions(client, cwd)),
          ...(model === undefined ? {} : { model }), ephemeral: true });
        return lockedTurn(client, { threadId: started.thread.id, cwd, text, outputSchema, model, timeoutMs });
      }, { operation: 'decision', cwd, model });
    },
  };
}
