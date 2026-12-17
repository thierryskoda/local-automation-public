import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { containsExpectedTurns, DEFAULT_SESSION_DIR, listSessionRuns, redact, SessionRecorder } from './session-records.mjs';
import { acquireProcessLock, readPrivateJson, writePrivateJson, writePrivateText } from '../core/private-state.mjs';
import { AutomationError } from '../core/errors.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const RUNTIME_ROOT = path.resolve(import.meta.dirname, '..');

function sourceFile(home, locator) {
  if (typeof locator !== 'string') throw new Error('unsafe native locator');
  locator = path.resolve(locator);
  const stores = ['sessions', 'archived_sessions'].map((store) => path.join(home, '.codex', store) + path.sep);
  if (!stores.some((store) => locator.startsWith(store))) throw new Error('unsafe native locator');
  const file = existsSync(locator) ? locator : locator + '.zst';
  const info = lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink()
      || !stores.some((store) => realpathSync(file).startsWith(realpathSync(store) + path.sep))) throw new Error('unsafe native source');
  return file;
}

function readSource(file) {
  return file.endsWith('.zst')
    ? execFileSync('zstd', ['-dcq', file], { maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' })
    : readFileSync(file, 'utf8');
}

function metadata(file) {
  let prefix;
  if (file.endsWith('.zst')) {
    // Only the metadata prefix is needed for lineage. A maxBuffer stop is
    // expected here; selected transcripts are decompressed and validated fully.
    prefix = spawnSync('zstd', ['-dcq', file], { maxBuffer: 256 * 1024, encoding: 'utf8' }).stdout;
  } else {
    const descriptor = openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(256 * 1024);
      prefix = buffer.subarray(0, readSync(descriptor, buffer, 0, buffer.length, 0)).toString('utf8');
    } finally { closeSync(descriptor); }
  }
  const end = prefix?.indexOf('\n') ?? -1;
  if (end < 0) throw new Error('native metadata unavailable');
  const first = JSON.parse(prefix.slice(0, end));
  if (first.type !== 'session_meta' || typeof first.payload?.id !== 'string') throw new Error('invalid metadata');
  return first.payload;
}

// Codex's read-only index selects its authoritative rollout, avoiding obsolete
// duplicate copies. Metadata supplies lineage for internal approval agents too;
// those agents are not present in Codex's ordinary spawn-edge table.
export function importSessionHistory({
  root = DEFAULT_SESSION_DIR, home = os.homedir(), runtimeRoot = RUNTIME_ROOT,
  receiptsDir = path.join(home, 'Library', 'Application Support', 'Local Automation', 'chats', 'receipts'),
} = {}) {
  const issues = [];
  const roots = new Map();
  const recorded = listSessionRuns({ root }).filter((run) => run.context.operation !== 'native-history');
  const targetByThread = new Map();
  for (const run of recorded) {
    for (const id of run.sessionIds) targetByThread.set(id, [...(targetByThread.get(id) ?? []), run]);
  }
  const alreadyRecorded = new Set(targetByThread.keys());
  if (existsSync(receiptsDir)) {
    for (const name of readdirSync(receiptsDir).sort().filter((name) => /^[a-f0-9]{32,64}\.json$/.test(name))) {
      const file = path.join(receiptsDir, name);
      try {
        const receipt = readPrivateJson(file, 'SESSION_RECEIPT_INVALID', 1024 * 1024);
        if (receipt.schema !== 'local-automation-chat/v1') throw new Error('unknown receipt');
        const threadId = receipt.threadId ?? 'receipt:' + receipt.key;
        if (!roots.has(threadId)) roots.set(threadId, []);
        roots.get(threadId).push({ receiptKey: receipt.key, eventId: receipt.eventId,
          workflow: receipt.workflow, profile: receipt.profile, state: receipt.state, errorCode: receipt.errorCode ?? null });
      } catch { issues.push({ source: file, reason: 'unreadable source receipt' }); }
    }
  }
  const codexRoot = path.join(home, '.codex');
  const index = readdirSync(codexRoot).filter((name) => /^state_\d+\.sqlite$/.test(name))
    .sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]))[0];
  if (!index) throw new AutomationError('SESSION_NATIVE_INDEX_UNAVAILABLE', 'The native Codex session index is unavailable.');
  const db = new DatabaseSync(path.join(codexRoot, index), { readOnly: true });
  let rows;
  let edges;
  try {
    rows = db.prepare('SELECT id, rollout_path, cwd, source FROM threads').all();
    edges = db.prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges').all();
  } finally { db.close(); }
  for (const row of rows) {
    if (row.cwd === runtimeRoot && !row.source.includes('subagent') && !alreadyRecorded.has(row.id) && !roots.has(row.id)) {
      roots.set(row.id, []);
    }
  }
  for (const run of recorded) for (const id of run.sessionIds) if (!roots.has(id)) roots.set(id, []);
  const related = new Set(roots.keys());
  for (let size = -1; size !== related.size;) {
    size = related.size;
    for (const edge of edges) if (related.has(edge.parent_thread_id)) related.add(edge.child_thread_id);
  }
  const workspaces = new Set([...rows.filter((row) => related.has(row.id)).map((row) => row.cwd),
    ...recorded.map((run) => run.context.cwd).filter(Boolean)]);
  const native = new Map();
  for (const row of rows.filter((row) => related.has(row.id) || (row.source.includes('subagent') && workspaces.has(row.cwd)))) {
    try {
      const file = sourceFile(home, row.rollout_path);
      const meta = metadata(file);
      if (meta.id !== row.id) throw new Error('native identity mismatch');
      native.set(row.id, { meta, file });
    } catch { issues.push({ source: row.id, reason: 'native metadata unavailable in the declared workspaces' }); }
  }
  let imported = 0;
  let unchanged = 0;
  const processedTargets = new Set();
  const work = [...roots].flatMap(([threadId, receipts]) => {
    const targets = targetByThread.get(threadId) ?? [];
    const legacyExists = existsSync(path.join(root, 'legacy-' + hash(threadId).slice(0, 32), 'manifest.json'));
    // A new continuation must not stop refreshing its pre-recorder history.
    const owners = [...targets, ...(legacyExists || targets.length === 0 ? [null] : [])];
    return owners.map((target) => ({ threadId, receipts, target }));
  });
  for (const { threadId, receipts, target } of work) {
    if (target && (target.active || processedTargets.has(target.id))) continue;
    if (target) processedTargets.add(target.id);
    const ids = new Set(target ? target.sessionIds : [threadId]);
    for (let count = -1; count !== ids.size;) {
      count = ids.size;
      for (const [id, source] of native) if (ids.has(source.meta.parent_thread_id)) ids.add(id);
      for (const edge of edges) if (ids.has(edge.parent_thread_id)) ids.add(edge.child_thread_id);
    }
    const previousTarget = target ? readPrivateJson(path.join(root, target.id, 'manifest.json'), 'SESSION_ARCHIVE_INVALID', 1024 * 1024) : null;
    const sources = [...ids].filter((id) => !previousTarget?.sessions.some((session) => session.id === id && session.complete))
      .map((id) => [id, native.get(id)]);
    if (target && sources.length === 0) { unchanged += 1; continue; }
    const content = new Map();
    for (const [id, source] of sources) {
      try { if (source) content.set(id, readSource(source.file)); }
      catch { issues.push({ source: id, reason: 'native transcript could not be decompressed or read' }); }
    }
    const sourceHash = hash(JSON.stringify(receipts) + '\n' + sources.map(([id]) =>
      id + ':' + (content.has(id) ? hash(content.get(id)) : 'missing')).join('\n'));
    const id = target?.id ?? 'legacy-' + hash(threadId).slice(0, 32);
    const directory = path.join(root, id);
    const release = acquireProcessLock(path.join(root, '.import-' + id + '.lock'));
    if (!release) { issues.push({ source: id, reason: 'history import already active' }); continue; }
    try {
      const manifestFile = path.join(directory, 'manifest.json');
      const previous = existsSync(manifestFile) ? readPrivateJson(manifestFile, 'SESSION_ARCHIVE_INVALID', 1024 * 1024) : null;
      if (previous?.sourceSha256 === sourceHash) { unchanged += 1; continue; }
      if (!previous) new SessionRecorder({ root, id, context: { operation: 'native-history', receipts } });
      const manifest = previous ?? readPrivateJson(manifestFile, 'SESSION_ARCHIVE_INVALID');
      if (!target) manifest.context = { operation: 'native-history', receipts, cwd: native.get(threadId)?.meta.cwd ?? null };
      manifest.sourceSha256 = sourceHash;
      manifest.pid = 0;
      if (!target) manifest.sessions = [];
      manifest.archiveComplete = target ? manifest.archiveComplete : true;
      manifest.nativeUnsettled = false;
      for (const [sessionId, source] of sources) {
        if (!source || !content.has(sessionId)) {
          if (!manifest.sessions.some((session) => session.id === sessionId)) {
            manifest.sessions.push({ id: sessionId, parentId: null, complete: false, errorCode: 'NATIVE_HISTORY_UNAVAILABLE' });
          }
          manifest.archiveComplete = false;
          continue;
        }
        const records = [];
        let parseError = false;
        for (const line of content.get(sessionId).split('\n').filter(Boolean)) {
          try { records.push(JSON.parse(line)); } catch { parseError = true; }
        }
        const lifecycle = records.filter((record) => record.type === 'event_msg'
          && ['task_started', 'task_complete', 'turn_aborted'].includes(record.payload?.type));
        const terminal = ['task_complete', 'turn_aborted'].includes(lifecycle.at(-1)?.payload?.type);
        const trace = 'threads/' + hash(sessionId) + '.jsonl';
        writePrivateText(path.join(directory, trace), records.map((record) => JSON.stringify(redact(record))).join('\n') + '\n');
        const previousSession = manifest.sessions.find((session) => session.id === sessionId);
        const terminalTurns = new Set(lifecycle.filter((record) =>
          ['task_complete', 'turn_aborted'].includes(record.payload.type)).map((record) => record.payload.turn_id));
        const expectedHistoryPresent = containsExpectedTurns(previousSession ?? {}, [...terminalTurns]);
        const complete = !parseError && terminal && expectedHistoryPresent;
        manifest.sessions = manifest.sessions.filter((session) => session.id !== sessionId);
        const importedSession = { ...previousSession, id: sessionId, parentId: source.meta.parent_thread_id ?? null, trace, complete,
          outcome: lifecycle.at(-1)?.payload?.type === 'turn_aborted' ? 'interrupted' : terminal ? 'completed' : 'unfinished',
          source: source.file, evidenceScope: 'native-thread-history' };
        if (!expectedHistoryPresent) importedSession.errorCode = 'EXPECTED_TURN_HISTORY_UNAVAILABLE';
        else if (complete) delete importedSession.errorCode;
        manifest.sessions.push(importedSession);
        manifest.archiveComplete &&= complete;
        if (!terminal && receipts.length === 0 && !target) manifest.nativeUnsettled = true;
      }
      manifest.archiveComplete = manifest.sessions.every((session) => session.complete);
      manifest.finishedAt = new Date().toISOString();
      writePrivateJson(manifestFile, manifest);
      imported += 1;
    } finally { release(); }
  }
  return { imported, unchanged, issues };
}
