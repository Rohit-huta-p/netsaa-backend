import { Request, Response } from 'express';
import mongoose from 'mongoose';
import User from '../models/User';
import Organizer from '../models/Organizer';

// Directory membership (privacy-critical):
//   - artist / creative_lead  → always eligible
//   - client                  → eligible ONLY when its Organizer is an agency
//     (organizerTypeCategory === 'agency'). Individual / non-agency business
//     clients (and clients with no Organizer doc) must NEVER appear.
const DIRECTORY_ROLES = ['artist', 'creative_lead']; // role values surfaced as-is
const ALL_KINDS = ['artist', 'creative_lead', 'agency'];

// --- Atlas $search tuning -----------------------------------------------------
const SEARCH_INDEX = 'people_search_index';
const Q_MIN = 2;            // autocomplete needs 2+ chars; shorter falls to the regex path
const Q_FUZZY_MIN = 4;      // only fuzzy-match once the token is long enough to be safe
const Q_MAX = 80;           // hard cap on free-text length
const ORG_PREQUERY_CAP = 200;

// Per-request kill switch: set DIRECTORY_ATLAS_SEARCH=false to force the legacy
// regex path everywhere (e.g. if the shared index is dropped / unhealthy).
const atlasSearchDisabled = () => process.env.DIRECTORY_ATLAS_SEARCH === 'false';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Craft chips whose stored value can be another word, not just another case:
// sign-up saved ids (`folk`), the profile editor saves labels (`Anchor / MC`).
const CRAFT_SPELLINGS = [['anchor', 'anchor / mc'], ['folk artist', 'folk'], ['visual artist', 'visual']];

interface DirOpts {
    selfId?: unknown;
    viewerRole?: string;
    role?: string;
    qStr: string;
    sort?: string;
    trust?: string;
    hasMedia?: string;
    experienceLevel?: string;
    gender?: unknown;   // may be an object (?gender[$ne]=x) — guarded before use
    artType?: string;
    city?: string;
    page?: string;
    pageSize?: string;
}

// ---------------------------------------------------------------------------
// Pure pipeline builders. Exported so the exact pipelines can be executed
// read-only against the cluster for verification without booting the service.
// ---------------------------------------------------------------------------

/** Cheap scope guard shared by both paths: drop blocked users, non-directory
 *  roles, and the viewer's own profile. */
export function buildBaseMatch(selfId?: unknown): any {
    const baseMatch: any = {
        blocked: { $ne: true },
        role: { $in: [...DIRECTORY_ROLES, 'client'] },
    };
    // Never list the viewer's own profile. Guard isValid so a malformed id
    // (or the test auth-mock) can't throw.
    if (selfId && mongoose.Types.ObjectId.isValid(String(selfId))) {
        baseMatch._id = { $ne: new mongoose.Types.ObjectId(String(selfId)) };
    }
    return baseMatch;
}

/** Membership + viewer-scope stages (run AFTER baseMatch in both paths):
 *  join organizers, derive `kind`, keep only viewer-visible kinds, optional role. */
export function buildScopeStages(viewerRole: string | undefined, role: string | undefined): any[] {
    const stages: any[] = [
        // Join the organizer doc (one per user; userId is unique). Keep users
        // with no org so the membership $match can reject them explicitly.
        { $lookup: { from: 'organizers', localField: '_id', foreignField: 'userId', as: 'org' } },
        { $unwind: { path: '$org', preserveNullAndEmptyArrays: true } },
        // Derive `kind`: agency when client+agency-org, otherwise the raw role.
        {
            $addFields: {
                kind: {
                    $cond: [
                        {
                            $and: [
                                { $eq: ['$role', 'client'] },
                                { $eq: ['$org.organizerTypeCategory', 'agency'] },
                            ],
                        },
                        'agency',
                        '$role',
                    ],
                },
            },
        },
    ];

    // PRIVACY GUARD: a row is in the directory iff artist / creative_lead /
    // agency. Any client whose org is not an agency (or who has no org) collapses
    // to kind === 'client' and is dropped here — never leaked.
    // VIEWER SCOPE: a creative_lead hires artists DOWN the chain, so agencies
    // (client-layer suppliers) are hidden from CL viewers entirely.
    const visibleKinds =
        viewerRole === 'creative_lead' ? ALL_KINDS.filter((k) => k !== 'agency') : ALL_KINDS;
    stages.push({ $match: { kind: { $in: visibleKinds } } });

    // Role param narrows on `kind` within the viewer-visible set. A CL asking
    // for role=agency therefore matches nothing (agencies already excluded).
    if (role && ALL_KINDS.includes(role)) {
        stages.push({ $match: { kind: role } });
    }
    return stages;
}

