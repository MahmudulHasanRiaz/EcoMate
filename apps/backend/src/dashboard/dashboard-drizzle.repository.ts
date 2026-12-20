import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for Dashboard (packet12-A, dual-path flag-off,
 * pos pattern). READ-ONLY cluster — 32 of 33 Prisma sites in
 * DashboardService: resolveStatusIds (1), computeStats (5),
 * computeAnalytics (3), getPendingOrders (1), low-stock raw (2),
 * top-products raw (1), status distribution (2), revenue-by-method
 * raw (1), new customers (1), pending refunds (1), pending
 * payments (1), operational KPIs (6 incl. lifecycle raw), pipeline
 * KPIs (6 incl. cohort pair), activity log (1).
 *
 * SECURITY (the point of this packet): the five live
 * raw-unsafe Prisma query sites (low-stock x2, top-products,
 * revenue-by-method, lifecycle) carry NO tenant predicate — RLS
 * via app.tenant_id is their only boundary, and the Prisma
 * delegate sites predicate tenant nowhere either. The dual path
 * adds explicit tenant_id = $1 on every table/join (incl. the
 * lifecycle timeline + both Dispatch branches) plus withTenant
 * RLS GUC; the live Prisma path is untouched until flip.
 *
 * EXCLUSIONS — stay on Prisma: getPendingDispatch order findMany
 * (1 site; unselected full-Order return would carry viewToken /
 * idempotencyKey capability secrets — never selected here; its
 * resolveStatusIds half IS converted) and getResponseTimeStats
 * (delegates to inbox/response-time-stats, inbox territory).
 * Recent/pending order rows return only the fields the service
 * maps (id/displayId/total/status/customer snapshot/_count/
 * createdAt) — the live include loads full Order scalars incl.
 * secrets, the dual path deliberately does not.
 *
 * SQL-first: parameterized pure SQL on tx.query. Naive
 * TIMESTAMP(3) columns store UTC wall time: range bounds convert
 * bound-side (col >= ($n::timestamptz AT TIME ZONE 'UTC')) so
 * indexes stay usable; selected timestamps pin row-side
 * AT TIME ZONE 'UTC'. Decimal ::text -> Prisma.Decimal exact,
 * never float (service Number()s as before); counts ::text ->
 * Number; enums ::text. Deliberate stabilisations: id tiebreakers
 * on createdAt/stock/quantity sorts (previously unspecified),
 * status-distribution group order by statusId, revenue-by-method
 * order by method. Lifecycle/top-products/revenue raw SQL keeps
 * live semantics verbatim apart from tenant predicates + bound
 * conversion. Failure contract: errors surface; flag-off is the
 * rollback.
 */

type Kind = 'date' | 'date?' | 'dec' | 'dec?';
type Col = [field: string, expr?: string, kind?: Kind];
type Row = Record<string, unknown>;

function cols(alias: string, spec: Col[], prefix = ''): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date' || k === 'date?'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec' || k === 'dec?'
            ? `${base}::text`
            : base;
      return `${sql} AS "${prefix}${f}"`;
    })
    .join(', ');
}

function mapRow(row: Row, spec: Col[], prefix = ''): any {
  const out: Row = {};
  for (const [f, , k] of spec) {
    const v = row[`${prefix}${f}`];
    out[f] =
      v === null || v === undefined
        ? null
        : k === 'date' || k === 'date?'
          ? v instanceof Date
            ? v
            : new Date(v as string)
          : k === 'dec' || k === 'dec?'
            ? new Prisma.Decimal(v as string)
            : v;
  }
  return out;
}

const STATUS: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['name'],
  ['color'],
  ['nextStatuses'],
  ['isInitial'],
  ['isFinal'],
  ['sortOrder'],
  ['createdAt', undefined, 'date'],
];

