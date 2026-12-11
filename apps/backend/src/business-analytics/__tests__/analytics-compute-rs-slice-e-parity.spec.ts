/**
 * Slice E Rust vs JS parity: fulfillment, marketing summary, P&L buckets.
 *
 * Same contract as analytics-compute-rs-parity.spec.ts: native cases run
 * only when a .node with the slice-E exports is loadable
 * (ANALYTICS_COMPUTE_NATIVE_PATH); the dark-flag cases always run and
 * prove flag-off serves the exact JS result. Money compares to the
 * paisa (< 0.005); every string/enum/count must match exactly.
 */
import {
  comparePnlResults,
  createFulfillmentComputeEngine,
  createMarketingComputeEngine,
  createPnlBucketsComputeEngine,
  createPnlComputeEngine,
  resetNativeBindingCacheForTests,
  type MarketingComputeInput,
} from '../analytics-compute-rs.adapter';
import {
  computeFulfillment,
  type FulfillmentOrderInput,
  type SettlementLoad,
} from '../analytics-fulfillment.service';
import { computeMarketingSummaryJs } from '../analytics-marketing.service';
import {
  computePnl,
  type PnlInput,
  type PnlOrderInput,
} from '../analytics-pnl.service';

const D = (s: string) => new Date(s);
const RANGE = {
  start: D('2026-09-01T00:00:00+06:00'),
  end: D('2026-09-30T17:59:59.999Z'),
};

/** Deep compare: numbers to the paisa, everything else exact. */
function mismatches(a: unknown, b: unknown, path = ''): string[] {
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) < 0.005 ? [] : [`${path}: ${a} vs ${b}`];
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return a === b ? [] : [`${path}: ${String(a)} vs ${String(b)}`];
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return [`${path}: array shape differs`];
    }
    return a.flatMap((v, i) => mismatches(v, b[i], `${path}[${i}]`));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  return [...new Set([...Object.keys(ao), ...Object.keys(bo)])].flatMap((k) =>
    mismatches(ao[k], bo[k], path ? `${path}.${k}` : k),
  );
}

// --- Fixtures --------------------------------------------------------------

const FULFILLMENT_ORDERS: FulfillmentOrderInput[] = [
  {
    id: 'o1',
    paymentOptionType: 'FULL_PAYMENT',
    shippingCharge: 80,
    shippingCost: 70.5,
    shippingCostSource: 'courier_invoice',
    payments: [
      { amount: 1080, status: 'PAID', gatewayCode: 'bkash', createdAt: D('2026-09-10T10:00:00+06:00') },
    ],
    refunds: [
      { amount: 100, status: 'COMPLETED', createdAt: D('2026-09-12T10:00:00+06:00') },
    ],
  },
  {
    id: 'o2',
    paymentOptionType: 'CASH_ON_DELIVERY',
    shippingCharge: 60,
    shippingCost: 55.5,
    shippingCostSource: 'manual',
    payments: [],
    refunds: [],
  },
  {
    id: 'o3',
    paymentOptionType: 'CASH_ON_DELIVERY',
    shippingCharge: 60,
    shippingCost: null,
    shippingCostSource: null,
    payments: [],
    refunds: [
      { amount: 50, status: 'COMPLETED', createdAt: D('2026-09-13T10:00:00+06:00') },
    ],
  },
  {
    id: '1004', // numeric ID: must stay a string across the boundary
    paymentOptionType: null,
    shippingCharge: 0,
    shippingCost: 40,
    shippingCostSource: 'courier_default',
    payments: [],
    refunds: [],
  },
];

const SETTLEMENT_LOAD: SettlementLoad = {
  byOrder: new Map([
    [
      'o2',
      {
        collected: 1060,
        charges: 55.5,
        net: 1004.5,
        codPosition: 0,
        shippingCharge: 60,
        hasFinalizedRow: true,
      },
    ],
  ]),
};

