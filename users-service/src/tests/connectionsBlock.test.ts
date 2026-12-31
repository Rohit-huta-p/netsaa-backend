// src/tests/connectionsBlock.test.ts
//
// Blocking someone by their user id, connected or not. Calls go through the real routes,
// service and schema. Only the collection is replaced, by the `rows` list below, so each
// test can look at what is stored for the two people afterwards.

import express from 'express';
import type { Server } from 'http';
import mongoose from 'mongoose';
import request from 'supertest';

jest.mock('../middleware/auth', () => ({
    protect: (req: any, _res: any, next: any) => {
        req.user = { _id: req.headers['x-user'] };
        next();
    },
}));

const mockDeleteNotifications = jest.fn();
jest.mock('../notifications', () => ({
    notificationEvents: { emitConnectionRequested: jest.fn(), emitMessageSent: jest.fn() },
    Notification: { deleteMany: (...a: any[]) => mockDeleteNotifications(...a) },
    ConnectionSubtype: { REQUEST: 'connection.request' },
}));

import connectionsRoutes from '../connections/connections.routes';
import Connection from '../connections/connections.model';
import Conversation from '../connections/conversations.model';
import Message from '../connections/messages.model';
import messagesService from '../connections/messages.service';
import User from '../models/User';

const ARTIST = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const LEAD = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const STRANGER = 'cccccccccccccccccccccccc';
const NOBODY = 'dddddddddddddddddddddddd';

// ── The connections collection ──
let rows: any[] = [];
/** Runs once, just before the next record is saved or deleted: what the other person did at the same moment. */
let meanwhile: (() => void) | null = null;
const letThemAct = () => {
    const act = meanwhile;
    meanwhile = null;
    act?.();
};

const matches = (row: any, query: any): boolean =>
    Object.entries<any>(query).every(([key, want]) => {
        if (key === '$or') return want.some((q: any) => matches(row, q));
        if (want?.$ne !== undefined) return String(row[key]) !== String(want.$ne);
        return String(row[key]) === String(want);
    });
const read = (query: any): any[] => rows.filter((row) => matches(row, query)).map((row) => Connection.hydrate({ ...row }));
const drop = (query: any) => { rows = rows.filter((row) => !matches(row, query)); };

async function save(this: any) {
    letThemAct();
    await this.validate();
    const { _id, requesterId, recipientId } = this;
    if (rows.some((row) => matches(row, { requesterId, recipientId, _id: { $ne: _id } }))) {
        throw Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
    }
    const at = rows.findIndex((row) => String(row._id) === String(_id));
    if (at === -1) {
        rows.push({ ...this.toObject(), __v: 0 });
    } else {
        if (Connection.schema.get('optimisticConcurrency') && rows[at].__v !== this.__v) {
            throw Object.assign(new Error('No matching document found'), { name: 'VersionError' });
        }
        rows[at] = { ...this.toObject(), __v: rows[at].__v + 1 };
    }
    return this;
}

/** Puts a record in the collection, as if it had been there for a while. */
const given = (status: string, requesterId: string, recipientId: string, extra: any = {}) => {
    const row = { ...new Connection({ requesterId, recipientId, status, ...extra }).toObject(), __v: 0 } as any;
    rows.push(row);
    return String(row._id);
};
const stored = () => rows.map(({ status, blockedBy }) => ({ status, blockedBy: (blockedBy ?? []).map(String) }));

// ── What a signed-in person can do ──
const api = express().use(express.json()).use('/api/connections', connectionsRoutes);
// One server on 127.0.0.1 for the whole file. Given only the app, supertest opens a random port for
// every call, and now and then another program on the computer is already on it and answers instead.
let server: Server;
beforeAll((done) => { server = api.listen(0, '127.0.0.1', () => done()); });
afterAll((done) => { server.close(() => done()); });

