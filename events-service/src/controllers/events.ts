import { Request, Response, NextFunction } from 'express';
import Event from '../models/Event';
import SavedEvent from '../models/SavedEvent';
import EventRegistration from '../models/EventRegistration';
import WaitlistEntry from '../models/WaitlistEntry';
import EventComment from '../models/EventComment';
import User from '../models/User';
import { AuthRequest } from '../middleware/auth';
import EventTicketType from '../models/EventTicketType';
import EventReservation from '../models/EventReservation';
import EventStats from '../models/EventStats';
import { shouldRevealMeetingLink } from '../utils/meetingLinkReveal';
import { scheduleEventReminders } from '../services/reminderScheduler';
import { mapComposerToEventDoc, buildComposerUpdate, isComposerPatch } from '../services/composerMapping';
import { waitlistEnabled } from '../services/waitlistService';
import { notifyFollowersOfPost } from '../services/followNotify.client';
import { requestMediaCleanup, diffRemovedEventMedia, mediaRefs } from '../services/mediaCleanup.client';
import { isCreativeLeadRole } from '../utils/posterRole';
import { organizationName } from '../utils/organizer';
import { escapeRegex } from '../utils/escapeRegex';
import { expandCityAliases } from '../utils/cityAliases';

// Best display name for the "X just posted an event" follower notification —
// prefer the organization/brand name, fall back to the host's display name.
const followActorNameFromUser = (u: any): string | undefined => {
  if (!u) return undefined;
  return u.organizationName || u.displayName || u.name || undefined;
};

