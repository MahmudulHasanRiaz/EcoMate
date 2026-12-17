import type { DatabaseService } from '../database/database.service';
import type { CategoryRow } from '../database/schema/category';

/**
 * Drizzle read path for categories (T2-prep, dual-path, flag-off).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps in
 * this table: the tenant_id -> tenantId alias, TIMESTAMP(3) without
 * time zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading on
 * any host TZ), the self-relation children/parent includes, and
 * _count.productCategories. The pgTable in database/schema/category.ts
 * remains the typed schema description; CategoryRow is its
 * $inferSelect, so this file cannot drift from it without a type
 * error.
 *
 * Includes are parent-first + one bounded children query
 * (parentId = ANY($ids)), never a relational deep join (skill:
 * deep-OFFSET / JSON-building trap) and never N+1. _count is a
 * correlated count over "ProductCategory" with an explicit tenant
 * predicate, in the same statement as the parent row.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "Category" and "ProductCategory") AND every query carries an
 * explicit tenant_id = $1 predicate. The tenantId argument must come
 * from requireTenantId() (validated request context), never from
 * request input. Note the Prisma path has NO tenant filter in the
 * query itself — it relies on RLS alone; the explicit predicate here
 * only narrows to the same rows.
 *
 * Ordering: Prisma orders by sortOrder/menuSortOrder alone, so tie
 * order is unspecified there. `id ASC` is added as the unique
 * tiebreaker (skill rule) — it only orders rows whose sort key ties.
 * The children include has no Prisma orderBy at all (unspecified);
 * children are ordered sortOrder ASC, id ASC to match the parent
 * list's ordering discipline. Both are deliberate, documented
 * deviations inside previously-unspecified order; golden tests must
 * compare tie-heavy corpora as sets per tie group, not byte order.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'categories.reads' closure flag off is the rollback. Selection
 * lives in CategoriesService via ClosureFlagsService; this repository
 * is flag-agnostic. Cache and media enrichment stay in the service,
 * outside this DB read, exactly as on the Prisma path.
 */

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 * sizeChartId is last: it is declared after the relation fields in
 * prisma/schema.prisma and last in the baseline CREATE TABLE.
 */
