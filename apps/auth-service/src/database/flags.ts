// Auth Drizzle closure flags (DEC-4/DEC-18 adapter spike prep,
// packet 27 batch C).
//
// Flag-OFF prep only: nothing in the live auth path reads this yet.
// The Better Auth adapter swap lands as closure `auth.adapter` in the
// auth tier, after backend/platform cutover gates; the service-owned
// tables (social_handoff / impersonation_handoff / login_lockout)
// land as their own closures so each can flip and roll back alone.
// Until then the Prisma adapter + Prisma delegates remain the only
// live path and boot is unchanged.
//
// Semantics mirror backend/platform registries: exact-string "true"
// enables, anything else (unset/garbled) fails to Prisma. No tenant
// cohort dimension: auth is one central instance/DB, so rollout is
// staging instance -> production instance, never per-tenant.
export const AUTH_DRIZZLE_CLOSURES = [
  'auth.adapter',
  'auth.social-handoff',
  'auth.impersonation-handoff',
  'auth.login-lockout',
] as const;
export type AuthDrizzleClosure = (typeof AUTH_DRIZZLE_CLOSURES)[number];

const CLOSURE_ENV_KEYS: Record<AuthDrizzleClosure, string> = {
  'auth.adapter': 'AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER',
  'auth.social-handoff': 'AUTH_DRIZZLE_CLOSURE_AUTH_SOCIAL_HANDOFF',
  'auth.impersonation-handoff':
    'AUTH_DRIZZLE_CLOSURE_AUTH_IMPERSONATION_HANDOFF',
  'auth.login-lockout': 'AUTH_DRIZZLE_CLOSURE_AUTH_LOGIN_LOCKOUT',
};

export interface AuthDrizzleFlags {
  masterEnabled: boolean;
  closures: Record<AuthDrizzleClosure, boolean>;
}

const isTrue = (v: string | undefined): boolean => v === 'true';

export function readAuthDrizzleFlags(
  env: Record<string, string | undefined> = process.env,
): AuthDrizzleFlags {
  const masterEnabled = isTrue(env.AUTH_DRIZZLE_DATABASE_ENABLED);
  const listed = new Set(
    (env.AUTH_DRIZZLE_CLOSURES ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const closures = {} as Record<AuthDrizzleClosure, boolean>;
  for (const name of AUTH_DRIZZLE_CLOSURES) {
    closures[name] =
      masterEnabled && (listed.has(name) || isTrue(env[CLOSURE_ENV_KEYS[name]]));
  }
  return { masterEnabled, closures };
}

/** True only when master + closure both opt in; default false. */
export function useDrizzleAuthClosure(
  name: AuthDrizzleClosure,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return readAuthDrizzleFlags(env).closures[name];
}

/** Adapter closure shorthand (landed in the spike prep, da6f7649). */
export function useDrizzleAuthAdapter(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return useDrizzleAuthClosure('auth.adapter', env);
}
