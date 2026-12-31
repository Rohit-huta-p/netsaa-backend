// src/tests/messagesSeen.test.ts
//
// The "mark as seen" route. The bug on main: the route named its param `:messageId`
// while the controller reads `req.params.conversationId`, so markSeen ran with an
// undefined id and matched nothing — and the route skipped `ensureConversationAccess`,
// so a non-participant was never refused.
import request from 'supertest';

const mockMsgUpdateMany = jest.fn();
const mockConvFindById = jest.fn();

jest.mock('../connections/messages.model', () => ({
    __esModule: true,
    default: {
        updateMany: (...a: any[]) => mockMsgUpdateMany(...a),
        // present so the module loads; unused by this route
        create: jest.fn(),
        find: jest.fn(),
        findOne: jest.fn(),
    },
}));
jest.mock('../connections/conversations.model', () => ({
    __esModule: true,
    default: {
        findById: (...a: any[]) => mockConvFindById(...a),
        findOne: jest.fn(),
        create: jest.fn(),
    },
}));
jest.mock('../middleware/auth', () => ({
    protect: (req: any, _res: any, next: any) => { req.user = { _id: 'u1', id: 'u1' }; next(); },
}));
jest.mock('../config/db', () => jest.fn());
process.env.JWT_SECRET = 'test-secret';
process.env.ENABLE_SOCKET_REDIS = 'false';
jest.mock('../email/email.queue', () => ({ __esModule: true, emailQueue: { add: jest.fn() } }));

import app from '../app';

describe('PATCH /api/messages/:conversationId/seen', () => {
    beforeEach(() => { mockMsgUpdateMany.mockReset(); mockConvFindById.mockReset(); });

    it('marks messages seen for a participant, using the conversationId from the URL', async () => {
        mockConvFindById.mockResolvedValue({ participants: ['u1', 'u2'] });
        mockMsgUpdateMany.mockResolvedValue({ modifiedCount: 2 });

        const res = await request(app).patch('/api/messages/CONV123/seen');

        expect(res.status).toBe(200);
        expect(mockMsgUpdateMany).toHaveBeenCalledTimes(1);
        // The filter must target the real conversation id — this is the core of the bug.
        expect(mockMsgUpdateMany).toHaveBeenCalledWith(
            expect.objectContaining({ conversationId: 'CONV123' }),
            expect.objectContaining({ $addToSet: { seenBy: 'u1' } }),
        );
    });

    it('refuses someone who is not a participant (403) and writes nothing', async () => {
        mockConvFindById.mockResolvedValue({ participants: ['u2', 'u3'] });

        const res = await request(app).patch('/api/messages/CONV123/seen');

        expect(res.status).toBe(403);
        expect(mockMsgUpdateMany).not.toHaveBeenCalled();
    });

    it('404 when the conversation does not exist', async () => {
        mockConvFindById.mockResolvedValue(null);

        const res = await request(app).patch('/api/messages/NOPE/seen');

        expect(res.status).toBe(404);
        expect(mockMsgUpdateMany).not.toHaveBeenCalled();
    });
});
