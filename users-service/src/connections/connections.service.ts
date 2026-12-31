import mongoose from 'mongoose';
import Connection, { IConnection } from './connections.model';
import Conversation from './conversations.model';
import { notificationEvents, Notification, ConnectionSubtype } from '../notifications';
import { ConnectionError } from './connections.errors';
import User from '../models/User';

/** The record of these two people, whichever of them sent the request. */
const between = (a: string, b: string) => ({
    $or: [
        { requesterId: a, recipientId: b },
        { requesterId: b, recipientId: a },
    ],
});

const findBlock = (a: string, b: string) => Connection.findOne({ ...between(a, b), status: 'blocked' });

/** Whose block it is. One made before we kept `blockedBy` can't say, so it counts as both people's. */
const blockersOf = (record: IConnection | null): string[] => {
    if (record?.status !== 'blocked') return [];
    return (record.blockedBy?.length ? record.blockedBy : [record.requesterId, record.recipientId]).map(String);
};

/** Deletes a record, unless a block has taken it over since it was read. */
const deleteUnlessBlocked = (id: unknown) => Connection.deleteOne({ _id: id, status: { $ne: 'blocked' } });

/** Runs `change` again if someone else changed or added the pair's record in the meantime. */
export async function retryOnConflict<T>(change: () => Promise<T>, triesLeft = 5): Promise<T> {
    try {
        return await change();
    } catch (err: any) {
        const conflict = err?.code === 11000 || err?.name === 'VersionError';
        if (!conflict || triesLeft <= 1) throw err;
        return retryOnConflict(change, triesLeft - 1);
    }
}

class ConnectionsService {
    async sendRequest(requesterId: string, recipientId: string, message?: string) {
        if (requesterId === recipientId) {
            throw new ConnectionError('Cannot send connection request to self.', 400);
        }

        const existingConnection = await Connection.findOne(between(requesterId, recipientId));

        if (existingConnection) {
            if (existingConnection.status === 'blocked') {
                throw new ConnectionError('Unable to send request.', 403); // Doesn't say who blocked whom
            }

            // A previously DECLINED request must be re-sendable. reject() leaves the
            // row in place as status:'rejected', and the {requesterId, recipientId}
            // unique index means we can't just create a second doc — so revive THIS
            // row into a fresh pending request (in whichever direction it's now being
            // sent) and emit a new notification so the recipient actually sees it.
            // Without this, a declined pair is permanently stuck: every re-send 409s
            // and the recipient is never notified.
            if (existingConnection.status === 'rejected') {
                existingConnection.requesterId = requesterId as any;
                existingConnection.recipientId = recipientId as any;
                existingConnection.status = 'pending';
                existingConnection.message = message; // undefined clears any stale declined note
                await existingConnection.save();

                // A re-send supersedes the old request: drop any prior request
                // notification for this connection (the declined one, or a stale
                // pending) so the recipient sees ONE fresh row, not a growing stack.
                await Notification.deleteMany({
                    subtype: ConnectionSubtype.REQUEST,
                    'data.params.connectionId': existingConnection._id.toString(),
                });

                notificationEvents.emitConnectionRequested({
                    recipientId,
                    actorId: requesterId,
                    connectionId: existingConnection._id.toString(),
                    message,
                });

                return existingConnection;
            }

            // pending → a live request already exists; accepted → already connected.
            throw new ConnectionError('Connection request already exists or you are already connected.', 409);
        }

        const newConnection = await Connection.create({
            requesterId,
            recipientId,
            status: 'pending',
            message,
        });

        // They may have blocked each other while the request was being saved.
        if (await findBlock(requesterId, recipientId)) {
            await deleteUnlessBlocked(newConnection._id);
            throw new ConnectionError('Unable to send request.', 403);
        }

        // Emit event for notification system (fire-and-forget)
        notificationEvents.emitConnectionRequested({
            recipientId,
            actorId: requesterId,
            connectionId: newConnection._id.toString(),
            message,
        });

        return newConnection;
    }

