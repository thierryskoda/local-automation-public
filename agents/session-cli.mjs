import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import { AutomationError } from '../core/errors.mjs';
import { DEFAULT_SESSION_DIR, listSessionRuns, recordEvidenceDelivery, reviewSessionRun,
  repairEphemeralRun, sessionEvidencePage, SessionRecorder } from './session-records.mjs';
import { importSessionHistory } from './session-history.mjs';

async function print(value) {
  await new Promise((resolve, reject) => process.stdout.write(JSON.stringify(value) + '\n',
    (error) => error ? reject(error) : resolve()));
}

// The Python launchers keep their timeout/process-group ownership. This adapter
// captures the mechanical stream and never interprets source-authored commands.
export async function recordCliProcess(kind, sourceId, cwd, command, { root = DEFAULT_SESSION_DIR, ownsProcessGroup = false } = {}) {
  if (!['github-mention', 'cursor-routine'].includes(kind) || !sourceId
      || !path.isAbsolute(cwd) || !command.length || command.some((arg) => typeof arg !== 'string') || !ownsProcessGroup) {
    throw new AutomationError('SESSION_EXEC_INVALID', 'A session process needs a known launcher, source, workspace and argument array.');
  }
  const recorder = new SessionRecorder({ root, context: { operation: kind, sourceId, cwd } });
  const prompt = readFileSync(0, 'utf8');
  recorder.event('prompt', { text: prompt });
  const args = [...command];
  if (kind === 'cursor-routine') {
    const format = args.indexOf('--output-format');
    if (format < 0 || args[format + 1] !== 'json') {
      throw new AutomationError('SESSION_EXEC_INVALID', 'The Cursor adapter requires its existing JSON result contract.');
    }
    args[format + 1] = 'stream-json';
    const partial = args.indexOf('--stream-partial-output');
    if (partial >= 0) args.splice(partial, 1);
  }
  let terminal = false;
  let finalResult = null;
  const child = spawn(args[0], args.slice(1), { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let recordingError = false;
  const capture = (write) => {
    if (recordingError) return;
    try { write(); }
    catch {
      recordingError = true;
      // Both Python owners start this wrapper as a new process-group leader.
      // Kill that entire owned group: stopping only the CLI leaves its tools alive.
      try {
        recorder.manifest.errorCode = 'SESSION_RECORDING_FAILED';
        recorder.save();
      } catch { /* The original pre-launch bundle still identifies the interrupted run. */ }
      process.kill(-process.pid, 'SIGKILL');
    }
  };
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  const output = readline.createInterface({ input: child.stdout });
  const errors = readline.createInterface({ input: child.stderr });
  output.on('line', (line) => {
    let event;
    try { event = JSON.parse(line); } catch { event = { type: 'unparsed-output', text: line }; }
    capture(() => {
      if (/delta|\.updated$/i.test(event.type ?? '')) {
        recorder.event('cli-event', { type: event.type, contentOmitted: 'delta' });
      } else recorder.event('cli-event', event);
      const id = event.thread_id ?? event.session_id;
      if (typeof id === 'string') recorder.session(id);
    });
    if (event.type === 'result') { finalResult = event; terminal = true; }
    if (['turn.completed', 'turn.failed'].includes(event.type)) terminal = true;
    if (kind !== 'cursor-routine') process.stdout.write(line + '\n');
  });
  errors.on('line', (line) => capture(() => recorder.event('stderr', { text: line })));
  const outcome = await new Promise((resolve) => {
    child.on('error', () => resolve({ code: 1, signal: null, errorCode: 'SESSION_PROCESS_START_FAILED' }));
    child.on('close', (code, signal) => resolve({ code: code ?? 1, signal }));
  });
  recorder.manifest.finishedAt = new Date().toISOString();
  recorder.manifest.archiveComplete = !recordingError && terminal && recorder.manifest.sessions.length > 0;
  for (const session of recorder.manifest.sessions) {
    session.complete = recorder.manifest.archiveComplete;
    session.outcome = outcome.code === 0 ? 'completed' : 'failed';
  }
  if (outcome.errorCode) recorder.manifest.errorCode = outcome.errorCode;
  if (recordingError) recorder.manifest.errorCode = 'SESSION_RECORDING_FAILED';
  if (outcome.signal) recorder.manifest.errorCode = 'SESSION_PROCESS_INTERRUPTED';
  recorder.event('process-exit', outcome);
  recorder.save();
  if (kind === 'cursor-routine' && finalResult) await print(finalResult);
  return recordingError ? 1 : outcome.code;
}

export async function sessionMain(args) {
  const [command, ...rest] = args;
  if (command === 'exec' && rest.length >= 6 && rest[0] === '--owns-process-group' && rest[4] === '--') {
    process.exitCode = await recordCliProcess(rest[1], rest[2], rest[3], rest.slice(5), { ownsProcessGroup: true });
    return;
  }
  if (command === 'import' && rest.length === 0) {
    await print(importSessionHistory());
    return;
  }
  if (command === 'repair-ephemeral' && rest.length === 1) {
    await print(repairEphemeralRun(rest[0]));
    return;
  }
  if (['list', 'pending'].includes(command) && (rest.length === 0 || (rest.length === 2 && rest[0] === '--since'))) {
    const since = rest.length ? rest[1] : null;
    const runs = listSessionRuns({ since });
    await print({ runs: command === 'pending' ? runs.filter((run) => !run.active && run.reviewState !== 'reviewed') : runs,
      ...(since ? { since } : {}),
      coverage: { total: runs.length, runningOrUnsettled: runs.filter((run) => run.active).length,
        reviewed: runs.filter((run) => run.reviewState === 'reviewed').length,
        limited: runs.filter((run) => run.reviewState === 'limited').length,
        pending: runs.filter((run) => !run.active && run.reviewState === 'pending').length } });
    return;
  }
  if (command === 'read' && [1, 2].includes(rest.length)) {
    const page = sessionEvidencePage(rest[0], rest.length === 2 ? Number(rest[1]) : 0);
    await print(page);
    recordEvidenceDelivery(page);
    return;
  }
  if (command === 'review' && rest.length === 1) {
    const receipt = reviewSessionRun(JSON.parse(readFileSync(rest[0], 'utf8')));
    await print({ runId: receipt.runId, coverage: receipt.coverage, reviewedAt: receipt.reviewedAt });
    return;
  }
  throw new AutomationError('UNKNOWN_ARGUMENT', 'Use sessions import, list [--since UTC_TIME], pending [--since UTC_TIME], read RUN_ID [PAGE], or review REPORT_FILE.');
}