/** User-facing filters (NO free-text q). Shared by both paths. In the search
 *  path these live INSIDE the $facet rows+count branches, so they never gate
 *  the `hits` index-health check (a restrictive filter must not trigger a
 *  regex fallback that would surface substring artifacts). */
export function buildFilterStages(opts: DirOpts): any[] {
    const { artType, experienceLevel, gender, trust, city, hasMedia } = opts;
    const stages: any[] = [];

    // Craft — multi (CSV → $in), case-insensitive: sign-up stored `dancer`, the
    // chip sends `Dancer`. Naturally excludes agencies (no artistType).
    if (artType) {
        const patterns = String(artType)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .flatMap((c) => CRAFT_SPELLINGS.find((g) => g.includes(c.toLowerCase())) ?? [c])
            .map((c) => new RegExp(`^${escapeRegex(c)}$`, 'i'));
        if (patterns.length) stages.push({ $match: { artistType: { $in: patterns } } });
    }

    // Experience — multi (CSV → $in).
    if (experienceLevel) {
        const levels = String(experienceLevel).split(',').map((s) => s.trim()).filter(Boolean);
        if (levels.length) stages.push({ $match: { experienceLevel: { $in: levels } } });
    }

    // Gender — single exact. Guard typeof to neutralise ?gender[$ne]=x operator
    // injection (a non-string value is ignored, not passed into $match).
    if (typeof gender === 'string' && gender) stages.push({ $match: { gender } });

    // Trust — threshold.
    if (trust === 'verified') stages.push({ $match: { trustTier: 'verified' } });
    else if (trust === 'trusted') stages.push({ $match: { trustTier: { $in: ['trusted', 'verified'] } } });

    // City — multi (CSV): OR over (each city × location / cached.primaryCity).
    if (city) {
        const cityList = String(city).split(',').map((s) => s.trim()).filter(Boolean);
        if (cityList.length) {
            const cityOr: any[] = [];
            for (const c of cityList) {
                const rx = new RegExp(escapeRegex(c), 'i');
                cityOr.push({ location: rx }, { 'cached.primaryCity': rx });
            }
            stages.push({ $match: { $or: cityOr } });
        }
    }

    // Has portfolio media — OR over the three media signals.
    if (hasMedia === '1' || hasMedia === 'true') {
        stages.push({
            $match: {
                $or: [
                    { hasPhotos: true },
                    { 'galleryUrls.0': { $exists: true } },
                    { 'videoUrls.0': { $exists: true } },
                ],
            },
        });
    }
    return stages;
}

/** Legacy free-text $or (substring regex). Needs the $lookup to have run
 *  (references org.organizationName). Used only on the regex/fallback path. */
export function buildRegexQStage(qStr: string): any | null {
    if (!qStr) return null;
    const rx = new RegExp(escapeRegex(qStr), 'i');
    return {
        $match: {
            $or: [
                { displayName: rx },
                { headline: rx },
                { artistType: rx },
                { 'org.organizationName': rx },
            ],
        },
    };
}

/** Word-start regex for the organizer-name pre-query. Script-agnostic: matches
 *  at string start or after any non-alphanumeric char — covers "D'Dance",
 *  "Rhythm+Dance", and non-Latin (e.g. Devanagari) names. ASCII \b would never
 *  match a Devanagari word start, a regression from today's substring regex. */
