import {
  runCascade,
  type CascadePlanVersion,
  type CascadeReport,
} from './commercial-config.cascade';

const NEW_CONFIG = {
  version: 2,
  minimumMarginPct: 30,
  safetyBufferPct: 10,
  vatMode: 'EXCLUSIVE' as const,
  vatRatePct: null,
  configChangeGraceDays: 7,
};

const OLD_CONFIG = {
  ...NEW_CONFIG,
  version: 1,
  minimumMarginPct: 20,
  safetyBufferPct: 5,
};

const RATE_CARD = {
  version: 1,
  source: 'ASSUMPTION',
  entries: [
    {
      meterKey: 'orders_per_month',
      unitCostBdt: 0.5,
      mcSatBdt: null,
      bindingPool: undefined,
      utilisationBand: undefined,
      utilisationPct: null,
    },
  ],
};

function plan(
  overrides: Partial<CascadePlanVersion> = {},
): CascadePlanVersion {
  return {
    id: 'pv-1',
    planSlug: 'growth',
    version: 1,
    priceBdt: 100,
    pricing: {
      pricingVersion: 1,
      baseFee: { amount: 100, currency: 'BDT' },
      metering: {
        metric: 'orders_per_month',
        included: 100,
        ratePerUnit: 2.3,
        minimumMonthly: null,
      },
    },
    subscriberCount: 12,
    ...overrides,
  };
}

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    oldConfig: OLD_CONFIG,
    newConfig: NEW_CONFIG,
    rateCard: RATE_CARD,
    planVersions: [plan()],
    overrides: [],
    runType: 'PREVIEW' as const,
    generatedById: 'op-1',
    effectiveFrom: new Date('2026-02-01T00:00:00+06:00'),
    immediate: false,
    ...overrides,
  };
}

