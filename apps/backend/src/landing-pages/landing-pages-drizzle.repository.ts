import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for landing pages (packet6, dual-path flag-off,
 * tags/cms-pages pattern).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps in
 * this table: the tenant_id -> tenantId alias, TIMESTAMP(3) without
 * time zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading on
 * any host TZ), the nullable publishedAt, the JSONB
 * sections/productIds/comboIds/trackingJson, and the public select
 * that deliberately omits tenantId.
 *
 * JSONB values are passed through untouched: pg already parses JSONB
 * into the same JS value Prisma returns (object/array/primitive), and
 * SQL NULL arrives as null. They are never stringified, re-parsed or
 * defaulted, so a stored value survives byte-for-byte at the JS level.
 * (DbNull vs JsonNull both surface as null on the Prisma read too;
 * the golden corpus must pin that on a real DB before any flip.)
 *
 * There is no database/schema/landing-page.ts yet, so the row types
 * are declared here in Prisma model / PUBLIC_PAGE_SELECT order; they
 * must be checked against that schema file when the integration
 * packet adds it (golden proof, DEC-22).
 *
 * Tenant isolation is defence-in-depth: "LandingPage" is
 * tenant-scoped (tenant_id NOT NULL, FORCE RLS + tenant_isolation
 * policy), so withTenant sets the tx-local app.tenant_id GUC AND
 * every query carries an explicit tenant_id = $1 predicate. The
 * tenantId argument must come from requireTenantId() (validated
 * request context), never from request input. Note the Prisma path
 * has NO tenant filter in the query itself — it relies on RLS alone;
 * the explicit predicate here only narrows to the same rows.
 *
 * Public-route caveat (brands precedent): findBySlug /
 * findPublishedBySlug back @Public() routes (preview/:slug,
 * published/:slug). @Public() only bypasses the auth guard —
 * TenantMiddleware still host-resolves the tenant into request
 * context, so a normal storefront request carries one. But a request
 * on an unknown host (or one relying on the DEFAULT_TENANT_ID bridge,
 * which requireTenantId() does not honour) has NO context: with a
 * tenant cohort configured the closure stays off and Prisma serves
 * it; globally enabled with no cohort, requireTenantId() throws
 * TENANT_CONTEXT_REQUIRED before any query. Do not enable
 * 'landing-pages.reads' globally until the public routes are proven
 * to always arrive host-resolved (golden/shadow proof, DEC-22/27).
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'landing-pages.reads' closure flag off is the rollback. Selection
 * lives in LandingPagesService via ClosureFlagsService; this
 * repository is flag-agnostic. The custom-code serving gate stays in
 * the service and applies to rows from either path identically.
 */

