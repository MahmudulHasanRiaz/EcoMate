/**
 * Business analytics P&L service (P2 data layer, §2.5 ladder + §2.11 bridge).
 *
 * Delivered-only recognition per metric-contract (never duplicated here).
 * Gross Sales = Σ price×qty ONLY — Order.shippingCharge is never inside;
 * Order.total is read ONLY for the L1 Booked lens (intake), never for the
 * ladder; Order.paymentStatus is never a settlement input (D11).
 *
 * Date bases: revenue → Delivered transition (Dispatch.deliveredAt fallback);
 * returns → return transition; refunds → processedAt ?? createdAt; marketing →
 * spendDate ONLY (allocatedAt never); expenses → expenseDate; gateway fees →
 * the recognised order cohort (cost follows its revenue).
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  BusinessAnalyticsDrizzleRepository,
  selectBusinessAnalyticsReads,
} from './business-analytics-drizzle.repository';
import { CacheService } from '../cache/cache.service';
import {
  resolveRevenueEvent,
  resolveReturn,
  resolvePartialRecognition,
  allocateDiscount,
  classifyRefund,
  cogsLineState,
  fulfillmentCostState,
  marketingPeriodCost,
  inferDeliveryChargeRetained,
  computeContributionProfit,
  computeFulfillmentMargin,
  computeTotalBusinessContribution,
  computeNetProfit,
  computeOperatingProfit,
  computeNetProfitFromLedger,
  computeMargin,
  OTHER_COSTS_STATE,
  type CostState,
  type TimelineEntry,
  type MarketingConsumptionRow,
} from './metric-contract';
import { ladderState } from './analytics-coverage.util';
import { collectionKindOf, type CodCollectionResult } from './settlement-source';
import {
  computeReceivedReturnImpact,
  receivedReturnQuantities,
  RECEIVED_RETURN_STATUSES,
  type ReceivedReturnEvent,
} from '../common/finance/return-impact';
import { AnalyticsFulfillmentService } from './analytics-fulfillment.service';
import {
  AnalyticsFilterService,
  customerKeyOf,
  deriveCustomerSegments,
  recognisedCohortWhere,
  revenueWhere,
  undatedConsumptionRows,
  type ResolvedAnalyticsContext,
} from './analytics-filter.service';
import {
  createPnlComputeEngine,
  type PnlComputeEngine,
} from './analytics-compute-rs.adapter';
import type { AnalyticsFilterDto } from './analytics-filter.dto';
import {
  kpiOk,
  kpiZero,
  kpiNoData,
  kpiNotApplicable,
  buildMeta,
  analyticsCacheKey,
  analyticsCacheTtlMs,
  type KpiValue,
  type AnalyticsMeta,
} from './analytics-envelope.util';

// ---------------------------------------------------------------------------
// Pure inputs (Prisma rows mapped to plain numbers before entry).
// ---------------------------------------------------------------------------

export interface PnlItemInput {
  productId?: string | null;
  variantId?: string | null;
  price: number;
  quantity: number;
  costSnapshot: number | null;
  /**
   * 'not_set' = manual line with cost left blank (owner 2026-11-11,
   * Workstream C): costSnapshot holds the full price, so COGS counts it
   * exactly like any other snapshot — the line's profit contribution is 0 —
   * and the line is additionally surfaced in `costNotSet` so the missing
   * cost stays visible instead of silently reading as a real cost.
   */
  costType: 'actual' | 'estimated' | 'not_set' | null;
  /** Manual order line marker + name snapshot (Workstream C). */
  isManual?: boolean;
  manualName?: string | null;
  /** Customization add-on line totals (owner Q15) — revenue + cost. */
  addonAmount?: number;
  addonCostAmount?: number;
}

export interface PnlPaymentInput {
  amount: number;
  status: string;
  gatewayCode: string;
  feeAmount?: number | null;
  createdAt: Date;
}

export interface PnlRefundInput {
  amount: number;
  status: string;
  processedAt?: Date | null;
  createdAt: Date;
}

export interface PnlOrderInput {
  id: string;
  total: number;
  subtotal: number;
  shippingCharge: number;
  discount: number;
  discountType: 'flat' | 'percentage';
  status: string;
  timeline: TimelineEntry[];
  dispatchDeliveredAt?: Date | null;
  createdAt?: Date;
  paymentOptionType?: string | null;
  customerId?: string | null;
  customerPhone?: string | null;
  guestPhone?: string | null;
  shippingCost?: number | null;
  shippingCostSource?: 'manual' | 'courier_default' | null;
  items: PnlItemInput[];
  payments: PnlPaymentInput[];
  refunds: PnlRefundInput[];
  /** RECEIVED-or-later Return rows (item-level partial returns, §1). */
  receivedReturns?: ReceivedReturnEvent[];
  /** Authoritative COD collection (settlement source) for DCR (§5). */
  codCollection?: CodCollectionResult | null;
}

export interface PnlInput {
  range: { start: Date; end: Date };
  /** Recognised-candidate set: non-trashed orders matching column filters. */
  orders: PnlOrderInput[];
  bookedOrders: { createdAt: Date; total: number }[];
  /** PAID payments by createdAt (L3). */
  cashPayments: PnlPaymentInput[];
  /** spendDate-only contract: allocatedAt is never a financial date. */
  consumptions: MarketingConsumptionRow[];
  expenses: { amount: number; taxAmount: number; expenseDate: Date }[];
}

export interface PnlResult {
  recognisedOrders: number;
  grossSales: { amount: number };
  discounts: { amount: number };
  returns: { amount: number; receivedAmount: number; partialAmount: number };
  refundsReversal: { amount: number };
  informationalRefunds: number;
  returnEvents: number;
  /** Dated received-return events included in the Returns line. */
  returnReceivedEvents: number;
  returnReceivedUndatedEvents: number;
  partialRecognition: { orders: number; grossSales: number; netSales: number };
  netSales: { amount: number };
  cogs: { amount: number; state: CostState };
  /**
   * Manual lines whose cost was never set (Workstream C): their COGS is
   * already inside `cogs` at full price; this bucket makes the "cost not
   * set" flag visible at P&L level (units, COGS amount, line count).
   */
  costNotSet: { units: number; amount: number; lines: number };
  returnedCogs: { amount: number };
  /** Damage loss re-expensed at its own event date (never a restock). */
  damagedCogs: { amount: number };
  grossProfit: { amount: number };
  fulfillmentCost: { amount: number; state: CostState };
  paymentFees: { amount: number; state: CostState };
  marketingCost: { amount: number; state: CostState };
  contributionProfit: { amount: number };
  operatingExpenses: { amount: number };
  operatingProfit: { amount: number };
  otherCosts: { value: null; state: CostState };
  netProfit: { amount: number };
  margins: {
    gross: number | null;
    contribution: number | null;
    operating: number | null;
    net: number | null;
  };
  coverage: {
    cogs: {
      actualPct: number;
      estimatedPct: number;
      unavailableUnits: number;
      unavailableItems: number;
    };
    shipping: { actualOrders: number; estimatedOrders: number; unavailableOrders: number };
    fees: { paidPayments: number; withFee: number; withoutFee: number };
    marketing: { datedRows: number; undatedRows: number; datedAmount: number; undatedAmount: number };
    delivery: { onlineOrders: number; codOrders: number; collectionUnavailableOrders: number };
  };
  bridge: {
    contributionProfit: number;
    deliveryChargeRetained: number;
    deliveryChargeRetainedState: 'actual' | 'unavailable';
    fulfillmentMargin: number;
    totalBusinessContribution: number;
    operatingProfit: number;
    netProfit: number;
    /** Structural R15 guard: FM is never an operand. */
    operands: ['contributionProfit', 'deliveryChargeRetained'];
    codRecognisedOrders: number;
    codSettledOrders: number;
    codUnsettledOrders: number;
    excludedCodShippingCharge: number;
    shippingRefundInferences: number;
  };
  lenses: { booked: number; recognised: number; cashCollected: number };
  strip: {
    bookedOrders: number;
    bookedAmount: number;
    recognised: number;
    inFulfilment: number;
    delivered: number;
    notYetRecognised: number;
    recognitionRate: number | null;
    dateSourceMix: { timeline: number; dispatch: number };
    undatedDeliveries: number;
  };
}

