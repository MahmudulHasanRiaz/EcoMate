import {
  Controller, Get, Post, Body, Param, Query, UseGuards, BadRequestException, Logger, Optional,
} from '@nestjs/common';
import { InventoryService } from './inventory.service';
import { PrismaService } from '../prisma/prisma.service';
import { Roles } from '../common/decorators/roles.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { InventoryEnabledGuard } from '../stock/inventory-enabled.guard';
import { ReconciliationFinderService } from '../reconciliation/reconciliation-finder.service';
import { ReconciliationApplyService } from '../reconciliation/reconciliation-apply.service';
import { ReconciliationFixAllService } from '../reconciliation/reconciliation-fix-all.service';
import { Q8SettleService } from '../reconciliation/q8-settle.service';
import { ReconcileApplyDto } from './dto/reconcile-apply.dto';
import { ReconcileFixAllDto } from './dto/reconcile-fix-all.dto';
import {
  AdjustInventoryDto,
  BulkAdjustInventoryDto,
} from './dto/adjust-inventory.dto';
import { ValuationQueryDto, StockTransferDto } from './dto/valuation.dto';
import { RejectTransferRequestDto } from './dto/transfer-request.dto';
import { LedgerQueryDto } from './dto/ledger-query.dto';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopics } from '../realtime/publish-tenant-topic';

@Controller('inventory')
@RequiresFeature('admin_inventory')
export class InventoryController {
  private readonly logger = new Logger(InventoryController.name);
  /** Hard ceiling for list endpoints — an unbounded perPage is a DB/memory hazard. */
  private static readonly MAX_PER_PAGE = 100;

  /** WS-first (ADR-010): inventory + dashboard invalidation after commit. */
  private publishInventory(action: string): void {
    publishTenantTopics(this.tenantEvents, ['inventory', 'dashboard'], {
      action,
    });
  }