// @desc    Get all events with filters
// @route   GET /api/grow/events
// @access  Public
export const getEvents = async (req: Request, res: Response, next: NextFunction) => {
  console.log("getting events...")
  try {
    const {
      q,
      eventType,
      city,
      status,
      skillLevel,
      isFeatured,
      category,
      organizerId,
      format,
      mode,
      startsAfter,
      startsBefore,
      sort,
      page = 1,
      limit = 20,
    } = req.query;

    const query: any = {};

    // Event type — comma-separated → any-of match (multi-select event-type
    // filter). Mirrors `category` below so the board's searchable multi-select
    // filters across ALL pages, not just the loaded one. A single value still
    // matches exactly (split yields a one-element $in).
    if (eventType) query.eventType = { $in: String(eventType).split(',').filter(Boolean) };
    // City — comma-separated → any-of match (multi-select location filter). Stored
    // city is free-text Title Case (e.g. "Pune") while the board sends lowercase
    // slugs, so an exact match missed everything — use a case-insensitive regex.
    // expandCityAliases also maps a slug to its alternate spellings (e.g.
    // 'bangalore' → ['bangalore','bengaluru']), so a record stored under either
    // name matches; it trims and drops blanks, so a single value still matches
    // (a one-element $in).
    if (city) {
      const cityPatterns = String(city)
        .split(',')
        .flatMap((c) => expandCityAliases(c))
        .map((c) => new RegExp(`^${escapeRegex(c)}$`, 'i'));
      if (cityPatterns.length) query['location.city'] = { $in: cityPatterns };
    }
    if (status) query.status = status;
    else query.status = 'live'; // Default to live (published) events only
    if (skillLevel) query.skillLevel = skillLevel;
    if (isFeatured) query.isFeatured = isFeatured === 'true';
    // Category — comma-separated craft slugs → any-of match.
    // Case-insensitive regex handles mixed-case stored values. The $or arm also
    // matches via eligibleArtistTypes so that v4 events (whose category may have
    // been derived from topicTags rather than artist types) are still discoverable.
    if (category) {
      const cats = String(category).split(',').filter(Boolean);
      const CRAFT_ARTIST_TYPES: Record<string, string[]> = {
        dance:       ['dancer', 'choreographer'],
        music:       ['musician', 'singer', 'vocalist', 'dj', 'composer'],
        theatre:     ['actor', 'playwright', 'director'],
        modeling:    ['model'],
        photography: ['photographer'],
        comedy:      ['comedian'],
        film:        ['filmmaker', 'director'],
      };
      const artistTypePatterns = cats.flatMap(c =>
        (CRAFT_ARTIST_TYPES[c.toLowerCase()] ?? []).map(a => new RegExp(`^${escapeRegex(a)}$`, 'i'))
      );
      const categoryPatterns = cats.map(c => new RegExp(`^${escapeRegex(c)}$`, 'i'));
      query.$and = [
        ...(query.$and ?? []),
        {
          $or: [
            { category: { $in: categoryPatterns } },
            ...(artistTypePatterns.length > 0 ? [{ eligibleArtistTypes: { $in: artistTypePatterns } }] : []),
          ],
        },
      ];
    }
    // Public "more by organizer" — filter to a given organizer's events. Safe on
    // this optionalAuth route: status defaults to 'live', so drafts never leak.
    if (organizerId) query.organizerId = organizerId;
    // Format — in-person vs online (composer events set location.kind).
    if (format === 'in_person' || format === 'online') query['location.kind'] = format;
    // Price — free vs paid, via registrationMode.
    if (mode === 'free_rsvp' || mode === 'paid_ticket') query.registrationMode = mode;
    // When — date window on the event start (top-level startsAt on composer events).
    if (startsAfter || startsBefore) {
      query.startsAt = {};
      if (startsAfter) query.startsAt.$gte = new Date(String(startsAfter));
      if (startsBefore) query.startsAt.$lte = new Date(String(startsBefore));
    }
    // Free-text search — escaped, case-insensitive substring across the event's
    // text fields. Grouped under $and so it ANDs with the filters above (search
    // within the filtered set) and never collides with another top-level $or.
    if (q && typeof q === 'string' && q.trim()) {
      const rx = { $regex: escapeRegex(q.trim()), $options: 'i' };
      query.$and = [
        ...(query.$and ?? []),
        {
          $or: [
            { title: rx },
            { tagline: rx },
            { about: rx },
            { description: rx },
            { category: rx },
            { topicTags: rx },
            { skills: rx },
            { 'location.venueName': rx },
            { 'location.city': rx },
            { 'location.address': rx },
            { 'organizerSnapshot.name': rx },
            { 'organizerSnapshot.organizationName': rx },
            // Featured people (the composer's "Featuring" step → people[]): lets a
            // viewer find an event by the artist on it, e.g. "Sagar Bora". Mongo
            // matches the regex against any array element. Matches all people to
            // stay in parity with the detail page, which lists every person.
            { 'people.displayName': rx },
            { 'people.role': rx },
          ],
        },
      ];
    }

    const sortBy: any = {};
    if (sort === 'soonest') sortBy.startsAt = 1;
    else if (sort === 'newest') sortBy.publishedAt = -1;
    else if (sort === 'oldest') sortBy.publishedAt = 1;
    else sortBy.createdAt = -1;

    const skip = (Number(page) - 1) * Number(limit);

    const events = await Event.find(query)
      .sort(sortBy)
      .skip(skip)
      .limit(Number(limit));

    const total = await Event.countDocuments(query);

    const seatsMap = await seatsByEvent(events.map((e) => e._id));
    // viewerContext for the signed-in user (route uses optionalAuth) — lets list
    // cards show "you're going" + hydrate the saved (bookmark) state.
    const viewerId = (req as AuthRequest).user?.id || (req as AuthRequest).user?._id;
    const regByEvent: Record<string, string> = {};
    const savedSet = new Set<string>();
    if (viewerId) {
      const eventIds = events.map((e) => e._id);
      const myRegs = await EventRegistration.find({ userId: viewerId, eventId: { $in: eventIds }, status: { $ne: 'cancelled' } }).select('eventId status').lean();
      for (const r of myRegs as any[]) regByEvent[String(r.eventId)] = r.status;
      // Which of these events the viewer has saved — so list bookmarks render filled
      // and a save persists across refetches (previously always came back unsaved).
      const mySaves = await SavedEvent.find({ userId: viewerId, eventId: { $in: eventIds } }).select('eventId').lean();
      for (const sv of mySaves as any[]) savedSet.add(String(sv.eventId));
    }
    const data = events.map((e) => {
      const o = withLiveCapacity(e.toObject(), seatsMap[String(e._id)] ?? 0);
      const regStatus = regByEvent[String(e._id)];
      o.viewerContext = { hasRegistered: !!regStatus, registrationStatus: regStatus ?? null, saved: savedSet.has(String(e._id)) };
      return o;
    });

    res.status(200).json({
      meta: {
        status: 200,
        message: 'OK',
        total,
        page: Number(page),
        pages: Math.ceil(total / Number(limit)),
      },
      data,
      errors: [],
    });
  } catch (err) {
    res.status(500).json({
      meta: { status: 500, message: 'Server Error' },
      data: null,
      errors: [{ message: (err as Error).message }],
    });
  }
};



