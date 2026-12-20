import { BadRequestException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  hasExistingPhysicalReservationInTx,
  isInventoryManagementEnabledInTx,
  physicalAvailabilityByWarehouseInTx,
} from './stock-read-drizzle';
import {
  operateManagedInTx,
  reserveAllocatedInTx,
  type StockTx,
} from './stock-write-drizzle.repository';
import type { StockEngineDecision } from './stock-router.service';

/**
 * Packet28-B — shared SQL InTx leaves for the reserve/verify stock
 * legs, JOINING the caller's TenantTx (never opens its own tx,
 * never splits an owning exactly-once closure across pools). No
 * closure key of their own: the owning closure's flag governs
 * ('orders.create' packet26, 'exchange.create' + 'checkout-leads.
 * convert' packet28), so flag OFF is byte-identical Prisma.
 *
 * reserveLineInTx is the OrdersService.resolveAndApplyStock
 * ('reserve') twin, extracted verbatim from the packet26-D
 * orders-create private resolveReserveInTx (which now delegates
 * here) and parameterised only by performedBy (orders.create /
 * leads pass none, exchange passes the actor email — exactly the
 * Prisma call sites). verifyStockForOrderInTx is the
 * OrdersService.verifyStockForOrder twin (combo + standalone,
 * MANAGED_STOCK + INVENTORY_CONTROLLED branches, Bangla
 * insufficient-stock messages preserved byte-for-byte).
 *
 * SQL-first (DEC-1): parameterized pure SQL on tx.query,
 * tenant_id = $1 explicit on every statement (defence-in-depth
 * over withTenant RLS; the Prisma forms filter by id only and
 * rely on RLS). The StockRouter decision stays the pure bound
 * dep (service-owned), exactly as orders.create binds it.
 * Pinned stabilisations (packet26 precedent): first physical row
 * ORDER BY id (Prisma findFirst order unspecified); warehouse
 * tie-breaks deterministic by id via the stock-read leaf.
 * Errors surface; no silent Prisma fallback.
 */

export type ResolveStockDecision = (
  availabilityMode: string | null | undefined,
  opType: string,
  imEnabled: boolean,
  syncManagedStock?: boolean,
) => StockEngineDecision;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** choosePhysicalWarehouse twin (pure; preferred warehouse first). */
export function choosePhysicalWarehouseExact(
  byWarehouse: Map<string, number>,
  preferredWarehouseId: string | null | undefined,
  quantity: number,
): string | null {
  const candidates = [...byWarehouse.keys()].sort((a, b) =>
    a === preferredWarehouseId ? -1 : b === preferredWarehouseId ? 1 : 0,
  );
  return candidates.find((w) => (byWarehouse.get(w) ?? 0) >= quantity) ?? null;
}

export async function ensureActiveCycleInTx(
  tx: StockTx,
  tenantId: string,
  orderId: string,
): Promise<string> {
  const existing = await tx.query(
    `SELECT osc.id FROM "OrderStockCycle" osc
     WHERE osc.tenant_id = $1 AND osc."orderId" = $2
       AND osc.status = 'ACTIVE' LIMIT 1`,
    [tenantId, orderId],
  );
  if (existing[0]) return existing[0].id as string;
  const cycleId = randomUUID();
  await tx.query(
    `INSERT INTO "OrderStockCycle" (tenant_id, id, "orderId", status,
       "createdAt", "updatedAt")
     VALUES ($1,$2,$3,'ACTIVE',${NOW_UTC},${NOW_UTC})`,
    [tenantId, cycleId, orderId],
  );
  return cycleId;
}

