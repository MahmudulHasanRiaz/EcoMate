import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for marketing (packet10, dual-path flag-off,
 * products/customers pattern). Closure 'marketing.reads'.
 * Covers the biggest SAFE pure-read cluster (28 Prisma sites):
 * - MarketingAnalysisService reporting reads (15): kpis (3),
 *   campaignPerformance (4), periodOverview (1), profitability
 *   (3), fundingPnL (1), intelligence (3). Aggregates/selects
 *   only; all verdict/bucket/trend math stays in the service,
 *   shared by both paths (repository returns Prisma-shaped
 *   aggregate/select results).
 * - MarketingAttributionService listSessions/listAttributions
 *   (4): paged list + count with the exact include shapes.
 * - MarketingEntitiesService.spendByLevel (6): insight groupBy
 *   + entityNames (3 level branches) + assignmentsFor +
 *   withProductNames, in one read-only transaction.
 * - MarketingSnapshotService.productSnapshotSummary (1).
 * - MarketingFundingService.summary (2): ledger groupBy +
 *   ad-account names.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - Every write and every read inside a write/send closure:
 *   connections/OAuth (accessTokenEnc/refreshTokenEnc secrets —
 *   never selected here), sync, capture/attribution resolution
 *   (matchCampaign, session/order writes), allocation rebuild,
 *   consumption/funding/payment posting (money writes, journal
 *   posting), recalculateSummaries / rebuildProductSnapshots /
 *   rebuildMissing (reads feeding delete/rebuild writes),
 *   entity on/off + assignment writes (loadEntity loads the
 *   secret-bearing connection for provider calls), webhooks,
 *   platform registry (MarketingPlatform is global, no
 *   tenant_id — not tenant-scopable), systemSetting reads
 *   (app-secret settings live there).
 * - listAssignments/suggestProducts: gated by loadEntity's
 *   secret-bearing connection load; left whole on Prisma
 *   rather than splitting one operation across pools.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a
 * future Rust/SQLx service reuses verbatim, and it gives exact
 * control over the shape traps here: tenant_id -> tenantId,
 * TIMESTAMP(3) without time zone (`AT TIME ZONE 'UTC'`
 * reproduces Prisma's wall-time-as-UTC reading on any host TZ),
 * @db.Date columns (selected ::text, rebuilt as UTC-midnight
 * Date exactly as Prisma returns; range bounds bound as naive
 * UTC timestamps so a date column compares at midnight exactly
 * as Prisma's DateTime filter does), enum labels pinned ::text,
 * and parent-first bounded child queries (= ANY($ids), never a
 * relational deep join / deep-OFFSET JSON trap, never N+1).
 *
 * DECIMAL / MONEY — read-only, prep-only, golden proof owed
 * (products/coupons precedent): every Decimal column/aggregate
 * (spend, purchaseValue, allocatedCost, calculatedCost,
 * consumedAmount, order total, item price, marketingCost,
 * totalDebit, snapshot/funding sums) is pinned ::text in SQL
 * and mapped through `new Prisma.Decimal(value)` — the
 * identical class Prisma itself returns, built from the exact
 * decimal string, never a float. Nullable sums/columns map SQL
 * NULL -> null, never Decimal(0) (aggregate over zero rows).
 * Int sums are bigint on the wire: ::text + Number() restores
 * the JS number Prisma's _sum returns. No money is written.
 * Unit tests prove mapping/selection locally; the
 * golden/equivalence proof (DEC-22) must pass before
 * 'marketing.reads' is enabled anywhere. Flag-off is the
 * containment until then; flipping it off is the rollback.
 *
 * Deliberate stabilisations inside previously-unspecified
 * Prisma order: listSessions/listAttributions + id tiebreaker,
 * fundingPnL + id, intelligence attributions/items/allocations
 * by id, spendByLevel group rows + entity-id tiebreaker after
 * spend desc, funding summary by adAccountId, snapshot rows +
 * productId. Specified orderings keep their exact Prisma keys.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation
 * policy) AND every query/subquery/join carries an explicit
 * tenant_id = $1 predicate, so a cross-tenant campaign/order/
 * product can never surface through an include (a corrupt
 * cross-tenant FK target reads as null/empty, as under Prisma
 * + RLS). The tenantId argument must come from
 * requireTenantId() (validated request context), never request
 * input. Note the Prisma path has NO tenant filter in these
 * queries itself — it relies on RLS alone; the explicit
 * predicates here only narrow to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'marketing.reads' closure flag off is the rollback. Selection
 * lives in the services via marketingDrizzleRead() below; this
 * repository is flag-agnostic.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

type Tx = Pick<TenantTx, 'query'>;

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

/** @db.Date wire text (YYYY-MM-DD) -> UTC-midnight Date (Prisma shape). */
function toDateOnly(value: unknown): Date {
  if (value instanceof Date) return value;
  return new Date(`${value as string}T00:00:00.000Z`);
}

/**
 * Exact decimal string -> Prisma.Decimal (see money note in the
 * header). Anything else (number included) is a contract breach
 * and throws rather than routing money through a float.
 */
export function toPrismaDecimal(value: unknown): Prisma.Decimal {
  if (value instanceof Prisma.Decimal) return value;
  if (typeof value !== 'string') {
    throw new Error(
      `Expected DECIMAL wire value as string, got ${typeof value}; ` +
        'refusing to map money through a non-string value',
    );
  }
  return new Prisma.Decimal(value);
}

/** Nullable Decimal column/sum: SQL NULL -> null, never Decimal(0). */
export function toNullablePrismaDecimal(value: unknown): Prisma.Decimal | null {
  return value === null || value === undefined ? null : toPrismaDecimal(value);
}

/** Nullable Int sum (bigint wire text) -> JS number | null. */
function toNullableIntSum(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/**
 * Dual-path read selection shared by the five marketing
 * services (products pattern): the closure-flag system is the
 * only enable path — 'marketing.reads' via DRIZZLE_CLOSURES /
 * DRIZZLE_CLOSURE_MARKETING_READS (+ optional tenant cohort),
 * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
 * else — flags unwired, default off, master off, cohort
 * mismatch — is the Prisma path. Rollback is flipping the
 * closure flag off.
 *
 * The cohort check uses the tenant from request context when
 * one is present (cohort configured + no tenant = off, per
 * closure-flag semantics); requireTenantId() runs only once
 * Drizzle is selected, so the Prisma path never gains a
 * tenant-context requirement it did not have. Enabled but no
 * DatabaseService wired is a misconfiguration and throws —
 * silently serving Prisma would mask it.
 *
 * The 'marketing.reads' registry entry + env companions land in
 * the packet10 integration packet (not touched here; the cast
 * below goes away then); defaults off (fail-to-Prisma) until
 * then.
 */
export function marketingDrizzleRead(
  flags: ClosureFlagsService | undefined,
  repository: MarketingDrizzleRepository | undefined,
): { repository: MarketingDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('marketing.reads' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "marketing.reads" is enabled but DatabaseService ' +
        'is not wired into MarketingModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/** Insight aggregate shape (Prisma _sum), shared by analysis reads. */
export interface InsightSum {
  spend: Prisma.Decimal | null;
  impressions: number | null;
  clicks: number | null;
  purchases: number | null;
  purchaseValue: Prisma.Decimal | null;
}

export interface OrderAggregate {
  _count: number;
  _sum: { total: Prisma.Decimal | null };
}

function mapInsightSum(row: Record<string, unknown>): InsightSum {
  return {
    spend: toNullablePrismaDecimal(row.spend),
    impressions: toNullableIntSum(row.impressions),
    clicks: toNullableIntSum(row.clicks),
    purchases: toNullableIntSum(row.purchases),
    purchaseValue: toNullablePrismaDecimal(row.purchaseValue),
  };
}

const INSIGHT_SUM_COLUMNS =
  'sum(i.spend)::text AS spend, ' +
  'sum(i.impressions)::text AS impressions, ' +
  'sum(i.clicks)::text AS clicks, ' +
  'sum(i.purchases)::text AS purchases, ' +
  'sum(i."purchaseValue")::text AS "purchaseValue"';

/** Naive-UTC timestamp bound for TIMESTAMP(3)/DATE comparisons. */
function tsBound(params: unknown[], value: Date): string {
  params.push(value.toISOString());
  return `($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
}

export class MarketingDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  // ── MarketingAnalysisService ──────────────────────────────────

  /** kpis: insight sum + attributed-order aggregate + allocation sum. */
  async kpis(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<{
    spend: { _sum: InsightSum };
    orderAgg: OrderAggregate;
    allocationStats: { _sum: { allocatedCost: Prisma.Decimal | null } };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const p1: unknown[] = [tenantId];
        const spendRows = await tx.query(
          `SELECT ${INSIGHT_SUM_COLUMNS} ` +
            'FROM "MarketingCampaignInsight" i ' +
            `WHERE i.tenant_id = $1 AND i.date >= ${tsBound(p1, from)} ` +
            `AND i.date <= ${tsBound(p1, to)}`,
          p1,
        );
        const p2: unknown[] = [tenantId];
        const orderRows = await tx.query(
          'SELECT count(*)::text AS "count", ' +
            'sum(o.total)::text AS total ' +
            'FROM "Order" o ' +
            'JOIN "OrderAttribution" oa ' +
            'ON oa.tenant_id = $1 AND oa."orderId" = o.id ' +
            `WHERE o.tenant_id = $1 AND oa."attributedAt" >= ${tsBound(p2, from)} ` +
            `AND oa."attributedAt" <= ${tsBound(p2, to)}`,
          p2,
        );
        const p3: unknown[] = [tenantId];
        const allocRows = await tx.query(
          'SELECT sum(a."allocatedCost")::text AS "allocatedCost" ' +
            'FROM "MarketingCostAllocation" a ' +
            `WHERE a.tenant_id = $1 AND a."calculatedAt" >= ${tsBound(p3, from)} ` +
            `AND a."calculatedAt" <= ${tsBound(p3, to)}`,
          p3,
        );
        return {
          spend: { _sum: mapInsightSum(spendRows[0] ?? {}) },
          orderAgg: {
            _count: Number(orderRows[0]?.count ?? 0),
            _sum: { total: toNullablePrismaDecimal(orderRows[0]?.total) },
          },
          allocationStats: {
            _sum: {
              allocatedCost: toNullablePrismaDecimal(
                allocRows[0]?.allocatedCost,
              ),
            },
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * campaignPerformance: campaign select (null -> service throws
   * the identical 404) + insight/consumption/order aggregates.
   * Aggregates are skipped when the campaign is missing, exactly
   * as the Prisma path short-circuits.
   */
  async campaignPerformance(
    tenantId: string,
    campaignId: string,
    from: Date,
    to: Date,
  ): Promise<{
    campaign: { id: string; name: string; status: string } | null;
    insights: { _sum: InsightSum };
    consumptions: {
      _sum: {
        calculatedCost: Prisma.Decimal | null;
        consumedAmount: Prisma.Decimal | null;
      };
    };
    attributions: OrderAggregate;
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const campaignRows = await tx.query(
          'SELECT c.id, c.name, c.status FROM "MarketingCampaign" c ' +
            'WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1',
          [tenantId, campaignId],
        );
        const empty = {
          insights: { _sum: mapInsightSum({}) },
          consumptions: {
            _sum: { calculatedCost: null, consumedAmount: null },
          },
          attributions: { _count: 0, _sum: { total: null } },
        };
        if (campaignRows.length === 0) {
          return { campaign: null, ...empty };
        }
        const p1: unknown[] = [tenantId, campaignId];
        const insightRows = await tx.query(
          `SELECT ${INSIGHT_SUM_COLUMNS} ` +
            'FROM "MarketingCampaignInsight" i ' +
            'WHERE i.tenant_id = $1 AND i."campaignId" = $2 ' +
            `AND i.date >= ${tsBound(p1, from)} AND i.date <= ${tsBound(p1, to)}`,
          p1,
        );
        const p2: unknown[] = [tenantId, campaignId];
        const consumptionRows = await tx.query(
          'SELECT sum(mc."calculatedCost")::text AS "calculatedCost", ' +
            'sum(mc."consumedAmount")::text AS "consumedAmount" ' +
            'FROM "MarketingConsumption" mc ' +
            'WHERE mc.tenant_id = $1 AND mc."campaignId" = $2 ' +
            `AND mc."spendDate" >= ${tsBound(p2, from)} ` +
            `AND mc."spendDate" <= ${tsBound(p2, to)}`,
          p2,
        );
        const p3: unknown[] = [tenantId, campaignId];
        const orderRows = await tx.query(
          'SELECT count(*)::text AS "count", ' +
            'sum(o.total)::text AS total ' +
            'FROM "Order" o ' +
            'JOIN "OrderAttribution" oa ' +
            'ON oa.tenant_id = $1 AND oa."orderId" = o.id ' +
            'AND oa."campaignId" = $2 ' +
            `WHERE o.tenant_id = $1 AND o."createdAt" >= ${tsBound(p3, from)} ` +
            `AND o."createdAt" <= ${tsBound(p3, to)}`,
          p3,
        );
        return {
          campaign: {
            id: campaignRows[0].id as string,
            name: campaignRows[0].name as string,
            status: campaignRows[0].status as string,
          },
          insights: { _sum: mapInsightSum(insightRows[0] ?? {}) },
          consumptions: {
            _sum: {
              calculatedCost: toNullablePrismaDecimal(
                consumptionRows[0]?.calculatedCost,
              ),
              consumedAmount: toNullablePrismaDecimal(
                consumptionRows[0]?.consumedAmount,
              ),
            },
          },
          attributions: {
            _count: Number(orderRows[0]?.count ?? 0),
            _sum: { total: toNullablePrismaDecimal(orderRows[0]?.total) },
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /** periodOverview: daily-summary select rows, date asc. */
  async dailySummaries(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<
    Array<{
      date: Date;
      spend: Prisma.Decimal;
      revenue: Prisma.Decimal | null;
      marketingCost: Prisma.Decimal | null;
      profit: Prisma.Decimal | null;
      orders: number;
    }>
  > {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const rows = await tx.query(
          'SELECT s.date::text AS date, s.spend::text AS spend, ' +
            's.revenue::text AS revenue, ' +
            's."marketingCost"::text AS "marketingCost", ' +
            's.profit::text AS profit, s.orders ' +
            'FROM "MarketingDailySummary" s ' +
            `WHERE s.tenant_id = $1 AND s.date >= ${tsBound(params, from)} ` +
            `AND s.date <= ${tsBound(params, to)} ` +
            'ORDER BY s.date ASC, s."adAccountId" ASC',
          params,
        );
        return rows.map((r) => ({
          date: toDateOnly(r.date),
          spend: toPrismaDecimal(r.spend),
          revenue: toNullablePrismaDecimal(r.revenue),
          marketingCost: toNullablePrismaDecimal(r.marketingCost),
          profit: toNullablePrismaDecimal(r.profit),
          orders: r.orders as number,
        }));
      },
      READ_OPTIONS,
    );
  }

  /** profitability: attributed-order aggregate + allocation/insight sums. */
  async profitability(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<{
    revenueRows: OrderAggregate;
    marketingCostStat: { _sum: { allocatedCost: Prisma.Decimal | null } };
    platformSpend: {
      _sum: {
        spend: Prisma.Decimal | null;
        purchases: number | null;
        purchaseValue: Prisma.Decimal | null;
      };
    };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const p1: unknown[] = [tenantId];
        const orderRows = await tx.query(
          'SELECT count(*)::text AS "count", ' +
            'sum(o.total)::text AS total ' +
            'FROM "Order" o ' +
            'WHERE o.tenant_id = $1 ' +
            `AND o."createdAt" >= ${tsBound(p1, from)} ` +
            `AND o."createdAt" <= ${tsBound(p1, to)} ` +
            'AND EXISTS (SELECT 1 FROM "OrderAttribution" oa ' +
            'WHERE oa.tenant_id = $1 AND oa."orderId" = o.id)',
          p1,
        );
        const p2: unknown[] = [tenantId];
        const allocRows = await tx.query(
          'SELECT sum(a."allocatedCost")::text AS "allocatedCost" ' +
            'FROM "MarketingCostAllocation" a ' +
            `WHERE a.tenant_id = $1 AND a."calculatedAt" >= ${tsBound(p2, from)} ` +
            `AND a."calculatedAt" <= ${tsBound(p2, to)}`,
          p2,
        );
        const p3: unknown[] = [tenantId];
        const insightRows = await tx.query(
          'SELECT sum(i.spend)::text AS spend, ' +
            'sum(i.purchases)::text AS purchases, ' +
            'sum(i."purchaseValue")::text AS "purchaseValue" ' +
            'FROM "MarketingCampaignInsight" i ' +
            `WHERE i.tenant_id = $1 AND i.date >= ${tsBound(p3, from)} ` +
            `AND i.date <= ${tsBound(p3, to)}`,
          p3,
        );
        return {
          revenueRows: {
            _count: Number(orderRows[0]?.count ?? 0),
            _sum: { total: toNullablePrismaDecimal(orderRows[0]?.total) },
          },
          marketingCostStat: {
            _sum: {
              allocatedCost: toNullablePrismaDecimal(
                allocRows[0]?.allocatedCost,
              ),
            },
          },
          platformSpend: {
            _sum: {
              spend: toNullablePrismaDecimal(insightRows[0]?.spend),
              purchases: toNullableIntSum(insightRows[0]?.purchases),
              purchaseValue: toNullablePrismaDecimal(
                insightRows[0]?.purchaseValue,
              ),
            },
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /** fundingPnL: FUND- journal entries select, entryDate asc. */
  async fundingJournalEntries(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<
    Array<{
      id: string;
      entryNo: string;
      entryDate: Date;
      description: string;
      totalDebit: Prisma.Decimal;
    }>
  > {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, 'FUND-'];
        const rows = await tx.query(
          'SELECT je.id, je."entryNo", ' +
            `(je."entryDate" AT TIME ZONE 'UTC') AS "entryDate", ` +
            'je.description, je."totalDebit"::text AS "totalDebit" ' +
            'FROM "JournalEntry" je ' +
            'WHERE je.tenant_id = $1 ' +
            'AND starts_with(je."referenceNo", $2) ' +
            `AND je."entryDate" >= ${tsBound(params, from)} ` +
            `AND je."entryDate" <= ${tsBound(params, to)} ` +
            'ORDER BY je."entryDate" ASC, je.id ASC',
          params,
        );
        return rows.map((r) => ({
          id: r.id as string,
          entryNo: r.entryNo as string,
          entryDate: toDate(r.entryDate),
          description: r.description as string,
          totalDebit: toPrismaDecimal(r.totalDebit),
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * intelligence: attributions (+ order + items + product select,
   * parent-first), allocations (+ productCosts), daily-summary
   * purchases sum. Exact Prisma select shapes.
   */
  async intelligence(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<{
    attributions: Array<{
      method: string;
      confidence: number;
      order: {
        createdAt: Date;
        total: Prisma.Decimal;
        items: Array<{
          id: string;
          quantity: number;
          price: Prisma.Decimal;
          product: { id: string; name: string } | null;
        }>;
      };
    }>;
    allocations: Array<{
      calculatedAt: Date;
      allocatedCost: Prisma.Decimal;
      productCosts: Array<{
        orderItemId: string;
        marketingCost: Prisma.Decimal;
      }>;
    }>;
    purchases: { _sum: { purchases: number | null } };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const p1: unknown[] = [tenantId];
        const attributionRows = await tx.query(
          'SELECT oa.id, oa.method::text AS method, oa.confidence, ' +
            'oa."orderId", ' +
            `(o."createdAt" AT TIME ZONE 'UTC') AS "orderCreatedAt", ` +
            'o.total::text AS "orderTotal" ' +
            'FROM "OrderAttribution" oa ' +
            'JOIN "Order" o ' +
            'ON o.tenant_id = $1 AND o.id = oa."orderId" ' +
            `WHERE oa.tenant_id = $1 AND o."createdAt" >= ${tsBound(p1, from)} ` +
            `AND o."createdAt" <= ${tsBound(p1, to)} ` +
            'ORDER BY oa.id ASC',
          p1,
        );
        const orderIds = [
          ...new Set(attributionRows.map((r) => r.orderId as string)),
        ];
        const itemsByOrder = new Map<
          string,
          Array<{
            id: string;
            quantity: number;
            price: Prisma.Decimal;
            product: { id: string; name: string } | null;
          }>
        >();
        if (orderIds.length > 0) {
          const itemRows = await tx.query(
            'SELECT oi.id, oi."orderId", oi.quantity, ' +
              'oi.price::text AS price, ' +
              'p.id AS "product__id", p.name AS "product__name" ' +
              'FROM "OrderItem" oi ' +
              'LEFT JOIN "Product" p ' +
              'ON p.tenant_id = $1 AND p.id = oi."productId" ' +
              'WHERE oi.tenant_id = $1 ' +
              'AND oi."orderId" = ANY($2::text[]) ' +
              'ORDER BY oi."orderId" ASC, oi.id ASC',
            [tenantId, orderIds],
          );
          for (const r of itemRows) {
            const list = itemsByOrder.get(r.orderId as string) ?? [];
            list.push({
              id: r.id as string,
              quantity: r.quantity as number,
              price: toPrismaDecimal(r.price),
              product:
                r.product__id === null || r.product__id === undefined
                  ? null
                  : {
                      id: r.product__id as string,
                      name: r.product__name as string,
                    },
            });
            itemsByOrder.set(r.orderId as string, list);
          }
        }

        const p2: unknown[] = [tenantId];
        const allocationRows = await tx.query(
          'SELECT a.id, ' +
            `(a."calculatedAt" AT TIME ZONE 'UTC') AS "calculatedAt", ` +
            'a."allocatedCost"::text AS "allocatedCost" ' +
            'FROM "MarketingCostAllocation" a ' +
            `WHERE a.tenant_id = $1 AND a."calculatedAt" >= ${tsBound(p2, from)} ` +
            `AND a."calculatedAt" <= ${tsBound(p2, to)} ` +
            'ORDER BY a.id ASC',
          p2,
        );
        const costsByAllocation = new Map<
          string,
          Array<{ orderItemId: string; marketingCost: Prisma.Decimal }>
        >();
        if (allocationRows.length > 0) {
          const costRows = await tx.query(
            'SELECT pc."allocationId", pc."orderItemId", ' +
              'pc."marketingCost"::text AS "marketingCost" ' +
              'FROM "ProductMarketingCost" pc ' +
              'WHERE pc.tenant_id = $1 ' +
              'AND pc."allocationId" = ANY($2::text[]) ' +
              'ORDER BY pc."allocationId" ASC, pc.id ASC',
            [tenantId, allocationRows.map((r) => r.id as string)],
          );
          for (const r of costRows) {
            const list = costsByAllocation.get(r.allocationId as string) ?? [];
            list.push({
              orderItemId: r.orderItemId as string,
              marketingCost: toPrismaDecimal(r.marketingCost),
            });
            costsByAllocation.set(r.allocationId as string, list);
          }
        }

        const p3: unknown[] = [tenantId];
        const purchaseRows = await tx.query(
          'SELECT sum(s.purchases)::text AS purchases ' +
            'FROM "MarketingDailySummary" s ' +
            `WHERE s.tenant_id = $1 AND s.date >= ${tsBound(p3, from)} ` +
            `AND s.date <= ${tsBound(p3, to)}`,
          p3,
        );

        return {
          attributions: attributionRows.map((r) => ({
            method: r.method as string,
            confidence: r.confidence as number,
            order: {
              createdAt: toDate(r.orderCreatedAt),
              total: toPrismaDecimal(r.orderTotal),
              items: itemsByOrder.get(r.orderId as string) ?? [],
            },
          })),
          allocations: allocationRows.map((r) => ({
            calculatedAt: toDate(r.calculatedAt),
            allocatedCost: toPrismaDecimal(r.allocatedCost),
            productCosts: costsByAllocation.get(r.id as string) ?? [],
          })),
          purchases: {
            _sum: {
              purchases: toNullableIntSum(purchaseRows[0]?.purchases),
            },
          },
        };
      },
      READ_OPTIONS,
    );
  }

  // ── MarketingAttributionService lists ─────────────────────────

  /** listSessions: full session rows + campaign/orderAttributions. */
  async listSessions(
    tenantId: string,
    page: number,
    perPage: number,
    utmCampaign?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let where = 's.tenant_id = $1';
        if (utmCampaign) {
          params.push(utmCampaign);
          where += ` AND s."utmCampaign" = $${params.length}`;
        }
        const rows = await tx.query(
          'SELECT s.tenant_id AS "tenantId", s.id, s."visitorId", ' +
            's."sessionToken", s.fbclid, s."clickId", s."utmSource", ' +
            's."utmMedium", s."utmCampaign", s."utmContent", ' +
            's."utmTerm", s.referrer, s."landingUrl", s."campaignId", ' +
            's."adSetId", s."adId", s.ip, s."userAgent", ' +
            `(s."startedAt" AT TIME ZONE 'UTC') AS "startedAt", ` +
            `(s."endedAt" AT TIME ZONE 'UTC') AS "endedAt", ` +
            `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
            'c.id AS "campaign__id", c.name AS "campaign__name" ' +
            'FROM "MarketingSession" s ' +
            'LEFT JOIN "MarketingCampaign" c ' +
            'ON c.tenant_id = $1 AND c.id = s."campaignId" ' +
            `WHERE ${where} ` +
            'ORDER BY s."createdAt" DESC, s.id DESC ' +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "MarketingSession" s WHERE ${where}`,
          params,
        );
        const attributionsBySession = new Map<
          string,
          Array<{ orderId: string }>
        >();
        if (rows.length > 0) {
          const attributionRows = await tx.query(
            'SELECT oa."sessionId", oa."orderId" ' +
              'FROM "OrderAttribution" oa ' +
              'WHERE oa.tenant_id = $1 ' +
              'AND oa."sessionId" = ANY($2::text[]) ' +
              'ORDER BY oa."sessionId" ASC, oa.id ASC',
            [tenantId, rows.map((r) => r.id as string)],
          );
          for (const r of attributionRows) {
            const list = attributionsBySession.get(r.sessionId as string) ?? [];
            list.push({ orderId: r.orderId as string });
            attributionsBySession.set(r.sessionId as string, list);
          }
        }
        return {
          data: rows.map((r) => ({
            tenantId: r.tenantId as string,
            id: r.id as string,
            visitorId: r.visitorId as string,
            sessionToken: r.sessionToken as string,
            fbclid: r.fbclid as string | null,
            clickId: r.clickId as string | null,
            utmSource: r.utmSource as string | null,
            utmMedium: r.utmMedium as string | null,
            utmCampaign: r.utmCampaign as string | null,
            utmContent: r.utmContent as string | null,
            utmTerm: r.utmTerm as string | null,
            referrer: r.referrer as string | null,
            landingUrl: r.landingUrl as string | null,
            campaignId: r.campaignId as string | null,
            adSetId: r.adSetId as string | null,
            adId: r.adId as string | null,
            ip: r.ip as string | null,
            userAgent: r.userAgent as string | null,
            startedAt: toDate(r.startedAt),
            endedAt:
              r.endedAt === null || r.endedAt === undefined
                ? null
                : toDate(r.endedAt),
            createdAt: toDate(r.createdAt),
            updatedAt: toDate(r.updatedAt),
            campaign:
              r.campaign__id === null || r.campaign__id === undefined
                ? null
                : {
                    id: r.campaign__id as string,
                    name: r.campaign__name as string,
                  },
            orderAttributions: attributionsBySession.get(r.id as string) ?? [],
          })),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /** listAttributions: full attribution rows + order/campaign. */
  async listAttributions(
    tenantId: string,
    page: number,
    perPage: number,
    campaignId?: string,
  ): Promise<{ data: Array<Record<string, unknown>>; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let where = 'oa.tenant_id = $1';
        if (campaignId) {
          params.push(campaignId);
          where += ` AND oa."campaignId" = $${params.length}`;
        }
        const rows = await tx.query(
          'SELECT oa.tenant_id AS "tenantId", oa.id, oa."orderId", ' +
            'oa."sessionId", oa."campaignId", oa."adSetId", oa."adId", ' +
            'oa.confidence, oa.method::text AS method, oa.explanation, ' +
            'oa."attributionVersion", ' +
            `(oa."attributedAt" AT TIME ZONE 'UTC') AS "attributedAt", ` +
            `(oa."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
            'o.id AS "order__id", o."displayId" AS "order__displayId", ' +
            'o.total::text AS "order__total", ' +
            `(o."createdAt" AT TIME ZONE 'UTC') AS "order__createdAt", ` +
            'c.id AS "campaign__id", c.name AS "campaign__name" ' +
            'FROM "OrderAttribution" oa ' +
            'LEFT JOIN "Order" o ' +
            'ON o.tenant_id = $1 AND o.id = oa."orderId" ' +
            'LEFT JOIN "MarketingCampaign" c ' +
            'ON c.tenant_id = $1 AND c.id = oa."campaignId" ' +
            `WHERE ${where} ` +
            'ORDER BY oa."attributedAt" DESC, oa.id DESC ' +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "OrderAttribution" oa WHERE ${where}`,
          params,
        );
        return {
          data: rows.map((r) => ({
            tenantId: r.tenantId as string,
            id: r.id as string,
            orderId: r.orderId as string,
            sessionId: r.sessionId as string | null,
            campaignId: r.campaignId as string | null,
            adSetId: r.adSetId as string | null,
            adId: r.adId as string | null,
            confidence: r.confidence as number,
            method: r.method as string,
            explanation: r.explanation as string | null,
            attributionVersion: r.attributionVersion as number,
            attributedAt: toDate(r.attributedAt),
            updatedAt: toDate(r.updatedAt),
            order:
              r.order__id === null || r.order__id === undefined
                ? null
                : {
                    id: r.order__id as string,
                    displayId: r.order__displayId as string,
                    total: toPrismaDecimal(r.order__total),
                    createdAt: toDate(r.order__createdAt),
                  },
            campaign:
              r.campaign__id === null || r.campaign__id === undefined
                ? null
                : {
                    id: r.campaign__id as string,
                    name: r.campaign__name as string,
                  },
          })),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  // ── MarketingEntitiesService.spendByLevel ─────────────────────

  /**
   * spendByLevel in one read-only transaction: insight groupBy
   * (spend desc), entity names, product assignments with product
   * names. Level identifiers resolve through the fixed map
   * below — never request input. Returns the service's local
   * shapes (grouped rows, name map, assignment map) so the
   * response shaping stays shared.
   */
  async spendByLevel(
    tenantId: string,
    level: 'campaign' | 'adset' | 'ad',
    from: Date | undefined,
    to: Date | undefined,
    adAccountId?: string,
  ): Promise<{
    grouped: Array<Record<string, unknown>>;
    names: Map<string, string>;
    assignments: Map<
      string,
      Array<{
        productId: string;
        productName: string | null;
        source: string;
      }>
    >;
  }> {
    const spec = {
      campaign: {
        insightTable: '"MarketingCampaignInsight"',
        fk: 'campaignId',
        entityTable: '"MarketingCampaign"',
        accountJoin:
          'JOIN "MarketingCampaign" e ' +
          'ON e.tenant_id = $1 AND e.id = i."campaignId"',
      },
      adset: {
        insightTable: '"MarketingAdSetInsight"',
        fk: 'adSetId',
        entityTable: '"MarketingAdSet"',
        accountJoin:
          'JOIN "MarketingAdSet" s ' +
          'ON s.tenant_id = $1 AND s.id = i."adSetId" ' +
          'JOIN "MarketingCampaign" e ' +
          'ON e.tenant_id = $1 AND e.id = s."campaignId"',
      },
      ad: {
        insightTable: '"MarketingAdInsight"',
        fk: 'adId',
        entityTable: '"MarketingAd"',
        accountJoin:
          'JOIN "MarketingAd" a ' +
          'ON a.tenant_id = $1 AND a.id = i."adId" ' +
          'JOIN "MarketingAdSet" s ' +
          'ON s.tenant_id = $1 AND s.id = a."adSetId" ' +
          'JOIN "MarketingCampaign" e ' +
          'ON e.tenant_id = $1 AND e.id = s."campaignId"',
      },
    }[level];

    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['i.tenant_id = $1'];
        let join = '';
        if (adAccountId) {
          join = spec.accountJoin;
          params.push(adAccountId);
          where.push(`e."adAccountId" = $${params.length}`);
        }
        if (from) where.push(`i.date >= ${tsBound(params, from)}`);
        if (to) where.push(`i.date <= ${tsBound(params, to)}`);
        const groupRows = await tx.query(
          `SELECT i."${spec.fk}" AS "entityId", ${INSIGHT_SUM_COLUMNS} ` +
            `FROM ${spec.insightTable} i ${join} ` +
            `WHERE ${where.join(' AND ')} ` +
            `GROUP BY i."${spec.fk}" ` +
            'ORDER BY sum(i.spend) DESC NULLS FIRST, ' +
            `i."${spec.fk}" ASC`,
          params,
        );
        const grouped = groupRows.map((r) => ({
          [spec.fk]: r.entityId as string,
          _sum: mapInsightSum(r),
        }));
        const ids = grouped.map((g) => g[spec.fk] as string);

        const names = new Map<string, string>();
        const assignments = new Map<
          string,
          Array<{
            productId: string;
            productName: string | null;
            source: string;
          }>
        >();
        if (ids.length > 0) {
          const nameRows = await tx.query(
            `SELECT e.id, e.name FROM ${spec.entityTable} e ` +
              'WHERE e.tenant_id = $1 AND e.id = ANY($2::text[])',
            [tenantId, ids],
          );
          for (const r of nameRows) {
            names.set(r.id as string, r.name as string);
          }
          const assignmentRows = await tx.query(
            `SELECT pa."${spec.fk}" AS "entityId", pa."productId", ` +
              'pa.source, p.name AS "productName" ' +
              'FROM "MarketingProductAssignment" pa ' +
              'LEFT JOIN "Product" p ' +
              'ON p.tenant_id = $1 AND p.id = pa."productId" ' +
              'WHERE pa.tenant_id = $1 AND pa.level = $2 ' +
              `AND pa."${spec.fk}" = ANY($3::text[]) ` +
              'ORDER BY pa."createdAt" ASC, pa.id ASC',
            [tenantId, level, ids],
          );
          for (const r of assignmentRows) {
            const list = assignments.get(r.entityId as string) ?? [];
            list.push({
              productId: r.productId as string,
              productName: r.productName as string | null,
              source: r.source as string,
            });
            assignments.set(r.entityId as string, list);
          }
        }
        return { grouped, names, assignments };
      },
      READ_OPTIONS,
    );
  }

  // ── MarketingSnapshotService.productSnapshotSummary ───────────

  /** Stored product-cost snapshot rows in the window, date asc. */
  async productSnapshotRows(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<
    Array<{
      productId: string;
      spend: Prisma.Decimal;
      revenue: Prisma.Decimal | null;
      cost: Prisma.Decimal | null;
      profit: Prisma.Decimal | null;
      orders: number;
      quantity: number;
    }>
  > {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const rows = await tx.query(
          'SELECT r."productId", r.spend::text AS spend, ' +
            'r.revenue::text AS revenue, r.cost::text AS cost, ' +
            'r.profit::text AS profit, r.orders, r.quantity ' +
            'FROM "MarketingDailyProductCost" r ' +
            `WHERE r.tenant_id = $1 AND r.date >= ${tsBound(params, from)} ` +
            `AND r.date <= ${tsBound(params, to)} ` +
            'ORDER BY r.date ASC, r."productId" ASC',
          params,
        );
        return rows.map((r) => ({
          productId: r.productId as string,
          spend: toPrismaDecimal(r.spend),
          revenue: toNullablePrismaDecimal(r.revenue),
          cost: toNullablePrismaDecimal(r.cost),
          profit: toNullablePrismaDecimal(r.profit),
          orders: r.orders as number,
          quantity: r.quantity as number,
        }));
      },
      READ_OPTIONS,
    );
  }

  // ── MarketingFundingService.summary ───────────────────────────

  /** Ledger groupBy by ad account + ad-account names. */
  async fundingSummary(tenantId: string): Promise<{
    rows: Array<{
      adAccountId: string;
      _sum: {
        remainingAmount: Prisma.Decimal | null;
        receivedAmount: Prisma.Decimal | null;
        consumedAmount: Prisma.Decimal | null;
      };
    }>;
    accounts: Array<{ id: string; name: string }>;
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const groupRows = await tx.query(
          'SELECT l."adAccountId", ' +
            'sum(l."remainingAmount")::text AS "remainingAmount", ' +
            'sum(l."receivedAmount")::text AS "receivedAmount", ' +
            'sum(l."consumedAmount")::text AS "consumedAmount" ' +
            'FROM "MarketingFundingLedger" l ' +
            'WHERE l.tenant_id = $1 ' +
            'GROUP BY l."adAccountId" ' +
            'ORDER BY l."adAccountId" ASC',
          [tenantId],
        );
        const accountRows = await tx.query(
          'SELECT a.id, a.name FROM "AdAccount" a ' +
            'WHERE a.tenant_id = $1 ORDER BY a.id ASC',
          [tenantId],
        );
        return {
          rows: groupRows.map((r) => ({
            adAccountId: r.adAccountId as string,
            _sum: {
              remainingAmount: toNullablePrismaDecimal(r.remainingAmount),
              receivedAmount: toNullablePrismaDecimal(r.receivedAmount),
              consumedAmount: toNullablePrismaDecimal(r.consumedAmount),
            },
          })),
          accounts: accountRows.map((r) => ({
            id: r.id as string,
            name: r.name as string,
          })),
        };
      },
      READ_OPTIONS,
    );
  }
}
