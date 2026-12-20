import { money } from '../common/finance/money';
import type { DatabaseService } from '../database/database.service';
import type { CategoryNode } from './discount-evaluation';
import {
  evaluateDiscountsExact,
  exactSubtotal,
  isOnSalePriceExact,
  type ExactDiscountLine,
  type ExactDiscountRule,
} from './discount-evaluation-exact';

/**
 * Packet25-A SQL InTx leaf, packet26-A exact-money engine: for DiscountsService.evaluateForCart
 * (dual-path, flag OFF, closure 'discounts.evaluate').
 *
 * Why a leaf, not a whole closure flip of order creation: packet24-A
 * refused orders.create whole-tx because in-tx legs owned by other
 * modules had no SQL form. This is prerequisite leaf 1 of 3
 * (discounts -> customers syncFromOrder -> tracking capture ->
 * orders.create). evaluateForCartInTx JOINS the caller's TenantTx
 * (grantInTx / operateManagedInTx precedent) so a future converted
 * orders.create runs rule read + cap locks + counts + catalog loads
 * + pure engine on ONE tx/pool — never split across Prisma/Drizzle.
 * The standalone evaluateForCart() below is the public cart endpoint
 * form: one withTenant money tx. The Prisma order path (caller
 * passes a Prisma tx client) stays Prisma even with the flag ON —
 * converting the leaf alone there would split the order tx.
 *
 * Parity vs the Prisma path (same pure engine, same return shape,
 * same needsCategories/needsSaleDetection/needsVariants query
 * short-circuits, same service-skipped reasons/order):
 * - findActiveRules equivalent runs INSIDE the tx (Prisma path reads
 *   rules via the pinned client OUTSIDE the order tx today — packet24-A
 *   census; in-tx read is the pinned atomicity hardening).
 * - Gated-rule lock carries explicit tenant_id = $1 and ORDER BY id
 *   (deterministic lock order; Prisma lock is `WHERE id IN (...)`
 *   with no tenant predicate and unspecified lock order). The live
 *   Prisma coupon lock (`WHERE code = $1 FOR UPDATE`, orders +
 *   coupons services) is NOT touched here — Boss call, packet24-A.
 * - Every count/join/load carries tenant_id = $1 on every table
 *   (Discount, DiscountApplication, Order, Category,
 *   ProductCategory, Product, ProductVariant) as defence in depth
 *   over withTenant RLS. Cross-tenant rows count/match nothing.
 * - Rules ORDER BY "createdAt" ASC, id ASC (Prisma tie order was
 *   unspecified; id only breaks ties).
 * - Packet26-A exact money (DEC-13): Decimal columns read ::text
 *   and stay exact strings into evaluateDiscountsExact
 *   (bignumber, rounding-once HALF_UP 2dp per line — contract in
 *   discount-evaluation-exact.ts). The InTx leaf returns STRING
 *   amounts (subtotal/autoDiscount/lines/byDiscount, fixed 2dp,
 *   reconciling to the poisha) — the packet25-D §4 contract a
 *   converted orders.create requires; number amounts are refused
 *   there. Cart item prices may arrive as exact strings (orders
 *   path) or DTO numbers (public endpoint: String(n) conversion,
 *   non-finite rejected, POS precedent). The standalone public
 *   form keeps its number-shaped response (Number(exactString))
 *   so storefront consumers are untouched, with the PINNED
 *   divergence vs the Prisma float path: 50% of 4.27 -> 2.14
 *   exact HALF_UP vs 2.13 float round2. Flag OFF = Prisma float
 *   path byte-identical.
 * - TIMESTAMP(3) schedule bounds compare via
 *   ($n::timestamptz AT TIME ZONE 'UTC'); startsAt/endsAt read back
 *   AT TIME ZONE 'UTC'.
 *
 * Campaigns entitlement (canUseCampaigns) stays in the service and
 * runs before either path; this leaf assumes campaigns are allowed.
 * Errors surface; no silent Prisma fallback.
 */

type Row = Record<string, unknown>;
export type EvaluateTx = {
  query: (sql: string, params?: unknown[]) => Promise<Row[]>;
};

export interface EvaluateCartItem {
  productId: string;
  variantId?: string;
  quantity: number;
  /** Exact decimal string (orders path) or DTO number (public cart). */
  unitPrice: number | string;
  addonAmount?: number | string;
}
export interface EvaluateCartInput {
  items: EvaluateCartItem[];
  couponCode?: string;
}
export interface EvaluateCartOptions {
  couponCode?: string;
  customerKey?: { userId?: string; phone?: string };
}
/** Standalone public-cart shape: numbers (Number(exactString)). */
export interface EvaluateCartResult {
  subtotal: number;
  autoDiscount: number;
  lines: { productId: string; discountId: string; discountTitle: string; amount: number }[];
  byDiscount: { discountId: string; discountTitle: string; amount: number }[];
  skipped: { discountId: string; discountTitle: string; reason: string }[];
}