function inRange(at: Date | null, range: { start: Date; end: Date }): boolean {
  return at !== null && at >= range.start && at <= range.end;
}

export function computePnl(input: PnlInput): PnlResult {
  const { range } = input;
  let recognisedOrders = 0;
  let gross = 0;
  let discounts = 0;
  let returns = 0;
  let refundsReversal = 0;
  let informationalRefunds = 0;
  let returnEvents = 0;
  let returnsReceivedValue = 0;
  let returnsPartialValue = 0;
  let receivedReturnEvents = 0;
  let receivedReturnUndatedEvents = 0;
  let partialOrders = 0;
  let partialGross = 0;
  let partialNet = 0;
  let cogs = 0;
  let returnedCogs = 0;
  let damagedCogsExpense = 0;
  let cogsActualUnits = 0;
  let cogsEstimatedUnits = 0;
  let cogsUnavailableUnits = 0;
  let cogsUnavailableItems = 0;
  let costNotSetUnits = 0;
  let costNotSetAmount = 0;
  let costNotSetLines = 0;
  let fulfillment = 0;
  let shipActual = 0;
  let shipEstimated = 0;
  let shipUnavailable = 0;
  let fees = 0;
  let feesState: 'actual' | 'unavailable' = 'actual';
  let paidPayments = 0;
  let withFee = 0;
  let withoutFee = 0;
  let dcr = 0;
  let codRecognised = 0;
  let codSettled = 0;
  let codUnsettled = 0;
  let excludedCodShipping = 0;
  let inferences = 0;
  let onlineRecognised = 0;
  let dateTimeline = 0;
  let dateDispatch = 0;
  let undated = 0;
  let deliveredInRange = 0;
  let inFulfilment = 0;
  let notYetRecognised = 0;

  for (const order of input.orders) {
    const rev = resolveRevenueEvent({
      timeline: order.timeline ?? [],
      dispatchDeliveredAt: order.dispatchDeliveredAt ?? null,
      currentStatus: order.status,
    });
    if (rev.undatedDelivery) undated += 1;

    const ret = resolveReturn(
      order.timeline ?? [],
      rev.revenueDate,
    );

    // Partial-delivery recognition (§3): kept items earn revenue on the
    // latest dated Partial transition. Status alone never invents a date.
    const partial = resolvePartialRecognition(order.status, order.timeline ?? []);
    const revenueDate = rev.recognised ? rev.revenueDate : partial.partialAt;

    // Event-dated lines (returns + refund reversals) belong to the period of
    // the EVENT, not the revenue period: a delivery-recognised order returned
    // or refunded in range reverses here even when delivered earlier (P1 is
    // never rewritten).
    const recognisedEver = rev.recognised || partial.recognised;
    const inCohort = recognisedEver && inRange(revenueDate, range);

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

    if (rev.recognised) {
      if (ret.reversesRevenue && inRange(ret.returnAt, range)) {
        returnEvents += 1;
        returns += lineNets.reduce((s, n) => s + n, 0);
        for (const item of order.items) {
          if (item.costSnapshot !== null && item.costSnapshot !== undefined) {
            returnedCogs += item.costSnapshot * item.quantity;
          }
          // The frozen add-on cost reverses with the line (Q15).
          returnedCogs += item.addonCostAmount ?? 0;
        }
      }
      // A dated return already takes the reversal (in whichever period it
      // landed); a later refund is informational only. An undated return
      // takes nothing, so a dated refund is the reversal (D7, R12).
      const wasReturned = ret.reversesRevenue && ret.returnAt !== null;
      for (const refund of order.refunds) {
        if (refund.status !== 'completed') continue;
        const treatment = classifyRefund({ wasDelivered: true, wasReturned });
        const at = refund.processedAt ?? refund.createdAt;
        if (treatment === 'reversal') {
          if (inRange(at, range)) refundsReversal += refund.amount;
        } else if (treatment === 'informational') {
          if (inRange(at, range)) informationalRefunds += refund.amount;
        }
      }
    } else {
      // Never delivered: not a reversal (nothing was recognised), but the
      // completed refund still counts in Total Refunds (informational), which
      // covers ALL completed refunds. It lives in Fulfillment Economics.
      for (const refund of order.refunds) {
        if (refund.status !== 'completed') continue;
        const at = refund.processedAt ?? refund.createdAt;
        if (inRange(at, range)) informationalRefunds += refund.amount;
      }
    }

    // §1 item-level partial returns — delivered orders only. A whole-order
    // reversal already took the full net + COGS (R12): never add item-level
    // deductions on top. Partial orders exclude returned units from their
    // kept recognition instead (below), so they never deduct twice either.
    const orderReturnItems = order.items.map((i) => ({
      productId: i.productId ?? null,
      variantId: i.variantId ?? null,
      price: i.price,
      quantity: i.quantity,
      costSnapshot: i.costSnapshot,
      addonAmount: i.addonAmount ?? 0,
      addonCostAmount: i.addonCostAmount ?? 0,
    }));
    const returnImpact =
      recognisedEver && (order.receivedReturns?.length ?? 0) > 0
        ? computeReceivedReturnImpact({
            returns: order.receivedReturns ?? [],
            orderItems: orderReturnItems,
            range,
          })
        : null;
    if (returnImpact) {
      if (rev.recognised && !partial.recognised && !ret.reversesRevenue) {
        returns += returnImpact.value;
        returnsReceivedValue += returnImpact.value;
        returnedCogs += returnImpact.cogsReversal;
        receivedReturnEvents += returnImpact.events;
        receivedReturnUndatedEvents += returnImpact.undatedEvents;
      }
      // Damaged units never restocked: their cost stays a loss. For a partial
      // order, kept-item recognition already excluded every returned unit, so
      // the receive-damaged portion must be expensed explicitly. A whole-order
      // reversal reverses the full line; the damaged portion is added back at
      // its own event date so prior periods are never rewritten.
      if (partial.recognised || (ret.reversesRevenue && inRange(ret.returnAt, range))) {
        damagedCogsExpense += returnImpact.receiveDamageCost;
      }
      // Later damage is always event-dated by the damage log itself.
      damagedCogsExpense += returnImpact.laterDamageExpense;
    }

    if (!inCohort) {
      // Pipeline accounting for the recognition strip (snapshot over the
      // candidate set; cancelled orders are simply not in fulfilment).
      if (!recognisedEver && !rev.undatedDelivery && order.status !== 'Cancelled') {
        inFulfilment += 1;
      }
      if (
        order.createdAt &&
        order.createdAt >= range.start &&
        order.createdAt <= range.end &&
        !recognisedEver
      ) {
        notYetRecognised += 1;
      }
      continue;
    }

    recognisedOrders += 1;
    if (partial.recognised) dateTimeline += 1;
    else {
      if (rev.revenueDateSource === 'timeline') dateTimeline += 1;
      if (rev.revenueDateSource === 'dispatch') dateDispatch += 1;
    }
    const deliveredTransition = (order.timeline ?? []).some(
      (e) =>
        e.status === 'Delivered' &&
        inRange(
          (() => {
            const d = new Date(e.timestamp);
            return Number.isNaN(d.getTime()) ? null : d;
          })(),
          range,
        ),
    );
    if (deliveredTransition) deliveredInRange += 1;

    if (partial.recognised) {
      // Kept-items recognition: order items minus received-returned units.
      // Courier-reported undelivered quantities are not carried by Dispatch
      // (status text only), so the derivable kept portion is used.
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
        returnsPartialValue +=
          item.price * (item.quantity - kept) +
          (item.addonAmount ?? 0) * (1 - keptShare);
        // Add-on cost is a frozen recorded figure: it joins COGS for the
        // kept share whether or not the base cost snapshot exists (Q15).
        cogs += (item.addonCostAmount ?? 0) * keptShare;

        if (
          item.costType === 'not_set' &&
          item.costSnapshot !== null &&
          item.costSnapshot !== undefined
        ) {
          // Manual line, cost blank (Workstream C): the snapshot IS the
          // full price — COGS counts it, profit contribution is 0, and the
          // line is flagged in the costNotSet bucket (never 'unavailable':
          // a cost figure exists, it is just known to be a placeholder).
          cogs += item.costSnapshot * kept;
          costNotSetUnits += kept;
          costNotSetAmount += item.costSnapshot * kept;
          costNotSetLines += 1;
          continue;
        }
        const state = cogsLineState({
          costSnapshot: item.costSnapshot,
          costType: item.costType === 'not_set' ? null : item.costType,
        });
        if (item.costSnapshot !== null && item.costSnapshot !== undefined) {
          cogs += item.costSnapshot * kept;
          if (state === 'actual') cogsActualUnits += kept;
          else cogsEstimatedUnits += kept;
        } else {
          cogsUnavailableUnits += kept;
          cogsUnavailableItems += 1;
        }
      }
      gross += keptGross;
      discounts += keptGross - keptNet;
      partialOrders += 1;
      partialGross += keptGross;
      partialNet += keptNet;
    } else {
      gross += grossSum;
      discounts += allocated.reduce((s, a) => s + a.allocated, 0);

      for (let i = 0; i < order.items.length; i++) {
        const item = order.items[i];
        // Add-on cost is frozen on the line (Q15): always part of COGS.
        cogs += item.addonCostAmount ?? 0;
        if (
          item.costType === 'not_set' &&
          item.costSnapshot !== null &&
          item.costSnapshot !== undefined
        ) {
          // Manual line, cost blank (Workstream C): COGS = full price
          // (profit contribution 0), flagged in the costNotSet bucket.
          cogs += item.costSnapshot * item.quantity;
          costNotSetUnits += item.quantity;
          costNotSetAmount += item.costSnapshot * item.quantity;
          costNotSetLines += 1;
          continue;
        }
        const state = cogsLineState({
          costSnapshot: item.costSnapshot,
          costType: item.costType === 'not_set' ? null : item.costType,
        });
        if (item.costSnapshot !== null && item.costSnapshot !== undefined) {
          cogs += item.costSnapshot * item.quantity;
          if (state === 'actual') cogsActualUnits += item.quantity;
          else cogsEstimatedUnits += item.quantity;
        } else {
          // Unavailable units are counted, never summed as zero; the current
          // standardCost is never consulted (no back-fill, §2.3).
          cogsUnavailableUnits += item.quantity;
          cogsUnavailableItems += 1;
        }
      }
    }

    const shipState = fulfillmentCostState({
      shippingCost: order.shippingCost ?? null,
      shippingCostSource: order.shippingCostSource ?? null,
    });
    fulfillment += order.shippingCost ?? 0;
    if (shipState === 'actual') shipActual += 1;
    else if (shipState === 'estimated') shipEstimated += 1;
    else shipUnavailable += 1;

    for (const payment of order.payments) {
      if (payment.status !== PaymentStatus.PAID) continue;
      paidPayments += 1;
      if (payment.feeAmount !== null && payment.feeAmount !== undefined) {
        fees += payment.feeAmount;
        withFee += 1;
      } else {
        withoutFee += 1;
        feesState = 'unavailable';
      }
    }

    const kind = collectionKindOf(order.paymentOptionType);
    if (kind === 'online') {
      onlineRecognised += 1;
      const refundTotal = order.refunds
        .filter((r) => r.status === 'completed')
        .reduce((s, r) => s + r.amount, 0);
      const outcome = inferDeliveryChargeRetained({
        shippingCharge: order.shippingCharge,
        refundAmount: refundTotal,
        collection: 'online',
      });
      dcr += outcome.retained ?? 0;
      if (outcome.inference !== 'none') inferences += 1;
    } else {
      codRecognised += 1;
      const collection = order.codCollection;
      const retained =
        collection && collection.state === 'actual'
          ? collection.deliveryChargeRetained
          : null;
      if (retained !== null && retained !== undefined) {
        dcr += Number(retained) || 0;
        codSettled += 1;
      } else {
        // R18: COD collection is never inferred. Missing settlement data keeps
        // the state unavailable and excludes the charge from the total.
        codUnsettled += 1;
        excludedCodShipping += order.shippingCharge;
      }
    }
  }

  const netSales = gross - discounts - returns - refundsReversal;
  const cogsNet = cogs - returnedCogs + damagedCogsExpense;
  const grossProfit = netSales - cogsNet;

  const cogsState =
    cogsUnavailableUnits > 0
      ? 'unavailable'
      : cogsEstimatedUnits > 0
        ? 'estimated'
        : 'actual';
  const shipStateAgg =
    shipUnavailable > 0 ? 'unavailable' : shipEstimated > 0 ? 'estimated' : 'actual';

  const marketing = marketingPeriodCost(input.consumptions, range.start, range.end);

  let opex = 0;
  for (const expense of input.expenses) {
    if (inRange(expense.expenseDate, range)) {
      opex += expense.amount + expense.taxAmount;
    }
  }

  const contributionProfit = computeContributionProfit({
    netSales,
    cogs: cogsNet,
    courierCost: fulfillment,
    paymentFees: fees,
    marketingCost: marketing.total,
  });
  const dcrState = codUnsettled > 0 ? 'unavailable' : 'actual';
  const fulfillmentMargin = computeFulfillmentMargin({
    deliveryChargeRetained: dcr,
    courierCost: fulfillment,
  });
  const tbc = computeTotalBusinessContribution({
    contributionProfit,
    deliveryChargeRetained: dcr,
  });
  const operatingProfit = computeOperatingProfit({
    totalBusinessContribution: tbc,
    operatingExpenses: opex,
  });
  const netProfit = computeNetProfit({
    totalBusinessContribution: tbc,
    operatingExpenses: opex,
  });

  const booked = input.bookedOrders
    .filter((b) => b.createdAt >= range.start && b.createdAt <= range.end)
    .reduce((s, b) => s + b.total, 0);
  const cash = input.cashPayments
    .filter(
      (p) =>
        p.status === PaymentStatus.PAID &&
        p.createdAt >= range.start &&
        p.createdAt <= range.end,
    )
    .reduce((s, p) => s + p.amount, 0);

  const totalCogsUnits = cogsActualUnits + cogsEstimatedUnits + cogsUnavailableUnits;

  return {
    recognisedOrders,
    grossSales: { amount: gross },
    discounts: { amount: discounts },
    returns: {
      amount: returns,
      receivedAmount: returnsReceivedValue,
      partialAmount: returnsPartialValue,
    },
    refundsReversal: { amount: refundsReversal },
    informationalRefunds,
    returnEvents,
    returnReceivedEvents: receivedReturnEvents,
    returnReceivedUndatedEvents: receivedReturnUndatedEvents,
    partialRecognition: {
      orders: partialOrders,
      grossSales: partialGross,
      netSales: partialNet,
    },
    netSales: { amount: netSales },
    cogs: { amount: cogsNet, state: cogsState },
    costNotSet: {
      units: costNotSetUnits,
      amount: costNotSetAmount,
      lines: costNotSetLines,
    },
    returnedCogs: { amount: returnedCogs },
    damagedCogs: { amount: damagedCogsExpense },
    grossProfit: { amount: grossProfit },
    fulfillmentCost: { amount: fulfillment, state: shipStateAgg },
    paymentFees: { amount: fees, state: feesState },
    marketingCost: { amount: marketing.total, state: marketing.state },
    contributionProfit: { amount: contributionProfit },
    operatingExpenses: { amount: opex },
    operatingProfit: { amount: operatingProfit },
    otherCosts: { value: null, state: OTHER_COSTS_STATE },
    netProfit: { amount: netProfit },
    margins: {
      gross: computeMargin({ profit: grossProfit, netSales }),
      contribution: computeMargin({ profit: contributionProfit, netSales }),
      operating: computeMargin({ profit: operatingProfit, netSales }),
      net: computeMargin({ profit: netProfit, netSales }),
    },
    coverage: {
      cogs: {
        actualPct: totalCogsUnits > 0 ? (cogsActualUnits / totalCogsUnits) * 100 : 100,
        estimatedPct:
          totalCogsUnits > 0 ? (cogsEstimatedUnits / totalCogsUnits) * 100 : 0,
        unavailableUnits: cogsUnavailableUnits,
        unavailableItems: cogsUnavailableItems,
      },
      shipping: {
        actualOrders: shipActual,
        estimatedOrders: shipEstimated,
        unavailableOrders: shipUnavailable,
      },
      fees: { paidPayments, withFee, withoutFee },
      marketing: {
        datedRows: marketing.datedRows,
        undatedRows: marketing.undatedRows,
        datedAmount: marketing.datedAmount,
        undatedAmount: marketing.undatedAmount,
      },
      delivery: {
        onlineOrders: onlineRecognised,
        codOrders: codRecognised,
        collectionUnavailableOrders: codUnsettled,
      },
    },
    bridge: {
      contributionProfit,
      deliveryChargeRetained: dcr,
      deliveryChargeRetainedState: dcrState,
      fulfillmentMargin,
      totalBusinessContribution: tbc,
      operatingProfit,
      netProfit,
      operands: ['contributionProfit', 'deliveryChargeRetained'],
      codRecognisedOrders: codRecognised,
      codSettledOrders: codSettled,
      codUnsettledOrders: codUnsettled,
      excludedCodShippingCharge: excludedCodShipping,
      shippingRefundInferences: inferences,
    },
    lenses: { booked, recognised: netSales, cashCollected: cash },
    strip: {
      bookedOrders: input.bookedOrders.length,
      bookedAmount: booked,
      recognised: recognisedOrders,
      inFulfilment,
      delivered: deliveredInRange,
      notYetRecognised,
      recognitionRate:
        input.bookedOrders.length > 0
          ? recognisedOrders / input.bookedOrders.length
          : null,
      dateSourceMix: { timeline: dateTimeline, dispatch: dateDispatch },
      undatedDeliveries: undated,
    },
  };
}


