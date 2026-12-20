// Emit-path tests for the gig-comment notification (gigs-service side).
//
// gigs-service doesn't share Redis with users-service, so its emitter POSTs the
// event to users-service via notification.client. Mock that single HTTP choke
// point so nothing network/Redis is touched, then assert the event shape and —
// critically — that the idempotency key is EXACTLY 3 colon-parts. BullMQ reuses
// the key verbatim as the custom jobId and silently drops a 4-part key before
// enqueue (NOTIFICATIONS §9 Landmine 11 / PR #78), so this assertion is what
// keeps the whole bell alive.

const mockEnqueue = jest.fn().mockResolvedValue(undefined);
jest.mock('../notification.client', () => ({
    __esModule: true,
    enqueueNotificationEvent: (...a: any[]) => mockEnqueue(...a),
}));

import { notificationEvents } from '../event.emitter';

const GIG = 'c3c3c3c3c3c3c3c3c3c3c3c3';
const COMMENT = 'dddddddddddddddddddddddd';
const OWNER = 'a1a1a1a1a1a1a1a1a1a1a1a1';
const ASKER = 'b2b2b2b2b2b2b2b2b2b2b2b2';

beforeEach(() => mockEnqueue.mockClear());

describe('emitGigCommentPosted · event shape + idempotency key', () => {
    it('emits gig.comment.posted carrying the full payload', () => {
        notificationEvents.emitGigCommentPosted({
            gigId: GIG, commentId: COMMENT, recipientId: OWNER, actorId: ASKER,
            gigTitle: 'Lead dancer', actorName: 'Rohan S.', isReply: false,
        });

        expect(mockEnqueue).toHaveBeenCalledTimes(1);
        const event = mockEnqueue.mock.calls[0][0];
        expect(event.eventName).toBe('gig.comment.posted');
        expect(event.payload).toMatchObject({
            gigId: GIG, commentId: COMMENT, recipientId: OWNER, actorId: ASKER,
            gigTitle: 'Lead dancer', actorName: 'Rohan S.', isReply: false,
        });
    });

    it('builds an idempotency key of EXACTLY 3 colon-parts (name:commentId:recipientId)', () => {
        notificationEvents.emitGigCommentPosted({
            gigId: GIG, commentId: COMMENT, recipientId: OWNER, actorId: ASKER, gigTitle: 'T', isReply: false,
        });
        const { idempotencyKey } = mockEnqueue.mock.calls[0][0];
        expect(idempotencyKey).toBe(`gig.comment.posted:${COMMENT}:${OWNER}`);
        expect(idempotencyKey.split(':')).toHaveLength(3); // never 4 → never dropped
    });

    it('keys stably per (comment, recipient) — retry dedups, a different recipient is distinct', () => {
        notificationEvents.emitGigCommentPosted({ gigId: GIG, commentId: COMMENT, recipientId: OWNER, actorId: ASKER, gigTitle: 'T', isReply: false });
        notificationEvents.emitGigCommentPosted({ gigId: GIG, commentId: COMMENT, recipientId: OWNER, actorId: ASKER, gigTitle: 'T', isReply: false }); // retry
        notificationEvents.emitGigCommentPosted({ gigId: GIG, commentId: COMMENT, recipientId: ASKER, actorId: OWNER, gigTitle: 'T', isReply: true });  // reply → different recipient

        const keys = mockEnqueue.mock.calls.map((c: any[]) => c[0].idempotencyKey);
        expect(keys[0]).toBe(keys[1]);     // same comment + recipient → same key → dedups
        expect(keys[2]).not.toBe(keys[0]); // different recipient → its own row
        keys.forEach((k: string) => expect(k.split(':')).toHaveLength(3));
    });
});