const CATEGORY_COLUMNS = [
  'c.tenant_id AS "tenantId"',
  'c.id',
  'c.name',
  'c.slug',
  'c."parentId"',
  'c.image',
  'c."sortOrder"',
  'c."showInMenu"',
  'c."menuSortOrder"',
  'c."isActive"',
  `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'c."sizeChartId"',
].join(', ');

/**
 * _count.productCategories as a correlated subquery. count(*) is
 * bigint; ::text pins the wire type and Number() restores the JS
 * number Prisma's _count returns (exact to 2^53, far beyond any
 * product-category count).
 */
const PRODUCT_CATEGORIES_COUNT =
  `(SELECT count(*)::text FROM "ProductCategory" pc ` +
  `WHERE pc.tenant_id = $1 AND pc."categoryId" = c.id) ` +
  `AS "productCategoriesCount"`;

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma Category row shape. */
export function mapCategoryRow(row: Record<string, unknown>): CategoryRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    parentId: row.parentId as string | null,
    image: row.image as string | null,
    sortOrder: row.sortOrder as number,
    showInMenu: row.showInMenu as boolean,
    menuSortOrder: row.menuSortOrder as number,
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    sizeChartId: row.sizeChartId as string | null,
  };
}

/** findAll row: Prisma include { children (active), _count }. */
export type CategoryListRow = CategoryRow & {
  children: CategoryRow[];
  _count: { productCategories: number };
};

/** findOne row: Prisma include { children (all), parent, _count }. */
export type CategoryDetailRow = CategoryRow & {
  children: CategoryRow[];
  parent: CategoryRow | null;
  _count: { productCategories: number };
};

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class CategoriesDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /** Flat menu list; tree assembly + enrichment stay in the service. */
  async findMenuCategories(tenantId: string): Promise<CategoryRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CATEGORY_COLUMNS} FROM "Category" c ` +
            `WHERE c.tenant_id = $1 AND c."showInMenu" = $2 ` +
            `AND c."isActive" = $3 ` +
            `ORDER BY c."menuSortOrder" ASC, c.id ASC`,
          [tenantId, true, true],
        );
        return rows.map(mapCategoryRow);
      },
      READ_OPTIONS,
    );
  }

  /** Flat active list; tree assembly + enrichment stay in the service. */
  async findTree(tenantId: string): Promise<CategoryRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CATEGORY_COLUMNS} FROM "Category" c ` +
            `WHERE c.tenant_id = $1 AND c."isActive" = $2 ` +
            `ORDER BY c."sortOrder" ASC, c.id ASC`,
          [tenantId, true],
        );
        return rows.map(mapCategoryRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Full-set list mirroring the Prisma findAll: optional isActive
   * filter, sortOrder asc, children restricted to active, _count.
   * Parent + children run in one read-only tenant transaction.
   */
  async findAll(
    tenantId: string,
    isActive?: boolean,
  ): Promise<CategoryListRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['c.tenant_id = $1'];
        if (isActive !== undefined) {
          params.push(isActive);
          where.push(`c."isActive" = $${params.length}`);
        }
        const rows = await tx.query(
          `SELECT ${CATEGORY_COLUMNS}, ${PRODUCT_CATEGORIES_COUNT} ` +
            `FROM "Category" c WHERE ${where.join(' AND ')} ` +
            `ORDER BY c."sortOrder" ASC, c.id ASC`,
          params,
        );
        if (rows.length === 0) return [];

        const childRows = await tx.query(
          `SELECT ${CATEGORY_COLUMNS} FROM "Category" c ` +
            `WHERE c.tenant_id = $1 AND c."parentId" = ANY($2::text[]) ` +
            `AND c."isActive" = $3 ` +
            `ORDER BY c."sortOrder" ASC, c.id ASC`,
          [tenantId, rows.map((r) => r.id as string), true],
        );
        const childrenByParent = new Map<string, CategoryRow[]>();
        for (const childRow of childRows) {
          const child = mapCategoryRow(childRow);
          const siblings = childrenByParent.get(child.parentId as string);
          if (siblings) siblings.push(child);
          else childrenByParent.set(child.parentId as string, [child]);
        }

        return rows.map((row) => ({
          ...mapCategoryRow(row),
          children: childrenByParent.get(row.id as string) ?? [],
          _count: {
            productCategories: Number(row.productCategoriesCount ?? 0),
          },
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single row by id within the tenant, with all children, parent and
   * _count — or null (service throws the identical 404). Children and
   * parent queries run only when the category exists (parent only
   * when parentId is set), all in one read-only tenant transaction.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<CategoryDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CATEGORY_COLUMNS}, ${PRODUCT_CATEGORIES_COUNT} ` +
            `FROM "Category" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        const row = rows[0];

        const childRows = await tx.query(
          `SELECT ${CATEGORY_COLUMNS} FROM "Category" c ` +
            `WHERE c.tenant_id = $1 AND c."parentId" = $2 ` +
            `ORDER BY c."sortOrder" ASC, c.id ASC`,
          [tenantId, id],
        );

        let parent: CategoryRow | null = null;
        if (row.parentId !== null && row.parentId !== undefined) {
          const parentRows = await tx.query(
            `SELECT ${CATEGORY_COLUMNS} FROM "Category" c ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
            [tenantId, row.parentId as string],
          );
          parent =
            parentRows.length > 0 ? mapCategoryRow(parentRows[0]) : null;
        }

        return {
          ...mapCategoryRow(row),
          children: childRows.map(mapCategoryRow),
          parent,
          _count: {
            productCategories: Number(row.productCategoriesCount ?? 0),
          },
        };
      },
      READ_OPTIONS,
    );
  }
}
