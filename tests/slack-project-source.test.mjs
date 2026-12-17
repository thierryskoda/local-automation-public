import assert from 'node:assert/strict';
import test from 'node:test';

import { readProjectPost } from '../connectors/slack/project-source.mjs';

test('an attachment-only post stays eligible with exact source identity', async () => {
  const raw = { event: 'message', id: 'slack:C0123456789:1710000000.000001',
    channelId: 'C0123456789', ts: '1710000000.000001' };
  const result = await readProjectPost(raw, async () => ({ type: 'message', ts: raw.ts,
    user: 'U0123456789', text: '', attachments: [{ text: 'Release details' }] }));
  assert.equal(result.id, raw.id);
  assert.equal(result.url, 'https://app.slack.com/archives/C0123456789/p1710000000000001');
  assert.match(result.text, /Release details/);
  await assert.rejects(() => readProjectPost({ ...raw, ts: '1710000000.000002' },
    async () => ({ type: 'message', ts: raw.ts, text: '' })),
  { code: 'SLACK_EVENT_INVALID' });
});
