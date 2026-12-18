import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import type { DatabaseService } from '../database/database.service';
import {
  money,
  mulMoney,
  roundMoney,
  moneyToString,
} from '../common/finance/money';

/**
 * Packet23 batch A — stock/inventory HARDER writes, dual-path
 * flag OFF (fail-to-Prisma), granular keys (never coarse .writes):
 *   stock.managed-operate      operate() STANDALONE (no caller tx)
 *   stock.physical-operate     operatePhysical() STANDALONE
 *   stock.physical-bulk-adjust bulkAdjustPhysical() (own closure)
 *   stock.physical-reservation reserve/release/fulfill allocated
 *                              STANDALONE forms
 *   stock.costing-fifo         consumeFIFO(+Aggregated) /
 *                              restoreForReturn / adjustment lot
 *                              create+deduct STANDALONE forms
 * Inventory closures (adjust/transfer/physical-adjust) live in
 * inventory-write-drizzle.repository.ts and reuse the *InTx legs
 * exported here — one SQL engine, never split across pools.
 *
 * PINNED on Prisma (refused, documented): every form carrying a
 * caller Prisma tx (orders/GRN/returns/courier closures own those
 * txs — converting the leg alone would split exactly-once across
 * pools), cancel-return-stock + order-stock-deduct (all legs take
 * caller tx), stock-reconciliation heal (drives order-deduct /
 * cancel-return inside its tx), GRN/shortClose/cancel (purchases).
 * Those convert only with their owning closure packet.
 *
 * SQL-first: parameterized pure SQL on tx.query, tenant_id = $1 on
 * every table/join (defence-in-depth over RLS + withTenant
 * tx-local set_config), FOR UPDATE lock order identical to Prisma
 * (products then variants, id order; FIFO lots receivedAt/
 * createdAt/id, never SKIP LOCKED). Serializable closures keep
 * Serializable + whole-tx retry on 40001/40P01 (Prisma P2034
 * equivalent), max 3 attempts, exactly as Prisma paths.
 *
 * Money (DEC-13/#32): unitCost arrives as JS number at the DTO
 * edge; exact decimal via String(), bignumber arithmetic,
 * roundMoney ONCE (HALF_UP 2dp) at persist. totalCost =
 * roundMoney(unitCostExact * qty) — rounding once, never
 * round-then-multiply. Pinned divergence vs Prisma float path:
 * 1.005-class unit costs persist exact 1.01 vs float 1.00.
 *
 * Hardening divergences (asserted in golden): standalone
 * release/fulfill allocated + transfer + physical-adjust costing
 * legs were autocommitted multi-statement sequences on Prisma;
 * here each closure is ONE withTenant tx (atomic). Cross-tenant
 * ids read as not-found (explicit tenant predicate) instead of
 * relying on RLS alone.
 */

export type StockTx = {
  query: (sql: string, params?: unknown[]) => Promise<Row[]>;
};
type Row = Record<string, unknown>;

export interface StockTarget {
  productId: string;
  variantId: string | null;
  qty: number;
}
export interface PhysicalTarget {
  productId: string;
  variantId?: string | null;
  warehouseId: string;
  qty: number;
  binLocationId?: string;
}
export interface PhysicalSnapshot {
  physicalInventoryId: string;
  productId: string;
  variantId: string | null;
  binLocationId: string | null;
  before: { quantity: number; reservedQuantity: number };
  after: { quantity: number; reservedQuantity: number } | null;
  moved: number;
}
export interface StockOpParams {
  productId?: string;
  variantId?: string;
  comboId?: string;
  comboSelection?: Record<string, string>;
  quantity: number;
  reference: string;
  performedBy?: string;
  unitCost?: number;
  warehouseId?: string;
  ledgerType?: string;
  binLocationId?: string;
  referenceType?: string;
  referenceId?: string;
  skipCostingLotDeduct?: boolean;
  consumesReservation?: boolean;
}

/** Same shape/fields as CostingLotService's error (no import cycle). */
export class StockCostingShortfallError extends BadRequestException {
  readonly productId: string;
  readonly variantId: string | null;
  readonly warehouseId: string;
  readonly requested: number;
  readonly consumed: number;
  readonly shortfall: number;
  readonly referenceType: string;
  readonly referenceId: string;
  constructor(d: {
    productId: string;
    variantId: string | null;
    warehouseId: string;
    requested: number;
    consumed: number;
    shortfall: number;
    referenceType: string;
    referenceId: string;
  }) {
    super(
      `Insufficient costing lots for product ${d.productId}` +
        `${d.variantId ? ` variant ${d.variantId}` : ''} at warehouse ${d.warehouseId}: ` +
        `requested ${d.requested}, costed ${d.consumed}, ` +
        `${d.shortfall} unit(s) have no cost basis. ` +
        `Reference ${d.referenceType}:${d.referenceId}. ` +
        `Receive or re-cost the missing quantity before moving stock.`,
    );
    this.name = 'CostingLotShortfallError';
    Object.assign(this, d);
    this.productId = d.productId;
    this.variantId = d.variantId;
    this.warehouseId = d.warehouseId;
    this.requested = d.requested;
    this.consumed = d.consumed;
    this.shortfall = d.shortfall;
    this.referenceType = d.referenceType;
    this.referenceId = d.referenceId;
  }
}

const WRITE = { accessMode: 'read-write', operationClass: 'write' } as const;
const WRITE_SER = { ...WRITE, isolationLevel: 'serializable' } as const;
const logger = new Logger('StockWriteDrizzleRepository');

/** Whole-tx retry on serialization/deadlock (Prisma P2034 twin). */
export async function withSerializableRetry<T>(
  fn: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if ((code === '40001' || code === '40P01') && attempt < 3) continue;
      throw err;
    }
  }
}

/** Exact persisted money string: roundMoney once, HALF_UP 2dp. */
export function exactUnitCost(unitCost: number): string {
  return moneyToString(roundMoney(money(String(unitCost))));
}
export function exactTotalCost(unitCost: number, qty: number): string {
  return moneyToString(
    roundMoney(mulMoney(money(String(unitCost)), String(qty))),
  );
}

/* ---------------- shared legs (converted closures only) ---------------- */

