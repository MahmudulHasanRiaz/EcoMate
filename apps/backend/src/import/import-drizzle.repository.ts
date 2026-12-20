import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for import preloads (packet13-A, dual-path
 * flag-off, tags/orders pattern).
 *
 * SCOPE — why only the preload closures: the import module has NO
 * standalone read endpoint. Every other Prisma site is inside job
 * execution interleaved with writes, and stays on Prisma even with
 * 'import.reads' enabled (pinned by import.drizzle-reads.spec.ts):
 *  - per-group/per-row reads that must see this job's own earlier
 *    writes or arbitrate a create race (product mode/current rows,
 *    isProductUnchanged/isVariantUnchanged, category slug match,
 *    attribute/attributeValue winner re-reads, existing standalone
 *    product, order displayId idempotency check);
 *  - stock closure reads (physicalInventory level, the
 *    inventory_enabled setting + warehouse resolution that decides
 *    where INVENTORY_CONTROLLED stock lands);
 *  - ensureStatuses' read, which is paired with create-missing
 *    writes in the same closure;
 *  - every write / $transaction (product/variant/category/tag/brand/
 *    attribute/order creation and update, stock levelling, money
 *    fields on imported orders). Packet20i write census: 19 sites
 *    (import.service 16, order-import $transaction order+items 2,
 *    ensureStatuses orderStatus.create 1). Packet28
 *    'import.ensure-statuses' (flag OFF) converts ONLY
 *    ensureStatuses (config/status leg, whole closure one tx,
 *    ON CONFLICT (tenant_id,name) race hardening vs Prisma
 *    P2002). Packet29-B converts the other 18 write sites in
 *    import-owning-drizzle.repository.ts ('import.product-group'
 *    + 'import.order-create', flag OFF); this repository stays
 *    preload reads + ensureStatuses only.
 * What converts is exactly the read-only preload that runs BEFORE
 * any row is written: product-import cache preload (8 Prisma sites:
 * category/tag/brand/attribute+values/media/product/variant
 * findMany + category sortOrder aggregate) and order-import batch
 * preload (3 sites: product/variant/userProfile findMany). Reads
 * before writes, one flag evaluation per import operation, writes
 * never split across pools (skill: conversion unit is the tx/call
 * closure).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, and it gives exact control
 * over the shape traps here: tenant_id -> tenantId alias,
 * TIMESTAMP(3) without time zone (`AT TIME ZONE 'UTC'` reproduces
 * Prisma's wall-time-as-UTC reading on any host TZ), the
 * availabilityMode enum pinned ::text, and literal (non-wildcard)
 * case-insensitive `in` matching. No Decimal column is selected by
 * any converted query (prices/costs stay on the Prisma write path),
 * so no Decimal mapping is needed in this closure.
 *
 * Shapes are byte-for-byte the Prisma results the services already
 * consume (full rows where Prisma returns full rows, exact select
 * subsets/order where it selects, aggregate as { _max: { sortOrder } }
 * with null on an empty table, attribute values appended after the
 * scalars). Ordering: Prisma's preload findMany calls have no
 * orderBy (unspecified); `id ASC` is added as the unique tiebreaker
 * (skill rule), attribute values sortOrder ASC + id ASC (attributes
 * precedent). One documented consequence: where the services build
 * last-wins Maps from these lists (duplicate product SKU, duplicate
 * media sourceUrl, duplicate category name-path), the winner was
 * already unspecified on the Prisma path; the Drizzle path makes it
 * deterministic (highest id). Unique-keyed maps (tag/brand slug,
 * attribute name, variant SKU) are unaffected.
 *
 * Case-insensitive `in` (order preload sku/name): lower(col) =
 * ANY(lower-cased bound array) — literal equality, so `%`/`_`/`\`
 * in a SKU or name can never act as LIKE wildcards. NULL sku never
 * matches (lower(NULL) is NULL), exactly as Prisma.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation policy)
 * AND every query carries an explicit tenant_id = $1 predicate,
 * including the attribute-values child query. The tenantId argument
 * must come from requireTenantId() (validated request context),
 * never from CSV/request input. The Prisma path has NO tenant
 * filter in these queries — it relies on RLS alone; the explicit
 * predicates only narrow to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'import.reads' closure flag off is the rollback. Selection lives
 * in the services via selectImportDrizzleRead below; this
 * repository is flag-agnostic.
 *
 * 'import.reads' is in the shipped closure registry with env
 * companions (DRIZZLE_CLOSURE_IMPORT_READS [+_TENANTS] in
 * docker-compose.yml, .env.example, apps/backend/.env.example,
 * portainer/portainer-stack.json), defaults off (fail-to-Prisma).
 * Packet15 census re-verified: no further safe read sites remain in
 * import/customization/delivery-areas — every remaining Prisma site
 * is an exclusion above, a Prisma fallback branch of a converted
 * preload, or (customization) no DB access at all.
 */

export interface ImportCategoryRow {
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

export interface ImportTagRow {
  tenantId: string;
  id: string;
  name: string;
  slug: string;
  productCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ImportBrandRow {
  tenantId: string;
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ImportAttributeValueRow {
  tenantId: string;
  id: string;
  value: string;
  hexCode: string | null;
  image: string | null;
  attributeId: string;
  sortOrder: number;
}

export interface ImportAttributeRow {
  tenantId: string;
  id: string;
  name: string;
  swatchFit: string | null;
  createdAt: Date;
  values: ImportAttributeValueRow[];
}

export interface ProductImportPreload {
  categories: ImportCategoryRow[];
  tags: ImportTagRow[];
  brands: ImportBrandRow[];
  attributes: ImportAttributeRow[];
  mediaItems: { sourceUrl: string | null; url: string }[];
  dbProducts: {
    id: string;
    sku: string | null;
    slug: string;
    availabilityMode: string;
  }[];
  dbVariants: { id: string; sku: string }[];
  maxSortOrderResult: { _max: { sortOrder: number | null } };
}

export interface OrderImportPreload {
  dbProducts: { id: string; name: string; sku: string | null }[];
  dbVariants: { id: string; productId: string; sku: string }[];
  dbCustomers: {
    id: string;
    phoneNumber: string | null;
    betterAuthUserId: string | null;
  }[];
}

/**
 * Column lists in Prisma model order, aliased to Prisma field names
 * so mapped objects (and JSON key order) match Prisma rows exactly.
 * Category sizeChartId is last (declared after the relations in
 * prisma/schema.prisma; categories precedent).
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

const TAG_COLUMNS = [
  't.tenant_id AS "tenantId"',
  't.id',
  't.name',
  't.slug',
  't."productCount"',
  `(t."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(t."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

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

const ATTRIBUTE_COLUMNS = [
  'a.tenant_id AS "tenantId"',
  'a.id',
  'a.name',
  'a."swatchFit"',
  `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

const ATTRIBUTE_VALUE_COLUMNS = [
  'v.tenant_id AS "tenantId"',
  'v.id',
  'v.value',
  'v."hexCode"',
  'v.image',
  'v."attributeId"',
  'v."sortOrder"',
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from
  // a fake or a future driver change — normalise so callers always
  // get the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

type RawRow = Record<string, unknown>;

export function mapImportCategoryRow(row: RawRow): ImportCategoryRow {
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

export function mapImportTagRow(row: RawRow): ImportTagRow {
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

export function mapImportBrandRow(row: RawRow): ImportBrandRow {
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

export function mapImportAttributeValueRow(
  row: RawRow,
): ImportAttributeValueRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    value: row.value as string,
    hexCode: row.hexCode as string | null,
    image: row.image as string | null,
    attributeId: row.attributeId as string,
    sortOrder: row.sortOrder as number,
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

export class ImportDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Packet65-G shadow read leg only: existing status
   * id/name list, read-only tx, id order (Prisma leg
   * sorted to match). Create-missing is never
   * dual-executed.
   */
  async existingStatuses(
    tenantId: string,
  ): Promise<{ id: string; name: string }[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, name FROM "OrderStatus" ` +
            `WHERE tenant_id = $1 ORDER BY id ASC`,
          [tenantId],
        );
        return rows.map((row) => ({
          id: row.id as string,
          name: row.name as string,
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * ensureStatuses leg (packet28): existing statuses +
   * create-missing in ONE read-write tx. Returns name->id for
   * every status plus the names actually created (service
   * logs them, Prisma parity).
   */
  async ensureStatuses(
    tenantId: string,
    wanted: { name: string; color: string }[],
  ): Promise<{ nameToId: Map<string, string>; created: string[] }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT id, name FROM "OrderStatus" WHERE tenant_id = $1`,
          [tenantId],
        );
        const nameToId = new Map(
          existing.map((row) => [row.name as string, row.id as string]),
        );
        const created: string[] = [];
        const nowIso = new Date().toISOString();
        for (const { name, color } of wanted) {
          if (nameToId.has(name)) continue;
          const rows = await tx.query(
            `INSERT INTO "OrderStatus" (tenant_id, id, name, color, ` +
              `"nextStatuses", "isInitial", "isFinal", "sortOrder", ` +
              `"createdAt") VALUES ($1, $2, $3, $4, '[]'::jsonb, ` +
              `false, false, 0, ($5::timestamptz AT TIME ZONE 'UTC')) ` +
              `ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id`,
            [tenantId, randomUUID(), name, color, nowIso],
          );
          if (rows[0]) {
            nameToId.set(name, rows[0].id as string);
            created.push(name);
          } else {
            const winner = await tx.query(
              `SELECT id FROM "OrderStatus" ` +
                `WHERE tenant_id = $1 AND name = $2 LIMIT 1`,
              [tenantId, name],
            );
            if (winner[0]) nameToId.set(name, winner[0].id as string);
          }
        }
        return { nameToId, created };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Product-import cache preload in ONE read-only tenant
   * transaction (Prisma runs the same eight reads sequentially
   * before any write). Attribute values come from one bounded
   * parent-first query (attributeId = ANY), never a relational
   * deep join and never N+1; skipped entirely when there are no
   * attributes, and an attribute with no values gets `values: []`.
   */
  async preloadProductImport(tenantId: string): Promise<ProductImportPreload> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const categories = (
          await tx.query(
            `SELECT ${CATEGORY_COLUMNS} FROM "Category" c ` +
              `WHERE c.tenant_id = $1 ORDER BY c.id ASC`,
            [tenantId],
          )
        ).map(mapImportCategoryRow);

        const tags = (
          await tx.query(
            `SELECT ${TAG_COLUMNS} FROM "Tag" t ` +
              `WHERE t.tenant_id = $1 ORDER BY t.id ASC`,
            [tenantId],
          )
        ).map(mapImportTagRow);

        const brands = (
          await tx.query(
            `SELECT ${BRAND_COLUMNS} FROM "Brand" b ` +
              `WHERE b.tenant_id = $1 ORDER BY b.id ASC`,
            [tenantId],
          )
        ).map(mapImportBrandRow);

        const attributeRows = await tx.query(
          `SELECT ${ATTRIBUTE_COLUMNS} FROM "Attribute" a ` +
            `WHERE a.tenant_id = $1 ORDER BY a.id ASC`,
          [tenantId],
        );
        const valuesByAttribute = new Map<string, ImportAttributeValueRow[]>();
        if (attributeRows.length > 0) {
          const valueRows = await tx.query(
            `SELECT ${ATTRIBUTE_VALUE_COLUMNS} FROM "AttributeValue" v ` +
              `WHERE v.tenant_id = $1 AND v."attributeId" = ANY($2::text[]) ` +
              `ORDER BY v."sortOrder" ASC, v.id ASC`,
            [tenantId, attributeRows.map((r) => r.id as string)],
          );
          for (const row of valueRows) {
            const value = mapImportAttributeValueRow(row);
            const list = valuesByAttribute.get(value.attributeId) ?? [];
            list.push(value);
            valuesByAttribute.set(value.attributeId, list);
          }
        }
        const attributes: ImportAttributeRow[] = attributeRows.map((row) => ({
          tenantId: row.tenantId as string,
          id: row.id as string,
          name: row.name as string,
          swatchFit: row.swatchFit as string | null,
          createdAt: toDate(row.createdAt),
          values: valuesByAttribute.get(row.id as string) ?? [],
        }));

        const mediaItems = (
          await tx.query(
            `SELECT m."sourceUrl", m.url FROM "Media" m ` +
              `WHERE m.tenant_id = $1 AND m."sourceUrl" IS NOT NULL ` +
              `ORDER BY m.id ASC`,
            [tenantId],
          )
        ).map((row) => ({
          sourceUrl: row.sourceUrl as string | null,
          url: row.url as string,
        }));

        const dbProducts = (
          await tx.query(
            `SELECT p.id, p.sku, p.slug, ` +
              `p."availabilityMode"::text AS "availabilityMode" ` +
              `FROM "Product" p WHERE p.tenant_id = $1 ORDER BY p.id ASC`,
            [tenantId],
          )
        ).map((row) => ({
          id: row.id as string,
          sku: row.sku as string | null,
          slug: row.slug as string,
          availabilityMode: row.availabilityMode as string,
        }));

        const dbVariants = (
          await tx.query(
            `SELECT v.id, v.sku FROM "ProductVariant" v ` +
              `WHERE v.tenant_id = $1 ORDER BY v.id ASC`,
            [tenantId],
          )
        ).map((row) => ({
          id: row.id as string,
          sku: row.sku as string,
        }));

        const aggregateRows = await tx.query(
          `SELECT max(c."sortOrder") AS "maxSortOrder" ` +
            `FROM "Category" c WHERE c.tenant_id = $1`,
          [tenantId],
        );
        const maxSortOrder = aggregateRows[0]?.maxSortOrder;

        return {
          categories,
          tags,
          brands,
          attributes,
          mediaItems,
          dbProducts,
          dbVariants,
          maxSortOrderResult: {
            _max: {
              sortOrder:
                maxSortOrder === null || maxSortOrder === undefined
                  ? null
                  : Number(maxSortOrder),
            },
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Order-import batch preload in ONE read-only tenant transaction.
   * Mirrors the Prisma conditionals exactly: no sku+name lists = no
   * product query (empty array), no sku list = no variant query, no
   * phone list = no customer query. Product match is the Prisma
   * OR of insensitive sku-in / name-in, with only the non-empty
   * arms present. Phone match is exact (case-sensitive) `in`, as
   * Prisma. The central-auth member exclusion stays in the service,
   * outside this DB read, exactly as on the Prisma path.
   */
  async preloadOrderBatch(
    tenantId: string,
    skuList: string[],
    nameList: string[],
    phoneList: string[],
  ): Promise<OrderImportPreload> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        let dbProducts: OrderImportPreload['dbProducts'] = [];
        if (skuList.length > 0 || nameList.length > 0) {
          const params: unknown[] = [tenantId];
          const arms: string[] = [];
          if (skuList.length > 0) {
            params.push(skuList.map((s) => s.toLowerCase()));
            arms.push(`lower(p.sku) = ANY($${params.length}::text[])`);
          }
          if (nameList.length > 0) {
            params.push(nameList.map((s) => s.toLowerCase()));
            arms.push(`lower(p.name) = ANY($${params.length}::text[])`);
          }
          dbProducts = (
            await tx.query(
              `SELECT p.id, p.name, p.sku FROM "Product" p ` +
                `WHERE p.tenant_id = $1 AND (${arms.join(' OR ')}) ` +
                `ORDER BY p.id ASC`,
              params,
            )
          ).map((row) => ({
            id: row.id as string,
            name: row.name as string,
            sku: row.sku as string | null,
          }));
        }

        let dbVariants: OrderImportPreload['dbVariants'] = [];
        if (skuList.length > 0) {
          dbVariants = (
            await tx.query(
              `SELECT v.id, v."productId", v.sku FROM "ProductVariant" v ` +
                `WHERE v.tenant_id = $1 ` +
                `AND lower(v.sku) = ANY($2::text[]) ORDER BY v.id ASC`,
              [tenantId, skuList.map((s) => s.toLowerCase())],
            )
          ).map((row) => ({
            id: row.id as string,
            productId: row.productId as string,
            sku: row.sku as string,
          }));
        }

        let dbCustomers: OrderImportPreload['dbCustomers'] = [];
        if (phoneList.length > 0) {
          dbCustomers = (
            await tx.query(
              `SELECT u.id, u."phoneNumber", u."betterAuthUserId" ` +
                `FROM "User" u WHERE u.tenant_id = $1 ` +
                `AND u."phoneNumber" = ANY($2::text[]) ORDER BY u.id ASC`,
              [tenantId, phoneList],
            )
          ).map((row) => ({
            id: row.id as string,
            phoneNumber: row.phoneNumber as string | null,
            betterAuthUserId: row.betterAuthUserId as string | null,
          }));
        }

        return { dbProducts, dbVariants, dbCustomers };
      },
      READ_OPTIONS,
    );
  }
}

export interface ImportDrizzleRead {
  repository: ImportDrizzleRepository;
  tenantId: string;
}

/**
 * Dual-path read selection shared by ImportService and
 * OrderImportService (tags/orders pattern): the closure-flag system
 * is the only enable path — 'import.reads' via DRIZZLE_CLOSURES /
 * DRIZZLE_CLOSURE_IMPORT_READS (+ optional tenant cohort), gated by
 * the DRIZZLE_DATABASE_ENABLED master switch. Anything else — flags
 * unwired, default off, master off, cohort mismatch — is the Prisma
 * path. Rollback is flipping the closure flag off.
 *
 * Call ONCE per import operation (one operation, one path); the
 * cohort check uses the tenant from request context when one is
 * present (cohort configured + no tenant = off, per closure-flag
 * semantics); requireTenantId() runs only once Drizzle is selected,
 * for the query itself, so the Prisma path never gains a tenant-
 * context requirement it did not have. Enabled but no
 * DatabaseService wired is a misconfiguration and throws — silently
 * serving Prisma would mask it, and a Drizzle error likewise
 * surfaces instead of falling back.
 */
export function selectImportDrizzleRead(
  flags: ClosureFlagsService | undefined,
  repository: ImportDrizzleRepository | undefined,
): ImportDrizzleRead | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('import.reads', tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "import.reads" is enabled but DatabaseService ' +
        'is not wired into ImportModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/** Packet28 selection: 'import.ensure-statuses' (flag OFF). */
export function selectImportEnsureStatuses(
  flags: ClosureFlagsService | undefined,
  repository: ImportDrizzleRepository | undefined,
): ImportDrizzleRead | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('import.ensure-statuses' as ClosureKey, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "import.ensure-statuses" is enabled but ' +
        'DatabaseService is not wired into ImportModule; refusing ' +
        'to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}
