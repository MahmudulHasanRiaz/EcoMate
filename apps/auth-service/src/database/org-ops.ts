// Org-limit count + provisionOrganization whole-op on Drizzle.
// Prisma removal: dual-path dispatch + Prisma legs deleted; the
// proven SQL leg is the only path. Provision runs as one tx
// (checks + repair/create atomic; a concurrent slug/id race
// surfaces as 23505, mapped by the route as provision_failed).
// The limit is resolved BEFORE the tx (no external fetch inside a
// tx); createdAt bound explicitly, never raw now().
import { randomUUID } from 'node:crypto';
import { and, count, eq } from 'drizzle-orm';
import { member, organization, user } from './schema.js';
import type { AuthDrizzleDb } from './auth-db.js';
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


export interface OrgOpsDeps {
  authDb: AuthDrizzleDb;
}

export function orgOpsDeps(serviceTables: ServiceTableDeps): OrgOpsDeps {
  return { authDb: serviceTables.authDb };
}


export async function countUserOrganizationsOp(
  deps: OrgOpsDeps,
  userId: string,
): Promise<number> {
  const authDb = deps.authDb;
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
 * org-limits.ts to avoid a cycle).
 */
export async function provisionOrganizationOp(
  deps: OrgOpsDeps,
  input: OrgProvisionInput,
  resolveLimit: () => Promise<number>,
  limitError: () => Error,
): Promise<OrgProvisionResult> {
  const authDb = deps.authDb;
  const limit = await resolveLimit();
  return provisionSql(authDb, input, limit, limitError);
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
