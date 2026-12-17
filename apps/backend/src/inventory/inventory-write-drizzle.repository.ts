import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DatabaseService } from '../database/database.service';
import { money, mulMoney, roundMoney, moneyToString } from '../common/finance/money';
import {
  StockCostingShortfallError,
  StockTx,
  applyPhysicalChangeInTx,
  consumeFifoInTx,
  createAdjustmentLotInTx,
  deductAdjustmentLotsInTx,
  logPhysicalLedgerInTx,
  operateManagedInTx,
  operatePhysicalInTx,
  withSerializableRetry,
} from '../stock/stock-write-drizzle.repository';

/**
 * Packet23 batch A — inventory harder writes, dual-path flag OFF,
 * granular keys (never coarse 'inventory.writes'):
 *   inventory.adjust          adjust() all branches + bulkAdjust()
 *   inventory.transfer        transfer() standalone +
 *                             approveTransferRequest()
 *   inventory.physical-adjust physical controller adjust /
 *                             bulkAdjust / releaseReservation
 * Reuses stock-write legs in ONE withTenant tx per closure.
 *
 * PINNED: transfer() with caller tx (approve owns it here; other
 * callers' txs stay Prisma), every caller-tx stock leg.
 * Hardening divergences (golden-asserted): combo adjust, transfer,
 * physical-adjust costing legs were autocommitted sequences on
 * Prisma — here atomic per closure/per item. Transfer PARTIAL
 * closeout on FIFO shortfall is PRESERVED (committed, then the
 * shortfall error rethrown) exactly as Prisma's autocommit did.
 * Money: destination lot totalCost exact bignumber rounding-once
 * from the exact persisted unitCost string.
 */

type Row = Record<string, unknown>;
const WRITE = { accessMode: 'read-write', operationClass: 'write' } as const;
const WRITE_SER = { ...WRITE, isolationLevel: 'serializable' } as const;
const DESTRUCTIVE_RATIO = 0.9;

function assertNotDestructiveManaged(params: {
  itemName: string;
  onHand: number;
  reserved: number;
  removalQty: number;
  confirmed?: boolean;
}): void {
  if (params.removalQty <= 0) return;
  if (params.confirmed === true) return;
  const available = params.onHand - params.reserved;
  if (
    available > 0 &&
    params.removalQty / available < DESTRUCTIVE_RATIO
  ) {
    return;
  }
  if (available <= 0) {
    throw new BadRequestException({
      code: 'DESTRUCTIVE_ADJUSTMENT',
      message:
        `This adjustment would remove ${params.removalQty} from "${params.itemName}", ` +
        `which has no available stock (${params.onHand} on hand, ${params.reserved} reserved). ` +
        `Re-submit with confirmDestructive=true if this is intentional.`,
    });
  }
  throw new BadRequestException({
    code: 'DESTRUCTIVE_ADJUSTMENT',
    message:
      `This adjustment would remove ${params.removalQty} of ${available} available ` +
      `for "${params.itemName}" (${Math.round((params.removalQty / available) * 100)}%). ` +
      `Re-submit with confirmDestructive=true if this is intentional.`,
  });
}