export async function resolveTargetsInTx(
  tx: StockTx,
  tenantId: string,
  params: StockOpParams,
): Promise<StockTarget[]> {
  if (params.comboId) {
    const combos = await tx.query(
      `SELECT c.id FROM "Combo" c WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
      [tenantId, params.comboId],
    );
    if (combos.length === 0)
      throw new NotFoundException(`Combo ${params.comboId} not found`);
    const items = await tx.query(
      `SELECT ci."productId" AS "productId", ci."variantId" AS "variantId", ci.quantity
       FROM "ComboItem" ci WHERE ci.tenant_id = $1 AND ci."comboId" = $2
       ORDER BY ci.id ASC`,
      [tenantId, params.comboId],
    );
    return items.map((ci) => ({
      productId: ci.productId as string,
      variantId:
        (ci.variantId as string | null) ||
        params.comboSelection?.[ci.productId as string] ||
        null,
      qty: Number(ci.quantity) * params.quantity,
    }));
  }
  if (params.variantId) {
    const v = await tx.query(
      `SELECT v."productId" AS "productId" FROM "ProductVariant" v
       WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1`,
      [tenantId, params.variantId],
    );
    if (v.length === 0)
      throw new NotFoundException(`Variant ${params.variantId} not found`);
    return [
      {
        productId: v[0].productId as string,
        variantId: params.variantId,
        qty: params.quantity,
      },
    ];
  }
  if (params.productId) {
    return [
      { productId: params.productId, variantId: null, qty: params.quantity },
    ];
  }
  throw new BadRequestException('productId, variantId, or comboId required');
}

async function lockRowsInTx(
  tx: StockTx,
  tenantId: string,
  targets: StockTarget[],
): Promise<void> {
  const productIds = [...new Set(targets.map((t) => t.productId))].sort();
  const variantIds = [
    ...new Set(targets.filter((t) => t.variantId).map((t) => t.variantId!)),
  ].sort();
  if (productIds.length > 0) {
    await tx.query(
      `SELECT p.id FROM "Product" p WHERE p.tenant_id = $1 AND p.id = ANY($2)
       ORDER BY p.id FOR UPDATE`,
      [tenantId, productIds],
    );
  }
  if (variantIds.length > 0) {
    await tx.query(
      `SELECT v.id FROM "ProductVariant" v WHERE v.tenant_id = $1 AND v.id = ANY($2)
       ORDER BY v.id FOR UPDATE`,
      [tenantId, variantIds],
    );
  }
}

async function applyStockChangeInTx(
  tx: StockTx,
  tenantId: string,
  targets: StockTarget[],
  field: 'managedStockQuantity' | 'reservedStock',
  op: 'increment' | 'decrement',
  opts?: { guardAgainstReserved?: boolean },
): Promise<Set<string>> {
  const moved = new Set<string>();
  const key = (t: StockTarget) => `${t.productId}|${t.variantId ?? ''}`;
  const col = field === 'managedStockQuantity' ? 'stock' : 'reservedStock';
  const sign = op === 'increment' ? '+' : '-';
  const pIds = [...new Set(targets.map((t) => t.productId))];
  const vIds = [
    ...new Set(targets.filter((t) => t.variantId).map((t) => t.variantId!)),
  ];
  const products = await tx.query(
    `SELECT p.id, p.type, p."manageStock" AS "manageStock",
            p."availabilityMode"::text AS "availabilityMode",
            p.stock AS "managedStockQuantity", p."reservedStock" AS "reservedStock"
     FROM "Product" p WHERE p.tenant_id = $1 AND p.id = ANY($2)`,
    [tenantId, pIds],
  );
  const productMap = new Map(products.map((p) => [p.id as string, p]));
  const variants =
    vIds.length > 0
      ? await tx.query(
          `SELECT v.id, v.stock AS "managedStockQuantity",
                  v."reservedStock" AS "reservedStock", v."productId" AS "productId"
           FROM "ProductVariant" v WHERE v.tenant_id = $1 AND v.id = ANY($2)`,
          [tenantId, vIds],
        )
      : [];
  const variantMap = new Map(variants.map((v) => [v.id as string, v]));
  // In-memory mirrors so sequential targets on one row see prior legs
  // (Prisma re-read via fresh findMany once, then increment writes;
  // aggregated targets make duplicates impossible in operate()).
  const adjust = async (table: string, id: string, qty: number) => {
    await tx.query(
      `UPDATE "${table}" AS r SET "${col}" = r."${col}" ${sign} $3,
              "updatedAt" = clock_timestamp()
       WHERE r.tenant_id = $1 AND r.id = $2`,
      [tenantId, id, qty],
    );
  };
  const applies = (p: Row) =>
    p.availabilityMode === 'MANAGED_STOCK' || p.availabilityMode === null;
  const availableFor = (onHand: number, reserved: number): number => {
    if (field === 'reservedStock')
      return op === 'increment' ? onHand - reserved : reserved;
    if (op === 'decrement' && opts?.guardAgainstReserved)
      return onHand - reserved;
    return onHand;
  };
  for (const t of targets) {
    if (t.variantId) {
      const v = variantMap.get(t.variantId);
      if (!v) throw new BadRequestException(`Variant ${t.variantId} not found`);
      const p = productMap.get(t.productId);
      if (!p || !applies(p)) continue;
      const avail = availableFor(
        Number(v.managedStockQuantity),
        Number(v.reservedStock),
      );
      if (op === 'decrement' && avail < t.qty)
        throw new BadRequestException(
          `Insufficient stock variant ${t.variantId}. Available: ${avail}, needed: ${t.qty}.`,
        );
      if (
        op === 'increment' &&
        field === 'reservedStock' &&
        p.manageStock &&
        avail < t.qty
      )
        throw new BadRequestException(
          `Insufficient stock variant ${t.variantId}. Available: ${avail}, needed: ${t.qty}.`,
        );
      await adjust('ProductVariant', t.variantId, t.qty);
      v[field] = Number(v[field]) + (op === 'increment' ? t.qty : -t.qty);
      moved.add(key(t));
      if (p.manageStock && p.type === 'simple') {
        const pAvail = availableFor(
          Number(p.managedStockQuantity),
          Number(p.reservedStock),
        );
        if (op === 'decrement' && pAvail < t.qty)
          throw new BadRequestException(
            `Insufficient stock product ${t.productId}. Available: ${pAvail}, needed: ${t.qty}.`,
          );
        if (
          op === 'increment' &&
          field === 'reservedStock' &&
          pAvail < t.qty
        )
          throw new BadRequestException(
            `Insufficient stock product ${t.productId}. Available: ${pAvail}, needed: ${t.qty}.`,
          );
        await adjust('Product', t.productId, t.qty);
        p[field] = Number(p[field]) + (op === 'increment' ? t.qty : -t.qty);
      }
    } else {
      const p = productMap.get(t.productId);
      if (!p) throw new BadRequestException(`Product ${t.productId} not found`);
      if (!applies(p)) continue;
      const avail = availableFor(
        Number(p.managedStockQuantity),
        Number(p.reservedStock),
      );
      if (op === 'decrement' && !p.manageStock) continue;
      if (op === 'decrement' && avail < t.qty)
        throw new BadRequestException(
          `Insufficient stock product ${t.productId}. Available: ${avail}, needed: ${t.qty}.`,
        );
      if (
        op === 'increment' &&
        field === 'reservedStock' &&
        p.manageStock &&
        avail < t.qty
      )
        throw new BadRequestException(
          `Insufficient stock product ${t.productId}. Available: ${avail}, needed: ${t.qty}.`,
        );
      await adjust('Product', t.productId, t.qty);
      p[field] = Number(p[field]) + (op === 'increment' ? t.qty : -t.qty);
      moved.add(key(t));
    }
  }
  return moved;
}

async function logInventoryInTx(
  tx: StockTx,
  tenantId: string,
  targets: StockTarget[],
  type: string,
  reason: string,
  performedBy: string | undefined,
): Promise<void> {
  for (const t of targets) {
    await tx.query(
      `INSERT INTO "InventoryLog"
         (tenant_id, id, "productId", "variantId", quantity, type, reason, "performedBy")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        tenantId,
        randomUUID(),
        t.productId,
        t.variantId,
        type === 'scrap' || type === 'order_fulfilled' ? -t.qty : t.qty,
        type,
        reason,
        performedBy ?? null,
      ],
    );
  }
}

