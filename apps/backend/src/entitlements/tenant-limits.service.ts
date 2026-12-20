import {
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { CentralAuthClient } from '../auth/central-auth.client';
import { PrismaService } from '../prisma/prisma.service';
import { startOfDhakaMonth } from '../common/utils/dhaka-time';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';
import { LIMIT_KEYS, LIMIT_LABELS, LimitKey, coerceLimit } from './limit-keys';
import { StorefrontMeterService } from './storefront-meter/storefront-meter.service';
import { StorageGaugeService } from './storage-gauge/storage-gauge.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  EntitlementsDrizzleRepository,
  selectEntitlementsReads,
} from './entitlements-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';

export interface LimitUsageRow {
  key: LimitKey;
  label: string;
  /** null = the plan does not define this limit (unlimited). */
  limit: number | null;
  used: number;
  percent: number | null;
  warning: boolean;
}

export interface UsageSnapshot {
  planName: string | null;
  accessState: string;
  limits: LimitUsageRow[];
  /**
   * D3 (Boss 2026-11-30): the U1 order count split by origin. `total` is
   * the billed U1 count — ALL orders count toward it, including imported
   * ones; the split is visibility / cost attribution within ONE U1 meter
   * (one allowance, one rate — the rate card may revisit rates later).
   * `total = storefront + imported + other` always.
   */
  ordersBreakdown: OrdersBreakdown;
  /** Defined-but-not-yet-priced meters (D4). No allowance, no rate. */
  meters: MeterUsageRow[];
}

/**
 * D3 order-origin split (Boss 2026-11-30). The discriminator is the
 * existing `Order.storeId` provenance column — no schema change:
 * `storeId` set = ingested from a connected external store;
 * `storeId` null = a native EcoMate order. Native orders split further
 * by `source`: `ECOMMERCE` = the built-in storefront; anything else
 * (POS, staff/manual creates) = `other`.
 */
export interface OrdersBreakdown {
  /** All non-trashed orders in the window — the billed U1 count. */
  total: number;
  /** Native orders from EcoMate's own storefront. */
  storefront: number;
  /** Orders ingested from a connected WooCommerce / Shopify / custom store. */
  imported: number;
  /** Native orders from other channels (POS + staff/manual creates). */
  other: number;
}

/** One defined meter reading. `sync_operations` (D4/D19), `swu` (2A),
 * `tracked_events` (2A, U2) and `storage_gb_months` (2A, U4) are the rows. */
export interface MeterUsageRow {
  key: 'sync_operations' | 'swu' | 'tracked_events' | 'storage_gb_months';
  label: string;
  used: number;
  /** No allowance or rate exists yet — counted, not priced. */
  note: string;
  /** Optional sub-counts inside `used` (visibility; same meter/rate). */
  breakdown?: Record<string, number>;
}

/**
 * D4 sync meter (D19) — the unit, defined to pass v2 §4.1 T1–T6:
 *
 * 1 sync_operation = 1 distinct store object successfully synced in one
 * SyncRun = 1 SyncRunItem with status SUCCESS, deduplicated by
 * (runId, objectType, externalObjectId, productId), counted only for runs
 * whose scope is PRODUCT, STOCK, ORDER_PUSH, PUBLISH or PRODUCT_IMPORT,
 * in the billing window (run startedAt in [from, to); without a window,
 * the Dhaka calendar month).
 *
 * Excluded, by design:
 * - ORDER_INGEST + RECONCILE scopes — their SUCCESS items are ingested
 *   orders, which already count toward U1 orders_per_month. Counting them
 *   here too would bill the same order twice (T6).
 * - MAINTENANCE scope — housekeeping (retention sweeps), not tenant-
 *   driven sync (T4).
 * - No-write stock outcomes (reason `IN_SYNC…` / `COOLDOWN_SUPPRESSED…`)
 *   — the remote already held the right state (or a cooldown suppressed
 *   the re-check), so no provider write happened; counting audit reads
 *   would let EcoMate-initiated checks inflate a tenant's bill (T4).
 * - SKIPPED / FAILED / DEAD items (no work delivered) and SyncAttempt
 *   rows (retries are never counted — one operation per object per run,
 *   however many attempts it took).
 *
 * T1: every counted item is a real provider write (product / variant /
 * category / media / publication push, stock push with read-back verify,
 * order-status push, imported product) — real API + DB cost. T2: one
 * counting point, SyncRunItem rows joined to SyncRun, per tenant (RLS),
 * per window. T3: "one object synced to/from one connected store", shown
 * in those words on the plan card / hub. T4: the tenant drives it (their
 * edits, imports, manual syncs); EcoMate-initiated no-write checks are
 * excluded. T5: one operation ≈ one object write + read-back; media
 * ensures count per image because each is a separate provider write.
 * T6: see the exclusions above — imported products consume the `products`
 * LIMIT (a limit, not a meter), so there is no second meter on them.
 *
 * Retention note: SyncRun rows purge after 30 days, so a window reaching
 * further back than retention undercounts. Billing windows are monthly,
 * so the count is exact within a period.
 */