/**
 * InTx leaf shape for a converted orders.create (packet25-D §4):
 * every amount an exact fixed-2dp string, lines/byDiscount/total
 * reconciling to the poisha (rounding-once contract in
 * discount-evaluation-exact.ts).
 */
export interface EvaluateCartExactResult {
  subtotal: string;
  autoDiscount: string;
  lines: { productId: string; discountId: string; discountTitle: string; amount: string }[];
  byDiscount: { discountId: string; discountTitle: string; amount: string }[];
  skipped: { discountId: string; discountTitle: string; reason: string }[];
}

/** DTO number -> exact string (String(n)); string validated exact. */
function exactAmount(v: number | string): string {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) {
      throw new TypeError(`evaluate: non-finite amount ${String(v)}`);
    }
    return String(v);
  }
  return money(v).toString();
}
const exactLines = (items: EvaluateCartItem[]): ExactDiscountLine[] =>
  items.map((i) => ({
    productId: i.productId,
    variantId: i.variantId ?? null,
    categoryIds: [],
    quantity: i.quantity,
    unitPrice: exactAmount(i.unitPrice),
    addonAmount: exactAmount(i.addonAmount ?? 0),
  }));


const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;

const strOrNull = (v: unknown): string | null =>
  v === null || v === undefined ? null : money(String(v)).toString();

function toRule(row: Row): ExactDiscountRule {
  return {
    id: row.id as string,
    title: row.title as string,
    scope: row.scope as ExactDiscountRule['scope'],
    categoryIds: (row.categoryIds as string[] | null) ?? [],
    productIds: (row.productIds as string[] | null) ?? [],
    variantIds: (row.variantIds as string[] | null) ?? [],
    type: row.type as ExactDiscountRule['type'],
    value: money(String(row.value)).toString(),
    minOrderAmount: strOrNull(row.minOrderAmount),
    minQuantity: (row.minQuantity as number | null) ?? null,
    excludeSaleItems: (row.excludeSaleItems as boolean) ?? false,
    maxDiscountAmount: strOrNull(row.maxDiscountAmount),
    combineWithCoupon: (row.combineWithCoupon as boolean) ?? true,
    maxUses: (row.maxUses as number | null) ?? null,
    maxUsesPerCustomer: (row.maxUsesPerCustomer as number | null) ?? null,
    firstOrderOnly: (row.firstOrderOnly as boolean) ?? false,
    priority: (row.priority as number) ?? 0,
    startsAt: row.startsAt ? new Date(row.startsAt as string) : null,
    endsAt: row.endsAt ? new Date(row.endsAt as string) : null,
    isActive: row.isActive as boolean,
  };
}

/** Schedule-active rules, in-tx (findActiveRules SQL twin). */
export async function findActiveRulesInTx(
  tx: EvaluateTx,
  tenantId: string,
  now: Date,
): Promise<ExactDiscountRule[]> {
  const rows = await tx.query(
    `SELECT d.id, d.title, d.scope, d."categoryIds", d."productIds", ` +
      `d."variantIds", d.type, d.value::text AS value, ` +
      `d."minOrderAmount"::text AS "minOrderAmount", d."minQuantity", ` +
      `d."excludeSaleItems", d."maxDiscountAmount"::text AS "maxDiscountAmount", ` +
      `d."combineWithCoupon", d."maxUses", d."maxUsesPerCustomer", ` +
      `d."firstOrderOnly", d.priority, ` +
      `(d."startsAt" AT TIME ZONE 'UTC') AS "startsAt", ` +
      `(d."endsAt" AT TIME ZONE 'UTC') AS "endsAt", d."isActive" ` +
      `FROM "Discount" d WHERE d.tenant_id = $1 AND d."isActive" = true ` +
      `AND (d."startsAt" IS NULL OR d."startsAt" <= ($2::timestamptz AT TIME ZONE 'UTC')) ` +
      `AND (d."endsAt" IS NULL OR d."endsAt" >= ($2::timestamptz AT TIME ZONE 'UTC')) ` +
      `ORDER BY d."createdAt" ASC, d.id ASC`,
    [tenantId, now.toISOString()],
  );
  return rows.map(toRule);
}

/**
 * The leaf: full evaluateForCart on the caller's TenantTx.
 * Lock/count/catalog legs mirror the Prisma service exactly,
 * with tenant predicates + deterministic lock order (header).
 */
