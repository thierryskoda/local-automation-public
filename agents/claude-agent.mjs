import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';

import { AutomationError } from '../core/errors.mjs';

// Claude Code has no app-server like Codex, so a fresh task is one `claude -p` run
// with a saved session ID. The session lands in ~/.claude/projects like any CLI
// session; the trigger runner hands it to the desktop app after it finishes.
export const CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const KILL_GRACE_MS = 10_000;
// After Claude exits, a process it left behind can hold its output open; wait this
// long for the output to close, then finish with what was read.
const EXIT_GRACE_MS = 5_000;
const MAX_STDOUT_LINE_BYTES = 8 * 1024 * 1024;
const STDERR_TAIL_BYTES = 4096;

export function findExecutable(name, searchPath = process.env.PATH || '') {
  for (const directory of searchPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next PATH entry.
    }
  }
  return null;
}

// Reads Claude's stream-json output and keeps only the final result message.
export function parseClaudeStream(lines) {
  let result = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message?.type === 'result') result = message;
  }
  return result;
}

function runClaude(spawnImpl, executable, args, { cwd, text, timeoutMs, exitGraceMs }) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(executable, args, { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = [];
    let pending = '';
    let stderrTail = '';
    let timedOut = false;
    let settled = false;
    let killTimer = null;
    let exitTimer = null;
    let exitCode = null;
    const killGroup = (signal) => {
      try { process.kill(-child.pid, signal); } catch { /* already gone */ }
    };
    // Claude runs in its own process group, so it would outlive this worker; stop it
    // with the worker so no unread run keeps going.
    const onWorkerStop = () => {
      killGroup('SIGTERM');
      process.exit(143);
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(killTimer);
      clearTimeout(exitTimer);
      process.off('SIGTERM', onWorkerStop);
      if (error) reject(error); else resolve(value);
    };
    const deadline = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS);
      killTimer.unref?.();
    }, timeoutMs) : null;
    process.on('SIGTERM', onWorkerStop);
    child.on('error', (error) => finish(new AutomationError('CLAUDE_START_FAILED',
      `Claude Code could not run (${error.code || 'error'}).`)));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      pending += chunk;
      if (Buffer.byteLength(pending) > MAX_STDOUT_LINE_BYTES) {
        // A single message this large is not a normal result; keep the stream moving.
        pending = '';
        return;
      }
      const parts = pending.split('\n');
      pending = parts.pop();
      lines.push(...parts);
      // Keep memory bounded on long sessions: only the result message matters.
      if (lines.length > 200) lines.splice(0, lines.length - 50);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES); });
    const conclude = (code) => {
      if (settled) return;
      if (pending) lines.push(pending);
      pending = '';
      if (timedOut) {
        finish(new AutomationError('CLAUDE_TURN_TIMEOUT', 'The Claude Code run passed its deadline and was stopped.'));
        return;
      }
      const result = parseClaudeStream(lines);
      if (!result || result.subtype !== 'success' || result.is_error || typeof result.result !== 'string') {
        const error = new AutomationError('CLAUDE_TURN_FAILED',
          `The Claude Code run ended without a successful result (exit ${code}).`);
        error.detail = stderrTail;
        finish(error);
        return;
      }
      finish(null, result);
    };
    child.on('exit', (code) => {
      exitCode = code;
      // Anything Claude started and left running goes with it.
      killGroup('SIGTERM');
      exitTimer = setTimeout(() => conclude(exitCode), exitGraceMs);
      exitTimer.unref?.();
    });
    child.on('close', (code) => conclude(code ?? exitCode));
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}

export function createClaudeAgent({
  spawnImpl = spawn,
  uuid = randomUUID,
  executable = null,
  exitGraceMs = EXIT_GRACE_MS,
} = {}) {
  return {
    // Same shape as the Codex agent's startThread, so the shared chat receipts work unchanged.
    async startThread({ cwd, name, text, model, reasoningEffort, timeoutMs = 0,
      onInvoking, onCreated, onTurnInvoking, onTurnStarted }) {
      if (reasoningEffort !== undefined && !CLAUDE_EFFORTS.has(reasoningEffort)) {
        throw new AutomationError('CLAUDE_EFFORT_UNSUPPORTED', 'Claude Code does not support that effort level.');
      }
      const binary = executable || findExecutable('claude');
      // Checked before invoking, so a missing CLI leaves the receipt safely pending.
      if (!binary) throw new AutomationError('CLAUDE_NOT_FOUND', 'Claude Code is not on PATH.');
      const sessionId = uuid();
      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--session-id', sessionId,
        // Nobody is watching: anything that would ask is denied instead of waiting forever.
        '--name', name, '--permission-mode', 'auto', '--permission-prompts', 'none',
        ...(model === undefined ? [] : ['--model', model]),
        ...(reasoningEffort === undefined ? [] : ['--effort', reasoningEffort])];
      onInvoking?.();
      onCreated?.(sessionId);
      onTurnInvoking?.();
      const running = runClaude(spawnImpl, binary, args, { cwd, text, timeoutMs, exitGraceMs });
      onTurnStarted?.(sessionId);
      const result = await running;
      if (result.session_id && result.session_id !== sessionId) {
        throw new AutomationError('CLAUDE_SESSION_MISMATCH', 'Claude Code reported a different session.');
      }
      return {
        threadId: sessionId, turnId: sessionId, reply: result.result,
        usage: result.usage ?? null, costUsd: result.total_cost_usd ?? null,
      };
    },
    async sendToThread() {
      throw new AutomationError('CHAT_POLICY_UNSUPPORTED', 'Claude chats are started fresh, never continued automatically.');
    },
  };
}
