/**
 * Regression test for the multi-recipient fan-out collapse (NETSA notifications §6).
 *
 * The worker upserts each notification on the UNIQUE `idempotencyKey` index. An
 * event can fan out to many payloads (followee.posted → one per follower), so
 * reusing the event's single key for every payload collapsed all N onto ONE row
 * (only the first follower kept). handleEvent now suffixes the recipient id, so
 * every follower gets their own row while staying idempotent on retry.
 *
 * Pairs with the job-id fix: together they are what makes follow-post actually
 * reach every follower (enqueue no longer dropped, and the rows no longer collapse).
 */

// Mock the queue module so importing the worker opens no Redis connection.
jest.mock('../notifications/notification.queue', () => ({
  notificationRedisConnection: {},
  NOTIFICATION_QUEUE_NAME: 'notificationQueue',
}));
// Force the "offline" branch: getIO throws → deliverViaSocket returns false.
jest.mock('../sockets/socket.instance', () => ({
  getIO: () => { throw new Error('no io in test'); },
}));
jest.mock('../models/User', () => ({ __esModule: true, default: { findById: jest.fn() } }));

const createNotificationMock = jest.fn();
jest.mock('../notifications/notification.service', () => ({
  notificationService: { createNotification: (...a: any[]) => createNotificationMock(...a) },
}));

import { Types } from 'mongoose';
import { handleEvent } from '../notifications/notification.worker';

describe('handleEvent · per-recipient fan-out key', () => {
  beforeEach(() => {
    createNotificationMock.mockReset();
    // echo a minimal persisted-notification shape so processNotification can log
    createNotificationMock.mockImplementation((payload: any, key: string) => ({
      _id: new Types.ObjectId(),
      userId: payload.userId,
      type: payload.type,
      subtype: payload.subtype,
      __key: key,
    }));
  });

  it('writes one DISTINCT row per follower for a followee.posted fan-out', async () => {
    const actorId = new Types.ObjectId().toString();
    const entityId = new Types.ObjectId().toString();
    const followerIds = [
      new Types.ObjectId().toString(),
      new Types.ObjectId().toString(),
      new Types.ObjectId().toString(),
    ];
    const idempotencyKey = `followee.posted:gig_${entityId}:1700000000000`;

    await handleEvent({
      eventName: 'followee.posted',
      idempotencyKey,
      payload: { actorId, actorName: 'Meera', followerIds, kind: 'gig', entityId, title: 'Kathak gig' },
    } as any);

    // one createNotification call per follower (no collapse)
    expect(createNotificationMock).toHaveBeenCalledTimes(followerIds.length);

    const keys = createNotificationMock.mock.calls.map((c) => c[1]);
    const recipients = createNotificationMock.mock.calls.map((c) => String(c[0].userId));

    // every key is distinct and ends with its own recipient id
    expect(new Set(keys).size).toBe(followerIds.length);
    keys.forEach((k, i) => expect(k).toBe(`${idempotencyKey}:${recipients[i]}`));
    expect(new Set(recipients)).toEqual(new Set(followerIds));
  });

  it('is retry-stable: re-processing the same event yields the same per-recipient keys', async () => {
    const entityId = new Types.ObjectId().toString();
    const followerIds = [new Types.ObjectId().toString(), new Types.ObjectId().toString()];
    const event = {
      eventName: 'followee.posted',
      idempotencyKey: `followee.posted:gig_${entityId}:1700000000000`,
      payload: { actorId: new Types.ObjectId().toString(), followerIds, kind: 'gig', entityId, title: 'T' },
    } as any;

    await handleEvent(event);
    const firstRun = createNotificationMock.mock.calls.map((c) => c[1]).sort();
    createNotificationMock.mockClear();
    await handleEvent(event);
    const secondRun = createNotificationMock.mock.calls.map((c) => c[1]).sort();

    expect(secondRun).toEqual(firstRun); // identical keys → upsert dedups on retry
  });
});
