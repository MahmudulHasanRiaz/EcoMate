import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for Business Analytics (packet12-A, dual-path
 * flag-off, pos pattern). READ-ONLY cluster — all 68 Prisma sites
 * outside rollups/rollup-refresh: customers cohort (1), expenses
 * (6), filter marketing-source resolution (4), fulfillment cohort
 * + settlement load + orders-meta (3), inventory (11), marketing
 * (15), overview (3), pnl (7), products (3), reconciliation (11),
 * sales (2), rollup-read (2).
 *
 * Writes ('business-analytics.writes', packet20j): ONLY the
 * rollup whole-day replace (deleteMany + createMany, 2 sites) —
 * derived cache rows, idempotent re-derive, no source money
 * moved; money measures bind as exact Decimal strings.
 * Packet41-B 'business-analytics.rollup-coverage' (flag OFF):
 * earliestOrderDay order aggregate + coverageReport rollup
 * groupBy/aggregate (3 sites, read-only operator report;
 * earliest also feeds backfillTenant's default fromDay).
 * EXCLUSIONS — stay on Prisma: rollup candidate/settlement
 * reads feeding derivation (10 sites; read closure, own
 * packet) and every source-money write. No money/stock
 * writes anywhere here; no secret column selected (marketing
 * connection accessTokenEnc/refreshTokenEnc never touched — only
 * platform slug/name through the chain).
 *
 * Order cohort sites keep consuming the exact Prisma where objects
 * buildOrderWhere / recognisedCohortWhere / revenueWhere produce:
 * orderWhereSql() below is a whitelisted translator for precisely
 * that generated subset (scalar/enum eq+in+notIn, date ranges,
 * contains-insensitive, status/payments/items/refunds/returns
 * EXISTS, combo/product-category nesting, AND/OR). An unknown key
 * THROWS — fail closed, never silently widen a cohort. Nested
 * selects load parent-first (orders, then IN(...) children grouped
 * in JS), never a deep relational OFFSET shape.
 *
 * SQL-first: parameterized pure SQL on tx.query, tenant_id = $1
 * explicit on every table/join/EXISTS plus withTenant RLS GUC.
 * Naive TIMESTAMP(3) = UTC wall time: bounds convert bound-side
 * (col >= ($n::timestamptz AT TIME ZONE 'UTC')), selected
 * timestamps pin AT TIME ZONE 'UTC'. Decimal ::text ->
 * Prisma.Decimal exact, never float; counts ::text/::int ->
 * Number; enums ::text; JSONB passes through parsed. ILIKE
 * contains escapes % _ \ (Prisma contains semantics).
 * Deliberate stabilisations: id tiebreakers where Prisma order
 * was unspecified (list/undated/ledger sorts, dispatches
 * deliveredAt desc). Failure contract: errors surface; flag-off
 * is the rollback.
 */

type Kind = 'date' | 'date?' | 'dec' | 'dec?' | 'enum' | 'enum?';
type Col = [field: string, expr?: string, kind?: Kind];
type Row = Record<string, unknown>;
type Tx = {
  query: (sql: string, params?: unknown[]) => Promise<Row[]>;
};

function cols(alias: string, spec: Col[], prefix = ''): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date' || k === 'date?'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec' || k === 'dec?' || k === 'enum' || k === 'enum?'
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

const dec = (v: unknown) =>
  v == null ? null : new Prisma.Decimal(v as string);

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowPgAsPrisma(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError(
      'P2002',
      'Unique constraint failed (AnalyticsDailyRollup tenant/date/status/channel)',
      err,
    );
  if (code === '23503')
    throw codedError(
      'P2003',
      'Foreign key constraint failed (AnalyticsDailyRollup)',
      err,
    );
  throw err;
}

/**
 * Rollup write columns in schema order (DailyRollupRow /
 * toDbRow shape). Money columns bind ::numeric from the exact
 * Decimal string the service derived (2dp), never float.
 */
const ROLLUP_MONEY_COLUMNS = new Set([
  'grossSales', 'discounts', 'cogs', 'fulfillmentCost', 'paymentFees',
  'deliveryChargeRetained', 'partialGrossSales', 'partialNetSales',
  'partialReturnedAmount', 'costNotSetAmount',
  'excludedCodShippingCharge', 'returnsAmount', 'returnedCogs',
  'damagedCogs', 'refundsReversal', 'informationalRefunds',
  'cashCollected', 'bookedAmount', 'netSales', 'cogsNet',
]);
const ROLLUP_COLUMNS = [
  'date', 'status', 'channel', 'recognisedOrders', 'grossSales',
  'discounts', 'cogs', 'fulfillmentCost', 'paymentFees',
  'deliveryChargeRetained', 'partialOrders', 'partialGrossSales',
  'partialNetSales', 'partialReturnedAmount', 'costNotSetUnits',
  'costNotSetAmount', 'costNotSetLines', 'cogsActualUnits',
  'cogsEstimatedUnits', 'cogsUnavailableUnits', 'cogsUnavailableItems',
  'shipActualOrders', 'shipEstimatedOrders', 'shipUnavailableOrders',
  'paidPayments', 'paymentsWithFee', 'paymentsWithoutFee',
  'onlineRecognisedOrders', 'codRecognisedOrders', 'codSettledOrders',
  'codUnsettledOrders', 'deliveryChargeInferences',
  'excludedCodShippingCharge', 'returnsAmount', 'returnedCogs',
  'damagedCogs', 'returnEvents', 'receivedReturnEvents',
  'refundsReversal', 'informationalRefunds', 'cashCollected',
  'cashPayments', 'bookedAmount', 'bookedOrders', 'netSales', 'cogsNet',
] as const;

/** Parameter binder: $1 is always tenantId. */
class P {
  vals: unknown[];
  constructor(tenantId: string) {
    this.vals = [tenantId];
  }
  add(v: unknown): string {
    this.vals.push(v);
    return `$${this.vals.length}`;
  }
}

function escapeLike(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Scalar predicate for a whitelisted column expression. */
function scalarSql(expr: string, value: unknown, p: P, isEnum = false): string {
  const e = isEnum ? `${expr}::text` : expr;
  if (value === null) return `${expr} IS NULL`;
  if (value instanceof Date) {
    return `${expr} = (${p.add(value)}::timestamptz AT TIME ZONE 'UTC')`;
  }
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const [op, v] of Object.entries(o)) {
      if (v === undefined) continue;
      if (op === 'in') {
        const arr = v as unknown[];
        parts.push(arr.length === 0 ? 'false' : `${e} = ANY(${p.add(arr)})`);
      } else if (op === 'notIn') {
        const arr = v as unknown[];
        // Prisma notIn excludes NULL rows too (SQL NOT IN semantics
        // via <> ALL on non-null); = ANY negation must say so.
        parts.push(
          arr.length === 0
            ? 'true'
            : `(${expr} IS NOT NULL AND NOT (${e} = ANY(${p.add(arr)})))`,
        );
      } else if (op === 'not') {
        parts.push(
          v === null
            ? `${expr} IS NOT NULL`
            : `(${expr} IS NULL OR ${e} <> ${p.add(v)})`,
        );
      } else if (op === 'contains') {
        parts.push(`${expr} ILIKE ${p.add(`%${escapeLike(String(v))}%`)}`);
      } else if (op === 'mode') {
        if (v !== 'insensitive')
          throw new Error(`unsupported contains mode ${v}`);
      } else if (op === 'gte' || op === 'lte' || op === 'gt' || op === 'lt') {
        const sym = { gte: '>=', lte: '<=', gt: '>', lt: '<' }[op];
        parts.push(
          v instanceof Date
            ? `${expr} ${sym} (${p.add(v)}::timestamptz AT TIME ZONE 'UTC')`
            : `${e} ${sym} ${p.add(v)}`,
        );
      } else if (op === 'equals') {
        parts.push(scalarSql(expr, v, p, isEnum));
      } else {
        throw new Error(`unsupported where operator ${op}`);
      }
    }
    return parts.length ? `(${parts.join(' AND ')})` : 'true';
  }
  return `${e} = ${p.add(value)}`;
}

const ORDER_SCALARS: Record<string, { col: string; enum?: boolean }> = {
  id: { col: 'id' },
  displayId: { col: 'displayId' },
  kind: { col: 'kind', enum: true },
  trashedAt: { col: 'trashedAt' },
  revenueDate: { col: 'revenueDate' },
  createdAt: { col: 'createdAt' },
  updatedAt: { col: 'updatedAt' },
  source: { col: 'source', enum: true },
  salesChannel: { col: 'salesChannel', enum: true },
  channel: { col: 'channel', enum: true },
  channelEntity: { col: 'channelEntity' },
  sourceSlug: { col: 'sourceSlug' },
  acquisitionType: { col: 'acquisitionType', enum: true },
  salesChannelType: { col: 'salesChannelType', enum: true },
  storeId: { col: 'storeId' },
  showroomId: { col: 'showroomId' },
  marketingChannel: { col: 'marketingChannel', enum: true },
  paymentOptionType: { col: 'paymentOptionType', enum: true },
  paymentStatus: { col: 'paymentStatus', enum: true },
  statusId: { col: 'statusId' },
  customerId: { col: 'customerId' },
  trackingSessionId: { col: 'trackingSessionId' },
  customerCity: { col: 'customerCity' },
  customerState: { col: 'customerState' },
  customerZip: { col: 'customerZip' },
};

/** Product predicate inside items.some (category dimension). */
function productWhereSql(where: any, alias: string, p: P): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(where ?? {})) {
    if (v === undefined) continue;
    if (k === 'categoryId') {
      parts.push(scalarSql(`${alias}."categoryId"`, v, p));
    } else if (k === 'OR' || k === 'AND') {
      const subs = (v as any[]).map((w) => productWhereSql(w, alias, p));
      parts.push(`(${subs.join(k === 'OR' ? ' OR ' : ' AND ')})`);
    } else if (k === 'productCategories') {
      const some = (v as any).some;
      parts.push(
        `EXISTS (SELECT 1 FROM "ProductCategory" pc WHERE pc.tenant_id = $1 ` +
          `AND pc."productId" = ${alias}.id AND ${scalarSql('pc."categoryId"', some.categoryId, p)})`,
      );
    } else {
      throw new Error(`unsupported product where key ${k}`);
    }
  }
  return parts.length ? `(${parts.join(' AND ')})` : 'true';
}

