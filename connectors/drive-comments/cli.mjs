import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../../core/errors.mjs';
import { acquireProcessLock, ensurePrivateDirectory, readPrivateJson, writePrivateJson, writePrivateText } from '../../core/private-state.mjs';
import { createCommentsReader } from './client.mjs';
import { normalizeThreads, defaultMonitorPaths, LABEL, retryFailedEvent, runMonitor, safeStatus, seedMonitor, validateConfig } from './monitor.mjs';

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const MAX_CONFIG_BYTES = 65536;
const MAX_BACKOFF_MS = 5 * 60_000;

export function defaultCommentsPaths() {
  const paths = defaultMonitorPaths();
  return { ...paths, healthPath: path.join(paths.appDir, 'health.json'),
    watchLockPath: path.join(paths.appDir, 'watch.lock'),
    stdoutPath: path.join(paths.appDir, 'stdout.log'), stderrPath: path.join(paths.appDir, 'stderr.log'),
    plistPath: path.resolve(paths.appDir, '../../..', 'LaunchAgents', `${LABEL}.plist`) };
}

function loadConfig(paths) {
  return validateConfig(readPrivateJson(paths.configPath, 'DRIVE_COMMENTS_CONFIG_UNAVAILABLE', MAX_CONFIG_BYTES));
}

function safeCode(error) {
  return typeof error?.code === 'string' && CODE.test(error.code) ? error.code : 'DRIVE_COMMENTS_POLL_FAILED';
}

function readHealth(paths) {
  if (!existsSync(paths.healthPath)) return null;
  const value = readPrivateJson(paths.healthPath, 'DRIVE_COMMENTS_HEALTH_INVALID', 4096);
  if (!value || Object.keys(value).sort().join(',') !== 'consecutiveFailures,lastAttemptAt,lastErrorCode,lastSuccessAt,schemaVersion'
      || value.schemaVersion !== 1 || !Number.isSafeInteger(value.consecutiveFailures) || value.consecutiveFailures < 0
      || !Number.isFinite(Date.parse(value.lastAttemptAt))
      || !(value.lastSuccessAt === null || Number.isFinite(Date.parse(value.lastSuccessAt)))
      || !(value.lastErrorCode === null || (typeof value.lastErrorCode === 'string' && CODE.test(value.lastErrorCode)))) {
    throw new AutomationError('DRIVE_COMMENTS_HEALTH_INVALID', 'The Drive comments watcher health record is invalid.');
  }
  return value;
}

export function commentsStatus(paths, { now = Date.now } = {}) {
  const config = loadConfig(paths);
  const status = safeStatus({ ...paths, config });
  const watcher = readHealth(paths);
  const heartbeatAgeSeconds = Math.max(0, Math.floor((now() - Date.parse(status.lastSuccessfulPollAt)) / 1000));
  return { ...status, label: LABEL, intervalSeconds: config.pollIntervalSeconds,
    heartbeatAgeSeconds, healthy: heartbeatAgeSeconds <= 90 && !watcher?.consecutiveFailures
      && !['failed', 'uncertain', 'blocked'].includes(status.status),
    activeEventId: status.activeSequence === null ? null : `drive-comments:${config.subscriptionId}:${status.activeSequence}`,
    watcher };
}

function escapeXml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

