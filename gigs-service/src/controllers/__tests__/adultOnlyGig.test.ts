// Gigs with any nudity are 18+. Hiding or labelling them is not a guard, so the server
// refuses at apply, and again at hire because the level can change in between.
// House pattern (mirrors gigManageToggles.b4.test.ts): mock the models + the session.

const mockGigFindById = jest.fn();
const mockAppFindById = jest.fn();
const mockAppFindOne = jest.fn();
const mockAppCreate = jest.fn();
const mockUserFindById = jest.fn();

jest.mock('../../models/Gig', () => ({ __esModule: true, default: { findById: (...a: any[]) => mockGigFindById(...a) } }));
jest.mock('../../models/GigApplication', () => ({
    __esModule: true,
    default: {
        findById: (...a: any[]) => mockAppFindById(...a),
        findOne: (...a: any[]) => mockAppFindOne(...a),
        create: (...a: any[]) => mockAppCreate(...a),
        countDocuments: () => ({ session: () => Promise.resolve(0) }),
    },
}));
jest.mock('../../models/GigStats', () => ({ __esModule: true, default: { findOneAndUpdate: jest.fn().mockResolvedValue({}) } }));
jest.mock('../../models/User', () => ({ __esModule: true, default: { findById: (...a: any[]) => mockUserFindById(...a) } }));
jest.mock('../../models/SavedGig', () => ({ __esModule: true, default: {} }));
jest.mock('../../notifications/event.emitter', () => ({
    notificationEvents: { emitGigApplicationStatusChanged: jest.fn(), emitGigApplicationReceived: jest.fn() },
}));
jest.mock('../../utils/geocode', () => ({ geocodeLocation: jest.fn() }));

import mongoose from 'mongoose';
import { applyToGig, updateApplicationStatus } from '../gigController';

const session = { startTransaction: jest.fn(), commitTransaction: jest.fn(), abortTransaction: jest.fn(), endSession: jest.fn() };
const yearsAgo = (n: number) => { const d = new Date(); d.setUTCFullYear(d.getUTCFullYear() - n); return d; };

const mkRes = () => {
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};
const outcome = (res: any) => ({ status: res.status.mock.calls[0][0], message: res.json.mock.calls[0][0].meta.message });

const setUp = (nudityLevel: string | undefined, dateOfBirth?: Date) => {
    mockGigFindById.mockReturnValue({
        session: () => Promise.resolve({
            _id: 'g1', organizerId: 'cl1', title: 'Editorial shoot', status: 'published', posterRole: 'creative_lead',
            headcount: 5, modelDetails: nudityLevel ? { nudityLevel } : undefined, save: jest.fn(),
        }),
    });
    mockUserFindById.mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ skills: [], cached: {}, dateOfBirth }) }) });
};

beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session as any);
    mockAppFindOne.mockReturnValue({ session: () => Promise.resolve(null) });
    mockAppCreate.mockResolvedValue([{ _id: 'a1' }]);
});

describe('applying to an 18+ gig', () => {
    const apply = async (nudityLevel: string | undefined, dob?: Date) => {
        setUp(nudityLevel, dob);
        const res = mkRes();
        await applyToGig({ params: { id: 'g1' }, body: {}, user: { id: 'artist1', role: 'artist' } } as any, res, jest.fn());
        return outcome(res);
    };

    it('refuses an artist under 18 and saves nothing', async () => {
        expect(await apply('Implied', yearsAgo(17))).toEqual({ status: 403, message: 'This gig is for artists aged 18 and over' });
        expect(mockAppCreate).not.toHaveBeenCalled();
        expect(session.abortTransaction).toHaveBeenCalledTimes(1);
        expect(session.endSession).toHaveBeenCalledTimes(1);
    });

    it('refuses an artist with no birth date, and says how to fix it', async () => {
        const { status, message } = await apply('Nude');
        expect(status).toBe(403);
        expect(message).toMatch(/no date of birth/);
        expect(mockAppCreate).not.toHaveBeenCalled();
    });

    it('accepts an adult', async () => {
        expect((await apply('Nude', yearsAgo(18))).status).toBe(200);
    });

    it('asks nobody their age on other gigs', async () => {
        expect((await apply('None')).status).toBe(200);
        expect((await apply(undefined, yearsAgo(14))).status).toBe(200);
    });
});

describe('hiring for a gig that became 18+ after the artist applied', () => {
    const hire = async (nudityLevel: string, dob?: Date, status = 'hired') => {
        setUp(nudityLevel, dob);
        const application = { _id: 'a1', gigId: 'g1', artistId: 'artist1', status: 'shortlisted', save: jest.fn() };
        mockAppFindById.mockReturnValue({ session: () => Promise.resolve(application) });
        const res = mkRes();
        await updateApplicationStatus({ params: { applicationId: 'a1' }, body: { status }, user: { id: 'cl1' } } as any, res, jest.fn());
        return { ...outcome(res), saved: application.save.mock.calls.length > 0 };
    };

    it('refuses an artist under 18, or with no birth date', async () => {
        expect(await hire('Partial', yearsAgo(17))).toMatchObject({ status: 403, saved: false });
        expect(await hire('Partial')).toMatchObject({ status: 403, saved: false });
        expect(session.abortTransaction).toHaveBeenCalledTimes(2);
        expect(session.endSession).toHaveBeenCalledTimes(2);
    });

    it('hires an adult, and still lets the lead pass on a minor', async () => {
        expect(await hire('Partial', yearsAgo(30))).toMatchObject({ status: 200, saved: true });
        expect(await hire('Partial', yearsAgo(17), 'rejected')).toMatchObject({ status: 200, saved: true });
    });
});