export function buildOrgNameRegex(qStr: string): RegExp {
    return new RegExp('(?:^|[^A-Za-z0-9])' + escapeRegex(qStr), 'i');
}

/** Public projection — public fields only; never the filter-only fields
 *  (hasPhotos, gallery/video, experienceLevel, gender, trustScore) or the
 *  internal _score/_hit/_org (inclusion projection drops them automatically). */
export function buildProjectStage(): any {
    return {
        $project: {
            displayName: 1,
            profileImageUrl: 1,
            role: 1,
            kind: 1,
            artistType: 1,
            headline: 1,
            location: 1,
            'cached.primaryCity': 1,
            trustTier: 1,
            'org.organizationName': 1,
            'org.logoUrl': 1,
            'org.services': 1,
        },
    };
}

export function buildLegacySort(sort: string | undefined): any {
    // experienceLevel enum is alphabetical == skill order, so -1 = most experienced first.
    if (sort === 'trust') return { trustScore: -1, updatedAt: -1 };
    if (sort === 'experience') return { experienceLevel: -1, updatedAt: -1 };
    return { 'cached.featured': -1, updatedAt: -1 }; // relevance (default)
}

export function buildSearchSort(sort: string | undefined): any {
    // org-name matches first (_org), then Atlas relevance (_score), then today's
    // keys, then _id for a stable total order. Explicit trust/experience stays
    // the primary key.
    if (sort === 'trust') return { trustScore: -1, _org: -1, _score: -1, updatedAt: -1, _id: 1 };
    if (sort === 'experience') return { experienceLevel: -1, _org: -1, _score: -1, updatedAt: -1, _id: 1 };
    return { _org: -1, _score: -1, 'cached.featured': -1, updatedAt: -1, _id: 1 };
}

/** The $search stage. Clauses + boosts verified live against people_search_index
 *  (autocomplete displayName/artistType/headline + text artistType/skills/headline/bio).
 *  Fuzzy only for 4+ char tokens; bio is never fuzzy. */
export function buildSearchStage(qStr: string): any {
    const fz = qStr.length >= Q_FUZZY_MIN ? { fuzzy: { maxEdits: 1, prefixLength: 1 } } : {};
    const should: any[] = [
        { autocomplete: { query: qStr, path: 'displayName', score: { boost: { value: 3 } }, ...fz } },
        { autocomplete: { query: qStr, path: 'artistType', score: { boost: { value: 2.5 } }, ...fz } },
        { autocomplete: { query: qStr, path: 'headline', score: { boost: { value: 1.5 } }, ...fz } },
        { text: { query: qStr, path: 'artistType', score: { boost: { value: 2.5 } }, ...fz } },
        { text: { query: qStr, path: 'skills', score: { boost: { value: 2 } }, ...fz } },
        { text: { query: qStr, path: 'headline', score: { boost: { value: 2 } }, ...fz } },
        { text: { query: qStr, path: 'bio', score: { boost: { value: 1 } } } },
    ];
    return { $search: { index: SEARCH_INDEX, compound: { should, minimumShouldMatch: 1 } } };
}

function pageWindow(page?: string, pageSize?: string) {
    const limit = Math.min(Math.max(parseInt(String(pageSize ?? ''), 10) || 20, 1), 50);
    const pageNum = Math.max(parseInt(String(page ?? ''), 10) || 1, 1);
    return { skip: (pageNum - 1) * limit, limit, pageNum };
}

/** Legacy pipeline — today's behaviour, byte-for-byte. Used when: no q, 1-char
 *  q, kill switch on, or as the $search fallback. Includes the regex q $or when
 *  qStr is non-empty. */
