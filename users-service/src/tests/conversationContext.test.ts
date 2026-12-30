// src/tests/conversationContext.test.ts
import request from 'supertest';
import { Types } from 'mongoose';

const mockMe = new Types.ObjectId('1'.repeat(24));
const me = String(mockMe);
const them = '2'.repeat(24);
const mockConvFindOne = jest.fn();
const mockConvCreate = jest.fn();
const mockMsgCreate = jest.fn();
const mockFindAppliedGig = jest.fn();
const mockFindAgreement = jest.fn();

jest.mock('../connections/agreement', () => ({ findAgreement: (...a: any[]) => mockFindAgreement(...a) }));
jest.mock('../connections/appliedGig', () => ({ findAppliedGig: (...a: any[]) => mockFindAppliedGig(...a) }));
jest.mock('../connections/conversations.model', () => ({
    __esModule: true,
    default: {
        findOne: (...a: any[]) => mockConvFindOne(...a),
        create: (...a: any[]) => mockConvCreate(...a),
    },
}));
jest.mock('../connections/messages.model', () => ({
    __esModule: true,
    default: { create: (...a: any[]) => mockMsgCreate(...a) },
}));
jest.mock('../middleware/auth', () => ({
    protect: (req: any, _res: any, next: any) => { req.user = { _id: mockMe }; next(); },
}));
jest.mock('../config/db', () => jest.fn());
process.env.JWT_SECRET = 'test-secret';
process.env.ENABLE_SOCKET_REDIS = 'false';
jest.mock('../email/email.queue', () => ({ __esModule: true, emailQueue: { add: jest.fn() } }));

import app from '../app';

const agreement = {
    context: { requirementId: 'r1', proposalId: 'p1', label: 'Sangeet choreographer' },
    openingLines: ["You chose Priya's proposal · arrange the details", 'You booked Priya · arrange the details'],
};

describe('POST /api/conversations about a booking or invite', () => {
    // Real documents: on those an empty `context` reads as {}, not as undefined.
    const Conversation = jest.requireActual('../connections/conversations.model').default;
    const ids = { requirementId: 'a'.repeat(24), proposalId: 'b'.repeat(24) };
    const chat = (fields = {}): any => {
        const doc = Conversation.hydrate({ _id: 'c'.repeat(24), ...fields });
        doc.save = jest.fn().mockResolvedValue(undefined);
        doc.populate = jest.fn().mockResolvedValue(doc);
        return doc;
    };
    const open = (body = {}) => request(app).post('/api/conversations').send({ recipientId: them, context: { requirementId: 'r1', proposalId: 'p1' }, ...body });

    beforeEach(() => [mockConvFindOne, mockConvCreate, mockMsgCreate, mockFindAppliedGig, mockFindAgreement].forEach((m) => m.mockReset()));

    it('opens a chat that carries the agreement on record, whatever else the request says', async () => {
        mockConvFindOne.mockResolvedValue(null);
        mockConvCreate.mockResolvedValue(chat());
        mockFindAgreement.mockResolvedValue(agreement);

        const res = await open({ context: { requirementId: 'r9', proposalId: 'p1', label: 'Anything' }, seedText: 'Anything' });
        expect(res.status).toBe(201);
        expect(mockFindAgreement).toHaveBeenCalledWith(me, them, expect.objectContaining({ proposalId: 'p1' }));
        expect(mockConvCreate).toHaveBeenCalledWith({ participants: [mockMe, them], context: agreement.context });
        expect(mockMsgCreate).toHaveBeenCalledWith(expect.objectContaining({ system: true, text: agreement.openingLines[0] }));
    });

    it('uses the opening line the app asks for when it is one of ours', async () => {
        const created = chat();
        mockConvFindOne.mockResolvedValue(null);
        mockConvCreate.mockResolvedValue(created);
        mockFindAgreement.mockResolvedValue(agreement);

        await open({ seedText: agreement.openingLines[1] });
        expect(mockMsgCreate).toHaveBeenCalledWith(expect.objectContaining({ text: agreement.openingLines[1] }));
        expect(created.lastMessage).toBe(agreement.openingLines[1]);
    });

    it.each([{ proposalId: 'p1' }, { requirementId: 'r1' }, { inviteId: 'i1' }])('opens nothing without an agreement (%j)', async (context) => {
        mockFindAgreement.mockResolvedValue(null);

        const res = await open({ context, seedText: 'Hello' });
        expect(res.status).toBe(403);
        expect(res.body.message).toEqual(expect.any(String));
        [mockConvFindOne, mockConvCreate, mockMsgCreate].forEach((m) => expect(m).not.toHaveBeenCalled());
    });

    it('adds the agreement to a plain chat the two already had', async () => {
        const existing = chat();
        mockConvFindOne.mockResolvedValue(existing);
        mockFindAgreement.mockResolvedValue({ ...agreement, context: ids });

        expect((await open()).status).toBe(200);
        expect(String(existing.context.requirementId)).toBe(ids.requirementId);
        expect(existing.save).toHaveBeenCalled();
        expect(mockMsgCreate).not.toHaveBeenCalled();
    });

    it('leaves the first agreement in place on a chat that already has one', async () => {
        const existing = chat({ context: { inviteId: 'd'.repeat(24) } });
        mockConvFindOne.mockResolvedValue(existing);
        mockFindAgreement.mockResolvedValue({ ...agreement, context: ids });

        expect((await open()).status).toBe(200);
        expect(existing.context.requirementId).toBeUndefined();
    });

    it('still opens a plain chat when the request names no booking or invite', async () => {
        mockConvFindOne.mockResolvedValue(null);
        mockConvCreate.mockResolvedValue(chat());

        expect((await open({ context: { label: 'Hello' }, seedText: 'Hello' })).status).toBe(201);
        expect(mockConvCreate).toHaveBeenCalledWith({ participants: [mockMe, them] });
        expect(mockFindAgreement).not.toHaveBeenCalled();
        expect(mockMsgCreate).not.toHaveBeenCalled();
    });
});

