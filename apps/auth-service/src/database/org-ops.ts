// Dual-path org-limit / provisioning ops — packet 36 batch D, flag OFF.
//
// Closure `auth.org-limits` covers the last org-limits.ts delegates:
// member count (plugin organizationLimit checker + provisioning) and
// provisionOrganization whole-op (user/org/member reads, owner repair
// create/update, org+owner create tx). OFF = the exact Prisma
// delegate calls/sequences org-limits.ts issued before, including
// the limit resolver being consulted only at the create branch.
// ON = one Drizzle tx for provision (checks + repair/create atomic;
// Prisma today is check-then-act outside the create tx — strictly
// stronger, same observable result except a concurrent slug/id race
// now surfaces as a 23505 unique violation instead of Prisma P2002;
// the route maps neither today, both are 500 provision_failed).
// The limit value is resolved BEFORE the tx on the SQL path only
// (no external fetch inside a tx); pinned divergence: the platform
// settings fetch/cache touch happens even on repair/not-found
// branches when ON, never when OFF. createdAt bound explicitly,
// never raw now() (AUTH-SPIKE-C diff 1). Flag ON without
// AuthDrizzleDb throws (fail closed, as service-tables).
import { randomUUID } from 'node:crypto';
import { and, count, eq } from 'drizzle-orm';
import { member, organization, user } from './schema.js';
import type { AuthDrizzleDb } from './auth-db.js';
import { useDrizzleAuthClosure } from './flags.js';
import type { ServiceTableDeps } from './service-tables.js';

export interface OrgProvisionInput {
  userId: string;
  name: string;
  slug: string;
  organizationId?: string;
}

export interface OrgProvisionResult {
  id: string;
  name: string;
  slug: string;
}

interface OrgRow {
  id: string;
  name: string;
  slug: string;
}
interface MemberRow {
  id: string;
  role: string;
}

/** Structural Prisma surface (real PrismaClient satisfies this). */
export interface OrgOpsPrisma {
  user: {
    findUnique(args: { where: { id: string } }): Promise<{ id: string } | null>;
  };
  organization: {
    findUnique(args: {
      where: { id: string } | { slug: string };
    }): Promise<OrgRow | null>;
    create(args: {
      data: { id: string; name: string; slug: string; createdAt: Date };
    }): Promise<OrgRow>;
  };
  member: {
    count(args: { where: { userId: string } }): Promise<number>;
    findFirst(args: {
      where: { organizationId: string; userId?: string; role?: string };
    }): Promise<MemberRow | null>;
    create(args: {
      data: {
        id: string;
        userId: string;
        organizationId: string;
        role: string;
        createdAt: Date;
      };
    }): Promise<unknown>;
    update(args: {
      where: { id: string };
      data: { role: string };
    }): Promise<unknown>;
  };
  $transaction<T>(
    fn: (tx: {
      organization: OrgOpsPrisma['organization'];
      member: OrgOpsPrisma['member'];
    }) => Promise<T>,
  ): Promise<T>;
}

export interface OrgOpsDeps {
  prisma: OrgOpsPrisma;
  authDb: AuthDrizzleDb | null;
  env?: Record<string, string | undefined>;
}

export function orgOpsDeps(
  prisma: OrgOpsPrisma,
  serviceTables?: ServiceTableDeps,
): OrgOpsDeps {
  return {
    prisma,
    authDb: serviceTables?.authDb ?? null,
    env: serviceTables?.env,
  };
}

function drizzleOrNull(deps: OrgOpsDeps): AuthDrizzleDb | null {
  if (!useDrizzleAuthClosure('auth.org-limits', deps.env ?? process.env)) {
    return null;
  }
  if (!deps.authDb) {
    throw new Error(
      'auth.org-limits flag is ON but no AuthDrizzleDb was supplied; ' +
        'refusing silent Prisma fallback',
    );
  }
  return deps.authDb;
}

export async function countUserOrganizationsOp(
  deps: OrgOpsDeps,
  userId: string,
): Promise<number> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) return deps.prisma.member.count({ where: { userId } });
  return authDb.withDrizzle(async (db) => {
    const [row] = await db
      .select({ n: count() })
      .from(member)
      .where(eq(member.userId, userId));
    return row?.n ?? 0;
  });
}