/**
 * Map one Prisma order row (P&L select shape, or a superset — extra fields
 * are ignored) to a PnlOrderInput. Single home for the mapping so the
 * overview's shared-cohort path (getPnl(query, shared)) maps the same
 * rows the standalone buildReport maps, never a second copy.
 */
export function mapPnlOrderRow(o: any): PnlOrderInput {
  const deliveredAts = (o.dispatches ?? [])
    .map((d: any) => d.deliveredAt)
    .filter(Boolean)
    .map((d: any) => new Date(d));
  return {
    id: o.id,
    total: Number(o.total),
    subtotal: Number(o.subtotal),
    shippingCharge: Number(o.shippingCharge),
    discount: Number(o.discount),
    discountType: o.discountType === 'percentage' ? 'percentage' : 'flat',
    status: o.status?.name ?? '',
    timeline: Array.isArray(o.timeline) ? (o.timeline as any) : [],
    dispatchDeliveredAt:
      deliveredAts.length > 0
        ? new Date(Math.max(...deliveredAts.map((d: Date) => d.getTime())))
        : null,
    createdAt: o.createdAt ? new Date(o.createdAt) : undefined,
    paymentOptionType: o.paymentOptionType,
    customerId: o.customerId,
    customerPhone: o.customerPhone,
    guestPhone: o.guestPhone,
    shippingCost: o.shippingCost === null ? null : Number(o.shippingCost),
    shippingCostSource: o.shippingCostSource,
    items: (o.items ?? []).map((i: any) => ({
      productId: i.productId ?? null,
      variantId: i.variantId ?? null,
      price: Number(i.price),
      quantity: i.quantity,
      costSnapshot: i.costSnapshot === null ? null : Number(i.costSnapshot),
      costType:
        i.costType === 'actual' ||
        i.costType === 'estimated' ||
        i.costType === 'not_set'
          ? i.costType
          : null,
      isManual: !!i.isManual,
      manualName: i.manualName ?? null,
      addonAmount: i.addonAmount == null ? 0 : Number(i.addonAmount),
      addonCostAmount: i.addonCostAmount == null ? 0 : Number(i.addonCostAmount),
    })),
    receivedReturns: (o.returns ?? []).map((r: any): ReceivedReturnEvent => ({
      id: r.id,
      status: r.status,
      receivedAt: r.receivedAt
        ? new Date(r.receivedAt)
        : r.stockReconciledAt
          ? new Date(r.stockReconciledAt)
          : null,
      items: r.items,
    })),
    payments: (o.payments ?? []).map((p: any) => ({
      amount: Number(p.amount),
      status: p.status,
      gatewayCode: p.gatewayCode,
      feeAmount: p.feeAmount === null ? null : Number(p.feeAmount),
      createdAt: new Date(p.createdAt),
    })),
    refunds: (o.refunds ?? []).map((r: any) => ({
      amount: Number(r.amount),
      status: r.status,
      processedAt: r.processedAt ? new Date(r.processedAt) : null,
      createdAt: new Date(r.createdAt),
    })),
  };
}