/** StockService.getAvailableStock(tx) twin (managed counters). */
export async function availableStockInTx(
  tx: StockTx,
  tenantId: string,
  productId: string,
  variantId?: string | null,
): Promise<{ stock: number; reserved: number; available: number }> {
  if (variantId) {
    const rows = await tx.query(
      `SELECT v.stock AS "managedStockQuantity", v."reservedStock"
       FROM "ProductVariant" v
       WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1`,
      [tenantId, variantId],
    );
    if (!rows[0]) throw new NotFoundException(`Variant ${variantId} not found`);
    const stock = Number(rows[0].managedStockQuantity ?? 0);
    const reserved = Number(rows[0].reservedStock ?? 0);
    return { stock, reserved, available: stock - reserved };
  }
  const rows = await tx.query(
    `SELECT p.stock AS "managedStockQuantity", p."reservedStock"
     FROM "Product" p
     WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
    [tenantId, productId],
  );
  if (!rows[0]) throw new NotFoundException(`Product ${productId} not found`);
  const stock = Number(rows[0].managedStockQuantity ?? 0);
  const reserved = Number(rows[0].reservedStock ?? 0);
  return { stock, reserved, available: stock - reserved };
}

/** resolveAndApplyStock('reserve') SQL twin (packet26-D extract). */
export async function reserveLineInTx(
  tx: StockTx,
  tenantId: string,
  resolveStockDecision: ResolveStockDecision,
  params: {
    productId?: string | null;
    variantId?: string | null;
    quantity: number;
    reference: string;
    orderId: string;
    orderItemId: string;
    performedBy?: string;
  },
): Promise<void> {
  if (!params.productId) return;
  const productRows = await tx.query(
    `SELECT p."availabilityMode"::text AS "availabilityMode",
            p."warehouseId", p."syncManagedStock"
     FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
    [tenantId, params.productId],
  );
  const product = productRows[0];
  const imEnabled = await isInventoryManagementEnabledInTx(tx, tenantId);
  const decision = resolveStockDecision(
    product?.availabilityMode as string | undefined,
    'reserve',
    imEnabled,
    (product?.syncManagedStock as boolean | null) ?? undefined,
  );
  let wh = (product?.warehouseId as string | null) ?? undefined;
  if (!wh && decision.pi !== 'skip') {
    const firstStock = await tx.query(
      `SELECT pi."warehouseId" FROM "PhysicalInventory" pi
       WHERE pi.tenant_id = $1 AND pi."productId" = $2
         AND pi."variantId" IS NOT DISTINCT FROM $3
       ORDER BY pi.id ASC LIMIT 1`,
      [tenantId, params.productId, params.variantId || null],
    );
    if (firstStock[0]) wh = firstStock[0].warehouseId as string;
  }
  if (decision.ms !== 'skip') {
    const shouldApplyMs =
      !decision.msConditionalOnSync || product?.syncManagedStock;
    if (shouldApplyMs) {
      await operateManagedInTx(tx, tenantId, decision.ms as 'reserve', {
        productId: params.productId,
        variantId: params.variantId || undefined,
        quantity: params.quantity,
        reference: params.reference,
        performedBy: params.performedBy,
      });
      if (decision.ms === 'reserve')
        await tx.query(
          `UPDATE "OrderItem" oi SET "managedStockReserved" = true
           WHERE oi.tenant_id = $1 AND oi.id = $2`,
          [tenantId, params.orderItemId],
        );
    }
  }
  if (decision.pi === 'allocate') {
    const cycleId = await ensureActiveCycleInTx(tx, tenantId, params.orderId);
    const alreadyReserved = await hasExistingPhysicalReservationInTx(
      tx,
      tenantId,
      params.orderId,
      params.orderItemId,
      undefined,
      cycleId,
    );
    if (!alreadyReserved) {
      const availability = await physicalAvailabilityByWarehouseInTx(
        tx,
        tenantId,
        params.productId,
        params.variantId,
      );
      if (availability.rowCount === 0)
        throw new BadRequestException(
          `Insufficient physical stock. No physical inventory record found.`,
        );
      const chosen = choosePhysicalWarehouseExact(
        availability.byWarehouse,
        wh,
        params.quantity,
      );
      if (!chosen)
        throw new BadRequestException(
          `Insufficient physical stock. Available: ${availability.totalAvailable}, needed: ${params.quantity}.`,
        );
      await reserveAllocatedInTx(tx, tenantId, {
        orderId: params.orderId,
        cycleId,
        orderItemId: params.orderItemId,
        productId: params.productId,
        variantId: params.variantId ?? undefined,
        warehouseId: chosen,
        quantity: params.quantity,
      });
    }
  }
}

