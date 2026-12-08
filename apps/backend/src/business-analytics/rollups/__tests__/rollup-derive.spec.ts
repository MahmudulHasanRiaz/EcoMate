/**
 * Rollup footing tests (Chunk 1, Piece E).
 *
 * The rollup MUST foot to computePnl on the same fixtures: per
 * (tenant, day, status) COUNT + SUM(gross/net) from the rollup vs live
 * computePnl-derived numbers must match EXACTLY (Decimal equality =
 * integer-cent equality after 2dp rounding — both sides accumulate the
 * same float expressions, so cent-rounded totals must be identical).
 *
 * Oracle: computePnl itself (analytics-pnl.service.ts), fed the same
 * PnlOrderInput fixtures. Marketing/expenses are [] in every case, so
 * contribution/net profit are fully determined by the order-derived
 * lines and are compared too.
 *
 * Fixtures cover: online + COD (unsettled + settled) recognition,
 * partial kept-items recognition, whole-order reversal on a later day,
 * damaged receipt (same-day and split-day), item-level received
 * returns, later damage, refunds (reversal vs informational), backdated
 * delivery (created before the range, delivered inside it — the
 * createdAt>=range.start exclusion), undated delivery, manual
 * cost-not-set lines.
 */
import { computePnl, type PnlInput, type PnlOrderInput } from '../../analytics-pnl.service';
import {
  deriveDailyRollups,
  dhakaDayKey,
  sumRollupRows,
  toCents,
  type RollupOrderInput,
} from '../rollup-derive';

const D = (iso: string): Date => new Date(iso);

/** Inclusive Dhaka-day range [startDay, endDay]. */
function rangeOf(startDay: string, endDay: string): { start: Date; end: Date } {
  return {
    start: D(`${startDay}T00:00:00+06:00`),
    end: D(`${endDay}T23:59:59.999+06:00`),
  };
}

type Item = PnlOrderInput['items'][number];

function item(partial: Partial<Item> & { price: number; quantity: number }): Item {
  return {
    productId: partial.productId ?? 'prod-1',
    variantId: partial.variantId ?? null,
    price: partial.price,
    quantity: partial.quantity,
    costSnapshot: partial.costSnapshot ?? null,
    costType: partial.costType ?? 'actual',
    isManual: partial.isManual ?? false,
    manualName: partial.manualName ?? null,
    addonAmount: partial.addonAmount ?? 0,
    addonCostAmount: partial.addonCostAmount ?? 0,
  };
}

let seq = 0;
function order(partial: Partial<RollupOrderInput> & { status: string }): RollupOrderInput {
  seq += 1;
  return {
    id: `order-${seq}`,
    total: 0,
    subtotal: 0,
    shippingCharge: 0,
    discount: 0,
    discountType: 'flat',
    status: partial.status,
    channel: partial.channel ?? 'WEBSITE',
    timeline: partial.timeline ?? [],
    dispatchDeliveredAt: partial.dispatchDeliveredAt ?? null,
    createdAt: partial.createdAt ?? D('2026-09-01T10:00:00+06:00'),
    paymentOptionType: partial.paymentOptionType ?? 'FULL_PAYMENT',
    shippingCost: partial.shippingCost ?? null,
    shippingCostSource: partial.shippingCostSource ?? null,
    items: partial.items ?? [],
    payments: partial.payments ?? [],
    refunds: partial.refunds ?? [],
    receivedReturns: partial.receivedReturns ?? [],
    codCollection: partial.codCollection ?? null,
    ...partial,
    // channel/status must survive the spread (they are in partial).
    channel: partial.channel ?? 'WEBSITE',
    status: partial.status,
  };
}

/**
 * Fixture universe (all September 2026, Dhaka). See the module docblock
 * for what each order exercises.
 */
