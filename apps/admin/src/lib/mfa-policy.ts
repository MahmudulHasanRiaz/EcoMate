/**
 * MFA policy (tri-state) — tenant admin.
 *
 * Contract: policy "required" | "optional" | "disabled" (platform
 * force may also be "inherit"). auth/me carries mfaPolicy,
 * mfaRequired, mfaEnabled, mfaSetupPrompt. Prompt rules: required =
 * no skip; optional + prompt = skip setup allowed; disabled or no
 * prompt = straight in; enrolled always challenges, never skips.
 * Skip is skip SETUP only. Missing fields default (old backend).
 */
export type MfaPolicy = 'required' | 'optional' | 'disabled'
export type TenantForcePolicy = MfaPolicy | 'inherit'

export const TENANT_MFA_ROLES = [
  'owner',
  'admin',
  'employee',
  'cashier',
  'packing_assistant',
  'customer',
] as const
export type TenantMfaRole = (typeof TENANT_MFA_ROLES)[number]

/** Staff/customer roles are never forced: Required is not offered. */
export const NEVER_FORCED_ROLES: TenantMfaRole[] = [
  'employee',
  'cashier',
  'packing_assistant',
  'customer',
]

export function normalizeMfaPolicy(
  value: unknown,
  fallback: MfaPolicy = 'optional',
): MfaPolicy {
  return value === 'required' || value === 'optional' || value === 'disabled'
    ? value
    : fallback
}

export function normalizeTenantForcePolicy(
  value: unknown,
): TenantForcePolicy {
  return value === 'required' || value === 'optional' || value === 'disabled'
    ? value
    : 'inherit'
}

/** Tenant owner is stored as `superadmin` in role values. */
export function isOwnerRole(role: string | undefined | null): boolean {
  return role === 'owner' || role === 'superadmin'
}

export interface MfaSetupDerivation {
  policy: MfaPolicy
  enrolled: boolean
  prompt: boolean
  required: boolean
  canSkip: boolean
  state: 'enrolled' | 'setup-required' | 'setup-optional' | 'none'
}

export function deriveMfaSetupState(me: {
  mfaEnabled?: boolean
  mfaRequired?: boolean
  mfaPolicy?: string
  mfaSetupPrompt?: boolean
  role?: string
}): MfaSetupDerivation {
  const enrolled = me.mfaEnabled === true
  const policy: MfaPolicy =
    me.mfaPolicy === 'required' ||
    me.mfaPolicy === 'optional' ||
    me.mfaPolicy === 'disabled'
      ? me.mfaPolicy
      : me.mfaRequired === true
        ? 'required'
        : 'optional'
  const required = policy === 'required'
  const prompt =
    !enrolled &&
    policy !== 'disabled' &&
    (typeof me.mfaSetupPrompt === 'boolean' ? me.mfaSetupPrompt : required)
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
  }
}

export interface TenantMfaPolicySettings {
  policy: Record<TenantMfaRole, MfaPolicy>
  platformForce: { owner: TenantForcePolicy; admin: TenantForcePolicy }
  effective: Record<TenantMfaRole, MfaPolicy>
}

export function normalizeTenantMfaPolicy(
  raw: unknown,
): TenantMfaPolicySettings {
  const body = (raw ?? {}) as Record<string, any>
  const policyRaw = (body.policy ?? {}) as Record<string, unknown>
  const forceRaw = (body.platformForce ?? {}) as Record<string, unknown>
  const effectiveRaw = (body.effective ?? {}) as Record<string, unknown>
  const policy = {} as Record<TenantMfaRole, MfaPolicy>
  const effective = {} as Record<TenantMfaRole, MfaPolicy>
  for (const role of TENANT_MFA_ROLES) {
    policy[role] = normalizeMfaPolicy(policyRaw[role])
    effective[role] = normalizeMfaPolicy(effectiveRaw[role], policy[role])
  }
  return {
    policy,
    platformForce: {
      owner: normalizeTenantForcePolicy(forceRaw.owner),
      admin: normalizeTenantForcePolicy(forceRaw.admin),
    },
    effective,
  }
}

/** BA challenge shapes: twoFactorRedirect data or TWO_FACTOR_REQUIRED. */
export function isTwoFactorChallenge(
  data: unknown,
  error: { code?: string; body?: { code?: string } | string | null } | null | undefined,
): boolean {
  if (
    data &&
    typeof data === 'object' &&
    (data as { twoFactorRedirect?: boolean }).twoFactorRedirect === true
  ) {
    return true
  }
  if (!error) return false
  if (error.code === 'TWO_FACTOR_REQUIRED') return true
  const body = error.body
  return !!body && typeof body === 'object' && body.code === 'TWO_FACTOR_REQUIRED'
}
