// Client marketplace role — hidden / deferred (2026-12-05).
//
// While this is false, the backend refuses to put ANY account into role:'client':
//   • register    (validators/register.dto.ts)               → 400 at the DTO
//   • OTP signup   (modules/auth/controllers/otp.controller)  → 403, no account created
//   • role switch  (controllers/role.controller.ts)           → 400
// Existing client accounts (if any) keep working and can still switch OUT to
// Artist / Creative Lead.
//
// The frontend hides Client too: the welcome role picker omits it, Switch Role
// omits it, and client-signup.tsx redirects away. To reintroduce the Client role,
// flip this to `true` (plus the matching frontend flags) — or wire it to an env
// var such as `process.env.CLIENT_ROLE_ENABLED === 'true'` for a no-deploy toggle.
export const CLIENT_ROLE_ENABLED = false;
