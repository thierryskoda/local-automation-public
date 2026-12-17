import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../../core/errors.mjs';
import { acquireProcessLock, ensurePrivateDirectory, readPrivateJson, writePrivateJson, writePrivateText } from '../../core/private-state.mjs';
import { defaultMonitorPaths, LABEL } from './monitor.mjs';
import { doctor, migrateAttachmentBaseline, reconcileEvent, resolveNoAction, retryFailedEvent, runMonitor, safeStatus, seedMonitor, validateConfig } from './conversation.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
export function requireInstance(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(value) || value === 'default') {
    throw new AutomationError('SLACK_INSTANCE_INVALID', 'Use an explicit named Slack conversation instance.');
  }
  return value;
}
export function defaultConversationPaths(instance) {
  const name = requireInstance(instance);
  const legacy = defaultMonitorPaths();
  const appDir = path.join(legacy.appDir, 'instances', name);
  const label = `${LABEL}.${name}`;
  return { instance: name, label, appDir, credentialsPath: legacy.credentialsPath,
    configPath: path.join(appDir, 'config.json'), statePath: path.join(appDir, 'state.json'),
    lockPath: path.join(appDir, 'run.lock'), watchLockPath: path.join(appDir, 'watch.lock'),
    healthPath: path.join(appDir, 'health.json'), stdoutPath: path.join(appDir, 'stdout.log'),
    stderrPath: path.join(appDir, 'stderr.log'), plistPath: path.join(path.dirname(legacy.plistPath), `${label}.plist`) };
}
const loadConfig = (paths) => validateConfig(readPrivateJson(paths.configPath, 'SLACK_BATCH_CONFIG_UNAVAILABLE', 65536));
function healthRecord(paths) {
  if (!existsSync(paths.healthPath)) return null;
  const h = readPrivateJson(paths.healthPath, 'SLACK_BATCH_HEALTH_INVALID', 4096);
  if (!h || Object.keys(h).sort().join(',') !== 'consecutiveFailures,lastAttemptAt,lastErrorCode,lastSuccessAt,schemaVersion'
    || h.schemaVersion !== 1 || !Number.isSafeInteger(h.consecutiveFailures) || h.consecutiveFailures < 0
    || !Number.isFinite(Date.parse(h.lastAttemptAt))
    || !(h.lastSuccessAt === null || Number.isFinite(Date.parse(h.lastSuccessAt)))
    || !(h.lastErrorCode === null || typeof h.lastErrorCode === 'string' && CODE.test(h.lastErrorCode))) {
    throw new AutomationError('SLACK_BATCH_HEALTH_INVALID', 'The Slack instance health record is invalid.');
  }
  return h;
}
export function conversationStatus(paths, { now = Date.now } = {}) {
  const config = loadConfig(paths);
  const status = safeStatus({ ...paths, config });
  const watcher = healthRecord(paths);
  const heartbeatAgeSeconds = Math.max(0, Math.floor((now() - Date.parse(status.lastSuccessfulPollAt)) / 1000));
  return { ...status, instance: requireInstance(paths.instance), label: paths.label,
    intervalSeconds: config.pollIntervalSeconds, heartbeatAgeSeconds,
    healthy: heartbeatAgeSeconds <= 90 && !watcher?.consecutiveFailures && status.attentionCount === 0
      && !['failed', 'uncertain', 'blocked', 'disabled'].includes(status.status), watcher };
}
function escapeXml(v) {
  return v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}