function codedError(message: string, code: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

/**
 * Whole-op provision. `resolveLimit` returns the clamped org limit;
 * `limitError` builds the caller's OrgLimitError (kept in
 * org-limits.ts to avoid a cycle). Prisma path consults the limit
 * only at the create branch, exactly as before.
 */
export async function provisionOrganizationOp(
  deps: OrgOpsDeps,
  input: OrgProvisionInput,
  resolveLimit: () => Promise<number>,
  limitError: () => Error,
): Promise<OrgProvisionResult> {
  const authDb = drizzleOrNull(deps);
  if (!authDb) return provisionPrisma(deps.prisma, input, resolveLimit, limitError);
  const limit = await resolveLimit();
  return provisionSql(authDb, input, limit, limitError);
}

async function provisionPrisma(
  prisma: OrgOpsPrisma,
  input: OrgProvisionInput,
  resolveLimit: () => Promise<number>,
  limitError: () => Error,
): Promise<OrgProvisionResult> {
  const foundUser = await prisma.user.findUnique({ where: { id: input.userId } });
  if (!foundUser) throw codedError('user not found', 'USER_NOT_FOUND');
  const [existingById, existingBySlug] = await Promise.all([
    input.organizationId
      ? prisma.organization.findUnique({ where: { id: input.organizationId } })
      : Promise.resolve(null),
    prisma.organization.findUnique({ where: { slug: input.slug } }),
  ]);
  const alreadyExists = () =>
    codedError('organization already exists', 'ORGANIZATION_ALREADY_EXISTS');
  if (
    existingBySlug &&
    (!input.organizationId || existingBySlug.id !== input.organizationId)
  ) {
    throw alreadyExists();
  }
  const existing = existingById;
  if (existing) {
    if (existing.slug !== input.slug) throw alreadyExists();
    const existingMember = await prisma.member.findFirst({
      where: { organizationId: existing.id, userId: input.userId },
    });
    if (!existingMember) {
      const owner = await prisma.member.findFirst({
        where: { organizationId: existing.id, role: 'owner' },
      });
      if (owner) throw alreadyExists();
      await prisma.member.create({
        data: {
          id: `mem_${randomUUID()}`,
          userId: input.userId,
          organizationId: existing.id,
          role: 'owner',
          createdAt: new Date(),
        },
      });
    } else if (existingMember.role !== 'owner') {
      const owner = await prisma.member.findFirst({
        where: { organizationId: existing.id, role: 'owner' },
      });
      if (owner) throw alreadyExists();
      await prisma.member.update({
        where: { id: existingMember.id },
        data: { role: 'owner' },
      });
    }
    return { id: existing.id, name: existing.name, slug: existing.slug };
  }
  const limit = await resolveLimit();
  const memberCount = await prisma.member.count({
    where: { userId: input.userId },
  });
  if (memberCount >= limit) throw limitError();
  const now = new Date();
  const created = await prisma.$transaction(async (tx) => {
    const org = await tx.organization.create({
      data: {
        id: input.organizationId || `org_${randomUUID()}`,
        name: input.name,
        slug: input.slug,
        createdAt: now,
      },
    });
    await tx.member.create({
      data: {
        id: `mem_${randomUUID()}`,
        userId: input.userId,
        organizationId: org.id,
        role: 'owner',
        createdAt: now,
      },
    });
    return org;
  });
  return { id: created.id, name: created.name, slug: created.slug };
}

/** SQL leg, exported for golden proof against real PG. */
export async function provisionOrganizationSql(
  authDb: AuthDrizzleDb,
  input: OrgProvisionInput,
  limit: number,
  limitError: () => Error,
): Promise<OrgProvisionResult> {
  return provisionSql(authDb, input, limit, limitError);
}

async function provisionSql(
  authDb: AuthDrizzleDb,
  input: OrgProvisionInput,
  limit: number,
  limitError: () => Error,
): Promise<OrgProvisionResult> {
  return authDb.withDrizzle(async (db) =>
    db.transaction(async (tx) => {
      const [foundUser] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, input.userId))
        .limit(1);
      if (!foundUser) throw codedError('user not found', 'USER_NOT_FOUND');
      const orgCols = {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
      };
      const [existingById] = input.organizationId
        ? await tx
            .select(orgCols)
            .from(organization)
            .where(eq(organization.id, input.organizationId))
            .limit(1)
        : [undefined];
      const [existingBySlug] = await tx
        .select(orgCols)
        .from(organization)
        .where(eq(organization.slug, input.slug))
        .limit(1);
      const alreadyExists = () =>
        codedError('organization already exists', 'ORGANIZATION_ALREADY_EXISTS');
      if (
        existingBySlug &&
        (!input.organizationId || existingBySlug.id !== input.organizationId)
      ) {
        throw alreadyExists();
      }
      const existing = existingById;
      if (existing) {
        if (existing.slug !== input.slug) throw alreadyExists();
        // Lock the org row so concurrent repairs serialise.
        await tx
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.id, existing.id))
          .for('update');
        const [existingMember] = await tx
          .select({ id: member.id, role: member.role })
          .from(member)
          .where(
            and(
              eq(member.organizationId, existing.id),
              eq(member.userId, input.userId),
            ),
          )
          .limit(1);
        if (!existingMember || existingMember.role !== 'owner') {
          const [owner] = await tx
            .select({ id: member.id })
            .from(member)
            .where(
              and(
                eq(member.organizationId, existing.id),
                eq(member.role, 'owner'),
              ),
            )
            .limit(1);
          if (owner) throw alreadyExists();
          if (!existingMember) {
            await tx.insert(member).values({
              id: `mem_${randomUUID()}`,
              userId: input.userId,
              organizationId: existing.id,
              role: 'owner',
              createdAt: new Date(),
            });
          } else {
            await tx
              .update(member)
              .set({ role: 'owner' })
              .where(eq(member.id, existingMember.id));
          }
        }
        return { id: existing.id, name: existing.name, slug: existing.slug };
      }
      const [countRow] = await tx
        .select({ n: count() })
        .from(member)
        .where(eq(member.userId, input.userId));
      if ((countRow?.n ?? 0) >= limit) throw limitError();
      const now = new Date();
      const [created] = await tx
        .insert(organization)
        .values({
          id: input.organizationId || `org_${randomUUID()}`,
          name: input.name,
          slug: input.slug,
          createdAt: now,
        })
        .returning(orgCols);
      await tx.insert(member).values({
        id: `mem_${randomUUID()}`,
        userId: input.userId,
        organizationId: (created as OrgRow).id,
        role: 'owner',
        createdAt: now,
      });
      const org = created as OrgRow;
      return { id: org.id, name: org.name, slug: org.slug };
    }),
  );
}
