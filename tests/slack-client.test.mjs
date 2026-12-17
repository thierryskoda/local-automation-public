import assert from 'node:assert/strict';
import test from 'node:test';

import {
  compareSlackTs,
  inspectSlackAuth,
  isDispatchMessage,
  isIncomingUserMessage,
  pollSlackDispatchMessages,
  pollSlackSubscriptions,
  summarizeMessages,
} from '../connectors/slack/client.mjs';

const identity = { teamId: 'T0123456789', userId: 'U0123456789' };

function slackOk(payload) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, ...payload }),
  };
}

test('compareSlackTs orders dotted Slack timestamps without floats', () => {
  assert.equal(compareSlackTs('1710000000.000001', '1710000000.000002'), -1);
  assert.equal(compareSlackTs('1710000001.0', '1710000000.999999'), 1);
  assert.equal(compareSlackTs('12.1', '12.10'), 0);
});

test('isIncomingUserMessage counts only other people in the subscribed surface', () => {
  assert.equal(isIncomingUserMessage({ type: 'message', user: 'U9999999999', ts: '1.0' }, identity.userId), true);
  assert.equal(isIncomingUserMessage({ type: 'message', user: identity.userId, ts: '1.0' }, identity.userId), false);
  assert.equal(isIncomingUserMessage({ type: 'message', user: 'U9999999999', ts: '1.1', thread_ts: '1.0' }, identity.userId), false);
  assert.equal(isIncomingUserMessage({ type: 'message', user: 'U9999999999', ts: '1.1', thread_ts: '1.0' }, identity.userId, { threadTs: '1.0' }), true);
  assert.equal(isIncomingUserMessage({ type: 'message', user: 'U9999999999', ts: '1.0', thread_ts: '1.0' }, identity.userId, { threadTs: '1.0' }), false);
  assert.equal(isIncomingUserMessage({ type: 'message', user: 'U9999999999', ts: '1.0', subtype: 'channel_join' }, identity.userId), false);
  assert.equal(isIncomingUserMessage({ type: 'message', bot_id: 'B0123456789', ts: '1.0' }, identity.userId), false);
});

test('summarizeMessages ignores history during seed and counts only later incoming messages', () => {
  const messages = [
    { type: 'message', user: 'U9999999999', ts: '1710000002.000000' },
    { type: 'message', user: identity.userId, ts: '1710000001.000000' },
  ];
  assert.deepEqual(summarizeMessages(messages, { userId: identity.userId, oldest: '0.000000' }), {
    newestCursor: '1710000002.000000',
    newIncomingCount: 0,
  });
  assert.equal(summarizeMessages(messages, { userId: identity.userId, oldest: '1710000001.000000' }).newIncomingCount, 1);
});

test('inspectSlackAuth rejects bot tokens without echoing Slack fields', async () => {
  await assert.rejects(
    () => inspectSlackAuth('xoxp-1234567890-1234567890-aaaaaaaaaaaaaaaaaaaaaaaa', async () => slackOk({
      team_id: 'T0123456789',
      user_id: 'U0123456789',
      bot_id: 'B0123456789',
    })),
    (error) => error.code === 'SLACK_BOT_TOKEN_UNSUPPORTED' && !String(error.message).includes('B0123456789'),
  );
});

