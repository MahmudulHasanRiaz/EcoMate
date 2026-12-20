/**
 * Analytics daily rollup — pure derivation (Chunk 1, Piece E).
 *
 * Turns P&L candidate orders into per-(Dhaka day, status, channel) rollup
 * buckets. Pure functions only: no Prisma, no DB access, no Nest wiring.
 *
 * The derivation mirrors `computePnl` (analytics-pnl.service.ts)
 * operation-for-operation so the rollup FOOTS to it: same
 * resolveRevenueEvent / resolveReturn / resolvePartialRecognition /
 * allocateDiscount / computeReceivedReturnImpact / classifyRefund /
 * inferDeliveryChargeRetained / collectionKindOf calls, same branch
 * structure, same float expressions. The ONLY difference is bucketing:
 * computePnl accumulates one global total for a query range, while this
 * module accumulates each additive term into the bucket of the Dhaka day
 * of the event that produced it. Summing buckets over a range must
 * therefore reproduce computePnl over the same range — that identity is
 * the footing test (rollups/__tests__/rollup-derive.spec.ts), using
 * computePnl itself as the oracle.
 *
 * Event dating (each measure dated by its own event day):
 * - Recognition measures: recognition day (revenueDate, or Partial date).
 * - Whole-order reversal + received-return measures: return event day.
 * - Refund measures: refund event day (processedAt ?? createdAt).
 * - Cash / booked: payment / order createdAt day.
 * - Fees and the online delivery-charge inference belong to the
 *   RECOGNITION bucket: computePnl sums them over all PAID payments /
 *   all completed refunds of a recognised order with no date filter.
 *
 * Deliberately NOT derived here (see the schema docblock + README):
 * marketing cost, operating expenses, and the range-independent
 * diagnostics (undated deliveries, returnReceivedUndatedEvents, strip
 * counters). Those cannot be summed over days.
 *
 * Known edge — whole-order-reversal receive-damage cost (documented, not
 * hidden): computePnl adds a reversal's receiveDamageCost only when the
 * TIMELINE return transition is in range AND the receipt is in range (a
 * conjunction of two days). A single-day grain cannot represent that
 * conjunction exactly. This module buckets receiveDamageCost by the
 * RECEIPT day and includes it only when the timeline-return day equals
 * that receipt day (the standard flow: the same staff action writes both
 * on the same day). When a damaged receipt and its timeline return fall
 * on different days, the rollup omits the off-day portion; the gap is
 * exactly that portion's receiveDamageCost and is asserted (quantified)
 * in the footing spec — never silently claimed exact. Partial orders are
 * unaffected (their gate is range-independent) and foot exactly.
 */
import { PaymentStatus } from '../../database/shared-types';
import {
  allocateDiscount,
  classifyRefund,
  cogsLineState,
  fulfillmentCostState,
  inferDeliveryChargeRetained,
  resolvePartialRecognition,
  resolveReturn,
  resolveRevenueEvent,
} from '../metric-contract';
import { collectionKindOf } from '../settlement-source';
import {
  computeReceivedReturnImpact,
  receivedReturnQuantities,
  RECEIVED_RETURN_STATUSES,
  type ReceivedReturnEvent,
} from '../../common/finance/return-impact';
import type { PnlOrderInput } from '../analytics-pnl.service';
import {
  dhakaDateString,
  dhakaDateParts,
  startOfDhakaDay,
  endOfDhakaDay,
} from '../../common/utils/dhaka-time';

/** One order as the rollup sees it: a P&L candidate + resolved channel. */
export interface RollupOrderInput extends PnlOrderInput {
  /**
   * Channel string resolved by the service (canonical V2 when set, else
   * legacy mapped through LEGACY_CHANNEL_TO_V2, else the unmapped legacy
   * value, else 'UNKNOWN'). Never null — NULLs break the unique key.
   */
  channel: string;
}

