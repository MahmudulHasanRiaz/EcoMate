import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for coupons (packet4, dual-path flag-off,
 * tags/suppliers pattern). Covers ONLY the pure admin reads:
 * findAll, findOne, getUsage.
 *
 * MONEY-PATH EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - validate(): public storefront pre-checkout check. It returns
 *   value/minOrderValue/percentageCap that feed the checkout discount
 *   the customer is shown/charged, and counts per-customer usage
 *   against the cap. That is the validation money path; it flips only
 *   with the checkout closure, under its own golden proof.
 * - apply(): redemption. A write transaction (SELECT ... FOR UPDATE,
 *   usedCount increment, CouponUsage insert) — never split across
 *   pools, never a read closure.
 * - create/update/remove: writes. update/remove only inherit the
 *   flipped findOne existence/effective-value read (suppliers
 *   precedent); they were never atomic with it on the Prisma path
 *   either, and the Decimal read is exact (below), so the
 *   assertValidValue check sees the identical value.
 * - Checkout itself (orders.service) fetches the coupon row inside
 *   its own order transaction and does not call this service's reads;
 *   untouched by this batch.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps
 * here: the tenant_id -> tenantId alias, TIMESTAMP(3) without time
 * zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading
 * on any host TZ), the Decimal columns, and _count.usages.
 * There is no database/schema/coupon.ts yet, so the row types below
 * are declared here in Prisma model order; they must be checked
 * against that schema file when the integration packet adds it
 * (golden proof, DEC-22).
 *
 * DECIMAL / MONEY — prep-only, NOT finalised, golden proof owed
 * (suppliers/employees precedent): Coupon.value/minOrderValue are
 * DECIMAL(10,2), percentageCap DECIMAL(5,2), CouponUsage.discount
 * and Order.total DECIMAL(10,2). node-pg returns numeric as a
 * scale-preserving string ("10.50"); returning that string would
 * change the API (Prisma serialises its Decimal as "10.5"), and
 * Number() would route money through a float. So each numeric is
 * pinned with ::text in SQL and mapped through
 * `new Prisma.Decimal(value)` — the identical class Prisma itself
 * returns, with identical JSON (scale normalised), toString and
 * arithmetic surface, built from the exact decimal string, never a
 * float. Nullable Decimals map SQL NULL -> null, never Decimal(0).
 * Unit tests prove that mapping/JSON equivalence locally; they do
 * NOT prove wire equivalence against a real DB. That
 * golden/equivalence proof (DEC-22) must pass on staging before
 * 'coupons.reads' is enabled anywhere. Flag-off is the containment
 * until then; flipping it off is the rollback.
 *
 * _count.usages is a correlated count subquery over "CouponUsage"
 * in the same statement as the parent row (tags/brands precedent),
 * never a LEFT JOIN + GROUP BY (fan-out risk). The subquery carries
 * its own tenant_id = $1 predicate: Prisma's _count runs under RLS
 * on "CouponUsage", so a (corrupt) cross-tenant usage pointing at
 * this coupon is already invisible there — the explicit predicate
 * only narrows to the same rows, defence-in-depth.
 *
 * getUsage's order include is a LEFT JOIN on "Order" with the
 * tenant predicate inside the join condition: Prisma loads the
 * relation under RLS, so a cross-tenant (corrupt) order is
 * invisible there; here it yields order: null instead of leaking
 * the other tenant's displayId/total. A same-tenant order (the FK
 * target, the only reachable case in practice) maps to the exact
 * { id, displayId, total } select shape.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "Coupon", "CouponUsage" and "Order") AND every query/subquery/
 * join carries an explicit tenant_id = $1 predicate. The tenantId
 * argument must come from requireTenantId() (validated request
 * context), never from request input. Note the Prisma path has NO
 * tenant filter in the query itself — it relies on RLS alone; the
 * explicit predicates here only narrow to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'coupons.reads' closure flag off is the rollback. Selection lives
 * in CouponsService via ClosureFlagsService; this repository is
 * flag-agnostic.
 */

