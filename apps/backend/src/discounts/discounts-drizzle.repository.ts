import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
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
 * - create/update/remove: CONVERTED packet18a ('discounts.writes',
 *   categories pattern) — admin CRUD only, each ONE read-write
 *   withTenant tx folding existence, scope-target existence
 *   (category/product/variant, tenant-predicated) and the
 *   applications-count delete guard into the write tx. Pure
 *   scope/value validation stays single-sourced in the service
 *   and runs via callback inside the tx at the Prisma-path point
 *   (create: before existence; update: after current-row read +
 *   merge, before existence). Decimal inputs bind exact decimal
 *   text ::numeric, String[] binds ::text[], dates bind ISO text
 *   through ($n::timestamptz AT TIME ZONE 'UTC'). Write returns
 *   are plain rows (no _count, Prisma create/update parity).
 *   23505 -> P2002 raw, 23503 -> P2003 raw, missing/other-tenant
 *   update/remove -> P2025 (service maps to NotFound).
 *   findActiveRules/evaluateForCart above remain PINNED.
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
    throw codedError('P2002', 'Unique constraint failed (Discount)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (Discount)', err);
  }
  throw err;
}

/** Decimal input -> exact decimal text; never float arithmetic. */
function decParam(value: number | string | Prisma.Decimal): string {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Discount decimal input must be finite');
  }
  return String(value);
}

export interface DiscountWriteInput {
  title?: string;
  scope?: string;
  categoryIds?: string[];
  productIds?: string[];
  variantIds?: string[];
  type?: string;
  value?: number;
  minOrderAmount?: number | null;
  minQuantity?: number | null;
  excludeSaleItems?: boolean;
  maxDiscountAmount?: number | null;
  combineWithCoupon?: boolean;
  maxUses?: number | null;
  maxUsesPerCustomer?: number | null;
  firstOrderOnly?: boolean;
  priority?: number;
  startsAt?: string | null;
  endsAt?: string | null;
  isActive?: boolean;
}

/** Merged scope/value shape the service's pure validator checks. */
export interface DiscountScopeCheck {
  scope: string;
  categoryIds?: string[];
  productIds?: string[];
  variantIds?: string[];
  type: string;
  value: number;
}

type TxQuery = (
  sql: string,
  params?: unknown[],
) => Promise<Record<string, unknown>[]>;

/**
 * Scope-target existence inside the write tx (tenant-predicated,
 * Prisma/RLS parity): every referenced category/product must
 * exist; every variant must exist AND belong to a listed product.
 * Messages identical to the Prisma path.
 */
async function assertScopeTargetsExist(
  query: TxQuery,
  tenantId: string,
  input: DiscountScopeCheck,
): Promise<void> {
  const categoryIds = input.categoryIds ?? [];
  const productIds = input.productIds ?? [];
  const variantIds = input.variantIds ?? [];
  const foundCategories = categoryIds.length
    ? await query(
        `SELECT c.id FROM "Category" c WHERE c.tenant_id = $1 ` +
          `AND c.id = ANY($2::text[])`,
        [tenantId, categoryIds],
      )
    : [];
  const foundProducts = productIds.length
    ? await query(
        `SELECT p.id FROM "Product" p WHERE p.tenant_id = $1 ` +
          `AND p.id = ANY($2::text[])`,
        [tenantId, productIds],
      )
    : [];
  const foundVariants = variantIds.length
    ? await query(
        `SELECT v.id, v."productId" FROM "ProductVariant" v ` +
          `WHERE v.tenant_id = $1 AND v.id = ANY($2::text[])`,
        [tenantId, variantIds],
      )
    : [];
  if (foundCategories.length !== new Set(categoryIds).size) {
    throw new BadRequestException('One or more categories do not exist');
  }
  if (foundProducts.length !== new Set(productIds).size) {
    throw new BadRequestException('One or more products do not exist');
  }
  if (variantIds.length > 0) {
    const productSet = new Set(productIds);
    if (
      foundVariants.length !== new Set(variantIds).size ||
      foundVariants.some((v) => !productSet.has(v.productId as string))
    ) {
      throw new BadRequestException(
        'One or more variants do not exist or belong to another product',
      );
    }
  }
}

