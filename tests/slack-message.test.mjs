import assert from 'node:assert/strict';
import test from 'node:test';

import { legacyTextVersion, messageVersion, normalizeMessage, validateMessage } from '../connectors/slack/message.mjs';

const raw = (patch = {}) => ({ type: 'message', ts: '2.0', text: 'attachment', user: 'U0123456789', ...patch });
const file = (patch = {}) => ({ id: 'F0123456789', name: 'notes.bin', title: 'notes', mimetype: 'application/x-future-type', size: 16,
  created: 12, updated: 13, file_access: 'visible', ...patch });

test('canonical native files survive normalization without transport URLs or a MIME whitelist', () => {
  const message = normalizeMessage(raw({ files: [file({ access: 'edit', url_private: 'https://files.slack.com/secret', thumb_64: 'https://transient' })] }));
  assert.deepEqual(message.files, [{ id: 'F0123456789', name: 'notes.bin', title: 'notes', mimeType: 'application/x-future-type',
    size: 16, created: 12, updated: 13, access: 'visible' }]);
  assert.deepEqual(validateMessage(message), message);
  assert.deepEqual(normalizeMessage(message), message);
  assert.equal(message.version, messageVersion(message));
  assert.equal(JSON.stringify(message).includes('https://'), false);
  const reordered = { ...message, files: message.files.map(({ id, ...rest }) => ({ ...rest, id })) };
  assert.deepEqual(validateMessage(reordered), reordered);
});

test('file add, removal and stable metadata edits change V2 identity; ordering and transport metadata do not', () => {
  const initial = normalizeMessage(raw({ files: [file(), file({ id: 'F9999999999' })] }));
  assert.deepEqual(normalizeMessage(raw({ files: [file({ id: 'F9999999999' }), file()] })), initial);
  for (const files of [[], [file()], [file({ updated: 14 }), file({ id: 'F9999999999' })]]) {
    assert.notEqual(normalizeMessage(raw({ files })).version, initial.version);
  }
  assert.equal(normalizeMessage(raw({ files: [file(), file({ id: 'F9999999999' })], edited: { ts: '4.0' }, reactions: [] })).version, initial.version);
  assert.equal(normalizeMessage(raw({ files: [file({ url_private: 'https://new-url' }), file({ id: 'F9999999999' })] })).version, initial.version);
  assert.equal(legacyTextVersion(initial), legacyTextVersion(normalizeMessage(raw())));
});

test('partial files normalize missing metadata to null; malformed and unbounded files fail closed', () => {
  assert.deepEqual(normalizeMessage(raw({ files: [{ id: 'F0123456789' }] })).files,
    [{ id: 'F0123456789', name: null, title: null, mimeType: null, size: null, created: null, updated: null, access: null }]);
  for (const files of [null, {}, [file(), file()], [file({ id: 'not-a-file' })], [file({ size: -1 })], [file({ size: '16' })],
    [file({ created: 1.5 })], [file({ name: 1 })], [file({ mimetype: 'https://example.org' })], [file({ file_access: 'https://secret' })]]) {
    assert.throws(() => normalizeMessage(raw({ files })), { code: 'SLACK_BATCH_SOURCE_INVALID' });
  }
  assert.throws(() => normalizeMessage(raw({ files: [file({ title: 'x'.repeat(4097) })] })), { code: 'SLACK_BATCH_SOURCE_BOUND' });
  assert.throws(() => normalizeMessage(raw({ files: Array.from({ length: 21 }, (_, n) => file({ id: `F01234567${String(n).padStart(2, '0')}` })) })),
    { code: 'SLACK_BATCH_SOURCE_BOUND' });
  assert.throws(() => normalizeMessage(raw({ thread_ts: '1.0', threadTs: '0.1' })), { code: 'SLACK_BATCH_SOURCE_INVALID' });
  assert.throws(() => normalizeMessage(raw({ files: [file({ mimeType: 'text/plain' })] })), { code: 'SLACK_BATCH_SOURCE_INVALID' });
});

test('V1 retained messages use the original exact shape and identity; V2 never accepts a V1 hash', () => {
  const current = normalizeMessage(raw());
  const { files, ...legacy } = current;
  legacy.version = legacyTextVersion(legacy);
  assert.equal(legacy.version, '4800535e5af75dd3e26940a95ff834c0774d179705772d390d0e223e649ae402');
  assert.deepEqual(validateMessage(legacy, { schemaVersion: 1 }), legacy);
  assert.throws(() => validateMessage(legacy), { code: 'SLACK_BATCH_SOURCE_INVALID' });
  assert.throws(() => validateMessage({ ...current, version: legacy.version }), { code: 'SLACK_BATCH_SOURCE_INVALID' });
});
