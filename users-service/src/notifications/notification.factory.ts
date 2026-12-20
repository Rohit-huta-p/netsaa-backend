/**
 * Notification Factory
 * 
 * Converts domain events into notification payloads.
 * This is a pure transformation layer that does NOT interact with the database.
 * 
 * Responsibilities:
 * - Transform event payloads into user-facing notification content
 * - Generate title and body text
 * - Determine delivery channels (inApp, push, email, sms)
 * - Build deep-linking data for mobile navigation
 * 
 * Design principles:
 * - Pure functions: no side effects, no DB access
 * - User-centric: notifications are addressed to specific users
 * - Context-aware: channel selection based on notification type and urgency
 */

import { Types } from 'mongoose';
import {
    NotificationEvent,
    ConnectionRequestedEvent,
    ConnectionAcceptedEvent,
    MessageSentEvent,
    GigApplicationReceivedEvent,
    GigApplicationStatusChangedEvent,
    GigUpdatedEvent,
    GigCancelledEvent,
    GigCommentPostedEvent,
    EventRegistrationCompletedEvent,
    EventReservationExpiringEvent,
    EventCancelledEvent,
    EventUpdatedEvent,
    EventAnnouncementEvent,
    PaymentCompletedEvent,
    PaymentFailedEvent,
    ContractSentEvent,
    ContractSignedEvent,
    FolloweePostedEvent,
    FollowStartedEvent,
} from './notification.events';
import {
    NotificationType,
    ConnectionSubtype,
    MessageSubtype,
    GigSubtype,
    EventSubtype,
    PaymentSubtype,
    ContractSubtype,
    FollowSubtype,
} from './notification.types';
import { INotificationChannel, INotificationData } from './notification.model';

/**
 * Notification payload ready to be saved to database
 */
export interface NotificationPayload {
    userId: Types.ObjectId;
    actorId?: Types.ObjectId;
    type: NotificationType;
    subtype: string;
    title: string;
    body: string;
    entityType?: 'gig' | 'event' | 'conversation' | 'contract';
    entityId?: Types.ObjectId;
    data?: INotificationData;
    channel: INotificationChannel;
}

/**
 * Notification Factory Class
 * Converts domain events into notification payloads
 */
class NotificationFactory {
    /**
     * Main entry point: convert any notification event into notification payloads
     * Returns an array because some events create multiple notifications (e.g., message to multiple recipients)
     */
    createFromEvent(event: NotificationEvent): NotificationPayload[] {
        switch (event.eventName) {
            case 'connection.requested':
                return this.createConnectionRequested(event);
            case 'connection.accepted':
                return this.createConnectionAccepted(event);
            case 'message.sent':
                return this.createMessageSent(event);
            case 'gig.application.received':
                return this.createGigApplicationReceived(event);
            case 'gig.application.status.changed':
                return this.createGigApplicationStatusChanged(event);
            case 'gig.updated':
                return this.createGigUpdated(event);
            case 'gig.cancelled':
                return this.createGigCancelled(event);
            case 'gig.comment.posted':
                return this.createGigCommentPosted(event);
            case 'event.registration.completed':
                return this.createEventRegistrationCompleted(event);
            case 'event.reservation.expiring':
                return this.createEventReservationExpiring(event);
            case 'event.cancelled':
                return this.createEventCancelled(event);
            case 'event.updated':
                return this.createEventUpdated(event);
            case 'event.announcement':
                return this.createEventAnnouncement(event);
            case 'payment.completed':
                return this.createPaymentCompleted(event);
            case 'payment.failed':
                return this.createPaymentFailed(event);
            case 'contract.sent':
                return this.createContractSent(event);
            case 'contract.signed':
                return this.createContractSigned(event);
            case 'followee.posted':
                return this.createFolloweePosted(event);
            case 'follow.started':
                return this.createFollowStarted(event);
            default:
                console.warn('[NotificationFactory] Unknown event type:', (event as any).eventName);
                return [];
        }
    }

    // ============================================================================
    // CONNECTION NOTIFICATIONS
    // ============================================================================

