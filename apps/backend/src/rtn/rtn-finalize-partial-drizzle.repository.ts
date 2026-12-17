import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { money, moneyToString } from '../common/finance/money';
import { dhakaDateParts } from '../common/utils/dhaka-time';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import {
  physicalRestoreApplies,
  restoreForOrderInTx,
} from '../stock/cancel-return-stock-drizzle.repository';
import { isInventoryManagementEnabledInTx } from '../stock/stock-read-drizzle';
import {
  operateManagedInTx,
  operatePhysicalInTx,
  type StockTx,
} from '../stock/stock-write-drizzle.repository';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Packet30-A — rtn partial/damage finalize stock leaf +
 * whole-tx owning closure, dual-path flag OFF,
 * fail-to-Prisma. One granular key (registry/env companions
 * land in coordinator integration, defaults off):
 *  - 'rtn.finalize-partial-damage':
 *    RtnService.finalizeDispatchReturn branches packet29-C
 *    refused — partialResolved (Delivered + RTN Return
 *    Pending, damage optional) and FULL return WITH damage
 *    (fullReturnPending/fullHeal) — whole $transaction in
 *    ONE withTenant money tx. FULL no-damage stays on
 *    packet29-C 'rtn.finalize-full-return'; selection happens
 *    only at the $transaction boundary, flag OFF = Prisma
 *    path byte-identical. No leg splits pools.
 *
 * Stock leaf built here (join point on the caller's tx,
 * never opens its own):
 *  - restoreForReturnOrderInTx: twin of
 *    CancelReturnStockService.restoreForReturnOrder
 *    (claim-aware managed/physical/costing exact-RTN-qty
 *    restore, honest failures, stockRestored idempotency);
 *  - restoreForReturnItemsInTx: twin of
 *    restoreForReturnItems (claim FIFO allocation,
 *    cumulative settled-returns replay, own-return
 *    retry-resume ledger evidence, damaged-share counter
 *    settle, disarm only on full cumulative settlement,
 *    cycle terminate only on full coverage);
 *  plus buildDamageMap / persistDispatchDamage twins
 *  (Return row create/update, ReturnCounter display id,
 *  receivedBy resolution) so the damage leg never splits
 *  from the stock leg. Managed/physical movement reuses
 *  the packet23 operateManagedInTx / operatePhysicalInTx
 *  engines (one SQL stock engine); IM flag read INSIDE
 *  the tx (Prisma read it outside on a second pool —
 *  pinned hardening, packet28-A precedent). Product-cache
 *  invalidation moves post-commit in the service (Prisma
 *  invalidated inside the tx — pinned hardening).
 *
 * Exactly-once (flag-ON, golden-asserted): dispatch
 * conditional claim (status = expected) — one winner,
 * loser raced/already_returned zero mutation; partial leaf
 * locks the RTN Order row FOR UPDATE and claims
 * stockRestored conditionally; items leaf locks the Order
 * row FOR UPDATE; reservation disarm / cycle terminate /
 * flag clear are conditional UPDATEs; costing restoration
 * INSERT ... ON CONFLICT (consumptionId,
 * returnReferenceId) DO NOTHING, lot increment only when
 * the row inserted (Prisma would P2002 on a race — pinned
 * hardening); ReturnCounter upsert is one atomic
 * INSERT ... ON CONFLICT DO UPDATE ... RETURNING.
 *
 * Money exact (DEC-13): the only money column touched is
 * costing unitCost Decimal(12,2), read ::text and passed
 * through bignumber money()/moneyToString (no float, no
 * re-rounding — stored 2dp round-trips), bound ::numeric.
 * No other money leg exists in these branches.
 *
 * Preserved Prisma quirks (pinned, not fixed here):
 * damage map value caps EACH matching line/snap
 * independently (same key on two lines applies twice);
 * damaged-only RTN line/snap (good = 0) settles no
 * counters in the partial leaf; RTN managed add does NOT
 * release the held reservation (claim path does);
 * damaged-share physical counter walk re-starts at the
 * first allocation every time (guarded decrement prevents
 * negatives); disarm marks an ACTIVE reservation RESTORED
 * (not RELEASED); costing restore reads only the FIRST
 * FULFILLMENT consumption per line; heal finalize writes
 * the Return Pending timeline entry twice; full-damage
 * settlement items are the order lines (combo parents
 * included) exactly as Prisma; deterministic tiebreakers
 * where Prisma order was unspecified (items/snaps/
 * allocations/returns createdAt+id or id, cycle earliest
 * ACTIVE else earliest).
 *
 * SQL-first: parameterized pure SQL, tenant_id = $1 on
 * every statement/join + withTenant tx-local GUC/RLS, AS
 * aliases. Client UUIDs, DB-clock timestamps, @updatedAt
 * bumped. Errors surface; no silent Prisma fallback.
 */

const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
const logger = new Logger('RtnFinalizePartialDrizzleRepository');

export const RTN_FINALIZE_PARTIAL_DAMAGE_KEY =
  'rtn.finalize-partial-damage' as ClosureKey;

type Row = Record<string, unknown>;
type Tx = StockTx;

