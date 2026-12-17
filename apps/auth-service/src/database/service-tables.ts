// Dual-path closures for the 3 service-owned auth tables
// (social_handoff / impersonation_handoff / login_lockout) —
// packet 27 batch C prep, WIRED packet 33 batch D, flag OFF.
//
// All 14 former live delegate sites now route here
// (social-handoff.ts 6, impersonation-handoff.ts 3,
// impersonation-issue.ts 1, lockout.ts 4). src/auth.ts snapshots
// the flags once per process and threads one ServiceTableDeps
// through auth-options (plugins), server (lockout + issue) and
// index (sweepers). OFF the Prisma branch below issues the exact
// delegate calls the sites issued before, and AuthDrizzleDb is
// never constructed (0 new connections) unless some closure is ON.
//
// Semantics preserved exactly:
//  - Claim = conditional update (usedAt IS NULL AND expiresAt > now),
//    never read-then-write; replay/expired/unknown all yield count 0.
//    The Drizzle path folds claim+read into one UPDATE..RETURNING
//    (strictly stronger atomicity, same observable result); the
//    Prisma path keeps today's updateMany+findUnique shape.
//  - Ids: randomUUID() client-side, as Prisma @default(uuid()) does.
//  - createdAt/updatedAt: explicit JS Dates, never raw now() (ban,
//    AUTH-SPIKE-C diff 1). Lockout updatedAt advances on every upsert,
//    matching Prisma @updatedAt client behaviour; there is no DB
//    trigger (decision owed, DEC-5/6/7).
//  - Row shapes are the Prisma row shapes (Dates, nulls, key order
//    from schema.ts column order).
//
// Dispatch: closure flag OFF (or master OFF/garbled) -> Prisma.
// Flag ON but no AuthDrizzleDb supplied -> throw (fail closed; a
// silent Prisma fallback after an explicit opt-in would split writes
// across pools invisibly).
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
import { useDrizzleAuthClosure, type AuthDrizzleClosure } from './flags.js';

/**
 * Structural Prisma-delegate surface used by these closures. Duck-typed
 * on purpose: prep code must not import the generated Prisma client
 * (absent in some checkouts, and the type surface is part of the
 * DEC-26 removal inventory). The real PrismaClient satisfies this.
 */
export interface ServiceTablesPrisma {
  socialHandoff: {
    create(args: { data: SocialHandoffCreate }): Promise<SocialHandoffRow>;
    updateMany(args: {
      where: { codeHash: string; usedAt: null; expiresAt: { gt: Date } };
      data: { usedAt: Date; consumedIp: string | null; consumedUserAgent: string | null };
    }): Promise<{ count: number }>;
    findUnique(args: {
      where: { codeHash: string };
    }): Promise<SocialHandoffRow | null>;
    deleteMany(args: {
      where: { createdAt: { lt: Date } };
    }): Promise<{ count: number }>;
  };
  impersonationHandoff: {
    create(args: {
      data: ImpersonationHandoffCreate;
    }): Promise<ImpersonationHandoffRow>;
    updateMany(args: {
      where: { tokenHash: string; usedAt: null; expiresAt: { gt: Date } };
      data: { usedAt: Date; consumedIp: string | null; consumedUserAgent: string | null };
    }): Promise<{ count: number }>;
    findUnique(args: {
      where: { tokenHash: string };
    }): Promise<ImpersonationHandoffRow | null>;
    deleteMany(args: {
      where: { createdAt: { lt: Date } };
    }): Promise<{ count: number }>;
  };
  loginLockout: {
    findUnique(args: {
      where: { email: string };
    }): Promise<LoginLockoutRow | null>;
    upsert(args: {
      where: { email: string };
      create: { email: string; failedAttempts: number; lockoutUntil: Date | null };
      update: { failedAttempts: number; lockoutUntil: Date | null };
    }): Promise<LoginLockoutRow>;
    deleteMany(args: {
      where: { email: string };
    }): Promise<{ count: number }>;
  };
}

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
  prisma: ServiceTablesPrisma;
  authDb: AuthDrizzleDb | null;
  env?: Record<string, string | undefined>;
}

