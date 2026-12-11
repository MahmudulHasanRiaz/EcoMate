import { createAuthClient } from "better-auth/react";
import {
  adminClient,
  emailOTPClient,
  organizationClient,
  phoneNumberClient,
  twoFactorClient,
} from "better-auth/client/plugins";

/**
 * Central Better Auth client (Phase 3 tenant cutover).
 *
 * NOTE: the client MUST come from "better-auth/react", not
 * "better-auth/client" — only the React client exposes `useSession()` /
 * `useListOrganizations()` / `useActiveOrganization()` as hooks. The
 * vanilla client exposes them as nanostores Atoms, which are not callable
 * from a component (and fail `tsc -b`).
 *
 * Same-origin by default: Caddy proxies `/api/better-auth/*` on the tenant
 * host to the central auth service, so the browser never talks to the
 * service directly and no CORS is involved. `VITE_BETTER_AUTH_URL` is an
 * escape hatch for local dev only — it must stay unset in deployed builds,
 * or sign-in bypasses the same-origin proxy (and the service's
 * trustedOrigins allowlist will reject the tenant host anyway).
 */
const origin =
  typeof window !== "undefined"
    ? window.location.origin
    : "http://localhost:5173";

export const authClient = createAuthClient({
  baseURL: import.meta.env.VITE_BETTER_AUTH_URL || origin,
  basePath: "/api/better-auth",
  plugins: [
    // Org switching (tenant = organization; one user, many orgs).
    organizationClient(),
    // Tenant-staff TOTP enrolment + challenge (D13).
    twoFactorClient(),
    // OTP login + OTP password reset (D7 flip, 2026-11-26):
    // `authClient.signIn.emailOtp()` / `authClient.emailOtp.*`.
    emailOTPClient(),
    // Phone OTP (login round 3): the UI is built and ready —
    // `authClient.phoneNumber.sendOtp()` /
    // `authClient.phoneNumber.verify()` (verify also creates the
    // session — `signIn.phoneNumber` is the password-based phone
    // sign-in, not the OTP one). The SERVER plugin + SMS gateway are
    // NOT wired yet, so these calls fail until then; the UI can never
    // render live meanwhile because `normalizeLoginMethods`
    // (admin + backend) forces phoneOtp off. When the gateway lands,
    // only the server plugin + that force-off need lifting — no UI work.
    phoneNumberClient(),
    // Impersonation stop (D8): `authClient.admin.stopImpersonating()`
    // restores the operator session from the `admin_session` cookie.
    adminClient(),
  ],
});

/** The BA session user, extended with the fields the admin shell reads. */
export type BaSessionUser = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string | null;
  /** TOTP enrolment state (twoFactor plugin). Absent until the first fetch. */
  twoFactorEnabled?: boolean;
  /** Central user id of the operator when this session is impersonated. */
  impersonatedBy?: string | null;
  [key: string]: unknown;
};
