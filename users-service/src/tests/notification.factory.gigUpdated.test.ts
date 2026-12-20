// src/tests/notification.factory.gigUpdated.test.ts
//
// The notification factory is a pure event→payload transform. These cover
// gig.updated (a material edit to a published gig):
//  - N applicants → N payloads, each addressed to an applicant, actor = owner
//  - changedFields present → body names the gig AND what changed
//  - changedFields absent/empty → generic "review the details" copy
//  - no applicants → no notifications
//
// Ids cross the wire from gigs-service as JSON strings, so the factory is fed
// strings here, not ObjectIds (the payload interface types them as ObjectId —
// hence the `as any` on the event).

import { notificationFactory } from '../notifications/notification.factory';
import { GigSubtype, NotificationType } from '../notifications/notification.types';
import type { GigUpdatedEvent } from '../notifications/notification.events';

const GIG = 'c3c3c3c3c3c3c3c3c3c3c3c3';
const OWNER = 'a1a1a1a1a1a1a1a1a1a1a1a1';
const A1 = 'b2b2b2b2b2b2b2b2b2b2b2b2';
const A2 = 'e4e4e4e4e4e4e4e4e4e4e4e4';

const make = (overrides: Record<string, unknown> = {}): GigUpdatedEvent =>
    ({
        eventName: 'gig.updated',
        idempotencyKey: `gig.updated:${GIG}:1700000000000`,
        payload: {
            gigId: GIG,
            gigOwnerId: OWNER,
            gigTitle: 'Lead dancer — Diwali gala',
            applicantIds: [A1, A2],
            changedFields: ['date', 'pay'],
            ...overrides,
        },
    } as any);

describe('NotificationFactory — gig.updated', () => {
    it('one bell per applicant, GIG_UPDATED subtype, owner as actor, gig-details route', () => {
        const out = notificationFactory.createFromEvent(make());

        expect(out).toHaveLength(2);
        expect(out[0]).toMatchObject({
            userId: A1,
            actorId: OWNER,
            type: NotificationType.GIG,
            subtype: GigSubtype.GIG_UPDATED,
            title: 'Gig Updated',
            entityType: 'gig',
            entityId: GIG,
            data: { route: 'gig-details', params: { gigId: GIG } },
        });
        expect(out[1].userId).toBe(A2);
        expect(out[1].actorId).toBe(OWNER);
        expect(out[0].channel).toMatchObject({ inApp: true, push: true, email: false, sms: false });
    });

    it('changedFields present → body names the gig and what changed', () => {
        const out = notificationFactory.createFromEvent(make({ changedFields: ['date', 'pay'] }));
        expect(out[0].body).toContain('Lead dancer — Diwali gala');
        expect(out[0].body).toContain('(date, pay)');
    });

    it('no changedFields → generic "review the details" body (no empty parens)', () => {
        const noFields = notificationFactory.createFromEvent(make({ changedFields: undefined }));
        expect(noFields[0].body).toContain('Lead dancer — Diwali gala');
        expect(noFields[0].body).toContain('review the details');
        expect(noFields[0].body).not.toContain('()');

        const emptyFields = notificationFactory.createFromEvent(make({ changedFields: [] }));
        expect(emptyFields[0].body).toContain('review the details');
        expect(emptyFields[0].body).not.toContain('()');
    });

    it('no applicants → no notifications', () => {
        expect(notificationFactory.createFromEvent(make({ applicantIds: [] }))).toHaveLength(0);
    });
});
