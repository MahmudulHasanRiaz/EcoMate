import { BadRequestException, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import { money, moneyToString } from '../common/finance/money';
import { operateManagedInTx, type StockTx } from './stock-write-drizzle.repository';
import { isInventoryManagementEnabledInTx } from './stock-read-drizzle';

/**
 * Packet28-A — orders cancel-return-stock exactly-once owning
 * closure (key 'orders.cancel-return-stock', flag OFF,
 * fail-to-Prisma). Builds the restoreForOrder SQL leaf the
 * packet24-E census refused, plus the three owning closures
 * whose whole tx is ONLY the order write + this leaf, so no
 * exactly-once leg ever splits across pools:
 *  - OrdersService.trash pre-dispatch branch (order update +
 *    releaseForCancellation);
 *  - DispatchService.syncOrderStatus 'Cancelled' branch
 *    (actor GUCs + status/timeline/recognition update +
 *    releaseForCancellation);
 *  - StockReconciliationService.healOrder Cancelled/Returned
 *    branch (pending-work probe + restoreForOrder).
 * Every other restoreForOrder caller stays Prisma-pinned until
 * its own owning closure converts (orders updateStatus/
 * cancelByCustomer/bulk, rtn finalize (refunds cancelToo
 * converted packet29-A onto this leaf, 'refunds.cancel-too'),
 * returns restoreForReturnItems, damageWriteOff,
 * holdReservationForReturnPending): their txs carry
 * lifecycle/tracking/refund legs with no SQL twin yet, and
 * converting the stock leg alone would split the tx. The leaf
 * below is the join point those packets reuse on their tx.
 *
 * Leaf parity = CancelReturnStockService.restoreForOrder
 * transitive legs (standalone + combo, managed + physical +
 * costing, settled-returns cumulative replay, Q6 mode-change
 * settle, legacy no-snapshot combo parent flags), reusing the
 * packet23 operateManagedInTx engine for managed add/release
 * (one SQL stock engine) and the packet26-C
 * isInventoryManagementEnabledInTx read INSIDE the tx (Prisma
 * read it outside the tx on a second pool — pinned hardening,
 * orders.create precedent). Product-cache invalidation moves
 * post-commit in the owning closures (Prisma invalidated
 * inside the tx, before commit — pinned hardening).
 *
 * Exactly-once hardening (flag-ON only, golden-asserted):
 *  - the leaf locks the Order row FOR UPDATE first
 *    (tenant-predicated): parallel cancel/trash/heal txs
 *    serialise, the loser re-reads cleared flags / TERMINATED
 *    cycle / settled reservations and restores nothing;
 *  - managed flags are CLAIMED by conditional UPDATE
 *    (WHERE flag = true RETURNING) before the operate leg, so
 *    a deducted/reserved claim can be spent once even if a
 *    future caller forgets the order lock;
 *  - physical reservations are claimed by conditional status
 *    UPDATE (ACTIVE->RELEASED / CONSUMED->RESTORED) BEFORE
 *    the allocation walk; a lost claim skips the walk;
 *  - costing restoration INSERT ... ON CONFLICT
 *    (consumptionId, returnReferenceId) DO NOTHING, lot
 *    increment only when the row inserted;
 *  - cycle termination conditional on status='ACTIVE';
 *  - trash claims trashedAt IS NULL (parallel loser gets the
 *    same 'already trashed' 400 as the pre-read), dispatch
 *    cancel claims statusId IS DISTINCT FROM Cancelled
 *    (parallel loser writes no status/timeline/stock).
 * Preserved quirks (not fixed in a migration packet):
 * combo CONSUMED walk does NOT decrement reservedQuantity
 * and writes only the RESTORATION ledger (standalone does
 * both RELEASE+RESTORATION); ACTIVE walk decrements
 * reservedQuantity unguarded (claim prevents double-apply);
 * costing walk restores ALL remaining consumption quantity
 * (not capped by settled share) exactly as Prisma.
 * Deterministic tiebreakers where Prisma order was
 * unspecified: items/snapshots createdAt+id, allocations id,
 * ACTIVE cycle createdAt+id, settled returns createdAt+id
 * (already Prisma-ordered).
 *
 * SQL-first: parameterized pure SQL on tx.query ($1 tenant on
 * every table/join, AS aliases, Rust-shareable), withTenant
 * tx-local set_config + RLS defence in depth, @updatedAt
 * bumped as Prisma does, JSONB binds ::jsonb, ids
 * app-generated. Money: costing unitCost is Decimal(12,2)
 * read ::text exact, passed through bignumber money()/
 * moneyToString (DEC-13, no float, no re-rounding — the
 * stored 2dp value round-trips), bound ::numeric. No secret
 * column is selected anywhere in this closure.
 * Golden: src/stock/__tests__/
 * packet28a-cancel-return-stock.golden.spec.ts (DEC-22).
 */

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
const logger = new Logger('CancelReturnStockDrizzleRepository');

type Row = Record<string, unknown>;
type Tx = StockTx;

export interface RestoreForOrderResult {
  found: boolean;
  cycleId: string | null;
  cycleTerminated: boolean;
}

function stockKeyOf(productId: string, variantId?: string | null): string {
  return `${productId}::${variantId ?? ''}`;
}

/**
 * StockRouterService.resolve(mode, 'add', imEnabled).pi !==
 * 'skip', derived exactly: ALWAYS_* / null skip; IM off skips
 * physical for every mode; IM on adds physical only for
 * INVENTORY_CONTROLLED and MANAGED_STOCK. Unit-asserted
 * against the real router for every mode x IM on/off.
 */
export function physicalRestoreApplies(
  availabilityMode: string | null | undefined,
  imEnabled: boolean,
): boolean {
  return (
    imEnabled &&
    (availabilityMode === 'INVENTORY_CONTROLLED' ||
      availabilityMode === 'MANAGED_STOCK')
  );
}

interface ProductRow {
  id: string;
  availabilityMode: string | null;
  manageStock: boolean;
  syncManagedStock: boolean;
  warehouseId: string | null;
  name: string | null;
}
interface ItemRow {
  id: string;
  productId: string | null;
  variantId: string | null;
  comboId: string | null;
  quantity: number;
  isManual: boolean;
  managedStockReserved: boolean;
  managedStockDeducted: boolean;
  product: ProductRow | null;
}
interface SnapRow {
  id: string;
  productId: string;
  variantId: string | null;
  totalQuantity: number;
  managedStockReserved: boolean;
  managedStockDeducted: boolean;
  product: ProductRow | null;
}

function productOf(row: Row): ProductRow | null {
  if (!row.prodId) return null;
  return {
    id: row.prodId as string,
    availabilityMode: (row.prodAvailabilityMode as string | null) ?? null,
    manageStock: Boolean(row.prodManageStock),
    syncManagedStock: Boolean(row.prodSyncManagedStock),
    warehouseId: (row.prodWarehouseId as string | null) ?? null,
    name: (row.prodName as string | null) ?? null,
  };
}
const PRODUCT_COLS = `p.id AS "prodId",
  p."availabilityMode"::text AS "prodAvailabilityMode",
  p."manageStock" AS "prodManageStock",
  p."syncManagedStock" AS "prodSyncManagedStock",
  p."warehouseId" AS "prodWarehouseId", p.name AS "prodName"`;

/** Conditional flag claim; true iff this tx spent the claim. */
async function claimFlags(
  tx: Tx,
  tenantId: string,
  table: 'OrderItem' | 'OrderItemComboComponent',
  id: string,
  kind: 'deducted' | 'reserved' | 'both',
): Promise<boolean> {
  const guard =
    kind === 'deducted'
      ? `r."managedStockDeducted" = true`
      : kind === 'reserved'
        ? `r."managedStockReserved" = true AND r."managedStockDeducted" = false`
        : `(r."managedStockDeducted" = true OR r."managedStockReserved" = true)`;
  const set =
    kind === 'reserved'
      ? `"managedStockReserved" = false`
      : `"managedStockDeducted" = false, "managedStockReserved" = false`;
  const bump =
    table === 'OrderItemComboComponent'
      ? `, "updatedAt" = ${NOW_UTC}`
      : '';
  const rows = await tx.query(
    `UPDATE "${table}" AS r SET ${set}${bump}
     WHERE r.tenant_id = $1 AND r.id = $2 AND ${guard}
     RETURNING r.id AS id`,
    [tenantId, id],
  );
  return rows.length > 0;
}

/** releaseHeldReservation twin: capped release, failure = no-op. */
async function releaseHeldInTx(
  tx: Tx,
  tenantId: string,
  productId: string,
  variantId: string | undefined,
  quantity: number,
  reference: string,
  performedBy?: string,
): Promise<void> {
  try {
    await operateManagedInTx(tx, tenantId, 'release', {
      productId,
      variantId,
      quantity,
      reference,
      performedBy: performedBy || 'system',
      ledgerType: 'RELEASE',
      referenceType: 'ORDER',
    });
  } catch (e) {
    // JS-level insufficient-reserved throw, no PG error, tx
    // stays usable (single aggregated target, nothing written
    // for it yet) — same catch contract as Prisma.
    logger.log(
      `releaseHeldReservation: no held reservation to release (${productId}) — ${(e as Error).message}`,
    );
  }
}

/**
 * Q6 settleManagedClaimWithoutRestore twin (flags already
 * claimed by caller): free the managed hold counters, never
 * add on-hand back.
 */
async function settleManagedCountersInTx(
  tx: Tx,
  tenantId: string,
  holder: { productId: string; variantId: string | null; managedStockDeducted: boolean; managedStockReserved: boolean },
  qty: number,
  reference: string,
  performedBy?: string,
): Promise<void> {
  if (qty <= 0) return;
  const variantId = holder.variantId ?? undefined;
  if (holder.managedStockDeducted) {
    await releaseHeldInTx(tx, tenantId, holder.productId, variantId, qty, reference, performedBy);
  } else if (holder.managedStockReserved) {
    try {
      await operateManagedInTx(tx, tenantId, 'release', {
        productId: holder.productId,
        variantId,
        quantity: qty,
        reference,
        performedBy: performedBy || 'system',
        ledgerType: 'CANCEL_RELEASE',
      });
    } catch (e) {
      logger.warn(
        `settleManagedClaimWithoutRestore: release skipped (${holder.productId}): ${(e as Error).message}`,
      );
    }
  }
}

async function restoreCostingLotsInTx(
  tx: Tx,
  tenantId: string,
  cycleId: string,
  referenceType: string,
  referenceId: string,
): Promise<void> {
  const consumptions = await tx.query(
    `SELECT c.id AS id, c."costingLotId" AS "costingLotId",
            c.quantity AS quantity, c."unitCost"::text AS "unitCost",
            COALESCE((SELECT SUM(x.quantity) FROM "CostingLotRestoration" AS x
                      WHERE x.tenant_id = $1 AND x."consumptionId" = c.id), 0)::int
              AS "restoredQty"
     FROM "CostingLotConsumption" AS c
     WHERE c.tenant_id = $1 AND c."cycleId" = $2
       AND c."referenceType" = $3 AND c."referenceId" = $4
       AND c.type = 'FULFILLMENT'
     ORDER BY c.id ASC`,
    [tenantId, cycleId, referenceType, referenceId],
  );
  for (const c of consumptions) {
    const remaining = Number(c.quantity) - Number(c.restoredQty);
    if (remaining <= 0) continue;
    const inserted = await tx.query(
      `INSERT INTO "CostingLotRestoration" AS r
         (tenant_id, id, "consumptionId", "cycleId", "returnReferenceId",
          quantity, "unitCost", "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, ${NOW_UTC})
       ON CONFLICT ("consumptionId", "returnReferenceId") DO NOTHING
       RETURNING r.id AS id`,
      [
        tenantId,
        randomUUID(),
        c.id,
        cycleId,
        `reversal-${cycleId}`,
        remaining,
        moneyToString(money(c.unitCost as string)),
      ],
    );
    if (inserted.length === 0) continue;
    await tx.query(
      `UPDATE "CostingLot" AS l
       SET "remainingQty" = l."remainingQty" + $3
       WHERE l.tenant_id = $1 AND l.id = $2`,
      [tenantId, c.costingLotId, remaining],
    );
  }
}

const RES_TABLES = {
  item: {
    parent: 'PhysicalReservation',
    alloc: 'PhysicalReservationAllocation',
    keyCol: 'orderItemId',
  },
  combo: {
    parent: 'ComboComponentPhysicalReservation',
    alloc: 'ComboComponentPhysicalReservationAllocation',
    keyCol: 'componentId',
  },
} as const;

/**
 * restorePhysicalForItem/Component twin, claim-first.
 * opts mirror Prisma: skipQty (settled good), skipReleaseQty
 * (settled total), maxQty (unsettled remainder).
 */
async function restorePhysicalInTx(
  tx: Tx,
  tenantId: string,
  kind: 'item' | 'combo',
  lookupId: string,
  cycleId: string,
  referenceType: string,
  reference: string,
  performedBy: string | undefined,
  opts: { skipQty: number; skipReleaseQty: number; maxQty: number },
): Promise<void> {
  const t = RES_TABLES[kind];
  const rows = await tx.query(
    `SELECT r.id AS id, r.status AS status, r."productId" AS "productId",
            r."variantId" AS "variantId", r."warehouseId" AS "warehouseId"
     FROM "${t.parent}" AS r
     WHERE r.tenant_id = $1 AND r."${t.keyCol}" = $2 AND r."cycleId" = $3
     LIMIT 1`,
    [tenantId, lookupId, cycleId],
  );
  const reservation = rows[0];
  if (!reservation) return;
  const status = reservation.status as string;
  if (status !== 'ACTIVE' && status !== 'CONSUMED') return;

  // Exactly-once claim before any allocation movement.
  const claimed = await tx.query(
    `UPDATE "${t.parent}" AS r
     SET status = $4, "updatedAt" = ${NOW_UTC}
     WHERE r.tenant_id = $1 AND r.id = $2 AND r.status = $3
     RETURNING r.id AS id`,
    [tenantId, reservation.id, status, status === 'ACTIVE' ? 'RELEASED' : 'RESTORED'],
  );
  if (claimed.length === 0) return;

  const allocs = await tx.query(
    `SELECT a.id AS id, a."physicalInventoryId" AS "physicalInventoryId",
            a.quantity AS quantity
     FROM "${t.alloc}" AS a
     WHERE a.tenant_id = $1 AND a."reservationId" = $2
     ORDER BY a.id ASC`,
    [tenantId, reservation.id],
  );

  if (status === 'ACTIVE') {
    let skip = Math.max(0, opts.skipReleaseQty);
    let budget = Math.max(0, opts.maxQty);
    for (const alloc of allocs) {
      if (budget <= 0) break;
      const skipHere = Math.min(Number(alloc.quantity), skip);
      skip -= skipHere;
      const take = Math.min(Number(alloc.quantity) - skipHere, budget);
      if (take <= 0) continue;
      budget -= take;
      await tx.query(
        `UPDATE "PhysicalInventory" AS pi
         SET "reservedQuantity" = pi."reservedQuantity" - $3,
             "updatedAt" = ${NOW_UTC}
         WHERE pi.tenant_id = $1 AND pi.id = $2`,
        [tenantId, alloc.physicalInventoryId, take],
      );
    }
    return;
  }

  // CONSUMED
  let skip = Math.max(0, opts.skipQty);
  let budget = Math.max(0, opts.maxQty);
  for (const alloc of allocs) {
    if (budget <= 0) break;
    const skipHere = Math.min(Number(alloc.quantity), skip);
    skip -= skipHere;
    const take = Math.min(Number(alloc.quantity) - skipHere, budget);
    if (take <= 0) continue;
    budget -= take;
    await tx.query(
      `UPDATE "PhysicalInventory" AS pi
       SET quantity = pi.quantity + $3, "updatedAt" = ${NOW_UTC}
       WHERE pi.tenant_id = $1 AND pi.id = $2`,
      [tenantId, alloc.physicalInventoryId, take],
    );
    let releaseApplied = false;
    if (kind === 'item') {
      const rel = await tx.query(
        `UPDATE "PhysicalInventory" AS pi
         SET "reservedQuantity" = pi."reservedQuantity" - $3,
             "updatedAt" = ${NOW_UTC}
         WHERE pi.tenant_id = $1 AND pi.id = $2
           AND pi."reservedQuantity" >= $3
         RETURNING pi.id AS id`,
        [tenantId, alloc.physicalInventoryId, take],
      );
      releaseApplied = rel.length > 0;
    }
    const piRows = await tx.query(
      `SELECT pi.quantity AS quantity,
              pi."reservedQuantity" AS "reservedQuantity"
       FROM "PhysicalInventory" AS pi
       WHERE pi.tenant_id = $1 AND pi.id = $2 LIMIT 1`,
      [tenantId, alloc.physicalInventoryId],
    );
    const stockAfter = Number(piRows[0]?.quantity ?? take);
    const reservedAfter = Number(piRows[0]?.reservedQuantity ?? 0);
    const ledger = async (
      type: string,
      stockBefore: number,
      reservedBefore: number | null,
      reservedAfterVal: number | null,
    ) => {
      await tx.query(
        `INSERT INTO "PhysicalInventoryLedger" AS l
           (tenant_id, id, "productId", "variantId", "warehouseId",
            quantity, direction, "stockBefore", "stockAfter",
            "reservedBefore", "reservedAfter", type, reason,
            "performedBy", "createdAt")
         VALUES ($1, $2, $3, $4, $5, $6, 'IN'::"MovementDirection",
                 $7, $8, $9, $10, $11, $12, $13, ${NOW_UTC})`,
        [
          tenantId,
          randomUUID(),
          reservation.productId,
          reservation.variantId ?? null,
          reservation.warehouseId,
          take,
          stockBefore,
          stockAfter,
          reservedBefore,
          reservedAfterVal,
          type,
          reference,
          performedBy ?? null,
        ],
      );
    };
    if (kind === 'item') {
      const reservedBefore = reservedAfter + (releaseApplied ? take : 0);
      await ledger('RELEASE', stockAfter, reservedBefore, reservedAfter);
      await ledger('RESTORATION', stockAfter - take, reservedBefore, reservedAfter);
    } else {
      // Preserved Prisma quirk: combo walk never decrements
      // the held counter, RESTORATION ledger only.
      await ledger('RESTORATION', stockAfter - take, reservedAfter, reservedAfter);
    }
  }
  await restoreCostingLotsInTx(tx, tenantId, cycleId, referenceType, lookupId);
}

async function restoreManagedClaimInTx(
  tx: Tx,
  tenantId: string,
  table: 'OrderItem' | 'OrderItemComboComponent',
  holder: {
    id: string;
    productId: string;
    variantId: string | null;
    managedStockDeducted: boolean;
    managedStockReserved: boolean;
  },
  product: ProductRow,
  effectiveQty: number,
  reference: string,
  referencePrefix: 'cancel' | 'return',
  performedBy?: string,
): Promise<void> {
  const variantId = holder.variantId ?? undefined;
  if (product.availabilityMode === 'MANAGED_STOCK' && product.manageStock) {
    if (effectiveQty <= 0) {
      await claimFlags(tx, tenantId, table, holder.id, 'both');
    } else if (holder.managedStockDeducted) {
      if (!(await claimFlags(tx, tenantId, table, holder.id, 'deducted'))) return;
      await operateManagedInTx(tx, tenantId, 'add', {
        productId: holder.productId,
        variantId,
        quantity: effectiveQty,
        reference,
        performedBy: performedBy || 'system',
        ledgerType: referencePrefix === 'cancel' ? 'CANCEL_RELEASE' : 'RETURN',
      });
      await releaseHeldInTx(tx, tenantId, holder.productId, variantId, effectiveQty, reference, performedBy);
    } else if (holder.managedStockReserved) {
      if (!(await claimFlags(tx, tenantId, table, holder.id, 'reserved'))) return;
      await operateManagedInTx(tx, tenantId, 'release', {
        productId: holder.productId,
        variantId,
        quantity: effectiveQty,
        reference,
        performedBy: performedBy || 'system',
        ledgerType: 'CANCEL_RELEASE',
      });
    }
  } else if (holder.managedStockDeducted || holder.managedStockReserved) {
    // Q6: product left MANAGED_STOCK — settle counters only.
    if (!(await claimFlags(tx, tenantId, table, holder.id, 'both'))) return;
    await settleManagedCountersInTx(tx, tenantId, holder, effectiveQty, reference, performedBy);
  }
}

/**
 * restoreForOrder SQL leaf. Joins the caller's withTenant tx;
 * never opens its own. Cache invalidation is the owning
 * closure's post-commit job (see header).
 */
export async function restoreForOrderInTx(
  tx: Tx,
  tenantId: string,
  params: {
    orderId: string;
    referencePrefix: 'cancel' | 'return';
    performedBy?: string;
  },
): Promise<RestoreForOrderResult> {
  const { orderId, referencePrefix, performedBy } = params;
  const reference = `${referencePrefix}-${orderId}`;

  // Exactly-once serialisation point (see header).
  const orderRows = await tx.query(
    `SELECT o.id AS id FROM "Order" AS o
     WHERE o.tenant_id = $1 AND o.id = $2
     FOR UPDATE`,
    [tenantId, orderId],
  );
  if (orderRows.length === 0) {
    return { found: false, cycleId: null, cycleTerminated: false };
  }

  const cycleRows = await tx.query(
    `SELECT c.id AS id FROM "OrderStockCycle" AS c
     WHERE c.tenant_id = $1 AND c."orderId" = $2 AND c.status = 'ACTIVE'
     ORDER BY c."createdAt" ASC, c.id ASC LIMIT 1`,
    [tenantId, orderId],
  );
  const cycleId = (cycleRows[0]?.id as string | undefined) ?? null;
  const imEnabled = await isInventoryManagementEnabledInTx(tx, tenantId);

  const itemRows = await tx.query(
    `SELECT i.id AS id, i."productId" AS "productId",
            i."variantId" AS "variantId", i."comboId" AS "comboId",
            i.quantity AS quantity, i."isManual" AS "isManual",
            i."managedStockReserved" AS "managedStockReserved",
            i."managedStockDeducted" AS "managedStockDeducted",
            ${PRODUCT_COLS}
     FROM "OrderItem" AS i
     LEFT JOIN "Product" AS p
       ON p.tenant_id = $1 AND p.id = i."productId"
     WHERE i.tenant_id = $1 AND i."orderId" = $2
     ORDER BY i."createdAt" ASC, i.id ASC`,
    [tenantId, orderId],
  );
  const items: ItemRow[] = itemRows.map((r) => ({
    id: r.id as string,
    productId: (r.productId as string | null) ?? null,
    variantId: (r.variantId as string | null) ?? null,
    comboId: (r.comboId as string | null) ?? null,
    quantity: Number(r.quantity),
    isManual: Boolean(r.isManual),
    managedStockReserved: Boolean(r.managedStockReserved),
    managedStockDeducted: Boolean(r.managedStockDeducted),
    product: productOf(r),
  }));

  // Cumulative settlement replay (loadSettledReturns twin).
  const settledByKey = new Map<string, { good: number; total: number }>();
  const returnRows = await tx.query(
    `SELECT r.id AS id, r.items AS items FROM "Return" AS r
     WHERE r.tenant_id = $1 AND r."orderId" = $2
       AND r."stockReconciled" = true
     ORDER BY r."createdAt" ASC, r.id ASC`,
    [tenantId, orderId],
  );
  for (const prior of returnRows) {
    const priorItems = Array.isArray(prior.items)
      ? (prior.items as Array<Record<string, unknown>>)
      : [];
    for (const pItem of priorItems) {
      const pQty = Math.floor(Number(pItem?.quantity ?? 0) || 0);
      if (!pItem?.productId || !(pQty > 0)) continue;
      const pDamaged = Math.min(
        pQty,
        Math.max(0, Math.floor(Number(pItem?.damagedQuantity ?? 0) || 0)),
      );
      const k = stockKeyOf(
        pItem.productId as string,
        (pItem.variantId as string | null | undefined) ?? undefined,
      );
      const cur = settledByKey.get(k) ?? { good: 0, total: 0 };
      cur.good += pQty - pDamaged;
      cur.total += pQty;
      settledByKey.set(k, cur);
    }
  }
  const takeSettled = (
    productId: string,
    variantId: string | null | undefined,
    claimQty: number,
  ): { good: number; total: number } => {
    const cur = settledByKey.get(stockKeyOf(productId, variantId));
    if (!cur || claimQty <= 0) return { good: 0, total: 0 };
    const total = Math.min(claimQty, cur.total);
    const good = Math.min(total, cur.good);
    cur.total -= total;
    cur.good -= good;
    return { good, total };
  };

  for (const item of items) {
    if (item.isManual || (!item.productId && !item.comboId)) continue;

    if (item.comboId) {
      const snapRows = await tx.query(
        `SELECT s.id AS id, s."productId" AS "productId",
                s."variantId" AS "variantId",
                s."totalQuantity" AS "totalQuantity",
                s."managedStockReserved" AS "managedStockReserved",
                s."managedStockDeducted" AS "managedStockDeducted",
                ${PRODUCT_COLS}
         FROM "OrderItemComboComponent" AS s
         LEFT JOIN "Product" AS p
           ON p.tenant_id = $1 AND p.id = s."productId"
         WHERE s.tenant_id = $1 AND s."orderItemId" = $2
         ORDER BY s."createdAt" ASC, s.id ASC`,
        [tenantId, item.id],
      );
      if (snapRows.length === 0) {
        // Legacy no-snapshot combo: parent-flag managed restore.
        const product = item.product;
        if (product && item.productId) {
          if (product.availabilityMode !== 'MANAGED_STOCK' || !product.manageStock) {
            if (item.managedStockDeducted || item.managedStockReserved) {
              if (await claimFlags(tx, tenantId, 'OrderItem', item.id, 'both')) {
                await settleManagedCountersInTx(
                  tx, tenantId,
                  { ...item, productId: item.productId },
                  item.quantity, reference, performedBy,
                );
              }
            }
          } else if (item.managedStockDeducted) {
            if (await claimFlags(tx, tenantId, 'OrderItem', item.id, 'deducted')) {
              await operateManagedInTx(tx, tenantId, 'add', {
                productId: item.productId,
                variantId: item.variantId ?? undefined,
                quantity: item.quantity,
                reference: `${reference}-legacy-combo`,
                performedBy: performedBy || 'system',
                ledgerType: referencePrefix === 'cancel' ? 'CANCEL_RELEASE' : 'RETURN',
              });
            }
          } else if (item.managedStockReserved) {
            if (await claimFlags(tx, tenantId, 'OrderItem', item.id, 'reserved')) {
              await operateManagedInTx(tx, tenantId, 'release', {
                productId: item.productId,
                variantId: item.variantId ?? undefined,
                quantity: item.quantity,
                reference: `${reference}-legacy-combo`,
                performedBy: performedBy || 'system',
                ledgerType: 'CANCEL_RELEASE',
              });
            }
          }
        }
        continue;
      }
      for (const r of snapRows) {
        const snap: SnapRow = {
          id: r.id as string,
          productId: r.productId as string,
          variantId: (r.variantId as string | null) ?? null,
          totalQuantity: Number(r.totalQuantity),
          managedStockReserved: Boolean(r.managedStockReserved),
          managedStockDeducted: Boolean(r.managedStockDeducted),
          product: productOf(r),
        };
        if (!snap.product) continue;
        const settled = takeSettled(snap.productId, snap.variantId, snap.totalQuantity);
        const effectiveQty = Math.max(0, snap.totalQuantity - settled.total);
        await restoreManagedClaimInTx(
          tx, tenantId, 'OrderItemComboComponent', snap, snap.product,
          effectiveQty, reference, referencePrefix, performedBy,
        );
        if (cycleId && physicalRestoreApplies(snap.product.availabilityMode, imEnabled)) {
          await restorePhysicalInTx(
            tx, tenantId, 'combo', snap.id, cycleId, 'COMBO_COMPONENT',
            reference, performedBy,
            { skipQty: settled.good, skipReleaseQty: settled.total, maxQty: effectiveQty },
          );
        }
      }
      continue;
    }

    // Standalone item.
    const product = item.product;
    if (!product || !item.productId) continue;
    const settled = takeSettled(item.productId, item.variantId, item.quantity);
    const effectiveQty = Math.max(0, item.quantity - settled.total);
    await restoreManagedClaimInTx(
      tx, tenantId, 'OrderItem',
      { ...item, productId: item.productId }, product,
      effectiveQty, reference, referencePrefix, performedBy,
    );
    if (cycleId && physicalRestoreApplies(product.availabilityMode, imEnabled)) {
      await restorePhysicalInTx(
        tx, tenantId, 'item', item.id, cycleId, 'ORDER_ITEM',
        reference, performedBy,
        { skipQty: settled.good, skipReleaseQty: settled.total, maxQty: effectiveQty },
      );
    }
  }

  let cycleTerminated = false;
  if (cycleId) {
    const rows = await tx.query(
      `UPDATE "OrderStockCycle" AS c
       SET status = 'TERMINATED', "updatedAt" = ${NOW_UTC}
       WHERE c.tenant_id = $1 AND c.id = $2 AND c.status = 'ACTIVE'
       RETURNING c.id AS id`,
      [tenantId, cycleId],
    );
    cycleTerminated = rows.length > 0;
  }
  return { found: true, cycleId, cycleTerminated };
}

/** hasPendingRestoreWork twin (heal probe, same tx). */
export async function hasPendingRestoreWorkInTx(
  tx: Tx,
  tenantId: string,
  orderId: string,
): Promise<boolean> {
  const rows = await tx.query(
    `SELECT (
       EXISTS (SELECT 1 FROM "OrderItem" AS i
               WHERE i.tenant_id = $1 AND i."orderId" = $2
                 AND (i."managedStockReserved" = true
                      OR i."managedStockDeducted" = true))
       OR EXISTS (SELECT 1 FROM "OrderItemComboComponent" AS s
                  JOIN "OrderItem" AS i
                    ON i.tenant_id = $1 AND i.id = s."orderItemId"
                  WHERE s.tenant_id = $1 AND i."orderId" = $2
                    AND (s."managedStockReserved" = true
                         OR s."managedStockDeducted" = true))
       OR EXISTS (SELECT 1 FROM "PhysicalReservation" AS r
                  JOIN "OrderStockCycle" AS c
                    ON c.tenant_id = $1 AND c.id = r."cycleId"
                   AND c.status = 'ACTIVE'
                  WHERE r.tenant_id = $1 AND r."orderId" = $2
                    AND r.status = 'ACTIVE')
       OR EXISTS (SELECT 1 FROM "ComboComponentPhysicalReservation" AS r
                  JOIN "OrderStockCycle" AS c
                    ON c.tenant_id = $1 AND c.id = r."cycleId"
                   AND c.status = 'ACTIVE'
                  WHERE r.tenant_id = $1 AND r."orderId" = $2
                    AND r.status = 'ACTIVE')
     ) AS pending`,
    [tenantId, orderId],
  );
  return Boolean(rows[0]?.pending);
}

export interface RecognitionPatch {
  firstDeliveredAt?: Date | null;
  revenueDate?: Date | null;
  revenueDateSource?: 'timeline' | 'dispatch' | null;
}

/** Whitelisted recognition SET fragments (fixed identifiers). */
function recognitionSet(
  patch: RecognitionPatch,
  params: unknown[],
): string {
  const sets: string[] = [];
  const add = (col: string, value: unknown, cast = '') => {
    params.push(value);
    sets.push(`"${col}" = $${params.length}${cast}`);
  };
  if (patch.firstDeliveredAt !== undefined) {
    add('firstDeliveredAt', patch.firstDeliveredAt?.toISOString().replace('Z', '') ?? null, '::timestamp');
  }
  if (patch.revenueDate !== undefined) {
    add('revenueDate', patch.revenueDate?.toISOString().replace('Z', '') ?? null, '::timestamp');
  }
  if (patch.revenueDateSource !== undefined) {
    add('revenueDateSource', patch.revenueDateSource);
  }
  return sets.length ? `, ${sets.join(', ')}` : '';
}

export function selectCancelReturnStock(
  flags: ClosureFlagsService | undefined,
  repository: CancelReturnStockDrizzleRepository | undefined,
): { repository: CancelReturnStockDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs (worker/heal without tenant) stay
  // Prisma: no tenant exists to scope a withTenant write to.
  if (!tenantId) return null;
  if (!flags.isClosureEnabled('orders.cancel-return-stock', tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "orders.cancel-return-stock" is enabled but ' +
        'DatabaseService is not wired; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class CancelReturnStockDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }

  /** OrdersService.trash pre-dispatch whole tx. */
  async trashOrderCancelReturn(
    tenantId: string,
    params: {
      orderId: string;
      timeline: unknown;
      recognition: RecognitionPatch;
      performedBy?: string;
    },
  ): Promise<void> {
    await this.write(tenantId, async (tx) => {
      const bind: unknown[] = [tenantId, params.orderId, JSON.stringify(params.timeline)];
      const extra = recognitionSet(params.recognition, bind);
      const claimed = await tx.query(
        `UPDATE "Order" AS o
         SET "trashedAt" = ${NOW_UTC}, timeline = $3::jsonb${extra},
             "updatedAt" = ${NOW_UTC}
         WHERE o.tenant_id = $1 AND o.id = $2 AND o."trashedAt" IS NULL
         RETURNING o.id AS id`,
        bind,
      );
      if (claimed.length === 0) {
        throw new BadRequestException('Order is already trashed');
      }
      await restoreForOrderInTx(tx, tenantId, {
        orderId: params.orderId,
        referencePrefix: 'cancel',
        performedBy: params.performedBy,
      });
    });
  }

  /**
   * DispatchService.syncOrderStatus Cancelled whole tx.
   * Returns false when a parallel cancel already claimed the
   * status write (no status/timeline/stock written here).
   */
  async dispatchCancelOrder(
    tenantId: string,
    params: {
      orderId: string;
      statusId: string;
      timeline: unknown;
      recognition: RecognitionPatch;
      performedBy?: string;
      actorType: string;
      note: string;
    },
  ): Promise<boolean> {
    return this.write(tenantId, async (tx) => {
      await tx.query(
        `SELECT set_config('app.transition_actor_user_id', $1, true) AS a,
                set_config('app.transition_actor_type', $2, true) AS b,
                set_config('app.transition_note', $3, true) AS c,
                set_config('app.transition_source', $4, true) AS d,
                set_config('app.transition_idempotency_key', $5, true) AS e`,
        [
          params.performedBy ?? '',
          params.actorType,
          params.note,
          'dispatch.syncOrderStatus',
          '',
        ],
      );
      const bind: unknown[] = [
        tenantId,
        params.orderId,
        params.statusId,
        JSON.stringify(params.timeline),
      ];
      const extra = recognitionSet(params.recognition, bind);
      const claimed = await tx.query(
        `UPDATE "Order" AS o
         SET "statusId" = $3, timeline = $4::jsonb${extra},
             "updatedAt" = ${NOW_UTC}
         WHERE o.tenant_id = $1 AND o.id = $2
           AND o."statusId" IS DISTINCT FROM $3
         RETURNING o.id AS id`,
        bind,
      );
      if (claimed.length === 0) return false;
      await restoreForOrderInTx(tx, tenantId, {
        orderId: params.orderId,
        referencePrefix: 'cancel',
        performedBy: params.performedBy,
      });
      return true;
    });
  }

  /**
   * StockReconciliationService.healOrder Cancelled/Returned
   * whole tx; returns the pending-work probe (honest label).
   */
  async healCancelledReturned(
    tenantId: string,
    params: { orderId: string; referencePrefix: 'cancel' | 'return' },
  ): Promise<boolean> {
    return this.write(tenantId, async (tx) => {
      // Lock first so the probe + restore see one serialised
      // state under parallel heal/cancel (leaf re-locks).
      await tx.query(
        `SELECT o.id AS id FROM "Order" AS o
         WHERE o.tenant_id = $1 AND o.id = $2 FOR UPDATE`,
        [tenantId, params.orderId],
      );
      const pending = await hasPendingRestoreWorkInTx(tx, tenantId, params.orderId);
      await restoreForOrderInTx(tx, tenantId, {
        orderId: params.orderId,
        referencePrefix: params.referencePrefix,
        performedBy: 'reconcile',
      });
      return pending;
    });
  }
}
