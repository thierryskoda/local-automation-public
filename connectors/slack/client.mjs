import { createHash } from 'node:crypto';

import { AutomationError } from '../../core/errors.mjs';

export class SlackClientError extends AutomationError {}

const SLACK_API_ORIGIN = 'https://slack.com';
const ALLOWED_METHODS = new Set([
  'auth.test',
  'conversations.history',
  'conversations.info',
  'conversations.list',
  'conversations.replies',
]);
const SLACK_TS_RE = /^(?:0|[1-9][0-9]{0,17})\.[0-9]{1,6}$/;
const CONVERSATION_ID_RE = /^[CDG][A-Z0-9]{8,32}$/;
const USER_ID_RE = /^[UW][A-Z0-9]{8,32}$/;
const TEAM_ID_RE = /^T[A-Z0-9]{8,32}$/;
const USER_TOKEN_RE = /^xoxp-[A-Za-z0-9-]{20,240}$/;
const MAX_PAGE_MESSAGES = 200;
const MAX_IMS = 50;

export function requireUserToken(value) {
  if (typeof value !== 'string' || !USER_TOKEN_RE.test(value)) {
    throw new SlackClientError('INVALID_SLACK_CREDENTIALS', 'The Slack connector requires a user token in a private credentials file.');
  }
  return value;
}

export function requireConversationId(value) {
  if (typeof value !== 'string' || !CONVERSATION_ID_RE.test(value)) {
    throw new SlackClientError('INVALID_SLACK_SELECTOR', 'Each Slack conversation selector must use an exact conversation ID.');
  }
  return value;
}

export function requireSlackTs(value, code = 'INVALID_SLACK_CURSOR') {
  if (typeof value !== 'string' || !SLACK_TS_RE.test(value)) {
    throw new SlackClientError(code, 'A Slack cursor is invalid.');
  }
  return value;
}

export function compareSlackTs(left, right) {
  const parsedLeft = requireSlackTs(left);
  const parsedRight = requireSlackTs(right);
  const [leftSeconds, leftFraction = '0'] = parsedLeft.split('.');
  const [rightSeconds, rightFraction = '0'] = parsedRight.split('.');
  if (BigInt(leftSeconds) !== BigInt(rightSeconds)) {
    return BigInt(leftSeconds) < BigInt(rightSeconds) ? -1 : 1;
  }
  const leftPadded = leftFraction.padEnd(6, '0');
  const rightPadded = rightFraction.padEnd(6, '0');
  if (leftPadded === rightPadded) return 0;
  return BigInt(leftPadded) < BigInt(rightPadded) ? -1 : 1;
}

export function maxSlackTs(values, fallback = '0.000000') {
  return values.reduce((best, value) => (compareSlackTs(value, best) > 0 ? value : best), fallback);
}

export function identityFingerprint({ teamId, userId }) {
  if (typeof teamId !== 'string' || !TEAM_ID_RE.test(teamId) || typeof userId !== 'string' || !USER_ID_RE.test(userId)) {
    throw new SlackClientError('SLACK_IDENTITY_INVALID', 'Slack authentication did not return a stable user identity.');
  }
  return createHash('sha256').update(`slack-identity:v1:${teamId}:${userId}`, 'utf8').digest('hex');
}

export function isIncomingUserMessage(message, userId, { threadTs = null } = {}) {
  if (!message || Array.isArray(message) || typeof message !== 'object' || message.type !== 'message') return false;
  if (typeof message.subtype === 'string' && message.subtype.length > 0) return false;
  if (typeof message.bot_id === 'string' && message.bot_id.length > 0) return false;
  if (typeof message.user !== 'string' || message.user === userId) return false;
  if (!USER_ID_RE.test(message.user) || !SLACK_TS_RE.test(message.ts)) return false;
  if (threadTs === null) {
    if (typeof message.thread_ts === 'string' && message.thread_ts !== message.ts) return false;
    return true;
  }
  return message.thread_ts === threadTs && message.ts !== threadTs;
}

