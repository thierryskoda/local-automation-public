import { createHash } from 'node:crypto';
import {
  lstatSync,
  realpathSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const APPLE_REFERENCE_UNIX_SECONDS = 978_307_200;
const MAX_MESSAGES = 50;
const MAX_SUBSCRIPTIONS = 10;
const MAX_TEXT_BYTES = 64 * 1024;
const EXPECTED_DATABASE_NAME = 'ChatStorage.sqlite';
const EXPECTED_CONTACTS_NAME = 'ContactsV2.sqlite';
const SHA256_RE = /^[a-f0-9]{64}$/;

const REQUIRED_CHAT_COLUMNS = new Map([
  ['ZWACHATSESSION', ['Z_PK', 'ZSESSIONTYPE', 'ZCONTACTJID', 'ZPARTNERNAME']],
  ['ZWAGROUPMEMBER', ['Z_PK', 'ZCONTACTNAME', 'ZFIRSTNAME', 'ZMEMBERJID']],
  ['ZWAMEDIAITEM', [
    'Z_PK', 'ZFILESIZE', 'ZMOVIEDURATION', 'ZMEDIALOCALPATH', 'ZTHUMBNAILLOCALPATH',
    'ZTITLE', 'ZMEDIAURL', 'ZMEDIAKEY',
  ]],
  ['ZWAMESSAGE', [
    'Z_PK', 'ZISFROMME', 'ZMESSAGETYPE', 'ZCHATSESSION', 'ZGROUPMEMBER', 'ZMEDIAITEM',
    'ZMESSAGEDATE', 'ZPUSHNAME', 'ZSTANZAID', 'ZTEXT',
  ]],
]);
const REQUIRED_CONTACT_COLUMNS = new Map([
  ['ZWAADDRESSBOOKCONTACT', [
    'ZLID', 'ZWHATSAPPID', 'ZFULLNAME', 'ZGIVENNAME', 'ZBUSINESSNAME',
  ]],
]);

export class LocalStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function defaultLocalStorePaths() {
  const sharedRoot = path.join(os.userInfo().homedir, 'Library', 'Group Containers', 'group.net.whatsapp.WhatsApp.shared');
  return {
    sharedRoot,
    databasePath: path.join(sharedRoot, EXPECTED_DATABASE_NAME),
    contactsPath: path.join(sharedRoot, EXPECTED_CONTACTS_NAME),
  };
}

function isContained(root, candidate) {
  const fromRoot = path.relative(root, candidate);
  return fromRoot === '' || (!fromRoot.startsWith('..') && !path.isAbsolute(fromRoot));
}

function requireSafeStorePaths({ sharedRoot, databasePath, contactsPath }) {
  if (typeof sharedRoot !== 'string'
    || typeof databasePath !== 'string'
    || typeof contactsPath !== 'string'
    || path.basename(databasePath) !== EXPECTED_DATABASE_NAME
    || path.basename(contactsPath) !== EXPECTED_CONTACTS_NAME) {
    throw new LocalStoreError('LOCAL_STORE_PATH_INVALID', 'The WhatsApp local-store path is invalid.');
  }
  try {
    const rootInfo = lstatSync(sharedRoot);
    const databaseInfo = lstatSync(databasePath);
    const contactsInfo = lstatSync(contactsPath);
    if (rootInfo.isSymbolicLink()
      || !rootInfo.isDirectory()
      || databaseInfo.isSymbolicLink()
      || !databaseInfo.isFile()
      || contactsInfo.isSymbolicLink()
      || !contactsInfo.isFile()) {
      throw new Error('unsafe file type');
    }
    if (typeof process.getuid === 'function' && databaseInfo.uid !== process.getuid()) throw new Error('unexpected owner');
    if (typeof process.getuid === 'function' && contactsInfo.uid !== process.getuid()) throw new Error('unexpected owner');
    const resolvedRoot = realpathSync(sharedRoot);
    const resolvedDatabase = realpathSync(databasePath);
    const resolvedContacts = realpathSync(contactsPath);
    if (!isContained(resolvedRoot, resolvedDatabase) || !isContained(resolvedRoot, resolvedContacts)) throw new Error('outside shared root');
    return { resolvedRoot, resolvedDatabase, resolvedContacts };
  } catch (error) {
    if (error instanceof LocalStoreError) throw error;
    throw new LocalStoreError('LOCAL_STORE_UNAVAILABLE', 'The native WhatsApp local store is unavailable or unsafe.');
  }
}

function validateSchema(database, requiredColumns) {
  try {
    for (const [table, required] of requiredColumns) {
      const columns = new Set(database.prepare(`PRAGMA table_info(${table})`).all().map((entry) => entry.name));
      if (required.some((column) => !columns.has(column))) throw new Error('missing schema member');
    }
  } catch {
    throw new LocalStoreError('LOCAL_STORE_SCHEMA_UNSUPPORTED', 'The WhatsApp local-store schema is not supported by this reader.');
  }
}

function withReadOnlyDatabases(options, callback) {
  const { resolvedRoot, resolvedDatabase, resolvedContacts } = requireSafeStorePaths(options);
  let database;
  let contacts;
  try {
    database = new DatabaseSync(resolvedDatabase, { readOnly: true, allowExtension: false });
    contacts = new DatabaseSync(resolvedContacts, { readOnly: true, allowExtension: false });
    validateSchema(database, REQUIRED_CHAT_COLUMNS);
    validateSchema(contacts, REQUIRED_CONTACT_COLUMNS);
    return callback(database, contacts, resolvedRoot);
  } catch (error) {
    if (error instanceof LocalStoreError) throw error;
    throw new LocalStoreError('LOCAL_STORE_READ_FAILED', 'The WhatsApp local store could not be read safely.');
  } finally {
    database?.close();
    contacts?.close();
  }
}

function requireChatName(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || Buffer.byteLength(value, 'utf8') > 200) {
    throw new LocalStoreError('INVALID_CHAT_NAME', 'expectedChatName must be a non-empty string of at most 200 UTF-8 bytes.');
  }
  return value;
}

