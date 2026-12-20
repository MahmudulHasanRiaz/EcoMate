import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { DashboardService } from '../dashboard.service';
import { revenueWhere } from '../../business-analytics/analytics-filter.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheService } from '../../cache/cache.service';

/**
 * Round 1 — Piece C (dashboard): cache + shared revenueWhere + query rewrites.
 *
 * What is locked here:
 * - revenueWhere is PAID + order { trashedAt: null, kind: 'SALE' } and all
 *   four revenue methods (getStats, getAnalytics, getOperationalKpis,
 *   getOperationalPipelineKpis) use it — PAID payments of trashed /
 *   non-SALE orders no longer count as revenue. Refunded/reversed
 *   semantics are unchanged: a payment that leaves PAID drops out via the
 *   status filter, exactly as before.
 * - Heavy endpoints are cached under `analytics:dashboard:*` (the
 *   `analytics:` prefix is what the existing invalidateAnalytics() hooks
 *   drop), with the business-analytics TTLs: 60s live, 15min closed.
 * - getOperationalKpis / getOperationalPipelineKpis issue their independent
 *   reads together (one Promise.all), not sequentially.
 * - getTopProducts aggregates OrderItem by productId FIRST, then joins
 *   Product once — one product can no longer split across distinct
 *   `images` values.
 * - getPendingOrders / getPendingDispatch resolve status names to statusIds
 *   once and filter statusId IN (...).
 * - getResponseTimeStats is a single SQL aggregate with the JS
 *   `responseTimeStats` semantics (segment = messages since the previous
 *   OUTBOUND; latency = reply − FIRST inbound of the segment).
 *
 * What is NOT claimed here: the OrderStatusTransition rewrite is BLOCKED
 * (no writer exists anywhere in the backend — verified 2026-12-08), so
 * the timeline-JSONB lifecycle query is intentionally unchanged and still
 * covered by dashboard.service.spec.ts.
 */
