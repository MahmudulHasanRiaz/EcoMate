import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for inventory (packet15-G, dual-path flag-off,
 * suppliers pattern). Covers ONLY the two safe pure reads:
 *   - logs()                (PhysicalInventoryLedger list + count)
 *   - listTransferRequests() (StockTransfer request list + count +
 *                             requestedByUser enrichment)
 * The repository returns the exact Prisma include shape; the
 * service's existing mapper / meta code runs unchanged on both
 * paths, so output shape cannot drift between paths.
 *
 * EXCLUDED (stay on Prisma, documented):
 *   - ALL stock/money writes: adjust, bulkAdjust, transfer,
 *     approveTransferRequest, rejectTransferRequest (conditional
 *     stock mutation + FIFO costing lots; money/stock tier).
 *   - getTransferRequest: private read inside the approve WRITE
 *     closure — never split a write closure across pools.
 *   - lowStock / physicalReplenishment / valuation /
 *     managedStockValue: raw SQL aggregates ($queryRaw /
 *     $queryRawUnsafe) with money/stock valuation semantics.
 *   - stockOverview / productLookup: multi-query stock figures with
 *     cache + groupBy physical sums (stock truth surface).
 *   - deadStock / fastMoving / stockAging: groupBy analytics over
 *     ledgers + costing lots.
 *   - listTransfers: POS/manual rollup with ledger-leg substring
 *     matching (trigram) — own reviewed conversion later.
 *   - getLedger: delegates to ManagedStockLedgerService (separate
 *     closure decision).
 *
 * SQL-first: parameterized pure SQL on tx.query, tenant_id = $1 on
 * every table (defence-in-depth over RLS + withTenant tx-local
 * set_config), read-only tx. TIMESTAMP(3) columns pinned with
 * AT TIME ZONE 'UTC' (Prisma wall-time-as-UTC). Decimal unitCost /
 * variant price pinned ::text -> Prisma.Decimal (exact, never a
 * float; the service mapper's pre-existing Number(unitCost) display
 * conversion is unchanged on both paths). ILIKE search terms escape
 * % _ \ (Prisma contains-insensitive semantics). List orderings get
 * an id tiebreaker inside previously-unspecified tie order.
 * Nested attributeValues load in one bound-array query, grouped in
 * memory — never N+1, never nested relational ORM queries.
 *
 * Failure contract: errors surface; no silent Prisma fallback.
 * Selection lives in InventoryService via ClosureFlagsService
 * ('inventory.reads', default OFF = fail-to-Prisma). Golden proof
 * (DEC-22) owed on staging before enabling anywhere.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

export function toNullableDecimal(value: unknown): Prisma.Decimal | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Prisma.Decimal) return value;
  if (typeof value !== 'string') {
    throw new Error(
      `Expected DECIMAL wire value as string, got ${typeof value}; ` +
        'refusing to map money through a non-string value',
    );
  }
  return new Prisma.Decimal(value);
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

type Row = Record<string, unknown>;

/**
 * variantId -> full ProductVariantAttributeValue rows with nested
 * attributeValue select (exact Prisma include shape in logs()).
 */
async function loadVariantLabels(
  tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> },
  tenantId: string,
  variantIds: string[],
): Promise<Map<string, Row[]>> {
  const map = new Map<string, Row[]>();
  const ids = [...new Set(variantIds.filter(Boolean))];
  if (ids.length === 0) return map;
  const rows = await tx.query(
    `SELECT pv.tenant_id AS "tenantId", pv.id AS id, pv."variantId" AS "variantId", ` +
      `pv."attributeValueId" AS "attributeValueId", ` +
      `av.id AS "avId", av.value AS value, ` +
      `a.name AS "attributeName" ` +
      `FROM "ProductVariantAttributeValue" pv ` +
      `JOIN "AttributeValue" av ON av.id = pv."attributeValueId" AND av.tenant_id = $1 ` +
      `JOIN "Attribute" a ON a.id = av."attributeId" AND a.tenant_id = $1 ` +
      `WHERE pv.tenant_id = $1 AND pv."variantId" = ANY($2) ORDER BY pv.id ASC`,
    [tenantId, ids],
  );
  for (const r of rows) {
    const entry: Row = {
      tenantId: r.tenantId,
      id: r.id,
      variantId: r.variantId,
      attributeValueId: r.attributeValueId,
      attributeValue: {
        id: r.avId as string,
        value: r.value as string,
        attribute: { name: r.attributeName as string },
      },
    };
    const list = map.get(r.variantId as string);
    if (list) list.push(entry);
    else map.set(r.variantId as string, [entry]);
  }
  return map;
}

