import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../../core/errors.mjs';
import { acquireProcessLock, ensurePrivateDirectory, readPrivateJson, writePrivateJson, writePrivateText } from '../../core/private-state.mjs';
import { createGmailReader } from './client.mjs';
import { doctor, enqueueMessage, defaultMonitorPaths, gmailLabel, validateInstance, reconcileEvent, resumeSeed, retryFailedEvent, runMonitor, safeStatus, seedMonitor, validateConfig } from './monitor.mjs';

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const MAX_CONFIG_BYTES = 65536;
const MAX_BACKOFF_MS = 5 * 60_000;

export function defaultGmailPaths(instance = null) {
  const paths = defaultMonitorPaths(instance);
  return { ...paths, healthPath: path.join(paths.appDir, 'health.json'),
    watchLockPath: path.join(paths.appDir, 'watch.lock'),
    stdoutPath: path.join(paths.appDir, 'stdout.log'), stderrPath: path.join(paths.appDir, 'stderr.log'),
    plistPath: path.resolve(defaultMonitorPaths().appDir, '../../..', 'LaunchAgents', `${gmailLabel(instance)}.plist`) };
}

function loadConfig(paths) {
  return validateConfig(readPrivateJson(paths.configPath, 'GMAIL_CONFIG_UNAVAILABLE', MAX_CONFIG_BYTES));
}

function safeCode(error) {
  return typeof error?.code === 'string' && CODE.test(error.code) ? error.code : 'GMAIL_POLL_FAILED';
}

function readHealth(paths) {
  if (!existsSync(paths.healthPath)) return null;
  const value = readPrivateJson(paths.healthPath, 'GMAIL_HEALTH_INVALID', 4096);
  if (!value || Object.keys(value).sort().join(',') !== 'consecutiveFailures,lastAttemptAt,lastErrorCode,lastSuccessAt,schemaVersion'
      || value.schemaVersion !== 1 || !Number.isSafeInteger(value.consecutiveFailures) || value.consecutiveFailures < 0
      || !Number.isFinite(Date.parse(value.lastAttemptAt))
      || !(value.lastSuccessAt === null || Number.isFinite(Date.parse(value.lastSuccessAt)))
      || !(value.lastErrorCode === null || (typeof value.lastErrorCode === 'string' && CODE.test(value.lastErrorCode)))) {
    throw new AutomationError('GMAIL_HEALTH_INVALID', 'The Gmail watcher health record is invalid.');
  }
  return value;
}

export function gmailStatus(paths, { now = Date.now } = {}) {
  const config = loadConfig(paths);
  const status = safeStatus({ ...paths, config });
  const watcher = readHealth(paths);
  const heartbeatAgeSeconds = status.lastSuccessfulPollAt === null ? null : Math.max(0, Math.floor((now() - Date.parse(status.lastSuccessfulPollAt)) / 1000));
  return { ...status, ...(paths.instance ? { instance: paths.instance } : {}), label: gmailLabel(paths.instance ?? null), intervalSeconds: config.pollIntervalSeconds,
    heartbeatAgeSeconds, healthy: heartbeatAgeSeconds !== null && heartbeatAgeSeconds <= 180 && !watcher?.consecutiveFailures
      && !['failed', 'uncertain', 'initializing'].includes(status.status),
    activeEventId: status.activeMessageId === null ? null : `gmail:${config.subscriptionId}:${status.activeMessageId}`,
    watcher };
}

function escapeXml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