export function localChatIdentitySha256(session) {
  return createHash('sha256').update(JSON.stringify({
    schemaVersion: 1,
    purpose: 'whatsapp-local-chat-identity',
    sessionId: session.Z_PK,
    sessionType: session.ZSESSIONTYPE,
    contactJid: session.ZCONTACTJID,
    partnerName: session.ZPARTNERNAME,
  }), 'utf8').digest('hex');
}

function requireChatSelector({
  expectedChatName,
  expectedChatSessionId,
  expectedChatIdentitySha256,
  expectedChatLabel,
}) {
  const opaqueValues = [expectedChatSessionId, expectedChatIdentitySha256, expectedChatLabel];
  const hasName = expectedChatName !== undefined;
  const hasOpaqueValue = opaqueValues.some((value) => value !== undefined);
  if (hasName && hasOpaqueValue) {
    throw new LocalStoreError('INVALID_CHAT_SELECTOR', 'Use either an exact chat name or an opaque session selector, not both.');
  }
  if (hasName) return { mode: 'exact_name', chatName: requireChatName(expectedChatName) };
  if (opaqueValues.some((value) => value === undefined)
    || !Number.isSafeInteger(expectedChatSessionId)
    || expectedChatSessionId < 1
    || typeof expectedChatIdentitySha256 !== 'string'
    || !SHA256_RE.test(expectedChatIdentitySha256)) {
    throw new LocalStoreError('INVALID_CHAT_SELECTOR', 'An opaque chat selector requires a positive session ID, lowercase SHA-256 identity hash, and redacted label.');
  }
  return {
    mode: 'opaque_session',
    sessionId: expectedChatSessionId,
    identitySha256: expectedChatIdentitySha256,
    chatName: requireChatName(expectedChatLabel),
  };
}

function requireLimit(value) {
  const limit = value ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_MESSAGES) {
    throw new LocalStoreError('INVALID_LIMIT', `limit must be an integer from 1 to ${MAX_MESSAGES}.`);
  }
  return limit;
}

function boundedText(value, maxBytes, fallback = null) {
  if (typeof value !== 'string' || value.includes('\0')) return { value: fallback, truncated: false };
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return { value, truncated: false };
  let output = '';
  let outputBytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (outputBytes + characterBytes > maxBytes) break;
    output += character;
    outputBytes += characterBytes;
  }
  return { value: output, truncated: true };
}

