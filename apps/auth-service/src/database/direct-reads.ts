// Direct Better-Auth-table reads on the scoped Drizzle pool.
// Prisma removal: dual-path dispatch + Prisma delegate legs deleted;
// Drizzle is the only path (live staging+prod before removal).
//  - Unordered limit-1 reads stay unordered; owner pick keeps
//    createdAt ASC only (no added tiebreaker).
//  - Insensitive email = ILIKE with % _ \ escaped (PLAN \u00a74.6),
//    an equals match, not a pattern match.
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
import type { ServiceTableDeps } from './service-tables.js';


export interface DirectReadDeps {
  authDb: AuthDrizzleDb;
}

export function directReadDeps(
  serviceTables: ServiceTableDeps,
): DirectReadDeps {
  return { authDb: serviceTables.authDb };
}


/** Escape ILIKE pattern metacharacters for an equals match. */
export function escapeIlikeEquals(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export async function findUserById(
  deps: DirectReadDeps,
  id: string,
): Promise<UserRow | null> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const [row] = await db.select().from(user).where(eq(user.id, id)).limit(1);
    return row ?? null;
  });
}

export async function findUserByEmail(
  deps: DirectReadDeps,
  email: string,
): Promise<UserRow | null> {
  const authDb = deps.authDb;
  return authDb.withDrizzle(async (db) => {
    const [row] = await db.select().from(user).where(eq(user.email, email)).limit(1);
    return row ?? null;
  });
}

export async function findUserByEmailInsensitive(
  deps: DirectReadDeps,
  email: string,
): Promise<UserRow | null> {
  const authDb = deps.authDb;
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
  const authDb = deps.authDb;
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
  const authDb = deps.authDb;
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
  const authDb = deps.authDb;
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
  const authDb = deps.authDb;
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
  const authDb = deps.authDb;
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
  const authDb = deps.authDb;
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
  const authDb = deps.authDb;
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
