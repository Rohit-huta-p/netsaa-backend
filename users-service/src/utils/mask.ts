/**
 * Masked forms for logs: enough to correlate a line with a user, never the
 * full address or number.
 */

/** "asha.rao@example.com" -> "a***@e***.com" */
export function maskEmail(email: string | null | undefined): string {
    if (!email) return '***';
    const at = email.lastIndexOf('@');
    if (at <= 0) return '***';
    const domain = email.slice(at + 1);
    const dot = domain.lastIndexOf('.');
    const tld = dot > 0 ? domain.slice(dot) : '';
    return `${email[0]}***@${domain[0] ?? ''}***${tld}`;
}
