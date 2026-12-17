import assert from 'node:assert/strict';
import test from 'node:test';

import {
  enqueueEvents,
  markDeliveryAttempt,
  pendingEvents,
  retryFailedEvent,
} from '../core/event-queue.mjs';

const event = {
  eventId: 'whatsapp:project/chat:12',
  source: 'whatsapp',
  kind: 'messages.available',
  subscriptionId: 'project/chat',
  observedAt: '2026-09-17T12:00:00.000Z',
  payload: { incomingCount: 2 },
};

test('queue deduplicates event IDs and records at-least-once delivery', () => {
  let queue = enqueueEvents([], [event, event]);
  assert.equal(queue.length, 1);
  assert.equal(pendingEvents(queue).length, 1);
  queue = markDeliveryAttempt(queue, [event.eventId], '2026-09-17T12:00:01.000Z', true);
  assert.equal(queue[0].status, 'delivered');
  assert.equal(queue[0].attempts, 1);
  assert.equal(pendingEvents(queue).length, 0);
});

test('queue accepts slack count-only events without mixing sources when scoped', () => {
  const slackEvent = {
    ...event,
    eventId: 'slack:project/chat:1710000000.000200',
    source: 'slack',
  };
  const queue = enqueueEvents([], [slackEvent]);
  assert.equal(queue[0].source, 'slack');
  assert.equal(queue[0].payload.incomingCount, 2);
});

test('queue bounds automatic failures and permits exact manual retry', () => {
  let queue = enqueueEvents([], [event]);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    queue = markDeliveryAttempt(queue, [event.eventId], `2026-09-17T12:00:0${attempt}.000Z`, false);
  }
  assert.equal(queue[0].status, 'failed');
  assert.equal(queue[0].attempts, 3);
  queue = retryFailedEvent(queue, event.eventId);
  assert.equal(queue[0].status, 'pending');
  assert.equal(queue[0].attempts, 0);
});

test('Slack timestamps stay strings for both message and thread delivery', () => {
  for (const extra of [{}, { jobId: event.subscriptionId }]) {
    const slack = { ...event, source: 'slack', payload: { ...extra, messageTs: '123.450000' } };
    assert.equal(enqueueEvents([], [slack])[0].payload.messageTs, '123.450000');
    slack.payload.messageTs = 123.45;
    assert.throws(() => enqueueEvents([], [slack]), { code: 'QUEUE_INVALID' });
  }
});
