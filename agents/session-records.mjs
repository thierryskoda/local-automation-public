import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AutomationError } from '../core/errors.mjs';
import { acquireProcessLock, ensurePrivateDirectory, processAlive, readPrivateJson, writePrivateJson } from '../core/private-state.mjs';

export const DEFAULT_SESSION_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Local Automation', 'sessions');
const RUN_ID = /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|legacy-[a-f0-9]{32})$/;
export const EVIDENCE_PAGE_SIZE = 12000;
const SECRET_KEY = /^(?:authorization|cookie|set-cookie|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|credentials|secret|token)$/i;
const REQUEST_METHODS = new Set(['thread/start', 'thread/resume', 'thread/name/set', 'turn/start']);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const readerId = () => process.env.CODEX_THREAD_ID ?? 'local-user';
const readReceiptName = (fingerprint) => fingerprint + '.' + hash(readerId()) + '.json';

// Live snapshots and historical recovery must enforce the same launch contract.
export function containsExpectedTurns(session, turnIds) {
  const observed = new Set(turnIds.filter((id) => typeof id === 'string' && id));
  const expected = session.expectedTurnIds ?? [];
  return !(session.requiresTurn && observed.size === 0)
    && !(session.turnDispatchAttempted && expected.length === 0)
    && expected.every((id) => observed.has(id));
}

// Configuration and account inventories never enter the journal. Task evidence
// stays private, with credential-shaped values removed before any disk write.
export function redact(value) {
  if (typeof value === 'string') {
    return value
      .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]')
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
      .replace(/(\b(?:[A-Z_]{0,80}API_KEY|[A-Z_]{0,80}TOKEN|password|client_secret|authorization|cookie)\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[REDACTED]');
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, SECRET_KEY.test(key) ? '[REDACTED]' : redact(entry)]));
  }
  return value;
}

function privateDirectory(directory) {
  if (existsSync(directory) && (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink())) {
    throw new AutomationError('SESSION_STORE_UNSAFE', 'The session archive directory is not a real directory.');
  }
  ensurePrivateDirectory(directory);
}

function runDirectory(root, id) {
  if (!RUN_ID.test(id)) throw new AutomationError('SESSION_ID_INVALID', 'A session archive ID is invalid.');
  return path.join(root, id);
}

function readJson(file) {
  return readPrivateJson(file, 'SESSION_ARCHIVE_INVALID', 256 * 1024 * 1024);
}

function readEvidence(file) {
  const info = lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) {
    throw new AutomationError('SESSION_ARCHIVE_INVALID', 'Session evidence must be an owner-only regular file.');
  }
  return readFileSync(file);
}

function sessionFromItem(item) {
  return item?.type === 'subAgentActivity' && typeof item.agentThreadId === 'string'
    ? { id: item.agentThreadId, agentPath: item.agentPath ?? null } : null;
}

// A bundle is created before the launcher starts work. One writer owns it; review
// receipts are separate and bind its final bytes, so a later append reopens review.
export class SessionRecorder {
  constructor({ root = DEFAULT_SESSION_DIR, context = {}, id = randomUUID() } = {}) {
    privateDirectory(root);
    this.directory = runDirectory(root, id);
    mkdirSync(this.directory, { mode: 0o700 });
    this.manifest = { schema: 'local-automation-session/v1', id, pid: process.pid,
      startedAt: new Date().toISOString(), context: redact(context), sessions: [], archiveComplete: false };
    this.pending = new Map();
    this.sequence = 0;
    this.capturing = false;
    this.save();
    this.event('launch', { context: this.manifest.context });
  }

  save() {
    writePrivateJson(path.join(this.directory, 'manifest.json'), this.manifest);
  }

  event(type, data) {
    appendFileSync(path.join(this.directory, 'events.jsonl'), JSON.stringify({
      sequence: ++this.sequence, at: new Date().toISOString(), type, data: redact(data),
    }) + '\n', { mode: 0o600 });
  }

