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
export type MfaPolicy = 'required' | 'optional' | 'disabled';
export type TenantForcePolicy = MfaPolicy | 'inherit';

export function normalizeMfaPolicy(
  value: unknown,
  fallback: MfaPolicy = 'optional',
): MfaPolicy {
  return value === 'required' || value === 'optional' || value === 'disabled'
    ? value
    : fallback;
}
export function normalizeTenantForcePolicy(
  value: unknown,
): TenantForcePolicy {
  return value === 'required' || value === 'optional' || value === 'disabled'
    ? value
    : 'inherit';
}

export interface PlatformMfaPolicySettings {
  platform: Record<'SUPERADMIN' | 'BILLING' | 'SUPPORT' | 'READONLY', MfaPolicy>;
  tenantForce: { owner: TenantForcePolicy; admin: TenantForcePolicy };
  graceDays: number;
}

export const DEFAULT_PLATFORM_MFA_POLICY: PlatformMfaPolicySettings = {
  platform: {
    SUPERADMIN: 'required',
    BILLING: 'optional',
    SUPPORT: 'optional',
    READONLY: 'optional',
  },
  tenantForce: { owner: 'inherit', admin: 'inherit' },
  graceDays: 0,
};

/** Tolerate a missing/partial backend payload: every field defaults. */
export function normalizePlatformMfaPolicy(
  raw: unknown,
): PlatformMfaPolicySettings {
  const body = (raw ?? {}) as Record<string, any>;
  const platform = (body.platform ?? {}) as Record<string, unknown>;
  const tenantForce = (body.tenantForce ?? {}) as Record<string, unknown>;
  const grace = Number(body.graceDays);
  return {
    platform: {
      SUPERADMIN: normalizeMfaPolicy(platform.SUPERADMIN, 'required'),
      BILLING: normalizeMfaPolicy(platform.BILLING),
      SUPPORT: normalizeMfaPolicy(platform.SUPPORT),
      READONLY: normalizeMfaPolicy(platform.READONLY),
    },
    tenantForce: {
      owner: normalizeTenantForcePolicy(tenantForce.owner),
      admin: normalizeTenantForcePolicy(tenantForce.admin),
    },
    graceDays: Number.isFinite(grace) && grace >= 0 ? Math.floor(grace) : 0,
  };
}

export type MfaSetupState =
  | 'enrolled'
  | 'setup-required'
  | 'setup-optional'
  | 'none';

export interface MfaSetupDerivation {
  policy: MfaPolicy;
  enrolled: boolean;
  /** Show the enrolment prompt at sign-in. */
  prompt: boolean;
  /** Policy demands enrolment (even inside a grace window). */
  required: boolean;
  /** Skip is offered — setup only, never the enrolled challenge. */
  canSkip: boolean;
  state: MfaSetupState;
}

export function deriveMfaSetupState(me: {
  mfaEnabled?: boolean;
  mfaRequired?: boolean;
  mfaPolicy?: string;
  mfaSetupPrompt?: boolean;
  role?: string;
}): MfaSetupDerivation {
  const enrolled = me.mfaEnabled === true;
  const policy: MfaPolicy =
    me.mfaPolicy === 'required' ||
    me.mfaPolicy === 'optional' ||
    me.mfaPolicy === 'disabled'
      ? me.mfaPolicy
      : me.mfaRequired === true ||
          (me.role === 'SUPERADMIN' && me.mfaRequired !== false)
        ? 'required'
        : 'optional';
  const required = policy === 'required';
  // Enrolled users are always challenged (never a setup prompt, never
  // skippable); disabled never prompts. A missing prompt flag on an
  // old backend prompts only when required (grace windows arrive as
  // an explicit mfaSetupPrompt=false from the new backend).
  const prompt =
    !enrolled &&
    policy !== 'disabled' &&
    (typeof me.mfaSetupPrompt === 'boolean'
      ? me.mfaSetupPrompt
      : required);
  return {
    policy,
    enrolled,
    prompt,
    required,
    canSkip: prompt && policy === 'optional',
    state: enrolled
      ? 'enrolled'
      : prompt
        ? required
          ? 'setup-required'
          : 'setup-optional'
        : 'none',
  };
}

export interface ProfileMfaState {
  /** Badge copy — never contradicts the effective policy. */
  badge: 'Enabled' | 'Required' | 'Disabled';
  tone: 'accent' | 'danger' | 'neutral';
  /** Short policy note beside the badge ('' when the badge says it all). */
  note: string;
  /** Enrolment/management action to offer (null = policy disabled). */
  action: 'setup' | 'manage' | null;
}

/**
 * Profile/security surfaces derive from the SAME policy derivation as
 * sign-in (audit 2026-12-27 P0: policy said Superadmin 2FA Required
 * while the profile dialog read the raw `mfaRequired ?? false` and
 * showed "Disabled · Optional for your role"). Required + not enrolled
 * is "Required" with a setup action — never Disabled/optional.
 */
export function profileMfaState(me: {
  mfaEnabled?: boolean;
  mfaRequired?: boolean;
  mfaPolicy?: string;
  mfaSetupPrompt?: boolean;
  role?: string;
}): ProfileMfaState {
  const derived = deriveMfaSetupState(me);
  if (derived.enrolled) {
    return {
      badge: 'Enabled',
      tone: 'accent',
      note: derived.required ? 'Required for your role.' : '',
      action: 'manage',
    };
  }
  if (derived.required) {
    return {
      badge: 'Required',
      tone: 'danger',
      note: 'Required for your role — set it up now.',
      action: 'setup',
    };
  }
  if (derived.policy === 'disabled') {
    return { badge: 'Disabled', tone: 'neutral', note: '', action: null };
  }
  return {
    badge: 'Disabled',
    tone: 'neutral',
    note: 'Optional for your role.',
    action: 'setup',
  };
}

export type LoginOutcome =
  | { kind: 'session'; user: PlatformUser }
  | {
      kind: 'mfa';
      /** True when the enrolment prompt (not the challenge) is next. */
      mfaSetupRequired: boolean;
      mfaPolicy: MfaPolicy;
      mfaSetupPrompt: boolean;
      canSkipSetup: boolean;
    };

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

/** Back-compat boolean: enrolment must happen before entering. */
export function deriveMfaSetupRequired(me: {
  mfaEnabled?: boolean;
  mfaRequired?: boolean;
  mfaPolicy?: string;
  mfaSetupPrompt?: boolean;
  role: string;
}): boolean {
  return deriveMfaSetupState(me).state === 'setup-required';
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

/**
 * In-console MFA setup prompt (never a blocking overlay/lockout):
 * shown only when the profile/API explicitly prompts
 * (`mfaSetupPrompt === true`), the operator is not enrolled, and the
 * policy is not disabled. Required-policy operators are gated at
 * sign-in by the auth bridge, so a published session reaching the
 * shell with a prompt is the optional/skipped case — a dismissible
 * banner, nothing more. Missing flag = no banner (absent = hidden).
 */
export function shouldShowMfaSetupBanner(me: {
  mfaEnabled?: boolean;
  mfaPolicy?: string;
  mfaSetupPrompt?: boolean;
} | null | undefined): boolean {
  if (!me) return false;
  return (
    me.mfaSetupPrompt === true &&
    me.mfaEnabled !== true &&
    me.mfaPolicy !== 'disabled'
  );
}
