import { Injectable, Logger, Optional, Inject } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  AnalyticsDrizzleRepository,
  selectAnalyticsReads,
} from './analytics-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import {
  SALE_ORDER_KIND,
  SALE_ORDER_SQL_FILTER,
  saleOrderOnlyWhere,
} from '../orders/order-scope';
import { CacheService } from '../cache/cache.service';
import { dhakaDayRange } from '../common/utils/dhaka-time';

@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger(AnalyticsService.name);

  private readonly drizzleReads?: AnalyticsDrizzleRepository;
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
    // Drizzle read path (packet12-D, 'analytics.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new AnalyticsDrizzleRepository(database)
      : undefined;
  }
  private drizzleRead() {
    return selectAnalyticsReads(this.flags, this.drizzleReads);
  }

  // Packet51-G shadow (OFF): compared aggregates/rows only; cache
  // get/set stay live-only outside the thunks, cache hits bypass.
  private shadowAnalytics<T>(
    prismaRead: () => Promise<T>,
    drizzleRead: ((tenantId: string) => Promise<T>) | null,
  ): Promise<T> | null {
    const tenantId = getTenantContext()?.tenantId;
    return shadowReadOrNull(
      this.shadow,
      'analytics.reads',
      tenantId,
      prismaRead,
      drizzleRead && tenantId ? () => drizzleRead(tenantId) : null,
    );
  }

  async getSalesKpi(startDate?: string, endDate?: string) {
    const cacheKey = `analytics:sales-kpi:${startDate || ''}:${endDate || ''}`;
    const cached = await this.cache.get<any>(cacheKey);
    if (cached) return cached;

    const dateFilter = this.dateFilter(startDate, endDate);
    const refundFilter = this.dateFilter(startDate, endDate, 'createdAt');

    const d = this.drizzleRead();
    const range = this.getDateRange(startDate, endDate);
    const prismaSales = async () => {
      const [orderAgg, revenueAgg, refundAgg] = await Promise.all([
        this.prisma.order.aggregate({
          _count: true,
          _sum: { total: true },
          where: {
            ...dateFilter,
            trashedAt: null,
            ...saleOrderOnlyWhere(),
          },
        }),
        this.prisma.payment.aggregate({
          _sum: { amount: true },
          // Nested under the order so a non-sale order's payment can never be
          // counted as revenue alongside the sale it was derived from.
          where: {
            ...dateFilter,
            status: 'PAID',
            order: { kind: SALE_ORDER_KIND },
          },
        }),
        this.prisma.refund.aggregate({
          _sum: { amount: true },
          where: { ...refundFilter, status: 'completed' },
        }),
      ]);
      return { orderAgg, revenueAgg, refundAgg };
    };
    const repo = this.drizzleReads;
    const { orderAgg, revenueAgg, refundAgg } = d
      ? await d.repository.salesAggregates(d.tenantId, range.start, range.end)
      : await (this.shadowAnalytics(
          prismaSales,
          repo
            ? (tenantId) =>
                repo.salesAggregates(tenantId, range.start, range.end)
            : null,
        ) ?? prismaSales());

    const totalRevenue = Number(revenueAgg._sum.amount || 0);
    const totalOrders = orderAgg._count;
    const totalRefunds = Number(refundAgg._sum.amount || 0);
    const aov =
      totalOrders > 0
        ? Math.round((totalRevenue / totalOrders) * 100) / 100
        : 0;
    const refundRate =
      totalRevenue > 0
        ? Math.round((totalRefunds / totalRevenue) * 10000) / 100
        : 0;

    const result = { totalRevenue, totalOrders, aov, refundRate, totalRefunds };
    await this.cache.set(cacheKey, result, 300_000);
    return result;
  }

  async getRevenueTrend(startDate?: string, endDate?: string) {
    const cacheKey = `analytics:revenue-trend:${startDate || ''}:${endDate || ''}`;
    const cached = await this.cache.get<any>(cacheKey);
    if (cached) return cached;

    const { start, end } = this.getDateRange(startDate, endDate);
    type Row = { date: string; revenue: string };
    // Payment.createdAt is `timestamp without time zone` storing UTC wall
    // time (Prisma convention), so pin it to UTC before reading the Dhaka
    // day: a bare `createdAt AT TIME ZONE 'Asia/Dhaka'` treats the UTC
    // wall time AS Dhaka wall time and shifts the bucket by -6h. Range
    // comparisons pin the same way instead of relying on session TimeZone.
    const d = this.drizzleRead();
    const prismaRows = () =>
      this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT ((p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date::text AS date,
              SUM(p.amount)::text AS revenue
       FROM "Payment" p
       JOIN "Order" o ON o.id = p."orderId"
       WHERE p.status = 'PAID'
         AND ${SALE_ORDER_SQL_FILTER}
         AND ($1::timestamptz IS NULL OR (p."createdAt" AT TIME ZONE 'UTC') >= $1)
         AND ($2::timestamptz IS NULL OR (p."createdAt" AT TIME ZONE 'UTC') <= $2)
       GROUP BY ((p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date
       ORDER BY date ASC`,
        start,
        end,
      );
    const repo = this.drizzleReads;
    const rows = d
      ? await d.repository.revenueTrend(d.tenantId, start, end)
      : await (this.shadowAnalytics(
          prismaRows,
          repo ? (tenantId) => repo.revenueTrend(tenantId, start, end) : null,
        ) ?? prismaRows());

    const result = {
      data: rows.map((r) => ({ date: r.date, revenue: Number(r.revenue) })),
    };
    await this.cache.set(cacheKey, result, 300_000);
    return result;
  }

  async getMarketingKpi(startDate?: string, endDate?: string) {
    const cacheKey = `analytics:marketing-kpi:${startDate || ''}:${endDate || ''}`;
    const cached = await this.cache.get<any>(cacheKey);
    if (cached) return cached;

    const { start, end } = this.getDateRange(startDate, endDate);
    type KpiRow = {
      pageViews: string;
      uniqueVisitors: string;
      sessions: string;
      bounceSessions: string;
    };

    // One query instead of three (the third used to ship every
    // (sessionId, count) group to JS just to count single-view sessions).
    // Semantics are identical to the three-query version, proven old-vs-new
    // on fixture data across null/start-only/end-only/empty/inverted ranges:
    //   pageViews      = SUM(cnt) over all groups, NULL-session group
    //                    included (COALESCE covers the empty range);
    //   uniqueVisitors = sessions = number of non-NULL session groups
    //                    (COUNT(DISTINCT "sessionId") counts exactly those);
    //   bounceSessions = non-NULL groups with cnt = 1.
    // "timestamp" is `timestamp without time zone` storing UTC wall time
    // (Prisma convention). The old predicate pinned each row to UTC —
    // ("timestamp" AT TIME ZONE 'UTC') >= $1 — which is the same comparison
    // as "timestamp" >= ($1 AT TIME ZONE 'UTC') (the bound's UTC wall time),
    // but the row-side expression cannot use the
    // (tenant_id, "timestamp", "sessionId") index, so every call seq-scanned
    // PageView. Converting the bound instead keeps the identical instant
    // comparison and lets the planner range-scan that index (EXPLAIN-proven:
    // parallel seq scan -> index-only scan). Tenant scoping is unchanged:
    // no tenant predicate in SQL, RLS via app.tenant_id is the boundary,
    // exactly as before.
    const d = this.drizzleRead();
    const prismaRows = () =>
      this.prisma.$queryRawUnsafe<KpiRow[]>(
        `SELECT COALESCE(SUM(cnt), 0)::text AS "pageViews",
              COUNT(*) FILTER (WHERE "sessionId" IS NOT NULL)::text
                AS "uniqueVisitors",
              COUNT(*) FILTER (WHERE "sessionId" IS NOT NULL)::text
                AS sessions,
              COUNT(*) FILTER (
                WHERE "sessionId" IS NOT NULL AND cnt = 1
              )::text AS "bounceSessions"
       FROM (
         SELECT "sessionId", COUNT(*) AS cnt
         FROM "PageView"
         WHERE ($1::timestamptz IS NULL
                OR "timestamp" >= ($1::timestamptz AT TIME ZONE 'UTC'))
           AND ($2::timestamptz IS NULL
                OR "timestamp" <= ($2::timestamptz AT TIME ZONE 'UTC'))
         GROUP BY "sessionId"
       ) per_session`,
        start,
        end,
      );
    const repo = this.drizzleReads;
    const rows = d
      ? await d.repository.marketingKpi(d.tenantId, start, end)
      : await (this.shadowAnalytics(
          prismaRows,
          repo ? (tenantId) => repo.marketingKpi(tenantId, start, end) : null,
        ) ?? prismaRows());

    const pv = Number(rows[0]?.pageViews || 0);
    const uv = Number(rows[0]?.uniqueVisitors || 0);
    const sessions = Number(rows[0]?.sessions || 0);
    const bounceSessions = Number(rows[0]?.bounceSessions || 0);
    const bounceRate =
      sessions > 0 ? Math.round((bounceSessions / sessions) * 10000) / 100 : 0;
    const pagesPerSession =
      sessions > 0 ? Math.round((pv / sessions) * 100) / 100 : 0;

    const result = {
      pageViews: pv,
      uniqueVisitors: uv,
      bounceRate,
      pagesPerSession,
    };
    await this.cache.set(cacheKey, result, 900_000);
    return result;
  }

  async getTrafficSources(startDate?: string, endDate?: string) {
    const cacheKey = `analytics:traffic-sources:${startDate || ''}:${endDate || ''}`;
    const cached = await this.cache.get<any>(cacheKey);
    if (cached) return cached;

    const { start, end } = this.getDateRange(startDate, endDate);
    type Row = { source: string; visits: string };
    const d = this.drizzleRead();
    const prismaRows = () =>
      this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT COALESCE("source", 'direct') AS source, COUNT(*)::text AS visits
       FROM "PageView"
       WHERE ($1::timestamptz IS NULL OR ("timestamp" AT TIME ZONE 'UTC') >= $1)
         AND ($2::timestamptz IS NULL OR ("timestamp" AT TIME ZONE 'UTC') <= $2)
       GROUP BY "source"
       ORDER BY visits DESC`,
        start,
        end,
      );
    const repo = this.drizzleReads;
    const rows = d
      ? await d.repository.trafficSources(d.tenantId, start, end)
      : await (this.shadowAnalytics(
          prismaRows,
          repo ? (tenantId) => repo.trafficSources(tenantId, start, end) : null,
        ) ?? prismaRows());

    const total = rows.reduce((s, r) => s + Number(r.visits), 0);
    const sources = rows.map((r) => ({
      source: r.source,
      visits: Number(r.visits),
      percentage:
        total > 0 ? Math.round((Number(r.visits) / total) * 10000) / 100 : 0,
    }));

    const result = { sources };
    await this.cache.set(cacheKey, result, 900_000);
    return result;
  }

  private dateFilter(
    startDate?: string,
    endDate?: string,
    field: string = 'createdAt',
  ): Record<string, any> {
    if (!startDate && !endDate) return {};
    const filter: Record<string, any> = {};
    if (startDate)
      filter[field] = {
        ...filter[field],
        gte: dhakaDayRange(startDate).start ?? undefined,
      };
    if (endDate) {
      filter[field] = {
        ...filter[field],
        lte: dhakaDayRange(endDate).end ?? undefined,
      };
    }
    return filter;
  }

  /**
   * Resolve the [start, end] instants for the raw-SQL range predicates
   * ($1/$2, NULL = unbounded on that side). Each bound comes from its OWN
   * argument's Dhaka day: start = start of startDate's day, end = end of
   * endDate's day — same semantics as DashboardService.getDateRange and
   * dateFilter above.
   *
   * Before (bug, fixed 2026-12-08): both bounds were taken from
   * dhakaDayRange(startDate), so a multi-day range was truncated to the
   * start day only, and an end-only range got end = null (no upper bound
   * at all). Reported numbers for multi-day/end-only ranges therefore
   * change with this fix — intended. Same-day and start-only ranges are
   * unchanged.
   */
  private getDateRange(startDate?: string, endDate?: string) {
    const start = startDate ? dhakaDayRange(startDate).start : null;
    const end = endDate ? dhakaDayRange(endDate).end : null;
    return { start, end };
  }
}
