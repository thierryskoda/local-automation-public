import { createHash } from 'node:crypto';
import {
  copyFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../../core/errors.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson, writePrivateText } from '../../core/private-state.mjs';
import { LocalStoreError, readLocalChatAfter } from './local-store.mjs';
import { defaultMonitorPaths, validateMonitorConfig } from './monitor.mjs';

export const CAPTURE_LABEL = 'org.localautomation.local-automation.whatsapp-capture';
const CONFIG_VERSION = 1;
const STATE_VERSION = 1;
const MAX_INPUT_BYTES = 64 * 1024;
const BATCH_SIZE = 50;
const RUNTIME_VERSION = '0.2.0';
const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SUBSCRIPTION_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}\/[a-z0-9][a-z0-9-]{0,31}$/;

export class CaptureError extends AutomationError {}

export function defaultCapturePaths() {
  const home = os.userInfo().homedir;
  const appDir = path.join(home, 'Library', 'Application Support', 'Local Automation', 'whatsapp-capture');
  return {
    appDir,
    configPath: path.join(appDir, 'config.json'),
    statePath: path.join(appDir, 'state.json'),
    lockPath: path.join(appDir, 'run.lock'),
    stdoutPath: path.join(appDir, 'capture.out.log'),
    stderrPath: path.join(appDir, 'capture.err.log'),
    plistPath: path.join(home, 'Library', 'LaunchAgents', `${CAPTURE_LABEL}.plist`),
    monitorConfigPath: defaultMonitorPaths().configPath,
  };
}

function plainObject(value, code = 'CAPTURE_CONFIG_INVALID') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CaptureError(code, 'The WhatsApp capture configuration is invalid.');
  }
  return value;
}

function safeString(value, field, maxBytes = 500) {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0
    || /[\0\r\n]/.test(value) || Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new CaptureError('CAPTURE_CONFIG_INVALID', `${field} is invalid.`);
  }
  return value;
}

function safeRelativeDirectory(value) {
  const candidate = safeString(value, 'destinationRelativeDirectory', 500);
  if (path.isAbsolute(candidate) || candidate.split(path.sep).some((part) => part === '..' || part === '')) {
    throw new CaptureError('CAPTURE_CONFIG_INVALID', 'The capture destination must be a safe relative directory.');
  }
  return candidate;
}

export function validateCaptureConfig(input) {
  const config = plainObject(input);
  const expectedKeys = [
    'destinationRelativeDirectory', 'destinationRoot', 'pollIntervalSeconds',
    'schemaVersion', 'sinkId', 'subscriptions', 'timeZone',
  ];
  const keys = Object.keys(config).sort();
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])
    || config.schemaVersion !== CONFIG_VERSION || config.pollIntervalSeconds !== 15
    || !Array.isArray(config.subscriptions) || config.subscriptions.length < 1 || config.subscriptions.length > 10) {
    throw new CaptureError('CAPTURE_CONFIG_INVALID', 'The WhatsApp capture configuration has an invalid shape.');
  }
  const subscriptions = config.subscriptions.map((value) => {
    if (typeof value !== 'string' || !SUBSCRIPTION_ID_RE.test(value)) {
      throw new CaptureError('CAPTURE_CONFIG_INVALID', 'Each capture subscription must be a namespaced ID.');
    }
    return value;
  });
  if (new Set(subscriptions).size !== subscriptions.length) {
    throw new CaptureError('CAPTURE_CONFIG_INVALID', 'Capture subscriptions must be unique.');
  }
  const destinationRoot = safeString(config.destinationRoot, 'destinationRoot', 1_000);
  if (!path.isAbsolute(destinationRoot)) throw new CaptureError('CAPTURE_CONFIG_INVALID', 'destinationRoot must be absolute.');
  try {
    const gitMarker = lstatSync(path.join(destinationRoot, '.git'));
    if (!lstatSync(destinationRoot).isDirectory() || (!gitMarker.isDirectory() && !gitMarker.isFile())) throw new Error();
  } catch {
    throw new CaptureError('CAPTURE_DESTINATION_INVALID', 'The capture destination must be an existing Git worktree root.');
  }
  try { new Intl.DateTimeFormat('en-CA', { timeZone: config.timeZone }).format(new Date()); } catch {
    throw new CaptureError('CAPTURE_CONFIG_INVALID', 'timeZone is invalid.');
  }
  return {
    schemaVersion: CONFIG_VERSION,
    pollIntervalSeconds: 15,
    sinkId: safeString(config.sinkId, 'sinkId', 100),
    destinationRoot: realpathSync(destinationRoot),
    destinationRelativeDirectory: safeRelativeDirectory(config.destinationRelativeDirectory),
    timeZone: config.timeZone,
    subscriptions,
  };
}

