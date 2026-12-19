import { Controller, Get, Post, Delete, Body, Param, Query, NotFoundException, BadRequestException, UseGuards, Optional, Inject } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StockService } from '../stock/stock.service';
// Value import: Nest needs the runtime token for DI. Acyclic: the
// stock-status module never imports the inventory module.
import { StockStatusSyncService } from '../stores/sync/stock-status-sync.service';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { Roles } from '../common/decorators/roles.decorator';
import { InventoryEnabledGuard } from '../stock/inventory-enabled.guard';
import { RequiresFeature } from '@ecomate/feature-flags';
import { AdjustPhysicalDto, BulkAdjustPhysicalDto, BulkAdjustPhysicalItemDto } from './dto/physical-inventory.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { InventoryWriteDrizzleRepository } from './inventory-write-drizzle.repository';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopics } from '../realtime/publish-tenant-topic';

@Controller('inventory/physical')
// Physical inventory is Advanced Inventory (add-on); managed stock
// stays in the base admin_inventory unlock.
@RequiresFeature('admin_advanced_inventory', 'admin_inventory')
export class PhysicalInventoryController {
  /** WS-first (ADR-010): inventory + dashboard invalidation after commit. */
  private publishInventory(action: string, id?: string): void {
    publishTenantTopics(this.tenantEvents, ['inventory', 'dashboard'], {
      action,
      id,
    });
  }

  constructor(
    private readonly stockService: StockService,
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
    // P5 §8.4: post-commit stock-change notification. @Optional so unit
    // specs constructing the controller manually keep working; every call
    // is guarded and non-propagating (R-2).
    @Optional() private readonly stockStatus?: StockStatusSyncService,
    // Packet23 'inventory.physical-adjust' dual-path (flag OFF).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    // WS-first topic publisher (ADR-010). Optional so unit constructions
    // without RealtimeModule keep working; publish is fail-closed.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {
    this.drizzleWrites = database
      ? new InventoryWriteDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleWrites?: InventoryWriteDrizzleRepository;

  private drizzlePhysicalAdjust() {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'inventory.physical-adjust' as ClosureKey,
        tenantId,
      )
    )
      return null;
    if (!this.drizzleWrites)
      throw new Error(
        'Closure "inventory.physical-adjust" is enabled but DatabaseService ' +
          'is not wired; refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleWrites, tenantId: requireTenantId() };
  }

  /**
   * P5 §8.4 change notification — post-commit, never propagates, never
   * blocks. No provider call happens here (R-2): only a debounced enqueue.
   */
  private notifyStockChanged(productId: string, variantId?: string | null, reason?: string): void {
    // WS-first: same post-commit point as the stock-status sync.
    this.publishInventory(reason ?? 'stock_changed', productId);
    try {
      void this.stockStatus?.notifyStockChanged(productId, variantId ?? null, reason).catch(() => undefined);
    } catch {
      // never propagate into the mutation path
    }
  }

  /** Share of a location's available stock a single adjustment may remove. */
  private static readonly DESTRUCTIVE_RATIO = 0.9;

