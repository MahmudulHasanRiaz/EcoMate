import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../../database/database.module';
installTenantContext();
/**
 * Rollup refresh service tests (Chunk 1, Piece E).
 *
 * Mocked-Prisma tests for the service shell: whole-day delete +
 * re-insert, idempotent re-runs, channel resolution, backfill day
 * enumeration + resume, refreshOrder day discovery. The derivation
 * itself is proven by rollup-derive.spec.ts (computePnl footing);
 * these tests prove the service writes what the derivation produces.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  AnalyticsDailyRollupRefreshService,
  resolveRollupChannel,
} from '../rollup-refresh.service';

const TENANT = '11111111-1111-4111-8111-111111111111';

function prismaOrder(overrides: Record<string, any> = {}): any {
  return {
    id: 'order-1',
    total: 1000,
    subtotal: 1000,
    shippingCharge: 0,
    discount: 0,
    discountType: 'flat',
    channel: 'WEBSITE',
    salesChannel: null,
    statusId: 'st-delivered', status: { id: 'st-delivered', name: 'Delivered' }, statusName: 'Delivered',
    timeline: [{ status: 'Delivered', timestamp: '2026-09-10T10:00:00+06:00' }],
    createdAt: new Date('2026-09-01T10:00:00+06:00'),
    updatedAt: new Date('2026-09-10T10:00:00+06:00'),
    paymentOptionType: 'FULL_PAYMENT',
    customerId: null,
    customerPhone: null,
    guestPhone: null,
    shippingCost: null,
    shippingCostSource: null,
    items: [
      {
        productId: 'p-1',
        variantId: null,
        price: 1000,
        quantity: 1,
        costSnapshot: 600,
        costType: 'actual',
        isManual: false,
        manualName: null,
        addonAmount: 0,
        addonCostAmount: 0,
      },
    ],
    payments: [],
    refunds: [],
    returns: [],
    dispatches: [],
    ...overrides,
  };
}

describe('AnalyticsDailyRollupRefreshService', () => {
  let service: AnalyticsDailyRollupRefreshService;
  let mockPrisma: any;
  let fullOrders: any[];

  beforeEach(async () => {
    fullOrders = [prismaOrder()];
    mockPrisma = {
      order: {
        findMany: jest.fn(async (args: any) => {
          // id-only candidate probes vs the full-shape load.
          if (args?.select && !args.select.items) {
            if (args.where?.revenueDate) return [{ id: 'order-1' }];
            return [];
          }
          return fullOrders;
        }),
        aggregate: jest.fn(async () => ({
          _min: {
            revenueDate: new Date('2026-09-01T10:00:00+06:00'),
            createdAt: new Date('2026-08-20T10:00:00+06:00'),
          },
        })),
      },
      orderStatus: { findMany: jest.fn(async () => [{ id: 'st-delivered', name: 'Delivered' }]), findFirst: jest.fn(async () => ({ id: 'st-delivered', name: 'Delivered' })) },
      payment: { findMany: jest.fn(async () => []) },
      refund: { findMany: jest.fn(async () => []) },
      return: { findMany: jest.fn(async () => []) },
      analyticsDailyRollup: {
        deleteMany: jest.fn(async () => ({ count: 1 })),
        createMany: jest.fn(async () => ({ count: 1 })),
        create: jest.fn(async ({ data }: any) => ({ id: 'r1', ...data })),
        findMany: jest.fn(async () => [{ date: '2026-09-10', minDate: '2026-09-10', maxDate: '2026-09-10', total: 1 }]),
      },
      $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnalyticsDailyRollupRefreshService,
        ...(() => { const __p = attachSqlFake(mockPrisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
      ],
    }).compile();
    service = module.get(AnalyticsDailyRollupRefreshService);
  });

  it('refreshDay deletes the whole day then inserts derived rows', async () => {
    const r = await service.refreshDay(TENANT, '2026-09-10');
    expect(r).toEqual({ dayKey: '2026-09-10', rowsWritten: 1 });
    expect(mockPrisma.analyticsDailyRollup.deleteMany).toHaveBeenCalledWith({
      where: { date: '2026-09-10' },
    });
    expect(mockPrisma.analyticsDailyRollup.create).toHaveBeenCalledTimes(1);
    const data = [mockPrisma.analyticsDailyRollup.create.mock.calls[0][0].data];
    expect(data).toHaveLength(1);
    expect(data[0].status).toBe('Delivered');
    expect(data[0].channel).toBe('WEBSITE');
    // Money lands as Prisma.Decimal (2dp), not float.
    expect(Number(data[0].grossSales).toFixed(2)).toBe('1000.00');
    expect(data[0].recognisedOrders).toBe(1);
  });

  it('refreshDay is idempotent: a re-run writes identical rows', async () => {
    await service.refreshDay(TENANT, '2026-09-10');
    const strip = (rows: any[]) => rows.map(({ id, ...rest }: any) => rest);
    const first = JSON.stringify(
      strip([mockPrisma.analyticsDailyRollup.create.mock.calls[0][0].data]),
    );
    jest.clearAllMocks();
    mockPrisma.$transaction = jest.fn(async (cb: any) => cb(mockPrisma));
    await service.refreshDay(TENANT, '2026-09-10');
    const second = JSON.stringify(
      strip([mockPrisma.analyticsDailyRollup.create.mock.calls[0][0].data]),
    );
    expect(second).toBe(first);
  });

  it('refreshDay on an empty day deletes but does not insert', async () => {
    fullOrders = [];
    mockPrisma.order.findMany = jest.fn(async () => []);
    await service.refreshDay(TENANT, '2026-09-10');
    expect(mockPrisma.analyticsDailyRollup.deleteMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.analyticsDailyRollup.create).not.toHaveBeenCalled();
  });

  it('resolves channels: canonical wins, legacy maps, unknown stays UNKNOWN', () => {
    expect(resolveRollupChannel({ channel: 'POS', salesChannel: 'WEBSITE' })).toBe('POS');
    expect(resolveRollupChannel({ channel: null, salesChannel: 'FACEBOOK' })).toBe('MESSAGING');
    expect(resolveRollupChannel({ channel: null, salesChannel: 'WEBSITE' })).toBe('WEBSITE');
    expect(resolveRollupChannel({ channel: null, salesChannel: 'WALK_IN' })).toBe('WALK_IN');
    expect(resolveRollupChannel({ channel: null, salesChannel: null })).toBe('UNKNOWN');
  });

  it('backfill enumerates from the earliest order day and is resumable', async () => {
    const r = await service.backfillTenant(TENANT, { toDay: '2026-09-10' });
    // min(createdAt) Aug 20 < min(revenueDate) Sep 1: backfill starts Aug 20.
    expect(r.fromDay).toBe('2026-08-20');
    expect(r.toDay).toBe('2026-09-10');
    expect(r.days).toBe(22); // Aug 20 .. Sep 10 inclusive
    expect(mockPrisma.analyticsDailyRollup.deleteMany).toHaveBeenCalledTimes(22);

    jest.clearAllMocks();
    mockPrisma.$transaction = jest.fn(async (cb: any) => cb(mockPrisma));
    const resumed = await service.backfillTenant(TENANT, {
      fromDay: '2026-09-09',
      toDay: '2026-09-10',
    });
    expect(resumed.days).toBe(2);
    expect(resumed.fromDay).toBe('2026-09-09');
  });

  it('refreshOrder re-derives every day the order touches', async () => {
    const r = await service.refreshOrder(TENANT, 'order-1');
    // Recognition Sep 10 + created Sep 1.
    expect(r.dayKeys).toEqual(['2026-09-01', '2026-09-10']);
    expect(r.days).toBe(2);
  });

  it('refreshRecent covers the trailing window ending today', async () => {
    const r = await service.refreshRecent(TENANT, 2);
    expect(r.days).toBe(2);
    expect(r.dayKeys).toHaveLength(2);
  });

  it('coverageReport spans full history and reports missing days honestly', async () => {
    mockPrisma.analyticsDailyRollup.groupBy = jest.fn(async () => [
      { date: new Date(Date.UTC(2026, 8, 10)) },
    ]);
    mockPrisma.analyticsDailyRollup.aggregate = jest.fn(async () => ({
      minDate: '2026-09-10', maxDate: '2026-09-10', total: 1,
      _min: { date: new Date(Date.UTC(2026, 8, 10)) },
      _max: { date: new Date(Date.UTC(2026, 8, 10)) },
      _count: { _all: 1 },
    }));
    // Defaults: earliest order day (Aug 20) → toDay override Sep 10.
    const r = await service.coverageReport(TENANT, { toDay: '2026-09-10' });
    expect(r.fromDay).toBe('2026-08-20');
    expect(r.toDay).toBe('2026-09-10');
    expect(r.totalDays).toBe(22);
    expect(r.daysWithRows).toBe(1);
    expect(r.missingDays).toHaveLength(21);
    expect(r.missingDays).not.toContain('2026-09-10');
    // Missing days are reported, never claimed as covered/zero.
    expect(r.fullyCovered).toBe(false);
    expect(r.earliestRollupDay).toBe('2026-09-10');
    expect(r.latestRollupDay).toBe('2026-09-10');
    expect(r.totalRows).toBe(1);
  });

  it('coverageReport on an empty table reports no rollup days', async () => {
    mockPrisma.analyticsDailyRollup.groupBy = jest.fn(async () => []);
    mockPrisma.analyticsDailyRollup.findMany = jest.fn(async () => [{ date: null, minDate: null, maxDate: null, total: 0 }]);
    mockPrisma.analyticsDailyRollup.aggregate = jest.fn(async () => ({
      minDate: null, maxDate: null, total: 0,
      _min: { date: null },
      _max: { date: null },
      _count: { _all: 0 },
    }));
    const r = await service.coverageReport(TENANT, {
      fromDay: '2026-09-09',
      toDay: '2026-09-10',
    });
    expect(r.totalDays).toBe(2);
    expect(r.daysWithRows).toBe(0);
    expect(r.missingDays).toEqual(['2026-09-09', '2026-09-10']);
    expect(r.fullyCovered).toBe(false);
    expect(r.earliestRollupDay).toBeNull();
    expect(r.latestRollupDay).toBeNull();
    expect(r.totalRows).toBe(0);
  });

  it('does not start the scheduler when disabled', async () => {
    process.env.ANALYTICS_ROLLUP_REFRESH_ENABLED = 'false';
    try {
      const disabled = new AnalyticsDailyRollupRefreshService(attachSqlFake(mockPrisma as unknown as PrismaService), undefined, undefined, attachSqlFake(mockPrisma as unknown as PrismaService) as never);
      await disabled.start();
      expect((disabled as any).timer).toBeNull();
    } finally {
      delete process.env.ANALYTICS_ROLLUP_REFRESH_ENABLED;
    }
  });
});
