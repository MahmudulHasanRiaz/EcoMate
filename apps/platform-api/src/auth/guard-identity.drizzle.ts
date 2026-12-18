import {
  mintSystemContext,
  type ClosureFlagsService,
  type PlatformDatabaseService,
  type PlatformTx,
} from '../database';

/**
 * Guard identity read, dual-path (P12-D, P10-C secret design).
 * Closure `auth.identity`, purpose `auth.identity.read`: NO
 * operator roles, system identity only, one exact job per guard
 * (`auth-guard-legacy` / `auth-guard-central` /
 * `auth-guard-mfa-pending` in PLATFORM_PURPOSE_SYSTEM_JOBS).
 *
 * The context is minted ONLY after the guard has verified the
 * credential itself (JWT signature / central session) — this file
 * never sees a token and never mints from request data; it takes
 * the already-verified subject id. Role/status come from the DB
 * row, never from a token/session claim (central guard divergence
 * at flip: today its Prisma leg takes role from
 * `session.user.platformRole`; the SQL leg takes the DB role, per
 * design — a stale central claim cannot outrank the DB row).
 *
 * SECRET RULE: id/email/name/role/status only — passwordHash,
 * MFA secrets and every tokenHash are never selected or bound.
 * Flag OFF (or facade/flags absent in direct-construction specs)
 * returns null and the guard runs its Prisma leg byte-identical.
 */

export const AUTH_IDENTITY_CLOSURE = 'auth.identity' as const;
export const AUTH_IDENTITY_PURPOSE = 'auth.identity.read' as const;

export type GuardIdentityJob =
  | 'auth-guard-legacy'
  | 'auth-guard-central'
  | 'auth-guard-mfa-pending';

export interface GuardIdentityRow {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
}

export interface GuardIdentityDeps {
  platformDb?: PlatformDatabaseService;
  closureFlags?: ClosureFlagsService;
}

export function guardIdentityEnabled(deps: GuardIdentityDeps): boolean {
  return !!(
    deps.platformDb && deps.closureFlags?.isEnabled(AUTH_IDENTITY_CLOSURE)
  );
}

/** Safe-columns identity row by verified subject id; null = missing. */
export async function guardIdentityRow(
  tx: PlatformTx,
  userId: string,
): Promise<GuardIdentityRow | null> {
  const rows = await tx.query(
    'SELECT id, email, name, role::text AS role, ' +
      'status::text AS status FROM "PlatformUser" WHERE id = $1',
    [userId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id as string,
    email: row.email as string,
    name: row.name as string,
    role: row.role as string,
    status: row.status as string,
  };
}

/**
 * SQL identity leg when the closure is ON; `undefined` when OFF so
 * the caller falls through to Prisma. A missing user is `null`
 * (same as Prisma findUnique), never conflated with flag-off.
 */
export async function loadGuardIdentity(
  deps: GuardIdentityDeps,
  job: GuardIdentityJob,
  userId: string,
): Promise<GuardIdentityRow | null | undefined> {
  if (!guardIdentityEnabled(deps)) return undefined;
  return deps.platformDb!.withPlatform(
    mintSystemContext({
      job,
      purpose: AUTH_IDENTITY_PURPOSE,
      operationClass: 'read',
    }),
    (tx) => guardIdentityRow(tx, userId),
  );
}
