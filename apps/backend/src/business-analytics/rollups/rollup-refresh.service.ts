/**
 * Analytics daily rollup — refresh + backfill service (Chunk 1, Piece E).
 *
 * Owns the AnalyticsDailyRollup rows. Pure derivation lives in
 * rollup-derive.ts; this service only loads candidate orders, derives,
 * and writes whole days. It never edits existing business-analytics,
 * dashboard, or orders service files.
 *
 * Incremental refresh (the core invariant): a day is re-derived WHOLE —
 * DELETE all rows for (tenant, day), then INSERT the freshly derived
 * rows, inside one transaction. That makes refresh idempotent and
 * self-healing: an order whose contribution moved out of the day (status
 * change, revenueDate correction, trashed) disappears with the delete,
 * and a re-run over an unchanged day writes byte-identical rows.
 *
 * Candidate loading for a day is bounded by indexed day predicates only
 * (never a full-history scan):
 *  - revenueDate in the day (recognition contributions),
 *  - createdAt in the day (booked lens),
 *  - updatedAt in the day (timeline/status writes the other predicates
 *    cannot see — timeline JSONB has no usable day predicate),
 *  - refunds / PAID payments / received returns event-dated in the day
 *    (their orderIds, then one full order load).
 * The full order load then re-derives every contribution with the same
 * shape buildReport uses (items, payments, refunds, RECEIVED returns,
 * dispatches), so a day refresh also picks up changes to other orders
 * contributing to the same day.
 *
 * Scheduled job: trailing-7-day refresh every 6h, api-owned (same
 * setInterval + schedulersEnabled() pattern as Tracking
 * RetentionCleanupService; no @nestjs/schedule in this repo). The
 * trailing window catches late/backdated events dated within it; a
 * backdated event older than the window needs an explicit
 * refreshRange / refreshOrder call (admin trigger) — documented in
 * README.md, not silently papered over.
 *
 * Tenant context: every method runs inside runWithTenant / runPerTenant
 * (tenancy/tenant-job.ts), so PrismaService resolves the tenant pool and
 * RLS is the final isolation boundary. refreshAllTenants sweeps ACTIVE
 * tenants from the registry; with an empty registry it warns and
 * no-ops (runPerTenant's own behaviour).
 *
 * COD delivery-charge retained needs the settlement source. The
 * AnalyticsFulfillmentService is @Optional(): when wired (module
 * registration, see README) settled COD orders foot exactly like
 * computePnl; when absent, COD DCR is treated as unsettled
 * (UnavailableSettlementSource) and the shortfall is exactly the
 * settled-COD DCR, visible via codSettledOrders == 0.
 */
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PaymentStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AnalyticsFulfillmentService } from '../analytics-fulfillment.service';
import { TenantRegistryService } from '../../tenancy/tenant-registry.service';
import { runPerTenant } from '../../tenancy/tenant-job';
import {
  getTenantContext,
  runWithTenant,
} from '../../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../../database/flags';
import {
  BusinessAnalyticsDrizzleRepository,
  selectBusinessAnalyticsRollupCoverage,
} from '../business-analytics-drizzle.repository';
import { schedulersEnabled } from '../../common/worker-mode';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../../database/shadow';
import { LEGACY_CHANNEL_TO_V2 } from '../../sales-channel/legacy-channel-map';
import { UnavailableSettlementSource } from '../settlement-source';
import { RECEIVED_RETURN_STATUSES } from '../../common/finance/return-impact';
import {
  dhakaDateString,
} from '../../common/utils/dhaka-time';
import {
  deriveDailyRollups,
  dhakaDayDateFromKey,
  dhakaDayInstants,
  touchedDays,
  type DailyRollupRow,
  type RollupOrderInput,
} from './rollup-derive';

/** 6h cadence (matches the tracking retention schedulers). */
export const ROLLUP_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Trailing window the scheduled job refreshes (late/backdated events). */
export const ROLLUP_REFRESH_TRAILING_DAYS = 7;
/** Backfill progress is logged every N days. */
const BACKFILL_LOG_EVERY_DAYS = 30;

