/**
 * Business analytics filter service (P2 data layer, §4.1).
 *
 * Single filter pipeline every analytics service consumes. Column-mappable
 * filters become a Prisma Order where clause (trashed excluded always);
 * marketing source resolves to order ids DB-side; customer segment is derived
 * server-side over the recognised candidate set (recognition lives in
 * timeline JSONB, so no static where can express it — this is backend
 * filtering, never client-side).
 */
import {
  Inject,
  Injectable,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PaymentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  BusinessAnalyticsDrizzleRepository,
  selectBusinessAnalyticsReads,
} from './business-analytics-drizzle.repository';
import { saleOrderOnlyWhere } from '../orders/order-scope';
import { normalizePhone } from '../common/utils/phone-utils';
import { LEGACY_CHANNEL_TO_V2 } from '../sales-channel/legacy-channel-map';
import { ORDER_STATUSES, recognitionGroup } from './metric-contract';
import {
  resolveAnalyticsRange,
  type AnalyticsRange,
} from './analytics-range.util';
import {
  AnalyticsFilterDto,
  MARKETING_UNATTRIBUTED,
  type CustomerSegment,
} from './analytics-filter.dto';
import { newSalesChannelModelEnabled } from '../orders/channels/channel-flags';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';

export { MARKETING_UNATTRIBUTED };

/** MarketingPlatformSlug enum values — keep in sync with schema.prisma. */
export const MARKETING_PLATFORM_SLUGS = new Set([
  'facebook',
  'google_ads',
  'tiktok',
  'linkedin',
]);

/**
 * VIP default policy — not a universal truth. A returning customer (recognised
 * order before the range) with at least this many lifetime recognised orders
 * counts as VIP. Returned in API thresholds so the UI labels the policy.
 */
export const VIP_MIN_LIFETIME_RECOGNISED_ORDERS = 5;
export const VIP_POLICY_RATIONALE =
  'Default loyalty policy: VIP means returning (recognised revenue before ' +
  'the range) plus at least 5 lifetime recognised orders. Not a universal ' +
  'truth — the UI labels the policy.';

export interface ResolvedAnalyticsContext {
  range: AnalyticsRange;
  filters: AnalyticsFilterDto;
}

export interface RecognisedEvent {
  key: string;
  at: Date;
}

/**
 * Marketing Source resolution (analytical dimension — never Order.source,
 * never Order.sourcePlatform).
 * Attribution chain → platform slug; else session utmSource; else unattributed.
 */
export function resolveMarketingSource(
  attribution: {
    campaign?: {
      adAccount?: { connection?: { platform?: { slug?: string } } };
    } | null;
  } | null,
  session: { utmSource?: string | null } | null,
): string {
  const slug = attribution?.campaign?.adAccount?.connection?.platform?.slug;
  if (slug) return slug;
  if (session?.utmSource) return session.utmSource;
  return MARKETING_UNATTRIBUTED;
}

/** Lifetime recognised history per customer key (first date + count). */
export function deriveCustomerSegments(
  events: RecognisedEvent[],
): Map<string, { firstAt: Date; lifetime: number }> {
  const map = new Map<string, { firstAt: Date; lifetime: number }>();
  for (const event of events) {
    const entry = map.get(event.key);
    if (!entry) {
      map.set(event.key, { firstAt: event.at, lifetime: 1 });
    } else {
      entry.lifetime += 1;
      if (event.at < entry.firstAt) entry.firstAt = event.at;
    }
  }
  return map;
}

/** Stable customer key: profile id, else normalized phone, else unattributed. */
export function customerKeyOf(order: {
  customerId?: string | null;
  customerPhone?: string | null;
  guestPhone?: string | null;
}): string {
  if (order.customerId) return `customer:${order.customerId}`;
  const phone = normalizePhone(order.customerPhone ?? order.guestPhone ?? '');
  if (phone) return `phone:${phone}`;
  return 'unattributed';
}

// ---------------------------------------------------------------------------
// Chunk 1, Piece B — shared revenue / recognised-cohort predicates.
//
// One home for the two predicates every analytics service used to
// re-derive (and diverge on). They are PURE functions (not service
// methods) so services import them directly and the existing specs —
// which mock AnalyticsFilterService with only resolveContext /
// buildOrderWhere / resolveMarketingOrderIds — keep working untouched.
// ---------------------------------------------------------------------------

