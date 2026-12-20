import { MarginService, sortMarginRows } from './margin.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const CONFIG = {
  version: 1,
  minimumMarginPct: 30,
  safetyBufferPct: 10,
  vatMode: 'EXCLUSIVE',
  vatRatePct: null,
};

const CARD = {
  version: 1,
  entries: [{ meterKey: 'orders_per_month', unitCost: 2, mcSat: null }],
};

function tenantRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tenant-a',
    slug: 'loss-co',
    name: 'Loss Co',
    status: 'ACTIVE',
    planVersion: {
      id: 'pv-a',
      price: 500,
      pricing: {
        baseFee: { amount: 500, currency: 'BDT' },
        metering: { metric: 'orders_per_month', included: 0, ratePerUnit: 1, minimumMonthly: null },
        // Same priced limit as Healthy Co — but Loss Co has no max-held
        // snapshot, so it contributes 0 and is disclosed, not guessed.
        pricedLimits: [{ limitKey: 'staff_users', included: 10, unitPrice: 50 }],
      },
      plan: { name: 'Starter' },
    },
    subscription: null,
    ...overrides,
  };
}

function healthyRow() {
  return tenantRow({
    id: 'tenant-b',
    slug: 'healthy-co',
    name: 'Healthy Co',
    planVersion: {
      id: 'pv-b',
      price: 2000,
      pricing: {
        baseFee: { amount: 2000, currency: 'BDT' },
        metering: { metric: 'orders_per_month', included: 0, ratePerUnit: 5, minimumMonthly: null },
        pricedLimits: [{ limitKey: 'staff_users', included: 10, unitPrice: 50 }],
      },
      plan: { name: 'Growth' },
    },
  });
}

function usageRow(tenantId: string, metric: string, value: number, date = '2026-12-01T00:00:00.000Z') {
  return { tenantId, metric, value, date: new Date(date) };
}

function makeService(tenants: any[] = [tenantRow(), healthyRow()]) {
  const usage = [
    usageRow('tenant-a', 'orders_per_month', 1000),
    usageRow('tenant-b', 'orders_per_month', 100),
  ];
  const prisma: any = {
    tenant: {
      findMany: jest.fn(async ({ where }: any) => {
        if (where?.id) return tenants.filter((t) => t.id === where.id);
        return tenants;
      }),
    },
    heldLimitSnapshot: {
      findMany: jest.fn(async ({ where }: any = {}) =>
        where?.tenantId === 'tenant-b'
          ? [{ tenantId: 'tenant-b', limitKey: 'staff_users', held: 12, date: new Date() }]
          : [],
      ),
      findFirst: jest.fn(async ({ where }: any = {}) =>
        where?.tenantId === 'tenant-b'
          ? { tenantId: 'tenant-b', limitKey: 'staff_users', held: 12, date: new Date() }
          : null,
      ),
      aggregate: jest.fn(async ({ where }: any = {}) => ({
        _max: { held: where?.tenantId === 'tenant-b' ? 12 : null },
      })),
    },
    usageDaily: {
      findMany: jest.fn(async ({ where }: any) => {
        // Trend query filters on one metric; the fleet query has none.
        if (where?.metric === 'orders_per_month') {
          return usage.filter((u) => u.tenantId === where.tenantId);
        }
        return usage;
      }),
    },
  };
  const configs: any = { getEffectiveConfig: jest.fn().mockResolvedValue(CONFIG) };
  const rateCards: any = { getEffective: jest.fn().mockResolvedValue(CARD) };
  // Max-held: Healthy Co holds 12 extra staff users over its 10
  // included (fee 2 × ৳50 = ৳100); Loss Co has no snapshot (contributes 0).
  const maxHeld: any = {
    maxHeldForBilling: jest.fn(async (tenantId: string) =>
      tenantId === 'tenant-b' ? 12 : null,
    ),
  };
  const service = withActor(new MarginService(configs as any, rateCards as any, maxHeld as any, attachSqlFake(prisma) as any));
  return { service, prisma, configs, rateCards, maxHeld };
}

