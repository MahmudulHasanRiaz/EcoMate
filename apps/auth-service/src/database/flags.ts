// Auth Drizzle closure flags (DEC-4/DEC-18 adapter spike prep).
//
// Flag-OFF prep only: nothing in the live auth path reads this yet.
// The Better Auth adapter swap lands as closure `auth.adapter` in the
// auth tier, after backend/platform cutover gates. Until then the
// Prisma adapter remains the only live path and boot is unchanged.
//
// Semantics mirror backend/platform registries: exact-string "true"
// enables, anything else (unset/garbled) fails to Prisma. No tenant
// cohort dimension: auth is one central instance/DB, so rollout is
// staging instance -> production instance, never per-tenant.
export const AUTH_DRIZZLE_CLOSURES = ['auth.adapter'] as const;
export type AuthDrizzleClosure = (typeof AUTH_DRIZZLE_CLOSURES)[number];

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
  const closureEnabled = (name: AuthDrizzleClosure, envKey: string): boolean =>
    masterEnabled && (listed.has(name) || isTrue(env[envKey]));
  return {
    masterEnabled,
    closures: {
      'auth.adapter': closureEnabled(
        'auth.adapter',
        'AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER',
      ),
    },
  };
}

/** True only when master + closure both opt in; default false. */
export function useDrizzleAuthAdapter(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return readAuthDrizzleFlags(env).closures['auth.adapter'];
}
