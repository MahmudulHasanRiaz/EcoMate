/**
 * Business analytics fulfillment service (§2.10 Fulfillment / Courier &
 * Refund Economics, D8 + D11).
 *
 * Delivery money lives on its own axis — never blended into recognised
 * revenue or the P&L (R11 leak guard below + test). Online collection is
 * measured from PAID payments; COD/unknown collection is unavailable until a
 * real courier settlement source exists (§2.10.4 seam). courierCost is
 * available for both and is the SAME value deducted once in the ladder.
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
import { deriveOrderDue } from '../common/finance/order-due';
import {
  receivedReturnValue,
  RECEIVED_RETURN_STATUSES,
} from '../common/finance/return-impact';
import {
  inferDeliveryChargeRetained,
  resolveRevenueEvent,
  type CostState,
  type ShippingRefundInference,
  type TimelineEntry,
} from './metric-contract';
import {
  collectionKindOf,
  UnavailableSettlementSource,
  actualCodSettlement,
  type SettlementSource,
  type OrderSettlementInput,
  type ActualCodCollection,
} from './settlement-source';
import {
  AnalyticsFilterService,
  recognisedCohortWhere,
  type ResolvedAnalyticsContext,
} from './analytics-filter.service';
import type { AnalyticsFilterDto } from './analytics-filter.dto';
import {
  buildMeta,
  analyticsCacheKey,
  analyticsCacheTtlMs,
  type AnalyticsMeta,
} from './analytics-envelope.util';
import { FINALIZED_INVOICE_STATES } from '../courier-settlement/cost-projection';
import {
  createFulfillmentComputeEngine,
  type FulfillmentComputeEngine,
} from './analytics-compute-rs.adapter';

export interface FulfillmentOrderInput {
  id: string;
  paymentOptionType?: string | null;
  shippingCharge: number;
  shippingCost?: number | null;
  shippingCostSource?: 'manual' | 'courier_default' | 'courier_invoice' | null;
  payments: {
    amount: number;
    status: string;
    gatewayCode: string;
    createdAt: Date;
  }[];
  refunds: { amount: number; status: string; createdAt: Date }[];
}

/**
 * Loaded settlement figures for the analysed cohort. `byOrder` maps orderId →
 * finalized, non-superseded settlement aggregates. Empty ⇒ COD stays
 * unavailable (the pre-settlement honest default).
 */
export interface SettlementLoad {
  byOrder: Map<string, OrderSettlementInput>;
}

export interface SettlementAmount {
  value: number | null;
  /** Cost state vocabulary (actual | unavailable …), not the KPI envelope. */
  state: CostState;
  reason?: string;
  dateBasis?: string;
}

export interface SettlementRow {
  orderId: string;
  collection: 'online' | 'cod' | 'unknown';
  amountCollected: SettlementAmount;
  amountRefunded: SettlementAmount;
  amountRetained: SettlementAmount;
  deliveryChargeRetained: SettlementAmount & {
    inference: ShippingRefundInference;
  };
  courierCost: SettlementAmount;
  fulfillmentMargin: SettlementAmount;
}

export interface FulfillmentResult {
  rows: SettlementRow[];
  totals: {
    collected: number;
    refunded: number;
    retained: number;
    courierCost: number;
    deliveryChargeRetained: number;
    fulfillmentMargin: number;
  };
  coverage: {
    onlineOrders: number;
    codOrders: number;
    /** COD orders backed by a finalized settlement (actual figures). */
    codSettled: number;
    codSettledAmount: number;
    /** COD orders with no settlement document yet (unavailable). */
    codUnsettled: number;
    collectionUnavailableOrders: number;
    /** Courier cost sitting on collection-unavailable orders (COD gap). */
    unknownAmount: number;
  };
  gapBanner: { codOrders: number; courierCost: number; message: string };
  panelNote: string;
}

const PANEL_NOTE =
  'Not part of recognised revenue — delivery money is tracked on its own ' +
  'axis. courierCost is the same underlying cost shown once in the P&L ' +
  'Fulfillment Cost line.';

