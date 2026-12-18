import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';

/**
 * Drizzle read path for products (packet9 batch C, dual-path
 * flag-off, customers/coupons pattern). Covers the pure product
 * read cluster — the largest safe slice:
 * - findAll: offset list + count, every filter (search incl.
 *   variant-SKU / variant-attribute-value match, category +
 *   descendants, tag slug, brand slug, price range, hasStock
 *   availability rule, type/isActive/isFeatured/ids/status) and
 *   every sort (createdAt/name, effectivePrice, popularity
 *   orderItems count), list include (brand full, category
 *   select, productCategories + category select, variants +
 *   attribute-value select).
 * - findAllCursor: keyset list + count (createdAt and
 *   effectivePrice cursors), same filters/include. Category may
 *   arrive as a slug here (resolved inside the transaction).
 * - findBySlug: public detail (brand/category full, variants +
 *   attribute values full, productCategories + category full,
 *   _count.orderItems). Cache, derivative enrichment, HTML
 *   image rewrite and the public-field strip stay in the
 *   service on both paths.
 * - findOne: admin detail (brand select, category full,
 *   productCategories + category select, variants ordered by
 *   sortOrder + attribute values full, comboItems + combo
 *   select).
 * - resolveCategorySlug / getCategoryWithDescendants: the
 *   category lookups the list paths (and the controller) use.
 * - checkSlugAvailability / checkSkuAvailability: the public
 *   availability reads (product + variant SKU).
 * - physicalInventorySums: the PhysicalInventory groupBy behind
 *   enrichProductsWithAvailableStock (read-only stock sums; the
 *   availableStock arithmetic itself stays in the service,
 *   shared by both paths).
 *
 * Write (packet18-D, 'products.writes'): reorderVariants —
 * sortOrder + updatedAt, never a stock/price column.
 * Packet19-E expansion (same closure, flag OFF): syncTags
 * (tag links + productCount counters; callers create/update/
 * drafts stay Prisma-pinned and syncTags was already a
 * separate sequential step after their write, never inside
 * their transaction — one tx here is an atomicity tightening),
 * updateVariant ONLY when no price/salePrice/standardCost is
 * supplied (sku/image/images; media sync + syncEffectivePrice
 * helper stay service-side exactly as today), and remove's
 * DB writes (precheck/variant ids, combo-item delete,
 * product delete, store mappings read) at the exact same
 * orchestration points — media detach, cache invalidate and
 * the exactly-once store-delete sync enqueue stay in the
 * service, unchanged and post-delete.
 * EXCLUSIONS — deliberately PINNED Prisma:
 * - Every other write and every read inside its closure:
 *   create/update (stock quantities + ManagedStockLedger,
 *   price arithmetic, media sync), drafts
 *   (create/update/publish), bulkRemove/bulkUpdate (delegate
 *   to remove/update), generateVariants (price + stock
 *   creation), updateVariant WITH any price field,
 *   removeVariant(s) (stock rows + effective-price
 *   recompute), syncEffectivePrice (price arithmetic),
 *   stock adjustments and their internal existence/SKU/tag
 *   checks. A write closure must never split across pools.
 *   The one
 *   inherited read is findOne as the post-write read-back of
 *   generateVariants/reorderVariants (suppliers precedent: it
 *   was never atomic with the write on the Prisma path either).
 * - Media derivative enrichment (MediaResolverService.resolve)
 *   rides the 'media.reads' closure since packet11-D (tenant-
 *   context gated; no tenant = Prisma), not this closure. The
 *   findBySlug cache stays in-memory on both paths. No other
 *   pure product read remains: hasStock already inlines the
 *   findInStockProductIds rule above, and every remaining
 *   delegate read sits inside a write closure (excluded).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a
 * future Rust/SQLx service reuses verbatim, and it gives exact
 * control over the shape traps here: tenant_id -> tenantId,
 * managedStockQuantity -> the "stock" column, TIMESTAMP(3)
 * without time zone (`AT TIME ZONE 'UTC'` reproduces Prisma's
 * wall-time-as-UTC reading on any host TZ), the Decimal
 * columns, JSONB passthrough (pg parses to the same JS values
 * Prisma returns; SQL NULL and JSON 'null' both read back as
 * JS null, as on the Prisma path), and parent-first bounded
 * child queries (= ANY($ids), never a relational deep join /
 * deep-OFFSET JSON trap, never N+1).
 *
 * DECIMAL / MONEY — prep-only, NOT finalised, golden proof owed
 * (coupons precedent): basePrice/salePrice/effectivePrice/
 * standardCost (product + variant), variant price/salePrice
 * and ComboItem.price are DECIMAL(10,2). Each is pinned ::text
 * in SQL and mapped through `new Prisma.Decimal(value)` — the
 * identical class Prisma itself returns, with identical JSON,
 * built from the exact decimal string, never a float.
 * Nullable Decimals map SQL NULL -> null, never Decimal(0).
 * Price-range and price-cursor bounds arrive as JS numbers
 * (controller parseFloat / cursor envelope, already float on
 * the Prisma path) and are bound as their decimal string with
 * a ::numeric cast, so the comparison itself is exact decimal,
 * never float8. Unit tests prove the mapping/JSON equivalence
 * locally; the golden/equivalence proof (DEC-22,
 * test/golden/packet9-products.golden.spec.ts) must pass
 * before 'products.reads' is enabled anywhere. Flag-off is the
 * containment until then; flipping it off is the rollback.
 *
 * Filter semantics mirror the Prisma where-builder, with one
 * deliberate literal-match deviation (media precedent):
 * search contains is ILIKE with %, _ and \ escaped
 * (ESCAPE '\') so a term can never widen the match — Prisma's
 * contains leaves %/_ as LIKE wildcards, so searching '_'
 * matches every product today and only literal-underscore
 * names on this path (golden-pinned). The
 * '#'-stripped second term ORs in exactly as buildWhere does;
 * tag/brand slug equals-insensitive is an escaped exact ILIKE
 * (literal %/_ in a slug can no longer wildcard-match — the
 * intended literal semantics, media precedent); price range
 * keeps the salePrice-else-basePrice / variant-price shape
 * with no variant isActive filter; hasStock inlines the
 * findInStockProductIds availability rule as a predicate
 * (same rows as id IN (…), without materialising the id set);
 * status defaults to <> 'draft'. Sort identifiers resolve
 * through the service allowlist + a fixed map here; direction
 * is asc/desc only. Deliberate stabilisations inside
 * previously-unspecified Prisma order: variants
 * (sortOrder, id) on every surface (findOne already ordered
 * sortOrder), productCategories by categoryId, attribute
 * values by (attributeId, sortOrder, id), comboItems by
 * (createdAt, id), category-descendant BFS levels by id, and
 * physical sums by (productId, variantId). List orderings
 * keep the exact Prisma keys + id tiebreakers the service
 * already specifies.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation
 * policy) AND every query/subquery/join carries an explicit
 * tenant_id = $1 predicate, so a cross-tenant brand/category/
 * variant/tag/combo can never surface through an include (a
 * corrupt cross-tenant FK target reads as null/empty, as it
 * does under Prisma + RLS). The tenantId argument must come
 * from requireTenantId() (validated request context), never
 * from request input. Note the Prisma path has NO tenant
 * filter in the query itself — it relies on RLS alone; the
 * explicit predicates here only narrow to the same rows. One
 * exactness note: getCategoryWithDescendants keeps the root
 * id in the result even when no such category exists in this
 * tenant, exactly as the Prisma loop does.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'products.reads' closure flag off is the rollback. Selection
 * lives in ProductsService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/** Product scalars in Prisma model order. */