function requirePlainObject(value, code, message) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SlackClientError(code, message);
  }
  return value;
}

async function slackMethod(method, token, params, fetchImpl, { conversationRemovalCode = 'SLACK_SCOPE_FAILED' } = {}) {
  if (!ALLOWED_METHODS.has(method)) {
    throw new SlackClientError('SLACK_METHOD_DENIED', 'The Slack connector refused an undocumented API method.');
  }
  const url = `${SLACK_API_ORIGIN}/api/${method}`;
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    body.set(key, String(value));
  }
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
  } catch {
    throw new SlackClientError('SLACK_NETWORK_FAILED', 'The Slack API could not be reached.');
  }
  if (response.status === 429) {
    throw new SlackClientError('SLACK_RATE_LIMITED', 'Slack asked the connector to slow down.');
  }
  if (!response.ok) {
    throw new SlackClientError('SLACK_HTTP_FAILED', 'The Slack API returned an unexpected HTTP status.');
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new SlackClientError('SLACK_RESPONSE_INVALID', 'The Slack API returned an invalid payload.');
  }
  const data = requirePlainObject(payload, 'SLACK_RESPONSE_INVALID', 'The Slack API returned an invalid payload.');
  if (data.ok !== true) {
    const error = data.error === 'invalid_auth' || data.error === 'not_authed' || data.error === 'token_revoked' || data.error === 'token_expired'
      ? 'SLACK_AUTH_FAILED'
      : data.error === 'not_in_channel'
        ? conversationRemovalCode
        : data.error === 'missing_scope' || data.error === 'channel_not_found' || data.error === 'thread_not_found'
          ? 'SLACK_SCOPE_FAILED'
          : data.error === 'ratelimited'
            ? 'SLACK_RATE_LIMITED'
            : 'SLACK_API_FAILED';
    throw new SlackClientError(error, 'The Slack API refused the request.');
  }
  return data;
}

function requireMessages(data) {
  if (!Array.isArray(data.messages)) {
    throw new SlackClientError('SLACK_RESPONSE_INVALID', 'The Slack API returned an invalid payload.');
  }
  return data.messages.filter((message) => message && typeof message === 'object' && !Array.isArray(message) && SLACK_TS_RE.test(message.ts));
}

async function fetchHistoryPage({ token, channel, oldest, threadTs, limit = MAX_PAGE_MESSAGES, fetchImpl }) {
  const method = threadTs ? 'conversations.replies' : 'conversations.history';
  return slackMethod(method, token, {
    channel,
    ts: threadTs || undefined,
    oldest: oldest && oldest !== '0.000000' ? oldest : undefined,
    inclusive: 'false',
    limit: String(limit),
  }, fetchImpl);
}

// Slack apps use several message subtypes. Only edits, deletions, and thread
// replies are excluded so each new top-level post reaches triage once.
export function isDispatchMessage(message) {
  return message?.type === 'message' && SLACK_TS_RE.test(message.ts)
    && message.subtype !== 'message_changed' && message.subtype !== 'message_deleted'
    && (!message.thread_ts || message.thread_ts === message.ts);
}

// A thread watch is waiting for someone else. Edits are not new replies. File shares
// and bots stay, because a recording often arrives as a file or a meeting bot.
export function isThreadJobReply(message, { threadTs, userId } = {}) {
  if (!message || Array.isArray(message) || typeof message !== 'object' || message.type !== 'message') return false;
  if (message.subtype === 'message_changed' || message.subtype === 'message_deleted') return false;
  if (!SLACK_TS_RE.test(message.ts) || message.thread_ts !== threadTs || message.ts === threadTs) return false;
  if (message.user === userId) return false;
  return true;
}