function fingerprint(config) {
  return createHash('sha256').update(JSON.stringify(config), 'utf8').digest('hex');
}

function loadConfig(configPath) {
  return validateCaptureConfig(readPrivateJson(configPath, 'CAPTURE_CONFIG_UNAVAILABLE', MAX_INPUT_BYTES));
}

function loadMonitorSubscriptions(monitorConfigPath, requestedIds) {
  const monitor = validateMonitorConfig(readPrivateJson(monitorConfigPath, 'MONITOR_CONFIG_UNAVAILABLE', MAX_INPUT_BYTES));
  const byId = new Map(monitor.subscriptions.map((entry) => [entry.subscriptionId, entry]));
  return requestedIds.map((id) => {
    const subscription = byId.get(id);
    if (!subscription) throw new CaptureError('CAPTURE_SUBSCRIPTION_MISSING', 'A capture subscription is absent from the monitor allowlist.');
    return subscription;
  });
}

function validTimestamp(value) {
  return typeof value === 'string' && !Number.isNaN(new Date(value).getTime());
}

function loadState(statePath, config) {
  const state = plainObject(readPrivateJson(statePath, 'CAPTURE_NOT_SEEDED'), 'CAPTURE_STATE_INVALID');
  if (state.schemaVersion !== STATE_VERSION || state.configFingerprint !== fingerprint(config)
    || !validTimestamp(state.seededAt) || !validTimestamp(state.lastSuccessfulCaptureAt)
    || !(state.lastErrorCode === null || typeof state.lastErrorCode === 'string')
    || state.cursors === null || typeof state.cursors !== 'object' || Array.isArray(state.cursors)) {
    throw new CaptureError('CAPTURE_STATE_INVALID', 'The WhatsApp capture state is invalid or does not match its config.');
  }
  const expected = [...config.subscriptions].sort();
  const actual = Object.keys(state.cursors).sort();
  if (expected.join(',') !== actual.join(',')) throw new CaptureError('CAPTURE_STATE_INVALID', 'Capture cursors do not match the configured subscriptions.');
  const unavailable = state.unavailableSubscriptionIds ?? [];
  if (!Array.isArray(unavailable) || new Set(unavailable).size !== unavailable.length
    || unavailable.some((id) => !expected.includes(id))
    || !(state.lastPartialCaptureAt == null || validTimestamp(state.lastPartialCaptureAt))) {
    throw new CaptureError('CAPTURE_STATE_INVALID', 'The WhatsApp capture failure state is invalid.');
  }
  for (const cursor of Object.values(state.cursors)) {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new CaptureError('CAPTURE_STATE_INVALID', 'A capture cursor is invalid.');
  }
  return state;
}

export function configureCapture({ config, configPath, replace = false }) {
  const validated = validateCaptureConfig(config);
  if (existsSync(configPath) && !replace) {
    const current = loadConfig(configPath);
    if (JSON.stringify(current) !== JSON.stringify(validated)) {
      throw new CaptureError('CAPTURE_CONFIG_EXISTS', 'A different capture configuration already exists; explicit replacement is required.');
    }
    return current;
  }
  writePrivateJson(configPath, validated);
  return validated;
}

export function seedCapture({ configPath, statePath, initialCursors, now = () => new Date().toISOString() }) {
  const config = loadConfig(configPath);
  const input = plainObject(initialCursors, 'CAPTURE_SEED_INVALID');
  if (Object.keys(input).sort().join(',') !== [...config.subscriptions].sort().join(',')) {
    throw new CaptureError('CAPTURE_SEED_INVALID', 'Initial cursors must name every capture subscription exactly once.');
  }
  for (const value of Object.values(input)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new CaptureError('CAPTURE_SEED_INVALID', 'Initial cursors must be non-negative integers.');
  }
  const timestamp = new Date(now()).toISOString();
  const state = {
    schemaVersion: STATE_VERSION,
    configFingerprint: fingerprint(config),
    seededAt: timestamp,
    lastSuccessfulCaptureAt: timestamp,
    cursors: input,
    lastErrorCode: null,
  };
  writePrivateJson(statePath, state);
  return state;
}

