// POST /api/auth/register/email — a phone number that already belongs to another
// account must come back as a clear 409 PHONE_TAKEN. It used to surface only as
// the unique-index error inside the transaction, i.e. the generic
// "Registration failed. Please try again." 500 at the very last step of sign-up.
import request from 'supertest';
import mongoose from 'mongoose';

process.env.ENABLE_SOCKET_REDIS = 'false';
process.env.JWT_SECRET = 'test-secret';

jest.mock('../email/email.queue', () => ({
    __esModule: true,
    emailQueue: { add: jest.fn().mockResolvedValue(undefined) },
}));

import app from '../app';
import User from '../models/User';
import Artist from '../models/Artist';

const URL = '/api/auth/register/email';
const PHONE = '9876543210';

const body = (user: Record<string, unknown> = {}) => ({
    user: {
        displayName: 'Priya Sharma',
        email: 'priya@example.com',
        password: 'secret123',
        role: 'artist',
        ...user,
    },
});

// What User.create([...]) resolves with — just the fields the controller reads back.
const savedUser = {
    _id: '507f1f77bcf86cd799439011',
    email: 'priya@example.com',
    displayName: 'Priya Sharma',
    role: 'artist',
    cached: {},
    toObject() {
        return { _id: this._id, email: this.email, displayName: this.displayName, role: this.role };
    },
};

// A MongoServerError for a unique-index hit, shaped like the driver's.
const duplicateKey = (field: string) =>
    Object.assign(new Error(`E11000 duplicate key error collection: test.users index: ${field}_1`), {
        code: 11000,
        keyPattern: { [field]: 1 },
        keyValue: { [field]: 'x' },
    });

describe('POST /api/auth/register/email — phone number already registered', () => {
    let findOneSpy: jest.SpyInstance;
    let existsSpy: jest.SpyInstance;
    let createSpy: jest.SpyInstance;
    let startSessionSpy: jest.SpyInstance;
    let withTransaction: jest.Mock;
    let endSession: jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();

        endSession = jest.fn().mockResolvedValue(undefined);
        withTransaction = jest.fn(async (fn: () => Promise<void>) => {
            await fn();
        });
        startSessionSpy = jest
            .spyOn(mongoose, 'startSession')
            .mockResolvedValue({ withTransaction, endSession } as any);

        findOneSpy = jest.spyOn(User, 'findOne').mockResolvedValue(null as any); // email is free
        existsSpy = jest.spyOn(User, 'exists').mockResolvedValue(null as any); //   phone is free
        createSpy = jest.spyOn(User, 'create').mockResolvedValue([savedUser] as any);
        jest.spyOn(Artist, 'create').mockResolvedValue([{}] as any);
        jest.spyOn(Artist, 'findOne').mockResolvedValue(null as any);

        // The 500 path logs; keep the test output readable.
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterAll(() => {
        jest.restoreAllMocks();
    });

    it('409s with PHONE_TAKEN, before opening a transaction, when another account has the number', async () => {
        existsSpy.mockResolvedValue({ _id: 'someone-else' });

        const res = await request(app).post(URL).send(body({ phoneNumber: PHONE }));

        expect(res.status).toBe(409);
        expect(res.body).toEqual({ msg: 'That phone number is already registered', code: 'PHONE_TAKEN' });
        expect(existsSpy).toHaveBeenCalledWith({ phoneNumber: PHONE });
        expect(startSessionSpy).not.toHaveBeenCalled();
        expect(createSpy).not.toHaveBeenCalled();
    });

    it('409s the same way when the unique index fires inside the transaction (lost a race)', async () => {
        withTransaction.mockRejectedValue(duplicateKey('phoneNumber'));

        const res = await request(app).post(URL).send(body({ phoneNumber: PHONE }));

        expect(res.status).toBe(409);
        expect(res.body).toEqual({ msg: 'That phone number is already registered', code: 'PHONE_TAKEN' });
        expect(endSession).toHaveBeenCalled(); // the session is still closed
    });

    it('registers normally when the phone number is free', async () => {
        const res = await request(app).post(URL).send(body({ phoneNumber: PHONE }));

        expect(res.status).toBe(200);
        expect(res.body.token).toEqual(expect.any(String));
        expect(createSpy).toHaveBeenCalledWith(
            [expect.objectContaining({ phoneNumber: PHONE })],
            expect.anything(),
        );
    });

    it('does not look the phone up at all when none was sent', async () => {
        const res = await request(app).post(URL).send(body());

        expect(res.status).toBe(200);
        expect(existsSpy).not.toHaveBeenCalled();
    });

    it('still answers 400 "User already exists" for a taken email, without consulting the phone', async () => {
        findOneSpy.mockResolvedValue({ _id: 'someone-else' });

        const res = await request(app).post(URL).send(body({ phoneNumber: PHONE }));

        expect(res.status).toBe(400);
        expect(res.body).toEqual({ msg: 'User already exists' });
        expect(existsSpy).not.toHaveBeenCalled();
    });

    it('keeps the generic 500 for other failures, including a duplicate key on a different field', async () => {
        withTransaction.mockRejectedValue(duplicateKey('email'));
        const dup = await request(app).post(URL).send(body({ phoneNumber: PHONE }));
        expect(dup.status).toBe(500);
        expect(dup.body).toEqual({ msg: 'Registration failed. Please try again.' });

        withTransaction.mockRejectedValue(new Error('connection reset'));
        const other = await request(app).post(URL).send(body({ phoneNumber: PHONE }));
        expect(other.status).toBe(500);
        expect(other.body).toEqual({ msg: 'Registration failed. Please try again.' });
    });
});