/** Plain write row: mapDiscountRow minus _count (Prisma parity). */
function mapPlainDiscountRow(r: Row) {
  const { _count, ...plain } = mapDiscountRow(r);
  return plain;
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

  /* ── Writes (packet18a, 'discounts.writes'; evaluation pinned) ── */

  /**
   * create leg: service pure validation (callback) -> scope-target
   * existence -> INSERT with validateScopeTargets' normalised
   * defaults, one tx.
   */
  async create(
    tenantId: string,
    input: DiscountWriteInput & {
      title: string;
      scope: string;
      type: string;
      value: number;
    },
    assertPure: (check: DiscountScopeCheck) => void,
  ) {
    return this.database.withTenant(tenantId, async (tx) => {
      assertPure(input);
      await assertScopeTargetsExist(tx.query, tenantId, input);
      const params: unknown[] = [
        tenantId, randomUUID(), input.title, input.scope,
        input.categoryIds ?? [], input.productIds ?? [], input.type,
        decParam(input.value),
        input.minOrderAmount == null
          ? null
          : decParam(input.minOrderAmount),
        input.startsAt ? new Date(input.startsAt).toISOString() : null,
        input.endsAt ? new Date(input.endsAt).toISOString() : null,
        input.isActive ?? true, input.minQuantity ?? null,
        input.excludeSaleItems ?? false,
        input.maxDiscountAmount == null
          ? null
          : decParam(input.maxDiscountAmount),
        input.combineWithCoupon ?? true, input.maxUses ?? null,
        input.maxUsesPerCustomer ?? null, input.firstOrderOnly ?? false,
        input.priority ?? 0, input.variantIds ?? [],
      ];
      try {
        const rows = await tx.query(
          `INSERT INTO "Discount" AS d ` +
            `(tenant_id, id, title, scope, "categoryIds", "productIds", ` +
            `type, value, "minOrderAmount", "startsAt", "endsAt", ` +
            `"isActive", "minQuantity", "excludeSaleItems", ` +
            `"maxDiscountAmount", "combineWithCoupon", "maxUses", ` +
            `"maxUsesPerCustomer", "firstOrderOnly", priority, ` +
            `"variantIds", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5::text[], $6::text[], $7, ` +
            `$8::numeric, $9::numeric, ` +
            `($10::timestamptz AT TIME ZONE 'UTC'), ` +
            `($11::timestamptz AT TIME ZONE 'UTC'), $12, $13, $14, ` +
            `$15::numeric, $16, $17, $18, $19, $20, $21::text[], ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${DISCOUNT_COLS}, 0::text AS "applicationsCount"`,
          params,
        );
        return mapPlainDiscountRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /**
   * update leg: existence (P2025) -> merge with current (leaving
   * PRODUCT scope clears variant narrowing, Prisma parity) ->
   * service pure validation on the merged shape -> scope-target
   * existence -> UPDATE of defined fields only (+ forced
   * variantIds=[] when clearing), one tx.
   */
  async update(
    tenantId: string,
    id: string,
    input: DiscountWriteInput,
    assertPure: (check: DiscountScopeCheck) => void,
  ) {
    return this.database.withTenant(tenantId, async (tx) => {
      const currentRows = await tx.query(
        `SELECT ${DISCOUNT_COLS}, ${APPLICATIONS_COUNT} FROM "Discount" d ` +
          `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (currentRows.length === 0) {
        throw codedError('P2025', 'Record to update not found (Discount)');
      }
      const current = mapDiscountRow(currentRows[0]);
      const merged: DiscountScopeCheck = {
        scope: input.scope ?? current.scope,
        categoryIds: input.categoryIds ?? current.categoryIds,
        productIds: input.productIds ?? current.productIds,
        variantIds:
          (input.scope ?? current.scope) !== 'PRODUCT'
            ? []
            : (input.variantIds ?? current.variantIds),
        type: input.type ?? current.type,
        value: input.value ?? Number(current.value),
      };
      assertPure(merged);
      await assertScopeTargetsExist(tx.query, tenantId, merged);
      const clearsVariants = merged.scope !== 'PRODUCT';
      const sets: string[] = [];
      const params: unknown[] = [tenantId, id];
      const bind = (value: unknown, cast = '') => {
        params.push(value);
        return `$${params.length}${cast}`;
      };
      if (input.title !== undefined) sets.push(`title = ${bind(input.title)}`);
      if (input.scope !== undefined) sets.push(`scope = ${bind(input.scope)}`);
      if (input.categoryIds !== undefined) {
        sets.push(`"categoryIds" = ${bind(input.categoryIds, '::text[]')}`);
      }
      if (input.productIds !== undefined) {
        sets.push(`"productIds" = ${bind(input.productIds, '::text[]')}`);
      }
      if (clearsVariants) {
        sets.push(`"variantIds" = ${bind([], '::text[]')}`);
      } else if (input.variantIds !== undefined) {
        sets.push(`"variantIds" = ${bind(input.variantIds, '::text[]')}`);
      }
      if (input.type !== undefined) sets.push(`type = ${bind(input.type)}`);
      if (input.value !== undefined) {
        sets.push(`value = ${bind(decParam(input.value), '::numeric')}`);
      }
      if (input.minOrderAmount !== undefined) {
        sets.push(
          `"minOrderAmount" = ${bind(
            input.minOrderAmount === null
              ? null
              : decParam(input.minOrderAmount),
            '::numeric',
          )}`,
        );
      }
      if (input.minQuantity !== undefined) {
        sets.push(`"minQuantity" = ${bind(input.minQuantity)}`);
      }
      if (input.excludeSaleItems !== undefined) {
        sets.push(`"excludeSaleItems" = ${bind(input.excludeSaleItems)}`);
      }
      if (input.maxDiscountAmount !== undefined) {
        sets.push(
          `"maxDiscountAmount" = ${bind(
            input.maxDiscountAmount === null
              ? null
              : decParam(input.maxDiscountAmount),
            '::numeric',
          )}`,
        );
      }
      if (input.combineWithCoupon !== undefined) {
        sets.push(`"combineWithCoupon" = ${bind(input.combineWithCoupon)}`);
      }
      if (input.maxUses !== undefined) {
        sets.push(`"maxUses" = ${bind(input.maxUses)}`);
      }
      if (input.maxUsesPerCustomer !== undefined) {
        sets.push(`"maxUsesPerCustomer" = ${bind(input.maxUsesPerCustomer)}`);
      }
      if (input.firstOrderOnly !== undefined) {
        sets.push(`"firstOrderOnly" = ${bind(input.firstOrderOnly)}`);
      }
      if (input.priority !== undefined) {
        sets.push(`priority = ${bind(input.priority)}`);
      }
      if (input.startsAt !== undefined) {
        const v = input.startsAt
          ? new Date(input.startsAt).toISOString()
          : null;
        sets.push(
          `"startsAt" = (${bind(v)}::timestamptz AT TIME ZONE 'UTC')`,
        );
      }
      if (input.endsAt !== undefined) {
        // endsAt: null is a real instruction (reopen), not an omission.
        const v = input.endsAt ? new Date(input.endsAt).toISOString() : null;
        sets.push(`"endsAt" = (${bind(v)}::timestamptz AT TIME ZONE 'UTC')`);
      }
      if (input.isActive !== undefined) {
        sets.push(`"isActive" = ${bind(input.isActive)}`);
      }
      sets.push(`"updatedAt" = ${NOW_UTC}`);
      try {
        const rows = await tx.query(
          `UPDATE "Discount" AS d SET ${sets.join(', ')} ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 ` +
            `RETURNING ${DISCOUNT_COLS}, 0::text AS "applicationsCount"`,
          params,
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Discount)');
        }
        return mapPlainDiscountRow(rows[0]);
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  /**
   * remove leg: existence (P2025) -> applications-count guard
   * (BadRequest, Prisma message) -> DELETE, one tx.
   */
  async remove(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT d.id, ${APPLICATIONS_COUNT} FROM "Discount" d ` +
          `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to delete not found (Discount)');
      }
      if (Number(current[0].applicationsCount ?? 0) > 0) {
        throw new BadRequestException(
          'Cannot delete a discount that has been applied to orders — deactivate it instead',
        );
      }
      try {
        const rows = await tx.query(
          `DELETE FROM "Discount" AS d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 RETURNING d.id`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Discount)');
        }
      } catch (err) {
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }
}
