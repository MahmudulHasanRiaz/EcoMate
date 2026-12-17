// Dual-path internal-route ops — packet 35 batch D, flags OFF.
//
// Reads ride the registered closure `auth.direct-reads` (packet 34 E):
// internal user search, session list, membership(s), linked-account
// id, user-id existence. OFF = the exact Prisma delegate calls the
// handlers issued before; ON = parameterized Drizzle builder on the
// scoped auth pool. Secret columns are never selected on either
// path beyond today's shapes: session.token, account.password /
// tokens and twoFactor.secret/backupCodes never leave the DB here
// (account leg selects accountId only, session list the same
// explicit column set as Prisma today).
//
// Writes are whole-op closures under the PROPOSED closure
// `auth.internal-writes` (role-sync, user delete, MFA reset,
// revoke-all, revoke-one). Registration is coordinator-owned
// (flags.ts entry + env key + compose/.env.example/portainer
// companions — listed in the batch report, not edited here): until
// the key exists in AUTH_DRIZZLE_CLOSURES the guard below is false
// and every write stays Prisma byte-identical, never a mint/flag
// throw. Once registered + ON, each op is one tx (existence check
// and mutation atomic; Prisma today is check-then-act across
// separate delegates, and MFA reset is two non-atomic delegates —
// the SQL form is strictly stronger, same observable result except
// a concurrent delete between check and act now yields the 404
// shape instead of a Prisma P2025 500). user.updatedAt is bound
// explicitly (Prisma @updatedAt is client-side; no DB trigger).
// The *Sql legs are exported for golden proof against real PG
// before registration; production dispatch never reaches them
// while unregistered.
import { and, asc, desc, eq, ilike, or } from 'drizzle-orm';
import { account, member, session, twoFactor, user } from './schema.js';
import type { AuthDrizzleDb } from './auth-db.js';
import { escapeIlikeEquals } from './direct-reads.js';
import {
  AUTH_DRIZZLE_CLOSURES,
  useDrizzleAuthClosure,
  type AuthDrizzleClosure,
} from './flags.js';
import type { ServiceTableDeps } from './service-tables.js';

/** Proposed write closure; unregistered = Prisma (see header). */
export const AUTH_INTERNAL_WRITES_CLOSURE = 'auth.internal-writes';

export interface InternalSessionRow {
  id: string;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}

/** Structural Prisma surface (real PrismaClient satisfies this). */
export interface InternalOpsPrisma {
  user: {
    findUnique(args: {
      where: { id: string };
      select?: { id: true };
    }): Promise<{ id: string } | null>;
    findMany(args: {
      where: {
        OR: [
          { email: { contains: string; mode: 'insensitive' } },
          { name: { contains: string; mode: 'insensitive' } },
        ];
      };
      select: { id: true; name: true; email: true };
      orderBy: { email: 'asc' };
      take: number;
    }): Promise<Array<{ id: string; name: string; email: string }>>;
    update(args: {
      where: { id: string };
      data:
        | { platformRole: string; role: string }
        | { twoFactorEnabled: false };
    }): Promise<unknown>;
    delete(args: { where: { id: string } }): Promise<unknown>;
  };
  session: {
    findMany(args: {
      where: { userId: string };
      orderBy: { createdAt: 'desc' };
      select: {
        id: true;
        userAgent: true;
        ipAddress: true;
        createdAt: true;
        updatedAt: true;
        expiresAt: true;
      };
    }): Promise<InternalSessionRow[]>;
    findFirst(args: {
      where: { id: string; userId: string };
      select: { id: true };
    }): Promise<{ id: string } | null>;
    delete(args: { where: { id: string } }): Promise<unknown>;
    deleteMany(args: {
      where: { userId: string };
    }): Promise<{ count: number }>;
  };
  member: {
    findFirst(args: {
      where: { organizationId: string; userId: string };
      select: { role: true };
    }): Promise<{ role: string } | null>;
    findMany(args: {
      where: { organizationId: string };
      select: { userId: true; role: true };
      orderBy: { createdAt: 'asc' };
    }): Promise<Array<{ userId: string; role: string }>>;
  };
  account: {
    findFirst(args: {
      where: { userId: string; providerId: string };
      select: { accountId: true };
    }): Promise<{ accountId: string } | null>;
  };
  twoFactor: {
    deleteMany(args: {
      where: { userId: string };
    }): Promise<{ count: number }>;
  };
}

export interface InternalOpsDeps {
  prisma: InternalOpsPrisma;
  authDb: AuthDrizzleDb | null;
  env?: Record<string, string | undefined>;
}

/** Build internal-ops deps from the boot-snapshot service deps. */
export function internalOpsDeps(
  prisma: InternalOpsPrisma,
  serviceTables?: ServiceTableDeps,
): InternalOpsDeps {
  return {
    prisma,
    authDb: serviceTables?.authDb ?? null,
    env: serviceTables?.env,
  };
}

