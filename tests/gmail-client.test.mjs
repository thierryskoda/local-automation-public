import assert from 'node:assert/strict';
import test from 'node:test';
import { createGmailReader, intervalQuery, READ_TOOLS } from '../connectors/gmail/client.mjs';

test('Gmail detector binds its session to the configured account before reading IDs', async () => {
  const opened = [];
  const reader = createGmailReader({ sessionFactory: options => {
    opened.push(options);
    return { async call(tool) {
      return tool === 'gmail.get_profile' ? { email: 'work@example.com' } : { message_ids: ['abc'] };
    }, close() {} };
  } });
  await assert.rejects(reader.readIds({ after: 1, before: 2 }), { code: 'GMAIL_ACCOUNT_UNVERIFIED' });
  await reader.checkAccount({ account: 'work@example.com' });
  assert.deepEqual(opened, [{ tools: READ_TOOLS, account: 'work@example.com' }]);
  assert.deepEqual(await reader.readIds({ after: 1, before: 2 }), ['abc']);
  await assert.rejects(reader.checkAccount({ account: 'personal@example.com' }), { code: 'GMAIL_ACCOUNT_MISMATCH' });
  assert.equal(opened.length, 1);
  reader.close();
});

const config = { account: 'owner@example.test' };
test('Gmail reader proves exact account and requests only IDs without recipient filtering', async () => {
  const calls = [];
  const reader = createGmailReader({ session: { call: async (tool, args) => {
    calls.push([tool, args]);
    return tool.endsWith('get_profile') ? { email: config.account } : { message_ids: ['abc'], next_page_token: null };
  }, close() {} } });
  await reader.checkAccount(config);
  assert.deepEqual(await reader.readIds({ after: 10, before: 20 }), ['abc']);
  assert.deepEqual(READ_TOOLS, ['gmail.get_profile', 'gmail.search_email_ids']);
  assert.deepEqual(calls[1], ['gmail.search_email_ids', { query: 'after:10 before:20 -in:sent -in:drafts -in:spam -in:trash', max_results: 100 }]);
});
test('Gmail reader rejects another connected account without exposing it', async () => {
  const reader = createGmailReader({ session: { call: async () => ({ email: 'other@example.test' }) } });
  await assert.rejects(reader.checkAccount(config), { code: 'GMAIL_ACCOUNT_MISMATCH' });
});
test('Gmail complete paging, stalled tokens, invalid IDs and the ten-page bound', async () => {
  let page = 0;
  const reader = createGmailReader({ session: { call: async (_tool, args) => {
    page++;
    assert.equal(args.next_page_token, page === 1 ? undefined : 'next');
    return page === 1 ? { message_ids: ['a'], next_page_token: 'next' } : { message_ids: ['b'], next_page_token: null };
  } } });
  assert.deepEqual(await reader.readIds({ after: 1, before: 2 }), ['a', 'b']);
  for (const result of [{ message_ids: ['a'], next_page_token: 'repeat' }, { message_ids: ['BODY'] }, { message_ids: Array(101).fill('a') }]) {
    const bad = createGmailReader({ session: { call: async () => result } });
    await assert.rejects(bad.readIds({ after: 1, before: 2 }));
  }
  let pages = 0;
  const bound = createGmailReader({ session: { call: async () => ({ message_ids: [(++pages).toString(16)], next_page_token: String(pages) }) } });
  await assert.rejects(bound.readIds({ after: 1, before: 2 }), { code: 'GMAIL_READ_BOUND' });
  assert.equal(pages, 10);
  assert.throws(() => intervalQuery({ after: '1', before: 2 }));
});


test('an explicit scoped query admits self-sent candidates while retaining the exact interval and mandatory exclusions on every page', async () => {
  const scope = 'from:me to:me subject:"Reminder:"';
  const queries = [];
  const reader = createGmailReader({ session: { call: async (_tool, args) => {
    queries.push(args.query);
    return args.next_page_token ? { message_ids: ['b'], next_page_token: null }
      : { message_ids: ['a'], next_page_token: 'second' };
  } } });
  assert.deepEqual(await reader.readIds({ after: 10, before: 20, query: scope }), ['a', 'b']);
  assert.deepEqual(queries, Array(2).fill('after:10 before:20 (from:me to:me subject:"Reminder:") -in:drafts -in:spam -in:trash'));
  assert(!queries[0].includes('-in:sent'));
  assert.equal(intervalQuery({ after: 10, before: 20, query: 'from:me OR to:me' }),
    'after:10 before:20 (from:me OR to:me) -in:drafts -in:spam -in:trash');
});

test('scoped queries cannot escape their enclosing filter or exceed the configured bound', () => {
  for (const query of ['', ' ', ' from:me', 'from:me ', 'x'.repeat(1025), 'from:me\nOR in:trash',
    ') OR in:trash (', 'subject:"open', '({)}', 'from:me\\)']) {
    assert.throws(() => intervalQuery({ after: 1, before: 2, query }), { code: 'GMAIL_QUERY_INVALID' });
  }
  assert.equal(intervalQuery({ after: 1, before: 2, query: '{from:me to:me} (subject:"(booked)")' }),
    'after:1 before:2 ({from:me to:me} (subject:"(booked)")) -in:drafts -in:spam -in:trash');
});