  session(id, fields = {}) {
    if (typeof id !== 'string' || !id || id.length > 200) return;
    let session = this.manifest.sessions.find((entry) => entry.id === id);
    const before = JSON.stringify(session);
    if (!session) {
      session = { id, parentId: null };
      this.manifest.sessions.push(session);
    }
    Object.assign(session, redact(fields));
    if (JSON.stringify(session) !== before) this.save();
  }

  expectTurn(threadId, turnId) {
    const previous = this.manifest.sessions.find((entry) => entry.id === threadId);
    this.session(threadId, { requiresTurn: true,
      expectedTurnIds: [...new Set([...(previous?.expectedTurnIds ?? []), turnId].filter(Boolean))] });
  }

  request(id, method, params) {
    if (this.capturing || !REQUEST_METHODS.has(method)) return;
    const saved = method === 'thread/start'
      ? { cwd: params.cwd, model: params.model, ephemeral: params.ephemeral === true }
      : method === 'thread/resume' ? { threadId: params.threadId } : params;
    this.pending.set(id, { method, params: saved });
    this.event('request', { id, method, params: saved });
    if (typeof saved.threadId === 'string') this.session(saved.threadId);
    if (method === 'turn/start') {
      this.session(saved.threadId, { turnDispatchAttempted: true });
      this.expectTurn(saved.threadId, null);
    }
  }

  response(message) {
    const request = this.pending.get(message.id);
    if (!request) return;
    this.pending.delete(message.id);
    const result = request.method === 'thread/start'
      ? { threadId: message.result?.thread?.id, model: message.result?.model }
      : message.result;
    this.event('response', { id: message.id, method: request.method,
      ...(message.error ? { error: { code: message.error.code } } : { result }) });
    if (request.method === 'thread/start' && typeof result?.threadId === 'string') {
      this.session(result.threadId, { cwd: request.params.cwd, ephemeral: request.params.ephemeral });
    }
    if (request.method === 'turn/start' && typeof result?.turn?.id === 'string') {
      this.expectTurn(request.params.threadId, result.turn.id);
    }
  }

  notification(message) {
    if (this.capturing) return;
    // Ignore config/account notifications for the same reason as their RPC replies.
    if (!/^(?:thread\/|turn\/|item\/|error$)/.test(message.method)) return;
    // Delta fragments can split a credential across records. Completed native
    // items retain assembled text; journal delta metadata without their content.
    this.event('notification', /delta/i.test(message.method)
      ? { method: message.method, params: { threadId: message.params?.threadId,
        turnId: message.params?.turnId, itemId: message.params?.itemId }, contentOmitted: 'delta' }
      : message);
    const params = message.params ?? {};
    if (typeof params.threadId === 'string') this.session(params.threadId);
    const child = sessionFromItem(params.item);
    if (child) this.session(child.id, { parentId: params.threadId ?? null, agentPath: child.agentPath, requiresTurn: true });
    if (typeof params.turn?.id === 'string') this.expectTurn(params.threadId, params.turn.id);
    for (const item of params.turn?.items ?? []) {
      const entry = sessionFromItem(item);
      if (entry) this.session(entry.id, { parentId: params.threadId ?? null, agentPath: entry.agentPath, requiresTurn: true });
    }
  }

  failure(code) {
    this.event('failure', { code });
    this.manifest.errorCode = code;
    this.save();
  }