export async function pollSlackDispatchMessages({ token, conversationId, oldest, seed = false, fetchImpl = fetch }) {
  requireUserToken(token);
  requireConversationId(conversationId);
  requireSlackTs(oldest);
  const data = await fetchHistoryPage({
    token, channel: conversationId, oldest, threadTs: null,
    limit: seed ? 1 : MAX_PAGE_MESSAGES, fetchImpl,
  });
  if (data.has_more === true && !seed) {
    throw new SlackClientError('SLACK_POLL_INCOMPLETE', 'Slack returned more messages than one poll may read.');
  }
  const messages = requireMessages(data);
  const newestCursor = maxSlackTs(messages.map((message) => message.ts), oldest);
  return {
    newestCursor,
    messageTimestamps: seed ? []
      : messages.filter((message) => isDispatchMessage(message) && compareSlackTs(message.ts, oldest) > 0)
        .map((message) => message.ts).sort(compareSlackTs),
  };
}

export async function latestThreadTs({ token, conversationId, threadTs, fetchImpl = fetch }) {
  requireUserToken(token);
  requireConversationId(conversationId);
  requireSlackTs(threadTs);
  let cursor;
  let newest = threadTs;
  for (let page = 0; page < 10; page += 1) {
    const data = await slackMethod('conversations.replies', token, {
      channel: conversationId, ts: threadTs, limit: String(MAX_PAGE_MESSAGES), cursor,
    }, fetchImpl);
    newest = maxSlackTs(requireMessages(data).map((message) => message.ts), newest);
    cursor = data.response_metadata?.next_cursor;
    if (typeof cursor !== 'string' || cursor.length === 0) return newest;
  }
  throw new SlackClientError('SLACK_POLL_INCOMPLETE', 'The Slack thread is too long to seed a watch safely.');
}

export async function pollThreadJobReplies({ token, userId, conversationId, threadTs, oldest, fetchImpl = fetch }) {
  requireUserToken(token);
  requireConversationId(conversationId);
  requireSlackTs(threadTs);
  requireSlackTs(oldest);
  if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) {
    throw new SlackClientError('SLACK_IDENTITY_INVALID', 'Slack authentication did not return a stable user identity.');
  }
  const data = await fetchHistoryPage({
    token, channel: conversationId, oldest, threadTs, fetchImpl,
  });
  if (data.has_more === true) {
    throw new SlackClientError('SLACK_POLL_INCOMPLETE', 'Slack returned more replies than one poll may read.');
  }
  const messages = requireMessages(data);
  return {
    newestCursor: maxSlackTs(messages.map((message) => message.ts), oldest),
    timestamps: messages
      .filter((message) => isThreadJobReply(message, { threadTs, userId }) && compareSlackTs(message.ts, oldest) > 0)
      .map((message) => message.ts)
      .sort(compareSlackTs),
  };
}

export async function fetchThreadJobReply(token, conversationId, threadTs, ts, userId, fetchImpl = fetch) {
  requireUserToken(token);
  requireConversationId(conversationId);
  requireSlackTs(threadTs);
  requireSlackTs(ts);
  if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) {
    throw new SlackClientError('SLACK_IDENTITY_INVALID', 'Slack authentication did not return a stable user identity.');
  }
  const data = await slackMethod('conversations.replies', token, {
    channel: conversationId, ts: threadTs, oldest: ts, latest: ts, inclusive: 'true', limit: '5',
  }, fetchImpl);
  const message = requireMessages(data).find((item) => item.ts === ts && isThreadJobReply(item, { threadTs, userId }));
  if (!message) throw new SlackClientError('SLACK_MESSAGE_MISSING', 'The Slack reply could not be read.');
  return message;
}

export async function fetchSlackDispatchMessage(token, conversationId, ts, fetchImpl = fetch) {
  requireUserToken(token);
  requireConversationId(conversationId);
  requireSlackTs(ts);
  const data = await slackMethod('conversations.history', token, {
    channel: conversationId, oldest: ts, latest: ts, inclusive: 'true', limit: '1',
  }, fetchImpl);
  const message = requireMessages(data).find((item) => item.ts === ts && isDispatchMessage(item));
  if (!message) throw new SlackClientError('SLACK_MESSAGE_MISSING', 'The Slack message could not be read.');
  return message;
}