/** OrderItem predicate inside items.some. */
function itemWhereSql(where: any, alias: string, p: P): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(where ?? {})) {
    if (v === undefined) continue;
    if (k === 'OR' || k === 'AND') {
      const subs = (v as any[]).map((w) => itemWhereSql(w, alias, p));
      parts.push(`(${subs.join(k === 'OR' ? ' OR ' : ' AND ')})`);
    } else if (['productId', 'variantId', 'sourceWarehouseId'].includes(k)) {
      parts.push(scalarSql(`${alias}."${k}"`, v, p));
    } else if (k === 'product') {
      parts.push(
        `EXISTS (SELECT 1 FROM "Product" pr WHERE pr.tenant_id = $1 ` +
          `AND pr.id = ${alias}."productId" AND ${productWhereSql(v, 'pr', p)})`,
      );
    } else if (k === 'comboComponents') {
      const some = (v as any).some;
      const sub: string[] = [];
      for (const [ck, cv] of Object.entries(some)) {
        if (ck === 'productId' || ck === 'variantId') {
          sub.push(scalarSql(`cc."${ck}"`, cv, p));
        } else if (ck === 'product') {
          sub.push(
            `EXISTS (SELECT 1 FROM "Product" pr WHERE pr.tenant_id = $1 ` +
              `AND pr.id = cc."productId" AND ${productWhereSql(cv, 'pr', p)})`,
          );
        } else {
          throw new Error(`unsupported comboComponent where key ${ck}`);
        }
      }
      parts.push(
        `EXISTS (SELECT 1 FROM "OrderItemComboComponent" cc ` +
          `WHERE cc.tenant_id = $1 AND cc."orderItemId" = ${alias}.id` +
          (sub.length ? ` AND (${sub.join(' AND ')})` : '') +
          `)`,
      );
    } else {
      throw new Error(`unsupported order-item where key ${k}`);
    }
  }
  return parts.length ? `(${parts.join(' AND ')})` : 'true';
}

/**
 * Whitelisted translator for the Prisma Order where subset that
 * buildOrderWhere / recognisedCohortWhere generate. `alias` is the
 * Order alias in the outer query; tenant predicate is the caller's
 * (tenant_id = $1 on the outer table, repeated in every EXISTS).
 */
export function orderWhereSql(where: any, alias: string, p: P): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(where ?? {})) {
    if (v === undefined) continue;
    if (k === 'AND' || k === 'OR') {
      const list = Array.isArray(v) ? v : [v];
      if (list.length === 0) {
        parts.push(k === 'OR' ? 'false' : 'true');
        continue;
      }
      const subs = list.map((w) => orderWhereSql(w, alias, p));
      parts.push(`(${subs.join(k === 'OR' ? ' OR ' : ' AND ')})`);
    } else if (k in ORDER_SCALARS) {
      const { col, enum: isEnum } = ORDER_SCALARS[k];
      parts.push(scalarSql(`${alias}."${col}"`, v, p, isEnum));
    } else if (k === 'status') {
      const name = (v as any).name;
      parts.push(
        `EXISTS (SELECT 1 FROM "OrderStatus" st WHERE st.tenant_id = $1 ` +
          `AND st.id = ${alias}."statusId" AND ${scalarSql('st.name', name, p)})`,
      );
    } else if (k === 'payments') {
      const some = (v as any).some;
      const sub: string[] = [];
      for (const [pk, pv] of Object.entries(some)) {
        if (pk === 'gatewayCode')
          sub.push(scalarSql('pay."gatewayCode"', pv, p));
        else if (pk === 'status')
          sub.push(scalarSql('pay.status', pv, p, true));
        else throw new Error(`unsupported payments.some key ${pk}`);
      }
      parts.push(
        `EXISTS (SELECT 1 FROM "Payment" pay WHERE pay.tenant_id = $1 ` +
          `AND pay."orderId" = ${alias}.id AND (${sub.join(' AND ')}))`,
      );
    } else if (k === 'items') {
      parts.push(
        `EXISTS (SELECT 1 FROM "OrderItem" oi WHERE oi.tenant_id = $1 ` +
          `AND oi."orderId" = ${alias}.id AND ${itemWhereSql((v as any).some, 'oi', p)})`,
      );
    } else if (k === 'refunds') {
      const some = (v as any).some;
      const sub: string[] = [];
      for (const [rk, rv] of Object.entries(some)) {
        if (rk === 'status') sub.push(scalarSql('rf.status', rv, p));
        else if (rk === 'OR' || rk === 'AND') {
          const subs = (rv as any[]).map((w) => {
            const inner: string[] = [];
            for (const [ik, iv] of Object.entries(w)) {
              if (ik === 'processedAt' || ik === 'createdAt')
                inner.push(scalarSql(`rf."${ik}"`, iv, p));
              else throw new Error(`unsupported refunds.some.${rk} key ${ik}`);
            }
            return `(${inner.join(' AND ')})`;
          });
          sub.push(`(${subs.join(rk === 'OR' ? ' OR ' : ' AND ')})`);
        } else throw new Error(`unsupported refunds.some key ${rk}`);
      }
      parts.push(
        `EXISTS (SELECT 1 FROM "Refund" rf WHERE rf.tenant_id = $1 ` +
          `AND rf."orderId" = ${alias}.id AND (${sub.join(' AND ')}))`,
      );
    } else if (k === 'returns') {
      const some = (v as any).some;
      const sub: string[] = [];
      for (const [rk, rv] of Object.entries(some)) {
        if (rk === 'OR' || rk === 'AND') {
          const subs = (rv as any[]).map((w) => {
            const inner: string[] = [];
            for (const [ik, iv] of Object.entries(w)) {
              if (ik === 'receivedAt' || ik === 'stockReconciledAt')
                inner.push(scalarSql(`rt."${ik}"`, iv, p));
              else throw new Error(`unsupported returns.some.${rk} key ${ik}`);
            }
            return `(${inner.join(' AND ')})`;
          });
          sub.push(`(${subs.join(rk === 'OR' ? ' OR ' : ' AND ')})`);
        } else throw new Error(`unsupported returns.some key ${rk}`);
      }
      parts.push(
        `EXISTS (SELECT 1 FROM "Return" rt WHERE rt.tenant_id = $1 ` +
          `AND rt."orderId" = ${alias}.id AND (${sub.join(' AND ')}))`,
      );
    } else if (k === 'orderAttribution') {
      if (v !== null) throw new Error('unsupported orderAttribution filter');
      parts.push(
        `NOT EXISTS (SELECT 1 FROM "OrderAttribution" oa ` +
          `WHERE oa.tenant_id = $1 AND oa."orderId" = ${alias}.id)`,
      );
    } else {
      throw new Error(`unsupported order where key ${k}`);
    }
  }
  return parts.length ? `(${parts.join(' AND ')})` : 'true';
}

const ORDER_COLS: Record<string, Col> = {
  id: ['id'],
  displayId: ['displayId'],
  total: ['total', undefined, 'dec'],
  subtotal: ['subtotal', undefined, 'dec'],
  shippingCharge: ['shippingCharge', undefined, 'dec'],
  discount: ['discount', undefined, 'dec'],
  discountType: ['discountType'],
  source: ['source', '@.source::text'],
  salesChannel: ['salesChannel', '@.salesChannel::text'],
  salesChannelType: ['salesChannelType', '@.salesChannelType::text'],
  marketingChannel: ['marketingChannel', '@.marketingChannel::text'],
  channel: ['channel', '@.channel::text'],
  channelEntity: ['channelEntity'],
  sourceSlug: ['sourceSlug'],
  acquisitionType: ['acquisitionType', '@.acquisitionType::text'],
  timeline: ['timeline'],
  createdAt: ['createdAt', undefined, 'date'],
  paymentOptionType: ['paymentOptionType', '@.paymentOptionType::text'],
  paymentStatus: ['paymentStatus', '@.paymentStatus::text'],
  customerId: ['customerId'],
  customerPhone: ['customerPhone'],
  guestPhone: ['guestPhone'],
  customerCity: ['customerCity'],
  customerState: ['customerState'],
  customerZip: ['customerZip'],
  shippingCost: ['shippingCost', undefined, 'dec?'],
  shippingCostSource: ['shippingCostSource'],
  trackingSessionId: ['trackingSessionId'],
};

const ITEM_COLS: Record<string, Col> = {
  id: ['id'],
  productId: ['productId'],
  variantId: ['variantId'],
  price: ['price', undefined, 'dec'],
  quantity: ['quantity'],
  costSnapshot: ['costSnapshot', undefined, 'dec?'],
  costType: ['costType'],
  isManual: ['isManual'],
  manualName: ['manualName'],
  addonAmount: ['addonAmount', undefined, 'dec?'],
  addonCostAmount: ['addonCostAmount', undefined, 'dec?'],
  sourceWarehouseId: ['sourceWarehouseId'],
};

const PAYMENT_COLS: Record<string, Col> = {
  amount: ['amount', undefined, 'dec'],
  status: ['status', '@.status::text'],
  gatewayCode: ['gatewayCode'],
  createdAt: ['createdAt', undefined, 'date'],
  feeAmount: ['feeAmount', undefined, 'dec?'],
  appliedCreditAmount: ['appliedCreditAmount', undefined, 'dec?'],
};

const REFUND_COLS: Record<string, Col> = {
  id: ['id'],
  amount: ['amount', undefined, 'dec'],
  status: ['status'],
  processedAt: ['processedAt', undefined, 'date?'],
  createdAt: ['createdAt', undefined, 'date'],
};

