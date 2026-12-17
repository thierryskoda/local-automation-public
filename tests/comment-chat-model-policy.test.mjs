import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHAT_RECEIPT_SCHEMA, chatKey, deliverChat } from '../agents/chat.mjs';

function request(workflow = 'client-comment-review', profile = 'read-only-apps') {
  const eventId = 'drive-comments:project/comments:1';
  return { schema: CHAT_RECEIPT_SCHEMA, eventId, workflow, key: chatKey(eventId, workflow),
    profile, cwd: '/private/tmp', name: 'Review source comment', text: 'Read the bounded source data.', model: 'gpt-6-sol' };
}

test('comment review can pin an available model while preserving the read-only capability boundary', async (t) => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'comment-chat-policy-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  for (const workflow of ['client-comment-review', 'client-page-check']) {
    const result = await deliverChat(request(workflow), { stateDir, agent: {
      async startThread(input) {
        assert.equal(input.model, 'gpt-6-sol');
        assert.equal(input.readOnlyTask, true);
        assert.equal(input.networkAccess, false);
        assert.equal(input.projectSourceWorktree, false);
        assert.equal(input.fixWriter, false);
        input.onCreated('00000000-0000-7000-8000-000000000000');
        return { threadId: '00000000-0000-7000-8000-000000000000', reply: 'Reviewed.' };
      },
    } });
    assert.equal(result.state, 'done');
  }
});

test('explicit comment-review model grants neither another profile nor unrelated workflow nor continuation', async () => {
  for (const input of [request('unrelated-research'), request('client-comment-review', 'read-only-github'),
    { ...request(), threadId: '00000000-0000-7000-8000-000000000000' }]) {
    await assert.rejects(deliverChat(input, { stateDir: '/private/tmp/unused-comment-policy', agent: {} }),
      { code: 'CHAT_POLICY_UNSUPPORTED' });
  }
});