export function buildLegacyPipeline(opts: DirOpts): any[] {
    const { selfId, viewerRole, role, qStr, sort } = opts;
    const { skip, limit } = pageWindow(opts.page, opts.pageSize);
    const pipeline: any[] = [{ $match: buildBaseMatch(selfId) }];
    pipeline.push(...buildScopeStages(viewerRole, role));
    pipeline.push(...buildFilterStages(opts));
    const qStage = buildRegexQStage(qStr);
    if (qStage) pipeline.push(qStage);
    pipeline.push({
        $facet: {
            rows: [{ $sort: buildLegacySort(sort) }, { $skip: skip }, { $limit: limit }, buildProjectStage()],
            count: [{ $count: 'n' }],
        },
    });
    return pipeline;
}

/** Search pipeline (Plan A). $search is stage 0; org-name matches are unioned
 *  in (and deduped) BEFORE the scope guard so non-agency clients are still
 *  rejected. User filters live in the facet branches; `hits` counts surviving
 *  $search-sourced rows PRE-filter, as the index-health signal. */
export function buildSearchPipeline(opts: DirOpts, orgUserIds: any[]): any[] {
    const { selfId, viewerRole, role, qStr, sort } = opts;
    const { skip, limit } = pageWindow(opts.page, opts.pageSize);
    const pipeline: any[] = [buildSearchStage(qStr)];
    pipeline.push({ $addFields: { _score: { $meta: 'searchScore' }, _hit: 1, _org: 0 } });

    // Fold in organizer-name matches (every organizer type, incl. individual
    // clients who must never be listed — only the scope guard below removes them).
    if (orgUserIds && orgUserIds.length) {
        pipeline.push({
            $unionWith: {
                coll: 'users',
                pipeline: [
                    { $match: { _id: { $in: orgUserIds } } },
                    { $addFields: { _score: 0, _hit: 0, _org: 1 } },
                ],
            },
        });
        // Collapse a user matched by BOTH $search and org-name to one row.
        pipeline.push({
            $group: {
                _id: '$_id',
                doc: { $first: '$$ROOT' },
                _score: { $max: '$_score' },
                _hit: { $max: '$_hit' },
                _org: { $max: '$_org' },
            },
        });
        pipeline.push({
            $replaceRoot: {
                newRoot: { $mergeObjects: ['$doc', { _score: '$_score', _hit: '$_hit', _org: '$_org' }] },
            },
        });
    }

    // Scope guard AFTER the union (rejects blocked / non-directory / self / and
    // non-agency clients the org pre-query may have added).
    pipeline.push({ $match: buildBaseMatch(selfId) });
    pipeline.push(...buildScopeStages(viewerRole, role));

    const filters = buildFilterStages(opts);
    pipeline.push({
        $facet: {
            rows: [...filters, { $sort: buildSearchSort(sort) }, { $skip: skip }, { $limit: limit }, buildProjectStage()],
            count: [...filters, { $count: 'n' }],
            // index-health probe: did any $search-sourced row survive the SCOPE
            // guard (pre user-filter)? empty → index matched nothing → fall back.
            hits: [{ $match: { _hit: 1 } }, { $limit: 1 }, { $count: 'n' }],
        },
    });
    return pipeline;
}

function mapPeople(docs: any[]): any[] {
    return docs.map((u) => {
        if (u.kind === 'agency') {
            const org = u.org || {};
            return {
                _id: String(u._id),
                displayName: org.organizationName || u.displayName || 'NETSA member',
                profileImageUrl: org.logoUrl || u.profileImageUrl,
                role: u.role, // raw 'client'
                kind: 'agency',
                artType: undefined,
                headline: u.headline,
                city: u.cached?.primaryCity || u.location,
                trustTier: u.trustTier,
                services: org.services || [],
            };
        }
        return {
            _id: String(u._id),
            displayName: u.displayName || 'NETSA member',
            profileImageUrl: u.profileImageUrl,
            role: u.role,
            kind: u.kind,
            artType: Array.isArray(u.artistType) ? u.artistType[0] : u.artistType,
            headline: u.headline,
            city: u.cached?.primaryCity || u.location,
            trustTier: u.trustTier,
            // Company name for creative leads (a CL IS a company/org profile).
            // Projected from the Organizer doc; undefined for artists (no org),
            // so it serialises away for them.
            organizationName: u.org?.organizationName,
        };
    });
}

