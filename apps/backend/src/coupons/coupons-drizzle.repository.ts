import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for coupons (packet4, dual-path flag-off,
 * tags/suppliers pattern). Covers ONLY the pure admin reads:
 * findAll, findOne, getUsage.
 *
 * Packet30-E ('coupons.validate-apply' PROPOSED, flag OFF, not yet
 * registered): validate() whole read tx (coupon by tenant+code +
 * per-customer usage count, exact Decimal ::text) and apply()
 * whole redemption tx (SELECT ... FOR UPDATE tenant+code ->
 * guards -> usedCount increment -> CouponUsage insert, discount
 * bound as exact decimal text ::numeric, never float arithmetic;
 * parallel applies serialise on the coupon row so maxUses /
 * per-customer caps are exactly-once). Guard messages/order
 * mirror the Prisma service verbatim.
 * - create/update/remove: CONVERTED packet18a ('coupons.writes',
 *   categories pattern) — admin CRUD only, each ONE read-write
 *   withTenant tx folding code-duplicate / existence pre-checks
 *   into the write tx. The effective type+value validation stays
 *   single-sourced in the service and runs via callback inside
 *   the update tx, after the current-row read (Prisma order:
 *   404 -> assertValidValue -> code dup -> update). Decimal
 *   inputs bind as exact decimal text ::numeric (DTO number ->
 *   String(value), the same text Prisma.Decimal(number) uses;
 *   never a float arithmetic path), dates bind ISO text through
 *   ($n::timestamptz AT TIME ZONE 'UTC'). 23505 -> P2002 raw,
 *   23503 (usage FK on delete) -> P2003 raw, missing/other-tenant
 *   update/remove -> P2025 (service maps to NotFound).
 *   notifyBridgeConfigChanged stays in the service, after the
 *   write, outside the tx (external side effect, Prisma order).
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


const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (Coupon)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (Coupon)', err);
  }
  throw err;
}

/**
 * Decimal input -> exact decimal text. DTO numbers go through
 * String(value) (identical text to Prisma.Decimal(number)); a
 * Prisma.Decimal/string passes its exact text. Anything else is a
 * contract breach — never bind money through a float operation.
 */
function decParam(value: number | string | Prisma.Decimal): string {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Coupon decimal input must be finite');
  }
  return String(value);
}

export interface CouponWriteInput {
  code?: string;
  type?: string;
  value?: number;
  minOrderValue?: number | null;
  maxUses?: number | null;
  maxUsesPerCustomer?: number | null;
  percentageCap?: number | null;
  startsAt?: string | null;
  expiresAt?: string | null;
  isActive?: boolean;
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

  /* ── Writes (packet18a, 'coupons.writes') ── */