/**
 * The single revenue predicate (Chunk 2 §2B fix, shared with the
 * dashboard piece): PAID payments in range whose order is a live sale.
 * The three dashboard methods used to disagree here — getStats filtered
 * kind=SALE only (trashed SALE orders' payments still counted),
 * getAnalytics / getOperationalKpis filtered nothing at all. All four
 * now use this; the analytics cash queries build on it too (plus their
 * column filters via `order`).
 *
 * Refunded/reversed PAID rows are NOT excluded: that is the existing
 * ladder semantic (refunds reverse via the refund treatment, never by
 * dropping the payment) — do not narrow this silently.
 *
 * Single home since the Round 1 cleanup: the dashboard's former local
 * copy was merged into this export, so the predicate lives in exactly
 * one place. The range is optional and each bound is optional — the
 * dashboard passes possibly-open periods (no start / no end / neither).
 * A missing bound is simply omitted (Prisma ignores an absent bound
 * exactly as it ignored the local copy's `undefined` gte/lte), and with
 * no range at all the `createdAt` clause is omitted entirely. A full
 * range produces the identical predicate as before the merge.
 */
export function revenueWhere(range?: {
  start?: Date;
  end?: Date;
}): Prisma.PaymentWhereInput {
  const createdAt =
    range?.start || range?.end
      ? {
          ...(range.start ? { gte: range.start } : {}),
          ...(range.end ? { lte: range.end } : {}),
        }
      : undefined;
  return {
    status: PaymentStatus.PAID,
    ...(createdAt ? { createdAt } : {}),
    order: { trashedAt: null, ...saleOrderOnlyWhere() },
  };
}

export interface RecognisedCohortOptions {
  /**
   * Strip inputs (P&L strip, sales funnel): orders created in the range
   * (notYetRecognised / booked intake) plus currently-open orders
   * (inFulfilment snapshot). The open-order clause is a SUPERSET of the
   * JS gate (status not in the delivered/cancelled set); computePnl
   * re-filters exactly, so over-inclusion costs rows, never correctness.
   */
  includeStripInputs?: boolean;
  /**
   * Lifetime history (customers, marketing segments): every recognised
   * order up to range.end, for firstAt/lifetime derivation. This is the
   * only clause that is not range-bounded below — the segment definition
   * (first recognised order ever) admits no lower bound.
   */
  includeLifetime?: boolean;
  /**
   * Range for the strip createdAt clause; defaults to `range`. Overview
   * passes the current range here while its cohort window is widened to
   * the comparison start (prev-window trend/comparison need recognised
   * orders from prevStart, but the strip counts the current range only).
   */
  stripRange?: { start: Date; end: Date };
}

/**
 * Shared recognised-cohort predicate: `baseWhere` (column filters from
 * buildOrderWhere) ANDed with a UNION of SQL-visible approximations of
 * the JS recognition contract. Every clause is a SUPERSET of the JS gate
 * it approximates — the materialised `revenueDate` column (Piece A)
 * makes the main clause exact, and the fallback clauses cover the cases
 * the column deliberately does NOT materialise (Piece A scope), so the
 * JS contract (computePnl / computeProductPnl / fetchCohort) still
 * decides every number; SQL only decides which rows are shipped:
 *
 * 1. revenueDate in range — the recognised cohort (exact, index-served
 *    via [tenantId, revenueDate]).
 * 2. revenueDate NULL + current status 'Partial' — partial recognition
 *    (resolvePartialRecognition: status Partial + dated Partial
 *    transition). The transition date lives in timeline JSONB, so SQL
 *    can only name the status; JS dates it. Bounded by the active
 *    Partial population, not by history.
 * 3. revenueDate before the range + current status Returned/Damaged —
 *    whole-order return reversals (resolveReturn: the return transition
 *    is JSONB; current status is the SQL-visible proxy, JS re-dates
 *    the transition exactly).
 * 4. revenueDate before the range + a completed refund processed
 *    (or created, when processedAt is NULL) in range — refund
 *    reversals / informational refunds on earlier deliveries.
 * 5. revenueDate before the range + a received return (receivedAt, else
 *    stockReconciledAt) in range — item-level received-return impact.
 *
 * NEVER `createdAt >= range.start` as the cohort bound: orders created
 * before the range that deliver inside it must be included (the audit's
 * excluded-as-wrong fix). The cohort is deliberately NOT `revenueDate
 * BETWEEN` alone — that would silently drop (2)–(5) and rewrite prior
 * periods' reversals out of the current P&L.
 */
