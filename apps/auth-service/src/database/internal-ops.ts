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
import { randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, ilike, or } from 'drizzle-orm';
import { account, member, organization, session, twoFactor, user } from './schema.js';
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

/** Public-shape user fields the internal create/update ops return. */
export interface InternalUserRow {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  role: string | null;
  platformRole: string | null;
  createdAt: Date;
}

/** Structural Prisma surface (real PrismaClient satisfies this). */
export interface InternalOpsPrisma {
  user: {
    findUnique(args: {
      where: { id: string } | { email: string };
      select?: { id: true };
    }): Promise<InternalUserRow | { id: string } | null>;
    create(args: {
      data: {
        id: string;
        name: string;
        email: string;
        emailVerified: boolean;
        role: string;
      };
    }): Promise<InternalUserRow>;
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
        | { twoFactorEnabled: false }
        | { name?: string; email?: string; emailVerified?: boolean };
    }): Promise<InternalUserRow>;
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
    count(args: { where: { organizationId: string } }): Promise<number>;
    findFirst(args: {
      where: { organizationId: string; userId: string };
      select?: { role: true };
    }): Promise<{ id: string; role: string } | { role: string } | null>;
    create(args: {
      data: {
        id: string;
        organizationId: string;
        userId: string;
        role: string;
        createdAt: Date;
      };
    }): Promise<unknown>;
    update(args: {
      where: { id: string };
      data: { role: string };
    }): Promise<unknown>;
    deleteMany(args: {
      where: { organizationId: string; userId: string };
    }): Promise<{ count: number }>;
    findMany(args: {
      where: { organizationId: string };
      select: { userId: true; role: true };
      orderBy: { createdAt: 'asc' };
    }): Promise<Array<{ userId: string; role: string }>>;
  };
  account: {
    findFirst(args: {
      where: { userId: string; providerId: string };
      select?: { accountId: true };
    }): Promise<{ id: string; accountId: string } | { accountId: string } | null>;
    create(args: {
      data: {
        id: string;
        accountId: string;
        providerId: string;
        userId: string;
        password: string;
      };
    }): Promise<unknown>;
    update(args: {
      where: { id: string };
      data: { password: string };
    }): Promise<unknown>;
  };
  organization: {
    findUnique(args: {
      where: { id: string };
      select: { id: true };
    }): Promise<{ id: string } | null>;
  };
  $transaction<T>(
    fn: (tx: {
      user: InternalOpsPrisma['user'];
      account: InternalOpsPrisma['account'];
      member: InternalOpsPrisma['member'];
    }) => Promise<T>,
  ): Promise<T>;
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

// ---------------------------------------------------------------------------
// Internal user create/update whole-ops (packet 36 batch D,
// auth.internal-writes). The last 17 top-level delegates: org/member
// pre-checks + user/account/member tx writes. OFF = exact Prisma
// delegate calls/sequences the handlers issued (incl. hashPassword
// invoked inside the tx at the same point). ON = pre-checks and
// writes in ONE tx (strictly stronger; member-limit count and
// email-clash check can no longer race the write), password hashed
// BEFORE the tx (no CPU-heavy/external work inside), createdAt/
// updatedAt bound explicitly (Prisma @default(now)/@updatedAt are
// client-side; one shared `now` per op — Prisma stamps each row
// separately within ~1ms, pinned). Unique violations normalise to
// the email_exists result on both paths (Prisma P2002 / PG 23505
// under DrizzleQueryError.cause; any unique, as today). Password
// hashes are write-only here, never selected/returned.
// ---------------------------------------------------------------------------

export interface CreateInternalUserInput {
  name: string;
  email: string;
  emailVerified: boolean;
  /** Plaintext, hashed via the callback; never logged/returned. */
  password?: string;
  organizationId?: string;
  orgRole?: string;
  membershipLimit: number;
  hashPassword: (password: string) => Promise<string>;
}

export type CreateInternalUserResult =
  | { kind: 'created'; user: InternalUserRow }
  | { kind: 'organization_not_found' }
  | { kind: 'organization_member_limit' }
  | { kind: 'email_exists' };

