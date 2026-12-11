import { PricingDocument } from './pricing-document';
import { PricingEngine, resolveEffectivePricing } from './pricing-engine';

const PERIOD = {
  start: new Date('2026-11-01T00:00:00.000Z'),
  end: new Date('2026-12-01T00:00:00.000Z'),
};

function compute(
  pricing: PricingDocument,
  usage: Record<string, number>,
  extra: Partial<Parameters<typeof PricingEngine.compute>[0]> = {},
) {
  return PricingEngine.compute({
    pricing,
    addOns: [],
    usage,
    period: PERIOD,
    planName: 'Growth',
    intervalLabel: 'monthly',
    periodLabel: '1 Nov 2026 to 1 Dec 2026',
    ...extra,
  });
}

/** Boss's §4.3 example: rate ৳10, minimum ৳500, included 0. */
function meteredDoc(overrides: Record<string, unknown> = {}): PricingDocument {
  return {
    pricingVersion: 1,
    baseFee: { amount: 0, currency: 'BDT' },
    billingCycle: 'MONTHLY',
    metering: {
      metric: 'orders_per_month',
      included: 0,
      ratePerUnit: 10,
      minimumMonthly: 500,
      ...overrides,
    } as never,
  };
}

describe('PricingEngine.compute — the proposal §4.3 table verbatim', () => {
  it('30 orders → metered ৳300 → floor lifts to ৳500 (adjustment line ৳200)', () => {
    const result = compute(meteredDoc(), { orders_per_month: 30 });
    expect(result.total).toBe(500);
    expect(result.lines).toEqual([
      {
        description: 'Orders: 30 × ৳10 (0 included)',
        quantity: 1,
        unitPrice: 300,
      },
      {
        description: 'Minimum monthly billing adjustment',
        quantity: 1,
        unitPrice: 200,
      },
    ]);
    expect(result.trace.meteredCharge).toBe(300);
    expect(result.trace.minimumApplied).toBe(500);
  });

  it('50 orders → ৳500 exactly (no adjustment line)', () => {
    const result = compute(meteredDoc(), { orders_per_month: 50 });
    expect(result.total).toBe(500);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0].unitPrice).toBe(500);
  });

  it('120 orders → ৳1,200 (no adjustment line)', () => {
    const result = compute(meteredDoc(), { orders_per_month: 120 });
    expect(result.total).toBe(1200);
    expect(result.lines).toHaveLength(1);
  });
});