export function recognisedCohortWhere(
  baseWhere: Prisma.OrderWhereInput,
  range: { start: Date; end: Date },
  opts: RecognisedCohortOptions = {},
): Prisma.OrderWhereInput {
  const clauses: Prisma.OrderWhereInput[] = [];
  if (opts.includeLifetime) {
    clauses.push({ revenueDate: { lte: range.end } });
  } else {
    clauses.push({ revenueDate: { gte: range.start, lte: range.end } });
  }
  clauses.push({ revenueDate: null, status: { name: 'Partial' } });
  clauses.push({
    revenueDate: { lt: range.start },
    status: { name: { in: ['Returned', 'Damaged'] } },
  });
  clauses.push({
    revenueDate: { lt: range.start },
    refunds: {
      some: {
        status: 'completed',
        OR: [
          { processedAt: { gte: range.start, lte: range.end } },
          {
            processedAt: null,
            createdAt: { gte: range.start, lte: range.end },
          },
        ],
      },
    },
  });
  clauses.push({
    revenueDate: { lt: range.start },
    returns: {
      some: {
        OR: [
          { receivedAt: { gte: range.start, lte: range.end } },
          { stockReconciledAt: { gte: range.start, lte: range.end } },
        ],
      },
    },
  });
  if (opts.includeStripInputs) {
    const strip = opts.stripRange ?? range;
    clauses.push({ createdAt: { gte: strip.start, lte: strip.end } });
    clauses.push({
      revenueDate: null,
      status: {
        name: { notIn: ['Cancelled', 'Delivered', 'Returned', 'Damaged'] },
      },
    });
  }
  const and: Prisma.OrderWhereInput[] = [];
  if (Array.isArray(baseWhere.AND)) and.push(...baseWhere.AND);
  else if (baseWhere.AND) and.push(baseWhere.AND as Prisma.OrderWhereInput);
  and.push({ OR: clauses });
  return { ...baseWhere, AND: and };
}

/**
 * Aggregate-derived undated-consumption rows for computePnl /
 * marketingPeriodCost. The undated branch of the old consumptions fetch
 * (`spendDate IS NULL`, unbounded — every undated row ever, on every
 * load) is replaced by one `aggregate({_count, _sum})` plus the dated
 * rows only. marketingPeriodCost counts ROWS (undatedRows) and sums
 * calculatedCost (undatedAmount), so the aggregate (count, sum) is
 * reproduced exactly with one row carrying the whole sum and count-1
 * zero rows — no per-row transfer, identical totals. The rows are
 * placeholders, never persisted; the undated fix-list itself stays
 * paginated in marketing.getUndated.
 */
export function undatedConsumptionRows(
  count: number,
  totalAmount: number,
): { calculatedCost: number; spendDate: null }[] {
  if (!(count > 0)) return [];
  return Array.from({ length: count }, (_, i) => ({
    calculatedCost: i === 0 ? totalAmount : 0,
    spendDate: null,
  }));
}

@Injectable()
export class AnalyticsFilterService {
  constructor(
    private readonly prisma: PrismaService,
    // Drizzle read path (packet12-A, 'business-analytics.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new BusinessAnalyticsDrizzleRepository(database)
      : undefined;
  }
  private readonly drizzleReads?: BusinessAnalyticsDrizzleRepository;
  private drizzleRead() {
    return selectBusinessAnalyticsReads(this.flags, this.drizzleReads);
  }

  resolveContext(query: AnalyticsFilterDto): ResolvedAnalyticsContext {
    const preset = query.preset ?? 'last_30_days';
    if (preset === 'custom' && (!query.startDate || !query.endDate)) {
      throw new BadRequestException(
        'custom preset requires both startDate and endDate (YYYY-MM-DD)',
      );
    }
    const range = resolveAnalyticsRange({
      preset,
      startDate: query.startDate,
      endDate: query.endDate,
    });
    if (query.granularity) range.granularity = query.granularity;
    return { range, filters: query };
  }

  segmentOf(
    key: string,
    range: Pick<AnalyticsRange, 'start'>,
    history: Map<string, { firstAt: Date; lifetime: number }>,
  ): CustomerSegment {
    const entry = history.get(key);
    if (!entry || entry.firstAt >= range.start) return 'new';
    if (entry.lifetime >= VIP_MIN_LIFETIME_RECOGNISED_ORDERS) return 'vip';
    return 'returning';
  }