/** Exact Prisma LandingPage row shape, fields in model order. */
export interface LandingPageRow {
  tenantId: string;
  id: string;
  title: string;
  slug: string;
  pageType: string;
  templateId: string | null;
  sections: unknown;
  customHtml: string | null;
  customCss: string | null;
  customJs: string | null;
  productIds: unknown;
  comboIds: unknown;
  trackingJson: unknown;
  isActive: boolean;
  isDraft: boolean;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * PUBLIC_PAGE_SELECT shape (findBySlug / findPublishedBySlug), keys
 * in Prisma select order. No tenantId — echoing it only helps
 * cross-tenant probing (see the service).
 */
export interface LandingPagePublicRow {
  id: string;
  title: string;
  slug: string;
  pageType: string;
  templateId: string | null;
  sections: unknown;
  customHtml: string | null;
  customCss: string | null;
  customJs: string | null;
  productIds: unknown;
  comboIds: unknown;
  trackingJson: unknown;
  isActive: boolean;
  isDraft: boolean;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Column lists in Prisma model / select order, aliased to Prisma
 * field names so the mapped object (and its JSON key order) matches
 * a Prisma row exactly. Only tenant_id needs an alias; the rest are
 * already the quoted camelCase column names from the baseline
 * migration (+ customJs, 20261210150000).
 */
const LANDING_PAGE_COLUMNS = [
  'lp.tenant_id AS "tenantId"',
  'lp.id',
  'lp.title',
  'lp.slug',
  'lp."pageType"',
  'lp."templateId"',
  'lp.sections',
  'lp."customHtml"',
  'lp."customCss"',
  'lp."customJs"',
  'lp."productIds"',
  'lp."comboIds"',
  'lp."trackingJson"',
  'lp."isActive"',
  'lp."isDraft"',
  `(lp."publishedAt" AT TIME ZONE 'UTC') AS "publishedAt"`,
  `(lp."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(lp."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

/** PUBLIC_PAGE_SELECT columns: the full list minus tenant_id. */
const PUBLIC_PAGE_COLUMNS = [
  'lp.id',
  'lp.title',
  'lp.slug',
  'lp."pageType"',
  'lp."templateId"',
  'lp.sections',
  'lp."customHtml"',
  'lp."customCss"',
  'lp."customJs"',
  'lp."productIds"',
  'lp."comboIds"',
  'lp."trackingJson"',
  'lp."isActive"',
  'lp."isDraft"',
  `(lp."publishedAt" AT TIME ZONE 'UTC') AS "publishedAt"`,
  `(lp."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(lp."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

function toNullableDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/** JSONB: pass through exactly as pg parsed it (null stays null). */
function jsonb(value: unknown): unknown {
  return value === undefined ? null : value;
}

/** Map one raw tx.query row to the exact Prisma LandingPage shape. */
export function mapLandingPageRow(
  row: Record<string, unknown>,
): LandingPageRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    title: row.title as string,
    slug: row.slug as string,
    pageType: row.pageType as string,
    templateId: row.templateId as string | null,
    sections: jsonb(row.sections),
    customHtml: row.customHtml as string | null,
    customCss: row.customCss as string | null,
    customJs: row.customJs as string | null,
    productIds: jsonb(row.productIds),
    comboIds: jsonb(row.comboIds),
    trackingJson: jsonb(row.trackingJson),
    isActive: row.isActive as boolean,
    isDraft: row.isDraft as boolean,
    publishedAt: toNullableDate(row.publishedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Map one raw row to the PUBLIC_PAGE_SELECT shape (no tenantId). */
export function mapLandingPagePublicRow(
  row: Record<string, unknown>,
): LandingPagePublicRow {
  return {
    id: row.id as string,
    title: row.title as string,
    slug: row.slug as string,
    pageType: row.pageType as string,
    templateId: row.templateId as string | null,
    sections: jsonb(row.sections),
    customHtml: row.customHtml as string | null,
    customCss: row.customCss as string | null,
    customJs: row.customJs as string | null,
    productIds: jsonb(row.productIds),
    comboIds: jsonb(row.comboIds),
    trackingJson: jsonb(row.trackingJson),
    isActive: row.isActive as boolean,
    isDraft: row.isDraft as boolean,
    publishedAt: toNullableDate(row.publishedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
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

export class LandingPagesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Paginated admin list in one read-only tenant transaction.
   * Mirrors the Prisma list exactly: page/perPage/search already
   * normalised by the service (clamp + trim, identically on both
   * paths; an empty search is no filter, same falsy check), optional
   * title/slug contains-insensitive search, status mapping
   * (published = isActive && !isDraft, draft = isDraft,
   * unpublished = !isActive && !isDraft, anything else = no status
   * filter), same { data, meta } shape, updatedAt desc. Data + count
   * run in one transaction (Prisma runs them as two pooled queries;
   * one snapshot can only be more consistent). One deliberate
   * deviation: `id DESC` tiebreaker (skill: every list ordering gets
   * a unique tiebreaker) — it only orders rows whose updatedAt ties,
   * where Prisma's order is unspecified, keeping pagination stable.
   */
  async list(
    tenantId: string,
    page: number,
    perPage: number,
    search?: string,
    status?: string,
  ): Promise<{
    data: LandingPageRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['lp.tenant_id = $1'];
        if (search) {
          params.push(`%${escapeLikePattern(search)}%`);
          where.push(
            `(lp.title ILIKE $${params.length} ESCAPE '\\' ` +
              `OR lp.slug ILIKE $${params.length} ESCAPE '\\')`,
          );
        }
        if (status === 'published') {
          params.push(true, false);
          where.push(
            `lp."isActive" = $${params.length - 1} ` +
              `AND lp."isDraft" = $${params.length}`,
          );
        } else if (status === 'draft') {
          params.push(true);
          where.push(`lp."isDraft" = $${params.length}`);
        } else if (status === 'unpublished') {
          params.push(false, false);
          where.push(
            `lp."isActive" = $${params.length - 1} ` +
              `AND lp."isDraft" = $${params.length}`,
          );
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${LANDING_PAGE_COLUMNS} ` +
            `FROM "LandingPage" lp WHERE ${whereSql} ` +
            `ORDER BY lp."updatedAt" DESC, lp.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any landing-page count). Same WHERE/params
        // as the data query, minus LIMIT/OFFSET.
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "LandingPage" lp ` +
            `WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapLandingPageRow),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single full row by id within the tenant — or null (service
   * throws the identical 404). Wrong-tenant id = null, never an
   * existence leak.
   */
  async findById(
    tenantId: string,
    id: string,
  ): Promise<LandingPageRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${LANDING_PAGE_COLUMNS} FROM "LandingPage" lp ` +
            `WHERE lp.tenant_id = $1 AND lp.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapLandingPageRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Preview read by slug (any status), PUBLIC_PAGE_SELECT shape — or
   * null. The service keeps the 404 and the custom-code serving gate,
   * exactly as on the Prisma path. (tenant_id, slug) is unique, so
   * LIMIT 1 loses nothing.
   */
  async findBySlug(
    tenantId: string,
    slug: string,
  ): Promise<LandingPagePublicRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${PUBLIC_PAGE_COLUMNS} FROM "LandingPage" lp ` +
            `WHERE lp.tenant_id = $1 AND lp.slug = $2 LIMIT 1`,
          [tenantId, slug],
        );
        return rows.length > 0 ? mapLandingPagePublicRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Published read by slug: isActive && !isDraft as bound parameters,
   * PUBLIC_PAGE_SELECT shape — or null (service 404 + custom-code
   * gate, identical to Prisma).
   */
  async findPublishedBySlug(
    tenantId: string,
    slug: string,
  ): Promise<LandingPagePublicRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${PUBLIC_PAGE_COLUMNS} FROM "LandingPage" lp ` +
            `WHERE lp.tenant_id = $1 AND lp.slug = $2 ` +
            `AND lp."isActive" = $3 AND lp."isDraft" = $4 LIMIT 1`,
          [tenantId, slug, true, false],
        );
        return rows.length > 0 ? mapLandingPagePublicRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }
}