export function selectRtnFinalizePartialDamage(
  flags: ClosureFlagsService | undefined,
  repository: RtnFinalizePartialDrizzleRepository | undefined,
): {
  repository: RtnFinalizePartialDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(RTN_FINALIZE_PARTIAL_DAMAGE_KEY, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      `Closure "${RTN_FINALIZE_PARTIAL_DAMAGE_KEY}" is enabled but ` +
        'DatabaseService is not wired into RtnModule; refusing to ' +
        'silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

function codedError(code: string, message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

const stockKeyOf = (productId: string, variantId?: string | null): string =>
  `${productId}::${variantId ?? ''}`;

interface ProductRow {
  id: string;
  availabilityMode: string | null;
  manageStock: boolean;
  syncManagedStock: boolean;
  warehouseId: string | null;
  name: string | null;
}
const PRODUCT_COLS = `p.id AS "prodId",
  p."availabilityMode"::text AS "prodAvailabilityMode",
  p."manageStock" AS "prodManageStock",
  p."syncManagedStock" AS "prodSyncManagedStock",
  p."warehouseId" AS "prodWarehouseId", p.name AS "prodName"`;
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
const isManaged = (p: ProductRow): boolean =>
  p.availabilityMode === 'MANAGED_STOCK' && p.manageStock;

/** ACTIVE cycle first, else earliest (Prisma order pinned). */
async function loadCycleId(
  tx: Tx,
  tenantId: string,
  orderId: string,
): Promise<{ cycleId: string | null; activeCycleId: string | null }> {
  const rows = await tx.query(
    `SELECT c.id AS id, c.status AS status FROM "OrderStockCycle" AS c
     WHERE c.tenant_id = $1 AND c."orderId" = $2
     ORDER BY (c.status = 'ACTIVE') DESC, c."createdAt" ASC, c.id ASC
     LIMIT 1`,
    [tenantId, orderId],
  );
  const cycleId = (rows[0]?.id as string | undefined) ?? null;
  return {
    cycleId,
    activeCycleId: rows[0]?.status === 'ACTIVE' ? cycleId : null,
  };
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
    // stays usable — same catch contract as Prisma. A DB
    // error would abort the tx (25P02); never swallow it.
    const code = (e as { code?: string })?.code;
    if (code && /^[0-9A-Z]{5}$/.test(code)) throw e;
    logger.log(
      `releaseHeldReservation: no held reservation to release (${productId}) — ${(e as Error).message}`,
    );
  }
}

interface ClaimHolder {
  kind: 'line' | 'snap';
  /** OrderItem id (line) or snapshot id (snap). */
  holderId: string;
  orderId: string;
  productId: string;
  variantId: string | null;
  product: ProductRow | null;
  deducted: boolean;
  reserved: boolean;
}

/** clearClaimManagedFlags twin, conditional (exactly-once). */
async function clearClaimFlagsInTx(
  tx: Tx,
  tenantId: string,
  claim: ClaimHolder,
): Promise<void> {
  const table = claim.kind === 'line' ? 'OrderItem' : 'OrderItemComboComponent';
  const bump = claim.kind === 'snap' ? `, "updatedAt" = ${NOW_UTC}` : '';
  await tx.query(
    `UPDATE "${table}" AS r
     SET "managedStockDeducted" = false,
         "managedStockReserved" = false${bump}
     WHERE r.tenant_id = $1 AND r.id = $2
       AND (r."managedStockDeducted" = true
            OR r."managedStockReserved" = true)
     RETURNING r.id AS id`,
    [tenantId, claim.holderId],
  );
}

/**
 * settleManagedClaimWithoutRestore twin (Q6): free the
 * managed hold counters, never add on-hand back.
 */
async function settleManagedWithoutRestoreInTx(
  tx: Tx,
  tenantId: string,
  claim: ClaimHolder,
  qty: number,
  reference: string,
  performedBy: string | undefined,
  disarm: boolean,
): Promise<void> {
  const variantId = claim.variantId ?? undefined;
  if (qty > 0) {
    if (claim.deducted) {
      await releaseHeldInTx(
        tx,
        tenantId,
        claim.productId,
        variantId,
        qty,
        reference,
        performedBy,
      );
    } else if (claim.reserved) {
      try {
        await operateManagedInTx(tx, tenantId, 'release', {
          productId: claim.productId,
          variantId,
          quantity: qty,
          reference,
          performedBy: performedBy || 'system',
          ledgerType: 'CANCEL_RELEASE',
        });
      } catch (e) {
        const code = (e as { code?: string })?.code;
        if (code && /^[0-9A-Z]{5}$/.test(code)) throw e;
        logger.warn(
          `settleManagedClaimWithoutRestore: release skipped (${claim.productId}): ${(e as Error).message}`,
        );
      }
    }
  }
  if (disarm) await clearClaimFlagsInTx(tx, tenantId, claim);
}

interface ReservationRow {
  id: string;
  status: string;
  productId: string;
  variantId: string | null;
  warehouseId: string;
  allocations: { id: string; physicalInventoryId: string; quantity: number }[];
}

async function loadReservationInTx(
  tx: Tx,
  tenantId: string,
  kind: 'line' | 'snap',
  lookupId: string,
  cycleId: string,
): Promise<ReservationRow | null> {
  const parent =
    kind === 'line'
      ? 'PhysicalReservation'
      : 'ComboComponentPhysicalReservation';
  const allocTable =
    kind === 'line'
      ? 'PhysicalReservationAllocation'
      : 'ComboComponentPhysicalReservationAllocation';
  const keyCol = kind === 'line' ? 'orderItemId' : 'componentId';
  const rows = await tx.query(
    `SELECT r.id AS id, r.status AS status,
            r."productId" AS "productId", r."variantId" AS "variantId",
            r."warehouseId" AS "warehouseId"
     FROM "${parent}" AS r
     WHERE r.tenant_id = $1 AND r."${keyCol}" = $2 AND r."cycleId" = $3
     LIMIT 1`,
    [tenantId, lookupId, cycleId],
  );
  if (!rows[0]) return null;
  const allocs = await tx.query(
    `SELECT a.id AS id, a."physicalInventoryId" AS "physicalInventoryId",
            a.quantity AS quantity
     FROM "${allocTable}" AS a
     WHERE a.tenant_id = $1 AND a."reservationId" = $2
     ORDER BY a.id ASC`,
    [tenantId, rows[0].id],
  );
  return {
    id: rows[0].id as string,
    status: rows[0].status as string,
    productId: rows[0].productId as string,
    variantId: (rows[0].variantId as string | null) ?? null,
    warehouseId: rows[0].warehouseId as string,
    allocations: allocs.map((a) => ({
      id: a.id as string,
      physicalInventoryId: a.physicalInventoryId as string,
      quantity: Number(a.quantity),
    })),
  };
}

/** Conditional reservation status claim; true iff spent here. */
async function markReservationInTx(
  tx: Tx,
  tenantId: string,
  kind: 'line' | 'snap',
  reservationId: string,
  fromStatuses: string[],
  toStatus: string,
): Promise<boolean> {
  const parent =
    kind === 'line'
      ? 'PhysicalReservation'
      : 'ComboComponentPhysicalReservation';
  const rows = await tx.query(
    `UPDATE "${parent}" AS r
     SET status = $4, "updatedAt" = ${NOW_UTC}
     WHERE r.tenant_id = $1 AND r.id = $2 AND r.status = ANY($3::text[])
     RETURNING r.id AS id`,
    [tenantId, reservationId, fromStatuses, toStatus],
  );
  return rows.length > 0;
}

/** Guarded held-counter decrement; true iff applied. */
async function decrementReservedInTx(
  tx: Tx,
  tenantId: string,
  physicalInventoryId: string,
  take: number,
): Promise<boolean> {
  const rows = await tx.query(
    `UPDATE "PhysicalInventory" AS pi
     SET "reservedQuantity" = pi."reservedQuantity" - $3,
         "updatedAt" = ${NOW_UTC}
     WHERE pi.tenant_id = $1 AND pi.id = $2
       AND pi."reservedQuantity" >= $3
     RETURNING pi.id AS id`,
    [tenantId, physicalInventoryId, take],
  );
  return rows.length > 0;
}

/**
 * restoreCostingConsumption twin: FIRST FULFILLMENT
 * consumption only (pinned quirk), capped at wanted and at
 * unrestored remainder, exact unitCost pass-through.
 */
async function restoreCostingConsumptionInTx(
  tx: Tx,
  tenantId: string,
  cycleId: string,
  referenceType: string,
  referenceId: string,
  wanted: number,
  returnReferenceId: string,
): Promise<void> {
  if (wanted <= 0) return;
  const rows = await tx.query(
    `SELECT c.id AS id, c."costingLotId" AS "costingLotId",
            c.quantity AS quantity, c."unitCost"::text AS "unitCost",
            COALESCE((SELECT SUM(x.quantity)
                      FROM "CostingLotRestoration" AS x
                      WHERE x.tenant_id = $1 AND x."consumptionId" = c.id),
                     0)::int AS "restoredQty"
     FROM "CostingLotConsumption" AS c
     WHERE c.tenant_id = $1 AND c."cycleId" = $2
       AND c."referenceType" = $3 AND c."referenceId" = $4
       AND c.type = 'FULFILLMENT'
     ORDER BY c.id ASC LIMIT 1`,
    [tenantId, cycleId, referenceType, referenceId],
  );
  const consumption = rows[0];
  if (!consumption) return;
  const remaining =
    Number(consumption.quantity) - Number(consumption.restoredQty);
  if (remaining <= 0) return;
  const quantity = Math.min(remaining, wanted);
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
      consumption.id,
      cycleId,
      returnReferenceId,
      quantity,
      moneyToString(money(consumption.unitCost as string)),
    ],
  );
  if (inserted.length === 0) return;
  await tx.query(
    `UPDATE "CostingLot" AS l
     SET "remainingQty" = l."remainingQty" + $3
     WHERE l.tenant_id = $1 AND l.id = $2`,
    [tenantId, consumption.costingLotId, quantity],
  );
}

export interface DamageRequestItem {
  productId?: string | null;
  variantId?: string | null;
  damagedQuantity?: number;
}
export interface SettlementItem {
  productId?: string | null;
  variantId?: string | null;
  quantity: number;
  sourceWarehouseId?: string | null;
}

/** buildDamageMap twin — identical validation/messages. */
export function buildDamageMapSql(
  requested: DamageRequestItem[] | undefined,
  settlementItems: SettlementItem[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const req of requested ?? []) {
    const qty = Math.floor(Number(req.damagedQuantity ?? 0) || 0);
    if (qty <= 0) continue;
    if (!req.productId) {
      throw new BadRequestException('Damage line is missing a product.');
    }
    const key = stockKeyOf(req.productId, req.variantId);
    const line = settlementItems.find(
      (it) => stockKeyOf(it.productId ?? '', it.variantId) === key,
    );
    if (!line) {
      throw new BadRequestException(
        'A damaged line is not part of this return.',
      );
    }
    const next = (map.get(key) ?? 0) + qty;
    if (next > line.quantity) {
      throw new BadRequestException(
        `Damaged quantity exceeds the returned quantity for product ${req.productId}.`,
      );
    }
    map.set(key, next);
  }
  return map;
}

const AUTOMATED_ACTORS = new Set(['system', 'reconcile', 'webhook']);

/** resolveReceivedById twin (tenant-predicated lookup). */
async function resolveReceivedByIdInTx(
  tx: Tx,
  tenantId: string,
  actorEmail: string,
): Promise<string | null> {
  if (!actorEmail || AUTOMATED_ACTORS.has(actorEmail)) return null;
  if (!actorEmail.includes('@')) return actorEmail;
  const rows = await tx.query(
    `SELECT u.id AS id FROM "UserProfile" AS u
     WHERE u.tenant_id = $1 AND u.email = $2 LIMIT 1`,
    [tenantId, actorEmail],
  );
  return (rows[0]?.id as string | undefined) ?? null;
}

