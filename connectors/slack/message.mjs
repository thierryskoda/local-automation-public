import { createHash } from 'node:crypto';

import { AutomationError } from '../../core/errors.mjs';
import { compareSlackTs, requireSlackTs } from './client.mjs';

export const MESSAGE_SCHEMA_VERSION = 2;
export const MESSAGE_LIMITS = Object.freeze({ textCharacters: 40000, files: 20,
  fileNameCharacters: 1024, fileTitleCharacters: 4096, mimeTypeCharacters: 255 });
const USER = /^[UW][A-Z0-9]{8,32}$/;
const FILE = /^F[A-Z0-9]{8,32}$/;
const MIME = /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/;
const ACCESS = /^[a-z][a-z0-9_]{0,63}$/;
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && Object.keys(v).sort().join('\0') === [...keys].sort().join('\0');
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fail = (code = 'SLACK_BATCH_SOURCE_INVALID') => { throw new AutomationError(code, 'The Slack message is invalid or exceeds its source bounds.'); };
const messageFields = ['ts', 'threadTs', 'text', 'user', 'edited', 'version'];
const fileFields = ['id', 'name', 'title', 'mimeType', 'size', 'created', 'updated', 'access'];

function alias(value, native, canonical) {
  if (value[native] !== undefined && value[canonical] !== undefined && value[native] !== value[canonical]) fail();
  return value[canonical] ?? value[native];
}
function nullableText(value, bound) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) fail();
  if (value.length > bound) fail('SLACK_BATCH_SOURCE_BOUND');
  return value;
}
function nullableInteger(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) fail();
  return value;
}
function normalizeFile(file) {
  if (!object(file) || typeof file.id !== 'string' || !FILE.test(file.id)) fail();
  const mimeType = nullableText(alias(file, 'mimetype', 'mimeType'), MESSAGE_LIMITS.mimeTypeCharacters);
  // Slack can return both fields with different meanings. Its native file_access
  // describes visibility; access is also the canonical name used by stored files.
  const access = nullableText(file.file_access !== undefined ? file.file_access : file.access, 64);
  if (mimeType !== null && !MIME.test(mimeType) || access !== null && !ACCESS.test(access)) fail();
  return { id: file.id, name: nullableText(file.name, MESSAGE_LIMITS.fileNameCharacters),
    title: nullableText(file.title, MESSAGE_LIMITS.fileTitleCharacters), mimeType,
    size: nullableInteger(file.size), created: nullableInteger(file.created), updated: nullableInteger(file.updated), access };
}

// One source identity is shared by the poller and project receipts; provider URLs,
// reactions and edit markers cannot create a new source version.
export function normalizeMessage(raw) {
  if (!object(raw) || raw.type !== undefined && raw.type !== 'message'
    || raw.text !== undefined && typeof raw.text !== 'string'
    || raw.user !== undefined && raw.user !== null && (typeof raw.user !== 'string' || !USER.test(raw.user))) fail();
  const ts = requireSlackTs(raw.ts, 'SLACK_BATCH_SOURCE_INVALID');
  const thread = alias(raw, 'thread_ts', 'threadTs');
  const threadTs = thread === undefined || thread === null || thread === ts ? null : requireSlackTs(thread, 'SLACK_BATCH_SOURCE_INVALID');
  if (threadTs !== null && compareSlackTs(threadTs, ts) >= 0) fail();
  const text = raw.text ?? '';
  if (text.length > MESSAGE_LIMITS.textCharacters) fail('SLACK_BATCH_SOURCE_BOUND');
  const user = raw.user ?? null;
  const edited = raw.edited === undefined || raw.edited === null ? null
    : requireSlackTs(object(raw.edited) ? raw.edited.ts : raw.edited, 'SLACK_BATCH_SOURCE_INVALID');
  if (raw.files !== undefined && !Array.isArray(raw.files)) fail();
  if ((raw.files?.length ?? 0) > MESSAGE_LIMITS.files) fail('SLACK_BATCH_SOURCE_BOUND');
  const files = (raw.files ?? []).map(normalizeFile).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (new Set(files.map((file) => file.id)).size !== files.length) fail();
  return { ts, threadTs, text, user, edited, files, version: hash({ schemaVersion: MESSAGE_SCHEMA_VERSION, ts, threadTs, text, user, files }) };
}

export function messageVersion(message) {
  return normalizeMessage(message).version;
}

export function legacyTextVersion(message) {
  const { ts, threadTs, text, user } = normalizeMessage(message);
  return hash({ ts, threadTs, text, user });
}

export function validateMessage(value, { schemaVersion = MESSAGE_SCHEMA_VERSION } = {}) {
  if (![1, MESSAGE_SCHEMA_VERSION].includes(schemaVersion)
    || !exact(value, schemaVersion === 1 ? messageFields : [...messageFields, 'files'])) fail();
  const normalized = normalizeMessage(value);
  const expected = schemaVersion === 1 ? { ts: normalized.ts, threadTs: normalized.threadTs, text: normalized.text,
    user: normalized.user, edited: normalized.edited, version: legacyTextVersion(normalized) } : normalized;
  if (schemaVersion === MESSAGE_SCHEMA_VERSION && value.files.some((file) => !exact(file, fileFields))) fail();
  if (messageFields.some((key) => value[key] !== expected[key])
    || schemaVersion === MESSAGE_SCHEMA_VERSION && value.files.some((file, index) =>
      fileFields.some((key) => file[key] !== expected.files[index][key]))) fail();
  return structuredClone(value);
}
