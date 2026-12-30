// A poster decides what their gig says and whether it takes applications. Who posted it,
// how they are shown and where it ranks are the server's to set.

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
jest.mock('../../utils/geocode', () => ({ geocodeLocation: jest.fn().mockResolvedValue({ lat: 18.5, lng: 73.8 }) }));
jest.mock('../../utils/organizer', () => ({ organizationName: jest.fn().mockResolvedValue('Studio Nine') }));
jest.mock('../../services/followNotify.client', () => ({ notifyFollowersOfPost: jest.fn() }));

import { createGig, updateGig } from '../gigController';

const DAY = '2027-02-10T12:00:00.000Z';

// Everything the app's gig form sends (GigFormV2 buildBackendPayload + status).
const FORM = {
    title: 'Wedding duo', description: 'Two dancers for an evening set.', responsibilities: ['Two sets'], type: 'one-time',
    artistTypes: ['Dancer'], eventFunction: 'Wedding', headcount: 2, isUrgent: true,
    requiredSkills: ['Kathak'], experienceLevel: 'intermediate', minExperienceYears: 2, genderPreference: 'any',
    ageRange: { min: 20, max: 35 }, heightRequirements: { female: { min: '160', max: '175' } }, languagePreferences: ['Hindi'],
    location: { city: 'Pune', venueName: 'Test Hall' }, schedule: { startDate: DAY, endDate: DAY, dateMode: 'range' },
    compensation: { model: 'fixed', amount: 5000, currency: 'INR' }, applicationDeadline: '2027-01-31T12:00:00.000Z',
    termsAndConditions: 'Standard terms', status: 'published',
    musicDetails: { genre: 'Folk' }, modelDetails: { shootType: 'Editorial' }, visualDetails: { roleType: 'Lead' }, crewDetails: { gear: 'Own' },
};

// Everything else on a gig, however the request spells it.
const NOT_THE_POSTERS: [string, any][] = [
    ['organizerId', { organizerId: 'cl2' }],
    ['posterRole', { posterRole: 'client' }],
    ['organizerSnapshot', { organizerSnapshot: { displayName: 'Someone', rating: 5 } }],
    ['one part of organizerSnapshot', { 'organizerSnapshot.rating': 5 }],
    ['isFeatured', { isFeatured: true }],
    ['expiresAt', { expiresAt: DAY }],
    ['createdAt', { createdAt: DAY }],
    ['_id', { _id: 'g2' }],
    ['$set', { $set: { organizerId: 'cl2' } }],
    ['$unset', { $unset: { organizerSnapshot: 1 } }],
];

const mkRes = () => {
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};
const copy = (o: any) => JSON.parse(JSON.stringify(o));

const create = async (body: any) => {
    await createGig({ body: copy(body), user: { id: 'cl1', role: 'creative_lead', displayName: 'Ravi' } } as any, mkRes(), jest.fn());
    return mockGigCreate.mock.calls[0][0];
};
const update = async (body: any) => {
    await updateGig({ params: { id: 'g1' }, body: copy(body), user: { id: 'cl1' } } as any, mkRes(), jest.fn());
    return mockGigUpdate.mock.calls[0][1];
};

beforeEach(() => {
    jest.clearAllMocks();
    mockGigCreate.mockImplementation(async (doc: any) => ({ _id: 'g1', ...doc }));
    mockGigFindById.mockResolvedValue({ organizerId: 'cl1', status: 'published', publishedAt: new Date(DAY) });
    mockGigUpdate.mockResolvedValue(null); // skips the notification fan-out
});

describe('editing a gig', () => {
    it('saves everything the form sends, with the map position filled in', async () => {
        expect(await update(FORM)).toEqual({ ...FORM, location: { ...FORM.location, geo: { lat: 18.5, lng: 73.8 } } });
    });

    it.each([{ applicationsPaused: true }, { autoCloseWhenFilled: false }, { status: 'closed' }, { status: 'published' }, { status: 'draft' }])(
        'saves %j from the Manage sheet', async (change) => {
            expect(await update(change)).toEqual(change);
        });

    it.each(NOT_THE_POSTERS)('leaves %s as it is', async (_name, extra) => {
        expect(await update({ title: 'New title', ...extra })).toEqual({ title: 'New title' });
    });
});

describe('posting a gig', () => {
    it('saves everything the form sends', async () => {
        expect(await create(FORM)).toMatchObject(FORM);
    });

    it('takes the poster from the signed-in person', async () => {
        expect(await create({ ...FORM, organizerId: 'cl2', posterRole: 'client', organizerSnapshot: { displayName: 'Someone', rating: 5 } })).toMatchObject({
            organizerId: 'cl1', posterRole: 'creative_lead',
            organizerSnapshot: { displayName: 'Ravi', organizationName: 'Studio Nine', rating: 0 },
        });
    });

    it.each([['isFeatured', true], ['expiresAt', DAY], ['_id', 'g2']])('does not take %s from the request', async (field, value) => {
        expect(await create({ ...FORM, [field]: value })).not.toHaveProperty(field);
    });
});