function chatKind(session) {
  if (typeof session.ZCONTACTJID === 'string' && session.ZCONTACTJID.endsWith('@g.us') && session.ZSESSIONTYPE === 1) return 'group';
  if (session.ZSESSIONTYPE === 0) return 'direct';
  throw new LocalStoreError('CHAT_KIND_UNSUPPORTED', 'The exact local-store chat is not a supported direct or group conversation.');
}

function resolveChatSession(database, selector) {
  const sessions = selector.mode === 'exact_name'
    ? database.prepare(`
      SELECT Z_PK, ZSESSIONTYPE, ZCONTACTJID, ZPARTNERNAME
      FROM ZWACHATSESSION
      WHERE ZPARTNERNAME = ? COLLATE BINARY
      LIMIT 2
    `).all(selector.chatName)
    : database.prepare(`
      SELECT Z_PK, ZSESSIONTYPE, ZCONTACTJID, ZPARTNERNAME
      FROM ZWACHATSESSION
      WHERE Z_PK = ?
      LIMIT 1
    `).all(selector.sessionId);
  if (sessions.length === 0) throw new LocalStoreError('CHAT_NOT_FOUND', 'No local-store chat matches the requested selector.');
  if (sessions.length > 1) throw new LocalStoreError('AMBIGUOUS_CHAT_NAMES', 'More than one local-store chat has the exact display name.');
  const session = sessions[0];
  if (selector.mode === 'opaque_session' && localChatIdentitySha256(session) !== selector.identitySha256) {
    throw new LocalStoreError('CHAT_IDENTITY_MISMATCH', 'The local-store chat no longer matches the approved opaque identity.');
  }
  return { session, kind: chatKind(session) };
}

