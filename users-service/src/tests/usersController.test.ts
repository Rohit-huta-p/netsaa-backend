import request from 'supertest';
import jwt, { SignOptions } from 'jsonwebtoken';
import mongoose from 'mongoose';

// ── Mongoose model mocks (match directory.test.ts harness style) ──
const mockFindById = jest.fn();
const mockOrganizerFindOne = jest.fn();
const mockArtistFindOne = jest.fn();

jest.mock('../models/User', () => ({
    __esModule: true,
    default: { findById: (...a: any[]) => mockFindById(...a) },
}));
// Preserve the real named exports (ORGANIZER_TYPE_CATEGORIES etc. are consumed by
// register.dto via the app import chain); only override the default model methods.
jest.mock('../models/Organizer', () => ({
    ...jest.requireActual('../models/Organizer'),
    __esModule: true,
    default: { findOne: (...a: any[]) => mockOrganizerFindOne(...a) },
}));
jest.mock('../models/Artist', () => ({
    ...jest.requireActual('../models/Artist'),
    __esModule: true,
    default: { findOne: (...a: any[]) => mockArtistFindOne(...a) },
}));

process.env.JWT_SECRET = 'test-secret';
import app from '../app';

// User.findById(id).select(...) → resolves to a doc exposing toObject().
const findByIdChain = (doc: any) => ({
    select: jest.fn(() => Promise.resolve(doc)),
});

// A User doc as returned by findById: has a `role` + a toObject() that yields
// the full plain object (incl. the secrets a real public fetch must strip).
const userDoc = (role: string, plain: Record<string, any>) => ({
    role,
    toObject: () => ({ role, ...plain }),
});

const VALID_ID = '507f1f77bcf86cd799439011';