/** One derived bucket: money is plain numbers (2dp after rounding). */
export interface DailyRollupRow {
  /** UTC midnight of the Dhaka calendar day (@db.Date stores the date). */
  date: Date;
  status: string;
  channel: string;
  recognisedOrders: number;
  grossSales: number;
  discounts: number;
  cogs: number;
  fulfillmentCost: number;
  paymentFees: number;
  deliveryChargeRetained: number;
  partialOrders: number;
  partialGrossSales: number;
  partialNetSales: number;
  partialReturnedAmount: number;
  costNotSetUnits: number;
  costNotSetAmount: number;
  costNotSetLines: number;
  cogsActualUnits: number;
  cogsEstimatedUnits: number;
  cogsUnavailableUnits: number;
  cogsUnavailableItems: number;
  shipActualOrders: number;
  shipEstimatedOrders: number;
  shipUnavailableOrders: number;
  paidPayments: number;
  paymentsWithFee: number;
  paymentsWithoutFee: number;
  onlineRecognisedOrders: number;
  codRecognisedOrders: number;
  codSettledOrders: number;
  codUnsettledOrders: number;
  deliveryChargeInferences: number;
  excludedCodShippingCharge: number;
  returnsAmount: number;
  returnedCogs: number;
  damagedCogs: number;
  returnEvents: number;
  receivedReturnEvents: number;
  refundsReversal: number;
  informationalRefunds: number;
  cashCollected: number;
  cashPayments: number;
  bookedAmount: number;
  bookedOrders: number;
  netSales: number;
  cogsNet: number;
}

/** Dhaka day key ('YYYY-MM-DD') of an instant. */
export function dhakaDayKey(at: Date): string {
  return dhakaDateString(at);
}

/** UTC-midnight Date of the Dhaka calendar day containing `at`. */
export function dhakaDayDate(at: Date): Date {
  const p = dhakaDateParts(at);
  return new Date(Date.UTC(p.year, p.month - 1, p.day));
}

