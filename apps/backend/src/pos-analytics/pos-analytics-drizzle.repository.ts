import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for pos-analytics (packet16-D, dual-path
 * flag-off, hr-schedule pattern). Pure reads only — the module's
 * only two Prisma sites:
 *   1. resolveContext: posSession.findFirst + showroom/cashier
 *      include. Only status + showroom {id,name,slug,type} are
 *      used downstream, so exactly those are selected (narrower
 *      than Prisma's full-row include, no widening; cashier row
 *      was loaded but never read on this path).
 *   2. streamReportRows chunk: order.findMany (cursor id ASC,
 *      take 500) + status/payments/refunds/items(+product/
 *      variant.product/combo)/posSession.cashier/customer
 *      includes. Reproduced parent-first: one orders query with
 *      status/customer/cashier LEFT JOINs, then payments,
 *      refunds and items as bounded `= ANY($ids)` queries in the
 *      same read-only tx (never a relational deep join). Selects
 *      are exactly the fields toReportRow/streamReportRows read,
 *      which is a subset of the Prisma include.
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): $1 is
 * the tenant id in every query/join (explicit tenant_id = $1
 * defence in depth on top of withTenant RLS; cross-tenant joined
 * rows are invisible to Prisma's include under RLS and the
 * explicit predicate narrows to the same rows). Money columns
 * are ::text exact (total/discount/payment amount/refund
 * amount/item price) — the service's existing num()/round2
 * number math is unchanged from the Prisma Decimal path.
 * TIMESTAMP(3) columns use AT TIME ZONE 'UTC' to reproduce
 * Prisma's wall-time-as-UTC reading on any host TZ; the range
 * end bound converts back the same way
 * ($n::timestamptz AT TIME ZONE 'UTC'), matching Prisma's
 * createdAt lte comparison.
 *
 * Ordering mirrors Prisma: orders id ASC (cursor `id > $cursor`
 * == Prisma cursor+skip 1); child collections had no Prisma
 * orderBy, so id ASC only orders Prisma-unspecified ties.
 *
 * Failure contract: errors surface; no silent Prisma fallback.
 * Selection lives in PosAnalyticsService via ClosureFlagsService
 * ('pos-analytics.reads'); this repository is flag-agnostic.
 * getSession returns null when the session does not exist
 * (service maps to the same BadRequestException as Prisma).
 */

export interface PosAnalyticsSessionRow {
  status: string;
  showroom: {
    id: string;
    name: string;
    slug: string;
    type: string;
  } | null;
}

export interface PosAnalyticsOrderRow {
  id: string;
  displayId: string;
  kind: string;
  source: string | null;
  paymentStatus: string;
  trashedAt: Date | null;
  total: string;
  discount: string;
  guestName: string | null;
  guestPhone: string | null;
  createdAt: Date;
  status: { name: string } | null;
  customer: { name: string; phone: string } | null;
  posSession: {
    cashierId: string;
    cashier: { firstName: string; lastName: string } | null;
  } | null;
  payments: Array<{
    status: string;
    amount: string;
    gatewayCode: string;
    verifiedAt: Date | null;
    createdAt: Date;
  }>;
  refunds: Array<{
    amount: string;
    status: string;
    processedAt: Date | null;
  }>;
  items: Array<{
    quantity: number;
    price: string;
    product: { name: string } | null;
    variant: { sku: string; product: { name: string } | null } | null;
    combo: { name: string } | null;
  }>;
}

type Row = Record<string, unknown>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const asDate = (v: unknown): Date =>
  v instanceof Date ? v : new Date(v as string);
const asDateOrNull = (v: unknown): Date | null =>
  v === null || v === undefined ? null : asDate(v);

