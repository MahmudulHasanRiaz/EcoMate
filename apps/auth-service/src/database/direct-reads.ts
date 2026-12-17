// Dual-path closure `auth.direct-reads` — packet 34 batch E, flag OFF.
//
// 14 direct Better-Auth-table read sites that bypass the adapter seam
// now route here: impersonation-handoff.ts 2, impersonation-issue.ts 3,
// social-handoff.ts 4, sms-sender.ts 2, server.ts 2, auth-options.ts 1.
// OFF (default): the exact Prisma delegate calls the sites issued
// before, AuthDrizzleDb never constructed (0 new connections).
// ON: parameterized Drizzle builder on the scoped auth pool; same
// tables/rows, TIMESTAMP(3) wall-UTC via the OID-1114 parser.
// Flag ON but no AuthDrizzleDb -> throw (fail closed, as service-tables).
//
// Semantics notes:
//  - findFirst without orderBy stays unordered (limit 1, no ORDER BY):
//    exact Prisma/Postgres behaviour; callers match on unique-ish keys
//    (phoneNumber unique, member pair) or accept any match.
//  - Owner pick keeps orderBy createdAt ASC only (no added tiebreaker):
//    equivalence first; a tie is nondeterministic on both paths today.
//  - Insensitive email = ILIKE with % _ \ escaped (PLAN §4.6), matching
//    Prisma mode:'insensitive' equals (not a pattern match).
// Packet 35 D wired the internal-route reads + guarded whole-op
// writes in internal-ops.ts (reads ride this closure). Remaining
// top-level delegates (28): internal create/update tx closures
// (17) + org-limits (11) — tx closures must convert whole, never
// leaf-split across pools.
import { and, asc, eq, ilike } from 'drizzle-orm';
import {
  member,
  organization,
  user,
  type MemberRow,
  type OrganizationRow,
  type UserRow,
} from './schema.js';
import type { AuthDrizzleDb } from './auth-db.js';
import { useDrizzleAuthClosure } from './flags.js';
import type { ServiceTableDeps } from './service-tables.js';

/** Structural Prisma surface (real PrismaClient satisfies this). */
export interface DirectReadsPrisma {
  user: {
    findUnique(args: {
      where: { id: string } | { email: string };
    }): Promise<UserRow | null>;
    findFirst(args: {
      where:
        | { phoneNumber: string }
        | { email: { equals: string; mode: 'insensitive' } };
      select?: { id: true };
    }): Promise<UserRow | { id: string } | null>;
  };
  organization: {
    findUnique(args: {
      where: { id: string };
      select?: { slug: true };
    }): Promise<OrganizationRow | { slug: string } | null>;
  };
  member: {
    findFirst(args: {
      where: { organizationId: string; userId?: string; role?: string };
      orderBy?: { createdAt: 'asc' };
      select?: { id: true };
    }): Promise<MemberRow | { id: string } | null>;
  };
}

export interface DirectReadDeps {
  prisma: DirectReadsPrisma;
  authDb: AuthDrizzleDb | null;
  env?: Record<string, string | undefined>;
}

/** Build direct-read deps from the boot-snapshot service-table deps. */
export function directReadDeps(
  prisma: DirectReadsPrisma,
  serviceTables?: ServiceTableDeps,
): DirectReadDeps {
  return {
    prisma,
    authDb: serviceTables?.authDb ?? null,
    env: serviceTables?.env,
  };
}

function drizzleOrNull(deps: DirectReadDeps): AuthDrizzleDb | null {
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

/** Escape ILIKE pattern metacharacters for an equals match. */
export function escapeIlikeEquals(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export async function findUserById(
  deps: DirectReadDeps,
  id: string,
): Promise<UserRow | null> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) {
    return deps.prisma.user.findUnique({ where: { id } }) as Promise<UserRow | null>;
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db.select().from(user).where(eq(user.id, id)).limit(1);
    return row ?? null;
  });
}

export async function findUserByEmail(
  deps: DirectReadDeps,
  email: string,
): Promise<UserRow | null> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) {
    return deps.prisma.user.findUnique({ where: { email } }) as Promise<UserRow | null>;
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db.select().from(user).where(eq(user.email, email)).limit(1);
    return row ?? null;
  });
}

export async function findUserByEmailInsensitive(
  deps: DirectReadDeps,
  email: string,
): Promise<UserRow | null> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) {
    return deps.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
    }) as Promise<UserRow | null>;
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select()
      .from(user)
      .where(ilike(user.email, escapeIlikeEquals(email)))
      .limit(1);
    return row ?? null;
  });
}

export async function findUserIdByEmailInsensitive(
  deps: DirectReadDeps,
  email: string,
): Promise<{ id: string } | null> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) {
    return deps.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true },
    }) as Promise<{ id: string } | null>;
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select({ id: user.id })
      .from(user)
      .where(ilike(user.email, escapeIlikeEquals(email)))
      .limit(1);
    return row ?? null;
  });
}

export async function findUserIdByPhone(
  deps: DirectReadDeps,
  phoneNumber: string,
): Promise<{ id: string } | null> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) {
    return deps.prisma.user.findFirst({
      where: { phoneNumber },
      select: { id: true },
    }) as Promise<{ id: string } | null>;
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.phoneNumber, phoneNumber))
      .limit(1);
    return row ?? null;
  });
}

export async function findOrganizationById(
  deps: DirectReadDeps,
  id: string,
): Promise<OrganizationRow | null> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) {
    return deps.prisma.organization.findUnique({
      where: { id },
    }) as Promise<OrganizationRow | null>;
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select()
      .from(organization)
      .where(eq(organization.id, id))
      .limit(1);
    return row ?? null;
  });
}

export async function findOrganizationSlugById(
  deps: DirectReadDeps,
  id: string,
): Promise<{ slug: string } | null> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) {
    return deps.prisma.organization.findUnique({
      where: { id },
      select: { slug: true },
    }) as Promise<{ slug: string } | null>;
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select({ slug: organization.slug })
      .from(organization)
      .where(eq(organization.id, id))
      .limit(1);
    return row ?? null;
  });
}

export async function findMember(
  deps: DirectReadDeps,
  where: { organizationId: string; userId: string; role?: string },
): Promise<MemberRow | null> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) {
    return deps.prisma.member.findFirst({ where }) as Promise<MemberRow | null>;
  }
  return authDb.withDrizzle(async (db) => {
    const conds = [
      eq(member.organizationId, where.organizationId),
      eq(member.userId, where.userId),
    ];
    if (where.role !== undefined) conds.push(eq(member.role, where.role));
    const [row] = await db
      .select()
      .from(member)
      .where(and(...conds))
      .limit(1);
    return row ?? null;
  });
}

export async function findOwnerMember(
  deps: DirectReadDeps,
  organizationId: string,
): Promise<MemberRow | null> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) {
    return deps.prisma.member.findFirst({
      where: { organizationId, role: 'owner' },
      orderBy: { createdAt: 'asc' },
    }) as Promise<MemberRow | null>;
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select()
      .from(member)
      .where(
        and(eq(member.organizationId, organizationId), eq(member.role, 'owner')),
      )
      .orderBy(asc(member.createdAt))
      .limit(1);
    return row ?? null;
  });
}

export async function findMemberId(
  deps: DirectReadDeps,
  where: { userId: string; organizationId: string },
): Promise<{ id: string } | null> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) {
    return deps.prisma.member.findFirst({
      where: { userId: where.userId, organizationId: where.organizationId },
      select: { id: true },
    }) as Promise<{ id: string } | null>;
  }
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.userId, where.userId),
          eq(member.organizationId, where.organizationId),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}