    /**
     * Stamp the recipient's original "connection request" notification with its
     * final outcome ('accepted' | 'rejected'). The notification card reads this
     * off the row it already fetched, so the Accept/Decline CTAs clear on every
     * surface — and after an app reload — with no extra lookup. Best-effort: a
     * failure here must never block the accept/reject itself.
     */
    private async stampRequestNotification(
        recipientId: mongoose.Types.ObjectId | string,
        connectionId: string,
        outcome: 'accepted' | 'rejected'
    ) {
        try {
            await Notification.updateMany(
                {
                    userId: recipientId,
                    subtype: ConnectionSubtype.REQUEST,
                    'data.params.connectionId': connectionId,
                },
                { $set: { 'data.params.status': outcome } }
            );
        } catch (err) {
            console.warn('[ConnectionsService] failed to stamp request notification', err);
        }
    }

    async acceptRequest(connectionId: string, currentUserId: string) {
        const session = await mongoose.startSession();
        session.startTransaction();

        try {
            const connection = await Connection.findById(connectionId).session(session);

            if (!connection) {
                throw new ConnectionError('Connection request not found.', 404);
            }

            if (connection.recipientId.toString() !== currentUserId) {
                throw new ConnectionError('You are not authorized to accept this request.', 403);
            }

            // Idempotent: already accepted → return the existing connection and its
            // conversation without re-transitioning or re-notifying, so a stale
            // client that retries accept just succeeds.
            if (connection.status === 'accepted') {
                const existing = await Conversation.findOne({
                    participants: { $all: [connection.requesterId, connection.recipientId] },
                }).session(session);
                await session.commitTransaction();
                await this.stampRequestNotification(connection.recipientId, connectionId, 'accepted');
                return { connection, conversation: existing };
            }

            // Anything else non-pending (rejected / blocked) can't be accepted.
            if (connection.status !== 'pending') {
                throw new ConnectionError(`Connection request is already ${connection.status}.`, 409);
            }

            connection.status = 'accepted';
            await connection.save({ session });

            // Create a conversation atomically
            // Check if conversation already exists to prevent duplicates
            let conversation = await Conversation.findOne({
                participants: { $all: [connection.requesterId, connection.recipientId] },
            }).session(session);

            if (!conversation) {
                const newConversation = await Conversation.create(
                    [
                        {
                            participants: [connection.requesterId, connection.recipientId],
                        },
                    ],
                    { session }
                );
                conversation = newConversation[0];
            }

            await session.commitTransaction();

            // Emit event for notification system (fire-and-forget)
            // Notify the original requester that their request was accepted
            notificationEvents.emitConnectionAccepted({
                recipientId: connection.requesterId.toString(),
                actorId: connection.recipientId.toString(),
                connectionId: connection._id.toString(),
                conversationId: conversation._id.toString(),
            });

            // Resolve the recipient's original request row so its CTAs clear.
            await this.stampRequestNotification(connection.recipientId, connectionId, 'accepted');

            return { connection, conversation };
        } catch (error) {
            await session.abortTransaction();
            throw error;
        } finally {
            session.endSession();
        }
    }

    async rejectRequest(connectionId: string, currentUserId: string) {
        const connection = await Connection.findById(connectionId);

        if (!connection) {
            throw new ConnectionError('Connection request not found.', 404);
        }

        if (connection.recipientId.toString() !== currentUserId) {
            throw new ConnectionError('You are not authorized to reject this request.', 403);
        }

        // Idempotent: already rejected → return as-is so a stale client retry succeeds.
        if (connection.status === 'rejected') {
            await this.stampRequestNotification(connection.recipientId, connectionId, 'rejected');
            return connection;
        }

        // A request that's moved on (accepted / blocked) can't be rejected.
        if (connection.status !== 'pending') {
            throw new ConnectionError(`Connection request is already ${connection.status}.`, 409);
        }

        connection.status = 'rejected';
        await connection.save();

        // Resolve the recipient's original request row so its CTAs clear.
        await this.stampRequestNotification(connection.recipientId, connectionId, 'rejected');

        return connection;
    }