  /**
   * Column-mappable filters as a Prisma where clause. Trashed orders are
   * excluded unconditionally. marketingOrderIds (when the marketingSource
   * filter is set) comes from resolveMarketingOrderIds — DB-side, never
   * client-side. customerSegment is intentionally absent here: it is derived
   * server-side via segmentOf (see module docblock).
   */
  buildOrderWhere(
    filters: AnalyticsFilterDto,
    marketingOrderIds?: string[],
  ): Prisma.OrderWhereInput {
    // Only real sales count as revenue. Return (RTN) and other non-sale kinds
    // must never pollute revenue, cohort, product, customer or fulfillment
    // analytics — see order-scope.ts for the full rationale.
    const where: Prisma.OrderWhereInput = {
      trashedAt: null,
      ...saleOrderOnlyWhere(),
    };

    if (filters.source) where.source = filters.source as any;
    if (filters.salesChannel) where.salesChannel = filters.salesChannel as any;

    // Canonical attribution filters. `channel` is authoritative wherever the
    // canonical mapping has run; rows predating the migration still resolve
    // through the legacy column, so both eras are covered by one filter.
    //
    // This is folded into where.AND rather than assigning where.OR directly:
    // assigning OR would OVERWRITE the OR another dimension set, silently
    // widening the whole filter. The `channel: null` branch is what lets
    // un-backfilled historical rows match — NULL is the correct mapped value
    // for most of them, not an "unmapped" sentinel.
    let canonicalChannelClause: Prisma.OrderWhereInput | null = null;
    if (filters.channel) {
      const legacy = LEGACY_CHANNEL_TO_V2[filters.channel];
      canonicalChannelClause = {
        OR: [
          { channel: filters.channel as any },
          ...(legacy ? [{ channel: null, salesChannel: legacy as any }] : []),
        ],
      };
    }
    if (filters.channelEntity) where.channelEntity = filters.channelEntity;
    if (filters.sourceSlug) where.sourceSlug = filters.sourceSlug;
    if (filters.acquisitionType)
      where.acquisitionType = filters.acquisitionType as any;
    // P8 §9.3 dual-read: canonical predicates apply ONLY with the new-channel
    // model flag on. Flag off ⇒ new filters are ignored ⇒ the where clause
    // is identical to pre-P8 (asserted by the analytics-parity suite).
    if (newSalesChannelModelEnabled()) {
      if (
        filters.salesChannelType === 'ONLINE' ||
        filters.salesChannelType === 'OFFLINE'
      ) {
        where.salesChannelType = filters.salesChannelType as any;
      }
      if (filters.storeId) where.storeId = filters.storeId;
      if (filters.showroomId) where.showroomId = filters.showroomId;
      if (filters.marketingChannel) {
        where.marketingChannel = filters.marketingChannel as any;
      }
    }

    if (filters.paymentMethod) {
      where.payments = {
        some: {
          gatewayCode: filters.paymentMethod,
          status: PaymentStatus.PAID,
        },
      };
    }

    const itemOr: Prisma.OrderItemWhereInput[] = [];
    if (filters.productId) {
      itemOr.push({ productId: filters.productId });
      itemOr.push({
        comboComponents: { some: { productId: filters.productId } },
      });
    }
    if (filters.variantId) {
      itemOr.push({ variantId: filters.variantId });
      itemOr.push({
        comboComponents: { some: { variantId: filters.variantId } },
      });
    }
    if (filters.categoryId) {
      const categoryMatch = {
        OR: [
          { categoryId: filters.categoryId },
          { productCategories: { some: { categoryId: filters.categoryId } } },
        ],
      };
      itemOr.push({ product: categoryMatch } as any);
      itemOr.push({
        comboComponents: { some: { product: categoryMatch } },
      } as any);
    }
    if (filters.warehouseId) {
      // Warehouse narrows the same item cohort (AND with the OR above).
      where.items = {
        ...(where.items as Prisma.OrderItemListRelationFilter),
        some: {
          ...((where.items as any)?.some ?? {}),
          sourceWarehouseId: filters.warehouseId,
        },
      };
    }
    if (itemOr.length > 0) {
      const existingSome = (where.items as any)?.some ?? {};
      // Product/variant/category alternatives widen within the item cohort;
      // the warehouse predicate (already in existingSome) still applies.
      if (existingSome.sourceWarehouseId) {
        where.items = {
          some: { AND: [{ OR: itemOr }, existingSome] } as any,
        };
      } else {
        where.items = { some: { OR: itemOr } };
      }
    }

    // Each dimension's alternatives widen WITHIN that dimension only: the
    // per-dimension ORs nest inside a top-level AND so that combining
    // dimensions (location × collection status × …) always narrows. A shared
    // where.OR across dimensions would widen instead (an order matching ANY
    // dimension would pass).
    const and: Prisma.OrderWhereInput[] = [];
    if (filters.location) {
      const q = filters.location;
      and.push({
        OR: [
          { customerCity: { contains: q, mode: 'insensitive' } },
          { customerState: { contains: q, mode: 'insensitive' } },
          { customerZip: { contains: q, mode: 'insensitive' } },
        ],
      });
    }

    if (filters.deliveryOutcome) {
      where.status = {
        name: { in: deliveryOutcomeStatuses(filters.deliveryOutcome) },
      };
    }

    if (filters.collectionStatus === 'online-collected') {
      where.paymentOptionType = {
        in: ['FULL_PAYMENT', 'PARTIAL_PAYMENT'] as any,
      };
    } else if (filters.collectionStatus === 'cod-unavailable') {
      // COD plus unknown (NULL paymentOptionType): collection unconfirmed
      // either way, so both sit in the unavailable bucket (D11-strict).
      and.push({
        OR: [
          { paymentOptionType: 'CASH_ON_DELIVERY' as any },
          { paymentOptionType: null as any },
        ],
      });
    }

    if (canonicalChannelClause) and.push(canonicalChannelClause);

    if (and.length > 0) {
      const existing = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [...existing, ...and];
    }

    if (marketingOrderIds !== undefined) {
      where.id = { in: marketingOrderIds };
    }

    return where;
  }

