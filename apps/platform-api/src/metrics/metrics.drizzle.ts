import type { PlatformTx } from '../database';
import { Prisma } from '../generated/prisma/client';

/**
 * Drizzle/SQL-first read path for platform metrics
 * (metrics.reads closure, P3-B; follows the blog.reads
 * pattern). Pure functions on a PlatformTx — no pool, no flag
 * logic, no Prisma fallback. Parameterized pure SQL only.
 *
 * The single converted closure is the operator dashboard
 * overview read-model (7 aggregate/row reads in one read-only
 * tx). Money aggregates here are display-only: MRR/collections/
 * outstanding figures feed no billing or money decision in this
 * module (invoicing reads its own rows), so the closure is a
 * safe read — noted explicitly because the sums are money.
 * There are no writes in this module to pin.
 *
 * Shapes: exact select/groupBy shapes MetricsService consumes.
 * Decimal money (plan price, payment/invoice sums, series
 * sums) is selected ::text and mapped to Prisma.Decimal, so
 * value/toString/JSON are byte-identical and the JS cent
 * rounding in metrics.compute is untouched. Dates are
 * AT TIME ZONE 'UTC'; window cutoffs bind as wall-time text
 * (ISO, Z stripped) against timestamp(3) columns, matching
 * Prisma's naive-UTC binding regardless of session TimeZone.
 * Null sums stay null (service `?? 0` parity); count(*) maps
 * to the Prisma _count._all number shape.
 *
 * Deliberate divergences (ordering only where Prisma left it
 * unspecified): subscriptions by id, groups by their group key
 * (service re-sorts collected/outstanding; tenant status
 * counts are order-insensitive), series by month/currency,
 * new-tenant createdAt rows by createdAt.
 */

export interface MetricsSubscriptionSql {
  id: string;
  tenantId: string;
  status: string;
  startedAt: Date;
  trialEndsAt: Date | null;
  endedAt: Date | null;
  canceledAt: Date | null;
  planVersion: {
    version: number;
    price: Prisma.Decimal;
    currency: string;
    interval: string;
    intervalDays: number | null;
    plan: { name: string } | null;
  } | null;
  tenant: { id: string; name: string; status: string } | null;
}

export interface MetricsGroupSql {
  currency: string;
  _sum: { amount: Prisma.Decimal | null };
  _count: { _all: number };
}

export interface MetricsInvoiceGroupSql {
  currency: string;
  _sum: { total: Prisma.Decimal | null };
  _count: { _all: number };
}