async function logManagedLedgerInTx(
  tx: StockTx,
  tenantId: string,
  targets: StockTarget[],
  direction: string,
  type: string,
  referenceType: string,
  referenceId: string | undefined,
  performedBy: string | undefined,
  note: string | undefined,
): Promise<void> {
  for (const t of targets) {
    let currentStock = 0;
    let currentReserved = 0;
    if (t.variantId) {
      const rows = await tx.query(
        `SELECT v.stock AS s, v."reservedStock" AS r FROM "ProductVariant" v
         WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1`,
        [tenantId, t.variantId],
      );
      currentStock = Number(rows[0]?.s ?? 0);
      currentReserved = Number(rows[0]?.r ?? 0);
    } else {
      const rows = await tx.query(
        `SELECT p.stock AS s, p."reservedStock" AS r FROM "Product" p
         WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
        [tenantId, t.productId],
      );
      currentStock = Number(rows[0]?.s ?? 0);
      currentReserved = Number(rows[0]?.r ?? 0);
    }
    const stockBefore =
      direction === 'IN' ? currentStock - t.qty : currentStock + t.qty;
    const reservedBefore =
      type === 'ORDER_DEDUCTION' ? currentReserved + t.qty : currentReserved;
    await tx.query(
      `INSERT INTO "ManagedStockLedger"
         (tenant_id, id, "productId", "variantId", "comboId", quantity,
          direction, type, "stockBefore", "stockAfter", "reservedBefore",
          "reservedAfter", "referenceType", "referenceId", reason, "performedById")
       VALUES ($1,$2,$3,$4,NULL,$5,$6::"MovementDirection",
               $7::"ManagedStockMovementType",$8,$9,$10,$11,
               $12::"ReferenceEntity",$13,$14,$15)`,
      [
        tenantId,
        randomUUID(),
        t.productId,
        t.variantId,
        t.qty,
        direction,
        type,
        stockBefore,
        currentStock,
        reservedBefore,
        currentReserved,
        referenceType,
        referenceId ?? null,
        note ?? null,
        performedBy ?? null,
      ],
    );
  }
}

/* ---------------- costing FIFO legs ---------------- */

export interface FifoParams {
  productId: string;
  variantId: string | null;
  warehouseId: string;
  quantity: number;
  type: string;
  referenceType: string;
  referenceId: string;
  allowShortfall?: boolean;
}
export interface FifoConsumed {
  lotId: string;
  quantity: number;
  unitCost: Prisma.Decimal;
}

/**
 * Single-statement FIFO claim, ported verbatim from
 * CostingLotService.claimFIFO + tenant_id = $1 on every table and
 * explicit tenant_id on the consumption insert (Prisma relied on
 * RLS + column default). Lock order/FIFO order unchanged, never
 * SKIP LOCKED, aggregated upsert on the same unique key.
 */
export async function claimFifoInTx(
  tx: StockTx,
  tenantId: string,
  params: FifoParams,
  aggregated: boolean,
): Promise<{ consumed: FifoConsumed[]; remaining: number }> {
  const consumed: FifoConsumed[] = [];
  let remaining = params.quantity;
  if (remaining <= 0) return { consumed, remaining: 0 };
  const variantId = params.variantId || null;
  // $1 tenant; variant predicate shifts placeholders (unused bind
  // is a protocol error — same rule as Prisma claim).
  const variantPredicate = variantId
    ? '"variantId" = $3'
    : '"variantId" IS NULL';
  const pWh = variantId ? 4 : 3;
  const pQty = variantId ? 5 : 4;
  const pType = variantId ? 6 : 5;
  const pRefType = variantId ? 7 : 6;
  const pRefId = variantId ? 8 : 7;
  const sql = `
    WITH candidates AS (
      SELECT id, "remainingQty", "unitCost", "receivedAt", "createdAt",
             (SUM("remainingQty") OVER (
                ORDER BY "receivedAt", "createdAt", id
              ) - "remainingQty") AS before_qty
      FROM (
        SELECT id, "remainingQty", "unitCost", "receivedAt", "createdAt"
        FROM "CostingLot"
        WHERE tenant_id = $1 AND "productId" = $2 AND ${variantPredicate}
          AND "warehouseId" = $${pWh} AND "remainingQty" > 0
        ORDER BY "receivedAt", "createdAt", id
        LIMIT 128
      ) oldest
    ),
    needed AS (SELECT * FROM candidates WHERE before_qty < $${pQty}),
    locked AS (
      SELECT n.id, l."remainingQty" AS fresh_qty, n."unitCost",
             n."receivedAt", n."createdAt"
      FROM needed n
      JOIN "CostingLot" l ON l.id = n.id AND l.tenant_id = $1
      ORDER BY n."receivedAt", n."createdAt", n.id
      FOR UPDATE OF l
    ),
    claims AS (
      SELECT id, "unitCost", "receivedAt", "createdAt",
             LEAST(
               fresh_qty,
               $${pQty} - (SUM(fresh_qty) OVER (
                       ORDER BY "receivedAt", "createdAt", id
                     ) - fresh_qty)
             )::int AS qty
      FROM locked
    ),
    live AS (SELECT * FROM claims WHERE qty > 0),
    updated AS (
      UPDATE "CostingLot" AS l
      SET "remainingQty" = l."remainingQty" - c.qty
      FROM live c
      WHERE l.tenant_id = $1 AND l.id = c.id AND l."remainingQty" >= c.qty
      RETURNING l.id
    ),
    inserted AS (
      INSERT INTO "CostingLotConsumption"
        (tenant_id, id, "costingLotId", type, quantity, "unitCost",
         "referenceType", "referenceId")
      SELECT $1, gen_random_uuid()::text, c.id, $${pType}::"CostingLotConsumptionType",
             c.qty, c."unitCost", $${pRefType}, $${pRefId}
      FROM live c JOIN updated u ON u.id = c.id
      ${aggregated ? 'ON CONFLICT ("referenceType", "referenceId", "costingLotId", type) DO UPDATE SET quantity = "CostingLotConsumption".quantity + EXCLUDED.quantity' : ''}
      RETURNING "costingLotId"
    )
    SELECT c.id AS "lotId", c.qty AS quantity,
           c."unitCost"::text AS "unitCost", n.needed_count
    FROM (SELECT count(*)::int AS needed_count FROM needed) n
    LEFT JOIN live c ON true
    LEFT JOIN updated u ON u.id = c.id
    WHERE c.id IS NULL OR u.id IS NOT NULL
    ORDER BY c."receivedAt", c."createdAt", c.id`;
  for (let pass = 0; pass < 1000 && remaining > 0; pass++) {
    const rows = await tx.query(sql, [
      tenantId,
      params.productId,
      ...(variantId ? [variantId] : []),
      params.warehouseId,
      remaining,
      params.type,
      params.referenceType,
      params.referenceId,
    ]);
    const claimed = rows.filter((r) => r.lotId !== null);
    if (claimed.length === 0) {
      if (!rows[0] || Number(rows[0].needed_count) === 0) break;
      continue;
    }
    for (const row of claimed) {
      consumed.push({
        lotId: row.lotId as string,
        quantity: Number(row.quantity),
        unitCost: new Prisma.Decimal(row.unitCost as string),
      });
      remaining -= Number(row.quantity);
    }
  }
  return { consumed, remaining };
}

function logShortfall(params: FifoParams, remaining: number): void {
  const consumedQty =
    Math.round((params.quantity - remaining) * 10000) / 10000;
  logger.error(
    `Insufficient costing lots — product ${params.productId} (variant ${params.variantId ?? 'n/a'}) ` +
      `at warehouse ${params.warehouseId}: requested ${params.quantity}, consumed ${consumedQty}, ` +
      `shortfall ${remaining}. Reference ${params.referenceType}:${params.referenceId} (${params.type})`,
  );
}

export async function consumeFifoInTx(
  tx: StockTx,
  tenantId: string,
  params: FifoParams,
): Promise<FifoConsumed[]> {
  const { consumed, remaining } = await claimFifoInTx(
    tx,
    tenantId,
    params,
    false,
  );
  if (remaining > 0) {
    logShortfall(params, remaining);
    if (!params.allowShortfall) {
      throw new StockCostingShortfallError({
        productId: params.productId,
        variantId: params.variantId ?? null,
        warehouseId: params.warehouseId,
        requested: params.quantity,
        consumed: params.quantity - remaining,
        shortfall: remaining,
        referenceType: params.referenceType,
        referenceId: params.referenceId,
      });
    }
  }
  return consumed;
}

export async function consumeFifoAggregatedInTx(
  tx: StockTx,
  tenantId: string,
  params: FifoParams,
): Promise<FifoConsumed[]> {
  const { consumed, remaining } = await claimFifoInTx(
    tx,
    tenantId,
    params,
    true,
  );
  if (remaining > 0) logShortfall(params, remaining);
  return consumed;
}

export async function createAdjustmentLotInTx(
  tx: StockTx,
  tenantId: string,
  params: {
    productId: string;
    variantId?: string;
    warehouseId: string;
    quantity: number;
    unitCost: number;
  },
): Promise<void> {
  const lotNumber = `ADJ-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await tx.query(
    `INSERT INTO "CostingLot"
       (tenant_id, id, "productId", "variantId", "warehouseId", "lotNumber",
        "unitCost", "totalCost", quantity, "remainingQty", "receivedAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7::numeric,$8::numeric,$9,$9,clock_timestamp())`,
    [
      tenantId,
      randomUUID(),
      params.productId,
      params.variantId ?? null,
      params.warehouseId,
      lotNumber,
      exactUnitCost(params.unitCost),
      exactTotalCost(params.unitCost, params.quantity),
      params.quantity,
    ],
  );
}

export async function deductAdjustmentLotsInTx(
  tx: StockTx,
  tenantId: string,
  params: {
    productId: string;
    variantId?: string;
    warehouseId: string;
    quantity: number;
  },
): Promise<void> {
  await consumeFifoInTx(tx, tenantId, {
    productId: params.productId,
    variantId: params.variantId ?? null,
    warehouseId: params.warehouseId,
    quantity: Math.abs(params.quantity),
    type: 'ADJUSTMENT',
    referenceType: 'ADJUSTMENT',
    referenceId: `ADJ-${Date.now()}`,
    allowShortfall: true,
  });
}

async function deductCostingLotsInTx(
  tx: StockTx,
  tenantId: string,
  targets: StockTarget[],
  params: StockOpParams,
): Promise<void> {
  const referenceId = `${params.reference}#${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  for (const t of targets) {
    let warehouseId = params.warehouseId ?? null;
    if (!warehouseId) {
      const rows = await tx.query(
        `SELECT p."warehouseId" AS "warehouseId" FROM "Product" p
         WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
        [tenantId, t.productId],
      );
      warehouseId = (rows[0]?.warehouseId as string | null) ?? null;
    }
    if (!warehouseId) {
      const rows = await tx.query(
        `SELECT pi."warehouseId" AS "warehouseId" FROM "PhysicalInventory" pi
         WHERE pi.tenant_id = $1 AND pi."productId" = $2
           AND pi."variantId" IS NOT DISTINCT FROM $3
         ORDER BY pi.id ASC LIMIT 1`,
        [tenantId, t.productId, t.variantId],
      );
      warehouseId = (rows[0]?.warehouseId as string | null) ?? null;
    }
    if (!warehouseId) {
      logger.error(
        `Cannot cost deduction for product ${t.productId}: no warehouse resolvable ` +
          `(reference ${params.reference}); skipping costing for this target.`,
      );
      continue;
    }
    await consumeFifoInTx(tx, tenantId, {
      productId: t.productId,
      variantId: t.variantId,
      warehouseId,
      quantity: t.qty,
      type: 'FULFILLMENT',
      referenceType: 'STOCK_DEDUCT',
      referenceId,
      allowShortfall: true,
    });
  }
}