describe('MarginService.getDashboard', () => {
  it('orders loss-making tenants FIRST, then margin ascending', async () => {
    const { service } = makeService();
    const dashboard = await service.getDashboard(30);
    // Loss Co: revenue 500 + 1000×1 = 1500, cost 1000×2 = 2000 → −33.3%.
    // Healthy Co: revenue 2000 + 100×5 + priced-limit 100 = 2600, cost 100×2 = 200 → 92.3%.
    expect(dashboard.tenants[0].tenantName).toBe('Loss Co');
    expect(dashboard.tenants[0].marginPct).toBeCloseTo(-33.33, 1);
    expect(dashboard.tenants[1].tenantName).toBe('Healthy Co');
    expect(dashboard.summary.lossMakingCount).toBe(1);
    expect(dashboard.summary.totalRevenueBdt).toBe(4100);
    expect(dashboard.summary.totalCostBdt).toBe(2200);
    expect(dashboard.summary.fleetMarginPct).toBeCloseTo(46, 0);
  });

  it('includes priced-limit fees from max-held snapshots in revenue (2C)', async () => {
    const { service, maxHeld } = makeService();
    const dashboard = await service.getDashboard(30);
    const healthy = dashboard.tenants.find((t) => t.tenantId === 'tenant-b');
    // Healthy Co: base 2000 + 100×5 metered = 2500, plus the priced-limit
    // fee (12 held − 10 included) × ৳50 = ৳100 → 2600.
    expect(healthy!.revenueBdt).toBe(2600);
    expect(dashboard.summary.totalRevenueBdt).toBe(4100);
    // Max-held now reads in-tx from HeldLimitSnapshot.
    expect(maxHeld.maxHeldForBilling).not.toHaveBeenCalled();
    // Loss Co has the same priced limit but no snapshot: contributes 0
    // and is disclosed, never guessed.
    const loss = dashboard.tenants.find((t) => t.tenantId === 'tenant-a');
    expect(loss!.revenueBdt).toBe(1500);
    expect(dashboard.notes.join(' ')).toContain(
      '1 priced limit(s) had no max-held snapshot',
    );
  });

  it('puts CRITICAL alerts first (loss-making + margin breach + below-floor rate)', async () => {
    const { service } = makeService();
    const dashboard = await service.getDashboard(30);
    expect(dashboard.alerts[0].severity).toBe('CRITICAL');
    const kinds = dashboard.alerts.map((a) => a.kind);
    expect(kinds).toContain('LOSS_MAKING');
    expect(kinds).toContain('MARGIN_BREACH');
    // Floor = 2 ÷ (1−0.30) × 1.10 ≈ 3.14: Loss Co rate 1 is below it.
    expect(kinds).toContain('RATE_BELOW_FLOOR');
  });
});

describe('MarginService.getTenantCost', () => {
  it('shapes full per-meter detail, trend and the price-paid comparison', async () => {
    const { service } = makeService();
    const view = await service.getTenantCost('tenant-a', 30);
    expect(view.tenant.name).toBe('Loss Co');
    expect(view.meters).toEqual([
      expect.objectContaining({ meterKey: 'orders_per_month', used: 1000, unitCostBdt: 2, costBdt: 2000, priced: true }),
    ]);
    expect(view.trend).toEqual([
      { date: '2026-12-01', orders: 1000, costBdt: 2000 },
    ]);
    expect(view.pricePaid).toEqual(
      expect.objectContaining({
        baseFeeBdt: 500,
        meteredBillBdt: 1000,
        totalRevenueBdt: 1500,
        totalCostBdt: 2000,
        marginPct: expect.closeTo(-33.33, 1),
      }),
    );
  });
});