// The poster of a gig may write to its applicants. The server works that out itself and
// records it on the chat; the request can't claim it.
describe('POST /api/conversations between a gig poster and an applicant', () => {
    const chat = (fields = {}): any => {
        const doc: any = { _id: 'conv3', save: jest.fn().mockResolvedValue(undefined), ...fields };
        doc.populate = jest.fn().mockResolvedValue(doc);
        return doc;
    };
    const open = (body = {}) => request(app).post('/api/conversations').send({ recipientId: them, ...body });

    beforeEach(() => [mockConvFindOne, mockConvCreate, mockMsgCreate, mockFindAppliedGig].forEach((m) => m.mockReset()));

    it('records the gig on a new chat, with the caller as the poster', async () => {
        const created = chat();
        mockConvFindOne.mockResolvedValue(null);
        mockConvCreate.mockResolvedValue(created);
        mockFindAppliedGig.mockResolvedValue('gig1');

        expect((await open()).status).toBe(201);
        expect(mockFindAppliedGig).toHaveBeenCalledWith(me, them);
        expect(created.gigId).toBe('gig1');
        expect(created.save).toHaveBeenCalled();
    });

    it('records it on a chat the two already had', async () => {
        const existing = chat();
        mockConvFindOne.mockResolvedValue(existing);
        mockFindAppliedGig.mockResolvedValue('gig1');

        expect((await open()).status).toBe(200);
        expect(existing.gigId).toBe('gig1');
        expect(existing.save).toHaveBeenCalled();
    });

    it('records nothing when the caller posted no gig they applied to, whatever the request says', async () => {
        const created = chat();
        mockConvFindOne.mockResolvedValue(null);
        mockConvCreate.mockResolvedValue(created);
        mockFindAppliedGig.mockResolvedValue(null);

        await open({ gigId: 'gig1' });
        expect(created.gigId).toBeUndefined();
        expect(mockConvCreate).toHaveBeenCalledWith({ participants: [mockMe, them] });
    });
});

describe('POST /api/conversations, who it is with', () => {
    beforeEach(() => {
        [mockConvFindOne, mockConvCreate, mockFindAppliedGig].forEach((m) => m.mockReset());
        mockConvCreate.mockResolvedValue({ populate: jest.fn().mockResolvedValue({}), save: jest.fn() });
    });

    it.each([me, { _id: me, id: me }, [me], 'not-an-id', undefined])('needs the id of another person (%j)', async (recipientId) => {
        const res = await request(app).post('/api/conversations').send({ recipientId });

        expect(res.status).toBe(400);
        expect(mockConvFindOne).not.toHaveBeenCalled();
        expect(mockFindAppliedGig).not.toHaveBeenCalled();
    });

    it('recognises my own id however it is written', async () => {
        const mine = 'ab'.repeat(12);
        mockMe.id = Buffer.from(mine, 'hex');
        const res = await request(app).post('/api/conversations').send({ recipientId: mine.toUpperCase() });
        mockMe.id = Buffer.from(me, 'hex');

        expect(res.status).toBe(400);
        expect(mockConvFindOne).not.toHaveBeenCalled();
    });
});
