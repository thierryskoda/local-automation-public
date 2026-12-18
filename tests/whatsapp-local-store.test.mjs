import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  defaultLocalStorePaths,
  inspectLocalStore,
  localChatIdentitySha256,
  pollLocalChats,
  readLocalChat,
  readLocalChatAfter,
} from '../connectors/whatsapp/local-store.mjs';

function makeStore(t) {
  const sharedRoot = mkdtempSync(path.join(os.tmpdir(), 'whatsapp-local-store-test-'));
  const databasePath = path.join(sharedRoot, 'ChatStorage.sqlite');
  const contactsPath = path.join(sharedRoot, 'ContactsV2.sqlite');
  const mediaRoot = path.join(sharedRoot, 'Message', 'Media', 'fixture');
  mkdirSync(mediaRoot, { recursive: true });
  writeFileSync(path.join(mediaRoot, 'voice.opus'), 'voice');

  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE ZWACHATSESSION (
      Z_PK INTEGER PRIMARY KEY,
      ZSESSIONTYPE INTEGER,
      ZCONTACTJID TEXT,
      ZPARTNERNAME TEXT
    );
    CREATE TABLE ZWAGROUPMEMBER (
      Z_PK INTEGER PRIMARY KEY,
      ZCONTACTNAME TEXT,
      ZFIRSTNAME TEXT,
      ZMEMBERJID TEXT
    );
    CREATE TABLE ZWAMEDIAITEM (
      Z_PK INTEGER PRIMARY KEY,
      ZFILESIZE INTEGER,
      ZMOVIEDURATION REAL,
      ZMEDIALOCALPATH TEXT,
      ZTHUMBNAILLOCALPATH TEXT,
      ZTITLE TEXT,
      ZMEDIAURL TEXT,
      ZMEDIAKEY BLOB
    );
    CREATE TABLE ZWAMESSAGE (
      Z_PK INTEGER PRIMARY KEY,
      ZISFROMME INTEGER,
      ZMESSAGETYPE INTEGER,
      ZCHATSESSION INTEGER,
      ZGROUPMEMBER INTEGER,
      ZMEDIAITEM INTEGER,
      ZMESSAGEDATE REAL,
      ZPUSHNAME TEXT,
      ZSTANZAID TEXT,
      ZTEXT TEXT
    );
  `);
  database.prepare('INSERT INTO ZWACHATSESSION VALUES (?, ?, ?, ?)').run(1, 0, 'person@s.whatsapp.net', 'Expected Chat');
  database.prepare('INSERT INTO ZWACHATSESSION VALUES (?, ?, ?, ?)').run(2, 1, 'group@g.us', 'Expected Group');
  database.prepare('INSERT INTO ZWAGROUPMEMBER VALUES (?, ?, ?, ?)').run(1, 'Participant', null, 'member-lid');
  database.prepare('INSERT INTO ZWAMEDIAITEM VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(1, 5, 4.5, 'Media/fixture/voice.opus', null, 'Voice note', null, Buffer.from('key'));
  const insertMessage = database.prepare('INSERT INTO ZWAMESSAGE VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insertMessage.run(1, 0, 0, 1, null, null, 800000000, 'Expected Chat', 'direct-1', 'Hello');
  insertMessage.run(2, 0, 2, 2, 1, 1, 800000001, 'Participant', 'group-1', null);
  insertMessage.run(3, 1, 0, 2, null, null, 800000002, null, 'group-2', 'Reply');
  database.close();
  const contacts = new DatabaseSync(contactsPath);
  contacts.exec(`
    CREATE TABLE ZWAADDRESSBOOKCONTACT (
      ZLID TEXT,
      ZWHATSAPPID TEXT,
      ZFULLNAME TEXT,
      ZGIVENNAME TEXT,
      ZBUSINESSNAME TEXT,
      ZUSERNAME TEXT
    );
  `);
  contacts.prepare('INSERT INTO ZWAADDRESSBOOKCONTACT VALUES (?, ?, ?, ?, ?, ?)').run(
    'member-lid', null, 'Participant', null, null, null,
  );
  contacts.close();
  t.after(() => rmSync(sharedRoot, { recursive: true, force: true }));
  return { sharedRoot, databasePath, contactsPath };
}

test('inspectLocalStore proves the bounded read-only schema without exposing chat content', (t) => {
  const fixture = makeStore(t);
  const output = inspectLocalStore(fixture);
  assert.deepEqual(output, {
    status: 'READY',
    code: 'LOCAL_STORE_READY',
    source: 'native-desktop-local-store',
    readOnly: true,
    mediaDiscovery: true,
  });
});

test('production local-store resolution ignores HOME environment substitution', () => {
  const original = process.env.HOME;
  process.env.HOME = path.join(os.tmpdir(), 'attacker-controlled-home');
  try {
    assert.notEqual(defaultLocalStorePaths().sharedRoot.startsWith(process.env.HOME), true);
  } finally {
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
  }
});

test('readLocalChat returns chronological exact-chat messages and safe media metadata', (t) => {
  const fixture = makeStore(t);
  const output = readLocalChat({ ...fixture, expectedChatName: 'Expected Group', limit: 20 });
  assert.equal(output.status, 'LOCAL_MESSAGES');
  assert.equal(output.chatName, 'Expected Group');
  assert.equal(output.chatKind, 'group');
  assert.equal(output.scope, 'local_store_recent_slice');
  assert.equal(output.completeHistory, false);
  assert.equal(output.messages.length, 2);
  assert.deepEqual(output.messages[0], {
    messageId: 'group-1',
    localSequence: 2,
    direction: 'incoming',
    sender: 'Participant',
    text: null,
    textTruncated: false,
    timestamp: '2026-05-09T06:13:21.000Z',
    media: {
      kind: 'audio',
      available: true,
      localPath: realpathSync(path.join(fixture.sharedRoot, 'Message', 'Media', 'fixture', 'voice.opus')),
      fileSize: 5,
      durationSeconds: 4.5,
      title: 'Voice note',
    },
  });
  assert.equal(output.messages[1].direction, 'outgoing');
  assert.equal(output.messages[1].sender, 'You');
  assert.equal(output.messages[1].text, 'Reply');
  assert.equal(output.messages[1].media, null);
});

test('readLocalChatAfter pages forward from a durable per-chat cursor', (t) => {
  const fixture = makeStore(t);
  const database = new DatabaseSync(fixture.databasePath);
  const insert = database.prepare('INSERT INTO ZWAMESSAGE VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run(4, 0, 0, 1, null, null, 800000003, 'Expected Chat', 'direct-4', 'Second');
  insert.run(5, 1, 0, 1, null, null, 800000004, null, 'direct-5', 'Third');
  database.close();

  const first = readLocalChatAfter({ ...fixture, expectedChatName: 'Expected Chat', afterLocalSequence: 1, limit: 1 });
  assert.deepEqual(first.messages.map(({ messageId }) => messageId), ['direct-4']);
  assert.equal(first.nextLocalSequence, 4);
  assert.equal(first.hasMore, true);

  const second = readLocalChatAfter({ ...fixture, expectedChatName: 'Expected Chat', afterLocalSequence: 4, limit: 50 });
  assert.deepEqual(second.messages.map(({ messageId }) => messageId), ['direct-5']);
  assert.equal(second.nextLocalSequence, 5);
  assert.equal(second.hasMore, false);
});

test('readLocalChat resolves an opaque session identity without exposing its native title', (t) => {
  const fixture = makeStore(t);
  const identity = localChatIdentitySha256({
    Z_PK: 1,
    ZSESSIONTYPE: 0,
    ZCONTACTJID: 'person@s.whatsapp.net',
    ZPARTNERNAME: 'Expected Chat',
  });
  const output = readLocalChat({
    ...fixture,
    expectedChatSessionId: 1,
    expectedChatIdentitySha256: identity,
    expectedChatLabel: 'Redacted Person',
    limit: 20,
  });

  assert.equal(output.chatName, 'Redacted Person');
  assert.equal(output.chatIdentityMode, 'opaque_session');
  assert.equal(output.chatKind, 'direct');
  assert.equal(output.messages[0].sender, 'Redacted Person');
  assert.equal(JSON.stringify(output).includes('Expected Chat'), false);
  assert.equal(JSON.stringify(output).includes('person@s.whatsapp.net'), false);
});

test('readLocalChat fails closed when an opaque session identity changes', (t) => {
  const fixture = makeStore(t);
  const identity = localChatIdentitySha256({
    Z_PK: 1,
    ZSESSIONTYPE: 0,
    ZCONTACTJID: 'person@s.whatsapp.net',
    ZPARTNERNAME: 'Expected Chat',
  });
  const database = new DatabaseSync(fixture.databasePath);
  database.prepare('UPDATE ZWACHATSESSION SET ZPARTNERNAME = ? WHERE Z_PK = 1').run('Different Native Chat');
  database.close();
  assert.throws(
    () => readLocalChat({
      ...fixture,
      expectedChatSessionId: 1,
      expectedChatIdentitySha256: identity,
      expectedChatLabel: 'Redacted Person',
      limit: 20,
    }),
    (error) => error.code === 'CHAT_IDENTITY_MISMATCH',
  );
});

test('readLocalChat resolves an opaque group sender through the local address book', (t) => {
  const fixture = makeStore(t);
  const database = new DatabaseSync(fixture.databasePath);
  database.prepare('UPDATE ZWAGROUPMEMBER SET ZCONTACTNAME = ? WHERE Z_PK = 1').run('CPnuqtUGIABIAJABAPABAtgCrNjx8LbzlgM=');
  database.prepare('UPDATE ZWAMESSAGE SET ZPUSHNAME = ? WHERE Z_PK = 2').run('CJDvqtUGIABIAJABAPABAtgChrmD/LbzlgM=');
  database.close();
  const [message] = readLocalChat({ ...fixture, expectedChatName: 'Expected Group', limit: 2 }).messages;
  assert.equal(message.sender, 'Participant');
});

test('readLocalChat does not expose an opaque sender when no readable contact exists', (t) => {
  const fixture = makeStore(t);
  const database = new DatabaseSync(fixture.databasePath);
  database.prepare('UPDATE ZWAGROUPMEMBER SET ZCONTACTNAME = ? WHERE Z_PK = 1').run('CPnuqtUGIABIAJABAPABAtgCrNjx8LbzlgM=');
  database.prepare('UPDATE ZWAMESSAGE SET ZPUSHNAME = ? WHERE Z_PK = 2').run('CJDvqtUGIABIAJABAPABAtgChrmD/LbzlgM=');
  database.close();
  const contacts = new DatabaseSync(fixture.contactsPath);
  contacts.exec('DELETE FROM ZWAADDRESSBOOKCONTACT');
  contacts.close();
  const [message] = readLocalChat({ ...fixture, expectedChatName: 'Expected Group', limit: 2 }).messages;
  assert.equal(message.sender, 'Unknown participant');
});

test('readLocalChat does not use a phone-number-shaped address-book label as the sender', (t) => {
  const fixture = makeStore(t);
  const database = new DatabaseSync(fixture.databasePath);
  database.prepare('UPDATE ZWAGROUPMEMBER SET ZCONTACTNAME = ? WHERE Z_PK = 1').run('CPnuqtUGIABIAJABAPABAtgCrNjx8LbzlgM=');
  database.prepare('UPDATE ZWAMESSAGE SET ZPUSHNAME = ? WHERE Z_PK = 2').run('CJDvqtUGIABIAJABAPABAtgChrmD/LbzlgM=');
  database.close();
  const contacts = new DatabaseSync(fixture.contactsPath);
  contacts.prepare('UPDATE ZWAADDRESSBOOKCONTACT SET ZFULLNAME = ?').run('+1 (514) 555-0100');
  contacts.close();
  const [message] = readLocalChat({ ...fixture, expectedChatName: 'Expected Group', limit: 2 }).messages;
  assert.equal(message.sender, 'Unknown participant');
});

test('readLocalChat requires one exact unique supported chat and a bounded limit', (t) => {
  const fixture = makeStore(t);
  assert.throws(
    () => readLocalChat({ ...fixture, expectedChatName: 'Missing', limit: 20 }),
    (error) => error.code === 'CHAT_NOT_FOUND',
  );
  assert.throws(
    () => readLocalChat({ ...fixture, expectedChatName: 'Expected Group', limit: 51 }),
    (error) => error.code === 'INVALID_LIMIT',
  );

  const database = new DatabaseSync(fixture.databasePath);
  database.prepare('INSERT INTO ZWACHATSESSION VALUES (?, ?, ?, ?)').run(3, 1, 'duplicate@g.us', 'Expected Group');
  database.close();
  assert.throws(
    () => readLocalChat({ ...fixture, expectedChatName: 'Expected Group', limit: 20 }),
    (error) => error.code === 'AMBIGUOUS_CHAT_NAMES',
  );
});

test('readLocalChat rejects community-like group session types', (t) => {
  const fixture = makeStore(t);
  const database = new DatabaseSync(fixture.databasePath);
  database.prepare('UPDATE ZWACHATSESSION SET ZSESSIONTYPE = 4 WHERE ZPARTNERNAME = ?').run('Expected Group');
  database.close();
  assert.throws(
    () => readLocalChat({ ...fixture, expectedChatName: 'Expected Group', limit: 20 }),
    (error) => error.code === 'CHAT_KIND_UNSUPPORTED',
  );
});

test('readLocalChat never returns unsafe or missing media paths', (t) => {
  const fixture = makeStore(t);
  const database = new DatabaseSync(fixture.databasePath);
  database.prepare('UPDATE ZWAMEDIAITEM SET ZMEDIALOCALPATH = ? WHERE Z_PK = 1').run('../../outside.opus');
  database.close();
  const [message] = readLocalChat({ ...fixture, expectedChatName: 'Expected Group', limit: 2 }).messages;
  assert.deepEqual(message.media, {
    kind: 'audio',
    available: false,
    localPath: null,
    fileSize: 5,
    durationSeconds: 4.5,
    title: 'Voice note',
  });
});

test('readLocalChat classifies unavailable voice media without exposing remote details', (t) => {
  const fixture = makeStore(t);
  const database = new DatabaseSync(fixture.databasePath);
  database.prepare('UPDATE ZWAMEDIAITEM SET ZMEDIALOCALPATH = NULL, ZMEDIAURL = ? WHERE Z_PK = 1').run('https://private.invalid/media');
  database.prepare('UPDATE ZWAMESSAGE SET ZMESSAGETYPE = 3 WHERE Z_PK = 2').run();
  database.close();
  const [message] = readLocalChat({ ...fixture, expectedChatName: 'Expected Group', limit: 2 }).messages;
  assert.equal(message.media.kind, 'audio');
  assert.equal(message.media.available, false);
  assert.equal(message.media.localPath, null);
  assert.equal(JSON.stringify(message).includes('private.invalid'), false);
});

test('local store opens the database read-only', (t) => {
  const fixture = makeStore(t);
  inspectLocalStore(fixture);
  const database = new DatabaseSync(fixture.databasePath, { readOnly: true });
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM ZWAMESSAGE').get().count, 3);
  database.close();
});

test('readLocalChat sees committed live WAL content without checkpointing it', (t) => {
  const fixture = makeStore(t);
  const writer = new DatabaseSync(fixture.databasePath);
  writer.exec('PRAGMA journal_mode = WAL');
  writer.prepare('INSERT INTO ZWAMESSAGE VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    4, 0, 0, 1, null, null, 800000003, 'Expected Chat', 'direct-wal', 'From WAL',
  );
  const output = readLocalChat({ ...fixture, expectedChatName: 'Expected Chat', limit: 20 });
  assert.equal(output.messages.at(-1).messageId, 'direct-wal');
  assert.equal(output.messages.at(-1).text, 'From WAL');
  writer.close();
});

test('pollLocalChats seeds cursors without replaying existing messages', (t) => {
  const fixture = makeStore(t);
  const output = pollLocalChats({
    ...fixture,
    subscriptions: [
      { sourceId: 'test/direct', expectedChatName: 'Expected Chat', afterLocalSequence: null },
      { sourceId: 'test/group', expectedChatName: 'Expected Group', afterLocalSequence: null },
    ],
  });

  assert.deepEqual(output, {
    status: 'LOCAL_POLL',
    code: 'LOCAL_POLL_OK',
    source: 'native-desktop-local-store',
    results: [
      {
        sourceId: 'test/direct',
        chatKind: 'direct',
        newestLocalSequence: 1,
        newIncomingCount: 0,
        seeded: true,
      },
      {
        sourceId: 'test/group',
        chatKind: 'group',
        newestLocalSequence: 3,
        newIncomingCount: 0,
        seeded: true,
      },
    ],
  });
  assert.equal(JSON.stringify(output).includes('Expected Chat'), false);
  assert.equal(JSON.stringify(output).includes('person@s.whatsapp.net'), false);
});

test('pollLocalChats counts only incoming messages and advances past outgoing activity', (t) => {
  const fixture = makeStore(t);
  const database = new DatabaseSync(fixture.databasePath);
  const insertMessage = database.prepare('INSERT INTO ZWAMESSAGE VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insertMessage.run(4, 0, 0, 1, null, null, 800000003, 'Expected Chat', 'incoming-2', 'Private body');
  insertMessage.run(5, 1, 0, 1, null, null, 800000004, null, 'outgoing-2', 'Private reply');
  database.close();

  const [result] = pollLocalChats({
    ...fixture,
    subscriptions: [{ sourceId: 'test/direct', expectedChatName: 'Expected Chat', afterLocalSequence: 1 }],
  }).results;

  assert.deepEqual(result, {
    sourceId: 'test/direct',
    chatKind: 'direct',
    newestLocalSequence: 5,
    newIncomingCount: 1,
    seeded: false,
  });
  assert.equal(JSON.stringify(result).includes('Private body'), false);
  assert.equal(JSON.stringify(result).includes('Private reply'), false);
});

test('pollLocalChats isolates missing exact selectors after seeding and preserves strict seed and identity checks', (t) => {
  const fixture = makeStore(t);
  const missing = { sourceId: 'test/missing', expectedChatName: 'Missing Chat', afterLocalSequence: 1 };
  const available = { sourceId: 'test/group', expectedChatName: 'Expected Group', afterLocalSequence: 1 };
  assert.deepEqual(pollLocalChats({ ...fixture, subscriptions: [missing, available] }).results, [
    { sourceId: 'test/missing', errorCode: 'CHAT_NOT_FOUND' },
    { sourceId: 'test/group', chatKind: 'group', newestLocalSequence: 3, newIncomingCount: 1, seeded: false },
  ]);
  assert.throws(() => pollLocalChats({ ...fixture, subscriptions: [
    { ...missing, afterLocalSequence: null }, { ...available, afterLocalSequence: null },
  ] }), { code: 'CHAT_NOT_FOUND' });
  assert.throws(() => pollLocalChats({ ...fixture, subscriptions: [available, {
    sourceId: 'test/opaque',
    expectedChatLabel: 'Opaque Chat',
    expectedChatSessionId: 1,
    expectedChatIdentitySha256: 'a'.repeat(64),
    afterLocalSequence: 1,
  }] }), { code: 'CHAT_IDENTITY_MISMATCH' });
});

test('pollLocalChats fails closed for cursor rollback and keeps opaque identity private', (t) => {
  const fixture = makeStore(t);
  const identity = localChatIdentitySha256({
    Z_PK: 1,
    ZSESSIONTYPE: 0,
    ZCONTACTJID: 'person@s.whatsapp.net',
    ZPARTNERNAME: 'Expected Chat',
  });
  const output = pollLocalChats({
    ...fixture,
    subscriptions: [{
      sourceId: 'test/redacted',
      expectedChatSessionId: 1,
      expectedChatIdentitySha256: identity,
      expectedChatLabel: 'Redacted Person',
      afterLocalSequence: 0,
    }],
  });
  assert.deepEqual(output.results[0], {
    sourceId: 'test/redacted',
    chatKind: 'direct',
    newestLocalSequence: 1,
    newIncomingCount: 1,
    seeded: false,
  });
  assert.equal(JSON.stringify(output).includes(identity), false);
  assert.equal(JSON.stringify(output).includes('Expected Chat'), false);
  assert.equal(JSON.stringify(output).includes('person@s.whatsapp.net'), false);
  assert.throws(
    () => pollLocalChats({
      ...fixture,
      subscriptions: [{ sourceId: 'test/direct', expectedChatName: 'Expected Chat', afterLocalSequence: 99 }],
    }),
    (error) => error.code === 'LOCAL_CURSOR_AHEAD',
  );
});