function readsDbOrNull(deps: InternalOpsDeps): AuthDrizzleDb | null {
  if (!useDrizzleAuthClosure('auth.direct-reads', deps.env ?? process.env)) {
    return null;
  }
  if (!deps.authDb) {
    throw new Error(
      'auth.direct-reads flag is ON but no AuthDrizzleDb was supplied; ' +
        'refusing silent Prisma fallback',
    );
  }
  return deps.authDb;
}

function writesDbOrNull(deps: InternalOpsDeps): AuthDrizzleDb | null {
  const registered = (AUTH_DRIZZLE_CLOSURES as readonly string[]).includes(
    AUTH_INTERNAL_WRITES_CLOSURE,
  );
  if (!registered) return null;
  if (
    !useDrizzleAuthClosure(
      AUTH_INTERNAL_WRITES_CLOSURE as AuthDrizzleClosure,
      deps.env ?? process.env,
    )
  ) {
    return null;
  }
  if (!deps.authDb) {
    throw new Error(
      'auth.internal-writes flag is ON but no AuthDrizzleDb was supplied; ' +
        'refusing silent Prisma fallback',
    );
  }
  return deps.authDb;
}

// ---------------------------------------------------------------------------
// Reads (auth.direct-reads)
// ---------------------------------------------------------------------------

export async function findUserIdById(
  deps: InternalOpsDeps,
  id: string,
): Promise<{ id: string } | null> {
  const authDb = readsDbOrNull(deps);
  if (!authDb) {
    return deps.prisma.user.findUnique({ where: { id }, select: { id: true } });
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, id))
      .limit(1);
    return row ?? null;
  });
}

export async function searchInternalUsers(
  deps: InternalOpsDeps,
  q: string,
  limit: number,
): Promise<Array<{ id: string; name: string; email: string }>> {
  const authDb = readsDbOrNull(deps);
  if (!authDb) {
    return deps.prisma.user.findMany({
      where: {
        OR: [
          { email: { contains: q, mode: 'insensitive' } },
          { name: { contains: q, mode: 'insensitive' } },
        ],
      },
      select: { id: true, name: true, email: true },
      orderBy: { email: 'asc' },
      take: limit,
    });
  }
  // Prisma contains-insensitive = ILIKE %q% with % _ \ escaped
  // (equals-escaping, PLAN §4.6); email unique, so the email-ASC
  // order is total on both paths.
  const pattern = `%${escapeIlikeEquals(q)}%`;
  return authDb.withDrizzle(async (db) =>
    db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(or(ilike(user.email, pattern), ilike(user.name, pattern)))
      .orderBy(asc(user.email))
      .limit(limit),
  );
}

export async function listUserSessions(
  deps: InternalOpsDeps,
  userId: string,
): Promise<InternalSessionRow[]> {
  const authDb = readsDbOrNull(deps);
  if (!authDb) {
    return deps.prisma.session.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        userAgent: true,
        ipAddress: true,
        createdAt: true,
        updatedAt: true,
        expiresAt: true,
      },
    });
  }
  // token column never selected (secret-strict, as Prisma today).
  // createdAt DESC only: tie order unspecified on both paths.
  return authDb.withDrizzle(async (db) =>
    db
      .select({
        id: session.id,
        userAgent: session.userAgent,
        ipAddress: session.ipAddress,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        expiresAt: session.expiresAt,
      })
      .from(session)
      .where(eq(session.userId, userId))
      .orderBy(desc(session.createdAt)),
  );
}

export async function findMembershipRole(
  deps: InternalOpsDeps,
  organizationId: string,
  userId: string,
): Promise<{ role: string } | null> {
  const authDb = readsDbOrNull(deps);
  if (!authDb) {
    return deps.prisma.member.findFirst({
      where: { organizationId, userId },
      select: { role: true },
    });
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select({ role: member.role })
      .from(member)
      .where(
        and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
      )
      .limit(1);
    return row ?? null;
  });
}

export async function listMemberships(
  deps: InternalOpsDeps,
  organizationId: string,
): Promise<Array<{ userId: string; role: string }>> {
  const authDb = readsDbOrNull(deps);
  if (!authDb) {
    return deps.prisma.member.findMany({
      where: { organizationId },
      select: { userId: true, role: true },
      orderBy: { createdAt: 'asc' },
    });
  }
  // createdAt ASC only: tie order unspecified on both paths.
  return authDb.withDrizzle(async (db) =>
    db
      .select({ userId: member.userId, role: member.role })
      .from(member)
      .where(eq(member.organizationId, organizationId))
      .orderBy(asc(member.createdAt)),
  );
}

export async function findAccountId(
  deps: InternalOpsDeps,
  userId: string,
  providerId: string,
): Promise<{ accountId: string } | null> {
  const authDb = readsDbOrNull(deps);
  if (!authDb) {
    return deps.prisma.account.findFirst({
      where: { userId, providerId },
      select: { accountId: true },
    });
  }
  // accountId only: password/access/refresh/id tokens never selected.
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select({ accountId: account.accountId })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, providerId)))
      .limit(1);
    return row ?? null;
  });
}