/* ---------------- physical legs ---------------- */

export async function applyPhysicalChangeInTx(
  tx: StockTx,
  tenantId: string,
  targets: PhysicalTarget[],
  op: 'increment' | 'decrement',
  field: 'quantity' | 'reservedQuantity',
): Promise<PhysicalSnapshot[]> {
  const snapshots: PhysicalSnapshot[] = [];
  const deduped = new Map<string, PhysicalTarget>();
  for (const t of targets) {
    const k = `${t.productId}|${t.variantId || ''}|${t.warehouseId}|${t.binLocationId || ''}`;
    const existing = deduped.get(k);
    if (existing) existing.qty += t.qty;
    else deduped.set(k, { ...t });
  }
  for (const t of deduped.values()) {
    let existing: Row | null = null;
    const base =
      `SELECT pi.id, pi."binLocationId" AS "binLocationId", pi.quantity,
              pi."reservedQuantity" AS "reservedQuantity"
       FROM "PhysicalInventory" pi
       WHERE pi.tenant_id = $1 AND pi."productId" = $2
         AND pi."variantId" IS NOT DISTINCT FROM $3 AND pi."warehouseId" = $4`;
    if (op === 'decrement' && !t.binLocationId) {
      // Prisma findFirst unspecified order; id tiebreak stabilises
      // inside previously-unspecified order (documented).
      let rows = await tx.query(`${base} AND pi.quantity > 0 ORDER BY pi.id ASC LIMIT 1`, [
        tenantId,
        t.productId,
        t.variantId || null,
        t.warehouseId,
      ]);
      if (rows.length === 0) {
        rows = await tx.query(
          `${base} AND pi."binLocationId" IS NULL ORDER BY pi.id ASC LIMIT 1`,
          [tenantId, t.productId, t.variantId || null, t.warehouseId],
        );
      }
      existing = rows[0] ?? null;
    } else {
      const rows = await tx.query(
        `${base} AND pi."binLocationId" IS NOT DISTINCT FROM $5 ORDER BY pi.id ASC LIMIT 1`,
        [tenantId, t.productId, t.variantId || null, t.warehouseId, t.binLocationId || null],
      );
      existing = rows[0] ?? null;
    }
    if (!existing && op === 'decrement') {
      throw new BadRequestException(
        `No physical inventory record for product ${t.productId}${t.variantId ? ` variant ${t.variantId}` : ''} in warehouse ${t.warehouseId}${t.binLocationId ? ` bin ${t.binLocationId}` : ''}`,
      );
    }
    if (existing) {
      const before = {
        quantity: Number(existing.quantity ?? 0),
        reservedQuantity: Number(existing.reservedQuantity ?? 0),
      };
      if (op === 'increment' && field === 'reservedQuantity') {
        const available = before.quantity - before.reservedQuantity;
        if (available < t.qty) {
          throw new BadRequestException(
            `Insufficient available physical stock to reserve for product ${t.productId}${t.variantId ? ` variant ${t.variantId}` : ''} in warehouse ${t.warehouseId}${t.binLocationId ? ` bin ${t.binLocationId}` : ''}. ` +
              `Available: ${available}, needed: ${t.qty}.`,
          );
        }
        const claimed = await tx.query(
          `UPDATE "PhysicalInventory" AS pi
           SET "reservedQuantity" = pi."reservedQuantity" + $4, "updatedAt" = clock_timestamp()
           WHERE pi.tenant_id = $1 AND pi.id = $2 AND pi."reservedQuantity" = $3
           RETURNING pi.id`,
          [tenantId, existing.id, before.reservedQuantity, t.qty],
        );
        if (claimed.length === 0) {
          throw new ConflictException(
            `Physical reservation for product ${t.productId}${t.variantId ? ` variant ${t.variantId}` : ''} in warehouse ${t.warehouseId} raced another stock movement — retry.`,
          );
        }
      } else if (op === 'decrement') {
        const claimed = await tx.query(
          `UPDATE "PhysicalInventory" AS pi
           SET "${field}" = pi."${field}" - $4, "updatedAt" = clock_timestamp()
           WHERE pi.tenant_id = $1 AND pi.id = $2 AND pi."${field}" >= $3
           RETURNING pi.id`,
          [tenantId, existing.id, t.qty, t.qty],
        );
        if (claimed.length === 0) {
          throw new ConflictException(
            `Insufficient physical stock for product ${t.productId}${t.variantId ? ` variant ${t.variantId}` : ''} in warehouse ${t.warehouseId}${t.binLocationId ? ` bin ${t.binLocationId}` : ''}. ` +
              `Tried to remove ${t.qty}, only ${before[field]} available. Another stock movement consumed it first — retry.`,
          );
        }
      } else {
        await tx.query(
          `UPDATE "PhysicalInventory" AS pi
           SET "${field}" = pi."${field}" + $3, "updatedAt" = clock_timestamp()
           WHERE pi.tenant_id = $1 AND pi.id = $2`,
          [tenantId, existing.id, t.qty],
        );
      }
      const after = {
        quantity:
          field === 'quantity'
            ? before.quantity + (op === 'decrement' ? -t.qty : t.qty)
            : before.quantity,
        reservedQuantity:
          field === 'reservedQuantity'
            ? before.reservedQuantity + (op === 'decrement' ? -t.qty : t.qty)
            : before.reservedQuantity,
      };
      snapshots.push({
        physicalInventoryId: existing.id as string,
        productId: t.productId,
        variantId: t.variantId || null,
        binLocationId:
          (existing.binLocationId as string | null) ?? t.binLocationId ?? null,
        before,
        after,
        moved: t.qty,
      });
    } else {
      if (field === 'reservedQuantity') {
        throw new BadRequestException(
          `No physical inventory record for product ${t.productId}${t.variantId ? ` variant ${t.variantId}` : ''} in warehouse ${t.warehouseId}${t.binLocationId ? ` bin ${t.binLocationId}` : ''}`,
        );
      }
      const created = await tx.query(
        `INSERT INTO "PhysicalInventory"
           (tenant_id, id, "productId", "variantId", "warehouseId",
            "binLocationId", quantity, "reservedQuantity", "updatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,0,clock_timestamp())
         RETURNING id, "binLocationId" AS "binLocationId"`,
        [
          tenantId,
          randomUUID(),
          t.productId,
          t.variantId || null,
          t.warehouseId,
          t.binLocationId || null,
          op === 'increment' ? t.qty : 0,
        ],
      );
      snapshots.push({
        physicalInventoryId: created[0].id as string,
        productId: t.productId,
        variantId: t.variantId || null,
        binLocationId: (created[0].binLocationId as string | null) ?? null,
        before: { quantity: 0, reservedQuantity: 0 },
        after: { quantity: t.qty, reservedQuantity: 0 },
        moved: t.qty,
      });
    }
  }
  return snapshots;
}

export async function logPhysicalLedgerInTx(
  tx: StockTx,
  tenantId: string,
  params: {
    snapshots: PhysicalSnapshot[];
    warehouseId: string;
    direction: string;
    type: string;
    reference: string;
    performedBy: string | undefined;
    unitCost?: number;
  },
): Promise<void> {
  const merged = new Map<string, PhysicalSnapshot & { firstAt: number }>();
  params.snapshots.forEach((snap, idx) => {
    const k = `${snap.physicalInventoryId}|${snap.productId}|${snap.variantId ?? ''}`;
    const existing = merged.get(k);
    if (existing) {
      existing.after = snap.after;
      return;
    }
    merged.set(k, { ...snap, firstAt: idx });
  });
  const ordered = [...merged.values()].sort((a, b) => a.firstAt - b.firstAt);
  for (const s of ordered) {
    await tx.query(
      `INSERT INTO "PhysicalInventoryLedger"
         (tenant_id, id, "productId", "variantId", "warehouseId", quantity,
          direction, "stockBefore", "stockAfter", "reservedBefore",
          "reservedAfter", type, reason, "performedBy", "unitCost")
       VALUES ($1,$2,$3,$4,$5,$6,$7::"MovementDirection",$8,$9,$10,$11,$12,$13,$14,$15::numeric)`,
      [
        tenantId,
        randomUUID(),
        s.productId,
        s.variantId ?? null,
        params.warehouseId,
        s.moved,
        params.direction,
        s.before.quantity,
        s.after?.quantity ?? 0,
        s.before.reservedQuantity,
        s.after?.reservedQuantity ?? 0,
        params.type,
        params.reference,
        params.performedBy ?? null,
        params.unitCost != null ? exactUnitCost(params.unitCost) : null,
      ],
    );
  }
}

