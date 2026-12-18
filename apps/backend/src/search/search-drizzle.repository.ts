import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { escapeLikePattern } from '../packing/packing-drizzle.repository';

/**
 * Drizzle read path for global search (packet12-C, dual-path
 * flag-off, pos pattern). READ-ONLY — the 3 raw-unsafe Prisma query
 * sites in SearchService (orders / products / customers).
 *
 * The Prisma raw SQL carried NO tenant predicate (RLS only, per
 * its own comment); this path adds tenant_id = $1 explicit on
 * every table/join/subquery plus withTenant RLS GUC, same fix
 * as packet11 accounting. ILIKE patterns are escaped % _ \
 * (the service already blanks those chars; escaping here keeps
 * the repo safe for any caller). Decimal total/price pinned
 * ::text, Number() mapping stays in the service exactly as
 * today. Deliberate stabilisation: id tiebreaker after each
 * existing ORDER BY. No secret/credential column selected
 * (customer email is the existing search result field).
 * Failure contract: errors surface into safeFetch, which
 * already isolates a failing branch to [] on both paths.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export function selectSearchReads(
  flags: ClosureFlagsService | undefined,
  repository: SearchDrizzleRepository | undefined,
): { repository: SearchDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('search.reads', tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "search.reads" is enabled but DatabaseService is not wired ' +
        'into SearchModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export class SearchDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async orders(tenantId: string, sanitized: string, limit: number) {
    const pattern = `%${escapeLikePattern(sanitized)}%`;
    const prefix = `${escapeLikePattern(sanitized)}%`;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT o.id, o."displayId" AS "displayId", o.total::text AS total, ` +
            `os.name AS status, ` +
            `COALESCE(cp.name, o."guestName") AS "customerName", ` +
            `COALESCE(cp.phone, o."guestPhone") AS phone ` +
            `FROM "Order" o ` +
            `LEFT JOIN "OrderStatus" os ON os.id = o."statusId" ` +
            `AND os.tenant_id = $1 ` +
            `LEFT JOIN "CustomerProfile" cp ON cp.id = o."customerId" ` +
            `AND cp.tenant_id = $1 ` +
            `WHERE o.tenant_id = $1 AND (o."displayId" ILIKE $2 ESCAPE '\\' ` +
            `OR o."guestName" ILIKE $2 ESCAPE '\\' ` +
            `OR o."guestPhone" ILIKE $2 ESCAPE '\\' ` +
            `OR cp.phone ILIKE $2 ESCAPE '\\' ` +
            `OR cp.name ILIKE $2 ESCAPE '\\') ` +
            `ORDER BY (o."displayId" ILIKE $4 ESCAPE '\\' ` +
            `OR o."guestPhone" ILIKE $4 ESCAPE '\\' ` +
            `OR cp.phone ILIKE $4 ESCAPE '\\') DESC, ` +
            `o."createdAt" DESC, o.id ASC LIMIT $3::int`,
          [tenantId, pattern, limit, prefix],
        );
        return rows as Array<{
          id: string;
          displayId: string;
          total: string;
          status: string;
          customerName: string | null;
          phone: string | null;
        }>;
      },
      READ_OPTIONS,
    );
  }

  async products(tenantId: string, sanitized: string, limit: number) {
    const pattern = `%${escapeLikePattern(sanitized)}%`;
    const prefix = `${escapeLikePattern(sanitized)}%`;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT p.id, p.name, p.sku, ` +
            `CASE WHEN p.type = 'variable' THEN COALESCE(` +
            `(SELECT MIN(COALESCE(pv."salePrice", pv.price)) ` +
            `FROM "ProductVariant" pv WHERE pv.tenant_id = $1 ` +
            `AND pv."productId" = p.id ` +
            `AND COALESCE(pv."salePrice", pv.price) IS NOT NULL), ` +
            `p."basePrice") ` +
            `ELSE COALESCE(p."salePrice", p."basePrice") END::text AS price ` +
            `FROM "Product" p WHERE p.tenant_id = $1 ` +
            `AND p."isActive" = true AND (p.name ILIKE $2 ESCAPE '\\' ` +
            `OR p.sku ILIKE $2 ESCAPE '\\' ` +
            `OR EXISTS (SELECT 1 FROM "ProductVariant" pv ` +
            `WHERE pv.tenant_id = $1 AND pv."productId" = p.id ` +
            `AND pv.sku ILIKE $2 ESCAPE '\\')) ` +
            `ORDER BY (p.sku ILIKE $4 ESCAPE '\\' ` +
            `OR p.name ILIKE $4 ESCAPE '\\') DESC, p.name ASC, p.id ASC ` +
            `LIMIT $3::int`,
          [tenantId, pattern, limit, prefix],
        );
        return rows as Array<{
          id: string;
          name: string;
          sku: string | null;
          price: string;
        }>;
      },
      READ_OPTIONS,
    );
  }

  async customers(tenantId: string, sanitized: string, limit: number) {
    const pattern = `%${escapeLikePattern(sanitized)}%`;
    const prefix = `${escapeLikePattern(sanitized)}%`;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, name, phone, COALESCE(email, '') AS email ` +
            `FROM "CustomerProfile" WHERE tenant_id = $1 ` +
            `AND (name ILIKE $2 ESCAPE '\\' OR email ILIKE $2 ESCAPE '\\' ` +
            `OR phone ILIKE $2 ESCAPE '\\') ` +
            `ORDER BY (phone ILIKE $4 ESCAPE '\\' ` +
            `OR name ILIKE $4 ESCAPE '\\') DESC, name ASC, id ASC ` +
            `LIMIT $3::int`,
          [tenantId, pattern, limit, prefix],
        );
        return rows as Array<{
          id: string;
          name: string;
          phone: string;
          email: string;
        }>;
      },
      READ_OPTIONS,
    );
  }
}
