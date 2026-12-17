import type { DatabaseService } from '../database/database.service';
import type { BrandRow } from '../database/schema/brand';

/**
 * Drizzle read path for brands (T2-prep, dual-path flag-off,
 * designations/categories pattern).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps in
 * this table: the tenant_id -> tenantId alias, TIMESTAMP(3) without
 * time zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading on
 * any host TZ), nullable logo, and _count.products. The pgTable in
 * database/schema/brand.ts remains the typed schema description;
 * BrandRow is its $inferSelect, so this file cannot drift from it
 * without a type error.
 *
 * _count.products is a correlated count subquery over "Product" in the
 * same statement as the parent row (categories precedent), never a
 * LEFT JOIN + GROUP BY (which would need every Brand column grouped
 * and risks fan-out if the join ever widens). The subquery carries its
 * own tenant_id = $1 predicate: Prisma's _count runs under RLS on
 * "Product", so a (corrupt) cross-tenant product pointing at this
 * brand is already invisible there — the explicit predicate only
 * narrows to the same rows, defence-in-depth.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on "Brand"
 * and "Product") AND every query carries an explicit tenant_id = $1
 * predicate. The tenantId argument must come from requireTenantId()
 * (validated request context), never from request input. Note the
 * Prisma path has NO tenant filter in the query itself — it relies on
 * RLS alone; the explicit predicate here only narrows to the same
 * rows.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the 'brands.reads'
 * closure flag off is the rollback. Selection lives in BrandsService
 * via ClosureFlagsService; this repository is flag-agnostic.
 */

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const BRAND_COLUMNS = [
  'b.tenant_id AS "tenantId"',
  'b.id',
  'b.name',
  'b.slug',
  'b.logo',
  'b."isActive"',
  `(b."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(b."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

/**
 * _count.products as a correlated subquery. count(*) is bigint;
 * ::text pins the wire type and Number() restores the JS number
 * Prisma's _count returns (exact to 2^53, far beyond any product
 * count). $1 is the tenant id in both queries below.
 */
const PRODUCTS_COUNT =
  `(SELECT count(*)::text FROM "Product" p ` +
  `WHERE p.tenant_id = $1 AND p."brandId" = b.id) ` +
  `AS "productsCount"`;

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma Brand row shape. */
export function mapBrandRow(row: Record<string, unknown>): BrandRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    logo: row.logo as string | null,
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Read row: Prisma include { _count: { select: { products } } }. */
export type BrandWithCountRow = BrandRow & {
  _count: { products: number };
};

function mapBrandWithCountRow(row: Record<string, unknown>): BrandWithCountRow {
  return {
    ...mapBrandRow(row),
    _count: { products: Number(row.productsCount ?? 0) },
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class BrandsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Full list in one read-only tenant transaction. Mirrors the Prisma
   * findAll exactly: optional isActive filter (activeOnly), no
   * pagination/meta (the service returns the bare array), _count.
   * products, createdAt desc. One deliberate deviation: `id DESC`
   * tiebreaker (skill: every list ordering gets a unique tiebreaker;
   * cookbook list shape) — it only orders rows whose createdAt ties,
   * where Prisma's order is unspecified.
   */
  async findAll(
    tenantId: string,
    activeOnly = false,
  ): Promise<BrandWithCountRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['b.tenant_id = $1'];
        if (activeOnly) {
          params.push(true);
          where.push(`b."isActive" = $${params.length}`);
        }
        const rows = await tx.query(
          `SELECT ${BRAND_COLUMNS}, ${PRODUCTS_COUNT} ` +
            `FROM "Brand" b WHERE ${where.join(' AND ')} ` +
            `ORDER BY b."createdAt" DESC, b.id DESC`,
          params,
        );
        return rows.map(mapBrandWithCountRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single row by id within the tenant, with _count.products — or
   * null (service throws the identical 404). Wrong-tenant id = null,
   * never an existence leak.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<BrandWithCountRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${BRAND_COLUMNS}, ${PRODUCTS_COUNT} ` +
            `FROM "Brand" b ` +
            `WHERE b.tenant_id = $1 AND b.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapBrandWithCountRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }
}