function safeDestination(config) {
  const destination = path.resolve(config.destinationRoot, config.destinationRelativeDirectory);
  const relative = path.relative(config.destinationRoot, destination);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new CaptureError('CAPTURE_DESTINATION_INVALID', 'Capture destination escaped its repository.');
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  const resolved = realpathSync(destination);
  if (!resolved.startsWith(`${config.destinationRoot}${path.sep}`)) throw new CaptureError('CAPTURE_DESTINATION_INVALID', 'Capture destination escaped its repository.');
  return resolved;
}

function localDate(timestamp, timeZone) {
  const date = timestamp === null ? new Date() : new Date(timestamp);
  if (Number.isNaN(date.getTime())) return new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function extensionFor(media) {
  const extension = media?.localPath ? path.extname(media.localPath).toLowerCase() : '';
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '.bin';
}

function captureMedia({ destination, subscriptionId, message, date }) {
  if (!message.media) return null;
  const projected = {
    kind: message.media.kind,
    availableAtCapture: false,
    fileSize: message.media.fileSize,
    durationSeconds: message.media.durationSeconds,
    title: message.media.title,
  };
  if (!message.media.available || !message.media.localPath) return projected;
  const sourceInfo = statSync(message.media.localPath);
  if (!sourceInfo.isFile()) throw new CaptureError('CAPTURE_MEDIA_INVALID', 'A WhatsApp media source is no longer a regular file.');
  const mediaDir = path.join(destination, 'media', date);
  mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
  const digest = createHash('sha256').update(`${subscriptionId}\0${message.messageId}`, 'utf8').digest('hex').slice(0, 24);
  const filename = `${digest}${extensionFor(message.media)}`;
  const target = path.join(mediaDir, filename);
  if (!existsSync(target)) {
    copyFileSync(message.media.localPath, target);
    chmodSync(target, 0o600);
  }
  const bytes = readFileSync(target);
  return {
    ...projected,
    availableAtCapture: true,
    artifact: path.posix.join('media', date, filename),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    capturedFileSize: bytes.length,
  };
}

function appendEvents(filePath, events) {
  const current = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
  const ids = new Set(current.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line).captureId; } catch { throw new CaptureError('CAPTURE_ARTIFACT_INVALID', 'An existing WhatsApp inbox file is invalid JSONL.'); }
  }));
  const additions = events.filter((event) => !ids.has(event.captureId));
  if (additions.length === 0) return 0;
  const next = `${current}${additions.map((event) => JSON.stringify(event)).join('\n')}\n`;
  const temporary = `${filePath}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, next, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(temporary, filePath);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return additions.length;
}

function persistBatch({ config, subscription, messages, capturedAt }) {
  const destination = safeDestination(config);
  const byDate = new Map();
  for (const message of messages) {
    const date = localDate(message.timestamp, config.timeZone);
    const captureId = createHash('sha256')
      .update(`${subscription.subscriptionId}\0${message.messageId}\0${message.localSequence}`, 'utf8').digest('hex');
    const event = {
      schemaVersion: 1,
      captureId,
      capturedAt,
      subscriptionId: subscription.subscriptionId,
      sourceLabel: subscription.displayName,
      sourceTimestamp: message.timestamp,
      messageId: message.messageId,
      localSequence: message.localSequence,
      direction: message.direction,
      sender: message.sender,
      text: message.text,
      textTruncated: message.textTruncated,
      media: captureMedia({ destination, subscriptionId: subscription.subscriptionId, message, date }),
      evidenceStatus: 'raw_automated_capture_unreviewed',
      coverage: 'messages retained in the native local store after the saved per-chat cursor; deleted or unsynced messages remain unproven',
    };
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(event);
  }
  let written = 0;
  for (const [date, events] of byDate) written += appendEvents(path.join(destination, `${date}.jsonl`), events);
  return written;
}

export async function runCapture({
  configPath, statePath, lockPath, monitorConfigPath,
  readAfter = readLocalChatAfter, now = () => new Date().toISOString(),
}) {
  const release = acquireProcessLock(lockPath);
  if (release === null) return { status: 'BUSY', code: 'CAPTURE_ALREADY_RUNNING' };
  try {
    const config = loadConfig(configPath);
    const subscriptions = loadMonitorSubscriptions(monitorConfigPath, config.subscriptions);
    let state = loadState(statePath, config);
    let capturedMessageCount = 0;
    const unavailableSubscriptionIds = [];
    for (const subscription of subscriptions) {
      let cursor = state.cursors[subscription.subscriptionId];
      while (true) {
        let page;
        try {
          page = await readAfter({ ...subscription.selector, afterLocalSequence: cursor, limit: BATCH_SIZE });
        } catch (error) {
          if (!(error instanceof LocalStoreError) || error.code !== 'CHAT_NOT_FOUND') throw error;
          unavailableSubscriptionIds.push(subscription.subscriptionId);
          break;
        }
        const capturedAt = new Date(now()).toISOString();
        capturedMessageCount += persistBatch({ config, subscription, messages: page.messages, capturedAt });
        if (page.nextLocalSequence !== cursor) {
          cursor = page.nextLocalSequence;
          state = { ...state, cursors: { ...state.cursors, [subscription.subscriptionId]: cursor } };
          writePrivateJson(statePath, state);
        }
        if (!page.hasMore) break;
      }
    }
    const covered = unavailableSubscriptionIds.length === 0;
    const partial = !covered && unavailableSubscriptionIds.length < subscriptions.length;
    const completedAt = new Date(now()).toISOString();
    writePrivateJson(statePath, {
      ...state,
      lastSuccessfulCaptureAt: covered ? completedAt : state.lastSuccessfulCaptureAt,
      lastPartialCaptureAt: partial ? completedAt : null,
      unavailableSubscriptionIds,
      lastErrorCode: covered ? null : 'CHAT_NOT_FOUND',
    });
    if (covered) return { status: 'OK', code: 'CAPTURE_OK', capturedMessageCount };
    return {
      status: partial ? 'PARTIAL' : 'BLOCKED',
      code: partial ? 'CAPTURE_PARTIAL' : 'CHAT_NOT_FOUND',
      capturedMessageCount,
      unavailableSubscriptionIds,
    };
  } catch (error) {
    try {
      const config = loadConfig(configPath);
      const state = loadState(statePath, config);
      writePrivateJson(statePath, {
        ...state, lastErrorCode: error?.code || 'CAPTURE_FAILED', unavailableSubscriptionIds: [], lastPartialCaptureAt: null,
      });
    } catch { /* preserve the primary failure */ }
    throw error;
  } finally {
    release();
  }
}

function delay(milliseconds) { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }

export async function watchCapture({ paths, run = runCapture, sleep = delay, maxIterations = Number.POSITIVE_INFINITY }) {
  let lastReportedCode = null;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    try {
      const result = await run(paths);
      const incomplete = result?.status === 'PARTIAL' || result?.status === 'BLOCKED';
      if (incomplete && result.code !== lastReportedCode) {
        process.stderr.write(`${JSON.stringify({ status: result.status, code: result.code })}\n`);
      }
      lastReportedCode = incomplete ? result.code : null;
    } catch (error) {
      const code = error?.code || 'CAPTURE_FAILED';
      if (code !== lastReportedCode) process.stderr.write(`${JSON.stringify({ status: 'BLOCKED', code })}\n`);
      lastReportedCode = code;
    }
    if (iteration + 1 < maxIterations) await sleep(15_000);
  }
}

function escapeXml(value) { return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); }

export function renderCaptureLaunchAgent({ nodePath, scriptPath, stdoutPath, stderrPath }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${CAPTURE_LABEL}</string>
<key>ProgramArguments</key><array><string>${escapeXml(nodePath)}</string><string>${escapeXml(scriptPath)}</string><string>whatsapp</string><string>capture</string><string>watch</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>15</integer><key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${escapeXml(stdoutPath)}</string>
<key>StandardErrorPath</key><string>${escapeXml(stderrPath)}</string>
</dict></plist>\n`;
}

