// src/tests/notification.factory.gigComment.test.ts
//
// The notification factory is a pure event→payload transform. These cover the
// gig-discussion event added for the "comment → bell" gap:
//  - gig.comment.posted (isReply=false) → owner gets a "new question" bell
//  - gig.comment.posted (isReply=true)  → the replied-to author gets a "reply" bell
//  - actorName falls back to a generic noun when the commenter name is absent
//
// Ids are passed as STRINGS on purpose: this event crosses the wire from
// gigs-service as JSON, so the factory always sees strings, not ObjectIds. (The
// payload interface types them as ObjectId; the `as any` mirrors that reality.)

import { notificationFactory } from '../notifications/notification.factory';
import { GigSubtype, NotificationType } from '../notifications/notification.types';
import type { GigCommentPostedEvent } from '../notifications/notification.events';

const GIG = 'c3c3c3c3c3c3c3c3c3c3c3c3';
const COMMENT = 'dddddddddddddddddddddddd';
const OWNER = 'a1a1a1a1a1a1a1a1a1a1a1a1';
const ASKER = 'b2b2b2b2b2b2b2b2b2b2b2b2';
const REPLIER = 'e4e4e4e4e4e4e4e4e4e4e4e4';

// `overrides` is intentionally loosely typed: ids cross the wire from gigs-service
// as JSON strings, so the factory is fed strings here, not ObjectIds (the payload
// interface types them as ObjectId — hence the `as any` on the returned event).
const make = (overrides: Record<string, unknown> = {}): GigCommentPostedEvent =>
    ({
        eventName: 'gig.comment.posted',
        idempotencyKey: `gig.comment.posted:${COMMENT}:${(overrides.recipientId as string) ?? OWNER}`,
        payload: {
            gigId: GIG,
            commentId: COMMENT,
            recipientId: OWNER,
            actorId: ASKER,
            gigTitle: 'Lead dancer — Diwali gala',
            actorName: 'Rohan S.',
            isReply: false,
            ...overrides,
        },
    } as any);

describe('NotificationFactory — gig.comment.posted', () => {
    it('top-level comment → one bell to the gig owner, COMMENT_RECEIVED + gig-details route', () => {
        const out = notificationFactory.createFromEvent(make({ recipientId: OWNER, actorId: ASKER, isReply: false }));

        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({
            userId: OWNER,
            actorId: ASKER,
            type: NotificationType.GIG,
            subtype: GigSubtype.COMMENT_RECEIVED,
            title: 'New question on your gig',
            entityType: 'gig',
            entityId: GIG,
            data: { route: 'gig-details', params: { gigId: GIG, commentId: COMMENT } },
        });
        // Body names the actor AND the gig (so push/email read on their own).
        expect(out[0].body).toContain('Rohan S.');
        expect(out[0].body).toContain('Lead dancer — Diwali gala');
        expect(out[0].body).toContain('asked a question');
        expect(out[0].channel).toMatchObject({ inApp: true, push: true, email: false, sms: false });
    });

    it('reply → one bell to the replied-to author, COMMENT_REPLY + reply copy', () => {
        const out = notificationFactory.createFromEvent(
            make({ recipientId: ASKER, actorId: REPLIER, actorName: 'Aditi Rao', isReply: true }),
        );

        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({
            userId: ASKER,
            actorId: REPLIER,
            type: NotificationType.GIG,
            subtype: GigSubtype.COMMENT_REPLY,
            title: 'New reply',
            entityType: 'gig',
            entityId: GIG,
            data: { route: 'gig-details', params: { gigId: GIG, commentId: COMMENT } },
        });
        expect(out[0].body).toContain('Aditi Rao');
        expect(out[0].body).toContain('replied to your comment');
        expect(out[0].body).toContain('Lead dancer — Diwali gala');
    });

    it('falls back to a generic actor when actorName is missing/blank', () => {
        const noName = notificationFactory.createFromEvent(make({ actorName: undefined, isReply: false }));
        expect(noName[0].body).toContain('Someone');
        expect(noName[0].body).not.toContain('undefined');

        const blank = notificationFactory.createFromEvent(make({ actorName: '   ', isReply: true }));
        expect(blank[0].body).toContain('Someone');
    });
});