// ---------------------------------------------------------------------------
// Expense summary (P9-owned domain; P2 exposes the company-level rollup for
// the expenses endpoint + R4/W8 wiring).
// ---------------------------------------------------------------------------

export interface ExpenseSummaryRow {
  amount: number;
  taxAmount: number;
  expenseDate: Date;
  category: { id: string; name: string; expenseKind: string };
}

export interface ExpenseSummary {
  total: number;
  byCategory: {
    categoryId: string;
    name: string;
    expenseKind: string;
    total: number;
  }[];
  byKind: { fixed: number; variable: number; unclassified: number };
}

export function summariseExpenses(
  rows: ExpenseSummaryRow[],
  range: { start: Date; end: Date },
): ExpenseSummary {
  const byCategory = new Map<
    string,
    { categoryId: string; name: string; expenseKind: string; total: number }
  >();
  const byKind = { fixed: 0, variable: 0, unclassified: 0 };
  let total = 0;
  for (const row of rows) {
    if (!(row.expenseDate >= range.start && row.expenseDate <= range.end)) {
      continue;
    }
    const amount = row.amount + row.taxAmount;
    total += amount;
    const kind =
      row.category.expenseKind === 'fixed' ||
      row.category.expenseKind === 'variable'
        ? row.category.expenseKind
        : 'unclassified';
    byKind[kind] += amount;
    const entry = byCategory.get(row.category.id) ?? {
      categoryId: row.category.id,
      name: row.category.name,
      expenseKind: row.category.expenseKind,
      total: 0,
    };
    entry.total += amount;
    byCategory.set(row.category.id, entry);
  }
  return { total, byCategory: [...byCategory.values()], byKind };
}

