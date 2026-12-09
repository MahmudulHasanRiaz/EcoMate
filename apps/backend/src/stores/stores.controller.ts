/**
 * Stores controller — central-commerce §10 (P1: Stores subset).
 *
 * Double-gated (BR-25): `@RequiresFeature('admin_stores')` AND the
 * fail-closed runtime flags (`THIRD_PARTY_STORES_ENABLED` +
 * `store_sync_enabled`). Reads never include secrets; credentials rotate
 * through a write-only endpoint.
 *
 * Sync-run endpoints (`POST /stores/:id/sync`, `/sync/*`) land with the
 * sync engine in P4; the P1 `sync` route below answers 501 explicitly
 * rather than silently queuing nothing.
 */
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { BillingArea } from '../tenancy/billing-area.decorator';
import { StoresService } from './stores.service';
import { SyncQueuesService } from './sync/sync-queues.service';
import { ProviderRegistryService } from './providers/provider-registry.service';
import { StoreProductImportService } from './sync/store-product-import.service';
import { DistributionService } from './distribution/distribution.service';
import { ProductSyncService } from './sync/product-sync.service';
import { productSyncEnabled, storesEnabled } from './store-flags';
import { canPush, productImportSkipReason, readSyncDirection, readSyncScope } from './store-sync-scope';
import {
  CreateStoreDto,
  RemoteProductQueryDto,
  RotateStoreCredentialsDto,
  SyncProductDto,
  TestConnectionDto,
  UpdateStoreDto,
} from './dto/stores.dto';
import {
  CreateImportSkipDto,
  ImportCatalogQueryDto,
  StartImportDto,
} from './dto/import.dto';

@Roles('superadmin', 'admin', 'employee')
@Controller('stores')
@RequiresFeature('admin_stores')
export class StoresController {
  constructor(
    private readonly stores: StoresService,
    private readonly queues: SyncQueuesService,
    private readonly registry: ProviderRegistryService,
    private readonly imports: StoreProductImportService,
    // P1 per-product push + SKU probe. Trailing @Optional so specs
    // constructing the controller manually (4 args) keep working;
    // production always wires both via StoresModule.
    @Optional() private readonly distribution?: DistributionService,
    @Optional() private readonly productSync?: ProductSyncService,
  ) {}

  private assertEnabled(): void {
    if (!storesEnabled()) {
      throw new ForbiddenException('Third-party stores are disabled');
    }
  }

  @Get()
  list() {
    this.assertEnabled();
    return this.stores.list();
  }

  @Post()
  @Roles('superadmin', 'admin')
  // Per-provider store limit (Boss D1/D16) is enforced in the service,
  // keyed by dto.kind — a static @RequiresLimit cannot express it.
  // `admin_writes` puts connect under strict blocking (workspace change).
  @BillingArea('admin_writes')
  create(@Body() dto: CreateStoreDto, @CurrentUser() user?: any) {
    this.assertEnabled();
    return this.stores.connect(dto, user?.sub);
  }

  @Get(':id')
  detail(@Param('id', ParseUUIDPipe) id: string) {
    this.assertEnabled();
    return this.stores.detail(id);
  }

  @Get(':id/sync-states')
  syncStates(@Param('id', ParseUUIDPipe) id: string) {
    this.assertEnabled();
    return this.stores.syncStates(id);
  }

  /** Products tab: server-side sync-state filter + search + pagination. */
  @Get(':id/products')
  storeProducts(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: { syncState?: string; search?: string; page?: string; perPage?: string; sort?: string },
  ) {
    this.assertEnabled();
    return this.stores.storeProducts(id, query);
  }

  /** Orders tab Failed/Pending chips: real failure/attempt rows. */
  @Get(':id/order-sync-rows')
  orderSyncRows(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: { state?: string; search?: string; page?: string; perPage?: string },
  ) {
    this.assertEnabled();
    return this.stores.orderSyncRows(id, query);
  }

  /**
   * Product import is a pull: blocked when the products scope is off or
   * the products direction is push-only (Sync tab settings).
   */
  private async assertProductImportAllowed(id: string): Promise<void> {
    const store: any = await this.stores.detail(id);
    const reason = productImportSkipReason(store.settings);
    if (reason === 'PRODUCT_SYNC_SCOPE_DISABLED') {
      throw new ForbiddenException('Product sync is off for this store — enable Products in Sync settings to import');
    }
    if (reason === 'PRODUCT_SYNC_DIRECTION_DISABLED') {
      throw new ForbiddenException('Product sync direction is push only for this store — import needs pull');
    }
  }

