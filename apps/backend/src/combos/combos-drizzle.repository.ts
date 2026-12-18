import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle path for combos (packet12-B reads; packet17-G writes,
 * dual-path flag-off, pos/designations pattern). Reads
 * ('combos.reads'): findAll/findAllCursor list+count, findOne.
 * Writes ('combos.writes'): combo create (+nested items, one tx),
 * combo update, item replace (delete+insert, one tx), media-image
 * follow-up update, combo delete; slug/existence guard reads fold
 * under the same closure. Service statement order is preserved
 * exactly (slug guard -> stock validation -> write; update ->
 * validate -> replace items) so error precedence matches Prisma.
 *
 * Packet28 'combos.stock-guard' (flag OFF): validateComboItems
 * whole guard in ONE read-only withTenant tx (product+variant
 * stock counters, inventory_enabled setting, physical levels;
 * exact service branch semantics/messages; advisory guard —
 * no reservation, same as Prisma). EXCLUSIONS — pinned
 * Prisma: MediaService sync/detach (external
 * download + media-attachment writes; never atomic with the combo
 * row on the Prisma path either). Money: basePrice/salePrice/item
 * price are Decimal(10,2) pass-through only — bound as exact
 * decimal text, returned ::text -> Prisma.Decimal, NO arithmetic
 * anywhere in this closure. Stock columns (stock/reservedStock/
 * manageStock/warehouseId) are never written: insert defaults,
 * update whitelist excludes them.
 *
 * SQL-first: parameterized pure SQL on tx.query, tenant_id = $1
 * explicit on every query/join/EXISTS plus withTenant RLS GUC.
 * TIMESTAMP(3) via AT TIME ZONE 'UTC'; bound cursor instant as
 * ($n::timestamptz AT TIME ZONE 'UTC'). Search ILIKE with
 * %/_/\ escaped (Prisma contains+insensitive). Sort column via
 * whitelist map, direction validated. Parent-first + IN lists
 * for items/variants/attribute values (no relational deep
 * OFFSET). Deliberate stabilisations: id tiebreakers inside
 * previously unspecified Prisma include/list order; an invalid
 * sort direction throws here instead of Prisma's validation
 * error. Failure contract: errors surface; flag-off is rollback.
 */

type Kind = 'date' | 'date?' | 'dec' | 'dec?';
type Col = [field: string, expr?: string, kind?: Kind];
type Row = Record<string, unknown>;

function cols(alias: string, spec: Col[], prefix = ''): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date' || k === 'date?'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec' || k === 'dec?'
            ? `${base}::text`
            : base;
      return `${sql} AS "${prefix}${f}"`;
    })
    .join(', ');
}

function mapRow(row: Row, spec: Col[], prefix = ''): any {
  const out: Row = {};
  for (const [f, , k] of spec) {
    const v = row[`${prefix}${f}`];
    out[f] =
      v === null || v === undefined
        ? null
        : k === 'date' || k === 'date?'
          ? v instanceof Date
            ? v
            : new Date(v as string)
          : k === 'dec' || k === 'dec?'
            ? new Prisma.Decimal(v as string)
            : v;
  }
  return out;
}

const COMBO: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['name'],
  ['slug'],
  ['description'],
  ['shortDesc'],
  ['basePrice', undefined, 'dec'],
  ['salePrice', undefined, 'dec?'],
  ['image'],
  ['images'],
  ['categoryId'],
  ['tags'],
  ['seoMeta'],
  ['isFeatured'],
  ['isActive'],
  ['manageStock'],
  ['stock'],
  ['startDate', undefined, 'date?'],
  ['endDate', undefined, 'date?'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
  ['reservedStock'],
  ['warehouseId'],
];

const CATEGORY: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['name'],
  ['slug'],
  ['parentId'],
  ['image'],
  ['sortOrder'],
  ['showInMenu'],
  ['menuSortOrder'],
  ['isActive'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
  ['sizeChartId'],
];

const ITEM: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['comboId'],
  ['productId'],
  ['variantId'],
  ['quantity'],
  ['price', undefined, 'dec?'],
  ['createdAt', undefined, 'date'],
];

// findAll/findAllCursor product select (comboInclude).
const PRODUCT_LIST: Col[] = [
  ['id'],
  ['name'],
  ['slug'],
  ['images'],
  ['basePrice', undefined, 'dec'],
  ['type'],
];

