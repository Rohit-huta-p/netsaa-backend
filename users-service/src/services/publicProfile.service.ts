/**
 * What GET /api/users/:id returns to anyone other than the account owner.
 *
 * Every field is picked by name, so a field added to a model stays private
 * until it is listed here. Key names and nesting match the owner's response.
 */

const USER_FIELDS = [
    '_id', 'id', 'role', 'displayName', 'profileImageUrl', 'coverImageUrl',
    'headline', 'bio', 'artistType', 'skills', 'languages', 'experience',
    'featured', 'gallery', 'galleryUrls', 'videoUrls', 'videoReels',
    'instagramHandle', 'youtubeUrl', 'spotifyUrl', 'soundcloudUrl', 'trustTier',
];
const CACHED_FIELDS = ['slug', 'featured', 'averageRating', 'totalReviews'];
const ARTIST_FIELDS = ['languages', 'specialities'];
const ORGANIZER_FIELDS = [
    'organizationName', 'organizerTypeCategory', 'organizationType', 'isCustomCategory',
    'customCategoryLabel', 'logoUrl', 'organizationWebsite', 'tagline', 'bio',
    'services', 'photos', 'yearsInBusiness', 'teamSize', 'instagramHandle',
];
const ORGANIZER_STATS_FIELDS = [
    'gigsPosted', 'eventsCreated', 'artistsHired', 'averageRating', 'totalReviews', 'responseRate',
];
const VERIFICATION_FIELDS = ['businessVerified', 'verificationLevel'];

type Plain = Record<string, any>;

const pick = (source: Plain, fields: string[]): Plain => {
    const picked: Plain = {};
    for (const field of fields) {
        if (source[field] !== undefined) picked[field] = source[field];
    }
    return picked;
};

// The attached artist / organizer records are Mongoose documents.
const toPlain = (doc: any): Plain => (typeof doc?.toObject === 'function' ? doc.toObject() : doc);

/** `user` is the plain user object with artistDetails / organizerDetails attached. */
export const toPublicProfile = (user: Plain): Plain => {
    const profile = pick(user, USER_FIELDS);
    const cached = pick(user.cached ?? {}, CACHED_FIELDS);

    // The city follows the "Show Location" privacy setting (on unless turned off).
    if (user.settings?.privacy?.showLocation !== false) {
        Object.assign(profile, pick(user, ['location']));
        Object.assign(cached, pick(user.cached ?? {}, ['primaryCity']));
    }
    profile.cached = cached;

    // Screens show a verified badge; they need the fact, not the date.
    profile.phoneVerified = !!user.phoneVerifiedAt;
    profile.emailVerified = !!user.emailVerifiedAt;

    if (user.artistDetails) {
        profile.artistDetails = pick(toPlain(user.artistDetails), ARTIST_FIELDS);
    }

    if (user.organizerDetails) {
        const organizer = toPlain(user.organizerDetails);
        const details = pick(organizer, ORGANIZER_FIELDS);
        if (organizer.organizerStats) {
            details.organizerStats = pick(organizer.organizerStats, ORGANIZER_STATS_FIELDS);
        }
        if (organizer.verification) {
            details.verification = pick(organizer.verification, VERIFICATION_FIELDS);
        }
        profile.organizerDetails = details;
    }

    return profile;
};