export function summarizeMessages(messages, { userId, oldest, threadTs = null }) {
  const knownOldest = oldest && oldest !== '0.000000' ? oldest : null;
  const newestCursor = maxSlackTs(messages.map((message) => message.ts), knownOldest || '0.000000');
  if (knownOldest && compareSlackTs(newestCursor, knownOldest) < 0) {
    throw new SlackClientError('SLACK_CURSOR_ROLLBACK', 'A Slack cursor moved backwards.');
  }
  const newIncomingCount = knownOldest === null
    ? 0
    : messages.filter((message) => isIncomingUserMessage(message, userId, { threadTs })
      && compareSlackTs(message.ts, knownOldest) > 0).length;
  return { newestCursor, newIncomingCount };
}

export async function inspectSlackAuth(token, fetchImpl = fetch) {
  const data = await slackMethod('auth.test', requireUserToken(token), {}, fetchImpl);
  if (typeof data.bot_id === 'string' && data.bot_id.length > 0) {
    throw new SlackClientError('SLACK_BOT_TOKEN_UNSUPPORTED', 'The Slack connector requires a user token, not a bot token.');
  }
  return {
    teamId: data.team_id,
    userId: data.user_id,
    identitySha256: identityFingerprint({ teamId: data.team_id, userId: data.user_id }),
  };
}

async function listDirectConversations(token, fetchImpl) {
  const ids = [];
  let cursor;
  for (let page = 0; page < 5; page += 1) {
    const data = await slackMethod('conversations.list', token, {
      types: 'im',
      exclude_archived: 'true',
      limit: '200',
      cursor,
    }, fetchImpl);
    const channels = Array.isArray(data.channels) ? data.channels : [];
    for (const channel of channels) {
      if (!channel || channel.is_im !== true || channel.is_user_deleted === true) continue;
      ids.push(requireConversationId(channel.id));
      if (ids.length > MAX_IMS) {
        throw new SlackClientError('SLACK_IM_LIMIT', 'Too many Slack direct conversations are visible; name exact conversation IDs instead.');
      }
    }
    cursor = data.response_metadata?.next_cursor;
    if (typeof cursor !== 'string' || cursor.length === 0) return [...new Set(ids)].sort();
  }
  throw new SlackClientError('SLACK_POLL_INCOMPLETE', 'Slack returned more direct conversations than one poll may read.');
}

async function pollExactConversation({ token, userId, conversationId, oldest, threadTs, seedLatest = false, fetchImpl }) {
  const data = await fetchHistoryPage({
    token,
    channel: conversationId,
    oldest: oldest && oldest !== '0.000000' ? oldest : undefined,
    threadTs,
    limit: seedLatest ? 1 : MAX_PAGE_MESSAGES,
    fetchImpl,
  });
  if (data.has_more === true && !seedLatest) {
    throw new SlackClientError('SLACK_POLL_INCOMPLETE', 'Slack returned more messages than one poll may read.');
  }
  const messages = requireMessages(data);
  if (data.has_more === true && messages.length === 0) {
    throw new SlackClientError('SLACK_POLL_INCOMPLETE', 'Slack returned more messages than one poll may read.');
  }
  return summarizeMessages(messages, { userId, oldest: oldest || '0.000000', threadTs });
}

function cursorEventId(subscriptionId, newestCursor) {
  if (typeof newestCursor === 'string') return `slack:${subscriptionId}:${newestCursor}`;
  const digest = createHash('sha256').update(JSON.stringify(newestCursor), 'utf8').digest('hex').slice(0, 16);
  return `slack:${subscriptionId}:${digest}`;
}

