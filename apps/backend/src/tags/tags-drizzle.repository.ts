import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for tags (packet3, dual-path flag-off,
 * brands/categories pattern).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps in
 * this table: the tenant_id -> tenantId alias, TIMESTAMP(3) without
 * time zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading on
 * any host TZ), the denormalised productCount column sitting next to
 * the live _count.products, and the facet EXISTS gate.
 *
 * There is no database/schema/tag.ts yet, so TagRow is declared here
 * in Prisma model order; it must be checked against that schema file
 * when the integration packet adds it (golden proof, DEC-22).
 *
 * _count.products counts "ProductTag" rows (the Tag.products relation
 * is ProductTag[]), NOT "Product" rows. It is a correlated count
 * subquery in the same statement as the parent row (brands/categories
 * precedent), never a LEFT JOIN + GROUP BY (fan-out risk). The
 * subquery carries its own tenant_id = $1 predicate: Prisma's _count
 * runs under RLS on "ProductTag", so a (corrupt) cross-tenant link
 * pointing at this tag is already invisible there — the explicit
 * predicate only narrows to the same rows, defence-in-depth. The
 * count is UNFILTERED in findFacets too: Prisma's _count counts every
 * link even though facet membership requires a visible product.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on "Tag",
 * "ProductTag" and "Product") AND every query/subquery carries an
 * explicit tenant_id = $1 predicate. The tenantId argument must come
 * from requireTenantId() (validated request context), never from
 * request input. Note the Prisma path has NO tenant filter in the
 * query itself — it relies on RLS alone; the explicit predicates here
 * only narrow to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the 'tags.reads'
 * closure flag off is the rollback. Selection lives in TagsService
 * via ClosureFlagsService; this repository is flag-agnostic.
 */

/**
 * Row shape returned to callers. Identical to the Prisma Tag row:
 * { tenantId, id, name, slug, productCount, createdAt: Date,
 * updatedAt: Date }. Reads additionally carry _count.products (see
 * TagWithCountRow below).
 */
export interface TagRow {
  tenantId: string;
  id: string;
  name: string;
  slug: string;
  productCount: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const TAG_COLUMNS = [
  't.tenant_id AS "tenantId"',
  't.id',
  't.name',
  't.slug',
  't."productCount"',
  `(t."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(t."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

/**
 * _count.products as a correlated subquery over "ProductTag".
 * count(*) is bigint; ::text pins the wire type and Number() restores
 * the JS number Prisma's _count returns (exact to 2^53, far beyond
 * any link count). $1 is the tenant id in every query below.
 */
const PRODUCTS_COUNT =
  `(SELECT count(*)::text FROM "ProductTag" pt ` +
  `WHERE pt.tenant_id = $1 AND pt."tagId" = t.id) ` +
  `AS "productsCount"`;

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma Tag row shape. */
export function mapTagRow(row: Record<string, unknown>): TagRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    productCount: row.productCount as number,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Read row: Prisma include { _count: { select: { products } } }. */
export type TagWithCountRow = TagRow & {
  _count: { products: number };
};

function mapTagWithCountRow(row: Record<string, unknown>): TagWithCountRow {
  return {
    ...mapTagRow(row),
    _count: { products: Number(row.productsCount ?? 0) },
  };
}

/**
 * Escape LIKE/ILIKE metacharacters so search text matches literally
 * (skill: mode 'insensitive' = ILIKE + escaped % _ \). Backslash is
 * the escape character (declared via ESCAPE '\' in the query); it is
 * escaped first by the single-pass replace.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class TagsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Full list in one read-only tenant transaction. Mirrors the Prisma
   * findAll exactly: optional name contains-insensitive filter (an
   * empty/undefined search is no filter, same falsy check as the
   * Prisma path), no pagination/meta (the service returns the bare
   * array), _count.products, name asc. One deliberate deviation:
   * `id ASC` tiebreaker (skill: every list ordering gets a unique
   * tiebreaker) — name is unique per tenant, so it can only order
   * rows Prisma's order leaves unspecified.
   */
  async findAll(tenantId: string, search?: string): Promise<TagWithCountRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['t.tenant_id = $1'];
        if (search) {
          params.push(`%${escapeLikePattern(search)}%`);
          where.push(`t.name ILIKE $${params.length} ESCAPE '\\'`);
        }
        const rows = await tx.query(
          `SELECT ${TAG_COLUMNS}, ${PRODUCTS_COUNT} ` +
            `FROM "Tag" t WHERE ${where.join(' AND ')} ` +
            `ORDER BY t.name ASC, t.id ASC`,
          params,
        );
        return rows.map(mapTagWithCountRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * PLP facet list: only tags carried by at least one VISIBLE product
   * (active, not a draft) — the Prisma `products: { some: { product:
   * { isActive: true, status: { not: 'draft' } } } }` as an EXISTS
   * over "ProductTag" joined to "Product" (skill: some -> EXISTS).
   * status is TEXT NOT NULL, so `<> 'draft'` is exactly Prisma's
   * `not: 'draft'` with no NULL-semantics gap. Both link and product
   * carry the explicit tenant predicate (RLS already scopes both on
   * the Prisma path). Shape/order/_count identical to findAll; the
   * _count stays unfiltered (see header).
   */
  async findFacets(tenantId: string): Promise<TagWithCountRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${TAG_COLUMNS}, ${PRODUCTS_COUNT} ` +
            `FROM "Tag" t ` +
            `WHERE t.tenant_id = $1 AND EXISTS (` +
            `SELECT 1 FROM "ProductTag" pt ` +
            `JOIN "Product" p ON p.id = pt."productId" ` +
            `WHERE pt.tenant_id = $1 AND pt."tagId" = t.id ` +
            `AND p.tenant_id = $1 AND p."isActive" = $2 ` +
            `AND p.status <> $3) ` +
            `ORDER BY t.name ASC, t.id ASC`,
          [tenantId, true, 'draft'],
        );
        return rows.map(mapTagWithCountRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single row by id within the tenant, with _count.products — or
   * null (service throws the identical 404). Wrong-tenant id = null,
   * never an existence leak.
   */
  async findOne(tenantId: string, id: string): Promise<TagWithCountRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${TAG_COLUMNS}, ${PRODUCTS_COUNT} ` +
            `FROM "Tag" t ` +
            `WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapTagWithCountRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }
}
