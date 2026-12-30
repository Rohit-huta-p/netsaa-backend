/**
 * Detects whether a gig's *material* details changed across an update, for the
 * "edited published gig → notify applicants" bell (gig.updated).
 *
 * "Material" = the facts an applicant decided to apply on: date (schedule),
 * pay (compensation), location, application deadline, and a model gig's nudity
 * level. A title/description tweak is deliberately NOT material.
 *
 * The comparison must absorb benign noise so a plain re-save never bells
 * applicants. `findByIdAndUpdate` replaces nested objects wholesale (key order
 * and subdocument `_id`s can differ), and updateGig re-geocodes
 * `location.geo` on every request that carries a location — so a naive
 * `JSON.stringify(a) !== JSON.stringify(b)` would report phantom changes.
 * `canonicalize` neutralizes all of that: Mongoose docs → plain objects, Dates
 * → their instant, object keys sorted, and the volatile/derived keys `_id` and
 * `geo` dropped.
 *
 * Pure: no DB, no side effects. Unit-tested in __tests__/gigMaterialChanges.test.ts.
 */

/** Material gig fields, each paired with the human label used in notification copy. */
export const GIG_MATERIAL_FIELDS: ReadonlyArray<{ key: string; label: string }> = [
    { key: 'schedule', label: 'date' },
    { key: 'compensation', label: 'pay' },
    { key: 'location', label: 'location' },
    { key: 'applicationDeadline', label: 'deadline' },
];

/** Keys that change on a benign re-save and must not count as a material change. */
const VOLATILE_KEYS = new Set(['_id', 'geo', '__v']);

/**
 * Normalize a value into a shape that compares equal iff it is semantically the
 * same: Mongoose docs/subdocs are flattened, Dates reduce to their instant,
 * ObjectIds to their hex, object keys are sorted, and volatile keys are dropped.
 */
function canonicalize(value: any): any {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.getTime();
    // Mongoose subdocuments / documents → plain objects.
    if (value && typeof value.toObject === 'function') value = value.toObject();
    // Mongoose ObjectId (and Buffer-backed ids) → stable string.
    if (value && typeof value.toHexString === 'function') return value.toHexString();
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
        const out: Record<string, any> = {};
        for (const k of Object.keys(value).sort()) {
            if (VOLATILE_KEYS.has(k)) continue;
            out[k] = canonicalize(value[k]);
        }
        return out;
    }
    return value;
}

function canonicalJson(value: any): string {
    return JSON.stringify(canonicalize(value));
}

/** No level means None, so re-saving an older gig is not a change. */
const nudityLevel = (gig: any): string => gig.modelDetails?.nudityLevel || 'None';

/**
 * Compare a gig's material fields before vs after an update.
 * @returns the human labels of the fields that actually changed, in field
 *          order (empty array = no material change → emit nothing).
 */
export function materialGigChanges(before: any, after: any): string[] {
    if (!before || !after) return [];
    const changed = GIG_MATERIAL_FIELDS
        .filter(({ key }) => canonicalJson(before[key]) !== canonicalJson(after[key]))
        .map(({ label }) => label);
    if (nudityLevel(before) !== nudityLevel(after)) changed.push('nudity level');
    return changed;
}
