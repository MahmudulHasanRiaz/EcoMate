/**
 * Sync operations API — central-commerce §10 (P4) + P11 operations.
 *
 * Runs/items/attempts/issues/product-history + overrides queue + retry.
 * Manual triggers return `{ runId }` immediately; heavy work never runs in
 * the HTTP request (BR-21). Double-gated: license feature + runtime flags.
 *
 * P11 (additive): provider + initiator run filters, `widenedWindow` alias
 * on run payloads, retry-now/selected/all-eligible + attempt ignore with
 * notes, store health grid, override audit history, retention status +
 * manual purge trigger.
 */
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  BadRequestException,
  Inject,
  Logger,
  Optional,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { IsArray, IsIn, IsNotEmpty, IsOptional, IsString, IsUUID } from 'class-validator';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { SyncRunService } from './sync-run.service';
import { SyncQueuesService } from './sync-queues.service';
import { WEBHOOK_PRIORITY } from './webhook-priority';
import { SyncRetryService } from './sync-retry.service';
import { StoreProductImportService } from './store-product-import.service';
import {
  HEALTH_CHECK_RETENTION_DAYS,
  SYNC_ATTEMPT_RETENTION_DAYS,
  SYNC_ISSUE_RESOLVED_RETENTION_DAYS,
  SYNC_RUN_RETENTION_DAYS,
  WEBHOOK_DELIVERY_RETENTION_DAYS,
} from './sync-retention.service';
import { productSyncEnabled, stockSyncEnabled, storesEnabled } from '../store-flags';
import { canPush, readSyncDirection, readSyncScope } from '../store-sync-scope';
import { formatDisplayValue } from './display-value';
import { readEcoMateFields } from './field-matrix';
import { dedupeIssues, dedupedIssueCountsByStore, issueDedupeKey, sanitizeIssueMessage } from './issue-message';
import { getTenantContext, requireTenantId } from '../../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../../database/flags';
import {
  StoresDrizzleRepository,
  type SyncRunListFilter,
} from '../stores-drizzle.repository';
import {
  StoresWritesDrizzleRepository,
  storesDrizzleWrite,
} from '../stores-writes-drizzle.repository';

export class TriggerSyncDto {
  @IsOptional()
  @IsIn(['PRODUCT', 'PUBLISH', 'STOCK', 'RECONCILE'])
  scope?: string;
}

export class RetryOverridesDto {
  @IsArray()
  @IsUUID('4', { each: true })
  overrideIds!: string[];
}

export class ResolveIssueDto {
  // A note is REQUIRED to resolve/ignore an issue (audit trail) —
  // enforced in the handlers too, so a missing validation pipe or a
  // whitespace-only note can never slip through.
  @IsString()
  @IsNotEmpty()
  note!: string;
}

export class RetryAttemptsDto {
  @IsArray()
  @IsUUID('4', { each: true })
  attemptIds!: string[];
}

export class RetryAllDto {
  @IsOptional()
  @IsUUID('4')
  storeId?: string;
}

export class IgnoreAttemptDto {
  @IsOptional()
  @IsString()
  note?: string;
}

function requireIssueNote(dto: ResolveIssueDto): string {
  const note = typeof dto?.note === 'string' ? dto.note.trim() : '';
  if (!note) throw new BadRequestException('A note is required to resolve or ignore an issue');
  return note;
}

function gate(): void {
  if (!storesEnabled() || !productSyncEnabled()) {
    throw new ForbiddenException('Product sync is disabled');
  }
}

@Roles('superadmin', 'admin', 'employee')
@Controller()
@RequiresFeature('admin_stores')
export class SyncOpsController {
  private readonly logger = new Logger(SyncOpsController.name);