    /**
     * The requester cancels their own still-pending outgoing request. Deletes the
     * row entirely (so the pair is immediately re-sendable — no lingering doc to
     * trip the {requesterId, recipientId} unique index) and clears the recipient's
     * pending request notification. Only the requester may withdraw, and only while
     * the request hasn't been accepted/blocked.
     */
    async withdrawRequest(connectionId: string, currentUserId: string) {
        const connection = await Connection.findById(connectionId);

        if (!connection) {
            throw new ConnectionError('Connection request not found.', 404);
        }

        if (connection.requesterId.toString() !== currentUserId) {
            throw new ConnectionError('You are not authorized to withdraw this request.', 403);
        }

        // Already connected → nothing to withdraw (remove the connection instead).
        if (connection.status === 'accepted') {
            throw new ConnectionError('You are already connected.', 409);
        }
        if (connection.status === 'blocked') {
            throw new ConnectionError('This request can no longer be withdrawn.', 409);
        }

        // pending (normal) or rejected (defensive) → remove the row so a fresh
        // request can be sent later with no leftover state.
        await deleteUnlessBlocked(connectionId);

        // Best-effort: drop the recipient's pending "connection request" notification
        // so it doesn't linger as an actionable card for a request that's gone.
        try {
            await Notification.deleteMany({
                subtype: ConnectionSubtype.REQUEST,
                'data.params.connectionId': connectionId,
            });
        } catch (err) {
            console.warn('[ConnectionsService] failed to clear request notification on withdraw', err);
        }

        return connection;
    }

    /**
     * Blocks someone, connected or not. The block is kept on the pair's own record, because
     * that is where sendMessage and sendRequest look for it.
     */
    async blockByUserId(currentUserId: string, userId: string) {
        if (currentUserId === userId) {
            throw new ConnectionError("You can't block yourself.", 400);
        }
        if (!(await User.exists({ _id: userId }))) {
            throw new ConnectionError('User not found.', 404);
        }

        // A block always points the same way, whoever makes it. If both block at the same moment,
        // the unique index then refuses a second record and the later block joins the first.
        const [requesterId, recipientId] = [currentUserId, userId].sort();

        await retryOnConflict(async () => {
            const records = await Connection.find(between(currentUserId, userId));
            const record = records.find((r) => r.requesterId.toString() === requesterId) ?? records[0] ?? new Connection();

            record.set({
                requesterId,
                recipientId,
                status: 'blocked',
                blockedBy: [...new Set([...records.flatMap(blockersOf), currentUserId])],
                wasConnected: records.some((r) => r.wasConnected || r.status === 'accepted'),
            });
            await record.save();
        });

        // A pair keeps one record. One that points the other way is a leftover, or a request
        // saved just now.
        await Connection.deleteMany({ requesterId: recipientId, recipientId: requesterId });

        // Best-effort: a request between them can't be answered any more.
        try {
            await Notification.deleteMany({
                subtype: ConnectionSubtype.REQUEST,
                $or: [
                    { userId: currentUserId, actorId: userId },
                    { userId, actorId: currentUserId },
                ],
            });
        } catch (err) {
            console.warn('[ConnectionsService] failed to clear request notifications on block', err);
        }
    }

    /** Lifts the caller's own block. If the other person blocked too, theirs stays. */
    async unblockByUserId(currentUserId: string, userId: string) {
        await retryOnConflict(async () => {
            const record = await findBlock(currentUserId, userId);
            const blockers = blockersOf(record);

            // Same answer whether the other person blocked or nobody did, so it gives nothing away.
            if (!record || !blockers.includes(currentUserId)) {
                throw new ConnectionError("You haven't blocked this person.", 404);
            }

            const others = blockers.filter((id) => id !== currentUserId);
            if (others.length) {
                record.set({ blockedBy: others });
            } else {
                // 'rejected' rather than deleted: either can send a request again, and a block the
                // other person is making right now can't be deleted along with the record.
                record.set({
                    status: record.wasConnected ? 'accepted' : 'rejected',
                    blockedBy: undefined,
                    wasConnected: undefined,
                });
            }
            await record.save();
        });
    }