export interface MetricsOverviewSql {
  subscriptions: MetricsSubscriptionSql[];
  tenantGroups: Array<{ status: string; _count: { _all: number } }>;
  collectedGroups: MetricsGroupSql[];
  seriesRows: Array<{
    month: string;
    currency: string;
    amount: Prisma.Decimal;
  }>;
  openGroups: MetricsInvoiceGroupSql[];
  overdueGroups: MetricsInvoiceGroupSql[];
  tenants: Array<{ createdAt: Date }>;
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function toDecimalOrNull(value: unknown): Prisma.Decimal | null {
  return value === null || value === undefined
    ? null
    : new Prisma.Decimal(String(value));
}

/** Wall-time text for timestamp(3) comparisons (see header). */
function wallTime(date: Date): string {
  return date.toISOString().replace('Z', '');
}

export async function metricsOverviewData(
  tx: PlatformTx,
  input: { now: Date; windowStart: Date; seriesStart: Date },
): Promise<MetricsOverviewSql> {
  const subscriptionRows = await tx.query(
    'SELECT s.id, s."tenantId", s.status, ' +
      '(s."startedAt" AT TIME ZONE \'UTC\') AS "startedAt", ' +
      '(s."trialEndsAt" AT TIME ZONE \'UTC\') AS "trialEndsAt", ' +
      '(s."endedAt" AT TIME ZONE \'UTC\') AS "endedAt", ' +
      '(s."canceledAt" AT TIME ZONE \'UTC\') AS "canceledAt", ' +
      'pv.id AS "pv_id", pv.version AS "pv_version", ' +
      'pv.price::text AS "pv_price", pv.currency AS "pv_currency", ' +
      'pv.interval AS "pv_interval", ' +
      'pv."intervalDays" AS "pv_intervalDays", ' +
      'p.name AS "pv_planName", ' +
      't.id AS "tenant_id", t.name AS "tenant_name", ' +
      't.status AS "tenant_status" ' +
      'FROM "Subscription" s ' +
      'JOIN "Tenant" t ON t.id = s."tenantId" ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'LEFT JOIN "Plan" p ON p.id = pv."planId" ' +
      'WHERE t."isSystem" = false ORDER BY s.id ASC',
  );

  const tenantGroupRows = await tx.query(
    'SELECT status, count(*)::text AS total FROM "Tenant" ' +
      'WHERE "isSystem" = false GROUP BY status ORDER BY status ASC',
  );

  const collectedRows = await tx.query(
    'SELECT currency, sum(amount)::text AS amount, ' +
      'count(*)::text AS total FROM "Payment" ' +
      'WHERE "receivedAt" >= $1 GROUP BY currency ORDER BY currency ASC',
    [wallTime(input.windowStart)],
  );

  // Same Dhaka-month expression as the Prisma raw query (+6h on the
  // naive-UTC receivedAt), bound wall-time instead of as a Date.
  const seriesRows = await tx.query(
    "SELECT to_char(\"receivedAt\" + interval '6 hours', 'YYYY-MM') " +
      'AS month, currency, sum(amount)::text AS amount ' +
      'FROM "Payment" WHERE "receivedAt" >= $1 ' +
      'GROUP BY month, currency ORDER BY month ASC, currency ASC',
    [wallTime(input.seriesStart)],
  );

  const openRows = await tx.query(
    'SELECT currency, sum(total)::text AS total_amount, ' +
      'count(*)::text AS total FROM "Invoice" ' +
      "WHERE status = 'OPEN' GROUP BY currency ORDER BY currency ASC",
  );

  const overdueRows = await tx.query(
    'SELECT currency, sum(total)::text AS total_amount, ' +
      'count(*)::text AS total FROM "Invoice" ' +
      "WHERE status = 'OPEN' AND \"dueAt\" < $1 " +
      'GROUP BY currency ORDER BY currency ASC',
    [wallTime(input.now)],
  );

  const tenantRows = await tx.query(
    'SELECT ("createdAt" AT TIME ZONE \'UTC\') AS "createdAt" ' +
      'FROM "Tenant" WHERE "createdAt" >= $1 AND "isSystem" = false ' +
      'ORDER BY "createdAt" ASC',
    [wallTime(input.seriesStart)],
  );

  return {
    subscriptions: subscriptionRows.map((row) => ({
      id: row.id as string,
      tenantId: row.tenantId as string,
      status: row.status as string,
      startedAt: toDate(row.startedAt),
      trialEndsAt: toDateOrNull(row.trialEndsAt),
      endedAt: toDateOrNull(row.endedAt),
      canceledAt: toDateOrNull(row.canceledAt),
      planVersion:
        row.pv_id === null || row.pv_id === undefined
          ? null
          : {
              version: row.pv_version as number,
              price: new Prisma.Decimal(String(row.pv_price)),
              currency: row.pv_currency as string,
              interval: row.pv_interval as string,
              intervalDays: row.pv_intervalDays as number | null,
              plan:
                row.pv_planName === null || row.pv_planName === undefined
                  ? null
                  : { name: row.pv_planName as string },
            },
      tenant:
        row.tenant_id === null || row.tenant_id === undefined
          ? null
          : {
              id: row.tenant_id as string,
              name: row.tenant_name as string,
              status: row.tenant_status as string,
            },
    })),
    tenantGroups: tenantGroupRows.map((row) => ({
      status: row.status as string,
      _count: { _all: Number(row.total ?? 0) },
    })),
    collectedGroups: collectedRows.map((row) => ({
      currency: row.currency as string,
      _sum: { amount: toDecimalOrNull(row.amount) },
      _count: { _all: Number(row.total ?? 0) },
    })),
    seriesRows: seriesRows.map((row) => ({
      month: row.month as string,
      currency: row.currency as string,
      amount: new Prisma.Decimal(String(row.amount)),
    })),
    openGroups: openRows.map((row) => ({
      currency: row.currency as string,
      _sum: { total: toDecimalOrNull(row.total_amount) },
      _count: { _all: Number(row.total ?? 0) },
    })),
    overdueGroups: overdueRows.map((row) => ({
      currency: row.currency as string,
      _sum: { total: toDecimalOrNull(row.total_amount) },
      _count: { _all: Number(row.total ?? 0) },
    })),
    tenants: tenantRows.map((row) => ({
      createdAt: toDate(row.createdAt),
    })),
  };
}