function timestampFromCoreData(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const milliseconds = (value + APPLE_REFERENCE_UNIX_SECONDS) * 1000;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function safeLocalMediaPath(sharedRoot, storedPath) {
  if (typeof storedPath !== 'string' || storedPath.length === 0 || storedPath.includes('\0') || path.isAbsolute(storedPath)) return null;
  try {
    const mediaRoot = realpathSync(path.join(sharedRoot, 'Message', 'Media'));
    const candidate = path.resolve(sharedRoot, 'Message', storedPath);
    if (!isContained(mediaRoot, candidate)) return null;
    const info = lstatSync(candidate);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return null;
    const resolved = realpathSync(candidate);
    return isContained(mediaRoot, resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function mediaKind(localPath, thumbnailPath, messageType) {
  const extension = path.extname(localPath || thumbnailPath || '').toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif'].includes(extension)) return 'image';
  if (['.opus', '.ogg', '.m4a', '.mp3', '.wav', '.aac', '.flac'].includes(extension)) return 'audio';
  if (['.mp4', '.mov', '.m4v', '.avi'].includes(extension)) return 'video';
  if (extension) return 'document';
  if ([1, 15].includes(messageType)) return 'image';
  if (messageType === 3) return 'audio';
  if ([2, 11].includes(messageType)) return 'video';
  if (messageType === 8) return 'document';
  return 'attachment';
}

function projectMedia(row, sharedRoot) {
  const hasMedia = typeof row.mediaLocalPath === 'string'
    || typeof row.thumbnailLocalPath === 'string'
    || row.fileSize > 0
    || row.durationSeconds > 0
    || row.hasRemoteMedia === 1
    || row.hasMediaKey === 1;
  if (!hasMedia) return null;
  const localPath = safeLocalMediaPath(sharedRoot, row.mediaLocalPath);
  const thumbnailPath = safeLocalMediaPath(sharedRoot, row.thumbnailLocalPath);
  const title = boundedText(row.mediaTitle, 500).value;
  return {
    kind: mediaKind(row.mediaLocalPath, row.thumbnailLocalPath, row.messageType),
    available: localPath !== null,
    localPath,
    ...(thumbnailPath === null ? {} : { thumbnailPath }),
    fileSize: Number.isSafeInteger(row.fileSize) && row.fileSize >= 0 ? row.fileSize : null,
    durationSeconds: typeof row.durationSeconds === 'number' && Number.isFinite(row.durationSeconds) && row.durationSeconds >= 0
      ? row.durationSeconds
      : null,
    title,
  };
}

function readableSender(value) {
  const candidate = boundedText(value, 200).value;
  if (candidate === null || candidate.trim().length === 0) return null;
  if (/^\+?[\d\s().-]{7,}$/.test(candidate)) return null;
  if (candidate.length >= 24 && !candidate.includes(' ') && /^[A-Za-z0-9+/]+={0,2}$/.test(candidate)) return null;
  return candidate;
}

function addressBookSender(row, contactLookup) {
  if (typeof row.groupMemberJid !== 'string' || row.groupMemberJid.length === 0) return null;
  const matches = contactLookup.all(row.groupMemberJid, row.groupMemberJid);
  if (matches.length !== 1) return null;
  const contact = matches[0];
  return readableSender(contact.fullName)
    || readableSender(contact.businessName)
    || readableSender(contact.givenName);
}

function projectMessage(row, kind, chatName, sharedRoot, contactLookup) {
  const text = boundedText(row.text, MAX_TEXT_BYTES);
  const stanzaId = boundedText(row.stanzaId, 500).value;
  const senderSource = row.isFromMe === 1
    ? 'You'
    : (kind === 'group'
      ? addressBookSender(row, contactLookup)
        || readableSender(row.pushName)
        || readableSender(row.groupContactName)
        || readableSender(row.groupFirstName)
      : chatName);
  const sender = senderSource || (kind === 'group' ? 'Unknown participant' : chatName);
  return {
    messageId: stanzaId || `local:${row.localSequence}`,
    localSequence: row.localSequence,
    direction: row.isFromMe === 1 ? 'outgoing' : 'incoming',
    sender,
    text: text.value,
    textTruncated: text.truncated,
    timestamp: timestampFromCoreData(row.messageDate),
    media: projectMedia(row, sharedRoot),
  };
}

export function inspectLocalStore(options = defaultLocalStorePaths()) {
  return withReadOnlyDatabases(options, () => ({
    status: 'READY',
    code: 'LOCAL_STORE_READY',
    source: 'native-desktop-local-store',
    readOnly: true,
    mediaDiscovery: true,
  }));
}

export function readLocalChat({
  expectedChatName,
  expectedChatSessionId,
  expectedChatIdentitySha256,
  expectedChatLabel,
  limit,
  ...paths
}) {
  const selector = requireChatSelector({
    expectedChatName,
    expectedChatSessionId,
    expectedChatIdentitySha256,
    expectedChatLabel,
  });
  const chatName = selector.chatName;
  const boundedLimit = requireLimit(limit);
  const storePaths = { ...defaultLocalStorePaths(), ...paths };
  return withReadOnlyDatabases(storePaths, (database, contacts, sharedRoot) => {
    const { session, kind } = resolveChatSession(database, selector);
    const rows = database.prepare(`
      SELECT * FROM (
        SELECT
          m.Z_PK AS localSequence,
          m.ZISFROMME AS isFromMe,
          m.ZMESSAGETYPE AS messageType,
          m.ZMESSAGEDATE AS messageDate,
          m.ZPUSHNAME AS pushName,
          m.ZSTANZAID AS stanzaId,
          m.ZTEXT AS text,
          gm.ZMEMBERJID AS groupMemberJid,
          gm.ZCONTACTNAME AS groupContactName,
          gm.ZFIRSTNAME AS groupFirstName,
          mi.ZFILESIZE AS fileSize,
          mi.ZMOVIEDURATION AS durationSeconds,
          mi.ZMEDIALOCALPATH AS mediaLocalPath,
          mi.ZTHUMBNAILLOCALPATH AS thumbnailLocalPath,
          mi.ZTITLE AS mediaTitle,
          CASE WHEN mi.ZMEDIAURL IS NULL THEN 0 ELSE 1 END AS hasRemoteMedia,
          CASE WHEN mi.ZMEDIAKEY IS NULL THEN 0 ELSE 1 END AS hasMediaKey
        FROM ZWAMESSAGE m
        LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
        LEFT JOIN ZWAMEDIAITEM mi ON mi.Z_PK = m.ZMEDIAITEM
        WHERE m.ZCHATSESSION = ?
        ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC
        LIMIT ?
      )
      ORDER BY messageDate ASC, localSequence ASC
    `).all(session.Z_PK, boundedLimit);
    const contactLookup = contacts.prepare(`
      SELECT
        ZFULLNAME AS fullName,
        ZGIVENNAME AS givenName,
        ZBUSINESSNAME AS businessName
      FROM ZWAADDRESSBOOKCONTACT
      WHERE ZLID = ? OR ZWHATSAPPID = ?
      LIMIT 2
    `);
    return {
      status: 'LOCAL_MESSAGES',
      code: 'LOCAL_READ_OK',
      source: 'native-desktop-local-store',
      chatName,
      chatIdentityMode: selector.mode,
      chatKind: kind,
      scope: 'local_store_recent_slice',
      completeHistory: false,
      limit: boundedLimit,
      messages: rows.map((row) => projectMessage(row, kind, chatName, sharedRoot, contactLookup)),
    };
  });
}

export function readLocalChatAfter({
  expectedChatName,
  expectedChatSessionId,
  expectedChatIdentitySha256,
  expectedChatLabel,
  afterLocalSequence,
  limit,
  ...paths
}) {
  const selector = requireChatSelector({
    expectedChatName,
    expectedChatSessionId,
    expectedChatIdentitySha256,
    expectedChatLabel,
  });
  const cursor = requireCursor(afterLocalSequence);
  if (cursor === null) {
    throw new LocalStoreError('INVALID_LOCAL_CURSOR', 'Capture reads require a non-negative local cursor.');
  }
  const chatName = selector.chatName;
  const boundedLimit = requireLimit(limit);
  const storePaths = { ...defaultLocalStorePaths(), ...paths };
  return withReadOnlyDatabases(storePaths, (database, contacts, sharedRoot) => {
    const { session, kind } = resolveChatSession(database, selector);
    const marker = database.prepare(`
      SELECT COALESCE(MAX(Z_PK), 0) AS newestLocalSequence
      FROM ZWAMESSAGE
      WHERE ZCHATSESSION = ?
    `).get(session.Z_PK);
    if (cursor > marker.newestLocalSequence) {
      throw new LocalStoreError('LOCAL_CURSOR_AHEAD', 'A saved local cursor is ahead of the current chat store.');
    }
    const rows = database.prepare(`
      SELECT
        m.Z_PK AS localSequence,
        m.ZISFROMME AS isFromMe,
        m.ZMESSAGETYPE AS messageType,
        m.ZMESSAGEDATE AS messageDate,
        m.ZPUSHNAME AS pushName,
        m.ZSTANZAID AS stanzaId,
        m.ZTEXT AS text,
        gm.ZMEMBERJID AS groupMemberJid,
        gm.ZCONTACTNAME AS groupContactName,
        gm.ZFIRSTNAME AS groupFirstName,
        mi.ZFILESIZE AS fileSize,
        mi.ZMOVIEDURATION AS durationSeconds,
        mi.ZMEDIALOCALPATH AS mediaLocalPath,
        mi.ZTHUMBNAILLOCALPATH AS thumbnailLocalPath,
        mi.ZTITLE AS mediaTitle,
        CASE WHEN mi.ZMEDIAURL IS NULL THEN 0 ELSE 1 END AS hasRemoteMedia,
        CASE WHEN mi.ZMEDIAKEY IS NULL THEN 0 ELSE 1 END AS hasMediaKey
      FROM ZWAMESSAGE m
      LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
      LEFT JOIN ZWAMEDIAITEM mi ON mi.Z_PK = m.ZMEDIAITEM
      WHERE m.ZCHATSESSION = ? AND m.Z_PK > ?
      ORDER BY m.Z_PK ASC
      LIMIT ?
    `).all(session.Z_PK, cursor, boundedLimit);
    const contactLookup = contacts.prepare(`
      SELECT ZFULLNAME AS fullName, ZGIVENNAME AS givenName, ZBUSINESSNAME AS businessName
      FROM ZWAADDRESSBOOKCONTACT
      WHERE ZLID = ? OR ZWHATSAPPID = ?
      LIMIT 2
    `);
    const messages = rows.map((row) => projectMessage(row, kind, chatName, sharedRoot, contactLookup));
    const nextCursor = messages.length === 0 ? cursor : messages.at(-1).localSequence;
    return {
      status: 'LOCAL_MESSAGES',
      code: 'LOCAL_READ_AFTER_OK',
      source: 'native-desktop-local-store',
      chatName,
      chatIdentityMode: selector.mode,
      chatKind: kind,
      scope: 'local_store_after_cursor',
      completeHistory: false,
      limit: boundedLimit,
      afterLocalSequence: cursor,
      nextLocalSequence: nextCursor,
      newestLocalSequence: marker.newestLocalSequence,
      hasMore: nextCursor < marker.newestLocalSequence,
      messages,
    };
  });
}

function requireSourceId(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}\/[a-z0-9][a-z0-9-]{0,31}$/.test(value)) {
    throw new LocalStoreError('INVALID_SOURCE_ID', 'sourceId must be a lowercase namespace/name pair.');
  }
  return value;
}

function requireCursor(value) {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new LocalStoreError('INVALID_LOCAL_CURSOR', 'afterLocalSequence must be null or a non-negative safe integer.');
  }
  return value;
}

export function pollLocalChats({ subscriptions, ...paths }) {
  if (!Array.isArray(subscriptions) || subscriptions.length < 1 || subscriptions.length > MAX_SUBSCRIPTIONS) {
    throw new LocalStoreError('INVALID_SUBSCRIPTIONS', `subscriptions must contain 1 to ${MAX_SUBSCRIPTIONS} entries.`);
  }
  const seenSourceIds = new Set();
  const requests = subscriptions.map((subscription) => {
    if (subscription === null || typeof subscription !== 'object' || Array.isArray(subscription)) {
      throw new LocalStoreError('INVALID_SUBSCRIPTIONS', 'Each subscription must be an object.');
    }
    const sourceId = requireSourceId(subscription.sourceId);
    if (seenSourceIds.has(sourceId)) throw new LocalStoreError('DUPLICATE_SOURCE_ID', 'Each sourceId must be unique.');
    seenSourceIds.add(sourceId);
    return {
      sourceId,
      cursor: requireCursor(subscription.afterLocalSequence),
      selector: requireChatSelector(subscription),
    };
  });
  const isSeed = requests.some(({ cursor }) => cursor === null);
  const storePaths = { ...defaultLocalStorePaths(), ...paths };
  return withReadOnlyDatabases(storePaths, (database) => ({
    status: 'LOCAL_POLL',
    code: 'LOCAL_POLL_OK',
    source: 'native-desktop-local-store',
    results: requests.map(({ sourceId, cursor, selector }) => {
      let binding;
      try {
        binding = resolveChatSession(database, selector);
      } catch (error) {
        if (isSeed || !(error instanceof LocalStoreError) || error.code !== 'CHAT_NOT_FOUND') throw error;
        return { sourceId, errorCode: error.code };
      }
      const { session, kind } = binding;
      const marker = database.prepare(`
        SELECT COALESCE(MAX(Z_PK), 0) AS newestLocalSequence
        FROM ZWAMESSAGE
        WHERE ZCHATSESSION = ?
      `).get(session.Z_PK);
      const newestLocalSequence = marker.newestLocalSequence;
      if (cursor !== null && cursor > newestLocalSequence) {
        throw new LocalStoreError('LOCAL_CURSOR_AHEAD', 'A saved local cursor is ahead of the current chat store.');
      }
      const count = cursor === null ? 0 : database.prepare(`
        SELECT COUNT(*) AS count
        FROM ZWAMESSAGE
        WHERE ZCHATSESSION = ? AND ZISFROMME = 0 AND Z_PK > ?
      `).get(session.Z_PK, cursor).count;
      return {
        sourceId,
        chatKind: kind,
        newestLocalSequence,
        newIncomingCount: count,
        seeded: cursor === null,
      };
    }),
  }));
}