  /**
   * DB-side marketing-source → order ids. Platform slug matches the
   * attribution chain; anything else matches session utmSource; the
   * 'unattributed' literal matches orders with no attribution row.
   */
  async resolveMarketingOrderIds(source: string): Promise<string[]> {
    const d = this.drizzleRead();
    if (source === MARKETING_UNATTRIBUTED) {
      // Packet54-G shadow (OFF): unattributed order-id rows
      // dual-read compare; rollup writes never shadowed.
      const prismaLeg = () =>
        this.prisma.order.findMany({
          where: {
            trashedAt: null,
            kind: 'SALE',
            orderAttribution: null as any,
          },
          select: { id: true },
        });
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.drizzleReads;
      const rows = (await (d
        ? d.repository.unattributedOrderIds(d.tenantId)
        : ((await shadowReadOrNull(
            this.shadow,
            'business-analytics.reads',
            tenantId,
            prismaLeg,
            repo && tenantId ? () => repo.unattributedOrderIds(tenantId) : null,
          )) ?? (await prismaLeg())))) as any;
      return rows.map((r: any) => r.id);
    }
    // The attribution-chain and session lookups are independent reads —
    // issue them together (the session-token → order lookup below still
    // depends on the session rows, so it stays sequential).
    // MarketingPlatform.slug is a Prisma enum (facebook/google_ads/
    // tiktok/linkedin): an arbitrary utm_source like 'probe123' passed
    // as slug throws PrismaClientValidationError -> 500. Only query the
    // attribution chain for known slugs; anything else is utm-only
    // (empty result, never an error). Drizzle leg casts slug::text, safe.
    const isPlatformSlug = MARKETING_PLATFORM_SLUGS.has(source);
    const [attributed, sessions]: any[] = d
      ? await d.repository
          .marketingSourceLookup(d.tenantId, source)
          .then((r) => [r.attributed, r.sessions])
      : await Promise.all([
          isPlatformSlug
            ? this.prisma.orderAttribution.findMany({
                where: {
                  campaign: {
                    adAccount: {
                      connection: { platform: { slug: source as any } },
                    },
                  },
                } as any,
                select: { orderId: true },
              })
            : Promise.resolve([]),
          this.prisma.marketingSession.findMany({
            where: { utmSource: source },
            select: { sessionToken: true },
          }),
        ]);
    const tokens = sessions.map((s) => s.sessionToken).filter(Boolean);
    const viaSessions =
      tokens.length > 0
        ? ((await (d
            ? d.repository.orderIdsBySessionTokens(d.tenantId, tokens)
            : this.prisma.order.findMany({
                where: {
                  trashedAt: null,
                  kind: 'SALE',
                  trackingSessionId: { in: tokens },
                },
                select: { id: true },
              }))) as any)
        : [];
    return Array.from(
      new Set([
        ...attributed.map((a) => a.orderId),
        ...viaSessions.map((o) => o.id),
      ]),
    );
  }
}

/** Current-status name sets per delivery outcome (metric-contract groups). */
export function deliveryOutcomeStatuses(
  outcome: 'delivered' | 'returned' | 'in_fulfilment' | 'cancelled',
): string[] {
  switch (outcome) {
    case 'delivered':
      return ['Delivered'];
    case 'returned':
      return ['Returned', 'Damaged'];
    case 'cancelled':
      return ['Cancelled'];
    case 'in_fulfilment':
      return ORDER_STATUSES.filter((name) => {
        const group = recognitionGroup(name);
        if (name === 'Return Pending') return true;
        return (
          group === 'pre_fulfilment' ||
          group === 'in_fulfilment' ||
          group === 'unrecognised_flagged'
        );
      }) as string[];
  }
}