// findOne product select. managedStockQuantity maps to "stock".
const PRODUCT_DETAIL: Col[] = [
  ['id'],
  ['name'],
  ['slug'],
  ['sku'],
  ['basePrice', undefined, 'dec'],
  ['salePrice', undefined, 'dec?'],
  ['managedStockQuantity', '@.stock'],
  ['images'],
  ['type'],
];

const VARIANT_LIST: Col[] = [['id'], ['sku'], ['price', undefined, 'dec?']];

const VARIANT_DETAIL: Col[] = [
  ['id'],
  ['sku'],
  ['price', undefined, 'dec?'],
  ['managedStockQuantity', '@.stock'],
  ['image'],
];

const VARIANT_NESTED: Col[] = [
  ['id'],
  ['sku'],
  ['price', undefined, 'dec?'],
  ['managedStockQuantity', '@.stock'],
  ['image'],
  ['isActive'],
];

const SORT_COLUMNS: Record<string, string> = {
  name: 'c.name',
  createdAt: 'c."createdAt"',
  updatedAt: 'c."updatedAt"',
  basePrice: 'c."basePrice"',
  salePrice: 'c."salePrice"',
  isActive: 'c."isActive"',
  isFeatured: 'c."isFeatured"',
};

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

// Create-return product select (Prisma create include; no `type`,
// unlike the list include).
const PRODUCT_CREATE: Col[] = [
  ['id'],
  ['name'],
  ['slug'],
  ['images'],
  ['basePrice', undefined, 'dec'],
];

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** pg 23505/23503 -> Prisma P2002/P2003; anything else rethrows. */
function rethrowPgAsPrisma(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (Combo)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (Combo)', err);
  }
  throw err;
}

export interface ComboItemWriteInput {
  productId: string;
  variantId?: string | null;
  quantity: number;
  price?: number | null;
}

export interface ComboWriteInput {
  name?: string;
  slug?: string;
  description?: string | null;
  shortDesc?: string | null;
  basePrice?: number;
  salePrice?: number | null;
  image?: string | null;
  images?: unknown;
  categoryId?: string | null;
  tags?: unknown;
  seoMeta?: unknown;
  isFeatured?: boolean;
  isActive?: boolean;
  startDate?: Date | string | null;
  endDate?: Date | string | null;
  items?: ComboItemWriteInput[];
}

/** Exact decimal text for a DTO number (no arithmetic, see header). */
const decParam = (v: number | null | undefined): string | null =>
  v === null || v === undefined ? null : String(v);
const jsonParam = (v: unknown): string | null =>
  v === null || v === undefined ? null : JSON.stringify(v);
const dateParam = (v: Date | string | null | undefined): string | null =>
  v === null || v === undefined ? null : new Date(v).toISOString();

// Coordinator registers 'combos.reads' in the shared registry/env
// (packet12 integration); the cast keeps this worker slice
// compiling until then. Unknown keys fail-to-Prisma in production
// and throw in dev/test, so registration must land in the same
// packet before merge.
const CLOSURE_KEY = 'combos.reads' as ClosureKey;