const as = (user: string) => {
    const call = (method: 'get' | 'post' | 'patch' | 'delete', path: string) =>
        request(server)[method](`/api/connections${path}`).set('x-user', user);
    return {
        block: (other: string) => call('post', `/block/${other}`),
        unblock: (other: string) => call('delete', `/block/${other}`),
        hasBlocked: (other: string) => call('get', `/block/${other}`),
        connect: (other: string) => call('post', '/request').send({ recipientId: other }),
        blockConnection: (connectionId: string) => call('patch', `/${connectionId}/block`),
        accept: (connectionId: string) => call('patch', `/${connectionId}/accept`),
        reject: (connectionId: string) => call('patch', `/${connectionId}/reject`),
        withdraw: (connectionId: string) => call('patch', `/${connectionId}/withdraw`),
        remove: (connectionId: string) => call('delete', `/${connectionId}`),
        /** In the chat a gig's poster opened with someone who applied. */
        write: () => messagesService.sendMessage({ conversationId: 'gig-chat', senderId: user, text: 'hello' }),
    };
};

beforeEach(() => {
    rows = [];
    meanwhile = null;
    mockDeleteNotifications.mockReset();

    const stub = (target: any, method: string, impl: any) => jest.spyOn(target, method).mockImplementation(impl);
    stub(Connection, 'find', async (q: any) => read(q));
    stub(Connection, 'findOne', async (q: any) => read(q)[0] ?? null);
    stub(Connection, 'findById', (id: any) => {
        const found = Promise.resolve(read({ _id: id })[0] ?? null);
        return Object.assign(found, { session: () => found });
    });
    stub(Connection, 'exists', async (q: any) => read(q)[0] ?? null);
    stub(Connection, 'create', async (fields: any) => new Connection(fields).save());
    stub(Connection, 'deleteMany', async (q: any) => drop(q));
    stub(Connection, 'deleteOne', async (q: any) => { letThemAct(); drop(q); });
    stub(Connection.prototype, 'save', save);
    // Accepting runs in a transaction.
    stub(mongoose, 'startSession', async () => ({ startTransaction: jest.fn(), commitTransaction: jest.fn(), abortTransaction: jest.fn(), endSession: jest.fn() }));

    stub(User, 'exists', async ({ _id }: any) => ([ARTIST, LEAD, STRANGER].includes(String(_id)) ? { _id } : null));
    stub(User, 'findById', () => ({ select: async () => ({ settings: { messaging: { allowMessagesFrom: 'connections' } } }) }));
    stub(Conversation, 'findById', async () => ({ participants: [ARTIST, LEAD], gigId: 'gig-1' }));
    stub(Conversation, 'findByIdAndUpdate', async () => ({}));
    stub(Message, 'create', async (message: any) => ({ _id: 'message-1', createdAt: new Date(), ...message }));
});

afterEach(() => jest.restoreAllMocks());

