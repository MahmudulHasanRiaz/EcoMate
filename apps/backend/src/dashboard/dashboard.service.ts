/**
 * COUNTING PRINCIPLES (dashboard-counts audit 2026-11-13 §6 — locked by
 * dashboard.service.spec.ts "P2 invariants" + counter-reconciliation.spec.ts).
 * Every dashboard number is defined once, here, and every tile that shows
 * it renders the same definition. Do not break these without updating the
 * audit and the tests in the same change.
 * 1. One count, one definition, one place — named for what it counts
 *    (creation / transition / current-state). Never compute the "same"
 *    number twice in different code.
 * 2. Never sum two groups that can contain the same order without
 *    DISTINCT/union — COUNT(DISTINCT order_id) after normalizing status
 *    spellings in SQL; never a JS-side `+` of two counts, never Math.max
 *    as a dedupe.
 * 3. Normalize status spellings in the query, not in the UI (courier
 *    literals DELIVERED/PICKED_UP become canonical names in SQL, before
 *    any grouping). The UI never maps status strings.
 * 4. Kind/channel filters are explicit and tested — every order count
 *    states its kind filter (SALE unless the tile's purpose says
 *    otherwise); the test asserts it with a non-SALE order present.
 * 5. A tile's label must be true of its query — creations say Created,
 *    current state says Now/Current; basis + period render on the tile,
 *    not only in a tooltip. A label change requires a query review.
 * 6. Sequence numbers are document numbers, not business counts — never
 *    present a counter value as "orders today". Counters are per document
 *    family; numbers are minted after validation (or behind idempotency)
 *    so failures don't burn them.
 * 7. Dates are Dhaka, computed server-side, tested at the boundary — day
 *    ranges come from dhakaDayRange/dhakaDateParts (fixed UTC+6); no
 *    client-computed, UTC, or server-local day boundary may feed a count.
 *    Every date-dependent count has a boundary test (17:59Z vs 18:00Z).
 * 8. Period counts and current-state counts are never compared without
 *    saying so — Activity (events in period) and Pipeline/list (current
 *    state) answer different questions; any UI placing them side by side
 *    must label which is which. A "gap" between them is expected until
 *    proven otherwise by reconciliation.
 */
import {
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  Optional,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  DashboardDrizzleRepository,
  selectDashboardReads,
} from './dashboard-drizzle.repository';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { analyticsCacheTtlMs } from '../business-analytics/analytics-envelope.util';
import { revenueWhere } from '../business-analytics/analytics-filter.service';
import {
  SALE_ORDER_SQL_FILTER,
  saleOrderOnlyWhere,
} from '../orders/order-scope';
import {
  dhakaDayRange,
  endOfDhakaDay,
  startOfDhakaDay,
} from '../common/utils/dhaka-time';
import {
  fetchResponseTimeStats,
  type ResponseTimeStats,
} from '../inbox/response-time-stats';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

export type { ResponseTimeStats } from '../inbox/response-time-stats';

/**
 * One order-status tile: how many orders sit in (Pipeline) or entered
 * (Activity) this status for the selected period.
 *
 * Both operational KPI views return one entry per CONFIGURED `OrderStatus`,
 * ordered by `sortOrder` — including statuses with no orders, so the client
 * can hide zero cards without needing the status catalogue of its own.
 */
export interface StatusCount {
  name: string;
  count: number;
  color: string;
  sortOrder: number;
}

/**
 * ROUND 1 — Piece C (2026-12-08): dashboard cache + revenue fix + rewrites.
 * - Heavy endpoints are cached under `analytics:dashboard:*` with the same
 *   60s-live / 15min-closed TTL pattern business-analytics uses, so the
 *   existing `invalidateAnalytics()` hooks (orders / payments / dispatch /
 *   refunds / marketing — all `invalidateByPrefix('analytics:')`) already
 *   cover dashboard keys. No new invalidation path was needed.
 * - `revenueWhere` is the one shared revenue predicate for the four revenue
 *   methods. It is the canonical export from business-analytics/
 *   (analytics-filter.service.ts) — the former local copy was merged into
 *   it on the Round 1 cleanup, so the predicate lives in exactly one place.
 * - The getOperationalKpis timeline-JSONB rewrite is BLOCKED, not skipped:
 *   no OrderStatusTransition writer exists anywhere in the backend (verified
 *   2026-12-08 — only a read in commissions + a deleteMany in the
 *   provisioning rollback), so switching the lifecycle query would silently
 *   zero the KPIs. Cache + parallelisation + revenueWhere shipped instead.
 */
/**
 * Pre-confirmation statuses awaiting action — including the call-center pair
 * (Recall = called once, No Response = retry also unanswered); both exit via
 * Confirmed or Cancelled like the rest.
 */
const PENDING_ORDER_STATUS_NAMES = [
  'Pending',
  'Payment Pending',
  'Recall',
  'No Response',
] as const;