  /** create leg: code pre-check + INSERT, one tx. Plain row (no _count). */
  async create(
    tenantId: string,
    input: CouponWriteInput & { code: string; type: string; value: number },
  ): Promise<CouponRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const existing = await tx.query(
        `SELECT c.id FROM "Coupon" c ` +
          `WHERE c.tenant_id = $1 AND c.code = $2 LIMIT 1`,
        [tenantId, input.code],
      );
      if (existing.length > 0) {
        throw new ConflictException('Coupon code already exists');
      }
      const params: unknown[] = [
        tenantId, randomUUID(), input.code, input.type,
        decParam(input.value),
        input.minOrderValue == null ? null : decParam(input.minOrderValue),
        input.maxUses ?? null, 0, input.maxUsesPerCustomer ?? null,
        input.percentageCap == null ? null : decParam(input.percentageCap),
        input.startsAt ? new Date(input.startsAt).toISOString() : null,
        input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
        true,
      ];
      try {
        const rows = await tx.query(
          `INSERT INTO "Coupon" AS c ` +
            `(tenant_id, id, code, type, value, "minOrderValue", ` +
            `"maxUses", "usedCount", "maxUsesPerCustomer", ` +
            `"percentageCap", "startsAt", "expiresAt", "isActive", ` +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, $7, $8, ` +
            `$9, $10::numeric, ` +
            `($11::timestamptz AT TIME ZONE 'UTC'), ` +
            `($12::timestamptz AT TIME ZONE 'UTC'), $13, ` +
            `${NOW_UTC}, ${NOW_UTC}) RETURNING ${COUPON_COLUMNS}`,
          params,
        );
        return mapCouponRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /**
   * update leg: existence (P2025) -> service assertValidValue on
   * the EFFECTIVE type+value (callback, single-sourced) -> code
   * dup -> UPDATE ... RETURNING, one tx, Prisma order. Undefined
   * stripped, explicit null binds NULL (startsAt/expiresAt/
   * minOrderValue/maxUses/maxUsesPerCustomer/percentageCap are
   * clearable, exactly as Prisma data:dto allowed).
   */
  async update(
    tenantId: string,
    id: string,
    input: CouponWriteInput,
    assertValidValue: (type: string, value: number) => void,
  ): Promise<CouponRow> {
    return this.database.withTenant(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT c.id, c.type, c.value::text AS value FROM "Coupon" c ` +
          `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to update not found (Coupon)');
      }
      assertValidValue(
        input.type ?? (current[0].type as string),
        input.value ?? Number(current[0].value),
      );
      if (input.code) {
        const existing = await tx.query(
          `SELECT c.id FROM "Coupon" c ` +
            `WHERE c.tenant_id = $1 AND c.code = $2 LIMIT 1`,
          [tenantId, input.code],
        );
        if (existing.length > 0 && existing[0].id !== id) {
          throw new ConflictException('Coupon code already exists');
        }
      }
      const sets: string[] = [];
      const params: unknown[] = [tenantId, id];
      const bind = (value: unknown, cast = '') => {
        params.push(value);
        return `$${params.length}${cast}`;
      };
      if (input.code !== undefined) sets.push(`code = ${bind(input.code)}`);
      if (input.type !== undefined) sets.push(`type = ${bind(input.type)}`);
      if (input.value !== undefined) {
        sets.push(`value = ${bind(decParam(input.value), '::numeric')}`);
      }
      if (input.minOrderValue !== undefined) {
        sets.push(
          `"minOrderValue" = ${bind(
            input.minOrderValue === null ? null : decParam(input.minOrderValue),
            '::numeric',
          )}`,
        );
      }
      if (input.maxUses !== undefined) {
        sets.push(`"maxUses" = ${bind(input.maxUses)}`);
      }
      if (input.maxUsesPerCustomer !== undefined) {
        sets.push(`"maxUsesPerCustomer" = ${bind(input.maxUsesPerCustomer)}`);
      }
      if (input.percentageCap !== undefined) {
        sets.push(
          `"percentageCap" = ${bind(
            input.percentageCap === null ? null : decParam(input.percentageCap),
            '::numeric',
          )}`,
        );
      }
      if (input.startsAt !== undefined) {
        const v = input.startsAt
          ? new Date(input.startsAt).toISOString()
          : null;
        sets.push(
          `"startsAt" = (${bind(v)}::timestamptz AT TIME ZONE 'UTC')`,
        );
      }
      if (input.expiresAt !== undefined) {
        const v = input.expiresAt
          ? new Date(input.expiresAt).toISOString()
          : null;
        sets.push(
          `"expiresAt" = (${bind(v)}::timestamptz AT TIME ZONE 'UTC')`,
        );
      }
      if (input.isActive !== undefined) {
        sets.push(`"isActive" = ${bind(input.isActive)}`);
      }
      sets.push(`"updatedAt" = ${NOW_UTC}`);
      try {
        const rows = await tx.query(
          `UPDATE "Coupon" AS c SET ${sets.join(', ')} ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 ` +
            `RETURNING ${COUPON_COLUMNS}`,
          params,
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Coupon)');
        }
        return mapCouponRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /**
   * remove leg: existence (P2025) -> DELETE, one tx. A coupon with
   * usages hits the CouponUsage FK -> P2003 raw, exactly as the
   * Prisma delete surfaced it.
   */
  async remove(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT c.id FROM "Coupon" c ` +
          `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to delete not found (Coupon)');
      }
      try {
        const rows = await tx.query(
          `DELETE FROM "Coupon" AS c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 RETURNING c.id`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Coupon)');
        }
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /* ── Packet30-E validate/apply ('coupons.validate-apply' proposed) ── */

  /** validate leg: coupon + per-customer count, ONE read-only tx. */
  async validateCoupon(
    tenantId: string,
    code: string,
    customerKey: string | null,
  ): Promise<
    | { valid: false; message: string }
    | {
        valid: true;
        coupon: {
          code: string;
          type: string;
          value: Prisma.Decimal;
          minOrderValue: Prisma.Decimal | null;
          percentageCap: Prisma.Decimal | null;
        };
      }
  > {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${COUPON_COLUMNS} FROM "Coupon" c ` +
            `WHERE c.tenant_id = $1 AND c.code = $2 LIMIT 1`,
          [tenantId, code],
        );
        if (rows.length === 0)
          return { valid: false as const, message: 'Coupon not found' };
        const coupon = mapCouponRow(rows[0]);
        if (!coupon.isActive)
          return {
            valid: false as const,
            message: 'Coupon is no longer active',
          };
        if (coupon.maxUses && coupon.usedCount >= coupon.maxUses)
          return {
            valid: false as const,
            message: 'Coupon usage limit reached',
          };
        if (coupon.expiresAt && new Date() > coupon.expiresAt)
          return { valid: false as const, message: 'Coupon has expired' };
        if (coupon.startsAt && new Date() < coupon.startsAt)
          return {
            valid: false as const,
            message: 'Coupon is not yet active',
          };
        if (customerKey && coupon.maxUsesPerCustomer) {
          const counted = await tx.query(
            `SELECT count(*)::text AS total FROM "CouponUsage" ` +
              `WHERE tenant_id = $1 AND "couponId" = $2 AND "userId" = $3`,
            [tenantId, coupon.id, customerKey],
          );
          if (Number(counted[0]?.total ?? 0) >= coupon.maxUsesPerCustomer)
            return {
              valid: false as const,
              message: 'You have reached the usage limit for this coupon',
            };
        }
        return {
          valid: true as const,
          coupon: {
            code: coupon.code,
            type: coupon.type,
            value: coupon.value,
            minOrderValue: coupon.minOrderValue,
            percentageCap: coupon.percentageCap,
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * apply leg: redemption in ONE read-write tx. Row lock first
   * (tenant+code), guards in Prisma order, conditional-free
   * increment is safe under the lock, usage insert with exact
   * discount text. Returns the input discount number unchanged
   * (API parity); the persisted Decimal(10,2) is String(n)::numeric.
   */
  async applyCoupon(
    tenantId: string,
    code: string,
    orderId: string,
    customerKey: string | null,
    discountAmount?: number,
  ): Promise<{ success: true; discount: number }> {
    const actualDiscount = discountAmount ?? 0;
    const discountText = decParam(actualDiscount);
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${COUPON_COLUMNS} FROM "Coupon" c ` +
            `WHERE c.tenant_id = $1 AND c.code = $2 LIMIT 1 FOR UPDATE`,
          [tenantId, code],
        );
        if (rows.length === 0)
          throw new BadRequestException('Coupon not found');
        const coupon = mapCouponRow(rows[0]);
        if (!coupon.isActive)
          throw new BadRequestException('Coupon is no longer active');
        if (coupon.maxUses && coupon.usedCount >= coupon.maxUses)
          throw new BadRequestException('Coupon usage limit reached');
        if (coupon.expiresAt && new Date() > coupon.expiresAt)
          throw new BadRequestException('Coupon has expired');
        if (coupon.startsAt && new Date() < coupon.startsAt)
          throw new BadRequestException('Coupon is not yet active');
        if (customerKey && coupon.maxUsesPerCustomer) {
          const counted = await tx.query(
            `SELECT count(*)::text AS total FROM "CouponUsage" ` +
              `WHERE tenant_id = $1 AND "couponId" = $2 AND "userId" = $3`,
            [tenantId, coupon.id, customerKey],
          );
          if (Number(counted[0]?.total ?? 0) >= coupon.maxUsesPerCustomer)
            throw new BadRequestException(
              'Per-customer usage limit reached',
            );
        }
        try {
          await tx.query(
            `UPDATE "Coupon" SET "usedCount" = "usedCount" + 1, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
            [tenantId, coupon.id],
          );
          await tx.query(
            `INSERT INTO "CouponUsage" ` +
              `(tenant_id, id, "couponId", "orderId", "userId", discount, "usedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6::numeric, ${NOW_UTC})`,
            [
              tenantId,
              randomUUID(),
              coupon.id,
              orderId,
              customerKey,
              discountText,
            ],
          );
        } catch (err) {
          rethrowMapped(err);
        }
        return { success: true as const, discount: actualDiscount };
      },
      WRITE_OPTIONS,
    );
  }
}