const REFUND: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['orderId'],
  ['amount', undefined, 'dec'],
  ['reason'],
  ['status'],
  ['processedBy'],
  ['processedAt', undefined, 'date?'],
  ['notes'],
  ['method'],
  ['exchangeOrderId'],
  ['sourcePaymentId'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const PAYMENT: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['orderId'],
  ['gatewayCode'],
  ['accountId'],
  ['amount', undefined, 'dec'],
  ['transactionId'],
  ['providerPaymentId'],
  ['screenshot'],
  ['account'],
  ['recordedBy'],
  ['submittedBy'],
  ['recordedAt', undefined, 'date'],
  ['status', '@.status::text'],
  ['verifiedBy'],
  ['verifiedAt', undefined, 'date?'],
  ['verificationSource'],
  ['notes'],
  ['feeAmount', undefined, 'dec?'],
  ['sourceOrderId'],
  ['appliedCreditAmount', undefined, 'dec?'],
  ['sourcePaymentId'],
  ['journalEntryId'],
  ['reversalJournalEntryId'],
  ['createdAt', undefined, 'date'],
];

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** Bound-side UTC range fragment; $lo = gte, $lo+1 = lte (nullable). */
function range(alias: string, column: string, lo: number): string {
  return (
    `AND ($${lo}::timestamptz IS NULL OR ${alias}."${column}" >= ($${lo}::timestamptz AT TIME ZONE 'UTC')) ` +
    `AND ($${lo + 1}::timestamptz IS NULL OR ${alias}."${column}" <= ($${lo + 1}::timestamptz AT TIME ZONE 'UTC'))`
  );
}

const dec = (v: unknown) =>
  v == null ? null : new Prisma.Decimal(v as string);

