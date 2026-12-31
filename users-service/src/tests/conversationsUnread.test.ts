// src/tests/conversationsUnread.test.ts
//
// GET /api/conversations must return `unreadCount` per thread for the signed-in user,
// computed in ONE aggregation (not one query per chat). The aggregation must cast the
// user id to an ObjectId: `$ne` in an aggregation pipeline does NOT auto-cast like a
// Mongoose query does, so a raw string would never equal the ObjectId stored in
// `senderId`/`seenBy`, and every message (including the user's own and already-seen
// ones) would be counted — the badge would never clear.
import request from 'supertest';
import mongoose from 'mongoose';

const mockConvFind = jest.fn();
const mockMsgAggregate = jest.fn();

jest.mock('../connections/conversations.model', () => ({
    __esModule: true,
    default: { find: (...a: any[]) => mockConvFind(...a), findOne: jest.fn(), create: jest.fn() },
}));
jest.mock('../connections/messages.model', () => ({
    __esModule: true,
    default: { aggregate: (...a: any[]) => mockMsgAggregate(...a), create: jest.fn() },
}));
jest.mock('../middleware/auth', () => ({
    // 24-hex so the service can cast it to a real ObjectId
    protect: (req: any, _res: any, next: any) => { req.user = { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', id: 'aaaaaaaaaaaaaaaaaaaaaaaa' }; next(); },
}));
jest.mock('../config/db', () => jest.fn());
process.env.JWT_SECRET = 'test-secret';
process.env.ENABLE_SOCKET_REDIS = 'false';
jest.mock('../email/email.queue', () => ({ __esModule: true, emailQueue: { add: jest.fn() } }));

import app from '../app';

describe('GET /api/conversations — unreadCount per thread', () => {
    beforeEach(() => { mockConvFind.mockReset(); mockMsgAggregate.mockReset(); });

    it('merges a per-thread unreadCount and defaults threads with no unread to 0', async () => {
        const c1 = new mongoose.Types.ObjectId();
        const c2 = new mongoose.Types.ObjectId();
        const docs = [
            { _id: c1, toJSON: () => ({ _id: c1.toString(), participants: [{ _id: 'u2' }], lastMessage: 'hi' }) },
            { _id: c2, toJSON: () => ({ _id: c2.toString(), participants: [{ _id: 'u3' }], lastMessage: 'yo' }) },
        ];
        const chain: any = { sort: jest.fn(() => chain), populate: jest.fn(() => Promise.resolve(docs)) };
        mockConvFind.mockReturnValue(chain);
        // only c1 has unread messages
        mockMsgAggregate.mockResolvedValue([{ _id: c1, count: 3 }]);

        const res = await request(app).get('/api/conversations');

        expect(res.status).toBe(200);
        const data = res.body.data as any[];
        expect(data.find((d) => d._id === c1.toString()).unreadCount).toBe(3);
        expect(data.find((d) => d._id === c2.toString()).unreadCount).toBe(0);
    });

    it('counts in a single aggregation that casts the user id to ObjectId', async () => {
        const c1 = new mongoose.Types.ObjectId();
        const docs = [{ _id: c1, toJSON: () => ({ _id: c1.toString(), participants: [] }) }];
        const chain: any = { sort: jest.fn(() => chain), populate: jest.fn(() => Promise.resolve(docs)) };
        mockConvFind.mockReturnValue(chain);
        mockMsgAggregate.mockResolvedValue([]);

        await request(app).get('/api/conversations');

        // one query, not one-per-chat
        expect(mockMsgAggregate).toHaveBeenCalledTimes(1);
        const pipeline = mockMsgAggregate.mock.calls[0][0];
        const match = pipeline[0].$match;
        expect(match.senderId.$ne).toBeInstanceOf(mongoose.Types.ObjectId);
        expect(match.seenBy.$ne).toBeInstanceOf(mongoose.Types.ObjectId);
    });
});