// @desc    Get all events for an organizer (Dashboard)
// @route   GET /api/grow/organizers/me/events
// @access  Private (Organizer)
export const getOrganizerEvents = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // "me" endpoint → derive from the authenticated user; keep query as a fallback for legacy callers.
    const organizerId = (req as AuthRequest).user?.id || (req as AuthRequest).user?._id || req.query.organizerId;

    if (!organizerId) {
      return res.status(400).json({
        meta: { status: 400, message: 'Organizer ID required' },
        data: null,
        errors: [{ message: 'Organizer ID is missing' }],
      });
    }

    // Fetch ALL events (drafts, published, etc.) sorted by newest
    const events = await Event.find({ organizerId }).sort({ createdAt: -1 });

    // Overlay the live seat count (same as getEvents/getEventById) so /posts and
    // the manage console agree — capacity.registeredCount is derived on read.
    const seatsMap = await seatsByEvent(events.map((e) => e._id));
    const data = events.map((e) => withLiveCapacity(e.toObject(), seatsMap[String(e._id)] ?? 0));

    res.status(200).json({
      meta: { status: 200, message: 'OK', total: events.length },
      data,
      errors: [],
    });
  } catch (err) {
    res.status(500).json({
      meta: { status: 500, message: 'Server Error' },
      data: null,
      errors: [{ message: (err as Error).message }],
    });
  }
};

// @desc    Get single event
// @route   GET /api/grow/events/:id
// @access  Public
/**
 * Live seat count (sum of quantity) for non-cancelled registrations, keyed by eventId.
 * capacity.registeredCount is derived on read — never trusted from the stored doc —
 * so availability stays correct regardless of how registrations are created/cancelled.
 */
async function seatsByEvent(eventIds: any[]): Promise<Record<string, number>> {
  if (!eventIds.length) return {};
  const agg = await EventRegistration.aggregate([
    { $match: { eventId: { $in: eventIds }, status: { $in: ['registered', 'attended'] } } },
    { $group: { _id: '$eventId', seats: { $sum: { $ifNull: ['$quantity', 1] } } } },
  ]);
  const map: Record<string, number> = {};
  for (const r of agg) map[String(r._id)] = r.seats;
  return map;
}

/** Overlay the live registeredCount onto capacity.total (the stored cap). */
function withLiveCapacity(eventObj: any, registeredCount: number): any {
  eventObj.capacity = {
    total: eventObj.capacity?.total ?? 0,
    registeredCount,
  };
  // Frontend reads event.pricing.{amount,refundPolicy}; the model stores ticketPrice (scalar)
  // + cancellationPolicy. Overlay so paid events don't render ₹0.
  eventObj.pricing = {
    amount: eventObj.ticketPrice ?? 0,
    currency: 'INR',
    refundPolicy: eventObj.cancellationPolicy ? 'custom' : 'flex_24h',
    refundCustomNote: eventObj.cancellationPolicy?.notes,
  };
  // Waitlist disabled (MVP) → never advertise it to the client, even for legacy events
  // whose stored allowWaitlist is still true. Reversible via EVENTS_WAITLIST_ENABLED.
  if (!waitlistEnabled()) eventObj.allowWaitlist = false;
  return eventObj;
}

