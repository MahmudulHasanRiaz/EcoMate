// Service-owned auth tables (social_handoff / impersonation_handoff /
// login_lockout) on the scoped Drizzle pool. Prisma removal: the
// dual-path closure dispatch and Prisma delegate legs are deleted;
// Drizzle is the only path (live staging+prod before removal).
//
// Semantics preserved from the proven Drizzle legs:
//  - Claim = conditional UPDATE..RETURNING (usedAt IS NULL AND
//    expiresAt > now), never read-then-write; replay/expired/unknown
//    yield count 0.
//  - Ids: randomUUID() client-side. createdAt/updatedAt: explicit JS
//    Dates, never raw now() (AUTH-SPIKE-C diff 1); lockout updatedAt
//    advances on every upsert (no DB trigger).
import { randomUUID } from 'node:crypto';
import { and, eq, gt, isNull, lt } from 'drizzle-orm';
import {
  impersonationHandoff,
  loginLockout,
  socialHandoff,
  type ImpersonationHandoffRow,
  type LoginLockoutRow,
  type SocialHandoffRow,
} from './schema.js';
import type { AuthDrizzleDb } from './auth-db.js';


export interface SocialHandoffCreate {
  codeHash: string;
  userId: string;
  organizationId: string;
  returnTo: string;
  expiresAt: Date;
}

export interface ImpersonationHandoffCreate {
  tokenHash: string;
  organizationId: string;
  targetUserId: string;
  adminUserId: string;
  adminSessionTokenEnc: string;
  expiresAt: Date;
}

export interface ServiceTableDeps {
  authDb: AuthDrizzleDb;
}



export interface ClaimResult<Row> {
  count: 0 | 1;
  row: Row | null;
}

// ---------------------------------------------------------------------------
// social_handoff (closure auth.social-handoff; live sites:
// social-handoff.ts create/deleteMany/updateMany×2/findUnique×2)
// ---------------------------------------------------------------------------

export async function createSocialHandoff(
  deps: ServiceTableDeps,
  data: SocialHandoffCreate,
  now: Date = new Date(),
): Promise<SocialHandoffRow> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .insert(socialHandoff)
      .values({
        id: randomUUID(),
        ...data,
        usedAt: null,
        consumedIp: null,
        consumedUserAgent: null,
        createdAt: now,
      })
      .returning();
    return row;
  });
}

export async function claimSocialHandoff(
  deps: ServiceTableDeps,
  args: {
    codeHash: string;
    now: Date;
    consumedIp: string | null;
    consumedUserAgent: string | null;
  },
): Promise<ClaimResult<SocialHandoffRow>> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const rows = await db
      .update(socialHandoff)
      .set({
        usedAt: args.now,
        consumedIp: args.consumedIp,
        consumedUserAgent: args.consumedUserAgent,
      })
      .where(
        and(
          eq(socialHandoff.codeHash, args.codeHash),
          isNull(socialHandoff.usedAt),
          gt(socialHandoff.expiresAt, args.now),
        ),
      )
      .returning();
    return rows.length === 1
      ? { count: 1 as const, row: rows[0] }
      : { count: 0 as const, row: null };
  });
}

export async function sweepSocialHandoffs(
  deps: ServiceTableDeps,
  cutoff: Date,
): Promise<number> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const rows = await db
      .delete(socialHandoff)
      .where(lt(socialHandoff.createdAt, cutoff))
      .returning({ id: socialHandoff.id });
    return rows.length;
  });
}

// ---------------------------------------------------------------------------
// impersonation_handoff (closure auth.impersonation-handoff; live
// sites: impersonation-issue.ts create, impersonation-handoff.ts
// deleteMany/updateMany/findUnique)
// ---------------------------------------------------------------------------

export async function createImpersonationHandoff(
  deps: ServiceTableDeps,
  data: ImpersonationHandoffCreate,
  now: Date = new Date(),
): Promise<ImpersonationHandoffRow> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .insert(impersonationHandoff)
      .values({
        id: randomUUID(),
        ...data,
        usedAt: null,
        consumedIp: null,
        consumedUserAgent: null,
        createdAt: now,
      })
      .returning();
    return row;
  });
}

export async function claimImpersonationHandoff(
  deps: ServiceTableDeps,
  args: {
    tokenHash: string;
    now: Date;
    consumedIp: string | null;
    consumedUserAgent: string | null;
  },
): Promise<ClaimResult<ImpersonationHandoffRow>> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const rows = await db
      .update(impersonationHandoff)
      .set({
        usedAt: args.now,
        consumedIp: args.consumedIp,
        consumedUserAgent: args.consumedUserAgent,
      })
      .where(
        and(
          eq(impersonationHandoff.tokenHash, args.tokenHash),
          isNull(impersonationHandoff.usedAt),
          gt(impersonationHandoff.expiresAt, args.now),
        ),
      )
      .returning();
    return rows.length === 1
      ? { count: 1 as const, row: rows[0] }
      : { count: 0 as const, row: null };
  });
}

export async function sweepImpersonationHandoffs(
  deps: ServiceTableDeps,
  cutoff: Date,
): Promise<number> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const rows = await db
      .delete(impersonationHandoff)
      .where(lt(impersonationHandoff.createdAt, cutoff))
      .returning({ id: impersonationHandoff.id });
    return rows.length;
  });
}

// ---------------------------------------------------------------------------
// login_lockout (closure auth.login-lockout; live sites: lockout.ts
// findUnique×2/upsert/deleteMany). The read-modify-write decision
// logic stays in lockout.ts; only the delegate ops move.
// ---------------------------------------------------------------------------

export async function findLoginLockout(
  deps: ServiceTableDeps,
  email: string,
): Promise<LoginLockoutRow | null> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const rows = await db
      .select()
      .from(loginLockout)
      .where(eq(loginLockout.email, email))
      .limit(1);
    return rows[0] ?? null;
  });
}

export async function upsertLoginLockout(
  deps: ServiceTableDeps,
  args: { email: string; failedAttempts: number; lockoutUntil: Date | null },
  now: Date = new Date(),
): Promise<LoginLockoutRow> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .insert(loginLockout)
      .values({ ...args, updatedAt: now })
      .onConflictDoUpdate({
        target: loginLockout.email,
        set: {
          failedAttempts: args.failedAttempts,
          lockoutUntil: args.lockoutUntil,
          // Explicit: no DB trigger for updatedAt.
          updatedAt: now,
        },
      })
      .returning();
    return row;
  });
}

export async function deleteLoginLockout(
  deps: ServiceTableDeps,
  email: string,
): Promise<number> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const rows = await db
      .delete(loginLockout)
      .where(eq(loginLockout.email, email))
      .returning({ email: loginLockout.email });
    return rows.length;
  });
}