export interface ProductScalarRow {
  tenantId: string;
  id: string;
  name: string;
  slug: string;
  type: string;
  description: string | null;
  shortDesc: string | null;
  basePrice: Prisma.Decimal;
  salePrice: Prisma.Decimal | null;
  effectivePrice: Prisma.Decimal;
  sku: string | null;
  managedStockQuantity: number;
  lowStockQty: number | null;
  weightGram: number | null;
  customizations: unknown;
  availabilityMode: string;
  standardCost: Prisma.Decimal | null;
  categoryId: string | null;
  tags: unknown;
  images: unknown;
  seoMeta: unknown;
  isFeatured: boolean;
  isActive: boolean;
  status: string;
  manageStock: boolean;
  syncManagedStock: boolean;
  createdAt: Date;
  updatedAt: Date;
  brandId: string | null;
  reservedStock: number;
  warehouseId: string | null;
  defaultBinLocationId: string | null;
  sizeChartId: string | null;
  videoUrl: string | null;
  detailRows: unknown;
  descriptionSections: unknown;
}

/** Brand scalars in Prisma model order (list/slug include). */
export interface ProductBrandRow {
  tenantId: string;
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Brand select of the findOne include. */
export interface BrandSummaryRow {
  id: string;
  name: string;
  slug: string;
}

/** Category scalars in Prisma model order (slug/one include). */
export interface CategoryFullRow {
  tenantId: string;
  id: string;
  name: string;
  slug: string;
  parentId: string | null;
  image: string | null;
  sortOrder: number;
  showInMenu: boolean;
  menuSortOrder: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  sizeChartId: string | null;
}

/** Category select of the list/one includes. */
export interface CategorySummaryRow {
  id: string;
  name: string;
  slug: string;
}

/** ProductVariant scalars in Prisma model order. */
export interface ProductVariantScalarRow {
  tenantId: string;
  id: string;
  productId: string;
  sku: string;
  sortOrder: number;
  price: Prisma.Decimal | null;
  salePrice: Prisma.Decimal | null;
  managedStockQuantity: number;
  standardCost: Prisma.Decimal | null;
  image: string | null;
  images: unknown;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  reservedStock: number;
  warehouseId: string | null;
  binLocationId: string | null;
}

/** List include variant: scalars + attribute-value select only. */
export type ProductVariantListRow = ProductVariantScalarRow & {
  attributeValues: Array<{
    attributeValue: {
      id: string;
      value: string;
      attribute: { id: string; name: string } | null;
    } | null;
  }>;
};

/** Detail include variant: scalars + full attribute values. */
export type ProductVariantDetailRow = ProductVariantScalarRow & {
  attributeValues: Array<{
    tenantId: string;
    id: string;
    variantId: string;
    attributeValueId: string;
    attributeValue:
      | ({
          tenantId: string;
          id: string;
          value: string;
          hexCode: string | null;
          image: string | null;
          attributeId: string;
          sortOrder: number;
        } & {
          attribute: {
            tenantId: string;
            id: string;
            name: string;
            swatchFit: string | null;
            createdAt: Date;
          } | null;
        })
      | null;
  }>;
};

export interface ProductCategoryLinkRow<C> {
  tenantId: string;
  productId: string;
  categoryId: string;
  category: C | null;
}

/** findAll/findAllCursor row: Prisma listInclude shape. */
export type ProductListRow = ProductScalarRow & {
  brand: ProductBrandRow | null;
  category: CategorySummaryRow | null;
  productCategories: Array<ProductCategoryLinkRow<CategorySummaryRow>>;
  variants: ProductVariantListRow[];
};

/** findBySlug row: full detail include + _count.orderItems. */
export type ProductSlugRow = ProductScalarRow & {
  brand: ProductBrandRow | null;
  category: CategoryFullRow | null;
  variants: ProductVariantDetailRow[];
  productCategories: Array<ProductCategoryLinkRow<CategoryFullRow>>;
  _count: { orderItems: number };
};

/** findOne row: admin detail include + comboItems. */
export type ProductDetailRow = ProductScalarRow & {
  brand: BrandSummaryRow | null;
  category: CategoryFullRow | null;
  productCategories: Array<ProductCategoryLinkRow<CategorySummaryRow>>;
  variants: ProductVariantDetailRow[];
  comboItems: Array<{
    tenantId: string;
    id: string;
    comboId: string;
    productId: string;
    variantId: string | null;
    quantity: number;
    price: Prisma.Decimal | null;
    createdAt: Date;
    combo: {
      id: string;
      name: string;
      slug: string;
      isActive: boolean;
    } | null;
  }>;
};

/** One PhysicalInventory groupBy row (service enrich input). */
export interface PhysicalInventorySumRow {
  productId: string;
  variantId: string | null;
  quantity: number;
  reservedQuantity: number;
}

/**
 * List filter plan, normalised by ProductsService identically
 * for both paths (page/perPage clamp, sort/order allowlist,
 * ids cap) before selection; everything DB-shaped is resolved
 * here. categoryId is the already-resolved id (findAll) or
 * categorySlug the unresolved slug (findAllCursor).
 */
export interface ProductListPlan {
  search?: string;
  type?: string;
  categoryId?: string;
  categorySlug?: string;
  tagSlug?: string;
  brandSlug?: string;
  minPrice?: number;
  maxPrice?: number;
  isActive?: boolean;
  isFeatured?: boolean;
  ids?: string[];
  hasStock?: boolean;
  status?: 'active' | 'draft';
}

export type ProductCursorKey =
  | { kind: 'createdAt'; createdAt: Date; id: string }
  | { kind: 'price'; price: number; id: string };

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

/**
 * Escape LIKE/ILIKE metacharacters so search text matches
 * literally (skill: mode 'insensitive' = ILIKE + escaped
 * % _ \).
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Exact decimal string -> Prisma.Decimal (see money note in
 * the header). Anything else (number included) is a contract
 * breach and throws rather than routing money through a float.
 */
export function toPrismaDecimal(value: unknown): Prisma.Decimal {
  if (value instanceof Prisma.Decimal) return value;
  if (typeof value !== 'string') {
    throw new Error(
      `Expected DECIMAL wire value as string, got ${typeof value}; ` +
        'refusing to map money through a non-string value',
    );
  }
  return new Prisma.Decimal(value);
}

/** Nullable Decimal column: SQL NULL -> null, never Decimal(0). */
export function toNullablePrismaDecimal(value: unknown): Prisma.Decimal | null {
  return value === null || value === undefined ? null : toPrismaDecimal(value);
}

/**
 * Product column list for alias p, in Prisma model order.
 * Decimals pinned ::text; managedStockQuantity is the "stock"
 * column; availabilityMode pinned ::text (enum label).
 */
const PRODUCT_COLUMNS = [
  'p.tenant_id AS "tenantId"',
  'p.id',
  'p.name',
  'p.slug',
  'p.type',
  'p.description',
  'p."shortDesc"',
  'p."basePrice"::text AS "basePrice"',
  'p."salePrice"::text AS "salePrice"',
  'p."effectivePrice"::text AS "effectivePrice"',
  'p.sku',
  'p.stock AS "managedStockQuantity"',
  'p."lowStockQty"',
  'p."weightGram"',
  'p.customizations',
  'p."availabilityMode"::text AS "availabilityMode"',
  'p."standardCost"::text AS "standardCost"',
  'p."categoryId"',
  'p.tags',
  'p.images',
  'p."seoMeta"',
  'p."isFeatured"',
  'p."isActive"',
  'p.status',
  'p."manageStock"',
  'p."syncManagedStock"',
  `(p."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(p."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'p."brandId"',
  'p."reservedStock"',
  'p."warehouseId"',
  'p."defaultBinLocationId"',
  'p."sizeChartId"',
  'p."videoUrl"',
  'p."detailRows"',
  'p."descriptionSections"',
].join(', ');

/** Brand full columns, prefixed brand__ (LEFT JOIN alias b). */
const BRAND_FULL_COLUMNS = [
  'b.tenant_id AS "brand__tenantId"',
  'b.id AS "brand__id"',
  'b.name AS "brand__name"',
  'b.slug AS "brand__slug"',
  'b.logo AS "brand__logo"',
  'b."isActive" AS "brand__isActive"',
  `(b."createdAt" AT TIME ZONE 'UTC') AS "brand__createdAt"`,
  `(b."updatedAt" AT TIME ZONE 'UTC') AS "brand__updatedAt"`,
].join(', ');

/** Brand select columns, prefixed brand__ (LEFT JOIN alias b). */
const BRAND_SUMMARY_COLUMNS = [
  'b.id AS "brand__id"',
  'b.name AS "brand__name"',
  'b.slug AS "brand__slug"',
].join(', ');

/** Category full columns for an alias, prefixed cat__. */
function categoryFullColumns(alias: string): string {
  return [
    `${alias}.tenant_id AS "cat__tenantId"`,
    `${alias}.id AS "cat__id"`,
    `${alias}.name AS "cat__name"`,
    `${alias}.slug AS "cat__slug"`,
    `${alias}."parentId" AS "cat__parentId"`,
    `${alias}.image AS "cat__image"`,
    `${alias}."sortOrder" AS "cat__sortOrder"`,
    `${alias}."showInMenu" AS "cat__showInMenu"`,
    `${alias}."menuSortOrder" AS "cat__menuSortOrder"`,
    `${alias}."isActive" AS "cat__isActive"`,
    `(${alias}."createdAt" AT TIME ZONE 'UTC') AS "cat__createdAt"`,
    `(${alias}."updatedAt" AT TIME ZONE 'UTC') AS "cat__updatedAt"`,
    `${alias}."sizeChartId" AS "cat__sizeChartId"`,
  ].join(', ');
}

/** Category select columns for an alias, prefixed cat__. */
function categorySummaryColumns(alias: string): string {
  return [
    `${alias}.id AS "cat__id"`,
    `${alias}.name AS "cat__name"`,
    `${alias}.slug AS "cat__slug"`,
  ].join(', ');
}

/** Variant column list for alias v, in Prisma model order. */
const VARIANT_COLUMNS = [
  'v.tenant_id AS "tenantId"',
  'v.id',
  'v."productId"',
  'v.sku',
  'v."sortOrder"',
  'v.price::text AS price',
  'v."salePrice"::text AS "salePrice"',
  'v.stock AS "managedStockQuantity"',
  'v."standardCost"::text AS "standardCost"',
  'v.image',
  'v.images',
  'v."isActive"',
  `(v."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(v."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'v."reservedStock"',
  'v."warehouseId"',
  'v."binLocationId"',
].join(', ');

/** Map one raw tx.query row to the exact Prisma Product shape. */
export function mapProductRow(row: Record<string, unknown>): ProductScalarRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    type: row.type as string,
    description: row.description as string | null,
    shortDesc: row.shortDesc as string | null,
    basePrice: toPrismaDecimal(row.basePrice),
    salePrice: toNullablePrismaDecimal(row.salePrice),
    effectivePrice: toPrismaDecimal(row.effectivePrice),
    sku: row.sku as string | null,
    managedStockQuantity: row.managedStockQuantity as number,
    lowStockQty: row.lowStockQty as number | null,
    weightGram: row.weightGram as number | null,
    customizations: row.customizations ?? null,
    availabilityMode: row.availabilityMode as string,
    standardCost: toNullablePrismaDecimal(row.standardCost),
    categoryId: row.categoryId as string | null,
    tags: row.tags ?? null,
    images: row.images ?? null,
    seoMeta: row.seoMeta ?? null,
    isFeatured: row.isFeatured as boolean,
    isActive: row.isActive as boolean,
    status: row.status as string,
    manageStock: row.manageStock as boolean,
    syncManagedStock: row.syncManagedStock as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    brandId: row.brandId as string | null,
    reservedStock: row.reservedStock as number,
    warehouseId: row.warehouseId as string | null,
    defaultBinLocationId: row.defaultBinLocationId as string | null,
    sizeChartId: row.sizeChartId as string | null,
    videoUrl: row.videoUrl as string | null,
    detailRows: row.detailRows ?? null,
    descriptionSections: row.descriptionSections ?? null,
  };
}