const ORDER_SELECT = {
  id: true,
  total: true,
  subtotal: true,
  shippingCharge: true,
  discount: true,
  discountType: true,
  channel: true,
  salesChannel: true,
  status: { select: { name: true } },
  timeline: true,
  createdAt: true,
  updatedAt: true,
  paymentOptionType: true,
  customerId: true,
  customerPhone: true,
  guestPhone: true,
  shippingCost: true,
  shippingCostSource: true,
  items: {
    select: {
      productId: true,
      variantId: true,
      price: true,
      quantity: true,
      costSnapshot: true,
      costType: true,
      isManual: true,
      manualName: true,
      addonAmount: true,
      addonCostAmount: true,
    },
  },
  payments: {
    select: {
      amount: true,
      status: true,
      gatewayCode: true,
      feeAmount: true,
      createdAt: true,
    },
  },
  refunds: {
    select: { amount: true, status: true, processedAt: true, createdAt: true },
  },
  returns: {
    where: { status: { in: [...RECEIVED_RETURN_STATUSES] as any } },
    select: {
      id: true,
      status: true,
      receivedAt: true,
      stockReconciledAt: true,
      items: true,
    },
  },
  dispatches: {
    select: { deliveredAt: true },
    orderBy: { deliveredAt: 'desc' },
  },
} as const;

export interface RollupRefreshSummary {
  tenantId: string;
  days: number;
  rowsWritten: number;
  dayKeys: string[];
}

export interface RollupBackfillResult extends RollupRefreshSummary {
  fromDay: string;
  toDay: string;
}

/**
 * Operator coverage report over an inclusive Dhaka-day range.
 *
 * `missingDays` are days with no rollup rows. That includes days that
 * were backfilled but had no activity at all (an empty day derives zero
 * rows), so a missing day is "no rows", NEVER a proven zero — readers
 * must keep treating it as not-covered (see rollup-read.service.ts).
 * The proof that a range was processed is the backfill result's
 * days-processed count over the same range, read together with
 * earliest/latestRollupDay here.
 */
export interface RollupCoverageReport {
  tenantId: string;
  fromDay: string;
  toDay: string;
  /** Inclusive Dhaka days in [fromDay, toDay]. */
  totalDays: number;
  /** Days in range with at least one rollup row. */
  daysWithRows: number;
  /** Days in range with no rollup rows (see docblock — never zero). */
  missingDays: string[];
  /** True only when every day in range has rows. */
  fullyCovered: boolean;
  /** Earliest rollup day for the tenant overall, null when table empty. */
  earliestRollupDay: string | null;
  /** Latest rollup day for the tenant overall, null when table empty. */
  latestRollupDay: string | null;
  /** Total rollup rows for the tenant overall. */
  totalRows: number;
}

/** Resolve an order row to its rollup channel string (never null). */
export function resolveRollupChannel(order: {
  channel?: string | null;
  salesChannel?: string | null;
}): string {
  if (order.channel) return order.channel;
  if (order.salesChannel) {
    return LEGACY_CHANNEL_TO_V2[order.salesChannel] ?? order.salesChannel;
  }
  return 'UNKNOWN';
}

const MONEY_COLUMNS = [
  'grossSales',
  'discounts',
  'cogs',
  'fulfillmentCost',
  'paymentFees',
  'deliveryChargeRetained',
  'partialGrossSales',
  'partialNetSales',
  'partialReturnedAmount',
  'costNotSetAmount',
  'excludedCodShippingCharge',
  'returnsAmount',
  'returnedCogs',
  'damagedCogs',
  'refundsReversal',
  'informationalRefunds',
  'cashCollected',
  'bookedAmount',
  'netSales',
  'cogsNet',
] as const;