describe('GET /api/users/:id', () => {
    beforeEach(() => {
        mockFindById.mockReset();
        mockOrganizerFindOne.mockReset();
        mockArtistFindOne.mockReset();
        mockOrganizerFindOne.mockResolvedValue(null);
        mockArtistFindOne.mockResolvedValue(null);
    });

    it('400s on a malformed id', async () => {
        const res = await request(app).get('/api/users/not-an-id');
        expect(res.status).toBe(400);
        expect(mockFindById).not.toHaveBeenCalled();
    });

    it('404s when the user is missing', async () => {
        mockFindById.mockReturnValue(findByIdChain(null));
        const res = await request(app).get(`/api/users/${VALID_ID}`);
        expect(res.status).toBe(404);
    });

    // ── Client tiered public profile ──

    it('individual client → lean public DTO, NO email / phone / showcase', async () => {
        mockFindById.mockReturnValue(findByIdChain(userDoc('client', {
            _id: VALID_ID,
            displayName: 'Rahul Mehta',
            email: 'rahul@private.com',
            phoneNumber: '+919876543210',
            profileImageUrl: 'http://x/p.jpg',
            location: 'Pune',
            cached: { primaryCity: 'Pune' },
            phoneVerifiedAt: new Date('2026-01-01T00:00:00Z'),
            createdAt: new Date('2026-01-01T00:00:00Z'),
            otp: '999999',
            otpExpires: new Date(),
        })));
        mockOrganizerFindOne.mockResolvedValue({
            organizationName: 'Mehta Films',
            organizerTypeCategory: 'individual',
            // showcase fields exist on the doc but MUST NOT surface for non-agency
            bio: 'should not leak',
            services: ['leak'],
            photos: ['http://x/leak.jpg'],
            logoUrl: 'http://x/leak-logo.jpg',
            billingDetails: { gstNumber: 'GST-LEAK' },
        });

        const res = await request(app).get(`/api/users/${VALID_ID}`);
        expect(res.status).toBe(200);

        // Lean base set present
        expect(res.body).toEqual(expect.objectContaining({
            _id: VALID_ID,
            displayName: 'Rahul Mehta',
            role: 'client',
            profileImageUrl: 'http://x/p.jpg',
            city: 'Pune',
            verified: true,
            organizationName: 'Mehta Films',
            organizerTypeCategory: 'individual',
        }));
        expect(res.body.joined).toBeTruthy();

        // PRIVACY: never leak contact / billing / otp / showcase for individual
        for (const leaky of [
            'email', 'phoneNumber', 'billingDetails', 'otp', 'otpExpires',
            'bio', 'services', 'photos', 'yearsInBusiness', 'teamSize',
            'logoUrl', 'organizationWebsite', 'cached', 'location', 'passwordHash',
        ]) {
            expect(res.body).not.toHaveProperty(leaky);
        }
    });

    it('city falls back to location when cached.primaryCity is absent; verified=false without phoneVerifiedAt', async () => {
        mockFindById.mockReturnValue(findByIdChain(userDoc('client', {
            _id: VALID_ID,
            displayName: 'No City Cache',
            location: 'Mumbai',
            createdAt: new Date(),
        })));
        mockOrganizerFindOne.mockResolvedValue(null); // lean tier needs no Organizer doc

        const res = await request(app).get(`/api/users/${VALID_ID}`);
        expect(res.status).toBe(200);
        expect(res.body.city).toBe('Mumbai');
        expect(res.body.verified).toBe(false);
        expect(res.body.organizationName).toBeUndefined();
        expect(res.body.organizerTypeCategory).toBeUndefined();
        expect(res.body).not.toHaveProperty('email');
        expect(res.body).not.toHaveProperty('phoneNumber');
    });

    it('agency client → ALSO returns showcase fields, still NO email / phone / billing', async () => {
        mockFindById.mockReturnValue(findByIdChain(userDoc('client', {
            _id: VALID_ID,
            displayName: 'Anjali Events',
            email: 'anjali@private.com',
            phoneNumber: '+919812345678',
            profileImageUrl: 'http://x/a.jpg',
            cached: { primaryCity: 'Pune' },
            phoneVerifiedAt: new Date(),
            createdAt: new Date(),
        })));
        mockOrganizerFindOne.mockResolvedValue({
            organizationName: 'Anjali Events Co',
            organizerTypeCategory: 'agency',
            logoUrl: 'http://x/logo.jpg',
            organizationWebsite: 'https://anjali.example',
            bio: 'Full-service events agency.',
            services: ['Live Music', 'Decor'],
            photos: ['http://x/1.jpg', 'http://x/2.jpg'],
            yearsInBusiness: 8,
            teamSize: 25,
            billingDetails: { gstNumber: 'GST-SECRET', legalBusinessName: 'Anjali Pvt Ltd' },
        });

        const res = await request(app).get(`/api/users/${VALID_ID}`);
        expect(res.status).toBe(200);

        // Showcase set present
        expect(res.body).toEqual(expect.objectContaining({
            role: 'client',
            organizerTypeCategory: 'agency',
            logoUrl: 'http://x/logo.jpg',
            organizationWebsite: 'https://anjali.example',
            bio: 'Full-service events agency.',
            services: ['Live Music', 'Decor'],
            photos: ['http://x/1.jpg', 'http://x/2.jpg'],
            yearsInBusiness: 8,
            teamSize: 25,
        }));

        // PRIVACY: contact + billing still stripped on the rich tier
        for (const leaky of ['email', 'phoneNumber', 'billingDetails', 'otp', 'otpExpires', 'passwordHash']) {
            expect(res.body).not.toHaveProperty(leaky);
        }
    });

    it('gives a client the same lean view of their own account', async () => {
        mockFindById.mockReturnValue(findByIdChain(userDoc('client', {
            _id: VALID_ID,
            displayName: 'Rahul Mehta',
            email: 'rahul@private.com',
        })));

        const res = await request(app).get(`/api/users/${VALID_ID}`).set(bearer(token(VALID_ID)));
        expect(res.status).toBe(200);
        expect(res.body.displayName).toBe('Rahul Mehta');
        expect(res.body).not.toHaveProperty('email');
    });
});