const MARKETING_INPUT: MarketingComputeInput = {
  attributed: [
    { source: 'facebook', channel: 'FACEBOOK', revenue: 1000.25 },
    { source: 'facebook', channel: 'FACEBOOK', revenue: 500 },
    { source: 'unattributed', channel: 'WALK_IN', revenue: 250.75 },
    { source: 'google', channel: 'GOOGLE', revenue: 500 },
  ],
  includeCanonical: false,
  segmentEvents: [
    { key: 'c1', at: D('2026-08-01T10:00:00+06:00'), revenue: 500 },
    { key: 'c1', at: D('2026-09-10T10:00:00+06:00'), revenue: 700 },
    { key: 'c2', at: D('2026-09-11T10:00:00+06:00'), revenue: 300 },
  ],
  range: RANGE,
  vipMinLifetimeRecognisedOrders: 5,
  allocations: [
    {
      orderId: 'o9',
      displayId: '1009',
      status: 'Cancelled',
      timeline: [{ status: 'Cancelled', timestamp: '2026-09-12T10:00:00+06:00' }],
      dispatchDeliveredAt: null,
      allocatedCost: 120.5,
      calculatedAt: D('2026-09-12T10:00:00+06:00'),
      campaignId: 'cmp1',
      campaignName: 'Eid',
    },
    {
      orderId: 'o10',
      displayId: '1010',
      status: 'Delivered',
      timeline: [{ status: 'Delivered', timestamp: '2026-09-10T10:00:00+06:00' }],
      dispatchDeliveredAt: null,
      allocatedCost: 80,
      calculatedAt: D('2026-09-12T11:00:00+06:00'),
      campaignId: 'cmp1',
      campaignName: 'Eid',
    },
  ],
};

function pnlOrder(extra: Partial<PnlOrderInput> = {}): PnlOrderInput {
  return {
    id: 'o1',
    total: 1080,
    subtotal: 1000,
    shippingCharge: 80,
    discount: 0,
    discountType: 'flat',
    status: 'Delivered',
    timeline: [{ status: 'Delivered', timestamp: '2026-09-10T10:00:00+06:00' }],
    dispatchDeliveredAt: null,
    createdAt: D('2026-09-08T10:00:00+06:00'),
    paymentOptionType: 'FULL_PAYMENT',
    shippingCost: 70,
    shippingCostSource: 'manual',
    items: [
      {
        productId: 'p1',
        variantId: null,
        price: 500,
        quantity: 2,
        costSnapshot: 60,
        costType: 'actual',
        isManual: false,
        manualName: null,
        addonAmount: 0,
        addonCostAmount: 0,
      },
    ],
    payments: [],
    refunds: [],
    receivedReturns: [],
    codCollection: null,
    ...extra,
  };
}

const PNL_INPUT: PnlInput = {
  range: RANGE,
  orders: [
    pnlOrder(),
    pnlOrder({
      id: 'o2',
      timeline: [{ status: 'Delivered', timestamp: '2026-08-15T10:00:00+06:00' }],
    }),
  ],
  bookedOrders: [],
  cashPayments: [],
  consumptions: [],
  expenses: [],
};
const BUCKET_RANGES = [
  { start: D('2026-09-01T00:00:00+06:00'), end: D('2026-09-15T17:59:59.999Z') },
  { start: D('2026-09-16T00:00:00+06:00'), end: D('2026-09-30T17:59:59.999Z') },
  { start: D('2026-08-01T00:00:00+06:00'), end: D('2026-08-31T17:59:59.999Z') },
];

// --- Dark-flag behaviour (always runs) --------------------------------------