export function selectCombosReads(
  flags: ClosureFlagsService | undefined,
  repository: CombosDrizzleRepository | undefined,
): { repository: CombosDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(CLOSURE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "combos.reads" is enabled but DatabaseService is not ' +
        'wired into CombosModule; refusing to silently fall back ' +
        'to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

const WRITES_CLOSURE_KEY = 'combos.writes' as ClosureKey;

export function selectCombosWrites(
  flags: ClosureFlagsService | undefined,
  repository: CombosDrizzleRepository | undefined,
): { repository: CombosDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(WRITES_CLOSURE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "combos.writes" is enabled but DatabaseService is not ' +
        'wired into CombosModule; refusing to silently fall back ' +
        'to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export interface ComboListFilters {
  search?: string;
  categoryId?: string;
  isActive?: boolean;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export class CombosDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** validateComboItems leg (packet28): stock guard reads. */
  async validateComboItems(
    tenantId: string,
    items: { productId: string; variantId?: string; quantity: number }[],
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const productIds = [...new Set(items.map((i) => i.productId))];
        const products = await tx.query(
          `SELECT id, name, "availabilityMode"::text AS "availabilityMode", ` +
            `stock AS "managedStockQuantity", "reservedStock", "manageStock" ` +
            `FROM "Product" WHERE tenant_id = $1 AND id = ANY($2)`,
          [tenantId, productIds],
        );
        const variants = productIds.length
          ? await tx.query(
              `SELECT id, "productId", stock AS "managedStockQuantity", ` +
                `"reservedStock" FROM "ProductVariant" ` +
                `WHERE tenant_id = $1 AND "productId" = ANY($2)`,
              [tenantId, productIds],
            )
          : [];
        const variantsByProduct = new Map<string, Row[]>();
        for (const v of variants) {
          const list = variantsByProduct.get(v.productId as string) ?? [];
          list.push(v);
          variantsByProduct.set(v.productId as string, list);
        }
        const productMap = new Map(
          products.map((prod) => [
            prod.id as string,
            {
              ...prod,
              variants: variantsByProduct.get(prod.id as string) ?? [],
            },
          ]),
        );
        const setting = await tx.query(
          `SELECT value FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = 'inventory_enabled' LIMIT 1`,
          [tenantId],
        );
        const imEnabled = setting[0]?.value === 'true';
        const icProductIds = products
          .filter((prod) => prod.availabilityMode === 'INVENTORY_CONTROLLED')
          .map((prod) => prod.id as string);
        const physicalByProduct = new Map<string, number>();
        const physicalByVariant = new Map<string, number>();
        if (imEnabled && icProductIds.length > 0) {
          const rows = await tx.query(
            `SELECT "productId", "variantId", quantity, "reservedQuantity" ` +
              `FROM "PhysicalInventory" ` +
              `WHERE tenant_id = $1 AND "productId" = ANY($2)`,
            [tenantId, icProductIds],
          );
          for (const row of rows) {
            const available = Math.max(
              0,
              (row.quantity as number) - (row.reservedQuantity as number),
            );
            physicalByProduct.set(
              row.productId as string,
              (physicalByProduct.get(row.productId as string) ?? 0) + available,
            );
            if (row.variantId) {
              physicalByVariant.set(
                row.variantId as string,
                (physicalByVariant.get(row.variantId as string) ?? 0) +
                  available,
              );
            }
          }
        }
        for (const item of items) {
          const product = productMap.get(item.productId) as
            (Row & { variants: Row[] }) | undefined;
          if (!product)
            throw new NotFoundException(`Product ${item.productId} not found`);
          if (item.variantId) {
            const hasVariant = product.variants.some(
              (v) => v.id === item.variantId,
            );
            if (!hasVariant)
              throw new BadRequestException(
                `Variant ${item.variantId} does not belong to product ${item.productId}`,
              );
          }
          const mode =
            (product.availabilityMode as string | null) ?? 'MANAGED_STOCK';
          if (mode === 'ALWAYS_IN_STOCK') continue;
          if (mode === 'ALWAYS_OUT_OF_STOCK') {
            throw new BadRequestException(
              `Product "${product.name}" is always out of stock and cannot be added to a combo`,
            );
          }
          if (mode === 'INVENTORY_CONTROLLED') {
            if (!imEnabled) {
              throw new BadRequestException(
                `Product "${product.name}" is stocked in physical inventory, but Inventory Management is disabled — it cannot be added to a combo`,
              );
            }
            const available = item.variantId
              ? (physicalByVariant.get(item.variantId) ?? 0)
              : (physicalByProduct.get(item.productId) ?? 0);
            if (item.quantity > available) {
              throw new BadRequestException(
                `Insufficient stock for product "${product.name}"`,
              );
            }
            continue;
          }
          if (!product.manageStock) continue;
          const variant = item.variantId
            ? product.variants.find((v) => v.id === item.variantId)
            : undefined;
          const available = variant
            ? (variant.managedStockQuantity as number) -
              ((variant.reservedStock as number | null) ?? 0)
            : (product.managedStockQuantity as number) -
              ((product.reservedStock as number | null) ?? 0);
          if (item.quantity > available) {
            throw new BadRequestException(
              `Insufficient stock for product "${product.name}"`,
            );
          }
        }
      },
      READ_OPTIONS,
    );
  }

  /** Shared filter WHERE; params[0] is tenantId, binds append. */
  private filterWhere(filters: ComboListFilters, params: unknown[]): string {
    const bind = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    let where = 'c.tenant_id = $1';
    if (filters.search) {
      const pattern = bind(`%${escapeLike(filters.search)}%`);
      where +=
        ` AND (c.name ILIKE ${pattern} ESCAPE '\\' OR EXISTS ` +
        `(SELECT 1 FROM "ComboItem" ci JOIN "Product" p ` +
        `ON p.id = ci."productId" AND p.tenant_id = $1 ` +
        `WHERE ci.tenant_id = $1 AND ci."comboId" = c.id ` +
        `AND p.name ILIKE ${pattern} ESCAPE '\\'))`;
    }
    if (filters.categoryId)
      where += ` AND c."categoryId" = ${bind(filters.categoryId)}`;
    if (filters.isActive !== undefined)
      where += ` AND c."isActive" = ${bind(filters.isActive)}`;
    return where;
  }

  /** Items (+ product/variant selects) for a page of combos. */
  private async itemsFor(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> },
    tenantId: string,
    comboIds: string[],
    detail: boolean,
  ) {
    if (comboIds.length === 0) return new Map<string, any[]>();
    const productSpec = detail ? PRODUCT_DETAIL : PRODUCT_LIST;
    const variantSpec = detail ? VARIANT_DETAIL : VARIANT_LIST;
    const rows = await tx.query(
      `SELECT ${cols('ci', ITEM)}, ${cols('p', productSpec, 'p__')}, ` +
        `${cols('v', variantSpec, 'v__')} FROM "ComboItem" ci ` +
        `LEFT JOIN "Product" p ON p.id = ci."productId" ` +
        `AND p.tenant_id = $1 LEFT JOIN "ProductVariant" v ` +
        `ON v.id = ci."variantId" AND v.tenant_id = $1 ` +
        `WHERE ci.tenant_id = $1 AND ci."comboId" = ANY($2) ` +
        `ORDER BY ci."createdAt" ASC, ci.id ASC`,
      [tenantId, comboIds],
    );
    const byCombo = new Map<string, any[]>();
    for (const r of rows) {
      const item = {
        ...mapRow(r, ITEM),
        product: r['p__id'] == null ? null : mapRow(r, productSpec, 'p__'),
        variant: r['v__id'] == null ? null : mapRow(r, variantSpec, 'v__'),
      };
      const list = byCombo.get(r.comboId as string) ?? [];
      list.push(item);
      byCombo.set(r.comboId as string, list);
    }
    return byCombo;
  }

  async listCombos(
    tenantId: string,
    filters: ComboListFilters,
    sortField: string,
    order: string,
    skip: number,
    take: number,
  ) {
    const sortColumn = SORT_COLUMNS[sortField] ?? SORT_COLUMNS.createdAt;
    if (order !== 'asc' && order !== 'desc')
      throw new Error(`Invalid sort order "${order}"`);
    const direction = order.toUpperCase();
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = this.filterWhere(filters, params);
        const rows = await tx.query(
          `SELECT ${cols('c', COMBO)}, cat.id AS "cat__id", ` +
            `cat.name AS "cat__name" FROM "Combo" c ` +
            `LEFT JOIN "Category" cat ON cat.id = c."categoryId" ` +
            `AND cat.tenant_id = $1 WHERE ${where} ` +
            `ORDER BY ${sortColumn} ${direction}, c.id ASC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, take, skip],
        );
        const countRows = await tx.query(
          `SELECT COUNT(*)::int AS total FROM "Combo" c WHERE ${where}`,
          params,
        );
        const items = await this.itemsFor(
          tx,
          tenantId,
          rows.map((r) => r.id as string),
          false,
        );
        return {
          data: rows.map((r) => ({
            ...mapRow(r, COMBO),
            category:
              r['cat__id'] == null
                ? null
                : {
                    id: r['cat__id'] as string,
                    name: r['cat__name'] as string,
                  },
            items: items.get(r.id as string) ?? [],
          })),
          total: countRows[0].total as number,
        };
      },
      READ_OPTIONS,
    );
  }

  async listCombosCursor(
    tenantId: string,
    filters: ComboListFilters,
    cursor: { createdAt: Date; id: string } | null,
    take: number,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const countParams: unknown[] = [tenantId];
        const countWhere = this.filterWhere(filters, countParams);
        const countRows = await tx.query(
          `SELECT COUNT(*)::int AS total FROM "Combo" c ` +
            `WHERE ${countWhere}`,
          countParams,
        );
        const params: unknown[] = [tenantId];
        let where = this.filterWhere(filters, params);
        if (cursor) {
          params.push(cursor.createdAt.toISOString(), cursor.id);
          const at = `$${params.length - 1}`;
          const idAt = `$${params.length}`;
          where +=
            ` AND (c."createdAt" < (${at}::timestamptz ` +
            `AT TIME ZONE 'UTC') OR (c."createdAt" = ` +
            `(${at}::timestamptz AT TIME ZONE 'UTC') ` +
            `AND c.id < ${idAt}))`;
        }
        const rows = await tx.query(
          `SELECT ${cols('c', COMBO)}, cat.id AS "cat__id", ` +
            `cat.name AS "cat__name" FROM "Combo" c ` +
            `LEFT JOIN "Category" cat ON cat.id = c."categoryId" ` +
            `AND cat.tenant_id = $1 WHERE ${where} ` +
            `ORDER BY c."createdAt" DESC, c.id DESC ` +
            `LIMIT $${params.length + 1}`,
          [...params, take],
        );
        const items = await this.itemsFor(
          tx,
          tenantId,
          rows.map((r) => r.id as string),
          false,
        );
        return {
          data: rows.map((r) => ({
            ...mapRow(r, COMBO),
            category:
              r['cat__id'] == null
                ? null
                : {
                    id: r['cat__id'] as string,
                    name: r['cat__name'] as string,
                  },
            items: items.get(r.id as string) ?? [],
          })),
          total: countRows[0].total as number,
        };
      },
      READ_OPTIONS,
    );
  }

  async comboDetail(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('c', COMBO)}, ${cols('cat', CATEGORY, 'cat__')} ` +
            `FROM "Combo" c LEFT JOIN "Category" cat ` +
            `ON cat.id = c."categoryId" AND cat.tenant_id = $1 ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (!rows[0]) return null;
        const itemsByCombo = await this.itemsFor(tx, tenantId, [id], true);
        const items = itemsByCombo.get(id) ?? [];
        // Nested product variants + attribute values, parent-first.
        const productIds = [
          ...new Set(
            items
              .map((i) => i.product?.id as string | undefined)
              .filter(Boolean) as string[],
          ),
        ];
        const variantRows = productIds.length
          ? await tx.query(
              `SELECT ${cols('v', VARIANT_NESTED)}, ` +
                `v."productId" AS "productId" ` +
                `FROM "ProductVariant" v WHERE v.tenant_id = $1 ` +
                `AND v."productId" = ANY($2) ` +
                `ORDER BY v."sortOrder" ASC, v.id ASC`,
              [tenantId, productIds],
            )
          : [];
        const variantIds = variantRows.map((r) => r.id as string);
        const attrRows = variantIds.length
          ? await tx.query(
              `SELECT pv."variantId" AS "variantId", av.id AS "av__id", ` +
                `av.value AS "av__value", a.id AS "a__id", ` +
                `a.name AS "a__name" ` +
                `FROM "ProductVariantAttributeValue" pv ` +
                `JOIN "AttributeValue" av ` +
                `ON av.id = pv."attributeValueId" ` +
                `AND av.tenant_id = $1 ` +
                `LEFT JOIN "Attribute" a ON a.id = av."attributeId" ` +
                `AND a.tenant_id = $1 WHERE pv.tenant_id = $1 ` +
                `AND pv."variantId" = ANY($2) ORDER BY pv.id ASC`,
              [tenantId, variantIds],
            )
          : [];
        const variantsByProduct = new Map<string, any[]>();
        for (const r of variantRows) {
          const variant = {
            ...mapRow(r, VARIANT_NESTED),
            attributeValues: attrRows
              .filter((a) => a.variantId === r.id)
              .map((a) => ({
                attributeValue: {
                  id: a['av__id'] as string,
                  value: a['av__value'] as string,
                  attribute:
                    a['a__id'] == null
                      ? null
                      : {
                          id: a['a__id'] as string,
                          name: a['a__name'] as string,
                        },
                },
              })),
          };
          const list = variantsByProduct.get(r.productId as string) ?? [];
          list.push(variant);
          variantsByProduct.set(r.productId as string, list);
        }
        for (const item of items) {
          if (item.product)
            item.product = {
              ...item.product,
              variants: variantsByProduct.get(item.product.id) ?? [],
            };
        }
        return {
          ...mapRow(rows[0], COMBO),
          category:
            rows[0]['cat__id'] == null
              ? null
              : mapRow(rows[0], CATEGORY, 'cat__'),
          items,
        };
      },
      READ_OPTIONS,
    );
  }

  /** Write-guard read: existence + slug/image fields the service needs. */
  async findWriteBasics(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT c.id AS id, c.slug AS slug, c.image AS image, ` +
            `c.images AS images FROM "Combo" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0
          ? (rows[0] as {
              id: string;
              slug: string;
              image: string | null;
              images: unknown;
            })
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** Write-guard read: slug held by another combo in this tenant? */
  async slugExists(
    tenantId: string,
    slug: string,
    excludeId?: string,
  ): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT c.id FROM "Combo" c WHERE c.tenant_id = $1 ` +
            `AND c.slug = $2 AND ($3::text IS NULL OR c.id <> $3) LIMIT 1`,
          [tenantId, slug, excludeId ?? null],
        );
        return rows.length > 0;
      },
      READ_OPTIONS,
    );
  }

  private async insertItems(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> },
    tenantId: string,
    comboId: string,
    items: ComboItemWriteInput[],
  ): Promise<void> {
    for (const item of items) {
      await tx.query(
        `INSERT INTO "ComboItem" (tenant_id, id, "comboId", ` +
          `"productId", "variantId", quantity, price, "createdAt") ` +
          `VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, ${NOW_UTC})`,
        [
          tenantId,
          randomUUID(),
          comboId,
          item.productId,
          item.variantId ?? null,
          item.quantity,
          decParam(item.price),
        ],
      );
    }
  }

  /**
   * create leg: combo + nested items in ONE tx (Prisma nested
   * create is likewise one statement tree), returning the Prisma
   * create include shape (category full, items product/variant
   * selects). Stock columns take insert defaults, never written.
   */
  async createCombo(
    tenantId: string,
    input: ComboWriteInput & { name: string; slug: string; basePrice: number },
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const comboId = randomUUID();
        try {
          await tx.query(
            `INSERT INTO "Combo" (tenant_id, id, name, slug, ` +
              `description, "shortDesc", "basePrice", "salePrice", ` +
              `image, images, "categoryId", tags, "seoMeta", ` +
              `"isFeatured", "isActive", "manageStock", stock, ` +
              `"startDate", "endDate", "createdAt", "updatedAt", ` +
              `"reservedStock", "warehouseId") VALUES ($1, $2, $3, ` +
              `$4, $5, $6, $7::numeric, $8::numeric, $9, $10::jsonb, ` +
              `$11, $12::jsonb, $13::jsonb, $14, $15, false, 0, ` +
              `($16::timestamptz AT TIME ZONE 'UTC'), ` +
              `($17::timestamptz AT TIME ZONE 'UTC'), ${NOW_UTC}, ` +
              `${NOW_UTC}, 0, NULL)`,
            [
              tenantId,
              comboId,
              input.name,
              input.slug,
              input.description ?? null,
              input.shortDesc ?? null,
              decParam(input.basePrice),
              decParam(input.salePrice),
              input.image ?? null,
              jsonParam(input.images ?? []),
              input.categoryId ?? null,
              // Prisma create: tags/seoMeta undefined -> DB defaults
              // ([] / {}), explicit null -> SQL NULL.
              input.tags === undefined ? '[]' : jsonParam(input.tags),
              input.seoMeta === undefined ? '{}' : jsonParam(input.seoMeta),
              input.isFeatured ?? false,
              input.isActive ?? true,
              dateParam(input.startDate),
              dateParam(input.endDate),
            ],
          );
          await this.insertItems(tx, tenantId, comboId, input.items ?? []);
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
        const rows = await tx.query(
          `SELECT ${cols('c', COMBO)}, ${cols('cat', CATEGORY, 'cat__')} ` +
            `FROM "Combo" c LEFT JOIN "Category" cat ` +
            `ON cat.id = c."categoryId" AND cat.tenant_id = $1 ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, comboId],
        );
        const itemRows = await tx.query(
          `SELECT ${cols('ci', ITEM)}, ${cols('p', PRODUCT_CREATE, 'p__')}, ` +
            `${cols('v', VARIANT_LIST, 'v__')} FROM "ComboItem" ci ` +
            `LEFT JOIN "Product" p ON p.id = ci."productId" ` +
            `AND p.tenant_id = $1 LEFT JOIN "ProductVariant" v ` +
            `ON v.id = ci."variantId" AND v.tenant_id = $1 ` +
            `WHERE ci.tenant_id = $1 AND ci."comboId" = $2 ` +
            `ORDER BY ci."createdAt" ASC, ci.id ASC`,
          [tenantId, comboId],
        );
        return {
          ...mapRow(rows[0], COMBO),
          category:
            rows[0]['cat__id'] == null
              ? null
              : mapRow(rows[0], CATEGORY, 'cat__'),
          items: itemRows.map((r) => ({
            ...mapRow(r, ITEM),
            product:
              r['p__id'] == null ? null : mapRow(r, PRODUCT_CREATE, 'p__'),
            variant: r['v__id'] == null ? null : mapRow(r, VARIANT_LIST, 'v__'),
          })),
        };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * update leg: whitelisted provided fields only (stock columns
   * unreachable), updatedAt bumps. Existence was guarded by the
   * service read; 0 rows (concurrent delete) -> P2025.
   */
  async updateCombo(
    tenantId: string,
    id: string,
    input: ComboWriteInput,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const bind = (v: unknown) => {
          params.push(v);
          return `$${params.length}`;
        };
        const scalar: Array<[keyof ComboWriteInput, string]> = [
          ['name', 'name'],
          ['slug', 'slug'],
          ['description', 'description'],
          ['shortDesc', '"shortDesc"'],
          ['image', 'image'],
          ['categoryId', '"categoryId"'],
          ['isFeatured', '"isFeatured"'],
          ['isActive', '"isActive"'],
        ];
        for (const [key, column] of scalar) {
          if (input[key] !== undefined)
            sets.push(`${column} = ${bind(input[key])}`);
        }
        if (input.basePrice !== undefined)
          sets.push(
            `"basePrice" = ${bind(decParam(input.basePrice))}::numeric`,
          );
        if (input.salePrice !== undefined)
          sets.push(
            `"salePrice" = ${bind(decParam(input.salePrice))}::numeric`,
          );
        const jsonFields: Array<[keyof ComboWriteInput, string]> = [
          ['images', 'images'],
          ['tags', 'tags'],
          ['seoMeta', '"seoMeta"'],
        ];
        for (const [key, column] of jsonFields) {
          if (input[key] !== undefined)
            sets.push(`${column} = ${bind(jsonParam(input[key]))}::jsonb`);
        }
        if (input.startDate !== undefined)
          sets.push(
            `"startDate" = (${bind(dateParam(input.startDate))}::timestamptz AT TIME ZONE 'UTC')`,
          );
        if (input.endDate !== undefined)
          sets.push(
            `"endDate" = (${bind(dateParam(input.endDate))}::timestamptz AT TIME ZONE 'UTC')`,
          );
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "Combo" AS c SET ${sets.join(', ')} ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 RETURNING c.id`,
            params,
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to update not found (Combo)');
          }
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** Item replace leg: delete + insert in ONE tx (Prisma: two statements). */
  async replaceItems(
    tenantId: string,
    comboId: string,
    items: ComboItemWriteInput[],
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          await tx.query(
            `DELETE FROM "ComboItem" WHERE tenant_id = $1 AND "comboId" = $2`,
            [tenantId, comboId],
          );
          await this.insertItems(tx, tenantId, comboId, items);
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** Media follow-up leg: featured/gallery URLs after syncEntityImages. */
  async updateComboImages(
    tenantId: string,
    id: string,
    image: string | null,
    images: unknown,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "Combo" AS c SET image = $3, images = $4::jsonb, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 RETURNING c.id`,
          [tenantId, id, image, jsonParam(images)],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Combo)');
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** remove leg: DELETE; FK block (orders) 23503 -> P2003 for service map. */
  async removeCombo(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `DELETE FROM "Combo" AS c WHERE c.tenant_id = $1 ` +
              `AND c.id = $2 RETURNING c.id`,
            [tenantId, id],
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to delete not found (Combo)');
          }
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}

/** Packet28 selection: 'combos.stock-guard' (flag OFF). */
export function selectCombosStockGuard(
  flags: ClosureFlagsService | undefined,
  repository: CombosDrizzleRepository | undefined,
): { repository: CombosDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('combos.stock-guard' as ClosureKey, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "combos.stock-guard" is enabled but DatabaseService ' +
        'is not wired into CombosModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}
