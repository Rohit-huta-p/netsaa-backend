import request from 'supertest';

// Controller uses User.aggregate([...]) returning a single $facet doc.
// Legacy path:  [{ rows, count }]
// Search path:  [{ rows, count, hits }]  (hits = surviving $search-sourced rows)
const mockAggregate = jest.fn();
jest.mock('../models/User', () => ({
    __esModule: true,
    default: {
        aggregate: (...a: any[]) => mockAggregate(...a),
    },
}));
// Valid 24-hex ObjectId so the controller's self-exclusion ($ne on _id) is exercised.
const SELF_ID = '5f9d88b9c1f4a83d3c0a0001';
// Mutable so individual tests can flip the viewer's market role (must be
// `mock`-prefixed for jest to allow the reference inside the hoisted factory).
let mockViewerRole = 'client';
jest.mock('../middleware/auth', () => ({
    protect: (req: any, _res: any, next: any) => { req.user = { _id: '5f9d88b9c1f4a83d3c0a0001', id: '5f9d88b9c1f4a83d3c0a0001', role: mockViewerRole }; next(); },
}));
jest.mock('../config/db', () => jest.fn());

process.env.JWT_SECRET = 'test-secret';
import app from '../app';
import Organizer from '../models/Organizer';

// Organizer pre-query is spied on the REAL model — NOT a jest.mock factory.
// `import app` loads every controller; a `{ default: { find } }` factory would
// strip Organizer's named exports (ORGANIZER_TYPE_CATEGORIES, …) and crash any
// other importer at module load.
const orgChain = (result: any[] = []) => {
    const chain: any = {
        select: jest.fn(() => chain),
        limit: jest.fn(() => chain),
        lean: jest.fn(() => Promise.resolve(result)),
    };
    return chain;
};
const orgFindSpy: any = jest.spyOn(Organizer, 'find' as any).mockImplementation(() => orgChain([]));

// Build a $facet result. `rows` are in the projected shape the controller maps.
// `hits` defaults to "healthy" (>0 when rows present) unless given explicitly;
// pass 0 to simulate an index that returned nothing in-scope (→ regex fallback).
const facet = (rows: any[], total?: number, hits?: number) =>
    Promise.resolve([{
        rows,
        count: total != null ? [{ n: total }] : (rows.length ? [{ n: rows.length }] : []),
        hits: hits != null ? (hits > 0 ? [{ n: hits }] : []) : (rows.length ? [{ n: rows.length }] : []),
    }]);

// Flatten the pipeline so we can search for a stage matching a predicate,
// regardless of which index it lands at.
const stages = () => (mockAggregate.mock.calls[0][0] as any[]);
const firstPipe = () => (mockAggregate.mock.calls[0][0] as any[]);
const secondPipe = () => (mockAggregate.mock.calls[1][0] as any[]);
const findStage = (pred: (s: any) => boolean) => stages().find(pred);