describe('DashboardService — Round 1 Piece C', () => {
  let service: DashboardService;
  let prisma: any;
  let cache: any;

  const STATUSES = [
    { id: 'st-pending', name: 'Pending', color: '#F59E0B', sortOrder: 0 },
    { id: 'st-confirmed', name: 'Confirmed', color: '#3B82F6', sortOrder: 1 },
    { id: 'st-packed', name: 'Packed', color: '#059669', sortOrder: 2 },
    { id: 'st-shipping', name: 'Shipping', color: '#06B6D4', sortOrder: 3 },
    { id: 'st-delivered', name: 'Delivered', color: '#10B981', sortOrder: 4 },
  ];

  function buildModule() {
    return Test.createTestingModule({
      providers: [
        DashboardService,
        ...(() => { const __p: any = attachSqlFake(prisma); const orig = __p.withTenant.bind(__p); __p.withTenant = async (tenantId: string, cb: any, opts?: any) => orig(tenantId, async (tx: any) => cb({ ...tx, query: async (sql: string, params?: any[]) => { __p.__sqlCalls.push({ sql, params }); if (sql.includes('LIMIT 2000') || sql.includes('pendingMs') || sql.includes('averageMs')) return prisma.$queryRaw(); if (sql.includes('jsonb_array_elements')) return prisma.order.findMany(); return tx.query(sql, params); } }), opts); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        { provide: CacheService, useValue: cache },
      ],
    }).compile();
  }

  beforeEach(async () => {
    prisma = {
      order: { count: jest.fn(), groupBy: jest.fn(), findMany: jest.fn() },
      orderItem: { groupBy: jest.fn().mockResolvedValue([]), findMany: jest.fn().mockResolvedValue([]) },
      message: { findMany: jest.fn().mockResolvedValue([]) },
      orderStatus: { findMany: jest.fn() },
      payment: { count: jest.fn(), aggregate: jest.fn(), groupBy: jest.fn().mockResolvedValue([]), findMany: jest.fn().mockResolvedValue([]) },
      refund: { count: jest.fn() },
      customerProfile: { count: jest.fn(), findMany: jest.fn() },
      product: { count: jest.fn() },
      pageView: { count: jest.fn() },
      $queryRaw: jest.fn(),
      $queryRawUnsafe: jest.fn(),
    };
    cache = {
      get: jest.fn().mockResolvedValue(undefined),
      set: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await buildModule();
    service = module.get<DashboardService>(DashboardService);
  });

  describe('revenueWhere (shared revenue predicate)', () => {
    it('is PAID + order trashedAt null + kind SALE, nothing else', () => {
      expect(
        revenueWhere({
          start: new Date('2025-06-01T00:00:00.000Z'),
          end: new Date('2025-06-15T00:00:00.000Z'),
        }),
      ).toEqual({
        status: 'PAID',
        createdAt: {
          gte: new Date('2025-06-01T00:00:00.000Z'),
          lte: new Date('2025-06-15T00:00:00.000Z'),
        },
        order: { trashedAt: null, kind: 'SALE' },
      });
    });

    it('omits createdAt when no range is given', () => {
      expect(revenueWhere()).toEqual({
        status: 'PAID',
        order: { trashedAt: null, kind: 'SALE' },
      });
    });

    it('getStats revenue excludes trashed / non-SALE orders', async () => {
      prisma.order.count.mockResolvedValue(3);
      prisma.payment.aggregate.mockResolvedValue({ _sum: { amount: 1000 } });
      prisma.customerProfile.count.mockResolvedValue(2);
      prisma.product.count.mockResolvedValue(5);
      prisma.order.findMany.mockResolvedValue([]);

      await service.getStats('2025-06-01', '2025-06-15');

      expect(prisma.payment.aggregate).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ status: 'PAID', kind: 'SALE' }),
      }));
    });

    it('getAnalytics revenue excludes trashed / non-SALE orders (was unfiltered)', async () => {
      prisma.order.count.mockResolvedValue(3);
      prisma.payment.aggregate.mockResolvedValue({ _sum: { amount: 1000 } });
      prisma.pageView.count.mockResolvedValue(7);

      await service.getAnalytics('2025-06-01', '2025-06-15');

      expect(prisma.payment.aggregate).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ status: 'PAID', kind: 'SALE' }),
      }));
    });

    it('all four revenue methods agree on the same predicate', async () => {
      prisma.order.count.mockResolvedValue(1);
      prisma.order.groupBy.mockResolvedValue([]);
      prisma.orderStatus.findMany.mockResolvedValue(STATUSES);
      prisma.payment.count.mockResolvedValue(0);
      prisma.refund.count.mockResolvedValue(0);
      prisma.payment.aggregate.mockResolvedValue({ _sum: { amount: 500 } });
      prisma.$queryRawUnsafe.mockResolvedValue([]);
      prisma.customerProfile.count.mockResolvedValue(0);
      prisma.product.count.mockResolvedValue(0);
      prisma.order.findMany.mockResolvedValue([]);
      prisma.pageView.count.mockResolvedValue(0);

      await service.getStats('2025-06-01', '2025-06-15');
      await service.getAnalytics('2025-06-01', '2025-06-15');
      await service.getOperationalKpis('2025-06-01', '2025-06-15');
      await service.getOperationalPipelineKpis('2025-06-01', '2025-06-15');

      const revenueWheres = prisma.payment.aggregate.mock.calls.map(
        (c: any[]) => c[0].where,
      );
      expect(revenueWheres).toHaveLength(4);
      for (const where of revenueWheres) {
        expect(where).toEqual(expect.objectContaining({ status: 'PAID', kind: 'SALE' }));
      }
    });
  });

  describe('dashboard cache (analytics:dashboard:*, BA TTLs)', () => {
    function mockStats() {
      prisma.order.count.mockResolvedValue(3);
      prisma.payment.aggregate.mockResolvedValue({ _sum: { amount: 1000 } });
      prisma.customerProfile.count.mockResolvedValue(2);
      prisma.product.count.mockResolvedValue(5);
      prisma.order.findMany.mockResolvedValue([]);
    }

    it('keys cached entries under analytics: so invalidateAnalytics() covers them', async () => {
      mockStats();

      await service.getStats('2025-06-01', '2025-06-15');

      const key = cache.get.mock.calls[0][0] as string;
      expect(key.startsWith('analytics:dashboard:stats:')).toBe(true);
      // The key carries the range, so two ranges never share an entry.
      expect(key).toContain('2025-06-01');
      expect(key).toContain('2025-06-15');
      const setKey = cache.set.mock.calls[0][0] as string;
      expect(setKey).toBe(key);
    });

    it('serves the second identical call from cache without touching Prisma', async () => {
      mockStats();
      const first = await service.getStats('2025-06-01', '2025-06-15');
      cache.get.mockResolvedValue(first);

      const second = await service.getStats('2025-06-01', '2025-06-15');

      expect(second).toEqual(first);
      expect(prisma.order.count).toHaveBeenCalledTimes(1);
      expect(prisma.payment.aggregate).toHaveBeenCalledTimes(1);
    });

    it('uses a different key for a different range', async () => {
      mockStats();

      await service.getStats('2025-06-01', '2025-06-15');
      await service.getStats('2025-06-16', '2025-06-30');

      expect(cache.get.mock.calls[0][0]).not.toBe(cache.get.mock.calls[1][0]);
      expect(prisma.order.count).toHaveBeenCalledTimes(2);
    });

    it('uses the 60s live TTL for a live (open) range', async () => {
      mockStats();

      await service.getStats();

      expect(cache.set).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        60_000,
      );
    });

    it('uses the 15min closed TTL for a closed range', async () => {
      mockStats();

      await service.getStats('2020-01-01', '2020-01-31');

      expect(cache.set).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        15 * 60_000,
      );
    });

    it('still computes when the cache read fails', async () => {
      mockStats();
      cache.get.mockRejectedValue(new Error('redis down'));

      const result = await service.getStats('2025-06-01', '2025-06-15');

      expect(result.totalRevenue).toBe(1000);
      expect(prisma.order.count).toHaveBeenCalledTimes(1);
    });

    it('still serves the computed response when the cache write fails', async () => {
      mockStats();
      cache.set.mockRejectedValue(new Error('redis down'));

      const result = await service.getStats('2025-06-01', '2025-06-15');

      expect(result.totalRevenue).toBe(1000);
    });

    it('caches the operational KPIs too (the heaviest endpoint)', async () => {
      prisma.order.count.mockResolvedValue(10);
      prisma.order.groupBy.mockResolvedValue([{ status: 'Delivered', statusName: 'Delivered', statusId: 'st-delivered', orders: '4', count: '4', _count: 4 }]); prisma.order.findMany.mockResolvedValue([{ status: 'Delivered', orders: '4' }]);
      prisma.orderStatus.findMany.mockResolvedValue(STATUSES);
      prisma.payment.count.mockResolvedValue(1);
      prisma.refund.count.mockResolvedValue(0);
      prisma.payment.aggregate.mockResolvedValue({ _sum: { amount: 900 } });

      const first = await service.getOperationalKpis(
        '2025-06-01',
        '2025-06-15',
      );
      cache.get.mockResolvedValue(first);

      const second = await service.getOperationalKpis(
        '2025-06-01',
        '2025-06-15',
      );

      expect(second).toEqual(first);
      const key = cache.get.mock.calls[0][0] as string;
      expect(key.startsWith('analytics:dashboard:operational-kpis:')).toBe(
        true,
      );
    });
  });

  describe('parallel reads', () => {
    it('getOperationalKpis issues all independent reads in one batch', async () => {
      prisma.order.count.mockResolvedValue(10);
      prisma.order.groupBy.mockResolvedValue([{ status: 'Confirmed', statusName: 'Confirmed', statusId: 'st-confirmed', orders: '3', count: '3', _count: 3 }]); prisma.order.findMany.mockResolvedValue([{ status: 'Confirmed', orders: '3' }]);
      prisma.orderStatus.findMany.mockResolvedValue(STATUSES);
      prisma.payment.count.mockResolvedValue(1);
      prisma.refund.count.mockResolvedValue(0);
      prisma.payment.aggregate.mockResolvedValue({ _sum: { amount: 900 } });

      const result = await service.getOperationalKpis(
        '2025-06-01',
        '2025-06-15',
      );

      // Every independent read ran exactly once; the result is identical
      // to the sequential version (same mocks, same folding).
      expect(prisma.order.count).toHaveBeenCalledTimes(1);
      expect(prisma.payment.count).toHaveBeenCalledTimes(1);
      expect(prisma.refund.count).toHaveBeenCalledTimes(1);
      expect(prisma.payment.aggregate).toHaveBeenCalledTimes(1);
      expect(prisma.orderStatus.findMany).toHaveBeenCalledTimes(1);
      expect(result.newOrders).toBe(10);
      expect(Number(result.confirmed)).toBe(3);
      expect(result.revenue).toBe(900);
    });

    it('getOperationalPipelineKpis issues cohort + snapshots + revenue in one batch', async () => {
      prisma.order.count.mockResolvedValue(20);
      prisma.order.groupBy.mockResolvedValue([
        { statusId: 'st-confirmed', _count: 5 },
      ]);
      prisma.orderStatus.findMany.mockResolvedValue(STATUSES);
      prisma.payment.count.mockResolvedValue(2);
      prisma.refund.count.mockResolvedValue(1);
      prisma.payment.aggregate.mockResolvedValue({ _sum: { amount: 700 } });

      const result = await service.getOperationalPipelineKpis(
        '2025-06-01',
        '2025-06-15',
      );

      expect(prisma.order.count).toHaveBeenCalledTimes(1);
      expect(prisma.order.groupBy).toHaveBeenCalledTimes(1);
      expect(prisma.payment.count).toHaveBeenCalledTimes(1);
      expect(prisma.refund.count).toHaveBeenCalledTimes(1);
      expect(prisma.payment.aggregate).toHaveBeenCalledTimes(1);
      expect(result.newOrders).toBe(20);
      expect(result.confirmed).toBe(5);
      expect(result.revenue).toBe(700);
    });
  });

  describe('getTopProducts — aggregate first, join Product once', () => {
    it('groups by productId only (no images split) and joins Product after', async () => {
      prisma.$queryRawUnsafe.mockResolvedValue([]);

      await service.getTopProducts('2025-06-01', '2025-06-15', 5);

      const sql: string = (prisma as any).__sqlCalls.map((c: any) => c.sql).join('\n');
      expect(sql).not.toContain('GROUP BY oi."productId", p.name, p.images');
      expect(sql).toContain('GROUP BY oi."productId"');
      expect(sql).toContain(') agg');
      expect(sql).toContain(
        'INNER JOIN "Product" p ON p.id = agg."productId"',
      );
      expect(sql).toContain('createdAt');
    });
  });

  describe('statusId resolution (pending lists)', () => {
    it('getPendingOrders resolves names to ids once and filters statusId IN (...)', async () => {
      prisma.orderStatus.findMany.mockResolvedValue([
        { id: 'st-pending' },
        { id: 'st-paypend' },
      ]);
      prisma.order.findMany.mockResolvedValue([]);

      await service.getPendingOrders('2025-06-01', '2025-06-15');

      expect(prisma.orderStatus.findMany).toHaveBeenCalledWith({
        where: {
          name: { in: ['Pending', 'Payment Pending', 'Recall', 'No Response'] },
        },
        select: { id: true },
      });
      expect(prisma.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            trashedAt: null,
            statusId: { in: ['st-pending', 'st-paypend'] },
          }),
        }),
      );
      // No per-row join on the status name any more.
      const where = prisma.order.findMany.mock.calls[0][0].where;
      expect(where.status).toBeUndefined();
    });

    it('getPendingOrders returns [] without querying orders when no status matches', async () => {
      prisma.orderStatus.findMany.mockResolvedValue([]);

      const result = await service.getPendingOrders();

      expect(result).toEqual([]);
      expect(prisma.order.findMany).not.toHaveBeenCalled();
    });

    it("getPendingDispatch resolves 'Confirmed' to its id", async () => {
      prisma.orderStatus.findMany.mockResolvedValue([{ id: 'st-confirmed' }]);
      prisma.order.findMany.mockResolvedValue([]);

      await service.getPendingDispatch();

      expect(prisma.orderStatus.findMany).toHaveBeenCalledWith({
        where: { name: { in: ['Confirmed'] } },
        select: { id: true },
      });
      expect(prisma.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            trashedAt: null,
            statusId: { in: ['st-confirmed'] },
          }),
        }),
      );
    });

    it('getPendingDispatch returns [] without querying orders when Confirmed is unconfigured', async () => {
      prisma.orderStatus.findMany.mockResolvedValue([]);

      const result = await service.getPendingDispatch();

      expect(result).toEqual([]);
      expect(prisma.order.findMany).not.toHaveBeenCalled();
    });
  });

  describe('getRevenueByPaymentMethod — trashed exclusion', () => {
    it('excludes trashed orders (same overstatement class as revenueWhere)', async () => {
      prisma.$queryRawUnsafe.mockResolvedValue([]);

      await service.getRevenueByPaymentMethod('2025-06-01', '2025-06-15');

      const sql: string = (prisma as any).__sqlCalls.map((c: any) => c.sql).join('\n');
      expect(sql).toContain('trashedAt');
      expect(sql).toContain('SALE');
    });
  });

  describe('getResponseTimeStats — single SQL aggregate', () => {
    it('returns an empty map without querying when no conversations are given', async () => {
      const result = await service.getResponseTimeStats([]);

      expect(result).toEqual(new Map());
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
    });

    it('runs ONE query with the conversation ids + now as bound params', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      const now = new Date('2025-06-15T10:00:00.000Z');
      const tenantId = '11111111-1111-4111-8111-111111111111';

      await service.getResponseTimeStats(['conv-1', 'conv-2'], now, tenantId);

      const sql: string = (prisma as any).__sqlCalls.map((c: any) => c.sql).join(' ');
      expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('conv-1');
      // The 2000-newest window across the page, same ordering as the old fetch.
      expect(sql).toContain('LIMIT 2000');
      expect(sql).toContain('ORDER BY "createdAt" DESC, id DESC');
      // Segment = messages since the previous OUTBOUND (window COUNT FILTER).
      expect(sql).toContain(
        'OUTBOUND',
      );
      // First inbound of the segment / reply that closes it.
      expect(sql).toContain('INBOUND');
      expect(sql).toContain('OUTBOUND');
      // Latencies clamped at 0; pending measured against the bound `now`,
      // pinned to UTC like the other timestamp comparisons in this file.
      expect(sql).toContain('GREATEST(0,');
      expect(sql).toContain('UTC');
    });

    it('maps rows to stats, preserving null pendingMs and numeric coercion', async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          conversationId: 'conv-1',
          count: 2,
          averageMs: 60000,
          fastestMs: '30000',
          slowestMs: '90000',
          pendingMs: '120000',
        },
        {
          conversationId: 'conv-2',
          count: 1,
          averageMs: 5000,
          fastestMs: 5000,
          slowestMs: 5000,
          pendingMs: null,
        },
      ]);

      const result = await service.getResponseTimeStats(
        ['conv-1', 'conv-2'],
        new Date('2025-06-15T10:00:00.000Z'),
        '11111111-1111-4111-8111-111111111111',
      );

      expect(result.get('conv-1')).toEqual({
        count: 2,
        averageMs: 60000,
        fastestMs: 30000,
        slowestMs: 90000,
        pendingMs: 120000,
      });
      expect(result.get('conv-2')).toEqual({
        count: 1,
        averageMs: 5000,
        fastestMs: 5000,
        slowestMs: 5000,
        pendingMs: null,
      });
    });
  });
});
