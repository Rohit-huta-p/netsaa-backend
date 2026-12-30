/**
 * What a poster decides about their gig: everything the app's gig form sends, plus pause,
 * auto-close, close and reopen. The rest (who posted it, how they're shown, where it ranks)
 * is the server's to set. A new form field won't save until it's added here.
 */
export const POSTER_FIELDS = [
    'title', 'description', 'responsibilities', 'type', 'eventFunction', 'headcount', 'isUrgent',
    'artistTypes', 'requiredSkills', 'experienceLevel', 'minExperienceYears',
    'ageRange', 'genderPreference', 'heightRequirements', 'languagePreferences',
    'location', 'schedule', 'compensation', 'applicationDeadline', 'termsAndConditions',
    'musicDetails', 'modelDetails', 'visualDetails', 'crewDetails',
    'status', 'applicationsPaused', 'autoCloseWhenFilled',
];

export const pickPosterFields = (body: Record<string, any>): Record<string, any> =>
    Object.fromEntries(POSTER_FIELDS.filter((field) => field in body).map((field) => [field, body[field]]));
