/**
 * Gigs-service notification event emitter
 *
 * Builds typed notification events and delivers them to the users-service
 * BullMQ queue via the internal HTTP API. Replaces the old console.log stub.
 *
 * Design principles:
 * - Fire-and-forget: callers never await; failures are logged, never thrown
 * - Type-safe: payload shapes match what notification.factory.ts expects
 * - Idempotent: idempotency key format mirrors users-service convention
 *   (`${eventName}:${primaryEntityId}:${timestamp}`)
 */

import { enqueueNotificationEvent } from './notification.client';

class NotificationEventEmitter {
    private emit(eventName: string, payload: Record<string, unknown>, idempotencyKey: string): void {
        enqueueNotificationEvent({ eventName, idempotencyKey, payload }).catch((err) => {
            console.error('[NotificationEventEmitter] Failed to enqueue event:', {
                eventName,
                error: err?.message || err,
            });
        });
    }

    private key(eventName: string, entityId: string): string {
        return `${eventName}:${entityId}:${Date.now()}`;
    }

    emitGigApplicationReceived(payload: {
        gigId: string;
        applicationId: string;
        gigOwnerId: string;
        applicantId: string;
        gigTitle: string;
    }): void {
        this.emit(
            'gig.application.received',
            payload as unknown as Record<string, unknown>,
            this.key('gig.application.received', payload.applicationId)
        );
    }

    emitGigApplicationStatusChanged(payload: {
        gigId: string;
        applicationId: string;
        applicantId: string;
        gigOwnerId: string;
        gigTitle: string;
        oldStatus: 'pending' | 'shortlisted' | 'hired' | 'rejected';
        newStatus: 'pending' | 'shortlisted' | 'hired' | 'rejected';
    }): void {
        this.emit(
            'gig.application.status.changed',
            payload as unknown as Record<string, unknown>,
            this.key('gig.application.status.changed', `${payload.applicationId}:${payload.newStatus}`)
        );
    }

    /**
     * A published gig's material details (date/pay/location/deadline) were
     * edited → notify every current applicant. Mirrors emitGigCancelled: the
     * key is `gig.updated:<gigId>:<ts>` — EXACTLY 3 colon-parts, so BullMQ never
     * drops it as an invalid custom jobId (NOTIFICATIONS §9 Landmine 11 / PR #78).
     */
    emitGigUpdated(payload: {
        gigId: string;
        gigOwnerId: string;
        gigTitle: string;
        applicantIds: string[];
        changedFields?: string[];
    }): void {
        this.emit(
            'gig.updated',
            payload as unknown as Record<string, unknown>,
            this.key('gig.updated', payload.gigId)
        );
    }

    emitGigCancelled(payload: {
        gigId: string;
        gigOwnerId: string;
        gigTitle: string;
        applicantIds: string[];
        cancellationReason?: string;
    }): void {
        this.emit(
            'gig.cancelled',
            payload as unknown as Record<string, unknown>,
            this.key('gig.cancelled', payload.gigId)
        );
    }

    /**
     * A discussion comment was posted on a gig. The caller resolves the single
     * recipient (gig owner for a new question, replied-to author for a reply) and
     * skips self-comments, so this never fans out.
     *
     * The idempotency key is built by hand — NOT via this.key() (which appends a
     * timestamp) — so a re-emit for the same (comment, recipient) dedups. Critically
     * it must stay EXACTLY 3 colon-parts: BullMQ reuses the key verbatim as the
     * custom jobId and silently drops a 4-part key before enqueue. The event name
     * uses dots, and commentId + recipientId are ObjectId hex with no ':', so the
     * key is always `name:commentId:recipientId` = 3 parts. (See NOTIFICATIONS
     * §9 Landmine 11 / PR #78.)
     */
    emitGigCommentPosted(payload: {
        gigId: string;
        commentId: string;
        recipientId: string;
        actorId: string;
        gigTitle: string;
        actorName?: string;
        isReply: boolean;
    }): void {
        this.emit(
            'gig.comment.posted',
            payload as unknown as Record<string, unknown>,
            `gig.comment.posted:${payload.commentId}:${payload.recipientId}`
        );
    }
}

export const notificationEvents = new NotificationEventEmitter();