// ---------------------------------------------------------------------------
// Nest service: fetch (one round-trip per group) → compute → envelop.
// ---------------------------------------------------------------------------

export interface PnlLineEnvelopes {
  grossSales: KpiValue;
  discounts: KpiValue;
  returns: KpiValue;
  refundsReversal: KpiValue;
  netSales: KpiValue;
  cogs: KpiValue;
  grossProfit: KpiValue;
  fulfillmentCost: KpiValue;
  paymentFees: KpiValue;
  marketingCost: KpiValue;
  contributionProfit: KpiValue;
  operatingExpenses: KpiValue;
  operatingProfit: KpiValue;
  otherCosts: KpiValue;
  netProfit: KpiValue;
}

export interface PnlResponse {
  data: {
    lines: PnlLineEnvelopes;
    margins: PnlResult['margins'];
    /**
     * Manual lines whose cost was never set (Workstream C): their COGS is
     * already inside lines.cogs at full price (profit contribution 0);
     * this bucket surfaces them so the missing cost stays visible at P&L
     * level instead of reading as a real cost. Dropped from the envelope
     * before 2026-11-12, so the admin UI had nothing to render.
     */
    costNotSet: PnlResult['costNotSet'];
    bridge: PnlResult['bridge'] & { state: KpiValue['state'] };
    lenses: {
      booked: KpiValue;
      recognised: KpiValue;
      cashCollected: KpiValue;
    };
    strip: PnlResult['strip'];
    coverage: PnlResult['coverage'];
    marketing: {
      datedRows: number;
      undatedRows: number;
      datedAmount: number;
      undatedAmount: number;
      estimatedReference: { label: string; excludedFromTotal: true } | null;
    };
  };
  meta: AnalyticsMeta;
}

/**
 * Names the missing/estimated ladder inputs for the profit-line reasons
 * (§2.5): a bare "ladder inputs incomplete" tells staff nothing
 * actionable — which input is missing decides what to fix (enter the
 * shipping cost on the order, the fee on the payment, the cost on the
 * line, the spendDate on the consumption). Built from the same coverage
 * counts the waterfall badges render, so reason and badges never disagree.
 * Only ladder inputs are named (COGS / fulfillment / fees / marketing);
 * COD settlement is a bridge input, not a ladder input.
 */
/**
 * The COGS-only gap reason. Gross Profit depends on netSales + COGS alone,
 * so its reason names only the COGS gap — never shipping/fees/marketing,
 * which enter at Contribution. Shared with ladderGapReason so the two can
 * never disagree about what is missing from COGS.
 */
export function cogsGapReason(result: PnlResult): string {
  const cov = result.coverage;
  if (cov.cogs.unavailableUnits > 0) {
    return `cost missing on ${cov.cogs.unavailableUnits} unit(s) in ${cov.cogs.unavailableItems} line(s)`;
  }
  if (result.cogs.state === 'estimated') {
    return 'some line costs are estimated, not actual';
  }
  return '';
}

export function ladderGapReason(result: PnlResult, ladder: CostState): string {
  const cov = result.coverage;
  const gaps: string[] = [];
  const cogsGap = cogsGapReason(result);
  if (cogsGap) gaps.push(cogsGap);
  if (cov.shipping.unavailableOrders > 0) {
    gaps.push(
      `shipping cost missing on ${cov.shipping.unavailableOrders} recognised order(s)`,
    );
  } else if (result.fulfillmentCost.state === 'estimated') {
    gaps.push(
      `shipping cost estimated on ${cov.shipping.estimatedOrders} order(s)`,
    );
  }
  if (cov.fees.withoutFee > 0) {
    gaps.push(`gateway fee missing on ${cov.fees.withoutFee} paid payment(s)`);
  }
  if (cov.marketing.undatedRows > 0) {
    gaps.push(
      `${cov.marketing.undatedRows} marketing consumption(s) missing spendDate`,
    );
  }
  if (gaps.length === 0) {
    return ladder === 'estimated'
      ? 'estimated — see coverage'
      : 'ladder inputs incomplete — see coverage';
  }
  // No state prefix: the card/badge already says Unavailable/Estimated.
  return gaps.join('; ');
}