function mapBrandFull(row: Record<string, unknown>): ProductBrandRow | null {
  if (row.brand__id === null || row.brand__id === undefined) return null;
  return {
    tenantId: row.brand__tenantId as string,
    id: row.brand__id as string,
    name: row.brand__name as string,
    slug: row.brand__slug as string,
    logo: row.brand__logo as string | null,
    isActive: row.brand__isActive as boolean,
    createdAt: toDate(row.brand__createdAt),
    updatedAt: toDate(row.brand__updatedAt),
  };
}

function mapBrandSummary(row: Record<string, unknown>): BrandSummaryRow | null {
  if (row.brand__id === null || row.brand__id === undefined) return null;
  return {
    id: row.brand__id as string,
    name: row.brand__name as string,
    slug: row.brand__slug as string,
  };
}

function mapCategoryFull(row: Record<string, unknown>): CategoryFullRow | null {
  if (row.cat__id === null || row.cat__id === undefined) return null;
  return {
    tenantId: row.cat__tenantId as string,
    id: row.cat__id as string,
    name: row.cat__name as string,
    slug: row.cat__slug as string,
    parentId: row.cat__parentId as string | null,
    image: row.cat__image as string | null,
    sortOrder: row.cat__sortOrder as number,
    showInMenu: row.cat__showInMenu as boolean,
    menuSortOrder: row.cat__menuSortOrder as number,
    isActive: row.cat__isActive as boolean,
    createdAt: toDate(row.cat__createdAt),
    updatedAt: toDate(row.cat__updatedAt),
    sizeChartId: row.cat__sizeChartId as string | null,
  };
}

function mapCategorySummary(
  row: Record<string, unknown>,
): CategorySummaryRow | null {
  if (row.cat__id === null || row.cat__id === undefined) return null;
  return {
    id: row.cat__id as string,
    name: row.cat__name as string,
    slug: row.cat__slug as string,
  };
}

/** Map one raw variant row to the exact Prisma variant shape. */
export function mapVariantRow(
  row: Record<string, unknown>,
): ProductVariantScalarRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    productId: row.productId as string,
    sku: row.sku as string,
    sortOrder: row.sortOrder as number,
    price: toNullablePrismaDecimal(row.price),
    salePrice: toNullablePrismaDecimal(row.salePrice),
    managedStockQuantity: row.managedStockQuantity as number,
    standardCost: toNullablePrismaDecimal(row.standardCost),
    image: row.image as string | null,
    images: row.images ?? null,
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    reservedStock: row.reservedStock as number,
    warehouseId: row.warehouseId as string | null,
    binLocationId: row.binLocationId as string | null,
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
function codedError(code: string, message: string): Error {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code,
    clientVersion: 'packet19e',
  });
}
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed (Products)');
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed (Products)');
  throw err;
}