  async finish(client, errorCode = null) {
    this.capturing = true;
    if (errorCode) this.manifest.errorCode = errorCode;
    const seen = new Set();
    for (let index = 0; index < this.manifest.sessions.length; index += 1) {
      const session = this.manifest.sessions[index];
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      try {
        const streamed = session.ephemeral ? readEphemeralSnapshot(this.directory, session) : null;
        const turns = streamed?.turns ?? await readAllPages(client, 'thread/turns/list', { threadId: session.id, itemsView: 'notLoaded' });
        const turnIds = new Set(turns.map((turn) => turn?.id));
        if (turnIds.size !== turns.length || !containsExpectedTurns(session, [...turnIds])) {
          throw new Error('dispatched or observed turn missing from native snapshot');
        }
        const snapshot = { threadId: session.id, turns: [] };
        for (const turn of turns) {
          if (typeof turn?.id !== 'string' || typeof turn.status !== 'string') throw new Error('invalid turn');
          const entries = streamed ? turn.items.map((item) => ({ turnId: turn.id, item }))
            : await readAllPages(client, 'thread/items/list', { threadId: session.id, turnId: turn.id });
          if (!entries.every((entry) => entry?.turnId === turn.id && typeof entry.item?.id === 'string'
              && typeof entry.item.type === 'string')
              || new Set(entries.map((entry) => entry.item.id)).size !== entries.length) throw new Error('invalid turn items');
          const items = entries.map((entry) => entry.item);
          if (turn.status === 'completed'
              && !items.some((item) => item.type === 'agentMessage' && item.phase === 'final_answer')) {
            throw new Error('completed turn has no final answer evidence');
          }
          snapshot.turns.push({ id: turn.id, status: turn.status, items });
          for (const item of items) {
            const child = sessionFromItem(item);
            if (child) this.session(child.id, { parentId: session.id, agentPath: child.agentPath, requiresTurn: true });
          }
        }
        const trace = 'threads/' + hash(session.id) + '.json';
        writePrivateJson(path.join(this.directory, trace), redact(snapshot));
        session.trace = trace;
        session.complete = turns.every((turn) => ['completed', 'failed', 'interrupted'].includes(turn.status));
        session.outcome = turns.some((turn) => turn.status === 'failed') ? 'failed'
          : turns.some((turn) => turn.status === 'interrupted') ? 'interrupted'
          : turns.some((turn) => turn.status !== 'completed') ? 'unfinished'
          : turns.length ? 'completed' : 'not-started';
        delete session.errorCode;
      } catch (error) {
        session.complete = false;
        session.errorCode = error?.code ?? 'SESSION_TRACE_INCOMPLETE';
      }
    }
    this.manifest.archiveComplete = this.manifest.sessions.every((session) => session.complete);
    this.manifest.finishedAt = new Date().toISOString();
    this.save();
  }
}

// Temporary threads have no saved-history API. Completed native item events,
// matched against every started item and terminal turn, are their source of truth.
export function readEphemeralSnapshot(directory, session) {
  const records = readEvidence(path.join(directory, 'events.jsonl')).toString('utf8').trim().split('\n').map((line) => JSON.parse(line));
  const turns = new Map();
  for (const record of records) {
    if (record.type !== 'notification') continue;
    const message = record.data;
    const params = message?.params;
    if (params?.threadId !== session.id) continue;
    const turnId = params.turn?.id ?? params.turnId;
    if (typeof turnId !== 'string') continue;
    if (!turns.has(turnId)) turns.set(turnId, { id: turnId, started: new Set(), items: new Map(), status: null });
    const turn = turns.get(turnId);
    if (message.method === 'turn/completed') turn.status = params.turn.status;
    if (message.method === 'item/started' && typeof params.item?.id === 'string') turn.started.add(params.item.id);
    if (message.method === 'item/completed' && typeof params.item?.id === 'string') turn.items.set(params.item.id, params.item);
  }
  if (turns.size === 0 || !containsExpectedTurns(session, [...turns.keys()])) {
    throw new AutomationError('SESSION_STREAM_INCOMPLETE', 'The temporary session has no complete recorded turn.');
  }
  const complete = [];
  for (const turn of turns.values()) {
    const items = [...turn.items.values()];
    if (!['completed', 'failed', 'interrupted'].includes(turn.status)
        || ![...turn.started].every((id) => turn.items.has(id))
        || !items.some((item) => item.type === 'userMessage')
        || (turn.status === 'completed' && !items.some((item) => item.type === 'agentMessage' && item.phase === 'final_answer'))) {
      throw new AutomationError('SESSION_STREAM_INCOMPLETE', 'The temporary session is missing a recorded item or terminal turn.');
    }
    complete.push({ id: turn.id, status: turn.status, items });
  }
  return { threadId: session.id, turns: complete };
}

