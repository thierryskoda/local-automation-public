import { ConnectedTools } from '../../agents/connected-tools.mjs';
import { AutomationError } from '../../core/errors.mjs';

export const READ_TOOLS = Object.freeze(['gmail.get_profile', 'gmail.search_email_ids']);
export const MESSAGE_ID = /^[a-f0-9]{1,32}$/;
const fail = (code) => { throw new AutomationError(code, 'The Gmail source could not be read safely.'); };

// Queries are trusted local configuration, but must remain one enclosed operand so
// an OR or unmatched group cannot bypass the mandatory interval and label filters.
export function validateQuery(query) {
  if (typeof query !== 'string' || query.length === 0 || query.length > 1024
    || query.trim() !== query || /[\x00-\x1f\x7f\\]/.test(query)) fail('GMAIL_QUERY_INVALID');
  const groups = [];
  let quoted = false;
  for (const character of query) {
    if (character === '"') quoted = !quoted;
    if (quoted || character === '"') continue;
    if (character === '(' || character === '{') groups.push(character);
    if ((character === ')' && groups.pop() !== '(') || (character === '}' && groups.pop() !== '{')) fail('GMAIL_QUERY_INVALID');
  }
  if (quoted || groups.length) fail('GMAIL_QUERY_INVALID');
  return query;
}

// No recipient filter: delivered CC and alias messages remain candidates. Full-message
// timestamp and label checks belong to the project handler, before any agent sees text.
export function intervalQuery({ after, before, query }) {
  if (!Number.isSafeInteger(after) || !Number.isSafeInteger(before) || after < 0 || before <= after) fail('GMAIL_INTERVAL_INVALID');
  const scope = query === undefined ? '-in:sent' : `(${validateQuery(query)})`;
  return `after:${after} before:${before} ${scope} -in:drafts -in:spam -in:trash`;
}

export function createGmailReader({ session, sessionFactory = options => new ConnectedTools(options) } = {}) {
  let account;
  return {
    async checkAccount(config) {
      if (account !== undefined && account !== config.account) fail('GMAIL_ACCOUNT_MISMATCH');
      account = config.account;
      session ??= sessionFactory({ tools: READ_TOOLS, account });
      const profile = await session.call('gmail.get_profile', {});
      if (profile?.email !== config.account) fail('GMAIL_ACCOUNT_MISMATCH');
    },
    async readIds(interval) {
      if (!session) fail('GMAIL_ACCOUNT_UNVERIFIED');
      const query = intervalQuery(interval);
      const ids = new Set();
      const tokens = new Set();
      let token;
      for (let page = 0; page < 10; page++) {
        const result = await session.call('gmail.search_email_ids', {
          query, max_results: 100, ...(token ? { next_page_token: token } : {}),
        });
        if (!Array.isArray(result?.message_ids) || result.message_ids.length > 100) fail('GMAIL_SOURCE_INVALID');
        for (const id of result.message_ids) {
          if (typeof id !== 'string' || !MESSAGE_ID.test(id) || ids.has(id)) fail('GMAIL_SOURCE_INVALID');
          ids.add(id);
        }
        token = result.next_page_token;
        if (token === null || token === undefined || token === '') return [...ids];
        if (typeof token !== 'string' || token.length > 4096 || tokens.has(token)) fail('GMAIL_PAGING_INVALID');
        tokens.add(token);
      }
      fail('GMAIL_READ_BOUND');
    },
    close() { session?.close(); },
  };
}