export function selectDashboardReads(
  flags: ClosureFlagsService | undefined,
  repository: DashboardDrizzleRepository | undefined,
): { repository: DashboardDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  // Cast until coordinator registers 'dashboard.reads' + env
  // companions (packet12 integration; defaults off until then).
  if (!flags?.isClosureEnabled('dashboard.reads' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "dashboard.reads" is enabled but DatabaseService is not ' +
        'wired into DashboardModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export class DashboardDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async statusIdsByNames(tenantId: string, names: readonly string[]) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT s.id FROM "OrderStatus" s WHERE s.tenant_id = $1 ` +
            `AND s.name = ANY($2)`,
          [tenantId, [...names]],
        );
        return rows.map((r) => ({ id: r.id as string }));
      },
      READ_OPTIONS,
    );
  }

  /** computeStats 5 sites, one snapshot. */
  async stats(tenantId: string, start: Date | null, end: Date | null) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const p = [tenantId, start, end];
        const orders = await tx.query(
          `SELECT COUNT(*)::text AS count FROM "Order" o ` +
            `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
            `AND o.kind::text = 'SALE' ${range('o', 'createdAt', 2)}`,
          p,
        );
        const revenue = await tx.query(
          `SELECT SUM(pay.amount)::text AS amount FROM "Payment" pay ` +
            `JOIN "Order" o ON o.id = pay."orderId" AND o.tenant_id = $1 ` +
            `WHERE pay.tenant_id = $1 AND pay.status::text = 'PAID' ` +
            `AND o."trashedAt" IS NULL AND o.kind::text = 'SALE' ` +
            range('pay', 'createdAt', 2),
          p,
        );
        const customers = await tx.query(
          `SELECT COUNT(*)::text AS count FROM "CustomerProfile" c ` +
            `WHERE c.tenant_id = $1`,
          [tenantId],
        );
        const products = await tx.query(
          `SELECT COUNT(*)::text AS count FROM "Product" pr ` +
            `WHERE pr.tenant_id = $1 AND pr."isActive" = true`,
          [tenantId],
        );
        const recent = await tx.query(
          `SELECT o.id, o."displayId", o.total::text AS total, ` +
            `(o."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `${cols('s', STATUS, 'st__')}, ` +
            `(SELECT COUNT(*)::int FROM "OrderItem" oi ` +
            `WHERE oi.tenant_id = $1 AND oi."orderId" = o.id) AS "itemCount" ` +
            `FROM "Order" o JOIN "OrderStatus" s ` +
            `ON s.id = o."statusId" AND s.tenant_id = $1 ` +
            `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
            `AND o.kind::text = 'SALE' ${range('o', 'createdAt', 2)} ` +
            `ORDER BY o."createdAt" DESC, o.id DESC LIMIT 20`,
          p,
        );
        return {
          totalOrders: Number(orders[0].count),
          revenueAgg: { _sum: { amount: dec(revenue[0].amount) } },
          totalCustomers: Number(customers[0].count),
          totalProducts: Number(products[0].count),
          recentOrders: recent.map((r) => ({
            id: r.id as string,
            displayId: r.displayId as string,
            total: dec(r.total),
            status: mapRow(r, STATUS, 'st__'),
            _count: { items: r.itemCount as number },
            createdAt:
              r.createdAt instanceof Date
                ? r.createdAt
                : new Date(r.createdAt as string),
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  /** computeAnalytics 3 sites, one snapshot. */
  async analytics(tenantId: string, start: Date | null, end: Date | null) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const p = [tenantId, start, end];
        const orders = await tx.query(
          `SELECT COUNT(*)::text AS count FROM "Order" o ` +
            `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
            `AND o.kind::text = 'SALE' ${range('o', 'createdAt', 2)}`,
          p,
        );
        const revenue = await tx.query(
          `SELECT SUM(pay.amount)::text AS amount FROM "Payment" pay ` +
            `JOIN "Order" o ON o.id = pay."orderId" AND o.tenant_id = $1 ` +
            `WHERE pay.tenant_id = $1 AND pay.status::text = 'PAID' ` +
            `AND o."trashedAt" IS NULL AND o.kind::text = 'SALE' ` +
            range('pay', 'createdAt', 2),
          p,
        );
        const views = await tx.query(
          `SELECT COUNT(*)::text AS count FROM "PageView" pv ` +
            `WHERE pv.tenant_id = $1 ${range('pv', 'timestamp', 2)}`,
          p,
        );
        return {
          ordersLast30Days: Number(orders[0].count),
          revenueAgg: { _sum: { amount: dec(revenue[0].amount) } },
          pageViewCount: Number(views[0].count),
        };
      },
      READ_OPTIONS,
    );
  }

  /** getPendingOrders order site (statusIds resolved separately). */
  async pendingOrders(
    tenantId: string,
    statusIds: string[],
    start: Date | null,
    end: Date | null,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT o.id, o."displayId", o.total::text AS total, ` +
            `o."customerFirstName", o."customerLastName", o."guestName", ` +
            `o."customerPhone", o."guestPhone", ` +
            `(o."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `${cols('s', STATUS, 'st__')}, ` +
            `(SELECT COUNT(*)::int FROM "OrderItem" oi ` +
            `WHERE oi.tenant_id = $1 AND oi."orderId" = o.id) AS "itemCount" ` +
            `FROM "Order" o JOIN "OrderStatus" s ` +
            `ON s.id = o."statusId" AND s.tenant_id = $1 ` +
            `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
            `AND o."statusId" = ANY($2) ${range('o', 'createdAt', 3)} ` +
            `ORDER BY o."createdAt" DESC, o.id DESC LIMIT 20`,
          [tenantId, statusIds, start, end],
        );
        return rows.map((r) => ({
          id: r.id as string,
          displayId: r.displayId as string,
          total: dec(r.total),
          status: mapRow(r, STATUS, 'st__'),
          customerFirstName: r.customerFirstName as string | null,
          customerLastName: r.customerLastName as string | null,
          guestName: r.guestName as string | null,
          customerPhone: r.customerPhone as string | null,
          guestPhone: r.guestPhone as string | null,
          _count: { items: r.itemCount as number },
          createdAt:
            r.createdAt instanceof Date
              ? r.createdAt
              : new Date(r.createdAt as string),
        }));
      },
      READ_OPTIONS,
    );
  }

  /** Low-stock raw pair + tenant predicate (live: none). */
  async lowStock(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const count = await tx.query(
          `SELECT COUNT(*)::int AS count FROM "Product" pr ` +
            `WHERE pr.tenant_id = $1 AND pr."manageStock" = true ` +
            `AND pr.stock <= COALESCE(pr."lowStockQty", 0)`,
          [tenantId],
        );
        const rows = await tx.query(
          `SELECT pr.id, pr.name, pr.slug, pr.sku, pr.stock, ` +
            `pr."lowStockQty", pr.images::text AS images ` +
            `FROM "Product" pr WHERE pr.tenant_id = $1 ` +
            `AND pr."manageStock" = true ` +
            `AND pr.stock <= COALESCE(pr."lowStockQty", 0) ` +
            `ORDER BY pr.stock ASC, pr.id ASC LIMIT 20`,
          [tenantId],
        );
        return {
          countResult: count as { count: number }[],
          rows: rows as {
            id: string;
            name: string;
            slug: string;
            sku: string | null;
            stock: number;
            lowStockQty: number | null;
            images: string | null;
          }[],
        };
      },
      READ_OPTIONS,
    );
  }

  /** Top-products raw + tenant predicates on oi/o/p (live: none). */
  async topProducts(
    tenantId: string,
    start: Date | null,
    end: Date | null,
    limit: number,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT agg."productId" AS id, p.name, ` +
            `COALESCE(NULLIF(p.images::json->>0, ''), '') AS image, ` +
            `agg.quantity FROM (` +
            `SELECT oi."productId", SUM(oi.quantity)::int AS quantity ` +
            `FROM "OrderItem" oi INNER JOIN "Order" o ` +
            `ON o.id = oi."orderId" AND o.tenant_id = $1 ` +
            `AND o."trashedAt" IS NULL ` +
            `WHERE oi.tenant_id = $1 AND oi."productId" IS NOT NULL ` +
            range('o', 'createdAt', 2) +
            ` GROUP BY oi."productId" ` +
            `ORDER BY quantity DESC, oi."productId" ASC LIMIT $4::int` +
            `) agg INNER JOIN "Product" p ` +
            `ON p.id = agg."productId" AND p.tenant_id = $1 ` +
            `ORDER BY agg.quantity DESC, agg."productId" ASC`,
          [tenantId, start, end, limit],
        );
        return rows as {
          id: string;
          name: string;
          image: string;
          quantity: number;
        }[];
      },
      READ_OPTIONS,
    );
  }

  /** Status distribution groupBy + statuses, one snapshot. */
  async statusDistribution(
    tenantId: string,
    start: Date | null,
    end: Date | null,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const groups = await tx.query(
          `SELECT o."statusId", COUNT(*)::int AS "_count", ` +
            `SUM(o.total)::text AS "sumTotal" FROM "Order" o ` +
            `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
            `AND o.kind::text = 'SALE' ${range('o', 'createdAt', 2)} ` +
            `GROUP BY o."statusId" ORDER BY o."statusId" ASC`,
          [tenantId, start, end],
        );
        const statuses = await tx.query(
          `SELECT ${cols('s', STATUS)} FROM "OrderStatus" s ` +
            `WHERE s.tenant_id = $1`,
          [tenantId],
        );
        return {
          orders: groups.map((g) => ({
            statusId: g.statusId as string,
            _count: g._count as number,
            _sum: { total: dec(g.sumTotal) },
          })),
          statuses: statuses.map((r) => mapRow(r, STATUS)),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Revenue-by-method raw + tenant predicates (live: none). */
  async revenueByMethod(
    tenantId: string,
    start: Date | null,
    end: Date | null,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT COALESCE(pay."gatewayCode", 'unknown') AS method, ` +
            `SUM(pay.amount)::text AS revenue FROM "Payment" pay ` +
            `JOIN "Order" o ON o.id = pay."orderId" AND o.tenant_id = $1 ` +
            `WHERE pay.tenant_id = $1 AND pay.status::text = 'PAID' ` +
            `AND o.kind::text = 'SALE' AND o."trashedAt" IS NULL ` +
            range('pay', 'createdAt', 2) +
            ` GROUP BY pay."gatewayCode" ORDER BY method ASC`,
          [tenantId, start, end],
        );
        return rows as { method: string; revenue: string }[];
      },
      READ_OPTIONS,
    );
  }

  async newCustomers(tenantId: string, start: Date | null, end: Date | null) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT c.id, c.name, c.email, ` +
            `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
            `FROM "CustomerProfile" c WHERE c.tenant_id = $1 ` +
            range('c', 'createdAt', 2) +
            ` ORDER BY c."createdAt" DESC, c.id DESC LIMIT 10`,
          [tenantId, start, end],
        );
        return rows.map((r) => ({
          id: r.id as string,
          name: r.name as string,
          email: r.email as string | null,
          createdAt:
            r.createdAt instanceof Date
              ? r.createdAt
              : new Date(r.createdAt as string),
        }));
      },
      READ_OPTIONS,
    );
  }

  async pendingRefunds(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('r', REFUND)}, o."displayId" AS "ord__displayId" ` +
            `FROM "Refund" r JOIN "Order" o ` +
            `ON o.id = r."orderId" AND o.tenant_id = $1 ` +
            `WHERE r.tenant_id = $1 AND r.status = 'pending' ` +
            `ORDER BY r."createdAt" DESC, r.id DESC LIMIT 10`,
          [tenantId],
        );
        return rows.map((r) => ({
          ...mapRow(r, REFUND),
          order: { displayId: r['ord__displayId'] as string },
        }));
      },
      READ_OPTIONS,
    );
  }

  async pendingPayments(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('pay', PAYMENT)}, o."displayId" AS "ord__displayId" ` +
            `FROM "Payment" pay JOIN "Order" o ` +
            `ON o.id = pay."orderId" AND o.tenant_id = $1 ` +
            `WHERE pay.tenant_id = $1 AND pay.status::text = 'PENDING' ` +
            `ORDER BY pay."createdAt" DESC, pay.id DESC LIMIT 10`,
          [tenantId],
        );
        return rows.map((r) => ({
          ...mapRow(r, PAYMENT),
          order: { displayId: r['ord__displayId'] as string },
        }));
      },
      READ_OPTIONS,
    );
  }

  /** Shared KPI snapshot pieces (operational + pipeline). */
  private async kpiPieces(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> },
    tenantId: string,
    periodStart: Date,
    periodEnd: Date,
  ) {
    const p = [tenantId, periodStart, periodEnd];
    const newOrders = await tx.query(
      `SELECT COUNT(*)::text AS count FROM "Order" o ` +
        `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
        `AND o.kind::text = 'SALE' ${range('o', 'createdAt', 2)}`,
      p,
    );
    const pendingPayments = await tx.query(
      `SELECT COUNT(*)::text AS count FROM "Payment" pay ` +
        `WHERE pay.tenant_id = $1 AND pay.status::text = 'PENDING'`,
      [tenantId],
    );
    const pendingRefunds = await tx.query(
      `SELECT COUNT(*)::text AS count FROM "Refund" r ` +
        `WHERE r.tenant_id = $1 AND r.status = 'pending'`,
      [tenantId],
    );
    const revenue = await tx.query(
      `SELECT SUM(pay.amount)::text AS amount FROM "Payment" pay ` +
        `JOIN "Order" o ON o.id = pay."orderId" AND o.tenant_id = $1 ` +
        `WHERE pay.tenant_id = $1 AND pay.status::text = 'PAID' ` +
        `AND o."trashedAt" IS NULL AND o.kind::text = 'SALE' ` +
        range('pay', 'createdAt', 2),
      p,
    );
    return {
      newOrders: Number(newOrders[0].count),
      pendingPayments: Number(pendingPayments[0].count),
      pendingRefunds: Number(pendingRefunds[0].count),
      revenueAgg: { _sum: { amount: dec(revenue[0].amount) } },
    };
  }

  /** Operational KPIs 6 sites: KPI pieces + lifecycle raw + statuses. */
  async operationalKpis(tenantId: string, periodStart: Date, periodEnd: Date) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const pieces = await this.kpiPieces(
          tx,
          tenantId,
          periodStart,
          periodEnd,
        );
        // Lifecycle raw verbatim from live query + tenant_id = $1 on
        // Order (timeline branch) and Dispatch+Order (both dispatch
        // branches); params shift to $2/$3.
        const lifecycle = await tx.query(
          `WITH period AS (` +
            `SELECT ($2::timestamp AT TIME ZONE 'UTC') AS range_start, ` +
            `($3::timestamp AT TIME ZONE 'UTC') AS range_end), ` +
            `events AS (` +
            `SELECT o.id AS order_id, ` +
            `CASE WHEN e->>'status' = 'DELIVERED' THEN 'Delivered' ` +
            `WHEN e->>'status' = 'PICKED_UP' THEN 'Shipping' ` +
            `ELSE e->>'status' END AS status ` +
            `FROM "Order" o ` +
            `CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.timeline::jsonb, '[]'::jsonb)) e ` +
            `CROSS JOIN period p ` +
            `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
            `AND o.kind::text = 'SALE' AND e ? 'timestamp' ` +
            `AND e->>'timestamp' ~ '^\\d{4}-\\d{2}-\\d{2}' ` +
            `AND (e->>'timestamp')::timestamptz BETWEEN p.range_start AND p.range_end ` +
            `UNION ALL ` +
            `SELECT d."orderId", 'Shipping' FROM "Dispatch" d ` +
            `JOIN "Order" o ON o.id = d."orderId" AND o.tenant_id = $1 ` +
            `AND o."trashedAt" IS NULL CROSS JOIN period p ` +
            `WHERE d.tenant_id = $1 AND o.kind::text = 'SALE' ` +
            `AND (d."pickedUpAt" AT TIME ZONE 'UTC') BETWEEN p.range_start AND p.range_end ` +
            `UNION ALL ` +
            `SELECT d."orderId", 'Delivered' FROM "Dispatch" d ` +
            `JOIN "Order" o ON o.id = d."orderId" AND o.tenant_id = $1 ` +
            `AND o."trashedAt" IS NULL CROSS JOIN period p ` +
            `WHERE d.tenant_id = $1 AND o.kind::text = 'SALE' ` +
            `AND (d."deliveredAt" AT TIME ZONE 'UTC') BETWEEN p.range_start AND p.range_end) ` +
            `SELECT status, COUNT(DISTINCT order_id)::int AS orders ` +
            `FROM events WHERE status IS NOT NULL GROUP BY status`,
          [tenantId, periodStart, periodEnd],
        );
        const statuses = await tx.query(
          `SELECT s.name, s.color, s."sortOrder" FROM "OrderStatus" s ` +
            `WHERE s.tenant_id = $1 ORDER BY s."sortOrder" ASC, s.id ASC`,
          [tenantId],
        );
        return {
          ...pieces,
          statusEventRows: lifecycle as {
            status: string | null;
            orders: number;
          }[],
          statuses: statuses as {
            name: string;
            color: string;
            sortOrder: number;
          }[],
        };
      },
      READ_OPTIONS,
    );
  }

  /** Pipeline KPIs 6 sites: KPI pieces + cohort statuses/groups. */
  async pipelineKpis(tenantId: string, periodStart: Date, periodEnd: Date) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const pieces = await this.kpiPieces(
          tx,
          tenantId,
          periodStart,
          periodEnd,
        );
        const statuses = await tx.query(
          `SELECT s.id, s.name, s.color, s."sortOrder" ` +
            `FROM "OrderStatus" s WHERE s.tenant_id = $1 ` +
            `ORDER BY s."sortOrder" ASC, s.id ASC`,
          [tenantId],
        );
        const groups = await tx.query(
          `SELECT o."statusId", COUNT(*)::int AS "_count" FROM "Order" o ` +
            `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
            `AND o.kind::text = 'SALE' ${range('o', 'createdAt', 2)} ` +
            `GROUP BY o."statusId"`,
          [tenantId, periodStart, periodEnd],
        );
        return {
          ...pieces,
          cohortStatuses: statuses as {
            id: string;
            name: string;
            color: string;
            sortOrder: number;
          }[],
          cohortGroups: groups as { statusId: string; _count: number }[],
        };
      },
      READ_OPTIONS,
    );
  }

  async activityLog(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT o.id, o."displayId", ` +
            `(o."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
            `s.name AS "statusName", c.name AS "customerName" ` +
            `FROM "Order" o JOIN "OrderStatus" s ` +
            `ON s.id = o."statusId" AND s.tenant_id = $1 ` +
            `LEFT JOIN "CustomerProfile" c ` +
            `ON c.id = o."customerId" AND c.tenant_id = $1 ` +
            `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
            `ORDER BY o."updatedAt" DESC, o.id DESC LIMIT 20`,
          [tenantId],
        );
        return rows.map((r) => ({
          id: r.id as string,
          displayId: r.displayId as string,
          status: { name: r.statusName as string },
          updatedAt:
            r.updatedAt instanceof Date
              ? r.updatedAt
              : new Date(r.updatedAt as string),
          customer:
            r.customerName == null ? null : { name: r.customerName as string },
        }));
      },
      READ_OPTIONS,
    );
  }
}
