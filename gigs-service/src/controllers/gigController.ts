import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import Gig from '../models/Gig';
import GigStats from '../models/GigStats';
import GigApplication from '../models/GigApplication';
import SavedGig from '../models/SavedGig';
import GigComment from '../models/GigComment';
import User from '../models/User';
import { notificationEvents } from '../notifications/event.emitter';
import { notifyFollowersOfPost } from '../services/followNotify.client';
import { geocodeLocation } from '../utils/geocode';
import { organizationName } from '../utils/organizer';
import { normalizeRole, visiblePosterRolesFor, canApply, posterRoleFor } from '../utils/roleVisibility';
import { artistSnapshotExtras } from '../utils/artistSnapshot';
import { tallyGigDiscussions } from '../utils/discussionTally';
import { isApplicationDeadlinePassed } from '../utils/deadline';
import { escapeRegex } from '../utils/escapeRegex';
import { expandCityAliases } from '../utils/cityAliases';
import { materialGigChanges } from '../utils/gigMaterialChanges';
import { isAdult, isAdultOnly } from '../utils/adultOnly';
import { pickPosterFields } from '../utils/posterFields';

// Helper for standard response
const sendResponse = (res: Response, status: number, data: any = null, message: string = 'OK', errors: any[] = []) => {
    res.status(status).json({
        meta: { status, message },
        data,
        errors
    });
};

export interface AuthRequest extends Request {
    user?: any; // To be typed properly with Auth middleware definition
}

// Best display name for the "X just posted a gig" follower notification — prefer
// the brand/organization name, fall back to the poster's display name.
const followActorName = (snap: any): string | undefined => {
    if (!snap) return undefined;
    if (snap.organizationName && snap.organizationName !== 'TBD') return snap.organizationName;
    return snap.displayName || undefined;
};