test('pollSlackSubscriptions seeds without counting and later notifies for one incoming conversation batch', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: options.body, authorization: options.headers.Authorization });
    assert.equal(url, 'https://slack.com/api/conversations.history');
    assert.match(options.headers.Authorization, /^Bearer xoxp-/);
    assert.equal(options.body.includes('xoxp-'), false);
    if (!new URLSearchParams(options.body).get('oldest')) {
      return slackOk({ messages: [{ type: 'message', user: 'U9999999999', ts: '1710000005.000000', text: 'secret' }] });
    }
    return slackOk({
      messages: [
        { type: 'message', user: 'U9999999999', ts: '1710000007.000000', text: 'secret two' },
        { type: 'message', user: identity.userId, ts: '1710000006.000000', text: 'mine' },
      ],
    });
  };
  const subscriptions = [{
    subscriptionId: 'project/design',
    selector: { kind: 'conversation', conversationId: 'C0123456789' },
  }];
  const token = 'xoxp-1234567890-1234567890-aaaaaaaaaaaaaaaaaaaaaaaa';
  const seeded = await pollSlackSubscriptions({
    token, identity, subscriptions, cursors: null, fetchImpl,
  });
  assert.equal(seeded.results[0].newIncomingCount, 0);
  assert.equal(seeded.results[0].newestCursor, '1710000005.000000');
  const polled = await pollSlackSubscriptions({
    token, identity, subscriptions, cursors: { 'project/design': '1710000005.000000' }, fetchImpl,
  });
  assert.equal(polled.results[0].newIncomingCount, 1);
  assert.equal(polled.results[0].newestCursor, '1710000007.000000');
  assert.equal(JSON.stringify(calls).includes('secret'), false);
});

test('pollSlackSubscriptions seeds a busy channel from its newest message without replaying history', async () => {
  const limits = [];
  const fetchImpl = async (_url, options) => {
    const params = new URLSearchParams(options.body);
    limits.push(params.get('limit'));
    if (!params.has('oldest')) {
      return slackOk({ has_more: true, messages: [{ type: 'message', user: 'U9999999999', ts: '1710000005.000000' }] });
    }
    assert.equal(params.get('oldest'), '1710000005.000000');
    return slackOk({ has_more: false, messages: [{ type: 'message', user: 'U9999999999', ts: '1710000006.000000' }] });
  };
  const args = {
    token: 'xoxp-1234567890-1234567890-aaaaaaaaaaaaaaaaaaaaaaaa',
    identity,
    subscriptions: [{ subscriptionId: 'project/design', selector: { kind: 'conversation', conversationId: 'C0123456789' } }],
    fetchImpl,
  };
  const seeded = await pollSlackSubscriptions({ ...args, cursors: null });
  assert.equal(seeded.results[0].newestCursor, '1710000005.000000');
  assert.equal(seeded.results[0].newIncomingCount, 0);
  const polled = await pollSlackSubscriptions({ ...args, cursors: { 'project/design': seeded.results[0].newestCursor } });
  assert.equal(polled.results[0].newIncomingCount, 1);
  assert.deepEqual(limits, ['1', '200']);
});

test('pollSlackSubscriptions counts thread replies and not the parent', async () => {
  const fetchImpl = async () => slackOk({
    messages: [
      { type: 'message', user: identity.userId, ts: '1710000001.000000', thread_ts: '1710000001.000000' },
      { type: 'message', user: 'U9999999999', ts: '1710000004.000000', thread_ts: '1710000001.000000' },
    ],
  });
  const polled = await pollSlackSubscriptions({
    token: 'xoxp-1234567890-1234567890-aaaaaaaaaaaaaaaaaaaaaaaa',
    identity,
    subscriptions: [{
      subscriptionId: 'project/thread',
      selector: { kind: 'thread', conversationId: 'C0123456789', threadTs: '1710000001.000000' },
    }],
    cursors: { 'project/thread': '1710000001.000000' },
    fetchImpl,
  });
  assert.equal(polled.results[0].newIncomingCount, 1);
});

test('pollSlackSubscriptions notifies for a new DM after seed without replaying older DMs', async () => {
  const fetchImpl = async (url, options) => {
    if (url.endsWith('conversations.list')) {
      return slackOk({
        channels: [
          { id: 'D0123456789', is_im: true, user: 'U1111111111' },
          { id: 'D0987654321', is_im: true, user: 'U2222222222' },
        ],
      });
    }
    const params = new URLSearchParams(options.body);
    if (params.get('channel') === 'D0123456789') {
      if (params.get('oldest')) return slackOk({ messages: [] });
      return slackOk({ messages: [{ type: 'message', user: 'U1111111111', ts: '1710000010.000000' }] });
    }
    return slackOk({ messages: [{ type: 'message', user: 'U2222222222', ts: '1710000090.000000' }] });
  };
  const subscriptions = [{ subscriptionId: 'project/dms', selector: { kind: 'ims' } }];
  const token = 'xoxp-1234567890-1234567890-aaaaaaaaaaaaaaaaaaaaaaaa';
  const seeded = await pollSlackSubscriptions({
    token, identity, subscriptions, cursors: null, fetchImpl,
  });
  assert.equal(seeded.results[0].newIncomingCount, 0);
  const polled = await pollSlackSubscriptions({
    token,
    identity,
    subscriptions,
    cursors: { 'project/dms': { D0123456789: '1710000010.000000' } },
    fetchImpl,
  });
  assert.equal(polled.results[0].newIncomingCount, 1);
  assert.equal(polled.results[0].newestCursor.D0987654321, '1710000090.000000');
});

