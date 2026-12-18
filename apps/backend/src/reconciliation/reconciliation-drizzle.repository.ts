import { ConflictException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for reconciliation (packet16-F, dual-path
 * flag-off, hr-schedule pattern). Pure reads only — the 43
 * Prisma sites inside ReconciliationFinderService.buildReport()
 * when it serves the report endpoint:
 * received returns (1), restored-evidence maps (4), orders with
 * items (1), products (1), physical reservations (2), physical
 * deductions (1), R3 orders + combo components (2), R4 returned
 * dispatches / covering returns / orphan orders (3), R6 IC
 * products + managed ledger (2), R7 mirror candidates / costing
 * lots / physical ledger keys / candidate products (4), R8
 * legacy orders / covering returns / partial dispatches (3),
 * R5 counts (5), Q3 negative inputs (3), Q4 divergence inputs
 * (2), Q6 active reservations + terminal orders (3), Q7
 * estimated lines + consumptions (2), Q8 distinct units (2) +
 * failing product/variant names (2).
 *
 * Packet20g writes ('reconciliation.writes', flag-off): SAFE
 * run-lifecycle finish legs only — ReconciliationRun COMPLETED
 * and FAILED status/counts/result/finishedAt updates in apply().
 * Packet23-D ('reconciliation.run-claim', flag-off): the
 * advisory-lock stale-sweep + RUNNING check + run create tx
 * (exactly-once concurrency gate, no stock/money leg inside).
 * PINNED to Prisma: every per-row apply/fix-all/q8-settle stock
 * write (R1/R2/R6/R8/Q8 incl. costing-lot money values riding
 * the stock legs), counter upserts inside those rows.
 * EXCLUSIONS — stay on Prisma pinned: the rest of the apply/
 * fix-all/q8-settle write side. buildReport() is ALSO the decision
 * pre-read (and post-run idempotency read) of apply() and
 * fixAll(), so those callers pass { prismaPinned: true } and
 * never reach this repository — a write closure must never
 * split across pools. The finder's client-parameterised helpers
 * (managedRestoredByReturn etc., managedModeResidue) stay
 * Prisma for the apply service's in-transaction re-checks; only
 * buildReport's own calls are dual-pathed here. Two shared
 * stock-module reads inside the report also stay as they are
 * even flag-on: StockRouterService.isInventoryManagementEnabled
 * and StockReconciliationService.scanDriftedOrders /
 * verifyStockIntegrity (Q5/Q8 checks) — read-only, no write
 * split, converted by their owning module's packet.
 *
 * Shape pinned, no widening: exactly the Prisma selects,
 * including Json columns (Return.items, Order.timeline) passed
 * through as node-pg parses jsonb. Enum columns are read
 * ::text. Product/ProductVariant managedStockQuantity is the
 * physical "stock" column. TIMESTAMP(3) via AT TIME ZONE 'UTC'
 * (ledger performedAt). Parent-first + IN lists for nested
 * items/variants; every join carries its own tenant predicate
 * so cross-tenant relation rows narrow exactly as under RLS.
 * Prisma had no orderBy on these scans; id tiebreakers only
 * stabilise previously unspecified order (Q7/Q8 take-500/1000
 * windows become deterministic instead of arbitrary).
 *
 * Each method is one read-only withTenant tx per Promise.all
 * cluster in buildReport, mirroring Prisma's separate queries
 * (no snapshot is held across the report's computation or its
 * shared-service checks). Parameterized pure SQL on tx.query
 * (SQL-first, DEC-1): $1 is the tenant id in every query/join.
 * Failure contract: errors surface; no silent Prisma fallback.
 * Selection lives in ReconciliationFinderService via
 * selectReconciliationReads ('reconciliation.reads'); this
 * repository is flag-agnostic.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

// Coordinator registers 'reconciliation.reads' in the shared
// registry/env (packet16 integration); the cast keeps this
// worker slice compiling until then. Unknown keys fail-to-Prisma
// in production and throw in dev/test, so registration must land
// in the same packet before merge / flag-on.
const CLOSURE_KEY = 'reconciliation.reads' as ClosureKey;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

// Coordinator registers 'reconciliation.writes' + env companions
// in the packet20 integration (not touched here; cast goes away).
const RECONCILIATION_WRITES_KEY = 'reconciliation.writes' as ClosureKey;

export function selectReconciliationWrites(
  flags: ClosureFlagsService | undefined,
  repository: ReconciliationDrizzleRepository | undefined,
): { repository: ReconciliationDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(RECONCILIATION_WRITES_KEY, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "reconciliation.writes" is enabled but DatabaseService ' +
        'is not wired into InventoryModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

// Coordinator registers 'reconciliation.run-claim' + env
// companions in the packet23 integration (not touched here).
// Granular key: never extend coarse 'reconciliation.writes'.
const RECONCILIATION_RUN_CLAIM_KEY =
  'reconciliation.run-claim' as ClosureKey;

export function selectReconciliationRunClaim(
  flags: ClosureFlagsService | undefined,
  repository: ReconciliationDrizzleRepository | undefined,
): { repository: ReconciliationDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(RECONCILIATION_RUN_CLAIM_KEY, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "reconciliation.run-claim" is enabled but ' +
        'DatabaseService is not wired into InventoryModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export interface ClaimRunInput {
  performedBy: string;
  backupId: string | null;
  staleBefore: Date;
}

function codedErrorRec(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowMappedRec(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505')
    throw codedErrorRec('P2002', 'Unique constraint failed (ReconciliationRun)', err);
  if (code === '23503')
    throw codedErrorRec('P2003', 'Foreign key constraint failed (ReconciliationRun)', err);
  throw err;
}

export interface FinishRunInput {
  status: 'COMPLETED' | 'FAILED';
  appliedCount: number;
  skippedCount: number;
  result: unknown;
}

export function selectReconciliationReads(
  flags: ClosureFlagsService | undefined,
  repository: ReconciliationDrizzleRepository | undefined,
): { repository: ReconciliationDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(CLOSURE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "reconciliation.reads" is enabled but DatabaseService ' +
        'is not wired into InventoryModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value as string);
}

export class ReconciliationDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  /** Received returns (R1/R2/R4 input). */
  async receivedReturns(tenantId: string, statuses: readonly string[]) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id, "displayId", "orderId", type::text AS type, ` +
          `status::text AS status, items, "stockReconciled" ` +
          `FROM "Return" WHERE tenant_id = $1 ` +
          `AND status::text = ANY($2::text[]) ORDER BY id ASC`,
        [tenantId, [...statuses]],
      );
      return rows.map((r) => ({
        id: r.id as string,
        displayId: r.displayId as string,
        orderId: r.orderId as string,
        type: r.type as string,
        status: r.status as string,
        items: r.items,
        stockReconciled: r.stockReconciled as boolean,
      }));
    });
  }

  /**
   * Restored-evidence sums (4 Prisma sites, one tx): managed /
   * physical adds keyed by return and by blanket order key.
   * Returns the same keyed Maps the finder's Prisma helpers
   * build. Empty id lists short-circuit exactly like Prisma.
   */
  async restoredMaps(
    tenantId: string,
    returnIds: string[],
    orderIds: string[],
  ) {
    return this.read(tenantId, async (tx) => {
      const sumMap = (rows: Row[], keyField: string): Map<string, number> => {
        const map = new Map<string, number>();
        for (const r of rows) {
          const key = `${r[keyField]}|${r.productId}|${r.variantId ?? ''}`;
          map.set(key, (map.get(key) ?? 0) + ((r.quantity as number) ?? 0));
        }
        return map;
      };
      const managedByReturn = returnIds.length
        ? await tx.query(
            `SELECT "referenceId", "productId", "variantId", quantity ` +
              `FROM "ManagedStockLedger" WHERE tenant_id = $1 ` +
              `AND type::text = 'RETURN' ` +
              `AND "referenceType"::text = 'RETURN' ` +
              `AND "referenceId" = ANY($2::text[]) ` +
              `AND direction::text = 'IN'`,
            [tenantId, returnIds.map((id) => `return-${id}`)],
          )
        : [];
      const physicalByReturn = returnIds.length
        ? await tx.query(
            `SELECT reason, "productId", "variantId", quantity ` +
              `FROM "PhysicalInventoryLedger" WHERE tenant_id = $1 ` +
              `AND type = 'RESTORATION' ` +
              `AND reason = ANY($2::text[]) ` +
              `AND direction::text = 'IN'`,
            [tenantId, returnIds.map((id) => `return-${id}`)],
          )
        : [];
      const managedByOrder = orderIds.length
        ? await tx.query(
            `SELECT "referenceId", "productId", "variantId", quantity ` +
              `FROM "ManagedStockLedger" WHERE tenant_id = $1 ` +
              `AND type::text = 'RETURN' ` +
              `AND "referenceId" = ANY($2::text[]) ` +
              `AND direction::text = 'IN'`,
            [tenantId, orderIds.map((id) => `return-${id}`)],
          )
        : [];
      const physicalByOrder = orderIds.length
        ? await tx.query(
            `SELECT reason, "productId", "variantId", quantity ` +
              `FROM "PhysicalInventoryLedger" WHERE tenant_id = $1 ` +
              `AND type = 'RESTORATION' ` +
              `AND reason = ANY($2::text[]) ` +
              `AND direction::text = 'IN'`,
            [tenantId, orderIds.map((id) => `return-${id}`)],
          )
        : [];
      return {
        managedRestored: sumMap(managedByReturn, 'referenceId'),
        physicalRestored: sumMap(physicalByReturn, 'reason'),
        managedBlanket: sumMap(managedByOrder, 'referenceId'),
        physicalBlanket: sumMap(physicalByOrder, 'reason'),
      };
    });
  }

  /** Orders for the received returns, with their items. */
  async ordersWithItems(tenantId: string, orderIds: string[]) {
    return this.read(tenantId, async (tx) => {
      const orderRows = await tx.query(
        `SELECT id, "displayId" FROM "Order" ` +
          `WHERE tenant_id = $1 AND id = ANY($2::text[]) ORDER BY id ASC`,
        [tenantId, orderIds],
      );
      const itemRows = orderRows.length
        ? await tx.query(
            `SELECT "orderId", "productId", "variantId", quantity ` +
              `FROM "OrderItem" WHERE tenant_id = $1 ` +
              `AND "orderId" = ANY($2::text[]) ORDER BY id ASC`,
            [tenantId, orderRows.map((o) => o.id as string)],
          )
        : [];
      const itemsByOrder = new Map<string, any[]>();
      for (const r of itemRows) {
        const list = itemsByOrder.get(r.orderId as string) ?? [];
        list.push({
          productId: r.productId as string | null,
          variantId: r.variantId as string | null,
          quantity: r.quantity as number,
        });
        itemsByOrder.set(r.orderId as string, list);
      }
      return orderRows.map((o) => ({
        id: o.id as string,
        displayId: o.displayId as string,
        items: itemsByOrder.get(o.id as string) ?? [],
      }));
    });
  }

  /** Products named by return items (mode/manageStock evidence). */
  async productsByIds(tenantId: string, productIds: string[]) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id, name, "availabilityMode"::text AS "availabilityMode", ` +
          `"manageStock" FROM "Product" ` +
          `WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [tenantId, productIds],
      );
      return rows.map((r) => ({
        id: r.id as string,
        name: r.name as string,
        availabilityMode: r.availabilityMode as string,
        manageStock: r.manageStock as boolean,
      }));
    });
  }

  /** Physical reservation evidence (2 Prisma sites, one tx). */
  async physicalReservations(tenantId: string, orderIds: string[]) {
    return this.read(tenantId, async (tx) => {
      const select = `SELECT "orderId", "productId", "variantId" FROM `;
      const where = `WHERE tenant_id = $1 AND "orderId" = ANY($2::text[])`;
      const resv = await tx.query(`${select}"PhysicalReservation" ${where}`, [
        tenantId,
        orderIds,
      ]);
      const comboResv = await tx.query(
        `${select}"ComboComponentPhysicalReservation" ${where}`,
        [tenantId, orderIds],
      );
      const map = (rows: Row[]) =>
        rows.map((r) => ({
          orderId: r.orderId as string,
          productId: r.productId as string,
          variantId: r.variantId as string | null,
        }));
      return { resv: map(resv), comboResv: map(comboResv) };
    });
  }

  /** Physical DEDUCTION ledger rows for the return products. */
  async physicalDeductions(tenantId: string, productIds: string[]) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "productId", "variantId", reason ` +
          `FROM "PhysicalInventoryLedger" WHERE tenant_id = $1 ` +
          `AND type = 'DEDUCTION' AND direction::text = 'OUT' ` +
          `AND "productId" = ANY($2::text[])`,
        [tenantId, productIds],
      );
      return rows.map((r) => ({
        productId: r.productId as string,
        variantId: r.variantId as string | null,
        reason: r.reason as string | null,
      }));
    });
  }

  /** R3: Cancelled/Returned orders with lingering managed flags. */
  async r3Orders(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const orderRows = await tx.query(
        `SELECT o.id, o."displayId", s.name AS "status__name" ` +
          `FROM "Order" o ` +
          `JOIN "OrderStatus" s ON s.id = o."statusId" ` +
          `AND s.tenant_id = $1 ` +
          `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
          `AND s.name = ANY($2::text[]) ORDER BY o.id ASC`,
        [tenantId, ['Cancelled', 'Returned']],
      );
      const itemRows = orderRows.length
        ? await tx.query(
            `SELECT "orderId", "productId", "variantId", quantity ` +
              `FROM "OrderItem" WHERE tenant_id = $1 ` +
              `AND "orderId" = ANY($2::text[]) ` +
              `AND ("managedStockReserved" OR "managedStockDeducted") ` +
              `ORDER BY id ASC`,
            [tenantId, orderRows.map((o) => o.id as string)],
          )
        : [];
      const itemsByOrder = new Map<string, any[]>();
      for (const r of itemRows) {
        const list = itemsByOrder.get(r.orderId as string) ?? [];
        list.push({
          productId: r.productId as string | null,
          variantId: r.variantId as string | null,
          quantity: r.quantity as number,
        });
        itemsByOrder.set(r.orderId as string, list);
      }
      return orderRows.map((o) => ({
        id: o.id as string,
        displayId: o.displayId as string,
        status: { name: o.status__name as string },
        items: itemsByOrder.get(o.id as string) ?? [],
      }));
    });
  }

  /** R3: combo components with lingering managed flags. */
  async r3Components(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT c."productId", c."variantId", c."totalQuantity", ` +
          `i."orderId" AS "orderItem__orderId", ` +
          `o."displayId" AS "order__displayId", ` +
          `s.name AS "status__name" ` +
          `FROM "OrderItemComboComponent" c ` +
          `JOIN "OrderItem" i ON i.id = c."orderItemId" ` +
          `AND i.tenant_id = $1 ` +
          `JOIN "Order" o ON o.id = i."orderId" AND o.tenant_id = $1 ` +
          `JOIN "OrderStatus" s ON s.id = o."statusId" ` +
          `AND s.tenant_id = $1 ` +
          `WHERE c.tenant_id = $1 ` +
          `AND (c."managedStockReserved" OR c."managedStockDeducted") ` +
          `AND o."trashedAt" IS NULL ` +
          `AND s.name = ANY($2::text[]) ORDER BY c.id ASC`,
        [tenantId, ['Cancelled', 'Returned']],
      );
      return rows.map((r) => ({
        productId: r.productId as string,
        variantId: r.variantId as string | null,
        totalQuantity: r.totalQuantity as number,
        orderItem: {
          orderId: r.orderItem__orderId as string,
          order: {
            displayId: r.order__displayId as string,
            status: { name: r.status__name as string },
          },
        },
      }));
    });
  }

  /** R4: orderIds of courier-RETURNED dispatches. */
  async returnedDispatchOrderIds(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "orderId" FROM "Dispatch" ` +
          `WHERE tenant_id = $1 AND status::text = 'RETURNED'`,
        [tenantId],
      );
      return rows.map((r) => ({ orderId: r.orderId as string | null }));
    });
  }

  /** R4/R8: orderIds that already have a Return record. */
  async returnOrderIds(tenantId: string, orderIds: string[]) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "orderId" FROM "Return" ` +
          `WHERE tenant_id = $1 AND "orderId" = ANY($2::text[])`,
        [tenantId, orderIds],
      );
      return rows.map((r) => ({ orderId: r.orderId as string }));
    });
  }

  /** R4: orphan orders (returned dispatch, no Return record). */
  async orphanOrders(tenantId: string, orderIds: string[]) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id, "displayId" FROM "Order" ` +
          `WHERE tenant_id = $1 AND id = ANY($2::text[]) ORDER BY id ASC`,
        [tenantId, orderIds],
      );
      return rows.map((r) => ({
        id: r.id as string,
        displayId: r.displayId as string,
      }));
    });
  }

  /** R6: INVENTORY_CONTROLLED products with variant quantities. */
  async icProducts(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const productRows = await tx.query(
        `SELECT id, name, type, stock AS "managedStockQuantity" ` +
          `FROM "Product" WHERE tenant_id = $1 ` +
          `AND "availabilityMode"::text = 'INVENTORY_CONTROLLED' ` +
          `ORDER BY id ASC`,
        [tenantId],
      );
      const variantRows = productRows.length
        ? await tx.query(
            `SELECT id, "productId", stock AS "managedStockQuantity" ` +
              `FROM "ProductVariant" WHERE tenant_id = $1 ` +
              `AND "productId" = ANY($2::text[]) ORDER BY id ASC`,
            [tenantId, productRows.map((p) => p.id as string)],
          )
        : [];
      const variantsByProduct = new Map<string, any[]>();
      for (const r of variantRows) {
        const list = variantsByProduct.get(r.productId as string) ?? [];
        list.push({
          id: r.id as string,
          managedStockQuantity: r.managedStockQuantity as number,
        });
        variantsByProduct.set(r.productId as string, list);
      }
      return productRows.map((p) => ({
        id: p.id as string,
        name: p.name as string,
        type: p.type as string,
        managedStockQuantity: p.managedStockQuantity as number,
        variants: variantsByProduct.get(p.id as string) ?? [],
      }));
    });
  }

  /** R6: managed ledger entries for the IC products. */
  async icLedger(tenantId: string, productIds: string[]) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "productId", "variantId", note, ` +
          `("performedAt" AT TIME ZONE 'UTC') AS "performedAt" ` +
          `FROM "ManagedStockLedger" WHERE tenant_id = $1 ` +
          `AND "productId" = ANY($2::text[])`,
        [tenantId, productIds],
      );
      return rows.map((r) => ({
        productId: r.productId as string | null,
        variantId: r.variantId as string | null,
        note: r.note as string | null,
        performedAt: toDate(r.performedAt),
      }));
    });
  }

  /** R7: physical rows with quantity > 0 (mirror candidates). */
  async mirrorCandidates(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id, "productId", "variantId", "warehouseId", quantity ` +
          `FROM "PhysicalInventory" WHERE tenant_id = $1 ` +
          `AND quantity > 0 ORDER BY id ASC`,
        [tenantId],
      );
      return rows.map((r) => ({
        id: r.id as string,
        productId: r.productId as string,
        variantId: r.variantId as string | null,
        warehouseId: r.warehouseId as string,
        quantity: r.quantity as number,
      }));
    });
  }

  /** R7 origin keys (2 Prisma sites, one tx): lots + ledger. */
  async originKeys(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const select = `SELECT "productId", "variantId", "warehouseId" FROM `;
      const lots = await tx.query(
        `${select}"CostingLot" WHERE tenant_id = $1`,
        [tenantId],
      );
      const physLedgerKeys = await tx.query(
        `${select}"PhysicalInventoryLedger" WHERE tenant_id = $1`,
        [tenantId],
      );
      const map = (rows: Row[]) =>
        rows.map((r) => ({
          productId: r.productId as string,
          variantId: r.variantId as string | null,
          warehouseId: r.warehouseId as string,
        }));
      return { lots: map(lots), physLedgerKeys: map(physLedgerKeys) };
    });
  }

  /** R7 candidate product names. */
  async productNames(tenantId: string, productIds: string[]) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id, name FROM "Product" ` +
          `WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [tenantId, productIds],
      );
      return rows.map((r) => ({
        id: r.id as string,
        name: r.name as string,
      }));
    });
  }

  /** R8: legacy-return candidate orders with timeline + items. */
  async legacyOrders(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const orderRows = await tx.query(
        `SELECT o.id, o."displayId", o.timeline, ` +
          `s.name AS "status__name" FROM "Order" o ` +
          `JOIN "OrderStatus" s ON s.id = o."statusId" ` +
          `AND s.tenant_id = $1 ` +
          `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
          `AND s.name = ANY($2::text[]) ORDER BY o.id ASC`,
        [tenantId, ['Return Pending', 'Returned', 'Damaged']],
      );
      const itemRows = orderRows.length
        ? await tx.query(
            `SELECT "orderId", "productId", quantity FROM "OrderItem" ` +
              `WHERE tenant_id = $1 AND "orderId" = ANY($2::text[]) ` +
              `ORDER BY id ASC`,
            [tenantId, orderRows.map((o) => o.id as string)],
          )
        : [];
      const itemsByOrder = new Map<string, any[]>();
      for (const r of itemRows) {
        const list = itemsByOrder.get(r.orderId as string) ?? [];
        list.push({
          productId: r.productId as string | null,
          quantity: r.quantity as number,
        });
        itemsByOrder.set(r.orderId as string, list);
      }
      return orderRows.map((o) => ({
        id: o.id as string,
        displayId: o.displayId as string,
        timeline: o.timeline,
        status: { name: o.status__name as string },
        items: itemsByOrder.get(o.id as string) ?? [],
      }));
    });
  }

  /** R8 coverage (2 Prisma sites, one tx): returns + PARTIAL. */
  async legacyCoverage(tenantId: string, orderIds: string[]) {
    return this.read(tenantId, async (tx) => {
      const existingReturns = await tx.query(
        `SELECT "orderId" FROM "Return" ` +
          `WHERE tenant_id = $1 AND "orderId" = ANY($2::text[])`,
        [tenantId, orderIds],
      );
      const partialDispatches = await tx.query(
        `SELECT "orderId" FROM "Dispatch" ` +
          `WHERE tenant_id = $1 AND "orderId" = ANY($2::text[]) ` +
          `AND status::text = 'PARTIAL'`,
        [tenantId, orderIds],
      );
      const map = (rows: Row[]) =>
        rows.map((r) => ({ orderId: r.orderId as string }));
      return {
        existingReturns: map(existingReturns),
        partialDispatches: map(partialDispatches),
      };
    });
  }

  /** R5 out-of-scope counts (5 Prisma sites, one tx). */
  async r5Counts(tenantId: string, receivedStatuses: readonly string[]) {
    return this.read(tenantId, async (tx) => {
      const count = async (sql: string, params: unknown[]) => {
        const rows = await tx.query(sql, params);
        return Number(rows[0]?.total ?? 0);
      };
      const pendingReturns = await count(
        `SELECT count(*)::text AS total FROM "Return" ` +
          `WHERE tenant_id = $1 AND status::text = ANY($2::text[])`,
        [tenantId, ['REQUESTED', 'IN_TRANSIT', 'DELIVERED']],
      );
      const damagedOrders = await count(
        `SELECT count(*)::text AS total FROM "Order" o ` +
          `JOIN "OrderStatus" s ON s.id = o."statusId" ` +
          `AND s.tenant_id = $1 ` +
          `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
          `AND s.name = 'Damaged'`,
        [tenantId],
      );
      const partialWithoutRecord = await count(
        `SELECT count(*)::text AS total FROM "Return" ` +
          `WHERE tenant_id = $1 AND type::text = 'PARTIAL' ` +
          `AND status::text = ANY($2::text[]) ` +
          `AND items = '[]'::jsonb`,
        [tenantId, [...receivedStatuses]],
      );
      const alwaysModeProducts = await count(
        `SELECT count(*)::text AS total FROM "Product" ` +
          `WHERE tenant_id = $1 ` +
          `AND "availabilityMode"::text = ANY($2::text[])`,
        [tenantId, ['ALWAYS_IN_STOCK', 'ALWAYS_OUT_OF_STOCK']],
      );
      const icProducts = await count(
        `SELECT count(*)::text AS total FROM "Product" ` +
          `WHERE tenant_id = $1 ` +
          `AND "availabilityMode"::text = 'INVENTORY_CONTROLLED'`,
        [tenantId],
      );
      return {
        pendingReturns,
        damagedOrders,
        partialWithoutRecord,
        alwaysModeProducts,
        icProducts,
      };
    });
  }

  /** Q3 negative-available inputs (3 Prisma sites, one tx). */
  async q3Inputs(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const negProducts = await tx.query(
        `SELECT stock AS "managedStockQuantity", "reservedStock" ` +
          `FROM "Product" WHERE tenant_id = $1`,
        [tenantId],
      );
      const negVariants = await tx.query(
        `SELECT stock AS "managedStockQuantity", "reservedStock" ` +
          `FROM "ProductVariant" WHERE tenant_id = $1`,
        [tenantId],
      );
      const negPhysical = await tx.query(
        `SELECT quantity, "reservedQuantity" ` +
          `FROM "PhysicalInventory" WHERE tenant_id = $1`,
        [tenantId],
      );
      const managed = (rows: Row[]) =>
        rows.map((r) => ({
          managedStockQuantity: r.managedStockQuantity as number,
          reservedStock: r.reservedStock as number,
        }));
      return {
        negProducts: managed(negProducts),
        negVariants: managed(negVariants),
        negPhysical: negPhysical.map((r) => ({
          quantity: r.quantity as number,
          reservedQuantity: r.reservedQuantity as number,
        })),
      };
    });
  }

  /** Q4 divergence inputs (2 Prisma sites, one tx). */
  async q4Inputs(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const productRows = await tx.query(
        `SELECT id, name, stock AS "managedStockQuantity" ` +
          `FROM "Product" WHERE tenant_id = $1 ` +
          `AND "availabilityMode"::text = 'MANAGED_STOCK' ORDER BY id ASC`,
        [tenantId],
      );
      const variantRows = productRows.length
        ? await tx.query(
            `SELECT "productId", stock AS "managedStockQuantity" ` +
              `FROM "ProductVariant" WHERE tenant_id = $1 ` +
              `AND "productId" = ANY($2::text[])`,
            [tenantId, productRows.map((p) => p.id as string)],
          )
        : [];
      const phys = await tx.query(
        `SELECT "productId", quantity FROM "PhysicalInventory" ` +
          `WHERE tenant_id = $1`,
        [tenantId],
      );
      const variantsByProduct = new Map<string, any[]>();
      for (const r of variantRows) {
        const list = variantsByProduct.get(r.productId as string) ?? [];
        list.push({
          managedStockQuantity: r.managedStockQuantity as number,
        });
        variantsByProduct.set(r.productId as string, list);
      }
      return {
        managedProducts: productRows.map((p) => ({
          id: p.id as string,
          name: p.name as string,
          managedStockQuantity: p.managedStockQuantity as number,
          variants: variantsByProduct.get(p.id as string) ?? [],
        })),
        phys: phys.map((r) => ({
          productId: r.productId as string,
          quantity: r.quantity as number,
        })),
      };
    });
  }

  /** Q6 ACTIVE reservations (2 Prisma sites, one tx). */
  async q6ActiveReservations(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const select = `SELECT "orderId" FROM `;
      const where = `WHERE tenant_id = $1 AND status::text = 'ACTIVE'`;
      const activeRes = await tx.query(
        `${select}"PhysicalReservation" ${where}`,
        [tenantId],
      );
      const activeComboRes = await tx.query(
        `${select}"ComboComponentPhysicalReservation" ${where}`,
        [tenantId],
      );
      const map = (rows: Row[]) =>
        rows.map((r) => ({ orderId: r.orderId as string }));
      return { activeRes: map(activeRes), activeComboRes: map(activeComboRes) };
    });
  }

  /** Q6: of the given orders, those in a terminal status. */
  async q6TerminalOrders(
    tenantId: string,
    orderIds: string[],
    terminalStatuses: readonly string[],
  ) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT o.id FROM "Order" o ` +
          `JOIN "OrderStatus" s ON s.id = o."statusId" ` +
          `AND s.tenant_id = $1 ` +
          `WHERE o.tenant_id = $1 AND o.id = ANY($2::text[]) ` +
          `AND s.name = ANY($3::text[])`,
        [tenantId, orderIds, [...terminalStatuses]],
      );
      return rows.map((r) => ({ id: r.id as string }));
    });
  }

  /** Q7: estimated-cost lines on Delivered orders (take 500). */
  async q7EstimatedLines(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT i.id, o."displayId" AS "order__displayId" ` +
          `FROM "OrderItem" i ` +
          `JOIN "Order" o ON o.id = i."orderId" AND o.tenant_id = $1 ` +
          `JOIN "OrderStatus" s ON s.id = o."statusId" ` +
          `AND s.tenant_id = $1 ` +
          `WHERE i.tenant_id = $1 AND i."costType" = 'estimated' ` +
          `AND s.name = 'Delivered' ORDER BY i.id ASC LIMIT 500`,
        [tenantId],
      );
      return rows.map((r) => ({
        id: r.id as string,
        order: { displayId: r.order__displayId as string },
      }));
    });
  }

  /** Q7: FULFILLMENT consumptions for the estimated lines. */
  async q7Consumptions(tenantId: string, lineIds: string[]) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "referenceId" FROM "CostingLotConsumption" ` +
          `WHERE tenant_id = $1 AND type::text = 'FULFILLMENT' ` +
          `AND "referenceType" = 'ORDER_ITEM' ` +
          `AND "referenceId" = ANY($2::text[])`,
        [tenantId, lineIds],
      );
      return rows.map((r) => ({ referenceId: r.referenceId as string }));
    });
  }

  /** Q8 distinct ledger/physical units (2 sites, take 1000). */
  async q8Units(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const distinct = `SELECT DISTINCT "productId", "variantId" FROM `;
      const tail =
        `WHERE tenant_id = $1 ` +
        `ORDER BY "productId" ASC, "variantId" ASC NULLS FIRST ` +
        `LIMIT 1000`;
      const ledgerUnits = await tx.query(
        `${distinct}"ManagedStockLedger" ${tail}`,
        [tenantId],
      );
      const physUnits = await tx.query(
        `${distinct}"PhysicalInventory" ${tail}`,
        [tenantId],
      );
      const map = (rows: Row[]) =>
        rows.map((r) => ({
          productId: r.productId as string | null,
          variantId: r.variantId as string | null,
        }));
      return { ledgerUnits: map(ledgerUnits), physUnits: map(physUnits) };
    });
  }

  /** Q8 failing-unit names (2 Prisma sites, one tx). */
  async q8FailingNames(
    tenantId: string,
    productIds: string[],
    variantIds: string[],
  ) {
    return this.read(tenantId, async (tx) => {
      const failingProducts = productIds.length
        ? await tx.query(
            `SELECT id, name, sku FROM "Product" ` +
              `WHERE tenant_id = $1 AND id = ANY($2::text[])`,
            [tenantId, productIds],
          )
        : [];
      const failingVariants = variantIds.length
        ? await tx.query(
            `SELECT id, sku FROM "ProductVariant" ` +
              `WHERE tenant_id = $1 AND id = ANY($2::text[])`,
            [tenantId, variantIds],
          )
        : [];
      return {
        failingProducts: failingProducts.map((r) => ({
          id: r.id as string,
          name: r.name as string,
          sku: r.sku as string | null,
        })),
        failingVariants: failingVariants.map((r) => ({
          id: r.id as string,
          sku: r.sku as string,
        })),
      };
    });
  }

  // ── Writes (packet20g, 'reconciliation.writes', flag-off) ──

  /** Run finish leg (COMPLETED/FAILED); full scalar row. */
  async finishRun(tenantId: string, id: string, input: FinishRunInput) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `UPDATE "ReconciliationRun" AS rr SET status = $3, ` +
              `"appliedCount" = $4, "skippedCount" = $5, ` +
              `"finishedAt" = ${NOW_UTC}, result = $6::jsonb ` +
              `WHERE rr.tenant_id = $1 AND rr.id = $2 ` +
              `RETURNING rr.tenant_id AS "tenantId", rr.id, ` +
              `rr."performedBy", rr."backupId", rr."appliedCount", ` +
              `rr."skippedCount", rr.result, rr.status, ` +
              `(rr."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `(rr."finishedAt" AT TIME ZONE 'UTC') AS "finishedAt"`,
            [
              tenantId,
              id,
              input.status,
              input.appliedCount,
              input.skippedCount,
              JSON.stringify(input.result ?? null),
            ],
          );
          if (!rows.length)
            throw codedErrorRec(
              'P2025',
              'Record to update not found (ReconciliationRun)',
            );
          const r = rows[0];
          return {
            tenantId: r.tenantId as string,
            id: r.id as string,
            performedBy: r.performedBy as string,
            backupId: r.backupId as string | null,
            appliedCount: r.appliedCount as number,
            skippedCount: r.skippedCount as number,
            result: r.result,
            status: r.status as string,
            createdAt: toDate(r.createdAt) as Date,
            finishedAt: toDate(r.finishedAt),
          };
        } catch (err) {
          rethrowMappedRec(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Run-claim exactly-once gate ('reconciliation.run-claim'):
   * advisory xact lock (7272,6301) + stale RUNNING sweep +
   * RUNNING check + RUNNING create, one withTenant tx. Full
   * scalar row, Prisma create shape.
   */
  async claimRun(tenantId: string, input: ClaimRunInput) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          await tx.query(
            `SELECT pg_advisory_xact_lock($1, $2)`,
            [7272, 6301],
          );
          await tx.query(
            `UPDATE "ReconciliationRun" AS rr ` +
              `SET status = 'FAILED', "finishedAt" = ${NOW_UTC} ` +
              `WHERE rr.tenant_id = $1 AND rr.status = 'RUNNING' ` +
              `AND rr."createdAt" < ($2::timestamptz AT TIME ZONE 'UTC') ` +
              `RETURNING rr.id`,
            [tenantId, input.staleBefore.toISOString()],
          );
          const running = await tx.query(
            `SELECT id FROM "ReconciliationRun" ` +
              `WHERE tenant_id = $1 AND status = 'RUNNING' ` +
              `ORDER BY id ASC LIMIT 1`,
            [tenantId],
          );
          if (running.length) {
            throw new ConflictException(
              'Another reconciliation Apply is already RUNNING — wait for it to finish.',
            );
          }
          const rows = await tx.query(
            `INSERT INTO "ReconciliationRun" AS rr (tenant_id, id, ` +
              `"performedBy", "backupId", status, "createdAt") VALUES ` +
              `($1, gen_random_uuid()::text, $2, $3, 'RUNNING', ${NOW_UTC}) ` +
              `RETURNING rr.tenant_id AS "tenantId", rr.id, ` +
              `rr."performedBy", rr."backupId", rr."appliedCount", ` +
              `rr."skippedCount", rr.result, rr.status, ` +
              `(rr."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `(rr."finishedAt" AT TIME ZONE 'UTC') AS "finishedAt"`,
            [tenantId, input.performedBy, input.backupId],
          );
          const r = rows[0];
          return {
            tenantId: r.tenantId as string,
            id: r.id as string,
            performedBy: r.performedBy as string,
            backupId: r.backupId as string | null,
            appliedCount: r.appliedCount as number,
            skippedCount: r.skippedCount as number,
            result: r.result,
            status: r.status as string,
            createdAt: toDate(r.createdAt) as Date,
            finishedAt: toDate(r.finishedAt),
          };
        } catch (err) {
          rethrowMappedRec(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
