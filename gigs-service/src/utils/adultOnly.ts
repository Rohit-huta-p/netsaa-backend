// Gigs with any nudity are for adults. The app labels them "18+ only" on the same
// rule; this is the check that enforces it.

const ADULT_AGE = 18;

/** Any nudity level above None makes a gig 18+. */
export function isAdultOnly(gig: { modelDetails?: any }): boolean {
    const level = gig.modelDetails?.nudityLevel;
    return !!level && level !== 'None';
}

/**
 * Worked out from the birth date each time, because a stored age or "minor" flag goes
 * stale. No birth date counts as not an adult: we can't tell, so the gate stays shut.
 */
export function isAdult(dateOfBirth?: Date | string | null, now: Date = new Date()): boolean {
    if (!dateOfBirth) return false;
    const turns18 = new Date(dateOfBirth);
    turns18.setUTCFullYear(turns18.getUTCFullYear() + ADULT_AGE);
    return turns18 <= now;
}