test('pollSlackSubscriptions fails closed when Slack says more messages remain', async () => {
  await assert.rejects(
    () => pollSlackSubscriptions({
      token: 'xoxp-1234567890-1234567890-aaaaaaaaaaaaaaaaaaaaaaaa',
      identity,
      subscriptions: [{
        subscriptionId: 'project/design',
        selector: { kind: 'conversation', conversationId: 'C0123456789' },
      }],
      cursors: { 'project/design': '1710000001.000000' },
      fetchImpl: async () => slackOk({ has_more: true, messages: [{ type: 'message', user: 'U9999999999', ts: '1710000002.000000' }] }),
    }),
    (error) => error.code === 'SLACK_POLL_INCOMPLETE',
  );
});

test('dispatch polling emits each new bot alert separately, without replaying history or replies', async () => {
  const messages = [
    { type: 'message', bot_id: 'B0123456789', ts: '1710000005.000003', attachments: [{ text: 'alert' }] },
    { type: 'message', user: identity.userId, ts: '1710000005.000002', text: 'mine' },
    { type: 'message', bot_id: 'B0123456789', ts: '1710000005.000001', thread_ts: '1710000000.000000' },
    { type: 'message', subtype: 'message_changed', ts: '1710000005.000000' },
  ];
  assert.equal(isDispatchMessage(messages[0]), true);
  assert.equal(isDispatchMessage({ type: 'message', subtype: 'me_message', ts: '1710000006.000000' }), true);
  assert.equal(isDispatchMessage({ type: 'message', subtype: 'file_share', ts: '1710000006.000001' }), true);
  const fetchImpl = async () => slackOk({ messages });
  const seeded = await pollSlackDispatchMessages({
    token: 'xoxp-1234567890-1234567890-aaaaaaaaaaaaaaaaaaaaaaaa',
    conversationId: 'C0123456789', oldest: '0.000000', seed: true, fetchImpl,
  });
  assert.deepEqual(seeded.messageTimestamps, []);
  const polled = await pollSlackDispatchMessages({
    token: 'xoxp-1234567890-1234567890-aaaaaaaaaaaaaaaaaaaaaaaa',
    conversationId: 'C0123456789', oldest: '1710000004.000000', fetchImpl,
  });
  assert.deepEqual(polled.messageTimestamps, ['1710000005.000002', '1710000005.000003']);
});

test('dispatch polling catches the first message posted after an empty seed', async () => {
  const fetchImpl = async () => slackOk({ messages: [{ type: 'message', ts: '1710000001.000001', text: 'first' }] });
  const polled = await pollSlackDispatchMessages({
    token: 'xoxp-1234567890-1234567890-aaaaaaaaaaaaaaaaaaaaaaaa',
    conversationId: 'C0123456789', oldest: '0.000000', fetchImpl,
  });
  assert.deepEqual(polled.messageTimestamps, ['1710000001.000001']);
});


test('legacy feeds retain scope errors when Slack explicitly reports not_in_channel', async () => {
  await assert.rejects(pollSlackSubscriptions({
    token: 'xoxp-fixture-not-a-real-token-000000000000', identity,
    subscriptions: [{ subscriptionId: 'project/design', selector: { kind: 'conversation', conversationId: 'C0123456789' } }],
    cursors: { 'project/design': '1.0' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: 'not_in_channel' }) }),
  }), { code: 'SLACK_SCOPE_FAILED' });
});