export class PosAnalyticsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Session status + showroom, or null when session not found. */
  async getSession(
    tenantId: string,
    sessionId: string,
  ): Promise<PosAnalyticsSessionRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT s.status::text AS status, ` +
            `w.id AS "showroom__id", w.name AS "showroom__name", ` +
            `w.slug AS "showroom__slug", w.type::text AS "showroom__type" ` +
            `FROM "PosSession" s ` +
            `LEFT JOIN "Warehouse" w ON w.id = s."showroomId" ` +
            `AND w.tenant_id = $1 ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
          [tenantId, sessionId],
        );
        const row = rows[0];
        if (!row) return null;
        return {
          status: row.status as string,
          showroom:
            row.showroom__id === null || row.showroom__id === undefined
              ? null
              : {
                  id: row.showroom__id as string,
                  name: row.showroom__name as string,
                  slug: row.showroom__slug as string,
                  type: row.showroom__type as string,
                },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * One chunk of in-scope orders (id ASC, cursor-exclusive),
   * with payments/refunds/items attached. Same filters as the
   * Prisma where: trashedAt null, source POS, kind SALE
   * (saleOrderOnlyWhere), paymentStatus PAID, createdAt lte
   * range end, posSession showroom (+ cashier for mine scope).
   */
  async fetchOrderChunk(
    tenantId: string,
    opts: {
      showroomId: string;
      mineCashierId?: string;
      rangeEnd: Date;
      cursor?: string;
      take: number;
    },
  ): Promise<PosAnalyticsOrderRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, opts.showroomId];
        const bind = (v: unknown) => {
          params.push(v);
          return `$${params.length}`;
        };
        let where =
          `o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
          `AND o.source::text = 'POS' AND o.kind::text = 'SALE' ` +
          `AND o."paymentStatus"::text = 'PAID' ` +
          `AND o."createdAt" <= (${bind(opts.rangeEnd.toISOString())}::timestamptz AT TIME ZONE 'UTC') ` +
          `AND ps."showroomId" = $2`;
        if (opts.mineCashierId) {
          where += ` AND ps."cashierId" = ${bind(opts.mineCashierId)}`;
        }
        if (opts.cursor) {
          where += ` AND o.id > ${bind(opts.cursor)}`;
        }
        const orderRows = await tx.query(
          `SELECT o.id, o."displayId", o.kind::text AS kind, ` +
            `o.source::text AS source, ` +
            `o."paymentStatus"::text AS "paymentStatus", ` +
            `(o."trashedAt" AT TIME ZONE 'UTC') AS "trashedAt", ` +
            `o.total::text AS total, o.discount::text AS discount, ` +
            `o."guestName", o."guestPhone", ` +
            `(o."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `st.name AS "status__name", ` +
            `cu.name AS "customer__name", cu.phone AS "customer__phone", ` +
            `ps."cashierId" AS "posSession__cashierId", ` +
            `ca."firstName" AS "cashier__firstName", ` +
            `ca."lastName" AS "cashier__lastName" ` +
            `FROM "Order" o ` +
            `JOIN "PosSession" ps ON ps.id = o."posSessionId" ` +
            `AND ps.tenant_id = $1 ` +
            `LEFT JOIN "OrderStatus" st ON st.id = o."statusId" ` +
            `AND st.tenant_id = $1 ` +
            `LEFT JOIN "CustomerProfile" cu ON cu.id = o."customerId" ` +
            `AND cu.tenant_id = $1 ` +
            // UserProfile @@map("User") — no "UserProfile" table
            // exists (packet17c golden caught this pre-flip).
            `LEFT JOIN "User" ca ON ca.id = ps."cashierId" ` +
            `AND ca.tenant_id = $1 ` +
            `WHERE ${where} ORDER BY o.id ASC LIMIT ${bind(opts.take)}`,
          params,
        );
        if (!orderRows.length) return [];

        const ids = orderRows.map((r) => r.id as string);
        // Sequential on the single tx client: concurrent
        // client.query() is deprecated in pg 8 / removed in
        // pg 9 (packet17c golden warning); same tx snapshot.
        const paymentRows = await tx.query(
          `SELECT "orderId", status::text AS status, ` +
            `amount::text AS amount, "gatewayCode", ` +
            `("verifiedAt" AT TIME ZONE 'UTC') AS "verifiedAt", ` +
            `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
            `FROM "Payment" WHERE tenant_id = $1 ` +
            `AND "orderId" = ANY($2) ORDER BY id ASC`,
          [tenantId, ids],
        );
        const refundRows = await tx.query(
          `SELECT "orderId", amount::text AS amount, status, ` +
            `("processedAt" AT TIME ZONE 'UTC') AS "processedAt" ` +
            `FROM "Refund" WHERE tenant_id = $1 ` +
            `AND "orderId" = ANY($2) ORDER BY id ASC`,
          [tenantId, ids],
        );
        const itemRows = await tx.query(
          `SELECT i."orderId", i.quantity, i.price::text AS price, ` +
            `p.name AS "product__name", ` +
            `v.sku AS "variant__sku", vp.name AS "variantProduct__name", ` +
            `c.name AS "combo__name" ` +
            `FROM "OrderItem" i ` +
            `LEFT JOIN "Product" p ON p.id = i."productId" ` +
            `AND p.tenant_id = $1 ` +
            `LEFT JOIN "ProductVariant" v ON v.id = i."variantId" ` +
            `AND v.tenant_id = $1 ` +
            `LEFT JOIN "Product" vp ON vp.id = v."productId" ` +
            `AND vp.tenant_id = $1 ` +
            `LEFT JOIN "Combo" c ON c.id = i."comboId" ` +
            `AND c.tenant_id = $1 ` +
            `WHERE i.tenant_id = $1 AND i."orderId" = ANY($2) ` +
            `ORDER BY i.id ASC`,
          [tenantId, ids],
        );

        const byOrder = <T>(rows: Row[], map: (r: Row) => T) => {
          const grouped = new Map<string, T[]>();
          for (const r of rows) {
            const key = r.orderId as string;
            const list = grouped.get(key) ?? [];
            list.push(map(r));
            grouped.set(key, list);
          }
          return grouped;
        };
        const payments = byOrder(paymentRows, (r) => ({
          status: r.status as string,
          amount: r.amount as string,
          gatewayCode: r.gatewayCode as string,
          verifiedAt: asDateOrNull(r.verifiedAt),
          createdAt: asDate(r.createdAt),
        }));
        const refunds = byOrder(refundRows, (r) => ({
          amount: r.amount as string,
          status: r.status as string,
          processedAt: asDateOrNull(r.processedAt),
        }));
        const items = byOrder(itemRows, (r) => ({
          quantity: r.quantity as number,
          price: r.price as string,
          product:
            r.product__name == null
              ? null
              : { name: r.product__name as string },
          variant:
            r.variant__sku == null
              ? null
              : {
                  sku: r.variant__sku as string,
                  product:
                    r.variantProduct__name == null
                      ? null
                      : { name: r.variantProduct__name as string },
                },
          combo:
            r.combo__name == null ? null : { name: r.combo__name as string },
        }));

        return orderRows.map((r) => ({
          id: r.id as string,
          displayId: r.displayId as string,
          kind: r.kind as string,
          source: r.source as string | null,
          paymentStatus: r.paymentStatus as string,
          trashedAt: asDateOrNull(r.trashedAt),
          total: r.total as string,
          discount: r.discount as string,
          guestName: r.guestName as string | null,
          guestPhone: r.guestPhone as string | null,
          createdAt: asDate(r.createdAt),
          status:
            r.status__name == null ? null : { name: r.status__name as string },
          customer:
            r.customer__name == null
              ? null
              : {
                  name: r.customer__name as string,
                  phone: r.customer__phone as string,
                },
          posSession:
            r.posSession__cashierId == null
              ? null
              : {
                  cashierId: r.posSession__cashierId as string,
                  cashier:
                    r.cashier__firstName == null
                      ? null
                      : {
                          firstName: r.cashier__firstName as string,
                          lastName: r.cashier__lastName as string,
                        },
                },
          payments: payments.get(r.id as string) ?? [],
          refunds: refunds.get(r.id as string) ?? [],
          items: items.get(r.id as string) ?? [],
        }));
      },
      READ_OPTIONS,
    );
  }
}
