/**
 * Rust vs JS P&L parity (analytics-compute .node vs computePnl).
 *
 * Runs only when a native binding is actually loadable — set
 * ANALYTICS_COMPUTE_NATIVE_PATH to a built `.node` (local:
 * `cargo build --release --features napi` in apps/analytics-compute,
 * then copy target/release/libanalytics_compute.so to
 * analytics-compute.node) or run inside the backend image, where the
 * Dockerfile bakes the artifact and sets the env var. Without a native
 * binding the parity cases skip (the JS fallback is the production
 * path then, covered by analytics-pnl.spec.ts) — but the fallback
 * cases below always run, so a broken/absent binding can never take
 * P&L down with it.
 *
 * Fixtures are real-shape cohorts (same helpers/shape as
 * analytics-pnl.spec.ts): discount allocation incl. leftover cents,
 * partial delivery, return+refund crossover, received returns with
 * damage, COD collection, payment fees, marketing + expenses,
 * booked/cash lenses. Money must match to the paisa
 * (comparePnlResults: exact on money, 1e-9 relative on ratios).
 */
import {
  comparePnlResults,
  createPnlComputeEngine,
  resetNativeBindingCacheForTests,
} from '../analytics-compute-rs.adapter';
import {
  computePnl,
  type PnlInput,
  type PnlOrderInput,
} from '../analytics-pnl.service';

const RANGE = {
  start: new Date('2026-09-01T00:00:00+06:00'),
  end: new Date('2026-09-30T17:59:59.999Z'),
};
const D = (s: string) => new Date(s);

function item(
  price: number,
  quantity: number,
  extra: Partial<PnlOrderInput['items'][number]> = {},
) {
  return {
    productId: 'p1',
    variantId: null,
    price,
    quantity,
    costSnapshot: 60,
    costType: 'actual' as const,
    isManual: false,
    manualName: null,
    addonAmount: 0,
    addonCostAmount: 0,
    ...extra,
  };
}

function order(extra: Partial<PnlOrderInput> = {}): PnlOrderInput {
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
    items: [item(500, 2)],
    payments: [],
    refunds: [],
    receivedReturns: [],
    codCollection: null,
    ...extra,
  };
}

function input(
  orders: PnlOrderInput[],
  extra: Partial<PnlInput> = {},
): PnlInput {
  return {
    range: RANGE,
    orders,
    bookedOrders: [],
    cashPayments: [],
    consumptions: [],
    expenses: [],
    ...extra,
  };
}

const FIXTURES: Record<string, PnlInput> = {
  'plain delivered cohort': input([
    order(),
    order({
      id: 'o2',
      items: [item(100, 3), item(250, 2, { costType: 'estimated' })],
      subtotal: 800,
      total: 880,
    }),
  ]),
  'discount allocation with leftover cents (thirds)': input([
    order({
      discount: 1,
      items: [item(1, 1), item(1, 1), item(1, 1)],
      subtotal: 3,
      total: 83,
    }),
    order({
      id: 'o2',
      discount: 10,
      discountType: 'percentage',
      items: [item(333.33, 3)],
      subtotal: 999.99,
      total: 1079.99,
    }),
  ]),
  'partial delivery + received return with damage': input([
    order({
      status: 'Partial',
      timeline: [
        { status: 'Delivered', timestamp: '2026-09-10T10:00:00+06:00' },
        { status: 'Partial', timestamp: '2026-09-12T10:00:00+06:00' },
      ],
      items: [item(500, 3)],
      subtotal: 1500,
      total: 1580,
    }),
    order({
      id: 'o2',
      receivedReturns: [
        {
          id: 'rr1',
          status: 'Received',
          receivedAt: '2026-09-15T10:00:00+06:00',
          items: [
            {
              productId: 'p1',
              variantId: null,
              quantity: 1,
              damagedQuantity: 1,
              damageLog: [
                { qty: 1, at: '2026-09-15T10:00:00+06:00', phase: 'receive' },
              ],
            },
          ],
        },
      ],
    }),
  ]),
  'return + refund crossover, fees, COD, marketing, expenses': input(
    [
      order({
        id: 'o1',
        status: 'Returned',
        timeline: [
          { status: 'Delivered', timestamp: '2026-09-10T10:00:00+06:00' },
          { status: 'Returned', timestamp: '2026-09-14T10:00:00+06:00' },
        ],
        refunds: [
          {
            amount: 1000,
            status: 'COMPLETED',
            processedAt: D('2026-09-16T10:00:00+06:00'),
            createdAt: D('2026-09-16T10:00:00+06:00'),
          },
        ],
      }),
      order({
        id: 'o2',
        paymentOptionType: 'CASH_ON_DELIVERY',
        payments: [
          {
            amount: 1080,
            status: 'PAID',
            gatewayCode: 'cod',
            feeAmount: 10.8,
            createdAt: D('2026-09-11T10:00:00+06:00'),
          },
        ],
        codCollection: {
          state: 'actual',
          amountCollected: 1080,
          amountRetained: 80,
          deliveryChargeRetained: 80,
          fulfillmentMargin: 10,
        },
      }),
    ],
    {
      bookedOrders: [
        { createdAt: D('2026-09-05T10:00:00+06:00'), total: 2160 },
      ],
      cashPayments: [
        {
          amount: 1080,
          status: 'PAID',
          gatewayCode: 'bkash',
          feeAmount: 15,
          createdAt: D('2026-09-11T10:00:00+06:00'),
        },
      ],
      consumptions: [
        { calculatedCost: 250.5, spendDate: D('2026-09-09T10:00:00+06:00') },
        { calculatedCost: 99.5, spendDate: null },
      ],
      expenses: [
        {
          amount: 5000,
          taxAmount: 250,
          expenseDate: D('2026-09-20T10:00:00+06:00'),
        },
      ],
    },
  ),
  'empty cohort': input([]),
};

