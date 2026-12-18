import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for stock (packet10, dual-path flag-off,
 * products pattern). READ-ONLY cluster ONLY — 22 Prisma sites:
 * - StockService.getAvailableStock (no-tx form only; 2 sites),
 *   checkPhysicalAvailability aggregate (1), listPhysical (1),
 *   listReservations data bundle (8: physical rows, item + combo
 *   reservation records, reservation orders, managed order items,
 *   managed combo components, component products, component
 *   variants), getPhysicalRecord (1), getTotalValuation (2).
 * - CostingLotService.getConsumptionHistory (1), getValuation (1).
 * - StockReconciliationService.verifyStockIntegrity data bundle
 *   (5: products, variants, physical rows, last managed-ledger
 *   rows, last physical-ledger rows). The verification arithmetic
 *   stays in the service, shared by both paths.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - EVERY stock write, reservation, deduction, release, restore,
 *   transfer and costing-lot claim, and every read inside those
 *   write closures (tx.* / client.* sites in stock.service,
 *   cancel-return-stock, order-stock-deduct, costing-lot FIFO
 *   claim/restore, reconciliation heal/repair). No FOR UPDATE, no
 *   conditional-update claim, no ledger write is touched. A write
 *   closure must never split across pools.
 * - getAvailableStock WITH a caller tx: reads on the caller's
 *   Prisma transaction connection exactly as today (stale-read /
 *   pool-starvation contract in the service comment).
 * - Reconciliation heal-decision reads converted packet34-A
 *   'stock.reconcile-scan' (outside heal txs; heal writes stay
 *   on their owning closures).
 * - The pre-reserve existence check in operatePhysical and every
 *   other guard read feeding a write.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, with exact control over
 * tenant_id -> tenantId, managedStockQuantity -> the "stock"
 * column, TIMESTAMP(3) without time zone (`AT TIME ZONE 'UTC'`
 * reproduces Prisma's wall-time-as-UTC reading on any host TZ),
 * enum labels pinned ::text, JSONB passthrough, and parent-first
 * bounded child queries (= ANY($ids), never a relational deep
 * join, never N+1).
 *
 * DECIMAL — prep-only, NOT finalised, golden proof owed
 * (products precedent): every Decimal column reached here
 * (product/variant prices, OrderItem money snapshots, costing
 * unitCost/totalCost) is pinned ::text in SQL and mapped through
 * `new Prisma.Decimal(value)` — the identical class Prisma
 * itself returns, built from the exact decimal string, never a
 * float. Nullable Decimals map SQL NULL -> null. The valuation
 * arithmetic in the services (Number(...) multiplications) is
 * pre-existing shared code, unchanged on both paths. Unit tests
 * prove mapping/JSON equivalence locally; a golden/equivalence
 * proof (DEC-22) must pass before 'stock.reads' is enabled
 * anywhere. Flag-off is the containment until then; flipping it
 * off is the rollback.
 *
 * Bundle reads (listReservations, verifyStockIntegrity) run in
 * ONE read-only tenant transaction where Prisma issued separate
 * queries — same rows, one consistent snapshot; the service-side
 * shaping/arithmetic is shared verbatim. Deliberate
 * stabilisations inside previously-unspecified Prisma order:
 * id tiebreakers on updatedAt/createdAt sorts, (createdAt, id)
 * for managed reservation lists, id order for valuation /
 * verify / component lookups, (attributeId, sortOrder, id) for
 * variant attribute values, (createdAt, id) for restorations.
 * Ledger-map order (performedAt/createdAt desc, id desc) is
 * exact.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation
 * policy) AND every query/join/subquery carries an explicit
 * tenant_id = $1 predicate, so a corrupt cross-tenant FK target
 * reads as null/empty, as under Prisma + RLS. The tenantId must
 * come from requireTenantId() (validated request context),
 * never request input. Note the Prisma path has NO tenant
 * filter in these queries — it relies on RLS alone; the explicit
 * predicates only narrow to the same rows.
 *
 * Failure contract: errors surface to the caller. No silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'stock.reads' closure flag off is the rollback. Selection
 * lives in the services via selectStockReads below; this
 * repository is flag-agnostic.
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