function fixtures(): RollupOrderInput[] {
  seq = 0;
  const delivered = { status: 'Delivered', timestamp: '2026-09-10T10:00:00+06:00' };
  return [
    // 1. Online delivered Sep 10, discount, fee, manual cost-not-set line.
    order({
      status: 'Delivered',
      channel: 'WEBSITE',
      timeline: [delivered],
      createdAt: D('2026-09-01T10:00:00+06:00'),
      total: 2660,
      subtotal: 2500,
      discount: 100,
      shippingCharge: 60,
      shippingCost: 80,
      shippingCostSource: 'manual',
      items: [
        item({ productId: 'p-a', price: 1000, quantity: 2, costSnapshot: 600, costType: 'actual' }),
        item({ productId: 'p-b', price: 500, quantity: 1, costSnapshot: 300, costType: 'estimated' }),
        item({ productId: null, price: 100, quantity: 1, costSnapshot: 100, costType: 'not_set', isManual: true, manualName: 'Gift wrap' }),
      ],
      payments: [
        { amount: 2660, status: 'PAID', gatewayCode: 'bkash', feeAmount: 25, createdAt: D('2026-09-10T10:05:00+06:00') },
      ],
    }),
    // 2. COD delivered Sep 10, unsettled (no settlement source).
    order({
      status: 'Delivered',
      channel: 'POS',
      paymentOptionType: 'CASH_ON_DELIVERY',
      timeline: [{ status: 'Delivered', timestamp: '2026-09-10T14:00:00+06:00' }],
      createdAt: D('2026-09-02T10:00:00+06:00'),
      total: 2100,
      subtotal: 2000,
      shippingCharge: 100,
      shippingCost: 90,
      shippingCostSource: 'courier_default',
      items: [item({ productId: 'p-c', price: 2000, quantity: 1, costSnapshot: 1200 })],
    }),
    // 3. Partial Sep 11, 1 of 3 units received back the same day.
    order({
      status: 'Partial',
      channel: 'WEBSITE',
      timeline: [{ status: 'Partial', timestamp: '2026-09-11T09:00:00+06:00' }],
      createdAt: D('2026-09-03T10:00:00+06:00'),
      total: 900,
      subtotal: 900,
      items: [item({ productId: 'p-d', price: 300, quantity: 3, costSnapshot: 180 })],
      receivedReturns: [
        { id: 'ret-3', status: 'RECEIVED', receivedAt: D('2026-09-11T11:00:00+06:00'), items: [{ productId: 'p-d', quantity: 1 }] },
      ],
    }),
    // 4. Delivered Sep 10, whole-order return Sep 12 (timeline only).
    order({
      status: 'Returned',
      channel: 'MESSAGING',
      timeline: [
        { status: 'Delivered', timestamp: '2026-09-10T09:00:00+06:00' },
        { status: 'Returned', timestamp: '2026-09-12T09:00:00+06:00' },
      ],
      createdAt: D('2026-09-04T10:00:00+06:00'),
      total: 1500,
      subtotal: 1500,
      items: [item({ productId: 'p-e', price: 1500, quantity: 1, costSnapshot: 900 })],
    }),
    // 5. Delivered Sep 10, returned + damaged receipt Sep 12 (same day).
    order({
      status: 'Returned',
      channel: 'WEBSITE',
      timeline: [
        { status: 'Delivered', timestamp: '2026-09-10T09:30:00+06:00' },
        { status: 'Returned', timestamp: '2026-09-12T10:00:00+06:00' },
      ],
      createdAt: D('2026-09-05T10:00:00+06:00'),
      total: 1600,
      subtotal: 1600,
      items: [item({ productId: 'p-f', price: 800, quantity: 2, costSnapshot: 500 })],
      receivedReturns: [
        {
          id: 'ret-5',
          status: 'RECEIVED',
          receivedAt: D('2026-09-12T10:30:00+06:00'),
          items: [
            {
              productId: 'p-f',
              quantity: 2,
              damagedQuantity: 1,
              damageLog: [{ qty: 1, at: '2026-09-12T10:30:00+06:00', phase: 'receive' }],
            },
          ],
        },
      ],
    }),
    // 6. Delivered Sep 10, completed refund Sep 11 (reversal; DCR covered).
    order({
      status: 'Delivered',
      channel: 'WEBSITE',
      timeline: [delivered],
      createdAt: D('2026-09-06T10:00:00+06:00'),
      total: 1060,
      subtotal: 1000,
      shippingCharge: 60,
      items: [item({ productId: 'p-g', price: 1000, quantity: 1, costSnapshot: 600 })],
      refunds: [
        { amount: 400, status: 'completed', processedAt: D('2026-09-11T12:00:00+06:00'), createdAt: D('2026-09-11T12:00:00+06:00') },
      ],
    }),
    // 7. Never delivered (Cancelled), completed refund Sep 11 (informational).
    order({
      status: 'Cancelled',
      channel: 'WEBSITE',
      timeline: [],
      createdAt: D('2026-09-09T10:00:00+06:00'),
      total: 500,
      subtotal: 500,
      items: [item({ productId: 'p-h', price: 500, quantity: 1, costSnapshot: 300 })],
      refunds: [
        { amount: 200, status: 'completed', processedAt: D('2026-09-11T13:00:00+06:00'), createdAt: D('2026-09-11T13:00:00+06:00') },
      ],
    }),
    // 8. Backdated: created Aug 20, delivered Sep 10 (must count Sep 10).
    order({
      status: 'Delivered',
      channel: 'WEBSITE',
      timeline: [{ status: 'Delivered', timestamp: '2026-09-10T16:00:00+06:00' }],
      createdAt: D('2026-08-20T10:00:00+06:00'),
      total: 700,
      subtotal: 700,
      items: [item({ productId: 'p-i', price: 700, quantity: 1, costSnapshot: 400 })],
    }),
    // 9. Undated delivery: Delivered status, unparseable timeline date,
    // no dispatch — no revenue; cash + booked still count Sep 10.
    order({
      status: 'Delivered',
      channel: 'WEBSITE',
      timeline: [{ status: 'Delivered', timestamp: 'not-a-date' }],
      createdAt: D('2026-09-10T08:00:00+06:00'),
      total: 500,
      subtotal: 500,
      items: [item({ productId: 'p-j', price: 500, quantity: 1, costSnapshot: 300 })],
      payments: [
        { amount: 500, status: 'PAID', gatewayCode: 'cash', feeAmount: null, createdAt: D('2026-09-10T08:05:00+06:00') },
      ],
    }),
    // 10. Delivered Sep 10; 1 unit received Sep 11; later damage Sep 13.
    order({
      status: 'Delivered',
      channel: 'WEBSITE',
      timeline: [delivered],
      createdAt: D('2026-09-07T10:00:00+06:00'),
      total: 800,
      subtotal: 800,
      items: [item({ productId: 'p-k', price: 400, quantity: 2, costSnapshot: 250 })],
      receivedReturns: [
        {
          id: 'ret-10',
          status: 'RECEIVED',
          receivedAt: D('2026-09-11T10:00:00+06:00'),
          items: [
            {
              productId: 'p-k',
              quantity: 1,
              damagedQuantity: 1,
              damageLog: [{ qty: 1, at: '2026-09-13T09:00:00+06:00', phase: 'later' }],
            },
          ],
        },
      ],
    }),
  ];
}

