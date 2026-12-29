/**
 * Email sign-in, getMe, updateMe and the connections list log bare markers,
 * never user records or request bodies.
 */
import { inspect } from 'util';
import mongoose from 'mongoose';

jest.mock('../email/email.queue', () => ({
    __esModule: true,
    emailQueue: { add: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../notifications', () => ({
    notificationEvents: {},
    Notification: {},
    ConnectionSubtype: {},
}));

import { getMe, loginWithEmail, updateMe } from '../controllers/auth';
import connectionsService from '../connections/connections.service';
import Connection from '../connections/connections.model';
import User from '../models/User';
import Artist from '../models/Artist';

const userId = new mongoose.Types.ObjectId();
const PII = ['asha@example.com', '+919812345678', '1990-04-12', 'Very private bio'];

const mockRes = () => {
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};

let logSpy: jest.SpyInstance;
const logged = () =>
    logSpy.mock.calls
        .map((args) => args.map((a: unknown) => (typeof a === 'string' ? a : inspect(a, { depth: 6 }))).join(' '))
        .join('\n');

beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
    jest.restoreAllMocks();
});

it('loginWithEmail logs a marker, not the user', async () => {
    const stored = '$2a$10$placeholderStoredValueForTestsOnly';
    const user = User.hydrate({ _id: userId, role: 'artist', email: 'asha@example.com', passwordHash: stored });
    jest.spyOn(User, 'findOne').mockResolvedValue(user);
    const res = mockRes();

    // A wrong password is enough to reach the log line.
    await loginWithEmail({ body: { email: 'asha@example.com', password: 'wrong-password' } } as any, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(logged()).toContain('AUTH CONTROLLER: Found user');
    for (const value of [...PII, stored]) expect(logged()).not.toContain(value);
});

it('getMe logs a marker, not the user', async () => {
    const user = User.hydrate({
        _id: userId, role: 'artist', displayName: 'Asha Rao',
        email: 'asha@example.com', phoneNumber: '+919812345678', bio: 'Very private bio',
    });
    jest.spyOn(User, 'findById').mockReturnValue({ select: () => Promise.resolve(user) } as any);
    jest.spyOn(Artist, 'findOne').mockResolvedValue(null);
    const res = mockRes();

    await getMe({ user: { id: String(userId) } } as any, res);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ email: 'asha@example.com' }));
    expect(logged()).toContain('AUTH CONTROLLER: getMe');
    for (const value of PII) expect(logged()).not.toContain(value);
});

it('updateMe logs markers, not the request body or the update', async () => {
    const updated = User.hydrate({ _id: userId, role: 'artist', bio: 'Very private bio' });
    jest.spyOn(User, 'findByIdAndUpdate').mockReturnValue({ select: () => Promise.resolve(updated) } as any);
    const res = mockRes();

    await updateMe(
        { user: { _id: userId }, body: { bio: 'Very private bio', dateOfBirth: '1990-04-12', gender: 'female' } } as any,
        res,
    );

    expect(res.json).toHaveBeenCalledWith(updated);
    expect(logged()).toContain('AUTH CONTROLLER: updateMe');
    expect(logged()).toContain('AUTH CONTROLLER: updated user successfully');
    for (const value of [...PII, 'female']) expect(logged()).not.toContain(value);
});

it('listAcceptedConnections does not log the populated connections', async () => {
    const rows = [{ requesterId: { displayName: 'Asha Rao', email: 'asha@example.com' }, recipientId: {} }];
    jest.spyOn(Connection, 'find').mockReturnValue({ populate: () => ({ populate: () => Promise.resolve(rows) }) } as any);

    await expect(connectionsService.listAcceptedConnections(String(userId))).resolves.toBe(rows);

    expect(logSpy).not.toHaveBeenCalled();
});
