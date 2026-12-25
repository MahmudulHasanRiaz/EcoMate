import type { PlatformUser } from '../types';
import {
  isTwoFactorRequiredError,
  type BaClientError,
} from './ba-auth-errors';

/**
 * What the login page sees from `AuthProvider.login()`.
 *
 * The outcome carries NO token: Better Auth sessions are cookie-only.
 * A sign-in NEVER
 * carries recovery codes: codes are shown only at first MFA setup
 * or on explicit regenerate from the account page.
 */
export type LoginOutcome =
  | { kind: 'session'; user: PlatformUser }
  | { kind: 'mfa'; mfaSetupRequired: boolean };

/**
 * BA sign-in challenge detection.
 *
 * BA 1.7.28's twoFactor plugin answers a credential sign-in for a
 * TOTP-enabled user with `{ twoFactorRedirect: true }` (200); the auth
 * service throws FORBIDDEN `TWO_FACTOR_REQUIRED` on the social-callback
 * path. Either shape means "show the code step" — the flags survive as
 * console-side derivations (`mfaRequired` / `mfaSetupRequired`), because
 * BA returns no `mfaToken` and there is no login shim on platform-api.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isBaTwoFactorChallenge(
  data: unknown,
  error: BaClientError,
): boolean {
  if (isRecord(data) && data.twoFactorRedirect === true) return true;
  return isTwoFactorRequiredError(error);
}

/**
 * Forced MFA enrolment (survey §7.1): a signed-in
 * operator with TOTP off who is a SUPERADMIN must enroll before
 * entering the console. `mfaEnabled` / `role` come from `GET /auth/me`
 * (the platform-api shim), never from the BA session user.
 */
export function deriveMfaSetupRequired(me: {
  mfaEnabled?: boolean;
  mfaRequired?: boolean;
  role: string;
}): boolean {
  // Server is authoritative: /auth/me sends mfaRequired=false when
  // AUTH_SUPERADMIN_MFA_REQUIRED=false (staging), so an operator who
  // turned MFA off is never forced back into enrolment at login.
  // Absent/true keeps the forced-enrolment gate.
  return (
    me.mfaEnabled !== true &&
    me.role === 'SUPERADMIN' &&
    me.mfaRequired !== false
  );
}

/**
 * The login code step accepts a 6-digit TOTP code OR a recovery code
 * (`XXXX-XXXXX`). BA verifies them through different endpoints
 * (`verifyTotp` vs `verifyBackupCode`), and a wrong-endpoint attempt
 * counts toward the TOTP lockout — so the format decides, never a
 * try-one-then-the-other.
 */
export function isTotpCode(code: string): boolean {
  return /^\d{6}$/.test(code.trim());
}

/** Pull the raw secret out of a `otpauth://` URI for manual entry. */
export function extractTotpSecret(totpUri: string): string {
  try {
    return new URL(totpUri).searchParams.get('secret') ?? '';
  } catch {
    return '';
  }
}

/** Group a TOTP secret in 4s for display: `ABCD EFGH IJKL …`. */
export function groupSecret(secret: string): string {
  return secret.replace(/(.{4})(?=.)/g, '$1 ');
}