describe('GET /api/users/directory', () => {
    beforeEach(() => {
        mockAggregate.mockReset(); mockAggregate.mockReturnValue(facet([]));
        orgFindSpy.mockReset(); orgFindSpy.mockImplementation(() => orgChain([]));
        mockViewerRole = 'client';
        delete process.env.DIRECTORY_ATLAS_SEARCH;
    });

    // 1. Default (no role) surfaces artist + creative_lead + agency kinds.
    it('default (no role) includes artist, creative_lead AND agency kinds', async () => {
        mockAggregate.mockReturnValue(facet([
            { _id: 'a1', displayName: 'Ravi', role: 'artist', kind: 'artist', artistType: ['Dancer'], cached: { primaryCity: 'Pune' } },
            { _id: 'c1', displayName: 'Mira', role: 'creative_lead', kind: 'creative_lead', cached: { primaryCity: 'Pune' } },
            { _id: 'g1', displayName: 'Acme owner', role: 'client', kind: 'agency', org: { organizationName: 'Acme Events', services: ['Catering'] } },
        ], 3));
        const res = await request(app).get('/api/users/directory');
        expect(res.status).toBe(200);
        const kinds = res.body.data.people.map((p: any) => p.kind);
        expect(kinds).toEqual(expect.arrayContaining(['artist', 'creative_lead', 'agency']));
        // No role-narrowing $match { kind: <single> } when role is absent.
        const roleNarrow = stages().filter(
            (s: any) => s.$match && typeof s.$match.kind === 'string',
        );
        expect(roleNarrow).toHaveLength(0);
    });

    // 1b. A creative_lead viewer never sees agencies — viewer-scoped wall, even
    //     with no role param. (CLs are new directory consumers via the Talent tab.)
    it('creative_lead viewer excludes agency kind from the visible set', async () => {
        mockViewerRole = 'creative_lead';
        mockAggregate.mockReturnValue(facet([
            { _id: 'a1', displayName: 'Ravi', role: 'artist', kind: 'artist' },
            { _id: 'c1', displayName: 'Mira', role: 'creative_lead', kind: 'creative_lead' },
        ], 2));
        const res = await request(app).get('/api/users/directory');
        expect(res.status).toBe(200);
        // The privacy-guard $match limits `kind` to artist + creative_lead only.
        const guard = findStage(
            (s: any) => s.$match && s.$match.kind && Array.isArray(s.$match.kind.$in),
        );
        expect(guard).toBeDefined();
        expect(guard.$match.kind.$in).toEqual(['artist', 'creative_lead']);
        expect(guard.$match.kind.$in).not.toContain('agency');
    });

    // 2. role=agency → only agency kind.
    it('role=agency narrows to kind === agency only', async () => {
        mockAggregate.mockReturnValue(facet([
            { _id: 'g1', displayName: 'owner', role: 'client', kind: 'agency', org: { organizationName: 'Acme Events', logoUrl: 'http://x/l.png', services: ['DJ'] } },
        ], 1));
        const res = await request(app).get('/api/users/directory?role=agency');
        expect(res.status).toBe(200);
        // Pipeline narrows on kind.
        expect(findStage((s) => s.$match && s.$match.kind === 'agency')).toBeDefined();
        expect(res.body.data.people.every((p: any) => p.kind === 'agency')).toBe(true);
    });

    // 3. role=artist → only artist kind.
    it('role=artist narrows to kind === artist only', async () => {
        mockAggregate.mockReturnValue(facet([
            { _id: 'a1', displayName: 'Ravi', role: 'artist', kind: 'artist', artistType: ['Dancer'] },
        ], 1));
        const res = await request(app).get('/api/users/directory?role=artist');
        expect(res.status).toBe(200);
        expect(findStage((s) => s.$match && s.$match.kind === 'artist')).toBeDefined();
        expect(res.body.data.people.every((p: any) => p.kind === 'artist')).toBe(true);
    });

    it('role=creative_lead narrows to kind === creative_lead only', async () => {
        mockAggregate.mockReturnValue(facet([
            { _id: 'c1', displayName: 'Mira', role: 'creative_lead', kind: 'creative_lead' },
        ], 1));
        const res = await request(app).get('/api/users/directory?role=creative_lead');
        expect(findStage((s) => s.$match && s.$match.kind === 'creative_lead')).toBeDefined();
        expect(res.body.data.people.every((p: any) => p.kind === 'creative_lead')).toBe(true);
    });

    it('unknown role adds no kind-narrowing stage (all three kinds)', async () => {
        mockAggregate.mockReturnValue(facet([]));
        await request(app).get('/api/users/directory?role=bogus');
        const roleNarrow = stages().filter((s: any) => s.$match && typeof s.$match.kind === 'string');
        expect(roleNarrow).toHaveLength(0);
    });

    // 4. PRIVACY: the pipeline must require agency category for clients and drop
    //    everything that collapses to kind === 'client' (individuals, no-org).
    it('privacy: pipeline labels agency only for client+agency-org and drops non-agency clients', async () => {
        await request(app).get('/api/users/directory');
        const p = stages();

        // (a) kind is derived with an explicit agency requirement for clients.
        const addKind = p.find((s: any) => s.$addFields && s.$addFields.kind);
        expect(addKind).toBeDefined();
        const cond = JSON.stringify(addKind.$addFields.kind);
        expect(cond).toContain('$role');
        expect(cond).toContain('client');
        expect(cond).toContain('organizerTypeCategory');
        expect(cond).toContain('agency');

        // (b) a membership $match keeps only the three valid kinds — so a client
        //     whose org is not an agency (kind stays 'client') is excluded.
        const member = p.find(
            (s: any) => s.$match && s.$match.kind && Array.isArray(s.$match.kind.$in),
        );
        expect(member).toBeDefined();
        expect(member.$match.kind.$in).toEqual(expect.arrayContaining(['artist', 'creative_lead', 'agency']));
        expect(member.$match.kind.$in).not.toContain('client');

        // (c) blocked users are excluded up front.
        const blockGuard = p.find((s: any) => s.$match && s.$match.blocked);
        expect(blockGuard).toBeDefined();
        expect(blockGuard.$match.blocked).toEqual({ $ne: true });
    });

    it('excludes the requesting user (own profile) from the directory', async () => {
        await request(app).get('/api/users/directory');
        // The viewer's own _id is excluded in the cheap pre-filter ($match with blocked).
        const pre = stages().find((s: any) => s.$match && s.$match.blocked);
        expect(pre).toBeDefined();
        expect(pre.$match._id).toBeDefined();
        expect(pre.$match._id.$ne).toBeDefined();
        expect(String(pre.$match._id.$ne)).toBe(SELF_ID);
    });

    it('privacy: an individual client fed as a row is never labeled agency', async () => {
        // Even if a stray client row reached mapping, it would carry kind:'client'
        // (the pipeline never sets agency for non-agency orgs) and must NOT be
        // mapped as an agency card. We assert the membership stage that filters it.
        await request(app).get('/api/users/directory');
        const member = stages().find(
            (s: any) => s.$match && s.$match.kind && Array.isArray(s.$match.kind.$in),
        );
        expect(member.$match.kind.$in).not.toContain('client');
    });

    // 5. Agency mapping: org name → displayName, logo → image, services, kind.
    it('agency row maps displayName/logo/services and kind=agency', async () => {
        mockAggregate.mockReturnValue(facet([
            {
                _id: 'g1',
                displayName: 'Personal Name',          // should be overridden by org name
                profileImageUrl: 'http://x/avatar.jpg', // should be overridden by logo
                role: 'client',
                kind: 'agency',
                headline: 'Premier events agency',
                cached: { primaryCity: 'Mumbai' },
                location: 'Mumbai',
                org: { organizationName: 'Acme Events', logoUrl: 'http://x/logo.png', services: ['Catering', 'DJ'] },
            },
        ], 1));
        const res = await request(app).get('/api/users/directory?role=agency');
        const card = res.body.data.people[0];
        expect(card).toEqual(expect.objectContaining({
            _id: 'g1',
            displayName: 'Acme Events',
            profileImageUrl: 'http://x/logo.png',
            role: 'client',
            kind: 'agency',
            city: 'Mumbai',
            services: ['Catering', 'DJ'],
        }));
        expect(card.artType).toBeUndefined();
    });

    it('agency row falls back to user fields when org name/logo missing', async () => {
        mockAggregate.mockReturnValue(facet([
            {
                _id: 'g2', displayName: 'Fallback Name', profileImageUrl: 'http://x/u.jpg',
                role: 'client', kind: 'agency', location: 'Pune',
                org: { organizerTypeCategory: 'agency' }, // no name/logo/services
            },
        ], 1));
        const res = await request(app).get('/api/users/directory?role=agency');
        const card = res.body.data.people[0];
        expect(card.displayName).toBe('Fallback Name');
        expect(card.profileImageUrl).toBe('http://x/u.jpg');
        expect(card.city).toBe('Pune');
        expect(card.services).toEqual([]);
    });

    // Artist/CL mapping unchanged (kind = role).
    it('artist row maps artType/city and kind=role', async () => {
        mockAggregate.mockReturnValue(facet([
            { _id: 'a1', displayName: 'Ravi', role: 'artist', kind: 'artist', profileImageUrl: 'http://x/p.jpg', artistType: ['Dancer'], headline: 'Contemporary dancer', cached: { primaryCity: 'Pune' } },
        ], 1));
        const res = await request(app).get('/api/users/directory');
        expect(res.body.data.people[0]).toEqual(expect.objectContaining({
            _id: 'a1', displayName: 'Ravi', role: 'artist', kind: 'artist',
            profileImageUrl: 'http://x/p.jpg', artType: 'Dancer', city: 'Pune',
        }));
    });

    it('displayName falls back to "NETSA member" for artists', async () => {
        mockAggregate.mockReturnValue(facet([
            { _id: 'a9', role: 'artist', kind: 'artist' },
        ], 1));
        const res = await request(app).get('/api/users/directory');
        expect(res.body.data.people[0].displayName).toBe('NETSA member');
    });

    // Creative leads are company/org profiles — surface the org name on the card
    // (personal displayName stays line 1; org name is secondary context).
    it('creative_lead row surfaces organizationName from the org doc', async () => {
        mockAggregate.mockReturnValue(facet([
            {
                _id: 'c1', displayName: 'Aditi', role: 'creative_lead', kind: 'creative_lead',
                headline: 'Choreographer', cached: { primaryCity: 'Pune' },
                org: { organizationName: 'Adaa Dance Studio' },
            },
        ], 1));
        const res = await request(app).get('/api/users/directory');
        const card = res.body.data.people[0];
        expect(card.kind).toBe('creative_lead');
        expect(card.displayName).toBe('Aditi');          // personal name stays primary
        expect(card.organizationName).toBe('Adaa Dance Studio');
    });

    it('artist row has no organizationName (no org doc)', async () => {
        mockAggregate.mockReturnValue(facet([
            { _id: 'a1', displayName: 'Ravi', role: 'artist', kind: 'artist', artistType: ['Dancer'] },
        ], 1));
        const res = await request(app).get('/api/users/directory');
        expect(res.body.data.people[0].organizationName).toBeUndefined();
    });

    // 6. Filter facets still build correctly (inspect pipeline stages).
    it('city (single) builds an OR over location / cached.primaryCity', async () => {
        await request(app).get('/api/users/directory?city=Pune');
        const cityStage = findStage((s) => s.$match && Array.isArray(s.$match.$or)
            && s.$match.$or.some((c: any) => c.location || c['cached.primaryCity']));
        expect(cityStage).toBeDefined();
        const fields = cityStage.$match.$or.map((c: any) => Object.keys(c)[0]);
        expect(fields).toEqual(expect.arrayContaining(['location', 'cached.primaryCity']));
    });

    it('multi city (CSV) ORs over each city × location / primaryCity', async () => {
        await request(app).get('/api/users/directory?city=Pune,Mumbai');
        const cityStage = findStage((s) => s.$match && Array.isArray(s.$match.$or)
            && s.$match.$or.some((c: any) => c.location || c['cached.primaryCity']));
        expect(cityStage.$match.$or).toHaveLength(4); // 2 cities × 2 fields
        const fields = cityStage.$match.$or.map((c: any) => Object.keys(c)[0]);
        expect(fields.filter((f: string) => f === 'location')).toHaveLength(2);
        expect(fields.filter((f: string) => f === 'cached.primaryCity')).toHaveLength(2);
    });

    // Which stored values would the craft filter keep? Mongo tries each RegExp in
    // $in against every element of artistType, so testing the patterns is enough.
    const kept = async (artType: string, stored: string[]) => {
        mockAggregate.mockClear();
        await request(app).get('/api/users/directory').query({ artType });
        const patterns: RegExp[] = findStage((s) => s.$match?.artistType).$match.artistType.$in;
        return stored.filter((v) => patterns.some((p) => p.test(v)));
    };

    it('artType matches the stored craft in any case (sign-up saved `dancer`)', async () => {
        expect(await kept('Dancer', ['dancer', 'Dancer', 'Belly Dancer', 'Dancers'])).toEqual(['dancer', 'Dancer']);
        expect(await kept('DJ', ['dj', 'DJ'])).toEqual(['dj', 'DJ']);
    });

    it('artType matches the other spelling of a chip', async () => {
        expect(await kept('Folk Artist', ['folk', 'Folk Artist', 'Folk Singer'])).toEqual(['folk', 'Folk Artist']);
        expect(await kept('Anchor', ['anchor', 'Anchor / MC', 'Anchorman'])).toEqual(['anchor', 'Anchor / MC']);
        expect(await kept('Visual Artist', ['visual', 'Visual Artist'])).toEqual(['visual', 'Visual Artist']);
    });

    it('artType (CSV) keeps any of the chosen crafts', async () => {
        expect(await kept('Dancer,Singer', ['dancer', 'singer', 'Actor'])).toEqual(['dancer', 'singer']);
    });

    it('artType treats regex characters as plain text', async () => {
        expect(await kept('C++ (live)', ['c++ (live)', 'C'])).toEqual(['c++ (live)']);
        expect(await kept('.*', ['dancer'])).toEqual([]);
    });

    it('trust=verified builds trustTier === verified', async () => {
        await request(app).get('/api/users/directory?trust=verified');
        expect(findStage((s) => s.$match && s.$match.trustTier === 'verified')).toBeDefined();
    });

    it('trust=trusted builds trustTier $in [trusted, verified]', async () => {
        await request(app).get('/api/users/directory?trust=trusted');
        const st = findStage((s) => s.$match && s.$match.trustTier && s.$match.trustTier.$in);
        expect(st.$match.trustTier.$in).toEqual(['trusted', 'verified']);
    });

    it('hasMedia=1 builds an OR over photos/gallery/video', async () => {
        await request(app).get('/api/users/directory?hasMedia=1');
        const st = findStage((s) => s.$match && Array.isArray(s.$match.$or)
            && s.$match.$or.some((c: any) => c.hasPhotos === true));
        expect(st.$match.$or).toEqual(expect.arrayContaining([
            { hasPhotos: true },
            { 'galleryUrls.0': { $exists: true } },
            { 'videoUrls.0': { $exists: true } },
        ]));
    });

    it('uses the organizers collection in $lookup', async () => {
        await request(app).get('/api/users/directory');
        const lookup = findStage((s) => s.$lookup);
        expect(lookup.$lookup.from).toBe('organizers');
        expect(lookup.$lookup.localField).toBe('_id');
        expect(lookup.$lookup.foreignField).toBe('userId');
    });

    // Sort spec lives inside the $facet rows sub-pipeline.
    const facetSort = () => {
        const fc = findStage((s) => s.$facet);
        const sortStage = fc.$facet.rows.find((s: any) => s.$sort);
        return sortStage.$sort;
    };

    it('default sort = relevance (cached.featured desc, updatedAt desc)', async () => {
        await request(app).get('/api/users/directory');
        expect(facetSort()).toEqual({ 'cached.featured': -1, updatedAt: -1 });
    });

    it('sort=trust → trustScore desc', async () => {
        await request(app).get('/api/users/directory?sort=trust');
        expect(facetSort()).toEqual({ trustScore: -1, updatedAt: -1 });
    });

    it('sort=experience → experienceLevel desc', async () => {
        await request(app).get('/api/users/directory?sort=experience');
        expect(facetSort()).toEqual({ experienceLevel: -1, updatedAt: -1 });
    });

    // Pagination + total.
    it('total reflects the full filtered count, not the page size', async () => {
        mockAggregate.mockReturnValue(facet([{ _id: 'p1', displayName: 'One', role: 'artist', kind: 'artist' }], 7));
        const res = await request(app).get('/api/users/directory?pageSize=1');
        expect(res.body.data.people.length).toBe(1);
        expect(res.body.data.total).toBe(7);
    });

    it('clamps pageSize to 1..50 and computes skip from page', async () => {
        await request(app).get('/api/users/directory?page=3&pageSize=999');
        const fc = findStage((s) => s.$facet);
        const limitStage = fc.$facet.rows.find((s: any) => s.$limit != null);
        const skipStage = fc.$facet.rows.find((s: any) => s.$skip != null);
        expect(limitStage.$limit).toBe(50);       // clamped
        expect(skipStage.$skip).toBe((3 - 1) * 50); // (page-1)*limit
    });

    it('count comes from the $facet count branch', async () => {
        const fc = () => {
            const f = findStage((s) => s.$facet);
            return f.$facet;
        };
        await request(app).get('/api/users/directory');
        expect(fc().count).toEqual([{ $count: 'n' }]);
    });

    // 7. No filter-only field leakage in the mapped person objects.
    it('does not leak filter-only fields in the mapped card', async () => {
        mockAggregate.mockReturnValue(facet([
            { _id: 'x1', displayName: 'X', role: 'artist', kind: 'artist', artistType: ['Dancer'], hasPhotos: true, galleryUrls: ['g'], videoUrls: ['v'], experienceLevel: 'professional', gender: 'female', trustScore: 9 },
        ], 1));
        const res = await request(app).get('/api/users/directory');
        const card = res.body.data.people[0];
        for (const leaky of ['hasPhotos', 'galleryUrls', 'videoUrls', 'experienceLevel', 'gender', 'trustScore']) {
            expect(card).not.toHaveProperty(leaky);
        }
    });

    it('the $project stage never selects filter-only fields', async () => {
        await request(app).get('/api/users/directory');
        const fc = findStage((s) => s.$facet);
        const proj = fc.$facet.rows.find((s: any) => s.$project).$project;
        for (const leaky of ['hasPhotos', 'galleryUrls', 'videoUrls', 'experienceLevel', 'gender', 'trustScore']) {
            expect(proj).not.toHaveProperty(leaky);
        }
    });

    // =====================================================================
    // 8. Atlas $search path (q 2+ chars). Legacy path above is unchanged.
    // =====================================================================

    it('q (2+ chars) runs $search as stage 0 (should-only; no _id/blocked/role)', async () => {
        await request(app).get('/api/users/directory?q=acme');
        const pipe = firstPipe();
        expect(pipe[0].$search).toBeDefined();
        expect(pipe[0].$search.index).toBe('people_search_index');
        expect(pipe[0].$search.compound.minimumShouldMatch).toBe(1);
        const should = pipe[0].$search.compound.should;
        expect(Array.isArray(should)).toBe(true);
        // $search must not carry scope/privacy predicates — those are later $match stages.
        const s = JSON.stringify(pipe[0].$search);
        expect(s).not.toContain('blocked');
        expect(s).not.toContain('_id');
        expect(s).not.toContain('role');
        // only the searchable fields are referenced.
        const paths = should.map((c: any) => (c.autocomplete || c.text).path);
        expect(paths).toEqual(expect.arrayContaining(['displayName', 'artistType', 'headline', 'skills', 'bio']));
    });

    it('fuzzy: 4+ char q carries maxEdits (never on bio); 2-3 char q has none', async () => {
        await request(app).get('/api/users/directory?q=dncr'); // 4 chars → fuzzy
        let should = firstPipe()[0].$search.compound.should;
        expect(should[0].autocomplete.fuzzy).toEqual({ maxEdits: 1, prefixLength: 1 });
        const bio = should.find((c: any) => c.text && c.text.path === 'bio');
        expect(bio.text.fuzzy).toBeUndefined(); // bio never fuzzy

        mockAggregate.mockReset(); mockAggregate.mockReturnValue(facet([]));
        await request(app).get('/api/users/directory?q=da'); // 2 chars → no fuzzy
        should = firstPipe()[0].$search.compound.should;
        expect(JSON.stringify(should)).not.toContain('fuzzy');
    });

    it('self-exclusion is a $match AFTER $search (not inside it)', async () => {
        await request(app).get('/api/users/directory?q=acme');
        const pipe = firstPipe();
        const searchIdx = pipe.findIndex((s: any) => s.$search);
        const selfIdx = pipe.findIndex((s: any) => s.$match && s.$match._id && s.$match._id.$ne);
        expect(searchIdx).toBe(0);
        expect(selfIdx).toBeGreaterThan(searchIdx);
        expect(String(pipe[selfIdx].$match._id.$ne)).toBe(SELF_ID);
    });

    it('creative_lead viewer excludes agency in the search path too', async () => {
        mockViewerRole = 'creative_lead';
        await request(app).get('/api/users/directory?q=acme');
        const guard = firstPipe().find((s: any) => s.$match && s.$match.kind && Array.isArray(s.$match.kind.$in));
        expect(guard.$match.kind.$in).toEqual(['artist', 'creative_lead']);
    });

    it('emits $unionWith only when the organizer pre-query returns ids', async () => {
        // default spy → no ids → no union
        await request(app).get('/api/users/directory?q=acme');
        expect(firstPipe().some((s: any) => s.$unionWith)).toBe(false);

        mockAggregate.mockReset(); mockAggregate.mockReturnValue(facet([]));
        orgFindSpy.mockImplementation(() => orgChain([{ userId: 'o1' }, { userId: 'o2' }]));
        await request(app).get('/api/users/directory?q=acme');
        const union = firstPipe().find((s: any) => s.$unionWith);
        expect(union).toBeDefined();
        expect(union.$unionWith.coll).toBe('users');
        const m = union.$unionWith.pipeline.find((s: any) => s.$match);
        expect(m.$match._id.$in).toEqual(['o1', 'o2']);
        // union rows are still subjected to the scope guard (baseMatch after union).
        const unionIdx = firstPipe().findIndex((s: any) => s.$unionWith);
        const baseIdx = firstPipe().findIndex((s: any) => s.$match && s.$match.blocked);
        expect(baseIdx).toBeGreaterThan(unionIdx);
    });

    it('organizer pre-query failure is non-fatal (search still runs, no union)', async () => {
        orgFindSpy.mockImplementation(() => ({ select: () => ({ limit: () => ({ lean: () => Promise.reject(new Error('boom')) }) }) }));
        mockAggregate.mockReturnValue(facet([{ _id: 's1', displayName: 'S', role: 'artist', kind: 'artist' }], 1));
        const res = await request(app).get('/api/users/directory?q=acme');
        expect(res.status).toBe(200);
        expect(firstPipe()[0].$search).toBeDefined();
        expect(firstPipe().some((s: any) => s.$unionWith)).toBe(false);
    });

    it('healthy search issues exactly one aggregate call (no fallback)', async () => {
        mockAggregate.mockReturnValue(facet([{ _id: 'h1', displayName: 'Hit', role: 'artist', kind: 'artist' }], 1));
        const res = await request(app).get('/api/users/directory?q=dancer');
        expect(res.status).toBe(200);
        expect(mockAggregate).toHaveBeenCalledTimes(1);
        expect(res.body.data.people[0].displayName).toBe('Hit');
    });

    it('empty hits → regex fallback (2nd aggregate = legacy) answers the request', async () => {
        mockAggregate
            .mockReturnValueOnce(facet([{ _id: 'ignored', displayName: 'OrgOnly', role: 'artist', kind: 'artist' }], 1, 0)) // search: rows but hits=0
            .mockReturnValueOnce(facet([{ _id: 'r1', displayName: 'Regexed', role: 'artist', kind: 'artist' }], 1));
        const res = await request(app).get('/api/users/directory?q=acme');
        expect(res.status).toBe(200);
        expect(mockAggregate).toHaveBeenCalledTimes(2);
        expect(firstPipe()[0].$search).toBeDefined();                 // 1st = search
        expect(secondPipe().some((s: any) => s.$search)).toBe(false); // 2nd = legacy, no $search
        const qOr = secondPipe().find((s: any) => s.$match && Array.isArray(s.$match.$or)
            && s.$match.$or.some((c: any) => c.displayName));
        expect(qOr).toBeDefined();                                    // 2nd carries the regex $or
        expect(res.body.data.people[0].displayName).toBe('Regexed');  // response is from the fallback
    });

    it('$search throwing falls back to the regex pipeline (200)', async () => {
        mockAggregate
            .mockImplementationOnce(() => Promise.reject(new Error('index not found')))
            .mockImplementationOnce(() => facet([{ _id: 'r2', displayName: 'FB', role: 'artist', kind: 'artist' }], 1));
        const res = await request(app).get('/api/users/directory?q=acme');
        expect(res.status).toBe(200);
        expect(mockAggregate).toHaveBeenCalledTimes(2);
        expect(res.body.data.people[0].displayName).toBe('FB');
    });

    it('both $search and fallback throwing → 500', async () => {
        mockAggregate.mockImplementation(() => Promise.reject(new Error('mongo down')));
        const res = await request(app).get('/api/users/directory?q=acme');
        expect(res.status).toBe(500);
    });

    it('1-char q uses the regex path (no $search, single call)', async () => {
        await request(app).get('/api/users/directory?q=a');
        expect(mockAggregate).toHaveBeenCalledTimes(1);
        const pipe = firstPipe();
        expect(pipe.some((s: any) => s.$search)).toBe(false);
        const qOr = pipe.find((s: any) => s.$match && Array.isArray(s.$match.$or)
            && s.$match.$or.some((c: any) => c.displayName));
        expect(qOr).toBeDefined();
    });

    it('non-string q (operator object) is treated as browse — no $search, no regex q', async () => {
        await request(app).get('/api/users/directory?q[$ne]=x'); // parsed to { q: { $ne: 'x' } }
        expect(mockAggregate).toHaveBeenCalledTimes(1);
        const pipe = firstPipe();
        expect(pipe.some((s: any) => s.$search)).toBe(false);
        const qOr = pipe.find((s: any) => s.$match && Array.isArray(s.$match.$or)
            && s.$match.$or.some((c: any) => c.displayName));
        expect(qOr).toBeUndefined();
    });

    it('empty / whitespace q is browse (no $search)', async () => {
        await request(app).get('/api/users/directory?q=%20%20');
        expect(firstPipe().some((s: any) => s.$search)).toBe(false);
    });

    it('DIRECTORY_ATLAS_SEARCH=false forces the regex path for 2+ char q', async () => {
        process.env.DIRECTORY_ATLAS_SEARCH = 'false';
        await request(app).get('/api/users/directory?q=dancer');
        expect(mockAggregate).toHaveBeenCalledTimes(1);
        expect(firstPipe().some((s: any) => s.$search)).toBe(false);
        const qOr = firstPipe().find((s: any) => s.$match && Array.isArray(s.$match.$or)
            && s.$match.$or.some((c: any) => c.displayName));
        expect(qOr).toBeDefined();
    });

    it('gender: a string builds an exact $match; an operator object is ignored (no injection)', async () => {
        await request(app).get('/api/users/directory?gender=female'); // legacy path
        expect(findStage((s) => s.$match && s.$match.gender === 'female')).toBeDefined();

        mockAggregate.mockReset(); mockAggregate.mockReturnValue(facet([]));
        await request(app).get('/api/users/directory?gender[$ne]=male');
        const injected = stages().find((s: any) => s.$match && s.$match.gender);
        expect(injected).toBeUndefined();
    });

    it('search path keeps user filters in the $facet branches; hits stays pre-filter', async () => {
        mockAggregate.mockReturnValue(facet([], 0, 1)); // hits>0 so no fallback
        await request(app).get('/api/users/directory?q=dancer&artType=Dancer&trust=verified');
        const fc = firstPipe().find((s: any) => s.$facet).$facet;
        const craft = (s: any) => !!s.$match?.artistType?.$in.some((p: RegExp) => p.test('dancer'));
        expect(fc.rows.some(craft)).toBe(true);
        expect(fc.rows.some((s: any) => s.$match && s.$match.trustTier === 'verified')).toBe(true);
        expect(fc.count.some(craft)).toBe(true);
        // hits branch has no user filters (measures index health pre-filter).
        expect(fc.hits.some((s: any) => s.$match && s.$match.artistType)).toBe(false);
        // and the top-level pipeline carries no user-filter $match either.
        const topArt = firstPipe().filter((s: any) => s.$match && s.$match.artistType);
        expect(topArt).toHaveLength(0);
    });

    it('search path never leaks _score/_hit/_org (mapped card + $project)', async () => {
        mockAggregate.mockReturnValue(facet([
            { _id: 'x1', displayName: 'X', role: 'artist', kind: 'artist', artistType: ['Dancer'], _score: 5, _hit: 1, _org: 0 },
        ], 1));
        const res = await request(app).get('/api/users/directory?q=dancer');
        const card = res.body.data.people[0];
        for (const leaky of ['_score', '_hit', '_org']) expect(card).not.toHaveProperty(leaky);
        const proj = firstPipe().find((s: any) => s.$facet).$facet.rows.find((s: any) => s.$project).$project;
        for (const leaky of ['_score', '_hit', '_org']) expect(proj).not.toHaveProperty(leaky);
    });

    it('default search sort ranks org matches then relevance (with q)', async () => {
        mockAggregate.mockReturnValue(facet([{ _id: 's1', displayName: 'S', role: 'artist', kind: 'artist' }], 1));
        await request(app).get('/api/users/directory?q=dancer');
        const sort = firstPipe().find((s: any) => s.$facet).$facet.rows.find((s: any) => s.$sort).$sort;
        expect(sort._org).toBe(-1);
        expect(sort._score).toBe(-1);
        expect(sort._id).toBe(1); // stable tiebreak
    });
});
