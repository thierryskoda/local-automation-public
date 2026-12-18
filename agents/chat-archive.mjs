import { createHash } from 'node:crypto';
import path from 'node:path';

import { AutomationError } from '../core/errors.mjs';
import { acquireProcessLock, readPrivateJson } from '../core/private-state.mjs';
import { AppServerClient, lockdownConfig } from './app-server.mjs';
import { CHAT_RECEIPT_SCHEMA, DEFAULT_CHAT_STATE_DIR } from './chat.mjs';
import { receiptRule } from './chat-policy.mjs';

const KEY = /^[0-9a-f]{32,64}$/;
const HASH = /^[0-9a-f]{64}$/;
const THREAD_ID = /^[0-9a-f-]{36}$/;
const digest = value => createHash('sha256').update(value).digest('hex');

// A receipt delivered under a project's local profile name records its built-in profile.
function hasKnownProfile(receipt) {
  try { return Boolean(receiptRule(receipt, DEFAULT_CHAT_STATE_DIR)); } catch { return false; }
}

// The project must verify the event outcome before calling this operation. A
// delivery receipt and a matching final answer do not establish task success.
export async function archiveCompletedDelivery(key, {
  stateDir = DEFAULT_CHAT_STATE_DIR,
  clientFactory = () => new AppServerClient(),
} = {}) {
  if (!KEY.test(key)) throw new AutomationError('CHAT_KEY_INVALID', 'The chat receipt key is invalid.');
  const release = acquireProcessLock(path.join(stateDir, 'locks', `${key}.lock`));
  if (!release) throw new AutomationError('CHAT_DELIVERY_BUSY', 'This chat delivery is still running.');
  let releaseThread;
  try {
    const receipt = readPrivateJson(path.join(stateDir, 'receipts', `${key}.json`), 'CHAT_RECEIPT_INVALID', 512 * 1024);
    if (receipt.schema !== CHAT_RECEIPT_SCHEMA || receipt.key !== key || receipt.state !== 'done'
        || !hasKnownProfile(receipt) || !['start', 'continue'].includes(receipt.intent)
        || !receipt.request || receipt.request.key !== key || receipt.request.profile !== receipt.profile
        || (receipt.intent === 'start' ? receipt.request.threadId !== undefined
          : receipt.request.threadId !== receipt.threadId)
        || typeof receipt.request.cwd !== 'string' || !path.isAbsolute(receipt.request.cwd)
        || !HASH.test(receipt.requestSha256 ?? '') || digest(JSON.stringify(receipt.request)) !== receipt.requestSha256
        || !THREAD_ID.test(receipt.threadId ?? '') || !HASH.test(receipt.textSha256 ?? '')
        || typeof receipt.request.text !== 'string' || digest(receipt.request.text) !== receipt.textSha256
        || !HASH.test(receipt.replySha256 ?? '') || typeof receipt.reply !== 'string'
        || typeof receipt.turnId !== 'string' || !receipt.turnId || receipt.turnId.length > 200
        || digest(receipt.reply) !== receipt.replySha256) {
      throw new AutomationError('CHAT_ARCHIVE_RECEIPT_INVALID', 'The completed chat receipt is unavailable or invalid.');
    }
    releaseThread = acquireProcessLock(path.join(stateDir, 'thread-locks', `${receipt.threadId}.lock`));
    if (!releaseThread) throw new AutomationError('CHAT_THREAD_BUSY', 'Another event is using this chat.');
    const client = clientFactory();
    try {
      await client.initialize();
      // Resume acquires Codex's thread ownership before we inspect its latest
      // turn. Another app-server connection cannot start a competing turn.
      const { config } = await client.request('config/read', { cwd: receipt.request.cwd });
      const result = await client.request('thread/resume', { threadId: receipt.threadId,
        cwd: receipt.request.cwd, sandbox: 'read-only', approvalPolicy: 'never',
        config: { ...lockdownConfig(config), notify: [] } });
      const thread = result?.thread;
      if (thread?.id !== receipt.threadId || !Object.hasOwn(thread, 'section') || thread.section !== null
          || !['idle', 'notLoaded'].includes(thread.status?.type)) {
        throw new AutomationError('CHAT_ARCHIVE_INELIGIBLE', 'The chat is active, organized, or its current state is unavailable.');
      }
      const page = await client.request('thread/turns/list', { threadId: receipt.threadId,
        limit: 1, cursor: null, itemsView: 'full', sortDirection: 'desc' });
      const turn = page?.data?.length === 1 ? page.data[0] : null;
      const users = turn?.items?.filter(item => item?.type === 'userMessage');
      const finals = turn?.items?.filter(item => item?.type === 'agentMessage' && item.phase === 'final_answer');
      const content = users?.length === 1 ? users[0].content : null;
      if (turn?.id !== receipt.turnId || turn.status !== 'completed' || !Array.isArray(content) || content.length !== 1
          || content[0]?.type !== 'text' || typeof content[0].text !== 'string'
          || digest(content[0].text) !== receipt.textSha256 || finals?.length !== 1
          || typeof finals[0].text !== 'string' || digest(finals[0].text) !== receipt.replySha256) {
        throw new AutomationError('CHAT_ARCHIVE_TURN_CHANGED', 'The latest chat turn does not match the completed event.');
      }
      await client.request('thread/archive', { threadId: receipt.threadId });
      return { status: 'archived', threadId: receipt.threadId };
    } finally { client.close(); }
  } finally {
    releaseThread?.();
    release();
  }
}
