/* ─────────────────────────────────────────────
 *  notification.queue.ts
 *  Durable BullMQ queue for notification events (PRODUCER side).
 *
 *  Replaces the old Redis pub/sub emit path. Pub/sub only reached subscribers
 *  connected at publish time, so any event fired while the worker was down
 *  (deploy / restart / crash) was lost forever. A BullMQ job persists in Redis
 *  until a worker picks it up → at-least-once delivery.
 *
 *  Connects to REDIS_URL directly (same as the email queue), so it does NOT
 *  depend on ENABLE_SOCKET_REDIS — toggling the socket.io adapter can no longer
 *  silently kill notifications.
 *
 *  The Worker (consumer) lives in notification.worker.ts.
 * ───────────────────────────────────────────── */

import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { NotificationEvent } from './notification.events';

export const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

/* Dedicated connection for the notification queue/worker.
 * maxRetriesPerRequest: null is required by BullMQ. */
export const notificationRedisConnection = new IORedis(REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
});

notificationRedisConnection.on('error', (err) =>
    console.error('[NotificationQueue] Redis connection error:', err.message)
);

export const NOTIFICATION_QUEUE_NAME = 'notificationQueue';
export const NOTIFICATION_JOB_NAME = 'process-event';

export const notificationQueue = new Queue<NotificationEvent, void, string>(NOTIFICATION_QUEUE_NAME, {
    connection: notificationRedisConnection,
    defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 }, // 5s → 25s → 125s
        removeOnComplete: { count: 1_000 },
        removeOnFail: { count: 500 },
    },
});

/**
 * Turn an idempotency key into a BullMQ-safe custom job id.
 *
 * BullMQ (5.x) rejects a custom jobId that contains ':' UNLESS it splits into
 * exactly 3 colon-separated parts (`Job.validateOptions` → throws
 * `Custom Id cannot contain :`), and BullMQ's own in-source TODO says the next
 * breaking change will reject ANY ':'. Several of our idempotency keys embed a
 * composite entity id, so they carry an extra colon and land on 4 parts, e.g.
 *   follow.started:<actor>:<recipient>:<ts>        (follow.started)
 *   followee.posted:<kind>:<entityId>:<ts>         (gig/event by a followed user)
 *   gig.application.status.changed:<appId>:<newStatus>:<ts>  (shortlist/hire/reject)
 * BullMQ rejected these BEFORE enqueue, so the job never ran and the
 * notification was silently dropped (fire-and-forget emitters swallow the error;
 * the cross-service /enqueue endpoint logged a 500). See NETSA Gig-QA blocker #9.
 *
 * Fix: derive the jobId by stripping every ':' from the key. The idempotency key
 * ITSELF is left untouched (it stays the DB upsert key, where colons are fine),
 * so DB-level dedup is byte-identical. The transform is injective over our key
 * space — keys only ever contain [0-9a-f] hex ids, dotted event names, decimal
 * timestamps and lowercase enum words ('gig'|'event'|'pending'|'shortlisted'|
 * 'hired'|'rejected'), never '_' — so ':'→'_' cannot collide two distinct keys,
 * and jobId stays a stable 1:1 function of the key (queue-level dedup preserved).
 * No code looks a job up by this id (no getJob-by-id call sites), so re-delimiting
 * is safe. Colon-free is also future-proof against BullMQ's planned stricter rule.
 */
export function toJobId(idempotencyKey: string): string {
    return idempotencyKey.replace(/:/g, '_');
}

/**
 * Enqueue a notification event for durable, at-least-once processing.
 *
 * The job id is derived from the event's idempotency key (via `toJobId`), which
 * gives queue-level dedup and a stable id for retries/tracing; the DB write is
 * idempotent on the same key too, so a retried job can never create a duplicate
 * notification.
 */
export async function enqueueNotificationEvent(event: NotificationEvent): Promise<void> {
    await notificationQueue.add(NOTIFICATION_JOB_NAME, event, { jobId: toJobId(event.idempotencyKey) });
}