export const getEventById = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const event = await Event.findById(req.params.id);
    if (!event) {
      return res.status(404).json({
        meta: { status: 404, message: 'Event not found' },
        data: null,
        errors: [{ message: 'Event not found' }],
      });
    }
    let viewerContext = null;
    // Check for viewer context if user is authenticated/identifiable
    // This requires check for optional auth if possible, or just check req.headers manually if optionalAuth is not applied?
    // Wait, route will have optionalAuth middleware so req.user will be populated.
    // I need to cast req to AuthRequest inside
    const user = (req as AuthRequest).user;

    if (user) {
      const [hasSaved, registration] = await Promise.all([
        SavedEvent.exists({ eventId: event._id, userId: user.id }),
        EventRegistration.findOne({ eventId: event._id, userId: user.id })
      ]);

      viewerContext = {
        hasSaved: !!hasSaved,
        hasRegistered: !!registration,
        registrationStatus: registration ? registration.status : null
      };
    }

    const seatsMap = await seatsByEvent([event._id]);
    const eventObj = withLiveCapacity(event.toObject(), seatsMap[String(event._id)] ?? 0);

    // Enrich organizerSnapshot from the organizer's live profile (avatar / verified / role).
    const organizer: any = await User.findById(event.organizerId).select('displayName profileImageUrl role kycStatus averageRating').lean();
    // Heal the brand name from the live `organizers` collection: the stored snapshot
    // froze it at create time as '' (req.user never carries organizationName). Prefer
    // live → stored → '' so the brand shows on detail reads without waiting on a backfill.
    const freshOrgName = await organizationName(event.organizerId);
    if (organizer) {
      eventObj.organizerSnapshot = {
        ...(eventObj.organizerSnapshot || {}),
        name: organizer.displayName || eventObj.organizerSnapshot?.name,
        avatar: organizer.profileImageUrl,
        verified: organizer.kycStatus === 'approved',
        role: organizer.role,
        rating: organizer.averageRating ?? eventObj.organizerSnapshot?.rating,
        organizationName: freshOrgName || eventObj.organizerSnapshot?.organizationName || '',
      };
    }

    // Waitlist count (waiting entries) — powers the O4 manage Waitlist tile.
    eventObj.waitlistCount = await WaitlistEntry.countDocuments({ eventId: event._id, status: 'waiting' });

    // Discussion comment count — powers the O4 manage Discussion tile.
    eventObj.discussionCount = await EventComment.countDocuments({ topicId: String(event._id), collectionType: 'event' });

    // ── Meeting-link reveal gate (D7) ──────────────────────────────────────────
    // Determine whether this viewer's registration qualifies them to see the link.
    const viewerRegistered = !!((req as AuthRequest).user) &&
      !!viewerContext &&
      ['registered', 'attended'].includes(viewerContext.registrationStatus ?? '');
    const revealed = shouldRevealMeetingLink(event, new Date(), viewerRegistered);
    eventObj.meetingLinkRevealed = revealed;
    if (!revealed && eventObj.location) {
      delete (eventObj.location as any).meetingLink;
    }
    // keepmeetingLinkRevealAt so the UI can render the countdown timer
    // ──────────────────────────────────────────────────────────────────────────

    res.status(200).json({
      meta: { status: 200, message: 'OK' },
      data: {
        ...eventObj,
        viewerContext
      },
      errors: [],
    });
  } catch (err) {
    res.status(500).json({
      meta: { status: 500, message: 'Server Error' },
      data: null,
      errors: [{ message: (err as Error).message }],
    });
  }
};

