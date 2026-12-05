/**
 * Regression tests for NETSA Gig-QA blocker #9 — the BullMQ custom-job-id drop.
 *
 * BullMQ (5.x) rejects a custom jobId that contains ':' unless it splits into
 * EXACTLY 3 colon-parts (Job.validateOptions throws `Custom Id cannot contain :`).
 * Several notification idempotency keys embed a composite entity id, so they carry
 * an extra colon → 4 parts → rejected BEFORE enqueue → the notification was
 * silently dropped (shortlist/hire/reject outcomes, follow-post, new-follower).
 *
 * The real-path gap that let this ship: every prior test mocked the queue OR
 * hand-wrote a short key, so no test ever fed a REAL key through the REAL
 * `enqueueNotificationEvent`. These tests do exactly that (with bullmq/ioredis
 * mocked so no Redis is needed) and assert the derived jobId is BullMQ-legal.
 */

// Mock bullmq + ioredis so importing notification.queue opens no real connection.
const addMock = jest.fn().mockResolvedValue({ id: 'job' });
jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({ add: addMock })),
  Worker: jest.fn().mockImplementation(() => ({ on: jest.fn(), waitUntilReady: jest.fn(), close: jest.fn() })),
  Job: class {},
}));
jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn(), quit: jest.fn() })));

import { enqueueNotificationEvent, toJobId } from '../notifications/notification.queue';
import { generateIdempotencyKey } from '../notifications/notification.events';

/** Mirror of BullMQ 5.x Job.validateOptions — the rule we must not violate. */
function bullmqAcceptsCustomId(id: string): boolean {
  if (`${parseInt(id, 10)}` === id) return false;              // cannot be integer-only
  if (id.includes(':') && id.split(':').length !== 3) return false; // the colon rule
  return true;
}

// Realistic components (hex ObjectIds + real enum words), matching the emitters.
const APP = '6650aa11bb22cc33dd44ee55';
const ACTOR = '6650aa11bb22cc33dd44ee66';
const RECIP = '6650aa11bb22cc33dd44ee77';
const GIG = '6650aa11bb22cc33dd44ee88';
const CONN = '6650aa11bb22cc33dd44ee99';

// Keys built by the REAL builders (users-service generateIdempotencyKey; the
// gigs-service template is replicated verbatim as it is a separate service).
const gigsKey = (eventName: string, entityId: string) => `${eventName}:${entityId}:${Date.now()}`;

const BROKEN_4PART = {
  'status.changed shortlisted': gigsKey('gig.application.status.changed', `${APP}:shortlisted`),
  'status.changed hired': gigsKey('gig.application.status.changed', `${APP}:hired`),
  'status.changed rejected': gigsKey('gig.application.status.changed', `${APP}:rejected`),
  'follow.started': generateIdempotencyKey('follow.started', `${ACTOR}:${RECIP}`),
  'followee.posted': generateIdempotencyKey('followee.posted', `gig:${GIG}`),
};

const VALID_3PART = {
  'gig.application.received': gigsKey('gig.application.received', APP),
  'connection.requested': generateIdempotencyKey('connection.requested', CONN),
};

describe('toJobId', () => {
  it('strips every colon so the id is BullMQ-legal (and future-proof vs the stricter rule)', () => {
    for (const [label, key] of Object.entries(BROKEN_4PART)) {
      const jid = toJobId(key);
      expect(jid).not.toContain(':');
      expect(bullmqAcceptsCustomId(jid)).toBe(true);
      // sanity: the raw key really WOULD have been rejected (this is the bug)
      expect(bullmqAcceptsCustomId(key)).toBe(false);
    }
  });

  it('leaves already-legal 3-part keys semantically intact (colon→underscore, no loss)', () => {
    for (const key of Object.values(VALID_3PART)) {
      const jid = toJobId(key);
      expect(jid).toBe(key.replace(/:/g, '_'));
      expect(bullmqAcceptsCustomId(jid)).toBe(true);
    }
  });

  it('is a stable, injective 1:1 function of the key (queue-level dedup preserved)', () => {
    const k = BROKEN_4PART['follow.started'];
    expect(toJobId(k)).toBe(toJobId(k));                         // stable
    expect(toJobId(BROKEN_4PART['status.changed hired']))
      .not.toBe(toJobId(BROKEN_4PART['status.changed rejected'])); // distinct keys stay distinct
  });
});

describe('enqueueNotificationEvent · passes a BullMQ-legal jobId for every real key', () => {
  beforeEach(() => addMock.mockClear());

  it.each(Object.entries({ ...BROKEN_4PART, ...VALID_3PART }))(
    'enqueues "%s" with a colon-free jobId (never dropped)',
    async (_label, idempotencyKey) => {
      await enqueueNotificationEvent({ eventName: 'x', idempotencyKey, payload: {} } as any);
      expect(addMock).toHaveBeenCalledTimes(1);
      const [, , opts] = addMock.mock.calls[0];
      expect(opts.jobId).not.toContain(':');
      expect(bullmqAcceptsCustomId(opts.jobId)).toBe(true);
      // the event's own idempotencyKey is untouched (still the DB upsert key)
      const [, event] = addMock.mock.calls[0];
      expect(event.idempotencyKey).toBe(idempotencyKey);
    }
  );

  it('derives the SAME jobId for the same key (so a retried enqueue dedups)', async () => {
    const key = BROKEN_4PART['followee.posted'];
    await enqueueNotificationEvent({ eventName: 'followee.posted', idempotencyKey: key, payload: {} } as any);
    await enqueueNotificationEvent({ eventName: 'followee.posted', idempotencyKey: key, payload: {} } as any);
    expect(addMock.mock.calls[0][2].jobId).toBe(addMock.mock.calls[1][2].jobId);
  });
});