function runLaunchctl(args) { return spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 10_000 }); }

export function installCaptureLaunchAgent(paths, options = {}) {
  const launchctl = options.runLaunchctl || runLaunchctl;
  const config = loadConfig(paths.configPath);
  loadState(paths.statePath, config);
  loadMonitorSubscriptions(paths.monitorConfigPath, config.subscriptions);
  const plist = renderCaptureLaunchAgent({
    nodePath: process.execPath,
    scriptPath: path.join(REPOSITORY_ROOT, 'bin', 'local-automation.mjs'),
    stdoutPath: paths.stdoutPath,
    stderrPath: paths.stderrPath,
  });
  writePrivateText(paths.plistPath, plist, 0o600);
  const domain = `gui/${process.getuid()}`;
  const service = `${domain}/${CAPTURE_LABEL}`;
  if (launchctl(['print', service]).status === 0) launchctl(['bootout', service]);
  const installed = launchctl(['bootstrap', domain, paths.plistPath]);
  if (installed.status !== 0 || launchctl(['print', service]).status !== 0) {
    throw new CaptureError('CAPTURE_LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not retain the WhatsApp capture worker.');
  }
  return safeCaptureStatus(paths);
}

export function safeCaptureStatus(paths) {
  const config = loadConfig(paths.configPath);
  const state = loadState(paths.statePath, config);
  const ageSeconds = Math.max(0, Math.round((Date.now() - new Date(state.lastSuccessfulCaptureAt).getTime()) / 1000));
  const revision = spawnSync('/usr/bin/git', ['-C', REPOSITORY_ROOT, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'],
  }).stdout?.trim() || null;
  const unavailableSubscriptionIds = state.unavailableSubscriptionIds ?? [];
  const healthy = ageSeconds <= 45 && state.lastErrorCode === null && unavailableSubscriptionIds.length === 0;
  const partial = unavailableSubscriptionIds.length > 0 && unavailableSubscriptionIds.length < config.subscriptions.length;
  const blocked = unavailableSubscriptionIds.length === config.subscriptions.length;
  return {
    status: healthy ? 'READY' : partial ? 'PARTIAL' : blocked ? 'BLOCKED' : 'STALE',
    code: healthy ? 'CAPTURE_READY' : partial ? 'CAPTURE_PARTIAL' : blocked ? 'CAPTURE_BLOCKED' : 'CAPTURE_STALE',
    label: CAPTURE_LABEL,
    sinkId: config.sinkId,
    subscriptions: config.subscriptions,
    intervalSeconds: config.pollIntervalSeconds,
    lastSuccessfulCaptureAt: state.lastSuccessfulCaptureAt,
    lastPartialCaptureAt: state.lastPartialCaptureAt ?? null,
    unavailableSubscriptionIds,
    heartbeatAgeSeconds: ageSeconds,
    healthy,
    lastError: state.lastErrorCode,
    runtimeVersion: RUNTIME_VERSION,
    runtimeRevision: /^[a-f0-9]{40}$/.test(revision) ? revision : null,
  };
}