function toPnlInput(orders: RollupOrderInput[], startDay: string, endDay: string): PnlInput {
  const range = rangeOf(startDay, endDay);
  // Mirror buildReport's SQL: booked + cash inputs are already
  // range-filtered before computePnl sees them (createdAt in range;
  // PAID payments created in range). computePnl re-filters cash
  // internally, but strip.bookedOrders counts the array as passed in —
  // feeding it unfiltered orders would over-count.
  return {
    range,
    orders,
    bookedOrders: orders
      .filter((o) => o.createdAt! >= range.start && o.createdAt! <= range.end)
      .map((o) => ({ createdAt: o.createdAt!, total: o.total })),
    cashPayments: orders.flatMap((o) =>
      o.payments
        .filter((p) => p.status === 'PAID' && p.createdAt >= range.start && p.createdAt <= range.end)
        .map((p) => ({ ...p, createdAt: p.createdAt })),
    ),
    consumptions: [],
    expenses: [],
  };
}

interface Footing {
  recognisedOrders: number;
  grossSales: number;
  discounts: number;
  returns: number;
  returnsPartial: number;
  refundsReversal: number;
  informationalRefunds: number;
  netSales: number;
  cogsNet: number;
  returnedCogs: number;
  damagedCogs: number;
  fulfillmentCost: number;
  paymentFees: number;
  deliveryChargeRetained: number;
  contributionProfit: number;
  netProfit: number;
  booked: number;
  bookedOrders: number;
  cashCollected: number;
  partialOrders: number;
  partialGross: number;
  partialNet: number;
  returnEvents: number;
  receivedReturnEvents: number;
  costNotSetUnits: number;
  costNotSetAmount: number;
}