/** Orders awaiting dispatch are the ones sitting in Confirmed. */
const PENDING_DISPATCH_STATUS_NAMES = ['Confirmed'] as const;

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);

  private readonly drizzleReads?: DashboardDrizzleRepository;
  constructor(
    private readonly prisma: PrismaService,
    // @Optional so unit tests that build the service with only Prisma keep
    // working; production always wires it (CacheModule is @Global).
    // Undefined cache = no caching, never a failure.
    @Optional() private readonly cache?: CacheService,
    // Drizzle read path (packet12-A, 'dashboard.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new DashboardDrizzleRepository(database)
      : undefined;
  }
  private drizzleRead() {
    return selectDashboardReads(this.flags, this.drizzleReads);
  }

  /**
   * Dashboard cache key. Deliberately under the `analytics:` prefix so the
   * existing `invalidateAnalytics()` hooks cover dashboard entries without
   * touching orders/payments/dispatch/refunds. CacheService adds the
   * tenant scope (t:<tenantId>:), so one tenant can never read another's.
   */
  private dashboardCacheKey(
    endpoint: string,
    params: Record<string, unknown>,
  ): string {
    const entries = Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `analytics:dashboard:${endpoint}:${JSON.stringify(entries)}`;
  }

  /**
   * Read-through cache with the business-analytics TTL pattern
   * (60s live / 15min closed via `analyticsCacheTtlMs`, keyed on the range
   * end). A cache failure never breaks the request: a failed read computes
   * fresh, a failed write still serves the computed response.
   */
  private async cached<T>(
    key: string,
    rangeEnd: Date | null,
    compute: () => Promise<T>,
  ): Promise<T> {
    if (this.cache) {
      try {
        const hit = await this.cache.get<T>(key);
        if (hit !== undefined) return hit;
      } catch {
        /* fall through to compute */
      }
    }
    const value = await compute();
    if (this.cache) {
      try {
        await this.cache.set(
          key,
          value,
          analyticsCacheTtlMs({ end: rangeEnd ?? new Date() }),
        );
      } catch {
        /* computed response is served regardless */
      }
    }
    return value;
  }

  /**
   * Resolve configured status names to ids ONCE per call so the
   * (tenantId, statusId, createdAt) index serves the query instead of a
   * per-row join on OrderStatus.name.
   */
  private async resolveStatusIds(names: readonly string[]): Promise<string[]> {
    const d = this.drizzleRead();
    const rows = d
      ? await d.repository.statusIdsByNames(d.tenantId, names)
      : await this.prisma.orderStatus.findMany({
          where: { name: { in: [...names] } },
          select: { id: true },
        });
    return rows.map((r) => r.id);
  }

  private dateFilter(
    startDate?: string,
    endDate?: string,
  ): { createdAt?: { gte?: Date; lte?: Date } } {
    if (!startDate && !endDate) return {};
    const filter: { gte?: Date; lte?: Date } = {};
    if (startDate) filter.gte = dhakaDayRange(startDate).start ?? undefined;
    if (endDate) filter.lte = dhakaDayRange(endDate).end ?? undefined;
    return { createdAt: filter };
  }

  private getDateRange(startDate?: string, endDate?: string) {
    const start = startDate ? dhakaDayRange(startDate).start : null;
    const end = endDate ? dhakaDayRange(endDate).end : null;
    return { start, end };
  }

  async getStats(startDate?: string, endDate?: string) {
    const key = this.dashboardCacheKey('stats', { startDate, endDate });
    return this.cached(key, this.getDateRange(startDate, endDate).end, () =>
      this.computeStats(startDate, endDate),
    );
  }

  private async computeStats(startDate?: string, endDate?: string) {
    try {
      const dateFilter = this.dateFilter(startDate, endDate);
      const d = this.drizzleRead();
      const [
        totalOrders,
        revenueAgg,
        totalCustomers,
        totalProducts,
        recentOrders,
      ]: any[] = d
        ? await d.repository
            .stats(
              d.tenantId,
              dateFilter.createdAt?.gte ?? null,
              dateFilter.createdAt?.lte ?? null,
            )
            .then((r) => [
              r.totalOrders,
              r.revenueAgg,
              r.totalCustomers,
              r.totalProducts,
              r.recentOrders,
            ])
        : await Promise.all([
            this.prisma.order.count({
              where: {
                ...dateFilter,
                trashedAt: null,
                ...saleOrderOnlyWhere(),
              },
            }),
            this.prisma.payment.aggregate({
              _sum: { amount: true },
              // PAID only: this previously summed every payment status, so
              // uncollected/pending money was reported as revenue. revenueWhere
              // additionally excludes trashed / non-SALE orders (Round 1 Piece C).
              where: revenueWhere({
                start: dateFilter.createdAt?.gte,
                end: dateFilter.createdAt?.lte,
              }),
            }),
            this.prisma.customerProfile.count(),
            this.prisma.product.count({ where: { isActive: true } }),
            this.prisma.order.findMany({
              where: {
                ...dateFilter,
                trashedAt: null,
                ...saleOrderOnlyWhere(),
              },
              take: 20,
              orderBy: { createdAt: 'desc' },
              include: { status: true, _count: { select: { items: true } } },
            }),
          ]);

      return {
        totalRevenue: Number(revenueAgg._sum.amount || 0),
        totalOrders,
        totalCustomers,
        totalProducts,
        recentOrders: recentOrders.map((o) => ({
          id: o.id,
          displayId: o.displayId,
          total: Number(o.total),
          status: o.status.name,
          itemCount: o._count.items,
          createdAt: o.createdAt,
        })),
      };
    } catch (error) {
      this.logger.error(
        `getStats failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException('Failed to fetch dashboard stats');
    }
  }

  async getAnalytics(startDate?: string, endDate?: string) {
    const key = this.dashboardCacheKey('analytics', { startDate, endDate });
    return this.cached(key, this.getDateRange(startDate, endDate).end, () =>
      this.computeAnalytics(startDate, endDate),
    );
  }

  private async computeAnalytics(startDate?: string, endDate?: string) {
    try {
      const effectiveDateFilter =
        startDate || endDate
          ? this.dateFilter(startDate, endDate)
          : {
              createdAt: {
                gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
              },
            };

      const d = this.drizzleRead();
      const [ordersLast30Days, revenueLast30Days, pageViewCount]: any[] = d
        ? await d.repository
            .analytics(
              d.tenantId,
              effectiveDateFilter.createdAt?.gte ?? null,
              effectiveDateFilter.createdAt?.lte ?? null,
            )
            .then((r) => [r.ordersLast30Days, r.revenueAgg, r.pageViewCount])
        : await Promise.all([
            this.prisma.order.count({
              where: { ...effectiveDateFilter, trashedAt: null, kind: 'SALE' },
            }),
            this.prisma.payment.aggregate({
              _sum: { amount: true },
              // Was unfiltered on the order side: PAID payments of trashed /
              // non-SALE orders counted as revenue. Now the shared revenueWhere.
              where: revenueWhere({
                start: effectiveDateFilter.createdAt?.gte,
                end: effectiveDateFilter.createdAt?.lte,
              }),
            }),
            this.prisma.pageView.count({
              where: {
                timestamp: effectiveDateFilter.createdAt
                  ? {
                      gte: effectiveDateFilter.createdAt.gte,
                      lte: effectiveDateFilter.createdAt.lte,
                    }
                  : { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
              },
            }),
          ]);

      return {
        ordersLast30Days,
        revenueLast30Days: Number(revenueLast30Days._sum.amount || 0),
        totalClicks: pageViewCount,
        uniqueVisitors: 0,
        bounceRate: '0%',
      };
    } catch (error) {
      this.logger.error(
        `getAnalytics failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException('Failed to fetch analytics');
    }
  }

  async getPendingOrders(startDate?: string, endDate?: string) {
    try {
      // Pre-confirmation statuses awaiting action — including the call-center
      // pair (Recall = called once, No Response = retry also unanswered);
      // both exit via Confirmed or Cancelled like the rest. Names resolve
      // to statusIds ONCE so the (tenantId, statusId, createdAt) index
      // serves the query instead of a per-row join on OrderStatus.name
      // (Round 1 Piece C). No configured matching status = no pending orders.
      const statusIds = await this.resolveStatusIds(PENDING_ORDER_STATUS_NAMES);
      if (statusIds.length === 0) return [];
      const d = this.drizzleRead();
      const df = this.dateFilter(startDate, endDate);
      const orders: any[] = d
        ? await d.repository.pendingOrders(
            d.tenantId,
            statusIds,
            df.createdAt?.gte ?? null,
            df.createdAt?.lte ?? null,
          )
        : await this.prisma.order.findMany({
            where: {
              ...df,
              trashedAt: null,
              statusId: { in: statusIds },
            },
            orderBy: { createdAt: 'desc' },
            take: 20,
            include: {
              status: true,
              _count: { select: { items: true } },
            },
          });
      return orders.map((o) => ({
        id: o.id,
        displayId: o.displayId,
        total: Number(o.total),
        status: o.status.name,
        // Use order-time snapshot for historical customer data
        customerName:
          [o.customerFirstName, o.customerLastName].filter(Boolean).join(' ') ||
          o.guestName ||
          'Unknown',
        customerPhone: o.customerPhone || o.guestPhone || '',
        itemCount: o._count.items,
        createdAt: o.createdAt,
      }));
    } catch (error) {
      this.logger.error(
        `getPendingOrders failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException('Failed to fetch pending orders');
    }
  }

  async getLowStockProducts() {
    const key = this.dashboardCacheKey('low-stock', {});
    return this.cached(key, null, () => this.computeLowStockProducts());
  }

  private async computeLowStockProducts() {
    try {
      type LowStockRow = {
        id: string;
        name: string;
        slug: string;
        sku: string | null;
        stock: number;
        lowStockQty: number | null;
        images: string | null;
      };

      const d = this.drizzleRead();
      if (d) {
        const { countResult, rows } = await d.repository.lowStock(d.tenantId);
        return {
          count: countResult[0]?.count ?? 0,
          products: rows.map((r) => ({
            id: r.id,
            name: r.name,
            slug: r.slug,
            sku: r.sku,
            stock: r.stock,
            lowStockQty: r.lowStockQty,
            images: r.images ? JSON.parse(r.images) : [],
          })),
        };
      }
      const countResult = await this.prisma.$queryRawUnsafe<
        { count: number }[]
      >(
        `SELECT COUNT(*)::int AS count FROM "Product" WHERE "manageStock" = true AND "stock" <= COALESCE("lowStockQty", 0)`,
      );
      const rows = await this.prisma.$queryRawUnsafe<LowStockRow[]>(
        `SELECT id, name, slug, sku, stock, "lowStockQty", images::text AS images
         FROM "Product"
         WHERE "manageStock" = true AND "stock" <= COALESCE("lowStockQty", 0)
         ORDER BY "stock" ASC
         LIMIT 20`,
      );

      return {
        count: countResult[0]?.count ?? 0,
        products: rows.map((r) => ({
          id: r.id,
          name: r.name,
          slug: r.slug,
          sku: r.sku,
          stock: r.stock,
          lowStockQty: r.lowStockQty,
          images: r.images ? JSON.parse(r.images) : [],
        })),
      };
    } catch (error) {
      this.logger.error(
        `getLowStockProducts failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException(
        'Failed to fetch low stock products',
      );
    }
  }

  async getTopProducts(startDate?: string, endDate?: string, limit = 10) {
    const key = this.dashboardCacheKey('top-products', {
      startDate,
      endDate,
      limit,
    });
    return this.cached(key, this.getDateRange(startDate, endDate).end, () =>
      this.computeTopProducts(startDate, endDate, limit),
    );
  }

  private async computeTopProducts(
    startDate?: string,
    endDate?: string,
    limit = 10,
  ) {
    try {
      const safeLimit = Math.max(1, Math.min(100, limit));
      const { start, end } = this.getDateRange(startDate, endDate);

      type TopProductRow = {
        id: string;
        name: string;
        image: string;
        quantity: number;
      };

      // Aggregate OrderItem by productId FIRST, then join Product once for
      // name / first image (Round 1 Piece C). The old GROUP BY productId,
      // name, images split ONE product across distinct `images` values, so
      // the same product could appear twice with split quantities; the
      // subquery counts each product exactly once. Ordering is unchanged:
      // quantity DESC, no tiebreaker (ties were nondeterministic before too).
      const d = this.drizzleRead();
      const rows = d
        ? await d.repository.topProducts(d.tenantId, start, end, safeLimit)
        : await this.prisma.$queryRawUnsafe<TopProductRow[]>(
            `SELECT agg."productId" AS id,
                p.name,
                COALESCE(NULLIF(p.images::json->>0, ''), '') AS image,
                agg.quantity
         FROM (
           SELECT oi."productId", SUM(oi.quantity)::int AS quantity
           FROM "OrderItem" oi
           INNER JOIN "Order" o ON o.id = oi."orderId" AND o."trashedAt" IS NULL
           WHERE oi."productId" IS NOT NULL
             AND ($1::timestamp IS NULL OR (o."createdAt" AT TIME ZONE 'UTC') >= ($1::timestamp AT TIME ZONE 'UTC'))
             AND ($2::timestamp IS NULL OR (o."createdAt" AT TIME ZONE 'UTC') <= ($2::timestamp AT TIME ZONE 'UTC'))
           GROUP BY oi."productId"
           ORDER BY quantity DESC
           LIMIT $3::int
         ) agg
         INNER JOIN "Product" p ON p.id = agg."productId"
         ORDER BY agg.quantity DESC`,
            start,
            end,
            safeLimit,
          );

      return rows.map((r) => ({ ...r, image: r.image || '' }));
    } catch (error) {
      this.logger.error(
        `getTopProducts failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException('Failed to fetch top products');
    }
  }

  async getOrderStatusDistribution(startDate?: string, endDate?: string) {
    const key = this.dashboardCacheKey('order-status-distribution', {
      startDate,
      endDate,
    });
    return this.cached(key, this.getDateRange(startDate, endDate).end, () =>
      this.computeOrderStatusDistribution(startDate, endDate),
    );
  }

  private async computeOrderStatusDistribution(
    startDate?: string,
    endDate?: string,
  ) {
    try {
      const d = this.drizzleRead();
      const df = this.dateFilter(startDate, endDate);
      const dist = d
        ? await d.repository.statusDistribution(
            d.tenantId,
            df.createdAt?.gte ?? null,
            df.createdAt?.lte ?? null,
          )
        : null;
      const orders: any[] =
        dist?.orders ??
        ((await (this.prisma.order.groupBy as any)({
          by: ['statusId'],
          _count: true,
          _sum: { total: true },
          where: { ...df, trashedAt: null, kind: 'SALE' },
        })) as any[]);
      const statuses: any[] =
        dist?.statuses ?? (await this.prisma.orderStatus.findMany());
      const statusMap = new Map(statuses.map((s) => [s.id, s.name]));
      return orders.map((o) => ({
        status: statusMap.get(o.statusId) || 'Unknown',
        count: o._count,
        totalAmount: Number(o._sum.total || 0),
      }));
    } catch (error) {
      this.logger.error(
        `getOrderStatusDistribution failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException(
        'Failed to fetch order status distribution',
      );
    }
  }

  async getRevenueByPaymentMethod(startDate?: string, endDate?: string) {
    const key = this.dashboardCacheKey('revenue-by-payment', {
      startDate,
      endDate,
    });
    return this.cached(key, this.getDateRange(startDate, endDate).end, () =>
      this.computeRevenueByPaymentMethod(startDate, endDate),
    );
  }

  private async computeRevenueByPaymentMethod(
    startDate?: string,
    endDate?: string,
  ) {
    try {
      const { start, end } = this.getDateRange(startDate, endDate);

      type RevenueRow = { method: string; revenue: string };

      const d = this.drizzleRead();
      const rows = d
        ? await d.repository.revenueByMethod(d.tenantId, start, end)
        : await this.prisma.$queryRawUnsafe<RevenueRow[]>(
            `SELECT COALESCE(p."gatewayCode", 'unknown') AS method,
                SUM(p.amount)::text AS revenue
         FROM "Payment" p
         JOIN "Order" o ON o.id = p."orderId"
         WHERE p.status = 'PAID'
           AND ${SALE_ORDER_SQL_FILTER}
           AND o."trashedAt" IS NULL
           AND ($1::timestamp IS NULL OR (p."createdAt" AT TIME ZONE 'UTC') >= ($1::timestamp AT TIME ZONE 'UTC'))
           AND ($2::timestamp IS NULL OR (p."createdAt" AT TIME ZONE 'UTC') <= ($2::timestamp AT TIME ZONE 'UTC'))
         GROUP BY p."gatewayCode"`,
            start,
            end,
          );

      return rows.map((r) => ({
        method: r.method,
        revenue: Number(r.revenue),
      }));
    } catch (error) {
      this.logger.error(
        `getRevenueByPaymentMethod failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException(
        'Failed to fetch revenue by payment method',
      );
    }
  }

  async getNewCustomers(startDate?: string, endDate?: string) {
    try {
      // Identity collapse: customers are CustomerProfile rows (the
      // UserProfile stores no role any more). Name is a single field
      // there, split for the legacy firstName/lastName shape.
      const d = this.drizzleRead();
      const df = this.dateFilter(startDate, endDate);
      const rows: any[] = d
        ? await d.repository.newCustomers(
            d.tenantId,
            df.createdAt?.gte ?? null,
            df.createdAt?.lte ?? null,
          )
        : await this.prisma.customerProfile.findMany({
            where: { ...df },
            orderBy: { createdAt: 'desc' },
            take: 10,
            select: {
              id: true,
              name: true,
              email: true,
              createdAt: true,
            },
          });
      return rows.map((r) => {
        const [firstName, ...rest] = (r.name || '').trim().split(/\s+/);
        return {
          id: r.id,
          firstName: firstName || '',
          lastName: rest.join(' '),
          email: r.email,
          createdAt: r.createdAt,
        };
      });
    } catch (error) {
      this.logger.error(
        `getNewCustomers failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException('Failed to fetch new customers');
    }
  }

  async getPendingRefunds() {
    try {
      const d = this.drizzleRead();
      if (d) return d.repository.pendingRefunds(d.tenantId);
      // Packet50-G shadow (OFF): pure read compare, hashed diffs.
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.drizzleReads;
      const prismaRead = () =>
        this.prisma.refund.findMany({
          where: { status: 'pending' },
          orderBy: { createdAt: 'desc' },
          take: 10,
          include: { order: { select: { displayId: true } } },
        });
      return (
        shadowReadOrNull(
          this.shadow,
          'dashboard.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.pendingRefunds(tenantId) : null,
        ) ?? prismaRead()
      );
    } catch (error) {
      this.logger.error(
        `getPendingRefunds failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException('Failed to fetch pending refunds');
    }
  }

  async getPendingDispatch() {
    try {
      // Resolve 'Confirmed' to its statusId once so the
      // (tenantId, statusId, createdAt) index serves the query instead of a
      // per-row join on OrderStatus.name (Round 1 Piece C). No configured
      // Confirmed status means no pending dispatch.
      const statusIds = await this.resolveStatusIds(
        PENDING_DISPATCH_STATUS_NAMES,
      );
      if (statusIds.length === 0) return [];
      return this.prisma.order.findMany({
        where: { statusId: { in: statusIds }, trashedAt: null },
        take: 10,
        orderBy: { createdAt: 'asc' },
      });
    } catch (error) {
      this.logger.error(
        `getPendingDispatch failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException(
        'Failed to fetch pending dispatch',
      );
    }
  }

  async getPendingPayments() {
    try {
      const d = this.drizzleRead();
      if (d) return d.repository.pendingPayments(d.tenantId);
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.drizzleReads;
      const prismaRead = () =>
        this.prisma.payment.findMany({
          where: { status: 'PENDING' },
          take: 10,
          orderBy: { createdAt: 'desc' },
          include: { order: { select: { displayId: true } } },
        });
      return (
        shadowReadOrNull(
          this.shadow,
          'dashboard.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.pendingPayments(tenantId) : null,
        ) ?? prismaRead()
      );
    } catch (error) {
      this.logger.error(
        `getPendingPayments failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException(
        'Failed to fetch pending payments',
      );
    }
  }

  async getTodayKpi() {
    // Backward-compatible alias: delegates to period-aware implementation
    // using today's Dhaka range so existing consumers keep working.
    const todayStart = startOfDhakaDay();
    const todayEnd = endOfDhakaDay();
    return this.getOperationalKpis(
      todayStart.toISOString(),
      todayEnd.toISOString(),
    );
  }

  async getOperationalKpis(startDate?: string, endDate?: string) {
    const key = this.dashboardCacheKey('operational-kpis', {
      startDate,
      endDate,
    });
    return this.cached(key, this.getDateRange(startDate, endDate).end, () =>
      this.computeOperationalKpis(startDate, endDate),
    );
  }

  private async computeOperationalKpis(startDate?: string, endDate?: string) {
    try {
      const { start, end } = this.getDateRange(startDate, endDate);
      // Resolve to non-null Date values (end falls back to now if no end).
      const periodStart = start ?? new Date(0);
      const periodEnd = end ?? new Date();
      const dateFilter = { gte: periodStart, lte: periodEnd };
      const d = this.drizzleRead();
      if (d) {
        const r = await d.repository.operationalKpis(
          d.tenantId,
          periodStart,
          periodEnd,
        );
        const statusCounts = this.activityStatusCounts(
          r.statuses,
          r.statusEventRows ?? [],
          r.newOrders,
        );
        return {
          newOrders: r.newOrders,
          confirmed: this.countOf(statusCounts, 'Confirmed'),
          packed: this.countOf(statusCounts, 'Packed'),
          pickedUp: this.countOf(statusCounts, 'Shipping'),
          delivered: this.countOf(statusCounts, 'Delivered'),
          pendingPayments: r.pendingPayments,
          pendingRefunds: r.pendingRefunds,
          revenue: Number(r.revenueAgg?._sum?.amount || 0),
          statusCounts,
        };
      }

      // ── Parallel reads (Round 1 Piece C) ───────────────────────────────
      // The 5 independent reads below used to await sequentially (5 round
      // trips). They are started together here and awaited once via
      // Promise.all at the end of this block: Prisma promises are lazy, so
      // nothing executes until awaited, and Promise.all awaits them
      // together. The lifecycle query is independent too — it only needs
      // the period bounds computed above.
      // ── New Orders ─────────────────────────────────────────────────────
      // Creation EVENT: orders created within the period (not trashed).
      // Uses the canonical indexed `createdAt` column.
      const newOrdersPromise = this.prisma.order.count({
        where: { createdAt: dateFilter, trashedAt: null, kind: 'SALE' },
      });

      // ── Lifecycle events (Confirmed / Packed / Picked Up / Delivered) ──
      // These are TRANSITION counts, not "current status" counts: an order
      // created last month but delivered today counts in today's range, and
      // an order confirmed in range still counts after it later ships.
      //
      // Authoritative event sources (audited, see report):
      //  1. `Order.timeline` JSONB — every order-status transition written by
      //     OrdersService.updateStatus (manual staff, courier webhook advance,
      //     bulk transitions) as {status, oldStatus, timestamp, ...}, plus
      //     courier events from webhooks as {type:'courier', status:'PICKED_UP'
      //     |'DELIVERED', timestamp}. This is the only record that covers both
      //     manual and courier-driven progression.
      //  2. `Dispatch.pickedUpAt` / `Dispatch.deliveredAt` — set by the manual
      //     dispatch board, courier webhooks, AND courier sync. Any post-pickup
      //     dispatch status (IN_TRANSIT / ASSIGNED_TO_RIDER / DELIVERED /
      //     PARTIAL) stamps pickedUpAt when still null — courier paths often
      //     skip the explicit PICKED_UP transition. Historical nulls are
      //     backfilled by migration 20260924070009_backfill_picked_up_at.
      //
      // DISTINCT order_id across BOTH sources guarantees an order is counted
      // once even when it has multiple dispatches or repeated transitions
      // (e.g. Confirmed → Hold → Confirmed).
      //
      // ROUND 1 Piece C — JSONB rewrite BLOCKED, not skipped (verified
      // 2026-12-08): the audit's OrderStatusTransition rewrite needs a
      // writer, and a whole-backend grep found NONE — only a read in
      // commissions/commission-engine.service.ts and a deleteMany in the
      // provisioning rollback seed cleanup. The table is unpopulated, so
      // switching this query would silently zero every lifecycle KPI.
      // The JSONB scan stays until a transition writer + backfill land;
      // what shipped instead is the cache + parallelisation + revenueWhere.
      type StatusEventRow = { status: string | null; orders: number };
      const lifecyclePromise = this.prisma.$queryRawUnsafe<StatusEventRow[]>(
        `WITH period AS (
           -- Params arrive as timezone-less UTC wall clock (Prisma sends
           -- DateTime params that way). Casting them straight to timestamptz
           -- would make Postgres read them in the session timezone, shifting
           -- every boundary by the session offset. Pin them to UTC first.
           SELECT ($1::timestamp AT TIME ZONE 'UTC') AS range_start,
                  ($2::timestamp AT TIME ZONE 'UTC') AS range_end
         ),
         events AS (
           -- Statuses are NORMALIZED to one canonical form here, in SQL, so
           -- the GROUP BY below counts each order exactly once per status:
           -- a normal delivery writes BOTH a timeline 'Delivered' entry and
           -- a dispatch row with deliveredAt, and a pickup writes BOTH a
           -- timeline 'Shipping' entry and a dispatch pickedUpAt. Summing the
           -- two spellings afterwards (the old behaviour) double-counted
           -- every such order; taking the larger (the old Shipping
           -- heuristic) under-counted whenever the two sources covered
           -- different orders. COUNT(DISTINCT order_id) over the normalized
           -- status is the exact union of both sources.
           -- 1. Order lifecycle transitions recorded in the order timeline.
           --    Courier webhook entries use the literal forms 'PICKED_UP' /
           --    'DELIVERED'; every other timeline entry already carries the
           --    configured status name.
           SELECT o.id AS order_id,
                  CASE WHEN e->>'status' = 'DELIVERED' THEN 'Delivered'
                       WHEN e->>'status' = 'PICKED_UP' THEN 'Shipping'
                       ELSE e->>'status' END AS status
           FROM "Order" o
           CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.timeline::jsonb, '[]'::jsonb)) e
           CROSS JOIN period p
           WHERE o."trashedAt" IS NULL
             AND ${SALE_ORDER_SQL_FILTER}
             AND e ? 'timestamp'
             AND e->>'timestamp' ~ '^\\d{4}-\\d{2}-\\d{2}'
             AND (e->>'timestamp')::timestamptz BETWEEN p.range_start AND p.range_end
           UNION ALL
           -- 2a. Pickup event (manual dispatch board)
           --     Dispatch timestamp columns are timestamp-without-time-zone
           --     holding UTC wall clock (Prisma's DateTime convention), so they
           --     MUST be pinned to UTC before comparing against the timestamptz
           --     period bounds. Without this the comparison silently shifts by
           --     the session offset and disagrees with the timeline branch.
           --     Dispatch branches carry the SALE kind filter like the
           --     timeline branch: return/exchange orders must never inflate
           --     the sale lifecycle counts.
           SELECT d."orderId", 'Shipping'
           FROM "Dispatch" d
           JOIN "Order" o ON o.id = d."orderId" AND o."trashedAt" IS NULL
           CROSS JOIN period p
           WHERE ${SALE_ORDER_SQL_FILTER}
             AND (d."pickedUpAt" AT TIME ZONE 'UTC') BETWEEN p.range_start AND p.range_end
           UNION ALL
           -- 2b. Delivery event (manual dispatch board)
           SELECT d."orderId", 'Delivered'
           FROM "Dispatch" d
           JOIN "Order" o ON o.id = d."orderId" AND o."trashedAt" IS NULL
           CROSS JOIN period p
           WHERE ${SALE_ORDER_SQL_FILTER}
             AND (d."deliveredAt" AT TIME ZONE 'UTC') BETWEEN p.range_start AND p.range_end
         )
         -- One row per status instead of a fixed set of FILTER columns, so
         -- EVERY configured order status gets a count in a single pass.
         -- DISTINCT order_id keeps an order that entered/left a status twice
         -- (or has several dispatches) counted once.
         SELECT status, COUNT(DISTINCT order_id)::int AS orders
         FROM events
         WHERE status IS NOT NULL
         GROUP BY status`,
        periodStart,
        periodEnd,
      );

      // ── Pending Payments ───────────────────────────────────────────────
      // SEMANTICS: current outstanding backlog (NOT period-filtered).
      // Payment rows in PENDING status = online payments recorded but not yet
      // verified/completed — the actionable verification backlog. This mirrors
      // the existing pending-payments widget so both show the same number.
      // Deliberately excludes UNPAID (COD cash expected on delivery — not an
      // actionable pending item) and terminal states (PAID/FAILED/...).
      const pendingPaymentsPromise = this.prisma.payment.count({
        where: { status: 'PENDING' },
      });

      // ── Pending Refunds ────────────────────────────────────────────────
      // SEMANTICS: current outstanding backlog (NOT period-filtered).
      // 'pending' is the state the refunds board shows Approve/Reject for.
      const pendingRefundsPromise = this.prisma.refund.count({
        where: { status: 'pending' },
      });

      // ── Revenue ────────────────────────────────────────────────────────
      // Payment EVENT within the period: PAID payment rows dated by the
      // payment's own `createdAt` (payment date), never the order date.
      // The PAID gate excludes FAILED/CANCELLED and unpaid COD rows; a
      // reversed/refunded payment leaves PAID, so it drops out of revenue.
      const revenuePromise = this.prisma.payment.aggregate({
        _sum: { amount: true },
        // Shared revenueWhere: PAID payments of trashed / non-SALE orders
        // no longer count as revenue (Round 1 Piece C).
        where: revenueWhere({ start: dateFilter.gte, end: dateFilter.lte }),
      });
      const statusesPromise = this.prisma.orderStatus.findMany({
        orderBy: { sortOrder: 'asc' },
        select: { name: true, color: true, sortOrder: true },
      });

      const [
        newOrders,
        statusEventRows,
        pendingPayments,
        pendingRefunds,
        revenueAgg,
        statuses,
      ] = await Promise.all([
        newOrdersPromise,
        lifecyclePromise,
        pendingPaymentsPromise,
        pendingRefundsPromise,
        revenuePromise,
        statusesPromise,
      ]);

      const statusCounts = this.activityStatusCounts(
        statuses,
        statusEventRows ?? [],
        newOrders,
      );

      return {
        newOrders,
        // Legacy fixed fields (kept for existing consumers): read from the
        // SAME distribution the tiles use, so the two can never disagree.
        confirmed: this.countOf(statusCounts, 'Confirmed'),
        packed: this.countOf(statusCounts, 'Packed'),
        pickedUp: this.countOf(statusCounts, 'Shipping'),
        delivered: this.countOf(statusCounts, 'Delivered'),
        pendingPayments,
        pendingRefunds,
        revenue: Number(revenueAgg?._sum?.amount || 0),
        statusCounts,
      };
    } catch (error) {
      this.logger.error(
        `getOperationalKpis failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException(
        'Failed to fetch operational KPIs',
      );
    }
  }

  async getOperationalPipelineKpis(startDate?: string, endDate?: string) {
    const key = this.dashboardCacheKey('operational-pipeline-kpis', {
      startDate,
      endDate,
    });
    return this.cached(key, this.getDateRange(startDate, endDate).end, () =>
      this.computeOperationalPipelineKpis(startDate, endDate),
    );
  }

  private async computeOperationalPipelineKpis(
    startDate?: string,
    endDate?: string,
  ) {
    try {
      const { start, end } = this.getDateRange(startDate, endDate);
      // Same period resolution as Activity: start falls back to epoch,
      // end falls back to now.
      const periodStart = start ?? new Date(0);
      const periodEnd = end ?? new Date();
      const dateFilter = { gte: periodStart, lte: periodEnd };
      const d = this.drizzleRead();
      if (d) {
        const r = await d.repository.pipelineKpis(
          d.tenantId,
          periodStart,
          periodEnd,
        );
        const statusCounts = this.mapCohortStatusCounts(
          r.cohortStatuses,
          r.cohortGroups,
        );
        return {
          newOrders: r.newOrders,
          confirmed: this.countOf(statusCounts, 'Confirmed'),
          packed: this.countOf(statusCounts, 'Packed'),
          pickedUp: this.countOf(statusCounts, 'Shipping'),
          delivered: this.countOf(statusCounts, 'Delivered'),
          pendingPayments: r.pendingPayments,
          pendingRefunds: r.pendingRefunds,
          revenue: Number(r.revenueAgg?._sum?.amount || 0),
          statusCounts,
        };
      }

      // ── Parallel reads (Round 1 Piece C) ─────────────────────────────
      // The cohort count, the cohort distribution, the two backlog
      // snapshots and revenue are independent — previously 5 sequential
      // round trips (cohortStatusCounts itself already parallelises its
      // two reads internally). Started together, awaited once.
      // ── Order Cohort ───────────────────────────────────────────────────
      // Total orders CREATED within the period (not trashed). The frontend
      // labels this "Order Cohort" — never "New Orders" — because it is a
      // cohort total, not a current "new" status.
      const newOrdersPromise = this.prisma.order.count({
        where: { createdAt: dateFilter, trashedAt: null, kind: 'SALE' },
      });

      // ── Current-status distribution of the cohort ──────────────────────
      // Where the period-created orders stand NOW (single current status per
      // order). Every configured OrderStatus is reported (see
      // `cohortStatusCounts`), so the panel can render one card per status
      // instead of only the lifecycle subset.
      const statusCountsPromise = this.cohortStatusCounts(dateFilter);

      // ── Snapshots: identical semantics to Activity ─────────────────────
      // Pending Payments / Pending Refunds are global backlogs; revenue is
      // the PAID payment event within the period. Unchanged by design,
      // except revenue now uses the shared revenueWhere (trashed /
      // non-SALE orders excluded).
      const pendingPaymentsPromise = this.prisma.payment.count({
        where: { status: 'PENDING' },
      });
      const pendingRefundsPromise = this.prisma.refund.count({
        where: { status: 'pending' },
      });
      const revenuePromise = this.prisma.payment.aggregate({
        _sum: { amount: true },
        where: revenueWhere({ start: dateFilter.gte, end: dateFilter.lte }),
      });

      const [
        newOrders,
        statusCounts,
        pendingPayments,
        pendingRefunds,
        revenueAgg,
      ] = await Promise.all([
        newOrdersPromise,
        statusCountsPromise,
        pendingPaymentsPromise,
        pendingRefundsPromise,
        revenuePromise,
      ]);

      return {
        newOrders,
        // Legacy fixed fields (kept for existing consumers): read straight
        // from the full distribution so the two can never disagree.
        confirmed: this.countOf(statusCounts, 'Confirmed'),
        packed: this.countOf(statusCounts, 'Packed'),
        pickedUp: this.countOf(statusCounts, 'Shipping'),
        delivered: this.countOf(statusCounts, 'Delivered'),
        pendingPayments,
        pendingRefunds,
        revenue: Number(revenueAgg?._sum?.amount || 0),
        statusCounts,
      };
    } catch (error) {
      this.logger.error(
        `getOperationalPipelineKpis failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException(
        'Failed to fetch operational pipeline KPIs',
      );
    }
  }

  /**
   * One tile per CONFIGURED OrderStatus, ordered by `sortOrder`, for the
   * period cohort's CURRENT state (single status per order).
   *
   * Every configured status is returned — including the ones with zero orders
   * — so the client decides what to render; `count` is a plain count here.
   */
  private async cohortStatusCounts(dateFilter: {
    gte: Date;
    lte: Date;
  }): Promise<StatusCount[]> {
    const [statuses, groups] = await Promise.all([
      this.prisma.orderStatus.findMany({
        orderBy: { sortOrder: 'asc' },
        select: { id: true, name: true, color: true, sortOrder: true },
      }),
      this.prisma.order.groupBy({
        by: ['statusId'],
        _count: true,
        where: { createdAt: dateFilter, trashedAt: null, kind: 'SALE' },
      }),
    ]);
    return this.mapCohortStatusCounts(statuses, groups);
  }

  private mapCohortStatusCounts(
    statuses: Array<{
      id: string;
      name: string;
      color: string;
      sortOrder: number;
    }>,
    groups: Array<{ statusId: string; _count: number }>,
  ): StatusCount[] {
    const countByStatus = new Map(groups.map((g) => [g.statusId, g._count]));
    return statuses.map((s) => ({
      name: s.name,
      count: countByStatus.get(s.id) ?? 0,
      color: s.color,
      sortOrder: s.sortOrder,
    }));
  }

  /**
   * One tile per CONFIGURED OrderStatus for the Activity view: how many
   * DISTINCT orders entered that status during the period.
   *
   * The event rows arrive ALREADY normalized: the lifecycle query maps the
   * dispatch/courier literal forms ('PICKED_UP' / 'DELIVERED') onto the
   * canonical names ('Shipping' / 'Delivered') and counts DISTINCT order_id
   * per canonical status, so one delivered order contributes exactly one to
   * Delivered even when it has both a timeline entry and a dispatch row.
   * This method is therefore a straight lookup — it must NOT sum two
   * spellings of one status, and must NOT take a max across sources (both
   * were wrong: the sum double-counted, the max under-counted). `Pending`
   * is an ORDER-CREATION measure, not a transition, so it takes `newOrders`
   * (orders created in the period) — the panel labels it "New Orders".
   */
  private activityStatusCounts(
    statuses: Array<{ name: string; color: string; sortOrder: number }>,
    eventRows: Array<{ status: string | null; orders: number }>,
    newOrders: number,
  ): StatusCount[] {
    const events = new Map<string, number>();
    for (const row of eventRows) {
      if (!row.status) continue;
      events.set(row.status, (events.get(row.status) ?? 0) + row.orders);
    }

    return statuses.map((s) => {
      const count =
        s.name === 'Pending' ? newOrders : (events.get(s.name) ?? 0);
      return { name: s.name, count, color: s.color, sortOrder: s.sortOrder };
    });
  }

  /** Count for one status out of a distribution (0 when absent). */
  private countOf(statusCounts: StatusCount[], name: string): number {
    return statusCounts.find((s) => s.name === name)?.count ?? 0;
  }

  /**
   * Response-time badge as ONE SQL aggregate (Round 1 Piece C).
   *
   * The aggregate itself now lives in inbox/response-time-stats.ts,
   * shared with the inbox conversation list (wired in Round 2
   * Chunk 4) so the segment semantics exist in exactly one place;
   * this wrapper keeps the dashboard call-site and its error
   * contract. Tenant scoping is explicit there (tenant_id predicate
   * on top of RLS): pass tenantId, or it is read from the request
   * tenant context. An empty id list still returns an empty map
   * without querying — and without needing a tenant context.
   */
  async getResponseTimeStats(
    conversationIds: string[],
    now: Date = new Date(),
    tenantId?: string,
  ): Promise<Map<string, ResponseTimeStats>> {
    if (conversationIds.length === 0) return new Map();
    try {
      return await fetchResponseTimeStats(
        this.prisma,
        tenantId ?? requireTenantId(),
        conversationIds,
        now,
      );
    } catch (error) {
      this.logger.error(
        `getResponseTimeStats failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException(
        'Failed to fetch response time stats',
      );
    }
  }

  async getActivityLog() {
    try {
      const d = this.drizzleRead();
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.drizzleReads;
      const prismaRead = () =>
        this.prisma.order.findMany({
          where: { trashedAt: null },
          take: 20,
          orderBy: { updatedAt: 'desc' },
          select: {
            id: true,
            displayId: true,
            status: { select: { name: true } },
            updatedAt: true,
            customer: { select: { name: true } },
          },
        });
      const activities: any[] = d
        ? await d.repository.activityLog(d.tenantId)
        : await (shadowReadOrNull(
            this.shadow,
            'dashboard.reads',
            tenantId,
            prismaRead,
            repo && tenantId ? () => repo.activityLog(tenantId) : null,
          ) ?? prismaRead());
      return activities.map((a) => ({
        id: a.id,
        displayId: a.displayId,
        status: a.status.name,
        customerName: a.customer?.name || 'Unknown',
        updatedAt: a.updatedAt,
      }));
    } catch (error) {
      this.logger.error(
        `getActivityLog failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new InternalServerErrorException('Failed to fetch activity log');
    }
  }
}
