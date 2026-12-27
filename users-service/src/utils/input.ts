/** Request-body fields read by the sign-in routes. */
export const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** One-time codes may arrive as a number. */
export const isCode = (value: unknown): value is string | number => isText(value) || typeof value === 'number';
