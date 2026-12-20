// src/controllers/__tests__/gigDiscussionController.notifications.test.ts
//
// Who gets the persistent bell when a gig comment is posted, and — the point of
// the feature's safety rule — who does NOT. Follows the house pattern of the
// sibling gigDiscussionController.test.ts (mock the models + socket emitter,
// call the controller with a fake req/res) and additionally mocks the
// cross-service notification emitter so we can assert exactly one call, with the
// right recipient, or no call at all for self-comments.

const mockGigFindById = jest.fn();
const mockCommentFindOne = jest.fn();
const mockCommentCreate = jest.fn();
const mockUserFindById = jest.fn();
const mockEmit = jest.fn();
const mockTo = jest.fn(() => ({ emit: mockEmit }));
const mockEmitComment = jest.fn();

// Module-load stubs so importing the controller never opens Redis / a socket.
jest.mock('ioredis', () => ({
    __esModule: true,
    default: jest.fn().mockImplementation(() => ({ on: jest.fn(), quit: jest.fn() })),
}));
jest.mock('@socket.io/redis-emitter', () => ({
    __esModule: true,
    Emitter: jest.fn().mockImplementation(() => ({ to: mockTo })),
}));
jest.mock('../../models/Gig', () => ({
    __esModule: true,
    default: { findById: (...a: any[]) => mockGigFindById(...a) },
}));
jest.mock('../../models/GigComment', () => ({
    __esModule: true,
    default: {
        findOne: (...a: any[]) => mockCommentFindOne(...a),
        create: (...a: any[]) => mockCommentCreate(...a),
    },
}));
jest.mock('../../models/User', () => ({
    __esModule: true,
    default: { findById: (...a: any[]) => mockUserFindById(...a) },
}));
// The feature under test: the cross-service bell emitter.
jest.mock('../../notifications/event.emitter', () => ({
    __esModule: true,
    notificationEvents: { emitGigCommentPosted: (...a: any[]) => mockEmitComment(...a) },
}));

import { addGigComment } from '../gigDiscussionController';

const GIG = 'c3c3c3c3c3c3c3c3c3c3c3c3';
const ROOT = 'a1a1a1a1a1a1a1a1a1a1a1a1';
const REPLY = 'f5f5f5f5f5f5f5f5f5f5f5f5';
const OWNER = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const ASKER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const REPLIER = 'cccccccccccccccccccccccc';
const MIDDLE = 'dddddddddddddddddddddddd';

const mkRes = () => {
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};
const mkReq = (body: any, userId = ASKER) =>
    ({ body, params: { gigId: GIG }, user: { id: userId } } as any);

beforeEach(() => {
    jest.clearAllMocks();
    mockGigFindById.mockResolvedValue({ status: 'published', organizerId: OWNER, title: 'Lead dancer — Diwali gala' });
    mockUserFindById.mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ displayName: 'Rohan S.' }) }) });
    mockCommentCreate.mockImplementation((doc: any) => Promise.resolve({ _id: 'new-id', ...doc }));
});

describe('addGigComment — persistent bell recipients', () => {
    it('top-level comment by a non-owner → notifies the gig OWNER (new question)', async () => {
        const res = mkRes();
        await addGigComment(mkReq({ text: 'Is this still open?' }, ASKER), res);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(mockEmitComment).toHaveBeenCalledTimes(1);
        expect(mockEmitComment).toHaveBeenCalledWith(
            expect.objectContaining({
                gigId: GIG,
                commentId: 'new-id',
                recipientId: OWNER,
                actorId: ASKER,
                gigTitle: 'Lead dancer — Diwali gala',
                isReply: false,
            }),
        );
    });

    it("owner's OWN top-level comment → notifies no one (self-skip)", async () => {
        const res = mkRes();
        await addGigComment(mkReq({ text: 'Thanks everyone' }, OWNER), res);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(mockEmitComment).not.toHaveBeenCalled();
    });

    it('reply to someone else’s comment → notifies the replied-to author (not the owner)', async () => {
        mockCommentFindOne.mockResolvedValue({ _id: ROOT, parentId: null, authorId: ASKER });
        const res = mkRes();
        await addGigComment(mkReq({ text: 'Mixed media is fine', parentId: ROOT }, REPLIER), res);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(mockEmitComment).toHaveBeenCalledTimes(1);
        expect(mockEmitComment).toHaveBeenCalledWith(
            expect.objectContaining({ recipientId: ASKER, actorId: REPLIER, isReply: true }),
        );
    });

    it('reply to your OWN comment → notifies no one (self-skip)', async () => {
        mockCommentFindOne.mockResolvedValue({ _id: ROOT, parentId: null, authorId: ASKER });
        const res = mkRes();
        await addGigComment(mkReq({ text: 'Following up on my own question', parentId: ROOT }, ASKER), res);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(mockEmitComment).not.toHaveBeenCalled();
    });

    it('reply to a reply → recipient locks to the replied-to author, storage stays on the root', async () => {
        // Parent is itself a reply (parentId=ROOT, authored by MIDDLE). The bell must
        // go to MIDDLE (whose comment was replied to), while the new reply is stored
        // under ROOT (one-level threading).
        mockCommentFindOne.mockResolvedValue({ _id: REPLY, parentId: ROOT, authorId: MIDDLE });
        const res = mkRes();
        await addGigComment(mkReq({ text: 'nested', parentId: REPLY }, REPLIER), res);

        expect(mockCommentCreate).toHaveBeenCalledWith(expect.objectContaining({ parentId: ROOT }));
        expect(mockEmitComment).toHaveBeenCalledTimes(1);
        expect(mockEmitComment).toHaveBeenCalledWith(
            expect.objectContaining({ recipientId: MIDDLE, actorId: REPLIER, isReply: true }),
        );
    });
});