export async function evaluateForCartInTx(
  tx: EvaluateTx,
  tenantId: string,
  dto: EvaluateCartInput,
  now = new Date(),
  opts: EvaluateCartOptions = {},
): Promise<EvaluateCartExactResult> {
  let rules = await findActiveRulesInTx(tx, tenantId, now);
  if (rules.length === 0 || dto.items.length === 0) {
    return {
      subtotal: exactSubtotal(exactLines(dto.items)),
      autoDiscount: '0.00',
      lines: [],
      byDiscount: [],
      skipped: [],
    };
  }
  const couponPresent = !!(dto.couponCode ?? opts.couponCode);
  const customerKey = opts.customerKey;
  const keyConditions: { column: string; value: string }[] = [];
  if (customerKey?.userId)
    keyConditions.push({ column: '"customerId"', value: customerKey.userId });
  if (customerKey?.phone)
    keyConditions.push({ column: '"guestPhone"', value: customerKey.phone });

  const gated = rules.filter(
    (r) =>
      r.maxUses !== null || r.maxUsesPerCustomer !== null || r.firstOrderOnly,
  );
  if (gated.length > 0 && customerKey !== undefined) {
    // Tenant-predicated, deterministic-order cap lock (header note).
    await tx.query(
      `SELECT d.id FROM "Discount" d WHERE d.tenant_id = $1 ` +
        `AND d.id = ANY($2::text[]) ORDER BY d.id FOR UPDATE`,
      [tenantId, gated.map((r) => r.id)],
    );
  }
  const serviceSkipped: EvaluateCartExactResult['skipped'] = [];
  if (gated.length > 0) {
    const totalCapIds = gated.filter((r) => r.maxUses !== null).map((r) => r.id);
    const perCustomerIds = gated
      .filter((r) => r.maxUsesPerCustomer !== null)
      .map((r) => r.id);
    const needsFirstOrder =
      keyConditions.length > 0 && gated.some((r) => r.firstOrderOnly);

    const totalRows = totalCapIds.length
      ? await tx.query(
          `SELECT da."discountId", count(*)::text AS n ` +
            `FROM "DiscountApplication" da WHERE da.tenant_id = $1 ` +
            `AND da."discountId" = ANY($2::text[]) GROUP BY da."discountId"`,
          [tenantId, totalCapIds],
        )
      : [];
    let perCustomerRows: Row[] = [];
    if (perCustomerIds.length > 0 && keyConditions.length > 0) {
      const params: unknown[] = [tenantId, perCustomerIds];
      const ors = keyConditions.map((k) => {
        params.push(k.value);
        return `o.${k.column} = $${params.length}`;
      });
      perCustomerRows = await tx.query(
        `SELECT da."discountId", count(*)::text AS n ` +
          `FROM "DiscountApplication" da ` +
          `JOIN "Order" o ON o.tenant_id = $1 AND o.id = da."orderId" ` +
          `WHERE da.tenant_id = $1 AND da."discountId" = ANY($2::text[]) ` +
          `AND (${ors.join(' OR ')}) GROUP BY da."discountId"`,
        params,
      );
    }
    let priorOrders = 0;
    if (needsFirstOrder) {
      const params: unknown[] = [tenantId];
      const ors = keyConditions.map((k) => {
        params.push(k.value);
        return `o.${k.column} = $${params.length}`;
      });
      const rows = await tx.query(
        `SELECT count(*)::text AS n FROM "Order" o ` +
          `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
          `AND (${ors.join(' OR ')})`,
        params,
      );
      priorOrders = Number(rows[0]?.n ?? 0);
    }
    const totalById = new Map(totalRows.map((r) => [r.discountId as string, Number(r.n)]));
    const perCustomerById = new Map(
      perCustomerRows.map((r) => [r.discountId as string, Number(r.n)]),
    );
    const kept: ExactDiscountRule[] = [];
    for (const rule of rules) {
      let dropReason: string | null = null;
      if (rule.maxUses !== null && (totalById.get(rule.id) ?? 0) >= rule.maxUses) {
        dropReason = 'usage-cap-reached';
      }
      if (
        !dropReason &&
        rule.maxUsesPerCustomer !== null &&
        keyConditions.length > 0 &&
        (perCustomerById.get(rule.id) ?? 0) >= rule.maxUsesPerCustomer
      ) {
        dropReason = 'per-customer-cap-reached';
      }
      if (!dropReason && rule.firstOrderOnly && keyConditions.length > 0) {
        if (priorOrders > 0) dropReason = 'not-first-order';
      }
      if (dropReason) {
        serviceSkipped.push({
          discountId: rule.id,
          discountTitle: rule.title,
          reason: dropReason,
        });
      } else {
        kept.push(rule);
      }
    }
    rules = kept;
  }

  const productIds = [...new Set(dto.items.map((i) => i.productId))];
  const variantIds = [
    ...new Set(dto.items.map((i) => i.variantId).filter((v): v is string => !!v)),
  ];
  const needsCategories = rules.some((r) => r.scope === 'CATEGORY');
  const needsSaleDetection = rules.some((r) => r.excludeSaleItems);
  const needsVariants =
    needsSaleDetection ||
    rules.some((r) => r.scope === 'PRODUCT' && r.variantIds.length > 0);

  const categories: Row[] = needsCategories
    ? await tx.query(
        `SELECT c.id, c."parentId" FROM "Category" c WHERE c.tenant_id = $1`,
        [tenantId],
      )
    : [];
  const productCategories: Row[] = needsCategories
    ? await tx.query(
        `SELECT pc."productId", pc."categoryId" FROM "ProductCategory" pc ` +
          `WHERE pc.tenant_id = $1 AND pc."productId" = ANY($2::text[])`,
        [tenantId, productIds],
      )
    : [];
  const products: Row[] =
    needsCategories || needsSaleDetection
      ? await tx.query(
          `SELECT p.id, p."categoryId", p."salePrice"::text AS "salePrice", ` +
            `p."basePrice"::text AS "basePrice" FROM "Product" p ` +
            `WHERE p.tenant_id = $1 AND p.id = ANY($2::text[])`,
          [tenantId, productIds],
        )
      : [];
  const variants: Row[] =
    needsVariants && variantIds.length > 0
      ? await tx.query(
          `SELECT v.id, v."productId", v."salePrice"::text AS "salePrice", ` +
            `v.price::text AS price FROM "ProductVariant" v ` +
            `WHERE v.tenant_id = $1 AND v.id = ANY($2::text[])`,
          [tenantId, variantIds],
        )
      : [];

  const catsByProduct = new Map<string, string[]>();
  for (const pc of productCategories) {
    const list = catsByProduct.get(pc.productId as string) ?? [];
    list.push(pc.categoryId as string);
    catsByProduct.set(pc.productId as string, list);
  }
  const productById = new Map(products.map((p) => [p.id as string, p]));
  for (const p of products) {
    if (p.categoryId) {
      const list = catsByProduct.get(p.id as string) ?? [];
      if (!list.includes(p.categoryId as string)) list.push(p.categoryId as string);
      catsByProduct.set(p.id as string, list);
    }
  }
  const variantById = new Map(variants.map((v) => [v.id as string, v]));
  const lines: ExactDiscountLine[] = dto.items.map((i) => {
    const product = productById.get(i.productId);
    const variant =
      i.variantId && variantById.get(i.variantId)?.productId === i.productId
        ? variantById.get(i.variantId)
        : null;
    return {
      productId: i.productId,
      variantId: variant ? (variant.id as string) : null,
      categoryIds: catsByProduct.get(i.productId) ?? [],
      quantity: i.quantity,
      unitPrice: exactAmount(i.unitPrice),
      addonAmount: exactAmount(i.addonAmount ?? 0),
      isOnSale: product
        ? isOnSalePriceExact(
            variant
              ? {
                  salePrice: strOrNull(variant.salePrice),
                  price: strOrNull(variant.price),
                }
              : null,
            {
              salePrice: strOrNull(product.salePrice),
              basePrice: strOrNull(product.basePrice),
            },
          )
        : false,
    };
  });
  const result = evaluateDiscountsExact(
    rules,
    lines,
    categories as unknown as CategoryNode[],
    now,
    { couponPresent },
  );
  return {
    subtotal: exactSubtotal(lines),
    autoDiscount: result.totalDiscount,
    lines: result.lines,
    byDiscount: result.byDiscount,
    skipped: [...serviceSkipped, ...result.skipped],
  };
}

export class DiscountsEvaluateDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Standalone public-cart form: one withTenant money tx. Keeps
   * the number-shaped public response; values are the exact
   * engine's rounded strings as numbers (pinned 2.14-vs-2.13
   * divergence, header).
   */
  async evaluateForCart(
    tenantId: string,
    dto: EvaluateCartInput,
    now = new Date(),
    opts: EvaluateCartOptions = {},
  ): Promise<EvaluateCartResult> {
    const exact = await this.database.withTenant(
      tenantId,
      (tx) => evaluateForCartInTx(tx, tenantId, dto, now, opts),
      MONEY_OPTIONS,
    );
    return {
      subtotal: Number(exact.subtotal),
      autoDiscount: Number(exact.autoDiscount),
      lines: exact.lines.map((l) => ({ ...l, amount: Number(l.amount) })),
      byDiscount: exact.byDiscount.map((b) => ({
        ...b,
        amount: Number(b.amount),
      })),
      skipped: exact.skipped,
    };
  }
}