/** R11 structural guard: settlement rows must carry zero revenue fields. */
export function assertNoRevenueLeak(rows: readonly object[]): void {
  const forbidden = [
    'grossSales',
    'netSales',
    'grossProfit',
    'contributionProfit',
    'netProfit',
  ];
  for (const row of rows) {
    for (const key of forbidden) {
      if (key in row) {
        throw new Error(
          `R11 leak guard: settlement row carries revenue field "${key}"`,
        );
      }
    }
  }
}

const unavailableSettlement = new UnavailableSettlementSource();

export function settleOrder(
  order: FulfillmentOrderInput,
  source: SettlementSource = unavailableSettlement,
): SettlementRow {
  const kind = collectionKindOf(order.paymentOptionType);
  const refunded = order.refunds
    .filter((r) => r.status === 'completed')
    .reduce((s, r) => s + r.amount, 0);
  const refundCount = order.refunds.filter(
    (r) => r.status === 'completed',
  ).length;

  const courierValue = order.shippingCost ?? null;
  const courier: SettlementRow['courierCost'] =
    courierValue === null
      ? {
          value: null,
          state: 'unavailable',
          reason: 'shippingCost not recorded',
          dateBasis: 'recognised order cohort',
        }
      : {
          value: courierValue,
          state:
            order.shippingCostSource === 'manual' ||
            order.shippingCostSource === 'courier_invoice'
              ? 'actual'
              : order.shippingCostSource === 'courier_default'
                ? 'estimated'
                : 'unavailable',
          dateBasis: 'recognised order cohort',
        };

  if (kind !== 'online') {
    const cod = source.getCodCollection({ id: order.id });
    if (cod.state !== 'unavailable') {
      // Authoritative settlement figures (finalized courier invoice exists).
      return {
        orderId: order.id,
        collection: kind,
        // Figures are actual once a settlement row backs them; `reason` carries
        // 'partially settled' when the courier remittance is incomplete.
        amountCollected: {
          value: cod.amountCollected,
          state: 'actual',
          reason: cod.reason,
          dateBasis: 'courier settlement',
        },
        amountRefunded: {
          value: refunded,
          state: 'actual',
          reason: refundCount === 0 ? 'no completed refunds' : undefined,
        },
        amountRetained: {
          value: cod.amountRetained,
          state: 'actual',
          reason: cod.reason,
        },
        deliveryChargeRetained: {
          value: cod.deliveryChargeRetained,
          state: cod.deliveryChargeRetained === null ? 'unavailable' : 'actual',
          reason:
            cod.deliveryChargeRetained === null
              ? 'partially settled'
              : undefined,
          inference: 'none',
        },
        courierCost: courier,
        fulfillmentMargin: {
          value: cod.fulfillmentMargin,
          state: cod.fulfillmentMargin === null ? 'unavailable' : 'actual',
          reason:
            cod.fulfillmentMargin === null ? 'partially settled' : undefined,
        },
      };
    }
    return {
      orderId: order.id,
      collection: kind,
      amountCollected: {
        value: cod.amountCollected,
        state: cod.state,
        reason: cod.reason,
      },
      // Refund rows are real data and stay visible even for COD.
      amountRefunded: {
        value: refunded,
        state: 'actual',
        reason: refundCount === 0 ? 'no completed refunds' : undefined,
      },
      amountRetained: {
        value: cod.amountRetained,
        state: cod.state,
        reason: cod.reason,
      },
      deliveryChargeRetained: {
        value: cod.deliveryChargeRetained,
        state: cod.state,
        reason: cod.reason,
        // No shipping-refund inference is ever attempted for COD (D11).
        inference: 'none',
      },
      courierCost: courier,
      fulfillmentMargin: {
        value: cod.fulfillmentMargin,
        state: cod.state,
        reason: cod.reason,
      },
    };
  }

  const collected = order.payments
    .filter((p) => p.status === PaymentStatus.PAID)
    .reduce((s, p) => s + p.amount, 0);
  const retained = collected - refunded;
  const outcome = inferDeliveryChargeRetained({
    shippingCharge: order.shippingCharge,
    refundAmount: refunded,
    collection: 'online',
  });
  const margin =
    outcome.retained !== null && courierValue !== null
      ? outcome.retained - courierValue
      : null;
  return {
    orderId: order.id,
    collection: kind,
    amountCollected: {
      value: collected,
      state: 'actual',
      dateBasis: 'Payment.createdAt',
    },
    amountRefunded: {
      value: refunded,
      state: 'actual',
      reason: refundCount === 0 ? 'no completed refunds' : undefined,
    },
    amountRetained: { value: retained, state: 'actual' },
    deliveryChargeRetained: {
      value: outcome.retained,
      state: outcome.state,
      inference: outcome.inference,
      reason:
        outcome.inference === 'none'
          ? undefined
          : `shipping-refund inference (${outcome.inference}) — labelled, not measured`,
    },
    courierCost: courier,
    fulfillmentMargin: {
      value: margin,
      state:
        margin !== null &&
        outcome.state === 'actual' &&
        courier.state !== 'unavailable'
          ? 'actual'
          : 'unavailable',
      reason:
        margin === null
          ? 'delivery charge or courier cost unavailable'
          : undefined,
    },
  };
}