describe('PricingEngine.compute — base fee, included units, minimums', () => {
  it('bills the base fee line with the plan/period label', () => {
    const result = compute(
      {
        pricingVersion: 1,
        baseFee: { amount: 2000, currency: 'BDT' },
        billingCycle: 'MONTHLY',
      },
      {},
    );
    expect(result.total).toBe(2000);
    expect(result.lines).toEqual([
      {
        description: 'Growth subscription — monthly (1 Nov 2026 to 1 Dec 2026)',
        quantity: 1,
        unitPrice: 2000,
      },
    ]);
  });

  it('omits the base fee line when the base fee is 0', () => {
    const result = compute(
      {
        pricingVersion: 1,
        baseFee: { amount: 0, currency: 'BDT' },
      },
      {},
    );
    expect(result.lines).toEqual([]);
    expect(result.total).toBe(0);
  });

  it('included units: 100 included, 120 used → bills 20 × rate', () => {
    const result = compute(meteredDoc({ included: 100, minimumMonthly: null }), {
      orders_per_month: 120,
    });
    expect(result.total).toBe(200);
    expect(result.lines[0].description).toBe('Orders: 120 × ৳10 (100 included)');
    expect(result.trace.billableUnits).toBe(20);
  });

  it('usage within the included units bills nothing', () => {
    const result = compute(meteredDoc({ included: 100, minimumMonthly: null }), {
      orders_per_month: 80,
    });
    expect(result.total).toBe(0);
    expect(result.lines).toEqual([]);
  });

  it('float meter (storage GB-months) bills the fractional reading — no floor', () => {
    const result = compute(
      meteredDoc({
        metric: 'storage_gb_months',
        included: 10,
        ratePerUnit: 100,
        minimumMonthly: null,
      }),
      { storage_gb_months: 10.75 },
    );
    expect(result.total).toBe(75);
    expect(result.lines[0].description).toBe(
      'Orders: 10.75 × ৳100 (10 included)',
    );
    expect(result.trace.billableUnits).toBe(0.75);
    expect(result.trace.usage).toEqual({ storage_gb_months: 10.75 });
  });

  it('count meters still floor a fractional reading (orders cannot be fractional)', () => {
    const result = compute(meteredDoc({ included: 0, minimumMonthly: null }), {
      orders_per_month: 120.9,
    });
    expect(result.total).toBe(1200);
    expect(result.trace.billableUnits).toBe(120);
    expect(result.trace.usage).toEqual({ orders_per_month: 120 });
  });

  it('minimum 0 = no floor', () => {
    const result = compute(meteredDoc({ minimumMonthly: 0 }), {
      orders_per_month: 30,
    });
    expect(result.total).toBe(300);
    expect(result.lines).toHaveLength(1);
  });

  it('minimum null = no floor', () => {
    const result = compute(meteredDoc({ minimumMonthly: null }), {
      orders_per_month: 30,
    });
    expect(result.total).toBe(300);
  });

  it('0 orders with a minimum bills the minimum alone', () => {
    const result = compute(meteredDoc(), { orders_per_month: 0 });
    expect(result.total).toBe(500);
    expect(result.lines).toEqual([
      {
        description: 'Minimum monthly billing adjustment',
        quantity: 1,
        unitPrice: 500,
      },
    ]);
  });

  it('combines base fee + metering + minimum', () => {
    const result = compute(
      meteredDoc(),
      { orders_per_month: 30 },
      {},
    );
    // baseFee 0 in meteredDoc; add a base fee via a fresh doc:
    const withBase = compute(
      {
        pricingVersion: 1,
        baseFee: { amount: 2000, currency: 'BDT' },
        metering: {
          metric: 'orders_per_month',
          included: 0,
          ratePerUnit: 10,
          minimumMonthly: 500,
        },
      },
      { orders_per_month: 30 },
    );
    expect(withBase.total).toBe(2500);
    expect(withBase.lines).toHaveLength(3);
    expect(result.total).toBe(500);
  });

  it('prorates the minimum by days used (15 of 30 days → half minimum)', () => {
    const result = compute(
      meteredDoc(),
      { orders_per_month: 10 },
      { minimumProrationFactor: 0.5 },
    );
    // Usage ৳100, prorated minimum ৳250 → total ৳250 (adjustment ৳150).
    expect(result.total).toBe(250);
    expect(result.trace.minimumApplied).toBe(250);
    expect(result.trace.minimumProrationFactor).toBe(0.5);
    expect(result.lines[1]).toEqual({
      description: 'Minimum monthly billing adjustment',
      quantity: 1,
      unitPrice: 150,
    });
  });

  it('records that included units never roll over', () => {
    const result = compute(meteredDoc(), { orders_per_month: 30 });
    expect(result.trace.includedUnitsRollover).toBe(false);
  });
});

describe('PricingEngine.compute — add-ons', () => {
  it('adds a fixed add-on line', () => {
    const result = compute(
      {
        pricingVersion: 1,
        baseFee: { amount: 2000, currency: 'BDT' },
      },
      {},
      { addOns: [{ name: 'Unified Inbox', baseFee: 500 }] },
    );
    expect(result.total).toBe(2500);
    expect(result.lines[1]).toEqual({
      description: 'Unified Inbox — monthly (1 Nov 2026 to 1 Dec 2026)',
      quantity: 1,
      unitPrice: 500,
    });
    expect(result.trace.addOns).toEqual([
      expect.objectContaining({ name: 'Unified Inbox', baseFee: 500 }),
    ]);
  });

  it('bills a metered add-on with its own usage lines', () => {
    const result = compute(
      {
        pricingVersion: 1,
        baseFee: { amount: 0, currency: 'BDT' },
      },
      { orders_per_month: 120 },
      {
        addOns: [
          {
            name: 'Extra Orders',
            baseFee: 0,
            metering: {
              metric: 'orders_per_month',
              included: 100,
              ratePerUnit: 5,
              minimumMonthly: null,
            },
          },
        ],
      },
    );
    expect(result.total).toBe(100);
    expect(result.lines[0].description).toBe(
      'Extra Orders — orders: 120 × ৳5 (100 included)',
    );
  });
});

describe('PricingEngine.compute — fail-closed', () => {
  it('throws on an unknown meter key', () => {
    expect(() =>
      compute(
        {
          pricingVersion: 1,
          metering: {
            metric: 'sms_per_month',
            included: 0,
            ratePerUnit: 1,
            minimumMonthly: null,
          } as never,
        },
        { sms_per_month: 10 },
      ),
    ).toThrow('Unknown meter key "sms_per_month"');
  });

  it('throws when the usage reading for the metric is missing', () => {
    expect(() => compute(meteredDoc(), {})).toThrow(
      'No usage reading for meter "orders_per_month"',
    );
  });
});

