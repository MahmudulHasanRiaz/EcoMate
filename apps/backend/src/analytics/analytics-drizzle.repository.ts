import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for Analytics (packet12-D, dual-path flag-off,
 * pos pattern). READ-ONLY cluster ONLY — all 6 Prisma sites in
 * AnalyticsService: getSalesKpi order/payment/refund aggregates
 * (3) + getRevenueTrend / getMarketingKpi / getTrafficSources
 * raw-unsafe Prisma query aggregates (3).
 *
 * SECURITY (the point of this packet): the three live raw queries
 * carry NO tenant predicate — RLS via app.tenant_id is their only
 * boundary, and the Prisma aggregates predicate tenant nowhere
 * either. The dual path adds explicit tenant_id = $1 on every
 * table/join plus withTenant RLS GUC; the live Prisma path is
 * untouched until flip. Cache keys in the service carry no tenant
 * either (pre-existing, both paths) — flag-on soak must verify
 * cache tenant isolation before flip; not widened here.
 *
 * SQL-first: parameterized pure SQL on tx.query. Naive
 * TIMESTAMP(3) columns store UTC wall time: range bounds convert
 * bound-side ("createdAt" >= ($n::timestamptz AT TIME ZONE 'UTC'))
 * so indexes stay usable, identical instant semantics to the live
 * row-side pin. Revenue-trend Dhaka bucket keeps the live
 * UTC-then-Dhaka conversion verbatim. Decimal sums ::text ->
 * Prisma.Decimal exact, never float; counts ::text -> Number
 * (service already Number()s them).
 * Deliberate stabilisation: getTrafficSources live ORDER BY
 * visits DESC sorts the TEXT alias lexicographically ('9' > '10');
 * dual path orders by COUNT(*) DESC numerically + source ASC
 * tiebreak. Numbers identical, order corrected at flip.
 * Failure contract: errors surface; flag-off is the rollback.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export function selectAnalyticsReads(
  flags: ClosureFlagsService | undefined,
  repository: AnalyticsDrizzleRepository | undefined,
): { repository: AnalyticsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  // Cast until coordinator registers 'analytics.reads' + env
  // companions (packet12 integration; defaults off until then —
  // must not ship ahead of it, unknown key throws in dev/test).
  if (!flags?.isClosureEnabled('analytics.reads' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "analytics.reads" is enabled but DatabaseService is not ' +
        'wired into AnalyticsModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export class AnalyticsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** getSalesKpi 3 aggregates, one snapshot. Shape mirrors Prisma
   *  aggregate results the service consumes (_count, _sum.amount). */
  async salesAggregates(
    tenantId: string,
    start: Date | null,
    end: Date | null,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const range = (alias: string, lo: number) =>
          `AND ($${lo}::timestamptz IS NULL OR ${alias}."createdAt" >= ($${lo}::timestamptz AT TIME ZONE 'UTC')) ` +
          `AND ($${lo + 1}::timestamptz IS NULL OR ${alias}."createdAt" <= ($${lo + 1}::timestamptz AT TIME ZONE 'UTC'))`;
        const order = await tx.query(
          `SELECT COUNT(*)::text AS count, SUM(o.total)::text AS total ` +
            `FROM "Order" o WHERE o.tenant_id = $1 ` +
            `AND o."trashedAt" IS NULL AND o.kind::text = 'SALE' ${range('o', 2)}`,
          [tenantId, start, end],
        );
        const payment = await tx.query(
          `SELECT SUM(p.amount)::text AS amount FROM "Payment" p ` +
            `JOIN "Order" o ON o.id = p."orderId" AND o.tenant_id = $1 ` +
            `WHERE p.tenant_id = $1 AND p.status::text = 'PAID' ` +
            `AND o.kind::text = 'SALE' ${range('p', 2)}`,
          [tenantId, start, end],
        );
        const refund = await tx.query(
          `SELECT SUM(r.amount)::text AS amount FROM "Refund" r ` +
            `WHERE r.tenant_id = $1 AND r.status = 'completed' ${range('r', 2)}`,
          [tenantId, start, end],
        );
        const dec = (v: unknown) =>
          v == null ? null : new Prisma.Decimal(v as string);
        return {
          orderAgg: {
            _count: Number(order[0].count),
            _sum: { total: dec(order[0].total) },
          },
          revenueAgg: { _sum: { amount: dec(payment[0].amount) } },
          refundAgg: { _sum: { amount: dec(refund[0].amount) } },
        };
      },
      READ_OPTIONS,
    );
  }

  async revenueTrend(tenantId: string, start: Date | null, end: Date | null) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ((p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date::text AS date, ` +
            `SUM(p.amount)::text AS revenue ` +
            `FROM "Payment" p JOIN "Order" o ` +
            `ON o.id = p."orderId" AND o.tenant_id = $1 ` +
            `WHERE p.tenant_id = $1 AND p.status::text = 'PAID' ` +
            `AND o.kind::text = 'SALE' ` +
            `AND ($2::timestamptz IS NULL OR (p."createdAt" AT TIME ZONE 'UTC') >= $2) ` +
            `AND ($3::timestamptz IS NULL OR (p."createdAt" AT TIME ZONE 'UTC') <= $3) ` +
            `GROUP BY ((p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date ` +
            `ORDER BY date ASC`,
          [tenantId, start, end],
        );
        return rows as { date: string; revenue: string }[];
      },
      READ_OPTIONS,
    );
  }

  async marketingKpi(tenantId: string, start: Date | null, end: Date | null) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT COALESCE(SUM(cnt), 0)::text AS "pageViews", ` +
            `COUNT(*) FILTER (WHERE "sessionId" IS NOT NULL)::text AS "uniqueVisitors", ` +
            `COUNT(*) FILTER (WHERE "sessionId" IS NOT NULL)::text AS sessions, ` +
            `COUNT(*) FILTER (WHERE "sessionId" IS NOT NULL AND cnt = 1)::text AS "bounceSessions" ` +
            `FROM (SELECT "sessionId", COUNT(*) AS cnt FROM "PageView" ` +
            `WHERE tenant_id = $1 ` +
            `AND ($2::timestamptz IS NULL OR "timestamp" >= ($2::timestamptz AT TIME ZONE 'UTC')) ` +
            `AND ($3::timestamptz IS NULL OR "timestamp" <= ($3::timestamptz AT TIME ZONE 'UTC')) ` +
            `GROUP BY "sessionId") per_session`,
          [tenantId, start, end],
        );
        return rows as {
          pageViews: string;
          uniqueVisitors: string;
          sessions: string;
          bounceSessions: string;
        }[];
      },
      READ_OPTIONS,
    );
  }

  async trafficSources(tenantId: string, start: Date | null, end: Date | null) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT COALESCE("source", 'direct') AS source, COUNT(*)::text AS visits ` +
            `FROM "PageView" WHERE tenant_id = $1 ` +
            `AND ($2::timestamptz IS NULL OR ("timestamp" AT TIME ZONE 'UTC') >= $2) ` +
            `AND ($3::timestamptz IS NULL OR ("timestamp" AT TIME ZONE 'UTC') <= $3) ` +
            `GROUP BY "source" ORDER BY COUNT(*) DESC, source ASC`,
          [tenantId, start, end],
        );
        return rows as { source: string; visits: string }[];
      },
      READ_OPTIONS,
    );
  }
}
