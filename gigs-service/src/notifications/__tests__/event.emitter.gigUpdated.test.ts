// Emit-path tests for the gig-updated notification (gigs-service side).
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
const OWNER = 'a1a1a1a1a1a1a1a1a1a1a1a1';
const A1 = 'b2b2b2b2b2b2b2b2b2b2b2b2';
const A2 = 'e4e4e4e4e4e4e4e4e4e4e4e4';

beforeEach(() => mockEnqueue.mockClear());

describe('emitGigUpdated · event shape + idempotency key', () => {
    it('emits gig.updated carrying the full payload', () => {
        notificationEvents.emitGigUpdated({
            gigId: GIG, gigOwnerId: OWNER, gigTitle: 'Lead dancer',
            applicantIds: [A1, A2], changedFields: ['date', 'pay'],
        });

        expect(mockEnqueue).toHaveBeenCalledTimes(1);
        const event = mockEnqueue.mock.calls[0][0];
        expect(event.eventName).toBe('gig.updated');
        expect(event.payload).toMatchObject({
            gigId: GIG, gigOwnerId: OWNER, gigTitle: 'Lead dancer',
            applicantIds: [A1, A2], changedFields: ['date', 'pay'],
        });
    });

    it('builds an idempotency key of EXACTLY 3 colon-parts (name:gigId:ts)', () => {
        notificationEvents.emitGigUpdated({
            gigId: GIG, gigOwnerId: OWNER, gigTitle: 'T', applicantIds: [A1],
        });
        const { idempotencyKey } = mockEnqueue.mock.calls[0][0];
        expect(idempotencyKey.startsWith(`gig.updated:${GIG}:`)).toBe(true);
        expect(idempotencyKey.split(':')).toHaveLength(3); // never 4 → never dropped
    });

    it('key shape stays 3 parts regardless of applicant count (changedFields optional)', () => {
        notificationEvents.emitGigUpdated({ gigId: GIG, gigOwnerId: OWNER, gigTitle: 'T', applicantIds: [A1] });
        notificationEvents.emitGigUpdated({ gigId: GIG, gigOwnerId: OWNER, gigTitle: 'T', applicantIds: [A1, A2], changedFields: ['location'] });
        const keys = mockEnqueue.mock.calls.map((c: any[]) => c[0].idempotencyKey);
        keys.forEach((k: string) => expect(k.split(':')).toHaveLength(3));
    });
});