export interface UpdateInternalUserInput {
  userId: string;
  name?: string;
  email?: string;
  password?: string;
  emailVerified?: boolean;
  organizationId?: string;
  /** null removes the membership; undefined leaves it untouched. */
  orgRole?: string | null;
  membershipLimit: number;
  hashPassword: (password: string) => Promise<string>;
}

export type UpdateInternalUserResult =
  | { kind: 'updated'; user: InternalUserRow }
  | { kind: 'user_not_found' }
  | { kind: 'organization_not_found' }
  | { kind: 'organization_member_limit' }
  | { kind: 'email_exists' };

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'P2002' || code === '23505') return true;
  const cause = (err as { cause?: unknown }).cause;
  return (
    !!cause &&
    typeof cause === 'object' &&
    (cause as { code?: unknown }).code === '23505'
  );
}

const MEMBER_LIMIT = 'ORG_MEMBER_LIMIT';

export async function createInternalUser(
  deps: InternalOpsDeps,
  input: CreateInternalUserInput,
): Promise<CreateInternalUserResult> {
  const authDb = writesDbOrNull(deps);
  try {
    if (!authDb) return await createInternalUserPrisma(deps.prisma, input);
    const passwordHash =
      input.password !== undefined
        ? await input.hashPassword(input.password)
        : undefined;
    return await createInternalUserSql(authDb, input, passwordHash);
  } catch (err) {
    if (isUniqueViolation(err)) return { kind: 'email_exists' };
    throw err;
  }
}

async function createInternalUserPrisma(
  prisma: InternalOpsPrisma,
  input: CreateInternalUserInput,
): Promise<CreateInternalUserResult> {
  if (input.organizationId !== undefined) {
    const org = await prisma.organization.findUnique({
      where: { id: input.organizationId },
      select: { id: true },
    });
    if (!org) return { kind: 'organization_not_found' };
    const memberCount = await prisma.member.count({
      where: { organizationId: input.organizationId },
    });
    if (memberCount >= input.membershipLimit) {
      return { kind: 'organization_member_limit' };
    }
  }
  const created = await prisma.$transaction(async (tx) => {
    const createdUser = await tx.user.create({
      data: {
        id: randomUUID(),
        name: input.name,
        email: input.email,
        emailVerified: input.emailVerified,
        role: 'user',
      },
    });
    if (input.password !== undefined) {
      await tx.account.create({
        data: {
          id: `acc_${randomUUID()}`,
          accountId: createdUser.id,
          providerId: 'credential',
          userId: createdUser.id,
          password: await input.hashPassword(input.password),
        },
      });
    }
    if (input.organizationId !== undefined) {
      await tx.member.create({
        data: {
          id: `mem_${randomUUID()}`,
          organizationId: input.organizationId,
          userId: createdUser.id,
          role: input.orgRole as string,
          createdAt: new Date(),
        },
      });
    }
    return createdUser;
  });
  return { kind: 'created', user: created };
}

/** SQL leg, exported for golden proof against real PG. */
export async function createInternalUserSql(
  authDb: AuthDrizzleDb,
  input: CreateInternalUserInput,
  passwordHash: string | undefined,
  now: Date = new Date(),
): Promise<CreateInternalUserResult> {
  return authDb.withDrizzle(async (db) =>
    db.transaction(async (tx) => {
      if (input.organizationId !== undefined) {
        const [org] = await tx
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.id, input.organizationId))
          .limit(1)
          .for('update');
        if (!org) return { kind: 'organization_not_found' } as const;
        const [row] = await tx
          .select({ n: count() })
          .from(member)
          .where(eq(member.organizationId, input.organizationId));
        if ((row?.n ?? 0) >= input.membershipLimit) {
          return { kind: 'organization_member_limit' } as const;
        }
      }
      const [createdUser] = await tx
        .insert(user)
        .values({
          id: randomUUID(),
          name: input.name,
          email: input.email,
          emailVerified: input.emailVerified,
          role: 'user',
          createdAt: now,
          updatedAt: now,
        })
        .returning({
          id: user.id,
          name: user.name,
          email: user.email,
          emailVerified: user.emailVerified,
          role: user.role,
          platformRole: user.platformRole,
          createdAt: user.createdAt,
        });
      const created = createdUser as InternalUserRow;
      if (passwordHash !== undefined) {
        await tx.insert(account).values({
          id: `acc_${randomUUID()}`,
          accountId: created.id,
          providerId: 'credential',
          userId: created.id,
          password: passwordHash,
          createdAt: now,
          updatedAt: now,
        });
      }
      if (input.organizationId !== undefined) {
        await tx.insert(member).values({
          id: `mem_${randomUUID()}`,
          organizationId: input.organizationId,
          userId: created.id,
          role: input.orgRole as string,
          createdAt: now,
        });
      }
      return { kind: 'created', user: created } as const;
    }),
  );
}