// @desc    Create new event
// @route   POST /v1/events
// @access  Private (any authenticated user)
export const createEvent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const b = req.body || {};
    const user = (req as AuthRequest).user;
    const userId = user?.id || user?._id;
    if (!userId) {
      return res.status(401).json({ meta: { status: 401, message: 'Not authorized' }, data: null, errors: [] });
    }

    // Brand/org name lives on the Organizer doc (shared DB), not User/JWT — resolve
    // it once from the `organizers` collection. '' (not a sentinel) when unset so the
    // UI falls back to the host's name. Reused for the snapshot write + follower notif.
    const resolvedOrgName = (await organizationName(userId)) || '';

    // Detect shape: new composer payload has `about`, `capacity`, `startsAt`, or `registrationMode`.
    // Legacy payload has `description` + `schedule` directly.
    const isNew =
      b.about !== undefined ||
      b.capacity !== undefined ||
      b.startsAt !== undefined ||
      b.registrationMode !== undefined;

    if (!isNew) {
      // ── LEGACY passthrough — keep old behavior for existing tests/callers ──
      // Legacy callers set the cap via `maxParticipants`; map it onto capacity.total
      // (the single source of truth) since the field itself is retired. A body with
      // `capacity` takes the new-composer path above, so here the only cap source is
      // maxParticipants.
      const { ticketTypes, maxParticipants: legacyMax, ...eventData } = b;
      const pricingMode = eventData.pricingMode || 'fixed';
      const legacyCapTotal = Number(legacyMax) || 0;

      let event: any;

      if (pricingMode === 'fixed') {
        event = await Event.create({
          ...eventData,
          organizerId: eventData.organizerId || userId,
          pricingMode: 'fixed',
          ticketPrice: eventData.ticketPrice || 0,
          capacity: { total: legacyCapTotal, registeredCount: 0 },
        });
      } else if (pricingMode === 'ticketed') {
        if (!ticketTypes || !Array.isArray(ticketTypes) || ticketTypes.length === 0) {
          throw new Error('Ticketed events must have at least one ticket type.');
        }
        event = await Event.create({
          ...eventData,
          organizerId: eventData.organizerId || userId,
          pricingMode: 'ticketed',
          ticketPrice: 0,
          capacity: { total: 0, registeredCount: 0 },
        });
        const ticketsToCreate = ticketTypes.map((t: any) => ({
          ...t,
          eventId: event._id,
          salesStartAt: t.salesStartAt || new Date(),
          salesEndAt: t.salesEndAt || event.registrationDeadline || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        }));
        await EventTicketType.insertMany(ticketsToCreate);
      } else {
        throw new Error('Invalid pricingMode. Must be "fixed" or "ticketed".');
      }

      // Legacy callers may create an event already published ('live') → notify
      // the host's followers, but only when the host is a Creative Lead.
      if (event.status === 'live' && isCreativeLeadRole(user?.role)) {
        notifyFollowersOfPost({
          organizerId: String(event.organizerId),
          kind: 'event',
          entityId: String(event._id),
          title: event.title,
          actorName: resolvedOrgName || followActorNameFromUser(user),
        });
      }

      return res.status(201).json({ meta: { status: 201, message: 'Event created' }, data: event, errors: [] });
    }

    // ── NEW composer shape (v3 + v4 "one form") → map to model ──
    // A date is required unless the host explicitly left the time to be announced.
    // Drafts are exempt: a half-finished event saved on leave may not have a date
    // yet (computeSchedule falls back to a placeholder, and the host picks the real
    // date before publishing via POST /events/:id/publish).
    const isDraft = b.status === 'draft';
    if (!isDraft && !b.startsAt && !b.timeTbd) {
      return res.status(400).json({ meta: { status: 400, message: 'Start time required' }, data: null, errors: [] });
    }

    // Mapping lives in a pure, unit-tested module (see services/composerMapping.ts).
    // It derives capacity.total and ticketPrice from spots[] (count-on-read,
    // money-from-spot) and persists the v4 embedded fields (spots, offers,
    // registration{door,questions}, people, lineup, bring, included, …).
    const { doc, scheduleReminders } = mapComposerToEventDoc(b, user, String(userId));
    // The sync mapper can only see req.user (no brand name); stamp the resolved
    // organizers-collection name onto the snapshot before persisting.
    if (doc.organizerSnapshot) doc.organizerSnapshot.organizationName = resolvedOrgName;
    const event = await Event.create(doc);

    // Composer publishes immediately as 'live' — schedule reminders when it has a real date.
    if (scheduleReminders) {
      await scheduleEventReminders(event._id);
    }

    // Notify the host's followers when a Creative Lead publishes an event live
    // on creation. Fire-and-forget; never blocks or fails the create.
    if (event.status === 'live' && isCreativeLeadRole(user?.role)) {
      notifyFollowersOfPost({
        organizerId: String(userId),
        kind: 'event',
        entityId: String(event._id),
        title: event.title,
        actorName: resolvedOrgName || followActorNameFromUser(user),
      });
    }

    return res.status(201).json({ meta: { status: 201, message: 'Event created' }, data: event, errors: [] });
  } catch (err) {
    return res.status(400).json({
      meta: { status: 400, message: 'Validation Error' },
      data: null,
      errors: [{ message: (err as Error).message }],
    });
  }
};