export function toNullablePrismaDecimal(value: unknown): Prisma.Decimal | null {
  return value === null || value === undefined ? null : toPrismaDecimal(value);
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

type Tx = Pick<TenantTx, 'query'>;
type Row = Record<string, unknown>;

/**
 * Dual-path selection shared by the three stock services
 * (products pattern): 'stock.reads' via DRIZZLE_CLOSURES /
 * DRIZZLE_CLOSURE_STOCK_READS (+ optional tenant cohort), gated
 * by DRIZZLE_DATABASE_ENABLED. Anything else — flags unwired,
 * default off, master off, cohort mismatch — is Prisma.
 * Enabled but no DatabaseService wired throws (never silent
 * Prisma). The registry entry + env companions land in the
 * packet10 integration packet (not touched here; the cast goes
 * away then); defaults off until then.
 */
export function selectStockReads(
  flags: ClosureFlagsService | undefined,
  repository: StockDrizzleRepository | undefined,
): { repository: StockDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('stock.reads' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "stock.reads" is enabled but DatabaseService is ' +
        'not wired into StockModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/* ---------------- column lists (Prisma model order) ---------------- */

const PI_COLUMNS = [
  'pi.tenant_id AS "tenantId"',
  'pi.id',
  'pi."productId"',
  'pi."variantId"',
  'pi."warehouseId"',
  'pi."binLocationId"',
  'pi.quantity',
  'pi."reservedQuantity"',
  `(pi."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(pi."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function productSummaryColumns(withLowStock: boolean): string {
  return [
    'p.id AS "prod__id"',
    'p.name AS "prod__name"',
    'p.sku AS "prod__sku"',
    'p.images AS "prod__images"',
    ...(withLowStock ? ['p."lowStockQty" AS "prod__lowStockQty"'] : []),
  ].join(', ');
}

const WAREHOUSE_COLUMNS = [
  'w.tenant_id AS "wh__tenantId"',
  'w.id AS "wh__id"',
  'w.name AS "wh__name"',
  'w.slug AS "wh__slug"',
  'w.type::text AS "wh__type"',
  'w.address AS "wh__address"',
  'w.city AS "wh__city"',
  'w.country AS "wh__country"',
  'w.phone AS "wh__phone"',
  'w.email AS "wh__email"',
  'w."logoUrl" AS "wh__logoUrl"',
  'w.hours AS "wh__hours"',
  'w."isActive" AS "wh__isActive"',
  `(w."createdAt" AT TIME ZONE 'UTC') AS "wh__createdAt"`,
  `(w."updatedAt" AT TIME ZONE 'UTC') AS "wh__updatedAt"`,
].join(', ');

const BIN_COLUMNS = [
  'bl.tenant_id AS "bin__tenantId"',
  'bl.id AS "bin__id"',
  'bl."warehouseId" AS "bin__warehouseId"',
  'bl.code AS "bin__code"',
  'bl."zoneId" AS "bin__zoneId"',
  'bl."rackId" AS "bin__rackId"',
  'bl."shelfId" AS "bin__shelfId"',
  'bl."isActive" AS "bin__isActive"',
  `(bl."createdAt" AT TIME ZONE 'UTC') AS "bin__createdAt"`,
].join(', ');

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

const ORDER_ITEM_COLUMNS = [
  'oi.tenant_id AS "tenantId"',
  'oi.id',
  'oi."orderId"',
  'oi."productId"',
  'oi."variantId"',
  'oi."comboId"',
  'oi."comboSelection"',
  'oi.customization',
  'oi."addonAmount"::text AS "addonAmount"',
  'oi."addonCostAmount"::text AS "addonCostAmount"',
  'oi.quantity',
  'oi.price::text AS price',
  'oi."costSnapshot"::text AS "costSnapshot"',
  'oi."costType"',
  'oi."isManual"',
  'oi."manualName"',
  'oi."skuSnapshot"',
  'oi."managedStockReserved"',
  'oi."managedStockDeducted"',
  'oi."sourceWarehouseId"',
  'oi."sourceOrderItemId"',
  `(oi."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

/* ---------------- row mappers ---------------- */

export function mapPhysicalInventoryRow(row: Row) {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    productId: row.productId as string,
    variantId: row.variantId as string | null,
    warehouseId: row.warehouseId as string,
    binLocationId: row.binLocationId as string | null,
    quantity: row.quantity as number,
    reservedQuantity: row.reservedQuantity as number,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

function mapProductSummary(row: Row, withLowStock: boolean) {
  if (row.prod__id === null || row.prod__id === undefined) return null;
  const base = {
    id: row.prod__id as string,
    name: row.prod__name as string,
    sku: row.prod__sku as string | null,
    images: row.prod__images ?? null,
  };
  return withLowStock
    ? { ...base, lowStockQty: row.prod__lowStockQty as number | null }
    : base;
}

function mapWarehouse(row: Row) {
  if (row.wh__id === null || row.wh__id === undefined) return null;
  return {
    tenantId: row.wh__tenantId as string,
    id: row.wh__id as string,
    name: row.wh__name as string,
    slug: row.wh__slug as string,
    type: row.wh__type as string,
    address: row.wh__address as string | null,
    city: row.wh__city as string | null,
    country: row.wh__country as string,
    phone: row.wh__phone as string | null,
    email: row.wh__email as string | null,
    logoUrl: row.wh__logoUrl as string | null,
    hours: row.wh__hours as string | null,
    isActive: row.wh__isActive as boolean,
    createdAt: toDate(row.wh__createdAt),
    updatedAt: toDate(row.wh__updatedAt),
  };
}

function mapBin(row: Row) {
  if (row.bin__id === null || row.bin__id === undefined) return null;
  return {
    tenantId: row.bin__tenantId as string,
    id: row.bin__id as string,
    warehouseId: row.bin__warehouseId as string,
    code: row.bin__code as string,
    zoneId: row.bin__zoneId as string | null,
    rackId: row.bin__rackId as string | null,
    shelfId: row.bin__shelfId as string | null,
    isActive: row.bin__isActive as boolean,
    createdAt: toDate(row.bin__createdAt),
  };
}

export function mapVariantRow(row: Row) {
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

function mapOrderItemRow(row: Row) {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    orderId: row.orderId as string,
    productId: row.productId as string | null,
    variantId: row.variantId as string | null,
    comboId: row.comboId as string | null,
    comboSelection: row.comboSelection ?? null,
    customization: row.customization ?? null,
    addonAmount: toNullablePrismaDecimal(row.addonAmount),
    addonCostAmount: toNullablePrismaDecimal(row.addonCostAmount),
    quantity: row.quantity as number,
    price: toPrismaDecimal(row.price),
    costSnapshot: toNullablePrismaDecimal(row.costSnapshot),
    costType: row.costType as string | null,
    isManual: row.isManual as boolean,
    manualName: row.manualName as string | null,
    skuSnapshot: row.skuSnapshot as string | null,
    managedStockReserved: row.managedStockReserved as boolean,
    managedStockDeducted: row.managedStockDeducted as boolean,
    sourceWarehouseId: row.sourceWarehouseId as string | null,
    sourceOrderItemId: row.sourceOrderItemId as string | null,
    createdAt: toDate(row.createdAt),
  };
}

function mapPhysicalReservationRow(row: Row) {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    orderId: row.orderId as string,
    orderItemId: row.orderItemId as string,
    cycleId: row.cycleId as string,
    productId: row.productId as string,
    variantId: row.variantId as string | null,
    warehouseId: row.warehouseId as string,
    quantity: row.quantity as number,
    status: row.status as string,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

function mapComboReservationRow(row: Row) {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    componentId: row.componentId as string,
    orderId: row.orderId as string,
    cycleId: row.cycleId as string,
    productId: row.productId as string,
    variantId: row.variantId as string | null,
    warehouseId: row.warehouseId as string,
    quantity: row.quantity as number,
    status: row.status as string,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export class StockDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** getAvailableStock no-tx read: variant when variantId, else product. */
  async availableStock(
    tenantId: string,
    productId: string,
    variantId?: string,
  ): Promise<{ managedStockQuantity: number; reservedStock: number } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = variantId
          ? await tx.query(
              'SELECT v.stock AS "managedStockQuantity", v."reservedStock" ' +
                'FROM "ProductVariant" v ' +
                'WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1',
              [tenantId, variantId],
            )
          : await tx.query(
              'SELECT p.stock AS "managedStockQuantity", p."reservedStock" ' +
                'FROM "Product" p ' +
                'WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1',
              [tenantId, productId],
            );
        return rows.length > 0
          ? {
              managedStockQuantity: rows[0].managedStockQuantity as number,
              reservedStock: rows[0].reservedStock as number,
            }
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** checkPhysicalAvailability aggregate (variant filter only when set). */
  async physicalAvailabilityAggregate(
    tenantId: string,
    productId: string,
    warehouseId: string,
    variantId?: string,
  ): Promise<{ count: number; quantity: number; reservedQuantity: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, productId, warehouseId];
        let sql =
          'SELECT count(*)::text AS count, ' +
          'sum(pi.quantity)::text AS quantity, ' +
          'sum(pi."reservedQuantity")::text AS "reservedQuantity" ' +
          'FROM "PhysicalInventory" pi ' +
          'WHERE pi.tenant_id = $1 AND pi."productId" = $2 ' +
          'AND pi."warehouseId" = $3';
        if (variantId) {
          params.push(variantId);
          sql += ` AND pi."variantId" = $${params.length}`;
        }
        const rows = await tx.query(sql, params);
        return {
          count: Number(rows[0]?.count ?? 0),
          quantity: Number(rows[0]?.quantity ?? 0),
          reservedQuantity: Number(rows[0]?.reservedQuantity ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Variant attribute values for listPhysical's variant include. */
  private async variantAttributeValues(
    tx: Tx,
    tenantId: string,
    variantIds: string[],
  ): Promise<Map<string, unknown[]>> {
    const byVariant = new Map<string, unknown[]>();
    if (variantIds.length === 0) return byVariant;
    const rows = await tx.query(
      'SELECT pvav.tenant_id AS "tenantId", pvav.id, ' +
        'pvav."variantId", pvav."attributeValueId", ' +
        'av.id AS "av__id", av.value AS "av__value", ' +
        'a.name AS "a__name" ' +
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
      const entry = {
        tenantId: row.tenantId as string,
        id: row.id as string,
        variantId: row.variantId as string,
        attributeValueId: row.attributeValueId as string,
        attributeValue: hasAv
          ? {
              id: row.av__id as string,
              value: row.av__value as string,
              attribute:
                row.a__name === null || row.a__name === undefined
                  ? null
                  : { name: row.a__name as string },
            }
          : null,
      };
      const list = byVariant.get(entry.variantId) ?? [];
      list.push(entry);
      byVariant.set(entry.variantId, list);
    }
    return byVariant;
  }

  /**
   * listPhysical: PI rows + product select (+lowStockQty),
   * variant full + attribute values, warehouse full, bin full.
   * binLocationId '' means IS NULL, undefined means no filter —
   * exactly the Prisma where-builder.
   */
  async listPhysical(
    tenantId: string,
    productId?: string,
    warehouseId?: string,
    binLocationId?: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['pi.tenant_id = $1'];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        if (productId) where.push(`pi."productId" = ${bind(productId)}`);
        if (warehouseId) where.push(`pi."warehouseId" = ${bind(warehouseId)}`);
        if (binLocationId) {
          where.push(`pi."binLocationId" = ${bind(binLocationId)}`);
        } else if (binLocationId === '') {
          where.push('pi."binLocationId" IS NULL');
        }
        const rows = await tx.query(
          `SELECT ${PI_COLUMNS}, ${productSummaryColumns(true)}, ` +
            `${WAREHOUSE_COLUMNS}, ${BIN_COLUMNS} ` +
            'FROM "PhysicalInventory" pi ' +
            'LEFT JOIN "Product" p ' +
            'ON p.tenant_id = $1 AND p.id = pi."productId" ' +
            'LEFT JOIN "Warehouse" w ' +
            'ON w.tenant_id = $1 AND w.id = pi."warehouseId" ' +
            'LEFT JOIN "BinLocation" bl ' +
            'ON bl.tenant_id = $1 AND bl.id = pi."binLocationId" ' +
            `WHERE ${where.join(' AND ')} ` +
            'ORDER BY pi."updatedAt" DESC, pi.id DESC',
          params,
        );
        const variantIds = [
          ...new Set(
            rows
              .map((r) => r.variantId as string | null)
              .filter((v): v is string => Boolean(v)),
          ),
        ];
        const variantsById = new Map<
          string,
          ReturnType<typeof mapVariantRow>
        >();
        if (variantIds.length > 0) {
          const variantRows = await tx.query(
            `SELECT ${VARIANT_COLUMNS} FROM "ProductVariant" v ` +
              'WHERE v.tenant_id = $1 AND v.id = ANY($2::text[])',
            [tenantId, variantIds],
          );
          for (const vr of variantRows) {
            variantsById.set(vr.id as string, mapVariantRow(vr));
          }
        }
        const avByVariant = await this.variantAttributeValues(tx, tenantId, [
          ...variantsById.keys(),
        ]);
        return rows.map((row) => {
          const variantId = row.variantId as string | null;
          const variant = variantId ? variantsById.get(variantId) : undefined;
          return {
            ...mapPhysicalInventoryRow(row),
            product: mapProductSummary(row, true),
            variant: variant
              ? {
                  ...variant,
                  attributeValues: avByVariant.get(variant.id) ?? [],
                }
              : null,
            warehouse: mapWarehouse(row),
            binLocation: mapBin(row),
          };
        });
      },
      READ_OPTIONS,
    );
  }

  /** getPhysicalRecord: PI + product select + warehouse full, or null. */
  async getPhysicalRecord(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${PI_COLUMNS}, ${productSummaryColumns(false)}, ` +
            `${WAREHOUSE_COLUMNS} ` +
            'FROM "PhysicalInventory" pi ' +
            'LEFT JOIN "Product" p ' +
            'ON p.tenant_id = $1 AND p.id = pi."productId" ' +
            'LEFT JOIN "Warehouse" w ' +
            'ON w.tenant_id = $1 AND w.id = pi."warehouseId" ' +
            'WHERE pi.tenant_id = $1 AND pi.id = $2 LIMIT 1',
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        return {
          ...mapPhysicalInventoryRow(rows[0]),
          product: mapProductSummary(rows[0], false),
          warehouse: mapWarehouse(rows[0]),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * listReservations data bundle (8 sites) in one read-only tx.
   * Conditional branches mirror the service exactly: physical
   * unless warehouseId='managed', managed unless a specific
   * warehouse is given. Shaping stays in the service.
   */
  async listReservationsData(
    tenantId: string,
    warehouseId?: string,
    productId?: string,
  ) {
    const showPhysical = !warehouseId || warehouseId !== 'managed';
    const showManaged = !warehouseId || warehouseId === 'managed';
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        let phys: unknown[] = [];
        let itemReservations: ReturnType<typeof mapPhysicalReservationRow>[] =
          [];
        let comboReservations: ReturnType<typeof mapComboReservationRow>[] = [];
        let reservationOrders: Array<{ id: string; displayId: string }> = [];
        let managedItems: unknown[] = [];
        let managedComboComps: unknown[] = [];
        let compProducts: unknown[] = [];
        let compVariants: unknown[] = [];

        if (showPhysical) {
          const params: unknown[] = [tenantId];
          const where = ['pi.tenant_id = $1', 'pi."reservedQuantity" > 0'];
          if (warehouseId && warehouseId !== 'all') {
            params.push(warehouseId);
            where.push(`pi."warehouseId" = $${params.length}`);
          }
          if (productId) {
            params.push(productId);
            where.push(`pi."productId" = $${params.length}`);
          }
          const physRows = await tx.query(
            `SELECT ${PI_COLUMNS}, ${productSummaryColumns(false)}, ` +
              `${WAREHOUSE_COLUMNS} ` +
              'FROM "PhysicalInventory" pi ' +
              'LEFT JOIN "Product" p ' +
              'ON p.tenant_id = $1 AND p.id = pi."productId" ' +
              'LEFT JOIN "Warehouse" w ' +
              'ON w.tenant_id = $1 AND w.id = pi."warehouseId" ' +
              `WHERE ${where.join(' AND ')} ` +
              'ORDER BY pi."updatedAt" DESC, pi.id DESC',
            params,
          );
          phys = physRows.map((row) => ({
            ...mapPhysicalInventoryRow(row),
            product: mapProductSummary(row, false),
            warehouse: mapWarehouse(row),
          }));

          const resParams: unknown[] = [tenantId, 'ACTIVE'];
          const resWhere = ['tenant_id = $1', 'status = $2'];
          if (warehouseId && warehouseId !== 'all') {
            resParams.push(warehouseId);
            resWhere.push(`"warehouseId" = $${resParams.length}`);
          }
          if (productId) {
            resParams.push(productId);
            resWhere.push(`"productId" = $${resParams.length}`);
          }
          const resWhereSql = resWhere.join(' AND ');
          const itemRows = await tx.query(
            'SELECT tenant_id AS "tenantId", id, "orderId", ' +
              '"orderItemId", "cycleId", "productId", "variantId", ' +
              '"warehouseId", quantity, status, ' +
              `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
              `FROM "PhysicalReservation" WHERE ${resWhereSql} ` +
              'ORDER BY "createdAt" ASC, id ASC',
            resParams,
          );
          itemReservations = itemRows.map(mapPhysicalReservationRow);
          const comboRows = await tx.query(
            'SELECT tenant_id AS "tenantId", id, "componentId", ' +
              '"orderId", "cycleId", "productId", "variantId", ' +
              '"warehouseId", quantity, status, ' +
              `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
              `FROM "ComboComponentPhysicalReservation" WHERE ${resWhereSql} ` +
              'ORDER BY "createdAt" ASC, id ASC',
            resParams,
          );
          comboReservations = comboRows.map(mapComboReservationRow);

          const orderIds = [
            ...new Set(
              [...itemReservations, ...comboReservations].map((r) => r.orderId),
            ),
          ];
          if (orderIds.length > 0) {
            const orderRows = await tx.query(
              'SELECT o.id, o."displayId" FROM "Order" o ' +
                'WHERE o.tenant_id = $1 AND o.id = ANY($2::text[])',
              [tenantId, orderIds],
            );
            reservationOrders = orderRows.map((r) => ({
              id: r.id as string,
              displayId: r.displayId as string,
            }));
          }
        }

        if (showManaged) {
          const itemParams: unknown[] = [tenantId];
          let itemWhere =
            'oi.tenant_id = $1 AND oi."managedStockReserved" = true ' +
            'AND oi."managedStockDeducted" = false';
          if (productId) {
            itemParams.push(productId);
            itemWhere += ` AND oi."productId" = $${itemParams.length}`;
          }
          const itemRows = await tx.query(
            `SELECT ${ORDER_ITEM_COLUMNS}, ${productSummaryColumns(false)}, ` +
              'v.id AS "var__id", v.sku AS "var__sku", ' +
              'v.stock AS "var__managedStockQuantity", ' +
              'v."reservedStock" AS "var__reservedStock", ' +
              'o.id AS "ord__id", o."displayId" AS "ord__displayId", ' +
              `(o."updatedAt" AT TIME ZONE 'UTC') AS "ord__updatedAt" ` +
              'FROM "OrderItem" oi ' +
              'LEFT JOIN "Product" p ' +
              'ON p.tenant_id = $1 AND p.id = oi."productId" ' +
              'LEFT JOIN "ProductVariant" v ' +
              'ON v.tenant_id = $1 AND v.id = oi."variantId" ' +
              'LEFT JOIN "Order" o ' +
              'ON o.tenant_id = $1 AND o.id = oi."orderId" ' +
              `WHERE ${itemWhere} ORDER BY oi."createdAt" ASC, oi.id ASC`,
            itemParams,
          );
          managedItems = itemRows.map((row) => ({
            ...mapOrderItemRow(row),
            product: mapProductSummary(row, false),
            variant:
              row.var__id === null || row.var__id === undefined
                ? null
                : {
                    id: row.var__id as string,
                    sku: row.var__sku as string,
                    managedStockQuantity:
                      row.var__managedStockQuantity as number,
                    reservedStock: row.var__reservedStock as number,
                  },
            order:
              row.ord__id === null || row.ord__id === undefined
                ? null
                : {
                    id: row.ord__id as string,
                    displayId: row.ord__displayId as string,
                    updatedAt: toDate(row.ord__updatedAt),
                  },
          }));

          const compParams: unknown[] = [tenantId];
          let compWhere =
            'cc.tenant_id = $1 AND cc."managedStockReserved" = true ' +
            'AND cc."managedStockDeducted" = false';
          if (productId) {
            compParams.push(productId);
            compWhere += ` AND cc."productId" = $${compParams.length}`;
          }
          const compRows = await tx.query(
            'SELECT cc.tenant_id AS "tenantId", cc.id, ' +
              'cc."orderItemId", cc."comboItemId", cc."productId", ' +
              'cc."variantId", cc."unitQuantity", cc."totalQuantity", ' +
              'cc."managedStockReserved", cc."managedStockDeducted", ' +
              `(cc."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `(cc."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
              'oi.tenant_id AS "oi__tenantId", oi.id AS "oi__id", ' +
              'oi."orderId" AS "oi__orderId", ' +
              'oi."productId" AS "oi__productId", ' +
              'oi."variantId" AS "oi__variantId", ' +
              'oi."comboId" AS "oi__comboId", ' +
              'oi."comboSelection" AS "oi__comboSelection", ' +
              'oi.customization AS "oi__customization", ' +
              'oi."addonAmount"::text AS "oi__addonAmount", ' +
              'oi."addonCostAmount"::text AS "oi__addonCostAmount", ' +
              'oi.quantity AS "oi__quantity", ' +
              'oi.price::text AS "oi__price", ' +
              'oi."costSnapshot"::text AS "oi__costSnapshot", ' +
              'oi."costType" AS "oi__costType", ' +
              'oi."isManual" AS "oi__isManual", ' +
              'oi."manualName" AS "oi__manualName", ' +
              'oi."skuSnapshot" AS "oi__skuSnapshot", ' +
              'oi."managedStockReserved" AS "oi__managedStockReserved", ' +
              'oi."managedStockDeducted" AS "oi__managedStockDeducted", ' +
              'oi."sourceWarehouseId" AS "oi__sourceWarehouseId", ' +
              'oi."sourceOrderItemId" AS "oi__sourceOrderItemId", ' +
              `(oi."createdAt" AT TIME ZONE 'UTC') AS "oi__createdAt", ` +
              'o.id AS "ord__id", o."displayId" AS "ord__displayId", ' +
              `(o."updatedAt" AT TIME ZONE 'UTC') AS "ord__updatedAt" ` +
              'FROM "OrderItemComboComponent" cc ' +
              'LEFT JOIN "OrderItem" oi ' +
              'ON oi.tenant_id = $1 AND oi.id = cc."orderItemId" ' +
              'LEFT JOIN "Order" o ' +
              'ON o.tenant_id = $1 AND o.id = oi."orderId" ' +
              `WHERE ${compWhere} ORDER BY cc."createdAt" ASC, cc.id ASC`,
            compParams,
          );
          managedComboComps = compRows.map((row) => ({
            tenantId: row.tenantId as string,
            id: row.id as string,
            orderItemId: row.orderItemId as string,
            comboItemId: row.comboItemId as string,
            productId: row.productId as string,
            variantId: row.variantId as string | null,
            unitQuantity: row.unitQuantity as number,
            totalQuantity: row.totalQuantity as number,
            managedStockReserved: row.managedStockReserved as boolean,
            managedStockDeducted: row.managedStockDeducted as boolean,
            createdAt: toDate(row.createdAt),
            updatedAt: toDate(row.updatedAt),
            orderItem:
              row.oi__id === null || row.oi__id === undefined
                ? null
                : {
                    tenantId: row.oi__tenantId as string,
                    id: row.oi__id as string,
                    orderId: row.oi__orderId as string,
                    productId: row.oi__productId as string | null,
                    variantId: row.oi__variantId as string | null,
                    comboId: row.oi__comboId as string | null,
                    comboSelection: row.oi__comboSelection ?? null,
                    customization: row.oi__customization ?? null,
                    addonAmount: toNullablePrismaDecimal(row.oi__addonAmount),
                    addonCostAmount: toNullablePrismaDecimal(
                      row.oi__addonCostAmount,
                    ),
                    quantity: row.oi__quantity as number,
                    price: toPrismaDecimal(row.oi__price),
                    costSnapshot: toNullablePrismaDecimal(row.oi__costSnapshot),
                    costType: row.oi__costType as string | null,
                    isManual: row.oi__isManual as boolean,
                    manualName: row.oi__manualName as string | null,
                    skuSnapshot: row.oi__skuSnapshot as string | null,
                    managedStockReserved:
                      row.oi__managedStockReserved as boolean,
                    managedStockDeducted:
                      row.oi__managedStockDeducted as boolean,
                    sourceWarehouseId: row.oi__sourceWarehouseId as
                      string | null,
                    sourceOrderItemId: row.oi__sourceOrderItemId as
                      string | null,
                    createdAt: toDate(row.oi__createdAt),
                    order:
                      row.ord__id === null || row.ord__id === undefined
                        ? null
                        : {
                            id: row.ord__id as string,
                            displayId: row.ord__displayId as string,
                            updatedAt: toDate(row.ord__updatedAt),
                          },
                  },
          }));

          const comps = managedComboComps as Array<{
            productId: string;
            variantId: string | null;
          }>;
          const compProductIds = [...new Set(comps.map((c) => c.productId))];
          if (compProductIds.length > 0) {
            const rows = await tx.query(
              'SELECT p.id, p.name, p.sku, p.images, ' +
                'p.stock AS "managedStockQuantity" FROM "Product" p ' +
                'WHERE p.tenant_id = $1 AND p.id = ANY($2::text[]) ' +
                'ORDER BY p.id ASC',
              [tenantId, compProductIds],
            );
            compProducts = rows.map((r) => ({
              id: r.id as string,
              name: r.name as string,
              sku: r.sku as string | null,
              images: r.images ?? null,
              managedStockQuantity: r.managedStockQuantity as number,
            }));
          }
          const compVariantIds = [
            ...new Set(
              comps
                .map((c) => c.variantId)
                .filter((v): v is string => Boolean(v)),
            ),
          ];
          if (compVariantIds.length > 0) {
            const rows = await tx.query(
              'SELECT v.id, v.sku, v.stock AS "managedStockQuantity", ' +
                'v."reservedStock" FROM "ProductVariant" v ' +
                'WHERE v.tenant_id = $1 AND v.id = ANY($2::text[]) ' +
                'ORDER BY v.id ASC',
              [tenantId, compVariantIds],
            );
            compVariants = rows.map((r) => ({
              id: r.id as string,
              sku: r.sku as string,
              managedStockQuantity: r.managedStockQuantity as number,
              reservedStock: r.reservedStock as number,
            }));
          }
        }

        return {
          phys,
          itemReservations,
          comboReservations,
          reservationOrders,
          managedItems,
          managedComboComps,
          compProducts,
          compVariants,
        };
      },
      READ_OPTIONS,
    );
  }

  /** getTotalValuation selects (2 sites), Decimals exact. */
  async totalValuationData(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const productRows = await tx.query(
          'SELECT p.id, p.name, p.stock AS "managedStockQuantity", ' +
            'p."basePrice"::text AS "basePrice", ' +
            'p."salePrice"::text AS "salePrice" FROM "Product" p ' +
            'WHERE p.tenant_id = $1 AND p."availabilityMode" = $2 ' +
            'ORDER BY p.id ASC',
          [tenantId, 'MANAGED_STOCK'],
        );
        const variantRows = await tx.query(
          'SELECT v.id, v."productId", ' +
            'v.stock AS "managedStockQuantity", ' +
            'v.price::text AS price, v.sku FROM "ProductVariant" v ' +
            'JOIN "Product" p ON p.tenant_id = $1 AND p.id = v."productId" ' +
            'WHERE v.tenant_id = $1 AND p."availabilityMode" = $2 ' +
            'ORDER BY v.id ASC',
          [tenantId, 'MANAGED_STOCK'],
        );
        return {
          products: productRows.map((r) => ({
            id: r.id as string,
            name: r.name as string,
            managedStockQuantity: r.managedStockQuantity as number,
            basePrice: toPrismaDecimal(r.basePrice),
            salePrice: toNullablePrismaDecimal(r.salePrice),
          })),
          variants: variantRows.map((r) => ({
            id: r.id as string,
            productId: r.productId as string,
            managedStockQuantity: r.managedStockQuantity as number,
            price: toNullablePrismaDecimal(r.price),
            sku: r.sku as string,
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * getConsumptionHistory: FULFILLMENT/ORDER_ITEM consumptions
   * + costingLot select + restorations select. The costingLot
   * relation filter applies only when productId is truthy —
   * exactly the Prisma where-builder (variantId undefined = no
   * variant filter, null = IS NULL).
   */
  async consumptionHistory(
    tenantId: string,
    params: {
      productId: string;
      variantId?: string | null;
      warehouseId?: string;
    },
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const binds: unknown[] = [tenantId, 'FULFILLMENT', 'ORDER_ITEM'];
        let where =
          'c.tenant_id = $1 AND c.type = $2 AND c."referenceType" = $3';
        if (params.productId) {
          binds.push(params.productId);
          where += ` AND cl."productId" = $${binds.length}`;
          if (params.variantId !== undefined) {
            if (params.variantId === null) {
              where += ' AND cl."variantId" IS NULL';
            } else {
              binds.push(params.variantId);
              where += ` AND cl."variantId" = $${binds.length}`;
            }
          }
          if (params.warehouseId) {
            binds.push(params.warehouseId);
            where += ` AND cl."warehouseId" = $${binds.length}`;
          }
        }
        const rows = await tx.query(
          'SELECT c.tenant_id AS "tenantId", c.id, c."costingLotId", ' +
            'c.type::text AS type, c.quantity, ' +
            'c."unitCost"::text AS "unitCost", c."referenceType", ' +
            'c."referenceId", c."cycleId", ' +
            `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            'c."sourceLotId", ' +
            'cl."productId" AS "lot__productId", ' +
            'cl."variantId" AS "lot__variantId", ' +
            'cl."warehouseId" AS "lot__warehouseId", ' +
            'cl."lotNumber" AS "lot__lotNumber" ' +
            'FROM "CostingLotConsumption" c ' +
            'LEFT JOIN "CostingLot" cl ' +
            'ON cl.tenant_id = $1 AND cl.id = c."costingLotId" ' +
            `WHERE ${where} ORDER BY c."createdAt" DESC, c.id DESC`,
          binds,
        );
        const consumptionIds = rows.map((r) => r.id as string);
        const restorationsByConsumption = new Map<string, unknown[]>();
        if (consumptionIds.length > 0) {
          const restRows = await tx.query(
            'SELECT r."consumptionId", r.quantity, r."returnReferenceId" ' +
              'FROM "CostingLotRestoration" r ' +
              'WHERE r.tenant_id = $1 ' +
              'AND r."consumptionId" = ANY($2::text[]) ' +
              'ORDER BY r."consumptionId" ASC, r."createdAt" ASC, r.id ASC',
            [tenantId, consumptionIds],
          );
          for (const r of restRows) {
            const entry = {
              quantity: r.quantity as number,
              returnReferenceId: r.returnReferenceId as string,
            };
            const list =
              restorationsByConsumption.get(r.consumptionId as string) ?? [];
            list.push(entry);
            restorationsByConsumption.set(r.consumptionId as string, list);
          }
        }
        return rows.map((row) => ({
          tenantId: row.tenantId as string,
          id: row.id as string,
          costingLotId: row.costingLotId as string,
          type: row.type as string,
          quantity: row.quantity as number,
          unitCost: toPrismaDecimal(row.unitCost),
          referenceType: row.referenceType as string,
          referenceId: row.referenceId as string,
          cycleId: row.cycleId as string | null,
          createdAt: toDate(row.createdAt),
          sourceLotId: row.sourceLotId as string | null,
          costingLot:
            row.lot__productId === null || row.lot__productId === undefined
              ? null
              : {
                  productId: row.lot__productId as string,
                  variantId: row.lot__variantId as string | null,
                  warehouseId: row.lot__warehouseId as string,
                  lotNumber: row.lot__lotNumber as string,
                },
          restorations: restorationsByConsumption.get(row.id as string) ?? [],
        }));
      },
      READ_OPTIONS,
    );
  }

  /** getValuation lots select (remainingQty > 0), Decimals exact. */
  async costingValuationLots(tenantId: string, warehouseId?: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let where = 'cl.tenant_id = $1 AND cl."remainingQty" > 0';
        if (warehouseId) {
          params.push(warehouseId);
          where += ` AND cl."warehouseId" = $${params.length}`;
        }
        const rows = await tx.query(
          'SELECT cl."productId", cl."variantId", cl."warehouseId", ' +
            'cl."unitCost"::text AS "unitCost", cl."remainingQty", ' +
            'cl."totalCost"::text AS "totalCost" FROM "CostingLot" cl ' +
            `WHERE ${where} ORDER BY cl.id ASC`,
          params,
        );
        return rows.map((r) => ({
          productId: r.productId as string,
          variantId: r.variantId as string | null,
          warehouseId: r.warehouseId as string,
          unitCost: toPrismaDecimal(r.unitCost),
          remainingQty: r.remainingQty as number,
          totalCost: toPrismaDecimal(r.totalCost),
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * verifyStockIntegrity data bundle (5 sites) in one read-only
   * tx: current state selects + last-ledger rows (desc order
   * exact; first row per unit wins in the service).
   */
  async verifyStockData(tenantId: string, productIds: string[]) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const productRows = await tx.query(
          'SELECT p.id, p.stock AS "managedStockQuantity", ' +
            'p."reservedStock" FROM "Product" p ' +
            'WHERE p.tenant_id = $1 AND p.id = ANY($2::text[]) ' +
            'ORDER BY p.id ASC',
          [tenantId, productIds],
        );
        const variantRows = await tx.query(
          'SELECT v.id, v."productId", ' +
            'v.stock AS "managedStockQuantity", v."reservedStock" ' +
            'FROM "ProductVariant" v ' +
            'WHERE v.tenant_id = $1 AND v."productId" = ANY($2::text[]) ' +
            'ORDER BY v.id ASC',
          [tenantId, productIds],
        );
        const physicalRows = await tx.query(
          'SELECT pi."productId", pi."variantId", pi."warehouseId", ' +
            'pi."binLocationId", pi.quantity, pi."reservedQuantity" ' +
            'FROM "PhysicalInventory" pi ' +
            'WHERE pi.tenant_id = $1 AND pi."productId" = ANY($2::text[]) ' +
            'ORDER BY pi.id ASC',
          [tenantId, productIds],
        );
        const managedLedgerRows = await tx.query(
          'SELECT ml."productId", ml."variantId", ml."stockAfter", ' +
            'ml."reservedAfter" FROM "ManagedStockLedger" ml ' +
            'WHERE ml.tenant_id = $1 AND ml."productId" = ANY($2::text[]) ' +
            'ORDER BY ml."performedAt" DESC, ml.id DESC',
          [tenantId, productIds],
        );
        const physicalLedgerRows = await tx.query(
          'SELECT pl."productId", pl."variantId", pl."warehouseId", ' +
            'pl."stockAfter", pl."reservedAfter" ' +
            'FROM "PhysicalInventoryLedger" pl ' +
            'WHERE pl.tenant_id = $1 AND pl."productId" = ANY($2::text[]) ' +
            'ORDER BY pl."createdAt" DESC, pl.id DESC',
          [tenantId, productIds],
        );
        const stockRow = (r: Row) => ({
          id: r.id as string,
          managedStockQuantity: r.managedStockQuantity as number,
          reservedStock: r.reservedStock as number,
        });
        return {
          products: productRows.map(stockRow),
          variants: variantRows.map((r) => ({
            ...stockRow(r),
            productId: r.productId as string,
          })),
          physicalRows: physicalRows.map((r) => ({
            productId: r.productId as string,
            variantId: r.variantId as string | null,
            warehouseId: r.warehouseId as string,
            binLocationId: r.binLocationId as string | null,
            quantity: r.quantity as number,
            reservedQuantity: r.reservedQuantity as number,
          })),
          managedLedgerRows: managedLedgerRows.map((r) => ({
            productId: r.productId as string | null,
            variantId: r.variantId as string | null,
            stockAfter: r.stockAfter as number | null,
            reservedAfter: r.reservedAfter as number | null,
          })),
          physicalLedgerRows: physicalLedgerRows.map((r) => ({
            productId: r.productId as string,
            variantId: r.variantId as string | null,
            warehouseId: r.warehouseId as string,
            stockAfter: r.stockAfter as number | null,
            reservedAfter: r.reservedAfter as number | null,
          })),
        };
      },
      READ_OPTIONS,
    );
  }
  /**
   * Packet34-A 'stock.reconcile-scan' (flag OFF; registry + env
   * companions coordinator-owned): reconciliation finder /
   * status / affected-keys / heal-delta reads in read-only
   * snapshots. Heal writes stay on their owning closures
   * (cancel-return-stock / Prisma deduct leg); these reads run
   * outside heal txs today, so no atomicity splits. Shapes
   * mirror the Prisma selects exactly; ordering pinned
   * (orders createdAt,id; delta performedAt/createdAt desc,id
   * desc) inside previously unspecified order. tenant_id = $1
   * explicit on every table/join.
   */
  async reconcileScan(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const orders = await tx.query(
          `SELECT o.id, o."displayId", st.name AS "statusName", ` +
            `COALESCE(jsonb_agg(jsonb_build_object(` +
            `'managedStockReserved', i."managedStockReserved", ` +
            `'managedStockDeducted', i."managedStockDeducted", ` +
            `'comboComponents', COALESCE((SELECT jsonb_agg(` +
            `jsonb_build_object('managedStockReserved', ` +
            `c."managedStockReserved", 'managedStockDeducted', ` +
            `c."managedStockDeducted") ORDER BY c.id) ` +
            `FROM "OrderItemComboComponent" c ` +
            `WHERE c.tenant_id = $1 AND c."orderItemId" = i.id), ` +
            `'[]'::jsonb)) ORDER BY i.id) ` +
            `FILTER (WHERE i.id IS NOT NULL), '[]'::jsonb) AS items ` +
            `FROM "Order" o ` +
            `JOIN "OrderStatus" st ON st.id = o."statusId" ` +
            `AND st.tenant_id = $1 ` +
            `LEFT JOIN "OrderItem" i ON i."orderId" = o.id ` +
            `AND i.tenant_id = $1 ` +
            `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
            `AND st.name IN ('Delivered','Partial','Cancelled','Returned') ` +
            `GROUP BY o.id, o."displayId", st.name, o."createdAt" ` +
            `ORDER BY o."createdAt" ASC, o.id ASC`,
          [tenantId],
        );
        const activePhysical = await tx.query(
          `SELECT "orderId" FROM "PhysicalReservation" ` +
            `WHERE tenant_id = $1 AND status = 'ACTIVE'`,
          [tenantId],
        );
        const activeCombo = await tx.query(
          `SELECT "orderId" FROM "ComboComponentPhysicalReservation" ` +
            `WHERE tenant_id = $1 AND status = 'ACTIVE'`,
          [tenantId],
        );
        type Unit = {
          managedStockReserved: boolean;
          managedStockDeducted: boolean;
        };
        return {
          orders: orders.map((o) => ({
            id: o.id as string,
            displayId: o.displayId as string,
            status: { name: o.statusName as string },
            items: o.items as Array<Unit & { comboComponents: Unit[] }>,
          })),
          activePhysical: activePhysical.map((r) => ({
            orderId: r.orderId as string,
          })),
          activeCombo: activeCombo.map((r) => ({
            orderId: r.orderId as string,
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  async orderStatusName(
    tenantId: string,
    orderId: string,
  ): Promise<string | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT st.name AS name FROM "Order" o ` +
            `LEFT JOIN "OrderStatus" st ON st.id = o."statusId" ` +
            `AND st.tenant_id = $1 ` +
            `WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
          [tenantId, orderId],
        );
        return (rows[0]?.name as string | null) ?? null;
      },
      READ_OPTIONS,
    );
  }

  async batchAffectedKeys(tenantId: string, orderIds: string[]) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT i."productId" AS "productId", ` +
            `i."variantId" AS "variantId", ` +
            `COALESCE(jsonb_agg(jsonb_build_object(` +
            `'productId', c."productId", 'variantId', c."variantId") ` +
            `ORDER BY c.id) FILTER (WHERE c.id IS NOT NULL), ` +
            `'[]'::jsonb) AS "comboComponents" ` +
            `FROM "OrderItem" i LEFT JOIN "OrderItemComboComponent" c ` +
            `ON c."orderItemId" = i.id AND c.tenant_id = $1 ` +
            `WHERE i.tenant_id = $1 AND i."orderId" = ANY($2::text[]) ` +
            `GROUP BY i.id, i."productId", i."variantId" ORDER BY i.id ASC`,
          [tenantId, orderIds],
        );
        return rows.map((r) => ({
          productId: r.productId as string | null,
          variantId: r.variantId as string | null,
          comboComponents: r.comboComponents as Array<{
            productId: string;
            variantId: string | null;
          }>,
        }));
      },
      READ_OPTIONS,
    );
  }

  async healDeltaRows(tenantId: string, windowStart: Date) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const managed = await tx.query(
          `SELECT "productId", "variantId", type::text AS type, ` +
            `direction::text AS direction, quantity ` +
            `FROM "ManagedStockLedger" WHERE tenant_id = $1 ` +
            `AND "performedById" = 'reconcile' ` +
            `AND "performedAt" >= ($2::timestamptz AT TIME ZONE 'UTC') ` +
            `ORDER BY "performedAt" DESC, id DESC`,
          [tenantId, windowStart.toISOString()],
        );
        const physical = await tx.query(
          `SELECT "productId", "variantId", "warehouseId", type, ` +
            `direction::text AS direction, quantity ` +
            `FROM "PhysicalInventoryLedger" WHERE tenant_id = $1 ` +
            `AND "performedBy" = 'reconcile' ` +
            `AND "createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC') ` +
            `ORDER BY "createdAt" DESC, id DESC`,
          [tenantId, windowStart.toISOString()],
        );
        const mapDelta = (rows: Row[]) =>
          rows.map((r) => ({
            productId: r.productId as string | null,
            variantId: r.variantId as string | null,
            warehouseId: (r.warehouseId as string | undefined) ?? '',
            type: r.type as string,
            direction: r.direction as string,
            quantity: r.quantity as number,
          }));
        return { managed: mapDelta(managed), physical: mapDelta(physical) };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Packet34-A 'stock.gate' (flag OFF): standalone
   * inventory_enabled gate read (StockRouterService no-tx form
   * + InventoryEnabledGuard). Caller-tx form stays Prisma (owning
   * closure). Exact key only; context-less stays Prisma.
   */
  async inventoryEnabled(tenantId: string): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT value FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = 'inventory_enabled' LIMIT 1`,
          [tenantId],
        );
        return rows[0]?.value === 'true';
      },
      READ_OPTIONS,
    );
  }

  /**
   * Packet34-A 'stock.costing-restorable' (flag OFF): no-tx
   * getRestorableQuantity read. Caller-tx form stays Prisma
   * (owning closure). Quantity arithmetic in SQL, exact ints.
   */
  async restorableQuantity(
    tenantId: string,
    consumptionId: string,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT c.quantity - COALESCE((SELECT SUM(r.quantity) ` +
            `FROM "CostingLotRestoration" r WHERE r.tenant_id = $1 ` +
            `AND r."consumptionId" = c.id), 0) AS restorable ` +
            `FROM "CostingLotConsumption" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, consumptionId],
        );
        return rows[0] ? Number(rows[0].restorable) : 0;
      },
      READ_OPTIONS,
    );
  }
}

// Packet34-A proposed keys (flag OFF until coordinator registers
// them + env companions; ClosureKey casts go away then).
// Context-less callers stay Prisma (packet32-E pattern).
function selectStockPacket34(
  key: string,
  flags: ClosureFlagsService | undefined,
  repository: StockDrizzleRepository | undefined,
): { repository: StockDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(key as ClosureKey, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into StockModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export const selectStockReconcileScan = (
  flags: ClosureFlagsService | undefined,
  repository: StockDrizzleRepository | undefined,
) => selectStockPacket34('stock.reconcile-scan', flags, repository);

export const selectStockGate = (
  flags: ClosureFlagsService | undefined,
  repository: StockDrizzleRepository | undefined,
) => selectStockPacket34('stock.gate', flags, repository);

export const selectStockCostingRestorable = (
  flags: ClosureFlagsService | undefined,
  repository: StockDrizzleRepository | undefined,
) => selectStockPacket34('stock.costing-restorable', flags, repository);
