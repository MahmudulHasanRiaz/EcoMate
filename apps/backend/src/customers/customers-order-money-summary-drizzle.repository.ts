import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet49-B money residue —
 * 'customers.order-money-summary' (flag OFF,
 * fail-to-Prisma): the last Prisma-pinned money legs in
 * CustomersService, excluded in
 * customers-drizzle.repository.ts's header ("Money/
 * credit-adjacent reads: findOne's order aggregate +
 * stats and getOrderSummary ... stay Prisma until their
 * own money closure with Decimal golden proof"). This is
 * that closure. Four delegate sites: findOne's
 * order.aggregate (_count + _sum.total) + recent-15
 * order.findMany, getOrderSummary's same aggregate +
 * recent-5 findMany. Everything around them (profile
 * header, org-member check, linked phones, IPs,
 * addresses, delivered/cancelled counts) keeps its
 * existing 'customers.reads' dual-path exactly; only
 * these legs move, in ONE read-only withTenant tx each
 * (aggregate + recent from one snapshot — Prisma ran
 * them as two pooled queries; one snapshot can only be
 * more consistent, pinned hardening).
 *
 * MONEY (DEC-13): total / SUM(total) pinned ::text in
 * SQL and mapped through `new Prisma.Decimal(value)` —
 * the identical class Prisma returns, built from the
 * exact decimal string, never a float. No arithmetic
 * here; the service's Number(_sum.total || 0) shaping
 * is unchanged on both paths. Empty set: COUNT 0 and
 * SUM NULL -> _sum.total null, exactly Prisma's
 * aggregate shape. Count pinned ::int.
 *
 * Shape pinned to the Prisma selects verbatim, key
 * order included: findOne recent rows carry
 * secondaryPhone + _count.items, getOrderSummary rows
 * carry neither (the two selects differ today and
 * still differ). status {name,color} via LEFT JOIN
 * with tenant predicate in the join: a corrupt
 * cross-tenant statusId yields status null instead of
 * leaking (discounts findApplications precedent).
 * Ordering createdAt DESC + id DESC tiebreaker (ties
 * were unspecified). kind compared as kind::text =
 * 'SALE' (dashboard precedent); trashedAt IS NULL and
 * customerId predicates verbatim. No other Order
 * column is selected — viewToken/idempotencyKey and
 * every other scalar stay out. PII: secondaryPhone
 * only where the Prisma select already returned it to
 * the same admin-gated endpoint; nothing widened.
 *
 * Never shadowed/dual-executed (money rule): no shadow
 * companion is registered for this closure.
 * Context-less / flags-unwired stays Prisma (selector
 * null); enabled-but-unwired throws. Errors surface;
 * no silent Prisma fallback.
 *
 * SQL-first: parameterized pure SQL, explicit
 * tenant_id = $1 on every table/join/subquery
 * (defence in depth over withTenant RLS; Prisma relies
 * on RLS alone), read-only tx. TIMESTAMP(3) read via
 * AT TIME ZONE 'UTC' (Prisma wall-time-as-UTC).
 * Registry entry + DRIZZLE_CLOSURE_CUSTOMERS_ORDER_
 * MONEY_SUMMARY (+_TENANTS) companions OFF on all
 * surfaces. Default OFF.
 */

export const CUSTOMERS_ORDER_MONEY_SUMMARY_CLOSURE =
  'customers.order-money-summary';

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

type Row = Record<string, unknown>;

export interface CustomerOrderAggregation {
  _count: number;
  _sum: { total: Prisma.Decimal | null };
}

export interface CustomerRecentOrder {
  id: string;
  displayId: string;
  total: Prisma.Decimal;
  statusId: string;
  createdAt: Date;
  secondaryPhone?: string | null;
  status: { name: string; color: string } | null;
  _count?: { items: number };
}

export interface CustomerOrderMoneySummary {
  aggregation: CustomerOrderAggregation;
  recentOrders: CustomerRecentOrder[];
}

function dec(value: unknown): Prisma.Decimal {
  if (value instanceof Prisma.Decimal) return value;
  if (typeof value !== 'string') {
    throw new Error(
      `customers.order-money-summary: expected decimal text, got ${typeof value}`,
    );
  }
  return new Prisma.Decimal(value);
}

export function selectCustomersOrderMoneySummary(
  repository: CustomersOrderMoneySummaryDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: CustomersOrderMoneySummaryDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  // Context-less legs stay Prisma (no tenant to scope withTenant to).
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(CUSTOMERS_ORDER_MONEY_SUMMARY_CLOSURE, tenantId)
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "customers.order-money-summary" is ' +
        'enabled but DatabaseService is not wired into ' +
        'CustomersModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class CustomersOrderMoneySummaryDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Aggregate + recent orders in one read-only tx.
   * `detail` = findOne's select (take 15, secondaryPhone
   * + _count.items); otherwise getOrderSummary's (take 5).
   */
  async orderMoneySummary(
    tenantId: string,
    customerId: string,
    detail: boolean,
  ): Promise<CustomerOrderMoneySummary> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const agg = (await tx.query(
          `SELECT COUNT(*)::int AS count, SUM(o.total)::text AS total ` +
            `FROM "Order" o ` +
            `WHERE o.tenant_id = $1 AND o."customerId" = $2 ` +
            `AND o."trashedAt" IS NULL AND o.kind::text = 'SALE'`,
          [tenantId, customerId],
        )) as Row[];
        const rows = (await tx.query(
          `SELECT o.id, o."displayId", o.total::text AS total, ` +
            `o."statusId", (o."createdAt" AT TIME ZONE 'UTC') AS "createdAt"` +
            (detail ? `, o."secondaryPhone"` : ``) +
            `, s.name AS "statusName", s.color AS "statusColor"` +
            (detail
              ? `, (SELECT COUNT(*)::int FROM "OrderItem" oi ` +
                `WHERE oi.tenant_id = $1 AND oi."orderId" = o.id) ` +
                `AS "itemCount"`
              : ``) +
            ` FROM "Order" o LEFT JOIN "OrderStatus" s ` +
            `ON s.id = o."statusId" AND s.tenant_id = $1 ` +
            `WHERE o.tenant_id = $1 AND o."customerId" = $2 ` +
            `AND o."trashedAt" IS NULL AND o.kind::text = 'SALE' ` +
            `ORDER BY o."createdAt" DESC, o.id DESC LIMIT $3::int`,
          [tenantId, customerId, detail ? 15 : 5],
        )) as Row[];
        return {
          aggregation: {
            _count: agg[0].count as number,
            _sum: {
              total: agg[0].total == null ? null : dec(agg[0].total),
            },
          },
          recentOrders: rows.map((r) => ({
            id: r.id as string,
            displayId: r.displayId as string,
            total: dec(r.total),
            statusId: r.statusId as string,
            createdAt:
              r.createdAt instanceof Date
                ? r.createdAt
                : new Date(r.createdAt as string),
            ...(detail
              ? { secondaryPhone: r.secondaryPhone as string | null }
              : {}),
            status:
              r.statusName == null
                ? null
                : {
                    name: r.statusName as string,
                    color: r.statusColor as string,
                  },
            ...(detail
              ? { _count: { items: r.itemCount as number } }
              : {}),
          })),
        };
      },
      READ_OPTIONS,
    );
  }
}