async function assertPhysicalAdjustableInTx(
  tx: StockTx,
  tenantId: string,
  targets: StockTarget[],
): Promise<void> {
  for (const t of targets) {
    const rows = await tx.query(
      `SELECT p."availabilityMode"::text AS "availabilityMode"
       FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
      [tenantId, t.productId],
    );
    const mode = rows[0]?.availabilityMode;
    if (mode === 'ALWAYS_IN_STOCK')
      throw new BadRequestException(
        `Product is always in stock — no physical adjustments allowed`,
      );
    if (mode === 'ALWAYS_OUT_OF_STOCK')
      throw new BadRequestException(
        `Product is always out of stock — no physical adjustments allowed`,
      );
  }
}

export async function operatePhysicalInTx(
  tx: StockTx,
  tenantId: string,
  operation: 'reserve' | 'release' | 'deduct' | 'add',
  params: StockOpParams,
): Promise<StockTarget[]> {
  if (!params.warehouseId)
    throw new BadRequestException(
      'warehouseId required for physical inventory operations',
    );
  let targets = await resolveTargetsInTx(tx, tenantId, params);
  let effectiveOperation = operation;
  let isNegative = false;
  if (params.quantity < 0) {
    isNegative = true;
    targets = targets.map((t) => ({ ...t, qty: Math.abs(t.qty) }));
    if (operation === 'add') effectiveOperation = 'deduct';
  }
  await assertPhysicalAdjustableInTx(tx, tenantId, targets);
  const physicalTargets = targets.map((t) => ({
    productId: t.productId,
    variantId: t.variantId,
    warehouseId: params.warehouseId!,
    qty: t.qty,
    binLocationId: params.binLocationId,
  }));
  const ledger = (snapshots: PhysicalSnapshot[], direction: string, type: string) =>
    logPhysicalLedgerInTx(tx, tenantId, {
      snapshots,
      warehouseId: params.warehouseId!,
      direction,
      type,
      reference: params.reference,
      performedBy: params.performedBy,
      unitCost: params.unitCost,
    });
  if (effectiveOperation === 'reserve') {
    const snaps = await applyPhysicalChangeInTx(
      tx, tenantId, physicalTargets, 'increment', 'reservedQuantity',
    );
    await ledger(snaps, 'OUT', params.ledgerType || 'RESERVE');
  } else if (effectiveOperation === 'release') {
    const snaps = await applyPhysicalChangeInTx(
      tx, tenantId, physicalTargets, 'decrement', 'reservedQuantity',
    );
    await ledger(snaps, 'IN', params.ledgerType || 'RELEASE');
  } else if (effectiveOperation === 'deduct') {
    const consumesReservation =
      params.consumesReservation ?? (!isNegative && operation === 'deduct');
    const snapshots = [
      ...(await applyPhysicalChangeInTx(
        tx, tenantId, physicalTargets, 'decrement', 'quantity',
      )),
    ];
    if (consumesReservation) {
      snapshots.push(
        ...(await applyPhysicalChangeInTx(
          tx, tenantId, physicalTargets, 'decrement', 'reservedQuantity',
        )),
      );
    }
    await ledger(
      snapshots,
      'OUT',
      params.ledgerType || (isNegative ? 'PHYSICAL_ADJUSTMENT' : 'DEDUCTION'),
    );
  } else if (effectiveOperation === 'add') {
    const snaps = await applyPhysicalChangeInTx(
      tx, tenantId, physicalTargets, 'increment', 'quantity',
    );
    await ledger(snaps, 'IN', params.ledgerType || 'ADD');
    if (params.binLocationId) {
      for (const t of targets) {
        if (t.variantId) {
          await tx.query(
            `UPDATE "ProductVariant" AS v SET "binLocationId" = $3, "updatedAt" = clock_timestamp()
             WHERE v.tenant_id = $1 AND v.id = $2`,
            [tenantId, t.variantId, params.binLocationId],
          );
        }
      }
    }
  }
  return targets;
}

export async function operateManagedInTx(
  tx: StockTx,
  tenantId: string,
  operation: 'reserve' | 'release' | 'deduct' | 'add' | 'scrap',
  params: StockOpParams,
): Promise<StockTarget[]> {
  let targets = await resolveTargetsInTx(tx, tenantId, params);
  let effectiveOperation = operation;
  if (params.quantity < 0) {
    targets = targets.map((t) => ({ ...t, qty: Math.abs(t.qty) }));
    if (operation === 'add') effectiveOperation = 'deduct';
  }
  const aggregated = new Map<string, StockTarget>();
  for (const t of targets) {
    const k = `${t.productId}|${t.variantId ?? ''}`;
    const existing = aggregated.get(k);
    if (existing) existing.qty += t.qty;
    else aggregated.set(k, { ...t });
  }
  targets = [...aggregated.values()];
  await lockRowsInTx(tx, tenantId, targets);
  const movedOnly = (moved: Set<string>) =>
    targets.filter((t) => moved.has(`${t.productId}|${t.variantId ?? ''}`));

  const reserveReleaseLedger = async (
    movedTargets: StockTarget[],
    direction: 'IN' | 'OUT',
    defaultType: string,
    notePrefix: string,
  ) => {
    for (const t of movedTargets) {
      const pRows = await tx.query(
        `SELECT p.stock AS s, p."reservedStock" AS r FROM "Product" p
         WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
        [tenantId, t.productId],
      );
      if (pRows.length === 0) continue;
      let currentStock = 0;
      let currentReserved = 0;
      if (t.variantId) {
        const vRows = await tx.query(
          `SELECT v.stock AS s, v."reservedStock" AS r FROM "ProductVariant" v
           WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1`,
          [tenantId, t.variantId],
        );
        currentStock = Number(vRows[0]?.s ?? 0);
        currentReserved = Number(vRows[0]?.r ?? 0);
      } else {
        currentStock = Number(pRows[0].s ?? 0);
        currentReserved = Number(pRows[0].r ?? 0);
      }
      let orderId: string | null = null;
      const match = params.reference.match(/ORD-\d{6}-\d{4}/);
      if (match) {
        const oRows = await tx.query(
          `SELECT o.id FROM "Order" o WHERE o.tenant_id = $1 AND o."displayId" = $2 LIMIT 1`,
          [tenantId, match[0]],
        );
        orderId = (oRows[0]?.id as string | undefined) || null;
      }
      await tx.query(
        `INSERT INTO "ManagedStockLedger"
           (tenant_id, id, "productId", "variantId", "comboId", quantity,
            direction, type, "stockBefore", "stockAfter", "reservedBefore",
            "reservedAfter", "referenceType", "referenceId", "performedById", note)
         VALUES ($1,$2,$3,$4,$5,$6,$7::"MovementDirection",
                 $8::"ManagedStockMovementType",$9,$9,$10,$11,
                 'ORDER'::"ReferenceEntity",$12,$13,$14)`,
        [
          tenantId,
          randomUUID(),
          t.productId,
          t.variantId,
          params.comboId ?? null,
          t.qty,
          direction,
          params.ledgerType || defaultType,
          currentStock,
          direction === 'OUT'
            ? currentReserved - t.qty
            : currentReserved + t.qty,
          currentReserved,
          orderId,
          params.performedBy || 'system',
          `${notePrefix} ${params.reference}`,
        ],
      );
    }
  };

  if (effectiveOperation === 'reserve') {
    const moved = await applyStockChangeInTx(
      tx, tenantId, targets, 'reservedStock', 'increment',
    );
    const movedTargets = movedOnly(moved);
    await logInventoryInTx(
      tx, tenantId, movedTargets, 'reserve',
      `Reserved for ${params.reference}`, params.performedBy,
    );
    await reserveReleaseLedger(movedTargets, 'OUT', 'RESERVE', 'Reserved for');
  } else if (effectiveOperation === 'release') {
    const moved = await applyStockChangeInTx(
      tx, tenantId, targets, 'reservedStock', 'decrement',
    );
    const movedTargets = movedOnly(moved);
    await logInventoryInTx(
      tx, tenantId, movedTargets, 'release',
      `Released for ${params.reference}`, params.performedBy,
    );
    await reserveReleaseLedger(movedTargets, 'IN', 'RELEASE', 'Released for');
  } else if (effectiveOperation === 'deduct') {
    const qtyMoved = await applyStockChangeInTx(
      tx, tenantId, targets, 'managedStockQuantity', 'decrement',
    );
    const reservedMoved = await applyStockChangeInTx(
      tx, tenantId, targets, 'reservedStock', 'decrement',
    );
    const movedTargets = movedOnly(new Set([...qtyMoved, ...reservedMoved]));
    if (!params.skipCostingLotDeduct)
      await deductCostingLotsInTx(tx, tenantId, movedTargets, params);
    await logInventoryInTx(
      tx, tenantId, movedTargets, 'order_fulfilled',
      `Deducted for ${params.reference}`, params.performedBy,
    );
    await logManagedLedgerInTx(
      tx, tenantId, movedTargets, 'OUT', 'ORDER_DEDUCTION', 'ORDER',
      params.reference, params.performedBy, `Deducted for ${params.reference}`,
    );
  } else if (effectiveOperation === 'add') {
    const moved = await applyStockChangeInTx(
      tx, tenantId, targets, 'managedStockQuantity', 'increment',
    );
    const movedTargets = movedOnly(moved);
    await logInventoryInTx(
      tx, tenantId, movedTargets,
      params.reference.startsWith('GRN-') ||
        params.reference.startsWith('PO-')
        ? 'purchase_receive'
        : 'manual_adjustment',
      `Added via ${params.reference}`, params.performedBy,
    );
    await logManagedLedgerInTx(
      tx, tenantId, movedTargets, 'IN',
      params.ledgerType || 'MANUAL_ADD',
      params.referenceType || 'MANUAL',
      params.referenceId ?? params.reference,
      params.performedBy, `Added via ${params.reference}`,
    );
  } else if (effectiveOperation === 'scrap') {
    const moved = await applyStockChangeInTx(
      tx, tenantId, targets, 'managedStockQuantity', 'decrement',
      { guardAgainstReserved: true },
    );
    const movedTargets = movedOnly(moved);
    await logInventoryInTx(
      tx, tenantId, movedTargets, 'scrap',
      `Scrapped: ${params.reference}`, params.performedBy,
    );
    await logManagedLedgerInTx(
      tx, tenantId, movedTargets, 'OUT',
      params.ledgerType || 'MANUAL_REMOVE', 'MANUAL',
      params.reference, params.performedBy, `Scrapped: ${params.reference}`,
    );
  }
  return targets;
}