// @desc    Get all gigs
// @route   GET /v1/gigs
// @access  Public
export const getGigs = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { artistType, city, status, featured, page = 1, pageSize = 20, q, remote, minPay, experience, sort } = req.query;

        const query: any = {};

        // Three-role wall: feed is scoped by viewer role (guests get the artist view).
        // Route uses optionalAuth, so req.user may be absent.
        const viewerRole = normalizeRole((req as any).user?.role);
        const visible = visiblePosterRolesFor(viewerRole);
        if (visible === null) {
            // admin: unrestricted
        } else if (visible.length === 0) {
            // client: own posts only
            query.organizerId = (req as any).user?.id;
        } else if (visible.includes('creative_lead')) {
            // artist/guest: creative_lead posts; legacy unstamped gigs count as creative_lead
            query.$and = [{ $or: [{ posterRole: 'creative_lead' }, { posterRole: { $exists: false } }] }];
        } else {
            // creative_lead: client posts only
            query.posterRole = 'client';
        }

        // Free-text search — escaped $regex across the text fields, grouped under
        // $and (not a top-level $or) so it composes with the wall and the pay
        // filter instead of clobbering them. Mirrors events-service getEvents.
        if (q && typeof q === 'string' && q.trim()) {
            const rx = { $regex: escapeRegex(q.trim()), $options: 'i' };
            query.$and = [
                ...(query.$and ?? []),
                {
                    $or: [
                        { title: rx },
                        { description: rx },
                        { tags: rx },
                        { requiredSkills: rx },
                        { 'organizerSnapshot.displayName': rx },
                        { 'organizerSnapshot.organizationName': rx },
                        { artistTypes: rx },
                    ],
                },
            ];
        }

        // Craft (artistTypes) — the board sends lowercase slugs (CSV) while stored
        // values are Title-Case, so match case-insensitively with anchored regexes.
        // This is the fix for "tap Dancer → 0 results" (was an exact scalar match).
        if (artistType) {
            const craftPatterns = String(artistType)
                .split(',')
                .map((a) => a.trim())
                .filter(Boolean)
                .map((a) => new RegExp(`^${escapeRegex(a)}$`, 'i'));
            if (craftPatterns.length) query.artistTypes = { $in: craftPatterns };
        }

        // City — CSV slugs, alias-expanded (bangalore↔bengaluru …), anchored + CI so
        // it matches whichever spelling the record stored. Mirrors getEvents.
        if (city) {
            const cityPatterns = String(city)
                .split(',')
                .flatMap((c) => expandCityAliases(c))
                .map((c) => new RegExp(`^${escapeRegex(c)}$`, 'i'));
            if (cityPatterns.length) query['location.city'] = { $in: cityPatterns };
        }

        // Remote — the flag lives at location.isRemote (not a top-level remoteOnly).
        if (remote === 'true') {
            query['location.isRemote'] = true;
        }

        // Minimum pay — a gig qualifies if its fixed amount OR either end of a range
        // clears the floor, so range/negotiable gigs aren't dropped. Under $and.
        if (minPay !== undefined) {
            const floor = Number(minPay);
            if (Number.isFinite(floor) && floor > 0) {
                query.$and = [
                    ...(query.$and ?? []),
                    {
                        $or: [
                            { 'compensation.amount': { $gte: floor } },
                            { 'compensation.maxAmount': { $gte: floor } },
                            { 'compensation.minAmount': { $gte: floor } },
                        ],
                    },
                ];
            }
        }

        // Experience band — stored lowercase on both sides, so a plain $in.
        if (experience) {
            const levels = String(experience).split(',').map((e) => e.trim()).filter(Boolean);
            if (levels.length) query.experienceLevel = { $in: levels };
        }

        if (status) {
            query.status = status;
        } else {
            // Default to published if not specified
            query.status = 'published';
        }
        if (featured === 'true') {
            query.isFeatured = true;
        }

        // Sort — mirror the board's options. 'relevance' has no text score on a
        // plain find, so it falls back to newest. 'highestPay' sorts by the fixed
        // amount (a plain find can't coalesce amount/min/max; range gigs without
        // `amount` sink — a future aggregation could use $max of the three).
        const sortSpec: any =
            sort === 'highestPay'
                ? { 'compensation.amount': -1, publishedAt: -1 }
                : { publishedAt: -1, createdAt: -1 };

        const limit = Number(pageSize);
        const skip = (Number(page) - 1) * limit;

        const gigs = await Gig.find(query)
            .sort(sortSpec)
            .skip(skip)
            .limit(limit);

        const total = await Gig.countDocuments(query);

        // Per-viewer context: which of these gigs the signed-in viewer has saved, so
        // the board's save bookmark loads filled and persists across refetches. Route
        // is optionalAuth → guests get saved:false. Mirrors the SavedEvent hydration in
        // the events list (viewerContext.saved).
        const viewerId = (req as any).user?.id;
        const savedSet = new Set<string>();
        if (viewerId) {
            const gigIds = gigs.map((g) => g._id);
            const mySaves = await SavedGig.find({ userId: viewerId, gigId: { $in: gigIds } })
                .select('gigId')
                .lean();
            for (const sv of mySaves as any[]) savedSet.add(String(sv.gigId));
        }
        const data = gigs.map((g) => ({
            ...g.toObject(),
            viewerContext: { saved: viewerId ? savedSet.has(String(g._id)) : false },
        }));

        sendResponse(res, 200, {
            gigs: data,
            pagination: {
                page: Number(page),
                pageSize: limit,
                total,
                pages: Math.ceil(total / limit)
            }
        });
    } catch (err: any) {
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Get all gigs for an organizer (Dashboard)
// @route   GET /v1/organizers/me/gigs
// @access  Private (Organizer)
export const getOrganizerGigs = async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        // "me" route (behind `protect`) — resolve the organizer from the authed
        // user, never a client-supplied query param. Reading req.query.organizerId
        // both 400s the legitimate no-param call AND lets any authed user read
        // another organizer's gigs, including drafts (an IDOR). req.user is always
        // set here because `protect` runs first.
        const organizerId = req.user?.id || req.user?._id;

        if (!organizerId) {
            return sendResponse(res, 401, null, 'Not authorized');
        }

        // Honor the hub's ?status= tab filter (was ignored, so every gig showed
        // under Live AND Draft AND Closed at once). Map the 3 hub tabs onto the
        // full status enum so paused/expired gigs aren't hidden from every tab:
        // Live = published|paused, Closed = closed|expired, Draft = draft.
        const statusParam = typeof req.query.status === 'string' ? req.query.status : undefined;
        const STATUS_GROUPS: Record<string, string[]> = {
            published: ['published', 'paused'],
            closed: ['closed', 'expired'],
            draft: ['draft'],
        };
        const gigQuery: any = { organizerId };
        if (statusParam) {
            gigQuery.status = STATUS_GROUPS[statusParam]
                ? { $in: STATUS_GROUPS[statusParam] }
                : statusParam;
        }
        const gigs = await Gig.find(gigQuery).sort({ createdAt: -1 });

        // Discussion signals for the "Your work" cards: one query for every comment on
        // this organizer's gigs, tallied per gig (mirrors the client's buildThreads so
        // the card and the gig page can't disagree). Every gig here shares one owner.
        const gigIds = gigs.map((g) => g._id);
        const comments = gigIds.length
            ? await GigComment.find({ collectionType: 'gig', topicId: { $in: gigIds } })
                  .select('topicId parentId authorId')
                  .lean()
            : [];
        const discussionByGig = tallyGigDiscussions(comments as any[], organizerId);

        // Get stats for each gig
        const gigsWithStats = await Promise.all(gigs.map(async (gig) => {
            const stats = await GigStats.findOne({ gigId: gig._id });
            const counts = discussionByGig.get(String(gig._id)) ?? { discussionCount: 0, waitingCount: 0 };
            return {
                ...gig.toObject(),
                stats: stats ? stats.toObject() : null,
                discussionCount: counts.discussionCount,
                waitingCount: counts.waitingCount,
            };
        }));

        sendResponse(res, 200, {
            gigs: gigsWithStats,
            total: gigs.length
        });
    } catch (err: any) {
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Public list of an organizer's gigs for their company profile ("Now hiring").
//          Unlike GET /gigs this is NOT role-walled — a Creative Lead's open roles
//          show to every viewer (artist, client, CL, guest) identically. Published
//          only by default; drafts/paused are never exposed.
// @route   GET /v1/organizers/:organizerId/gigs
// @access  Public
const PUBLIC_GIG_STATUSES = ['published', 'closed', 'expired'];
export const getPublicOrganizerGigs = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { organizerId } = req.params;
        const { status, page = 1, pageSize = 20 } = req.query;

        if (!organizerId) {
            return sendResponse(res, 400, null, 'Organizer ID required');
        }

        const requested = typeof status === 'string' ? status : '';
        const query: any = {
            organizerId,
            status: PUBLIC_GIG_STATUSES.includes(requested) ? requested : 'published',
        };

        const limit = Number(pageSize);
        const skip = (Number(page) - 1) * limit;

        const gigs = await Gig.find(query)
            .sort({ publishedAt: -1, createdAt: -1 })
            .skip(skip)
            .limit(limit);

        const total = await Gig.countDocuments(query);

        sendResponse(res, 200, {
            gigs,
            pagination: {
                page: Number(page),
                pageSize: limit,
                total,
                pages: Math.ceil(total / limit)
            }
        });
    } catch (err: any) {
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Get applicants across ALL of the organizer's gigs (dashboard inbox / action queue)
// @route   GET /v1/organizers/me/applicants?status=&gigId=&limit=
// @access  Private (Organizer) — organizer resolved from the auth token, NOT a query param
export const getOrganizerApplicants = async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const organizerId = req.user?.id || req.user?._id;
        if (!organizerId) {
            return sendResponse(res, 401, null, 'Not authenticated');
        }

        const { status, gigId, limit } = req.query;

        // Resolve the organizer's gigs (optionally scoped to a single gig).
        const gigQuery: any = { organizerId };
        if (gigId) gigQuery._id = gigId;
        const gigs = await Gig.find(gigQuery).select('_id title');

        if (gigs.length === 0) {
            return sendResponse(res, 200, { applicants: [], total: 0 });
        }

        const titleById = new Map(gigs.map((g) => [String(g._id), (g as any).title]));

        const appQuery: any = { gigId: { $in: gigs.map((g) => g._id) } };
        if (status && typeof status === 'string') {
            appQuery.status = status;
        }

        const max = Math.min(Number(limit) || 20, 100);
        const applications = await GigApplication.find(appQuery)
            .sort({ appliedAt: -1, createdAt: -1 })
            .limit(max);

        const applicants = applications.map((app) => {
            const a = app.toObject() as any;
            return {
                _id: a._id,
                gigId: a.gigId,
                gigTitle: titleById.get(String(a.gigId)) ?? null,
                artistId: a.artistId,
                artistSnapshot: a.artistSnapshot,
                status: a.status,
                coverNote: a.coverNote,
                appliedAt: a.appliedAt,
            };
        });

        sendResponse(res, 200, { applicants, total: applicants.length });
    } catch (err: any) {
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Get single gig
// @route   GET /v1/gigs/:id
// @access  Public
export const getGigById = async (req: Request, res: Response, next: NextFunction) => {
    try {
        let gig = await Gig.findById(req.params.id);
        if (!gig) {
            return sendResponse(res, 404, null, 'Gig not found');
        }

        // Populate organizer details from User collection if possible
        // We cast to any because we want to check if population worked
        await gig.populate('organizerId', 'displayName profileImageUrl cached kycStatus testimonials');

        const organizer = gig.organizerId as any;

        let organizerSnapshot = gig.organizerSnapshot;

        // If we successfully populated the user, use fresh data
        if (organizer && organizer._id) {
            // Trust signal — count of the organizer's live gigs (mirrors
            // getOrganizerStats). Surfaced on the gig-detail producer card as
            // "N gigs hosted". Excludes drafts.
            const gigsHosted = await Gig.countDocuments({
                organizerId: organizer._id,
                status: { $in: ['published', 'closed', 'expired'] },
            });

            // Heal the brand name from the live `organizers` collection: the stored
            // snapshot froze it at post time (and legacy posts stored the "TBD"
            // sentinel). Prefer live → real stored name → "" (never "TBD", which the
            // producer card would otherwise render literally as the brand).
            const freshOrgName = await organizationName(organizer._id);
            const storedOrgName = organizerSnapshot.organizationName;
            organizerSnapshot = {
                displayName: organizer.displayName || organizerSnapshot.displayName,
                organizationName: freshOrgName || (storedOrgName && storedOrgName !== 'TBD' ? storedOrgName : ''),
                profileImageUrl: organizer.profileImageUrl || organizerSnapshot.profileImageUrl,
                rating: organizer.cached?.averageRating || organizerSnapshot.rating,
                testimonials: organizer.testimonials || organizerSnapshot.testimonials || [],
                // Dynamic properties not in the schema interface, added for the response.
                gigsHosted,
                isVerified: organizer.kycStatus === 'approved',
            } as any;
        } else {
            // Fallback if population fails or user deleted
            // @ts-ignore
            organizerSnapshot.isVerified = false;
        }

        // Check req.user which is populated by optionalAuth
        const user = (req as AuthRequest).user;
        const isOwner = user && organizer && organizer._id && user.id === organizer._id.toString();

        // Increment views (fire and forget / async) if the viewer is not the owner
        if (!isOwner) {
            GigStats.findOneAndUpdate(
                { gigId: gig._id },
                { $inc: { views: 1 }, $set: { lastViewedAt: new Date() } }
            ).exec();
        }

        // Fetch Stats
        const stats = await GigStats.findOne({ gigId: gig._id });

        let viewerContext = null;
        // Check for viewer context (if artist)
        console.log('[getGigById] optionalAuth user:', user ? { id: user.id, role: user.role } : 'NO USER (token missing or invalid)');
        console.log('[getGigById] Authorization header present:', !!req.headers.authorization);
        if (user) {
            // Surface the artist's application OUTCOME (not just "applied") plus
            // their saved state, so the detail can show shortlisted/hired and the
            // bookmark starts correct (Gig-QA blockers #2 + #7). Previously only
            // hasApplied was returned, so the detail could not show an outcome and
            // the bookmark always started empty (then un-saved itself on first tap).
            const application = await GigApplication.findOne({ gigId: gig._id, artistId: user.id })
                .select('status')
                .lean();
            const savedExists = await SavedGig.exists({ gigId: gig._id, userId: user.id });
            const appStatus = (application as any)?.status ?? null; // applied | shortlisted | rejected | hired
            viewerContext = {
                hasApplied: !!application,
                applicationStatus: appStatus,
                shortlisted: appStatus === 'shortlisted',
                hired: appStatus === 'hired',
                saved: !!savedExists,
            };
        }

        // Construct response object
        const responseData = {
            ...gig.toObject(),
            organizerSnapshot, // Override with fresh/enhanced snapshot
            stats: stats ? stats.toObject() : null,
            viewerContext
        };

        sendResponse(res, 200, responseData);
    } catch (err: any) {
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Create new gig
// @route   POST /v1/gigs
// @access  Private (Organizer)
export const createGig = async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        // Basic validation could be done here or middleware (Zod)
        // For now assuming body matches schema roughly
        const { title, description, type, location, schedule, compensation, applicationDeadline } = req.body;

        // TODO: Use Organizer snapshot from Auth User Profile
        const organizerId = req.user.id;
        // Three-role wall: stamp the poster's tier — decides who sees/applies to this gig.
        const posterRole = posterRoleFor(normalizeRole(req.user.role));
        // The brand/organization name lives on the Organizer doc (shared DB), not
        // on the User doc or in the JWT — so resolve it from the `organizers`
        // collection. Empty string (not "TBD") when unset, so the UI falls back to
        // displayName instead of rendering a sentinel as the brand.
        const resolvedOrgName = await organizationName(organizerId);
        const organizerSnapshot = {
            displayName: req.user.displayName || req.user.name || 'Organizer',
            organizationName: resolvedOrgName || '',
            profileImageUrl: req.user.profileImageUrl || '',
            rating: 0, // Default or fetch
            testimonials: (req.user as any)?.testimonials || []
        };

        // Best-effort geocode the venue → location.geo (Nominatim, keyless).
        // Never blocks a post — resolves null on any failure, gig saves anyway.
        if (req.body.location && (req.body.location.address || req.body.location.city)) {
            const geo = await geocodeLocation(req.body.location);
            if (geo) req.body.location.geo = geo;
        }

        const newGig = await Gig.create({
            ...pickPosterFields(req.body),
            organizerId,
            posterRole,
            organizerSnapshot,
            // The board sorts by this. Always set here, never taken from the request.
            publishedAt: req.body.status === 'published' ? new Date() : undefined,
            createdAt: new Date(),
            updatedAt: new Date()
        });

        // Create Initial Stats
        await GigStats.create({
            gigId: newGig._id
        });

        // Notify the organizer's followers when a Creative Lead publishes a gig
        // on creation. Client-posted gigs don't fan out (the Follow feature is
        // Creative-Lead-only). Fire-and-forget; never blocks or fails the create.
        if (newGig.status === 'published' && newGig.posterRole === 'creative_lead') {
            notifyFollowersOfPost({
                organizerId: String(organizerId),
                kind: 'gig',
                entityId: String(newGig._id),
                title: newGig.title,
                actorName: followActorName(organizerSnapshot),
            });
        }

        sendResponse(res, 201, newGig, 'Gig created successfully');
    } catch (err: any) {
        console.error(err);
        sendResponse(res, 400, null, 'Validation Error', [{ message: err.message }]);
    }
};

// @desc    Apply to a gig
// @route   POST /v1/gigs/:id/apply
// @access  Private (Artist)
export const applyToGig = async (req: AuthRequest, res: Response, next: NextFunction) => {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        const { coverNote, portfolioLinks } = req.body;
        const gigId = req.params.id;
        const artistId = req.user.id;

        const gig = await Gig.findById(gigId).session(session);
        if (!gig) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 404, null, 'Gig not found');
        }

        if (gig.status !== 'published') {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 400, null, 'Gig is not accepting applications');
        }

        // B4 — the owner can pause NEW applications without closing the gig or
        // losing the pipeline (the "Pause applications" toggle in the ⋯ sheet).
        if (gig.applicationsPaused) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 400, null, 'Applications are paused for this gig');
        }

        // Three-role wall: artist -> creative_lead posts; creative_lead -> client posts.
        // Server-side enforcement — hiding posts in the feed is not a guard.
        if (!canApply(normalizeRole(req.user.role), gig.posterRole)) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 403, null, 'Your role cannot apply to this gig');
        }

        // Check Deadline — a deadline is a calendar DAY; keep applications open
        // through the end of that day Anywhere-on-Earth so no applicant's own
        // local day is cut short (backstop for the client's per-viewer gate).
        if (isApplicationDeadlinePassed(gig.applicationDeadline)) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 400, null, 'Application deadline has passed');
        }

        // Check Max Applications
        if (gig.maxApplications) {
            // We use GigStats for quick check, or count documents. 
            // Counting documents is safer within transaction to avoid race conditions on the counter specific logic, 
            // but relying on GigStats is faster if we trust it. 
            // Let's count actual applications to be safe strictly.
            const currentCount = await GigApplication.countDocuments({ gigId }).session(session);
            if (currentCount >= gig.maxApplications) {
                await session.abortTransaction();
                session.endSession();
                return sendResponse(res, 400, null, 'Maximum applications reached');
            }
        }

        // Check existing application
        const existingApp = await GigApplication.findOne({ gigId, artistId }).session(session);
        if (existingApp) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 400, null, 'Already applied');
        }
        // B1 — capture location + top specialities for the applicant card. The
        // JWT (req.user) carries primaryCity but not skills, so read the User
        // mirror once; cached.primaryCity is authoritative, JWT is the fallback.
        const applicantDoc: any = await User.findById(artistId)
            .select('skills cached.primaryCity experienceLevel dateOfBirth')
            .lean();

        if (isAdultOnly(gig) && !isAdult(applicantDoc?.dateOfBirth)) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 403, null, applicantDoc?.dateOfBirth
                ? 'This gig is for artists aged 18 and over'
                : 'This gig is for artists aged 18 and over. Your profile has no date of birth, so contact support to add it');
        }

        const extras = artistSnapshotExtras(applicantDoc, req.user.primaryCity);

        // Create Application
        const artistSnapshot = {
            displayName: req.user.displayName || req.user.name || 'Artist',
            artistType: req.user.artistType || 'General',
            profileImageUrl: req.user.profileImageUrl || '',
            rating: req.user.rating || 0,
            ...extras,
        };

        const application = await GigApplication.create([{
            gigId,
            artistId,
            artistSnapshot,
            coverNote,
            portfolioLinks,
            status: 'applied'
        }], { session });

        // Update Stats
        await GigStats.findOneAndUpdate(
            { gigId },
            { $inc: { applications: 1 } },
            { session }
        );

        await session.commitTransaction();
        session.endSession();

        // Emit event for notification system (fire-and-forget)
        notificationEvents.emitGigApplicationReceived({
            gigId: gigId,
            applicationId: application[0]._id.toString(),
            gigOwnerId: gig.organizerId.toString(),
            applicantId: artistId,
            gigTitle: gig.title,
        });

        sendResponse(res, 200, application[0], 'Application submitted');

    } catch (err: any) {
        await session.abortTransaction();
        session.endSession();

        if (err.code === 11000) {
            return sendResponse(res, 400, null, 'Already applied');
        }
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Get applications for a gig
// @route   GET /v1/organizers/me/gigs/:gigId/applications
// @access  Private (Organizer)
export const getGigApplications = async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const { gigId } = req.params;
        const organizerId = req.user.id;

        const gig = await Gig.findById(gigId);
        if (!gig) {
            return sendResponse(res, 404, null, 'Gig not found');
        }

        if (gig.organizerId.toString() !== organizerId) {
            return sendResponse(res, 403, null, 'Not authorized to view applications for this gig');
        }

        const applications: any[] = await GigApplication.find({ gigId }).sort({ appliedAt: -1 }).lean();

        // B1 lazy backfill — applications made before the snapshot carried
        // location/skills get them filled from the current User mirror on read,
        // so card D renders without a migration. One batched lookup, response-only
        // (not persisted); new applications already carry the fields and skip this.
        const needsFill = applications.filter(
            (a) => !a.artistSnapshot?.primaryCity ||
                   !(a.artistSnapshot?.specialities && a.artistSnapshot.specialities.length)
        );
        if (needsFill.length > 0) {
            const ids = [...new Set(needsFill.map((a) => String(a.artistId)))];
            const users = await User.find({ _id: { $in: ids } })
                .select('skills cached.primaryCity experienceLevel')
                .lean();
            const byId = new Map(users.map((u: any) => [String(u._id), u]));
            for (const a of applications) {
                const u = byId.get(String(a.artistId));
                if (!u) continue;
                const extras = artistSnapshotExtras(u);
                const snap = (a.artistSnapshot = a.artistSnapshot || {});
                if (!snap.primaryCity && extras.primaryCity) snap.primaryCity = extras.primaryCity;
                if (!(snap.specialities && snap.specialities.length) && extras.specialities) {
                    snap.specialities = extras.specialities;
                }
                if (!snap.experienceLevel && extras.experienceLevel) snap.experienceLevel = extras.experienceLevel;
            }
        }

        sendResponse(res, 200, applications);
    } catch (err: any) {
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Update application status
// @route   PATCH /v1/applications/:applicationId/status
// @access  Private (Organizer)
export const updateApplicationStatus = async (req: AuthRequest, res: Response, next: NextFunction) => {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        const { applicationId } = req.params;
        const { status } = req.body;
        const organizerId = req.user.id;

        const application = await GigApplication.findById(applicationId).session(session);
        if (!application) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 404, null, 'Application not found');
        }

        const gig = await Gig.findById(application.gigId).session(session);
        if (!gig) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 404, null, 'Associated Gig not found');
        }

        if (gig.organizerId.toString() !== organizerId) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 403, null, 'Not authorized to manage this application');
        }

        // State Machine validation
        const validTransitions: any = {
            'applied': ['shortlisted', 'rejected'],
            'shortlisted': ['hired', 'rejected'],
            // 'rejected' -> 'applied' makes "Pass" reversible: the hub dims a
            // passed applicant and offers Undo, which returns them to the pool.
            // No stat restore needed — 'applied' is not a counted stat, and a
            // reject only ever decremented 'shortlisted' (which stays down; they
            // are no longer shortlisted). Reject -> shortlisted/hired stays blocked.
            'rejected': ['applied'],
            // 'hired' -> 'shortlisted' is the Remove-hire cascade: revoking a hire
            // DEMOTES the applicant back onto the shortlist (never a reject) and
            // reopens the freed slot (handled below). 'hired' has no other exit.
            'hired': ['shortlisted']
        };

        const currentStatus = application.status;
        const allowed = validTransitions[currentStatus];

        if (!allowed || !allowed.includes(status)) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 400, null, `Invalid status transition from ${currentStatus} to ${status}`);
        }

        const isRemoveHire = currentStatus === 'hired' && status === 'shortlisted';

        // B3 Remove-hire cascade guard: a hire can be removed on a live gig
        // (published / paused / closed-because-filled) but not on one that is
        // already over. An 'expired' gig is past its date, so reopening its slot
        // makes no sense — the owner should repost instead.
        if (isRemoveHire && gig.status === 'expired') {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 400, null, 'Cannot remove a hire on an expired gig');
        }

        // The nudity level can change after someone applied, so check again at hire.
        if (status === 'hired' && isAdultOnly(gig)) {
            const artist: any = await User.findById(application.artistId).select('dateOfBirth').lean();
            if (!isAdult(artist?.dateOfBirth)) {
                await session.abortTransaction();
                session.endSession();
                return sendResponse(res, 403, null, 'This gig is 18+ only, and this artist is under 18 or has no date of birth on NETSA');
            }
        }

        // Perform Update
        application.status = status;
        await application.save({ session });

        // Update Stats Logic
        // If transitioning to shortlisted: inc shortlisted
        // If transitioning to hired: inc hired, dec shortlisted (if coming from shortlisted) -- Wait, flow is applied -> shortlisted -> hired.
        // Spec says: applied -> shortlisted, applied -> rejected, shortlisted -> hired, shortlisted -> rejected.

        const statsUpdate: any = {};

        if (status === 'shortlisted') {
            statsUpdate.$inc = { shortlisted: 1 };
            // Remove-hire cascade: coming back from 'hired' also releases the hire
            // counter so the organizer's "artists hired" aggregate stays truthful.
            if (currentStatus === 'hired') {
                statsUpdate.$inc.hired = -1;
            }
        } else if (status === 'hired') {
            statsUpdate.$inc = { hired: 1 };
            // If it was shortlisted before, should we decrement shortlisted? 
            // Usually 'shortlisted' count means "Currently Shortlisted". 
            // So if it moves to hired, it is no longer just shortlisted.
            if (currentStatus === 'shortlisted') {
                statsUpdate.$inc.shortlisted = -1;
            }
        } else if (status === 'rejected') {
            // If rejected from shortlisted, decrement shortlisted
            if (currentStatus === 'shortlisted') {
                statsUpdate.$inc = { shortlisted: -1 };
            }
        }

        if (Object.keys(statsUpdate).length > 0) {
            await GigStats.findOneAndUpdate(
                { gigId: gig._id },
                statsUpdate,
                { session }
            );
        }

        // B3 Remove-hire cascade: removing a hire frees a slot, so a gig that had
        // closed once it filled is reopened for applications. (Auto-close when
        // filled arrives in B4; this is its forward-compatible inverse.) 'expired'
        // is guarded above; 'published' / 'paused' / 'draft' are left untouched.
        if (isRemoveHire && gig.status === 'closed') {
            gig.status = 'published';
            await gig.save({ session });
        }

        // B4 Auto-close when filled: hiring the final slot closes a gig that opted
        // in (the ⋯ "Auto-close when filled" toggle, default on). This is the
        // forward counterpart of the remove-hire reopen above. Slots come from
        // headcount (v2.2) with maxApplications as the legacy fallback; counting
        // hired docs in-session is authoritative (the GigStats counter is a mirror).
        if (status === 'hired' && gig.autoCloseWhenFilled !== false && gig.status === 'published') {
            const slots = gig.headcount ?? gig.maxApplications;
            if (slots && slots > 0) {
                const hiredCount = await GigApplication.countDocuments({ gigId: gig._id, status: 'hired' }).session(session);
                if (hiredCount >= slots) {
                    gig.status = 'closed';
                    await gig.save({ session });
                }
            }
        }

        // TODO(payments): once advance / instant-split exists, a removed hire must
        // trigger the refund/reversal path here. Payments are 0% built today (no
        // escrow — see netsa-contracts-disabled), so there is nothing to undo yet.

        await session.commitTransaction();
        session.endSession();

        // Emit event for notification system (fire-and-forget)
        notificationEvents.emitGigApplicationStatusChanged({
            gigId: gig._id.toString(),
            applicationId: applicationId,
            applicantId: application.artistId.toString(),
            gigOwnerId: organizerId,
            gigTitle: gig.title,
            oldStatus: currentStatus as any,
            newStatus: status as any,
        });

        sendResponse(res, 200, application, 'Application status updated');

    } catch (err: any) {
        await session.abortTransaction();
        session.endSession();
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Get user's applications
// @route   GET /v1/users/me/gig-applications
// @access  Private (Artist)
export const getUserApplications = async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const artistId = req.user.id;

        // Honor ?status= (was ignored, so the artist-home "Hired" tab —
        // useUpcoming calls this with status=hired — showed EVERY application as
        // "Confirmed"). Also honor ?limit=.
        const statusParam = typeof req.query.status === 'string' ? req.query.status : undefined;
        const appQuery: any = { artistId };
        if (statusParam) appQuery.status = statusParam;

        let query = GigApplication.find(appQuery)
            .sort({ appliedAt: -1 })
            .populate('gigId', 'title organizerSnapshot compensation location schedule status applicationDeadline');
        // Populating specific fields of Gig

        const limitParam = Number(req.query.limit);
        if (Number.isFinite(limitParam) && limitParam > 0) {
            query = query.limit(limitParam);
        }

        const applications = await query;

        sendResponse(res, 200, applications);
    } catch (err: any) {
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Save/Bookmark a gig
// @route   POST /v1/gigs/:id/save
// @access  Private
export const saveGig = async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const gigId = req.params.id;
        const userId = req.user.id;

        // Toggle logic or just Save? API says "Save". Usually toggle is better UX but let's stick to "Save"
        const existing = await SavedGig.findOne({ gigId, userId });

        if (existing) {
            // Unsaving if it exists (Toggle)
            await SavedGig.deleteOne({ _id: existing._id });
            // Update Stats
            await GigStats.findOneAndUpdate(
                { gigId },
                { $inc: { saves: -1 } }
            );
            return sendResponse(res, 200, { saved: false }, 'Gig removed from saved');
        }

        await SavedGig.create({
            userId,
            gigId
        });

        // Update Stats
        await GigStats.findOneAndUpdate(
            { gigId },
            { $inc: { saves: 1 } }
        );

        sendResponse(res, 200, { saved: true }, 'Gig saved');

    } catch (err: any) {
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};
// @desc    Update gig
// @route   PATCH /v1/gigs/:id
// @access  Private (Organizer)
export const updateGig = async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const gigId = req.params.id;
        const organizerId = req.user.id; // From auth middleware

        let gig = await Gig.findById(gigId);

        if (!gig) {
            return sendResponse(res, 404, null, 'Gig not found');
        }

        // Verify ownership
        if (gig.organizerId.toString() !== organizerId) {
            return sendResponse(res, 403, null, 'Not authorized to update this gig');
        }

        const changes = pickPosterFields(req.body);

        // Re-geocode when the location is part of this update (best-effort).
        if (changes.location && (changes.location.address || changes.location.city)) {
            const geo = await geocodeLocation(changes.location);
            if (geo) changes.location.geo = geo;
        }

        // Capture the pre-update status so we only fan out on the draft→published
        // transition (first publish), not on edits to an already-published gig.
        const wasPublished = gig.status === 'published';

        // First publish sets the date the board sorts by; later edits and reopening
        // keep it. Gigs that went live before this existed get their posting date,
        // so an edit doesn't move them to the top.
        if (changes.status === 'published' && !gig.publishedAt) {
            changes.publishedAt = gig.status === 'draft' ? new Date() : gig.createdAt;
        }

        const updatedGig = await Gig.findByIdAndUpdate(gigId, changes, {
            new: true,
            runValidators: true
        });

        // Notify the organizer's followers when a Creative Lead's draft gig is
        // published via update (client-posted gigs don't fan out).
        if (updatedGig && !wasPublished && updatedGig.status === 'published' && updatedGig.posterRole === 'creative_lead') {
            notifyFollowersOfPost({
                organizerId: String(organizerId),
                kind: 'gig',
                entityId: String(updatedGig._id),
                title: updatedGig.title,
                actorName: followActorName(updatedGig.organizerSnapshot),
            });
        }

        // Notify the artists who already applied when a PUBLISHED gig's material
        // details (date/pay/location/deadline) change — mirrors the gig.cancelled
        // applicant fan-out. Fire-and-forget: wrapped so a notify failure can
        // never turn a successful update into a 500.
        if (updatedGig && updatedGig.status === 'published') {
            try {
                const changedFields = materialGigChanges(gig.toObject(), updatedGig.toObject());
                if (changedFields.length > 0) {
                    const applications = await GigApplication.find({
                        gigId,
                        status: { $in: ['applied', 'shortlisted', 'hired'] }, // exclude 'rejected'
                    }).select('artistId');
                    const applicantIds = applications.map((app) => app.artistId.toString());
                    if (applicantIds.length > 0) {
                        notificationEvents.emitGigUpdated({
                            gigId,
                            gigOwnerId: String(organizerId),
                            gigTitle: updatedGig.title,
                            applicantIds,
                            changedFields,
                        });
                    }
                }
            } catch (notifyErr: any) {
                console.error('[updateGig] applicant notify failed (non-fatal):', notifyErr?.message || notifyErr);
            }
        }

        sendResponse(res, 200, updatedGig, 'Gig updated successfully');
    } catch (err: any) {
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Delete gig
// @route   DELETE /v1/gigs/:id
// @access  Private (Organizer)
export const deleteGig = async (req: AuthRequest, res: Response, next: NextFunction) => {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        const gigId = req.params.id;
        const organizerId = req.user.id;

        const gig = await Gig.findById(gigId).session(session);

        if (!gig) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 404, null, 'Gig not found');
        }

        // Verify ownership
        if (gig.organizerId.toString() !== organizerId) {
            await session.abortTransaction();
            session.endSession();
            return sendResponse(res, 403, null, 'Not authorized to delete this gig');
        }

        // Cascade Delete
        // 1. Get all applicant IDs before deleting applications (for notification)
        const applications = await GigApplication.find({ gigId }).session(session);
        const applicantIds = applications.map(app => app.artistId.toString());

        // 2. Delete Applications
        await GigApplication.deleteMany({ gigId }).session(session);

        // 3. Delete Stats
        await GigStats.deleteOne({ gigId }).session(session);

        // 4. Delete Saved Gigs
        await SavedGig.deleteMany({ gigId }).session(session);

        // 5. Delete Gig
        await Gig.deleteOne({ _id: gigId }).session(session);

        await session.commitTransaction();
        session.endSession();

        // Emit event for notification system (fire-and-forget)
        // Only notify if there were applicants
        if (applicantIds.length > 0) {
            notificationEvents.emitGigCancelled({
                gigId: gigId,
                gigOwnerId: organizerId,
                gigTitle: gig.title,
                applicantIds: applicantIds,
                cancellationReason: 'Gig deleted by organizer',
            });
        }

        sendResponse(res, 200, {}, 'Gig and related data deleted successfully');
    } catch (err: any) {
        await session.abortTransaction();
        session.endSession();
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Get user's saved gigs
// @route   GET /v1/users/me/saved-gigs
// @access  Private
export const getSavedGigs = async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        const userId = req.user.id;

        const savedGigs = await SavedGig.find({ userId })
            .populate('gigId', 'title type location schedule compensation applicationDeadline status organizerSnapshot')
            .sort({ savedAt: -1 })
            .lean();

        // Format response to include gig details
        const formattedSavedGigs = savedGigs.map((saved: any) => ({
            ...saved,
            gigDetails: saved.gigId,
            gigId: saved.gigId?._id
        }));

        sendResponse(res, 200, formattedSavedGigs, 'OK');

    } catch (err: any) {
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};

// @desc    Get organizer stats (for trust card)
// @route   GET /v1/users/:userId/organizer-stats
// @access  Public
export const getOrganizerStats = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { userId } = req.params;

        if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
            return sendResponse(res, 400, null, 'Valid user ID required');
        }

        // Count gigs hosted by this organizer (published, closed, or expired)
        const gigsHosted = await Gig.countDocuments({
            organizerId: userId,
            status: { $in: ['published', 'closed', 'expired'] }
        });

        // Count total artists hired across all gigs
        const hiredCount = await GigApplication.countDocuments({
            status: 'hired'
        }).then(async () => {
            // Get gigs by this organizer
            const organizerGigs = await Gig.find({ organizerId: userId }).select('_id');
            const gigIds = organizerGigs.map(g => g._id);
            return GigApplication.countDocuments({ gigId: { $in: gigIds }, status: 'hired' });
        });

        sendResponse(res, 200, {
            gigsHosted,
            totalArtistsHired: hiredCount,
        });
    } catch (err: any) {
        console.error(err);
        sendResponse(res, 500, null, 'Server Error', [{ message: err.message }]);
    }
};
