import { Response } from 'express';
import { isObjectIdOrHexString } from 'mongoose';
import ConversationsService from './conversations.service';
import Conversation from './conversations.model';
import Message from './messages.model';
import { findAgreement } from './agreement';
import { findAppliedGig } from './appliedGig';
import { AuthRequest } from '../middleware/auth';

class ConversationsController {
    async listConversations(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const userId = req.user._id.toString();
            const conversations = await ConversationsService.listUserConversations(userId);

            return res.status(200).json({
                success: true,
                data: conversations,
            });
        } catch (error: any) {
            return res.status(400).json({
                success: false,
                message: error.message,
            });
        }
    }

    async createConversation(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const { recipientId, context, seedText } = req.body as {
                recipientId?: string;
                context?: { requirementId?: string; proposalId?: string; inviteId?: string };
                seedText?: string;
            };
            if (!recipientId || !isObjectIdOrHexString(recipientId)) {
                return res.status(400).json({ success: false, message: 'Recipient ID is required' });
            }

            const userId = req.user._id;

            // The lookup below asks for a chat with both people in it. If both are me, that
            // is any chat I'm in.
            if (userId.equals(recipientId)) {
                return res.status(400).json({ success: false, message: "You can't message yourself." });
            }

            // A chat about a booking or an invite needs one these two people agreed on.
            const isAboutAgreement = !!(context?.requirementId || context?.proposalId || context?.inviteId);
            const agreement = isAboutAgreement ? await findAgreement(userId.toString(), recipientId, context!) : null;
            if (isAboutAgreement && !agreement) {
                return res.status(403).json({
                    success: false,
                    message: 'You can chat about this once the proposal or invite is accepted.',
                });
            }

            let conversation = await Conversation.findOne({ participants: { $all: [userId, recipientId] } });
            let created = false;
            if (!conversation) {
                conversation = await Conversation.create({
                    participants: [userId, recipientId],
                    ...(agreement ? { context: agreement.context } : {}),
                });
                created = true;
                // System seed — only on a fresh, context-anchored (Choose-originated) thread.
                // The app picks the wording, but only from NETSA's own lines.
                if (agreement) {
                    const text = agreement.openingLines.find((line) => line === seedText) ?? agreement.openingLines[0];
                    await Message.create({
                        conversationId: conversation._id,
                        senderId: userId,
                        text,
                        system: true,
                    });
                    conversation.lastMessage = text;
                    conversation.lastMessageAt = new Date();
                    await conversation.save();
                }
            } else if (agreement && !conversation.context?.requirementId && !conversation.context?.inviteId) {
                // Backfill context if the pair already had a plain DM. An empty context reads
                // as {} here, so it's the ids that tell.
                conversation.context = agreement.context;
                await conversation.save();
            }

            // Someone hiring can write to an artist who applied, connected or not. One way
            // only: applying must not let an artist message any Creative Lead they like.
            if (!conversation.gigId) {
                const gigId = await findAppliedGig(userId.toString(), recipientId);
                if (gigId) {
                    conversation.gigId = gigId;
                    await conversation.save();
                }
            }

            const populated = await conversation.populate('participants', 'displayName profileImageUrl role');
            return res.status(created ? 201 : 200).json({ success: true, data: populated });
        } catch (error: any) {
            console.error('[Conversations] create error:', error);
            return res.status(500).json({
                success: false,
                message: error.message
            });
        }
    }

    async getConversationById(req: AuthRequest, res: Response) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Not authorized' });
            }

            const { id } = req.params;
            const conversation = await ConversationsService.getConversationById(id, req.user._id.toString());

            if (!conversation) {
                return res.status(404).json({ success: false, message: 'Conversation not found' });
            }

            return res.status(200).json({
                success: true,
                data: conversation
            });
        } catch (error: any) {
            return res.status(500).json({
                success: false,
                message: error.message
            });
        }
    }
}

export default new ConversationsController();
