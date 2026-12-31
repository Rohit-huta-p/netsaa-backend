import { registerSchema } from '../validators/register.dto';

// register.dto is the Zod schema the live email/password register route runs
// (controllers/auth.ts safeParses it and 400s on failure). These tests pin the
// Client-role lock (src/config/clientRole.ts, CLIENT_ROLE_ENABLED=false) and the
// legacy 'organizer' → creative_lead mapping that must survive it.
const baseUser = {
    displayName: 'Test User',
    email: 'test@example.com',
    password: 'secret123',
};

describe('registerSchema — Client role lock', () => {
    it('rejects role: "client" while the Client role is hidden', () => {
        const parsed = registerSchema.safeParse({ user: { ...baseUser, role: 'client' } });
        expect(parsed.success).toBe(false);
    });

    it('still maps legacy role: "organizer" → creative_lead', () => {
        const parsed = registerSchema.safeParse({ user: { ...baseUser, role: 'organizer' } });
        expect(parsed.success).toBe(true);
        if (parsed.success) expect(parsed.data.user.role).toBe('creative_lead');
    });

    it('defaults to artist when role is omitted', () => {
        const parsed = registerSchema.safeParse({ user: { ...baseUser } });
        expect(parsed.success).toBe(true);
        if (parsed.success) expect(parsed.data.user.role).toBe('artist');
    });

    it('accepts artist and creative_lead', () => {
        expect(registerSchema.safeParse({ user: { ...baseUser, role: 'artist' } }).success).toBe(true);
        expect(registerSchema.safeParse({ user: { ...baseUser, role: 'creative_lead' } }).success).toBe(
            true,
        );
    });
});
