import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../core/errors.mjs';
import { acquireProcessLock, ensurePrivateDirectory, readPrivateJson, writePrivateJson, writePrivateText } from '../core/private-state.mjs';
import { defaultSupervisorPaths, doctorSupervisor, loadSupervisorConfig, runSupervisor, safeSupervisorCode,
  supervisorStatus, validateSupervisorConfigChange } from './manager.mjs';

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LABEL = 'org.localautomation.local-automation.supervisor';
const writeJson = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

function escapeXml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

export function renderSupervisorLaunchAgent({ nodePath, scriptPath, repositoryRoot, stdoutPath, stderrPath }) {
  for (const value of [nodePath, scriptPath, repositoryRoot, stdoutPath, stderrPath]) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) {
      throw new AutomationError('INVALID_LAUNCH_AGENT', 'A supervisor LaunchAgent path is invalid.');
    }
  }
  const args = [nodePath, scriptPath, 'supervisor', 'watch'];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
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
  if (existsSync(file) && !lstatSync(file).isFile()) throw new AutomationError('SUPERVISOR_LOG_UNSAFE', 'A supervisor log path is unsafe.');
  const descriptor = openSync(file, 'a', 0o600);
  closeSync(descriptor);
  chmodSync(file, 0o600);
}

export async function installSupervisorLaunchAgent(paths = defaultSupervisorPaths(), {
  launchctl = (args) => spawnSync('/bin/launchctl', args, { shell: false, encoding: 'utf8', timeout: 10000 }),
  pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  nodePath = process.execPath, repositoryRoot = REPOSITORY_ROOT, uid = process.getuid(), doctor = doctorSupervisor,
} = {}) {
  const checked = await doctor({ paths });
  if (!checked.healthy) throw new AutomationError('SUPERVISOR_DOCTOR_FAILED', 'Supervisor targets must pass doctor before installation.');
  const plist = renderSupervisorLaunchAgent({ nodePath, repositoryRoot,
    scriptPath: path.join(repositoryRoot, 'bin', 'local-automation.mjs'), stdoutPath: paths.stdoutPath, stderrPath: paths.stderrPath });
  privateLog(paths.stdoutPath);
  privateLog(paths.stderrPath);
  const domain = `gui/${uid}`;
  const service = `${domain}/${LABEL}`;
  const registered = launchctl(['print', service]).status === 0;
  writePrivateText(paths.plistPath, plist);
  if (registered && launchctl(['bootout', service]).status !== 0 && launchctl(['print', service]).status === 0) {
    throw new AutomationError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not stop the previous supervisor.');
  }
  let installed;
  for (let attempt = 0; attempt < 20; attempt++) {
    installed = launchctl(['bootstrap', domain, paths.plistPath]);
    if (installed.status === 0) break;
    if (attempt < 19) pause(250);
  }
  if (installed?.status !== 0 || launchctl(['print', service]).status !== 0) {
    throw new AutomationError('LAUNCH_AGENT_INSTALL_FAILED', 'launchd did not retain the supervisor.');
  }
  return { schemaVersion: 1, status: 'installed', code: 'SUPERVISOR_INSTALLED', label: LABEL, targetCount: checked.targetCount };
}

function readHealth(paths) {
  if (!existsSync(paths.healthPath)) return null;
  const value = readPrivateJson(paths.healthPath, 'SUPERVISOR_HEALTH_INVALID', 4096);
  const date = (v) => v === null || (typeof v === 'string' && Number.isFinite(Date.parse(v)));
  if (!value || Object.keys(value).sort().join(',') !== 'consecutiveFailures,lastAttemptAt,lastErrorCode,lastSuccessAt,schemaVersion'
      || value.schemaVersion !== 1 || !Number.isSafeInteger(value.consecutiveFailures) || value.consecutiveFailures < 0
      || !date(value.lastAttemptAt) || !date(value.lastSuccessAt)
      || !(value.lastErrorCode === null || safeSupervisorCode({ code: value.lastErrorCode }, '') === value.lastErrorCode)) {
    throw new AutomationError('SUPERVISOR_HEALTH_INVALID', 'The supervisor health record is invalid.');
  }
  return value;
}