/**
 * Pre-fetched cohort a composing caller (overview) hands to getPnl so the
 * P&L does not re-fetch the orders the caller already loaded. `booked` /
 * `cash` are already mapped inputs spanning the CURRENT range only —
 * computePnl's strip counts bookedOrders.length, so a wider (comparison)
 * span here would inflate the strip; the caller slices to the range.
 */
export interface PnlSharedInputs {
  ctx: ResolvedAnalyticsContext;
  /** Raw Prisma order rows in the P&L select shape (or a superset). */
  rows: any[];
  booked: { createdAt: Date; total: number }[];
  cash: PnlPaymentInput[];
}

@Injectable()
export class AnalyticsPnlService {
  /**
   * Rust compute engine (Piece D adapter) with the JS computePnl as the
   * injected fallback: native when a binding is present, JS otherwise.
   * Created once here — the adapter loads the binding lazily and never
   * throws at boot, so P&L serves correctly with or without it.
   */
  private readonly pnlEngine: PnlComputeEngine;

  constructor(
    private readonly prisma: PrismaService,
    private readonly filters: AnalyticsFilterService,
    private readonly cache: CacheService,
    private readonly fulfillment: AnalyticsFulfillmentService,
    // Drizzle read path (packet12-A, 'business-analytics.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new BusinessAnalyticsDrizzleRepository(database)
      : undefined;
    this.pnlEngine = createPnlComputeEngine(computePnl);
  }
  private readonly drizzleReads?: BusinessAnalyticsDrizzleRepository;
  private drizzleRead() {
    return selectBusinessAnalyticsReads(this.flags, this.drizzleReads);
  }

  // Non-ok states require a reason at the type level (overloads): a future
  // caller cannot add an unavailable/estimated line without labelling it.
  // The union overload still demands the reason — only a static 'actual'
  // may omit it.
  private money(
    amount: number,
    state: 'actual',
    opts: { dateBasis: string; empty: boolean; reason?: string },
  ): KpiValue;
  private money(
    amount: number,
    state: CostState,
    opts: { dateBasis: string; empty: boolean; reason: string },
  ): KpiValue;
  private money(
    amount: number,
    state: CostState,
    opts: { dateBasis: string; empty: boolean; reason?: string },
  ): KpiValue {
    if (opts.empty) return kpiNoData('no recognised orders in range');
    // State before zero: a zero with missing inputs is unavailable, not an
    // ok-zero. The value stays 0 — only the state (and its reason) changes.
    if (state === 'unavailable') {
      return { value: amount, state: 'unavailable', reason: opts.reason ?? 'unavailable — see coverage', dateBasis: opts.dateBasis };
    }
    if (state === 'estimated') {
      return { value: amount, state: 'estimated', reason: opts.reason ?? 'estimated — see coverage', dateBasis: opts.dateBasis };
    }
    if (state === 'not_applicable') {
      return kpiNotApplicable(opts.reason ?? 'no data source exists');
    }
    if (amount === 0) return kpiZero(opts.reason ?? 'measured zero');
    return kpiOk(amount, { dateBasis: opts.dateBasis });
  }

  private async buildReport(
    query: AnalyticsFilterDto,
  ): Promise<{ result: PnlResult; ctx: ResolvedAnalyticsContext }> {
    const ctx = this.filters.resolveContext(query);
    const { range, filters } = ctx;
    const marketingOrderIds = filters.marketingSource
      ? await this.filters.resolveMarketingOrderIds(filters.marketingSource)
      : undefined;
    const where = this.filters.buildOrderWhere(filters, marketingOrderIds);
    // Strip the payments relation filter: valid on Order, but the cash query
    // below filters Payment rows with `order` as the relation filter, where
    // a payments sub-filter would be invalid.
    const { payments: _strippedPaymentsFilter, ...orderPart } = where;
    void _strippedPaymentsFilter;

    const d = this.drizzleRead();
    const [orders, booked, cash] = await Promise.all([
      (d ? d.repository.orders(d.tenantId, recognisedCohortWhere(where, range, { includeStripInputs: true }), {
          scalars: ['id', 'total', 'subtotal', 'shippingCharge', 'discount', 'discountType', 'timeline', 'createdAt', 'paymentOptionType', 'customerId', 'customerPhone', 'guestPhone', 'shippingCost', 'shippingCostSource'],
          statusName: true,
          items: { fields: ['productId', 'variantId', 'price', 'quantity', 'costSnapshot', 'costType', 'isManual', 'manualName', 'addonAmount', 'addonCostAmount'] },
          payments: ['amount', 'status', 'gatewayCode', 'feeAmount', 'createdAt'],
          refunds: ['amount', 'status', 'processedAt', 'createdAt'],
          returns: RECEIVED_RETURN_STATUSES,
          dispatches: true,
        }) : this.prisma.order.findMany({
        // Shared recognised cohort (Piece B): revenueDate BETWEEN the range
        // (materialised, index-served) plus the SQL-visible fallbacks for
        // partial / return / refund / received-return events on earlier
        // deliveries — see recognisedCohortWhere. Precise recognition
        // filtering stays in JS (computePnl inCohort); SQL only bounds
        // which rows are shipped, so no lower createdAt bound is ever used
        // (old orders delivering in range must stay visible).
        where: recognisedCohortWhere(where, range, { includeStripInputs: true }),
        select: {
          id: true,
          total: true,
          subtotal: true,
          shippingCharge: true,
          discount: true,
          discountType: true,
          status: { select: { name: true } },
          timeline: true,
          createdAt: true,
          paymentOptionType: true,
          customerId: true,
          customerPhone: true,
          guestPhone: true,
          shippingCost: true,
          shippingCostSource: true,
          items: {
            select: {
              productId: true,
              variantId: true,
              price: true,
              quantity: true,
              costSnapshot: true,
              costType: true,
              isManual: true,
              manualName: true,
              addonAmount: true,
              addonCostAmount: true,
            },
          },
          payments: {
            select: {
              amount: true,
              status: true,
              gatewayCode: true,
              feeAmount: true,
              createdAt: true,
            },
          },
          refunds: {
            select: { amount: true, status: true, processedAt: true, createdAt: true },
          },
          returns: {
            where: { status: { in: [...RECEIVED_RETURN_STATUSES] as any } },
            select: {
              id: true,
              status: true,
              receivedAt: true,
              stockReconciledAt: true,
              items: true,
            },
          },
          dispatches: {
            select: { deliveredAt: true },
            orderBy: { deliveredAt: 'desc' },
          },
        },
      })) as any,
      (d ? d.repository.orders(d.tenantId, { ...where, createdAt: { gte: range.start, lte: range.end } }, { scalars: ['createdAt', 'total'] }) : this.prisma.order.findMany({
        where: { ...where, createdAt: { gte: range.start, lte: range.end } },
        select: { createdAt: true, total: true },
      })) as any,
      (d ? d.repository.paymentsCash(d.tenantId, { ...revenueWhere(range), ...(filters.paymentMethod ? { gatewayCode: filters.paymentMethod } : {}), order: orderPart }) : this.prisma.payment.findMany({
        // Shared revenue predicate (revenueWhere): PAID + live SALE order,
        // plus this endpoint's column filters via orderPart. The cash lens
        // is PAID-by-createdAt (L3) — a separate fetch from the nested
        // per-order payments, which feed fees, not the lens.
        where: {
          ...revenueWhere(range),
          ...(filters.paymentMethod ? { gatewayCode: filters.paymentMethod } : {}),
          order: orderPart,
        },
        select: { amount: true, status: true, gatewayCode: true, createdAt: true },
      })) as any,
    ]);
    return this.buildReportFromInputs({
      ctx,
      rows: orders,
      booked: booked.map((b: any) => ({
        createdAt: new Date(b.createdAt),
        total: Number(b.total),
      })),
      cash: cash.map((p: any) => ({
        amount: Number(p.amount),
        status: p.status,
        gatewayCode: p.gatewayCode,
        createdAt: new Date(p.createdAt),
      })),
    });
  }