/* ---------------- allocated physical reservations ---------------- */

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

export async function reserveAllocatedInTx(
  tx: StockTx,
  tenantId: string,
  params: {
    orderId: string;
    cycleId: string;
    orderItemId?: string;
    comboComponentId?: string;
    productId: string;
    variantId?: string;
    warehouseId: string;
    quantity: number;
  },
): Promise<Row[]> {
  const kind = params.comboComponentId ? 'combo' : 'item';
  if (!params.comboComponentId && !params.orderItemId)
    throw new BadRequestException('orderItemId or comboComponentId required');
  const { parent, alloc, keyCol } = RES_TABLES[kind];
  const keyVal = params.comboComponentId ?? params.orderItemId!;
  const parentRows = await tx.query(
    `INSERT INTO "${parent}"
       (tenant_id, id, "orderId", "${keyCol}", "cycleId", "productId",
        "variantId", "warehouseId", quantity, status, "updatedAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'ACTIVE',clock_timestamp())
     ON CONFLICT ("${keyCol}", "cycleId") DO UPDATE SET id = "${parent}".id
     RETURNING id`,
    [
      tenantId,
      randomUUID(),
      params.orderId,
      keyVal,
      params.cycleId,
      params.productId,
      params.variantId || null,
      params.warehouseId,
      params.quantity,
    ],
  );
  const parentId = parentRows[0].id as string;
  const existingAllocations = await tx.query(
    `SELECT a.tenant_id AS "tenantId", a.id, a."reservationId" AS "reservationId",
            a."physicalInventoryId" AS "physicalInventoryId",
            a."binLocationId" AS "binLocationId", a.quantity
     FROM "${alloc}" a WHERE a.tenant_id = $1 AND a."reservationId" = $2
     ORDER BY a.id ASC`,
    [tenantId, parentId],
  );
  if (existingAllocations.length > 0) return existingAllocations;

  const variantPredicate = params.variantId
    ? '"variantId" = $4'
    : '"variantId" IS NULL';
  const eligible = await tx.query(
    `SELECT pi.id, pi."binLocationId" AS "binLocationId", pi.quantity,
            pi."reservedQuantity" AS "reservedQuantity",
            (pi."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
     FROM "PhysicalInventory" pi
     WHERE pi.tenant_id = $1 AND pi."productId" = $2
       AND pi."warehouseId" = $3 AND ${variantPredicate.replace('"variantId"', 'pi."variantId"')}
     ORDER BY pi.id
     FOR UPDATE`,
    [
      tenantId,
      params.productId,
      params.warehouseId,
      ...(params.variantId ? [params.variantId] : []),
    ],
  );
  eligible.sort(
    (a, b) =>
      new Date(a.updatedAt as string).getTime() -
        new Date(b.updatedAt as string).getTime() ||
      ((a.id as string) < (b.id as string)
        ? -1
        : (a.id as string) > (b.id as string)
          ? 1
          : 0),
  );
  let remaining = params.quantity;
  const planned: {
    physicalInventoryId: string;
    binLocationId: string | null;
    quantity: number;
  }[] = [];
  for (const pi of eligible) {
    if (remaining <= 0) break;
    const available = Number(pi.quantity) - Number(pi.reservedQuantity);
    if (available <= 0) continue;
    const allocQty = Math.min(remaining, available);
    planned.push({
      physicalInventoryId: pi.id as string,
      binLocationId: (pi.binLocationId as string | null) ?? null,
      quantity: allocQty,
    });
    remaining -= allocQty;
  }
  if (remaining > 0) {
    throw new BadRequestException(
      `Insufficient physical stock for product ${params.productId}. Requested: ${params.quantity}, allocated: ${params.quantity - remaining}`,
    );
  }
  const newAllocations: Row[] = [];
  for (const a of planned) {
    const rows = await tx.query(
      `INSERT INTO "${alloc}"
         (tenant_id, id, "reservationId", "physicalInventoryId",
          "binLocationId", quantity)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING tenant_id AS "tenantId", id,
                 "reservationId" AS "reservationId",
                 "physicalInventoryId" AS "physicalInventoryId",
                 "binLocationId" AS "binLocationId", quantity`,
      [tenantId, randomUUID(), parentId, a.physicalInventoryId, a.binLocationId, a.quantity],
    );
    newAllocations.push(rows[0]);
  }
  if (planned.length > 0) {
    const values = planned
      .map((_, i) => `($${i * 2 + 2}, $${i * 2 + 3}::int)`)
      .join(', ');
    await tx.query(
      `UPDATE "PhysicalInventory" AS pi
       SET "reservedQuantity" = pi."reservedQuantity" + v.qty,
           "updatedAt" = clock_timestamp()
       FROM (VALUES ${values}) AS v(id, qty)
       WHERE pi.tenant_id = $1 AND pi.id = v.id`,
      [tenantId, ...planned.flatMap((a) => [a.physicalInventoryId, a.quantity])],
    );
  }
  return newAllocations;
}

async function loadReservationParent(
  tx: StockTx,
  tenantId: string,
  params: {
    cycleId: string;
    orderItemId?: string;
    comboComponentId?: string;
  },
): Promise<{ kind: 'item' | 'combo'; parent: Row; allocations: Row[] } | null> {
  const kind = params.comboComponentId ? 'combo' : 'item';
  const { parent, alloc, keyCol } = RES_TABLES[kind];
  const keyVal = params.comboComponentId ?? params.orderItemId;
  if (!keyVal) return null;
  const rows = await tx.query(
    `SELECT p.id, p.status, p."productId" AS "productId",
            p."variantId" AS "variantId", p."warehouseId" AS "warehouseId"
     FROM "${parent}" p
     WHERE p.tenant_id = $1 AND p."${keyCol}" = $2 AND p."cycleId" = $3
     LIMIT 1`,
    [tenantId, keyVal, params.cycleId],
  );
  if (rows.length === 0) return null;
  const allocations = await tx.query(
    `SELECT a.id, a."physicalInventoryId" AS "physicalInventoryId", a.quantity
     FROM "${alloc}" a WHERE a.tenant_id = $1 AND a."reservationId" = $2
     ORDER BY a.id ASC`,
    [tenantId, rows[0].id],
  );
  return { kind, parent: rows[0], allocations };
}