function readStdinJson() {
  const input = readFileSync(0);
  if (input.length > MAX_INPUT_BYTES) throw new CaptureError('INPUT_TOO_LARGE', 'The structured input is too large.');
  try { return JSON.parse(input.toString('utf8')); } catch { throw new CaptureError('INVALID_JSON', 'Expected one valid JSON object on stdin.'); }
}

function printJson(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }

export async function captureMain(argv) {
  const paths = defaultCapturePaths();
  const command = argv[0];
  if (command === 'configure') {
    const config = configureCapture({ config: readStdinJson(), configPath: paths.configPath, replace: argv.includes('--replace') });
    printJson({ status: 'CONFIGURED', code: 'CAPTURE_CONFIGURED', subscriptionCount: config.subscriptions.length }); return;
  }
  if (command === 'seed') {
    const state = seedCapture({ configPath: paths.configPath, statePath: paths.statePath, initialCursors: readStdinJson() });
    printJson({ status: 'SEEDED', code: 'CAPTURE_SEEDED', seededAt: state.seededAt }); return;
  }
  if (command === 'run') {
    const result = await runCapture(paths);
    if (result.status === 'PARTIAL' || result.status === 'BLOCKED') process.exitCode = 1;
    printJson(result);
    return;
  }
  if (command === 'watch') { await watchCapture({ paths }); return; }
  if (command === 'status') { printJson(safeCaptureStatus(paths)); return; }
  if (command === 'install') { printJson({ ...installCaptureLaunchAgent(paths), installed: true }); return; }
  throw new CaptureError('UNKNOWN_CAPTURE_COMMAND', 'Use capture configure, seed, run, watch, status, or install.');
}