  /**
   * Shared P&L core: mapped candidates → segment filter → COD settlement
   * → cost inputs → compute engine. The standalone path (buildReport)
   * and the composing path (overview's getPnl(query, shared))) as any both land
   * here, so one cohort load serves both. Cost inputs (consumptions +
   * expenses) are always fetched here — they are range-bounded and small,
   * and the caller never carries them.
   */
  private async buildReportFromInputs(
    shared: PnlSharedInputs,
  ): Promise<{ result: PnlResult; ctx: ResolvedAnalyticsContext }> {
    const { ctx, rows } = shared;
    const { range, filters } = ctx;
    // Cost inputs start loading now (range-bounded); the settlement load
    // below awaits separately, so the two overlap instead of serialising.
    const d = this.drizzleRead();
    const costInputs = Promise.all([
      (d ? d.repository.consumptionsDated(d.tenantId, range.start, range.end, false) : this.prisma.marketingConsumption.findMany({
        // Dated rows only, in range. The undated rows are NOT fetched:
        // their count + sum come from one aggregate below (the old
        // `spendDate IS NULL` branch loaded every undated row ever).
        where: { spendDate: { gte: range.start, lte: range.end } },
        select: { calculatedCost: true, spendDate: true },
      })) as any,
      (d ? d.repository.consumptionUndatedAggregate(d.tenantId) : this.prisma.marketingConsumption.aggregate({
        where: { spendDate: null },
        _count: true,
        _sum: { calculatedCost: true },
      })) as any,
      (d ? d.repository.expenseRows(d.tenantId, { expenseDate: { gte: range.start, lte: range.end } }, 'trend') : this.prisma.expense.findMany({
        where: { expenseDate: { gte: range.start, lte: range.end } },
        select: { amount: true, taxAmount: true, expenseDate: true },
      })) as any,
    ]);


    let candidates = rows.map(mapPnlOrderRow);

    if (filters.customerSegment) {
      // Derived segment: lifetime recognised history over the candidate set.
      const events: { key: string; at: Date }[] = [];
      for (const order of candidates) {
        const rev = resolveRevenueEvent({
          timeline: order.timeline ?? [],
          dispatchDeliveredAt: order.dispatchDeliveredAt ?? null,
          currentStatus: order.status,
        });
        if (rev.recognised && rev.revenueDate) {
          events.push({ key: customerKeyOf(order), at: rev.revenueDate });
        }
      }
      const history = deriveCustomerSegments(events);
      candidates = candidates.filter(
        (order) =>
          this.filters.segmentOf(customerKeyOf(order), range, history) ===
          filters.customerSegment,
      );
    }

    // COD delivery-charge retained (§5): authoritative settlement data only.
    // One bulk load for the recognised candidate set — never per-order queries.
    const codOrderIds = candidates
      .filter((o) => collectionKindOf(o.paymentOptionType) !== 'online')
      .map((o) => o.id);
    const settlementSource =
      await this.fulfillment.buildSettlementSource(codOrderIds);
    for (const order of candidates) {
      if (collectionKindOf(order.paymentOptionType) === 'online') continue;
      order.codCollection = settlementSource.getCodCollection({ id: order.id });
    }

    const [datedConsumptions, undatedAgg, expenses] = await costInputs;
    const result = await this.pnlEngine.computePnl({
      range,
      orders: candidates,
      bookedOrders: shared.booked,
      cashPayments: shared.cash,
      consumptions: [
        ...datedConsumptions.map((c: any) => ({
          calculatedCost: Number(c.calculatedCost),
          spendDate: c.spendDate ? new Date(c.spendDate) : null,
        })),
        // Aggregate-derived undated rows: same (count, sum) the old
        // unbounded NULL-spendDate fetch produced — see
        // undatedConsumptionRows. marketingPeriodCost counts rows and
        // sums, so the totals are identical with no row transfer.
        ...undatedConsumptionRows(
          Number((undatedAgg as any)._count ?? 0),
          Number((undatedAgg as any)._sum?.calculatedCost ?? 0),
        ),
      ],
      expenses: expenses.map((e: any) => ({
        amount: Number(e.amount),
        taxAmount: Number(e.taxAmount),
        expenseDate: new Date(e.expenseDate),
      })),
    });
    return { result, ctx };
  }

