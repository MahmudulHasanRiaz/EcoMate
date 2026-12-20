import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import type { LaneDPinnedClient } from '../common/lane-d-pinned-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import { StockService } from './stock.service';
import { StockRouterService } from './stock-router.service';
import { Prisma } from '@prisma/client';
import type { PinnedOps } from './stock-pinned-drizzle.repository';
import {
  fulfillAllocatedInTx,
  operateManagedInTx,
} from './stock-write-drizzle.repository';

/**
 * Outcome of a deductForOrder pass. `moved` is true when at least one leg
 * actually changed stock (a managed flag transitioned to deducted, or an
 * ACTIVE physical reservation was fulfilled). Callers that report what
 * happened — the reconciliation heal above all — must use this instead of
 * assuming the call moved something: on an already-deducted order every
 * leg is an idempotent no-op and `moved` is false.
 */
export interface DeductForOrderResult {
  moved: boolean;
  managedDeductedUnits: number;
  physicalFulfilledUnits: number;
}

/**
 * OrderStockDeductService
 *
 * Idempotent per-item, per-engine stock deduction on delivery.
 *
 * Why this exists:
 *  - Couriers auto-advance dispatches via webhook (`CourierWebhookService.upsertDispatch`)
 *    which writes `Dispatch.status` directly and NEVER calls `DispatchService.updateStatus`.
 *    As a result, the managed-stock / physical final deduction (previously only wired into
 *    the dispatch HANDED_OVER branch) was never executed for courier-delivered orders.
 *  - This service centralises the forward reserve→deduct finale so BOTH the dispatch
 *    HANDED_OVER/IN_TRANSIT path and the order-status Delivered path run identical logic.
 *
 * Idempotency (safe on any path / any retry):
 *  [Managed]      only deduct when `managedStockDeducted === false`, then set it true.
 *  [Physical]     only fulfill when reservation.status === 'ACTIVE'; CONSUMED is a no-op.
 *  [Costing Lots] only upgraded once via deduction guard inside StockService (skipCostingLotDeduct).
 *
 * Supported targets: standalone OrderItems and combo OrderItemComboComponent snapshots.
 */
/**
 * Packet24-E census REFUSED (no SQL leaf yet): deductForOrder
 * only runs inside a caller Prisma tx — dispatch updateStatus
 * (HANDED_OVER strict / IN_TRANSIT recheck), orders status-
 * transition Delivered leg, stock-reconciliation healOrder —
 * never orders-create. Legs: stockRouter read outside tx,
 * cycle/item/combo/reservation reads, stockService.
 * fulfillPhysicalReservation + deduct (own-tx operate legs),
 * costing-consumption cost capture, item flag updates. Needs a
 * tx-scoped SQL deduct leaf + one owning closure converting
 * with it; a leaf alone has no flag-on caller.
 */
@Injectable()
export class OrderStockDeductService {
  private readonly logger = new Logger(OrderStockDeductService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stockService: StockService,
    private readonly stockRouter: StockRouterService,
  ) {}