describe('runCascade', () => {
  it('passes a healthy plan and counts subscribers for impact only', () => {
    const report = runCascade(baseInput());
    // Floor = 0.50 ÷ 0.7 × 1.1 = 0.7857…; base required = 100 × 0.7857
    // = 78.57 < 100; overage 2.30 > 0.7857.
    expect(report.header.itemsChecked).toBe(2);
    expect(report.header.passed).toBe(2);
    expect(report.header.failed).toBe(0);
    expect(report.header.frozenPlanVersionIds).toEqual([]);
    expect(report.items[0].type).toBe('PLAN_BASE_FEE');
    expect(report.items[0].status).toBe('PASS');
    expect(report.items[0].subscriberCount).toBe(12);
    expect(report.items[1].type).toBe('OVERAGE_RATE');
    expect(report.items[1].status).toBe('PASS');
    // Old floor (margin 20, buffer 5): 0.50 ÷ 0.8 × 1.05 = 0.65625.
    expect(report.items[1].oldFloorBdt).toBeCloseTo(0.65625, 10);
    expect(report.items[1].floorBdt).toBeCloseTo(0.7857142857142857, 10);
    expect(report.footer.nextSteps[0]).toMatch(/nothing is frozen/);
  });

  it('fails a below-floor overage rate, freezes the plan, and proposes the minimum passing price', () => {
    const report = runCascade(
      baseInput({
        planVersions: [
          plan({
            pricing: {
              pricingVersion: 1,
              baseFee: { amount: 100, currency: 'BDT' },
              metering: {
                metric: 'orders_per_month',
                included: 100,
                ratePerUnit: 0.5,
                minimumMonthly: null,
              },
            },
          }),
        ],
      }),
    );
    const overage = report.items.find((i) => i.type === 'OVERAGE_RATE')!;
    expect(overage.status).toBe('FAIL');
    expect(overage.headroomBdt).toBeLessThan(0);
    expect(overage.proposedFix).toMatch(/at least ৳0\.79/);
    expect(report.header.failed).toBe(1);
    expect(report.header.frozenPlanVersionIds).toEqual(['pv-1']);
    expect(report.footer.nextSteps[0]).toMatch(/frozen for new sales/);
  });

  it('fails a base fee that does not cover its included units, with a maximum safe allowance', () => {
    const report = runCascade(
      baseInput({
        planVersions: [
          plan({
            pricing: {
              pricingVersion: 1,
              baseFee: { amount: 50, currency: 'BDT' },
              metering: {
                metric: 'orders_per_month',
                included: 100,
                ratePerUnit: 2.3,
                minimumMonthly: null,
              },
            },
          }),
        ],
      }),
    );
    const base = report.items.find((i) => i.type === 'PLAN_BASE_FEE')!;
    expect(base.status).toBe('FAIL');
    // Required 78.57; fee 50 covers 50 ÷ 0.7857 = 63 units at most.
    expect(base.proposedFix).toMatch(/at least ৳78\.58/);
    expect(base.proposedFix).toMatch(/at most 63 units/);
  });

  it('flags thin headroom (under 10% of floor) without failing', () => {
    const report = runCascade(
      baseInput({
        planVersions: [
          plan({
            pricing: {
              pricingVersion: 1,
              baseFee: { amount: 100, currency: 'BDT' },
              metering: {
                metric: 'orders_per_month',
                included: 100,
                ratePerUnit: 0.85,
                minimumMonthly: null,
              },
            },
          }),
        ],
      }),
    );
    const overage = report.items.find((i) => i.type === 'OVERAGE_RATE')!;
    expect(overage.status).toBe('THIN_HEADROOM');
    expect(overage.headroomPct).toBeCloseTo(8.18, 1);
    expect(report.header.failed).toBe(0);
    expect(report.header.thinHeadroom).toBe(1);
    expect(report.header.frozenPlanVersionIds).toEqual([]);
    expect(report.footer.thinHeadroomWatch).toHaveLength(1);
  });

  it('uses the SAT leg when the binding pool is amber', () => {
    const report = runCascade(
      baseInput({
        rateCard: {
          version: 1,
          source: 'ASSUMPTION',
          entries: [
            {
              meterKey: 'orders_per_month',
              unitCostBdt: 0.5,
              mcSatBdt: 1.0,
              bindingPool: 'pg-connections',
              utilisationBand: 'AMBER',
              utilisationPct: 70,
            },
          ],
        },
      }),
    );
    const overage = report.items.find((i) => i.type === 'OVERAGE_RATE')!;
    // SAT floor = 1.0 ÷ 0.7 × 1.1 = 1.5714 > AVG 0.7857.
    expect(overage.floorLeg).toBe('SAT');
    expect(overage.floorBdt).toBeCloseTo(1.5714285714285714, 10);
    expect(overage.bindingPool).toBe('pg-connections');
  });

  it('skips legacy docs and meters with no rate-card entry — never silently passes them', () => {
    const report = runCascade(
      baseInput({
        planVersions: [
          plan({ id: 'pv-legacy', pricing: {} }),
          plan({
            id: 'pv-norate',
            pricing: {
              pricingVersion: 1,
              baseFee: { amount: 100, currency: 'BDT' },
              metering: {
                metric: 'swu',
                included: 1000,
                ratePerUnit: 5,
                minimumMonthly: null,
              },
            },
          }),
        ],
      }),
    );
    expect(report.header.itemsChecked).toBe(0);
    expect(report.header.skipped).toHaveLength(2);
    expect(report.header.skipped[0].reason).toMatch(/legacy\/empty/);
    expect(report.header.skipped[1].reason).toMatch(/no rate-card entry for meter swu/);
  });

  it('throws when the rate card has no entries at all', () => {
    expect(() =>
      runCascade(baseInput({ rateCard: { version: 1, source: 'ASSUMPTION', entries: [] } })),
    ).toThrow('has no entries');
  });

  it('flags a failing per-order override without freezing the plan', () => {
    const report = runCascade(
      baseInput({
        overrides: [
          {
            id: 'ov-1',
            tenantId: 't-1',
            key: 'per_order_rate' as const,
            valueBdt: 0.1,
            note: 'launch discount',
            meterKey: 'orders_per_month',
            planVersionId: 'pv-1',
            planSlug: 'growth',
          },
        ],
      }),
    );
    const override = report.items.find((i) => i.type === 'OVERRIDE')!;
    expect(override.status).toBe('FAIL');
    expect(override.subscriberCount).toBe(1);
    expect(override.override).toEqual({
      id: 'ov-1',
      reason: 'launch discount',
      expiry: null,
    });
    // The plan itself passes — only the override fails — so nothing freezes.
    expect(report.header.failed).toBe(1);
    expect(report.header.frozenPlanVersionIds).toEqual([]);
  });

  it('computes activation deltas against the approved preview', () => {
    const preview = runCascade(baseInput());
    const activation = runCascade(
      baseInput({
        runType: 'ACTIVATION',
        previousReport: preview,
        planVersions: [
          plan(),
          plan({
            id: 'pv-2',
            planSlug: 'starter',
            pricing: {
              pricingVersion: 1,
              baseFee: { amount: 10, currency: 'BDT' },
              metering: {
                metric: 'orders_per_month',
                included: 100,
                ratePerUnit: 0.5,
                minimumMonthly: null,
              },
            },
          }),
        ],
      }),
    );
    expect(activation.footer.activationDeltas).toEqual({
      newlyFailing: ['PLAN_BASE_FEE:pv-2', 'OVERAGE_RATE:pv-2:orders_per_month'],
      newlyPassing: [],
      added: [
        'PLAN_BASE_FEE:pv-2',
        'OVERAGE_RATE:pv-2:orders_per_month',
      ],
    });
  });

  it('sets the P12 grace only for immediate changes', () => {
    const scheduled = runCascade(baseInput());
    expect(scheduled.footer.graceEndsAt).toBeNull();
    const immediate = runCascade(
      baseInput({
        immediate: true,
        effectiveFrom: new Date('2026-02-01T00:00:00+06:00'),
      }),
    );
    expect(immediate.footer.graceEndsAt).toBe(
      new Date('2026-02-08T00:00:00+06:00').toISOString(),
    );
  });
});