  private envelop(result: PnlResult, ctx: ResolvedAnalyticsContext): PnlResponse {
    const empty = result.recognisedOrders === 0;
    const marketing = result.marketingCost.state;
    const money: {
      (amount: number, state: 'actual', dateBasis: string, reason?: string): KpiValue;
      (amount: number, state: CostState, dateBasis: string, reason: string): KpiValue;
    } = (amount: number, state: CostState, dateBasis: string, reason?: string): KpiValue => {
      if (state === 'actual') {
        return this.money(amount, state, { dateBasis, empty, reason });
      }
      return this.money(amount, state, {
        dateBasis,
        empty,
        reason: reason ?? 'see coverage',
      });
    };
    const ladder = ladderState([
      'actual',
      result.cogs.state,
      result.fulfillmentCost.state,
      result.paymentFees.state,
      marketing,
      'actual',
      OTHER_COSTS_STATE,
    ]);
    // One specific reason for every ladder-derived profit line, naming the
    // missing input(s) — the generic "ladder inputs incomplete" hid which
    // cost was actually missing (staging 2026-11-12: shipping cost missing
    // on the single recognised manual order; the cost data was genuinely
    // absent, not a code error).
    const ladderReason = ladderGapReason(result, ladder);
    return {
      data: {
        lines: {
          grossSales: money(result.grossSales.amount, 'actual', 'Delivered transition'),
          discounts: money(result.discounts.amount, 'actual', 'Delivered transition'),
          returns: result.returnEvents > 0 || result.returns.amount > 0
            ? money(result.returns.amount, 'actual', 'return transition / received return receipt')
            : kpiZero('no return events in range'),
          refundsReversal: result.refundsReversal.amount > 0
            ? money(result.refundsReversal.amount, 'actual', 'processedAt ?? createdAt')
            : kpiZero('no reversal refunds in range'),
          netSales: money(result.netSales.amount, 'actual', 'Delivered transition'),
          cogs: money(result.cogs.amount, result.cogs.state, 'Delivered transition', 'costSnapshot coverage'),
          // Gross Profit depends ONLY on netSales + COGS — the ladder
          // (shipping/fees/marketing) enters at Contribution, so a missing
          // downstream input must not mark it unavailable (staging
          // 2026-11-12: shipping cost missing on the single manual order
          // showed ৳160 + Unavailable badge in the waterfall while the KPI
          // card hid the number). State + reason follow COGS alone.
          grossProfit: money(
            result.grossProfit.amount,
            result.cogs.state,
            'Delivered transition',
            result.cogs.state === 'actual' ? '' : cogsGapReason(result),
          ),
          fulfillmentCost: money(result.fulfillmentCost.amount, result.fulfillmentCost.state, 'recognised order cohort', 'shippingCost source coverage'),
          paymentFees: money(result.paymentFees.amount, result.paymentFees.state, 'recognised order cohort', 'feeAmount coverage'),
          marketingCost: result.marketingCost.state === 'unavailable'
            ? { value: result.marketingCost.amount, state: 'unavailable', reason: `${result.coverage.marketing.undatedRows} consumption(s) missing spendDate (৳${result.coverage.marketing.undatedAmount})`, dateBasis: 'spendDate only' }
            : money(result.marketingCost.amount, 'actual', 'spendDate only'),
          contributionProfit: money(result.contributionProfit.amount, ladder === 'actual' ? 'actual' : ladder === 'estimated' ? 'estimated' : 'unavailable', 'Delivered transition', ladderReason),
          operatingExpenses: money(result.operatingExpenses.amount, 'actual', 'expenseDate'),
          operatingProfit: money(result.operatingProfit.amount, ladder === 'actual' ? 'actual' : ladder === 'estimated' ? 'estimated' : 'unavailable', 'Delivered transition', ladderReason),
          otherCosts: kpiNotApplicable('no data source exists'),
          netProfit: empty
            ? kpiNoData('no recognised orders in range')
            : ladder === 'actual'
              ? kpiOk(result.netProfit.amount, { dateBasis: 'Delivered transition' })
              : { value: result.netProfit.amount, state: ladder, reason: ladderReason, dateBasis: 'Delivered transition' },
        },
        margins: result.margins,
        costNotSet: result.costNotSet,
        bridge: {
          ...result.bridge,
          state: result.bridge.deliveryChargeRetainedState === 'unavailable' || ladder === 'unavailable'
            ? 'unavailable'
            : ladder === 'estimated'
              ? 'estimated'
              : 'ok',
        },
        lenses: {
          booked: kpiOk(result.lenses.booked, { dateBasis: 'Order.createdAt' }),
          recognised: empty
            ? kpiNoData('no recognised orders in range')
            : kpiOk(result.lenses.recognised, { dateBasis: 'Delivered transition' }),
          cashCollected: kpiOk(result.lenses.cashCollected, { dateBasis: 'Payment.createdAt' }),
        },
        strip: result.strip,
        coverage: result.coverage,
        marketing: {
          datedRows: result.coverage.marketing.datedRows,
          undatedRows: result.coverage.marketing.undatedRows,
          datedAmount: result.coverage.marketing.datedAmount,
          undatedAmount: result.coverage.marketing.undatedAmount,
          estimatedReference:
            result.coverage.marketing.undatedRows > 0
              ? {
                  label: 'consumptions missing spendDate — reference only, not a financial period date',
                  excludedFromTotal: true as const,
                }
              : null,
        },
      },
      meta: buildMeta(ctx, ctx.filters, {
        recognition: 'delivered-only',
        costCoverage: result.coverage as unknown as Record<string, unknown>,
        ladderState: ladder,
        thresholds: {
          vipMinLifetimeRecognisedOrders: 5,
          movementFastDoiMax: 30,
          movementSlowDoiMin: 90,
        },
        dateBasis: 'revenue-date (Delivered/Partial); returns receivedAt; refunds processedAt; marketing spendDate; expenses expenseDate',
      }),
    };
  }

  /**
   * P&L endpoint. `shared` is the composing caller's already-loaded
   * cohort (overview): the P&L then skips its own order/booked/cash
   * fetches and maps the same rows, so one overview load costs one
   * cohort fetch instead of three. Standalone callers omit it.
   */
  async getPnl(
    query: AnalyticsFilterDto,
    shared?: PnlSharedInputs,
  ): Promise<PnlResponse> {
    const key = analyticsCacheKey('pnl', query);
    const cached = await this.cache.get<PnlResponse>(key);
    if (cached) return cached;
    const { result, ctx } = shared
      ? await this.buildReportFromInputs(shared)
      : await this.buildReport(query);
    const response = this.envelop(result, ctx);
    await this.cacheSet(key, response, analyticsCacheTtlMs(ctx.range));
    return response;
  }

  /**
   * Read-path cache write: a cache blip serves the computed response anyway
   * (the next read simply recomputes) — it must never fail the request.
   */
  private async cacheSet(key: string, value: unknown, ttlMs: number): Promise<void> {
    try {
      await this.cache.set(key, value, ttlMs);
    } catch {
      /* computed response is served regardless */
    }
  }

  async getLenses(query: AnalyticsFilterDto) {
    const key = analyticsCacheKey('lenses', query);
    const cached = await this.cache.get(key);
    if (cached) return cached;
    const { result, ctx } = await this.buildReport(query);
    const full = this.envelop(result, ctx);
    const response = {
      data: { lenses: full.data.lenses, strip: full.data.strip },
      meta: full.meta,
    };
    await this.cacheSet(key, response, analyticsCacheTtlMs(ctx.range));
    return response;
  }

  async getExpensesSummary(query: AnalyticsFilterDto) {
    const key = analyticsCacheKey('expenses', query);
    const cached = await this.cache.get(key);
    if (cached) return cached;
    const ctx = this.filters.resolveContext(query);
    const { range } = ctx;
    const d = this.drizzleRead();
    const rows = await (d ? d.repository.expenseRows(d.tenantId, { expenseDate: { gte: range.start, lte: range.end } }, 'summary') : this.prisma.expense.findMany({
      where: { expenseDate: { gte: range.start, lte: range.end } },
      select: {
        amount: true,
        taxAmount: true,
        expenseDate: true,
        category: { select: { id: true, name: true, expenseKind: true } },
      },
    })) as any;
    const summary = summariseExpenses(
      rows.map((r: any) => ({
        amount: Number(r.amount),
        taxAmount: Number(r.taxAmount),
        expenseDate: new Date(r.expenseDate),
        category: {
          id: r.category.id,
          name: r.category.name,
          expenseKind: r.category.expenseKind,
        },
      })),
      range,
    );
    const response = {
      data: summary,
      meta: buildMeta(ctx, ctx.filters, {
        recognition: 'delivered-only',
        costCoverage: {},
        ladderState: 'actual',
        thresholds: {},
        dateBasis: 'expenseDate',
      }),
    };
    await this.cacheSet(key, response, analyticsCacheTtlMs(range));
    return response;
  }
}