type Tx = Pick<TenantTx, 'query'>;

export class ProductsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Category id for a slug, or undefined (controller/list). */
  async resolveCategorySlug(
    tenantId: string,
    slug: string,
  ): Promise<string | undefined> {
    return this.database.withTenant(
      tenantId,
      async (tx) => this.resolveCategorySlugTx(tx, tenantId, slug),
      READ_OPTIONS,
    );
  }

  private async resolveCategorySlugTx(
    tx: Tx,
    tenantId: string,
    slug: string,
  ): Promise<string | undefined> {
    const rows = await tx.query(
      'SELECT c.id FROM "Category" c ' +
        'WHERE c.tenant_id = $1 AND c.slug = $2 LIMIT 1',
      [tenantId, slug],
    );
    return rows.length > 0 ? (rows[0].id as string) : undefined;
  }

  /**
   * Category + all descendant ids, BFS level order exactly as
   * the Prisma loop (root always included, even when unknown
   * in this tenant; cycle-safe via the seen set). Children
   * within a level are id-ordered — Prisma specified no order.
   */
  async getCategoryWithDescendants(
    tenantId: string,
    categoryId: string,
  ): Promise<string[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => this.descendantsTx(tx, tenantId, categoryId),
      READ_OPTIONS,
    );
  }

  private async descendantsTx(
    tx: Tx,
    tenantId: string,
    categoryId: string,
  ): Promise<string[]> {
    const ids = new Set<string>([categoryId]);
    let currentIds = [categoryId];
    while (currentIds.length > 0) {
      const rows = await tx.query(
        'SELECT c.id FROM "Category" c ' +
          'WHERE c.tenant_id = $1 AND c."parentId" = ANY($2::text[]) ' +
          'ORDER BY c.id ASC',
        [tenantId, currentIds],
      );
      const childIds = rows
        .map((r) => r.id as string)
        .filter((id) => !ids.has(id));
      childIds.forEach((id) => ids.add(id));
      currentIds = childIds;
    }
    return Array.from(ids);
  }

  /**
   * Shared list WHERE builder (buildWhere + tag/brand/price/
   * hasStock). Mutates params (params[0] is the tenant id,
   * $1 everywhere) and returns the condition SQL. Category
   * descendants must already be resolved by the caller.
   */
  private listWhere(
    plan: ProductListPlan,
    categoryIds: string[] | undefined,
    params: unknown[],
  ): string {
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    const where = ['p.tenant_id = $1'];

    const rawSearch = plan.search?.trim();
    if (rawSearch) {
      const cleanSearch = rawSearch.startsWith('#')
        ? rawSearch.slice(1).trim()
        : rawSearch;
      const terms =
        cleanSearch && cleanSearch !== rawSearch
          ? [rawSearch, cleanSearch]
          : [rawSearch];
      const searchOr: string[] = [];
      for (const term of terms) {
        const needle = bind(`%${escapeLikePattern(term)}%`);
        searchOr.push(
          `p.name ILIKE ${needle} ESCAPE '\\'`,
          `p.slug ILIKE ${needle} ESCAPE '\\'`,
          `p.sku ILIKE ${needle} ESCAPE '\\'`,
          'EXISTS (SELECT 1 FROM "ProductVariant" v ' +
            'WHERE v.tenant_id = $1 AND v."productId" = p.id ' +
            `AND v.sku ILIKE ${needle} ESCAPE '\\')`,
          'EXISTS (SELECT 1 FROM "ProductVariant" v ' +
            'JOIN "ProductVariantAttributeValue" pvav ' +
            'ON pvav.tenant_id = $1 AND pvav."variantId" = v.id ' +
            'JOIN "AttributeValue" av ' +
            'ON av.tenant_id = $1 ' +
            'AND av.id = pvav."attributeValueId" ' +
            'WHERE v.tenant_id = $1 AND v."productId" = p.id ' +
            `AND av.value ILIKE ${needle} ESCAPE '\\')`,
        );
      }
      where.push(`(${searchOr.join(' OR ')})`);
    }

    if (categoryIds && categoryIds.length > 0) {
      const cats = bind(categoryIds);
      where.push(
        `(p."categoryId" = ANY(${cats}::text[]) OR EXISTS (` +
          'SELECT 1 FROM "ProductCategory" pc ' +
          'WHERE pc.tenant_id = $1 AND pc."productId" = p.id ' +
          `AND pc."categoryId" = ANY(${cats}::text[])))`,
      );
    }
    if (plan.type) where.push(`p.type = ${bind(plan.type)}`);
    if (plan.isActive !== undefined) {
      where.push(`p."isActive" = ${bind(plan.isActive)}`);
    }
    if (plan.isFeatured !== undefined) {
      where.push(`p."isFeatured" = ${bind(plan.isFeatured)}`);
    }
    if (plan.ids?.length) {
      where.push(`p.id = ANY(${bind(plan.ids)}::text[])`);
    }
    if (plan.status === 'draft' || plan.status === 'active') {
      where.push(`p.status = ${bind(plan.status)}`);
    } else {
      where.push(`p.status <> ${bind('draft')}`);
    }

    if (plan.tagSlug) {
      const slug = bind(escapeLikePattern(plan.tagSlug));
      where.push(
        'EXISTS (SELECT 1 FROM "ProductTag" pt ' +
          'JOIN "Tag" t ON t.tenant_id = $1 AND t.id = pt."tagId" ' +
          'WHERE pt.tenant_id = $1 AND pt."productId" = p.id ' +
          `AND t.slug ILIKE ${slug} ESCAPE '\\')`,
      );
    }
    if (plan.brandSlug) {
      const slug = bind(escapeLikePattern(plan.brandSlug));
      where.push(
        'EXISTS (SELECT 1 FROM "Brand" b ' +
          'WHERE b.tenant_id = $1 AND b.id = p."brandId" ' +
          `AND b.slug ILIKE ${slug} ESCAPE '\\')`,
      );
    }

    if (plan.minPrice !== undefined || plan.maxPrice !== undefined) {
      const min =
        plan.minPrice !== undefined
          ? `${bind(String(plan.minPrice))}::numeric`
          : null;
      const max =
        plan.maxPrice !== undefined
          ? `${bind(String(plan.maxPrice))}::numeric`
          : null;
      const range = (col: string): string =>
        [min ? `${col} >= ${min}` : null, max ? `${col} <= ${max}` : null]
          .filter(Boolean)
          .join(' AND ');
      where.push(
        `((p.type <> 'variable' AND (${range('p."salePrice"')} ` +
          `OR (p."salePrice" IS NULL AND ${range('p."basePrice"')}))) ` +
          `OR (p.type = 'variable' AND EXISTS (` +
          'SELECT 1 FROM "ProductVariant" v ' +
          'WHERE v.tenant_id = $1 AND v."productId" = p.id ' +
          `AND (${range('v."salePrice"')} ` +
          `OR (v."salePrice" IS NULL AND ${range('v.price')})))))`,
      );
    }

    if (plan.hasStock === true) {
      // findInStockProductIds availability rule, inlined.
      where.push(
        `(p."availabilityMode" = 'ALWAYS_IN_STOCK' ` +
          `OR (p."availabilityMode" = 'MANAGED_STOCK' ` +
          `AND p.type <> 'variable' ` +
          'AND p.stock - p."reservedStock" > 0) ' +
          `OR (p."availabilityMode" = 'MANAGED_STOCK' ` +
          `AND p.type = 'variable' AND EXISTS (` +
          'SELECT 1 FROM "ProductVariant" v ' +
          'WHERE v.tenant_id = $1 AND v."productId" = p.id ' +
          'AND v."isActive" = true ' +
          'AND v.stock - v."reservedStock" > 0)) ' +
          `OR (p."availabilityMode" = 'INVENTORY_CONTROLLED' ` +
          `AND p.type <> 'variable' AND EXISTS (` +
          'SELECT 1 FROM "PhysicalInventory" pi ' +
          'WHERE pi.tenant_id = $1 AND pi."productId" = p.id ' +
          'AND pi."variantId" IS NULL ' +
          'AND pi.quantity - pi."reservedQuantity" > 0)) ' +
          `OR (p."availabilityMode" = 'INVENTORY_CONTROLLED' ` +
          `AND p.type = 'variable' AND EXISTS (` +
          'SELECT 1 FROM "PhysicalInventory" pi ' +
          'JOIN "ProductVariant" v ' +
          'ON v.tenant_id = $1 AND v.id = pi."variantId" ' +
          'WHERE pi.tenant_id = $1 AND pi."productId" = p.id ' +
          'AND v."isActive" = true ' +
          'AND pi.quantity - pi."reservedQuantity" > 0)))',
      );
    }

    return where.join(' AND ');
  }

  /**
   * Parent-first child attach for the list include:
   * productCategories (+ category select), variants
   * (+ attribute-value select). One bounded query each.
   */
  private async attachListChildren(
    tx: Tx,
    tenantId: string,
    rows: Record<string, unknown>[],
  ): Promise<ProductListRow[]> {
    const productIds = rows.map((r) => r.id as string);
    const pcByProduct = new Map<
      string,
      Array<ProductCategoryLinkRow<CategorySummaryRow>>
    >();
    const variantsByProduct = new Map<string, ProductVariantListRow[]>();

    if (rows.length > 0) {
      const pcRows = await tx.query(
        'SELECT pc.tenant_id AS "tenantId", pc."productId", ' +
          `pc."categoryId", ${categorySummaryColumns('c')} ` +
          'FROM "ProductCategory" pc ' +
          'LEFT JOIN "Category" c ' +
          'ON c.tenant_id = $1 AND c.id = pc."categoryId" ' +
          'WHERE pc.tenant_id = $1 ' +
          'AND pc."productId" = ANY($2::text[]) ' +
          'ORDER BY pc."productId" ASC, pc."categoryId" ASC',
        [tenantId, productIds],
      );
      for (const pc of pcRows) {
        const link: ProductCategoryLinkRow<CategorySummaryRow> = {
          tenantId: pc.tenantId as string,
          productId: pc.productId as string,
          categoryId: pc.categoryId as string,
          category: mapCategorySummary(pc),
        };
        const list = pcByProduct.get(link.productId) ?? [];
        list.push(link);
        pcByProduct.set(link.productId, list);
      }

      const variantRows = await tx.query(
        `SELECT ${VARIANT_COLUMNS} FROM "ProductVariant" v ` +
          'WHERE v.tenant_id = $1 ' +
          'AND v."productId" = ANY($2::text[]) ' +
          'ORDER BY v."productId" ASC, v."sortOrder" ASC, v.id ASC',
        [tenantId, productIds],
      );
      const avByVariant = await this.attributeValuesTx(
        tx,
        tenantId,
        variantRows.map((r) => r.id as string),
        'list',
      );
      for (const vr of variantRows) {
        const variant: ProductVariantListRow = {
          ...mapVariantRow(vr),
          attributeValues: (avByVariant.get(vr.id as string) ??
            []) as ProductVariantListRow['attributeValues'],
        };
        const list = variantsByProduct.get(variant.productId) ?? [];
        list.push(variant);
        variantsByProduct.set(variant.productId, list);
      }
    }

    return rows.map((row) => ({
      ...mapProductRow(row),
      brand: mapBrandFull(row),
      category: mapCategorySummary(row),
      productCategories: pcByProduct.get(row.id as string) ?? [],
      variants: variantsByProduct.get(row.id as string) ?? [],
    }));
  }

  /**
   * Attribute values for a bounded variant id set, grouped by
   * variantId. 'list' maps the select shape only; 'detail'
   * maps full PVAV + AttributeValue + Attribute rows.
   */
  private async attributeValuesTx(
    tx: Tx,
    tenantId: string,
    variantIds: string[],
    shape: 'list' | 'detail',
  ): Promise<Map<string, unknown[]>> {
    const byVariant = new Map<string, unknown[]>();
    if (variantIds.length === 0) return byVariant;
    const rows = await tx.query(
      'SELECT pvav.tenant_id AS "tenantId", pvav.id, ' +
        'pvav."variantId", pvav."attributeValueId", ' +
        'av.tenant_id AS "av__tenantId", av.id AS "av__id", ' +
        'av.value AS "av__value", av."hexCode" AS "av__hexCode", ' +
        'av.image AS "av__image", ' +
        'av."attributeId" AS "av__attributeId", ' +
        'av."sortOrder" AS "av__sortOrder", ' +
        'a.tenant_id AS "a__tenantId", a.id AS "a__id", ' +
        'a.name AS "a__name", a."swatchFit" AS "a__swatchFit", ' +
        `(a."createdAt" AT TIME ZONE 'UTC') AS "a__createdAt" ` +
        'FROM "ProductVariantAttributeValue" pvav ' +
        'LEFT JOIN "AttributeValue" av ' +
        'ON av.tenant_id = $1 AND av.id = pvav."attributeValueId" ' +
        'LEFT JOIN "Attribute" a ' +
        'ON a.tenant_id = $1 AND a.id = av."attributeId" ' +
        'WHERE pvav.tenant_id = $1 ' +
        'AND pvav."variantId" = ANY($2::text[]) ' +
        'ORDER BY pvav."variantId" ASC, av."attributeId" ASC, ' +
        'av."sortOrder" ASC, pvav.id ASC',
      [tenantId, variantIds],
    );
    for (const row of rows) {
      const hasAv = row.av__id !== null && row.av__id !== undefined;
      const hasAttr = row.a__id !== null && row.a__id !== undefined;
      const entry =
        shape === 'list'
          ? {
              attributeValue: hasAv
                ? {
                    id: row.av__id as string,
                    value: row.av__value as string,
                    attribute: hasAttr
                      ? {
                          id: row.a__id as string,
                          name: row.a__name as string,
                        }
                      : null,
                  }
                : null,
            }
          : {
              tenantId: row.tenantId as string,
              id: row.id as string,
              variantId: row.variantId as string,
              attributeValueId: row.attributeValueId as string,
              attributeValue: hasAv
                ? {
                    tenantId: row.av__tenantId as string,
                    id: row.av__id as string,
                    value: row.av__value as string,
                    hexCode: row.av__hexCode as string | null,
                    image: row.av__image as string | null,
                    attributeId: row.av__attributeId as string,
                    sortOrder: row.av__sortOrder as number,
                    attribute: hasAttr
                      ? {
                          tenantId: row.a__tenantId as string,
                          id: row.a__id as string,
                          name: row.a__name as string,
                          swatchFit: row.a__swatchFit as string | null,
                          createdAt: toDate(row.a__createdAt),
                        }
                      : null,
                  }
                : null,
            };
      const list = byVariant.get(row.variantId as string) ?? [];
      list.push(entry);
      byVariant.set(row.variantId as string, list);
    }
    return byVariant;
  }

  /** Detail variants for one product (sortOrder, id). */
  private async detailVariantsTx(
    tx: Tx,
    tenantId: string,
    productId: string,
  ): Promise<ProductVariantDetailRow[]> {
    const variantRows = await tx.query(
      `SELECT ${VARIANT_COLUMNS} FROM "ProductVariant" v ` +
        'WHERE v.tenant_id = $1 AND v."productId" = $2 ' +
        'ORDER BY v."sortOrder" ASC, v.id ASC',
      [tenantId, productId],
    );
    const avByVariant = await this.attributeValuesTx(
      tx,
      tenantId,
      variantRows.map((r) => r.id as string),
      'detail',
    );
    return variantRows.map((vr) => ({
      ...mapVariantRow(vr),
      attributeValues: (avByVariant.get(vr.id as string) ??
        []) as ProductVariantDetailRow['attributeValues'],
    }));
  }

  /** ProductCategories for one product, category shape varies. */
  private async productCategoriesTx<C>(
    tx: Tx,
    tenantId: string,
    productId: string,
    shape: 'summary' | 'full',
  ): Promise<Array<ProductCategoryLinkRow<C>>> {
    const cols =
      shape === 'full' ? categoryFullColumns('c') : categorySummaryColumns('c');
    const rows = await tx.query(
      'SELECT pc.tenant_id AS "tenantId", pc."productId", ' +
        `pc."categoryId", ${cols} ` +
        'FROM "ProductCategory" pc ' +
        'LEFT JOIN "Category" c ' +
        'ON c.tenant_id = $1 AND c.id = pc."categoryId" ' +
        'WHERE pc.tenant_id = $1 AND pc."productId" = $2 ' +
        'ORDER BY pc."categoryId" ASC',
      [tenantId, productId],
    );
    return rows.map((pc) => ({
      tenantId: pc.tenantId as string,
      productId: pc.productId as string,
      categoryId: pc.categoryId as string,
      category: (shape === 'full'
        ? mapCategoryFull(pc)
        : mapCategorySummary(pc)) as C | null,
    }));
  }

  /**
   * Offset list + count in one read-only tenant transaction.
   * sort/order arrive allowlisted by the service; the fixed
   * map below is the only identifier source. Meta/nextCursor
   * shaping stays in the service, shared by both paths.
   */
  async findAll(
    tenantId: string,
    plan: ProductListPlan,
    page: number,
    perPage: number,
    sort?: string,
    order?: string,
  ): Promise<{ data: ProductListRow[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const categoryIds = plan.categoryId
          ? await this.descendantsTx(tx, tenantId, plan.categoryId)
          : undefined;
        const params: unknown[] = [tenantId];
        const whereSql = this.listWhere(plan, categoryIds, params);
        const dir = order === 'asc' ? 'ASC' : 'DESC';
        const nulls = dir === 'ASC' ? 'NULLS LAST' : 'NULLS FIRST';
        let orderSql: string;
        if (sort === 'basePrice' || sort === 'price') {
          orderSql = `p."effectivePrice" ${dir} ${nulls}, p.id ASC`;
        } else if (sort === 'popularity') {
          orderSql =
            '(SELECT count(*) FROM "OrderItem" oi ' +
            'WHERE oi.tenant_id = $1 AND oi."productId" = p.id) ' +
            `${dir} ${nulls}, p.id DESC`;
        } else if (sort === 'name') {
          orderSql = `p.name ${dir} ${nulls}, p.id DESC`;
        } else {
          orderSql = `p."createdAt" ${dir} ${nulls}, p.id DESC`;
        }
        const rows = await tx.query(
          `SELECT ${PRODUCT_COLUMNS}, ${BRAND_FULL_COLUMNS}, ` +
            `${categorySummaryColumns('c')} ` +
            'FROM "Product" p ' +
            'LEFT JOIN "Brand" b ' +
            'ON b.tenant_id = $1 AND b.id = p."brandId" ' +
            'LEFT JOIN "Category" c ' +
            'ON c.tenant_id = $1 AND c.id = p."categoryId" ' +
            `WHERE ${whereSql} ORDER BY ${orderSql} ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Product" p ` +
            `WHERE ${whereSql}`,
          params,
        );
        return {
          data: await this.attachListChildren(tx, tenantId, rows),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Keyset list + count in one read-only tenant transaction.
   * The cursor key arrives decoded by the service (shared
   * envelope logic); an undecodable cursor is null = no
   * cursor filter, exactly as the Prisma path. Count is over
   * the filters without the cursor, as today.
   */
  async findAllCursor(
    tenantId: string,
    plan: ProductListPlan,
    perPage: number,
    cursor: ProductCursorKey | null,
    isPriceSort: boolean,
    priceDir: 'asc' | 'desc',
  ): Promise<{ data: ProductListRow[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        let categoryId = plan.categoryId;
        if (!categoryId && plan.categorySlug) {
          categoryId = await this.resolveCategorySlugTx(
            tx,
            tenantId,
            plan.categorySlug,
          );
        }
        const categoryIds = categoryId
          ? await this.descendantsTx(tx, tenantId, categoryId)
          : undefined;
        const params: unknown[] = [tenantId];
        const whereSql = this.listWhere(plan, categoryIds, params);
        const countParams = [...params];

        let cursorSql = '';
        if (cursor?.kind === 'price') {
          params.push(String(cursor.price), cursor.id);
          const cmp = priceDir === 'asc' ? '>' : '<';
          cursorSql =
            ` AND (p."effectivePrice" ${cmp} ` +
            `$${params.length - 1}::numeric ` +
            `OR (p."effectivePrice" = $${params.length - 1}::numeric ` +
            `AND p.id > $${params.length}))`;
        } else if (cursor?.kind === 'createdAt') {
          params.push(cursor.createdAt.toISOString(), cursor.id);
          cursorSql =
            ` AND (p."createdAt" < ` +
            `($${params.length - 1}::timestamptz AT TIME ZONE 'UTC') ` +
            `OR (p."createdAt" = ` +
            `($${params.length - 1}::timestamptz AT TIME ZONE 'UTC') ` +
            `AND p.id < $${params.length}))`;
        }
        const orderSql = isPriceSort
          ? `p."effectivePrice" ${priceDir.toUpperCase()} ` +
            `${priceDir === 'asc' ? 'NULLS LAST' : 'NULLS FIRST'}, p.id ASC`
          : 'p."createdAt" DESC NULLS FIRST, p.id DESC';
        const rows = await tx.query(
          `SELECT ${PRODUCT_COLUMNS}, ${BRAND_FULL_COLUMNS}, ` +
            `${categorySummaryColumns('c')} ` +
            'FROM "Product" p ' +
            'LEFT JOIN "Brand" b ' +
            'ON b.tenant_id = $1 AND b.id = p."brandId" ' +
            'LEFT JOIN "Category" c ' +
            'ON c.tenant_id = $1 AND c.id = p."categoryId" ' +
            `WHERE ${whereSql}${cursorSql} ORDER BY ${orderSql} ` +
            `LIMIT $${params.length + 1}`,
          [...params, perPage],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Product" p ` +
            `WHERE ${whereSql}`,
          countParams,
        );
        return {
          data: await this.attachListChildren(tx, tenantId, rows),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Public slug detail, or null (service throws the identical
   * 404). Active + non-draft only, exactly as the Prisma
   * where; _count.orderItems is a correlated subquery.
   */
  async findBySlug(
    tenantId: string,
    slug: string,
  ): Promise<ProductSlugRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${PRODUCT_COLUMNS}, ${BRAND_FULL_COLUMNS}, ` +
            `${categoryFullColumns('c')}, ` +
            '(SELECT count(*)::text FROM "OrderItem" oi ' +
            'WHERE oi.tenant_id = $1 AND oi."productId" = p.id) ' +
            'AS "orderItemsCount" ' +
            'FROM "Product" p ' +
            'LEFT JOIN "Brand" b ' +
            'ON b.tenant_id = $1 AND b.id = p."brandId" ' +
            'LEFT JOIN "Category" c ' +
            'ON c.tenant_id = $1 AND c.id = p."categoryId" ' +
            'WHERE p.tenant_id = $1 AND p.slug = $2 ' +
            'AND p."isActive" = $3 AND p.status <> $4 LIMIT 1',
          [tenantId, slug, true, 'draft'],
        );
        if (rows.length === 0) return null;
        const row = rows[0];
        const id = row.id as string;
        return {
          ...mapProductRow(row),
          brand: mapBrandFull(row),
          category: mapCategoryFull(row),
          variants: await this.detailVariantsTx(tx, tenantId, id),
          productCategories: await this.productCategoriesTx<CategoryFullRow>(
            tx,
            tenantId,
            id,
            'full',
          ),
          _count: { orderItems: Number(row.orderItemsCount ?? 0) },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Admin detail by id, or null (service throws the identical
   * 404). No status/isActive filter, exactly as Prisma.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<ProductDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${PRODUCT_COLUMNS}, ${BRAND_SUMMARY_COLUMNS}, ` +
            `${categoryFullColumns('c')} ` +
            'FROM "Product" p ' +
            'LEFT JOIN "Brand" b ' +
            'ON b.tenant_id = $1 AND b.id = p."brandId" ' +
            'LEFT JOIN "Category" c ' +
            'ON c.tenant_id = $1 AND c.id = p."categoryId" ' +
            'WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1',
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        const row = rows[0];
        const comboRows = await tx.query(
          'SELECT ci.tenant_id AS "tenantId", ci.id, ci."comboId", ' +
            'ci."productId", ci."variantId", ci.quantity, ' +
            'ci.price::text AS price, ' +
            `(ci."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            'co.id AS "combo__id", co.name AS "combo__name", ' +
            'co.slug AS "combo__slug", ' +
            'co."isActive" AS "combo__isActive" ' +
            'FROM "ComboItem" ci ' +
            'LEFT JOIN "Combo" co ' +
            'ON co.tenant_id = $1 AND co.id = ci."comboId" ' +
            'WHERE ci.tenant_id = $1 AND ci."productId" = $2 ' +
            'ORDER BY ci."createdAt" ASC, ci.id ASC',
          [tenantId, id],
        );
        return {
          ...mapProductRow(row),
          brand: mapBrandSummary(row),
          category: mapCategoryFull(row),
          productCategories: await this.productCategoriesTx<CategorySummaryRow>(
            tx,
            tenantId,
            id,
            'summary',
          ),
          variants: await this.detailVariantsTx(tx, tenantId, id),
          comboItems: comboRows.map((ci) => ({
            tenantId: ci.tenantId as string,
            id: ci.id as string,
            comboId: ci.comboId as string,
            productId: ci.productId as string,
            variantId: ci.variantId as string | null,
            quantity: ci.quantity as number,
            price: toNullablePrismaDecimal(ci.price),
            createdAt: toDate(ci.createdAt),
            combo:
              ci.combo__id === null || ci.combo__id === undefined
                ? null
                : {
                    id: ci.combo__id as string,
                    name: ci.combo__name as string,
                    slug: ci.combo__slug as string,
                    isActive: ci.combo__isActive as boolean,
                  },
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  /** True when no product in this tenant holds the slug. */
  async checkSlugAvailability(
    tenantId: string,
    slug: string,
  ): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT p.id FROM "Product" p ' +
            'WHERE p.tenant_id = $1 AND p.slug = $2 LIMIT 1',
          [tenantId, slug],
        );
        return rows.length === 0;
      },
      READ_OPTIONS,
    );
  }

  /**
   * True when neither a non-draft product nor any variant
   * (drafts included — variant SKUs are globally unique) holds
   * the SKU, excluding the given product. Short-circuits on a
   * product hit exactly as the Prisma path.
   */
  async checkSkuAvailability(
    tenantId: string,
    sku: string,
    excludeId?: string,
  ): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const productParams: unknown[] = [tenantId, sku, 'draft'];
        let productSql =
          'SELECT p.id FROM "Product" p ' +
          'WHERE p.tenant_id = $1 AND p.sku = $2 AND p.status <> $3';
        if (excludeId) {
          productParams.push(excludeId);
          productSql += ` AND p.id <> $${productParams.length}`;
        }
        const productRows = await tx.query(
          `${productSql} LIMIT 1`,
          productParams,
        );
        if (productRows.length > 0) return false;

        const variantParams: unknown[] = [tenantId, sku];
        let variantSql =
          'SELECT v.id FROM "ProductVariant" v ' +
          'WHERE v.tenant_id = $1 AND v.sku = $2';
        if (excludeId) {
          variantParams.push(excludeId);
          variantSql += ` AND v."productId" <> $${variantParams.length}`;
        }
        const variantRows = await tx.query(
          `${variantSql} LIMIT 1`,
          variantParams,
        );
        return variantRows.length === 0;
      },
      READ_OPTIONS,
    );
  }

  /**
   * PhysicalInventory sums grouped by (productId, variantId) —
   * the enrichProductsWithAvailableStock groupBy, read-only.
   * sum() over Int is bigint; ::text + Number() restores the
   * JS number Prisma's _sum returns.
   */
  async physicalInventorySums(
    tenantId: string,
    productIds: string[],
  ): Promise<PhysicalInventorySumRow[]> {
    if (productIds.length === 0) return [];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT pi."productId", pi."variantId", ' +
            'sum(pi.quantity)::text AS quantity, ' +
            'sum(pi."reservedQuantity")::text AS "reservedQuantity" ' +
            'FROM "PhysicalInventory" pi ' +
            'WHERE pi.tenant_id = $1 ' +
            'AND pi."productId" = ANY($2::text[]) ' +
            'GROUP BY pi."productId", pi."variantId" ' +
            'ORDER BY pi."productId" ASC, pi."variantId" ASC NULLS FIRST',
          [tenantId, productIds],
        );
        return rows.map((r) => ({
          productId: r.productId as string,
          variantId: r.variantId as string | null,
          quantity: Number(r.quantity ?? 0),
          reservedQuantity: Number(r.reservedQuantity ?? 0),
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Variant reorder (packet18-D, 'products.writes'): sortOrder =
   * index + updatedAt bump per id, ONE read-write tx (Prisma
   * $transaction array parity — a missing/other-tenant id throws
   * coded P2025 and rolls every earlier update back). No stock
   * ("stock"/reservedStock) or price column is touched. Prisma
   * updated by id alone (no productId predicate — a variant of
   * another product in the same tenant reorders too); that
   * behaviour is preserved, tenant_id = $1 + RLS still scope it.
   * Duplicate ids: last index wins, as sequential Prisma updates.
   */
  async reorderVariants(tenantId: string, orderedIds: string[]): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        for (let index = 0; index < orderedIds.length; index++) {
          const rows = await tx.query(
            `UPDATE "ProductVariant" AS v SET "sortOrder" = $3, ` +
              `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
              `WHERE v.tenant_id = $1 AND v.id = $2 RETURNING v.id`,
            [tenantId, orderedIds[index], index],
          );
          if (rows.length === 0) {
            const err = new Error(
              'Record to update not found (ProductVariant)',
            ) as Error & { code: string };
            err.code = 'P2025';
            throw err;
          }
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * syncTags (packet19-E, 'products.writes'): replace the
   * product's tag links, decrementing old tags' productCount
   * and incrementing/creating new ones, in ONE tx (Prisma
   * path was sequential autocommit; tightening documented in
   * the header). Duplicate names in one call behave as the
   * Prisma loop: second pass finds the tag, increments again,
   * upsert no-ops. Slug derivation stays in the service.
   */
  async syncTags(
    tenantId: string,
    tags: Array<{ name: string; slug: string }>,
    productId: string,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const old = await tx.query(
            'SELECT pt."tagId" FROM "ProductTag" AS pt ' +
              'WHERE pt.tenant_id = $1 AND pt."productId" = $2',
            [tenantId, productId],
          );
          const oldTagIds = old.map((r) => r.tagId as string);
          await tx.query(
            'DELETE FROM "ProductTag" AS pt ' +
              'WHERE pt.tenant_id = $1 AND pt."productId" = $2 ' +
              'RETURNING pt."tagId"',
            [tenantId, productId],
          );
          if (oldTagIds.length > 0) {
            await tx.query(
              `UPDATE "Tag" AS t SET "productCount" = "productCount" - 1, ` +
                `"updatedAt" = ${NOW_UTC} ` +
                `WHERE t.tenant_id = $1 AND t.id = ANY($2::text[]) ` +
                `RETURNING t.id`,
              [tenantId, oldTagIds],
            );
          }
          for (const { name, slug } of tags) {
            const found = await tx.query(
              'SELECT t.id FROM "Tag" AS t ' +
                'WHERE t.tenant_id = $1 AND t.slug = $2 LIMIT 1',
              [tenantId, slug],
            );
            let tagId: string;
            if (found.length > 0) {
              tagId = found[0].id as string;
              const rows = await tx.query(
                `UPDATE "Tag" AS t SET "productCount" = "productCount" + 1, ` +
                  `"updatedAt" = ${NOW_UTC} ` +
                  `WHERE t.tenant_id = $1 AND t.id = $2 RETURNING t.id`,
                [tenantId, tagId],
              );
              if (rows.length === 0)
                throw codedError('P2025', 'Record to update not found (Tag)');
            } else {
              tagId = randomUUID();
              await tx.query(
                `INSERT INTO "Tag" AS t ` +
                  `(tenant_id, id, name, slug, "productCount", ` +
                  `"createdAt", "updatedAt") ` +
                  `VALUES ($1, $2, $3, $4, 1, ${NOW_UTC}, ${NOW_UTC}) ` +
                  `RETURNING t.id`,
                [tenantId, tagId, name, slug],
              );
            }
            await tx.query(
              `INSERT INTO "ProductTag" AS pt (tenant_id, "productId", "tagId") ` +
                `VALUES ($1, $2, $3) ` +
                `ON CONFLICT ("productId", "tagId") DO NOTHING ` +
                `RETURNING pt."tagId"`,
              [tenantId, productId, tagId],
            );
          }
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * updateVariant non-price branch (packet19-E): sku/image/
   * images only — the service gates out any price field and
   * keeps media sync + syncEffectivePrice. Full variant row
   * return, P2002 on SKU clash, P2025 when gone.
   */
  async updateVariantNonPrice(
    tenantId: string,
    variantId: string,
    data: { sku?: string; image?: string | null; images?: unknown },
  ): Promise<Record<string, unknown>> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const sets: string[] = [`"updatedAt" = ${NOW_UTC}`];
        const params: unknown[] = [tenantId, variantId];
        const bind = (value: unknown) => {
          params.push(value);
          return `$${params.length}`;
        };
        if (data.sku !== undefined) sets.push(`sku = ${bind(data.sku)}`);
        if (data.image !== undefined) sets.push(`image = ${bind(data.image)}`);
        if (data.images !== undefined)
          sets.push(
            `images = ${bind(
              data.images === null ? null : JSON.stringify(data.images),
            )}::jsonb`,
          );
        try {
          const rows = await tx.query(
            `UPDATE "ProductVariant" AS v SET ${sets.join(', ')} ` +
              `WHERE v.tenant_id = $1 AND v.id = $2 ` +
              `RETURNING v.tenant_id AS "tenantId", v.id, v."productId", ` +
              `v.sku, v."sortOrder", v.price::text AS price, ` +
              `v."salePrice"::text AS "salePrice", ` +
              `v.stock AS "managedStockQuantity", ` +
              `v."standardCost"::text AS "standardCost", v.image, ` +
              `v.images, v."isActive", ` +
              `(v."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `(v."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
              `v."reservedStock", v."warehouseId", v."binLocationId"`,
            params,
          );
          if (rows.length === 0)
            throw codedError(
              'P2025',
              'Record to update not found (ProductVariant)',
            );
          return mapVariantRow(rows[0]) as unknown as Record<string, unknown>;
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** remove() precheck: existence (findFirstOrThrow parity). */
  async productExists(tenantId: string, id: string): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT p.id FROM "Product" AS p ' +
            'WHERE p.tenant_id = $1 AND p.id = $2',
          [tenantId, id],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }

  /** remove(): combo items referencing the product. */
  async deleteComboItemsForProduct(
    tenantId: string,
    productId: string,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'DELETE FROM "ComboItem" AS ci ' +
            'WHERE ci.tenant_id = $1 AND ci."productId" = $2 ' +
            'RETURNING ci.id',
          [tenantId, productId],
        );
        return rows.length;
      },
      WRITE_OPTIONS,
    );
  }

  /** remove(): variant ids for media detach. */
  async variantIdsForProduct(
    tenantId: string,
    productId: string,
  ): Promise<string[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT v.id FROM "ProductVariant" AS v ' +
            'WHERE v.tenant_id = $1 AND v."productId" = $2',
          [tenantId, productId],
        );
        return rows.map((r) => r.id as string);
      },
      WRITE_OPTIONS,
    );
  }

  /** remove(): product row delete (P2003/P2025 parity). */
  async deleteProductRow(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            'DELETE FROM "Product" AS p ' +
              'WHERE p.tenant_id = $1 AND p.id = $2 RETURNING p.id',
            [tenantId, id],
          );
          if (rows.length === 0)
            throw codedError('P2025', 'Record to delete not found (Product)');
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** remove(): mapped store ids for the post-delete enqueue. */
  async storeIdsForProduct(
    tenantId: string,
    productId: string,
  ): Promise<string[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT m."storeId" FROM "StoreProductMapping" AS m ' +
            'WHERE m.tenant_id = $1 AND m."productId" = $2',
          [tenantId, productId],
        );
        return rows.map((r) => r.storeId as string);
      },
      WRITE_OPTIONS,
    );
  }
}