export function repairEphemeralRun(id, { root = DEFAULT_SESSION_DIR } = {}) {
  const directory = runDirectory(root, id);
  const release = acquireProcessLock(path.join(directory, 'repair.lock'));
  if (!release) throw new AutomationError('SESSION_REVIEW_BUSY', 'Session evidence repair is already active.');
  try {
    const run = readSessionRun(id, { root });
    if (run.active) throw new AutomationError('SESSION_RUNNING', 'A running session cannot be repaired.');
    let changed = false;
    for (const session of run.manifest.sessions.filter((entry) => entry.ephemeral && !entry.complete)) {
      const snapshot = readEphemeralSnapshot(directory, session);
      const trace = 'threads/' + hash(session.id) + '.json';
      writePrivateJson(path.join(directory, trace), snapshot);
      session.trace = trace;
      session.complete = true;
      session.outcome = snapshot.turns.some((turn) => turn.status !== 'completed') ? 'failed' : 'completed';
      delete session.errorCode;
      changed = true;
    }
    if (changed) {
      run.manifest.archiveComplete = run.manifest.sessions.every((entry) => entry.complete);
      run.manifest.reconciledAt = new Date().toISOString();
      writePrivateJson(path.join(directory, 'manifest.json'), run.manifest);
    }
    return { id, changed, archiveComplete: run.manifest.archiveComplete };
  } finally { release(); }
}

async function readAllPages(client, method, params) {
  const entries = [];
  const seen = new Set();
  let cursor = null;
  for (;;) {
    const result = await client.request(method, { ...params, limit: 100, sortDirection: 'asc', cursor });
    if (!Array.isArray(result?.data)) throw new Error('invalid page');
    entries.push(...result.data);
    if (result.nextCursor === null) return entries;
    if (typeof result.nextCursor !== 'string' || !result.nextCursor || seen.has(result.nextCursor)) {
      throw new Error('incomplete page');
    }
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
  }
}

export function readSessionRun(id, { root = DEFAULT_SESSION_DIR } = {}) {
  const directory = runDirectory(root, id);
  if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) {
    throw new AutomationError('SESSION_ARCHIVE_INVALID', 'A session bundle must be a real directory.');
  }
  const manifest = readJson(path.join(directory, 'manifest.json'));
  const self = manifest.sessions.some((session) => session.id === process.env.CODEX_THREAD_ID);
  const active = self || (!manifest.finishedAt && processAlive(manifest.pid));
  const files = ['manifest.json', 'events.jsonl', ...(manifest.extraEvidence ?? []),
    ...manifest.sessions.filter((entry) => entry.trace).map((entry) => entry.trace)];
  const evidence = [];
  const fingerprint = createHash('sha256');
  for (const relative of [...new Set(files)].sort()) {
    if (relative !== 'manifest.json' && relative !== 'events.jsonl'
        && !/^threads\/[a-f0-9]{64}\.(?:json|jsonl)$/.test(relative)) {
      throw new AutomationError('SESSION_ARCHIVE_INVALID', 'A session evidence path is invalid.');
    }
    const bytes = readEvidence(path.join(directory, relative));
    fingerprint.update(relative + '\n').update(bytes).update('\n');
    evidence.push({ file: relative, text: bytes.toString('utf8') });
  }
  const evidenceSha256 = fingerprint.digest('hex');
  const reviewPath = path.join(directory, 'reviews', evidenceSha256 + '.json');
  const review = existsSync(reviewPath) ? readJson(reviewPath) : null;
  return { manifest, active, evidenceSha256, review, evidence };
}