function footingFromPnl(result: ReturnType<typeof computePnl>): Footing {
  return {
    recognisedOrders: result.recognisedOrders,
    grossSales: result.grossSales.amount,
    discounts: result.discounts.amount,
    returns: result.returns.amount,
    returnsPartial: result.returns.partialAmount,
    refundsReversal: result.refundsReversal.amount,
    informationalRefunds: result.informationalRefunds,
    netSales: result.netSales.amount,
    cogsNet: result.cogs.amount,
    returnedCogs: result.returnedCogs.amount,
    damagedCogs: result.damagedCogs.amount,
    fulfillmentCost: result.fulfillmentCost.amount,
    paymentFees: result.paymentFees.amount,
    deliveryChargeRetained: result.bridge.deliveryChargeRetained,
    contributionProfit: result.contributionProfit.amount,
    netProfit: result.netProfit.amount,
    booked: result.lenses.booked,
    bookedOrders: result.strip.bookedOrders,
    cashCollected: result.lenses.cashCollected,
    partialOrders: result.partialRecognition.orders,
    partialGross: result.partialRecognition.grossSales,
    partialNet: result.partialRecognition.netSales,
    returnEvents: result.returnEvents,
    receivedReturnEvents: result.returnReceivedEvents,
    costNotSetUnits: result.costNotSet.units,
    costNotSetAmount: result.costNotSet.amount,
  };
}

function footingFromRollup(
  rows: ReturnType<typeof deriveDailyRollups>,
  startDay: string,
  endDay: string,
): Footing {
  const inRange = rows.filter((r) => {
    const k = dhakaDayKey(r.date);
    return k >= startDay && k <= endDay;
  });
  const t = sumRollupRows(inRange);
  return {
    recognisedOrders: t.recognisedOrders,
    grossSales: t.grossSales,
    discounts: t.discounts,
    returns: t.returnsAmount,
    returnsPartial: t.partialReturnedAmount,
    refundsReversal: t.refundsReversal,
    informationalRefunds: t.informationalRefunds,
    netSales: t.netSales,
    cogsNet: t.cogsNet,
    returnedCogs: t.returnedCogs,
    damagedCogs: t.damagedCogs,
    fulfillmentCost: t.fulfillmentCost,
    paymentFees: t.paymentFees,
    deliveryChargeRetained: t.deliveryChargeRetained,
    contributionProfit: t.netSales - t.cogsNet - t.fulfillmentCost - t.paymentFees,
    netProfit: t.netSales - t.cogsNet - t.fulfillmentCost - t.paymentFees + t.deliveryChargeRetained,
    booked: t.bookedAmount,
    bookedOrders: t.bookedOrders,
    cashCollected: t.cashCollected,
    partialOrders: t.partialOrders,
    partialGross: t.partialGrossSales,
    partialNet: t.partialNetSales,
    returnEvents: t.returnEvents,
    receivedReturnEvents: t.receivedReturnEvents,
    costNotSetUnits: inRange.reduce((s, r) => s + r.costNotSetUnits, 0),
    costNotSetAmount: inRange.reduce((s, r) => s + r.costNotSetAmount, 0),
  };
}

function assertFooting(
  label: string,
  orders: RollupOrderInput[],
  startDay: string,
  endDay: string,
): void {
  const pnl = computePnl(toPnlInput(orders, startDay, endDay));
  const rows = deriveDailyRollups(orders);
  const a = footingFromPnl(pnl);
  const b = footingFromRollup(rows, startDay, endDay);
  for (const k of Object.keys(a) as (keyof Footing)[]) {
    if (toCents(b[k]) !== toCents(a[k])) {
      throw new Error(
        `footing mismatch [${label}] ${k}: rollup=${b[k]} (cents ${toCents(b[k])}) vs computePnl=${a[k]} (cents ${toCents(a[k])})`,
      );
    }
  }
}