export async function releaseAllocatedInTx(
  tx: StockTx,
  tenantId: string,
  params: { cycleId: string; orderItemId?: string; comboComponentId?: string },
): Promise<void> {
  const loaded = await loadReservationParent(tx, tenantId, params);
  if (!loaded) return;
  const { kind, parent, allocations } = loaded;
  if (parent.status === 'RELEASED' || parent.status === 'CONSUMED') return;
  for (const alloc of allocations) {
    await tx.query(
      `UPDATE "PhysicalInventory" AS pi
       SET "reservedQuantity" = pi."reservedQuantity" - $3, "updatedAt" = clock_timestamp()
       WHERE pi.tenant_id = $1 AND pi.id = $2`,
      [tenantId, alloc.physicalInventoryId, alloc.quantity],
    );
  }
  await tx.query(
    `UPDATE "${RES_TABLES[kind].parent}" AS p
     SET status = 'RELEASED', "updatedAt" = clock_timestamp()
     WHERE p.tenant_id = $1 AND p.id = $2`,
    [tenantId, parent.id],
  );
}

export async function fulfillAllocatedInTx(
  tx: StockTx,
  tenantId: string,
  params: {
    cycleId: string;
    orderItemId?: string;
    comboComponentId?: string;
    quantity: number;
    reference: string;
    performedBy?: string;
  },
): Promise<void> {
  const loaded = await loadReservationParent(tx, tenantId, params);
  if (!loaded) return;
  const { kind, parent, allocations } = loaded;
  if (parent.status === 'CONSUMED') return;
  const claimed = await tx.query(
    `UPDATE "${RES_TABLES[kind].parent}" AS p
     SET status = 'CONSUMED', "updatedAt" = clock_timestamp()
     WHERE p.tenant_id = $1 AND p.id = $2 AND p.status = 'ACTIVE'
     RETURNING p.id`,
    [tenantId, parent.id],
  );
  if (claimed.length === 0) return;
  let remaining = params.quantity;
  const referenceType = params.comboComponentId ? 'COMBO_COMPONENT' : 'ORDER_ITEM';
  const referenceId = params.comboComponentId || params.orderItemId!;
  const totalDeduct = allocations.reduce((sum, alloc) => {
    const take = Math.max(0, Math.min(remaining, Number(alloc.quantity)));
    remaining -= take;
    return sum + take;
  }, 0);
  remaining = params.quantity;
  for (const alloc of allocations) {
    if (remaining <= 0) break;
    const deductQty = Math.min(remaining, Number(alloc.quantity));
    await tx.query(
      `UPDATE "PhysicalInventory" AS pi
       SET quantity = pi.quantity - $3,
           "reservedQuantity" = pi."reservedQuantity" - $3,
           "updatedAt" = clock_timestamp()
       WHERE pi.tenant_id = $1 AND pi.id = $2`,
      [tenantId, alloc.physicalInventoryId, deductQty],
    );
    const piRows = await tx.query(
      `SELECT pi.quantity, pi."reservedQuantity" AS "reservedQuantity"
       FROM "PhysicalInventory" pi
       WHERE pi.tenant_id = $1 AND pi.id = $2 LIMIT 1`,
      [tenantId, alloc.physicalInventoryId],
    );
    const reservedQty = Number(piRows[0]?.reservedQuantity ?? 0);
    await tx.query(
      `INSERT INTO "PhysicalInventoryLedger"
         (tenant_id, id, "productId", "variantId", "warehouseId", quantity,
          direction, "stockBefore", "stockAfter", "reservedBefore",
          "reservedAfter", type, reason, "performedBy")
       VALUES ($1,$2,$3,$4,$5,$6,'OUT'::"MovementDirection",$7,$8,$9,$10,
               'DEDUCTION',$11,$12)`,
      [
        tenantId,
        randomUUID(),
        parent.productId,
        parent.variantId ?? null,
        parent.warehouseId,
        deductQty,
        Number(piRows[0]?.quantity ?? 0) + deductQty,
        Number(piRows[0]?.quantity ?? 0),
        reservedQty + deductQty,
        reservedQty,
        params.reference,
        params.performedBy ?? null,
      ],
    );
    remaining -= deductQty;
  }
  if (totalDeduct > 0) {
    await consumeFifoAggregatedInTx(tx, tenantId, {
      productId: parent.productId as string,
      variantId: (parent.variantId as string | null) ?? null,
      warehouseId: parent.warehouseId as string,
      quantity: totalDeduct,
      type: 'FULFILLMENT',
      referenceType,
      referenceId,
    });
    await tx.query(
      `UPDATE "CostingLotConsumption" AS c SET "cycleId" = $4
       WHERE c.tenant_id = $1 AND c."referenceType" = $2
         AND c."referenceId" = $3 AND c.type = 'FULFILLMENT'
         AND c."cycleId" IS NULL`,
      [tenantId, referenceType, referenceId, params.cycleId],
    );
  }
}

/* ---------------- FIFO restore (returns) ---------------- */

export async function restoreForReturnInTx(
  tx: StockTx,
  tenantId: string,
  params: {
    returnReferenceId: string;
    productId: string;
    variantId: string | null;
    warehouseId: string;
    returnQty: number;
    orderItemIds?: string[];
    cycleId?: string;
  },
): Promise<void> {
  const prior = await tx.query(
    `SELECT r.id, r."consumptionId" AS "consumptionId", r.quantity
     FROM "CostingLotRestoration" r
     JOIN "CostingLotConsumption" c
       ON c.id = r."consumptionId" AND c.tenant_id = $1
     JOIN "CostingLot" l ON l.id = c."costingLotId" AND l.tenant_id = $1
     WHERE r.tenant_id = $1 AND r."returnReferenceId" = $2
       AND c.type = 'FULFILLMENT' AND c."referenceType" = 'ORDER_ITEM'
       AND l."productId" = $3 AND l."variantId" IS NOT DISTINCT FROM $4
       AND l."warehouseId" = $5`,
    [
      tenantId,
      params.returnReferenceId,
      params.productId,
      params.variantId ?? null,
      params.warehouseId,
    ],
  );
  const alreadyRestored = prior.reduce((s, r) => s + Number(r.quantity), 0);
  let returnRemaining = params.returnQty - alreadyRestored;
  if (returnRemaining <= 0) return;
  const priorByConsumption = new Map(prior.map((r) => [r.consumptionId as string, r]));

  const consumptions = await tx.query(
    `SELECT c.id, c.quantity, c."unitCost"::text AS "unitCost",
            c."referenceId" AS "referenceId", c."cycleId" AS "cycleId",
            COALESCE((SELECT SUM(r2.quantity) FROM "CostingLotRestoration" r2
                      WHERE r2.tenant_id = $1 AND r2."consumptionId" = c.id), 0)::int
              AS restored
     FROM "CostingLotConsumption" c
     JOIN "CostingLot" l ON l.id = c."costingLotId" AND l.tenant_id = $1
     WHERE c.tenant_id = $1 AND c.type = 'FULFILLMENT'
       AND c."referenceType" = 'ORDER_ITEM'
       AND l."productId" = $2 AND l."variantId" IS NOT DISTINCT FROM $3
       AND l."warehouseId" = $4
     ORDER BY c."createdAt" DESC, c.id DESC`,
    [tenantId, params.productId, params.variantId ?? null, params.warehouseId],
  );
  const ownItemIds = new Set(params.orderItemIds ?? []);
  const isOwn = (c: Row) =>
    ownItemIds.has(c.referenceId as string) ||
    (params.cycleId != null && c.cycleId === params.cycleId);
  const ordered =
    ownItemIds.size > 0 || params.cycleId != null
      ? [...consumptions.filter(isOwn), ...consumptions.filter((c) => !isOwn(c))]
      : consumptions;

  const batches: {
    consumptionId: string;
    quantity: number;
    unitCost: string;
    existingRestorationId?: string;
  }[] = [];
  for (const c of ordered) {
    if (returnRemaining <= 0) break;
    const restorable = Number(c.quantity) - Number(c.restored);
    if (restorable <= 0) continue;
    const toRestore = Math.min(returnRemaining, restorable);
    batches.push({
      consumptionId: c.id as string,
      quantity: toRestore,
      unitCost: c.unitCost as string,
      existingRestorationId: priorByConsumption.get(c.id as string)?.id as
        | string
        | undefined,
    });
    returnRemaining -= toRestore;
  }
  if (returnRemaining > 0) {
    throw new BadRequestException(
      `Cannot restore cost for return: insufficient consumption history. ` +
        `Requested: ${params.returnQty}, available: ${params.returnQty - returnRemaining}`,
    );
  }
  for (const batch of batches) {
    if (batch.existingRestorationId) {
      await tx.query(
        `UPDATE "CostingLotRestoration" AS r
         SET quantity = r.quantity + $3
         WHERE r.tenant_id = $1 AND r.id = $2`,
        [tenantId, batch.existingRestorationId, batch.quantity],
      );
    } else {
      await tx.query(
        `INSERT INTO "CostingLotRestoration"
           (tenant_id, id, "consumptionId", "returnReferenceId", quantity, "unitCost")
         VALUES ($1,$2,$3,$4,$5,$6::numeric)`,
        [
          tenantId,
          randomUUID(),
          batch.consumptionId,
          params.returnReferenceId,
          batch.quantity,
          batch.unitCost,
        ],
      );
    }
    const lotNumber = `RET-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // Exact money: unitCost is the exact persisted decimal string;
    // totalCost = roundMoney(unitCost * qty) once (Prisma Decimal
    // mul then column-scale round — same at 2dp).
    const totalCost = moneyToString(
      roundMoney(mulMoney(money(batch.unitCost), String(batch.quantity))),
    );
    await tx.query(
      `INSERT INTO "CostingLot"
         (tenant_id, id, "productId", "variantId", "warehouseId", "lotNumber",
          "unitCost", "totalCost", quantity, "remainingQty", "receivedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7::numeric,$8::numeric,$9,$9,clock_timestamp())`,
      [
        tenantId,
        randomUUID(),
        params.productId,
        params.variantId,
        params.warehouseId,
        lotNumber,
        batch.unitCost,
        totalCost,
        batch.quantity,
      ],
    );
  }
}