export function renderConversationLaunchAgent({ instance, nodePath, scriptPath, repositoryRoot, stdoutPath, stderrPath }) {
  requireInstance(instance);
  for (const v of [nodePath, scriptPath, repositoryRoot, stdoutPath, stderrPath]) {
    if (typeof v !== 'string' || !path.isAbsolute(v) || /[\x00-\x1f\x7f]/.test(v)) {
      throw new AutomationError('INVALID_LAUNCH_AGENT', 'A Slack instance LaunchAgent path is invalid.');
    }
  }
  const args = [nodePath, scriptPath, 'slack', '--instance', instance, 'watch'];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}.${instance}</string>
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
  if (existsSync(file) && (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink())) {
    throw new AutomationError('SLACK_BATCH_LOG_UNSAFE', 'A Slack instance log path is unsafe.');
  }
  const descriptor = openSync(file, 'a', 0o600);
  closeSync(descriptor);
  chmodSync(file, 0o600);
}
export function installConversationLaunchAgent(paths, {
  launchctl = (args) => spawnSync('/bin/launchctl', args, { shell: false, encoding: 'utf8', timeout: 10000 }),
  pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  nodePath = process.execPath, repositoryRoot = ROOT, uid = process.getuid(),
} = {}) {
  const status = conversationStatus(paths);
  if (status.status === 'disabled') throw new AutomationError('SLACK_CONVERSATION_INACTIVE', 'The Slack conversation subscription is disabled.');
  const label = `${LABEL}.${requireInstance(paths.instance)}`;
  if (paths.label !== label) throw new AutomationError('SLACK_INSTANCE_INVALID', 'The Slack instance label is invalid.');
  const plist = renderConversationLaunchAgent({ instance: paths.instance, nodePath, repositoryRoot,
    scriptPath: path.join(repositoryRoot, 'bin', 'local-automation.mjs'), stdoutPath: paths.stdoutPath, stderrPath: paths.stderrPath });
  privateLog(paths.stdoutPath);
  privateLog(paths.stderrPath);
  const domain = `gui/${uid}`;
  const service = `${domain}/${label}`;
  const registered = launchctl(['print', service]).status === 0;
  writePrivateText(paths.plistPath, plist);
  if (registered && launchctl(['bootout', service]).status !== 0 && launchctl(['print', service]).status === 0) {
    throw new AutomationError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not stop the previous Slack instance.');
  }
  let installed;
  for (let attempt = 0; attempt < 20; attempt++) {
    installed = launchctl(['bootstrap', domain, paths.plistPath]);
    if (installed.status === 0) break;
    if (attempt < 19) pause(250);
  }
  if (installed?.status !== 0 || launchctl(['print', service]).status !== 0) {
    throw new AutomationError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not retain the Slack instance.');
  }
  return { ...status, installed: true, code: 'SLACK_BATCH_INSTALLED' };
}
export async function watchConversation({ paths, run = runMonitor, sleep = delay, now = Date.now, signal,
  write = (v) => process.stdout.write(`${JSON.stringify(v)}\n`),
} = {}) {
  loadConfig(paths);
  safeStatus(paths);
  const release = acquireProcessLock(paths.watchLockPath);
  if (!release) throw new AutomationError('SLACK_BATCH_WATCH_BUSY', 'The named Slack watcher is already running.');
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    let health = healthRecord(paths);
    let failures = health?.consecutiveFailures ?? 0;
    while (!controller.signal.aborted) {
      const lastAttemptAt = new Date(now()).toISOString();
      let result;
      try {
        result = await run({ ...paths, config: loadConfig(paths), now });
        if (result.status === 'busy') throw new AutomationError('SLACK_BATCH_POLL_BUSY', 'The Slack instance is busy.');
        failures = 0;
        health = { schemaVersion: 1, lastAttemptAt, lastSuccessAt: result.lastSuccessfulPollAt,
          consecutiveFailures: 0, lastErrorCode: null };
      } catch (error) {
        failures = Math.min(failures + 1, 1000);
        health = { schemaVersion: 1, lastAttemptAt, lastSuccessAt: health?.lastSuccessAt ?? null,
          consecutiveFailures: failures, lastErrorCode: typeof error?.code === 'string' && CODE.test(error.code) ? error.code : 'SLACK_BATCH_POLL_FAILED' };
        result = { status: 'BLOCKED', code: health.lastErrorCode };
      }
      writePrivateJson(paths.healthPath, health);
      write({ ...result, watcher: health });
      const milliseconds = failures ? Math.min(300000, 30000 * 2 ** Math.min(failures - 1, 4)) : 30000;
      try { await sleep(milliseconds, undefined, { signal: controller.signal }); }
      catch (error) { if (!controller.signal.aborted) throw error; }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    signal?.removeEventListener('abort', stop);
    release();
  }
}
function stdinJson() {
  const input = readFileSync(0);
  if (input.length > 65536) throw new AutomationError('SLACK_BATCH_CONFIG_BOUND', 'The Slack configuration is too large.');
  try { return JSON.parse(input.toString('utf8')); }
  catch { throw new AutomationError('SLACK_BATCH_CONFIG_INVALID', 'Expected one JSON configuration on stdin.'); }
}
// The top-level CLI routes only explicit named instances here. Legacy commands
// retain their existing configuration, paths, jobs, state and supervision label.
export async function conversationMain(argv = [], options = {}) {
  if (argv[0] !== '--instance' || argv.length < 3) throw new AutomationError('SLACK_INSTANCE_INVALID', 'Specify slack --instance NAME COMMAND.');
  const instance = requireInstance(argv[1]);
  const [command, ...rest] = argv.slice(2);
  const paths = options.paths ?? defaultConversationPaths(instance);
  if (paths.instance !== instance) throw new AutomationError('SLACK_INSTANCE_INVALID', 'The configured Slack instance does not match the command.');
  const write = options.write ?? ((v) => process.stdout.write(`${JSON.stringify(v)}\n`));
  if (command === 'configure' && (rest.length === 0 || rest.length === 1 && rest[0] === '--replace')) {
    const config = validateConfig((options.readInput ?? stdinJson)());
    if (existsSync(paths.configPath)) {
      const previous = loadConfig(paths);
      if (JSON.stringify(config) === JSON.stringify(previous)) { write({ status: 'CONFIGURED', code: 'SLACK_BATCH_CONFIGURED' }); return; }
      if (rest[0] !== '--replace' || existsSync(paths.statePath)) {
        throw new AutomationError('SLACK_BATCH_ALREADY_CONFIGURED', 'An activated Slack instance cannot be replaced; choose a new named instance.');
      }
    }
    writePrivateJson(paths.configPath, config);
    write({ status: 'CONFIGURED', code: 'SLACK_BATCH_CONFIGURED' });
    return;
  }
  if (['retry', 'reconcile'].includes(command) && rest.length === 1) {
    write(await (command === 'retry' ? retryFailedEvent : reconcileEvent)({ ...paths, ...options.runtimeOptions, eventId: rest[0] }));
    return;
  }
  if (command === 'review-no-action' && rest.length === 1) {
    const review = (options.readInput ?? stdinJson)();
    if (!review || Object.keys(review).sort().join(',') !== 'reason,source') {
      throw new AutomationError('SLACK_BATCH_REVIEW_INVALID', 'Supply a reason and evidence source for the no-action review.');
    }
    write(resolveNoAction({ ...paths, ...options.runtimeOptions, ...review, eventId: rest[0] }));
    return;
  }
  if (rest.length) throw new AutomationError('SLACK_BATCH_COMMAND_INVALID', 'The Slack instance command arguments are invalid.');
  if (command === 'status') { write(conversationStatus(paths, options)); return; }
  if (command === 'watch') { await (options.watch ?? watchConversation)({ paths, write }); return; }
  if (command === 'install') { write((options.install ?? installConversationLaunchAgent)(paths)); return; }
  if (!['doctor', 'seed', 'run', 'migrate-attachments'].includes(command)) throw new AutomationError('SLACK_BATCH_COMMAND_INVALID',
    'Use configure, doctor, seed, run, watch, status, retry, reconcile, review-no-action, migrate-attachments, or install.');
  write(await ({ doctor, seed: seedMonitor, run: runMonitor, 'migrate-attachments': migrateAttachmentBaseline })[command]({ ...paths, ...options.runtimeOptions }));
}