  /**
   * Refuse a negative adjustment that would wipe (nearly) all of a location's
   * stock for one item unless the caller explicitly confirms it. A single
   * mis-keyed quantity must not be able to zero out a showroom position.
   *
   * Runs on the SAME client as the write (callers pass their transaction) and
   * locks the location's rows first, so two concurrent adjustments can no
   * longer both pass the check. An item with nothing available
   * (reserved ≥ on-hand) is ALSO destructive — removing from it is a wipe by
   * definition, not a no-op.
   */
  private async assertNotDestructive(
    client: Prisma.TransactionClient,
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

    await this.lockLocationRows(client, params);

    const rows = await client.physicalInventory.findMany({
      where: {
        productId: params.productId,
        ...(params.variantId ? { variantId: params.variantId } : {}),
        warehouseId: params.warehouseId,
      },
      select: { quantity: true, reservedQuantity: true },
    });
    const totalQty = rows.reduce((s, r) => s + r.quantity, 0);
    const totalReserved = rows.reduce((s, r) => s + r.reservedQuantity, 0);
    const available = totalQty - totalReserved;

    if (
      available > 0 &&
      params.removalQty / available <
        PhysicalInventoryController.DESTRUCTIVE_RATIO
    ) {
      return;
    }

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

  /**
   * Row-lock every PhysicalInventory row the guard/write pair can touch, so
   * the availability check and the adjustment are serialized across requests
   * (without the lock a second request could pass the same stale check).
   */
  private async lockLocationRows(
    client: Prisma.TransactionClient,
    params: { productId: string; variantId?: string; warehouseId: string },
  ): Promise<void> {
    if (params.variantId) {
      await client.$queryRaw`
        SELECT "id" FROM "PhysicalInventory"
        WHERE "productId" = ${params.productId}
          AND "variantId" = ${params.variantId}
          AND "warehouseId" = ${params.warehouseId}
        FOR UPDATE
      `;
      return;
    }
    await client.$queryRaw`
      SELECT "id" FROM "PhysicalInventory"
      WHERE "productId" = ${params.productId}
        AND "warehouseId" = ${params.warehouseId}
      FOR UPDATE
    `;
  }

  @Roles('superadmin', 'admin', 'employee')
  @UseGuards(InventoryEnabledGuard)
  @Get()
  async list(
    @Query('productId') productId?: string,
    @Query('warehouseId') warehouseId?: string,
    @Query('binLocationId') binLocationId?: string,
  ) {
    return this.stockService.listPhysical(productId, warehouseId, binLocationId);
  }

  @Roles('superadmin', 'admin', 'employee')
  @UseGuards(InventoryEnabledGuard)
  @Post('adjust')
  async adjust(
    @Body() dto: AdjustPhysicalDto,
    @CurrentUser() user: { email: string },
  ) {
    // Validate: positive adjustment requires unitCost. A missing/invalid
    // field is a client error (400), not a missing resource — this used to
    // throw NotFoundException (404), which sent staff hunting for a phantom
    // missing record (2026-11-02 audit). The bulk path already used 400.
    if (dto.quantity > 0 && (!dto.unitCost || dto.unitCost <= 0)) {
      throw new BadRequestException('Unit cost is required when adding stock');
    }
    const drizzleAdjust = this.drizzlePhysicalAdjust();
    if (drizzleAdjust) {
      await drizzleAdjust.repository.physicalAdjust(drizzleAdjust.tenantId, {
        productId: dto.productId,
        variantId: dto.variantId,
        warehouseId: dto.warehouseId,
        quantity: dto.quantity,
        reason: dto.reason,
        binLocationId: dto.binLocationId,
        unitCost: dto.unitCost,
        confirmDestructive: dto.confirmDestructive,
        performedBy: user.email,
      });
      await this.cache.invalidateByPrefix('product:');
      if (dto.productId) {
        this.notifyStockChanged(dto.productId, dto.variantId ?? null, 'physical-adjust');
      }
      return { ok: true };
    }

    // Reject product-level adjustment for variable parent products
    if (!dto.variantId && dto.productId) {
      const product = await this.prisma.product.findFirst({
        where: { id: dto.productId },
        select: { type: true },
      });
      if (product?.type === 'variable') {
        throw new BadRequestException(
          'Variable products use variant-level stock management. Select a specific variant instead.',
        );
      }
    }

    // Guard + write share ONE transaction: the availability check runs under a
    // row lock, so concurrent adjustments cannot both pass a stale check.
    await this.prisma.$transaction(async (tx) => {
      await this.assertNotDestructive(tx, {
        productId: dto.productId,
        variantId: dto.variantId,
        warehouseId: dto.warehouseId,
        removalQty: Math.abs(Math.min(dto.quantity, 0)),
        confirmed: dto.confirmDestructive,
      });

      await this.stockService.addPhysical({
        productId: dto.productId,
        variantId: dto.variantId,
        warehouseId: dto.warehouseId,
        quantity: dto.quantity,
        reference: dto.reason,
        ledgerType: 'PHYSICAL_ADJUSTMENT',
        binLocationId: dto.binLocationId,
        unitCost: dto.unitCost,
        performedBy: user.email,
        tx,
      });
    });

    // Create CostingLot for positive adjustment
    if (dto.quantity > 0 && dto.unitCost) {
      await this.stockService.createCostingLotForAdjustment({
        productId: dto.productId,
        variantId: dto.variantId,
        warehouseId: dto.warehouseId,
        quantity: dto.quantity,
        unitCost: dto.unitCost,
        reference: dto.reason,
      });
    }

    // Consume FIFO CostingLots for negative adjustment
    if (dto.quantity < 0) {
      await this.stockService.deductCostingLotsForAdjustment({
        productId: dto.productId,
        variantId: dto.variantId,
        warehouseId: dto.warehouseId,
        quantity: Math.abs(dto.quantity),
      });
    }

    // Layers are independent (owner decision 2026-11-11): a physical
    // adjustment writes ONLY the physical layer — it no longer mirrors
    // the physical total into managedStockQuantity for any product,
    // whatever its syncManagedStock flag says.
    await this.cache.invalidateByPrefix('product:');

    // P5 §8.4: physical adjustment committed above (no managed mirror in
    // SaaS — the 2026-11-11 layer decision).
    if (dto.productId) {
      this.notifyStockChanged(dto.productId, dto.variantId ?? null, 'physical-adjust');
    }

    return { ok: true };
  }

  @Roles('superadmin', 'admin', 'employee')
  @UseGuards(InventoryEnabledGuard)
  @Post('bulk-adjust')
  async bulkAdjust(
    @Body() dto: BulkAdjustPhysicalDto,
    @CurrentUser() user: { email: string },
  ) {
    const drizzleBulk = this.drizzlePhysicalAdjust();
    if (drizzleBulk) {
      await drizzleBulk.repository.physicalBulkAdjust(drizzleBulk.tenantId, {
        warehouseId: dto.warehouseId,
        reason: dto.reason,
        confirmDestructive: dto.confirmDestructive,
        items: dto.items,
        performedBy: user.email,
      });
      await this.cache.invalidateByPrefix('product:');
      const seen = new Set<string>();
      for (const item of dto.items) {
        const k = `${item.productId}|${item.variantId ?? ''}`;
        if (seen.has(k)) continue;
        seen.add(k);
        this.notifyStockChanged(item.productId, item.variantId ?? null, 'physical-bulk-adjust');
      }
      return { ok: true };
    }
    const hasPositive = dto.items.some(i => i.quantity > 0);
    const hasNegative = dto.items.some(i => i.quantity < 0);
    if (hasPositive && hasNegative) {
      throw new BadRequestException('Cannot mix positive and negative adjustments in the same request');
    }

    for (const item of dto.items) {
      if (item.quantity > 0) {
        if (!item.unitCost || item.unitCost <= 0) {
          throw new BadRequestException(`Unit cost is required when adding stock`);
        }
      }
    }

    // Reject product-level adjustment for variable parent products
    for (const item of dto.items) {
      if (!item.variantId && item.productId) {
        const product = await this.prisma.product.findFirst({
          where: { id: item.productId },
          select: { type: true },
        });
        if (product?.type === 'variable') {
          throw new BadRequestException(
            'Variable products use variant-level stock management. Select a specific variant instead.',
          );
        }
      }
    }

    // Fail-fast pass: validate EVERY item before writing anything (the
    // per-item transaction below re-checks under a row lock).
    for (const item of dto.items) {
      await this.assertNotDestructive(
        this.prisma as unknown as Prisma.TransactionClient,
        {
          productId: item.productId,
          variantId: item.variantId,
          warehouseId: dto.warehouseId,
          removalQty: Math.abs(Math.min(item.quantity, 0)),
          confirmed: dto.confirmDestructive,
        },
      );
    }

    // P5 §8.4: collect the distinct (product, variant) pairs for the
    // deduped stock-status notify below.
    const seenKeys = new Set<string>();

    for (const item of dto.items) {
      // Same guard+write transaction as the single endpoint (row-locked).
      await this.prisma.$transaction(async (tx) => {
        await this.assertNotDestructive(tx, {
          productId: item.productId,
          variantId: item.variantId,
          warehouseId: dto.warehouseId,
          removalQty: Math.abs(Math.min(item.quantity, 0)),
          confirmed: dto.confirmDestructive,
        });

        await this.stockService.addPhysical({
          productId: item.productId,
          variantId: item.variantId,
          warehouseId: dto.warehouseId,
          quantity: item.quantity,
          reference: dto.reason,
          ledgerType: 'PHYSICAL_ADJUSTMENT',
          binLocationId: item.binLocationId,
          unitCost: item.unitCost,
          performedBy: user.email,
          tx,
        });
      });

      if (item.quantity > 0 && item.unitCost) {
        await this.stockService.createCostingLotForAdjustment({
          productId: item.productId,
          variantId: item.variantId,
          warehouseId: dto.warehouseId,
          quantity: item.quantity,
          unitCost: item.unitCost,
          reference: dto.reason,
        });
      }

      if (item.quantity < 0) {
        await this.stockService.deductCostingLotsForAdjustment({
          productId: item.productId,
          variantId: item.variantId,
          warehouseId: dto.warehouseId,
          quantity: Math.abs(item.quantity),
        });
      }

      seenKeys.add(`${item.productId}|${item.variantId ?? ''}`);
    }

    // No managed mirror on the bulk path either (2026-11-11).
    await this.cache.invalidateByPrefix('product:');

    // P5 §8.4: bulk physical adjustments committed above.
    for (const key of seenKeys) {
      const [pid, vid] = key.split('|');
      this.notifyStockChanged(pid, vid || null, 'physical-bulk-adjust');
    }

    return { ok: true };
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get('reservations')
  async reservations(
    @Query('warehouseId') warehouseId?: string,
    @Query('productId') productId?: string,
  ) {
    return this.stockService.listReservations(warehouseId, productId);
  }

  @Roles('superadmin', 'admin', 'employee')
  @Delete('reservations/:id')
  async releaseReservation(
    @Param('id') id: string,
    @CurrentUser() user: { email: string },
  ) {
    const drizzleRelease = this.drizzlePhysicalAdjust();
    if (drizzleRelease) {
      const released = await drizzleRelease.repository.releaseReservation(
        drizzleRelease.tenantId,
        id,
        user.email,
      );
      this.publishInventory('reservation_released', id);
      return released;
    }
    // Every branch stamps the ACTING user (2026-11-02 audit): a release is a
    // manual staff act, but the managed legs hard-coded performedBy 'system'
    // and the physical leg stamped nobody, so a released hold could never be
    // traced back to the person who released it.
    // 1. Try physical inventory reservation record
    const record = await this.stockService.getPhysicalRecord(id);
    if (record) {
      if (record.reservedQuantity <= 0) {
        return { ok: true, message: 'No active reservation to release' };
      }
      await this.stockService.releasePhysical({
        productId: record.productId,
        warehouseId: record.warehouseId,
        quantity: record.reservedQuantity,
        reference: 'manual-release',
        performedBy: user.email,
      });
      this.publishInventory('reservation_released', id);
      return { ok: true };
    }

    // 2. Try managed stock reservation (OrderItem)
    const orderItem = await this.prisma.orderItem.findFirst({
      where: { id },
      include: { order: true },
    });
    if (orderItem && orderItem.managedStockReserved) {
      await this.prisma.$transaction(async (tx) => {
        await this.stockService.operate('release', {
          productId: orderItem.productId!,
          variantId: orderItem.variantId ?? undefined,
          quantity: orderItem.quantity,
          reference: `Manual release: ${orderItem.order.displayId}`,
          performedBy: user.email,
          tx,
          ledgerType: 'CANCEL_RELEASE',
        });
        await tx.orderItem.update({
          where: { id: orderItem.id },
          data: { managedStockReserved: false },
        });
      });
      this.publishInventory('reservation_released', id);
      return { ok: true };
    }

    // 3. Try managed stock reservation (OrderItemComboComponent)
    const comp = await this.prisma.orderItemComboComponent.findFirst({
      where: { id },
      include: { orderItem: { include: { order: true } } },
    });
    if (comp && comp.managedStockReserved) {
      await this.prisma.$transaction(async (tx) => {
        await this.stockService.operate('release', {
          productId: comp.productId,
          variantId: comp.variantId ?? undefined,
          quantity: comp.totalQuantity,
          reference: `Manual release: ${comp.orderItem.order.displayId}`,
          performedBy: user.email,
          tx,
          ledgerType: 'CANCEL_RELEASE',
        });
        await tx.orderItemComboComponent.update({
          where: { id: comp.id },
          data: { managedStockReserved: false },
        });
      });
      this.publishInventory('reservation_released', id);
      return { ok: true };
    }

    throw new NotFoundException('Reservation not found');
  }
}