  private readonly drizzleReads?: StoresDrizzleRepository;
  private readonly drizzleWrites?: StoresWritesDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    private readonly runs: SyncRunService,
    private readonly queues: SyncQueuesService,
    private readonly retry: SyncRetryService,
    private readonly imports: StoreProductImportService,
    // Drizzle read path (packet10). @Optional, appended after the
    // existing params, so existing tests and any boot without
    // those modules keep working on the Prisma path
    // (fail-to-Prisma). StoresModule imports both; construction
    // never connects (lazy pool), so flag-off boot is unchanged.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new StoresDrizzleRepository(database)
      : undefined;
    this.drizzleWrites = database
      ? new StoresWritesDrizzleRepository(database)
      : undefined;
  }

  /** Packet19a ('stores.writes', flag OFF): closeIssueGroup
   * only — retry/cancel/purge triggers stay Prisma
   * (sync exactly-once). */
  private drizzleWrite() {
    return storesDrizzleWrite(this.flags, this.drizzleWrites);
  }

  /**
   * Dual-path read selection (packet10, products pattern): the
   * closure-flag system is the only enable path — 'stores.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_STORES_READS
   * (+ optional tenant cohort), gated by the
   * DRIZZLE_DATABASE_ENABLED master switch. Anything else —
   * flags unwired, default off, master off, cohort mismatch —
   * is the Prisma path. Rollback is flipping the closure flag
   * off.
   *
   * Scope is this controller's pure GET cluster ONLY: namesFor,
   * runs list/detail/items, issues, product-history, overrides
   * queue + history, attempts, health grid, retention status
   * (26 Prisma sites). Every write and every read inside a
   * write closure (syncAll/stockSync gates, closeIssueGroup,
   * retryOverrides, cancel/retry/ignore/purge) stays on Prisma
   * even with the closure enabled, as do importSummary/
   * reasonCounts (import module). No credential/token column
   * is selected on either path. See
   * stores-drizzle.repository.ts header.
   *
   * The cohort check uses the tenant from request context when
   * one is present (cohort configured + no tenant = off, per
   * closure-flag semantics); requireTenantId() runs only once
   * Drizzle is selected, for the query itself, so the Prisma
   * path never gains a tenant-context requirement it did not
   * have. Enabled but no DatabaseService wired is a
   * misconfiguration and throws — silently serving Prisma would
   * mask it, and a Drizzle error likewise surfaces instead of
   * falling back (the existing per-query best-effort .catch
   * reads keep catching exactly as on the Prisma path).
   *
   * The 'stores.reads' registry entry + env companions land in
   * the packet10 integration packet (not touched here; the
   * cast below goes away then); defaults off (fail-to-Prisma)
   * until then.
   */
  private drizzleRead(): {
    repository: StoresDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags?.isClosureEnabled('stores.reads' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "stores.reads" is enabled but DatabaseService ' +
          'is not wired into StoresModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  private async namesFor(rows: any[]) {
    const storeIds = [...new Set(rows.map((x) => x.storeId).filter(Boolean))];
    const productIds = [...new Set(rows.map((x) => x.productId).filter(Boolean))];
    const drizzle = this.drizzleRead();
    const [stores, products] = await Promise.all([
      storeIds.length
        ? drizzle
          ? drizzle.repository.storeNames(drizzle.tenantId, storeIds)
          : this.prisma.store.findMany({ where: { id: { in: storeIds } }, select: { id: true, name: true, kind: true } })
        : [],
      productIds.length
        ? drizzle
          ? drizzle.repository.productNames(drizzle.tenantId, productIds)
          : this.prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true, sku: true } })
        : [],
    ]);
    const sm = new Map((stores as any[]).map((x) => [x.id, x])); const pm = new Map((products as any[]).map((x) => [x.id, x]));
    return rows.map((x) => ({ ...x, storeName: sm.get(x.storeId)?.name ?? null, storeKind: sm.get(x.storeId)?.kind ?? null,
      productName: pm.get(x.productId)?.name ?? null, productSku: pm.get(x.productId)?.sku ?? null }));
  }

  // SaaS §5.1: product-sync triggers are gated by `the provider store feature`
  // (D11: method-level replaces the class-level `admin_stores` on
  // these routes; the guard ignores catalog dependencies — see the note
  // on StoresController.triggerSync).
  @Post('stores/sync-all')
  @Roles('superadmin', 'admin')
  async syncAll(@Body() dto: TriggerSyncDto, @CurrentUser() user?: any) {
    gate();
    const scope = (dto.scope ?? 'PRODUCT') as 'PRODUCT' | 'PUBLISH' | 'ORDERS' | 'RECONCILE';
    // NATIVE excluded structurally: fan-out filters kind !== 'NATIVE' and
    // reports excludedNativeCount (BR-20).
    const stores = await this.prisma.store.findMany({ select: { id: true, kind: true } });
    const external = (stores as any[]).filter((s) => s.kind !== 'NATIVE');
    const excludedNativeCount = (stores as any[]).length - external.length;
    const orderScope = scope === 'ORDERS' || scope === 'RECONCILE';
    const batch = await this.runs.begin({ scope: (orderScope ? 'RECONCILE' : scope) as any, triggerType: 'MANUAL', initiatedById: user?.sub });
    const batchRunId = (batch as any).id as string;
    const childRunIds: string[] = [];
    for (const store of external.slice(0, 500)) {
      const child = await this.runs.begin({ scope: (orderScope ? 'RECONCILE' : scope) as any, triggerType: 'MANUAL', storeId: store.id, initiatedById: user?.sub });
      childRunIds.push((child as any).id);
      if (orderScope) {
        // G-14: manual reconciliation yields to live webhooks (priority 10).
        await this.queues.enqueue('store-reconcile', 'order-reconcile', { runId: (child as any).id, storeId: store.id }, `order-reconcile:${store.id}:${(child as any).id}`, { priority: WEBHOOK_PRIORITY.reconciliation });
      } else {
        await this.queues.enqueue('store-product-sync', 'store-sync', { runId: (child as any).id, storeId: store.id }, `store-sync:${(child as any).id}`);
      }
    }
    await this.runs.finish(batchRunId, { created: childRunIds.length, updated: 0, skipped: excludedNativeCount, failed: 0 });
    return { batchRunId, childRunIds, excludedNativeCount };
  }

  @Post('sync/publish')
  @Roles('superadmin', 'admin')
  async publish(@Body() dto: TriggerSyncDto, @CurrentUser() user?: any) {
    gate();
    void dto;
    const run = await this.runs.begin({ scope: 'PUBLISH' as any, triggerType: 'MANUAL', initiatedById: user?.sub });
    const runId = (run as any).id as string;
    await this.queues.enqueue('store-product-sync', 'sync-all', { batchRunId: runId, scope: 'PUBLISH' }, `sync-all:${runId}`);
    return { runId };
  }

  /** Manual per-store stock-only sweep (store detail "Sync stock" button). */
  @Post('sync/stores/:id/stock-sync')
  @Roles('superadmin', 'admin')
  async stockSync(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: any,
  ) {
    if (!storesEnabled() || !stockSyncEnabled()) {
      throw new ForbiddenException('Stock sync is disabled');
    }
    const store: any = await this.prisma.store.findUnique({ where: { id }, select: { settings: true } });
    if (store && !canPush(readSyncDirection(store.settings).stock)) {
      throw new ForbiddenException('Stock sync direction is pull only for this store');
    }
    if (store && readSyncScope(store.settings).stock === false) {
      throw new ForbiddenException('Stock auto-sync is off for this store');
    }
    const run = await this.runs.begin({ scope: 'STOCK' as any, triggerType: 'MANUAL', storeId: id, initiatedById: user?.sub });
    const runId = (run as any).id as string;
    await this.queues.enqueue('store-stock-sync', 'stock-store-sweep', { runId, storeId: id }, `stock-sweep:${id}:${runId}`);
    return { runId };
  }

  @Get('sync/runs')
  async runsList(
    @Query('storeId') storeId?: string,
    @Query('scope') scope?: string,
    @Query('status') status?: string,
    @Query('trigger') trigger?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('take') take?: string,
    @Query('provider') provider?: string,
    @Query('initiatedBy') initiatedBy?: string,
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
  ) {
    gate();
    const where: any = {};
    if (storeId) where.storeId = storeId;
    if (scope) where.scope = scope;
    if (status) where.status = status;
    if (trigger) where.triggerType = trigger;
    if (initiatedBy) where.initiatedById = initiatedBy;
    // Provider filter (§10): SyncRun has no provider column (additive-only —
    // no migration in P11), so filter through the store relation's kind.
    if (provider) where.store = { kind: provider };
    if (from || to) {
      where.startedAt = {};
      if (from) where.startedAt.gte = new Date(from);
      if (to) where.startedAt.lte = new Date(to);
    }
    const pageNo = Math.max(1, Math.floor(Number(page) || 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(perPage ?? take) || 25)));
    const drizzle = this.drizzleRead();
    const filter: SyncRunListFilter = {
      storeId, scope, status, trigger, initiatedBy, provider,
      ...(from ? { from: new Date(from) } : {}),
      ...(to ? { to: new Date(to) } : {}),
    };
    const total = page
      ? drizzle
        ? await drizzle.repository.runsCount(drizzle.tenantId, filter)
        : await this.prisma.syncRun.count({ where })
      : undefined;
    const rows = drizzle
      ? await drizzle.repository.runsList(
          drizzle.tenantId,
          filter,
          page ? (pageNo - 1) * pageSize : undefined,
          page ? pageSize : Math.min(Number(take ?? 50), 200),
        )
      : await this.prisma.syncRun.findMany({
          where,
          orderBy: { startedAt: 'desc' },
          ...(page ? { skip: (pageNo - 1) * pageSize } : {}),
          take: page ? pageSize : Math.min(Number(take ?? 50), 200),
          include: { _count: { select: { items: true } }, store: { select: { id: true, kind: true, name: true } } },
        });
    // Additive alias: widenedWindow alongside the raw columns.
    const data = (rows as any[]).map((r) => ({
      ...r, storeName: (r as any).store?.name ?? null,
      provider: (r as any).store?.kind ?? null,
      widenedWindow: r.windowDays != null ? { days: r.windowDays, reason: (r as any).wideningReason ?? null } : null,
    }));
    return page ? { data, meta: { page: pageNo, perPage: pageSize, total, totalPages: Math.max(1, Math.ceil((total ?? 0) / pageSize)) } } : data;
  }

  @Get('sync/runs/:id')
  async runDetail(@Param('id', ParseUUIDPipe) id: string) {
    gate();
    const drizzle = this.drizzleRead();
    const run = drizzle
      ? await drizzle.repository.runDetail(drizzle.tenantId, id)
      : await this.prisma.syncRun.findUnique({
          where: { id },
          include: { items: { take: 200, orderBy: { createdAt: 'desc' } }, store: { select: { id: true, kind: true, name: true } } },
        });
    if (!run) return null;
    // Import batches (PRODUCT_IMPORT, no parent) carry the second-row
    // result counts for the import result screen. Best-effort: a failed
    // enrichment must not fail the detail read — the UI stays honest
    // without importSummary.
    let importSummary: unknown;
    if ((run as any).scope === 'PRODUCT_IMPORT' && (run as any).parentRunId == null) {
      try {
        importSummary = await this.imports.importSummary(id);
      } catch (err) {
        this.logger.warn(`importSummary failed for run ${id}: ${(err as Error)?.message ?? err}`);
      }
    }
    return {
      ...run,
      provider: (run as any).store?.kind ?? null,
      widenedWindow:
        (run as any).windowDays != null
          ? { days: (run as any).windowDays, reason: (run as any).wideningReason ?? null }
          : null,
      ...(importSummary !== undefined ? { importSummary } : {}),
    };
  }

  @Get('sync/runs/:id/items')
  async runItems(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('objectType') objectType?: string,
    @Query('status') status?: string,
  ) {
    gate();
    const where: any = { runId: id };
    if (objectType) where.objectType = objectType;
    if (status) where.status = status;
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.runItems(drizzle.tenantId, id, objectType, status);
    }
    return this.prisma.syncRunItem.findMany({ where, orderBy: { createdAt: 'desc' }, take: 500 });
  }

  @Post('sync/runs/:id/cancel')
  @Roles('superadmin', 'admin')
  async cancelRun(@Param('id', ParseUUIDPipe) id: string) {
    gate();
    return this.runs.cancel(id);
  }

  /**
   * Exact per-reason-prefix counts for a run AND its children (§10.4).
   * The run detail (200 items) and run items (500) endpoints cap their
   * payloads, so exact Linked/Created/Skipped/Failed totals come from
   * this server-side groupBy — the import result screen reads it, not the
   * item lists.
   */
  @Get('sync/runs/:id/reason-counts')
  async runReasonCounts(@Param('id', ParseUUIDPipe) id: string) {
    gate();
    return this.imports.reasonCounts(id);
  }

  @Get('sync/issues')
  async issues(@Query('storeId') storeId?: string, @Query('status') status?: string) {
    gate();
    // No row cap: the deduped list length is the Issues badge count and
    // must agree with the Sales Channels overview rollup at any scale.
    const drizzle = this.drizzleRead();
    const rows = drizzle
      ? await drizzle.repository.issues(drizzle.tenantId, storeId, status)
      : await this.prisma.storeSyncIssue.findMany({
          where: { ...(storeId ? { storeId } : {}), ...(status ? { status: status as any } : {}) },
          orderBy: { lastSeenAt: 'desc' },
        });
    // Collapse exact duplicates (same store/code/message/product/field/
    // status — uniqueness is per objectKey, so one failure can fan out
    // to many identical rows) and strip UUIDs/hashes from messages.
    return this.namesFor(dedupeIssues(rows as any[]));
  }

  /** Resolve/ignore the WHOLE deduped group the operator saw, not just
   * the representative row: the list collapses duplicates, so closing
   * one row left its twins OPEN and the issue (and badge) came straight
   * back. Note gate first — no note, no write at all. */
  private async closeIssueGroup(id: string, dto: ResolveIssueDto, status: 'RESOLVED' | 'IGNORED') {
    gate();
    const note = requireIssueNote(dto);
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const { target, closedCount } =
        await drizzle.repository.closeSyncIssueGroup(
          drizzle.tenantId, id, status, note,
        );
      return {
        ...target, status, resolveNote: note,
        message: sanitizeIssueMessage(target?.message),
        closedCount,
      };
    }
    const target: any = await this.prisma.storeSyncIssue.findUnique({ where: { id } });
    if (!target) {
      // Preserve the old not-found behaviour of update() on a bad id.
      const row: any = await this.prisma.storeSyncIssue.update({
        where: { id },
        data: { status: status as any, resolvedAt: new Date(), resolveNote: note },
      });
      return { ...row, message: sanitizeIssueMessage(row?.message), closedCount: 1 };
    }
    const candidates: any[] = await this.prisma.storeSyncIssue.findMany({
      where: { storeId: target.storeId, code: target.code, status: target.status },
    });
    const key = issueDedupeKey(target);
    const ids = candidates.filter((r) => issueDedupeKey(r) === key).map((r) => r.id);
    const groupIds = ids.length ? ids : [id];
    await this.prisma.storeSyncIssue.updateMany({
      where: { id: { in: groupIds } },
      data: { status: status as any, resolvedAt: new Date(), resolveNote: note },
    });
    return {
      ...target, status, resolveNote: note,
      message: sanitizeIssueMessage(target?.message),
      closedCount: groupIds.length,
    };
  }

  @Post('sync/issues/:id/resolve')
  @Roles('superadmin', 'admin')
  async resolveIssue(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ResolveIssueDto) {
    return this.closeIssueGroup(id, dto, 'RESOLVED');
  }

  @Post('sync/issues/:id/ignore')
  @Roles('superadmin', 'admin')
  async ignoreIssue(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ResolveIssueDto) {
    return this.closeIssueGroup(id, dto, 'IGNORED');
  }

  @Get('sync/product-history')
  async productHistory(@Query('storeId') storeId: string, @Query('productId') productId: string) {
    gate();
    const drizzle = this.drizzleRead();
    const [states, items, mapping] = drizzle
      ? await drizzle.repository
          .productHistory(drizzle.tenantId, storeId, productId)
          .then((r) => [r.states, r.items, r.mapping] as const)
      : await Promise.all([
          this.prisma.productStoreFieldState.findMany({ where: { storeId, productId }, orderBy: { field: 'asc' } }),
          this.prisma.syncRunItem.findMany({ where: { storeId, productId }, orderBy: { createdAt: 'desc' }, take: 100 }),
          this.prisma.storeProductMapping.findUnique({ where: { storeId_productId: { storeId, productId } } }),
        ]);
    return { storeId, productId, mapping,
      states: (states as any[]).map(({ baselineHash, externalHash, ecoMateHashAtRebase, externalValue, ...st }: any) => ({
        ...st, externalValue: formatDisplayValue(externalValue ?? null),
      })),
      items };
  }

  @Get('sync/overrides')
  async overridesQueue(@Query('storeId') storeId?: string) {
    gate();
    // The conflicts + external-override queue: EXTERNAL/CONFLICT field states.
    const drizzle = this.drizzleRead();
    const rows = drizzle
      ? await drizzle.repository.overrideFieldStates(drizzle.tenantId, storeId, 500)
      : await this.prisma.productStoreFieldState.findMany({
          where: { ...(storeId ? { storeId } : {}), ownership: { in: ['EXTERNAL', 'CONFLICT'] as any } },
          orderBy: { updatedAt: 'desc' }, take: 500,
        });
    const named = await this.namesFor(rows as any[]);
    const products = await (drizzle
      ? drizzle.repository.productsWithVariants(
          drizzle.tenantId,
          [...new Set(named.map((x: any) => x.productId))],
        )
      : this.prisma.product.findMany({
          where: { id: { in: [...new Set(named.map((x: any) => x.productId))] } },
          include: { variants: true },
        })
    ).catch(() => []);
    const pmap = new Map((products as any[]).map((p) => [p.id, p]));
    // Category/brand eco values are internal ids — resolve to names so
    // the queue never shows a UUID. Best-effort: a failed lookup leaves
    // the formatter to null the id out honestly.
    const ecoRaw = new Map(named.map((x: any) => [x.id,
      pmap.has(x.productId) ? readEcoMateFields(pmap.get(x.productId))[x.field] : null]));
    const categoryIds = [...new Set(named.filter((x: any) => x.field === 'category')
      .map((x: any) => ecoRaw.get(x.id)).filter((v: any) => typeof v === 'string'))];
    const brandIds = [...new Set(named.filter((x: any) => x.field === 'brand')
      .map((x: any) => ecoRaw.get(x.id)).filter((v: any) => typeof v === 'string'))];
    const [categories, brands] = await Promise.all([
      categoryIds.length
        ? drizzle
          ? drizzle.repository.categoryNames(drizzle.tenantId, categoryIds).catch(() => [])
          : (this.prisma as any).category?.findMany?.({ where: { id: { in: categoryIds } }, select: { id: true, name: true } }).catch(() => [])
        : [],
      brandIds.length
        ? drizzle
          ? drizzle.repository.brandNames(drizzle.tenantId, brandIds).catch(() => [])
          : (this.prisma as any).brand?.findMany?.({ where: { id: { in: brandIds } }, select: { id: true, name: true } }).catch(() => [])
        : [],
    ]);
    const catName = new Map<string, string>((categories ?? []).map((c: any) => [String(c.id), String(c.name)]));
    const brandName = new Map<string, string>((brands ?? []).map((b: any) => [String(b.id), String(b.name)]));
    // External category values are remote term ids — resolve through the
    // category mapping to the EcoMate category name instead of showing
    // a bare numeric id as the "store value".
    const extCatRows = named.filter((x: any) => x.field === 'category' && x.externalValue != null);
    const extCatName = new Map<string, string>();
    if (extCatRows.length && (drizzle || (this.prisma as any).storeCategoryMapping?.findMany)) {
      const mappings = await (drizzle
        ? drizzle.repository.categoryMappingsForStores(
            drizzle.tenantId,
            [...new Set(extCatRows.map((x: any) => x.storeId))],
          )
        : (this.prisma as any).storeCategoryMapping.findMany({
            where: { storeId: { in: [...new Set(extCatRows.map((x: any) => x.storeId))] } },
            select: { storeId: true, categoryId: true, externalTermId: true },
          })
      ).catch(() => []);
      const needCatIds = [...new Set((mappings ?? []).map((m: any) => m.categoryId).filter((id: any) => !catName.has(id)))] as string[];
      if (needCatIds.length) {
        const extra = await (drizzle
          ? drizzle.repository.categoryNames(drizzle.tenantId, needCatIds)
          : (this.prisma as any).category?.findMany?.({
              where: { id: { in: needCatIds } }, select: { id: true, name: true },
            })
        ).catch(() => []);
        for (const c of extra ?? []) catName.set(c.id, c.name);
      }
      for (const m of mappings ?? []) {
        const name = catName.get(m.categoryId);
        if (name) extCatName.set(`${m.storeId}\u0000${String(m.externalTermId)}`, name);
      }
    }
    return named.map(({ baselineHash, externalHash, ecoMateHashAtRebase, externalValue, ...x }: any) => {
      let eco = ecoRaw.get(x.id);
      if (x.field === 'category' && typeof eco === 'string') eco = catName.get(eco) ?? eco;
      if (x.field === 'brand' && typeof eco === 'string') eco = brandName.get(eco) ?? eco;
      return {
        ...x,
        ecoMateValue: formatDisplayValue(eco),
        // Captured drift value (FieldSnapshot.value); rows recorded
        // before capture stay honest null — never invent one.
        externalValue: x.field === 'category' && externalValue != null
          ? (extCatName.get(`${x.storeId}\u0000${String(externalValue)}`) ?? formatDisplayValue(externalValue))
          : formatDisplayValue(externalValue ?? null),
      };
    });
  }

  @Post('sync/overrides/retry')
  @Roles('superadmin', 'admin')
  async retryOverrides(@Body() dto: RetryOverridesDto) {
    gate();
    // Retry NEVER resolves (BR-26): re-read external and re-evaluate only.
    // Field-state rows addressed by id are re-queued for evaluation; rows
    // that are still drifted stay EXTERNAL/CONFLICT afterwards.
    const rows = await this.prisma.productStoreFieldState.findMany({ where: { id: { in: dto.overrideIds } } });
    const requeued = rows.length;
    for (const row of rows as any[]) {
      await this.runs.recordAttempt({
        storeId: row.storeId,
        objectType: 'PRODUCT',
        objectKey: `store:${row.storeId}:product:${row.productId}:field:${row.field}`,
        productId: row.productId,
        field: row.field,
        status: 'PENDING',
        errorMessage: 'override-retry: re-evaluate only, never resolve (BR-26)',
      });
    }
    return { requeued, resolved: 0 };
  }

  // ── P11 retry center (provider-independent) ──────────────────────────

  @Get('sync/attempts')
  async attempts(
    @Query('storeId') storeId?: string,
    @Query('take') take?: string,
    @Query('status') status?: string,
    @Query('objectType') objectType?: string,
  ) {
    gate();
    // 90-day window (BR-19).
    const since = new Date(Date.now() - 90 * 24 * 3600 * 1000);
    const drizzle = this.drizzleRead();
    const rows = drizzle
      ? await drizzle.repository.attempts(
          drizzle.tenantId,
          { storeId, status, objectType },
          since,
          Math.min(Number(take ?? 100), 500),
        )
      : await this.prisma.syncAttempt.findMany({
          where: { ...(storeId ? { storeId } : {}), ...(status ? { status: status as any } : {}),
            ...(objectType ? { objectType: objectType as any } : {}), createdAt: { gte: since } },
          orderBy: { createdAt: 'desc' }, take: Math.min(Number(take ?? 100), 500),
        });
    return this.namesFor(rows as any[]);
  }

  @Post('sync/attempts/:id/retry')
  @Roles('superadmin', 'admin')
  async retryAttempt(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user?: any) {
    gate();
    return this.retry.retryOne(id, user?.sub);
  }

  @Post('sync/attempts/retry')
  @Roles('superadmin', 'admin')
  async retryAttempts(@Body() dto: RetryAttemptsDto, @CurrentUser() user?: any) {
    gate();
    return this.retry.retryByIds(dto.attemptIds, user?.sub);
  }

  @Post('sync/attempts/retry-all')
  @Roles('superadmin', 'admin')
  async retryAll(@Body() dto: RetryAllDto, @CurrentUser() user?: any) {
    gate();
    return this.retry.retryAllEligible(dto.storeId, user?.sub);
  }

  @Post('sync/attempts/:id/ignore')
  @Roles('superadmin', 'admin')
  async ignoreAttempt(@Param('id', ParseUUIDPipe) id: string, @Body() dto: IgnoreAttemptDto) {
    gate();
    return this.retry.ignoreAttempt(id, dto.note);
  }

  // ── P11 health grid (§12 observability) ──────────────────────────────

  @Get('sync/health')
  async healthGrid(@Query('kind') kind?: string) {
    gate();
    const drizzle = this.drizzleRead();
    const stores = drizzle
      ? await drizzle.repository.healthStores(drizzle.tenantId, kind)
      : await this.prisma.store.findMany({
          where: { kind: (kind ?? { not: 'NATIVE' }) as any },
          orderBy: { name: 'asc' },
          select: {
            id: true, kind: true, name: true, status: true, healthState: true,
            lastSyncAt: true, lastHealthCheckAt: true, lastError: true,
          },
          take: 200,
        });
    // Round 3 batching: 4 queries for the whole store set instead of
    // 4 per store (sequential loop — 200 stores = 800 round trips).
    // Latest-per-store reads use Prisma `distinct` (Postgres DISTINCT
    // ON) with the sort the old findFirst used, so the picked row is
    // the same; open-issue rows feed the SAME dedupedIssueCountsByStore
    // identity as the Issues badge (the 24-vs-21 bug stays fixed —
    // dedupe logic deliberately not reimplemented in SQL).
    const storeIds = (stores as any[]).map((s) => s.id);
    const [latestChecks, openIssueRows, runningGroups, latestRuns] = storeIds.length === 0
      ? [[], [], [], []]
      : await Promise.all([
          (drizzle
            ? drizzle.repository.latestHealthChecks(drizzle.tenantId, storeIds)
            : this.prisma.storeHealthCheck.findMany({
                where: { storeId: { in: storeIds } },
                distinct: ['storeId'],
                orderBy: [{ storeId: 'asc' }, { checkedAt: 'desc' }],
              })
          ).catch(() => []),
          (drizzle
            ? drizzle.repository.openIssueRows(drizzle.tenantId, storeIds)
            : this.prisma.storeSyncIssue.findMany({
                where: { storeId: { in: storeIds }, status: 'OPEN' },
                select: { storeId: true, code: true, message: true, productId: true, field: true, status: true },
              })
          ).catch(() => []),
          (drizzle
            ? drizzle.repository.runningRunGroups(drizzle.tenantId, storeIds)
            : this.prisma.syncRun.groupBy({
                by: ['storeId'],
                where: { storeId: { in: storeIds }, status: 'RUNNING' },
                _count: { _all: true },
              })
          ).catch(() => []),
          (drizzle
            ? drizzle.repository.latestRuns(drizzle.tenantId, storeIds)
            : this.prisma.syncRun.findMany({
                where: { storeId: { in: storeIds } },
                distinct: ['storeId'],
                orderBy: [{ storeId: 'asc' }, { startedAt: 'desc' }],
                select: { storeId: true, startedAt: true, finishedAt: true },
              })
          ).catch(() => []),
        ]);
    const checkByStore = new Map((latestChecks as any[]).map((c: any) => [c.storeId, c]));
    const openIssuesByStore = dedupedIssueCountsByStore(openIssueRows as any[]);
    const activeRunsByStore = new Map(
      (runningGroups as any[]).map((g: any) => [g.storeId, g._count?._all ?? 0]),
    );
    const lastRunByStore = new Map((latestRuns as any[]).map((r: any) => [r.storeId, r]));
    const rows: any[] = [];
    for (const s of stores as any[]) {
      const check = checkByStore.get(s.id) ?? null;
      const openIssues = openIssuesByStore.get(s.id) ?? 0;
      const activeRuns = activeRunsByStore.get(s.id) ?? 0;
      const lastRun = lastRunByStore.get(s.id) ?? null;
      rows.push({
        storeId: s.id,
        name: s.name,
        kind: s.kind,
        provider: s.kind,
        status: s.status,
        healthState: openIssues > 0 && s.healthState === 'HEALTHY' ? 'ATTENTION_REQUIRED' : s.healthState,
        lastSyncAt: [s.lastSyncAt, (lastRun as any)?.finishedAt ?? (lastRun as any)?.startedAt].filter(Boolean)
          .sort((a: any, b: any) => new Date(b).getTime() - new Date(a).getTime())[0] ?? null,
        lastHealthCheckAt: (check as any)?.checkedAt ?? s.lastHealthCheckAt,
        lastError: s.lastError,
        latestCheck: check,
        openIssues,
        activeRuns,
      });
    }
    return rows;
  }

  // ── P11 override audit history (BR-04 trail) ─────────────────────────

  @Get('sync/overrides/history')
  async overridesHistory(@Query('storeId') storeId?: string, @Query('take') take?: string) {
    gate();
    // Every Force/Keep writes a SyncRunItem with reason `override:<action>
    // actor=… prevExternal=… prevBaseline=…` (P4 auditOverride) — this view
    // surfaces that trail. Additive: no new table.
    const drizzle = this.drizzleRead();
    const rows = drizzle
      ? await drizzle.repository.overrideHistoryItems(
          drizzle.tenantId,
          storeId,
          Math.min(Number(take ?? 100), 500),
        )
      : await this.prisma.syncRunItem.findMany({
          where: { ...(storeId ? { storeId } : {}), reason: { startsWith: 'override:' } },
          orderBy: { createdAt: 'desc' }, take: Math.min(Number(take ?? 100), 500),
        });
    if ((rows as any[]).length) {
      // Humanize the raw audit code, resolve the actor, dedupe repeats.
      const parsed = (rows as any[]).map((r) => {
        const m = String(r.reason ?? '').match(/^override:(\w+)\s+actor=(\S+)/);
        return { row: r, action: m?.[1] ?? null, actorId: m?.[2] && m[2] !== 'unknown' ? m[2] : null };
      });
      const actorIds = [...new Set(parsed.map((x) => x.actorId).filter(Boolean))] as string[];
      const actorNames = new Map<string, string>();
      if (actorIds.length) {
        // Actor names resolve from UserProfile alone now (tenant BA
        // row deleted) — profiles already cover both id shapes.
        const profiles = await (drizzle
          ? drizzle.repository.actorProfiles(drizzle.tenantId, actorIds)
          : this.prisma.userProfile.findMany({
              where: { OR: [{ id: { in: actorIds } }, { betterAuthUserId: { in: actorIds } }] },
              select: { id: true, betterAuthUserId: true, firstName: true, lastName: true, email: true },
            })
        ).catch(() => []);
        for (const u of profiles as any[]) {
          const name = [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.email;
          if (name) { actorNames.set(u.id, name); if (u.betterAuthUserId) actorNames.set(u.betterAuthUserId, name); }
        }
      }
      const seen = new Map<string, any>();
      for (const { row, action, actorId } of parsed) {
        const actorName = (actorId && actorNames.get(actorId)) || 'System';
        const actionLabel = action === 'reset' ? 'EcoMate value restored'
          : action === 'keep' ? 'External value kept' : 'Override applied';
        const reason = `${actionLabel} by ${actorName}`;
        const key = [row.storeId ?? '', row.productId ?? '', row.field ?? row.objectType, row.status, reason].join('|');
        const prev = seen.get(key);
        if (!prev) seen.set(key, { ...row, reason, actorName, occurrences: 1 });
        else seen.set(key, { ...prev, occurrences: (prev.occurrences ?? 1) + 1 });
      }
      return this.namesFor([...seen.values()]);
    }
    const states = drizzle
      ? await drizzle.repository.overrideFieldStates(
          drizzle.tenantId,
          storeId,
          Math.min(Number(take ?? 100), 500),
        )
      : await this.prisma.productStoreFieldState.findMany({
          where: { ...(storeId ? { storeId } : {}), ownership: { in: ['EXTERNAL', 'CONFLICT'] as any } },
          orderBy: { updatedAt: 'desc' }, take: Math.min(Number(take ?? 100), 500),
        });
    return (await this.namesFor(states as any[])).map((x: any) => ({ ...x, status: x.ownership,
      objectType: 'PRODUCT', reason: 'Override detected — awaiting review', createdAt: x.updatedAt }));
  }

  // ── P11 retention observability (BR-19) ──────────────────────────────

  @Get('sync/retention/status')
  async retentionStatus() {
    gate();
    const drizzle = this.drizzleRead();
    const lastPurge = drizzle
      ? await drizzle.repository.retentionLastPurge(drizzle.tenantId)
      : await this.prisma.syncRun.findFirst({
          where: { scope: 'MAINTENANCE' as any },
          orderBy: { startedAt: 'desc' },
        });
    return {
      policy: {
        syncRunsDays: SYNC_RUN_RETENTION_DAYS,
        syncRunItemsDays: SYNC_RUN_RETENTION_DAYS,
        syncAttemptsDays: SYNC_ATTEMPT_RETENTION_DAYS,
        resolvedIgnoredIssuesDays: SYNC_ISSUE_RESOLVED_RETENTION_DAYS,
        openIssues: 'kept-compact-never-purged',
        webhookDeliveriesDays: WEBHOOK_DELIVERY_RETENTION_DAYS,
        healthChecksDays: HEALTH_CHECK_RETENTION_DAYS,
      },
      lastPurgeRun: lastPurge,
    };
  }

  @Post('sync/retention/purge')
  @Roles('superadmin', 'admin')
  async triggerPurge(@CurrentUser() user?: any) {
    gate();
    // BR-21: enqueue only — the bounded purge runs in the worker.
    void user;
    await this.queues.enqueue('store-maintenance', 'retention-purge', { triggeredAt: new Date().toISOString() }, `retention-purge:${Date.now()}`);
    return { enqueued: true };
  }
}