describe('PricingEngine.compute — priced-limit fees (R-5)', () => {
  const pricedDoc = (): PricingDocument => ({
    pricingVersion: 1,
    baseFee: { amount: 1000, currency: 'BDT' },
    billingCycle: 'MONTHLY',
    pricedLimits: [{ limitKey: 'staff_users', included: 5, unitPrice: 120 }],
  });

  it('bills one excess seat: Extra staff seat: (6−5) × ৳120', () => {
    const out = compute(pricedDoc(), {}, { heldLimits: { staff_users: 6 } });
    expect(out.lines).toContainEqual({
      description: 'Extra staff seat: (6−5) × ৳120',
      quantity: 1,
      unitPrice: 120,
    });
    expect(out.total).toBe(1120);
    expect(out.trace.pricedLimitTotal).toBe(120);
    expect(out.trace.pricedLimits).toEqual([
      {
        limitKey: 'staff_users',
        included: 5,
        held: 6,
        excess: 1,
        unitPrice: 120,
        fee: 120,
      },
    ]);
  });

  it('bills nothing when held is within the included amount', () => {
    const out = compute(pricedDoc(), {}, { heldLimits: { staff_users: 5 } });
    expect(out.lines).toHaveLength(1); // base fee only
    expect(out.total).toBe(1000);
    expect(out.trace.pricedLimitTotal).toBe(0);
    expect(out.trace.pricedLimits).toEqual([
      {
        limitKey: 'staff_users',
        included: 5,
        held: 5,
        excess: 0,
        unitPrice: 120,
        fee: 0,
      },
    ]);
  });

  it('combines with metering: total is still the sum of the lines', () => {
    const doc = meteredDoc({ included: 0, ratePerUnit: 10, minimumMonthly: 0 });
    doc.pricedLimits = [{ limitKey: 'staff_users', included: 5, unitPrice: 120 }];
    const out = compute(doc, { orders_per_month: 10 }, { heldLimits: { staff_users: 7 } });
    // 10 orders × ৳10 = ৳100 + 2 seats × ৳120 = ৳240 → ৳340.
    expect(out.total).toBe(340);
    expect(out.lines.reduce((sum, line) => sum + line.unitPrice, 0)).toBe(out.total);
    expect(out.trace.pricedLimitTotal).toBe(240);
  });

  it('rounds the fee per line (round2, same contract as metered lines)', () => {
    const doc = pricedDoc();
    doc.pricedLimits = [{ limitKey: 'staff_users', included: 0, unitPrice: 33.335 }];
    const out = compute(doc, {}, { heldLimits: { staff_users: 3 } });
    // 3 × 33.335 = 100.005 → round2 100.01 (single rounding, on the line).
    expect(out.trace.pricedLimitTotal).toBe(100.01);
    expect(out.total).toBe(1100.01);
  });

  it('throws fail-closed when the held reading is missing', () => {
    expect(() => compute(pricedDoc(), {})).toThrow(
      'No held reading for priced limit "staff_users"',
    );
    expect(() => compute(pricedDoc(), {}, { heldLimits: {} })).toThrow(
      'No held reading for priced limit "staff_users"',
    );
  });

  it('charges on MAX held, not current held — the input is max-held by definition', () => {
    // Billing (2C) supplies max-held; the engine trusts the input the
    // way it trusts a meter reading. 6 held all period = 1 excess seat.
    const out = compute(pricedDoc(), {}, { heldLimits: { staff_users: 6 } });
    expect(out.trace.pricedLimits?.[0].held).toBe(6);
    expect(out.trace.pricedLimits?.[0].fee).toBe(120);
  });
});