describe('AnalyticsDailyRollup footing vs computePnl', () => {
  const orders = fixtures();

  it('foots exactly on a single recognition day (2026-09-10)', () => {
    assertFooting('Sep 10', orders, '2026-09-10', '2026-09-10');
  });

  it('foots exactly on the return/refund day (2026-09-11)', () => {
    assertFooting('Sep 11', orders, '2026-09-11', '2026-09-11');
  });

  it('foots exactly on the whole-reversal day (2026-09-12)', () => {
    assertFooting('Sep 12', orders, '2026-09-12', '2026-09-12');
  });

  it('foots exactly on the later-damage day (2026-09-13)', () => {
    assertFooting('Sep 13', orders, '2026-09-13', '2026-09-13');
  });

  it('foots exactly over the full month (2026-09-01..30)', () => {
    assertFooting('Sep 1-30', orders, '2026-09-01', '2026-09-30');
  });

  it('foots exactly over a range that starts before any delivery (Aug 20..Sep 10)', () => {
    // The backdated order (created Aug 20, delivered Sep 10) must be
    // recognised on Sep 10: a createdAt>=range.start filter would drop it.
    assertFooting('Aug 20-Sep 10', orders, '2026-08-20', '2026-09-10');
  });

  it('foots exactly on a cash/booked-only day (2026-09-09)', () => {
    assertFooting('Sep 9', orders, '2026-09-09', '2026-09-09');
  });

  it('separates received-return value from whole-order reversals', () => {
    // Sep 11 received value (order 10: 1 unit x 400) must equal
    // computePnl returns.receivedAmount; Sep 12 whole-order reversals
    // must NOT leak into it.
    const pnl = computePnl(toPnlInput(orders, '2026-09-11', '2026-09-11'));
    expect(pnl.returns.receivedAmount).toBe(400);
    expect(pnl.returns.amount).toBe(400);
    const rows = deriveDailyRollups(orders).filter(
      (r) => dhakaDayKey(r.date) === '2026-09-11',
    );
    const t = sumRollupRows(rows);
    expect(toCents(t.returnsAmount)).toBe(toCents(400));
    expect(t.receivedReturnEvents).toBe(1);
    expect(toCents(t.returnedCogs)).toBe(toCents(250));
  });

  it('foots exactly when filtered to one status (Delivered)', () => {
    const subset = orders.filter((o) => o.status === 'Delivered');
    const pnl = computePnl(toPnlInput(subset, '2026-09-01', '2026-09-30'));
    const rows = deriveDailyRollups(orders).filter((r) => r.status === 'Delivered');
    const t = sumRollupRows(rows);
    expect(toCents(t.grossSales)).toBe(toCents(pnl.grossSales.amount));
    expect(toCents(t.netSales)).toBe(toCents(pnl.netSales.amount));
    expect(t.recognisedOrders).toBe(pnl.recognisedOrders);
    expect(toCents(t.cogsNet)).toBe(toCents(pnl.cogs.amount));
  });

  it('foots exactly when filtered to one channel (WEBSITE)', () => {
    const subset = orders.filter((o) => o.channel === 'WEBSITE');
    const pnl = computePnl(toPnlInput(subset, '2026-09-01', '2026-09-30'));
    const rows = deriveDailyRollups(orders).filter((r) => r.channel === 'WEBSITE');
    const t = sumRollupRows(rows);
    expect(toCents(t.grossSales)).toBe(toCents(pnl.grossSales.amount));
    expect(toCents(t.netSales)).toBe(toCents(pnl.netSales.amount));
    expect(t.recognisedOrders).toBe(pnl.recognisedOrders);
  });

  it('foots exactly for a settled COD order (delivery charge retained)', () => {
    seq = 0;
    const codSettled = order({
      status: 'Delivered',
      channel: 'POS',
      paymentOptionType: 'CASH_ON_DELIVERY',
      timeline: [{ status: 'Delivered', timestamp: '2026-09-10T12:00:00+06:00' }],
      createdAt: D('2026-09-01T10:00:00+06:00'),
      total: 2100,
      subtotal: 2000,
      shippingCharge: 100,
      shippingCost: 90,
      shippingCostSource: 'courier_default',
      items: [item({ productId: 'p-z', price: 2000, quantity: 1, costSnapshot: 1200 })],
      codCollection: {
        state: 'actual',
        amountCollected: 2100,
        amountRetained: 2010,
        deliveryChargeRetained: 100,
        fulfillmentMargin: 10,
      } as any,
    });
    assertFooting('COD settled Sep 10', [codSettled], '2026-09-10', '2026-09-10');
    const rows = deriveDailyRollups([codSettled]);
    // Two rows: Sep 1 booked + Sep 10 recognition (created ≠ recognised).
    expect(rows).toHaveLength(2);
    const recognised = rows.find((r) => dhakaDayKey(r.date) === '2026-09-10')!;
    expect(recognised.codSettledOrders).toBe(1);
    expect(toCents(recognised.deliveryChargeRetained)).toBe(toCents(100));
  });

  it('quantifies the split-day damage edge instead of hiding it', () => {
    // Timeline return Sep 11, damaged receipt Sep 12: computePnl counts
    // the 550 receive-damage cost in a range covering BOTH days (the
    // timeline gate and the receipt are both in range), but a single-day
    // grain cannot represent that conjunction — the rollup omits exactly
    // that 550, and every other line still foots exactly.
    seq = 0;
    const split = order({
      status: 'Returned',
      channel: 'WEBSITE',
      timeline: [
        { status: 'Delivered', timestamp: '2026-09-10T09:00:00+06:00' },
        { status: 'Returned', timestamp: '2026-09-11T09:00:00+06:00' },
      ],
      createdAt: D('2026-09-01T10:00:00+06:00'),
      total: 900,
      subtotal: 900,
      items: [item({ productId: 'p-s', price: 900, quantity: 1, costSnapshot: 550 })],
      receivedReturns: [
        {
          id: 'ret-s',
          status: 'RECEIVED',
          receivedAt: D('2026-09-12T10:00:00+06:00'),
          items: [
            {
              productId: 'p-s',
              quantity: 1,
              damagedQuantity: 1,
              damageLog: [{ qty: 1, at: '2026-09-12T10:00:00+06:00', phase: 'receive' }],
            },
          ],
        },
      ],
    });
    // Ranges covering only one of the two days foot exactly.
    assertFooting('split Sep 11 only', [split], '2026-09-11', '2026-09-11');
    assertFooting('split Sep 12 only', [split], '2026-09-12', '2026-09-12');
    // Range covering both days: everything foots except damagedCogs,
    // which is short by exactly the off-day receiveDamageCost (550).
    const pnl = computePnl(toPnlInput([split], '2026-09-11', '2026-09-12'));
    const rows = deriveDailyRollups([split]);
    const t = sumRollupRows(rows.filter((r) => {
      const k = dhakaDayKey(r.date);
      return k >= '2026-09-11' && k <= '2026-09-12';
    }));
    expect(toCents(pnl.damagedCogs.amount)).toBe(toCents(550));
    expect(toCents(t.damagedCogs)).toBe(toCents(0));
    expect(toCents(pnl.damagedCogs.amount) - toCents(t.damagedCogs)).toBe(toCents(550));
    expect(toCents(t.returnsAmount)).toBe(toCents(pnl.returns.amount));
    expect(toCents(t.returnedCogs)).toBe(toCents(pnl.returnedCogs.amount));
  });

  it('reports the Sep 10 totals as locked absolute numbers', () => {
    // Absolute values (not just rollup-vs-PnL equality): 7 orders
    // recognised Sep 10 (incl. the Aug-20-created backdated order),
    // gross 10,200, discounts 100, COGS 6,200, fulfillment 170,
    // fees 25, online DCR 60, booked 500 (undated order), cash 3,160.
    const rows = deriveDailyRollups(orders).filter(
      (r) => dhakaDayKey(r.date) === '2026-09-10',
    );
    const t = sumRollupRows(rows);
    expect(t.recognisedOrders).toBe(7);
    expect(toCents(t.grossSales)).toBe(toCents(10200));
    expect(toCents(t.discounts)).toBe(toCents(100));
    expect(toCents(t.netSales)).toBe(toCents(10100));
    expect(toCents(t.cogs)).toBe(toCents(6200));
    expect(toCents(t.cogsNet)).toBe(toCents(6200));
    expect(toCents(t.fulfillmentCost)).toBe(toCents(170));
    expect(toCents(t.paymentFees)).toBe(toCents(25));
    expect(toCents(t.deliveryChargeRetained)).toBe(toCents(60));
    expect(toCents(t.bookedAmount)).toBe(toCents(500));
    expect(t.bookedOrders).toBe(1);
    expect(toCents(t.cashCollected)).toBe(toCents(3160));
    expect(toCents(t.grossProfit)).toBe(toCents(3900));
  });

  it('is idempotent: deriving twice yields identical rows', () => {
    const a = deriveDailyRollups(orders);
    const b = deriveDailyRollups(orders);
    expect(b).toEqual(a);
  });

  it('produces no bucket for an undated delivery (only cash/booked)', () => {
    const undated = orders.find((o) => o.id === 'order-9')!;
    const rows = deriveDailyRollups([undated]);
    expect(rows).toHaveLength(1);
    expect(rows[0].recognisedOrders).toBe(0);
    expect(toCents(rows[0].grossSales)).toBe(0);
    expect(toCents(rows[0].cashCollected)).toBe(toCents(500));
    expect(rows[0].bookedOrders).toBe(1);
  });
});