  /**
   * Deduct stock for an order's items at delivery.
   *
   * @param strict when true, a missing/invalid physical reservation throws (dispatch semantics).
   *               When false, gaps are tolerated and logged so courier auto-delivery can't
   *               silently fail to a hard 500 on legacy/edge orders.
   * @param skipManagedUnitIds managed-engine units (orderItem or combo-component ids) whose
   *               managed deduction must be skipped — the reconciliation heal releases those
   *               orphaned reservations before calling this, so a re-deduct must not throw.
   *               Physical fulfillment still runs for these units.
   */
  async deductForOrder(params: {
    orderId: string;
    reference: string;
    performedBy?: string;
    tx: LaneDPinnedClient;
    strict?: boolean;
    skipManagedUnitIds?: Set<string>;
  }): Promise<DeductForOrderResult> {
    const { orderId, reference, performedBy, tx } = params;
    const strict = params.strict !== false;
    const skipManagedUnitIds = params.skipManagedUnitIds ?? new Set<string>();

    const imEnabled = await this.stockRouter.isInventoryManagementEnabled();
    const activeCycle = await tx.orderStockCycle.findFirst({
      where: { orderId, status: 'ACTIVE' },
    });

    const fullOrderItems = await tx.orderItem.findMany({
      where: { orderId },
      include: {
        product: {
          select: {
            id: true,
            availabilityMode: true,
            manageStock: true,
            syncManagedStock: true,
            warehouseId: true,
            name: true,
          },
        },
      },
    });

    const result: DeductForOrderResult = {
      moved: false,
      managedDeductedUnits: 0,
      physicalFulfilledUnits: 0,
    };
    const absorb = (part: DeductForOrderResult) => {
      result.managedDeductedUnits += part.managedDeductedUnits;
      result.physicalFulfilledUnits += part.physicalFulfilledUnits;
      result.moved = result.moved || part.moved;
    };

    for (const oi of fullOrderItems) {
      // Manual lines (Workstream C) are explicitly SKIPPED: product-less,
      // no reservation exists, and their cost must never be overwritten by
      // the FIFO actual-cost write in deductStandaloneItem.
      if ((oi as any).isManual || (!oi.productId && !oi.comboId)) continue;

      if (oi.comboId) {
        absorb(await this.deductComboItem(tx, oi, activeCycle?.id, imEnabled, reference, strict, performedBy, skipManagedUnitIds));
        continue;
      }

      absorb(await this.deductStandaloneItem(tx, oi, activeCycle?.id, imEnabled, reference, strict, performedBy, skipManagedUnitIds));
    }
    return result;
  }

  private async deductComboItem(
    tx: LaneDPinnedClient,
    oi: any,
    cycleId: string | null | undefined,
    imEnabled: boolean,
    reference: string,
    strict: boolean,
    performedBy?: string,
    skipManagedUnitIds: Set<string> = new Set(),
  ): Promise<DeductForOrderResult> {
    const result: DeductForOrderResult = {
      moved: false,
      managedDeductedUnits: 0,
      physicalFulfilledUnits: 0,
    };
    const snapshots = await tx.orderItemComboComponent.findMany({
      where: { orderItemId: oi.id },
      include: { product: true },
    });

    for (const snap of snapshots) {
      const compProduct = snap.product;
      const decision = this.stockRouter.resolve(
        compProduct.availabilityMode,
        'deduct',
        imEnabled,
        compProduct.syncManagedStock ?? undefined,
      );

      if (decision.ms === 'deduct' && !snap.managedStockDeducted && !skipManagedUnitIds.has(snap.id)) {
        await this.deductManaged(
          tx,
          snap.productId,
          snap.variantId ?? undefined,
          snap.totalQuantity,
          reference,
          performedBy,
          decision.pi === 'fulfill',
        );
        await tx.orderItemComboComponent.update({
          where: { id: snap.id },
          data: { managedStockDeducted: true },
        });
        result.managedDeductedUnits += 1;
        result.moved = true;
      }

      if (decision.pi === 'fulfill' && cycleId) {
        const compRes = await tx.comboComponentPhysicalReservation.findUnique({
          where: { componentId_cycleId: { componentId: snap.id, cycleId } },
          select: { id: true, status: true },
        });
        if (compRes?.status === 'CONSUMED') continue;
        if (compRes?.status === 'ACTIVE') {
          await this.stockService.fulfillPhysicalReservation({
            orderId: oi.orderId,
            cycleId,
            comboComponentId: snap.id,
            quantity: snap.totalQuantity,
            reference,
            performedBy: performedBy || 'system',
            tx,
          });
          result.physicalFulfilledUnits += 1;
          result.moved = true;
        } else if (!compRes) {
          if (strict) {
            const hasPhysicalInventory = await tx.physicalInventory.findFirst({
              where: { productId: snap.productId, variantId: snap.variantId || null },
              select: { id: true },
            });
            if (!hasPhysicalInventory) {
              throw new BadRequestException(
                `"${compProduct.name}" এর Physical Inventory-তে কোনো Stock রেকর্ড নেই।`,
              );
            }
            throw new BadRequestException(
              `"${compProduct.name}" এর Combo Component Physical Reservation পাওয়া যায়নি — Delivery Deduction ঠিক করা যাবে না।`,
            );
          }
          this.logger.warn(
            `Strict-flag off: combo component ${snap.id} has no ACTIVE physical reservation; skipped physical fulfill.`,
          );
        } else {
          this.logger.warn(
            `Combo component ${snap.id} physical reservation has status "${compRes.status}"; skipped physical fulfill (matches prior behavior).`,
          );
        }
      }
    }
    return result;
  }

