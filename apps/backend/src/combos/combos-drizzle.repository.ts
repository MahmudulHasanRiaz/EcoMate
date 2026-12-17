import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for combos (packet12-B, dual-path flag-off,
 * pos pattern). READ-ONLY cluster ONLY — 5 Prisma sites:
 * findAll list+count (2), findAllCursor list+count (2), findOne
 * deep detail include (1).
 *
 * EXCLUSIONS — stay on Prisma: every write and every read inside
 * a write closure (validateComboItems product/variant/physical
 * stock guard reads, create/update slug + existence guards,
 * remove findFirstOrThrow). No stock/money writes; combo pricing
 * (basePrice/salePrice/item price/product+variant price) is a
 * Decimal read pinned ::text -> Prisma.Decimal exact, never
 * float. managedStockQuantity in the detail select is the
 * existing read shape only.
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
}
