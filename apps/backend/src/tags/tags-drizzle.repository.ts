import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle path for tags (packet3 reads; packet16-I writes,
 * dual-path flag-off, brands/categories + blocked-entries pattern).
 * 'tags.writes' covers create/update/remove/bulkDelete/merge,
 * each in one read-write tenant tx (merge's ProductTag copy +
 * productCount increment + delete were one Prisma $transaction
 * and stay one tx here; no external calls).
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
 * fallback to Prisma on a Drizzle error — flipping the 'tags.reads'/'tags.writes'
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

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

function p2025(what: string): Error & { code: string } {
  const err = new Error(`Record to update not found (${what})`) as
    Error & { code: string };
  err.code = 'P2025';
  return err;
}

function rethrowUniqueAsP2002(err: unknown): never {
  if ((err as { code?: string })?.code === '23505') {
    const mapped = new Error(
      'Unique constraint failed (Tag tenant_id/name or tenant_id/slug)',
    ) as Error & { code: string; cause?: unknown };
    mapped.code = 'P2002';
    mapped.cause = err;
    throw mapped;
  }
  throw err;
}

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

  // ── writes ('tags.writes', packet16-I) ──────────────────────────
  // Explicit tenant_id=$1 everywhere; AS alias on INSERTs;
  // @updatedAt bumped explicitly; id app-generated. Returning shape
  // is the bare Prisma Tag row (create/update had no _count include).

  /** create; null = slug already exists (service throws Conflict). */
  async createTag(
    tenantId: string, dto: { name: string; slug: string },
  ): Promise<TagRow | null> {
    try {
      return await this.database.withTenant(tenantId, async (tx) => {
        const existing = await tx.query(
          `SELECT t.id FROM "Tag" t WHERE t.tenant_id = $1 AND t.slug = $2 LIMIT 1`,
          [tenantId, dto.slug]);
        if (existing.length > 0) return null;
        const rows = await tx.query(
          `INSERT INTO "Tag" AS t (tenant_id, id, name, slug, ` +
            `"productCount", "createdAt", "updatedAt") VALUES ` +
            `($1, $2, $3, $4, 0, (now() AT TIME ZONE 'UTC'), ` +
            `(now() AT TIME ZONE 'UTC')) RETURNING ${TAG_COLUMNS}`,
          [tenantId, randomUUID(), dto.name, dto.slug]);
        return mapTagRow(rows[0]);
      }, WRITE_OPTIONS);
    } catch (err) { rethrowUniqueAsP2002(err); }
  }

  /**
   * update; null = slug held by another tag (Conflict), missing id
   * throws P2025 (service maps to NotFound). Only defined dto
   * fields are set, as Prisma strips undefined.
   */
  async updateTag(
    tenantId: string, id: string, dto: { name?: string; slug?: string },
  ): Promise<TagRow | null> {
    try {
      return await this.database.withTenant(tenantId, async (tx) => {
        const tag = await tx.query(
          `SELECT t.id FROM "Tag" t WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1`,
          [tenantId, id]);
        if (tag.length === 0) throw p2025('Tag update');
        if (dto.slug) {
          const existing = await tx.query(
            `SELECT t.id FROM "Tag" t WHERE t.tenant_id = $1 AND t.slug = $2 LIMIT 1`,
            [tenantId, dto.slug]);
          if (existing.length > 0 && existing[0].id !== id) return null;
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        if (dto.name !== undefined) { params.push(dto.name); sets.push(`name = $${params.length}`); }
        if (dto.slug !== undefined) { params.push(dto.slug); sets.push(`slug = $${params.length}`); }
        sets.push(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
        const rows = await tx.query(
          `UPDATE "Tag" AS t SET ${sets.join(', ')} ` +
            `WHERE t.tenant_id = $1 AND t.id = $2 RETURNING ${TAG_COLUMNS}`,
          params);
        if (rows.length === 0) throw p2025('Tag update');
        return mapTagRow(rows[0]);
      }, WRITE_OPTIONS);
    } catch (err) { rethrowUniqueAsP2002(err); }
  }

  /** remove; 0 rows -> P2025. ProductTag rows cascade via FK. */
  async deleteTag(tenantId: string, id: string): Promise<void> {
    await this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `DELETE FROM "Tag" WHERE tenant_id = $1 AND id = $2 RETURNING id`,
        [tenantId, id]);
      if (rows.length === 0) throw p2025('Tag delete');
    }, WRITE_OPTIONS);
  }

  /** bulkDelete: deleteMany id IN ids -> affected count. */
  async bulkDeleteTags(tenantId: string, ids: string[]): Promise<number> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `DELETE FROM "Tag" WHERE tenant_id = $1 AND id = ANY($2::text[]) ` +
          `RETURNING id`, [tenantId, ids]);
      return rows.length;
    }, WRITE_OPTIONS);
  }

  /**
   * merge in one tx: copy ProductTag links not already on keep
   * (INSERT..SELECT NOT EXISTS = Prisma's prefilter + createMany),
   * productCount += moved (only when moved > 0, as Prisma), then
   * delete remove (its links cascade). Any failure rolls the whole
   * merge back. Returns which side was missing, if any.
   */
  async mergeTags(
    tenantId: string, keepId: string, removeId: string,
  ): Promise<'ok' | 'keep-not-found' | 'remove-not-found'> {
    return this.database.withTenant(tenantId, async (tx) => {
      const found = await tx.query(
        `SELECT t.id FROM "Tag" t WHERE t.tenant_id = $1 AND t.id = ANY($2::text[])`,
        [tenantId, [keepId, removeId]]);
      const ids = new Set(found.map((r) => r.id as string));
      if (!ids.has(keepId)) return 'keep-not-found';
      if (!ids.has(removeId)) return 'remove-not-found';
      const moved = await tx.query(
        `INSERT INTO "ProductTag" AS pt (tenant_id, "productId", "tagId") ` +
          `SELECT $1, src."productId", $2 FROM "ProductTag" src ` +
          `WHERE src.tenant_id = $1 AND src."tagId" = $3 AND NOT EXISTS (` +
          `SELECT 1 FROM "ProductTag" k WHERE k.tenant_id = $1 ` +
          `AND k."tagId" = $2 AND k."productId" = src."productId") ` +
          `RETURNING pt."productId"`,
        [tenantId, keepId, removeId]);
      if (moved.length > 0) {
        await tx.query(
          `UPDATE "Tag" SET "productCount" = "productCount" + $3, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2`,
          [tenantId, keepId, moved.length]);
      }
      await tx.query(
        `DELETE FROM "Tag" WHERE tenant_id = $1 AND id = $2`,
        [tenantId, removeId]);
      return 'ok';
    }, WRITE_OPTIONS);
  }
}
