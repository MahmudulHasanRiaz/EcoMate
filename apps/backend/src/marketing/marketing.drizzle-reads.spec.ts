import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { MarketingAnalysisService } from './marketing-analysis.service';
import { MarketingAttributionService } from './marketing-attribution.service';
import { MarketingEntitiesService } from './marketing-entities.service';
import { MarketingFundingService } from './marketing-funding.service';
import { MarketingSnapshotService } from './marketing-snapshot.service';
import { MarketingConsumptionService } from './marketing-consumption.service';
import {
  toNullablePrismaDecimal,
  toPrismaDecimal,
} from './marketing-drizzle.repository';

/**
 * Dual-path read tests (packet10, products pattern). Selection
 * goes through the closure-flag system only ('marketing.reads');
 * these tests build a real ClosureFlagsService from env objects
 * so the matrix below is the production selection logic, not a
 * stub.
 *
 * Scope under test (28 Prisma sites): analysis reporting reads
 * (kpis, campaignPerformance, periodOverview, profitability,
 * fundingPnL, intelligence), attribution lists, entities
 * spendByLevel, snapshot summary, funding summary. Every write
 * (asserted via funding confirm) and every secret-bearing /
 * write-closure read stays on Prisma even with the closure
 * enabled.
 *
 * 'marketing.reads' is NOT in the shipped registry yet — its
 * registry entry and env companions land in the packet10
 * integration packet, which this batch must not touch. Every
 * test therefore passes an injected registry containing the
 * key; there is deliberately no real-shipped-registry test.
 * Fakes only for Prisma/DatabaseService: these prove flag
 * selection, SQL/parameter shape and row shape logic — they
 * are NOT golden/equivalence proof against a real DB (DEC-22);
 * that must pass before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const REGISTERED = {
  'marketing.reads': {
    owner: 'drizzle-migration',
    description:
      'Marketing module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the marketing Prisma read path at L3.',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'marketing.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

function makeAnalysisPrisma() {
  return {
    marketingCampaignInsight: {
      aggregate: jest.fn().mockResolvedValue({
        _sum: {
          spend: new Prisma.Decimal('100'),
          impressions: 10,
          clicks: 2,
          purchases: 1,
          purchaseValue: new Prisma.Decimal('500'),
        },
      }),
    },
    order: {
      aggregate: jest.fn().mockResolvedValue({
        _count: 3,
        _sum: { total: new Prisma.Decimal('900') },
      }),
    },
    marketingCostAllocation: {
      aggregate: jest.fn().mockResolvedValue({
        _sum: { allocatedCost: new Prisma.Decimal('250') },
      }),
    },
  };
}

describe('Decimal mapping (exact, no float, null stays null)', () => {
  it('toPrismaDecimal refuses non-string money (float guard)', () => {
    expect(() => toPrismaDecimal(10.5)).toThrow(/non-string/);
    expect(toPrismaDecimal('10.50').toString()).toBe('10.5');
    expect(JSON.stringify(toPrismaDecimal('1200.00'))).toBe('"1200"');
  });

  it('nullable Decimal maps SQL NULL to null, never Decimal(0)', () => {
    expect(toNullablePrismaDecimal(null)).toBeNull();
    expect(toNullablePrismaDecimal(undefined)).toBeNull();
    expect(toNullablePrismaDecimal('0.00')?.toString()).toBe('0');
  });
});

describe('Flag selection (fail-to-Prisma matrix)', () => {
  it('flag off: kpis serves Prisma, database never touched', async () => {
    const prisma = makeAnalysisPrisma();
    const { database, withTenant } = makeDatabase();
    const svc = new MarketingAnalysisService(
      prisma as never,
      {} as never,
      database as never,
      makeFlags({}),
    );
    const result = await inTenant(() =>
      svc.kpis('2026-12-01', '2026-12-02'),
    );
    expect(prisma.marketingCampaignInsight.aggregate).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
    expect(result.platform.spend).toBe(100);
    expect(result.store.orders).toBe(3);
  });

  it('master switch off: closure listed but Prisma serves', async () => {
    const prisma = makeAnalysisPrisma();
    const { database, withTenant } = makeDatabase();
    const svc = new MarketingAnalysisService(
      prisma as never,
      {} as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURES: 'marketing.reads' }),
    );
    await inTenant(() => svc.kpis('2026-12-01', '2026-12-02'));
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort mismatch: Prisma serves; cohort match: Drizzle serves', async () => {
    const prisma = makeAnalysisPrisma();
    const { database, withTenant } = makeDatabase([
      [
        {
          spend: '100.0000',
          impressions: '10',
          clicks: '2',
          purchases: '1',
          purchaseValue: '500.0000',
        },
      ],
      [{ count: '3', total: '900.00' }],
      [{ allocatedCost: '250.00' }],
    ]);
    const cohortFlags = makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'marketing.reads',
      DRIZZLE_CLOSURE_MARKETING_READS_TENANTS: OTHER_TENANT_ID,
    });
    const svc = new MarketingAnalysisService(
      prisma as never,
      {} as never,
      database as never,
      cohortFlags,
    );
    await inTenant(() => svc.kpis('2026-12-01', '2026-12-02'));
    expect(withTenant).not.toHaveBeenCalled();

    const svc2 = new MarketingAnalysisService(
      makeAnalysisPrisma() as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      svc2.kpis('2026-12-01', '2026-12-02'),
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(TENANT_ID);
    expect(withTenant.mock.calls[0][2]).toEqual({
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(result.platform.spend).toBe(100);
    expect(result.store.revenue).toBe(900);
    expect(result.store.marketingCost).toBe(250);
  });

  it('enabled but DatabaseService unwired throws, never silent Prisma', async () => {
    const svc = new MarketingAnalysisService(
      makeAnalysisPrisma() as never,
      {} as never,
      undefined,
      enabledFlags(),
    );
    await expect(
      inTenant(() => svc.kpis('2026-12-01', '2026-12-02')),
    ).rejects.toThrow(/not wired into MarketingModule/);
  });

  it('write stays on Prisma even with closure enabled (funding confirm)', async () => {
    const prisma = {
      marketingFundingEntry: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'f1', status: 'draft' }),
        update: jest
          .fn()
          .mockResolvedValue({ id: 'f1', status: 'confirmed' }),
      },
      marketingAuditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new MarketingFundingService(
      prisma as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() => svc.confirm('f1', 'user-1'));
    expect(result.status).toBe('confirmed');
    expect(prisma.marketingFundingEntry.update).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
});

describe('Analysis reads (Drizzle path)', () => {
  it('kpis SQL is tenant-scoped, parameterized, secret-free', async () => {
    const { database, query } = makeDatabase([
      [
        {
          spend: null,
          impressions: null,
          clicks: null,
          purchases: null,
          purchaseValue: null,
        },
      ],
      [{ count: '0', total: null }],
      [{ allocatedCost: null }],
    ]);
    const svc = new MarketingAnalysisService(
      makeAnalysisPrisma() as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      svc.kpis('2026-12-01', '2026-12-02'),
    );
    // Aggregate over zero rows: null sums read as 0 in the service.
    expect(result.platform.spend).toBe(0);
    expect(result.platform.roas).toBeNull();
    expect(query).toHaveBeenCalledTimes(3);
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect(sql).not.toMatch(/accessToken|refreshToken|sql\.raw/);
      expect((params as unknown[])[0]).toBe(TENANT_ID);
    }
  });

  it('campaignPerformance: missing campaign throws identical 404', async () => {
    const { database, query } = makeDatabase([[]]);
    const svc = new MarketingAnalysisService(
      {} as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    await expect(
      inTenant(() => svc.campaignPerformance('nope')),
    ).rejects.toBeInstanceOf(NotFoundException);
    // Aggregates skipped on missing campaign, as on Prisma path.
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('campaignPerformance: verdict math shared, Decimal sums exact', async () => {
    const { database } = makeDatabase([
      [{ id: 'c1', name: 'Eid', status: 'ACTIVE' }],
      [
        {
          spend: '1000.0000',
          impressions: '5000',
          clicks: '100',
          purchases: '10',
          purchaseValue: '8000.0000',
        },
      ],
      [{ calculatedCost: '1200.00', consumedAmount: '1000.0000' }],
      [{ count: '10', total: '8000.00' }],
    ]);
    const svc = new MarketingAnalysisService(
      {} as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      svc.campaignPerformance('c1', '2026-12-01', '2026-12-02'),
    );
    expect(result.campaign).toEqual({
      id: 'c1',
      name: 'Eid',
      status: 'ACTIVE',
    });
    expect(result.verdict).toBe('profitable');
    expect(result.store.marketingCost).toBe(1200);
    expect(result.store.profit).toBe(6800);
  });

  it('periodOverview: @db.Date rebuilt as UTC midnight, buckets shared', async () => {
    const { database } = makeDatabase([
      [
        {
          date: '2026-12-01',
          spend: '100.0000',
          revenue: '900.00',
          marketingCost: '250.00',
          profit: '650.00',
          orders: 3,
        },
      ],
    ]);
    const svc = new MarketingAnalysisService(
      {} as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      svc.periodOverview('2026-12-01', '2026-12-01', 'day'),
    );
    expect(result.current.spend).toBe(100);
    expect(result.series[0].date).toBe('2026-12-01');
  });

  it('profitability + fundingPnL shapes', async () => {
    const { database } = makeDatabase([
      [{ count: '3', total: '900.00' }],
      [{ allocatedCost: '250.00' }],
      [{ spend: '100.0000', purchases: '1', purchaseValue: '500.0000' }],
    ]);
    const svc = new MarketingAnalysisService(
      {} as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    const prof = await inTenant(() =>
      svc.profitability('2026-12-01', '2026-12-02'),
    );
    expect(prof.storeRevenue).toBe(900);
    expect(prof.grossProfit).toBe(650);
    expect(prof.attributedOrders).toBe(3);

    const db2 = makeDatabase([
      [
        {
          id: 'je1',
          entryNo: 'JE-1',
          entryDate: CREATED,
          description: 'Funding',
          totalDebit: '5000.00',
        },
      ],
    ]);
    const svc2 = new MarketingAnalysisService(
      {} as never,
      {} as never,
      db2.database as never,
      enabledFlags(),
    );
    const pnl = await inTenant(() =>
      svc2.fundingPnL('2026-12-01', '2026-12-02'),
    );
    expect(pnl.total).toBe(5000);
    expect(pnl.entries[0].entryDate).toEqual(CREATED);
    expect(db2.query.mock.calls[0][0]).toContain('starts_with');
    expect(db2.query.mock.calls[0][1]).toContain('FUND-');
  });

  it('intelligence: parent-first items/productCosts attach exactly', async () => {
    const { database, query } = makeDatabase([
      [
        {
          id: 'oa1',
          method: 'utm',
          confidence: 80,
          orderId: 'o1',
          orderCreatedAt: CREATED,
          orderTotal: '900.00',
        },
      ],
      [
        {
          id: 'oi1',
          orderId: 'o1',
          quantity: 2,
          price: '450.00',
          product__id: 'p1',
          product__name: 'Panjabi',
        },
        {
          id: 'oi2',
          orderId: 'o1',
          quantity: 1,
          price: '0.00',
          product__id: null,
          product__name: null,
        },
      ],
      [{ id: 'a1', calculatedAt: CREATED, allocatedCost: '250.00' }],
      [
        {
          allocationId: 'a1',
          orderItemId: 'oi1',
          marketingCost: '250.00',
        },
      ],
      [{ purchases: '1' }],
    ]);
    const svc = new MarketingAnalysisService(
      {} as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      svc.intelligence('2026-12-01', '2026-12-02'),
    );
    expect(result.attributionConfidence).toEqual({
      avg: 80,
      byMethod: { utm: 1 },
    });
    expect(result.productProfitTrend[0]).toMatchObject({
      productId: 'p1',
      revenue: 900,
      cost: 250,
      profit: 650,
    });
    expect(query).toHaveBeenCalledTimes(5);
    for (const [sql] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
    }
  });
});

describe('Attribution lists (Drizzle path)', () => {
  it('listSessions: exact row shape, null campaign, attributions attach', async () => {
    const { database } = makeDatabase([
      [
        {
          tenantId: TENANT_ID,
          id: 's1',
          visitorId: 'v1',
          sessionToken: 'tok1',
          fbclid: null,
          clickId: 'clk1',
          utmSource: 'facebook',
          utmMedium: null,
          utmCampaign: 'eid',
          utmContent: null,
          utmTerm: null,
          referrer: null,
          landingUrl: null,
          campaignId: null,
          adSetId: null,
          adId: null,
          ip: null,
          userAgent: null,
          startedAt: CREATED,
          endedAt: null,
          createdAt: CREATED,
          updatedAt: CREATED,
          campaign__id: null,
          campaign__name: null,
        },
      ],
      [{ total: '1' }],
      [{ sessionId: 's1', orderId: 'o1' }],
    ]);
    const svc = new MarketingAttributionService(
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() => svc.listSessions(1, 20, 'eid'));
    expect(result.total).toBe(1);
    expect(result.totalPages).toBe(1);
    const row = result.data[0] as Record<string, unknown>;
    expect(Object.keys(row)).toEqual([
      'tenantId',
      'id',
      'visitorId',
      'sessionToken',
      'fbclid',
      'clickId',
      'utmSource',
      'utmMedium',
      'utmCampaign',
      'utmContent',
      'utmTerm',
      'referrer',
      'landingUrl',
      'campaignId',
      'adSetId',
      'adId',
      'ip',
      'userAgent',
      'startedAt',
      'endedAt',
      'createdAt',
      'updatedAt',
      'campaign',
      'orderAttributions',
    ]);
    expect(row.campaign).toBeNull();
    expect(row.orderAttributions).toEqual([{ orderId: 'o1' }]);
    expect(row.endedAt).toBeNull();
  });

  it('listAttributions: Decimal order total, enum method, null campaign', async () => {
    const { database } = makeDatabase([
      [
        {
          tenantId: TENANT_ID,
          id: 'oa1',
          orderId: 'o1',
          sessionId: null,
          campaignId: null,
          adSetId: null,
          adId: null,
          confidence: 80,
          method: 'utm',
          explanation: null,
          attributionVersion: 1,
          attributedAt: CREATED,
          updatedAt: CREATED,
          order__id: 'o1',
          order__displayId: 'ORD-1',
          order__total: '900.00',
          order__createdAt: CREATED,
          campaign__id: null,
          campaign__name: null,
        },
      ],
      [{ total: '1' }],
    ]);
    const svc = new MarketingAttributionService(
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() => svc.listAttributions(1, 20));
    const row = result.data[0] as {
      method: string;
      campaign: unknown;
      order: { total: Prisma.Decimal };
    };
    expect(row.method).toBe('utm');
    expect(row.campaign).toBeNull();
    expect(row.order.total).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify(row.order.total)).toBe('"900"');
  });
});

describe('Entities spend / snapshot / funding summary (Drizzle path)', () => {
  it('spendByLevel adset + adAccount filter joins tenant-scoped', async () => {
    const { database, query } = makeDatabase([
      [
        {
          entityId: 'as1',
          spend: '100.0000',
          impressions: '10',
          clicks: '2',
          purchases: '1',
          purchaseValue: '500.0000',
        },
      ],
      [{ id: 'as1', name: 'AdSet One' }],
      [
        {
          entityId: 'as1',
          productId: 'p1',
          source: 'manual',
          productName: 'Panjabi',
        },
      ],
    ]);
    const svc = new MarketingEntitiesService(
      {} as never,
      {} as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      svc.spendByLevel('adset', '2026-12-01', '2026-12-02', 'acc1'),
    );
    expect(result.rows[0]).toEqual({
      entityId: 'as1',
      name: 'AdSet One',
      spend: 100,
      impressions: 10,
      clicks: 2,
      purchases: 1,
      purchaseValue: 500,
      products: [
        { productId: 'p1', productName: 'Panjabi', source: 'manual' },
      ],
    });
    expect(result.totalSpend).toBe(100);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('"MarketingAdSetInsight"');
    expect(sql).toContain('e."adAccountId" = $2');
    expect(params).toContain('acc1');
    for (const [q] of query.mock.calls) {
      expect(q).not.toMatch(/accessToken|refreshToken/);
    }
  });

  it('spendByLevel empty group: no name/assignment queries', async () => {
    const { database, query } = makeDatabase([[]]);
    const svc = new MarketingEntitiesService(
      {} as never,
      {} as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() => svc.spendByLevel('campaign'));
    expect(result.rows).toEqual([]);
    expect(result.totalSpend).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('productSnapshotSummary aggregates stored rows', async () => {
    const { database } = makeDatabase([
      [
        {
          productId: 'p1',
          spend: '100.0000',
          revenue: '900.00',
          cost: '250.00',
          profit: '650.00',
          orders: 3,
          quantity: 4,
        },
      ],
    ]);
    const svc = new MarketingSnapshotService(
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      svc.productSnapshotSummary('2026-12-01', '2026-12-02'),
    );
    expect(result.data[0]).toMatchObject({
      productId: 'p1',
      spend: 100,
      revenue: 900,
      profit: 650,
      orders: 3,
    });
  });

  it('funding summary: groupBy sums + account name, null-safe', async () => {
    const { database } = makeDatabase([
      [
        {
          adAccountId: 'acc1',
          remainingAmount: '50.0000',
          receivedAmount: '100.0000',
          consumedAmount: '50.0000',
        },
        {
          adAccountId: 'acc-gone',
          remainingAmount: null,
          receivedAmount: null,
          consumedAmount: null,
        },
      ],
      [{ id: 'acc1', name: 'Main Account' }],
    ]);
    const svc = new MarketingFundingService(
      {} as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() => svc.summary());
    expect(result).toEqual([
      {
        adAccountId: 'acc1',
        adAccountName: 'Main Account',
        remainingAmount: 50,
        receivedAmount: 100,
        consumedAmount: 50,
      },
      {
        adAccountId: 'acc-gone',
        adAccountName: null,
        remainingAmount: 0,
        receivedAmount: 0,
        consumedAmount: 0,
      },
    ]);
  });
});

describe('Packet15 consumption totals (Drizzle path)', () => {
  it('totalConsumed unfiltered: tenant-scoped SUM ::text, Decimal exact', async () => {
    const { database, withTenant, query } = makeDatabase([
      [{ consumedAmount: '1234.5000', calculatedCost: '98765.43' }],
    ]);
    const prisma = { marketingConsumption: { aggregate: jest.fn() } };
    const svc = new MarketingConsumptionService(
      prisma as never,
      {} as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() => svc.totalConsumed());
    expect(result._sum.consumedAmount?.toString()).toBe('1234.5');
    expect(result._sum.calculatedCost?.toString()).toBe('98765.43');
    expect(prisma.marketingConsumption.aggregate).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(
      TENANT_ID,
      expect.any(Function),
      expect.objectContaining({ accessMode: 'read-only' }),
    );
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('tenant_id = $1');
    expect(sql).toContain('::text');
    expect(params).toEqual([TENANT_ID]);
  });

  it('totalConsumed by adAccount: ledger join tenant-scoped both sides, zero rows -> null sums', async () => {
    const { database, query } = makeDatabase([
      [{ consumedAmount: null, calculatedCost: null }],
    ]);
    const svc = new MarketingConsumptionService(
      {} as never,
      {} as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() => svc.totalConsumed('acc1'));
    expect(result._sum).toEqual({
      consumedAmount: null,
      calculatedCost: null,
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('"MarketingFundingLedger"');
    expect(sql).toContain('l.tenant_id = $1');
    expect(sql).toContain('c.tenant_id = $1');
    expect(params).toEqual([TENANT_ID, 'acc1']);
  });

  it('flag off: totalConsumed serves Prisma, database never touched', async () => {
    const { database, withTenant } = makeDatabase();
    const prisma = {
      marketingConsumption: {
        aggregate: jest.fn().mockResolvedValue({
          _sum: {
            consumedAmount: new Prisma.Decimal('1'),
            calculatedCost: new Prisma.Decimal('2'),
          },
        }),
      },
    };
    const svc = new MarketingConsumptionService(
      prisma as never,
      {} as never,
      undefined,
      database as never,
      makeFlags({}),
    );
    const result = await inTenant(() => svc.totalConsumed('acc1'));
    expect(result._sum.consumedAmount?.toString()).toBe('1');
    expect(withTenant).not.toHaveBeenCalled();
  });
});
