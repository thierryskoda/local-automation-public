import assert from 'node:assert/strict';
import test from 'node:test';
import { callPeerChatTool, PEER_CHAT_NAMES } from '../agents/peer-chats.mjs';

test('native peer listings preserve both archive scopes, cross-project visibility and pagination, excluding self', async () => {
  const calls = [];
  const client = { peerChatThreadId: 'self', async request(method, params) {
    calls.push({ method, params });
    return { data: [{ id: 'self' }, { id: 'manual', name: 'Hosting', cwd: '/another/project',
      preview: 'x'.repeat(700), status: { type: 'notLoaded' } }], nextCursor: 'next' };
  } };
  for (const archived of [false, true]) {
    const result = await callPeerChatTool(client, PEER_CHAT_NAMES.list, { archived, cursor: 'prior' });
    assert.deepEqual(calls.at(-1), { method: 'thread/list', params: { cursor: 'prior', archived,
      limit: 25, sortKey: 'updated_at', sortDirection: 'desc' } });
    assert.deepEqual(result.chats.map(chat => chat.id), ['manual']);
    assert.equal(result.chats[0].cwd, '/another/project');
    assert.equal(result.chats[0].preview.length, 160);
    assert.equal(result.chats[0].previewTruncated, true);
    assert.equal(result.nextCursor, 'next');
  }
});

test('native peer reads preserve original user decisions and identities with bounded assistant context', async () => {
  const items = [{ type: 'userMessage', id: 'decision', content: [{ type: 'text', text: 'Use this host.' }] },
    ...Array.from({ length: 5 }, (_, i) => ({ type: 'agentMessage', id: `update-${i}`, text: `Progress ${i}` })),
    { type: 'commandExecution', id: 'raw-tool', aggregatedOutput: 'omit tool payload' },
    { type: 'userMessage', id: 'clarification', content: [{ type: 'text', text: 'Keep the source private.' }] }];
  const client = { async request(method, params) {
    assert.equal(method, 'thread/turns/list');
    assert.deepEqual(params, { threadId: 'manual', cursor: 'older', limit: 2, itemsView: 'full', sortDirection: 'desc' });
    return { data: [{ id: 'turn', status: 'completed', items }], nextCursor: 'next' };
  } };
  const result = await callPeerChatTool(client, PEER_CHAT_NAMES.read, { threadId: 'manual', cursor: 'older' });
  assert.deepEqual(result.turns[0].messages.map(item => item.id), ['decision', 'update-2', 'update-3', 'update-4', 'clarification']);
  assert.equal(result.turns[0].messages[0].text, 'Use this host.');
  assert.equal(result.turns[0].omittedAssistantMessages, 2);
  assert.equal(result.nextCursor, 'next');
});

test('native peer tools reject unsupported operations and malformed arguments before any API call', async () => {
  const client = { async request() { assert.fail('Invalid tool input reached native API'); } };
  for (const [tool, args] of [
    ['thread/archive', { threadId: 'manual', cursor: null }],
    [PEER_CHAT_NAMES.list, { archived: false }],
    [PEER_CHAT_NAMES.list, { archived: false, cursor: null, cwd: '/restricted' }],
    [PEER_CHAT_NAMES.list, { archived: 'true', cursor: null }],
    [PEER_CHAT_NAMES.read, { threadId: '', cursor: null }],
    [PEER_CHAT_NAMES.read, { threadId: 'manual', cursor: 'x'.repeat(8193) }],
  ]) await assert.rejects(callPeerChatTool(client, tool, args), { code: 'CODEX_PEER_REQUEST_INVALID' });
});

test('native peer tools fail explicitly on an incomplete provider page', async () => {
  const client = { async request() { return { data: null, nextCursor: null }; } };
  await assert.rejects(callPeerChatTool(client, PEER_CHAT_NAMES.list, { archived: false, cursor: null }),
    { code: 'CODEX_PEER_RESPONSE_INVALID' });
});