// ── Artist / creative_lead: the owner's record vs. the public view ──

const OTHER_ID = '507f191e810c19729de860ea';

// Real models, so records behave as they do when read from the database.
const RealUser = jest.requireActual('../models/User').default;
const RealArtist = jest.requireActual('../models/Artist').default;
const RealOrganizer = jest.requireActual('../models/Organizer').default;

// Same claim shape the sign-in handlers put in a token.
const token = (
    id: string | mongoose.Types.ObjectId,
    options: SignOptions = { expiresIn: 3600 },
    secret = 'test-secret',
) => jwt.sign({ user: { id, role: 'artist', displayName: 'Meera Joshi' } }, secret, options);

const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });

// Every text value that only the owner may see starts with "zz-".
const storedUser = (role: 'artist' | 'creative_lead', overrides: Record<string, any> = {}) =>
    RealUser.hydrate({
        _id: new mongoose.Types.ObjectId(VALID_ID),
        role,
        displayName: 'Meera Joshi',
        profileImageUrl: 'https://cdn.example/p.jpg',
        coverImageUrl: 'https://cdn.example/c.jpg',
        headline: 'Contemporary dancer',
        bio: 'About me',
        artistType: ['dancer'],
        skills: ['Kathak'],
        languages: ['Marathi'],
        experience: [{ title: 'Annual showcase', date: '2025' }],
        featured: [{ title: 'Showreel', attachments: [{ type: 'link', url: 'https://example.test/reel' }] }],
        gallery: [{ url: 'https://cdn.example/1.jpg', caption: 'Stage' }],
        galleryUrls: ['https://cdn.example/1.jpg'],
        videoUrls: [],
        videoReels: [{ muxPlaybackId: 'playback-1', status: 'ready' }],
        instagramHandle: 'meera',
        youtubeUrl: 'https://youtube.example/meera',
        spotifyUrl: 'https://spotify.example/meera',
        soundcloudUrl: 'https://soundcloud.example/meera',
        trustTier: 'rising',
        location: 'Pune',
        cached: { primaryCity: 'Pune', slug: 'meera-joshi', featured: false, averageRating: 4.5, totalReviews: 2 },

        email: 'zz-email@example.test',
        phoneNumber: 'zz-phone',
        authProvider: 'email',
        emailVerifiedAt: new Date('2026-01-02T00:00:00Z'),
        phoneVerifiedAt: new Date('2026-01-03T00:00:00Z'),
        ageConfirmedAt: new Date('2026-01-01T00:00:00Z'),
        dateOfBirth: new Date('2000-01-01T00:00:00Z'),
        ageYears: 26,
        guardian: { name: 'zz-guardian', phone: 'zz-guardian-phone', inviteTokenHash: 'zz-invite-hash' },
        devices: [{ platform: 'ios', pushToken: 'zz-push-token' }],
        settings: { privacy: { showLocation: true } },
        age: 'zz-age',
        gender: 'zz-gender',
        height: 'zz-height',
        skinTone: 'zz-skin-tone',
        trustScore: 71,
        kycLevel: 1,
        referralCode: 'zz-referral',
        originalEmail: 'zz-original-email',
        deleteReason: 'zz-delete-reason',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        fieldNobodyListed: 'zz-unlisted',
        ...overrides,
    });

const storedArtist = () =>
    RealArtist.hydrate({
        _id: new mongoose.Types.ObjectId(),
        userId: new mongoose.Types.ObjectId(VALID_ID),
        userName: 'zz-user-name',
        languages: ['Marathi'],
        specialities: ['Folk'],
        stats: { totalEarnings: 987654321, profileViews: 42, averageRating: 4.5 },
    });