async function recordManagedLedgerInTx(
  tx: StockTx,
  tenantId: string,
  p: {
    productId: string;
    variantId?: string;
    quantity: number;
    direction: string;
    type: string;
    stockBefore: number;
    stockAfter: number;
    referenceId: string;
    note: string;
    performedBy?: string;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO "ManagedStockLedger"
       (tenant_id, id, "productId", "variantId", quantity, direction, type,
        "stockBefore", "stockAfter", "referenceType", "referenceId", note,
        "performedById")
     VALUES ($1,$2,$3,$4,$5,$6::"MovementDirection",
             $7::"ManagedStockMovementType",$8,$9,
             'ADJUSTMENT'::"ReferenceEntity",$10,$11,$12)`,
    [
      tenantId,
      randomUUID(),
      p.productId,
      p.variantId ?? null,
      Math.abs(p.quantity),
      p.direction,
      p.type,
      p.stockBefore,
      p.stockAfter,
      p.referenceId,
      p.note,
      p.performedBy ?? null,
    ],
  );
}

export interface AdjustInput {
  productId?: string;
  quantity?: number;
  reason?: string;
  performedBy?: string;
  variantId?: string;
  comboId?: string;
  confirmDestructive?: boolean;
}
export interface AdjustOutcome {
  result: Row;
  notify: { productId: string; variantId: string | null; reason: string }[];
}

async function adjustInTx(
  tx: StockTx,
  tenantId: string,
  input: AdjustInput,
): Promise<AdjustOutcome> {
  const { productId, quantity, reason, performedBy, variantId, comboId } =
    input;
  // Guard product (exact Prisma order/messages).
  let guardProduct: Row | null = null;
  if (productId) {
    const rows = await tx.query(
      `SELECT p."availabilityMode"::text AS "availabilityMode",
              p."manageStock" AS "manageStock"
       FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
      [tenantId, productId],
    );
    guardProduct = rows[0] ?? null;
  } else if (variantId) {
    const rows = await tx.query(
      `SELECT p."availabilityMode"::text AS "availabilityMode",
              p."manageStock" AS "manageStock"
       FROM "ProductVariant" v
       JOIN "Product" p ON p.id = v."productId" AND p.tenant_id = $1
       WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1`,
      [tenantId, variantId],
    );
    guardProduct = rows[0] ?? null;
  }
  if (guardProduct) {
    if (guardProduct.availabilityMode === 'ALWAYS_IN_STOCK')
      throw new BadRequestException(
        'Product is always in stock — no adjustments allowed',
      );
    if (guardProduct.availabilityMode === 'ALWAYS_OUT_OF_STOCK')
      throw new BadRequestException(
        'Product is always out of stock — no adjustments allowed',
      );
    if (guardProduct.availabilityMode === 'INVENTORY_CONTROLLED')
      throw new BadRequestException(
        'Use Purchase Orders for inventory-controlled products',
      );
    if (!guardProduct.manageStock)
      throw new BadRequestException(
        'Stock tracking is disabled for this product',
      );
  }

  if (comboId) {
    const combos = await tx.query(
      `SELECT c.id, c.name FROM "Combo" c
       WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
      [tenantId, comboId],
    );
    if (combos.length === 0) throw new NotFoundException('Combo not found');
    const combo = combos[0];
    const items = await tx.query(
      `SELECT ci."productId" AS "productId", ci."variantId" AS "variantId",
              ci.quantity,
              p.name AS "productName", p."manageStock" AS "productManageStock",
              p.stock AS "productStock", p."reservedStock" AS "productReserved",
              v.sku AS "variantSku", v.stock AS "variantStock",
              v."reservedStock" AS "variantReserved"
       FROM "ComboItem" ci
       JOIN "Product" p ON p.id = ci."productId" AND p.tenant_id = $1
       LEFT JOIN "ProductVariant" v
         ON v.id = ci."variantId" AND v.tenant_id = $1
       WHERE ci.tenant_id = $1 AND ci."comboId" = $2
       ORDER BY ci.id ASC`,
      [tenantId, comboId],
    );
    const adjusted: Row[] = [];
    const skipped: string[] = [];
    const notify: AdjustOutcome['notify'] = [];
    for (const item of items) {
      const qty = (quantity || 0) * Number(item.quantity);
      if (item.variantId) {
        const avail = Number(item.variantStock ?? 0);
        if (qty < 0 && avail + qty < 0)
          throw new BadRequestException(
            `Insufficient stock for variant ${item.variantSku ?? 'unknown'}. Available: ${avail}, needed: ${Math.abs(qty)}.`,
          );
        assertNotDestructiveManaged({
          itemName: `variant ${item.variantSku ?? 'unknown'}`,
          onHand: avail,
          reserved: Number(item.variantReserved ?? 0),
          removalQty: Math.abs(Math.min(qty, 0)),
          confirmed: input.confirmDestructive,
        });
        await tx.query(
          `UPDATE "ProductVariant" AS v
           SET stock = v.stock + $3, "updatedAt" = clock_timestamp()
           WHERE v.tenant_id = $1 AND v.id = $2`,
          [tenantId, item.variantId, qty],
        );
        await recordManagedLedgerInTx(tx, tenantId, {
          productId: item.productId as string,
          variantId: item.variantId as string,
          quantity: Math.abs(qty),
          direction: qty > 0 ? 'IN' : 'OUT',
          type: qty > 0 ? 'MANUAL_ADD' : 'MANUAL_REMOVE',
          stockBefore: avail,
          stockAfter: avail + qty,
          referenceId: comboId,
          note: reason || `Combo "${combo.name}" stock adjustment`,
          performedBy,
        });
        adjusted.push({
          productId: item.productId,
          productName: item.productName,
          quantity: qty,
        });
        notify.push({
          productId: item.productId as string,
          variantId: item.variantId as string,
          reason: 'inventory-combo-adjust',
        });
      } else if (item.productManageStock) {
        const avail = Number(item.productStock);
        if (qty < 0 && avail + qty < 0)
          throw new BadRequestException(
            `Insufficient stock for product ${item.productName}. Available: ${avail}, needed: ${Math.abs(qty)}.`,
          );
        assertNotDestructiveManaged({
          itemName: item.productName as string,
          onHand: avail,
          reserved: Number(item.productReserved ?? 0),
          removalQty: Math.abs(Math.min(qty, 0)),
          confirmed: input.confirmDestructive,
        });
        await tx.query(
          `UPDATE "Product" AS p SET stock = p.stock + $3, "updatedAt" = clock_timestamp()
           WHERE p.tenant_id = $1 AND p.id = $2`,
          [tenantId, item.productId, qty],
        );
        await recordManagedLedgerInTx(tx, tenantId, {
          productId: item.productId as string,
          quantity: Math.abs(qty),
          direction: qty > 0 ? 'IN' : 'OUT',
          type: qty > 0 ? 'MANUAL_ADD' : 'MANUAL_REMOVE',
          stockBefore: avail,
          stockAfter: avail + qty,
          referenceId: comboId,
          note: reason || `Combo "${combo.name}" stock adjustment`,
          performedBy,
        });
        adjusted.push({
          productId: item.productId,
          productName: item.productName,
          quantity: qty,
        });
        notify.push({
          productId: item.productId as string,
          variantId: null,
          reason: 'inventory-combo-adjust',
        });
      } else {
        skipped.push(
          `${item.productName} (stock tracking not enabled — no change needed)`,
        );
      }
    }
    return {
      result: {
        id: combo.id,
        name: combo.name,
        items: adjusted,
        ...(skipped.length > 0 && {
          info: `${skipped.length} item(s) skipped: ${skipped.join('; ')}`,
        }),
      },
      notify,
    };
  }

  if (variantId) {
    const rows = await tx.query(
      `SELECT v.id, v.sku, v.stock AS "managedStockQuantity",
              v."reservedStock" AS "reservedStock", v."productId" AS "productId",
              p.name AS "productName"
       FROM "ProductVariant" v
       JOIN "Product" p ON p.id = v."productId" AND p.tenant_id = $1
       WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1`,
      [tenantId, variantId],
    );
    if (rows.length === 0) throw new NotFoundException('Variant not found');
    const variant = rows[0];
    const q = quantity ?? 0;
    if (q < 0 && Number(variant.managedStockQuantity) + q < 0)
      throw new BadRequestException(
        `Insufficient stock for variant ${variant.sku}. Available: ${variant.managedStockQuantity}, needed: ${Math.abs(q)}.`,
      );
    assertNotDestructiveManaged({
      itemName: `variant ${variant.sku}`,
      onHand: Number(variant.managedStockQuantity),
      reserved: Number(variant.reservedStock ?? 0),
      removalQty: Math.abs(Math.min(q, 0)),
      confirmed: input.confirmDestructive,
    });
    await operateManagedInTx(tx, tenantId, q >= 0 ? 'add' : 'scrap', {
      productId: variant.productId as string,
      variantId,
      quantity: Math.abs(q),
      reference: reason ? `adjust-${reason}` : 'manual-adjustment',
      performedBy,
      ledgerType: 'ADJUSTMENT',
    });
    return {
      result: {
        id: variant.id,
        sku: variant.sku,
        stock: Number(variant.managedStockQuantity) + q,
        productId: variant.productId,
        productName: variant.productName,
      },
      notify: [
        {
          productId: variant.productId as string,
          variantId,
          reason: 'inventory-variant-adjust',
        },
      ],
    };
  }

  if (!productId)
    throw new BadRequestException(
      'Either productId, variantId, or comboId is required',
    );
  const q = quantity ?? 0;
  const rows = await tx.query(
    `SELECT p.id, p.name, p.sku, p.type, p."manageStock" AS "manageStock",
            p.stock AS "managedStockQuantity",
            p."reservedStock" AS "reservedStock"
     FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
    [tenantId, productId],
  );
  if (rows.length === 0) throw new NotFoundException('Product not found');
  const product = rows[0];
  if (!product.manageStock)
    throw new BadRequestException(
      'This product does not manage stock. Stock adjustments are disabled.',
    );
  if (product.type === 'variable')
    throw new BadRequestException(
      'Variable products use variant-level stock management. Select a specific variant instead.',
    );
  if (q < 0 && Number(product.managedStockQuantity) + q < 0)
    throw new BadRequestException(
      `Insufficient stock for product ${product.name}. Available: ${product.managedStockQuantity}, needed: ${Math.abs(q)}.`,
    );
  assertNotDestructiveManaged({
    itemName: product.name as string,
    onHand: Number(product.managedStockQuantity),
    reserved: Number(product.reservedStock ?? 0),
    removalQty: Math.abs(Math.min(q, 0)),
    confirmed: input.confirmDestructive,
  });
  await operateManagedInTx(tx, tenantId, q >= 0 ? 'add' : 'scrap', {
    productId,
    quantity: Math.abs(q),
    reference: `adjust-${reason || 'Manual stock adjustment'}`,
    performedBy,
    ledgerType: 'ADJUSTMENT',
  });
  const after = await tx.query(
    `SELECT p.id, p.name, p.stock AS "managedStockQuantity", p.sku
     FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
    [tenantId, productId],
  );
  return {
    result: after[0],
    notify: [{ productId, variantId: null, reason: 'inventory-product-adjust' }],
  };
}

/* ---------------- transfer ---------------- */

export interface TransferDto {
  productId: string;
  variantId?: string;
  sourceLocation: string;
  destinationLocation: string;
  quantity: number;
  notes?: string;
  sourceBinId?: string;
  destinationBinId?: string;
  idempotencyKey?: string;
}

const TRANSFER_COLS =
  `t.tenant_id AS "tenantId", t.id, t."idempotencyKey" AS "idempotencyKey", ` +
  `t."sourceWarehouseId" AS "sourceWarehouseId", ` +
  `t."destWarehouseId" AS "destWarehouseId", t.status, t.notes, ` +
  `t."performedBy" AS "performedBy", t."requestedBy" AS "requestedBy", ` +
  `t."orderId" AS "orderId", (t."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(t."completedAt" AT TIME ZONE 'UTC') AS "completedAt"`;

function mapTransfer(r: Row): Row {
  return {
    ...r,
    createdAt: r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt as string),
    completedAt:
      r.completedAt == null
        ? null
        : r.completedAt instanceof Date
          ? r.completedAt
          : new Date(r.completedAt as string),
  };
}

class TransferPartialSignal {
  constructor(readonly error: StockCostingShortfallError) {}
}

async function transferInTx(
  tx: StockTx,
  tenantId: string,
  dto: TransferDto & { idempotencyKey: string },
  performedBy: string | undefined,
): Promise<Row> {
  const products = await tx.query(
    `SELECT p.id, p.name, p.type FROM "Product" p
     WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
    [tenantId, dto.productId],
  );
  const source = await tx.query(
    `SELECT w.id, w.name FROM "Warehouse" w
     WHERE w.tenant_id = $1 AND w.id = $2 LIMIT 1`,
    [tenantId, dto.sourceLocation],
  );
  const dest = await tx.query(
    `SELECT w.id, w.name FROM "Warehouse" w
     WHERE w.tenant_id = $1 AND w.id = $2 LIMIT 1`,
    [tenantId, dto.destinationLocation],
  );
  if (products.length === 0) throw new NotFoundException('Product not found');
  if (source.length === 0)
    throw new NotFoundException(
      `Source warehouse ${dto.sourceLocation} not found`,
    );
  if (dest.length === 0)
    throw new NotFoundException(
      `Destination warehouse ${dto.destinationLocation} not found`,
    );
  const product = products[0];
  if (dto.sourceLocation === dto.destinationLocation)
    throw new BadRequestException(
      'Source and destination warehouses must be different',
    );
  if (!dto.variantId && product.type === 'variable')
    throw new BadRequestException(
      'Variable products use variant-level stock management. Select a specific variant to transfer instead.',
    );
  if (dto.variantId) {
    const variants = await tx.query(
      `SELECT v.id, v."productId" AS "productId", v.sku
       FROM "ProductVariant" v WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1`,
      [tenantId, dto.variantId],
    );
    if (variants.length === 0) throw new NotFoundException('Variant not found');
    if (variants[0].productId !== dto.productId)
      throw new BadRequestException(
        `Variant ${variants[0].sku} does not belong to the selected product.`,
      );
  }
  const existing = await tx.query(
    `SELECT ${TRANSFER_COLS} FROM "StockTransfer" t
     WHERE t.tenant_id = $1 AND t."idempotencyKey" = $2 LIMIT 1`,
    [tenantId, dto.idempotencyKey],
  );
  if (existing.length > 0) return mapTransfer(existing[0]);

  const transferId = randomUUID();
  await tx.query(
    `INSERT INTO "StockTransfer"
       (tenant_id, id, "idempotencyKey", "sourceWarehouseId",
        "destWarehouseId", status, notes, "performedBy")
     VALUES ($1,$2,$3,$4,$5,'IN_PROGRESS',$6,$7)`,
    [
      tenantId,
      transferId,
      dto.idempotencyKey,
      dto.sourceLocation,
      dto.destinationLocation,
      dto.notes ?? null,
      performedBy ?? null,
    ],
  );
  const result = {
    id: transferId,
    productId: product.id,
    productName: product.name,
    quantity: dto.quantity,
    source: dto.sourceLocation,
    destination: dto.destinationLocation,
  };
  let consumedLots;
  try {
    consumedLots = await consumeFifoInTx(tx, tenantId, {
      productId: dto.productId,
      variantId: dto.variantId ?? null,
      warehouseId: dto.sourceLocation,
      quantity: dto.quantity,
      type: 'TRANSFER_OUT',
      referenceType: 'STOCK_TRANSFER',
      referenceId: transferId,
    });
  } catch (err) {
    if (err instanceof StockCostingShortfallError) {
      // Preserve Prisma autocommit PARTIAL closeout: commit the
      // header+PARTIAL stamp, rethrow after tx (signal below).
      // NOTE: FIFO claim legs before shortfall were also committed
      // by Prisma autocommit; here they commit too (same tx) —
      // identical final state.
      await tx.query(
        `UPDATE "StockTransfer" AS t
         SET status = 'PARTIAL', "completedAt" = clock_timestamp(), notes = $3
         WHERE t.tenant_id = $1 AND t.id = $2`,
        [
          tenantId,
          transferId,
          `${dto.notes ?? ''} — not executed: ${err.shortfall} of ${dto.quantity} unit(s) have no cost basis at ${source[0].name}. ${err.message}`.trim(),
        ],
      );
      throw new TransferPartialSignal(err);
    }
    throw err;
  }
  await operatePhysicalInTx(tx, tenantId, 'deduct', {
    productId: dto.productId,
    variantId: dto.variantId,
    quantity: dto.quantity,
    warehouseId: dto.sourceLocation,
    binLocationId: dto.sourceBinId,
    reference: `Transfer ${transferId} to ${dest[0].name}`,
    performedBy,
    ledgerType: 'TRANSFER_OUT',
    consumesReservation: false,
  });
  for (const consumed of consumedLots) {
    const destLotNumber = `TRF-${transferId.slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const consumption = await tx.query(
      `SELECT c.id FROM "CostingLotConsumption" c
       WHERE c.tenant_id = $1 AND c."costingLotId" = $2
         AND c.type = 'TRANSFER_OUT' AND c."referenceType" = 'STOCK_TRANSFER'
         AND c."referenceId" = $3 LIMIT 1`,
      [tenantId, consumed.lotId, transferId],
    );
    await tx.query(
      `INSERT INTO "CostingLot"
         (tenant_id, id, "productId", "variantId", "warehouseId", "lotNumber",
          "unitCost", "totalCost", quantity, "remainingQty", "receivedAt",
          "transferId", "sourceConsumptionId")
       VALUES ($1,$2,$3,$4,$5,$6,$7::numeric,$8::numeric,$9,$9,clock_timestamp(),$10,$11)`,
      [
        tenantId,
        randomUUID(),
        dto.productId,
        dto.variantId ?? null,
        dto.destinationLocation,
        destLotNumber,
        consumed.unitCost.toString(),
        moneyToString(roundMoney(mulMoney(money(consumed.unitCost.toString()), String(consumed.quantity)))),
        consumed.quantity,
        transferId,
        consumption[0]?.id ?? null,
      ],
    );
  }
  await operatePhysicalInTx(tx, tenantId, 'add', {
    productId: dto.productId,
    variantId: dto.variantId,
    quantity: dto.quantity,
    warehouseId: dto.destinationLocation,
    binLocationId: dto.destinationBinId,
    reference: `Transfer ${transferId} from ${source[0].name}`,
    performedBy,
    ledgerType: 'TRANSFER_IN',
  });
  await tx.query(
    `INSERT INTO "InventoryLog"
       (tenant_id, id, "productId", "variantId", quantity, type, reason, "performedBy")
     VALUES ($1,$2,$3,$4,$5,'transfer',$6,$7)`,
    [
      tenantId,
      randomUUID(),
      dto.productId,
      dto.variantId ?? null,
      dto.quantity,
      `Transferred ${dto.quantity} units from ${source[0].name} to ${dest[0].name}${dto.notes ? ': ' + dto.notes : ''}`,
      performedBy ?? null,
    ],
  );
  await tx.query(
    `UPDATE "StockTransfer" AS t
     SET status = 'COMPLETED', "completedAt" = clock_timestamp()
     WHERE t.tenant_id = $1 AND t.id = $2`,
    [tenantId, transferId],
  );
  return result;
}

async function loadTransferRequestInTx(
  tx: StockTx,
  tenantId: string,
  id: string,
): Promise<Row> {
  const rows = await tx.query(
    `SELECT ${TRANSFER_COLS} FROM "StockTransfer" t
     WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1`,
    [tenantId, id],
  );
  if (rows.length === 0)
    throw new NotFoundException('Transfer request not found');
  const r = mapTransfer(rows[0]);
  const whRows = await tx.query(
    `SELECT w.id, w.name, w.type::text AS type FROM "Warehouse" w
     WHERE w.tenant_id = $1 AND w.id = ANY($2)`,
    [tenantId, [r.sourceWarehouseId, r.destWarehouseId]],
  );
  const whById = new Map(whRows.map((w) => [w.id as string, w]));
  const wh = (wid: unknown) => {
    const w = whById.get(wid as string);
    return w ? { id: w.id, name: w.name, type: w.type } : null;
  };
  const itemRows = await tx.query(
    `SELECT i.tenant_id AS "tenantId", i.id, i."transferId" AS "transferId",
            i."productId" AS "productId", i."variantId" AS "variantId",
            i.quantity, (i."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
            p.id AS "prod__id", p.name AS "prod__name", p.sku AS "prod__sku",
            v.id AS "var__id", v.sku AS "var__sku"
     FROM "StockTransferItem" i
     LEFT JOIN "Product" p ON p.id = i."productId" AND p.tenant_id = $1
     LEFT JOIN "ProductVariant" v ON v.id = i."variantId" AND v.tenant_id = $1
     WHERE i.tenant_id = $1 AND i."transferId" = $2
     ORDER BY i."createdAt" ASC, i.id ASC`,
    [tenantId, id],
  );
  let requestedByUser: Row | null = null;
  if (r.requestedBy) {
    const userRows = await tx.query(
      `SELECT u.id, u."firstName" AS "firstName", u."lastName" AS "lastName", u.email
       FROM "UserProfile" u WHERE u.tenant_id = $1 AND u.id = $2 LIMIT 1`,
      [tenantId, r.requestedBy],
    );
    requestedByUser = userRows.length
      ? {
          id: userRows[0].id,
          firstName: userRows[0].firstName,
          lastName: userRows[0].lastName,
          email: userRows[0].email,
        }
      : null;
  }
  return {
    ...r,
    sourceWarehouse: wh(r.sourceWarehouseId),
    destWarehouse: wh(r.destWarehouseId),
    items: itemRows.map((i) => ({
      tenantId: i.tenantId,
      id: i.id,
      transferId: i.transferId,
      productId: i.productId,
      variantId: i.variantId,
      quantity: i.quantity,
      createdAt:
        i.createdAt instanceof Date
          ? i.createdAt
          : new Date(i.createdAt as string),
      product:
        i.prod__id == null
          ? null
          : { id: i.prod__id, name: i.prod__name, sku: i.prod__sku },
      variant: i.var__id == null ? null : { id: i.var__id, sku: i.var__sku },
    })),
    requestedByUser,
  };
}

/* ---------------- physical controller closures ---------------- */

async function assertNotDestructivePhysicalInTx(
  tx: StockTx,
  tenantId: string,
  params: {
    productId: string;
    variantId?: string;
    warehouseId: string;
    removalQty: number;
    confirmed?: boolean;
  },
): Promise<void> {
  if (params.removalQty <= 0) return;
  if (params.confirmed === true) return;
  const rows = await tx.query(
    `SELECT pi.id, pi.quantity, pi."reservedQuantity" AS "reservedQuantity"
     FROM "PhysicalInventory" pi
     WHERE pi.tenant_id = $1 AND pi."productId" = $2
       AND ($3::text IS NULL OR pi."variantId" = $3)
       AND pi."warehouseId" = $4
     ORDER BY pi.id ASC FOR UPDATE`,
    [tenantId, params.productId, params.variantId ?? null, params.warehouseId],
  );
  const totalQty = rows.reduce((s, r) => s + Number(r.quantity), 0);
  const totalReserved = rows.reduce(
    (s, r) => s + Number(r.reservedQuantity),
    0,
  );
  const available = totalQty - totalReserved;
  if (available > 0 && params.removalQty / available < DESTRUCTIVE_RATIO)
    return;
  if (available <= 0) {
    throw new BadRequestException({
      code: 'DESTRUCTIVE_ADJUSTMENT',
      message:
        `This adjustment would remove ${params.removalQty} from a location with no ` +
        `available stock (${totalQty} on hand, ${totalReserved} reserved). ` +
        `Re-submit with confirmDestructive=true if this is intentional.`,
    });
  }
  throw new BadRequestException({
    code: 'DESTRUCTIVE_ADJUSTMENT',
    message:
      `This adjustment would remove ${params.removalQty} of ${available} available ` +
      `at this location (${Math.round((params.removalQty / available) * 100)}%). ` +
      `Re-submit with confirmDestructive=true if this is intentional.`,
  });
}

async function assertNotVariableInTx(
  tx: StockTx,
  tenantId: string,
  productId: string | undefined,
  variantId: string | undefined,
): Promise<void> {
  if (!variantId && productId) {
    const rows = await tx.query(
      `SELECT p.type FROM "Product" p
       WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
      [tenantId, productId],
    );
    if (rows[0]?.type === 'variable')
      throw new BadRequestException(
        'Variable products use variant-level stock management. Select a specific variant instead.',
      );
  }
}

export interface PhysicalAdjustItem {
  productId: string;
  variantId?: string;
  warehouseId: string;
  quantity: number;
  reason: string;
  binLocationId?: string;
  unitCost?: number;
  confirmDestructive?: boolean;
  performedBy: string;
}

async function physicalAdjustItemInTx(
  tx: StockTx,
  tenantId: string,
  dto: PhysicalAdjustItem,
): Promise<void> {
  await assertNotDestructivePhysicalInTx(tx, tenantId, {
    productId: dto.productId,
    variantId: dto.variantId,
    warehouseId: dto.warehouseId,
    removalQty: Math.abs(Math.min(dto.quantity, 0)),
    confirmed: dto.confirmDestructive,
  });
  await operatePhysicalInTx(tx, tenantId, 'add', {
    productId: dto.productId,
    variantId: dto.variantId,
    warehouseId: dto.warehouseId,
    quantity: dto.quantity,
    reference: dto.reason,
    ledgerType: 'PHYSICAL_ADJUSTMENT',
    binLocationId: dto.binLocationId,
    unitCost: dto.unitCost,
    performedBy: dto.performedBy,
  });
  // Costing legs inside the SAME tx (Prisma: post-commit separate
  // writes — atomicity hardening, golden-asserted).
  if (dto.quantity > 0 && dto.unitCost) {
    await createAdjustmentLotInTx(tx, tenantId, {
      productId: dto.productId,
      variantId: dto.variantId,
      warehouseId: dto.warehouseId,
      quantity: dto.quantity,
      unitCost: dto.unitCost,
    });
  }
  if (dto.quantity < 0) {
    await deductAdjustmentLotsInTx(tx, tenantId, {
      productId: dto.productId,
      variantId: dto.variantId,
      warehouseId: dto.warehouseId,
      quantity: Math.abs(dto.quantity),
    });
  }
}

/* ---------------- repository ---------------- */

export class InventoryWriteDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /** 'inventory.adjust' — Serializable + whole-tx retry (product
   *  branch contract; combo/variant get the same stronger tx). */
  adjust(tenantId: string, input: AdjustInput): Promise<AdjustOutcome> {
    return withSerializableRetry(() =>
      this.database.withTenant(
        tenantId,
        (tx) => adjustInTx(tx, tenantId, input),
        WRITE_SER,
      ),
    );
  }

  /** 'inventory.transfer' standalone. */
  async transfer(
    tenantId: string,
    dto: TransferDto,
    performedBy?: string,
  ): Promise<Row> {
    const idempotencyKey: string = dto.idempotencyKey?.trim()
      ? dto.idempotencyKey
      : randomUUID();
    try {
      return await this.database.withTenant(
        tenantId,
        async (tx) => {
          try {
            return await transferInTx(
              tx,
              tenantId,
              { ...dto, idempotencyKey },
              performedBy,
            );
          } catch (err) {
            if (err instanceof TransferPartialSignal) {
              // Commit PARTIAL closeout, then surface shortfall.
              return { __partialError: err.error } as unknown as Row;
            }
            throw err;
          }
        },
        WRITE,
      ).then((r) => {
        const partial = (r as { __partialError?: Error }).__partialError;
        if (partial) throw partial;
        return r;
      });
    } catch (err) {
      // Concurrent same-key race: winner's transfer is the answer.
      if ((err as { code?: string })?.code === '23505') {
        const winner = await this.database.withTenant(
          tenantId,
          async (tx) => {
            const rows = await tx.query(
              `SELECT ${TRANSFER_COLS} FROM "StockTransfer" t
               WHERE t.tenant_id = $1 AND t."idempotencyKey" = $2 LIMIT 1`,
              [tenantId, idempotencyKey],
            );
            return rows.length ? mapTransfer(rows[0]) : null;
          },
          WRITE,
        );
        if (winner) return winner;
      }
      throw err;
    }
  }

  /** 'inventory.transfer' — approve request, all items one tx. */
  async approveTransferRequest(
    tenantId: string,
    id: string,
    performedBy: string,
  ): Promise<Row> {
    const executed: string[] = [];
    let requestItems: Row[] = [];
    try {
      await this.database.withTenant(
        tenantId,
        async (tx) => {
          const rows = await tx.query(
            `SELECT t.id, t.status, t.notes,
                    t."sourceWarehouseId" AS "sourceWarehouseId",
                    t."destWarehouseId" AS "destWarehouseId"
             FROM "StockTransfer" t
             WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1`,
            [tenantId, id],
          );
          if (rows.length === 0)
            throw new NotFoundException('Transfer request not found');
          const request = rows[0];
          const items = await tx.query(
            `SELECT i.id, i."productId" AS "productId",
                    i."variantId" AS "variantId", i.quantity
             FROM "StockTransferItem" i
             WHERE i.tenant_id = $1 AND i."transferId" = $2
             ORDER BY i.id ASC`,
            [tenantId, id],
          );
          if (items.length === 0)
            throw new BadRequestException(
              'Transfer request has no items to move',
            );
          if (request.status !== 'REQUESTED')
            throw new ConflictException(
              `Transfer request is already ${(request.status as string).toLowerCase().replace('_', ' ')}`,
            );
          requestItems = items;
          const claimed = await tx.query(
            `UPDATE "StockTransfer" AS t SET status = 'APPROVING'
             WHERE t.tenant_id = $1 AND t.id = $2 AND t.status = 'REQUESTED'
             RETURNING t.id`,
            [tenantId, id],
          );
          if (claimed.length !== 1)
            throw new ConflictException('Transfer request was already handled');
          for (const item of items) {
            const movement = await transferInTx(
              tx,
              tenantId,
              {
                productId: item.productId as string,
                variantId: (item.variantId as string | null) ?? undefined,
                sourceLocation: request.sourceWarehouseId as string,
                destinationLocation: request.destWarehouseId as string,
                quantity: Number(item.quantity),
                notes: `Approved POS transfer request ${id}`,
                idempotencyKey: `APPROVE_${id}_${item.id}`,
              },
              performedBy,
            );
            executed.push(movement.id as string);
          }
          await tx.query(
            `UPDATE "StockTransfer" AS t
             SET status = 'FULFILLED', "completedAt" = clock_timestamp(), notes = $3
             WHERE t.tenant_id = $1 AND t.id = $2`,
            [
              tenantId,
              id,
              `${request.notes ?? ''} — fulfilled: ${executed.join(', ')}`.trim(),
            ],
          );
        },
        WRITE,
      );
    } catch (err) {
      const failure = (err as Error).message ?? 'unknown error';
      // Closeout outside the rolled-back tx (Prisma parity). A
      // TransferPartialSignal inside approve: Prisma approve tx
      // would roll back the PARTIAL header too — same here.
      const cause =
        err instanceof TransferPartialSignal ? err.error : err;
      await this.database.withTenant(
        tenantId,
        async (tx) => {
          await tx.query(
            `UPDATE "StockTransfer" AS t
             SET status = 'APPROVAL_FAILED', notes = $3
             WHERE t.tenant_id = $1 AND t.id = $2
               AND t.status IN ('REQUESTED', 'APPROVING')`,
            [
              tenantId,
              id,
              `approval failed, no stock moved (0/${requestItems.length || '?'} item(s)): ${(cause as Error).message ?? failure}`.trim(),
            ],
          );
        },
        WRITE,
      );
      throw cause;
    }
    return this.database.withTenant(
      tenantId,
      (tx) => loadTransferRequestInTx(tx, tenantId, id),
      WRITE,
    );
  }

  /** 'inventory.physical-adjust' single. */
  async physicalAdjust(
    tenantId: string,
    dto: PhysicalAdjustItem,
  ): Promise<void> {
    if (dto.quantity > 0 && (!dto.unitCost || dto.unitCost <= 0))
      throw new BadRequestException('Unit cost is required when adding stock');
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        await assertNotVariableInTx(tx, tenantId, dto.productId, dto.variantId);
        await physicalAdjustItemInTx(tx, tenantId, dto);
      },
      WRITE,
    );
  }

  /** 'inventory.physical-adjust' bulk: fail-fast guard pass, then
   *  per-item tx (Prisma shape preserved). */
  async physicalBulkAdjust(
    tenantId: string,
    dto: {
      warehouseId: string;
      reason: string;
      confirmDestructive?: boolean;
      items: Omit<PhysicalAdjustItem, 'warehouseId' | 'reason' | 'performedBy'>[];
      performedBy: string;
    },
  ): Promise<void> {
    const hasPositive = dto.items.some((i) => i.quantity > 0);
    const hasNegative = dto.items.some((i) => i.quantity < 0);
    if (hasPositive && hasNegative)
      throw new BadRequestException(
        'Cannot mix positive and negative adjustments in the same request',
      );
    for (const item of dto.items) {
      if (item.quantity > 0 && (!item.unitCost || item.unitCost <= 0))
        throw new BadRequestException(`Unit cost is required when adding stock`);
    }
    await this.database.withTenant(
      tenantId,
      async (tx) => {
        for (const item of dto.items)
          await assertNotVariableInTx(tx, tenantId, item.productId, item.variantId);
        for (const item of dto.items) {
          await assertNotDestructivePhysicalInTx(tx, tenantId, {
            productId: item.productId,
            variantId: item.variantId,
            warehouseId: dto.warehouseId,
            removalQty: Math.abs(Math.min(item.quantity, 0)),
            confirmed: dto.confirmDestructive,
          });
        }
      },
      WRITE,
    );
    for (const item of dto.items) {
      await this.database.withTenant(
        tenantId,
        (tx) =>
          physicalAdjustItemInTx(tx, tenantId, {
            ...item,
            warehouseId: dto.warehouseId,
            reason: dto.reason,
            confirmDestructive: dto.confirmDestructive,
            performedBy: dto.performedBy,
          }),
        WRITE,
      );
    }
  }

  /** 'inventory.physical-adjust' releaseReservation, all branches. */
  async releaseReservation(
    tenantId: string,
    id: string,
    performedBy: string,
  ): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const records = await tx.query(
          `SELECT pi.id, pi."productId" AS "productId",
                  pi."warehouseId" AS "warehouseId",
                  pi."reservedQuantity" AS "reservedQuantity"
           FROM "PhysicalInventory" pi
           WHERE pi.tenant_id = $1 AND pi.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (records.length > 0) {
          const record = records[0];
          if (Number(record.reservedQuantity) <= 0)
            return { ok: true, message: 'No active reservation to release' };
          await operatePhysicalInTx(tx, tenantId, 'release', {
            productId: record.productId as string,
            warehouseId: record.warehouseId as string,
            quantity: Number(record.reservedQuantity),
            reference: 'manual-release',
            performedBy,
          });
          return { ok: true };
        }
        const orderItems = await tx.query(
          `SELECT oi.id, oi."productId" AS "productId",
                  oi."variantId" AS "variantId", oi.quantity,
                  oi."managedStockReserved" AS "managedStockReserved",
                  o."displayId" AS "displayId"
           FROM "OrderItem" oi
           JOIN "Order" o ON o.id = oi."orderId" AND o.tenant_id = $1
           WHERE oi.tenant_id = $1 AND oi.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (orderItems.length > 0 && orderItems[0].managedStockReserved) {
          const oi = orderItems[0];
          await operateManagedInTx(tx, tenantId, 'release', {
            productId: oi.productId as string,
            variantId: (oi.variantId as string | null) ?? undefined,
            quantity: Number(oi.quantity),
            reference: `Manual release: ${oi.displayId}`,
            performedBy,
            ledgerType: 'CANCEL_RELEASE',
          });
          await tx.query(
            `UPDATE "OrderItem" AS oi SET "managedStockReserved" = false
             WHERE oi.tenant_id = $1 AND oi.id = $2`,
            [tenantId, oi.id],
          );
          return { ok: true };
        }
        const comps = await tx.query(
          `SELECT c.id, c."productId" AS "productId",
                  c."variantId" AS "variantId",
                  c."totalQuantity" AS "totalQuantity",
                  c."managedStockReserved" AS "managedStockReserved",
                  o."displayId" AS "displayId"
           FROM "OrderItemComboComponent" c
           JOIN "OrderItem" oi ON oi.id = c."orderItemId" AND oi.tenant_id = $1
           JOIN "Order" o ON o.id = oi."orderId" AND o.tenant_id = $1
           WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (comps.length > 0 && comps[0].managedStockReserved) {
          const comp = comps[0];
          await operateManagedInTx(tx, tenantId, 'release', {
            productId: comp.productId as string,
            variantId: (comp.variantId as string | null) ?? undefined,
            quantity: Number(comp.totalQuantity),
            reference: `Manual release: ${comp.displayId}`,
            performedBy,
            ledgerType: 'CANCEL_RELEASE',
          });
          await tx.query(
            `UPDATE "OrderItemComboComponent" AS c
             SET "managedStockReserved" = false
             WHERE c.tenant_id = $1 AND c.id = $2`,
            [tenantId, comp.id],
          );
          return { ok: true };
        }
        throw new NotFoundException('Reservation not found');
      },
      WRITE,
    );
  }
}

// Re-exported for golden/service wiring convenience.
export { applyPhysicalChangeInTx, logPhysicalLedgerInTx };
