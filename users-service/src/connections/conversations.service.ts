import mongoose from 'mongoose';
import Conversation from './conversations.model';
import Message from './messages.model';

class ConversationsService {
    async listUserConversations(userId: string) {
        const conversations = await Conversation.find({
            participants: userId,
        })
            .sort({ lastMessageAt: -1 })
            .populate('participants', 'username firstName lastName displayName profilePicture profileImageUrl');

        // Unread-per-thread for this user, in ONE aggregation (not a query per chat).
        // A message is unread for me when I didn't send it and I'm not yet in its `seenBy`.
        // An aggregation `$match` does NOT auto-cast the way a Mongoose query does, so the
        // id must be a real ObjectId — a raw string would never equal the stored ObjectIds
        // in `senderId`/`seenBy`, and every message would be counted.
        const selfId = new mongoose.Types.ObjectId(userId);
        const ids = conversations.map((c) => c._id);
        const counts = await Message.aggregate([
            {
                $match: {
                    conversationId: { $in: ids },
                    senderId: { $ne: selfId },
                    seenBy: { $ne: selfId },
                },
            },
            { $group: { _id: '$conversationId', count: { $sum: 1 } } },
        ]);

        const unreadByConversation = new Map<string, number>(
            counts.map((c: { _id: mongoose.Types.ObjectId; count: number }) => [String(c._id), c.count]),
        );

        return conversations.map((c) => ({
            ...c.toJSON(),
            unreadCount: unreadByConversation.get(String(c._id)) ?? 0,
        }));
    }

    // Note: This method might be redundant if MessagesService updates conversation directly,
    // but keeping it valid against the schema just in case.
    async updateLastMessage(conversationId: string, message: any) {
        await Conversation.findByIdAndUpdate(conversationId, {
            lastMessageAt: message.createdAt,
            // Schema mismatch fix: 'lastMessageContent' does not exist in model.
            // Using 'lastMessage' string as defined in conversations.model.ts
            lastMessage: message.text || 'Attachment',
        });
    }

    async createConversation(userId: string, recipientId: string) {
        // Check if exists
        const existing = await Conversation.findOne({
            participants: { $all: [userId, recipientId] }
        }).populate('participants', 'username firstName lastName displayName profilePicture profileImageUrl');

        if (existing) return existing;

        const conversation = await Conversation.create({
            participants: [userId, recipientId],
            lastMessageAt: new Date()
        });

        return conversation.populate('participants', 'username firstName lastName displayName profilePicture profileImageUrl');
    }

    /** Null when there is no such chat, or when `userId` isn't in it. */
    async getConversationById(id: string, userId: string) {
        if (!mongoose.isValidObjectId(id)) return null;
        return Conversation.findOne({ _id: id, participants: userId })
            .populate('participants', 'username firstName lastName displayName profilePicture profileImageUrl');
    }
}

export default new ConversationsService();