const storedOrganizer = () =>
    RealOrganizer.hydrate({
        _id: new mongoose.Types.ObjectId(),
        userId: new mongoose.Types.ObjectId(VALID_ID),
        organizationName: 'Rang Collective',
        organizerTypeCategory: 'agency',
        organizationType: 'company',
        isCustomCategory: false,
        customCategoryLabel: 'Dance company',
        logoUrl: 'https://cdn.example/logo.jpg',
        organizationWebsite: 'https://rang.example',
        tagline: 'We make work move',
        bio: 'A dance company.',
        services: ['Choreography'],
        photos: ['https://cdn.example/2.jpg'],
        yearsInBusiness: 8,
        teamSize: 5,
        instagramHandle: 'rang',
        billingDetails: { legalBusinessName: 'zz-legal-name', gstNumber: 'zz-gst-billing', billingAddress: 'zz-address' },
        organizerStats: { gigsPosted: 3, eventsCreated: 1, artistsHired: 2, averageRating: 4, totalReviews: 1, responseRate: 90 },
        verification: {
            businessVerified: true,
            verificationLevel: 'business',
            gstNumber: 'zz-gst-verification',
            documentsSubmitted: true,
        },
    });

const PUBLIC_USER_KEYS = [
    '_id', 'artistDetails', 'artistType', 'bio', 'cached', 'coverImageUrl', 'displayName',
    'emailVerified', 'experience', 'featured', 'gallery', 'galleryUrls', 'headline', 'id',
    'instagramHandle', 'languages', 'location', 'phoneVerified', 'profileImageUrl', 'role',
    'skills', 'soundcloudUrl', 'spotifyUrl', 'trustTier', 'videoReels', 'videoUrls', 'youtubeUrl',
];
const PUBLIC_ORGANIZER_KEYS = [
    'bio', 'customCategoryLabel', 'instagramHandle', 'isCustomCategory', 'logoUrl',
    'organizationName', 'organizationType', 'organizationWebsite', 'organizerStats',
    'organizerTypeCategory', 'photos', 'services', 'tagline', 'teamSize', 'verification',
    'yearsInBusiness',
];

const keys = (value: object) => Object.keys(value).sort();