export async function watchSupervisor({ paths = defaultSupervisorPaths(), run = runSupervisor, sleep = delay,
  now = Date.now, signal, write = writeJson } = {}) {
  loadSupervisorConfig(paths);
  const release = acquireProcessLock(paths.watchLockPath);
  if (!release) throw new AutomationError('SUPERVISOR_WATCH_BUSY', 'The supervisor watcher is already running.');
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    let health = readHealth(paths);
    let lastMessage = null;
    while (!controller.signal.aborted) {
      const lastAttemptAt = new Date(now()).toISOString();
      let result;
      let intervalSeconds = 60;
      let code = null;
      try {
        const config = loadSupervisorConfig(paths);
        intervalSeconds = config.intervalSeconds;
        // The run reads configuration after taking its lock, so a replacement cannot race dispatch.
        result = await run({ paths, now });
        code = result.targets.find((target) => target.lastErrorCode !== null)?.lastErrorCode ?? null;
      } catch (error) {
        code = safeSupervisorCode(error, 'SUPERVISOR_RUN_FAILED');
        result = { schemaVersion: 1, status: 'blocked', code, healthy: false };
      }
      health = { schemaVersion: 1, lastAttemptAt, lastSuccessAt: code === null ? new Date(now()).toISOString() : health?.lastSuccessAt ?? null,
        consecutiveFailures: code === null ? 0 : Math.min(1000, (health?.consecutiveFailures ?? 0) + 1), lastErrorCode: code };
      writePrivateJson(paths.healthPath, health);
      const message = { status: result.status, code: result.code, healthy: result.healthy,
        incidentCount: result.incidentCount ?? null, activeCount: result.activeCount ?? null,
        completedCount: result.completedCount ?? null, supersededCount: result.supersededCount ?? null,
        queuedCount: result.queuedCount ?? null, blockedCount: result.blockedCount ?? null, uncertainCount: result.uncertainCount ?? null,
        heldCount: result.heldCount ?? null,
        targets: result.targets?.map(({ id, lastErrorCode }) => ({ id, lastErrorCode })) ?? [] };
      const signature = JSON.stringify(message);
      if (signature !== lastMessage && (result.status !== 'idle' || lastMessage !== null)) write({ ...message, watcher: health });
      lastMessage = signature;
      const waitMs = code === null ? intervalSeconds * 1000 : Math.min(300000, intervalSeconds * 1000 * 2 ** Math.min(4, health.consecutiveFailures - 1));
      try { await sleep(waitMs, undefined, { signal: controller.signal }); }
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
  const chunks = [];
  let size = 0;
  for (;;) {
    const buffer = Buffer.alloc(8192);
    const count = readSync(0, buffer, 0, buffer.length, null);
    if (count === 0) break;
    size += count;
    if (size > 65536) throw new AutomationError('SUPERVISOR_CONFIG_TOO_LARGE', 'The supervisor configuration is too large.');
    chunks.push(buffer.subarray(0, count));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new AutomationError('SUPERVISOR_CONFIG_JSON_INVALID', 'Expected one supervisor configuration object on stdin.'); }
}

export async function supervisorMain(argv = [], { paths = defaultSupervisorPaths(), readInput = stdinJson, write = writeJson,
  run = runSupervisor, doctor = doctorSupervisor, watch = watchSupervisor, install = installSupervisorLaunchAgent } = {}) {
  const [command, ...rest] = argv;
  if (command === 'configure' && (rest.length === 0 || (rest.length === 1 && rest[0] === '--replace'))) {
    const release = acquireProcessLock(paths.lockPath);
    if (!release) throw new AutomationError('SUPERVISOR_BUSY', 'The supervisor is already running.');
    try {
      if (existsSync(paths.configPath) && rest[0] !== '--replace') {
        throw new AutomationError('SUPERVISOR_ALREADY_CONFIGURED', 'The supervisor configuration already exists; replacement must be explicit.');
      }
      const config = validateSupervisorConfigChange(paths, readInput());
      writePrivateJson(paths.configPath, config);
      write({ schemaVersion: 1, status: 'configured', code: 'SUPERVISOR_CONFIGURED', targetCount: config.targets.length });
    } finally { release(); }
    return;
  }
  if (rest.length !== 0) throw new AutomationError('SUPERVISOR_COMMAND_INVALID', 'The supervisor command arguments are invalid.');
  if (command === 'status') { write({ ...supervisorStatus(paths), watcher: readHealth(paths) }); return; }
  if (command === 'doctor') { write(await doctor({ paths })); return; }
  if (command === 'run') { write(await run({ paths })); return; }
  if (command === 'watch') { await watch({ paths, write }); return; }
  if (command === 'install') { write(await install(paths)); return; }
  throw new AutomationError('SUPERVISOR_COMMAND_INVALID', 'Specify supervisor configure [--replace], doctor, status, run, watch, or install.');
}