  constructor(
    private readonly inventoryService: InventoryService,
    private readonly reconFinder: ReconciliationFinderService,
    private readonly reconApply: ReconciliationApplyService,
    private readonly prisma: PrismaService,
    private readonly q8SettleService: Q8SettleService,
    private readonly reconFixAll: ReconciliationFixAllService,
    // WS-first topic publisher (ADR-010). Optional so unit constructions
    // without RealtimeModule keep working; publish is fail-closed.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {}

  /** Parse a client perPage into 1..MAX_PER_PAGE (fallback on garbage input). */
  private clampPerPage(value?: string, fallback = 20): number {
    const parsed = value ? parseInt(value, 10) : fallback;
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.min(parsed, InventoryController.MAX_PER_PAGE);
  }

  /** Parse a client page into a positive integer (fallback 1). */
  private clampPage(value?: string): number {
    const parsed = value ? parseInt(value, 10) : 1;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get('low-stock')
  async lowStock() {
    return this.inventoryService.lowStock();
  }

  @Roles('superadmin', 'admin', 'employee')
  @UseGuards(InventoryEnabledGuard)
  @Get('replenishment')
  @RequiresFeature('admin_advanced_inventory', 'admin_inventory')
  async physicalReplenishment() {
    return this.inventoryService.physicalReplenishment();
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get('logs')
  async logs(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('type') type?: string,
    @Query('warehouseId') warehouseId?: string,
    @Query('productId') productId?: string,
    @Query('search') search?: string,
  ) {
    return this.inventoryService.logs(
      this.clampPage(page),
      this.clampPerPage(perPage),
      type,
      warehouseId,
      productId,
      search,
    );
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get('transfers')
  @RequiresFeature('admin_advanced_inventory', 'admin_inventory')
  async transfers(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
  ) {
    return this.inventoryService.listTransfers(
      this.clampPage(page),
      this.clampPerPage(perPage),
      search,
      status,
    );
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get('stock-overview')
  async stockOverview(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('search') search?: string,
    @Query('categoryId') categoryId?: string,
    @Query('type') type?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('productId') productId?: string,
    @Query('view') view?: string,
    @Query('availabilityMode') availabilityMode?: string,
  ) {
    return this.inventoryService.stockOverview({
      page: this.clampPage(page),
      perPage: this.clampPerPage(perPage),
      search,
      categoryId,
      type,
      sortBy,
      sortOrder: sortOrder as 'asc' | 'desc' | undefined,
      productId,
      view,
      availabilityMode,
    });
  }

  /**
   * Variant-level product lookup for the stock-transfer picker.
   *
   * One row per SELECTABLE stock unit — a variable product fans out into its
   * active variants and never exposes a bare parent row, so a parent-SKU
   * search always forces a variant choice. See InventoryService.productLookup.
   */
  @Roles('superadmin', 'admin', 'employee')
  @Permissions('manage_stock')
  @Get('product-lookup')
  @RequiresFeature('admin_advanced_inventory', 'admin_inventory')
  async productLookup(
    @Query('q') q?: string,
    @Query('warehouseId') warehouseId?: string,
    @Query('perPage') perPage?: string,
    @Query('availabilityMode') availabilityMode?: string,
  ) {
    return this.inventoryService.productLookup({
      q,
      warehouseId,
      perPage: this.clampPerPage(perPage, 25),
      availabilityMode,
    });
  }

  @Roles('superadmin', 'admin', 'employee')
  @Post('adjust')
  async adjust(
    @Body() body: AdjustInventoryDto,
    @CurrentUser() user: { email: string },
  ) {
    return this.inventoryService.adjust(
      body.productId,
      body.quantity,
      body.reason,
      user.email,
      body.variantId,
      body.comboId,
      body.confirmDestructive,
    );
  }

  @Roles('superadmin', 'admin', 'employee')
  @Post('bulk-adjust')
  async bulkAdjust(
    @Body() body: BulkAdjustInventoryDto,
    @CurrentUser() user: { email: string },
  ) {
    return this.inventoryService.bulkAdjust(body.items, user.email);
  }

  // Valuation is its own plan feature (admin_inventory_valuation);
  // previously only the sidebar hid it and any admin_inventory tenant
  // could read stock value reports. The dependency re-states the
  // class-level admin_inventory gate, which handler metadata overrides.
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_inventory_valuation', 'admin_inventory')
  @Get('valuation')
  async valuation(@Query() query: ValuationQueryDto) {
    return this.inventoryService.valuation(query);
  }

  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_inventory_valuation', 'admin_inventory')
  @Get('valuation/managed')
  async managedStockValue(@Query() query: ValuationQueryDto) {
    return this.inventoryService.managedStockValue(query);
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get('ledger')
  async getLedger(@Query() query: LedgerQueryDto) {
    // perPage was the one list input that skipped the clamp (2026-11-02
    // audit): ?perPage=100000 reached the ledger query unbounded. Clamp to
    // the same MAX_PER_PAGE ceiling as every other list endpoint; the
    // fallback stays 50, the service's historical default page size here.
    return this.inventoryService.getLedger({
      ...query,
      perPage: this.clampPerPage(query.perPage?.toString(), 50),
    });
  }

  // Inventory Reports tabs (2026-11-02): real aggregations behind the
  // Fast Moving / Dead Stock / Aging tabs, which previously rendered raw
  // log rows or unrelated datasets under those titles.
  @Roles('superadmin', 'admin', 'employee')
  @Get('reports/fast-moving')
  async fastMoving(@Query('limit') limit?: string) {
    return this.inventoryService.fastMoving(limit ? Number(limit) : 50);
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get('reports/dead-stock')
  async deadStock(@Query('days') days?: string) {
    return this.inventoryService.deadStock(days ? Number(days) : 180);
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get('reports/aging')
  async stockAging() {
    return this.inventoryService.stockAging();
  }

  @Roles('superadmin', 'admin', 'employee')
  @UseGuards(InventoryEnabledGuard)
  @Post('transfer')
  @RequiresFeature('admin_advanced_inventory', 'admin_inventory')
  async transfer(
    @Body() body: StockTransferDto,
    @CurrentUser() user: { email: string },
  ) {
    // The whole movement (header, source deduction, FIFO costing, destination
    // add) is ONE transaction. Passing the tx into transfer() also puts the
    // idempotency check inside it, so two concurrent requests with the same key
    // cannot both pass the check and move stock twice.
    // No caller tx: transfer() runs its whole pinned write closure
    // (header, deduction, FIFO, destination add) atomically itself.
    return this.inventoryService.transfer(body, user.email);
  }

  /**
   * POS transfer requests ("See where → Request transfer" in the POS app).
   * A request is a StockTransfer row with items but no stock movement yet;
   * approving it runs the transfer() pipeline, rejecting it closes it out.
   */
  @Roles('superadmin', 'admin', 'employee')
  @Get('transfer-requests')
  @RequiresFeature('admin_advanced_inventory', 'admin_inventory')
  async transferRequests(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    return this.inventoryService.listTransferRequests(
      this.clampPage(page),
      this.clampPerPage(perPage),
    );
  }

  @Roles('superadmin', 'admin', 'employee')
  @UseGuards(InventoryEnabledGuard)
  @Post('transfer-requests/:id/approve')
  @RequiresFeature('admin_advanced_inventory', 'admin_inventory')
  async approveTransferRequest(
    @Param('id') id: string,
    @CurrentUser() user: { email: string },
  ) {
    return this.inventoryService.approveTransferRequest(id, user.email);
  }

  @Roles('superadmin', 'admin', 'employee')
  @Post('transfer-requests/:id/reject')
  @RequiresFeature('admin_advanced_inventory', 'admin_inventory')
  async rejectTransferRequest(
    @Param('id') id: string,
    @Body() body: RejectTransferRequestDto,
    @CurrentUser() user: { email: string },
  ) {
    return this.inventoryService.rejectTransferRequest(
      id,
      user.email,
      body?.reason,
    );
  }

  /**
   * Stock reconciliation report (2026-10-30 directive §2.3/§2.8).
   *
   * READ-ONLY: returns the finder table (R1–R7) + the Q1–Q8 verification
   * set and writes NOTHING. (This route previously triggered the blanket
   * boot heal on demand — that apply path is deleted. The only write path
   * is POST /inventory/reconcile/apply below, which applies ONLY
   * still-R1/R2/R6/R8 rows, never a blanket heal; R7 and R8-H are report-only.)
   */
  @Roles('superadmin', 'admin', 'employee')
  @Permissions('run_stock_reconciliation')
  @Post('reconcile')
  @RequiresFeature('admin_advanced_inventory', 'admin_inventory')
  async reconcile(@CurrentUser() user: { email: string }) {
    this.logger.log(`Reconciliation report requested by ${user?.email ?? 'unknown'}`);
    return this.reconFinder.buildReport();
  }

  /**
   * Guarded reconciliation Apply (§2.8): re-runs the finder, applies ONLY
   * rows that are still R1/R2/R6/R8 and listed in rowIds, via the guarded
   * restore primitives (R7 and R8-H are explicitly refused). Requires a tested backup id + explicit
   * confirmation; refuses while another run is RUNNING (409) and while
   * STOCK_RECONCILE_ON_BOOT=true is present in the environment. The
   * acting user is recorded from the auth token, never from the body.
   */
  @Roles('superadmin', 'admin', 'employee')
  @Permissions('run_stock_reconciliation')
  @Post('reconcile/apply')
  @RequiresFeature('admin_advanced_inventory', 'admin_inventory')
  async reconcileApply(
    @Body() body: ReconcileApplyDto,
    @CurrentUser() user: { email: string },
  ) {
    if (body.confirmed !== true) {
      throw new BadRequestException(
        'Apply requires confirmed=true — preview the report and confirm first.',
      );
    }
    if (!body.backupId || !body.backupId.trim()) {
      throw new BadRequestException(
        'Apply requires the id of a restore-tested backup taken immediately before the run.',
      );
    }
    const result = await this.reconApply.apply({
      performedBy: user?.email ?? 'unknown',
      backupId: body.backupId,
      confirmed: body.confirmed,
      rowIds: body.rowIds ?? [],
    });
    this.publishInventory('reconciliation_applied');
    return result;
  }

  /**
   * One-click reconciliation fix (2026-11-12, recon simplification
   * round): auto-backup → guarded apply of the evidence-backed rows
   * (R1/R2/R6/R8) → Q8 settle (superadmin only) → fresh post-fix
   * report. The acting user is recorded from the auth token, never from
   * the body; the service enforces confirmed === true, the RUNNING
   * pre-check, and the completed-backup gate in depth. No backupId is
   * typed — the service takes its own db_only backup and returns the
   * real completed BackupJob id.
   */
  @Roles('superadmin', 'admin', 'employee')
  @Permissions('run_stock_reconciliation')
  @Post('reconcile/fix-all')
  @RequiresFeature('admin_advanced_inventory', 'admin_inventory')
  async reconcileFixAll(
    @Body() body: ReconcileFixAllDto,
    @CurrentUser() user: { email: string; role?: string },
  ) {
    if (body.confirmed !== true) {
      throw new BadRequestException(
        'Fix-all requires confirmed=true — preview the report and confirm first.',
      );
    }
    const result = await this.reconFixAll.fixAll({
      performedBy: user?.email ?? 'unknown',
      isSuperAdmin: user?.role === 'superadmin',
      confirmed: body.confirmed,
    });
    this.publishInventory('reconciliation_fixed');
    return result;
  }

  /**
   * Q8 orphaned managed-reservation settlement (2026-11-12, verify205
   * round). Settles ONLY managed reservedStock + stale flags on products
   * that are now INVENTORY_CONTROLLED and whose managed leg can never
   * settle through the normal router (the finder's R6 predicate) — e.g.
   * the staging TEST-AUDIT Gadget unit. Writes RELEASE ledger entries
   * (one per flagged line) + an ADJUSTMENT entry for any counter remainder
   * with no backing line. Writes NOTHING else: no order status change, no
   * physical stock change, no Return, nothing marked received. Superadmin
   * ONLY. `{ dryRun: true }` previews exactly what would change.
   * The acting user is recorded from the auth token, never from the body.
   */
  @Roles('superadmin')
  @Permissions('run_stock_reconciliation')
  @Post('reconciliation/q8-settle')
  @RequiresFeature('admin_advanced_inventory', 'admin_inventory')
  async q8Settle(
    @Body() body: { dryRun?: boolean },
    @CurrentUser() user: { email: string },
  ) {
    const result = await this.q8SettleService.settle({
      dryRun: body?.dryRun === true,
      performedBy: user?.email ?? 'unknown',
    });
    if (body?.dryRun !== true) this.publishInventory('q8_settled');
    return result;
  }
}
