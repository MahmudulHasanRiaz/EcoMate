import { mintSystemContext, type PlatformDatabaseService, type PlatformTx } from '../database';

/**
 * Guard identity read. Closure `auth.identity`, purpose
 * `auth.identity.read`: NO operator roles, system identity only,
 * exact job `auth-guard-central`.
 *
 * The context is minted ONLY after CentralSessionAuthGuard has
 * verified the Better Auth session — this file never sees a token
 * and never mints from request data; it takes the already-verified
 * subject id. Role/status come from the DB row, never from a
 * session claim, so a stale central claim cannot outrank the DB.
 *
 * SECRET RULE: id/email/name/role/status only.
 */

export const AUTH_IDENTITY_CLOSURE = 'auth.identity' as const;
export const AUTH_IDENTITY_PURPOSE = 'auth.identity.read' as const;

export type GuardIdentityJob = 'auth-guard-central';

export interface GuardIdentityRow {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
}

export interface GuardIdentityDeps {
  platformDb?: PlatformDatabaseService;
  
}

export function guardIdentityEnabled(deps: GuardIdentityDeps): boolean {
  return !!(
    true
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
 * SQL identity leg. A missing user is `null`.
 */
export async function loadGuardIdentity(
  deps: GuardIdentityDeps,
  job: GuardIdentityJob,
  userId: string,
): Promise<GuardIdentityRow | null | undefined> {
  
  return deps.platformDb!.withPlatform(
    mintSystemContext({
      job,
      purpose: AUTH_IDENTITY_PURPOSE,
      operationClass: 'read',
    }),
    (tx) => guardIdentityRow(tx, userId),
  );
}