  private async deductStandaloneItem(
    tx: LaneDPinnedClient,
    oi: any,
    cycleId: string | null | undefined,
    imEnabled: boolean,
    reference: string,
    strict: boolean,
    performedBy?: string,
    skipManagedUnitIds: Set<string> = new Set(),
  ): Promise<DeductForOrderResult> {
    const result: DeductForOrderResult = {
      moved: false,
      managedDeductedUnits: 0,
      physicalFulfilledUnits: 0,
    };
    const product = oi.product;
    if (!product || !oi.productId) return result;

    const decision = this.stockRouter.resolve(
      product.availabilityMode,
      'deduct',
      imEnabled,
      product.syncManagedStock ?? undefined,
    );

    if (decision.ms === 'deduct' && !oi.managedStockDeducted && !skipManagedUnitIds.has(oi.id)) {
      await this.deductManaged(
        tx,
        oi.productId,
        oi.variantId ?? undefined,
        oi.quantity,
        reference,
        performedBy,
        decision.pi === 'fulfill',
      );
      await tx.orderItem.update({
        where: { id: oi.id },
        data: { managedStockDeducted: true },
      });
      result.managedDeductedUnits += 1;
      result.moved = true;
    }

    if (decision.pi === 'fulfill' && cycleId) {
      const reservation = await tx.physicalReservation.findUnique({
        where: { orderItemId_cycleId: { orderItemId: oi.id, cycleId } },
        select: { id: true, status: true },
      });

      if (reservation?.status === 'CONSUMED') return result;

      if (reservation?.status === 'ACTIVE') {
        await this.stockService.fulfillPhysicalReservation({
          orderId: oi.orderId,
          cycleId,
          orderItemId: oi.id,
          quantity: oi.quantity,
          reference,
          performedBy: performedBy || 'system',
          tx,
        });
        result.physicalFulfilledUnits += 1;
        result.moved = true;

        const consumptions = await tx.costingLotConsumption.findMany({
          where: {
            type: 'FULFILLMENT',
            referenceType: 'ORDER_ITEM',
            referenceId: oi.id,
            cycleId,
          },
        });
        if (consumptions.length > 0) {
          const totalCost = consumptions.reduce(
            (sum, c) => sum + Number(c.unitCost) * c.quantity,
            0,
          );
          const totalQty = consumptions.reduce((sum, c) => sum + c.quantity, 0);
          const actualCost = totalQty > 0 ? totalCost / totalQty : 0;
          await tx.orderItem.update({
            where: { id: oi.id },
            data: { costSnapshot: actualCost, costType: 'actual' },
          });
        }
      } else if (strict) {
        const hasPhysicalInventory = await tx.physicalInventory.findFirst({
          where: { productId: oi.productId, variantId: oi.variantId || null },
          select: { id: true },
        });
        if (!hasPhysicalInventory) {
          throw new BadRequestException(
            `"${product.name}" এর Physical Inventory-তে কোনো Stock রেকর্ড নেই। ` +
            `Inventory Management চালু থাকলে Physical Stock ছাড়া Deduction করা যাবে না।`,
          );
        }
        throw new BadRequestException(
          `"${product.name}" এর Physical Reservation পাওয়া যায়নি — Delivery Deduction ঠিক করা যাবে না।`,
        );
      } else {
        this.logger.warn(
          `Strict-flag off: orderItem ${oi.id} has no ACTIVE physical reservation; skipped physical fulfill.`,
        );
      }
    }
    return result;
  }

  private async deductManaged(
    tx: LaneDPinnedClient,
    productId: string,
    variantId: string | undefined,
    quantity: number,
    reference: string,
    performedBy: string | undefined,
    skipCostingLotDeduct: boolean,
  ): Promise<void> {
    if (variantId) {
      await this.stockService.deduct({
        variantId,
        quantity,
        reference,
        performedBy: performedBy || 'system',
        tx,
        skipCostingLotDeduct,
      });
    } else {
      await this.stockService.deduct({
        productId,
        quantity,
        reference,
        performedBy: performedBy || 'system',
        tx,
        skipCostingLotDeduct,
      });
    }
  }