/** generateReturnDisplayId twin: atomic counter upsert. */
async function generateReturnDisplayIdInTx(
  tx: Tx,
  tenantId: string,
): Promise<string> {
  const { year, month, day } = dhakaDateParts();
  const dateStr = `${String(year).slice(2)}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
  const rows = await tx.query(
    `INSERT INTO "ReturnCounter" AS c (tenant_id, date, seq)
     VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, date)
     DO UPDATE SET seq = c.seq + 1
     RETURNING c.seq AS seq`,
    [tenantId, dateStr],
  );
  return `RTN-${dateStr}-${String(rows[0].seq).padStart(4, '0')}`;
}

/**
 * persistDispatchDamage twin: Return row create/update in
 * the SAME tx as the stock movement. Existing row locked
 * FOR UPDATE (pinned hardening vs manual damage marking).
 */
async function persistDispatchDamageInTx(
  tx: Tx,
  tenantId: string,
  input: {
    orderId: string;
    consignmentId: string | null;
    courier: string;
    type: 'FULL' | 'PARTIAL';
    settlementItems: SettlementItem[];
    damageByKey: Map<string, number>;
    actorEmail: string;
    nowIso: string;
  },
): Promise<{ id: string }> {
  const { orderId, type, settlementItems, damageByKey, actorEmail, nowIso } =
    input;
  const partialConsignment =
    type === 'PARTIAL' && input.consignmentId ? input.consignmentId : null;
  const existingRows = await tx.query(
    `SELECT r.id AS id, r."displayId" AS "displayId",
            r.status::text AS status, r.items AS items,
            r."stockReconciled" AS "stockReconciled",
            (r."receivedAt" AT TIME ZONE 'UTC') AS "receivedAt"
     FROM "Return" AS r
     WHERE r.tenant_id = $1 AND r."orderId" = $2
       AND r.status::text <> 'CLOSED'
       AND ($3::text IS NULL OR r."courierReturnId" = $3)
     ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1
     FOR UPDATE OF r`,
    [tenantId, orderId, partialConsignment],
  );
  const existing = existingRows[0];
  if (
    existing &&
    (existing.stockReconciled || existing.status === 'RESTOCKED')
  ) {
    throw new BadRequestException(
      `Return ${existing.displayId} was already received — mark damage from its detail page.`,
    );
  }

  const previousRows = Array.isArray(existing?.items)
    ? (existing.items as Row[])
    : [];
  const rows = settlementItems.map((it) => {
    const key = stockKeyOf(it.productId ?? '', it.variantId);
    const damaged = Math.min(it.quantity, damageByKey.get(key) ?? 0);
    const prev = previousRows.find(
      (r) =>
        stockKeyOf((r?.productId as string) ?? '', r?.variantId as string) ===
        key,
    );
    const prevDamaged = Math.max(
      0,
      Math.floor(Number(prev?.damagedQuantity ?? 0) || 0),
    );
    const totalDamaged = Math.min(it.quantity, prevDamaged + damaged);
    return {
      productId: it.productId,
      variantId: it.variantId ?? null,
      quantity: it.quantity,
      damagedQuantity: totalDamaged,
      ...(it.sourceWarehouseId ? { warehouseId: it.sourceWarehouseId } : {}),
      ...(totalDamaged > 0
        ? {
            damageLog: [
              ...(Array.isArray(prev?.damageLog) ? prev.damageLog : []),
              { qty: damaged, at: nowIso, phase: 'receive', by: actorEmail },
            ].filter((e) => Number((e as Row).qty) > 0),
          }
        : {}),
    };
  });

  const receivedById = await resolveReceivedByIdInTx(tx, tenantId, actorEmail);
  const wallNow = nowIso.replace('Z', '');
  if (existing) {
    const receivedAt = existing.receivedAt
      ? new Date(existing.receivedAt as string).toISOString().replace('Z', '')
      : wallNow;
    await tx.query(
      `UPDATE "Return" AS r
       SET status = 'RESTOCKED'::"ReturnStatus", items = $3::jsonb,
           "stockReconciled" = true,
           "stockReconciledAt" = $4::timestamp,
           "receivedAt" = $5::timestamp, "receivedById" = $6,
           "updatedAt" = ${NOW_UTC}
       WHERE r.tenant_id = $1 AND r.id = $2
       RETURNING r.id AS id`,
      [
        tenantId,
        existing.id,
        JSON.stringify(rows),
        wallNow,
        receivedAt,
        receivedById,
      ],
    );
    return { id: existing.id as string };
  }
  const displayId = await generateReturnDisplayIdInTx(tx, tenantId);
  const id = randomUUID();
  await tx.query(
    `INSERT INTO "Return" AS r
       (tenant_id, id, "orderId", "displayId", type, status, items,
        source, courier, "courierReturnId", "stockReconciled",
        "stockReconciledAt", "receivedAt", "receivedById", "createdBy",
        "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5::"ReturnType",
             'RESTOCKED'::"ReturnStatus", $6::jsonb,
             'COURIER'::"ReturnSource", $7, $8, true,
             $9::timestamp, $9::timestamp, $10, $11,
             ${NOW_UTC}, ${NOW_UTC})`,
    [
      tenantId,
      id,
      orderId,
      displayId,
      type,
      JSON.stringify(rows),
      input.courier,
      input.consignmentId,
      wallNow,
      receivedById,
      actorEmail,
    ],
  );
  return { id };
}

/**
 * settleDamagedShareOfClaim twin: counters only, on-hand
 * never moves, flags/reservation untouched.
 */
async function settleDamagedShareInTx(
  tx: Tx,
  tenantId: string,
  claim: ClaimHolder,
  damagedQty: number,
  reference: string,
  performedBy?: string,
): Promise<void> {
  const product = claim.product;
  if (!product) return;
  const variantId = claim.variantId ?? undefined;
  if (isManaged(product)) {
    if (claim.deducted) {
      await releaseHeldInTx(
        tx,
        tenantId,
        claim.productId,
        variantId,
        damagedQty,
        reference,
        performedBy,
      );
    } else if (claim.reserved) {
      await operateManagedInTx(tx, tenantId, 'release', {
        productId: claim.productId,
        variantId,
        quantity: damagedQty,
        reference,
        performedBy: performedBy || 'system',
        ledgerType: 'CANCEL_RELEASE',
      });
    }
  } else if (claim.deducted || claim.reserved) {
    await settleManagedWithoutRestoreInTx(
      tx,
      tenantId,
      claim,
      damagedQty,
      reference,
      performedBy,
      false,
    );
  }

  const { activeCycleId } = await loadCycleId(tx, tenantId, claim.orderId);
  if (!activeCycleId) return;
  const reservation = await loadReservationInTx(
    tx,
    tenantId,
    claim.kind,
    claim.holderId,
    activeCycleId,
  );
  if (!reservation) return;
  if (reservation.status !== 'ACTIVE' && reservation.status !== 'CONSUMED') {
    return;
  }
  let budget = damagedQty;
  for (const alloc of reservation.allocations) {
    if (budget <= 0) break;
    const take = Math.min(alloc.quantity, budget);
    if (take <= 0) continue;
    if (
      await decrementReservedInTx(tx, tenantId, alloc.physicalInventoryId, take)
    ) {
      budget -= take;
    }
  }
}

interface ReturnClaim extends ClaimHolder {
  totalQuantity: number;
  remaining: number;
  settledGood: number;
  settledTotal: number;
  appliedManaged: number;
  appliedPhysical: number;
}

/** disarmClaim twin (damaged-only allocation). */
async function disarmClaimInTx(
  tx: Tx,
  tenantId: string,
  claim: ReturnClaim,
  damagedQty: number,
  reference: string,
  performedBy?: string,
): Promise<void> {
  if (damagedQty > 0) {
    await settleDamagedShareInTx(
      tx,
      tenantId,
      claim,
      damagedQty,
      reference,
      performedBy,
    );
  }
  if (claim.remaining > 0) return;
  await clearClaimFlagsInTx(tx, tenantId, claim);
  const { activeCycleId } = await loadCycleId(tx, tenantId, claim.orderId);
  if (!activeCycleId) return;
  const reservation = await loadReservationInTx(
    tx,
    tenantId,
    claim.kind,
    claim.holderId,
    activeCycleId,
  );
  if (!reservation) return;
  // Pinned quirk: ACTIVE also lands on RESTORED here.
  await markReservationInTx(
    tx,
    tenantId,
    claim.kind,
    reservation.id,
    ['ACTIVE', 'CONSUMED'],
    'RESTORED',
  );
}

/** restorePhysicalForReturnLine twin. */
async function restorePhysicalForReturnLineInTx(
  tx: Tx,
  tenantId: string,
  claim: ReturnClaim,
  cycleId: string,
  qty: number,
  reference: string,
  performedBy: string | undefined,
  opts: { skipQty: number; skipReleaseQty: number; finalSettle: boolean },
): Promise<{ found: boolean; consumed: boolean; restoredQty: number }> {
  const reservation = await loadReservationInTx(
    tx,
    tenantId,
    claim.kind,
    claim.holderId,
    cycleId,
  );
  if (!reservation) return { found: false, consumed: false, restoredQty: 0 };
  if (reservation.status === 'RELEASED' || reservation.status === 'RESTORED') {
    return { found: true, consumed: false, restoredQty: qty };
  }

  if (reservation.status === 'ACTIVE') {
    let skip = Math.max(0, opts.skipReleaseQty);
    let remaining = qty;
    for (const alloc of reservation.allocations) {
      if (remaining <= 0) break;
      const skipHere = Math.min(alloc.quantity, skip);
      skip -= skipHere;
      const take = Math.min(alloc.quantity - skipHere, remaining);
      if (take <= 0) continue;
      remaining -= take;
      await decrementReservedInTx(
        tx,
        tenantId,
        alloc.physicalInventoryId,
        take,
      );
    }
    if (opts.finalSettle) {
      await markReservationInTx(
        tx,
        tenantId,
        claim.kind,
        reservation.id,
        ['ACTIVE'],
        'RELEASED',
      );
    }
    return { found: true, consumed: false, restoredQty: qty - remaining };
  }

  if (reservation.status === 'CONSUMED') {
    let skip = Math.max(0, opts.skipQty);
    let remaining = qty;
    let restoredQty = 0;
    for (const alloc of reservation.allocations) {
      if (remaining <= 0) break;
      const skipHere = Math.min(alloc.quantity, skip);
      skip -= skipHere;
      const take = Math.min(alloc.quantity - skipHere, remaining);
      if (take <= 0) continue;
      remaining -= take;
      restoredQty += take;
      await tx.query(
        `UPDATE "PhysicalInventory" AS pi
         SET quantity = pi.quantity + $3, "updatedAt" = ${NOW_UTC}
         WHERE pi.tenant_id = $1 AND pi.id = $2`,
        [tenantId, alloc.physicalInventoryId, take],
      );
      const releaseApplied = await decrementReservedInTx(
        tx,
        tenantId,
        alloc.physicalInventoryId,
        take,
      );
      const piRows = await tx.query(
        `SELECT pi.quantity AS quantity,
                pi."reservedQuantity" AS "reservedQuantity"
         FROM "PhysicalInventory" AS pi
         WHERE pi.tenant_id = $1 AND pi.id = $2 LIMIT 1`,
        [tenantId, alloc.physicalInventoryId],
      );
      const stockAfter = Number(piRows[0]?.quantity ?? take);
      const reservedAfter = Number(piRows[0]?.reservedQuantity ?? 0);
      const reservedBefore = reservedAfter + (releaseApplied ? take : 0);
      for (const [type, stockBefore] of [
        ['RELEASE', stockAfter],
        ['RESTORATION', stockAfter - take],
      ] as const) {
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
            reservation.variantId,
            reservation.warehouseId,
            take,
            stockBefore,
            stockAfter,
            reservedBefore,
            reservedAfter,
            type,
            reference,
            performedBy ?? null,
          ],
        );
      }
    }
    await restoreCostingConsumptionInTx(
      tx,
      tenantId,
      cycleId,
      claim.kind === 'line' ? 'ORDER_ITEM' : 'COMBO_COMPONENT',
      claim.holderId,
      qty,
      reference,
    );
    if (opts.finalSettle) {
      await markReservationInTx(
        tx,
        tenantId,
        claim.kind,
        reservation.id,
        ['CONSUMED'],
        'RESTORED',
      );
    }
    return { found: true, consumed: true, restoredQty };
  }

  return { found: true, consumed: false, restoredQty: 0 };
}

/** restoreReturnClaim twin. Returns physical shortfall. */
async function restoreReturnClaimInTx(
  tx: Tx,
  tenantId: string,
  claim: ReturnClaim,
  qty: number,
  damagedTake: number,
  cycleId: string | null,
  imEnabled: boolean,
  reference: string,
  performedBy?: string,
): Promise<{ physicalShortfall: number }> {
  if (qty <= 0) return { physicalShortfall: 0 };
  const product = claim.product;
  if (!product) return { physicalShortfall: 0 };
  const variantId = claim.variantId ?? undefined;
  const finalSettle = claim.remaining <= 0;

  if (damagedTake > 0) {
    await settleDamagedShareInTx(
      tx,
      tenantId,
      claim,
      damagedTake,
      reference,
      performedBy,
    );
  }

  const managedQty = Math.max(0, qty - claim.appliedManaged);
  claim.appliedManaged = Math.max(0, claim.appliedManaged - qty);
  if (isManaged(product)) {
    if (claim.deducted) {
      if (managedQty > 0) {
        await operateManagedInTx(tx, tenantId, 'add', {
          productId: claim.productId,
          variantId,
          quantity: managedQty,
          reference,
          performedBy: performedBy || 'system',
          ledgerType: 'RETURN',
          referenceType: 'RETURN',
        });
        await releaseHeldInTx(
          tx,
          tenantId,
          claim.productId,
          variantId,
          managedQty,
          reference,
          performedBy,
        );
      }
    } else if (claim.reserved) {
      if (managedQty > 0) {
        await operateManagedInTx(tx, tenantId, 'release', {
          productId: claim.productId,
          variantId,
          quantity: managedQty,
          reference,
          performedBy: performedBy || 'system',
          ledgerType: 'CANCEL_RELEASE',
        });
      }
    }
    if (finalSettle) await clearClaimFlagsInTx(tx, tenantId, claim);
  } else if (claim.deducted || claim.reserved) {
    await settleManagedWithoutRestoreInTx(
      tx,
      tenantId,
      claim,
      qty,
      reference,
      performedBy,
      finalSettle,
    );
  }

  let physicalShortfall = 0;
  if (cycleId && physicalRestoreApplies(product.availabilityMode, imEnabled)) {
    const outcome = await restorePhysicalForReturnLineInTx(
      tx,
      tenantId,
      claim,
      cycleId,
      qty,
      reference,
      performedBy,
      {
        skipQty: claim.settledGood + claim.appliedPhysical,
        skipReleaseQty: claim.settledTotal + claim.appliedPhysical,
        finalSettle,
      },
    );
    if (!outcome.found) {
      physicalShortfall = qty;
      logger.warn(
        `restoreReturnClaim: no physical reservation for ${claim.kind} ` +
          `${claim.holderId} in cycle ${cycleId} — ` +
          `${qty} unit(s) of ${claim.productId} could not be restored to physical stock`,
      );
    } else if (outcome.consumed) {
      physicalShortfall = Math.max(0, qty - outcome.restoredQty);
      if (physicalShortfall > 0) {
        logger.warn(
          `restoreReturnClaim: physical allocations covered ${outcome.restoredQty}/${qty} ` +
            `unit(s) of ${claim.productId} — ${physicalShortfall} unit(s) could not be restored`,
        );
      }
    }
  }
  return { physicalShortfall };
}

export interface RestoreForReturnItemsResult {
  restored: { productId: string; variantId: string | null; quantity: number }[];
  unrestored: {
    productId: string;
    variantId: string | null;
    quantity: number;
  }[];
}

/**
 * restoreForReturnItems SQL leaf. Joins the caller's
 * withTenant tx; locks the Order row FOR UPDATE first
 * (exactly-once serialisation, packet28-A precedent).
 * Cache invalidation is the owning closure's post-commit
 * job (see header).
 */
export async function restoreForReturnItemsInTx(
  tx: Tx,
  tenantId: string,
  params: {
    orderId: string;
    items: {
      productId: string;
      variantId?: string | null;
      quantity: number;
      damagedQuantity?: number;
    }[];
    returnId: string;
    performedBy?: string;
  },
): Promise<RestoreForReturnItemsResult> {
  const { orderId, items, returnId, performedBy } = params;
  const reference = `return-${returnId}`;

  const orderRows = await tx.query(
    `SELECT o.id AS id FROM "Order" AS o
     WHERE o.tenant_id = $1 AND o.id = $2 FOR UPDATE`,
    [tenantId, orderId],
  );
  if (orderRows.length === 0) return { restored: [], unrestored: [] };

  const { cycleId, activeCycleId } = await loadCycleId(tx, tenantId, orderId);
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

  const claimsByKey = new Map<string, ReturnClaim[]>();
  const allClaims: ReturnClaim[] = [];
  const pushClaim = (claim: ReturnClaim) => {
    allClaims.push(claim);
    const k = stockKeyOf(claim.productId, claim.variantId);
    const list = claimsByKey.get(k) ?? [];
    list.push(claim);
    claimsByKey.set(k, list);
  };
  for (const line of itemRows) {
    if (line.isManual || (!line.productId && !line.comboId)) continue;
    if (line.comboId) {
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
        [tenantId, line.id],
      );
      for (const snap of snapRows) {
        pushClaim({
          kind: 'snap',
          holderId: snap.id as string,
          orderId,
          productId: snap.productId as string,
          variantId: (snap.variantId as string | null) ?? null,
          product: productOf(snap),
          deducted: Boolean(snap.managedStockDeducted),
          reserved: Boolean(snap.managedStockReserved),
          totalQuantity: Number(snap.totalQuantity),
          remaining: Number(snap.totalQuantity),
          settledGood: 0,
          settledTotal: 0,
          appliedManaged: 0,
          appliedPhysical: 0,
        });
      }
      continue;
    }
    pushClaim({
      kind: 'line',
      holderId: line.id as string,
      orderId,
      productId: line.productId as string,
      variantId: (line.variantId as string | null) ?? null,
      product: productOf(line),
      deducted: Boolean(line.managedStockDeducted),
      reserved: Boolean(line.managedStockReserved),
      totalQuantity: Number(line.quantity),
      remaining: Number(line.quantity),
      settledGood: 0,
      settledTotal: 0,
      appliedManaged: 0,
      appliedPhysical: 0,
    });
  }

  // Cumulative settlement from EARLIER settled returns
  // (loadSettledReturns twin, excluding this return).
  const priorRows = await tx.query(
    `SELECT r.id AS id, r.items AS items FROM "Return" AS r
     WHERE r.tenant_id = $1 AND r."orderId" = $2
       AND r."stockReconciled" = true AND r.id <> $3
     ORDER BY r."createdAt" ASC, r.id ASC`,
    [tenantId, orderId, returnId],
  );
  for (const prior of priorRows) {
    const priorItems = Array.isArray(prior.items) ? (prior.items as Row[]) : [];
    for (const pItem of priorItems) {
      const pQty = Math.floor(Number(pItem?.quantity ?? 0) || 0);
      if (!pItem?.productId || !(pQty > 0)) continue;
      const pDamaged = Math.min(
        pQty,
        Math.max(0, Math.floor(Number(pItem?.damagedQuantity ?? 0) || 0)),
      );
      let pGoodLeft = pQty - pDamaged;
      let pWanted = pQty;
      const claims =
        claimsByKey.get(
          stockKeyOf(pItem.productId as string, pItem.variantId as string),
        ) ?? [];
      for (const claim of claims) {
        if (pWanted <= 0) break;
        const capacity = claim.totalQuantity - claim.settledTotal;
        if (capacity <= 0) continue;
        const take = Math.min(capacity, pWanted);
        const goodTake = Math.min(pGoodLeft, take);
        claim.settledGood += goodTake;
        claim.settledTotal += take;
        pGoodLeft -= goodTake;
        pWanted -= take;
      }
    }
  }
  for (const claim of allClaims) {
    claim.remaining = claim.totalQuantity - claim.settledTotal;
  }

  // This return's own already-applied movements
  // (loadOwnReturnApplied twin, retry resume).
  const ownApplied = new Map<string, { managed: number; physical: number }>();
  const bump = (
    productId: string,
    variantId: string | null,
    layer: 'managed' | 'physical',
    qty: number,
  ) => {
    if (!(qty > 0)) return;
    const k = stockKeyOf(productId, variantId);
    const cur = ownApplied.get(k) ?? { managed: 0, physical: 0 };
    cur[layer] += qty;
    ownApplied.set(k, cur);
  };
  const managedRows = await tx.query(
    `SELECT l."productId" AS "productId", l."variantId" AS "variantId",
            l.quantity AS quantity
     FROM "ManagedStockLedger" AS l
     WHERE l.tenant_id = $1 AND l."referenceType"::text = 'RETURN'
       AND l."referenceId" = $2 AND l.type::text = 'RETURN'
       AND l.direction::text = 'IN'`,
    [tenantId, reference],
  );
  for (const r of managedRows) {
    if (r.productId) {
      bump(
        r.productId as string,
        (r.variantId as string | null) ?? null,
        'managed',
        Number(r.quantity) || 0,
      );
    }
  }
  const physicalRows = await tx.query(
    `SELECT l."productId" AS "productId", l."variantId" AS "variantId",
            l.quantity AS quantity
     FROM "PhysicalInventoryLedger" AS l
     WHERE l.tenant_id = $1 AND l.reason = $2 AND l.type = 'RESTORATION'`,
    [tenantId, reference],
  );
  for (const r of physicalRows) {
    if (r.productId) {
      bump(
        r.productId as string,
        (r.variantId as string | null) ?? null,
        'physical',
        Number(r.quantity) || 0,
      );
    }
  }
  for (const [k, sums] of ownApplied) {
    const claims = claimsByKey.get(k) ?? [];
    let managedLeft = sums.managed;
    let physicalLeft = sums.physical;
    for (const claim of claims) {
      if (managedLeft <= 0 && physicalLeft <= 0) break;
      const capacity = Math.max(0, claim.totalQuantity - claim.settledTotal);
      const m = Math.min(capacity, managedLeft);
      claim.appliedManaged += m;
      managedLeft -= m;
      const p = Math.min(capacity, physicalLeft);
      claim.appliedPhysical += p;
      physicalLeft -= p;
    }
  }

  const restoredByKey = new Map<
    string,
    RestoreForReturnItemsResult['restored'][number]
  >();
  const unrestoredByKey = new Map<
    string,
    RestoreForReturnItemsResult['unrestored'][number]
  >();
  const agg = (
    map: Map<string, RestoreForReturnItemsResult['restored'][number]>,
    k: string,
    productId: string,
    variantId: string | null,
    qty: number,
  ) => {
    const cur = map.get(k) ?? { productId, variantId, quantity: 0 };
    cur.quantity += qty;
    map.set(k, cur);
  };

  for (const item of items ?? []) {
    const qty = Math.floor(Number(item?.quantity ?? 0));
    if (!item?.productId || !(qty > 0)) continue;
    const damaged = Math.min(
      qty,
      Math.max(0, Math.floor(Number(item?.damagedQuantity ?? 0) || 0)),
    );
    let goodLeft = qty - damaged;
    const k = stockKeyOf(item.productId, item.variantId);
    const claims = claimsByKey.get(k) ?? [];
    let wanted = qty;
    for (const claim of claims) {
      if (wanted <= 0) break;
      if (claim.remaining <= 0) continue;
      const take = Math.min(claim.remaining, wanted);
      claim.remaining -= take;
      wanted -= take;
      const goodTake = Math.min(goodLeft, take);
      goodLeft -= goodTake;
      const damagedTake = take - goodTake;
      if (goodTake > 0) {
        const { physicalShortfall } = await restoreReturnClaimInTx(
          tx,
          tenantId,
          claim,
          goodTake,
          damagedTake,
          cycleId,
          imEnabled,
          reference,
          performedBy,
        );
        const reallyRestored = goodTake - physicalShortfall;
        if (reallyRestored > 0) {
          agg(
            restoredByKey,
            k,
            item.productId,
            item.variantId ?? null,
            reallyRestored,
          );
        }
        if (physicalShortfall > 0) {
          agg(
            unrestoredByKey,
            k,
            item.productId,
            item.variantId ?? null,
            physicalShortfall,
          );
        }
      } else {
        await disarmClaimInTx(
          tx,
          tenantId,
          claim,
          damagedTake,
          reference,
          performedBy,
        );
      }
    }
    if (wanted > 0) {
      logger.warn(
        `Return ${returnId}: ${wanted} unit(s) of product ${item.productId} exceed the order quantity — skipped (never over-restore)`,
      );
    }
  }

  if (
    activeCycleId &&
    allClaims.length > 0 &&
    allClaims.every((c) => c.remaining <= 0)
  ) {
    await tx.query(
      `UPDATE "OrderStockCycle" AS c
       SET status = 'TERMINATED', "updatedAt" = ${NOW_UTC}
       WHERE c.tenant_id = $1 AND c.id = $2 AND c.status = 'ACTIVE'
       RETURNING c.id AS id`,
      [tenantId, activeCycleId],
    );
    logger.log(
      `Cycle ${activeCycleId} TERMINATED for return ${returnId} (full coverage)`,
    );
  }

  return {
    restored: [...restoredByKey.values()],
    unrestored: [...unrestoredByKey.values()],
  };
}

/** restoreManagedStock twin (RTN claim-aware, no held release). */
async function restoreManagedStockRtnInTx(
  tx: Tx,
  tenantId: string,
  product: ProductRow,
  variantId: string | undefined,
  quantity: number,
  reference: string,
  performedBy: string | undefined,
  claim: { deducted: boolean; reserved: boolean },
): Promise<void> {
  if (!isManaged(product)) {
    if (claim.deducted) {
      await releaseHeldInTx(
        tx,
        tenantId,
        product.id,
        variantId,
        quantity,
        reference,
        performedBy,
      );
    } else if (claim.reserved) {
      try {
        await operateManagedInTx(tx, tenantId, 'release', {
          productId: product.id,
          variantId,
          quantity,
          reference,
          performedBy: performedBy || 'system',
          ledgerType: 'CANCEL_RELEASE',
        });
      } catch (e) {
        const code = (e as { code?: string })?.code;
        if (code && /^[0-9A-Z]{5}$/.test(code)) throw e;
        logger.warn(
          `RTN managed claim settle skipped (${product.id}): ${(e as Error).message}`,
        );
      }
    }
    return;
  }
  if (claim.deducted) {
    await operateManagedInTx(tx, tenantId, 'add', {
      productId: product.id,
      variantId,
      quantity,
      reference,
      ledgerType: 'RETURN',
      referenceType: 'RETURN',
      performedBy: performedBy || 'system',
    });
  } else if (claim.reserved) {
    await operateManagedInTx(tx, tenantId, 'release', {
      productId: product.id,
      variantId,
      quantity,
      reference,
      ledgerType: 'CANCEL_RELEASE',
      referenceType: 'ORDER',
      performedBy: performedBy || 'system',
    });
  }
}

/** restorePhysicalStock twin (RTN reservation-aware, honest). */
async function restorePhysicalStockRtnInTx(
  tx: Tx,
  tenantId: string,
  product: ProductRow,
  variantId: string | undefined,
  quantity: number,
  sourceWarehouseId: string | null | undefined,
  imEnabled: boolean,
  reference: string,
  performedBy: string | undefined,
  ctx: {
    cycleId: string | null;
    kind: 'line' | 'snap';
    referenceId: string | null;
    claim: { deducted: boolean; reserved: boolean };
  },
): Promise<{ outcome: 'ok' | 'not-required' | 'failed'; reason?: string }> {
  if (!physicalRestoreApplies(product.availabilityMode, imEnabled)) {
    return { outcome: 'not-required' };
  }
  const { cycleId, referenceId } = ctx;

  if (cycleId && referenceId) {
    const reservation = await loadReservationInTx(
      tx,
      tenantId,
      ctx.kind,
      referenceId,
      cycleId,
    );
    if (reservation) {
      if (
        reservation.status === 'RESTORED' ||
        reservation.status === 'RELEASED'
      ) {
        return { outcome: 'ok' };
      }
      if (reservation.status === 'ACTIVE') {
        let budget = quantity;
        for (const alloc of reservation.allocations) {
          if (budget <= 0) break;
          const take = Math.min(alloc.quantity, budget);
          if (take <= 0) continue;
          if (
            await decrementReservedInTx(
              tx,
              tenantId,
              alloc.physicalInventoryId,
              take,
            )
          ) {
            budget -= take;
          }
        }
        return { outcome: 'ok' };
      }
      // CONSUMED: restore into allocation warehouses.
      const piIds = reservation.allocations.map((a) => a.physicalInventoryId);
      const warehouseByPi = new Map<string, string>();
      if (piIds.length > 0) {
        const piRows = await tx.query(
          `SELECT pi.id AS id, pi."warehouseId" AS "warehouseId"
           FROM "PhysicalInventory" AS pi
           WHERE pi.tenant_id = $1 AND pi.id = ANY($2::text[])`,
          [tenantId, piIds],
        );
        for (const r of piRows) {
          warehouseByPi.set(r.id as string, r.warehouseId as string);
        }
      }
      let remaining = quantity;
      for (const alloc of reservation.allocations) {
        if (remaining <= 0) break;
        const take = Math.min(alloc.quantity, remaining);
        if (take <= 0) continue;
        remaining -= take;
        await operatePhysicalInTx(tx, tenantId, 'add', {
          productId: product.id,
          variantId,
          warehouseId:
            warehouseByPi.get(alloc.physicalInventoryId) ??
            reservation.warehouseId,
          quantity: take,
          reference,
          ledgerType: 'RESTORATION',
          referenceType: 'RETURN',
          performedBy: performedBy || 'system',
        });
      }
      if (remaining > 0) {
        return {
          outcome: 'failed',
          reason:
            `physical allocations cover ${quantity - remaining}/${quantity} unit(s); ` +
            `${remaining} unit(s) have no allocation to restore into`,
        };
      }
      return { outcome: 'ok' };
    }

    const consumption = await tx.query(
      `SELECT c.id AS id FROM "CostingLotConsumption" AS c
       WHERE c.tenant_id = $1 AND c."cycleId" = $2
         AND c."referenceType" = $3 AND c."referenceId" = $4
         AND c.type = 'FULFILLMENT'
       LIMIT 1`,
      [
        tenantId,
        cycleId,
        ctx.kind === 'line' ? 'ORDER_ITEM' : 'COMBO_COMPONENT',
        referenceId,
      ],
    );
    if (consumption.length > 0) {
      return {
        outcome: 'failed',
        reason:
          'physical stock was deducted (costing consumption exists) but the ' +
          'physical reservation is missing — cannot restore without it',
      };
    }
    return { outcome: 'not-required' };
  }

  if (!ctx.claim.deducted) return { outcome: 'not-required' };
  const warehouseId = sourceWarehouseId ?? product.warehouseId;
  if (!warehouseId) {
    return {
      outcome: 'failed',
      reason: 'no warehouse resolvable for the physical restore',
    };
  }
  await operatePhysicalInTx(tx, tenantId, 'add', {
    productId: product.id,
    variantId,
    warehouseId,
    quantity,
    reference,
    ledgerType: 'RESTORATION',
    referenceType: 'RETURN',
    performedBy: performedBy || 'system',
  });
  return { outcome: 'ok' };
}

export interface RestoreForReturnOrderResult {
  restored: boolean;
  alreadyRestored?: boolean;
  reason?: string;
}

/**
 * restoreForReturnOrder SQL leaf. Joins the caller's
 * withTenant tx; locks the RTN Order row FOR UPDATE first
 * so the stockRestored check/set is exactly-once. Cache
 * invalidation is the owning closure's post-commit job.
 */
export async function restoreForReturnOrderInTx(
  tx: Tx,
  tenantId: string,
  params: {
    rtnOrderId: string;
    performedBy?: string;
    damageByKey?: Map<string, number>;
  },
): Promise<RestoreForReturnOrderResult> {
  const { rtnOrderId, performedBy, damageByKey } = params;

  const rtnRows = await tx.query(
    `SELECT o.id AS id, o.kind::text AS kind,
            o."displayId" AS "displayId",
            o."returnOfOrderId" AS "returnOfOrderId",
            o."stockRestored" AS "stockRestored"
     FROM "Order" AS o
     WHERE o.tenant_id = $1 AND o.id = $2 FOR UPDATE`,
    [tenantId, rtnOrderId],
  );
  const rtn = rtnRows[0];
  if (!rtn || rtn.kind !== 'RETURN') {
    throw new BadRequestException('Return order not found');
  }
  if (rtn.stockRestored) return { restored: false, alreadyRestored: true };

  const imEnabled = await isInventoryManagementEnabledInTx(tx, tenantId);
  const reference = `RTN RESTORE: ${rtn.displayId}`;
  const originalId = (rtn.returnOfOrderId as string | null) ?? null;
  const { cycleId } = originalId
    ? await loadCycleId(tx, tenantId, originalId)
    : { cycleId: null };

  const itemRows = await tx.query(
    `SELECT i.id AS id, i."productId" AS "productId",
            i."variantId" AS "variantId", i."comboId" AS "comboId",
            i.quantity AS quantity, i."isManual" AS "isManual",
            i."sourceWarehouseId" AS "sourceWarehouseId",
            i."sourceOrderItemId" AS "sourceOrderItemId",
            ${PRODUCT_COLS}
     FROM "OrderItem" AS i
     LEFT JOIN "Product" AS p
       ON p.tenant_id = $1 AND p.id = i."productId"
     WHERE i.tenant_id = $1 AND i."orderId" = $2
     ORDER BY i."createdAt" ASC, i.id ASC`,
    [tenantId, rtnOrderId],
  );

  const failures: string[] = [];
  for (const item of itemRows) {
    if (item.isManual || (!item.productId && !item.comboId)) continue;
    const sourceOrderItemId = (item.sourceOrderItemId as string | null) ?? null;

    let lineClaim = { deducted: true, reserved: false };
    if (sourceOrderItemId) {
      const origRows = await tx.query(
        `SELECT i."managedStockDeducted" AS "managedStockDeducted",
                i."managedStockReserved" AS "managedStockReserved"
         FROM "OrderItem" AS i
         WHERE i.tenant_id = $1 AND i.id = $2 LIMIT 1`,
        [tenantId, sourceOrderItemId],
      );
      if (origRows[0]) {
        lineClaim = {
          deducted: Boolean(origRows[0].managedStockDeducted),
          reserved: Boolean(origRows[0].managedStockReserved),
        };
      }
    }
    const origSnapRows = sourceOrderItemId
      ? await tx.query(
          `SELECT s.id AS id, s."productId" AS "productId",
                  s."variantId" AS "variantId",
                  s."unitQuantity" AS "unitQuantity",
                  s."managedStockReserved" AS "managedStockReserved",
                  s."managedStockDeducted" AS "managedStockDeducted"
           FROM "OrderItemComboComponent" AS s
           WHERE s.tenant_id = $1 AND s."orderItemId" = $2
           ORDER BY s."createdAt" ASC, s.id ASC`,
          [tenantId, sourceOrderItemId],
        )
      : [];

    if (item.comboId) {
      const snapRows = await tx.query(
        `SELECT s.id AS id, s."productId" AS "productId",
                s."variantId" AS "variantId",
                s."totalQuantity" AS "totalQuantity",
                ${PRODUCT_COLS}
         FROM "OrderItemComboComponent" AS s
         LEFT JOIN "Product" AS p
           ON p.tenant_id = $1 AND p.id = s."productId"
         WHERE s.tenant_id = $1 AND s."orderItemId" = $2
         ORDER BY s."createdAt" ASC, s.id ASC`,
        [tenantId, item.id],
      );
      for (const snap of snapRows) {
        const totalQuantity = Number(snap.totalQuantity);
        const damaged = Math.min(
          totalQuantity,
          Math.max(
            0,
            damageByKey?.get(
              stockKeyOf(snap.productId as string, snap.variantId as string),
            ) ?? 0,
          ),
        );
        const good = totalQuantity - damaged;
        if (good <= 0) continue;
        const product = productOf(snap);
        if (!product) continue;
        const origSnap = origSnapRows.find(
          (s) =>
            s.productId === snap.productId &&
            ((s.variantId as string | null) ?? null) ===
              ((snap.variantId as string | null) ?? null),
        );
        const snapClaim = origSnap
          ? {
              deducted: Boolean(origSnap.managedStockDeducted),
              reserved: Boolean(origSnap.managedStockReserved),
            }
          : lineClaim;
        await restoreManagedStockRtnInTx(
          tx,
          tenantId,
          product,
          (snap.variantId as string | null) ?? undefined,
          good,
          reference,
          performedBy,
          snapClaim,
        );
        const leg = await restorePhysicalStockRtnInTx(
          tx,
          tenantId,
          product,
          (snap.variantId as string | null) ?? undefined,
          good,
          (item.sourceWarehouseId as string | null) ?? null,
          imEnabled,
          reference,
          performedBy,
          {
            cycleId,
            kind: 'snap',
            referenceId: (origSnap?.id as string | undefined) ?? null,
            claim: snapClaim,
          },
        );
        if (leg.outcome === 'failed') {
          failures.push(`${product.name ?? snap.productId}: ${leg.reason}`);
        }
      }
      continue;
    }

    const product = productOf(item);
    if (!product) continue;
    const quantity = Number(item.quantity);
    const damaged = Math.min(
      quantity,
      Math.max(
        0,
        damageByKey?.get(
          stockKeyOf(item.productId as string, item.variantId as string),
        ) ?? 0,
      ),
    );
    const good = quantity - damaged;
    if (good <= 0) continue;
    await restoreManagedStockRtnInTx(
      tx,
      tenantId,
      product,
      (item.variantId as string | null) ?? undefined,
      good,
      reference,
      performedBy,
      lineClaim,
    );
    const leg = await restorePhysicalStockRtnInTx(
      tx,
      tenantId,
      product,
      (item.variantId as string | null) ?? undefined,
      good,
      (item.sourceWarehouseId as string | null) ?? null,
      imEnabled,
      reference,
      performedBy,
      {
        cycleId,
        kind: 'line',
        referenceId: sourceOrderItemId,
        claim: lineClaim,
      },
    );
    if (leg.outcome === 'failed') {
      failures.push(`${product.name ?? item.productId}: ${leg.reason}`);
    }
  }

  // Costing-lot restoration (restoreCostingLotsForRtn twin).
  if (originalId && cycleId) {
    const returnReferenceId = `rtn-${rtnOrderId}`;
    for (const item of itemRows) {
      const sourceOrderItemId =
        (item.sourceOrderItemId as string | null) ?? null;
      if (!sourceOrderItemId) continue;
      if (item.comboId) {
        const origSnapRows = await tx.query(
          `SELECT s.id AS id, s."productId" AS "productId",
                  s."variantId" AS "variantId",
                  s."unitQuantity" AS "unitQuantity"
           FROM "OrderItemComboComponent" AS s
           WHERE s.tenant_id = $1 AND s."orderItemId" = $2
           ORDER BY s."createdAt" ASC, s.id ASC`,
          [tenantId, sourceOrderItemId],
        );
        for (const snap of origSnapRows) {
          const wantedTotal = Number(snap.unitQuantity) * Number(item.quantity);
          const damaged = Math.min(
            wantedTotal,
            Math.max(
              0,
              damageByKey?.get(
                stockKeyOf(snap.productId as string, snap.variantId as string),
              ) ?? 0,
            ),
          );
          await restoreCostingConsumptionInTx(
            tx,
            tenantId,
            cycleId,
            'COMBO_COMPONENT',
            snap.id as string,
            wantedTotal - damaged,
            returnReferenceId,
          );
        }
        continue;
      }
      const quantity = Number(item.quantity);
      const damaged = Math.min(
        quantity,
        Math.max(
          0,
          damageByKey?.get(
            stockKeyOf(item.productId as string, item.variantId as string),
          ) ?? 0,
        ),
      );
      await restoreCostingConsumptionInTx(
        tx,
        tenantId,
        cycleId,
        'ORDER_ITEM',
        sourceOrderItemId,
        quantity - damaged,
        returnReferenceId,
      );
    }
  }

  if (failures.length > 0) {
    logger.warn(
      `RTN ${rtn.displayId}: stock restore incomplete — ${failures.join('; ')}`,
    );
    return { restored: false, reason: failures.join('; ') };
  }

  const claimed = await tx.query(
    `UPDATE "Order" AS o
     SET "stockRestored" = true, "updatedAt" = ${NOW_UTC}
     WHERE o.tenant_id = $1 AND o.id = $2 AND o."stockRestored" = false
     RETURNING o.id AS id`,
    [tenantId, rtnOrderId],
  );
  if (claimed.length === 0) return { restored: false, alreadyRestored: true };
  return { restored: true };
}

export interface RtnFinalizePartialDamageContext {
  mode: 'PARTIAL' | 'FULL';
  dispatchId: string;
  expectedDispatchStatus: string;
  orderId: string;
  orderStatusName: string;
  rtnId: string | null;
  consignmentId: string | null;
  courier: string;
  actorEmail: string;
  damageItems?: DamageRequestItem[];
}

export type RtnFinalizePartialDamageOutcome =
  | { raced: true; dispatchStatus: string; orderStatus: string }
  | {
      raced: false;
      rtnDisplayId: string | null;
      rtnStatus: 'Returned' | null;
      orderStatus: string;
      restoredItems: {
        productId: string;
        variantId: string | null;
        quantity: number;
        damagedQuantity?: number;
      }[];
    };

export class RtnFinalizePartialDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async write<T>(
    tenantId: string,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.database.withTenant(tenantId, fn, MONEY_OPTIONS);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === '23505')
        throw codedError('P2002', 'Unique constraint failed (Rtn)');
      if (code === '23503')
        throw codedError('P2003', 'Foreign key constraint failed (Rtn)');
      throw err;
    }
  }

  /** appendOrderTimeline SQL twin (no recognition leg here). */
  private async appendTimeline(
    tx: Tx,
    tenantId: string,
    orderId: string,
    entries: Row[],
  ): Promise<void> {
    if (entries.length === 0) return;
    await tx.query(
      `UPDATE "Order" AS o
       SET timeline = COALESCE(o.timeline, '[]'::jsonb) || $3::jsonb,
           "updatedAt" = ${NOW_UTC}
       WHERE o.tenant_id = $1 AND o.id = $2`,
      [tenantId, orderId, JSON.stringify(entries)],
    );
  }

  private async statusIdByName(
    tx: Tx,
    tenantId: string,
    name: string,
  ): Promise<string> {
    const rows = await tx.query(
      `SELECT s.id AS id FROM "OrderStatus" AS s
       WHERE s.tenant_id = $1 AND s.name = $2 LIMIT 1`,
      [tenantId, name],
    );
    if (!rows[0]) throw new Error('Order status configuration is incomplete');
    return rows[0].id as string;
  }

  /**
   * finalizeDispatchReturn partial / full-damage whole tx.
   * Pre-tx eligibility stays shared in RtnService; every
   * in-tx leg of the Prisma branch is twinned here.
   */
  async finalizePartialDamage(
    tenantId: string,
    ctx: RtnFinalizePartialDamageContext,
  ): Promise<RtnFinalizePartialDamageOutcome> {
    return this.write(tenantId, async (tx) => {
      const claim = await tx.query(
        `UPDATE "Dispatch" AS d
         SET status = 'RETURNED'::"DispatchStatus",
             "deliveredAt" = NULL, "updatedAt" = ${NOW_UTC}
         WHERE d.tenant_id = $1 AND d.id = $2 AND d.status::text = $3
         RETURNING d.id AS id`,
        [tenantId, ctx.dispatchId, ctx.expectedDispatchStatus],
      );
      if (claim.length === 0) {
        const cur = await tx.query(
          `SELECT d.status::text AS status FROM "Dispatch" AS d
           WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, ctx.dispatchId],
        );
        const ord = await tx.query(
          `SELECT s.name AS name FROM "Order" AS o
           JOIN "OrderStatus" AS s
             ON s.tenant_id = $1 AND s.id = o."statusId"
           WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
          [tenantId, ctx.orderId],
        );
        return {
          raced: true as const,
          dispatchStatus: (cur[0]?.status as string) ?? 'RETURNED',
          orderStatus: (ord[0]?.name as string) ?? 'Unknown',
        };
      }

      const now = new Date().toISOString();
      const returnedId = await this.statusIdByName(tx, tenantId, 'Returned');

      if (ctx.mode === 'PARTIAL') {
        if (!ctx.rtnId) throw new NotFoundException('Order not found');
        const rtnRows = await tx.query(
          `SELECT o.id AS id, o."displayId" AS "displayId",
                  s.name AS "statusName"
           FROM "Order" AS o
           JOIN "OrderStatus" AS s
             ON s.tenant_id = $1 AND s.id = o."statusId"
           WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
          [tenantId, ctx.rtnId],
        );
        const rtn = rtnRows[0];
        if (!rtn || rtn.statusName !== 'Return Pending') {
          throw new BadRequestException(
            'The Return Order is not in a returnable state.',
          );
        }
        const rtnItems = await tx.query(
          `SELECT i."productId" AS "productId",
                  i."variantId" AS "variantId", i.quantity AS quantity,
                  i."sourceWarehouseId" AS "sourceWarehouseId"
           FROM "OrderItem" AS i
           WHERE i.tenant_id = $1 AND i."orderId" = $2
           ORDER BY i."createdAt" ASC, i.id ASC`,
          [tenantId, ctx.rtnId],
        );
        const settlementItems: SettlementItem[] = rtnItems.map((i) => ({
          productId: (i.productId as string | null) ?? null,
          variantId: (i.variantId as string | null) ?? null,
          quantity: Number(i.quantity),
          sourceWarehouseId: (i.sourceWarehouseId as string | null) ?? null,
        }));

        const damageByKey = buildDamageMapSql(ctx.damageItems, settlementItems);
        if (damageByKey.size > 0) {
          await persistDispatchDamageInTx(tx, tenantId, {
            orderId: ctx.orderId,
            consignmentId: ctx.consignmentId,
            courier: ctx.courier,
            type: 'PARTIAL',
            settlementItems,
            damageByKey,
            actorEmail: ctx.actorEmail,
            nowIso: now,
          });
        }

        const restoreResult = await restoreForReturnOrderInTx(tx, tenantId, {
          rtnOrderId: ctx.rtnId,
          performedBy: ctx.actorEmail,
          damageByKey,
        });
        if (!restoreResult.restored && !restoreResult.alreadyRestored) {
          throw new BadRequestException(
            `Returned quantities could not be fully restored to stock: ` +
              `${restoreResult.reason ?? 'unknown stock restore failure'}. ` +
              `Nothing was settled — fix the stock data and retry.`,
          );
        }

        await tx.query(
          `UPDATE "Order" AS o
           SET "statusId" = $3, "returnedAt" = $4::timestamp,
               "updatedAt" = ${NOW_UTC}
           WHERE o.tenant_id = $1 AND o.id = $2`,
          [tenantId, ctx.rtnId, returnedId, now.replace('Z', '')],
        );
        await this.appendTimeline(tx, tenantId, ctx.rtnId, [
          {
            status: 'Returned',
            oldStatus: 'Return Pending',
            timestamp: now,
            note: `Return confirmed via dispatch ${ctx.consignmentId}; returned quantities restored to stock.`,
            performedBy: ctx.actorEmail,
          },
        ]);

        const originalRows = await tx.query(
          `SELECT s.name AS name FROM "Order" AS o
           JOIN "OrderStatus" AS s
             ON s.tenant_id = $1 AND s.id = o."statusId"
           WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
          [tenantId, ctx.orderId],
        );
        if (originalRows[0]) {
          await this.appendTimeline(tx, tenantId, ctx.orderId, [
            {
              status: originalRows[0].name,
              oldStatus: originalRows[0].name,
              timestamp: now,
              note: `Return Order ${rtn.displayId} marked Returned — returned quantities restored to stock.`,
              performedBy: ctx.actorEmail,
            },
          ]);
        }

        return {
          raced: false as const,
          rtnDisplayId: rtn.displayId as string,
          rtnStatus: 'Returned' as const,
          orderStatus: 'Delivered',
          restoredItems: settlementItems.map((item) => {
            const damaged = Math.min(
              item.quantity,
              damageByKey.get(
                stockKeyOf(item.productId ?? '', item.variantId),
              ) ?? 0,
            );
            return {
              productId: item.productId ?? '',
              variantId: item.variantId ?? null,
              quantity: item.quantity - damaged,
              ...(damaged > 0 ? { damagedQuantity: damaged } : {}),
            };
          }),
        };
      }

      // FULL with damage (heal step first, Prisma order).
      let fromStatus = ctx.orderStatusName;
      if (ctx.orderStatusName !== 'Return Pending') {
        const returnPendingId = await this.statusIdByName(
          tx,
          tenantId,
          'Return Pending',
        );
        await tx.query(
          `UPDATE "Order" AS o
           SET "statusId" = $3, "updatedAt" = ${NOW_UTC}
           WHERE o.tenant_id = $1 AND o.id = $2`,
          [tenantId, ctx.orderId, returnPendingId],
        );
        await this.appendTimeline(tx, tenantId, ctx.orderId, [
          {
            status: 'Return Pending',
            oldStatus: ctx.orderStatusName,
            timestamp: now,
            note: `Return initiated via dispatch ${ctx.consignmentId}.`,
            performedBy: ctx.actorEmail,
          },
        ]);
        fromStatus = 'Return Pending';
      }

      const fullItemRows = await tx.query(
        `SELECT i."productId" AS "productId",
                i."variantId" AS "variantId", i.quantity AS quantity,
                i."sourceWarehouseId" AS "sourceWarehouseId"
         FROM "OrderItem" AS i
         WHERE i.tenant_id = $1 AND i."orderId" = $2
         ORDER BY i."createdAt" ASC, i.id ASC`,
        [tenantId, ctx.orderId],
      );
      const fullItems: SettlementItem[] = fullItemRows.map((i) => ({
        productId: (i.productId as string | null) ?? null,
        variantId: (i.variantId as string | null) ?? null,
        quantity: Number(i.quantity),
        sourceWarehouseId: (i.sourceWarehouseId as string | null) ?? null,
      }));

      const damageByKey = buildDamageMapSql(ctx.damageItems, fullItems);
      if (damageByKey.size > 0) {
        const damageReturn = await persistDispatchDamageInTx(tx, tenantId, {
          orderId: ctx.orderId,
          consignmentId: ctx.consignmentId,
          courier: ctx.courier,
          type: 'FULL',
          settlementItems: fullItems,
          damageByKey,
          actorEmail: ctx.actorEmail,
          nowIso: now,
        });
        await restoreForReturnItemsInTx(tx, tenantId, {
          orderId: ctx.orderId,
          items: fullItems.map((it) => ({
            productId: it.productId ?? '',
            variantId: it.variantId ?? null,
            quantity: it.quantity,
            damagedQuantity:
              damageByKey.get(stockKeyOf(it.productId ?? '', it.variantId)) ??
              0,
          })),
          returnId: damageReturn.id,
          performedBy: ctx.actorEmail,
        });
      } else {
        // Unreachable via service selection (FULL here means
        // hasDamage); kept for Prisma-branch parity.
        await restoreForOrderInTx(tx, tenantId, {
          orderId: ctx.orderId,
          referencePrefix: 'return',
          performedBy: ctx.actorEmail,
        });
      }

      await tx.query(
        `UPDATE "Order" AS o
         SET "statusId" = $3, "updatedAt" = ${NOW_UTC}
         WHERE o.tenant_id = $1 AND o.id = $2`,
        [tenantId, ctx.orderId, returnedId],
      );
      await this.appendTimeline(tx, tenantId, ctx.orderId, [
        {
          status: 'Return Pending',
          oldStatus: ctx.orderStatusName,
          timestamp: now,
          note: `Return initiated via dispatch ${ctx.consignmentId}.`,
          performedBy: ctx.actorEmail,
        },
        {
          status: 'Returned',
          oldStatus: fromStatus,
          timestamp: now,
          note: `Return confirmed via dispatch ${ctx.consignmentId}; stock restored.`,
          performedBy: ctx.actorEmail,
        },
      ]);

      return {
        raced: false as const,
        rtnDisplayId: null,
        rtnStatus: null,
        orderStatus: 'Returned',
        restoredItems: fullItems.map((item) => {
          const damaged =
            damageByKey.get(stockKeyOf(item.productId ?? '', item.variantId)) ??
            0;
          return {
            productId: item.productId ?? '',
            variantId: item.variantId ?? null,
            quantity: item.quantity - damaged,
            ...(damaged > 0 ? { damagedQuantity: damaged } : {}),
          };
        }),
      };
    });
  }
}