/** UTC-midnight Date of a 'YYYY-MM-DD' Dhaka day key. */
export function dhakaDayDateFromKey(dayKey: string): Date {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/** Inclusive [start, end] instants of a Dhaka day (for range helpers). */
export function dhakaDayInstants(dayKey: string): {
  start: Date;
  end: Date;
} {
  const at = dhakaDayDateFromKey(dayKey);
  return { start: startOfDhakaDay(at), end: endOfDhakaDay(at) };
}

/** Round a float total to integer cents (the footing comparison unit). */
export function toCents(n: number): number {
  return Math.round(n * 100);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

type MutableBucket = DailyRollupRow;

function emptyBucket(date: Date, status: string, channel: string): MutableBucket {
  return {
    date,
    status,
    channel,
    recognisedOrders: 0,
    grossSales: 0,
    discounts: 0,
    cogs: 0,
    fulfillmentCost: 0,
    paymentFees: 0,
    deliveryChargeRetained: 0,
    partialOrders: 0,
    partialGrossSales: 0,
    partialNetSales: 0,
    partialReturnedAmount: 0,
    costNotSetUnits: 0,
    costNotSetAmount: 0,
    costNotSetLines: 0,
    cogsActualUnits: 0,
    cogsEstimatedUnits: 0,
    cogsUnavailableUnits: 0,
    cogsUnavailableItems: 0,
    shipActualOrders: 0,
    shipEstimatedOrders: 0,
    shipUnavailableOrders: 0,
    paidPayments: 0,
    paymentsWithFee: 0,
    paymentsWithoutFee: 0,
    onlineRecognisedOrders: 0,
    codRecognisedOrders: 0,
    codSettledOrders: 0,
    codUnsettledOrders: 0,
    deliveryChargeInferences: 0,
    excludedCodShippingCharge: 0,
    returnsAmount: 0,
    returnedCogs: 0,
    damagedCogs: 0,
    returnEvents: 0,
    receivedReturnEvents: 0,
    refundsReversal: 0,
    informationalRefunds: 0,
    cashCollected: 0,
    cashPayments: 0,
    bookedAmount: 0,
    bookedOrders: 0,
    netSales: 0,
    cogsNet: 0,
  };
}

/**
 * Distinct Dhaka days touched by an order's received-return events:
 * every dated receipt day plus every dated later-damage log day. The
 * derivation calls computeReceivedReturnImpact once per such day with
 * range = that day; the helper's undated-first quantity-cap walk is
 * re-run identically each time, so per-day values sum exactly to the
 * range value (verified by the footing spec).
 */
export function receivedReturnDays(
  returns: ReceivedReturnEvent[] | undefined,
): string[] {
  const days = new Set<string>();
  for (const r of returns ?? []) {
    if (r.receivedAt) {
      const at =
        r.receivedAt instanceof Date
          ? r.receivedAt
          : new Date(r.receivedAt as unknown as string);
      if (!Number.isNaN(at.getTime())) days.add(dhakaDayKey(at));
    }
    if (!Array.isArray(r.items)) continue;
    for (const line of r.items as Record<string, unknown>[]) {
      if (!line || typeof line !== 'object') continue;
      const log = (line as { damageLog?: unknown }).damageLog;
      if (!Array.isArray(log)) continue;
      for (const e of log as Record<string, unknown>[]) {
        if (!e || typeof e !== 'object' || e.phase !== 'later') continue;
        const at = new Date(e.at as string);
        if (!Number.isNaN(at.getTime())) days.add(dhakaDayKey(at));
      }
    }
  }
  return [...days].sort();
}

/** All Dhaka days an order touches (for refreshOrder discovery). */
export function touchedDays(order: RollupOrderInput): string[] {
  const days = new Set<string>();
  const rev = resolveRevenueEvent({
    timeline: order.timeline ?? [],
    dispatchDeliveredAt: order.dispatchDeliveredAt ?? null,
    currentStatus: order.status,
  });
  const partial = resolvePartialRecognition(order.status, order.timeline ?? []);
  const revenueDate = rev.recognised ? rev.revenueDate : partial.partialAt;
  if (revenueDate) days.add(dhakaDayKey(revenueDate));
  const ret = resolveReturn(order.timeline ?? [], rev.revenueDate);
  if (ret.returnAt) days.add(dhakaDayKey(ret.returnAt));
  for (const r of order.refunds ?? []) {
    const at = r.processedAt ?? r.createdAt;
    if (at) days.add(dhakaDayKey(at));
  }
  for (const p of order.payments ?? []) {
    if (p.status === PaymentStatus.PAID && p.createdAt) {
      days.add(dhakaDayKey(p.createdAt));
    }
  }
  if (order.createdAt) days.add(dhakaDayKey(order.createdAt));
  for (const d of receivedReturnDays(order.receivedReturns)) days.add(d);
  return [...days].sort();
}

/**
 * Derive per-day rollup buckets for a set of P&L candidate orders.
 * Mirrors computePnl's arithmetic exactly; see the module docblock.
 */
export function deriveDailyRollups(orders: RollupOrderInput[]): DailyRollupRow[] {
  const buckets = new Map<string, MutableBucket>();

  const bucketFor = (at: Date, status: string, channel: string): MutableBucket => {
    const key = `${dhakaDayKey(at)}|${status}|${channel}`;
    let b = buckets.get(key);
    if (!b) {
      b = emptyBucket(dhakaDayDate(at), status, channel);
      buckets.set(key, b);
    }
    return b;
  };

  for (const order of orders) {
    const status = order.status;
    const channel = order.channel;

    const rev = resolveRevenueEvent({
      timeline: order.timeline ?? [],
      dispatchDeliveredAt: order.dispatchDeliveredAt ?? null,
      currentStatus: order.status,
    });
    const ret = resolveReturn(order.timeline ?? [], rev.revenueDate);
    const partial = resolvePartialRecognition(order.status, order.timeline ?? []);
    const revenueDate = rev.recognised ? rev.revenueDate : partial.partialAt;
    const recognisedEver = rev.recognised || partial.recognised;

    const lineGrosses = order.items.map(
      (i) => i.price * i.quantity + (i.addonAmount ?? 0),
    );
    const grossSum = lineGrosses.reduce((s, g) => s + g, 0);
    const effectiveDiscount =
      order.discountType === 'percentage'
        ? order.subtotal * (order.discount / 100)
        : order.discount;
    const allocated = allocateDiscount(lineGrosses, effectiveDiscount);
    const lineNets = allocated.map((a) => a.net);

    // --- Whole-order reversal: dated by the timeline return day. -------
    if (rev.recognised) {
      if (ret.reversesRevenue && ret.returnAt) {
        const b = bucketFor(ret.returnAt, status, channel);
        b.returnEvents += 1;
        b.returnsAmount += lineNets.reduce((s, n) => s + n, 0);
        for (const item of order.items) {
          if (item.costSnapshot !== null && item.costSnapshot !== undefined) {
            b.returnedCogs += item.costSnapshot * item.quantity;
          }
          b.returnedCogs += item.addonCostAmount ?? 0;
        }
      }
      // Refunds: dated by the refund event day, D7 classification exactly
      // as computePnl (a dated return already took the reversal, so a
      // later refund is informational; an undated return takes nothing,
      // so a dated refund is the reversal).
      const wasReturned = ret.reversesRevenue && ret.returnAt !== null;
      for (const refund of order.refunds) {
        if (refund.status !== 'completed') continue;
        const treatment = classifyRefund({ wasDelivered: true, wasReturned });
        const at = refund.processedAt ?? refund.createdAt;
        const b = bucketFor(at, status, channel);
        if (treatment === 'reversal') b.refundsReversal += refund.amount;
        else if (treatment === 'informational') {
          b.informationalRefunds += refund.amount;
        }
      }
    } else {
      // Never delivered: not a reversal, but completed refunds still count
      // as informational Total Refunds (computePnl else-branch).
      for (const refund of order.refunds) {
        if (refund.status !== 'completed') continue;
        const at = refund.processedAt ?? refund.createdAt;
        const b = bucketFor(at, status, channel);
        b.informationalRefunds += refund.amount;
      }
    }

    // --- Item-level received returns: dated per receipt / damage day. ---
    const orderReturnItems = order.items.map((i) => ({
      productId: i.productId ?? null,
      variantId: i.variantId ?? null,
      price: i.price,
      quantity: i.quantity,
      costSnapshot: i.costSnapshot,
      addonAmount: i.addonAmount ?? 0,
      addonCostAmount: i.addonCostAmount ?? 0,
    }));
    if (recognisedEver && (order.receivedReturns?.length ?? 0) > 0) {
      for (const dayKey of receivedReturnDays(order.receivedReturns)) {
        const { start, end } = dhakaDayInstants(dayKey);
        const impact = computeReceivedReturnImpact({
          returns: order.receivedReturns ?? [],
          orderItems: orderReturnItems,
          range: { start, end },
        });
        const dayDate = dhakaDayDateFromKey(dayKey);
        if (rev.recognised && !partial.recognised && !ret.reversesRevenue) {
          const b = bucketFor(dayDate, status, channel);
          b.returnsAmount += impact.value;
          b.returnedCogs += impact.cogsReversal;
          b.receivedReturnEvents += impact.events;
        }
        // Receive-damage cost: Partial orders take it whenever the receipt
        // is in range (gate is range-independent); a whole-order reversal
        // takes it only when the timeline-return day IS this receipt day
        // (the conjunction edge — see module docblock).
        if (
          partial.recognised ||
          (ret.reversesRevenue &&
            ret.returnAt !== null &&
            dhakaDayKey(ret.returnAt) === dayKey)
        ) {
          const b = bucketFor(dayDate, status, channel);
          b.damagedCogs += impact.receiveDamageCost;
        }
        // Later damage is always event-dated by the damage log itself.
        if (impact.laterDamageExpense !== 0) {
          const b = bucketFor(dayDate, status, channel);
          b.damagedCogs += impact.laterDamageExpense;
        }
      }
    }

    // --- Recognition measures: dated by the recognition day. -----------
    if (recognisedEver && revenueDate) {
      const b = bucketFor(revenueDate, status, channel);
      b.recognisedOrders += 1;

      if (partial.recognised) {
        const returnedQty = receivedReturnQuantities({
          returns: order.receivedReturns ?? [],
          orderItems: orderReturnItems,
        });
        let keptGross = 0;
        let keptNet = 0;
        for (let i = 0; i < order.items.length; i++) {
          const item = order.items[i];
          const kept = Math.max(0, item.quantity - (returnedQty[i] ?? 0));
          if (kept === 0) continue;
          const keptShare = kept / item.quantity;
          keptGross += item.price * kept + (item.addonAmount ?? 0) * keptShare;
          keptNet += lineNets[i] * keptShare;
          b.partialReturnedAmount +=
            item.price * (item.quantity - kept) +
            (item.addonAmount ?? 0) * (1 - keptShare);
          b.cogs += (item.addonCostAmount ?? 0) * keptShare;

          if (
            item.costType === 'not_set' &&
            item.costSnapshot !== null &&
            item.costSnapshot !== undefined
          ) {
            b.cogs += item.costSnapshot * kept;
            b.costNotSetUnits += kept;
            b.costNotSetAmount += item.costSnapshot * kept;
            b.costNotSetLines += 1;
            continue;
          }
          const state = cogsLineState({
            costSnapshot: item.costSnapshot,
            costType: item.costType === 'not_set' ? null : item.costType,
          });
          if (item.costSnapshot !== null && item.costSnapshot !== undefined) {
            b.cogs += item.costSnapshot * kept;
            if (state === 'actual') b.cogsActualUnits += kept;
            else b.cogsEstimatedUnits += kept;
          } else {
            b.cogsUnavailableUnits += kept;
            b.cogsUnavailableItems += 1;
          }
        }
        b.grossSales += keptGross;
        b.discounts += keptGross - keptNet;
        b.partialOrders += 1;
        b.partialGrossSales += keptGross;
        b.partialNetSales += keptNet;
      } else {
        b.grossSales += grossSum;
        b.discounts += allocated.reduce((s, a) => s + a.allocated, 0);

        for (let i = 0; i < order.items.length; i++) {
          const item = order.items[i];
          b.cogs += item.addonCostAmount ?? 0;
          if (
            item.costType === 'not_set' &&
            item.costSnapshot !== null &&
            item.costSnapshot !== undefined
          ) {
            b.cogs += item.costSnapshot * item.quantity;
            b.costNotSetUnits += item.quantity;
            b.costNotSetAmount += item.costSnapshot * item.quantity;
            b.costNotSetLines += 1;
            continue;
          }
          const state = cogsLineState({
            costSnapshot: item.costSnapshot,
            costType: item.costType === 'not_set' ? null : item.costType,
          });
          if (item.costSnapshot !== null && item.costSnapshot !== undefined) {
            b.cogs += item.costSnapshot * item.quantity;
            if (state === 'actual') b.cogsActualUnits += item.quantity;
            else b.cogsEstimatedUnits += item.quantity;
          } else {
            b.cogsUnavailableUnits += item.quantity;
            b.cogsUnavailableItems += 1;
          }
        }
      }

      const shipState = fulfillmentCostState({
        shippingCost: order.shippingCost ?? null,
        shippingCostSource: order.shippingCostSource ?? null,
      });
      b.fulfillmentCost += order.shippingCost ?? 0;
      if (shipState === 'actual') b.shipActualOrders += 1;
      else if (shipState === 'estimated') b.shipEstimatedOrders += 1;
      else b.shipUnavailableOrders += 1;

      for (const payment of order.payments) {
        if (payment.status !== PaymentStatus.PAID) continue;
        b.paidPayments += 1;
        if (payment.feeAmount !== null && payment.feeAmount !== undefined) {
          b.paymentFees += payment.feeAmount;
          b.paymentsWithFee += 1;
        } else {
          b.paymentsWithoutFee += 1;
        }
      }

      const kind = collectionKindOf(order.paymentOptionType);
      if (kind === 'online') {
        b.onlineRecognisedOrders += 1;
        const refundTotal = order.refunds
          .filter((r) => r.status === 'completed')
          .reduce((s, r) => s + r.amount, 0);
        const outcome = inferDeliveryChargeRetained({
          shippingCharge: order.shippingCharge,
          refundAmount: refundTotal,
          collection: 'online',
        });
        b.deliveryChargeRetained += outcome.retained ?? 0;
        if (outcome.inference !== 'none') b.deliveryChargeInferences += 1;
      } else {
        b.codRecognisedOrders += 1;
        const collection = order.codCollection;
        const retained =
          collection && collection.state === 'actual'
            ? collection.deliveryChargeRetained
            : null;
        if (retained !== null && retained !== undefined) {
          b.deliveryChargeRetained += Number(retained) || 0;
          b.codSettledOrders += 1;
        } else {
          b.codUnsettledOrders += 1;
          b.excludedCodShippingCharge += order.shippingCharge;
        }
      }
    }

    // --- Cash lens: dated by payment createdAt (all PAID payments of the
    // order, recognised or not — same as buildReport's cash query). ------
    for (const payment of order.payments) {
      if (payment.status !== PaymentStatus.PAID) continue;
      const b = bucketFor(payment.createdAt, status, channel);
      b.cashCollected += payment.amount;
      b.cashPayments += 1;
    }

    // --- Booked lens: dated by order createdAt. -------------------------
    if (order.createdAt) {
      const b = bucketFor(order.createdAt, status, channel);
      b.bookedOrders += 1;
      b.bookedAmount += order.total;
    }
  }

  // Row-local derivations (additive over days) + cent rounding.
  const rows: DailyRollupRow[] = [];
  for (const b of buckets.values()) {
    b.netSales =
      b.grossSales - b.discounts - b.returnsAmount - b.refundsReversal;
    b.cogsNet = b.cogs - b.returnedCogs + b.damagedCogs;
    for (const k of [
      'grossSales',
      'discounts',
      'cogs',
      'fulfillmentCost',
      'paymentFees',
      'deliveryChargeRetained',
      'partialGrossSales',
      'partialNetSales',
      'partialReturnedAmount',
      'costNotSetAmount',
      'excludedCodShippingCharge',
      'returnsAmount',
      'returnedCogs',
      'damagedCogs',
      'refundsReversal',
      'informationalRefunds',
      'cashCollected',
      'bookedAmount',
      'netSales',
      'cogsNet',
    ] as const) {
      b[k] = round2(b[k]);
    }
    rows.push(b);
  }
  rows.sort(
    (a, b) =>
      a.date.getTime() - b.date.getTime() ||
      a.status.localeCompare(b.status) ||
      a.channel.localeCompare(b.channel),
  );
  return rows;
}

/** Summed totals over a set of rollup rows (range reads + footing). */
export interface RollupTotals {
  recognisedOrders: number;
  grossSales: number;
  discounts: number;
  returnsAmount: number;
  refundsReversal: number;
  informationalRefunds: number;
  netSales: number;
  cogs: number;
  returnedCogs: number;
  damagedCogs: number;
  cogsNet: number;
  fulfillmentCost: number;
  paymentFees: number;
  deliveryChargeRetained: number;
  cashCollected: number;
  cashPayments: number;
  bookedAmount: number;
  bookedOrders: number;
  partialOrders: number;
  partialGrossSales: number;
  partialNetSales: number;
  partialReturnedAmount: number;
  returnEvents: number;
  receivedReturnEvents: number;
  grossProfit: number;
}

export function sumRollupRows(rows: DailyRollupRow[]): RollupTotals {
  const t: RollupTotals = {
    recognisedOrders: 0,
    grossSales: 0,
    discounts: 0,
    returnsAmount: 0,
    refundsReversal: 0,
    informationalRefunds: 0,
    netSales: 0,
    cogs: 0,
    returnedCogs: 0,
    damagedCogs: 0,
    cogsNet: 0,
    fulfillmentCost: 0,
    paymentFees: 0,
    deliveryChargeRetained: 0,
    cashCollected: 0,
    cashPayments: 0,
    bookedAmount: 0,
    bookedOrders: 0,
    partialOrders: 0,
    partialGrossSales: 0,
    partialNetSales: 0,
    partialReturnedAmount: 0,
    returnEvents: 0,
    receivedReturnEvents: 0,
    grossProfit: 0,
  };
  for (const r of rows) {
    t.recognisedOrders += r.recognisedOrders;
    t.grossSales += r.grossSales;
    t.discounts += r.discounts;
    t.returnsAmount += r.returnsAmount;
    t.refundsReversal += r.refundsReversal;
    t.informationalRefunds += r.informationalRefunds;
    t.netSales += r.netSales;
    t.cogs += r.cogs;
    t.returnedCogs += r.returnedCogs;
    t.damagedCogs += r.damagedCogs;
    t.cogsNet += r.cogsNet;
    t.fulfillmentCost += r.fulfillmentCost;
    t.paymentFees += r.paymentFees;
    t.deliveryChargeRetained += r.deliveryChargeRetained;
    t.cashCollected += r.cashCollected;
    t.cashPayments += r.cashPayments;
    t.bookedAmount += r.bookedAmount;
    t.bookedOrders += r.bookedOrders;
    t.partialOrders += r.partialOrders;
    t.partialGrossSales += r.partialGrossSales;
    t.partialNetSales += r.partialNetSales;
    t.partialReturnedAmount += r.partialReturnedAmount;
    t.returnEvents += r.returnEvents;
    t.receivedReturnEvents += r.receivedReturnEvents;
  }
  // Round every additive field first, then derive grossProfit from the
  // rounded values so grossProfit == netSales - cogsNet exactly in cents.
  for (const k of Object.keys(t) as (keyof RollupTotals)[]) {
    if (k === 'grossProfit') continue;
    t[k] = round2(t[k]);
  }
  t.grossProfit = round2(t.netSales - t.cogsNet);
  return t;
}

/** Keep the RECEIVED import referenced (status set is the contract). */
export const RECEIVED_STATUSES = RECEIVED_RETURN_STATUSES;