export function renderCommentsLaunchAgent({ nodePath, scriptPath, repositoryRoot, stdoutPath, stderrPath }) {
  for (const value of [nodePath, scriptPath, repositoryRoot, stdoutPath, stderrPath]) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) {
      throw new AutomationError('INVALID_LAUNCH_AGENT', 'A Drive comments LaunchAgent path is invalid.');
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${escapeXml(nodePath)}</string><string>${escapeXml(scriptPath)}</string><string>drive-comments</string><string>watch</string></array>
<key>WorkingDirectory</key><string>${escapeXml(repositoryRoot)}</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer><key>ProcessType</key><string>Background</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
<key>StandardOutPath</key><string>${escapeXml(stdoutPath)}</string>
<key>StandardErrorPath</key><string>${escapeXml(stderrPath)}</string>
</dict></plist>\n`;
}

function privateLog(file) {
  ensurePrivateDirectory(path.dirname(file));
  if (existsSync(file) && !lstatSync(file).isFile()) {
    throw new AutomationError('DRIVE_COMMENTS_LOG_UNSAFE', 'A Drive comments watcher log path is unsafe.');
  }
  const descriptor = openSync(file, 'a', 0o600);
  closeSync(descriptor);
  chmodSync(file, 0o600);
}

export function installCommentsLaunchAgent(paths, {
  launchctl = (args) => spawnSync('/bin/launchctl', args, { shell: false, encoding: 'utf8', timeout: 10000 }),
  pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  nodePath = process.execPath, repositoryRoot = REPOSITORY_ROOT, uid = process.getuid(),
} = {}) {
  // Installation requires a checked seed; it never creates a cursor or replays comments.
  const status = commentsStatus(paths);
  const plist = renderCommentsLaunchAgent({ nodePath, repositoryRoot,
    scriptPath: path.join(repositoryRoot, 'bin', 'local-automation.mjs'),
    stdoutPath: paths.stdoutPath, stderrPath: paths.stderrPath });
  privateLog(paths.stdoutPath);
  privateLog(paths.stderrPath);
  const domain = `gui/${uid}`;
  const service = `${domain}/${LABEL}`;
  const registered = launchctl(['print', service]).status === 0;
  writePrivateText(paths.plistPath, plist);
  if (registered && launchctl(['bootout', service]).status !== 0 && launchctl(['print', service]).status === 0) {
    throw new AutomationError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not stop the previous Drive comments watcher.');
  }
  let installed;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    installed = launchctl(['bootstrap', domain, paths.plistPath]);
    if (installed.status === 0) break;
    if (attempt < 19) pause(250);
  }
  if (installed?.status !== 0 || launchctl(['print', service]).status !== 0) {
    throw new AutomationError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not retain the Drive comments watcher.');
  }
  return { ...status, installed: true, code: 'DRIVE_COMMENTS_INSTALLED' };
}

export async function watchComments({ paths = defaultCommentsPaths(), readerFactory = createCommentsReader,
  run = runMonitor, sleep = delay, now = Date.now, signal, write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`),
} = {}) {
  const config = loadConfig(paths);
  safeStatus({ ...paths, config });
  const release = acquireProcessLock(paths.watchLockPath);
  if (!release) throw new AutomationError('DRIVE_COMMENTS_WATCH_BUSY', 'The Drive comments watcher is already running.');
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let reader;
  try {
    reader = readerFactory();
    let health = readHealth(paths);
    let failures = health?.consecutiveFailures ?? 0;
    while (!controller.signal.aborted) {
      const lastAttemptAt = new Date(now()).toISOString();
      let result;
      try {
        result = await run({ ...paths, config, readComments: (input) => reader.readComments(input), now });
        failures = 0;
        health = { schemaVersion: 1, lastAttemptAt,
          lastSuccessAt: result.lastSuccessfulPollAt ?? health?.lastSuccessAt ?? null,
          consecutiveFailures: 0, lastErrorCode: null };
      } catch (error) {
        failures = Math.min(failures + 1, 1000);
        health = { schemaVersion: 1, lastAttemptAt, lastSuccessAt: health?.lastSuccessAt ?? null,
          consecutiveFailures: failures, lastErrorCode: safeCode(error) };
        result = { status: 'BLOCKED', code: health.lastErrorCode };
      }
      writePrivateJson(paths.healthPath, health);
      write({ ...result, watcher: health });
      const waitMs = failures ? Math.min(MAX_BACKOFF_MS, config.pollIntervalSeconds * 1000 * 2 ** Math.min(failures - 1, 4))
        : config.pollIntervalSeconds * 1000;
      try { await sleep(waitMs, undefined, { signal: controller.signal }); }
      catch (error) { if (!controller.signal.aborted) throw error; }
    }
  } finally {
    try { reader?.close(); }
    finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      signal?.removeEventListener('abort', stop);
      release();
    }
  }
}

function stdinJson() {
  const input = readFileSync(0);
  if (input.length > MAX_CONFIG_BYTES) throw new AutomationError('DRIVE_COMMENTS_CONFIG_TOO_LARGE', 'The Drive comments configuration is too large.');
  try { return JSON.parse(input.toString('utf8')); }
  catch { throw new AutomationError('DRIVE_COMMENTS_CONFIG_JSON_INVALID', 'Expected one Drive comments configuration object on stdin.'); }
}

export async function commentsMain(argv = [], { paths = defaultCommentsPaths(), readerFactory = createCommentsReader,
  readInput = stdinJson, write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`),
  watch = watchComments, install = installCommentsLaunchAgent,
} = {}) {
  const [command, ...rest] = argv;
  if (command === 'configure' && (rest.length === 0 || (rest.length === 1 && rest[0] === '--replace'))) {
    const config = validateConfig(readInput());
    if (existsSync(paths.configPath) && rest[0] !== '--replace') {
      throw new AutomationError('DRIVE_COMMENTS_ALREADY_CONFIGURED', 'The Drive comments configuration already exists; replacement must be explicit.');
    }
    writePrivateJson(paths.configPath, config);
    write({ status: 'CONFIGURED', code: 'DRIVE_COMMENTS_CONFIGURED' });
    return;
  }
  if (command === 'retry' && rest.length === 1) {
    const config = loadConfig(paths);
    const status = safeStatus({ ...paths, config });
    if (status.activeSequence === null || rest[0] !== `drive-comments:${config.subscriptionId}:${status.activeSequence}`) {
      throw new AutomationError('DRIVE_COMMENTS_RETRY_NOT_AVAILABLE', 'The named Drive comments event is not the active failed event.');
    }
    write(retryFailedEvent({ ...paths, config, eventId: rest[0] }));
    return;
  }
  if (rest.length !== 0) throw new AutomationError('DRIVE_COMMENTS_COMMAND_INVALID', 'The Drive comments command arguments are invalid.');
  if (command === 'status') { write(commentsStatus(paths)); return; }
  if (command === 'install') { write(install(paths)); return; }
  if (command === 'watch') { await watch({ paths, readerFactory, write }); return; }
  if (!['doctor', 'seed', 'run'].includes(command)) {
    throw new AutomationError('DRIVE_COMMENTS_COMMAND_INVALID', 'Specify drive-comments configure, doctor, seed, run, watch, status, retry, or install.');
  }
  const config = loadConfig(paths);
  const reader = readerFactory();
  try {
    const options = { ...paths, config, readComments: (input) => reader.readComments(input) };
    if (command === 'doctor') {
      const current = normalizeThreads(await reader.readComments(config), config);
      write({ status: 'READY', code: 'DRIVE_COMMENTS_DOCTOR_OK', threadCount: current.length });
    } else {
      write(await (command === 'seed' ? seedMonitor : runMonitor)(options));
    }
  } finally { reader.close(); }
}