/* ---------------- standalone closures (repository) ---------------- */

export class StockWriteDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /** 'stock.managed-operate' — operate() without caller tx. */
  operateManaged(
    tenantId: string,
    operation: 'reserve' | 'release' | 'deduct' | 'add' | 'scrap',
    params: StockOpParams,
  ): Promise<StockTarget[]> {
    return this.database.withTenant(
      tenantId,
      (tx) => operateManagedInTx(tx, tenantId, operation, params),
      WRITE,
    );
  }

  /** 'stock.physical-operate' — Serializable + retry, as Prisma. */
  operatePhysical(
    tenantId: string,
    operation: 'reserve' | 'release' | 'deduct' | 'add',
    params: StockOpParams,
  ): Promise<StockTarget[]> {
    return withSerializableRetry(() =>
      this.database.withTenant(
        tenantId,
        (tx) => operatePhysicalInTx(tx, tenantId, operation, params),
        WRITE_SER,
      ),
    );
  }

  /** 'stock.physical-bulk-adjust' — Serializable + retry. */
  bulkAdjustPhysical(
    tenantId: string,
    params: {
      warehouseId: string;
      reason: string;
      items: {
        productId: string;
        variantId?: string;
        quantity: number;
        binLocationId?: string;
        unitCost?: number;
      }[];
    },
  ): Promise<void> {
    return withSerializableRetry(() =>
      this.database.withTenant(
        tenantId,
        async (tx) => {
          for (const item of params.items) {
            const targets = await resolveTargetsInTx(tx, tenantId, {
              productId: item.productId,
              variantId: item.variantId,
              quantity: item.quantity,
              reference: params.reason,
            });
            const finalOp: 'add' | 'deduct' =
              item.quantity < 0 ? 'deduct' : 'add';
            const finalTargets =
              item.quantity < 0
                ? targets.map((t) => ({ ...t, qty: Math.abs(t.qty) }))
                : targets;
            await assertPhysicalAdjustableInTx(tx, tenantId, finalTargets);
            const physicalTargets = finalTargets.map((t) => ({
              productId: t.productId,
              variantId: t.variantId,
              warehouseId: params.warehouseId,
              qty: t.qty,
              binLocationId: item.binLocationId,
            }));
            if (finalOp === 'deduct') {
              const snaps = await applyPhysicalChangeInTx(
                tx, tenantId, physicalTargets, 'decrement', 'quantity',
              );
              await logPhysicalLedgerInTx(tx, tenantId, {
                snapshots: snaps,
                warehouseId: params.warehouseId,
                direction: 'OUT',
                type: 'PHYSICAL_ADJUSTMENT',
                reference: params.reason,
                performedBy: undefined,
                unitCost: item.unitCost,
              });
              await deductAdjustmentLotsInTx(tx, tenantId, {
                productId: item.productId,
                variantId: item.variantId,
                warehouseId: params.warehouseId,
                quantity: Math.abs(item.quantity),
              });
            } else {
              const snaps = await applyPhysicalChangeInTx(
                tx, tenantId, physicalTargets, 'increment', 'quantity',
              );
              await logPhysicalLedgerInTx(tx, tenantId, {
                snapshots: snaps,
                warehouseId: params.warehouseId,
                direction: 'IN',
                type: 'PHYSICAL_ADJUSTMENT',
                reference: params.reason,
                performedBy: undefined,
                unitCost: item.unitCost,
              });
              if (item.unitCost) {
                await createAdjustmentLotInTx(tx, tenantId, {
                  productId: item.productId,
                  variantId: item.variantId,
                  warehouseId: params.warehouseId,
                  quantity: item.quantity,
                  unitCost: item.unitCost,
                });
              }
              if (item.binLocationId) {
                for (const t of finalTargets) {
                  if (t.variantId) {
                    await tx.query(
                      `UPDATE "ProductVariant" AS v
                       SET "binLocationId" = $3, "updatedAt" = clock_timestamp()
                       WHERE v.tenant_id = $1 AND v.id = $2`,
                      [tenantId, t.variantId, item.binLocationId],
                    );
                  }
                }
              }
            }
          }
        },
        WRITE_SER,
      ),
    );
  }

  /** 'stock.physical-reservation' — Serializable + retry. */
  reserveAllocated(
    tenantId: string,
    params: Parameters<typeof reserveAllocatedInTx>[2],
  ): Promise<Row[]> {
    return withSerializableRetry(() =>
      this.database.withTenant(
        tenantId,
        (tx) => reserveAllocatedInTx(tx, tenantId, params),
        WRITE_SER,
      ),
    );
  }

  /** 'stock.physical-reservation' standalone (atomic hardening). */
  releaseAllocated(
    tenantId: string,
    params: Parameters<typeof releaseAllocatedInTx>[2],
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      (tx) => releaseAllocatedInTx(tx, tenantId, params),
      WRITE,
    );
  }

  /** 'stock.physical-reservation' standalone (atomic hardening). */
  fulfillAllocated(
    tenantId: string,
    params: Parameters<typeof fulfillAllocatedInTx>[2],
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      (tx) => fulfillAllocatedInTx(tx, tenantId, params),
      WRITE,
    );
  }

  /** 'stock.costing-fifo' standalone forms. */
  async consumeFifo(
    tenantId: string,
    params: FifoParams,
  ): Promise<FifoConsumed[]> {
    // Shortfall parity: Prisma's single claim statement COMMITTED
    // the partial consumption before throwing; commit here too,
    // then rethrow (transfer PARTIAL pattern).
    const outcome = await this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          return { ok: await consumeFifoInTx(tx, tenantId, params) };
        } catch (err) {
          if (err instanceof StockCostingShortfallError)
            return { shortfall: err };
          throw err;
        }
      },
      WRITE,
    );
    if ('shortfall' in outcome) throw outcome.shortfall;
    return outcome.ok;
  }
  consumeFifoAggregated(
    tenantId: string,
    params: FifoParams,
  ): Promise<FifoConsumed[]> {
    return this.database.withTenant(
      tenantId,
      (tx) => consumeFifoAggregatedInTx(tx, tenantId, params),
      WRITE,
    );
  }
  restoreForReturn(
    tenantId: string,
    params: Parameters<typeof restoreForReturnInTx>[2],
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      (tx) => restoreForReturnInTx(tx, tenantId, params),
      WRITE,
    );
  }
  createAdjustmentLot(
    tenantId: string,
    params: Parameters<typeof createAdjustmentLotInTx>[2],
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      (tx) => createAdjustmentLotInTx(tx, tenantId, params),
      WRITE,
    );
  }
  deductAdjustmentLots(
    tenantId: string,
    params: Parameters<typeof deductAdjustmentLotsInTx>[2],
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      (tx) => deductAdjustmentLotsInTx(tx, tenantId, params),
      WRITE,
    );
  }
}

/** Granular-key selection (packet23): flag OFF/unwired = Prisma;
 *  enabled but unwired DatabaseService throws, never silent. */
export function selectStockWrite(
  flags: { isClosureEnabled: (k: never, t?: string) => boolean } | undefined,
  repository: StockWriteDrizzleRepository | undefined,
  key: string,
  tenantId: string | undefined,
  requireTenant: () => string,
): { repository: StockWriteDrizzleRepository; tenantId: string } | null {
  if (!flags?.isClosureEnabled(key as never, tenantId)) return null;
  if (!repository)
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired; ` +
        'refusing to silently fall back to Prisma',
    );
  return { repository, tenantId: requireTenant() };
}