// ---------------------------------------------------------------------------
// Writes (proposed auth.internal-writes; unregistered = Prisma)
// ---------------------------------------------------------------------------

export async function syncUserRoleSql(
  authDb: AuthDrizzleDb,
  userId: string,
  platformRole: string,
  role: string,
  now: Date = new Date(),
): Promise<boolean> {
  return authDb.withDrizzle(async (db) => {
    const rows = await db
      .update(user)
      .set({ platformRole, role, updatedAt: now })
      .where(eq(user.id, userId))
      .returning({ id: user.id });
    return rows.length === 1;
  });
}

export async function syncUserRole(
  deps: InternalOpsDeps,
  userId: string,
  platformRole: string,
  role: string,
): Promise<boolean> {
  const authDb = writesDbOrNull(deps);
  if (!authDb) {
    const existing = await deps.prisma.user.findUnique({
      where: { id: userId },
    });
    if (!existing) return false;
    await deps.prisma.user.update({
      where: { id: userId },
      data: { platformRole, role },
    });
    return true;
  }
  return syncUserRoleSql(authDb, userId, platformRole, role);
}

export async function deleteInternalUserSql(
  authDb: AuthDrizzleDb,
  userId: string,
): Promise<boolean> {
  return authDb.withDrizzle(async (db) => {
    const rows = await db
      .delete(user)
      .where(eq(user.id, userId))
      .returning({ id: user.id });
    return rows.length === 1;
  });
}

export async function deleteInternalUser(
  deps: InternalOpsDeps,
  userId: string,
): Promise<boolean> {
  const authDb = writesDbOrNull(deps);
  if (!authDb) {
    const existing = await deps.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!existing) return false;
    await deps.prisma.user.delete({ where: { id: userId } });
    return true;
  }
  return deleteInternalUserSql(authDb, userId);
}

export async function resetUserMfaSql(
  authDb: AuthDrizzleDb,
  userId: string,
  now: Date = new Date(),
): Promise<boolean> {
  return authDb.withDrizzle(async (db) =>
    db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1)
        .for('update');
      if (!existing) return false;
      // Secret rows deleted by userId only; secret/backupCodes
      // values are never selected or returned.
      await tx.delete(twoFactor).where(eq(twoFactor.userId, userId));
      await tx
        .update(user)
        .set({ twoFactorEnabled: false, updatedAt: now })
        .where(eq(user.id, userId));
      return true;
    }),
  );
}

export async function resetUserMfa(
  deps: InternalOpsDeps,
  userId: string,
): Promise<boolean> {
  const authDb = writesDbOrNull(deps);
  if (!authDb) {
    const existing = await deps.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!existing) return false;
    await deps.prisma.twoFactor.deleteMany({ where: { userId } });
    await deps.prisma.user.update({
      where: { id: userId },
      data: { twoFactorEnabled: false },
    });
    return true;
  }
  return resetUserMfaSql(authDb, userId);
}

export async function revokeAllUserSessionsSql(
  authDb: AuthDrizzleDb,
  userId: string,
): Promise<number | null> {
  return authDb.withDrizzle(async (db) =>
    db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1)
        .for('update');
      if (!existing) return null;
      const rows = await tx
        .delete(session)
        .where(eq(session.userId, userId))
        .returning({ id: session.id });
      return rows.length;
    }),
  );
}

export async function revokeAllUserSessions(
  deps: InternalOpsDeps,
  userId: string,
): Promise<number | null> {
  const authDb = writesDbOrNull(deps);
  if (!authDb) {
    const existing = await deps.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!existing) return null;
    const { count } = await deps.prisma.session.deleteMany({
      where: { userId },
    });
    return count;
  }
  return revokeAllUserSessionsSql(authDb, userId);
}

export type RevokeSessionResult = 'ok' | 'user_not_found' | 'session_not_found';

export async function revokeUserSessionSql(
  authDb: AuthDrizzleDb,
  userId: string,
  sessionId: string,
): Promise<RevokeSessionResult> {
  return authDb.withDrizzle(async (db) =>
    db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1)
        .for('update');
      if (!existing) return 'user_not_found' as const;
      const rows = await tx
        .delete(session)
        .where(and(eq(session.id, sessionId), eq(session.userId, userId)))
        .returning({ id: session.id });
      return rows.length === 1
        ? ('ok' as const)
        : ('session_not_found' as const);
    }),
  );
}

export async function revokeUserSession(
  deps: InternalOpsDeps,
  userId: string,
  sessionId: string,
): Promise<RevokeSessionResult> {
  const authDb = writesDbOrNull(deps);
  if (!authDb) {
    const existing = await deps.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!existing) return 'user_not_found';
    const found = await deps.prisma.session.findFirst({
      where: { id: sessionId, userId },
      select: { id: true },
    });
    if (!found) return 'session_not_found';
    await deps.prisma.session.delete({ where: { id: sessionId } });
    return 'ok';
  }
  return revokeUserSessionSql(authDb, userId, sessionId);
}
