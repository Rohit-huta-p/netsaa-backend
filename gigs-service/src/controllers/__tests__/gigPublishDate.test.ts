// The board sorts by `publishedAt`, so a gig that never gets one sinks below every
// gig that has one. The server sets it on first publish, and never takes it from
// the request (a client could otherwise pin its own gig to the top).

const mockGigCreate = jest.fn();
const mockGigFindById = jest.fn();
const mockGigUpdate = jest.fn();

jest.mock('../../models/Gig', () => ({
    __esModule: true,
    default: {
        create: (...a: any[]) => mockGigCreate(...a),
        findById: (...a: any[]) => mockGigFindById(...a),
        findByIdAndUpdate: (...a: any[]) => mockGigUpdate(...a),
    },
}));
jest.mock('../../models/GigStats', () => ({ __esModule: true, default: { create: jest.fn() } }));
jest.mock('../../models/GigApplication', () => ({ __esModule: true, default: {} }));
jest.mock('../../models/SavedGig', () => ({ __esModule: true, default: {} }));
jest.mock('../../models/User', () => ({ __esModule: true, default: {} }));
jest.mock('../../utils/geocode', () => ({ geocodeLocation: jest.fn() }));
jest.mock('../../utils/organizer', () => ({ organizationName: jest.fn().mockResolvedValue('') }));
jest.mock('../../services/followNotify.client', () => ({ notifyFollowersOfPost: jest.fn() }));

import { createGig, updateGig } from '../gigController';

const NOW = new Date('2026-12-29T10:00:00.000Z');
const POSTED = new Date('2026-12-05T08:00:00.000Z');
const SENT_DATE = '2030-01-01T00:00:00.000Z';

const mkRes = () => {
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};

beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(NOW);
    mockGigCreate.mockImplementation(async (doc: any) => ({ _id: 'g1', ...doc }));
});
afterEach(() => jest.useRealTimers());

const create = async (body: any) => {
    await createGig({ body, user: { id: 'cl1', role: 'creative_lead' } } as any, mkRes(), jest.fn());
    return mockGigCreate.mock.calls[0][0];
};

const update = async (stored: any, body: any) => {
    const gig = { organizerId: 'cl1', createdAt: POSTED, ...stored };
    mockGigFindById.mockResolvedValue({ ...gig, toObject: () => gig });
    mockGigUpdate.mockResolvedValue(null); // skips the notification fan-out
    await updateGig({ params: { id: 'g1' }, body, user: { id: 'cl1' } } as any, mkRes(), jest.fn());
    return mockGigUpdate.mock.calls[0][1];
};

describe('publish date on create', () => {
    it('is now for a published gig', async () => {
        expect((await create({ title: 'Duo', status: 'published' })).publishedAt).toEqual(NOW);
    });

    it('is empty for a draft', async () => {
        expect((await create({ title: 'Duo', status: 'draft' })).publishedAt).toBeUndefined();
    });

    it('ignores a date sent by the client', async () => {
        expect((await create({ status: 'published', publishedAt: SENT_DATE })).publishedAt).toEqual(NOW);
        mockGigCreate.mockClear();
        expect((await create({ status: 'draft', publishedAt: SENT_DATE })).publishedAt).toBeUndefined();
    });
});

describe('publish date on update', () => {
    it('is now when a draft is published', async () => {
        expect((await update({ status: 'draft' }, { status: 'published' })).publishedAt).toEqual(NOW);
    });

    it('stays put when a live gig is edited or a closed one reopened', async () => {
        expect(await update({ status: 'published', publishedAt: POSTED }, { status: 'published', title: 'x' })).not.toHaveProperty('publishedAt');
        mockGigUpdate.mockClear();
        expect(await update({ status: 'closed', publishedAt: POSTED }, { status: 'published' })).not.toHaveProperty('publishedAt');
    });

    it('uses the posting date for an older gig that went live without one, so an edit does not move it to the top', async () => {
        expect((await update({ status: 'published' }, { status: 'published' })).publishedAt).toEqual(POSTED);
        mockGigUpdate.mockClear();
        expect((await update({ status: 'closed' }, { status: 'published' })).publishedAt).toEqual(POSTED);
    });

    it('ignores a date sent by the client', async () => {
        expect(await update({ status: 'published', publishedAt: POSTED }, { publishedAt: SENT_DATE })).not.toHaveProperty('publishedAt');
    });
});