export interface OrderSpec {
  scalars: string[];
  statusName?: boolean;
  customer?: boolean;
  items?: {
    fields: string[];
    productCategories?: 'names' | 'ids';
    comboComponents?: boolean;
    marketingCosts?: boolean;
  };
  payments?: string[];
  refunds?: string[];
  dispatches?: boolean;
  /** Return statuses to include (nested where), as the site passes. */
  returns?: readonly string[];
  attributionSlug?: boolean;
}

function pick(registry: Record<string, Col>, fields: string[]): Col[] {
  return fields.map((f) => {
    const c = registry[f];
    if (!c) throw new Error(`unsupported select field ${f}`);
    return c;
  });
}

export function selectBusinessAnalyticsReads(
  flags: ClosureFlagsService | undefined,
  repository: BusinessAnalyticsDrizzleRepository | undefined,
): {
  repository: BusinessAnalyticsDrizzleRepository;
  tenantId: string;
} | null {
  const tenantId = getTenantContext()?.tenantId;
  // Cast until coordinator registers 'business-analytics.reads' +
  // env companions (packet12 integration; defaults off until then).
  if (
    !flags?.isClosureEnabled('business-analytics.reads' as ClosureKey, tenantId)
  ) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "business-analytics.reads" is enabled but DatabaseService ' +
        'is not wired into BusinessAnalyticsModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

// Packet41-B 'business-analytics.rollup-coverage' selection;
// context-less callers stay Prisma (packet32-E pattern).
export function selectBusinessAnalyticsRollupCoverage(
  flags: ClosureFlagsService | undefined,
  repository: BusinessAnalyticsDrizzleRepository | undefined,
): {
  repository: BusinessAnalyticsDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled('business-analytics.rollup-coverage', tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "business-analytics.rollup-coverage" is enabled but ' +
        'DatabaseService is not wired into BusinessAnalyticsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class BusinessAnalyticsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private run<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, READ_OPTIONS);
  }

  /**
   * Order cohort fetch: Prisma where object (buildOrderWhere /
   * recognisedCohortWhere output) + select spec. Parent-first:
   * orders, then children by IN(ids), grouped in JS.
   */
  async orders(tenantId: string, where: unknown, spec: OrderSpec) {
    return this.run(tenantId, (tx) => this.ordersTx(tx, tenantId, where, spec));
  }

  private async ordersTx(
    tx: Tx,
    tenantId: string,
    where: unknown,
    spec: OrderSpec,
  ): Promise<any[]> {
    const p = new P(tenantId);
    const scalarCols = pick(ORDER_COLS, spec.scalars);
    const needId = !spec.scalars.includes('id');
    const selectCols = needId ? [['id'] as Col, ...scalarCols] : scalarCols;
    const rows = await tx.query(
      `SELECT ${cols('o', selectCols)}` +
        (spec.statusName ? `, st.name AS "statusName"` : '') +
        (spec.customer
          ? `, c.id AS "cust__id", c.name AS "cust__name", c.phone AS "cust__phone"`
          : '') +
        ` FROM "Order" o` +
        (spec.statusName
          ? ` LEFT JOIN "OrderStatus" st ON st.id = o."statusId" AND st.tenant_id = $1`
          : '') +
        (spec.customer
          ? ` LEFT JOIN "CustomerProfile" c ON c.id = o."customerId" AND c.tenant_id = $1`
          : '') +
        ` WHERE o.tenant_id = $1 AND ${orderWhereSql(where, 'o', p)}`,
      p.vals,
    );
    const orders = rows.map((r) => {
      const o = mapRow(r, selectCols);
      if (spec.statusName) o.status = { name: r.statusName ?? null };
      if (spec.customer) {
        o.customer =
          r['cust__id'] == null
            ? null
            : {
                id: r['cust__id'],
                name: r['cust__name'],
                phone: r['cust__phone'],
              };
      }
      return o;
    });
    const ids = orders.map((o) => o.id as string);
    if (ids.length === 0) {
      for (const o of orders) this.emptyNested(o, spec);
      return orders;
    }
    const byOrder = new Map(orders.map((o) => [o.id as string, o]));
    const group = (childRows: any[], key: string, orderKey = 'orderId') => {
      for (const o of orders) o[key] = [];
      for (const c of childRows) {
        const parent = byOrder.get(c[orderKey] as string);
        if (!parent) continue;
        const { [orderKey]: _drop, ...rest } = c;
        parent[key].push(rest);
      }
    };

    if (spec.items) {
      const itemCols = pick(ITEM_COLS, spec.items.fields);
      const needItemId =
        spec.items.comboComponents || spec.items.marketingCosts;
      const sel: Col[] = [
        ['orderId'],
        ...(needItemId && !spec.items.fields.includes('id')
          ? [['id'] as Col]
          : []),
        ...itemCols.filter(
          (c) => c[0] !== 'id' || spec.items!.fields.includes('id'),
        ),
      ];
      const itemRows = await tx.query(
        `SELECT ${cols('oi', sel)} FROM "OrderItem" oi ` +
          `WHERE oi.tenant_id = $1 AND oi."orderId" = ANY($2)`,
        [tenantId, ids],
      );
      const items = itemRows.map((r) => mapRow(r, sel));
      if (spec.items.productCategories) {
        const productIds = [
          ...new Set(items.map((i) => i.productId).filter(Boolean) as string[]),
        ];
        const info = await this.productCategoryInfo(
          tx,
          tenantId,
          productIds,
          spec.items.productCategories,
        );
        for (const i of items) {
          i.product = i.productId ? (info.get(i.productId) ?? null) : null;
        }
      }
      if (spec.items.comboComponents) {
        const itemIds = items.map((i) => i.id as string);
        const ccRows = itemIds.length
          ? await tx.query(
              `SELECT cc."orderItemId", cc."productId", cc."variantId", ` +
                `cc."totalQuantity" FROM "OrderItemComboComponent" cc ` +
                `WHERE cc.tenant_id = $1 AND cc."orderItemId" = ANY($2)`,
              [tenantId, itemIds],
            )
          : [];
        const ccProductIds = [
          ...new Set(ccRows.map((r) => r.productId as string)),
        ];
        const info = await this.productCategoryInfo(
          tx,
          tenantId,
          ccProductIds,
          spec.items.productCategories ?? 'ids',
        );
        const byItem = new Map<string, any[]>();
        for (const r of ccRows) {
          const list = byItem.get(r.orderItemId as string) ?? [];
          list.push({
            productId: r.productId,
            variantId: r.variantId,
            totalQuantity: r.totalQuantity,
            product: info.get(r.productId as string) ?? null,
          });
          byItem.set(r.orderItemId as string, list);
        }
        for (const i of items) i.comboComponents = byItem.get(i.id) ?? [];
      }
      if (spec.items.marketingCosts) {
        const itemIds = items.map((i) => i.id as string);
        const mcRows = itemIds.length
          ? await tx.query(
              `SELECT pmc."orderItemId", pmc."marketingCost"::text AS "marketingCost" ` +
                `FROM "ProductMarketingCost" pmc ` +
                `WHERE pmc.tenant_id = $1 AND pmc."orderItemId" = ANY($2)`,
              [tenantId, itemIds],
            )
          : [];
        const byItem = new Map<string, any[]>();
        for (const r of mcRows) {
          const list = byItem.get(r.orderItemId as string) ?? [];
          list.push({ marketingCost: dec(r.marketingCost) });
          byItem.set(r.orderItemId as string, list);
        }
        for (const i of items) i.marketingCosts = byItem.get(i.id) ?? [];
      }
      if (needItemId && !spec.items.fields.includes('id')) {
        for (const i of items) delete i.id;
      }
      group(items, 'items');
    }
    if (spec.payments) {
      const sel: Col[] = [['orderId'], ...pick(PAYMENT_COLS, spec.payments)];
      const rows2 = await tx.query(
        `SELECT ${cols('pay', sel)} FROM "Payment" pay ` +
          `WHERE pay.tenant_id = $1 AND pay."orderId" = ANY($2)`,
        [tenantId, ids],
      );
      group(
        rows2.map((r) => mapRow(r, sel)),
        'payments',
      );
    }
    if (spec.refunds) {
      const sel: Col[] = [['orderId'], ...pick(REFUND_COLS, spec.refunds)];
      const rows2 = await tx.query(
        `SELECT ${cols('rf', sel)} FROM "Refund" rf ` +
          `WHERE rf.tenant_id = $1 AND rf."orderId" = ANY($2)`,
        [tenantId, ids],
      );
      group(
        rows2.map((r) => mapRow(r, sel)),
        'refunds',
      );
    }
    if (spec.dispatches) {
      const rows2 = await tx.query(
        `SELECT d."orderId", (d."deliveredAt" AT TIME ZONE 'UTC') AS "deliveredAt" ` +
          `FROM "Dispatch" d WHERE d.tenant_id = $1 AND d."orderId" = ANY($2) ` +
          `ORDER BY d."deliveredAt" DESC, d.id ASC`,
        [tenantId, ids],
      );
      group(
        rows2.map((r) => ({
          orderId: r.orderId,
          deliveredAt:
            r.deliveredAt == null
              ? null
              : r.deliveredAt instanceof Date
                ? r.deliveredAt
                : new Date(r.deliveredAt as string),
        })),
        'dispatches',
      );
    }
    if (spec.returns) {
      const rows2 = await tx.query(
        `SELECT rt."orderId", rt.id, rt.status::text AS status, ` +
          `(rt."receivedAt" AT TIME ZONE 'UTC') AS "receivedAt", ` +
          `(rt."stockReconciledAt" AT TIME ZONE 'UTC') AS "stockReconciledAt", ` +
          `rt.items FROM "Return" rt ` +
          `WHERE rt.tenant_id = $1 AND rt."orderId" = ANY($2) ` +
          `AND rt.status::text = ANY($3)`,
        [tenantId, ids, [...spec.returns]],
      );
      const toDate = (v: unknown) =>
        v == null ? null : v instanceof Date ? v : new Date(v as string);
      group(
        rows2.map((r) => ({
          orderId: r.orderId,
          id: r.id,
          status: r.status,
          receivedAt: toDate(r.receivedAt),
          stockReconciledAt: toDate(r.stockReconciledAt),
          items: r.items,
        })),
        'returns',
      );
    }
    if (spec.attributionSlug) {
      const rows2 = await tx.query(
        `SELECT oa."orderId", oa."campaignId", mc."adAccountId", ` +
          `aa."connectionId", mp.slug::text AS slug ` +
          `FROM "OrderAttribution" oa ` +
          `LEFT JOIN "MarketingCampaign" mc ON mc.id = oa."campaignId" AND mc.tenant_id = $1 ` +
          `LEFT JOIN "AdAccount" aa ON aa.id = mc."adAccountId" AND aa.tenant_id = $1 ` +
          `LEFT JOIN "MarketingConnection" conn ON conn.id = aa."connectionId" AND conn.tenant_id = $1 ` +
          `LEFT JOIN "MarketingPlatform" mp ON mp.id = conn."platformId" ` +
          `WHERE oa.tenant_id = $1 AND oa."orderId" = ANY($2)`,
        [tenantId, ids],
      );
      for (const o of orders) o.orderAttribution = null;
      for (const r of rows2) {
        const parent = byOrder.get(r.orderId as string);
        if (!parent) continue;
        parent.orderAttribution = {
          campaign:
            r.campaignId == null || r.adAccountId == null
              ? null
              : {
                  adAccount:
                    r.connectionId == null
                      ? null
                      : {
                          connection:
                            r.slug == null
                              ? null
                              : { platform: { slug: r.slug } },
                        },
                },
        };
      }
    }
    if (needId) for (const o of orders) delete o.id;
    return orders;
  }

  private emptyNested(o: any, spec: OrderSpec) {
    if (spec.items) o.items = [];
    if (spec.payments) o.payments = [];
    if (spec.refunds) o.refunds = [];
    if (spec.dispatches) o.dispatches = [];
    if (spec.returns) o.returns = [];
    if (spec.attributionSlug) o.orderAttribution = null;
  }

  /** Product -> category shape ('names' overview / 'ids' products). */
  private async productCategoryInfo(
    tx: Tx,
    tenantId: string,
    productIds: string[],
    mode: 'names' | 'ids',
  ): Promise<Map<string, any>> {
    const out = new Map<string, any>();
    if (productIds.length === 0) return out;
    const products = await tx.query(
      `SELECT pr.id, pr."categoryId", cat.id AS "catId", cat.name AS "catName" ` +
        `FROM "Product" pr LEFT JOIN "Category" cat ` +
        `ON cat.id = pr."categoryId" AND cat.tenant_id = $1 ` +
        `WHERE pr.tenant_id = $1 AND pr.id = ANY($2)`,
      [tenantId, productIds],
    );
    const links = await tx.query(
      `SELECT pc."productId", pc."categoryId", cat.name AS "catName" ` +
        `FROM "ProductCategory" pc LEFT JOIN "Category" cat ` +
        `ON cat.id = pc."categoryId" AND cat.tenant_id = $1 ` +
        `WHERE pc.tenant_id = $1 AND pc."productId" = ANY($2)`,
      [tenantId, productIds],
    );
    for (const pr of products) {
      const mine = links.filter((l) => l.productId === pr.id);
      out.set(
        pr.id as string,
        mode === 'names'
          ? {
              category:
                pr.catId == null ? null : { id: pr.catId, name: pr.catName },
              productCategories: mine.map((l) => ({
                category: { id: l.categoryId, name: l.catName },
              })),
            }
          : {
              categoryId: pr.categoryId ?? null,
              productCategories: mine.map((l) => ({
                categoryId: l.categoryId,
              })),
            },
      );
    }
    return out;
  }

  /**
   * Cash-lens payment fetch: revenueWhere + gateway + order:orderPart
   * where object, select amount/status/gatewayCode/createdAt.
   */
  async paymentsCash(tenantId: string, where: any) {
    return this.run(tenantId, async (tx) => {
      const p = new P(tenantId);
      const parts: string[] = [];
      let joinOrder = false;
      for (const [k, v] of Object.entries(where ?? {})) {
        if (v === undefined) continue;
        if (k === 'status') parts.push(scalarSql('pay.status', v, p, true));
        else if (k === 'gatewayCode')
          parts.push(scalarSql('pay."gatewayCode"', v, p));
        else if (k === 'createdAt')
          parts.push(scalarSql('pay."createdAt"', v, p));
        else if (k === 'order') {
          joinOrder = true;
          parts.push(orderWhereSql(v, 'o', p));
        } else throw new Error(`unsupported payment where key ${k}`);
      }
      const sel = pick(PAYMENT_COLS, [
        'amount',
        'status',
        'gatewayCode',
        'createdAt',
      ]);
      const rows = await tx.query(
        `SELECT ${cols('pay', sel)} FROM "Payment" pay` +
          (joinOrder
            ? ` JOIN "Order" o ON o.id = pay."orderId" AND o.tenant_id = $1`
            : '') +
          ` WHERE pay.tenant_id = $1` +
          (parts.length ? ` AND (${parts.join(' AND ')})` : ''),
        p.vals,
      );
      return rows.map((r) => mapRow(r, sel));
    });
  }

  /** R5 reconciliation aggregate: PAID sum with order:orderPart. */
  async paymentsPaidAggregate(tenantId: string, where: any) {
    return this.run(tenantId, async (tx) => {
      const p = new P(tenantId);
      const parts: string[] = [];
      for (const [k, v] of Object.entries(where ?? {})) {
        if (v === undefined) continue;
        if (k === 'status') parts.push(scalarSql('pay.status', v, p, true));
        else if (k === 'gatewayCode')
          parts.push(scalarSql('pay."gatewayCode"', v, p));
        else if (k === 'createdAt')
          parts.push(scalarSql('pay."createdAt"', v, p));
        else if (k === 'order') parts.push(orderWhereSql(v, 'o', p));
        else throw new Error(`unsupported payment where key ${k}`);
      }
      const rows = await tx.query(
        `SELECT SUM(pay.amount)::text AS amount FROM "Payment" pay ` +
          `JOIN "Order" o ON o.id = pay."orderId" AND o.tenant_id = $1 ` +
          `WHERE pay.tenant_id = $1 AND (${parts.join(' AND ')})`,
        p.vals,
      );
      return { _sum: { amount: dec(rows[0].amount) } };
    });
  }

  // ---- expenses ----------------------------------------------------

  private expenseWhereSql(where: any, p: P): string {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(where ?? {})) {
      if (v === undefined) continue;
      if (k === 'categoryId') parts.push(scalarSql('e."categoryId"', v, p));
      else if (k === 'expenseDate')
        parts.push(scalarSql('e."expenseDate"', v, p));
      else if (k === 'description')
        parts.push(scalarSql('e.description', v, p));
      else if (k === 'category') {
        const sub: string[] = [];
        for (const [ck, cv] of Object.entries(v as any)) {
          if (ck === 'expenseKind')
            sub.push(scalarSql('cat."expenseKind"', cv, p));
          else throw new Error(`unsupported expense category key ${ck}`);
        }
        if (sub.length) parts.push(`(${sub.join(' AND ')})`);
      } else throw new Error(`unsupported expense where key ${k}`);
    }
    return parts.length ? `(${parts.join(' AND ')})` : 'true';
  }

  /**
   * Expense rows for summary/trend/categories/pnl/reconciliation.
   * variant: 'summary' amount/tax/date+category{id,name,kind};
   * 'trend' amount/tax/date; 'recon' +sourceType, category{slug}.
   */
  async expenseRows(
    tenantId: string,
    where: unknown,
    variant: 'summary' | 'trend' | 'recon',
  ) {
    return this.run(tenantId, async (tx) => {
      const p = new P(tenantId);
      const sel: Col[] = [
        ['amount', undefined, 'dec'],
        ['taxAmount', undefined, 'dec'],
        ['expenseDate', undefined, 'date'],
        ...(variant === 'recon' ? [['sourceType'] as Col] : []),
      ];
      const rows = await tx.query(
        `SELECT ${cols('e', sel)}` +
          (variant !== 'trend'
            ? `, cat.id AS "cat__id", cat.name AS "cat__name", ` +
              `cat."expenseKind" AS "cat__expenseKind", cat.slug AS "cat__slug"`
            : '') +
          ` FROM "Expense" e JOIN "expense_categories" cat ` +
          `ON cat.id = e."categoryId" AND cat.tenant_id = $1 ` +
          `WHERE e.tenant_id = $1 AND ${this.expenseWhereSql(where, p)}`,
        p.vals,
      );
      return rows.map((r) => {
        const o = mapRow(r, sel);
        if (variant === 'summary') {
          o.category = {
            id: r['cat__id'],
            name: r['cat__name'],
            expenseKind: r['cat__expenseKind'],
          };
        } else if (variant === 'recon') {
          o.category = { slug: r['cat__slug'] };
        }
        return o;
      });
    });
  }

  async expenseCategoriesFiltered(
    tenantId: string,
    filter: { id?: string; expenseKind?: string; search?: string },
  ) {
    return this.run(tenantId, async (tx) => {
      const p = new P(tenantId);
      const parts: string[] = [];
      if (filter.id) parts.push(scalarSql('cat.id', filter.id, p));
      if (filter.expenseKind)
        parts.push(scalarSql('cat."expenseKind"', filter.expenseKind, p));
      if (filter.search)
        parts.push(
          scalarSql(
            'cat.name',
            { contains: filter.search, mode: 'insensitive' },
            p,
          ),
        );
      const rows = await tx.query(
        `SELECT cat.id, cat.name, cat."expenseKind" ` +
          `FROM "expense_categories" cat WHERE cat.tenant_id = $1` +
          (parts.length ? ` AND (${parts.join(' AND ')})` : ''),
        p.vals,
      );
      return rows as { id: string; name: string; expenseKind: string }[];
    });
  }

  async expenseCategoryNames(tenantId: string) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT cat.name, cat.slug FROM "expense_categories" cat ` +
          `WHERE cat.tenant_id = $1`,
        [tenantId],
      );
      return rows as { name: string; slug: string }[];
    });
  }

  /** Expense drill list count+page, one snapshot. */
  async expenseList(
    tenantId: string,
    where: unknown,
    sort: string,
    dir: string,
    skip: number,
    take: number,
  ) {
    return this.run(tenantId, async (tx) => {
      const p = new P(tenantId);
      const whereSql = this.expenseWhereSql(where, p);
      const count = await tx.query(
        `SELECT COUNT(*)::text AS count FROM "Expense" e ` +
          `JOIN "expense_categories" cat ON cat.id = e."categoryId" AND cat.tenant_id = $1 ` +
          `WHERE e.tenant_id = $1 AND ${whereSql}`,
        p.vals,
      );
      const sortCol =
        sort === 'total'
          ? 'e.amount'
          : sort === 'name'
            ? 'e.description'
            : 'e."expenseDate"';
      const sortDir = dir === 'asc' ? 'ASC' : 'DESC';
      const sel: Col[] = [
        ['id'],
        ['description'],
        ['amount', undefined, 'dec'],
        ['taxAmount', undefined, 'dec'],
        ['expenseDate', undefined, 'date'],
        ['referenceNo'],
      ];
      const rows = await tx.query(
        `SELECT ${cols('e', sel)}, cat.id AS "cat__id", cat.name AS "cat__name", ` +
          `cat."expenseKind" AS "cat__expenseKind" FROM "Expense" e ` +
          `JOIN "expense_categories" cat ON cat.id = e."categoryId" AND cat.tenant_id = $1 ` +
          `WHERE e.tenant_id = $1 AND ${whereSql} ` +
          `ORDER BY ${sortCol} ${sortDir}, e.id ASC ` +
          `LIMIT ${p.add(take)} OFFSET ${p.add(skip)}`,
        p.vals,
      );
      return {
        total: Number(count[0].count),
        rows: rows.map((r) => ({
          ...mapRow(r, sel),
          category: {
            id: r['cat__id'],
            name: r['cat__name'],
            expenseKind: r['cat__expenseKind'],
          },
        })),
      };
    });
  }

  // ---- marketing-source resolution (filter service) ----------------

  async unattributedOrderIds(tenantId: string) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT o.id FROM "Order" o WHERE o.tenant_id = $1 ` +
          `AND o."trashedAt" IS NULL AND o.kind::text = 'SALE' ` +
          `AND NOT EXISTS (SELECT 1 FROM "OrderAttribution" oa ` +
          `WHERE oa.tenant_id = $1 AND oa."orderId" = o.id)`,
        [tenantId],
      );
      return rows.map((r) => ({ id: r.id as string }));
    });
  }

  /** Attribution-chain orderIds for a platform slug + session tokens. */
  async marketingSourceLookup(tenantId: string, source: string) {
    return this.run(tenantId, async (tx) => {
      const attributed = await tx.query(
        `SELECT oa."orderId" FROM "OrderAttribution" oa ` +
          `JOIN "MarketingCampaign" mc ON mc.id = oa."campaignId" AND mc.tenant_id = $1 ` +
          `JOIN "AdAccount" aa ON aa.id = mc."adAccountId" AND aa.tenant_id = $1 ` +
          `JOIN "MarketingConnection" conn ON conn.id = aa."connectionId" AND conn.tenant_id = $1 ` +
          `JOIN "MarketingPlatform" mp ON mp.id = conn."platformId" ` +
          `WHERE oa.tenant_id = $1 AND mp.slug::text = $2`,
        [tenantId, source],
      );
      const sessions = await tx.query(
        `SELECT ms."sessionToken" FROM "MarketingSession" ms ` +
          `WHERE ms.tenant_id = $1 AND ms."utmSource" = $2`,
        [tenantId, source],
      );
      return {
        attributed: attributed.map((r) => ({
          orderId: r.orderId as string,
        })),
        sessions: sessions.map((r) => ({
          sessionToken: r.sessionToken as string,
        })),
      };
    });
  }

  async orderIdsBySessionTokens(tenantId: string, tokens: string[]) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT o.id FROM "Order" o WHERE o.tenant_id = $1 ` +
          `AND o."trashedAt" IS NULL AND o.kind::text = 'SALE' ` +
          `AND o."trackingSessionId" = ANY($2)`,
        [tenantId, tokens],
      );
      return rows.map((r) => ({ id: r.id as string }));
    });
  }

  async sessionsByTokens(tenantId: string, tokens: string[]) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ms."sessionToken", ms."utmSource" FROM "MarketingSession" ms ` +
          `WHERE ms.tenant_id = $1 AND ms."sessionToken" = ANY($2)`,
        [tenantId, tokens],
      );
      return rows as { sessionToken: string; utmSource: string | null }[];
    });
  }

  // ---- fulfillment settlement load ---------------------------------

  async settlementRows(
    tenantId: string,
    orderIds: string[],
    finalizedStates: readonly string[],
  ) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT sr."orderId", sr."effectiveCollected"::text AS "effectiveCollected", ` +
          `sr."effectiveCharges"::text AS "effectiveCharges", ` +
          `sr."effectiveNet"::text AS "effectiveNet", ` +
          `o.id AS "ord__id", o."shippingCharge"::text AS "ord__shippingCharge", ` +
          `o."paymentOptionType"::text AS "ord__paymentOptionType", ` +
          `o.total::text AS "ord__total" ` +
          `FROM "CourierSettlementRow" sr ` +
          `JOIN "CourierSettlementInvoice" inv ON inv.id = sr."invoiceId" AND inv.tenant_id = $1 ` +
          `LEFT JOIN "Order" o ON o.id = sr."orderId" AND o.tenant_id = $1 ` +
          `WHERE sr.tenant_id = $1 AND sr."orderId" = ANY($2) ` +
          `AND sr."rowClass"::text = 'DATA' AND sr."supersededByRowId" IS NULL ` +
          `AND inv.state::text = ANY($3)`,
        [tenantId, orderIds, [...finalizedStates]],
      );
      const paySel = pick(PAYMENT_COLS, ['amount', 'gatewayCode', 'status']);
      const payments = await tx.query(
        `SELECT pay."orderId", ${cols('pay', paySel)} FROM "Payment" pay ` +
          `WHERE pay.tenant_id = $1 AND pay."orderId" = ANY($2)`,
        [tenantId, orderIds],
      );
      const byOrder = new Map<string, any[]>();
      for (const r of payments) {
        const list = byOrder.get(r.orderId as string) ?? [];
        const { orderId: _drop, ...rest } = mapRow(r, [['orderId'], ...paySel]);
        list.push(rest);
        byOrder.set(r.orderId as string, list);
      }
      return rows.map((r) => ({
        orderId: r.orderId as string | null,
        effectiveCollected: dec(r.effectiveCollected),
        effectiveCharges: dec(r.effectiveCharges),
        effectiveNet: dec(r.effectiveNet),
        order:
          r['ord__id'] == null
            ? null
            : {
                shippingCharge: dec(r['ord__shippingCharge']),
                paymentOptionType: r['ord__paymentOptionType'],
                total: dec(r['ord__total']),
                payments: byOrder.get(r.orderId as string) ?? [],
              },
      }));
    });
  }

  // ---- inventory ---------------------------------------------------

  async valuationProductIds(
    tenantId: string,
    filter: { categoryId?: string; search?: string },
  ) {
    return this.run(tenantId, async (tx) => {
      const p = new P(tenantId);
      const parts = [`pr."isActive" = true`];
      if (filter.categoryId)
        parts.push(scalarSql('pr."categoryId"', filter.categoryId, p));
      if (filter.search) {
        const q = { contains: filter.search, mode: 'insensitive' };
        parts.push(
          `(${scalarSql('pr.name', q, p)} OR ${scalarSql('pr.sku', q, p)})`,
        );
      }
      const rows = await tx.query(
        `SELECT pr.id FROM "Product" pr WHERE pr.tenant_id = $1 ` +
          `AND (${parts.join(' AND ')})`,
        p.vals,
      );
      return rows.map((r) => ({ id: r.id as string }));
    });
  }

  /** Costing lots + consumptions + restorations (nested shape). */
  async costingLots(tenantId: string, where: any) {
    return this.run(tenantId, async (tx) => {
      const p = new P(tenantId);
      const parts: string[] = [];
      for (const [k, v] of Object.entries(where ?? {})) {
        if (v === undefined) continue;
        if (k === 'receivedAt') parts.push(scalarSql('lot."receivedAt"', v, p));
        else if (k === 'warehouseId')
          parts.push(scalarSql('lot."warehouseId"', v, p));
        else if (k === 'productId')
          parts.push(scalarSql('lot."productId"', v, p));
        else if (k === 'variantId')
          parts.push(scalarSql('lot."variantId"', v, p));
        else throw new Error(`unsupported costingLot where key ${k}`);
      }
      const sel: Col[] = [
        ['id'],
        ['quantity'],
        ['unitCost', undefined, 'dec'],
        ['receivedAt', undefined, 'date'],
        ['productId'],
        ['variantId'],
        ['warehouseId'],
      ];
      const rows = await tx.query(
        `SELECT ${cols('lot', sel)} FROM "CostingLot" lot ` +
          `WHERE lot.tenant_id = $1 AND (${parts.join(' AND ')})`,
        p.vals,
      );
      const lots = rows.map((r) => mapRow(r, sel));
      const lotIds = lots.map((l) => l.id as string);
      const consumptions = lotIds.length
        ? await tx.query(
            `SELECT c.id, c."costingLotId", c.quantity, ` +
              `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
              `FROM "CostingLotConsumption" c ` +
              `WHERE c.tenant_id = $1 AND c."costingLotId" = ANY($2)`,
            [tenantId, lotIds],
          )
        : [];
      const consIds = consumptions.map((c) => c.id as string);
      const restorations = consIds.length
        ? await tx.query(
            `SELECT r."consumptionId", r.quantity, ` +
              `(r."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
              `FROM "CostingLotRestoration" r ` +
              `WHERE r.tenant_id = $1 AND r."consumptionId" = ANY($2)`,
            [tenantId, consIds],
          )
        : [];
      const toDate = (v: unknown) =>
        v instanceof Date ? v : new Date(v as string);
      const restByCons = new Map<string, any[]>();
      for (const r of restorations) {
        const list = restByCons.get(r.consumptionId as string) ?? [];
        list.push({ quantity: r.quantity, createdAt: toDate(r.createdAt) });
        restByCons.set(r.consumptionId as string, list);
      }
      const consByLot = new Map<string, any[]>();
      for (const c of consumptions) {
        const list = consByLot.get(c.costingLotId as string) ?? [];
        list.push({
          quantity: c.quantity,
          createdAt: toDate(c.createdAt),
          restorations: restByCons.get(c.id as string) ?? [],
        });
        consByLot.set(c.costingLotId as string, list);
      }
      for (const l of lots) {
        l.consumptions = consByLot.get(l.id) ?? [];
        delete l.id;
      }
      return lots;
    });
  }

  async productsByIds(
    tenantId: string,
    ids: string[],
    fields: Array<'isActive' | 'categoryId' | 'name'>,
  ) {
    return this.run(tenantId, async (tx) => {
      const sel: Col[] = [['id'], ...fields.map((f) => [f] as Col)];
      const rows = await tx.query(
        `SELECT ${cols('pr', sel)} FROM "Product" pr ` +
          `WHERE pr.tenant_id = $1 AND pr.id = ANY($2)`,
        [tenantId, ids],
      );
      return rows.map((r) => mapRow(r, sel));
    });
  }

  /** Physical + managed ledger pair (series or detail variant). */
  async stockLedgers(
    tenantId: string,
    filter: {
      productId?: string;
      variantId?: string | null;
      variantSet: boolean;
      warehouseId?: string;
      start: Date;
      end: Date;
      detail: boolean;
    },
  ) {
    return this.run(tenantId, async (tx) => {
      const build = (
        alias: string,
        dateCol: string,
        withWarehouse: boolean,
      ) => {
        const p = new P(tenantId);
        const parts: string[] = [];
        if (filter.productId)
          parts.push(scalarSql(`${alias}."productId"`, filter.productId, p));
        if (filter.variantSet)
          parts.push(
            scalarSql(`${alias}."variantId"`, filter.variantId ?? null, p),
          );
        if (withWarehouse && filter.warehouseId)
          parts.push(
            scalarSql(`${alias}."warehouseId"`, filter.warehouseId, p),
          );
        parts.push(
          scalarSql(
            `${alias}."${dateCol}"`,
            { gte: filter.start, lte: filter.end },
            p,
          ),
        );
        return { p, where: parts.join(' AND ') };
      };
      const physSel: Col[] = filter.detail
        ? [
            ['id'],
            ['productId'],
            ['variantId'],
            ['warehouseId'],
            ['quantity'],
            ['direction', '@.direction::text'],
            ['stockBefore'],
            ['stockAfter'],
            ['type'],
            ['reason'],
            ['createdAt', undefined, 'date'],
          ]
        : [
            ['productId'],
            ['variantId'],
            ['stockAfter'],
            ['createdAt', undefined, 'date'],
          ];
      const manSel: Col[] = filter.detail
        ? [
            ['id'],
            ['productId'],
            ['variantId'],
            ['quantity'],
            ['direction', '@.direction::text'],
            ['stockBefore'],
            ['stockAfter'],
            ['type', '@.type::text'],
            ['reason'],
            ['performedAt', undefined, 'date'],
          ]
        : [
            ['productId'],
            ['variantId'],
            ['stockAfter'],
            ['performedAt', undefined, 'date'],
          ];
      const dir = filter.detail ? 'DESC' : 'ASC';
      const phys = build('pil', 'createdAt', true);
      const physical = await tx.query(
        `SELECT ${cols('pil', physSel)} FROM "PhysicalInventoryLedger" pil ` +
          `WHERE pil.tenant_id = $1 AND (${phys.where}) ` +
          `ORDER BY pil."createdAt" ${dir}, pil.id ASC`,
        phys.p.vals,
      );
      const man = build('msl', 'performedAt', false);
      const managed = await tx.query(
        `SELECT ${cols('msl', manSel)} FROM "ManagedStockLedger" msl ` +
          `WHERE msl.tenant_id = $1 AND (${man.where}) ` +
          `ORDER BY msl."performedAt" ${dir}, msl.id ASC`,
        man.p.vals,
      );
      return {
        physical: physical.map((r) => mapRow(r, physSel)),
        managed: managed.map((r) => mapRow(r, manSel)),
      };
    });
  }

  // ---- marketing ---------------------------------------------------

  async consumptionsDated(
    tenantId: string,
    start: Date,
    end: Date,
    withCampaignId: boolean,
  ) {
    return this.run(tenantId, async (tx) => {
      const sel: Col[] = [
        ...(withCampaignId ? [['campaignId'] as Col] : []),
        ['calculatedCost', undefined, 'dec'],
        ['spendDate', undefined, 'date?'],
      ];
      const rows = await tx.query(
        `SELECT ${cols('mc', sel)} FROM "MarketingConsumption" mc ` +
          `WHERE mc.tenant_id = $1 ` +
          `AND mc."spendDate" >= ($2::timestamptz AT TIME ZONE 'UTC') ` +
          `AND mc."spendDate" <= ($3::timestamptz AT TIME ZONE 'UTC')`,
        [tenantId, start, end],
      );
      return rows.map((r) => mapRow(r, sel));
    });
  }

  async consumptionsAll(tenantId: string) {
    return this.run(tenantId, async (tx) => {
      const sel: Col[] = [
        ['calculatedCost', undefined, 'dec'],
        ['spendDate', undefined, 'date?'],
      ];
      const rows = await tx.query(
        `SELECT ${cols('mc', sel)} FROM "MarketingConsumption" mc ` +
          `WHERE mc.tenant_id = $1`,
        [tenantId],
      );
      return rows.map((r) => mapRow(r, sel));
    });
  }

  async consumptionUndatedAggregate(tenantId: string) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT COUNT(*)::text AS count, SUM(mc."calculatedCost")::text AS total ` +
          `FROM "MarketingConsumption" mc ` +
          `WHERE mc.tenant_id = $1 AND mc."spendDate" IS NULL`,
        [tenantId],
      );
      return {
        _count: Number(rows[0].count),
        _sum: { calculatedCost: dec(rows[0].total) },
      };
    });
  }

  /** groupBy campaignId; undatedOnly for marketing, all-time for recon. */
  async consumptionByCampaign(tenantId: string, undatedOnly: boolean) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT mc."campaignId", COUNT(*)::text AS count, ` +
          `SUM(mc."calculatedCost")::text AS total ` +
          `FROM "MarketingConsumption" mc WHERE mc.tenant_id = $1` +
          (undatedOnly ? ` AND mc."spendDate" IS NULL` : '') +
          ` GROUP BY mc."campaignId"`,
        [tenantId],
      );
      return rows.map((r) => ({
        campaignId: r.campaignId as string | null,
        _count: Number(r.count),
        _sum: { calculatedCost: dec(r.total) },
      }));
    });
  }

  /** Undated consumption drill list count+page+sum, one snapshot. */
  async consumptionUndatedList(tenantId: string, skip: number, take: number) {
    return this.run(tenantId, async (tx) => {
      const agg = await tx.query(
        `SELECT COUNT(*)::text AS count, SUM(mc."calculatedCost")::text AS total ` +
          `FROM "MarketingConsumption" mc ` +
          `WHERE mc.tenant_id = $1 AND mc."spendDate" IS NULL`,
        [tenantId],
      );
      const sel: Col[] = [
        ['id'],
        ['campaignId'],
        ['calculatedCost', undefined, 'dec'],
        ['source'],
        ['allocatedAt', undefined, 'date'],
      ];
      const rows = await tx.query(
        `SELECT ${cols('mc', sel)}, camp.name AS "camp__name" ` +
          `FROM "MarketingConsumption" mc ` +
          `LEFT JOIN "MarketingCampaign" camp ON camp.id = mc."campaignId" AND camp.tenant_id = $1 ` +
          `WHERE mc.tenant_id = $1 AND mc."spendDate" IS NULL ` +
          `ORDER BY mc."allocatedAt" DESC, mc.id ASC LIMIT $2 OFFSET $3`,
        [tenantId, take, skip],
      );
      return {
        total: Number(agg[0].count),
        rows: rows.map((r) => ({
          ...mapRow(r, sel),
          campaign:
            r['camp__name'] == null && r.campaignId == null
              ? null
              : { name: r['camp__name'] ?? null },
        })),
        totalAgg: { _sum: { calculatedCost: dec(agg[0].total) } },
      };
    });
  }

  /** Cost allocations in range + campaign name + order shape. */
  async allocationsInRange(tenantId: string, start: Date, end: Date) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT mca."allocatedCost"::text AS "allocatedCost", ` +
          `(mca."calculatedAt" AT TIME ZONE 'UTC') AS "calculatedAt", ` +
          `mca."campaignId", camp.name AS "camp__name", ` +
          `o.id AS "ord__id", o."displayId" AS "ord__displayId", ` +
          `st.name AS "ord__statusName", o.timeline AS "ord__timeline" ` +
          `FROM "MarketingCostAllocation" mca ` +
          `JOIN "Order" o ON o.id = mca."orderId" AND o.tenant_id = $1 ` +
          `LEFT JOIN "MarketingCampaign" camp ON camp.id = mca."campaignId" AND camp.tenant_id = $1 ` +
          `LEFT JOIN "OrderStatus" st ON st.id = o."statusId" AND st.tenant_id = $1 ` +
          `WHERE mca.tenant_id = $1 AND o."trashedAt" IS NULL ` +
          `AND mca."calculatedAt" >= ($2::timestamptz AT TIME ZONE 'UTC') ` +
          `AND mca."calculatedAt" <= ($3::timestamptz AT TIME ZONE 'UTC')`,
        [tenantId, start, end],
      );
      const orderIds = [...new Set(rows.map((r) => r['ord__id'] as string))];
      const dispatches = orderIds.length
        ? await tx.query(
            `SELECT d."orderId", (d."deliveredAt" AT TIME ZONE 'UTC') AS "deliveredAt" ` +
              `FROM "Dispatch" d WHERE d.tenant_id = $1 AND d."orderId" = ANY($2) ` +
              `ORDER BY d."deliveredAt" DESC, d.id ASC`,
            [tenantId, orderIds],
          )
        : [];
      const byOrder = new Map<string, any[]>();
      for (const d of dispatches) {
        const list = byOrder.get(d.orderId as string) ?? [];
        list.push({
          deliveredAt:
            d.deliveredAt == null
              ? null
              : d.deliveredAt instanceof Date
                ? d.deliveredAt
                : new Date(d.deliveredAt as string),
        });
        byOrder.set(d.orderId as string, list);
      }
      return rows.map((r) => ({
        allocatedCost: dec(r.allocatedCost),
        calculatedAt:
          r.calculatedAt instanceof Date
            ? r.calculatedAt
            : new Date(r.calculatedAt as string),
        campaignId: r.campaignId as string,
        campaign: { name: r['camp__name'] ?? null },
        order: {
          id: r['ord__id'],
          displayId: r['ord__displayId'],
          status: { name: r['ord__statusName'] ?? null },
          timeline: r['ord__timeline'],
          dispatches: byOrder.get(r['ord__id'] as string) ?? [],
        },
      }));
    });
  }

  async allocationAggregateInRange(tenantId: string, start: Date, end: Date) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT SUM(mca."allocatedCost")::text AS total ` +
          `FROM "MarketingCostAllocation" mca ` +
          `JOIN "Order" o ON o.id = mca."orderId" AND o.tenant_id = $1 ` +
          `WHERE mca.tenant_id = $1 AND o."trashedAt" IS NULL ` +
          `AND mca."calculatedAt" >= ($2::timestamptz AT TIME ZONE 'UTC') ` +
          `AND mca."calculatedAt" <= ($3::timestamptz AT TIME ZONE 'UTC')`,
        [tenantId, start, end],
      );
      return { _sum: { allocatedCost: dec(rows[0].total) } };
    });
  }

  async allocationByCampaign(tenantId: string) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT mca."campaignId", COUNT(*)::text AS count ` +
          `FROM "MarketingCostAllocation" mca WHERE mca.tenant_id = $1 ` +
          `GROUP BY mca."campaignId"`,
        [tenantId],
      );
      return rows.map((r) => ({
        campaignId: r.campaignId as string,
        _count: { _all: Number(r.count) },
      }));
    });
  }

  async allocationIdCampaign(tenantId: string) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT mca.id, mca."campaignId" FROM "MarketingCostAllocation" mca ` +
          `WHERE mca.tenant_id = $1`,
        [tenantId],
      );
      return rows as { id: string; campaignId: string }[];
    });
  }

  async productMarketingCostByAllocation(tenantId: string) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT pmc."allocationId", SUM(pmc."marketingCost")::text AS total, ` +
          `COUNT(*)::text AS count FROM "ProductMarketingCost" pmc ` +
          `WHERE pmc.tenant_id = $1 GROUP BY pmc."allocationId"`,
        [tenantId],
      );
      return rows.map((r) => ({
        allocationId: r.allocationId as string,
        _sum: { marketingCost: dec(r.total) },
        _count: { _all: Number(r.count) },
      }));
    });
  }

  /** Insight rows; table/fk from a fixed whitelist, never input. */
  async insights(
    tenantId: string,
    level: 'campaign' | 'adSet' | 'ad',
    start: Date,
    end: Date,
  ) {
    const table = {
      campaign: ['MarketingCampaignInsight', 'campaignId'],
      adSet: ['MarketingAdSetInsight', 'adSetId'],
      ad: ['MarketingAdInsight', 'adId'],
    }[level];
    return this.run(tenantId, async (tx) => {
      const sel: Col[] = [
        [table[1]],
        ['spend', undefined, 'dec'],
        ['impressions'],
        ['clicks'],
        ['purchases'],
        ['purchaseValue', undefined, 'dec?'],
      ];
      const rows = await tx.query(
        `SELECT ${cols('ins', sel)} FROM "${table[0]}" ins ` +
          `WHERE ins.tenant_id = $1 ` +
          `AND ins.date >= ($2::timestamptz AT TIME ZONE 'UTC') ` +
          `AND ins.date <= ($3::timestamptz AT TIME ZONE 'UTC')`,
        [tenantId, start, end],
      );
      return rows.map((r) => mapRow(r, sel));
    });
  }

  async attributionsInRange(tenantId: string, start: Date, end: Date) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT oa."campaignId", oa."adSetId", oa."adId", ` +
          `o.total::text AS "ord__total" FROM "OrderAttribution" oa ` +
          `JOIN "Order" o ON o.id = oa."orderId" AND o.tenant_id = $1 ` +
          `WHERE oa.tenant_id = $1 AND o."trashedAt" IS NULL ` +
          `AND o."createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC') ` +
          `AND o."createdAt" <= ($3::timestamptz AT TIME ZONE 'UTC')`,
        [tenantId, start, end],
      );
      return rows.map((r) => ({
        campaignId: r.campaignId as string | null,
        adSetId: r.adSetId as string | null,
        adId: r.adId as string | null,
        order: { total: dec(r['ord__total']) },
      }));
    });
  }

  /** Campaigns + adAccount/connection/platform + adSets/ads. */
  async campaignsByIds(tenantId: string, ids: string[]) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT mc.id, mc.name, mc.status, aa.id AS "aa__id", ` +
          `aa.name AS "aa__name", aa.currency AS "aa__currency", ` +
          `conn.id AS "conn__id", mp.slug::text AS "mp__slug", ` +
          `mp.name AS "mp__name" FROM "MarketingCampaign" mc ` +
          `LEFT JOIN "AdAccount" aa ON aa.id = mc."adAccountId" AND aa.tenant_id = $1 ` +
          `LEFT JOIN "MarketingConnection" conn ON conn.id = aa."connectionId" AND conn.tenant_id = $1 ` +
          `LEFT JOIN "MarketingPlatform" mp ON mp.id = conn."platformId" ` +
          `WHERE mc.tenant_id = $1 AND mc.id = ANY($2)`,
        [tenantId, ids],
      );
      const adSets = await tx.query(
        `SELECT mas.id, mas."campaignId", mas.name, mas.status ` +
          `FROM "MarketingAdSet" mas ` +
          `WHERE mas.tenant_id = $1 AND mas."campaignId" = ANY($2)`,
        [tenantId, ids],
      );
      const adSetIds = adSets.map((a) => a.id as string);
      const ads = adSetIds.length
        ? await tx.query(
            `SELECT ma.id, ma."adSetId", ma.name, ma.status ` +
              `FROM "MarketingAd" ma ` +
              `WHERE ma.tenant_id = $1 AND ma."adSetId" = ANY($2)`,
            [tenantId, adSetIds],
          )
        : [];
      const adsBySet = new Map<string, any[]>();
      for (const a of ads) {
        const list = adsBySet.get(a.adSetId as string) ?? [];
        list.push({ id: a.id, name: a.name, status: a.status });
        adsBySet.set(a.adSetId as string, list);
      }
      const setsByCampaign = new Map<string, any[]>();
      for (const s of adSets) {
        const list = setsByCampaign.get(s.campaignId as string) ?? [];
        list.push({
          id: s.id,
          name: s.name,
          status: s.status,
          ads: adsBySet.get(s.id as string) ?? [],
        });
        setsByCampaign.set(s.campaignId as string, list);
      }
      return rows.map((r) => ({
        id: r.id as string,
        name: r.name as string,
        status: r.status as string,
        adAccount:
          r['aa__id'] == null
            ? null
            : {
                id: r['aa__id'],
                name: r['aa__name'],
                currency: r['aa__currency'],
                connection:
                  r['conn__id'] == null
                    ? null
                    : {
                        platform:
                          r['mp__slug'] == null
                            ? null
                            : { slug: r['mp__slug'], name: r['mp__name'] },
                      },
              },
        adSets: setsByCampaign.get(r.id as string) ?? [],
      }));
    });
  }

  async campaignNames(tenantId: string) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT mc.id, mc.name FROM "MarketingCampaign" mc ` +
          `WHERE mc.tenant_id = $1`,
        [tenantId],
      );
      return rows as { id: string; name: string }[];
    });
  }

  // ---- products ----------------------------------------------------

  async productSearchIds(tenantId: string, search: string) {
    return this.run(tenantId, async (tx) => {
      const p = new P(tenantId);
      const rows = await tx.query(
        `SELECT pr.id FROM "Product" pr WHERE pr.tenant_id = $1 ` +
          `AND ${scalarSql('pr.name', { contains: search, mode: 'insensitive' }, p)}`,
        p.vals,
      );
      return rows.map((r) => ({ id: r.id as string }));
    });
  }

  async productInfo(tenantId: string, ids: string[]) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT pr.id, pr.name, pr.stock AS "managedStockQuantity" ` +
          `FROM "Product" pr WHERE pr.tenant_id = $1 AND pr.id = ANY($2)`,
        [tenantId, ids],
      );
      const variants = await tx.query(
        `SELECT pv.id, pv."productId", pv.sku, pv.stock AS "managedStockQuantity" ` +
          `FROM "ProductVariant" pv ` +
          `WHERE pv.tenant_id = $1 AND pv."productId" = ANY($2)`,
        [tenantId, ids],
      );
      const byProduct = new Map<string, any[]>();
      for (const v of variants) {
        const list = byProduct.get(v.productId as string) ?? [];
        list.push({
          id: v.id,
          sku: v.sku,
          managedStockQuantity: v.managedStockQuantity,
        });
        byProduct.set(v.productId as string, list);
      }
      return rows.map((r) => ({
        id: r.id as string,
        name: r.name as string,
        managedStockQuantity: r.managedStockQuantity as number,
        variants: byProduct.get(r.id as string) ?? [],
      }));
    });
  }

  // ---- rollup read -------------------------------------------------

  async dailyRollups(
    tenantId: string,
    start: Date,
    end: Date,
    status?: string,
    channel?: string,
  ) {
    const intCols = [
      'recognisedOrders',
      'partialOrders',
      'costNotSetUnits',
      'costNotSetLines',
      'cogsActualUnits',
      'cogsEstimatedUnits',
      'cogsUnavailableUnits',
      'cogsUnavailableItems',
      'shipActualOrders',
      'shipEstimatedOrders',
      'shipUnavailableOrders',
      'paidPayments',
      'paymentsWithFee',
      'paymentsWithoutFee',
      'onlineRecognisedOrders',
      'codRecognisedOrders',
      'codSettledOrders',
      'codUnsettledOrders',
      'deliveryChargeInferences',
      'returnEvents',
      'receivedReturnEvents',
      'cashPayments',
      'bookedOrders',
    ];
    const decCols = [
      'grossSales',
      'discounts',
      'cogs',
      'fulfillmentCost',
      'paymentFees',
      'deliveryChargeRetained',
      'partialGrossSales',
      'partialNetSales',
      'partialReturnedAmount',
      'costNotSetAmount',
      'excludedCodShippingCharge',
      'returnsAmount',
      'returnedCogs',
      'damagedCogs',
      'refundsReversal',
      'informationalRefunds',
      'cashCollected',
      'bookedAmount',
      'netSales',
      'cogsNet',
    ];
    const sel: Col[] = [
      ['tenantId', '@.tenant_id'],
      ['id'],
      ['date', undefined, 'date'],
      ['status'],
      ['channel'],
      ...intCols.map((c) => [c] as Col),
      ...decCols.map((c) => [c, undefined, 'dec'] as Col),
      ['createdAt', undefined, 'date'],
      ['updatedAt', undefined, 'date'],
    ];
    return this.run(tenantId, async (tx) => {
      const p = new P(tenantId);
      const parts = [scalarSql('adr.date', { gte: start, lte: end }, p)];
      if (status) parts.push(scalarSql('adr.status', status, p));
      if (channel) parts.push(scalarSql('adr.channel', channel, p));
      const rows = await tx.query(
        `SELECT ${cols('adr', sel)} FROM "AnalyticsDailyRollup" adr ` +
          `WHERE adr.tenant_id = $1 AND (${parts.join(' AND ')}) ` +
          `ORDER BY adr.date ASC, adr.status ASC, adr.channel ASC`,
        p.vals,
      );
      return rows.map((r) => mapRow(r, sel));
    });
  }

  async rollupDates(tenantId: string, start: Date, end: Date) {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT DISTINCT (adr.date AT TIME ZONE 'UTC') AS date ` +
          `FROM "AnalyticsDailyRollup" adr WHERE adr.tenant_id = $1 ` +
          `AND adr.date >= ($2::timestamptz AT TIME ZONE 'UTC') ` +
          `AND adr.date <= ($3::timestamptz AT TIME ZONE 'UTC')`,
        [tenantId, start, end],
      );
      return rows.map((r) => ({
        date: r.date instanceof Date ? r.date : new Date(r.date as string),
      }));
    });
  }

  /**
   * Packet41-B 'business-analytics.rollup-coverage' (flag OFF,
   * fail-to-Prisma): earliestOrderDay's order aggregate —
   * min(revenueDate)/min(createdAt) over non-trashed SALE
   * orders. Naive TIMESTAMP(3) pinned AT TIME ZONE 'UTC'
   * (Prisma wall-time-as-UTC); explicit tenant_id = $1
   * (Prisma relied on RLS alone). Read-only.
   */
  async earliestOrderAggregate(tenantId: string): Promise<{
    _min: { revenueDate: Date | null; createdAt: Date | null };
  }> {
    return this.run(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT (MIN(o."revenueDate") AT TIME ZONE 'UTC') AS "revenueDate", ` +
          `(MIN(o."createdAt") AT TIME ZONE 'UTC') AS "createdAt" ` +
          `FROM "Order" o WHERE o.tenant_id = $1 ` +
          `AND o."trashedAt" IS NULL AND o.kind = 'SALE'::"OrderKind"`,
        [tenantId],
      );
      const r = rows[0] ?? {};
      const asDate = (v: unknown): Date | null =>
        v == null ? null : v instanceof Date ? v : new Date(v as string);
      return {
        _min: {
          revenueDate: asDate(r.revenueDate),
          createdAt: asDate(r.createdAt),
        },
      };
    });
  }

  /**
   * Packet41-B coverageReport legs in ONE read tx (Prisma ran
   * the groupBy + aggregate as two parallel queries; one
   * snapshot is a deliberate stabilisation): distinct rollup
   * dates in [fromDay, toDay] (@db.Date bound as day-key
   * ::date, exactly the UTC-midnight Date Prisma bound) plus
   * overall min/max date + row count. The Prisma aggregate
   * had NO where (RLS only) — explicit tenant_id = $1 here.
   * Dates return as UTC-midnight Dates, Prisma @db.Date shape.
   */
  async rollupCoverage(
    tenantId: string,
    fromDay: string,
    toDay: string,
  ): Promise<{
    grouped: Array<{ date: Date }>;
    agg: {
      _min: { date: Date | null };
      _max: { date: Date | null };
      _count: { _all: number };
    };
  }> {
    return this.run(tenantId, async (tx) => {
      const dayRows = await tx.query(
        `SELECT adr.date::text AS date FROM "AnalyticsDailyRollup" adr ` +
          `WHERE adr.tenant_id = $1 AND adr.date >= $2::date ` +
          `AND adr.date <= $3::date GROUP BY adr.date ORDER BY adr.date`,
        [tenantId, fromDay, toDay],
      );
      const aggRows = await tx.query(
        `SELECT MIN(adr.date)::text AS "minDate", ` +
          `MAX(adr.date)::text AS "maxDate", COUNT(*)::int AS total ` +
          `FROM "AnalyticsDailyRollup" adr WHERE adr.tenant_id = $1`,
        [tenantId],
      );
      const asDay = (v: unknown): Date | null =>
        v == null ? null : new Date(`${String(v).slice(0, 10)}T00:00:00.000Z`);
      const a = aggRows[0] ?? {};
      return {
        grouped: dayRows.map((r) => ({ date: asDay(r.date) as Date })),
        agg: {
          _min: { date: asDay(a.minDate) },
          _max: { date: asDay(a.maxDate) },
          _count: { _all: Number(a.total ?? 0) },
        },
      };
    });
  }

  /**
   * Rollup whole-day replace ('business-analytics.writes'):
   * DELETE (tenant, day) + multi-row INSERT of the freshly
   * derived rows in ONE read-write withTenant tx — the exact
   * Prisma $transaction(deleteMany + createMany) closure.
   * Derived cache only: re-running the same derivation writes
   * identical measures (ids/timestamps aside, as Prisma).
   * Empty rows = delete only (Prisma skips createMany).
   * Unknown/missing row keys fail closed before any write.
   */
  async replaceRollupDay(
    tenantId: string,
    dayKey: string,
    rows: Array<Record<string, unknown>>,
  ): Promise<number> {
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        if (!(ROLLUP_COLUMNS as readonly string[]).includes(key)) {
          throw new Error(`unsupported rollup write field ${key}`);
        }
      }
      for (const col of ROLLUP_COLUMNS) {
        if (row[col] === undefined) {
          throw new Error(`missing rollup write field ${col}`);
        }
      }
    }
    try {
      return await this.database.withTenant(
        tenantId,
        async (tx) => {
          await tx.query(
            `DELETE FROM "AnalyticsDailyRollup" AS r ` +
              `WHERE r.tenant_id = $1 AND r.date = $2::date`,
            [tenantId, dayKey],
          );
          const nowIso = new Date().toISOString();
          const CHUNK = 200;
          for (let i = 0; i < rows.length; i += CHUNK) {
            const chunk = rows.slice(i, i + CHUNK);
            const params: unknown[] = [tenantId, nowIso];
            const tuples = chunk.map((row) => {
              const cells = ['$1', `$${params.push(randomUUID())}`];
              for (const col of ROLLUP_COLUMNS) {
                const v = row[col];
                if (col === 'date') {
                  const d =
                    v instanceof Date
                      ? v.toISOString().slice(0, 10)
                      : String(v).slice(0, 10);
                  cells.push(`$${params.push(d)}::date`);
                } else if (ROLLUP_MONEY_COLUMNS.has(col)) {
                  cells.push(
                    `$${params.push(
                      v instanceof Prisma.Decimal ? v.toFixed(2) : String(v),
                    )}::numeric`,
                  );
                } else {
                  cells.push(`$${params.push(v)}`);
                }
              }
              cells.push(
                `($2::timestamptz AT TIME ZONE 'UTC')`,
                `($2::timestamptz AT TIME ZONE 'UTC')`,
              );
              return `(${cells.join(', ')})`;
            });
            const colList = ROLLUP_COLUMNS.map((c) => `"${c}"`).join(', ');
            await tx.query(
              `INSERT INTO "AnalyticsDailyRollup" AS r ` +
                `(tenant_id, id, ${colList}, "createdAt", "updatedAt") ` +
                `VALUES ${tuples.join(', ')}`,
              params,
            );
          }
          return rows.length;
        },
        WRITE_OPTIONS,
      );
    } catch (err) {
      rethrowPgAsPrisma(err);
    }
  }
}