/**
 * A loaded-settlement source: returns actuals for settled orders, else the
 * honest unavailable default. Pure — the loader does the DB read.
 */
export class LoadedSettlementSource implements SettlementSource {
  constructor(private readonly load: SettlementLoad) {}
  getCodCollection(order: { id: string }) {
    const settlement = this.load.byOrder.get(order.id);
    if (settlement && settlement.hasFinalizedRow) {
      return actualCodSettlement(settlement);
    }
    return new UnavailableSettlementSource().getCodCollection(order);
  }
}

export function computeFulfillment(
  orders: FulfillmentOrderInput[],
  load?: SettlementLoad,
): FulfillmentResult {
  const source = load
    ? new LoadedSettlementSource(load)
    : unavailableSettlement;
  const rows = orders.map((o) => settleOrder(o, source));
  assertNoRevenueLeak(rows as unknown as Record<string, unknown>[]);

  let collected = 0;
  let refunded = 0;
  let retained = 0;
  let courierCost = 0;
  let dcr = 0;
  let margin = 0;
  let onlineOrders = 0;
  let codOrders = 0;
  let codSettled = 0;
  let codSettledAmount = 0;
  let unavailableOrders = 0;
  let unknownAmount = 0;

  for (const row of rows) {
    if (row.collection === 'online') {
      onlineOrders += 1;
      collected += row.amountCollected.value ?? 0;
      refunded += row.amountRefunded.value ?? 0;
      retained += row.amountRetained.value ?? 0;
      dcr += row.deliveryChargeRetained.value ?? 0;
      if (row.fulfillmentMargin.value !== null) {
        margin += row.fulfillmentMargin.value;
      }
    } else {
      codOrders += 1;
      // COD with a finalized settlement is ACTUAL, not unavailable.
      const settled = row.amountCollected.value !== null;
      if (settled) {
        codSettled += 1;
        codSettledAmount += row.amountCollected.value ?? 0;
        collected += row.amountCollected.value ?? 0;
        retained += row.amountRetained.value ?? 0;
        dcr += row.deliveryChargeRetained.value ?? 0;
        if (row.fulfillmentMargin.value !== null)
          margin += row.fulfillmentMargin.value;
      } else {
        unavailableOrders += 1;
      }
      // Online-confirmed refunds on COD orders still count as refunded money.
      refunded += row.amountRefunded.value ?? 0;
    }
    if (row.courierCost.value !== null) {
      courierCost += row.courierCost.value;
      if (row.collection !== 'online' && row.amountCollected.value === null) {
        unknownAmount += row.courierCost.value;
      }
    }
  }

  const unsettledCod = codOrders - codSettled;
  return {
    rows,
    totals: {
      collected,
      refunded,
      retained,
      courierCost,
      deliveryChargeRetained: dcr,
      fulfillmentMargin: margin,
    },
    coverage: {
      onlineOrders,
      codOrders,
      /** COD orders backed by a finalized settlement (actual figures). */
      codSettled,
      codSettledAmount,
      /** COD orders with no settlement document yet (unavailable). */
      codUnsettled: unsettledCod,
      collectionUnavailableOrders: unavailableOrders,
      /** Courier cost sitting on collection-unavailable orders (COD gap). */
      unknownAmount,
    },
    gapBanner: {
      codOrders,
      courierCost: unknownAmount,
      message:
        unsettledCod > 0
          ? `COD settlement data is not captured for ${unsettledCod} order(s). Collection, retained amount and fulfillment margin are unavailable for these (৳${unknownAmount} courier cost). A courier settlement import will supply this.`
          : codOrders > 0
            ? `All ${codSettled} COD order(s) are settled from courier invoices.`
            : 'All orders in scope have confirmed collection.',
    },
    panelNote: PANEL_NOTE,
  };
}