    /** Whether the caller blocked this person. Never says that the other person blocked them. */
    async hasBlocked(currentUserId: string, userId: string) {
        return blockersOf(await findBlock(currentUserId, userId)).includes(currentUserId);
    }

    /** Blocks by connection id. Kept for app versions that were installed before blockByUserId. */
    async blockUser(connectionId: string, currentUserId: string) {
        const connection = await Connection.findById(connectionId);

        if (!connection) {
            throw new ConnectionError('Connection not found.', 404);
        }

        const isParticipant =
            connection.recipientId.toString() === currentUserId ||
            connection.requesterId.toString() === currentUserId;

        if (!isParticipant) {
            throw new ConnectionError('You are not authorized to block this connection.', 403);
        }

        const ids = [connection.requesterId.toString(), connection.recipientId.toString()];
        await this.blockByUserId(currentUserId, ids.find((id) => id !== currentUserId)!);
    }

    async removeConnection(connectionId: string, currentUserId: string) {
        const connection = await Connection.findById(connectionId);

        // A block isn't a connection. Deleting it here would let the blocked person out.
        if (!connection || connection.status === 'blocked') {
            throw new ConnectionError('Connection not found.', 404);
        }

        const isParticipant =
            connection.recipientId.toString() === currentUserId ||
            connection.requesterId.toString() === currentUserId;

        if (!isParticipant) {
            throw new ConnectionError('You are not authorized to remove this connection.', 403);
        }

        await deleteUnlessBlocked(connectionId);

        return connection;
    }

    async listAcceptedConnections(userId: string) {
        const connections = await Connection.find({
            status: 'accepted',
            $or: [{ requesterId: userId }, { recipientId: userId }],
        })
            .populate('requesterId', 'displayName profileImageUrl role')
            .populate('recipientId', 'displayName profileImageUrl role');
        return connections;
    }

    /** Count of a user's ACCEPTED connections (works for any userId, not just the caller). */
    async getAcceptedCount(userId: string): Promise<number> {
        return Connection.countDocuments({
            status: 'accepted',
            $or: [{ requesterId: userId }, { recipientId: userId }],
        });
    }

    /**
     * Mutual connections between the caller (meId) and another user: the people
     * they are both accepted-connected to. Returns the full count + a small
     * sample of those users (for avatars). Replaces the old search-service path.
     */
    async getMutualConnections(meId: string, userId: string, limit = 10): Promise<{ count: number; users: any[] }> {
        if (!meId || !userId || meId === userId) return { count: 0, users: [] };

        const partnersOf = async (selfId: string): Promise<Set<string>> => {
            const conns = await Connection.find({
                status: 'accepted',
                $or: [{ requesterId: selfId }, { recipientId: selfId }],
            }).select('requesterId recipientId').lean();
            const set = new Set<string>();
            for (const c of conns as any[]) {
                const r = String(c.requesterId);
                const p = String(c.recipientId);
                set.add(r === selfId ? p : r);
            }
            return set;
        };

        const mine = await partnersOf(meId);
        const theirs = await partnersOf(userId);
        const mutualIds = [...theirs].filter((id) => mine.has(id) && id !== meId && id !== userId);
        if (mutualIds.length === 0) return { count: 0, users: [] };

        const users = await User.find({ _id: { $in: mutualIds.slice(0, limit) } })
            .select('displayName profileImageUrl role')
            .lean();
        return { count: mutualIds.length, users };
    }

    async listPendingRequests(userId: string) {
        const requests = await Connection.find({
            recipientId: userId,
            status: 'pending',
        })
            .populate('requesterId', 'displayName profileImageUrl role')
            .populate('recipientId', 'displayName profileImageUrl role');

        return requests;
    }

    async listSentRequests(userId: string) {
        const requests = await Connection.find({
            requesterId: userId,
            status: 'pending',
        }).populate('recipientId', 'displayName profileImageUrl role');

        return requests;
    }
}

export default new ConnectionsService();
