// Auth Drizzle closure flags (DEC-4/DEC-18 adapter spike prep,
// packet 27 batch C).
//
// Packet 32 batch C wired closure `auth.adapter` into src/auth.ts;
// packet 33 batch D wired the service-owned table closures
// (social_handoff / impersonation_handoff / login_lockout) through
// the same once-per-process snapshot, so each can flip and roll
// back alone later (default OFF, fail-to-Prisma). Until a flag is
// deliberately turned ON (staging proof first), the Prisma adapter
// + Prisma delegates remain the only live path.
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
  // Packet 34 batch E: 14 direct BA-table reads (user/member/
  // organization) in handoff/sms/server/auth-options. Env companion
  // AUTH_DRIZZLE_CLOSURE_AUTH_DIRECT_READS owed in compose/.env/
  // portainer by coordinator (not edited in batch E).
  'auth.direct-reads',
  'auth.internal-writes',
  // Packet 36 batch D: org-limits count + provisionOrganization
  // whole-op (src/org-limits.ts via database/org-ops.ts). Env
  // companion AUTH_DRIZZLE_CLOSURE_AUTH_ORG_LIMITS owed in compose/
  // .env.example/portainer by coordinator (shared files not edited
  // in batch D); AUTH_DRIZZLE_CLOSURES list form works without it.
  'auth.org-limits',
] as const;
export type AuthDrizzleClosure = (typeof AUTH_DRIZZLE_CLOSURES)[number];

const CLOSURE_ENV_KEYS: Record<AuthDrizzleClosure, string> = {
  'auth.adapter': 'AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER',
  'auth.social-handoff': 'AUTH_DRIZZLE_CLOSURE_AUTH_SOCIAL_HANDOFF',
  'auth.impersonation-handoff':
    'AUTH_DRIZZLE_CLOSURE_AUTH_IMPERSONATION_HANDOFF',
  'auth.login-lockout': 'AUTH_DRIZZLE_CLOSURE_AUTH_LOGIN_LOCKOUT',
  'auth.direct-reads': 'AUTH_DRIZZLE_CLOSURE_AUTH_DIRECT_READS',
  'auth.internal-writes': 'AUTH_DRIZZLE_CLOSURE_AUTH_INTERNAL_WRITES',
  'auth.org-limits': 'AUTH_DRIZZLE_CLOSURE_AUTH_ORG_LIMITS',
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

/** Env-key for one closure (companion names in env/compose/portainer). */
export function authDrizzleClosureEnvKey(name: AuthDrizzleClosure): string {
  return CLOSURE_ENV_KEYS[name];
}

/**
 * Freeze a flag read into the exact env the seams/closures consult
 * for the rest of the process (packet 33 batch D). Only closures
 * that were ON at boot appear; later process.env mutation (or an
 * OAuth-refresher rebuild) can never split writes across paths.
 * All OFF -> {} -> every seam fails to Prisma, 0 new connections.
 */
export function snapshotAuthDrizzleEnv(
  flags: AuthDrizzleFlags,
): Readonly<Record<string, string>> {
  const env: Record<string, string> = {};
  const anyOn = AUTH_DRIZZLE_CLOSURES.some((name) => flags.closures[name]);
  if (anyOn) {
    env.AUTH_DRIZZLE_DATABASE_ENABLED = 'true';
    for (const name of AUTH_DRIZZLE_CLOSURES) {
      if (flags.closures[name]) env[CLOSURE_ENV_KEYS[name]] = 'true';
    }
  }
  return Object.freeze(env);
}

/** Adapter closure shorthand (landed in the spike prep, da6f7649). */
export function useDrizzleAuthAdapter(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return useDrizzleAuthClosure('auth.adapter', env);
}