    private createConnectionRequested(event: ConnectionRequestedEvent): NotificationPayload[] {
        return [{
            userId: event.payload.recipientId,
            actorId: event.payload.actorId,
            type: NotificationType.CONNECTION,
            subtype: ConnectionSubtype.REQUEST,
            title: 'New Connection Request',
            body: event.payload.message || 'Someone wants to connect with you',
            entityType: undefined,
            entityId: event.payload.connectionId,
            data: {
                route: 'connections',
                params: {
                    connectionId: event.payload.connectionId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: false,
                sms: false,
            },
        }];
    }

    private createConnectionAccepted(event: ConnectionAcceptedEvent): NotificationPayload[] {
        return [{
            userId: event.payload.recipientId,
            actorId: event.payload.actorId,
            type: NotificationType.CONNECTION,
            subtype: ConnectionSubtype.ACCEPTED,
            title: 'Connection Accepted',
            body: 'Your connection request was accepted. Start chatting now!',
            entityType: 'conversation',
            entityId: event.payload.conversationId,
            data: {
                route: 'chat',
                params: {
                    conversationId: event.payload.conversationId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: false,
                sms: false,
            },
        }];
    }

    // ============================================================================
    // MESSAGE NOTIFICATIONS
    // ============================================================================

    private createMessageSent(event: MessageSentEvent): NotificationPayload[] {
        // Create one notification per recipient
        return event.payload.recipientIds.map(recipientId => ({
            userId: recipientId,
            actorId: event.payload.senderId,
            type: NotificationType.MESSAGE,
            subtype: MessageSubtype.NEW,
            title: 'New Message',
            body: event.payload.messagePreview,
            entityType: 'conversation' as const,
            entityId: event.payload.conversationId,
            data: {
                route: 'chat',
                params: {
                    conversationId: event.payload.conversationId.toString(),
                },
            },
            channel: {
                inApp: true,
                // Push only if recipient is offline (this logic should be in the consumer)
                // For now, we'll set push to true and let the consumer decide
                push: true,
                email: false,
                sms: false,
            },
        }));
    }

    // ============================================================================
    // GIG NOTIFICATIONS
    // ============================================================================

    private createGigApplicationReceived(event: GigApplicationReceivedEvent): NotificationPayload[] {
        return [{
            userId: event.payload.gigOwnerId,
            actorId: event.payload.applicantId,
            type: NotificationType.GIG,
            subtype: GigSubtype.APPLICATION_RECEIVED,
            title: 'New Gig Application',
            body: `Someone applied to your gig "${event.payload.gigTitle}"`,
            entityType: 'gig',
            entityId: event.payload.gigId,
            data: {
                route: 'gig-applications',
                params: {
                    gigId: event.payload.gigId.toString(),
                    applicationId: event.payload.applicationId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: false,
                sms: false,
            },
        }];
    }

    private createGigApplicationStatusChanged(event: GigApplicationStatusChangedEvent): NotificationPayload[] {
        const { newStatus, gigTitle } = event.payload;

        let subtype: string;
        let title: string;
        let body: string;

        switch (newStatus) {
            case 'shortlisted':
                subtype = GigSubtype.APPLICATION_SHORTLISTED;
                title = 'Application Shortlisted';
                body = `Great news! You've been shortlisted for "${gigTitle}"`;
                break;
            case 'hired':
                subtype = GigSubtype.APPLICATION_HIRED;
                title = 'Congratulations! You Got the Gig';
                body = `You've been hired for "${gigTitle}"`;
                break;
            case 'rejected':
                subtype = GigSubtype.APPLICATION_REJECTED;
                title = 'Application Update';
                body = `Your application for "${gigTitle}" was not selected this time`;
                break;
            default:
                // Should not happen, but handle gracefully
                return [];
        }

        return [{
            userId: event.payload.applicantId,
            actorId: event.payload.gigOwnerId,
            type: NotificationType.GIG,
            subtype,
            title,
            body,
            entityType: 'gig',
            entityId: event.payload.gigId,
            data: {
                route: 'gig-details',
                params: {
                    gigId: event.payload.gigId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: newStatus === 'hired', // Send email for hired status
                sms: false,
            },
        }];
    }

    /**
     * A published gig's material details were edited → notify every current
     * (non-rejected) applicant. One payload per applicant, mirroring
     * createGigCancelled. The owner is the actor; `changedFields` (human labels
     * resolved by gigs-service) summarize what changed in the body, falling back
     * to generic copy when absent.
     */
    private createGigUpdated(event: GigUpdatedEvent): NotificationPayload[] {
        const { gigId, gigOwnerId, gigTitle, applicantIds, changedFields } = event.payload;
        const summary = changedFields && changedFields.length > 0 ? ` (${changedFields.join(', ')})` : '';
        const body = summary
            ? `"${gigTitle}" was updated${summary}`
            : `"${gigTitle}" was updated — review the details`;

        // Create one notification per applicant
        return applicantIds.map(applicantId => ({
            userId: applicantId,
            actorId: gigOwnerId,
            type: NotificationType.GIG,
            subtype: GigSubtype.GIG_UPDATED,
            title: 'Gig Updated',
            body,
            entityType: 'gig' as const,
            entityId: gigId,
            data: {
                route: 'gig-details',
                params: {
                    gigId: gigId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: false, // an edit is less critical than a cancellation
                sms: false,
            },
        }));
    }

    private createGigCancelled(event: GigCancelledEvent): NotificationPayload[] {
        // Create one notification per applicant
        return event.payload.applicantIds.map(applicantId => ({
            userId: applicantId,
            actorId: event.payload.gigOwnerId,
            type: NotificationType.GIG,
            subtype: GigSubtype.GIG_CANCELLED,
            title: 'Gig Cancelled',
            body: `The gig "${event.payload.gigTitle}" has been cancelled${event.payload.cancellationReason ? `: ${event.payload.cancellationReason}` : ''
                }`,
            entityType: 'gig' as const,
            entityId: event.payload.gigId,
            data: {
                route: 'gig-details',
                params: {
                    gigId: event.payload.gigId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: true, // Important update, send email
                sms: false,
            },
        }));
    }

    /**
     * Someone posted on a gig's discussion. gigs-service resolves the single
     * recipient (the owner for a new top-level question, the replied-to comment's
     * author for a reply) and skips self-comments, so this is always exactly one
     * notification addressed to someone other than the actor. `isReply` picks the
     * subtype + copy; the actor's name leads the stored body, while the live card
     * re-renders name + avatar from actorId (see the worker's socket populate).
     */
    private createGigCommentPosted(event: GigCommentPostedEvent): NotificationPayload[] {
        const { gigId, commentId, recipientId, actorId, gigTitle, actorName, isReply } = event.payload;
        const actor = actorName && actorName.trim() ? actorName.trim() : 'Someone';

        return [{
            userId: recipientId,
            actorId,
            type: NotificationType.GIG,
            subtype: isReply ? GigSubtype.COMMENT_REPLY : GigSubtype.COMMENT_RECEIVED,
            title: isReply ? 'New reply' : 'New question on your gig',
            body: isReply
                ? `${actor} replied to your comment on "${gigTitle}"`
                : `${actor} asked a question on "${gigTitle}"`,
            entityType: 'gig',
            entityId: gigId,
            data: {
                route: 'gig-details',
                params: {
                    gigId: gigId.toString(),
                    commentId: commentId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: false,
                sms: false,
            },
        }];
    }

    // ============================================================================
    // EVENT NOTIFICATIONS
    // ============================================================================

    private createEventRegistrationCompleted(event: EventRegistrationCompletedEvent): NotificationPayload[] {
        return [{
            userId: event.payload.userId,
            actorId: undefined,
            type: NotificationType.EVENT,
            subtype: EventSubtype.REGISTRATION_SUCCESS,
            title: 'Registration Confirmed',
            body: `You're registered for "${event.payload.eventTitle}"! ${event.payload.ticketCount} ticket(s) confirmed.`,
            entityType: 'event',
            entityId: event.payload.eventId,
            data: {
                route: 'event-details',
                params: {
                    eventId: event.payload.eventId.toString(),
                    registrationId: event.payload.registrationId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: true, // Send confirmation email
                sms: false,
            },
        }];
    }

    private createEventReservationExpiring(event: EventReservationExpiringEvent): NotificationPayload[] {
        return [{
            userId: event.payload.userId,
            actorId: undefined,
            type: NotificationType.EVENT,
            subtype: EventSubtype.RESERVATION_EXPIRING,
            title: 'Reservation Expiring Soon',
            body: `Your reservation for "${event.payload.eventTitle}" expires in ${event.payload.minutesRemaining} minutes. Complete payment now!`,
            entityType: 'event',
            entityId: event.payload.eventId,
            data: {
                route: 'event-checkout',
                params: {
                    eventId: event.payload.eventId.toString(),
                    reservationId: event.payload.reservationId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true, // Urgent, send push
                email: false,
                sms: false,
            },
        }];
    }

    private createEventCancelled(event: EventCancelledEvent): NotificationPayload[] {
        // Create one notification per registered user
        return event.payload.registeredUserIds.map(userId => ({
            userId: userId,
            actorId: event.payload.organizerId,
            type: NotificationType.EVENT,
            subtype: EventSubtype.CANCELLED,
            title: 'Event Cancelled',
            body: `"${event.payload.eventTitle}" has been cancelled${event.payload.refundAmount ? `. Refund of ₹${event.payload.refundAmount} will be processed.` : ''
                }`,
            entityType: 'event' as const,
            entityId: event.payload.eventId,
            data: {
                route: 'event-details',
                params: {
                    eventId: event.payload.eventId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: true, // Important update, send email
                sms: false,
            },
        }));
    }

    private createEventUpdated(event: EventUpdatedEvent): NotificationPayload[] {
        // Create one notification per registered user
        return event.payload.registeredUserIds.map(userId => ({
            userId: userId,
            actorId: event.payload.organizerId,
            type: NotificationType.EVENT,
            subtype: EventSubtype.UPDATED,
            title: 'Event Updated',
            body: `"${event.payload.eventTitle}" has been updated. Check the latest details.`,
            entityType: 'event' as const,
            entityId: event.payload.eventId,
            data: {
                route: 'event-details',
                params: {
                    eventId: event.payload.eventId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: false,
                sms: false,
            },
        }));
    }

    /**
     * A host broadcast an announcement to one attendee. One payload per event
     * (the caller emits one event per recipient — see EventAnnouncementEvent).
     * The event title leads (which event this is about); the host's message is
     * the body; the host is the actor so the live card shows their name/avatar.
     */
    private createEventAnnouncement(event: EventAnnouncementEvent): NotificationPayload[] {
        return [{
            userId: event.payload.recipientId,
            actorId: event.payload.organizerId,
            type: NotificationType.EVENT,
            subtype: EventSubtype.ANNOUNCEMENT,
            title: event.payload.eventTitle || 'Event announcement',
            body: event.payload.message,
            entityType: 'event',
            entityId: event.payload.eventId,
            data: {
                route: 'event-details',
                params: {
                    eventId: event.payload.eventId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: false,
                sms: false,
            },
        }];
    }

    // ============================================================================
    // PAYMENT NOTIFICATIONS
    // ============================================================================

    private createPaymentCompleted(event: PaymentCompletedEvent): NotificationPayload[] {
        return [{
            userId: event.payload.userId,
            actorId: undefined,
            type: NotificationType.PAYMENT,
            subtype: PaymentSubtype.SUCCESS,
            title: 'Payment Successful',
            body: `Your payment of ₹${event.payload.amount} was successful`,
            entityType: event.payload.entityId ? this.getEntityTypeFromPurpose(event.payload.purpose) : undefined,
            entityId: event.payload.entityId,
            data: {
                route: 'payment-receipt',
                params: {
                    paymentId: event.payload.paymentId.toString(),
                    transactionId: event.payload.transactionId,
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: true, // Send receipt via email
                sms: false,
            },
        }];
    }

    private createPaymentFailed(event: PaymentFailedEvent): NotificationPayload[] {
        return [{
            userId: event.payload.userId,
            actorId: undefined,
            type: NotificationType.PAYMENT,
            subtype: PaymentSubtype.FAILED,
            title: 'Payment Failed',
            body: `Payment of ₹${event.payload.amount} failed: ${event.payload.failureReason}`,
            entityType: event.payload.entityId ? this.getEntityTypeFromPurpose(event.payload.purpose) : undefined,
            entityId: event.payload.entityId,
            data: {
                route: 'payment-retry',
                params: {
                    paymentId: event.payload.paymentId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: true, // Notify via email
                sms: false,
            },
        }];
    }

    // ============================================================================
    // CONTRACT NOTIFICATIONS
    // ============================================================================

    private createContractSent(event: ContractSentEvent): NotificationPayload[] {
        return [{
            userId: event.payload.recipientId,
            actorId: event.payload.senderId,
            type: NotificationType.CONTRACT,
            subtype: ContractSubtype.SENT,
            title: 'New Contract',
            body: `You have a new contract to review: "${event.payload.contractTitle}"`,
            entityType: 'contract',
            entityId: event.payload.contractId,
            data: {
                route: 'contract-details',
                params: {
                    contractId: event.payload.contractId.toString(),
                    gigId: event.payload.gigId?.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: true, // Important legal document, send email
                sms: false,
            },
        }];
    }

    private createContractSigned(event: ContractSignedEvent): NotificationPayload[] {
        return [{
            userId: event.payload.recipientId,
            actorId: event.payload.signerId,
            type: NotificationType.CONTRACT,
            subtype: ContractSubtype.SIGNED,
            title: 'Contract Signed',
            body: `"${event.payload.contractTitle}" has been signed`,
            entityType: 'contract',
            entityId: event.payload.contractId,
            data: {
                route: 'contract-details',
                params: {
                    contractId: event.payload.contractId.toString(),
                    gigId: event.payload.gigId?.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: true, // Important legal document, send email
                sms: false,
            },
        }];
    }

    // ============================================================================
    // FOLLOW NOTIFICATIONS
    // ============================================================================

    /**
     * A followed user/org posted a gig or event → notify each follower.
     * One notification per follower (mirrors the message.sent / event.cancelled
     * fan-out pattern). The gig vs event kind decides subtype, type, entityType
     * and deep-link route. The server-side body is a sensible fallback for
     * push/email; the in-app client renders name-led copy from the populated actor.
     */
    private createFolloweePosted(event: FolloweePostedEvent): NotificationPayload[] {
        const { kind, title, entityId, actorId, actorName, followerIds } = event.payload;
        const isGig = kind === 'gig';
        const actor = actorName && actorName.trim() ? actorName.trim() : 'Someone you follow';
        const article = isGig ? 'a gig' : 'an event';

        const subtype = isGig ? GigSubtype.POSTED_BY_FOLLOWED : EventSubtype.POSTED_BY_FOLLOWED;
        const type = isGig ? NotificationType.GIG : NotificationType.EVENT;
        const entityType: 'gig' | 'event' = isGig ? 'gig' : 'event';
        const route = isGig ? 'gig-details' : 'event-details';
        const idParam = isGig ? 'gigId' : 'eventId';

        return followerIds.map((followerId) => ({
            userId: followerId,
            actorId,
            type,
            subtype,
            title: isGig ? 'New gig posted' : 'New event posted',
            body: `${actor} just posted ${article}: "${title}"`,
            entityType,
            entityId,
            data: {
                route,
                params: {
                    [idParam]: entityId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: false,
                sms: false,
            },
        }));
    }

    /**
     * Someone started following a user/org → notify the followee.
     * Deep-links to the new follower's profile (follow back / view).
     */
    private createFollowStarted(event: FollowStartedEvent): NotificationPayload[] {
        return [{
            userId: event.payload.recipientId,
            actorId: event.payload.actorId,
            type: NotificationType.FOLLOW,
            subtype: FollowSubtype.STARTED,
            title: 'New follower',
            body: 'Someone started following you',
            entityType: undefined,
            entityId: undefined,
            data: {
                route: 'profile',
                params: {
                    userId: event.payload.actorId.toString(),
                },
            },
            channel: {
                inApp: true,
                push: true,
                email: false,
                sms: false,
            },
        }];
    }

    // ============================================================================
    // HELPER METHODS
    // ============================================================================

    private getEntityTypeFromPurpose(purpose: string): 'gig' | 'event' | 'conversation' | 'contract' | undefined {
        switch (purpose) {
            case 'event_registration':
                return 'event';
            case 'gig_contract':
                return 'gig';
            default:
                return undefined;
        }
    }
}

// Export singleton instance
export const notificationFactory = new NotificationFactory();