export function sessionEvidencePage(id, page = 0, { root = DEFAULT_SESSION_DIR } = {}) {
  const run = readSessionRun(id, { root });
  if (run.active) throw new AutomationError('SESSION_RUNNING', 'A live session stays outside this review batch.');
  const text = run.evidence.map((entry) => 'FILE: ' + entry.file + '\n' + entry.text).join('\n');
  const pages = Math.max(1, Math.ceil(text.length / EVIDENCE_PAGE_SIZE));
  if (!Number.isSafeInteger(page) || page < 0 || page >= pages) {
    throw new AutomationError('SESSION_PAGE_INVALID', 'A session evidence page is outside the frozen bundle.');
  }
  return { runId: id, evidenceSha256: run.evidenceSha256, sessionIds: run.manifest.sessions.map((entry) => entry.id),
    readerId: readerId(), page, pages, text: text.slice(page * EVIDENCE_PAGE_SIZE, (page + 1) * EVIDENCE_PAGE_SIZE) };
}

// Called only after the CLI has flushed a bounded evidence page to its reader.
export function recordEvidenceDelivery(page, { root = DEFAULT_SESSION_DIR } = {}) {
  const directory = runDirectory(root, page.runId);
  const release = acquireProcessLock(path.join(directory, 'read.lock'));
  if (!release) throw new AutomationError('SESSION_REVIEW_BUSY', 'Session evidence delivery is already being recorded.');
  try {
    const current = sessionEvidencePage(page.runId, page.page, { root });
    if (JSON.stringify(current) !== JSON.stringify(page)) throw new AutomationError('SESSION_CHANGED', 'Session evidence changed during delivery.');
    const file = path.join(directory, 'reads', readReceiptName(page.evidenceSha256));
    const previous = existsSync(file) ? readJson(file) : { pages: [] };
    writePrivateJson(file, { evidenceSha256: page.evidenceSha256, readerId: readerId(), pageCount: page.pages,
      pages: [...new Set([...previous.pages, page.page])].sort((a, b) => a - b) });
  } finally {
    release();
  }
}

// A history import can change finishedAt long after the recorded work ended.
// If the last activity cannot be established cheaply, retain the run for review.
function lastJournalTime(file, field = 'at') {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) return null;
    const descriptor = openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(info.size, 256 * 1024));
      const length = readSync(descriptor, buffer, 0, buffer.length, Math.max(0, info.size - buffer.length));
      const text = buffer.subarray(0, length).toString('utf8').trimEnd();
      if (info.size > buffer.length && !text.includes('\n')) return null;
      const last = JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
      const value = Date.parse(last[field]);
      return Number.isFinite(value) ? value : null;
    } finally { closeSync(descriptor); }
  } catch { return null; }
}

function recentNativeActivity(directory, sessions, cutoff) {
  try {
    const threads = lstatSync(path.join(directory, 'threads'));
    if (!threads.isDirectory() || threads.isSymbolicLink()) return true;
  } catch { return true; }
  return sessions.some((session) => {
    if (!/^threads\/[a-f0-9]{64}\.jsonl$/.test(session.trace ?? '')) return true;
    const last = lastJournalTime(path.join(directory, session.trace), 'timestamp');
    return last === null || last >= cutoff;
  });
}

