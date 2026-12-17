import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for discounts (packet15-I, dual-path flag-off,
 * coupons pattern). Covers ONLY the pure admin reads: findAll
 * (+ scopeNames category/product name loads), findOne,
 * findApplications (order displayId/total include).
 *
 * MONEY-PATH EXCLUSIONS — deliberately NOT converted:
 * - findActiveRules / findActiveSummaries / evaluateForCart: the
 *   storefront + order-creation discount evaluation. It runs on
 *   the caller's order transaction client with FOR UPDATE cap
 *   locks and feeds the charged total; it flips only with the
 *   checkout closure under its own golden proof (coupons
 *   validate() precedent).
 * - create/update/remove writes + validateScopeTargets existence
 *   reads (write closure). update/remove/findApplications only
 *   inherit the flipped findOne read (never atomic before either).
 *
 * Parameterized pure SQL on tx.query; $1 tenant id in every
 * query/subquery/join (defence in depth over withTenant RLS).
 * _count.applications is a correlated count subquery with its
 * own tenant predicate (coupons precedent), never JOIN+GROUP BY.
 * Scope-name loads use id = ANY($2::text[]) with tenant
 * predicate: empty id list short-circuits to [] (Prisma empty
 * `in` also returns []); cross-tenant names stay invisible and
 * the service falls back to the raw id, exactly as under RLS.
 * findApplications' order include is a LEFT JOIN with tenant
 * predicate in the join: corrupt cross-tenant order -> null
 * instead of leaking displayId/total (coupons getUsage shape).
 * NOTE: Prisma include order {displayId,total} has no id key;
 * the mapped shape preserves that exactly.
 *
 * MONEY: value/minOrderAmount/maxDiscountAmount, application
 * amount and order total DECIMAL(10,2) pinned ::text ->
 * Prisma.Decimal exact (never float). String[] columns pass
 * through as pg text[] arrays. TIMESTAMP(3) AT TIME ZONE 'UTC'.
 * Ordering createdAt DESC + id DESC tiebreaker (ties were
 * unspecified). Errors surface; no silent Prisma fallback.
 */

type Row = Record<string, unknown>;
const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;

export function toDecimal(v: unknown): Prisma.Decimal {
  if (v instanceof Prisma.Decimal) return v;
  if (typeof v !== 'string')
    throw new Error(`Expected DECIMAL wire string, got ${typeof v}; refusing float money path`);
  return new Prisma.Decimal(v);
}
const toNullableDecimal = (v: unknown) =>
  v === null || v === undefined ? null : toDecimal(v);
const toDate = (v: unknown): Date => (v instanceof Date ? v : new Date(v as string));
const toNullableDate = (v: unknown) =>
  v === null || v === undefined ? null : toDate(v);

const DISCOUNT_COLS = [
  'd.tenant_id AS "tenantId"', 'd.id', 'd.title', 'd.scope',
  'd."categoryIds"', 'd."productIds"', 'd.type',
  'd.value::text AS value', 'd."minOrderAmount"::text AS "minOrderAmount"',
  `(d."startsAt" AT TIME ZONE 'UTC') AS "startsAt"`,
  `(d."endsAt" AT TIME ZONE 'UTC') AS "endsAt"`,
  'd."isActive"', 'd."minQuantity"', 'd."excludeSaleItems"',
  'd."maxDiscountAmount"::text AS "maxDiscountAmount"',
  'd."combineWithCoupon"', 'd."maxUses"', 'd."maxUsesPerCustomer"',
  'd."firstOrderOnly"', 'd.priority', 'd."variantIds"',
  `(d."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(d."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const APPLICATIONS_COUNT =
  `(SELECT count(*)::text FROM "DiscountApplication" da ` +
  `WHERE da.tenant_id = $1 AND da."discountId" = d.id) AS "applicationsCount"`;

export function mapDiscountRow(r: Row) {
  return {
    tenantId: r.tenantId as string,
    id: r.id as string,
    title: r.title as string,
    scope: r.scope as string,
    categoryIds: (r.categoryIds as string[] | null) ?? [],
    productIds: (r.productIds as string[] | null) ?? [],
    type: r.type as string,
    value: toDecimal(r.value),
    minOrderAmount: toNullableDecimal(r.minOrderAmount),
    startsAt: toNullableDate(r.startsAt),
    endsAt: toNullableDate(r.endsAt),
    isActive: r.isActive as boolean,
    minQuantity: r.minQuantity as number | null,
    excludeSaleItems: r.excludeSaleItems as boolean,
    maxDiscountAmount: toNullableDecimal(r.maxDiscountAmount),
    combineWithCoupon: r.combineWithCoupon as boolean,
    maxUses: r.maxUses as number | null,
    maxUsesPerCustomer: r.maxUsesPerCustomer as number | null,
    firstOrderOnly: r.firstOrderOnly as boolean,
    priority: r.priority as number,
    variantIds: (r.variantIds as string[] | null) ?? [],
    createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt),
    _count: { applications: Number(r.applicationsCount ?? 0) },
  };
}

export class DiscountsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Discounts + scope-name maps; service builds scopeNames identically. */
  async findAll(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${DISCOUNT_COLS}, ${APPLICATIONS_COUNT} FROM "Discount" d ` +
            `WHERE d.tenant_id = $1 ORDER BY d."createdAt" DESC, d.id DESC`,
          [tenantId],
        );
        const discounts = rows.map(mapDiscountRow);
        const categoryIds = [...new Set(discounts.flatMap((d) => d.categoryIds))];
        const productIds = [...new Set(discounts.flatMap((d) => d.productIds))];
        const categories: Row[] = categoryIds.length
          ? await tx.query(
              `SELECT c.id, c.name FROM "Category" c ` +
                `WHERE c.tenant_id = $1 AND c.id = ANY($2::text[])`,
              [tenantId, categoryIds],
            )
          : [];
        const products: Row[] = productIds.length
          ? await tx.query(
              `SELECT p.id, p.name FROM "Product" p ` +
                `WHERE p.tenant_id = $1 AND p.id = ANY($2::text[])`,
              [tenantId, productIds],
            )
          : [];
        return {
          discounts,
          categoryNames: new Map(categories.map((c) => [c.id as string, c.name as string])),
          productNames: new Map(products.map((p) => [p.id as string, p.name as string])),
        };
      },
      READ_OPTIONS,
    );
  }

  async findOne(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${DISCOUNT_COLS}, ${APPLICATIONS_COUNT} FROM "Discount" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapDiscountRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  async findApplications(tenantId: string, discountId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT da.tenant_id AS "tenantId", da.id, da."discountId", da."orderId", ` +
            `da.amount::text AS amount, (da."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `o.id AS "orderRowId", o."displayId" AS "orderDisplayId", o.total::text AS "orderTotal" ` +
            `FROM "DiscountApplication" da ` +
            `LEFT JOIN "Order" o ON o.tenant_id = $1 AND o.id = da."orderId" ` +
            `WHERE da.tenant_id = $1 AND da."discountId" = $2 ` +
            `ORDER BY da."createdAt" DESC, da.id DESC`,
          [tenantId, discountId],
        );
        return rows.map((r: Row) => ({
          tenantId: r.tenantId as string,
          id: r.id as string,
          discountId: r.discountId as string,
          orderId: r.orderId as string,
          amount: toDecimal(r.amount),
          createdAt: toDate(r.createdAt),
          order:
            r.orderRowId === null || r.orderRowId === undefined
              ? null
              : {
                  displayId: r.orderDisplayId as string,
                  total: toDecimal(r.orderTotal),
                },
        }));
      },
      READ_OPTIONS,
    );
  }
}