/**
 * Pre-fetched cohort a composing caller (overview, sales) hands to
 * getFulfillment so it does not re-fetch the orders the caller already
 * loaded. Rows are in the fulfillment select shape, or a superset —
 * extra fields are ignored by the mapping below.
 */
export interface FulfillmentSharedInputs {
  ctx: ResolvedAnalyticsContext;
  rows: any[];
}

@Injectable()
export class AnalyticsFulfillmentService {
  // Rust fulfillment core behind ANALYTICS_RS_FULFILLMENT (dark default);
  // JS computeFulfillment is the injected fallback either way.
  private readonly fulfillmentEngine: FulfillmentComputeEngine =
    createFulfillmentComputeEngine(computeFulfillment);

  constructor(
    private readonly prisma: PrismaService,
    private readonly filters: AnalyticsFilterService,
    private readonly cache: CacheService,
    // Drizzle read path (packet12-A, 'business-analytics.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new BusinessAnalyticsDrizzleRepository(database)
      : undefined;
  }
  private readonly drizzleReads?: BusinessAnalyticsDrizzleRepository;
  private drizzleRead() {
    return selectBusinessAnalyticsReads(this.flags, this.drizzleReads);
  }

  /**
   * Fulfillment endpoint. `shared` is the composing caller's
   * already-loaded cohort: the fulfillment then skips its own order
   * fetch (previously a second full-history fetch on every sales
   * summary / settlement / overview load) and filters the same rows.
   */
  async getFulfillment(
    query: AnalyticsFilterDto,
    shared?: FulfillmentSharedInputs,
  ): Promise<{
    data: FulfillmentResult;
    meta: AnalyticsMeta;
  }> {
    const key = analyticsCacheKey('fulfillment', query);
    const cached = await this.cache.get<{
      data: FulfillmentResult;
      meta: AnalyticsMeta;
    }>(key);
    if (cached) return cached;
    const ctx: ResolvedAnalyticsContext =
      shared?.ctx ?? this.filters.resolveContext(query);
    const marketingOrderIds =
      !shared && ctx.filters.marketingSource
        ? await this.filters.resolveMarketingOrderIds(
            ctx.filters.marketingSource,
          )
        : undefined;
    const where = !shared
      ? this.filters.buildOrderWhere(ctx.filters, marketingOrderIds)
      : undefined;
    const d = this.drizzleRead();
    const orders =
      shared?.rows ??
      ((await (d
        ? d.repository.orders(
            d.tenantId,
            recognisedCohortWhere(where ?? {}, ctx.range),
            {
              scalars: [
                'id',
                'paymentOptionType',
                'shippingCharge',
                'shippingCost',
                'shippingCostSource',
                'timeline',
              ],
              statusName: true,
              payments: ['amount', 'status', 'gatewayCode', 'createdAt'],
              refunds: ['amount', 'status', 'createdAt'],
              dispatches: true,
            },
          )
        : this.prisma.order.findMany({
            // Shared recognised cohort (Piece B): the fulfillment cohort is
            // recognised-in-range only, so the revenueDate predicate is exact
            // here — the JS filter below re-gates it, as before.
            where: recognisedCohortWhere(where ?? {}, ctx.range),
            select: {
              id: true,
              paymentOptionType: true,
              shippingCharge: true,
              shippingCost: true,
              shippingCostSource: true,
              status: { select: { name: true } },
              timeline: true,
              payments: {
                select: {
                  amount: true,
                  status: true,
                  gatewayCode: true,
                  createdAt: true,
                },
              },
              refunds: {
                select: { amount: true, status: true, createdAt: true },
              },
              dispatches: {
                select: { deliveredAt: true },
                orderBy: { deliveredAt: 'desc' },
              },
            },
          }))) as any);
    // Range scoping (chosen over dropping the range from the cache key):
    // settlement follows the RECOGNISED revenue cohort — the same
    // Delivered-date basis (timeline, Dispatch.deliveredAt fallback) the P&L
    // uses, so the range-keyed cache matches a range-scoped query. The
    // cohort fetch above already bounds by the materialised revenueDate
    // column; the JS filter below re-gates exactly (it is the contract,
    // SQL is only the bound). Residual: per-row payment/refund sums are
    // per-order lifetime sums for cohort orders (consistent with the
    // bridge DCR cohort semantics), not event-dated sums. Undated
    // deliveries stay out of the cohort until dated — they remain visible
    // via the P&L strip + W4.
    const { start, end } = ctx.range;
    const cohort = orders.filter((o: any) => {
      const timeline: TimelineEntry[] = Array.isArray(o.timeline)
        ? (o.timeline as unknown as TimelineEntry[])
        : [];
      const deliveredAts = (o.dispatches ?? [])
        .map((d: any) => d.deliveredAt)
        .filter(Boolean)
        .map((d: any) => new Date(d));
      const rev = resolveRevenueEvent({
        timeline,
        dispatchDeliveredAt:
          deliveredAts.length > 0
            ? new Date(Math.max(...deliveredAts.map((d: Date) => d.getTime())))
            : null,
        currentStatus: o.status?.name ?? '',
      });
      return (
        rev.recognised &&
        rev.revenueDate !== null &&
        rev.revenueDate >= start &&
        rev.revenueDate <= end
      );
    });
    const settlementLoad = await this.loadSettlements(
      cohort
        .filter((o: any) => o.paymentOptionType === 'CASH_ON_DELIVERY')
        .map((o: any) => o.id),
    );
    const result = await this.fulfillmentEngine.computeFulfillment(
      cohort.map((o: any): FulfillmentOrderInput => ({
        id: o.id,
        paymentOptionType: o.paymentOptionType,
        shippingCharge: Number(o.shippingCharge),
        shippingCost: o.shippingCost === null ? null : Number(o.shippingCost),
        shippingCostSource: o.shippingCostSource,
        payments: (o.payments ?? []).map((p: any) => ({
          amount: Number(p.amount),
          status: p.status,
          gatewayCode: p.gatewayCode,
          createdAt: new Date(p.createdAt),
        })),
        refunds: (o.refunds ?? []).map((r: any) => ({
          amount: Number(r.amount),
          status: r.status,
          createdAt: new Date(r.createdAt),
        })),
      })),
      settlementLoad,
    );
    const response = {
      data: result,
      meta: buildMeta(ctx, ctx.filters, {
        recognition: 'delivered-only',
        costCoverage: { delivery: result.coverage } as unknown as Record<
          string,
          unknown
        >,
        ladderState:
          result.coverage.collectionUnavailableOrders > 0
            ? 'unavailable'
            : 'actual',
        thresholds: {},
        dateBasis:
          'recognised order cohort (Delivered transition; dispatch fallback); per-row sums are per-order lifetime',
      }),
    };
    await this.cacheSet(key, response, analyticsCacheTtlMs(ctx.range));
    return response;
  }