export class InventoryDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * logs(): Prisma physicalInventoryLedger.findMany + count with
   * product/variant/warehouse selects. Filter semantics mirror the
   * service's Prisma where exactly (type alias sets, insensitive
   * equals otherwise, search OR across id/reason/product name/sku).
   */
  async logs(
    tenantId: string,
    page: number,
    perPage: number,
    type?: string,
    warehouseId?: string,
    productId?: string,
    search?: string,
  ): Promise<{ data: Row[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['l.tenant_id = $1'];
        const bind = (v: unknown) => {
          params.push(v);
          return `$${params.length}`;
        };
        if (search?.trim()) {
          const term = `%${escapeLike(search.trim())}%`;
          const p = bind(term);
          where.push(
            `(l.id ILIKE ${p} ESCAPE '\\' OR l.reason ILIKE ${p} ESCAPE '\\' ` +
              `OR prod.name ILIKE ${p} ESCAPE '\\' OR prod.sku ILIKE ${p} ESCAPE '\\')`,
          );
        }
        if (type) {
          const sets: Record<string, string[]> = {
            adjustment: ['adjustment', 'ADJUSTMENT', 'physical_adjustment', 'PHYSICAL_ADJUSTMENT'],
            transfer: ['transfer', 'TRANSFER', 'TRANSFER_IN', 'TRANSFER_OUT'],
            sale: ['sale', 'SALE', 'order_fulfilled', 'ORDER_FULFILLED', 'DEDUCTION'],
            order_fulfilled: ['sale', 'SALE', 'order_fulfilled', 'ORDER_FULFILLED', 'DEDUCTION'],
            return: ['return', 'RETURN'],
          };
          const set = sets[type];
          if (set) where.push(`l.type = ANY(${bind(set)})`);
          else where.push(`lower(l.type) = lower(${bind(type)})`);
        }
        if (warehouseId) where.push(`l."warehouseId" = ${bind(warehouseId)}`);
        if (productId) where.push(`l."productId" = ${bind(productId)}`);
        const whereSql = where.join(' AND ');
        const joins =
          `FROM "PhysicalInventoryLedger" l ` +
          `LEFT JOIN "Product" prod ON prod.id = l."productId" AND prod.tenant_id = $1 ` +
          `LEFT JOIN "ProductVariant" v ON v.id = l."variantId" AND v.tenant_id = $1 ` +
          `LEFT JOIN "Warehouse" w ON w.id = l."warehouseId" AND w.tenant_id = $1`;

        const rows = await tx.query(
          `SELECT l.tenant_id AS "tenantId", l.id, l."productId", l."variantId", l."warehouseId", l.quantity, ` +
            `l.direction::text AS direction, l."stockBefore", l."stockAfter", ` +
            `l."reservedBefore", l."reservedAfter", l.type, l.reason, l."performedBy", ` +
            `l."unitCost"::text AS "unitCost", (l."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `prod.id AS "prod__id", prod.name AS "prod__name", prod.sku AS "prod__sku", prod.images AS "prod__images", ` +
            `v.id AS "var__id", v.sku AS "var__sku", v.price::text AS "var__price", ` +
            `w.id AS "wh__id", w.name AS "wh__name" ` +
            `${joins} WHERE ${whereSql} ` +
            `ORDER BY l."createdAt" DESC, l.id DESC LIMIT ${bind(perPage)} OFFSET ${bind((page - 1) * perPage)}`,
          params,
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total ${joins} WHERE ${whereSql}`,
          params.slice(0, params.length - 2),
        );
        const labels = await loadVariantLabels(
          tx,
          tenantId,
          rows.map((r) => r.variantId as string),
        );
        const data = rows.map((r) => ({
          tenantId: r.tenantId,
          id: r.id,
          productId: r.productId,
          variantId: r.variantId,
          warehouseId: r.warehouseId,
          quantity: r.quantity,
          direction: r.direction,
          stockBefore: r.stockBefore,
          stockAfter: r.stockAfter,
          reservedBefore: r.reservedBefore,
          reservedAfter: r.reservedAfter,
          type: r.type,
          reason: r.reason,
          performedBy: r.performedBy,
          unitCost: toNullableDecimal(r.unitCost),
          createdAt: toDate(r.createdAt),
          product:
            r.prod__id == null
              ? null
              : { id: r.prod__id, name: r.prod__name, sku: r.prod__sku, images: r.prod__images ?? null },
          variant:
            r.var__id == null
              ? null
              : {
                  id: r.var__id,
                  sku: r.var__sku,
                  price: toNullableDecimal(r.var__price),
                  attributeValues: labels.get(r.var__id as string) ?? [],
                },
          warehouse: r.wh__id == null ? null : { id: r.wh__id, name: r.wh__name },
        }));
        return { data: data as Row[], total: Number(countRows[0]?.total ?? 0) };
      },
      READ_OPTIONS,
    );
  }

  /**
   * listTransferRequests(): StockTransfer headers in request
   * statuses + warehouses + items(product/variant selects, createdAt
   * asc) + requestedByUser enrichment, one read-only tx.
   */
  async listTransferRequests(
    tenantId: string,
    page: number,
    perPage: number,
    statuses: readonly string[],
  ): Promise<{ data: Row[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT t.tenant_id AS "tenantId", t.id, t."idempotencyKey", ` +
            `t."sourceWarehouseId", t."destWarehouseId", t.status, t.notes, ` +
            `t."performedBy", t."requestedBy", t."orderId", ` +
            `(t."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(t."completedAt" AT TIME ZONE 'UTC') AS "completedAt", ` +
            `sw.id AS "sw__id", sw.name AS "sw__name", sw.type::text AS "sw__type", ` +
            `dw.id AS "dw__id", dw.name AS "dw__name", dw.type::text AS "dw__type" ` +
            `FROM "StockTransfer" t ` +
            `LEFT JOIN "Warehouse" sw ON sw.id = t."sourceWarehouseId" AND sw.tenant_id = $1 ` +
            `LEFT JOIN "Warehouse" dw ON dw.id = t."destWarehouseId" AND dw.tenant_id = $1 ` +
            `WHERE t.tenant_id = $1 AND t.status = ANY($2) ` +
            `ORDER BY t."createdAt" DESC, t.id DESC LIMIT $3 OFFSET $4`,
          [tenantId, [...statuses], perPage, (page - 1) * perPage],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "StockTransfer" ` +
            `WHERE tenant_id = $1 AND status = ANY($2)`,
          [tenantId, [...statuses]],
        );

        const itemsByTransfer = new Map<string, Row[]>();
        if (rows.length > 0) {
          const itemRows = await tx.query(
            `SELECT i.tenant_id AS "tenantId", i.id, i."transferId", i."productId", ` +
              `i."variantId", i.quantity, (i."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `p.id AS "prod__id", p.name AS "prod__name", p.sku AS "prod__sku", ` +
              `v.id AS "var__id", v.sku AS "var__sku" ` +
              `FROM "StockTransferItem" i ` +
              `LEFT JOIN "Product" p ON p.id = i."productId" AND p.tenant_id = $1 ` +
              `LEFT JOIN "ProductVariant" v ON v.id = i."variantId" AND v.tenant_id = $1 ` +
              `WHERE i.tenant_id = $1 AND i."transferId" = ANY($2) ` +
              `ORDER BY i."createdAt" ASC, i.id ASC`,
            [tenantId, rows.map((r) => r.id as string)],
          );
          for (const r of itemRows) {
            const item: Row = {
              tenantId: r.tenantId,
              id: r.id,
              transferId: r.transferId,
              productId: r.productId,
              variantId: r.variantId,
              quantity: r.quantity,
              createdAt: toDate(r.createdAt),
              product:
                r.prod__id == null
                  ? null
                  : { id: r.prod__id, name: r.prod__name, sku: r.prod__sku },
              variant: r.var__id == null ? null : { id: r.var__id, sku: r.var__sku },
            };
            const list = itemsByTransfer.get(r.transferId as string);
            if (list) list.push(item);
            else itemsByTransfer.set(r.transferId as string, [item]);
          }
        }

        const requesterIds = [
          ...new Set(rows.map((r) => r.requestedBy).filter(Boolean) as string[]),
        ];
        const usersById = new Map<string, Row>();
        if (requesterIds.length > 0) {
          const userRows = await tx.query(
            `SELECT id, "firstName", "lastName", email FROM "UserProfile" ` +
              `WHERE tenant_id = $1 AND id = ANY($2)`,
            [tenantId, requesterIds],
          );
          for (const u of userRows) {
            usersById.set(u.id as string, {
              id: u.id,
              firstName: u.firstName,
              lastName: u.lastName,
              email: u.email,
            });
          }
        }

        const data = rows.map((r) => ({
          tenantId: r.tenantId,
          id: r.id,
          idempotencyKey: r.idempotencyKey,
          sourceWarehouseId: r.sourceWarehouseId,
          destWarehouseId: r.destWarehouseId,
          status: r.status,
          notes: r.notes,
          performedBy: r.performedBy,
          requestedBy: r.requestedBy,
          orderId: r.orderId,
          createdAt: toDate(r.createdAt),
          completedAt: r.completedAt == null ? null : toDate(r.completedAt),
          sourceWarehouse:
            r.sw__id == null ? null : { id: r.sw__id, name: r.sw__name, type: r.sw__type },
          destWarehouse:
            r.dw__id == null ? null : { id: r.dw__id, name: r.dw__name, type: r.dw__type },
          items: itemsByTransfer.get(r.id as string) ?? [],
          requestedByUser: r.requestedBy
            ? usersById.get(r.requestedBy as string) ?? null
            : null,
        }));
        return { data: data as Row[], total: Number(countRows[0]?.total ?? 0) };
      },
      READ_OPTIONS,
    );
  }
}
