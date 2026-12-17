// Source-specific Slack reads for the project handoff. The watcher supplies
// validated IDs; the fetched message remains untrusted prompt data.
import os from 'node:os';
import path from 'node:path';

import { AutomationError } from '../../core/errors.mjs';
import { readPrivateJson } from '../../core/private-state.mjs';
import { fetchSlackDispatchMessage, fetchThreadJobReply, requireConversationId,
  requireSlackTs, requireUserToken } from './client.mjs';
import { readJobForEvent } from './jobs.mjs';

const ACTOR = /^[A-Z][A-Z0-9]{8,32}$/;
const POST_ID = /^slack:C[A-Z0-9]{8,32}:(?:0|[1-9][0-9]{0,17})\.[0-9]{1,6}$/;
const CREDENTIALS = path.join(os.homedir(), 'Library', 'Application Support',
  'Local Automation', 'slack', 'credentials.json');

function content(message) {
  return [message.text, message.attachments, message.blocks, message.files]
    .filter((part) => part !== undefined && part !== null && part !== '')
    .map((part) => typeof part === 'string' ? part : JSON.stringify(part))
    .join('\n').slice(0, 6000);
}

function actor(message) {
  return ACTOR.test(message.user) ? message.user
    : ACTOR.test(message.bot_id) ? message.bot_id : null;
}

function url(channelId, ts) {
  return `https://app.slack.com/archives/${channelId}/p${ts.replace('.', '').padEnd(16, '0')}`;
}

export async function readProjectPost(raw, fetchMessage = async (channelId, ts) => {
  const credentials = readPrivateJson(CREDENTIALS, 'SLACK_CREDENTIALS_UNAVAILABLE');
  return fetchSlackDispatchMessage(requireUserToken(credentials.token), channelId, ts);
}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.event !== 'message'
      || !POST_ID.test(raw.id) || raw.id !== `slack:${raw.channelId}:${raw.ts}`) {
    throw new AutomationError('SLACK_EVENT_INVALID', 'The Slack post event is malformed.');
  }
  requireConversationId(raw.channelId);
  requireSlackTs(raw.ts);
  const message = await fetchMessage(raw.channelId, raw.ts);
  if (message?.ts !== raw.ts || message?.type !== 'message'
      || ['message_changed', 'message_deleted'].includes(message.subtype)) {
    throw new AutomationError('SLACK_EVENT_INVALID', 'The fetched Slack post does not match its event.');
  }
  return { id: raw.id, source: 'slack', kind: 'message', subject: raw.id,
    label: `Slack message in ${raw.channelId}`, actor: actor(message),
    url: url(raw.channelId, raw.ts), text: content(message) };
}

export async function readProjectReply(raw, fetchImpl = fetch) {
  const job = readJobForEvent(raw);
  if (!job || job.status !== 'open') throw new AutomationError('JOB_NOT_OPEN', 'The thread watch is not open.');
  if (typeof raw.credentialsPath !== 'string' || !path.isAbsolute(raw.credentialsPath)
      || path.normalize(raw.credentialsPath) !== raw.credentialsPath) {
    throw new AutomationError('SLACK_JOB_EVENT_INVALID', 'The thread-watch credentials path is invalid.');
  }
  requireConversationId(raw.channelId);
  requireSlackTs(raw.threadTs, 'SLACK_JOB_EVENT_INVALID');
  requireSlackTs(raw.ts, 'SLACK_JOB_EVENT_INVALID');
  const credentials = readPrivateJson(raw.credentialsPath, 'SLACK_CREDENTIALS_UNAVAILABLE');
  const token = requireUserToken(credentials.token);
  if (typeof raw.userId !== 'string') {
    throw new AutomationError('SLACK_JOB_EVENT_INVALID', 'The watcher identity is invalid.');
  }
  const message = await fetchThreadJobReply(token, raw.channelId, raw.threadTs,
    raw.ts, raw.userId, fetchImpl);
  return { id: raw.id, source: 'slack-job', kind: 'thread_job',
    subject: `slack-job:${job.jobId}`, label: `Slack thread watch ${job.jobId}`,
    actor: actor(message), url: url(raw.channelId, raw.ts), text: content(message),
    goal: job.goal, displayName: job.displayName, expiresAt: job.expiresAt,
    jobsPath: raw.jobsPath, jobId: job.jobId,
    codexThreadId: job.threadId === 'pending' ? null : job.threadId };
}