export async function pollSlackSubscriptions({
  token,
  identity,
  subscriptions,
  cursors,
  fetchImpl = fetch,
}) {
  requireUserToken(token);
  const results = [];
  for (const subscription of subscriptions) {
    const { subscriptionId, selector } = subscription;
    if (selector.kind === 'conversation' || selector.kind === 'thread') {
      const oldest = cursors === null ? '0.000000' : requireSlackTs(cursors[subscriptionId]);
      const summary = await pollExactConversation({
        token,
        userId: identity.userId,
        conversationId: selector.conversationId,
        oldest: cursors === null ? '0.000000' : oldest,
        threadTs: selector.kind === 'thread' ? selector.threadTs : null,
        seedLatest: cursors === null && selector.kind === 'conversation',
        fetchImpl,
      });
      results.push({
        sourceId: subscriptionId,
        newestCursor: summary.newestCursor,
        newIncomingCount: cursors === null ? 0 : summary.newIncomingCount,
        eventId: cursorEventId(subscriptionId, summary.newestCursor),
      });
      continue;
    }
    if (selector.kind !== 'ims') {
      throw new SlackClientError('INVALID_SLACK_SELECTOR', 'Each Slack selector must be conversation, thread, or ims.');
    }
    const conversationIds = await listDirectConversations(token, fetchImpl);
    const previous = cursors === null ? {} : cursors[subscriptionId];
    if (cursors !== null && (previous === null || typeof previous !== 'object' || Array.isArray(previous))) {
      throw new SlackClientError('INVALID_SLACK_CURSOR', 'A Slack cursor is invalid.');
    }
    const watermark = Object.values(previous).length > 0 ? maxSlackTs(Object.values(previous)) : '0.000000';
    const nextCursors = {};
    let newIncomingCount = 0;
    for (const conversationId of conversationIds) {
      const known = previous[conversationId];
      const oldest = cursors === null
        ? '0.000000'
        : known === undefined ? watermark : requireSlackTs(known);
      const summary = await pollExactConversation({
        token,
        userId: identity.userId,
        conversationId,
        oldest,
        threadTs: null,
        seedLatest: cursors === null,
        fetchImpl,
      });
      nextCursors[conversationId] = summary.newestCursor;
      if (cursors !== null) newIncomingCount += summary.newIncomingCount;
    }
    results.push({
      sourceId: subscriptionId,
      newestCursor: nextCursors,
      newIncomingCount: cursors === null ? 0 : newIncomingCount,
      eventId: cursorEventId(subscriptionId, nextCursors),
    });
  }
  return { results };
}

export async function listSlackConversations(token, fetchImpl = fetch) {
  requireUserToken(token);
  const conversations = [];
  let cursor;
  for (let page = 0; page < 10; page += 1) {
    const data = await slackMethod('conversations.list', token, {
      types: 'public_channel,private_channel,im,mpim',
      exclude_archived: 'true',
      limit: '200',
      cursor,
    }, fetchImpl);
    const channels = Array.isArray(data.channels) ? data.channels : [];
    for (const channel of channels) {
      if (!channel || typeof channel.id !== 'string' || !CONVERSATION_ID_RE.test(channel.id)) continue;
      const kind = channel.is_im ? 'im' : channel.is_mpim ? 'mpim' : channel.is_private ? 'private_channel' : 'public_channel';
      const label = kind === 'im'
        ? (typeof channel.user === 'string' && USER_ID_RE.test(channel.user) ? `direct:${channel.user}` : 'direct')
        : (typeof channel.name === 'string' ? channel.name : channel.id);
      conversations.push({ id: channel.id, kind, label });
    }
    cursor = data.response_metadata?.next_cursor;
    if (typeof cursor !== 'string' || cursor.length === 0) break;
  }
  return conversations;
}

