// What chats and connection lists say about the people in them: names and photos, no email.
// And a chat is only there for the two people in it.
import request from 'supertest';

const ME = 'a'.repeat(24);
const OTHER = 'b'.repeat(24);
const THIRD = 'c'.repeat(24);
const people: any = {
    [ME]: { _id: ME, displayName: 'Asha', profileImageUrl: 'asha.jpg', email: 'asha@example.test' },
    [OTHER]: { _id: OTHER, displayName: 'Ravi', profileImageUrl: 'ravi.jpg', email: 'ravi@example.test' },
};
const chat = { _id: 'd'.repeat(24), participants: [ME, OTHER] };
const connection = { _id: 'e'.repeat(24), requesterId: ME, recipientId: OTHER, status: 'accepted' };

// A stand-in for a Mongoose query: populate() swaps an id for the asked-for fields.
const mockQuery = (result: any) => {
    const person = (id: string, fields: string) =>
        Object.fromEntries(['_id', ...fields.split(' ')].filter((f) => f in people[id]).map((f) => [f, people[id][f]]));
    const fill = (doc: any, path: string, fields: string) =>
        doc && { ...doc, [path]: Array.isArray(doc[path]) ? doc[path].map((id: string) => person(id, fields)) : person(doc[path], fields) };
    const query: any = {
        sort: () => query,
        populate: (path: string, fields: string) => {
            result = Array.isArray(result) ? result.map((d) => fill(d, path, fields)) : fill(result, path, fields);
            return query;
        },
        then: (...a: any[]) => Promise.resolve(result).then(...a),
    };
    return query;
};
jest.mock('../connections/conversations.model', () => ({
    __esModule: true,
    default: {
        find: () => mockQuery([chat]),
        findById: (id: string) => mockQuery(id === chat._id ? chat : null),
        findOne: ({ _id, participants }: any) => mockQuery(_id === chat._id && chat.participants.includes(participants) ? chat : null),
    },
}));
jest.mock('../connections/connections.model', () => ({ __esModule: true, default: { find: () => mockQuery([connection]) } }));
jest.mock('../middleware/auth', () => ({
    protect: (req: any, _res: any, next: any) => { req.user = { _id: req.headers['x-test-user'] }; next(); },
}));
jest.mock('../config/db', () => jest.fn());
jest.mock('../email/email.queue', () => ({ __esModule: true, emailQueue: { add: jest.fn() } }));
process.env.JWT_SECRET = 'test-secret';
process.env.ENABLE_SOCKET_REDIS = 'false';

import app from '../app';

const get = (path: string, as = ME) => request(app).get(path).set('x-test-user', as);

beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => {}));

describe('GET /api/conversations/:id', () => {
    it.each([ME, OTHER])('answers each of the two people in it', async (who) => {
        const res = await get(`/api/conversations/${chat._id}`, who);
        expect(res.status).toBe(200);
        expect(res.body.data.participants.map((p: any) => p.displayName)).toEqual(['Asha', 'Ravi']);
    });

    it('answers "not found" to anyone else, the same as for a chat that does not exist', async () => {
        const outsider = await get(`/api/conversations/${chat._id}`, THIRD);
        const missing = await get(`/api/conversations/${'f'.repeat(24)}`);
        const malformed = await get('/api/conversations/not-an-id');
        expect(outsider.status).toBe(404);
        [missing, malformed].forEach((res) => {
            expect(res.status).toBe(404);
            expect(res.body).toEqual(outsider.body);
        });
    });
});

it.each([
    '/api/conversations',
    `/api/conversations/${chat._id}`,
    '/api/connections',
    '/api/connections/requests',
    '/api/connections/requests/sent',
])('GET %s names people without their email', async (path) => {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain('Ravi');
    expect(JSON.stringify(res.body)).not.toContain('@example.test');
});