describe('resolveEffectivePricing — override > purchase > plan', () => {
  const versionPricing = meteredDoc();

  it('plan values win when nothing overrides them', () => {
    const { pricing, sources } = resolveEffectivePricing({
      versionPricing,
      overrides: [],
      rateTierPurchases: [],
    });
    expect(pricing.metering?.ratePerUnit).toBe(10);
    expect(pricing.metering?.minimumMonthly).toBe(500);
    expect(sources).toEqual({
      baseFee: 'plan',
      ratePerUnit: 'plan',
      minimumMonthly: 'plan',
    });
  });

  it('a rate-tier purchase replaces the plan rate', () => {
    const { pricing, sources } = resolveEffectivePricing({
      versionPricing,
      overrides: [],
      rateTierPurchases: [{ feeKey: 'lifetime-pro', perOrderRate: 1.5 }],
    });
    expect(pricing.metering?.ratePerUnit).toBe(1.5);
    expect(sources.ratePerUnit).toBe('purchase:lifetime-pro');
    // The minimum is untouched by a rate purchase.
    expect(pricing.metering?.minimumMonthly).toBe(500);
    expect(sources.minimumMonthly).toBe('plan');
  });

  it('an explicit override wins over a purchase', () => {
    const { pricing, sources } = resolveEffectivePricing({
      versionPricing,
      overrides: [{ key: 'per_order_rate', value: 2 }],
      rateTierPurchases: [{ feeKey: 'lifetime-pro', perOrderRate: 1.5 }],
    });
    expect(pricing.metering?.ratePerUnit).toBe(2);
    expect(sources.ratePerUnit).toBe('override');
  });

  it('a minimum override of 0 removes the floor', () => {
    const { pricing, sources } = resolveEffectivePricing({
      versionPricing,
      overrides: [{ key: 'minimum_monthly', value: 0 }],
      rateTierPurchases: [],
    });
    expect(pricing.metering?.minimumMonthly).toBe(0);
    expect(sources.minimumMonthly).toBe('override');
    const result = PricingEngine.compute({
      pricing,
      sources,
      addOns: [],
      usage: { orders_per_month: 30 },
      period: PERIOD,
      planName: 'Growth',
      intervalLabel: 'monthly',
      periodLabel: '1 Nov 2026 to 1 Dec 2026',
    });
    expect(result.total).toBe(300);
  });

  it('the latest rate-tier purchase wins', () => {
    const { pricing } = resolveEffectivePricing({
      versionPricing,
      overrides: [],
      rateTierPurchases: [
        { feeKey: 'tier-a', perOrderRate: 5 },
        { feeKey: 'tier-b', perOrderRate: 1.5 },
      ],
    });
    expect(pricing.metering?.ratePerUnit).toBe(1.5);
  });

  it('ignores overrides for unknown keys and invalid values', () => {
    const { pricing } = resolveEffectivePricing({
      versionPricing,
      overrides: [
        { key: 'mystery', value: 1 },
        { key: 'per_order_rate', value: 'not-a-number' },
      ],
      rateTierPurchases: [],
    });
    expect(pricing.metering?.ratePerUnit).toBe(10);
  });
});

describe('pricing flexibility — per-feature period + package override', () => {
  const base: PricingDocument = {
    pricingVersion: 1,
    baseFee: { amount: 1000, currency: 'BDT' },
    billingCycle: 'MONTHLY',
  };
  it('monthly feature price on monthly plan is exact; yearly converts', () => {
    const monthly = compute(base, {}, {
      addOns: [{ name: 'POS', baseFee: 299, features: ['storefront'], period: 'MONTHLY' }],
    });
    expect(monthly.total).toBe(1299);
    const yearly = compute(base, {}, {
      addOns: [{ name: 'POS', baseFee: 1200, features: ['storefront'], period: 'YEARLY' }],
    });
    expect(yearly.total).toBeCloseTo(1000 + (1200 * 30) / 365.25, 2);
  });
  it('one-time feature price never recurs', () => {
    const out = compute(base, {}, {
      addOns: [{ name: 'Setup', baseFee: 5000, features: ['storefront'], period: 'ONE_TIME' }],
    });
    expect(out.total).toBe(1000);
    expect(out.trace.addOns?.[0].priceSource).toBe('one-time');
  });
  it('package featurePrices overrides catalog; included charges 0', () => {
    const doc: PricingDocument = {
      ...base,
      featurePrices: [
        { featureKey: 'storefront', amount: 99, period: 'MONTHLY' },
      ],
    };
    const out = compute(doc, {}, {
      addOns: [{ name: 'Store', baseFee: 499, features: ['storefront'], period: 'MONTHLY' }],
    });
    expect(out.total).toBe(1099);
    expect(out.trace.addOns?.[0].priceSource).toBe('package');
    const bundled = compute(base, {}, {
      addOns: [{
        name: 'Store', baseFee: 499, features: ['storefront'],
        period: 'MONTHLY', includedInPackage: true,
      }],
    });
    expect(bundled.total).toBe(1000);
  });
  it('additional calendar meters bill with own allowance', () => {
    const doc: PricingDocument = {
      ...base,
      meters: [{
        metric: 'tracked_events', included: 100, ratePerUnit: 0.5,
        minimumMonthly: null, window: 'CALENDAR_MONTH',
      }],
    };
    const out = compute(doc, { tracked_events: 300 });
    expect(out.total).toBe(1100);
  });
  it('tenant base_fee and feature overrides win', () => {
    const { pricing, sources } = resolveEffectivePricing({
      versionPricing: {
        ...base,
        featurePrices: [{ featureKey: 'storefront', amount: 99, period: 'MONTHLY' }],
      },
      overrides: [
        { key: 'base_fee', value: 800 },
        { key: 'feature:storefront', value: 49 },
      ],
      rateTierPurchases: [],
    });
    expect(pricing.baseFee?.amount).toBe(800);
    expect(sources.baseFee).toBe('override');
    expect(pricing.featurePrices?.[0].amount).toBe(49);
  });
});