// Fields that the organizer is allowed to change via PATCH.
// Deliberately excludes: status, organizerId, pricing/ticketPrice, registrationMode,
// organizerSnapshot — those must go through dedicated endpoints or server-side logic.
const UPDATE_WHITELIST = new Set([
  'title', 'tagline', 'about', 'whatToExpect',
  'startsAt', 'endsAt', 'durationKind',
  'location', 'capacity', 'registrationDeadline',
  'allowWaitlist', 'waitlistAutoPromote',
  'visibility', 'discussionVisibility',
  'registrationClosed',
  'skills', 'topicTags',
  'agenda', 'media',
  'walkupsAllowed', 'maxGuestsPerRegistration', 'requiredAttendeeFields',
]);

// @desc    Update event
// @route   PATCH /api/grow/events/:id
// @access  Private (Organizer — owner only)
export const updateEvent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // 1. Load the event first so we can check ownership.
    const event = await Event.findById(req.params.id);
    if (!event) {
      return res.status(404).json({
        meta: { status: 404, message: 'Event not found' },
        data: null,
        errors: [{ message: 'Event not found' }],
      });
    }

    // 2. Ownership gate — only the host may edit.
    const userId = (req as AuthRequest).user?.id || (req as AuthRequest).user?._id;
    if (String(event.organizerId) !== String(userId)) {
      return res.status(403).json({
        meta: { status: 403, message: 'Not authorized' },
        data: null,
        errors: [{ message: 'Only the host can edit this event' }],
      });
    }

    // 3. Build the update.
    //    - A v4 composer (one-form) edit re-derives capacity/ticketPrice from spots,
    //      recomputes schedule from the dates, merges location and keeps description
    //      in sync with about (see services/composerMapping.ts).
    //    - Any other PATCH stays on the narrow field whitelist (single-field edits,
    //      legacy callers) and is copied verbatim.
    const update: Record<string, unknown> = isComposerPatch(req.body)
      ? buildComposerUpdate(req.body, event)
      : Object.keys(req.body).reduce((acc, key) => {
          if (UPDATE_WHITELIST.has(key)) acc[key] = req.body[key];
          return acc;
        }, {} as Record<string, unknown>);

    // 4. Apply the safe update.
    const updated = await Event.findByIdAndUpdate(
      req.params.id,
      { $set: update },
      { new: true, runValidators: true },
    );

    // Fire-and-forget: delete S3/Mux media this edit removed or replaced.
    if ('media' in update) {
      requestMediaCleanup(diffRemovedEventMedia((event.media as any[]) || [], ((update as any).media as any[]) || []));
    }

    res.status(200).json({
      meta: { status: 200, message: 'OK' },
      data: updated,
      errors: [],
    });
  } catch (err) {
    res.status(400).json({
      meta: { status: 400, message: 'Validation Error' },
      data: null,
      errors: [{ message: (err as Error).message }],
    });
  }
};

// @desc    Delete event
// @route   DELETE /api/grow/events/:id
// @access  Private (Organizer)


// @desc    Delete event
// @route   DELETE /api/grow/events/:id
// @access  Private (Organizer)
export const deleteEvent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const event = await Event.findById(req.params.id);

    if (!event) {
      return res.status(404).json({
        meta: { status: 404, message: 'Event not found' },
        data: null,
        errors: [{ message: 'Event not found' }],
      });
    }

    // Ownership gate — only the host may delete (and trigger the cascade below).
    const userId = (req as AuthRequest).user?.id || (req as AuthRequest).user?._id;
    if (String(event.organizerId) !== String(userId)) {
      return res.status(403).json({
        meta: { status: 403, message: 'Not authorized' },
        data: null,
        errors: [{ message: 'Only the host can delete this event' }],
      });
    }

    // Fire-and-forget: delete all of this event's media (S3 photos + Mux videos).
    requestMediaCleanup(mediaRefs((event.media as any[]) || []));

    // Cascading delete
    await Promise.all([
      EventTicketType.deleteMany({ eventId: event._id }),
      EventRegistration.deleteMany({ eventId: event._id }),
      EventReservation.deleteMany({ eventId: event._id }),
      SavedEvent.deleteMany({ eventId: event._id }),
      EventStats.deleteOne({ eventId: event._id })
    ]);

    await event.deleteOne();

    res.status(200).json({
      meta: { status: 200, message: 'Event deleted' },
      data: {},
      errors: [],
    });
  } catch (err) {
    res.status(500).json({
      meta: { status: 500, message: 'Server Error' },
      data: null,
      errors: [{ message: (err as Error).message }],
    });
  }
};