/** Coupon scalars in Prisma model order. */
export interface CouponRow {
  tenantId: string;
  id: string;
  code: string;
  type: string;
  value: Prisma.Decimal;
  minOrderValue: Prisma.Decimal | null;
  maxUses: number | null;
  usedCount: number;
  maxUsesPerCustomer: number | null;
  percentageCap: Prisma.Decimal | null;
  startsAt: Date | null;
  expiresAt: Date | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** findAll/findOne row: Prisma include { _count: { select: { usages } } }. */
export type CouponWithCountRow = CouponRow & {
  _count: { usages: number };
};

/** getUsage row: CouponUsage scalars + order { id, displayId, total }. */
export interface CouponUsageRow {
  tenantId: string;
  id: string;
  couponId: string;
  orderId: string;
  userId: string | null;
  discount: Prisma.Decimal;
  usedAt: Date;
  order: { id: string; displayId: string; total: Prisma.Decimal } | null;
}

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 * Decimals pinned ::text so the wire type is the exact decimal
 * string regardless of driver numeric parsing (NULL stays NULL).
 */
const COUPON_COLUMNS = [
  'c.tenant_id AS "tenantId"',
  'c.id',
  'c.code',
  'c.type',
  'c.value::text AS value',
  'c."minOrderValue"::text AS "minOrderValue"',
  'c."maxUses"',
  'c."usedCount"',
  'c."maxUsesPerCustomer"',
  'c."percentageCap"::text AS "percentageCap"',
  `(c."startsAt" AT TIME ZONE 'UTC') AS "startsAt"`,
  `(c."expiresAt" AT TIME ZONE 'UTC') AS "expiresAt"`,
  'c."isActive"',
  `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

/**
 * _count.usages as a correlated subquery over "CouponUsage".
 * count(*) is bigint; ::text pins the wire type and Number() restores
 * the JS number Prisma's _count returns (exact to 2^53, far beyond
 * any usage count). $1 is the tenant id in every query below.
 */
const USAGES_COUNT =
  `(SELECT count(*)::text FROM "CouponUsage" cu ` +
  `WHERE cu.tenant_id = $1 AND cu."couponId" = c.id) ` +
  `AS "usagesCount"`;

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

function toNullableDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/**
 * Exact decimal string -> Prisma.Decimal (see money note in the
 * header). A value that is already a Prisma.Decimal passes through;
 * anything else (number included) is a contract breach and throws
 * rather than silently routing money through a float.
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

/** Nullable Decimal column: SQL NULL -> null, never Decimal(0). */
export function toNullablePrismaDecimal(value: unknown): Prisma.Decimal | null {
  return value === null || value === undefined ? null : toPrismaDecimal(value);
}

/** Map one raw tx.query row to the exact Prisma Coupon row shape. */
export function mapCouponRow(row: Record<string, unknown>): CouponRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    code: row.code as string,
    type: row.type as string,
    value: toPrismaDecimal(row.value),
    minOrderValue: toNullablePrismaDecimal(row.minOrderValue),
    maxUses: row.maxUses as number | null,
    usedCount: row.usedCount as number,
    maxUsesPerCustomer: row.maxUsesPerCustomer as number | null,
    percentageCap: toNullablePrismaDecimal(row.percentageCap),
    startsAt: toNullableDate(row.startsAt),
    expiresAt: toNullableDate(row.expiresAt),
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

function mapCouponWithCountRow(
  row: Record<string, unknown>,
): CouponWithCountRow {
  return {
    ...mapCouponRow(row),
    _count: { usages: Number(row.usagesCount ?? 0) },
  };
}

/** Map one raw joined row to the exact Prisma CouponUsage shape. */
export function mapCouponUsageRow(
  row: Record<string, unknown>,
): CouponUsageRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    couponId: row.couponId as string,
    orderId: row.orderId as string,
    userId: row.userId as string | null,
    discount: toPrismaDecimal(row.discount),
    usedAt: toDate(row.usedAt),
    order:
      row.orderRowId === null || row.orderRowId === undefined
        ? null
        : {
            id: row.orderRowId as string,
            displayId: row.orderDisplayId as string,
            total: toPrismaDecimal(row.orderTotal),
          },
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class CouponsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Full admin list in one read-only tenant transaction. Mirrors the
   * Prisma findAll exactly: no filter, no pagination/meta (the
   * service returns the bare array), _count.usages, createdAt desc.
   * One deliberate deviation: `id DESC` tiebreaker (skill: every
   * list ordering gets a unique tiebreaker; suppliers list shape) —
   * it only orders rows whose createdAt ties, where Prisma's order
   * is unspecified.
   */
  async findAll(tenantId: string): Promise<CouponWithCountRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${COUPON_COLUMNS}, ${USAGES_COUNT} ` +
            `FROM "Coupon" c WHERE c.tenant_id = $1 ` +
            `ORDER BY c."createdAt" DESC, c.id DESC`,
          [tenantId],
        );
        return rows.map(mapCouponWithCountRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single coupon by id within the tenant, with _count.usages — or
   * null (service throws the identical 404). Wrong-tenant id = null,
   * never an existence leak.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<CouponWithCountRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${COUPON_COLUMNS}, ${USAGES_COUNT} ` +
            `FROM "Coupon" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapCouponWithCountRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Paginated usage history for one coupon, with the order
   * { id, displayId, total } include, in one read-only tenant
   * transaction. Mirrors the Prisma getUsage exactly: same
   * { data, meta } shape (page/perPage already normalised by the
   * service, identically on both paths), usedAt desc, and NO
   * existence check on the coupon — an unknown coupon id is an
   * empty page with total 0 on both paths, never a 404. Data +
   * count run in one transaction (Prisma runs them as two pooled
   * queries; one snapshot can only be more consistent). One
   * deliberate deviation: `cu.id DESC` tiebreaker inside
   * previously-unspecified usedAt-tie order, keeping pagination
   * stable across pages.
   */
  async getUsage(
    tenantId: string,
    couponId: string,
    page: number,
    perPage: number,
  ): Promise<{
    data: CouponUsageRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT cu.tenant_id AS "tenantId", cu.id, cu."couponId", ` +
            `cu."orderId", cu."userId", cu.discount::text AS discount, ` +
            `(cu."usedAt" AT TIME ZONE 'UTC') AS "usedAt", ` +
            `o.id AS "orderRowId", o."displayId" AS "orderDisplayId", ` +
            `o.total::text AS "orderTotal" ` +
            `FROM "CouponUsage" cu ` +
            `LEFT JOIN "Order" o ` +
            `ON o.tenant_id = $1 AND o.id = cu."orderId" ` +
            `WHERE cu.tenant_id = $1 AND cu."couponId" = $2 ` +
            `ORDER BY cu."usedAt" DESC, cu.id DESC ` +
            `LIMIT $3 OFFSET $4`,
          [tenantId, couponId, perPage, (page - 1) * perPage],
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any usage count).
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "CouponUsage" ` +
            `WHERE tenant_id = $1 AND "couponId" = $2`,
          [tenantId, couponId],
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapCouponUsageRow),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }
}