describe('blocking', () => {
    it('blocks someone there is no record with', async () => {
        const res = await as(ARTIST).block(LEAD);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, data: { blocked: true } });
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [ARTIST] }]);
    });

    it.each([
        ['a request they sent', 'pending', LEAD, ARTIST],
        ['a request I sent', 'pending', ARTIST, LEAD],
        ['a request that was declined', 'rejected', LEAD, ARTIST],
        ['a connection', 'accepted', LEAD, ARTIST],
    ])('turns %s into the block instead of adding a record', async (_what, status, from, to) => {
        const id = given(status, from, to);

        expect((await as(ARTIST).block(LEAD)).status).toBe(200);
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [ARTIST] }]);
        expect(String(rows[0]._id)).toBe(id);
    });

    it('takes the connection request out of both notification lists', async () => {
        given('pending', LEAD, ARTIST);

        await as(ARTIST).block(LEAD);

        expect(mockDeleteNotifications).toHaveBeenCalledWith({
            subtype: 'connection.request',
            $or: [{ userId: ARTIST, actorId: LEAD }, { userId: LEAD, actorId: ARTIST }],
        });
    });

    it('still blocks if the notifications could not be cleared', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        mockDeleteNotifications.mockRejectedValue(new Error('database busy'));

        expect((await as(ARTIST).block(LEAD)).status).toBe(200);
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [ARTIST] }]);
    });

    it('changes nothing the second time', async () => {
        await as(ARTIST).block(LEAD);

        expect((await as(ARTIST).block(LEAD)).status).toBe(200);
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [ARTIST] }]);
    });

    it('joins the block of someone who blocked first, without giving it away', async () => {
        await as(LEAD).block(ARTIST);

        const res = await as(ARTIST).block(LEAD);

        expect(res.body).toEqual({ success: true, data: { blocked: true } });
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [LEAD, ARTIST] }]);
    });

    it.each([
        ['with no record yet', () => undefined],
        ['with a request waiting', () => { given('pending', LEAD, ARTIST); }],
    ])('keeps both blocks on one record when they block each other at the same moment, %s', async (_when, before) => {
        before();
        // The lead's block is saved after the artist's was started and before it is saved.
        meanwhile = () => {
            if (!rows.length) given('blocked', ARTIST, LEAD, { blockedBy: [LEAD] });
            else rows[0] = { ...rows[0], status: 'blocked', blockedBy: [LEAD], __v: rows[0].__v + 1 };
        };

        expect((await as(ARTIST).block(LEAD)).status).toBe(200);
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [LEAD, ARTIST] }]);
    });

    // The unique index only refuses a second record that points the same way as the first.
    it.each([
        ['the artist, with no record yet', ARTIST, LEAD, () => undefined],
        ['the lead, with no record yet', LEAD, ARTIST, () => undefined],
        ['the artist, on the lead\'s request', ARTIST, LEAD, () => { given('pending', LEAD, ARTIST); }],
        ['the lead, on their own request', LEAD, ARTIST, () => { given('pending', LEAD, ARTIST); }],
    ])('is stored the same way round when made by %s', async (_who, me, other, before) => {
        before();

        await as(me).block(other);

        expect(rows.map((r) => [String(r.requesterId), String(r.recipientId)])).toEqual([[ARTIST, LEAD]]);
    });

    it('joins theirs when both block at once, each starting from a different record', async () => {
        given('pending', LEAD, ARTIST);
        meanwhile = () => { given('blocked', ARTIST, LEAD, { blockedBy: [LEAD] }); };

        expect((await as(ARTIST).block(LEAD)).status).toBe(200);
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [LEAD, ARTIST] }]);
    });

    it('keeps trying while the other person keeps changing the record', async () => {
        given('pending', LEAD, ARTIST);
        const theyChangeIt = (times: number) => () => {
            rows[0] = { ...rows[0], __v: rows[0].__v + 1 };
            if (times > 1) meanwhile = theyChangeIt(times - 1);
        };
        meanwhile = theyChangeIt(3);

        expect((await as(ARTIST).block(LEAD)).status).toBe(200);
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [ARTIST] }]);
    });

    it('leaves one record when the pair already had two', async () => {
        given('pending', LEAD, ARTIST);
        given('accepted', ARTIST, LEAD);
        given('accepted', STRANGER, LEAD);

        await as(ARTIST).block(LEAD);

        expect(stored()).toEqual([
            { status: 'blocked', blockedBy: [ARTIST] },
            { status: 'accepted', blockedBy: [] }, // the stranger's own connection
        ]);
    });

    it.each([
        ['yourself', ARTIST, 400, "You can't block yourself."],
        ['yourself, with the id in capitals', ARTIST.toUpperCase(), 400, 'Invalid user ID'],
        ['something that is not an id', 'nope', 400, 'Invalid user ID'],
        ['someone who does not exist', NOBODY, 404, 'User not found.'],
    ])("can't block %s", async (_who, other, status, message) => {
        const res = await as(ARTIST).block(other);

        expect(res.status).toBe(status);
        expect(res.body).toEqual({ success: false, message });
        expect(rows).toEqual([]);
    });
});

// A block takes over the pair's record, so whatever deletes that record must not delete the block.
describe('a block is kept when, at the same moment,', () => {
    const takesOver = () => { rows[0] = { ...rows[0], status: 'blocked', blockedBy: [ARTIST], __v: rows[0].__v + 1 }; };
    const blocked = [{ status: 'blocked', blockedBy: [ARTIST] }];

    it('they send a request, which is refused', async () => {
        // Sending saves the request and then looks for a block. This one lands in between.
        const create = (Connection.create as unknown as jest.Mock).getMockImplementation()!;
        (Connection.create as unknown as jest.Mock).mockImplementation(async (fields) => {
            const sent = await create(fields);
            takesOver();
            return sent;
        });

        expect((await as(LEAD).connect(ARTIST)).status).toBe(403);
        expect(stored()).toEqual(blocked);
    });

    it('they withdraw their request', async () => {
        const id = given('pending', LEAD, ARTIST);
        meanwhile = takesOver;

        await as(LEAD).withdraw(id);

        expect(stored()).toEqual(blocked);
    });

    it('they remove the connection', async () => {
        const id = given('accepted', LEAD, ARTIST);
        meanwhile = takesOver;

        await as(LEAD).remove(id);

        expect(stored()).toEqual(blocked);
    });
});

