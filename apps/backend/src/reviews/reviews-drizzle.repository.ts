import type { DatabaseService } from '../database/database.service';
import type {
  AdminReviewRow,
  LatestReviewRow,
  PublicReviewRow,
  ReviewProductSummary,
} from '../database/schema/review';

/**
 * Drizzle read path for reviews (T2-prep dual-path, flag-off).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps in
 * this table: tenant_id -> tenantId, created_at -> createdAt, and
 * TIMESTAMP(3) without time zone, which pg would otherwise parse in
 * the process time zone. `AT TIME ZONE 'UTC'` reproduces Prisma's
 * reading (wall time as UTC) as a timestamptz instant on any host TZ.
 * The pgTable in database/schema/review.ts remains the typed schema
 * description; the row types are its $inferSelect derivations, so
 * this file cannot drift from it without a type error. rating is
 * INTEGER (Prisma Int?), so pg already returns the JS number/null
 * Prisma returns — no Decimal mapping exists on this table.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "reviews") AND every query carries an explicit tenant_id predicate,
 * including the "Product" join/lookup. The tenantId argument must
 * come from requireTenantId() (validated request context), never from
 * request input.
 *
 * PII: mobile is selected ONLY by findAll (admin endpoint, exactly as
 * the Prisma path). The public queries never name the column, and
 * nothing here logs row contents.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'reviews.reads' closure flag off is the rollback. Selection lives
 * in ReviewsService via ClosureFlagsService; this repository is
 * flag-agnostic.
 */

/**
 * Public column list in PUBLIC_REVIEW_SELECT order, aliased to Prisma
 * field names so the mapped object (and its JSON key order) matches
 * the Prisma select exactly. mobile/tenantId deliberately absent.
 */
const PUBLIC_COLUMNS = [
  'r.id',
  'r."productId"',
  'r."customerName"',
  'r.rating',
  'r.text',
  'r.approved',
  `(r.created_at AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

/**
 * Full column list in Prisma model order for admin findAll (mobile
 * included — admin-only endpoint, same as the Prisma path today).
 */
const ADMIN_COLUMNS = [
  'r.tenant_id AS "tenantId"',
  'r.id',
  'r."productId"',
  'r."customerName"',
  'r.rating',
  'r.text',
  'r.mobile',
  'r.approved',
  `(r.created_at AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

/** Nested product summary columns, aliased clear of review columns. */
const PRODUCT_COLUMNS = [
  'p.id AS "product__id"',
  'p.name AS "product__name"',
  'p.slug AS "product__slug"',
  'p.images AS "product__images"',
].join(', ');

/**
 * Required relation (FK ON DELETE CASCADE), so an inner join matches
 * Prisma's include; the tenant predicate on the join is defence in
 * depth on top of RLS on both tables.
 */
const PRODUCT_JOIN =
  'JOIN "Product" p ON p.id = r."productId" AND p.tenant_id = r.tenant_id';

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

function mapProduct(row: Record<string, unknown>): ReviewProductSummary {
  return {
    id: row.product__id as string,
    name: row.product__name as string,
    slug: row.product__slug as string,
    // JSONB: pg returns the parsed value (array/object/null), as
    // Prisma returns for Product.images Json?.
    images: row.product__images ?? null,
  };
}

/** Map one raw tx.query row to the exact public Prisma select shape. */
export function mapPublicReviewRow(
  row: Record<string, unknown>,
): PublicReviewRow {
  return {
    id: row.id as string,
    productId: row.productId as string,
    customerName: row.customerName as string,
    rating: row.rating as number | null,
    text: row.text as string | null,
    approved: row.approved as boolean,
    createdAt: toDate(row.createdAt),
  };
}

/** Map one raw tx.query row to the admin findAll shape (full + product). */
export function mapAdminReviewRow(
  row: Record<string, unknown>,
): AdminReviewRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    productId: row.productId as string,
    customerName: row.customerName as string,
    rating: row.rating as number | null,
    text: row.text as string | null,
    mobile: row.mobile as string | null,
    approved: row.approved as boolean,
    createdAt: toDate(row.createdAt),
    product: mapProduct(row),
  };
}

