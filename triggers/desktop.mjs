import { execFileSync, spawnSync } from 'node:child_process';

import { findExecutable } from '../agents/claude-agent.mjs';

const CLAUDE_DESKTOP = 'com.anthropic.claudefordesktop';
const HANDOFF_TIMEOUT_MS = 30_000;
const FOCUS_WATCH_STEPS = 8;
const FOCUS_WATCH_STEP_MS = 500;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// `lsappinfo` needs no automation permission, unlike asking System Events.
export function frontmostBundleId(execImpl = execFileSync) {
  try {
    const asn = execImpl('lsappinfo', ['front'], { encoding: 'utf8', timeout: 5000 }).trim();
    if (!/^ASN:[0-9a-fx-]+:$/i.test(asn)) return null;
    const info = execImpl('lsappinfo', ['info', '-only', 'bundleid', asn], { encoding: 'utf8', timeout: 5000 });
    return /"CFBundleIdentifier"="([^"]+)"/.exec(info)?.[1] ?? /bundleID="([^"]+)"/.exec(info)?.[1] ?? null;
  } catch {
    return null;
  }
}

// Opens a finished Claude Code session in the Claude desktop app, so it shows in the
// sidebar like any chat. `--desktop` refuses to run without a terminal, hence `script`.
// Opening a new session brings Claude to the front (tested 2026-12-08), so the app
// that was in front gets focus back.
export function handOffToDesktop(sessionId, cwd, {
  spawnImpl = spawnSync, front = frontmostBundleId, wait = sleep, claude = findExecutable('claude'),
} = {}) {
  if (!claude) return { ok: false, code: 'CLAUDE_NOT_FOUND' };
  const before = front();
  const result = spawnImpl('script', ['-q', '/dev/null', claude, '--desktop', '--resume', sessionId], {
    cwd, stdio: 'ignore', timeout: HANDOFF_TIMEOUT_MS,
  });
  const ok = !result.error && result.status === 0;
  let refocused = false;
  if (before && before !== CLAUDE_DESKTOP) {
    for (let step = 0; step < FOCUS_WATCH_STEPS; step += 1) {
      wait(FOCUS_WATCH_STEP_MS);
      if (front() === CLAUDE_DESKTOP) {
        spawnImpl('open', ['-b', before], { stdio: 'ignore', timeout: 10_000 });
        refocused = true;
        break;
      }
    }
  }
  return ok ? { ok: true, refocused } : { ok: false, code: 'CLAUDE_HANDOFF_FAILED', refocused };
}

// Arguments, not script text, so a repository name can never become AppleScript.
export function notify(title, message, { spawnImpl = spawnSync } = {}) {
  spawnImpl('osascript', ['-e', 'on run argv', '-e',
    'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run',
    title.slice(0, 80), message.slice(0, 200)], { stdio: 'ignore', timeout: 10_000 });
}
