import { readFileSync } from 'node:fs';

import { AutomationError } from '../core/errors.mjs';
import { acceptChat, chatKey, deliverChat, inspectChat, listChats, reconcileChat, workChat } from './chat.mjs';
import { screenEvent } from './screen.mjs';

const MAX_REQUEST_BYTES = 128 * 1024;

export async function chatMain(args) {
  const [command, ...rest] = args;
  if (command === 'deliver' && rest.length === 0) {
    const raw = readFileSync(0);
    if (raw.length > MAX_REQUEST_BYTES) {
      throw new AutomationError('CHAT_REQUEST_INVALID', 'The chat request is too large.');
    }
    let request;
    try { request = JSON.parse(raw.toString('utf8')); }
    catch { throw new AutomationError('CHAT_REQUEST_INVALID', 'The chat request is not JSON.'); }
    if (request && typeof request === 'object' && !Array.isArray(request)
        && typeof request.eventId === 'string' && typeof request.workflow === 'string'
        && request.key === undefined) {
      request.key = chatKey(request.eventId, request.workflow);
    }
    process.stdout.write(`${JSON.stringify(await deliverChat(request))}\n`);
    return;
  }
  if (command === 'accept' && rest.length === 0) {
    const raw = readFileSync(0);
    if (raw.length > MAX_REQUEST_BYTES) {
      throw new AutomationError('CHAT_REQUEST_INVALID', 'The chat request is too large.');
    }
    let request;
    try { request = JSON.parse(raw.toString('utf8')); }
    catch { throw new AutomationError('CHAT_REQUEST_INVALID', 'The chat request is not JSON.'); }
    if (request && typeof request === 'object' && !Array.isArray(request)
        && typeof request.eventId === 'string' && typeof request.workflow === 'string'
        && request.key === undefined) request.key = chatKey(request.eventId, request.workflow);
    process.stdout.write(`${JSON.stringify(acceptChat(request))}\n`);
    return;
  }
  if (command === 'work' && rest.length === 1) {
    process.stdout.write(`${JSON.stringify(await workChat(rest[0]))}\n`);
    return;
  }
  if (command === 'screen' && rest.length === 0) {
    const raw = readFileSync(0);
    if (raw.length > MAX_REQUEST_BYTES) {
      throw new AutomationError('CHAT_SCREEN_INVALID', 'The source text is too large.');
    }
    let event;
    try { event = JSON.parse(raw.toString('utf8')); }
    catch { throw new AutomationError('CHAT_SCREEN_INVALID', 'The source text is not JSON.'); }
    process.stdout.write(`${JSON.stringify(await screenEvent(event))}\n`);
    return;
  }
  if (command === 'status' && rest.length === 1) {
    process.stdout.write(`${JSON.stringify(inspectChat(rest[0]))}\n`);
    return;
  }
  if (command === 'reconcile' && (rest.length === 1
      || (rest.length === 3 && rest[1] === '--session-run'))) {
    process.stdout.write(`${JSON.stringify(await reconcileChat(rest[0],
      rest.length === 3 ? { sessionRunId: rest[2] } : {}))}\n`);
    return;
  }
  if (command === 'list' && (rest.length === 0 || (rest.length === 2 && rest[0] === '--limit'))) {
    const limit = rest.length ? Number(rest[1]) : 20;
    process.stdout.write(`${JSON.stringify(listChats({ limit }))}\n`);
    return;
  }
  throw new AutomationError('UNKNOWN_ARGUMENT', 'Use chat screen, chat deliver, chat status KEY, chat reconcile KEY [--session-run RUN_ID], or chat list.');
}