/** Map one raw tx.query row to the findLatest shape (public + product). */
export function mapLatestReviewRow(
  row: Record<string, unknown>,
): LatestReviewRow {
  return { ...mapPublicReviewRow(row), product: mapProduct(row) };
}

export class ReviewsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Public reviews for one product slug + count, in one read-only
   * tenant transaction. Mirrors the Prisma findByProductSlug: product
   * resolved by slug first (null return -> service throws the same
   * 404), approved only, createdAt desc, page offset. page/limit
   * arrive already clamped by the service, exactly as on the Prisma
   * path. One deliberate deviation: `r.id DESC` tiebreaker (skill:
   * every list ordering gets a unique tiebreaker) — it only orders
   * rows whose createdAt ties, where Prisma's order is unspecified.
   */
  async findByProductSlug(
    tenantId: string,
    slug: string,
    page: number,
    limit: number,
  ): Promise<{ data: PublicReviewRow[]; total: number } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const products = await tx.query<{ id: string }>(
          'SELECT id FROM "Product" WHERE tenant_id = $1 AND slug = $2 LIMIT 1',
          [tenantId, slug],
        );
        if (products.length === 0) return null;

        const where =
          'r.tenant_id = $1 AND r."productId" = $2 AND r.approved = true';
        const params: unknown[] = [tenantId, products[0].id];
        const rows = await tx.query(
          `SELECT ${PUBLIC_COLUMNS} FROM "reviews" r WHERE ${where} ` +
            'ORDER BY r.created_at DESC, r.id DESC LIMIT $3 OFFSET $4',
          [...params, limit, (page - 1) * limit],
        );
        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any review count).
        const countRows = await tx.query<{ total: string }>(
          `SELECT count(*)::text AS total FROM "reviews" r WHERE ${where}`,
          params,
        );

        return {
          data: rows.map(mapPublicReviewRow),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      { accessMode: 'read-only', operationClass: 'read' },
    );
  }

  /**
   * Admin list + count in one read-only tenant transaction. Mirrors
   * the Prisma findAll: optional approved/productId filters (service
   * derives approved from status exactly as before), full rows with
   * nested product, createdAt desc (+ id tiebreaker, as above).
   * page/perPage arrive already normalised by the service.
   */
  async findAll(
    tenantId: string,
    page: number,
    perPage: number,
    filters: { approved?: boolean; productId?: string },
  ): Promise<{ data: AdminReviewRow[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['r.tenant_id = $1'];
        if (filters.approved !== undefined) {
          params.push(filters.approved);
          where.push(`r.approved = $${params.length}`);
        }
        if (filters.productId) {
          params.push(filters.productId);
          where.push(`r."productId" = $${params.length}`);
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${ADMIN_COLUMNS}, ${PRODUCT_COLUMNS} ` +
            `FROM "reviews" r ${PRODUCT_JOIN} WHERE ${whereSql} ` +
            'ORDER BY r.created_at DESC, r.id DESC ' +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );
        const countRows = await tx.query<{ total: string }>(
          `SELECT count(*)::text AS total FROM "reviews" r WHERE ${whereSql}`,
          params,
        );

        return {
          data: rows.map(mapAdminReviewRow),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      { accessMode: 'read-only', operationClass: 'read' },
    );
  }

  /** Latest approved reviews with product summary (public shape). */
  async findLatest(
    tenantId: string,
    limit: number,
  ): Promise<LatestReviewRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${PUBLIC_COLUMNS}, ${PRODUCT_COLUMNS} ` +
            `FROM "reviews" r ${PRODUCT_JOIN} ` +
            'WHERE r.tenant_id = $1 AND r.approved = true ' +
            'ORDER BY r.created_at DESC, r.id DESC LIMIT $2',
          [tenantId, limit],
        );
        return rows.map(mapLatestReviewRow);
      },
      { accessMode: 'read-only', operationClass: 'read' },
    );
  }
}