describe('unblocking', () => {
    it('is only for the person who blocked, and tells the other nothing', async () => {
        const noBlock = await as(LEAD).unblock(ARTIST);
        await as(ARTIST).block(LEAD);

        const res = await as(LEAD).unblock(ARTIST);

        expect(res.status).toBe(404);
        expect(res.body).toEqual(noBlock.body);
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [ARTIST] }]);
    });

    it('lets either of them send a request again, still on one record', async () => {
        await as(ARTIST).block(LEAD);

        const res = await as(ARTIST).unblock(LEAD);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, data: { blocked: false } });

        expect((await as(LEAD).connect(ARTIST)).status).toBe(201);
        expect(stored()).toEqual([{ status: 'pending', blockedBy: [] }]);
        expect(String(rows[0].requesterId)).toBe(LEAD);
    });

    it('puts a connection back', async () => {
        given('accepted', LEAD, ARTIST);
        await as(ARTIST).block(LEAD);

        expect((await as(ARTIST).unblock(LEAD)).status).toBe(200);

        expect(stored()).toEqual([{ status: 'accepted', blockedBy: [] }]);
        expect(rows[0].wasConnected).toBeUndefined();
    });

    it("leaves the other person's block in place when both blocked", async () => {
        given('accepted', LEAD, ARTIST);
        await as(ARTIST).block(LEAD);
        await as(LEAD).block(ARTIST);

        await as(ARTIST).unblock(LEAD);
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [LEAD] }]);
        expect((await as(ARTIST).unblock(LEAD)).status).toBe(404);

        await as(LEAD).unblock(ARTIST);
        expect(stored()).toEqual([{ status: 'accepted', blockedBy: [] }]);
    });

    it('takes both of them for a block from before we kept who made it', async () => {
        given('blocked', LEAD, ARTIST);

        // Blocking again must not make it theirs alone to lift.
        await as(LEAD).block(ARTIST);
        await as(LEAD).unblock(ARTIST);
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [ARTIST] }]);

        await as(ARTIST).unblock(LEAD);
        expect(stored()).toEqual([{ status: 'rejected', blockedBy: [] }]);
    });

    it("can't remove a block the other person makes at the same moment", async () => {
        await as(ARTIST).block(LEAD);
        meanwhile = () => { rows[0] = { ...rows[0], blockedBy: [ARTIST, LEAD], __v: rows[0].__v + 1 }; };

        expect((await as(ARTIST).unblock(LEAD)).status).toBe(200);
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [LEAD] }]);
    });
});