export async function updateInternalUser(
  deps: InternalOpsDeps,
  input: UpdateInternalUserInput,
): Promise<UpdateInternalUserResult> {
  const authDb = writesDbOrNull(deps);
  try {
    if (!authDb) return await updateInternalUserPrisma(deps.prisma, input);
    const passwordHash =
      input.password !== undefined
        ? await input.hashPassword(input.password)
        : undefined;
    return await updateInternalUserSql(authDb, input, passwordHash);
  } catch (err) {
    if (
      err &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === MEMBER_LIMIT
    ) {
      return { kind: 'organization_member_limit' };
    }
    if (isUniqueViolation(err)) return { kind: 'email_exists' };
    throw err;
  }
}

async function updateInternalUserPrisma(
  prisma: InternalOpsPrisma,
  input: UpdateInternalUserInput,
): Promise<UpdateInternalUserResult> {
  const existing = (await prisma.user.findUnique({
    where: { id: input.userId },
  })) as InternalUserRow | null;
  if (!existing) return { kind: 'user_not_found' };
  if (input.email && input.email !== existing.email) {
    const clash = await prisma.user.findUnique({
      where: { email: input.email },
    });
    if (clash) return { kind: 'email_exists' };
  }
  if (input.organizationId !== undefined) {
    const org = await prisma.organization.findUnique({
      where: { id: input.organizationId },
      select: { id: true },
    });
    if (!org) return { kind: 'organization_not_found' };
  }
  const updated = await prisma.$transaction(async (tx) => {
    const userData: { name?: string; email?: string; emailVerified?: boolean } =
      {};
    if (input.name !== undefined) userData.name = input.name;
    if (input.email !== undefined) userData.email = input.email;
    if (input.emailVerified !== undefined) {
      userData.emailVerified = input.emailVerified;
    }
    const updatedUser =
      Object.keys(userData).length > 0
        ? await tx.user.update({ where: { id: input.userId }, data: userData })
        : existing;
    if (input.password !== undefined) {
      const hashed = await input.hashPassword(input.password);
      const existingAccount = (await tx.account.findFirst({
        where: { userId: input.userId, providerId: 'credential' },
      })) as { id: string } | null;
      if (existingAccount) {
        await tx.account.update({
          where: { id: existingAccount.id },
          data: { password: hashed },
        });
      } else {
        await tx.account.create({
          data: {
            id: `acc_${randomUUID()}`,
            accountId: input.userId,
            providerId: 'credential',
            userId: input.userId,
            password: hashed,
          },
        });
      }
    }
    if (input.organizationId !== undefined) {
      const orgId = input.organizationId;
      if (input.orgRole === null) {
        await tx.member.deleteMany({
          where: { organizationId: orgId, userId: input.userId },
        });
      } else {
        const existingMember = (await tx.member.findFirst({
          where: { organizationId: orgId, userId: input.userId },
        })) as { id: string } | null;
        if (existingMember) {
          await tx.member.update({
            where: { id: existingMember.id },
            data: { role: input.orgRole as string },
          });
        } else {
          const memberCount = await tx.member.count({
            where: { organizationId: orgId },
          });
          if (memberCount >= input.membershipLimit) {
            throw Object.assign(new Error('organization_member_limit'), {
              code: MEMBER_LIMIT,
            });
          }
          await tx.member.create({
            data: {
              id: `mem_${randomUUID()}`,
              organizationId: orgId,
              userId: input.userId,
              role: input.orgRole as string,
              createdAt: new Date(),
            },
          });
        }
      }
    }
    return updatedUser;
  });
  return { kind: 'updated', user: updated };
}