export function listSessionRuns({ root = DEFAULT_SESSION_DIR, since = null } = {}) {
  const cutoff = since === null ? null : Date.parse(since);
  if (since !== null && (typeof since !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(since)
      || !Number.isFinite(cutoff))) {
    throw new AutomationError('SESSION_SINCE_INVALID', 'The session cutoff must be a UTC ISO timestamp.');
  }
  if (!existsSync(root)) return [];
  if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) {
    throw new AutomationError('SESSION_STORE_UNSAFE', 'The session archive directory is unsafe.');
  }
  return readdirSync(root).filter((id) => RUN_ID.test(id)).filter((id) => {
    if (cutoff === null) return true;
    const directory = runDirectory(root, id);
    if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) return true;
    const manifest = readJson(path.join(directory, 'manifest.json'));
    if (!Array.isArray(manifest.sessions) || manifest.sessions.some((session) => session.id === process.env.CODEX_THREAD_ID)
        || (!manifest.finishedAt && processAlive(manifest.pid))) return true;
    if (manifest.context?.operation === 'native-history') {
      // The recorder's own timestamps here describe the import, not the work.
      return !manifest.sessions.length || recentNativeActivity(directory, manifest.sessions, cutoff);
    }
    const start = Date.parse(manifest.startedAt);
    if (!Number.isFinite(start) || start >= cutoff) return true;
    const last = lastJournalTime(path.join(directory, 'events.jsonl'));
    if (last === null || last >= cutoff) return true;
    if (manifest.sessions.some((session) => session.complete !== true)) return true;
    // Imports can add a later native continuation to an older recorded launch.
    const nativeSessions = manifest.sessions.filter((session) => session.trace?.endsWith('.jsonl'));
    return nativeSessions.length > 0 && recentNativeActivity(directory, nativeSessions, cutoff);
  }).map((id) => {
    const { manifest, active, evidenceSha256, review } = readSessionRun(id, { root });
    return { id, startedAt: manifest.startedAt, finishedAt: manifest.finishedAt ?? null,
      context: manifest.context, sessionIds: manifest.sessions.map((entry) => entry.id), active,
      archiveComplete: manifest.archiveComplete, errorCode: manifest.errorCode ?? null,
      outcomes: manifest.sessions.map((entry) => ({ id: entry.id, outcome: entry.outcome ?? null,
        parentId: entry.parentId, complete: entry.complete ?? false })),
      evidenceSha256, reviewState: active ? 'running' : review?.coverage === 'complete' ? 'reviewed'
        : review ? 'limited' : 'pending' };
  }).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export function reviewSessionRun(report, { root = DEFAULT_SESSION_DIR } = {}) {
  const directory = runDirectory(root, report?.runId ?? '');
  const release = acquireProcessLock(path.join(directory, 'review.lock'));
  if (!release) throw new AutomationError('SESSION_REVIEW_BUSY', 'This run review is already being recorded.');
  try {
    const run = readSessionRun(report.runId, { root });
    const expectedIds = run.manifest.sessions.map((entry) => entry.id).sort();
    const readPath = path.join(directory, 'reads', readReceiptName(run.evidenceSha256));
    const delivered = existsSync(readPath) ? readJson(readPath) : null;
    const pageCount = sessionEvidencePage(report.runId, 0, { root }).pages;
    if (run.active || report.evidenceSha256 !== run.evidenceSha256
        || delivered?.pageCount !== pageCount || delivered?.pages?.length !== pageCount
        || !Array.isArray(report.sessionIds)
        || JSON.stringify([...report.sessionIds].sort()) !== JSON.stringify(expectedIds)
        || !['complete', 'limited'].includes(report.coverage)
        || (report.coverage === 'complete' && !run.manifest.archiveComplete)
        || typeof report.summary !== 'string' || !report.summary.trim() || report.summary.length > 8000
        || !Array.isArray(report.findings) || !report.findings.every((finding) =>
          typeof finding?.title === 'string' && typeof finding.evidence === 'string' && typeof finding.action === 'string')) {
      throw new AutomationError('SESSION_REVIEW_INVALID', 'A review needs unchanged evidence, exact session coverage, a summary and source-linked findings.');
    }
    const reviewPath = path.join(directory, 'reviews', run.evidenceSha256 + '.json');
    if (existsSync(reviewPath) && readJson(reviewPath).coverage === 'complete') return readJson(reviewPath);
    const receipt = redact({ ...report, reviewerSessionId: readerId(), reviewedAt: new Date().toISOString() });
    writePrivateJson(reviewPath, receipt);
    return receipt;
  } finally {
    release();
  }
}