  /**
   * Public seam for other services that re-derive settlement independently
   * (reconciliation R18): returns a source backed by finalized settlement rows.
   */
  async buildSettlementSource(orderIds: string[]): Promise<SettlementSource> {
    if (orderIds.length === 0) return new UnavailableSettlementSource();
    return new LoadedSettlementSource(await this.loadSettlements(orderIds));
  }

  /** Public seam: finalized-settlement aggregates keyed by orderId. */
  async loadSettlementLoad(orderIds: string[]): Promise<SettlementLoad> {
    if (orderIds.length === 0) return { byOrder: new Map() };
    return this.loadSettlements(orderIds);
  }

  /**
   * Load finalized, non-superseded courier settlement aggregates per order.
   * Only orders with ≥ 1 finalized DATA row become `codSettled` in analytics.
   */
  private async loadSettlements(orderIds: string[]): Promise<SettlementLoad> {
    const byOrder = new Map<string, OrderSettlementInput>();
    if (orderIds.length === 0) return { byOrder };

    const d = this.drizzleRead();
    const rows = (await (d
      ? d.repository.settlementRows(
          d.tenantId,
          orderIds,
          FINALIZED_INVOICE_STATES,
        )
      : this.prisma.courierSettlementRow.findMany({
          where: {
            orderId: { in: orderIds },
            rowClass: 'DATA',
            supersededByRowId: null,
            invoice: { state: { in: [...FINALIZED_INVOICE_STATES] } },
          },
          select: {
            orderId: true,
            effectiveCollected: true,
            effectiveCharges: true,
            effectiveNet: true,
            order: {
              select: {
                shippingCharge: true,
                paymentOptionType: true,
                total: true,
                payments: {
                  select: { amount: true, gatewayCode: true, status: true },
                },
              },
            },
          },
        }))) as any;

    for (const r of rows) {
      if (!r.orderId || !r.order) continue;
      const acc = byOrder.get(r.orderId) ?? {
        collected: 0,
        charges: 0,
        net: 0,
        codPosition: 0,
        shippingCharge: Number(r.order.shippingCharge),
        hasFinalizedRow: true,
      };
      acc.collected += Number(r.effectiveCollected);
      acc.charges += Number(r.effectiveCharges);
      acc.net += Number(r.effectiveNet);
      byOrder.set(r.orderId, acc);
    }
    // codPosition = expectedCod − charges − net (expectedCod from cash payments/fallback).
    const ordersMeta = (await (d
      ? d.repository.orders(
          d.tenantId,
          { id: { in: [...byOrder.keys()] } },
          {
            scalars: ['id', 'total', 'paymentStatus'],
            payments: [
              'amount',
              'status',
              'appliedCreditAmount',
              'gatewayCode',
            ],
            items: {
              fields: [
                'productId',
                'variantId',
                'price',
                'quantity',
                'addonAmount',
                'addonCostAmount',
              ],
            },
            returns: RECEIVED_RETURN_STATUSES,
          },
        )
      : this.prisma.order.findMany({
          where: { id: { in: [...byOrder.keys()] } },
          select: {
            id: true,
            total: true,
            paymentStatus: true,
            payments: {
              select: {
                amount: true,
                status: true,
                appliedCreditAmount: true,
                gatewayCode: true,
              },
            },
            items: {
              select: {
                productId: true,
                variantId: true,
                price: true,
                quantity: true,
                addonAmount: true,
                addonCostAmount: true,
              },
            },
            // Received returns lower the collectable exactly like the order card /
            // due listing: the same shared derivation, no separate formula.
            returns: {
              where: { status: { in: [...RECEIVED_RETURN_STATUSES] as any } },
              select: { status: true, receivedAt: true, items: true },
            },
          },
        }))) as any;
    for (const o of ordersMeta) {
      const acc = byOrder.get(o.id);
      if (!acc) continue;
      const expected = expectedCodFromOrder(
        o.total,
        o.payments,
        receivedReturnValue({
          returns: (o as any).returns ?? [],
          orderItems: (o as any).items ?? [],
        }),
        (o as any).paymentStatus ?? null,
      );
      acc.codPosition =
        Math.round((expected - acc.charges - acc.net + Number.EPSILON) * 100) /
        100;
    }
    return { byOrder };
  }

