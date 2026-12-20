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
import { AdjustPhysicalDto, BulkAdjustPhysicalDto } from './dto/physical-inventory.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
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
    
    const tenantId = getTenantContext()?.tenantId;
    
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
  

  /**
   * Row-lock every PhysicalInventory row the guard/write pair can touch, so
   * the availability check and the adjustment are serialized across requests
   * (without the lock a second request could pass the same stale check).
   */
  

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
    {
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
  }

  @Roles('superadmin', 'admin', 'employee')
  @UseGuards(InventoryEnabledGuard)
  @Post('bulk-adjust')
  async bulkAdjust(
    @Body() dto: BulkAdjustPhysicalDto,
    @CurrentUser() user: { email: string },
  ) {
    const drizzleBulk = this.drizzlePhysicalAdjust();
    {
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
    {
      const released = await drizzleRelease.repository.releaseReservation(
        drizzleRelease.tenantId,
        id,
        user.email,
      );
      this.publishInventory('reservation_released', id);
      return released;
    }
  }
}