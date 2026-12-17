import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommentsReader, COMMENT_READ_TOOL } from '../connectors/drive-comments/client.mjs';
const config = { fileId: 'private-file-id' };

test('complete paged read uses exact file, includes deleted items, and never invokes a model', async () => {
  const calls = [];
  const reader = createCommentsReader({ session: { call: async (name, args) => {
    calls.push({ name, args });
    return { fileId: config.fileId, comments: [{ id: args.page_token ? 'second' : 'first' }], nextPageToken: args.page_token ? null : 'next' };
  }, close() {} } });
  assert.deepEqual((await reader.readComments(config)).comments.map((v) => v.id), ['first', 'second']);
  assert.deepEqual(calls, [{ name: COMMENT_READ_TOOL, args: { id: config.fileId, include_deleted: true, page_size: 100 } },
    { name: COMMENT_READ_TOOL, args: { id: config.fileId, include_deleted: true, page_size: 100, page_token: 'next' } }]);
});

test('page failure, duplicate ID, stalled token, wrong file and incomplete bounded listing fail closed', async () => {
  for (const mode of ['failure', 'duplicate', 'stalled', 'identity', 'bound']) {
    let calls = 0;
    const reader = createCommentsReader({ session: { call: async () => {
      calls++;
      if (mode === 'failure' && calls === 2) throw new Error('failed next page');
      return { fileId: mode === 'identity' ? 'another-file' : config.fileId,
        comments: [{ id: mode === 'duplicate' ? 'same' : String(calls) }],
        nextPageToken: mode === 'stalled' ? 'same' : String(calls) };
    }, close() {} } });
    await assert.rejects(reader.readComments(config));
    assert.ok(calls <= 10);
  }
});