  /**
   * Pinned SQL twin of deductForOrder for owning pinned closures
   * (stock-reconciliation heal). Same idempotency, router decisions,
   * strict errors and moved accounting; managed leg via
   * operateManagedInTx, physical via fulfillAllocatedInTx.
   */
  async deductForOrderPinned(
    ops: PinnedOps,
    tenantId: string,
    params: {
      orderId: string;
      reference: string;
      performedBy?: string;
      strict?: boolean;
      skipManagedUnitIds?: Set<string>;
    },
  ): Promise<DeductForOrderResult> {
    const { orderId, reference, performedBy } = params;
    const strict = params.strict !== false;
    const skipManagedUnitIds = params.skipManagedUnitIds ?? new Set<string>();
    const imEnabled = await this.stockRouter.isInventoryManagementEnabled();
    const activeCycle = await ops.one('OrderStockCycle', [
      ['orderId', 'eq', orderId],
      ['status', 'eq', 'ACTIVE'],
    ]);
    const cycleId = (activeCycle?.id as string | undefined) ?? null;
    const items = await ops.many('OrderItem', [['orderId', 'eq', orderId]], {
      orderBy: [['createdAt', 'asc'], ['id', 'asc']],
    });
    const productIds = [
      ...new Set(items.map((i) => i.productId).filter(Boolean)),
    ] as string[];
    const products = productIds.length
      ? await ops.many('Product', [['id', 'in', productIds]], {
          select: [
            'id',
            'availabilityMode',
            'manageStock',
            'syncManagedStock',
            'warehouseId',
            'name',
          ],
        })
      : [];
    const productById = new Map(products.map((x) => [x.id, x]));
    const result: DeductForOrderResult = {
      moved: false,
      managedDeductedUnits: 0,
      physicalFulfilledUnits: 0,
    };
    const deductManaged = async (
      productId: string,
      variantId: string | undefined,
      quantity: number,
      skipCostingLotDeduct: boolean,
    ) => {
      await operateManagedInTx(ops, tenantId, 'deduct', {
        ...(variantId ? { variantId } : { productId }),
        quantity,
        reference,
        performedBy: performedBy || 'system',
        skipCostingLotDeduct,
      });
    };
    for (const oi of items) {
      if ((oi as any).isManual || (!oi.productId && !oi.comboId)) continue;
      if (oi.comboId) {
        const snapshots = await ops.many('OrderItemComboComponent', [
          ['orderItemId', 'eq', oi.id],
        ]);
        const snapProductIds = [
          ...new Set(snapshots.map((x) => x.productId)),
        ] as string[];
        const snapProducts = snapProductIds.length
          ? await ops.many('Product', [['id', 'in', snapProductIds]])
          : [];
        const snapProductById = new Map(snapProducts.map((x) => [x.id, x]));
        for (const snap of snapshots) {
          const compProduct = snapProductById.get(snap.productId)!;
          const decision = this.stockRouter.resolve(
            compProduct.availabilityMode,
            'deduct',
            imEnabled,
            compProduct.syncManagedStock ?? undefined,
          );
          if (
            decision.ms === 'deduct' &&
            !snap.managedStockDeducted &&
            !skipManagedUnitIds.has(snap.id)
          ) {
            await deductManaged(
              snap.productId,
              snap.variantId ?? undefined,
              snap.totalQuantity,
              decision.pi === 'fulfill',
            );
            await ops.update('OrderItemComboComponent', snap.id, {
              managedStockDeducted: true,
            });
            result.managedDeductedUnits += 1;
            result.moved = true;
          }
          if (decision.pi === 'fulfill' && cycleId) {
            const compRes = await ops.one(
              'ComboComponentPhysicalReservation',
              [
                ['componentId', 'eq', snap.id],
                ['cycleId', 'eq', cycleId],
              ],
              { select: ['id', 'status'] },
            );
            if (compRes?.status === 'CONSUMED') continue;
            if (compRes?.status === 'ACTIVE') {
              await fulfillAllocatedInTx(ops, tenantId, {
                cycleId,
                comboComponentId: snap.id,
                quantity: snap.totalQuantity,
                reference,
                performedBy: performedBy || 'system',
              });
              result.physicalFulfilledUnits += 1;
              result.moved = true;
            } else if (!compRes) {
              if (strict) {
                const hasPhysicalInventory = await ops.one(
                  'PhysicalInventory',
                  [
                    ['productId', 'eq', snap.productId],
                    ['variantId', 'eq', snap.variantId || null],
                  ],
                  { select: ['id'] },
                );
                if (!hasPhysicalInventory) {
                  throw new BadRequestException(
                    `"${compProduct.name}" এর Physical Inventory-তে কোনো Stock রেকর্ড নেই।`,
                  );
                }
                throw new BadRequestException(
                  `"${compProduct.name}" এর Combo Component Physical Reservation পাওয়া যায়নি — Delivery Deduction ঠিক করা যাবে না।`,
                );
              }
              this.logger.warn(
                `Strict-flag off: combo component ${snap.id} has no ACTIVE physical reservation; skipped physical fulfill.`,
              );
            } else {
              this.logger.warn(
                `Combo component ${snap.id} physical reservation has status "${compRes.status}"; skipped physical fulfill (matches prior behavior).`,
              );
            }
          }
        }
        continue;
      }
      const product = oi.productId
        ? productById.get(oi.productId)
        : undefined;
      if (!product || !oi.productId) continue;
      const decision = this.stockRouter.resolve(
        product.availabilityMode,
        'deduct',
        imEnabled,
        product.syncManagedStock ?? undefined,
      );
      if (
        decision.ms === 'deduct' &&
        !oi.managedStockDeducted &&
        !skipManagedUnitIds.has(oi.id)
      ) {
        await deductManaged(
          oi.productId,
          oi.variantId ?? undefined,
          oi.quantity,
          decision.pi === 'fulfill',
        );
        await ops.update('OrderItem', oi.id, { managedStockDeducted: true });
        result.managedDeductedUnits += 1;
        result.moved = true;
      }
      if (decision.pi === 'fulfill' && cycleId) {
        const reservation = await ops.one(
          'PhysicalReservation',
          [
            ['orderItemId', 'eq', oi.id],
            ['cycleId', 'eq', cycleId],
          ],
          { select: ['id', 'status'] },
        );
        if (reservation?.status === 'CONSUMED') continue;
        if (reservation?.status === 'ACTIVE') {
          await fulfillAllocatedInTx(ops, tenantId, {
            cycleId,
            orderItemId: oi.id,
            quantity: oi.quantity,
            reference,
            performedBy: performedBy || 'system',
          });
          result.physicalFulfilledUnits += 1;
          result.moved = true;
          const consumptions = await ops.many('CostingLotConsumption', [
            ['type', 'eq', 'FULFILLMENT'],
            ['referenceType', 'eq', 'ORDER_ITEM'],
            ['referenceId', 'eq', oi.id],
            ['cycleId', 'eq', cycleId],
          ]);
          if (consumptions.length > 0) {
            const totalCost = consumptions.reduce(
              (sum, c) => sum + Number(c.unitCost) * c.quantity,
              0,
            );
            const totalQty = consumptions.reduce(
              (sum, c) => sum + c.quantity,
              0,
            );
            const actualCost = totalQty > 0 ? totalCost / totalQty : 0;
            await ops.update('OrderItem', oi.id, {
              costSnapshot: actualCost,
              costType: 'actual',
            });
          }
        } else if (strict) {
          const hasPhysicalInventory = await ops.one('PhysicalInventory', [
            ['productId', 'eq', oi.productId],
            ['variantId', 'eq', oi.variantId || null],
          ], { select: ['id'] });
          if (!hasPhysicalInventory) {
            throw new BadRequestException(
              `"${product.name}" এর Physical Inventory-তে কোনো Stock রেকর্ড নেই। ` +
                `Inventory Management চালু থাকলে Physical Stock ছাড়া Deduction করা যাবে না।`,
            );
          }
          throw new BadRequestException(
            `"${product.name}" এর Physical Reservation পাওয়া যায়নি — Delivery Deduction ঠিক করা যাবে না।`,
          );
        } else {
          this.logger.warn(
            `Strict-flag off: orderItem ${oi.id} has no ACTIVE physical reservation; skipped physical fulfill.`,
          );
        }
      }
    }
    return result;
  }
}