describe('while blocked', () => {
    it('neither can write in their gig chat, and both can again after unblocking', async () => {
        await expect(as(LEAD).write()).resolves.toBeDefined();
        await as(ARTIST).block(LEAD);

        await expect(as(LEAD).write()).rejects.toThrow('Cannot send message.');
        await expect(as(ARTIST).write()).rejects.toThrow('Cannot send message.');

        await as(ARTIST).unblock(LEAD);
        await expect(as(LEAD).write()).resolves.toBeDefined();
        await expect(as(ARTIST).write()).resolves.toBeDefined();
    });

    it.each([
        ['the blocked person', LEAD, ARTIST],
        ['the person who blocked', ARTIST, LEAD],
    ])("%s can't send a connection request, and isn't told who blocked", async (_who, from, to) => {
        await as(ARTIST).block(LEAD);

        const res = await as(from).connect(to);

        expect(res.status).toBe(403);
        expect(res.body.message).toBe('Unable to send request.');
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [ARTIST] }]);
    });

    it.each([
        ["the lead's first request", LEAD, ARTIST, () => undefined],
        ["the artist's first request", ARTIST, LEAD, () => undefined],
        ['a request after a declined one', LEAD, ARTIST, () => { given('rejected', LEAD, ARTIST); }],
    ])('%s is refused when it is sent at the same moment as the block', async (_what, from, to, before) => {
        before();
        meanwhile = () => {
            if (!rows.length) given('blocked', ARTIST, LEAD, { blockedBy: [to] });
            else rows[0] = { ...rows[0], status: 'blocked', blockedBy: [to], __v: rows[0].__v + 1 };
        };

        const res = await as(from).connect(to);

        expect(res.status).toBe(403);
        expect(res.body.message).toBe('Unable to send request.');
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [to] }]);
    });

    it('clears a request that was saved at the same moment as the block', async () => {
        meanwhile = () => { given('pending', LEAD, ARTIST); };

        await as(ARTIST).block(LEAD);

        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [ARTIST] }]);
    });

    // Who may accept, decline or withdraw depends on which side of the record they are on, and
    // a block has a fixed one. So each of them has to be the blocked person once.
    describe.each([
        ['the lead', LEAD, ARTIST],
        ['the artist', ARTIST, LEAD],
    ])('%s, when blocked,', (_who, blocked, blocker) => {
        it.each(['accept', 'reject', 'withdraw', 'remove'] as const)("can't get out of it with %s", async (action) => {
            const id = given('pending', LEAD, ARTIST);
            await as(blocker).block(blocked);

            expect((await as(blocked)[action](id)).status).toBeGreaterThanOrEqual(400);
            expect(stored()).toEqual([{ status: 'blocked', blockedBy: [blocker] }]);
        });
    });

    it('each person is only told about their own block', async () => {
        await as(ARTIST).block(LEAD);

        expect((await as(ARTIST).hasBlocked(LEAD)).body).toEqual({ success: true, data: { blocked: true } });
        expect((await as(LEAD).hasBlocked(ARTIST)).body).toEqual({ success: true, data: { blocked: false } });
        expect((await as(STRANGER).hasBlocked(ARTIST)).body).toEqual({ success: true, data: { blocked: false } });
        expect((await as(ARTIST).hasBlocked('nope')).status).toBe(400);
    });
});

// A record can't be saved if it changed after it was read, which protects a block. A second tap
// must not turn that into an error message.
describe('the same tap twice', () => {
    it('declines a request once, and both taps succeed', async () => {
        const id = given('pending', LEAD, ARTIST);
        meanwhile = () => { rows[0] = { ...rows[0], status: 'rejected', __v: rows[0].__v + 1 }; };

        expect((await as(ARTIST).reject(id)).status).toBe(200);
        expect(stored()).toEqual([{ status: 'rejected', blockedBy: [] }]);
    });

    it.each([
        ['a first request', () => undefined],
        ['a request after a declined one', () => { given('rejected', LEAD, ARTIST); }],
    ])('sends %s once, and says it already exists the second time', async (_what, before) => {
        before();
        meanwhile = () => {
            if (!rows.length) given('pending', LEAD, ARTIST);
            else rows[0] = { ...rows[0], status: 'pending', __v: rows[0].__v + 1 };
        };

        const res = await as(LEAD).connect(ARTIST);

        expect(res.status).toBe(409);
        expect(res.body.message).toBe('Connection request already exists or you are already connected.');
        expect(stored()).toEqual([{ status: 'pending', blockedBy: [] }]);
    });
});

// PATCH /:connectionId/block, which app versions already installed call.
describe('blocking through the connection', () => {
    it("keeps who blocked, so the other person can't undo it", async () => {
        const id = given('accepted', LEAD, ARTIST);

        const res = await as(ARTIST).blockConnection(id);
        await as(LEAD).blockConnection(id);
        await as(LEAD).unblock(ARTIST);

        expect(res.status).toBe(200);
        expect(stored()).toEqual([{ status: 'blocked', blockedBy: [ARTIST] }]);
    });

    it("doesn't show either of them who blocked", async () => {
        const id = given('accepted', LEAD, ARTIST);
        await as(ARTIST).blockConnection(id);

        const res = await as(LEAD).blockConnection(id);

        expect(JSON.stringify(res.body)).not.toContain(ARTIST);
    });

    it('is refused for someone else, and for a connection that is gone', async () => {
        const id = given('accepted', LEAD, ARTIST);

        expect((await as(STRANGER).blockConnection(id)).status).toBe(403);
        expect((await as(ARTIST).blockConnection(NOBODY)).status).toBe(404);
        expect(stored()).toEqual([{ status: 'accepted', blockedBy: [] }]);
    });
});