describe('MarginService.simulate (what-if)', () => {
  it('recomputes fleet margin for a proposed rate and clears the below-floor flag', async () => {
    const { service } = makeService();
    const result = await service.simulate({
      planChanges: [{ planVersionId: 'pv-a', ratePerUnitBdt: 20 }],
    });
    expect(result.before.fleetMarginPct).toBeCloseTo(46, 0);
    // After: Loss Co revenue 500 + 1000×20 = 20500, cost 2000 → margin ≈ 90%.
    expect(result.after.fleetMarginPct).toBeGreaterThan(result.before.fleetMarginPct!);
    const lossCo = result.tenants.find((t) => t.tenantName === 'Loss Co')!;
    expect(lossCo.afterMarginPct).toBeCloseTo(90.24, 1);
    expect(lossCo.belowFloor).toBe(false);
    expect(result.belowFloorPlans).toEqual([]);
  });

  it('flags a proposed rate that stays below the floor', async () => {
    const { service } = makeService();
    const result = await service.simulate({
      planChanges: [{ planVersionId: 'pv-a', ratePerUnitBdt: 2 }],
    });
    expect(result.belowFloorPlans).toEqual([
      expect.objectContaining({ planVersionId: 'pv-a', rateBdt: 2 }),
    ]);
  });
});

describe('MarginService.floorCheck', () => {
  it('returns a FAIL proof below the floor and PASS above it', async () => {
    const { service } = makeService();
    const fail = await service.floorCheck({ kind: 'rate', priceOrRateBdt: 1 });
    expect(fail.result).toBe('FAIL');
    expect(fail.floorBdt).toBeCloseTo(3.14, 2);
    const pass = await service.floorCheck({ kind: 'rate', priceOrRateBdt: 5 });
    expect(pass.result).toBe('PASS');
  });

  it('checks a base fee against its included units', async () => {
    const { service } = makeService();
    // 100 included orders × floor 3.14 ≈ 314 required; fee 100 fails.
    const proof = await service.floorCheck({ kind: 'baseFee', priceOrRateBdt: 100, includedUnits: 100 });
    expect(proof.result).toBe('FAIL');
  });
});

describe('MarginService exports', () => {
  it('exports CSV with loss-makers first and a fleet footer', async () => {
    const { service } = makeService();
    const csv = await service.exportCsv(30);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe(
      '# EXAMPLE figures - not measured yet (G5). Do not quote as real.',
    );
    expect(lines[2]).toBe('tenant,plan,revenue_bdt,cost_bdt,margin_pct,loss_making');
    expect(lines[3]).toContain('Loss Co');
    expect(lines[lines.length - 1]).toMatch(/^FLEET,,4100,2200,/);
  });

  it('neutralises formula injection in tenant/plan names, keeps numeric margin', async () => {
    const evil = tenantRow({
      name: '=2+5+cmd',
      planVersion: {
        id: 'pv-a',
        price: 500,
        pricing: {
          baseFee: { amount: 500, currency: 'BDT' },
          metering: { metric: 'orders_per_month', included: 0, ratePerUnit: 1, minimumMonthly: null },
          pricedLimits: [{ limitKey: 'staff_users', included: 10, unitPrice: 50 }],
        },
        plan: { name: '@SUM(1+1)' },
      },
    });
    const { service } = makeService([evil, healthyRow()]);
    const csv = await service.exportCsv(30);
    expect(csv).toContain("'=2+5+cmd");
    expect(csv).toContain("'@SUM(1+1)");
    // Negative margin stays a bare number, not apostrophe-prefixed text.
    expect(csv).toMatch(/,-\d/);
    expect(csv).not.toContain("'-");
  });

  it('exports a PDF starting with the %PDF header', async () => {
    const { service } = makeService();
    const pdf = await service.exportPdf(30);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(200);
  });
});

describe('sortMarginRows', () => {
  it('loss-makers first, then margin ascending, unknown last', () => {
    const rows: any[] = [
      { tenantName: 'b', lossMaking: false, marginPct: 10 },
      { tenantName: 'c', lossMaking: false, marginPct: null },
      { tenantName: 'a', lossMaking: true, marginPct: -5 },
    ];
    expect(sortMarginRows(rows).map((r) => r.tenantName)).toEqual(['a', 'b', 'c']);
  });
});