export const SYNC_OPERATION_SCOPES = [
  'PRODUCT',
  'STOCK',
  'ORDER_PUSH',
  'PUBLISH',
  'PRODUCT_IMPORT',
] as const;

/** Reason prefixes of stock items that performed no provider write. */
export const SYNC_OPERATION_NO_WRITE_REASON_PREFIXES = [
  'IN_SYNC',
  'COOLDOWN_SUPPRESSED',
] as const;

/**
 * Optional period window for the period counters (orders_per_month).
 * Point-in-time counters (products, staff, storage) ignore it.
 */
export interface UsageWindow {
  from: Date;
  to: Date;
}

const BYTES_PER_MB = 1024 * 1024;

/**
 * Enforces the numeric limits attached to a tenant's plan.
 *
 * Default behaviour when a key is absent from `plan.limits`: the counter is
 * shown as "unlimited" and nothing is blocked. Limits are only enforced when
 * the plan version explicitly defines a finite, non-negative number — an
 * accidental typo can therefore never lock a tenant out of a feature the plan
 * does not mention.
 */
@Injectable()
export class TenantLimitsService {
  private readonly drizzleReads?: EntitlementsDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). EntitlementsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged. They sit after centralAuth to preserve the existing
   * positional constructor contract in specs.
   */
  constructor(
    private readonly entitlements: TenantEntitlementsService,
    private readonly prisma: PrismaService,
    private readonly meter: StorefrontMeterService,
    private readonly storageGauge: StorageGaugeService,
    // Identity collapse (2026-12-07): staff users are profiles that
    // hold an org membership — counted via the bulk member list.
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new EntitlementsDrizzleRepository(database)
      : undefined;
  }

  /** Dual-path selection ('entitlements.reads', packet13-C). */
  private drizzleRead() {
    return selectEntitlementsReads(this.flags, this.drizzleReads);
  }

  getLimit(key: string): number | null {
    return coerceLimit(this.entitlements.getLimits()[key]);
  }

  async getUsage(key: LimitKey, window?: UsageWindow): Promise<number> {
    switch (key) {
      case 'products': {
        // Drafts do not consume the published-product quota; publishing checks
        // the limit separately.
        const drizzle = this.drizzleRead();
        if (drizzle) {
          return drizzle.repository.countProducts(drizzle.tenantId);
        }
        return this.prisma.product.count({
          where: { status: { not: 'draft' } },
        });
      }
      case 'staff_users': {
        // Identity collapse (2026-12-07): a staff user is a profile
        // holding an org membership. Without the central client (unit
        // specs) fall back to linked active profiles.
        if (!this.centralAuth) {
          const drizzle = this.drizzleRead();
          if (drizzle) {
            return drizzle.repository.countStaffFallback(drizzle.tenantId);
          }
          return this.prisma.userProfile.count({
            where: { status: 'active', betterAuthUserId: { not: null } },
          });
        }
        const members = await this.centralAuth.listOrganizationMembersInternal(
          this.centralAuth.resolveTenantIdForOrg(),
        );
        const memberIds = members.map((m) => m.userId);
        if (memberIds.length === 0) return 0;
        const drizzle = this.drizzleRead();
        if (drizzle) {
          return drizzle.repository.countStaffByMemberIds(
            drizzle.tenantId,
            memberIds,
          );
        }
        return this.prisma.userProfile.count({
          where: { betterAuthUserId: { in: memberIds } },
        });
      }
      case 'orders_per_month': {
        // With a window, count orders created in [from, to) — the billing
        // engine's subscription period. Without one, the Dhaka calendar
        // month (the console usage view). Non-trashed only, as always.
        const drizzle = this.drizzleRead();
        if (drizzle) {
          return drizzle.repository.countOrders(
            drizzle.tenantId,
            window?.from ?? startOfDhakaMonth(),
            window?.to ?? null,
          );
        }
        if (window) {
          return this.prisma.order.count({
            where: {
              trashedAt: null,
              createdAt: { gte: window.from, lt: window.to },
            },
          });
        }
        return this.prisma.order.count({
          where: {
            trashedAt: null,
            createdAt: { gte: startOfDhakaMonth() },
          },
        });
      }
      case 'storage_mb': {
        const drizzle = this.drizzleRead();
        if (drizzle) {
          const bytes = await drizzle.repository.mediaBytes(drizzle.tenantId);
          return Math.ceil(bytes / BYTES_PER_MB);
        }
        const aggregate = await this.prisma.media.aggregate({
          _sum: { size: true },
        });
        const bytes = aggregate._sum.size ?? 0;
        return Math.ceil(bytes / BYTES_PER_MB);
      }
      case 'woocommerce_stores':
      case 'shopify_stores':
      case 'custom_stores': {
        // Boss D1/D16: per-provider store caps — each provider counts
        // its own stores. DISCONNECTED frees the slot; the NATIVE row
        // never counts.
        const kind =
          key === 'woocommerce_stores'
            ? 'WOOCOMMERCE'
            : key === 'shopify_stores'
              ? 'SHOPIFY'
              : 'CUSTOM';
        const drizzle = this.drizzleRead();
        if (drizzle) {
          return drizzle.repository.countStores(drizzle.tenantId, kind);
        }
        return this.prisma.store.count({
          where: { kind, status: { not: 'DISCONNECTED' } },
        });
      }
      case 'warehouses': {
        // Every warehouse row counts — the provisioned default, extra
        // locations and showrooms, active or not. Inactive rows still
        // count so deactivate/reactivate cannot bypass the cap;
        // deleting a row frees the slot. Enforcement only refuses NEW
        // creation (assertWithinLimit on POST /warehouses), so a tenant
        // already over a newly configured cap is grandfathered: reads,
        // updates and deletes keep working.
        const drizzle = this.drizzleRead();
        if (drizzle) {
          return drizzle.repository.countWarehouses(drizzle.tenantId);
        }
        return this.prisma.warehouse.count();
      }
      case 'courier_accounts_per_courier': {
        // Usage = TOTAL named courier credential accounts across every
        // courier (multiple_courier_accounts add-on, charged by limit +
        // measured usage): 2 Steadfast + 2 Pathao accounts are 4 units
        // of usage, not 2. The old largest-per-courier count under-
        // reported usage for billing/console. The CAP stays per courier
        // — assertWithinLimit enforces the largest per-courier count
        // (see getCourierAccountsPerCourierMax), so a tenant under the
        // per-courier cap on each courier is never blocked by the total.
        // The legacy single CourierCredentials row is the base account
        // and never counts.
        const { total } = await this.getCourierAccountCounts();
        return total;
      }
      case 'landing_pages': {
        // Every landing page row counts, published or draft — deleting a
        // row frees the slot. Enforcement only refuses NEW page creation
        // (assertWithinLimit via @RequiresLimit('landing_pages') on
        // POST /landing-pages), so a tenant already over a lowered cap
        // keeps serving/editing existing pages (grandfathered).
        const drizzle = this.drizzleRead();
        if (drizzle) {
          return drizzle.repository.countLandingPages(drizzle.tenantId);
        }
        return this.prisma.landingPage.count();
      }
      default:
        return 0;
    }
  }

  async getOrdersBreakdown(window?: UsageWindow): Promise<OrdersBreakdown> {
    // D3: one U1 count, split by origin for disclosure. `other` is derived
    // (total − storefront − imported) so the three buckets always sum to
    // the billed total — no order can vanish from the disclosure.
    const base = window
      ? {
          trashedAt: null,
          createdAt: { gte: window.from, lt: window.to },
        }
      : {
          trashedAt: null,
          createdAt: { gte: startOfDhakaMonth() },
        };
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const counts = await drizzle.repository.ordersBreakdown(
        drizzle.tenantId,
        window?.from ?? startOfDhakaMonth(),
        window?.to ?? null,
      );
      return {
        ...counts,
        other: counts.total - counts.storefront - counts.imported,
      };
    }
    // Packet52-G shadow (OFF): usage counts only; limit
    // enforcement decisions never dual-execute.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = async (): Promise<OrdersBreakdown> => {
      const [total, storefront, imported] = await Promise.all([
        this.prisma.order.count({ where: base }),
        this.prisma.order.count({
          where: { ...base, storeId: null, source: 'ECOMMERCE' },
        }),
        this.prisma.order.count({
          where: { ...base, storeId: { not: null } },
        }),
      ]);
      return {
        total,
        storefront,
        imported,
        other: total - storefront - imported,
      };
    };
    return (
      (await shadowReadOrNull(
        this.shadow,
        'entitlements.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const counts = await repo.ordersBreakdown(
                tenantId,
                window?.from ?? startOfDhakaMonth(),
                window?.to ?? null,
              );
              return {
                ...counts,
                other: counts.total - counts.storefront - counts.imported,
              };
            }
          : null,
      )) ?? prismaRead()
    );
  }

  /**
   * D4 `sync_operations` counter — see the unit definition above
   * SYNC_OPERATION_SCOPES. Counts distinct (run, object) SUCCESS items;
   * the groupBy IS the dedupe (one row per distinct object per run).
   */
  async getSyncOperationsUsage(window?: UsageWindow): Promise<number> {
    const from = window?.from ?? startOfDhakaMonth();
    const to = window?.to;
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.countSyncOperations(
        drizzle.tenantId,
        SYNC_OPERATION_SCOPES,
        SYNC_OPERATION_NO_WRITE_REASON_PREFIXES,
        from,
        to ?? null,
      );
    }
    const groups = await this.prisma.syncRunItem.groupBy({
      by: ['runId', 'objectType', 'externalObjectId', 'productId'],
      where: {
        status: 'SUCCESS',
        run: {
          scope: { in: [...SYNC_OPERATION_SCOPES] },
          startedAt: to ? { gte: from, lt: to } : { gte: from },
        },
        // No-write stock outcomes carry a reason starting with one of the
        // prefixes; a NULL reason (no reason recorded) still counts — every
        // SUCCESS item the engine writes today carries a reason, and a
        // missing one must never silently drop a real sync.
        AND: SYNC_OPERATION_NO_WRITE_REASON_PREFIXES.map((prefix) => ({
          OR: [{ reason: null }, { reason: { not: { startsWith: prefix } } }],
        })),
      },
    });
    return groups.length;
  }

  /**
   * U2 tracked-events counter (v2.1 §4.5a, D5).
   *
   * Unit: Billable Event Units = Event Count × Destination Count. One
   * `TrackingDispatch` row IS one event × one destination (one row per
   * (snapshot, provider, destinationId)), so counting attempted rows
   * counts the product directly — no multiplication at read time.
   *
   * A row counts once it has been attempted at least once
   * (`attemptCount >= 1`): retries never double-count, and rows that
   * never sent (PENDING / SKIPPED / DEDUPED, attemptCount 0) never
   * count. A FAILED row that was attempted counts — the attempt consumed
   * the provider call.
   */
  async getTrackedEventsUsage(window?: UsageWindow): Promise<number> {
    const createdAt = window
      ? { gte: window.from, lt: window.to }
      : { gte: startOfDhakaMonth() };
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const [dispatches, attributionIntake] = await Promise.all([
        drizzle.repository.countTrackedDispatches(
          drizzle.tenantId,
          window?.from ?? startOfDhakaMonth(),
          window?.to ?? null,
        ),
        this.getAttributionIntakeUsage(window),
      ]);
      return dispatches + attributionIntake;
    }
    const [dispatches, attributionIntake] = await Promise.all([
      this.prisma.trackingDispatch.count({
        where: { attemptCount: { gte: 1 }, createdAt },
      }),
      this.getAttributionIntakeUsage(window),
    ]);
    return dispatches + attributionIntake;
  }

  /**
   * Attribution-intake units (external-site tracking model §3, Option C):
   * one per external order carrying checkout attribution, ledgered as an
   * AttributionIntake snapshot (UNIQUE per order — replays never recount).
   * Counted inside tracked_events with its own breakdown label; Purchase
   * dispatches stay per-platform and never re-charge the intake.
   */
  async getAttributionIntakeUsage(window?: UsageWindow): Promise<number> {
    const createdAt = window
      ? { gte: window.from, lt: window.to }
      : { gte: startOfDhakaMonth() };
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.countAttributionIntake(
        drizzle.tenantId,
        window?.from ?? startOfDhakaMonth(),
        window?.to ?? null,
      );
    }
    return this.prisma.trackingSnapshot.count({
      where: { eventType: 'AttributionIntake', createdAt },
    });
  }

  /**
   * Courier account counts in both shapes: `total` across all couriers
   * (usage measurement) and `maxPerCourier` (the capped quantity).
   */
  async getCourierAccountCounts(): Promise<{
    total: number;
    maxPerCourier: number;
  }> {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const groups = await drizzle.repository.courierGroupCounts(
        drizzle.tenantId,
      );
      return {
        total: groups.reduce((sum, g) => sum + g.count, 0),
        maxPerCourier: groups.reduce((max, g) => Math.max(max, g.count), 0),
      };
    }
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = async () => {
      const groups = await this.prisma.courierCredentialSet.groupBy({
        by: ['courier'],
        _count: { _all: true },
      });
      return {
        total: groups.reduce((sum, g) => sum + g._count._all, 0),
        maxPerCourier: groups.reduce(
          (max, g) => Math.max(max, g._count._all),
          0,
        ),
      };
    };
    return (
      (await shadowReadOrNull(
        this.shadow,
        'entitlements.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const groups = await repo.courierGroupCounts(tenantId);
              return {
                total: groups.reduce((sum, g) => sum + g.count, 0),
                maxPerCourier: groups.reduce(
                  (max, g) => Math.max(max, g.count),
                  0,
                ),
              };
            }
          : null,
      )) ?? prismaRead()
    );
  }

  async assertWithinLimit(key: LimitKey, amount = 1): Promise<void> {
    const limit = this.getLimit(key);
    if (limit === null) return;

    // The courier cap is PER COURIER: enforce the largest per-courier
    // count, not the total usage figure. Grandfathering: only CREATING
    // a new account past the cap blocks — existing accounts above a
    // lowered cap keep working and are never disabled by the limit.
    const used =
      key === 'courier_accounts_per_courier'
        ? (await this.getCourierAccountCounts()).maxPerCourier
        : await this.getUsage(key);
    const wouldExceed = amount <= 0 ? used >= limit : used + amount > limit;
    if (!wouldExceed) return;

    const label = LIMIT_LABELS[key] ?? key;
    throw new ForbiddenException(
      `Plan limit reached for ${label} (${used}/${limit}). Upgrade your plan to continue.`,
    );
  }

  async getUsageSnapshot(window?: UsageWindow): Promise<UsageSnapshot> {
    const [
      rows,
      ordersBreakdown,
      syncOperations,
      swu,
      trackedEvents,
      storage,
      attributionIntake,
    ] = await Promise.all([
      Promise.all(
        LIMIT_KEYS.map(async (key): Promise<LimitUsageRow> => {
          const limit = this.getLimit(key);
          const used = await this.getUsage(key, window);
          // Courier: `used` is the total across couriers (usage), but
          // the limit is per courier — percent/warning must compare
          // the largest per-courier count against it, or 2+2 accounts
          // under a cap of 3 would read as over-limit.
          const percentBase =
            key === 'courier_accounts_per_courier' && limit !== null
              ? (await this.getCourierAccountCounts()).maxPerCourier
              : used;
          const percent =
            limit === null
              ? null
              : limit === 0
                ? percentBase > 0
                  ? 100
                  : 0
                : Math.min(100, Math.round((percentBase / limit) * 100));
          return {
            key,
            label: LIMIT_LABELS[key],
            limit,
            used,
            percent,
            warning: percent !== null && percent >= 80,
          };
        }),
      ),
      this.getOrdersBreakdown(window),
      this.getSyncOperationsUsage(window),
      this.meter.getSwuUsage(window),
      this.getTrackedEventsUsage(window),
      this.storageGauge.getStorageGbMonths(window),
      this.getAttributionIntakeUsage(window),
    ]);

    return {
      planName: this.entitlements.getPlanName(),
      accessState: this.entitlements.getAccessState(),
      limits: rows,
      ordersBreakdown,
      meters: [
        {
          key: 'sync_operations',
          label: 'Sync operations',
          used: syncOperations,
          note: 'Defined and counted — not yet priced. No rate or allowance applies.',
        },
        {
          key: 'swu',
          label: 'Storefront workload (SWU)',
          used: swu.swu,
          // The snapshot reads persisted counters only; the in-memory
          // buckets flush every 60s, so the figure can lag by up to a
          // minute. The billing path flushes before reading.
          note: `Defined and counted — not yet priced. No rate or allowance applies. Weights ${swu.weightsVersion}; counts may lag up to 60s.`,
        },
        {
          key: 'tracked_events',
          label: 'Tracked events',
          used: trackedEvents,
          note: 'Defined and counted — not yet priced. No rate or allowance applies. One row = one event × one destination; attempts only (attemptCount ≥ 1). Includes attribution intake (one unit per external order carrying checkout attribution).',
          breakdown: { attribution_intake: attributionIntake },
        },
        {
          key: 'storage_gb_months',
          label: 'Storage (GB-months)',
          used: storage.gbMonths,
          note: storage.fallbackUsed
            ? 'Defined and counted — not yet priced. No rate or allowance applies. No daily gauge yet — live point-in-time count (fallback), not a measured period average.'
            : `Defined and counted — not yet priced. No rate or allowance applies. Average of ${storage.gaugeDays} daily gauge(s) over ${storage.windowDays} day(s) in period.`,
        },
      ],
    };
  }
}