// @desc    Publish event
// @route   POST /api/grow/events/:id/publish
// @access  Private (Organizer)
export const publishEvent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const event = await Event.findById(req.params.id);
    if (!event) {
      return res.status(404).json({
        meta: { status: 404, message: 'Event not found' },
        data: null,
        errors: [{ message: 'Event not found' }],
      });
    }
    // Ownership gate — only the host may publish.
    const userId = (req as AuthRequest).user?.id || (req as AuthRequest).user?._id;
    if (String(event.organizerId) !== String(userId)) {
      return res.status(403).json({
        meta: { status: 403, message: 'Not authorized' },
        data: null,
        errors: [{ message: 'Only the host can publish this event' }],
      });
    }

    // Only fan out on the first publish (draft→live), not on a re-publish of an
    // already-live event.
    const wasLive = event.status === 'live';

    event.status = 'live';
    event.publishedAt = new Date();
    await event.save();

    // Enqueue reminder notifications for this newly-published event (idempotent).
    await scheduleEventReminders(event._id);

    // Notify the host's followers that a new event is live (Creative Leads only).
    if (!wasLive && isCreativeLeadRole((req as AuthRequest).user?.role)) {
      const actorOrgName = await organizationName(event.organizerId);
      notifyFollowersOfPost({
        organizerId: String(event.organizerId),
        kind: 'event',
        entityId: String(event._id),
        title: event.title,
        actorName: actorOrgName || followActorNameFromUser((req as AuthRequest).user),
      });
    }

    res.status(200).json({
      meta: { status: 200, message: 'Event published' },
      data: event,
      errors: [],
    });
  } catch (err) {
    res.status(500).json({
      meta: { status: 500, message: 'Server Error' },
      data: null,
      errors: [{ message: (err as Error).message }],
    });
  }
};

// @desc    Save/Unsave event
// @route   POST /api/grow/events/:id/save
// @access  Private
export const saveEvent = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const eventId = req.params.id;
    const userId = req.user.id;

    const existing = await SavedEvent.findOne({ eventId, userId });

    if (existing) {
      await SavedEvent.deleteOne({ _id: existing._id });
      return res.status(200).json({
        meta: { status: 200, message: 'Event removed from saved' },
        data: { saved: false },
        errors: []
      });
    }

    await SavedEvent.create({ userId, eventId });

    res.status(200).json({
      meta: { status: 200, message: 'Event saved' },
      data: { saved: true },
      errors: []
    });

  } catch (err) {
    res.status(500).json({
      meta: { status: 500, message: 'Server Error' },
      data: null,
      errors: [{ message: (err as Error).message }]
    });
  }
};

// @desc    Get user's saved events
// @route   GET /api/grow/users/me/saved-events
// @access  Private
export const getSavedEvents = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const userId = req.user.id;

    const savedEvents = await SavedEvent.find({ userId })
      .populate('eventId', 'title schedule location category eventType ticketPrice pricingMode capacity status organizerSnapshot')
      .sort({ savedAt: -1 })
      .lean();

    // Format response to include event details
    const formattedSavedEvents = savedEvents.map((saved: any) => ({
      ...saved,
      eventDetails: saved.eventId,
      eventId: saved.eventId?._id
    }));

    res.status(200).json({
      meta: { status: 200, message: 'OK', total: savedEvents.length },
      data: formattedSavedEvents,
      errors: []
    });

  } catch (err) {
    res.status(500).json({
      meta: { status: 500, message: 'Server Error' },
      data: null,
      errors: [{ message: (err as Error).message }]
    });
  }
};