describe('slice E engines are dark by default (flag off = exact JS)', () => {
  const FLAGS = [
    'ANALYTICS_RS_FULFILLMENT',
    'ANALYTICS_RS_MARKETING',
    'ANALYTICS_RS_PNL_BUCKETS',
  ];
  const saved = FLAGS.map((f) => process.env[f]);
  beforeAll(() => FLAGS.forEach((f) => delete process.env[f]));
  afterAll(() =>
    FLAGS.forEach((f, i) => {
      if (saved[i] === undefined) delete process.env[f];
      else process.env[f] = saved[i];
    }),
  );

  it('fulfillment serves JS with the flag off', async () => {
    const engine = createFulfillmentComputeEngine(computeFulfillment);
    const result = await engine.computeFulfillment(FULFILLMENT_ORDERS, SETTLEMENT_LOAD);
    expect(engine.lastEngine()).toBe('js-fallback');
    expect(result).toEqual(computeFulfillment(FULFILLMENT_ORDERS, SETTLEMENT_LOAD));
  });

  it('marketing serves JS with the flag off', async () => {
    const engine = createMarketingComputeEngine(computeMarketingSummaryJs);
    const result = await engine.computeMarketing(MARKETING_INPUT);
    expect(engine.lastEngine()).toBe('js-fallback');
    expect(result).toEqual(computeMarketingSummaryJs(MARKETING_INPUT));
  });

  it('pnl buckets serve JS with the flag off', async () => {
    const engine = createPnlBucketsComputeEngine((input, ranges) =>
      ranges.map((r) => computePnl({ ...input, range: r })),
    );
    const result = await engine.computePnlBuckets(PNL_INPUT, BUCKET_RANGES);
    expect(engine.lastEngine()).toBe('js-fallback');
    expect(result).toEqual(
      BUCKET_RANGES.map((r) => computePnl({ ...PNL_INPUT, range: r })),
    );
  });
});

// --- Native parity (only with a slice-E .node) ------------------------------

const nativeAvailable = (() => {
  resetNativeBindingCacheForTests();
  return createPnlComputeEngine(computePnl).isNative();
})();
const describeNative = nativeAvailable ? describe : describe.skip;

describeNative('slice E Rust vs JS parity (native .node, flags on)', () => {
  const FLAGS = [
    'ANALYTICS_RS_FULFILLMENT',
    'ANALYTICS_RS_MARKETING',
    'ANALYTICS_RS_PNL_BUCKETS',
  ];
  const saved = FLAGS.map((f) => process.env[f]);
  beforeAll(() => FLAGS.forEach((f) => (process.env[f] = '1')));
  afterAll(() =>
    FLAGS.forEach((f, i) => {
      if (saved[i] === undefined) delete process.env[f];
      else process.env[f] = saved[i];
    }),
  );

  it('fulfillment matches JS (settled + unsettled COD, unknown, refunds)', async () => {
    const engine = createFulfillmentComputeEngine(computeFulfillment);
    const native = await engine.computeFulfillment(FULFILLMENT_ORDERS, SETTLEMENT_LOAD);
    expect(engine.lastEngine()).toBe('rust-native');
    expect(
      mismatches(native, computeFulfillment(FULFILLMENT_ORDERS, SETTLEMENT_LOAD)),
    ).toEqual([]);
  });

  it('fulfillment matches JS with no settlement load (unavailable COD)', async () => {
    const engine = createFulfillmentComputeEngine(computeFulfillment);
    const native = await engine.computeFulfillment(FULFILLMENT_ORDERS);
    expect(engine.lastEngine()).toBe('rust-native');
    expect(mismatches(native, computeFulfillment(FULFILLMENT_ORDERS))).toEqual([]);
  });

  it('marketing matches JS (grouping ties, segments, unrecognised)', async () => {
    const engine = createMarketingComputeEngine(computeMarketingSummaryJs);
    const native = await engine.computeMarketing(MARKETING_INPUT);
    expect(engine.lastEngine()).toBe('rust-native');
    expect(mismatches(native, computeMarketingSummaryJs(MARKETING_INPUT))).toEqual([]);
  });

  it('pnl buckets match the JS per-range loop', async () => {
    const engine = createPnlBucketsComputeEngine((input, ranges) =>
      ranges.map((r) => computePnl({ ...input, range: r })),
    );
    const native = await engine.computePnlBuckets(PNL_INPUT, BUCKET_RANGES);
    expect(engine.lastEngine()).toBe('rust-native');
    expect(native).toHaveLength(BUCKET_RANGES.length);
    native.forEach((r, i) => {
      expect(
        comparePnlResults(r, computePnl({ ...PNL_INPUT, range: BUCKET_RANGES[i] })),
      ).toEqual([]);
    });
  });
});