describe('GET /api/users/:id — artist and creative_lead', () => {
    /** Puts the records in the mocked database and returns what their owner should receive. */
    const seed = (role: 'artist' | 'creative_lead', overrides: Record<string, any> = {}) => {
        const user = storedUser(role, overrides);
        const artistDetails = storedArtist();
        const organizerDetails = role === 'creative_lead' ? storedOrganizer() : null;
        mockFindById.mockReturnValue(findByIdChain(user));
        mockArtistFindOne.mockResolvedValue(artistDetails);
        mockOrganizerFindOne.mockResolvedValue(organizerDetails);
        return JSON.parse(JSON.stringify({
            ...user.toObject(),
            artistDetails,
            ...(organizerDetails ? { organizerDetails } : {}),
        }));
    };

    const get = () => request(app).get(`/api/users/${VALID_ID}`);

    const expectPublicArtist = (res: request.Response) => {
        expect(res.status).toBe(200);
        expect(keys(res.body)).toEqual(PUBLIC_USER_KEYS);
        expect(keys(res.body.cached)).toEqual(['averageRating', 'featured', 'primaryCity', 'slug', 'totalReviews']);
        expect(keys(res.body.artistDetails)).toEqual(['languages', 'specialities']);
        expect(JSON.stringify(res.body)).not.toContain('zz-');
    };

    beforeEach(() => {
        mockFindById.mockReset();
        mockArtistFindOne.mockReset();
        mockOrganizerFindOne.mockReset();
    });

    it('gives a signed-out visitor the public view of an artist', async () => {
        seed('artist');
        const res = await get();

        expectPublicArtist(res);
        expect(res.body).toEqual(expect.objectContaining({
            _id: VALID_ID,
            role: 'artist',
            displayName: 'Meera Joshi',
            location: 'Pune',
            skills: ['Kathak'],
            phoneVerified: true,
            emailVerified: true,
        }));
    });

    it('gives a signed-out visitor the public view of a creative lead', async () => {
        seed('creative_lead');
        const res = await get();

        expect(res.status).toBe(200);
        expect(keys(res.body)).toEqual([...PUBLIC_USER_KEYS, 'organizerDetails'].sort());
        expect(keys(res.body.artistDetails)).toEqual(['languages', 'specialities']);
        expect(keys(res.body.organizerDetails)).toEqual(PUBLIC_ORGANIZER_KEYS);
        expect(keys(res.body.organizerDetails.verification)).toEqual(['businessVerified', 'verificationLevel']);
        expect(keys(res.body.organizerDetails.organizerStats)).toEqual([
            'artistsHired', 'averageRating', 'eventsCreated', 'gigsPosted', 'responseRate', 'totalReviews',
        ]);
        expect(res.body.organizerDetails.organizationName).toBe('Rang Collective');
        expect(JSON.stringify(res.body)).not.toContain('zz-');
    });

    it('gives another signed-in account the public view', async () => {
        seed('artist');
        expectPublicArtist(await get().set(bearer(token(OTHER_ID))));
    });

    it.each([
        ['an expired token', `Bearer ${token(VALID_ID, { expiresIn: -60 })}`],
        ['a token signed with another secret', `Bearer ${token(VALID_ID, { expiresIn: 3600 }, 'other-secret')}`],
        ['an unreadable token', 'Bearer not-a-token'],
        ['an empty bearer header', 'Bearer'],
        ['another auth scheme', `Basic ${token(VALID_ID)}`],
    ])('treats %s as signed out, without a 401', async (_label, header) => {
        seed('artist');
        expectPublicArtist(await get().set('Authorization', header));
    });

    it('gives an artist their full record', async () => {
        const fullRecord = seed('artist');
        const res = await get().set(bearer(token(VALID_ID)));

        expect(res.status).toBe(200);
        expect(res.body).toEqual(fullRecord);
        expect(res.body.email).toBe('zz-email@example.test');
        expect(res.body.phoneNumber).toBe('zz-phone');
        expect(res.body.height).toBe('zz-height');
        expect(res.body.artistDetails.stats.totalEarnings).toBe(987654321);
    });

    it('gives a creative lead their full record', async () => {
        const fullRecord = seed('creative_lead');
        const res = await get().set(bearer(token(VALID_ID)));

        expect(res.status).toBe(200);
        expect(res.body).toEqual(fullRecord);
        expect(res.body.organizerDetails.billingDetails.gstNumber).toBe('zz-gst-billing');
    });

    it('recognises the owner from a registration token, whose id is an ObjectId', async () => {
        const fullRecord = seed('artist');
        const res = await get().set(bearer(token(new mongoose.Types.ObjectId(VALID_ID))));

        expect(res.body).toEqual(fullRecord);
    });

    it('leaves the city out for visitors when Show Location is off', async () => {
        seed('artist', { settings: { privacy: { showLocation: false } } });
        const res = await get();

        expect(res.status).toBe(200);
        expect(res.body).not.toHaveProperty('location');
        expect(res.body.cached).not.toHaveProperty('primaryCity');
        expect(res.body.cached.slug).toBe('meera-joshi');
        expect(JSON.stringify(res.body)).not.toContain('Pune');
    });

    it('still gives the owner their city when Show Location is off', async () => {
        seed('artist', { settings: { privacy: { showLocation: false } } });
        const res = await get().set(bearer(token(VALID_ID)));

        expect(res.body.location).toBe('Pune');
        expect(res.body.cached.primaryCity).toBe('Pune');
    });

    it('reports an unverified account as unverified', async () => {
        seed('artist', { emailVerifiedAt: null, phoneVerifiedAt: null });
        const res = await get();

        expect(res.body.phoneVerified).toBe(false);
        expect(res.body.emailVerified).toBe(false);
    });
});