// Snapshot mode reads every page and revisits every extant thread; timestamps alone
// cannot reveal edited posts or new replies on old parents. No source state advances
// until this bounded scan completes. See Slack's conversations.history/replies docs.
export async function readSlackConversation({ token, conversationId, fetchImpl = fetch,
  limits = { pages: 40, messages: 3000, threads: 50 } }) {
  requireUserToken(token);
  requireConversationId(conversationId);
  // Only snapshot subscriptions treat explicit removal as a terminal lifecycle
  // change. Legacy feeds retain their existing scope-error and retry semantics.
  const lifecycleErrors = { conversationRemovalCode: 'SLACK_CONVERSATION_INACTIVE' };
  const info = await slackMethod('conversations.info', token, { channel: conversationId }, fetchImpl, lifecycleErrors);
  const channel = requirePlainObject(info.channel, 'SLACK_RESPONSE_INVALID', 'Slack returned invalid conversation metadata.');
  if (channel.id !== conversationId) throw new SlackClientError('SLACK_RESPONSE_INVALID', 'Slack returned invalid conversation metadata.');
  if (channel.is_archived === true || channel.is_member === false) {
    throw new SlackClientError('SLACK_CONVERSATION_INACTIVE', 'The subscribed Slack conversation is no longer active for this user.');
  }
  let pages = 0;
  const messages = new Map();
  const threads = new Set();
  async function readPages(method, threadTs) {
    let cursor;
    const cursors = new Set();
    for (;;) {
      if (++pages > limits.pages) throw new SlackClientError('SLACK_SNAPSHOT_BOUND', 'The complete conversation exceeds the configured snapshot bound.');
      const data = await slackMethod(method, token, { channel: conversationId, ts: threadTs, cursor, limit: 200 }, fetchImpl, lifecycleErrors);
      if (!Array.isArray(data.messages)) throw new SlackClientError('SLACK_RESPONSE_INVALID', 'Slack returned an invalid message page.');
      for (const message of data.messages) {
        requirePlainObject(message, 'SLACK_RESPONSE_INVALID', 'Slack returned an invalid message.');
        requireSlackTs(message.ts, 'SLACK_RESPONSE_INVALID');
        if (message.type !== 'message' || ['message_changed', 'message_deleted'].includes(message.subtype)) continue;
        if (threadTs && message.ts !== threadTs && message.thread_ts !== threadTs) {
          throw new SlackClientError('SLACK_RESPONSE_INVALID', 'Slack returned a reply from an unexpected thread.');
        }
        const previous = messages.get(message.ts);
        // The replies endpoint supplies the newer parent version if it changed
        // during paging; every subsequent poll reconciles the whole snapshot.
        if (previous && threadTs && message.ts !== threadTs && JSON.stringify(previous) !== JSON.stringify(message)) {
          throw new SlackClientError('SLACK_SNAPSHOT_CONFLICT', 'Slack changed a message while a snapshot was being read.');
        }
        messages.set(message.ts, message);
        if (messages.size > limits.messages) throw new SlackClientError('SLACK_SNAPSHOT_BOUND', 'The complete conversation exceeds the configured snapshot bound.');
        if (message.reply_count !== undefined && (!Number.isSafeInteger(message.reply_count) || message.reply_count < 0)) {
          throw new SlackClientError('SLACK_RESPONSE_INVALID', 'Slack returned an invalid thread count.');
        }
        if (!threadTs && Number.isSafeInteger(message.reply_count) && message.reply_count > 0) threads.add(message.ts);
        if (!threadTs && message.thread_ts && message.thread_ts !== message.ts) {
          threads.add(requireSlackTs(message.thread_ts, 'SLACK_RESPONSE_INVALID'));
        }
      }
      const next = data.response_metadata?.next_cursor;
      if (next !== undefined && (typeof next !== 'string' || next.length > 2000)) {
        throw new SlackClientError('SLACK_RESPONSE_INVALID', 'Slack returned an invalid page cursor.');
      }
      if (!next) {
        if (data.has_more === true) throw new SlackClientError('SLACK_POLL_INCOMPLETE', 'Slack omitted the cursor for an incomplete page.');
        break;
      }
      if (cursors.has(next)) throw new SlackClientError('SLACK_POLL_INCOMPLETE', 'Slack repeated a page cursor.');
      cursors.add(next);
      cursor = next;
    }
  }
  await readPages('conversations.history');
  if (threads.size > limits.threads) throw new SlackClientError('SLACK_SNAPSHOT_BOUND', 'The complete conversation exceeds the configured snapshot bound.');
  for (const ts of threads) await readPages('conversations.replies', ts);
  return [...messages.values()].sort((left, right) => compareSlackTs(left.ts, right.ts));
}