const nativeAvailable = (() => {
  resetNativeBindingCacheForTests();
  return createPnlComputeEngine(computePnl).isNative();
})();

const describeNative = nativeAvailable ? describe : describe.skip;

describeNative('analytics-compute Rust vs JS parity (native .node)', () => {
  const engine = createPnlComputeEngine(computePnl);

  it('loads the native binding', () => {
    expect(engine.isNative()).toBe(true);
  });

  for (const [name, fixture] of Object.entries(FIXTURES)) {
    it(`matches JS exactly: ${name}`, async () => {
      const native = await engine.computePnl(fixture);
      expect(engine.lastEngine()).toBe('rust-native');
      expect(comparePnlResults(native, computePnl(fixture))).toEqual([]);
    });
  }
});

describe('analytics-compute JS fallback (always runs)', () => {
  const savedPath = process.env.ANALYTICS_COMPUTE_NATIVE_PATH;

  afterAll(() => {
    if (savedPath === undefined) {
      delete process.env.ANALYTICS_COMPUTE_NATIVE_PATH;
    } else {
      process.env.ANALYTICS_COMPUTE_NATIVE_PATH = savedPath;
    }
    resetNativeBindingCacheForTests();
  });

  it('falls back to JS when the native path does not exist', async () => {
    process.env.ANALYTICS_COMPUTE_NATIVE_PATH =
      '/nonexistent/analytics-compute.node';
    resetNativeBindingCacheForTests();
    const engine = createPnlComputeEngine(computePnl);
    // A crate-local .node could still resolve via the relative
    // candidates in a dev tree; only assert fallback when nothing loads.
    if (engine.isNative()) return;
    const fixture = FIXTURES['plain delivered cohort'];
    const result = await engine.computePnl(fixture);
    expect(engine.lastEngine()).toBe('js-fallback');
    expect(result).toEqual(computePnl(fixture));
  });

  it('falls back to JS when the native binding throws', async () => {
    // A loadable-but-wrong module: computePnlAsync exists (passes the
    // adapter shape check) but rejects — engine must serve JS result.
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-fake-'));
    const fake = path.join(dir, 'fake-native.js');
    fs.writeFileSync(
      fake,
      'module.exports={computePnlAsync:async()=>{throw new Error("boom")},computePnlSync:()=>{throw new Error("boom")}};',
    );
    process.env.ANALYTICS_COMPUTE_NATIVE_PATH = fake;
    resetNativeBindingCacheForTests();
    const engine = createPnlComputeEngine(computePnl);
    expect(engine.isNative()).toBe(true);
    const fixture = FIXTURES['plain delivered cohort'];
    const result = await engine.computePnl(fixture);
    expect(engine.lastEngine()).toBe('js-fallback');
    expect(result).toEqual(computePnl(fixture));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
