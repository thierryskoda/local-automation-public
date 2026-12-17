import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AutomationError } from '../core/errors.mjs';
import { ensurePrivateDirectory } from '../core/private-state.mjs';
import { findExecutable } from '../agents/claude-agent.mjs';
import { dryRun, fire, loadTriggers, setTriggers, status, tick, triggerPaths } from './runner.mjs';

export const LAUNCH_AGENT_LABEL = 'org.localautomation.local-automation.triggers';
const CLI = fileURLToPath(new URL('../bin/local-automation.mjs', import.meta.url));
const MAX_CONFIG_BYTES = 128 * 1024;

function xml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// One background job for every trigger: launchd runs one tick a minute.
// The PATH entry survives Homebrew upgrades; process.execPath points into a versioned Cellar folder.
export function launchAgentPlist({ node = findExecutable('node') || process.execPath, cli = CLI, dir = triggerPaths().dir } = {}) {
  const log = path.join(dir, 'tick.log');
  const searchPath = [path.dirname(node), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    .filter((entry, index, all) => all.indexOf(entry) === index).join(':');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LAUNCH_AGENT_LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${xml(node)}</string>
		<string>${xml(cli)}</string>
		<string>triggers</string>
		<string>tick</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>${xml(searchPath)}</string>
	</dict>
	<key>StartInterval</key>
	<integer>60</integer>
	<key>RunAtLoad</key>
	<true/>
	<key>StandardOutPath</key>
	<string>${xml(log)}</string>
	<key>StandardErrorPath</key>
	<string>${xml(log)}</string>
	<key>WorkingDirectory</key>
	<string>${xml(path.dirname(path.dirname(cli)))}</string>
</dict>
</plist>
`;
}

function plistPath() {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
}

function launchctl(args) {
  return spawnSync('launchctl', args, { encoding: 'utf8' });
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export async function triggersMain(args) {
  const [command, ...rest] = args;
  const paths = triggerPaths();
  if (command === 'tick' && rest.length === 0) {
    const summary = await tick({ paths });
    // Quiet minutes stay out of the log; state.json holds the heartbeat.
    if (summary.status !== 'OK' || summary.started || summary.finished || summary.errors) {
      process.stdout.write(`${new Date().toISOString()} ${JSON.stringify(summary)}\n`);
    }
    return;
  }
  if (command === 'status' && rest.length === 0) { print(status({ paths })); return; }
  if (command === 'dry-run' && rest.length === 0) { print(await dryRun({ paths })); return; }
  if (command === 'fire' && rest.length === 2) { print(await fire({ paths, triggerId: rest[0], url: rest[1] })); return; }
  if (command === 'config' && rest[0] === 'show' && rest.length === 1) { print(loadTriggers(paths)); return; }
  if (command === 'config' && rest[0] === 'set' && rest.length === 2) {
    const raw = readFileSync(rest[1]);
    if (raw.length > MAX_CONFIG_BYTES) throw new AutomationError('TRIGGERS_CONFIG_INVALID', 'The triggers file is too large.');
    let config;
    try { config = JSON.parse(raw.toString('utf8')); }
    catch { throw new AutomationError('TRIGGERS_CONFIG_INVALID', 'The triggers file is not JSON.'); }
    setTriggers(paths, config);
    print({ status: 'OK', installed: paths.config, triggers: config.triggers.map((trigger) => trigger.id) });
    return;
  }
  if (command === 'launchagent' && rest.length === 1 && ['print', 'install', 'remove'].includes(rest[0])) {
    const target = plistPath();
    const domain = `gui/${process.getuid()}`;
    if (rest[0] === 'print') { process.stdout.write(launchAgentPlist()); return; }
    if (rest[0] === 'install') {
      if (!loadTriggers(paths)) throw new AutomationError('TRIGGERS_CONFIG_MISSING', 'Install a triggers file before the background job.');
      ensurePrivateDirectory(paths.dir);
      writeFileSync(target, launchAgentPlist(), { mode: 0o644 });
      launchctl(['bootout', `${domain}/${LAUNCH_AGENT_LABEL}`]);
      const loaded = launchctl(['bootstrap', domain, target]);
      if (loaded.status !== 0) throw new AutomationError('LAUNCH_AGENT_FAILED', 'launchd did not load the triggers job.');
      print({ status: 'OK', installed: target, label: LAUNCH_AGENT_LABEL });
      return;
    }
    launchctl(['bootout', `${domain}/${LAUNCH_AGENT_LABEL}`]);
    if (existsSync(target)) unlinkSync(target);
    print({ status: 'OK', removed: target });
    return;
  }
  throw new AutomationError('UNKNOWN_ARGUMENT',
    'Use triggers tick, status, dry-run, fire TRIGGER_ID PR_URL, config show, config set FILE, or launchagent print|install|remove.');
}