/**
 * OrdersService.verifyStockForOrder SQL twin. Item order mirrors
 * Prisma's unspecified include order pinned to (createdAt, id);
 * product/variant joins carry tenant predicates so cross-tenant
 * relation rows narrow to null exactly as under RLS.
 */
export async function verifyStockForOrderInTx(
  tx: StockTx,
  tenantId: string,
  resolveStockDecision: ResolveStockDecision,
  orderId: string,
): Promise<void> {
  const orderRows = await tx.query(
    `SELECT o.id, o."displayId" FROM "Order" o
     WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
    [tenantId, orderId],
  );
  if (!orderRows[0]) return;
  const displayId = orderRows[0].displayId as string;
  const itemRows = await tx.query(
    `SELECT i.id, i."productId", i."variantId", i."comboId", i.quantity,
            i."isManual", i."managedStockReserved",
            p.id AS "product__id",
            p."availabilityMode"::text AS "product__availabilityMode",
            p."manageStock" AS "product__manageStock",
            p."warehouseId" AS "product__warehouseId",
            p.name AS "product__name",
            p."syncManagedStock" AS "product__syncManagedStock"
     FROM "OrderItem" i
     LEFT JOIN "Product" p ON p.id = i."productId" AND p.tenant_id = $1
     WHERE i.tenant_id = $1 AND i."orderId" = $2
     ORDER BY i."createdAt" ASC, i.id ASC`,
    [tenantId, orderId],
  );

  const cycleId = await ensureActiveCycleInTx(tx, tenantId, orderId);
  const imEnabled = await isInventoryManagementEnabledInTx(tx, tenantId);

  for (const item of itemRows) {
    // ── 1. Combo Items ──────────────────────────────────────────
    if (item.comboId) {
      const components = await tx.query(
        `SELECT c.id, c."productId", c."variantId", c."totalQuantity",
                c."managedStockReserved",
                p.id AS "product__id",
                p."availabilityMode"::text AS "product__availabilityMode",
                p."manageStock" AS "product__manageStock",
                p."warehouseId" AS "product__warehouseId",
                p.name AS "product__name",
                p."syncManagedStock" AS "product__syncManagedStock"
         FROM "OrderItemComboComponent" c
         LEFT JOIN "Product" p ON p.id = c."productId" AND p.tenant_id = $1
         WHERE c.tenant_id = $1 AND c."orderItemId" = $2
         ORDER BY c.id ASC`,
        [tenantId, item.id],
      );
      for (const comp of components) {
        // Prisma include: product is a required relation; a missing
        // (cross-tenant) product row would throw there — narrow to
        // the same failure instead of silently skipping.
        if (!comp.product__id)
          throw new BadRequestException(
            `Combo component product ${comp.productId as string} not found`,
          );
        const compMode = comp.product__availabilityMode as string;
        const compName = comp.product__name as string;
        if (compMode === 'ALWAYS_OUT_OF_STOCK') {
          throw new BadRequestException(
            `Product "${compName}" in combo is out of stock and cannot be ordered`,
          );
        }
        if (compMode === 'MANAGED_STOCK' && comp.product__manageStock) {
          if (!comp.managedStockReserved) {
            const avail = await availableStockInTx(
              tx,
              tenantId,
              comp.productId as string,
              comp.variantId as string | null,
            );
            if (avail.available < Number(comp.totalQuantity)) {
              throw new BadRequestException(
                `Insufficient managed stock for combo component "${compName}". Available: ${avail.available}, needed: ${comp.totalQuantity as number}.`,
              );
            }
            await operateManagedInTx(tx, tenantId, 'reserve', {
              productId: comp.productId as string,
              variantId: (comp.variantId as string | null) ?? undefined,
              quantity: Number(comp.totalQuantity),
              reference: `Order Confirm Reserve: ${displayId}`,
              performedBy: 'system',
            });
            await tx.query(
              `UPDATE "OrderItemComboComponent" c
               SET "managedStockReserved" = true
               WHERE c.tenant_id = $1 AND c.id = $2`,
              [tenantId, comp.id],
            );
          }
        }
        const decision = resolveStockDecision(
          compMode,
          'allocate',
          imEnabled,
          (comp.product__syncManagedStock as boolean | null) ?? undefined,
        );
        if (decision.pi !== 'skip') {
          const availability = await physicalAvailabilityByWarehouseInTx(
            tx,
            tenantId,
            comp.productId as string,
            comp.variantId as string | null,
          );
          if (availability.rowCount === 0) {
            throw new BadRequestException(
              `"${compName}" in combo has no physical stock record. Cannot confirm order without physical stock when Inventory Management is active.`,
            );
          }
          const alreadyReserved = await hasExistingPhysicalReservationInTx(
            tx,
            tenantId,
            orderId,
            undefined,
            comp.id as string,
            cycleId,
          );
          if (!alreadyReserved) {
            const chosenWh = choosePhysicalWarehouseExact(
              availability.byWarehouse,
              comp.product__warehouseId as string | null,
              Number(comp.totalQuantity),
            );
            if (!chosenWh) {
              throw new BadRequestException(
                `Insufficient physical stock for combo component "${compName}". Available: ${availability.totalAvailable}, needed: ${comp.totalQuantity as number}.`,
              );
            }
            await reserveAllocatedInTx(tx, tenantId, {
              orderId,
              cycleId,
              comboComponentId: comp.id as string,
              productId: comp.productId as string,
              variantId: (comp.variantId as string | null) ?? undefined,
              warehouseId: chosenWh,
              quantity: Number(comp.totalQuantity),
            });
          }
        }
      }
      continue;
    }

    // ── 2. Standalone Items ─────────────────────────────────────
    if (item.isManual || !item.productId) continue;
    if (!item.product__id) continue;
    const mode = item.product__availabilityMode as string;
    const name = item.product__name as string;
    const quantity = Number(item.quantity);
    if (mode === 'ALWAYS_OUT_OF_STOCK') {
      throw new BadRequestException(
        `Product "${name}" is out of stock and cannot be ordered`,
      );
    }

    if (mode === 'MANAGED_STOCK') {
      if (item.product__manageStock) {
        if (!item.managedStockReserved) {
          const avail = await availableStockInTx(
            tx,
            tenantId,
            item.productId as string,
            item.variantId as string | null,
          );
          if (avail.available < quantity) {
            throw new BadRequestException(
              `Insufficient stock for "${name}". Available: ${avail.available}, needed: ${quantity}.`,
            );
          }
          await reserveLineInTx(tx, tenantId, resolveStockDecision, {
            productId: item.productId as string,
            variantId: item.variantId as string | null,
            quantity,
            reference: displayId,
            orderId,
            orderItemId: item.id as string,
          });
        }
        const decision = resolveStockDecision(
          mode,
          'allocate',
          imEnabled,
          (item.product__syncManagedStock as boolean | null) ?? undefined,
        );
        if (decision.pi !== 'skip') {
          const availability = await physicalAvailabilityByWarehouseInTx(
            tx,
            tenantId,
            item.productId as string,
            item.variantId as string | null,
          );
          if (availability.rowCount === 0) {
            throw new BadRequestException(
              `"${name}" এর Physical Inventory-তে কোনো Stock রেকর্ড নেই। ` +
                `Inventory Management চালু থাকলে Physical Stock ছাড়া Order Confirm করা যাবে না।`,
            );
          }
          const alreadyReserved = await hasExistingPhysicalReservationInTx(
            tx,
            tenantId,
            orderId,
            item.id as string,
            undefined,
            cycleId,
          );
          if (!alreadyReserved) {
            const chosenWh = choosePhysicalWarehouseExact(
              availability.byWarehouse,
              item.product__warehouseId as string | null,
              quantity,
            );
            if (!chosenWh) {
              throw new BadRequestException(
                `"${name}" এর Physical Stock অপর্যাপ্ত। ` +
                  `Available: ${availability.totalAvailable}, Needed: ${quantity}। ` +
                  `Inventory Management চালু থাকলে Physical Stock ছাড়া Order Confirm করা যাবে না।`,
              );
            }
            await reserveAllocatedInTx(tx, tenantId, {
              orderId,
              cycleId,
              orderItemId: item.id as string,
              productId: item.productId as string,
              variantId: (item.variantId as string | null) ?? undefined,
              warehouseId: chosenWh,
              quantity,
            });
          }
        }
      }
    }

    if (mode === 'INVENTORY_CONTROLLED') {
      if (imEnabled) {
        const alreadyReserved = await hasExistingPhysicalReservationInTx(
          tx,
          tenantId,
          orderId,
          item.id as string,
          undefined,
          cycleId,
        );
        if (!alreadyReserved) {
          const availability = await physicalAvailabilityByWarehouseInTx(
            tx,
            tenantId,
            item.productId as string,
            item.variantId as string | null,
          );
          if (availability.rowCount === 0) {
            throw new BadRequestException(
              `Insufficient physical stock for "${name}". No physical inventory record found.`,
            );
          }
          const chosenWh = choosePhysicalWarehouseExact(
            availability.byWarehouse,
            item.product__warehouseId as string | null,
            quantity,
          );
          if (!chosenWh) {
            throw new BadRequestException(
              `Insufficient physical stock for "${name}". Available: ${availability.totalAvailable}, needed: ${quantity}.`,
            );
          }
          await reserveAllocatedInTx(tx, tenantId, {
            orderId,
            cycleId,
            orderItemId: item.id as string,
            productId: item.productId as string,
            variantId: (item.variantId as string | null) ?? undefined,
            warehouseId: chosenWh,
            quantity,
          });
        } else {
          const reservationRows = await tx.query(
            `SELECT r.id, r."warehouseId" FROM "PhysicalReservation" r
             WHERE r.tenant_id = $1 AND r."orderId" = $2
               AND r."orderItemId" = $3 AND r."cycleId" = $4
             ORDER BY r.id ASC LIMIT 1`,
            [tenantId, orderId, item.id, cycleId],
          );
          let ownAllocated = 0;
          if (reservationRows[0]) {
            const allocRows = await tx.query(
              `SELECT COALESCE(sum(a.quantity),0)::int AS total
               FROM "PhysicalReservationAllocation" a
               WHERE a.tenant_id = $1 AND a."reservationId" = $2`,
              [tenantId, reservationRows[0].id],
            );
            ownAllocated = Number(allocRows[0]?.total ?? 0);
          }
          const availability = await physicalAvailabilityByWarehouseInTx(
            tx,
            tenantId,
            item.productId as string,
            item.variantId as string | null,
          );
          const warehouseId = reservationRows[0]?.warehouseId as
            | string
            | undefined;
          const availableStock = warehouseId
            ? (availability.byWarehouse.get(warehouseId) ?? 0)
            : availability.totalAvailable;
          if (availableStock + ownAllocated < quantity) {
            throw new BadRequestException(
              `Insufficient physical stock for "${name}". Available: ${availableStock}, needed: ${quantity}.`,
            );
          }
        }
      }
    }
  }
}