@Injectable()
export class AnalyticsDailyRollupRefreshService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(
    AnalyticsDailyRollupRefreshService.name,
  );
  private timer: NodeJS.Timeout | null = null;
  private readonly enabled =
    (process.env.ANALYTICS_ROLLUP_REFRESH_ENABLED ?? 'true') !== 'false';

  private readonly drizzleWrites?: BusinessAnalyticsDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    private readonly fulfillment?: AnalyticsFulfillmentService,
    @Optional()
    private readonly registry?: TenantRegistryService,
    // Optional (appended last) so existing tests/boot without the
    // database modules keep working on Prisma (fail-to-Prisma);
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    // Packet62-G shadow (OFF): rollup-coverage report
    // dual-read compare only; BusinessAnalyticsModule
    // already imports ShadowModule.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleWrites = database
      ? new BusinessAnalyticsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path write selection (packet20j): ONLY the whole-day
   * rollup replace (derived cache, idempotent) moves under
   * 'business-analytics.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_BUSINESS_ANALYTICS_WRITES (+ cohort), gated
   * by DRIZZLE_DATABASE_ENABLED. Candidate/settlement reads
   * feeding derivation stay Prisma. Default off = Prisma;
   * rollback is flipping the flag off. Registry entry + env
   * companions land at packet20 integration (not touched here;
   * the ClosureKey cast goes away then) — until registered,
   * production warns + fails to Prisma. Enabled but unwired
   * throws rather than silently serving Prisma.
   */
  private drizzleWrite(): BusinessAnalyticsDrizzleRepository | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'business-analytics.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleWrites) {
      throw new Error(
        'Closure "business-analytics.writes" is enabled but ' +
          'DatabaseService is not wired into BusinessAnalyticsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return this.drizzleWrites;
  }

  /** Packet41-B dual-path read selection (flag OFF default). */
  private drizzleCoverage() {
    return selectBusinessAnalyticsRollupCoverage(
      this.flags,
      this.drizzleWrites,
    );
  }

  // -- derivation input mapping (mirrors buildReport's mapping) --------

  private toRollupInput(
    o: Record<string, any>,
    settlement: { getCodCollection: (order: { id: string }) => unknown },
  ): RollupOrderInput {
    const deliveredAts = (o.dispatches ?? [])
      .map((d: any) => d.deliveredAt)
      .filter(Boolean)
      .map((d: any) => new Date(d));
    return {
      id: o.id,
      total: Number(o.total),
      subtotal: Number(o.subtotal),
      shippingCharge: Number(o.shippingCharge),
      discount: Number(o.discount),
      discountType: o.discountType === 'percentage' ? 'percentage' : 'flat',
      status: o.status?.name ?? '',
      channel: resolveRollupChannel(o),
      timeline: Array.isArray(o.timeline) ? (o.timeline as any) : [],
      dispatchDeliveredAt:
        deliveredAts.length > 0
          ? new Date(Math.max(...deliveredAts.map((d: Date) => d.getTime())))
          : null,
      createdAt: o.createdAt ? new Date(o.createdAt) : undefined,
      paymentOptionType: o.paymentOptionType,
      customerId: o.customerId,
      customerPhone: o.customerPhone,
      guestPhone: o.guestPhone,
      shippingCost: o.shippingCost === null ? null : Number(o.shippingCost),
      shippingCostSource: o.shippingCostSource,
      items: (o.items ?? []).map((i: any) => ({
        productId: i.productId ?? null,
        variantId: i.variantId ?? null,
        price: Number(i.price),
        quantity: i.quantity,
        costSnapshot: i.costSnapshot === null ? null : Number(i.costSnapshot),
        costType:
          i.costType === 'actual' ||
          i.costType === 'estimated' ||
          i.costType === 'not_set'
            ? i.costType
            : null,
        isManual: !!i.isManual,
        manualName: i.manualName ?? null,
        addonAmount: i.addonAmount == null ? 0 : Number(i.addonAmount),
        addonCostAmount:
          i.addonCostAmount == null ? 0 : Number(i.addonCostAmount),
      })),
      receivedReturns: (o.returns ?? []).map((r: any) => ({
        id: r.id,
        status: r.status,
        receivedAt: r.receivedAt
          ? new Date(r.receivedAt)
          : r.stockReconciledAt
            ? new Date(r.stockReconciledAt)
            : null,
        items: r.items,
      })),
      payments: (o.payments ?? []).map((p: any) => ({
        amount: Number(p.amount),
        status: p.status,
        gatewayCode: p.gatewayCode,
        feeAmount: p.feeAmount === null ? null : Number(p.feeAmount),
        createdAt: new Date(p.createdAt),
      })),
      refunds: (o.refunds ?? []).map((r: any) => ({
        amount: Number(r.amount),
        status: r.status,
        processedAt: r.processedAt ? new Date(r.processedAt) : null,
        createdAt: new Date(r.createdAt),
      })),
      codCollection: (settlement.getCodCollection({ id: o.id }) as any) ?? null,
    };
  }

  // -- candidate loading (bounded day predicates only) -----------------

  private async loadDayCandidates(dayKey: string): Promise<any[]> {
    const { start, end } = dhakaDayInstants(dayKey);
    const baseWhere = { trashedAt: null, kind: 'SALE' } as const;

    const [byRevenue, byCreated, byUpdated, refundOrderIds, paymentOrderIds, returnOrderIds] =
      await Promise.all([
        this.prisma.order.findMany({
          where: { ...baseWhere, revenueDate: { gte: start, lte: end } },
          select: { id: true },
        }),
        this.prisma.order.findMany({
          where: { ...baseWhere, createdAt: { gte: start, lte: end } },
          select: { id: true },
        }),
        this.prisma.order.findMany({
          where: { ...baseWhere, updatedAt: { gte: start, lte: end } },
          select: { id: true },
        }),
        this.prisma.refund
          .findMany({
            where: {
              status: 'completed',
              OR: [
                { processedAt: { gte: start, lte: end } },
                { processedAt: null, createdAt: { gte: start, lte: end } },
              ],
            },
            select: { orderId: true },
          })
          .catch(() => [] as { orderId: string }[]),
        this.prisma.payment.findMany({
          where: {
            status: PaymentStatus.PAID,
            createdAt: { gte: start, lte: end },
          },
          select: { orderId: true },
        }),
        this.prisma.return
          .findMany({
            where: {
              OR: [
                { receivedAt: { gte: start, lte: end } },
                { receivedAt: null, stockReconciledAt: { gte: start, lte: end } },
              ],
            },
            select: { orderId: true },
          })
          .catch(() => [] as { orderId: string }[]),
      ]);

    const ids = new Set<string>();
    for (const row of [...byRevenue, ...byCreated, ...byUpdated]) ids.add(row.id);
    for (const row of [...refundOrderIds, ...paymentOrderIds, ...returnOrderIds]) {
      ids.add(row.orderId);
    }
    if (ids.size === 0) return [];

    return this.prisma.order.findMany({
      where: { ...baseWhere, id: { in: [...ids] } },
      select: ORDER_SELECT,
    });
  }

  private async loadOrdersByIds(ids: string[]): Promise<any[]> {
    if (ids.length === 0) return [];
    return this.prisma.order.findMany({
      where: { trashedAt: null, kind: 'SALE', id: { in: ids } },
      select: ORDER_SELECT,
    });
  }

  private async settlementFor(orders: any[]) {
    const codIds = orders
      .filter((o) => o.paymentOptionType !== 'FULL_PAYMENT' && o.paymentOptionType !== 'PARTIAL_PAYMENT')
      .map((o) => o.id);
    if (this.fulfillment && codIds.length > 0) {
      return this.fulfillment.buildSettlementSource(codIds);
    }
    return new UnavailableSettlementSource();
  }

  private toDbRow(row: DailyRollupRow): Record<string, unknown> {
    const out: Record<string, unknown> = {
      date: row.date,
      status: row.status,
      channel: row.channel,
    };
    for (const k of Object.keys(row)) {
      if (k === 'date' || k === 'status' || k === 'channel') continue;
      const v = (row as unknown as Record<string, unknown>)[k];
      out[k] = (MONEY_COLUMNS as readonly string[]).includes(k)
        ? new Prisma.Decimal(Number(v).toFixed(2))
        : v;
    }
    return out;
  }

  // -- day refresh (idempotent, whole-day) ------------------------------

  /**
   * Re-derive one Dhaka day for the current tenant. Idempotent: a re-run
   * writes identical rows; contributions that moved out of the day vanish
   * with the whole-day delete.
   */
  async refreshDay(
    tenantId: string,
    dayKey: string,
    slug = '',
  ): Promise<{ dayKey: string; rowsWritten: number }> {
    return runWithTenant({ tenantId, slug }, async () => {
      const candidates = await this.loadDayCandidates(dayKey);
      const settlement = await this.settlementFor(candidates);
      const inputs = candidates.map((o) => this.toRollupInput(o, settlement));
      const rows = deriveDailyRollups(inputs).filter(
        (r) => dhakaDateString(r.date) === dayKey,
      );
      const dayDate = dhakaDayDateFromKey(dayKey);
      const drizzle = this.drizzleWrite();
      if (drizzle) {
        await drizzle.replaceRollupDay(
          tenantId,
          dayKey,
          rows.map((r) => this.toDbRow(r)),
        );
      } else {
        await this.prisma.$transaction(async (tx: any) => {
          await tx.analyticsDailyRollup.deleteMany({
            where: { date: dayDate },
          });
          if (rows.length > 0) {
            await tx.analyticsDailyRollup.createMany({
              data: rows.map((r) => this.toDbRow(r)),
            });
          }
        });
      }
      return { dayKey, rowsWritten: rows.length };
    });
  }

  /** Refresh several Dhaka days (sequential, one transaction per day). */
  async refreshDays(
    tenantId: string,
    dayKeys: string[],
    slug = '',
  ): Promise<RollupRefreshSummary> {
    let rowsWritten = 0;
    const done: string[] = [];
    for (const dayKey of dayKeys) {
      const r = await this.refreshDay(tenantId, dayKey, slug);
      rowsWritten += r.rowsWritten;
      done.push(dayKey);
    }
    return { tenantId, days: done.length, rowsWritten, dayKeys: done };
  }

  /** Refresh an inclusive Dhaka-day range. */
  async refreshRange(
    tenantId: string,
    startDay: string,
    endDay: string,
    slug = '',
  ): Promise<RollupRefreshSummary> {
    return this.refreshDays(tenantId, enumerateDays(startDay, endDay), slug);
  }

  /** Refresh the trailing N Dhaka days ending today (scheduled job). */
  async refreshRecent(
    tenantId: string,
    trailingDays: number = ROLLUP_REFRESH_TRAILING_DAYS,
    slug = '',
  ): Promise<RollupRefreshSummary> {
    const today = dhakaDateString(new Date());
    const start = addDays(today, -(trailingDays - 1));
    return this.refreshRange(tenantId, start, today, slug);
  }

  /**
   * Re-derive every day one order touches (admin/manual trigger after an
   * order write, or the wiring point for a future write-hook invalidation).
   */
  async refreshOrder(
    tenantId: string,
    orderId: string,
    slug = '',
  ): Promise<RollupRefreshSummary> {
    return runWithTenant({ tenantId, slug }, async () => {
      const rows = await this.loadOrdersByIds([orderId]);
      if (rows.length === 0) {
        return { tenantId, days: 0, rowsWritten: 0, dayKeys: [] };
      }
      const settlement = await this.settlementFor(rows);
      const input = this.toRollupInput(rows[0], settlement);
      return this.refreshDays(tenantId, touchedDays(input), slug);
    });
  }

  // -- backfill (batched by day, resumable via fromDay) ----------------

  /**
   * One batched backfill from existing Orders by revenueDate (never a
   * full-history rescan in one transaction: one day per transaction,
   * resumable by passing fromDay). Covers booked/cash-only days too by
   * starting at the earliest of min(revenueDate) / min(createdAt).
   */
  /**
   * Earliest Dhaka day any rollup contribution can land on: the earlier
   * of min(revenueDate) / min(createdAt) over non-trashed SALE orders
   * (booked/cash-only days count too). Null when the tenant has no
   * orders. Caller must already be inside the tenant context.
   */
  private async earliestOrderDay(): Promise<string | null> {
    // Packet41-B 'business-analytics.rollup-coverage' (flag OFF).
    const drizzle = this.drizzleCoverage();
    const agg = drizzle
      ? await drizzle.repository.earliestOrderAggregate(drizzle.tenantId)
      : await this.prisma.order.aggregate({
          where: { trashedAt: null, kind: 'SALE' },
          _min: { revenueDate: true, createdAt: true },
        });
    const candidates = [agg._min.revenueDate, agg._min.createdAt].filter(
      Boolean,
    ) as Date[];
    return candidates.length > 0
      ? dhakaDateString(
          new Date(Math.min(...candidates.map((d) => d.getTime()))),
        )
      : null;
  }

  async backfillTenant(
    tenantId: string,
    opts: { fromDay?: string; toDay?: string; slug?: string } = {},
  ): Promise<RollupBackfillResult> {
    return runWithTenant({ tenantId, slug: opts.slug ?? '' }, async () => {
      const toDay = opts.toDay ?? dhakaDateString(new Date());
      const fromDay = opts.fromDay ?? (await this.earliestOrderDay()) ?? toDay;
      const days = enumerateDays(fromDay, toDay);
      let rowsWritten = 0;
      for (let i = 0; i < days.length; i++) {
        const r = await this.refreshDay(tenantId, days[i], opts.slug ?? '');
        rowsWritten += r.rowsWritten;
        if ((i + 1) % BACKFILL_LOG_EVERY_DAYS === 0 || i === days.length - 1) {
          this.logger.log(
            `Rollup backfill ${tenantId}: ${i + 1}/${days.length} days ` +
              `(through ${days[i]}, ${rowsWritten} rows)`,
          );
        }
      }
      return {
        tenantId,
        days: days.length,
        rowsWritten,
        dayKeys: days,
        fromDay,
        toDay,
      };
    });
  }

  /**
   * Coverage report for the operator trigger: which days in the range
   * have rollup rows, plus the tenant's overall earliest/latest rollup
   * day and row count. Defaults span the full history (earliest order
   * day → today, Dhaka), matching backfillTenant's defaults, so a
   * backfill followed by this report proves the processed range.
   * Missing days are reported, never silently read as zero.
   */
  async coverageReport(
    tenantId: string,
    opts: { fromDay?: string; toDay?: string; slug?: string } = {},
  ): Promise<RollupCoverageReport> {
    return runWithTenant({ tenantId, slug: opts.slug ?? '' }, async () => {
      const toDay = opts.toDay ?? dhakaDateString(new Date());
      const fromDay = opts.fromDay ?? (await this.earliestOrderDay()) ?? toDay;
      const days = enumerateDays(fromDay, toDay);

      // Packet41-B 'business-analytics.rollup-coverage' (flag OFF):
      // one read tx vs Prisma's two parallel queries (snapshot
      // stabilisation, noted in the repository).
      const drizzle = this.drizzleCoverage();
      // Packet62-G shadow (OFF): coverage dates/count
      // dual-read compare only (grouped sorted by date in
      // both snapshot legs; live use is a Set); rollup
      // refresh/backfill writes + earliest-order leg never
      // dual-executed.
      const sortGrouped = <T extends { date: Date | string }>(
        rows: T[],
      ): T[] =>
        [...rows].sort(
          (a, b) =>
            new Date(a.date).getTime() - new Date(b.date).getTime(),
        );
      const prismaLeg = async () =>
        Promise.all([
          this.prisma.analyticsDailyRollup.groupBy({
            by: ['date'],
            where: {
              date: {
                gte: dhakaDayDateFromKey(fromDay),
                lte: dhakaDayDateFromKey(toDay),
              },
            },
          }),
          this.prisma.analyticsDailyRollup.aggregate({
            _min: { date: true },
            _max: { date: true },
            _count: { _all: true },
          }),
        ]).then(([grouped, agg]) => ({
          grouped: sortGrouped(grouped),
          agg,
        }));
      const repo = this.drizzleWrites;
      const { grouped, agg } = drizzle
        ? await drizzle.repository.rollupCoverage(
            drizzle.tenantId,
            fromDay,
            toDay,
          )
        : ((await shadowReadOrNull(
            this.shadow,
            'business-analytics.rollup-coverage',
            tenantId,
            prismaLeg,
            repo
              ? async () => {
                  const r = await repo.rollupCoverage(
                    tenantId,
                    fromDay,
                    toDay,
                  );
                  return { grouped: sortGrouped(r.grouped), agg: r.agg };
                }
              : null,
          )) ?? (await prismaLeg()));

      // date is stored as UTC midnight of the Dhaka day; the ISO date
      // part IS the Dhaka day key by construction (see dhakaDayDate).
      const dayKeyOf = (d: Date | string): string =>
        d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
      const withRows = new Set(grouped.map((g: any) => dayKeyOf(g.date)));
      const missingDays = days.filter((d) => !withRows.has(d));

      return {
        tenantId,
        fromDay,
        toDay,
        totalDays: days.length,
        daysWithRows: days.length - missingDays.length,
        missingDays,
        fullyCovered: missingDays.length === 0,
        earliestRollupDay: agg._min.date ? dayKeyOf(agg._min.date) : null,
        latestRollupDay: agg._max.date ? dayKeyOf(agg._max.date) : null,
        totalRows: agg._count._all,
      };
    });
  }

  /** Scheduled sweep: trailing-window refresh for every ACTIVE tenant. */
  async refreshAllTenants(
    trailingDays: number = ROLLUP_REFRESH_TRAILING_DAYS,
  ): Promise<{ succeeded: number; failed: number }> {
    return runPerTenant(
      this.registry ?? null,
      async (tenant) => {
        await this.refreshRecent(tenant.id, trailingDays, tenant.slug);
      },
      (tenantId, error) => {
        this.logger.error(`Rollup refresh failed for tenant ${tenantId}: ${error}`);
      },
    );
  }

  // -- scheduler lifecycle (retention-cleanup pattern) ------------------

  async start(): Promise<void> {
    if (this.timer || !this.enabled) return;
    this.timer = setInterval(() => {
      void this.refreshAllTenants().catch((err) =>
        this.logger.error(`Rollup refresh iteration failed: ${err}`),
      );
    }, ROLLUP_REFRESH_INTERVAL_MS);
    this.logger.log(
      `Analytics rollup refresh started (every ${ROLLUP_REFRESH_INTERVAL_MS}ms, trailing ${ROLLUP_REFRESH_TRAILING_DAYS}d)`,
    );
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async onModuleInit(): Promise<void> {
    // Worker split (WORKER_MODE): the refresh (boot run + 6h loop) is
    // scheduler work — the api process owns it. In `worker` mode this
    // process only consumes jobs.
    if (!schedulersEnabled()) {
      this.logger.log(
        'Analytics rollup refresh skipped (WORKER_MODE=worker — api owns scheduling)',
      );
      return;
    }
    await this.start();
    if (this.enabled) {
      await this.refreshAllTenants().catch((err) =>
        this.logger.error(`Analytics rollup refresh at boot failed: ${err}`),
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }
}

/** Inclusive 'YYYY-MM-DD' day list (Dhaka calendar days, fixed +6, no DST). */
export function enumerateDays(startDay: string, endDay: string): string[] {
  const days: string[] = [];
  let cur = dhakaDayDateFromKey(startDay);
  const end = dhakaDayDateFromKey(endDay);
  while (cur.getTime() <= end.getTime()) {
    days.push(dhakaDateString(new Date(cur.getTime() + 6 * 60 * 60 * 1000)));
    cur = new Date(cur.getTime() + 24 * 60 * 60 * 1000);
  }
  return days;
}

export function addDays(dayKey: string, n: number): string {
  const d = dhakaDayDateFromKey(dayKey);
  const shifted = new Date(d.getTime() + n * 24 * 60 * 60 * 1000 + 6 * 60 * 60 * 1000);
  return dhakaDateString(shifted);
}
