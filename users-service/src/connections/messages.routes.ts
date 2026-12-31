import express from 'express';
import { protect } from '../middleware/auth';
import { ensureConversationAccess } from '../middleware/connectionPermission';
import MessagesController from './messages.controller';

const router = express.Router();

router.post(
    '/:conversationId',
    protect,
    ensureConversationAccess,
    MessagesController.sendMessage
);

router.get(
    '/:conversationId',
    protect,
    ensureConversationAccess,
    MessagesController.getMessages
);

router.patch(
    // Param is `:conversationId` (the controller + markMessagesSeen read `conversationId`).
    // It was `:messageId`, so `req.params.conversationId` was undefined and nothing was ever
    // marked read. `ensureConversationAccess` refuses non-participants, same as the routes above.
    '/:conversationId/seen',
    protect,
    ensureConversationAccess,
    MessagesController.markSeen
);

export default router;