  /**
   * Read-path cache write: a cache blip serves the computed response anyway
   * (the next read simply recomputes) — it must never fail the request.
   */
  private async cacheSet(
    key: string,
    value: unknown,
    ttlMs: number,
  ): Promise<void> {
    try {
      await this.cache.set(key, value, ttlMs);
    } catch {
      /* computed response is served regardless */
    }
  }
}

/** expectedCod for a COD order: shared derived due (D-C). */
function expectedCodFromOrder(
  total: unknown,
  payments: {
    amount: unknown;
    status: string;
    appliedCreditAmount?: unknown;
    gatewayCode?: unknown;
  }[],
  receivedReturns = 0,
  paymentStatus: string | null = null,
): number {
  return round2(
    deriveOrderDue({
      paymentStatus,
      receivedReturnValue: receivedReturns,
      total: Number(total) || 0,
      payments: (payments ?? []).map((p) => ({
        amount: Number(p.amount) || 0,
        status: p.status,
        appliedCreditAmount: Number(p.appliedCreditAmount) || 0,
        gatewayCode: p.gatewayCode == null ? null : String(p.gatewayCode),
      })),
    }).due,
  );
}

function round2(n: number): number {
  return (
    Math.round(((Number.isFinite(n) ? n : 0) + Number.EPSILON) * 100) / 100
  );
}