export function renderGmailLaunchAgent({ nodePath, scriptPath, repositoryRoot, stdoutPath, stderrPath, instance = null }) {
  const label = gmailLabel(instance);
  for (const value of [nodePath, scriptPath, repositoryRoot, stdoutPath, stderrPath]) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) {
      throw new AutomationError('INVALID_LAUNCH_AGENT', 'A Gmail LaunchAgent path is invalid.');
    }
  }
  const args = [nodePath, scriptPath, 'gmail', ...(instance === null ? [] : ['--instance', instance]), 'watch'];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${escapeXml(arg)}</string>`).join('')}</array>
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
    throw new AutomationError('GMAIL_LOG_UNSAFE', 'A Gmail watcher log path is unsafe.');
  }
  const descriptor = openSync(file, 'a', 0o600);
  closeSync(descriptor);
  chmodSync(file, 0o600);
}

export function installGmailLaunchAgent(paths, {
  launchctl = (args) => spawnSync('/bin/launchctl', args, { shell: false, encoding: 'utf8', timeout: 10000 }),
  pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  nodePath = process.execPath, repositoryRoot = REPOSITORY_ROOT, uid = process.getuid(),
} = {}) {
  // Installation requires a checked seed; it never creates an activation boundary or replays mail.
  const status = gmailStatus(paths);
  if (status.status === 'initializing') throw new AutomationError('GMAIL_SEED_INCOMPLETE', 'A complete Gmail seed is required before installation.');
  const plist = renderGmailLaunchAgent({ nodePath, repositoryRoot,
    scriptPath: path.join(repositoryRoot, 'bin', 'local-automation.mjs'),
    stdoutPath: paths.stdoutPath, stderrPath: paths.stderrPath, instance: paths.instance ?? null });
  privateLog(paths.stdoutPath);
  privateLog(paths.stderrPath);
  const domain = `gui/${uid}`;
  const service = `${domain}/${gmailLabel(paths.instance ?? null)}`;
  const registered = launchctl(['print', service]).status === 0;
  writePrivateText(paths.plistPath, plist);
  if (registered && launchctl(['bootout', service]).status !== 0 && launchctl(['print', service]).status === 0) {
    throw new AutomationError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not stop the previous Gmail watcher.');
  }
  let installed;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    installed = launchctl(['bootstrap', domain, paths.plistPath]);
    if (installed.status === 0) break;
    if (attempt < 19) pause(250);
  }
  if (installed?.status !== 0 || launchctl(['print', service]).status !== 0) {
    throw new AutomationError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not retain the Gmail watcher.');
  }
  return { ...status, installed: true, code: 'GMAIL_INSTALLED' };
}

export async function watchGmail({ paths = defaultGmailPaths(), readerFactory = createGmailReader,
  run = runMonitor, sleep = delay, now = Date.now, signal, write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`),
} = {}) {
  const config = loadConfig(paths);
  safeStatus({ ...paths, config });
  const release = acquireProcessLock(paths.watchLockPath);
  if (!release) throw new AutomationError('GMAIL_WATCH_BUSY', 'The Gmail watcher is already running.');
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
        result = await run({ ...paths, config: loadConfig(paths), checkAccount: (input) => reader.checkAccount(input), readIds: (input) => reader.readIds(input), now });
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
  if (input.length > MAX_CONFIG_BYTES) throw new AutomationError('GMAIL_CONFIG_TOO_LARGE', 'The Gmail configuration is too large.');
  try { return JSON.parse(input.toString('utf8')); }
  catch { throw new AutomationError('GMAIL_CONFIG_JSON_INVALID', 'Expected one Gmail configuration object on stdin.'); }
}

export async function gmailMain(argv = [], { paths, pathsFactory = defaultGmailPaths, readerFactory = createGmailReader,
  readInput = stdinJson, write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`),
  watch = watchGmail, install = installGmailLaunchAgent,
} = {}) {
  let instance = null;
  if (argv[0] === '--instance') {
    instance = validateInstance(argv[1]);
    argv = argv.slice(2);
  }
  if (paths && instance !== (paths.instance ?? null)) {
    throw new AutomationError('GMAIL_INSTANCE_PATH_MISMATCH', 'The Gmail paths belong to a different instance.');
  }
  paths ??= pathsFactory(instance);
  if ((paths.instance ?? null) !== instance) {
    throw new AutomationError('GMAIL_INSTANCE_PATH_MISMATCH', 'The Gmail paths belong to a different instance.');
  }
  const [command, ...rest] = argv;
  if (command === 'configure' && (rest.length === 0 || (rest.length === 1 && rest[0] === '--replace'))) {
    const config = validateConfig(readInput());
    if (existsSync(paths.configPath) && rest[0] !== '--replace') {
      throw new AutomationError('GMAIL_ALREADY_CONFIGURED', 'The Gmail configuration already exists; replacement must be explicit.');
    }
    writePrivateJson(paths.configPath, config);
    write({ status: 'CONFIGURED', code: 'GMAIL_CONFIGURED' });
    return;
  }
  if (command === 'reconcile' && rest.length === 1) {
    write(await reconcileEvent({ ...paths, config: loadConfig(paths), messageId: rest[0] }));
    return;
  }
  if (command === 'retry' && rest.length === 1) {
    const config = loadConfig(paths);
    const status = safeStatus({ ...paths, config });
    if (status.activeMessageId === null || rest[0] !== status.activeMessageId) {
      throw new AutomationError('GMAIL_RETRY_NOT_AVAILABLE', 'The named Gmail event is not the active failed event.');
    }
    write(retryFailedEvent({ ...paths, config, messageId: rest[0] }));
    return;
  }
  if (command === 'enqueue' && rest.length === 1) {
    write(enqueueMessage({ ...paths, config: loadConfig(paths), messageId: rest[0] }));
    return;
  }
  if (rest.length !== 0) throw new AutomationError('GMAIL_COMMAND_INVALID', 'The Gmail command arguments are invalid.');
  if (command === 'status') { write(gmailStatus(paths)); return; }
  if (command === 'install') { write(install(paths)); return; }
  if (command === 'watch') { await watch({ paths, readerFactory, write }); return; }
  if (!['doctor', 'seed', 'resume-seed', 'run'].includes(command)) {
    throw new AutomationError('GMAIL_COMMAND_INVALID', 'Specify gmail [--instance SLUG] configure, doctor, seed, resume-seed, run, watch, status, enqueue, retry, reconcile, or install.');
  }
  const config = loadConfig(paths);
  const reader = readerFactory();
  try {
    const options = { ...paths, config, checkAccount: (input) => reader.checkAccount(input), readIds: (input) => reader.readIds(input) };
    if (command === 'doctor') {
      write(await doctor(options));
    } else {
      write(await ({ seed: seedMonitor, 'resume-seed': resumeSeed, run: runMonitor })[command](options));
    }
  } finally { reader.close(); }
}