/**
 * GET /api/users/directory
 * People directory for the Talent screen. Public fields only.
 * Free-text `q` (2+ chars) runs on Atlas $search (relevance + typo tolerance),
 * with the organizer-name pre-query unioned in. No/1-char q, the kill switch,
 * or an unhealthy index fall back to the legacy substring-regex pipeline.
 *
 * Query: role (artist|creative_lead|agency), city (CSV), artType (CSV), q,
 *        trust (trusted|verified), hasMedia, experienceLevel (CSV), gender,
 *        sort (trust|experience), page, pageSize.
 * Returns { people, page, pageSize, total }.
 */
export const getDirectory = async (req: Request, res: Response) => {
    try {
        const {
            role, city, artType, sort,
            trust, hasMedia, experienceLevel, gender,
            page = '1', pageSize = '20',
        } = req.query as Record<string, string>;

        // Sanitise q: must be a string (else browse); trim; cap length.
        const rawQ = (req.query as any).q;
        const qStr = typeof rawQ === 'string' ? rawQ.trim().slice(0, Q_MAX) : '';

        const selfId = (req as any).user?._id ?? (req as any).user?.id;
        const viewerRole = (req as any).user?.role;

        const opts: DirOpts = {
            selfId, viewerRole, role, qStr, sort,
            trust, hasMedia, experienceLevel, gender,
            artType, city, page, pageSize,
        };

        const useSearch = qStr.length >= Q_MIN && !atlasSearchDisabled();
        let facet: any = null;
        let viaFallback = false;

        if (useSearch) {
            // Organizer-name pre-query (non-fatal): userIds whose org name
            // word-starts with q, folded into the pipeline via $unionWith.
            let orgUserIds: any[] = [];
            try {
                const orgs = await Organizer.find({ organizationName: buildOrgNameRegex(qStr) })
                    .select('userId')
                    .limit(ORG_PREQUERY_CAP)
                    .lean();
                orgUserIds = (orgs || []).map((o: any) => o.userId).filter(Boolean);
            } catch (e: any) {
                console.warn('[Directory] organizer pre-query failed (non-fatal):', e?.message);
            }

            try {
                const agg = await User.aggregate(buildSearchPipeline(opts, orgUserIds));
                const f = (agg && agg[0]) || { rows: [], count: [], hits: [] };
                const hitCount = f.hits?.[0]?.n || 0;
                if (hitCount > 0) facet = f;             // healthy: index returned in-scope rows
                else viaFallback = true;                 // nothing in scope → regex fallback
            } catch (e: any) {
                console.error('[Directory] $search failed, falling back to regex. qlen=' + qStr.length, e?.message);
                viaFallback = true;
            }
        }

        if (!facet) {
            const agg = await User.aggregate(buildLegacyPipeline(opts));
            facet = (agg && agg[0]) || { rows: [], count: [] };
            // Warn only when the regex fallback surfaced rows the index MISSED —
            // a possible sign the shared index is degraded/dropped. (A dropped
            // index returns EMPTY, not an error, so that case lands here, not in
            // the $search-throw path above. The authoritative "is the index
            // present" check is $listSearchIndexes, NOT this log: an ordinary
            // no-match query — or an agency-name search, since agency names
            // aren't indexed — also falls through here and must stay quiet.)
            if (viaFallback && (facet.count?.[0]?.n || 0) > 0) {
                console.warn('[Directory] regex fallback returned rows the index missed. qlen=' + qStr.length);
            }
        }

        const docs: any[] = facet.rows || [];
        const total: number = facet.count?.[0]?.n || 0;
        const { pageNum, limit } = pageWindow(page, pageSize);

        const people = mapPeople(docs);

        res.json({ meta: { status: 200, message: 'OK' }, data: { people, page: pageNum, pageSize: limit, total }, errors: [] });
    } catch (err: any) {
        console.error('[Directory] error:', err.message);
        res.status(500).json({ meta: { status: 500, message: 'Server error' }, data: null, errors: [] });
    }
};