/** SQL leg, exported for golden proof against real PG. */
export async function updateInternalUserSql(
  authDb: AuthDrizzleDb,
  input: UpdateInternalUserInput,
  passwordHash: string | undefined,
  now: Date = new Date(),
): Promise<UpdateInternalUserResult> {
  const userCols = {
    id: user.id,
    name: user.name,
    email: user.email,
    emailVerified: user.emailVerified,
    role: user.role,
    platformRole: user.platformRole,
    createdAt: user.createdAt,
  };
  try {
    return await authDb.withDrizzle(async (db) =>
      db.transaction(async (tx) => {
        const [existing] = await tx
          .select(userCols)
        .from(user)
        .where(eq(user.id, input.userId))
        .limit(1)
        .for('update');
      if (!existing) return { kind: 'user_not_found' } as const;
      if (input.email && input.email !== existing.email) {
        const [clash] = await tx
          .select({ id: user.id })
          .from(user)
          .where(eq(user.email, input.email))
          .limit(1);
        if (clash) return { kind: 'email_exists' } as const;
      }
      if (input.organizationId !== undefined) {
        const [org] = await tx
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.id, input.organizationId))
          .limit(1)
          .for('update');
        if (!org) return { kind: 'organization_not_found' } as const;
      }
      const userData: {
        name?: string;
        email?: string;
        emailVerified?: boolean;
      } = {};
      if (input.name !== undefined) userData.name = input.name;
      if (input.email !== undefined) userData.email = input.email;
      if (input.emailVerified !== undefined) {
        userData.emailVerified = input.emailVerified;
      }
      let updatedUser = existing as InternalUserRow;
      if (Object.keys(userData).length > 0) {
        const [row] = await tx
          .update(user)
          .set({ ...userData, updatedAt: now })
          .where(eq(user.id, input.userId))
          .returning(userCols);
        updatedUser = row as InternalUserRow;
      }
      if (passwordHash !== undefined) {
        const [existingAccount] = await tx
          .select({ id: account.id })
          .from(account)
          .where(
            and(
              eq(account.userId, input.userId),
              eq(account.providerId, 'credential'),
            ),
          )
          .limit(1);
        if (existingAccount) {
          await tx
            .update(account)
            .set({ password: passwordHash, updatedAt: now })
            .where(eq(account.id, existingAccount.id));
        } else {
          await tx.insert(account).values({
            id: `acc_${randomUUID()}`,
            accountId: input.userId,
            providerId: 'credential',
            userId: input.userId,
            password: passwordHash,
            createdAt: now,
            updatedAt: now,
          });
        }
      }
      if (input.organizationId !== undefined) {
        const orgId = input.organizationId;
        if (input.orgRole === null) {
          await tx
            .delete(member)
            .where(
              and(
                eq(member.organizationId, orgId),
                eq(member.userId, input.userId),
              ),
            );
        } else {
          const [existingMember] = await tx
            .select({ id: member.id })
            .from(member)
            .where(
              and(
                eq(member.organizationId, orgId),
                eq(member.userId, input.userId),
              ),
            )
            .limit(1);
          if (existingMember) {
            await tx
              .update(member)
              .set({ role: input.orgRole as string })
              .where(eq(member.id, existingMember.id));
          } else {
            const [row] = await tx
              .select({ n: count() })
              .from(member)
              .where(eq(member.organizationId, orgId));
            if ((row?.n ?? 0) >= input.membershipLimit) {
              throw Object.assign(new Error('organization_member_limit'), {
                code: MEMBER_LIMIT,
              });
            }
            await tx.insert(member).values({
              id: `mem_${randomUUID()}`,
              organizationId: orgId,
              userId: input.userId,
              role: input.orgRole as string,
              createdAt: now,
            });
          }
        }
      }
        return { kind: 'updated', user: updatedUser } as const;
      }),
    );
  } catch (err) {
    // Member-limit throw inside the tx rolls back user/account
    // writes (as Prisma $transaction does); surface as result kind.
    if (
      err &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === MEMBER_LIMIT
    ) {
      return { kind: 'organization_member_limit' };
    }
    throw err;
  }
}