/**
 * Caller-side deps resolution: production threads the boot snapshot
 * (src/auth.ts); direct callers/tests that pass nothing get
 * { prisma, authDb: null } with env unset, i.e. process.env is
 * consulted and a flag ON without wiring throws (fail closed)
 * instead of silently staying on Prisma.
 */
export function resolveServiceTableDeps(
  prisma: ServiceTablesPrisma,
  deps?: ServiceTableDeps,
): ServiceTableDeps {
  return deps ?? { prisma, authDb: null };
}

function drizzleOrNull(
  deps: ServiceTableDeps,
  closure: AuthDrizzleClosure,
): AuthDrizzleDb | null {
  if (!useDrizzleAuthClosure(closure, deps.env ?? process.env)) return null;
  if (!deps.authDb) {
    throw new Error(
      `${closure} flag is ON but no AuthDrizzleDb was supplied; ` +
        'refusing silent Prisma fallback',
    );
  }
  return deps.authDb;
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
  const authDb = drizzleOrNull(deps, 'auth.social-handoff');
  if (!authDb) return deps.prisma.socialHandoff.create({ data });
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
  const authDb = drizzleOrNull(deps, 'auth.social-handoff');
  if (!authDb) {
    const claimed = await deps.prisma.socialHandoff.updateMany({
      where: { codeHash: args.codeHash, usedAt: null, expiresAt: { gt: args.now } },
      data: {
        usedAt: args.now,
        consumedIp: args.consumedIp,
        consumedUserAgent: args.consumedUserAgent,
      },
    });
    if (claimed.count !== 1) return { count: 0, row: null };
    const row = await deps.prisma.socialHandoff.findUnique({
      where: { codeHash: args.codeHash },
    });
    return { count: 1, row };
  }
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
  const authDb = drizzleOrNull(deps, 'auth.social-handoff');
  if (!authDb) {
    const deleted = await deps.prisma.socialHandoff.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
    return deleted.count;
  }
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
  const authDb = drizzleOrNull(deps, 'auth.impersonation-handoff');
  if (!authDb) return deps.prisma.impersonationHandoff.create({ data });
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
  const authDb = drizzleOrNull(deps, 'auth.impersonation-handoff');
  if (!authDb) {
    const claimed = await deps.prisma.impersonationHandoff.updateMany({
      where: { tokenHash: args.tokenHash, usedAt: null, expiresAt: { gt: args.now } },
      data: {
        usedAt: args.now,
        consumedIp: args.consumedIp,
        consumedUserAgent: args.consumedUserAgent,
      },
    });
    if (claimed.count !== 1) return { count: 0, row: null };
    const row = await deps.prisma.impersonationHandoff.findUnique({
      where: { tokenHash: args.tokenHash },
    });
    return { count: 1, row };
  }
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
  const authDb = drizzleOrNull(deps, 'auth.impersonation-handoff');
  if (!authDb) {
    const deleted = await deps.prisma.impersonationHandoff.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
    return deleted.count;
  }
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
  const authDb = drizzleOrNull(deps, 'auth.login-lockout');
  if (!authDb) return deps.prisma.loginLockout.findUnique({ where: { email } });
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
  const authDb = drizzleOrNull(deps, 'auth.login-lockout');
  if (!authDb) {
    return deps.prisma.loginLockout.upsert({
      where: { email: args.email },
      create: {
        email: args.email,
        failedAttempts: args.failedAttempts,
        lockoutUntil: args.lockoutUntil,
      },
      update: {
        failedAttempts: args.failedAttempts,
        lockoutUntil: args.lockoutUntil,
      },
    });
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .insert(loginLockout)
      .values({ ...args, updatedAt: now })
      .onConflictDoUpdate({
        target: loginLockout.email,
        set: {
          failedAttempts: args.failedAttempts,
          lockoutUntil: args.lockoutUntil,
          // Explicit: no DB trigger, Prisma @updatedAt was client-side.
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
  const authDb = drizzleOrNull(deps, 'auth.login-lockout');
  if (!authDb) {
    const deleted = await deps.prisma.loginLockout.deleteMany({
      where: { email },
    });
    return deleted.count;
  }
  return authDb.withDrizzle(async (db) => {
    const rows = await db
      .delete(loginLockout)
      .where(eq(loginLockout.email, email))
      .returning({ email: loginLockout.email });
    return rows.length;
  });
}