  @Patch(':id')
  @Roles('superadmin', 'admin')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateStoreDto) {
    this.assertEnabled();
    return this.stores.update(id, dto);
  }

  /** Disconnect — retains identity, mappings, history (§8.10). */
  @Delete(':id')
  @Roles('superadmin', 'admin')
  disconnect(@Param('id', ParseUUIDPipe) id: string) {
    this.assertEnabled();
    return this.stores.disconnect(id);
  }

  /** Write-only credential rotation — never echoes the payload. */
  @Post(':id/credentials')
  @Roles('superadmin', 'admin')
  // BillingArea parity with connect/reconnect: rotation is a workspace
  // change (manual re-auth), so strict blocking applies to it too.
  @BillingArea('admin_writes')
  rotateCredentials(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RotateStoreCredentialsDto,
    @CurrentUser() user?: any,
  ) {
    this.assertEnabled();
    return this.stores.rotateCredentials(id, dto, user?.sub);
  }

  @Post(':id/test-connection')
  testConnection(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TestConnectionDto,
  ) {
    this.assertEnabled();
    return this.stores.testConnection(id, dto);
  }

  /** Re-auth onto the same Store row (§8.10). */
  @Post(':id/reconnect')
  @Roles('superadmin', 'admin')
  // BillingArea parity with connect (create above): reconnect is a
  // workspace change, so strict blocking applies to it too.
  @BillingArea('admin_writes')
  reconnect(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RotateStoreCredentialsDto,
    @CurrentUser() user?: any,
  ) {
    this.assertEnabled();
    return this.stores.reconnect(id, dto, user?.sub);
  }

  @Get(':id/health')
  health(@Param('id', ParseUUIDPipe) id: string) {
    this.assertEnabled();
    return this.stores.health(id);
  }

  /**
   * Provider hook registration (P4 live; webhook lifecycle 2026-11-23).
   * Delegates to the service so the manual endpoint gets the same
   * treatment as connect/test: the webhook secret is ensured first
   * (generated + stored when the store has none), then the provider
   * ensure heals duplicates/disabled/mismatched hooks.
   */
  @Post(':id/webhooks/ensure')
  @Roles('superadmin', 'admin')
  async ensureWebhooks(@Param('id', ParseUUIDPipe) id: string) {
    this.assertEnabled();
    await this.stores.detail(id);
    return this.stores.ensureStoreWebhooks(id, { ensureSecret: true });
  }

  /**
   * Manual sync trigger (`{ scope } → { runId }`, BR-21: returns now).
   *
   * SaaS §5.1: gated by `store_product_sync` (the upstream gap — the key
   * was enforced NOWHERE upstream, so a tenant holding only `admin_stores`
   * could sync products). D11 note: FeatureGuard uses getAllAndOverride,
   * so this method-level key REPLACES the class-level `admin_stores` on
   * this route, and the guard ignores catalog dependencies — a tenant
   * with `store_product_sync` but not `admin_stores` would still pass.
   * That is the documented baseline gap (ruling D11: do not change the
   * guard); in practice the add-on bundles the keys (plan §5.3), and the
   * enqueue entitlement check is the second layer.
   */
  @Post(':id/sync')
  @Roles('superadmin', 'admin')
  @RequiresFeature('store_product_sync')
  async triggerSync(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { scope?: string },
    @CurrentUser() user?: any,
  ) {
    this.assertEnabled();
    if (!productSyncEnabled()) {
      throw new ForbiddenException('Product sync is disabled');
    }
    await this.stores.detail(id);
    const scope = (body.scope ?? 'PRODUCT') as 'PRODUCT' | 'PUBLISH';
    return this.queues.triggerStoreSync(id, scope, user?.sub);
  }

  /**
   * P1 per-product push (`{ productId } → { runId }`, BR-21: returns now).
   * Guards exactly like triggerSync. D-2: the push auto-assigns the
   * product to the store first (a push is an explicit "this product lives
   * on this store" act, so later sweeps keep it updated) — never flips an
   * existing OFF row. The push itself then runs through the normal
   * syncProduct path (P0 media absolutization included).
   */
  @Post(':id/sync-product')
  @Roles('superadmin', 'admin')
  @RequiresFeature('store_product_sync')
  async syncProduct(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SyncProductDto,
    @CurrentUser() user?: any,
  ) {
    this.assertEnabled();
    if (!productSyncEnabled()) {
      throw new ForbiddenException('Product sync is disabled');
    }
    const store: any = await this.stores.detail(id);
    if (!canPush(readSyncDirection(store.settings).products)) {
      throw new ForbiddenException('Product sync direction is pull only for this store');
    }
    if (readSyncScope(store.settings).products === false) {
      throw new ForbiddenException('Product auto-sync is off for this store');
    }
    await this.distribution!.ensureAssignment(dto.productId, id);
    return this.queues.triggerProductSync(id, dto.productId, user?.sub);
  }

  /**
   * P1 SKU probe (G-9 adopt warning): does the remote store already hold
   * a product with this SKU? `{ exists, externalId? }`. Same guards as
   * the push endpoints. Never throws for a probe failure — a provider
   * error reads as `{ exists: false }` (the push still adopts safely at
   * sync time).
   */
  @Get(':id/remote-product')
  @Roles('superadmin', 'admin')
  @RequiresFeature('store_product_sync')
  async remoteProduct(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: RemoteProductQueryDto,
  ) {
    this.assertEnabled();
    if (!productSyncEnabled()) {
      throw new ForbiddenException('Product sync is disabled');
    }
    await this.stores.detail(id);
    return this.productSync!.findRemoteBySku(id, query.sku);
  }

  // ── WooCommerce product import (§7.1) ────────────────────────────────
  //
  // Guards (R8/D13): `@RequiresFeature('store_product_sync')` (method-level,
  // same D11 replacement note as triggerSync) + the named grantable
  // permission `import_products_external_stores`. Superadmin/admin hold all
  // permissions by default; employees need the grant via an HR preset
  // (PermissionsGuard has no role bypass).

  /** Review catalog: remote products + match suggestions + linked/skip/new flags. */
  @Get(':id/import-catalog')
  @RequiresFeature('store_product_sync')
  @Permissions('import_products_external_stores')
  async importCatalog(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ImportCatalogQueryDto,
  ) {
    this.assertEnabled();
    await this.assertProductImportAllowed(id);
    return this.imports.fetchCatalog(id, query);
  }

  /** Confirm the review: returns `{ runId, deduped }` immediately (BR-21). */
  @Post(':id/import')
  @RequiresFeature('store_product_sync')
  @Permissions('import_products_external_stores')
  async startImport(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartImportDto,
    @CurrentUser() user?: any,
  ) {
    this.assertEnabled();
    await this.assertProductImportAllowed(id);
    return this.imports.startImport(id, dto, user?.sub);
  }

  /** Retry a finished batch's FAILED items only (§10.5). */
  @Post(':id/import/runs/:runId/retry')
  @RequiresFeature('store_product_sync')
  @Permissions('import_products_external_stores')
  async retryImport(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @CurrentUser() user?: any,
  ) {
    this.assertEnabled();
    await this.assertProductImportAllowed(id);
    return this.imports.retryFailedImport(runId, user?.sub, id);
  }

  /** Background image progress for a batch (R5). */
  @Get(':id/import/runs/:runId/image-status')
  @RequiresFeature('store_product_sync')
  @Permissions('import_products_external_stores')
  importImageStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
  ) {
    this.assertEnabled();
    return this.imports.imageStatus(runId, id);
  }

  /** Skipped remote products for this store (review screen + management). */
  @Get(':id/import-skips')
  @RequiresFeature('store_product_sync')
  @Permissions('import_products_external_stores')
  listImportSkips(@Param('id', ParseUUIDPipe) id: string) {
    this.assertEnabled();
    return this.imports.listSkips(id);
  }

  @Post(':id/import-skips')
  @RequiresFeature('store_product_sync')
  @Permissions('import_products_external_stores')
  createImportSkip(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateImportSkipDto,
    @CurrentUser() user?: any,
  ) {
    this.assertEnabled();
    return this.imports.createSkip(id, dto.remoteId, dto.note, user?.sub);
  }

  /** Un-skip one remote product (it reappears as importable). */
  @Delete(':id/import-skips/:remoteId')
  @RequiresFeature('store_product_sync')
  @Permissions('import_products_external_stores')
  deleteImportSkip(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('remoteId') remoteId: string,
  ) {
    this.assertEnabled();
    return this.imports.deleteSkip(id, remoteId);
  }

  /** Clear all skips for this store. */
  @Delete(':id/import-skips')
  @RequiresFeature('store_product_sync')
  @Permissions('import_products_external_stores')
  clearImportSkips(@Param('id', ParseUUIDPipe) id: string) {
    this.assertEnabled();
    return this.imports.clearSkips(id);
  }
}

/**
 * Re-exported from the shared resolver (`webhooks/webhook-callback-base.ts`)
 * — the historical import path for unit tests. The implementation moved so
 * the service + heal service + scheduler can resolve the base without
 * importing a controller (which would be a module cycle).
 */
export { resolveWebhookCallbackBase } from './webhooks/webhook-callback-base';
