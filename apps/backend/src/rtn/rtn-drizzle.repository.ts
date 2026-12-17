import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for RTN (packet13-B, dual-path flag-off,
 * tags/orders pattern). Covers the three standalone pure reads
 * only:
 * - findForOriginalOrder: open RTN preview for an original
 *   (status name + _count.items).
 * - findAllForOriginalOrder: every RTN for an original.
 * - findById: full RTN order + status + returnOfOrder
 *   (+ its status) + items (+ product/variant/combo selects).
 *
 * Packet20c census: NO safe rtn.writes leg exists — every write
 * sits inside createFromPartialOrder (order/item/combo create
 * with money totals, stock-hold release) or
 * finalizeDispatchReturn/persistDispatchDamage (dispatch
 * exactly-once claim, stock restoration, Return stockReconciled)
 * tx closures. All PINNED Prisma; no 'rtn.writes' closure is
 * created/registered until a standalone non-money/stock write
 * appears. Do not split these closures across pools.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - Every write and every read inside a write transaction:
 *   createFromPartialOrder's in-tx re-reads/race checks,
 *   finalizeDispatchReturn and persistDispatchDamage whole
 *   closures (stock restoration, money-adjacent). The two
 *   pre-transaction reads in those methods (original order
 *   load, dispatch/order/RTN load) also stay Prisma — they
 *   feed write decisions. findForOriginalOrder is ALSO called
 *   as createFromPartialOrder's pre-check, but that call was
 *   already a standalone query outside the write tx with an
 *   in-tx race re-check behind it, so serving it from this
 *   read path splits no write atomicity. findById's post-
 *   create call is likewise a separate read after commit.
 *
 * Why parameterized pure SQL on tx.query instead of the
 * Drizzle query builder: Boss's SQL-first principle
 * (DECISIONS.md, PLAN-v3 §1.5) — $1-placeholder SQL is the
 * shared truth a future Rust/SQLx service reuses verbatim,
 * and it gives exact control over the shape traps here:
 * tenant_id -> tenantId, TIMESTAMP(3) without time zone
 * (`AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC
 * reading on any host TZ), enum labels pinned ::text, the
 * Decimal columns, JSONB passthrough, String[] ingestFlags,
 * and parent-first bounded child queries (never a relational
 * deep join / deep-OFFSET JSON trap, never N+1).
 *
 * Column specs are the orders packet10 specs for the same
 * models (Order/OrderItem/OrderStatus scalar fields in
 * Prisma model order), copied because that repository does
 * not export them; a schema change to a covered model must
 * update both specs in the same change or the golden diff
 * fails. Kinds: v verbatim, d/D Decimal (non-null/nullable),
 * t/T DateTime, j Json, e enum.
 *
 * DECIMAL / MONEY — read-only: every Decimal column is
 * pinned ::text in SQL and mapped through
 * `new Prisma.Decimal(v)` — the identical class Prisma
 * itself returns, built from the exact decimal string, never
 * a float. Nullable Decimals map SQL NULL -> null, never
 * Decimal(0). No arithmetic happens here.
 *
 * Ordering: Prisma's createdAt-only orders gain an id
 * tiebreaker in the same direction (skill: every list
 * ordering gets a unique tiebreaker) — it can only order
 * rows Prisma's order leaves unspecified. A corrupt
 * cross-tenant status FK reads as no preview row (preview
 * JOIN) / status: null (detail LEFT JOIN), where Prisma +
 * RLS would surface a required-relation error; corrupt-row
 * behaviour only, never a cross-tenant leak.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation
 * policy) AND every query/join/subquery carries an explicit
 * tenant_id = $1 predicate, so a cross-tenant status/
 * original/item/product/variant/combo can never surface
 * through an include. The tenantId argument must come from
 * requireTenantId() (validated request context), never from
 * request input. Note the Prisma path has NO tenant filter
 * in the query itself — it relies on RLS alone; the explicit
 * predicates here only narrow to the same rows.
 *
 * Failure contract: errors surface to the caller. There is
 * no silent fallback to Prisma on a Drizzle error — flipping
 * the 'rtn.reads' closure flag off is the rollback.
 * Selection lives in RtnService via ClosureFlagsService;
 * this repository is flag-agnostic.
 */

type ColKind = 'v' | 'd' | 'D' | 't' | 'T' | 'j' | 'e';
type ColSpec = readonly [field: string, column: string, kind: ColKind];
type Row = Record<string, unknown>;

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

/**
 * Exact decimal string -> Prisma.Decimal. Anything else
 * (number included) is a contract breach and throws rather
 * than routing money through a float.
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

/** SELECT column list for alias, in spec (Prisma model) order. */
function colsSql(alias: string, spec: readonly ColSpec[], prefix = ''): string {
  return spec
    .map(([field, column, kind]) => {
      const col = `${alias}."${column}"`;
      const as = `"${prefix}${field}"`;
      if (kind === 'd' || kind === 'D' || kind === 'e') {
        return `${col}::text AS ${as}`;
      }
      if (kind === 't' || kind === 'T') {
        return `(${col} AT TIME ZONE 'UTC') AS ${as}`;
      }
      return `${col} AS ${as}`;
    })
    .join(', ');
}

/** Map one raw tx.query row to the exact Prisma scalar shape. */
export function mapSpecRow(
  row: Row,
  spec: readonly ColSpec[],
  prefix = '',
): Row {
  const out: Row = {};
  for (const [field, , kind] of spec) {
    const value = row[`${prefix}${field}`];
    if (kind === 'd') out[field] = toPrismaDecimal(value);
    else if (kind === 'D') out[field] = toNullablePrismaDecimal(value);
    else if (kind === 't') out[field] = toDate(value);
    else if (kind === 'T') {
      out[field] = value === null || value === undefined ? null : toDate(value);
    } else out[field] = value ?? null;
  }
  return out;
}

/** Joined row or null when the LEFT JOIN found no tenant row. */
function mapJoined(
  row: Row,
  spec: readonly ColSpec[],
  prefix: string,
): Row | null {
  if (row[`${prefix}id`] === null || row[`${prefix}id`] === undefined) {
    return null;
  }
  return mapSpecRow(row, spec, prefix);
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const ORDER_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['displayId', 'displayId', 'v'],
  ['kind', 'kind', 'e'],
  ['returnOfOrderId', 'returnOfOrderId', 'v'],
  ['exchangeOfOrderId', 'exchangeOfOrderId', 'v'],
  ['exchangeScope', 'exchangeScope', 'v'],
  ['returnedAt', 'returnedAt', 'T'],
  ['firstDeliveredAt', 'firstDeliveredAt', 'T'],
  ['revenueDate', 'revenueDate', 'T'],
  ['revenueDateSource', 'revenueDateSource', 'v'],
  ['stockRestored', 'stockRestored', 'v'],
  ['customerId', 'customerId', 'v'],
  ['statusId', 'statusId', 'v'],
  ['subtotal', 'subtotal', 'd'],
  ['shippingCharge', 'shippingCharge', 'd'],
  ['discount', 'discount', 'd'],
  ['discountType', 'discountType', 'v'],
  ['autoDiscount', 'autoDiscount', 'd'],
  ['autoDiscountBreakdown', 'autoDiscountBreakdown', 'j'],
  ['total', 'total', 'd'],
  ['shippingAddress', 'shippingAddress', 'j'],
  ['billingAddress', 'billingAddress', 'j'],
  ['customerNotes', 'customerNotes', 'v'],
  ['officeNotes', 'officeNotes', 'v'],
  ['courierService', 'courierService', 'e'],
  ['courierConsignmentId', 'courierConsignmentId', 'v'],
  ['courierTrackingCode', 'courierTrackingCode', 'v'],
  ['courierStatus', 'courierStatus', 'v'],
  ['assignedToId', 'assignedToId', 'v'],
  ['assignedAt', 'assignedAt', 'T'],
  ['timeline', 'timeline', 'j'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
  ['guestName', 'guestName', 'v'],
  ['guestPhone', 'guestPhone', 'v'],
  ['secondaryPhone', 'secondaryPhone', 'v'],
  ['customerEmail', 'customerEmail', 'v'],
  ['customerPhone', 'customerPhone', 'v'],
  ['customerFirstName', 'customerFirstName', 'v'],
  ['customerLastName', 'customerLastName', 'v'],
  ['customerCity', 'customerCity', 'v'],
  ['customerState', 'customerState', 'v'],
  ['customerZip', 'customerZip', 'v'],
  ['customerCountry', 'customerCountry', 'v'],
  ['paymentOptionType', 'paymentOptionType', 'e'],
  ['source', 'source', 'e'],
  ['salesChannel', 'salesChannel', 'e'],
  ['sourcePlatform', 'sourcePlatform', 'v'],
  ['sourceType', 'sourceType', 'v'],
  ['sourceEntity', 'sourceEntity', 'v'],
  ['channel', 'channel', 'e'],
  ['channelEntity', 'channelEntity', 'v'],
  ['sourceSlug', 'sourceSlug', 'v'],
  ['acquisitionType', 'acquisitionType', 'e'],
  ['channelMappedAt', 'channelMappedAt', 'T'],
  ['posSessionId', 'posSessionId', 'v'],
  ['idempotencyKey', 'idempotencyKey', 'v'],
  ['paymentStatus', 'paymentStatus', 'e'],
  ['paymentProof', 'paymentProof', 'j'],
  ['partialAmount', 'partialAmount', 'D'],
  ['viewToken', 'viewToken', 'v'],
  ['trackingSessionId', 'trackingSessionId', 'v'],
  ['selectedShippingOptionId', 'selectedShippingOptionId', 'v'],
  ['shippingChargeOverridden', 'shippingChargeOverridden', 'v'],
  ['shippingCost', 'shippingCost', 'D'],
  ['shippingCostSource', 'shippingCostSource', 'v'],
  ['trashedAt', 'trashedAt', 'T'],
  ['exchangedCreditAmount', 'exchangedCreditAmount', 'D'],
  ['settlementStatus', 'settlementStatus', 'v'],
  ['settlementDelta', 'settlementDelta', 'D'],
  ['settlementSettledAt', 'settlementSettledAt', 'T'],
  ['ipAddress', 'ipAddress', 'v'],
  ['userAgent', 'userAgent', 'v'],
  ['attribution', 'attribution', 'j'],
  ['salesChannelType', 'salesChannelType', 'e'],
  ['showroomId', 'showroomId', 'v'],
  ['marketingChannel', 'marketingChannel', 'e'],
  ['storeId', 'storeId', 'v'],
  ['externalOrderId', 'externalOrderId', 'v'],
  ['ingestFlags', 'ingestFlags', 'v'],
  ['storeMetadata', 'storeMetadata', 'j'],
];

const ORDER_ITEM_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['productId', 'productId', 'v'],
  ['variantId', 'variantId', 'v'],
  ['comboId', 'comboId', 'v'],
  ['comboSelection', 'comboSelection', 'j'],
  ['customization', 'customization', 'j'],
  ['addonAmount', 'addonAmount', 'D'],
  ['addonCostAmount', 'addonCostAmount', 'D'],
  ['quantity', 'quantity', 'v'],
  ['price', 'price', 'd'],
  ['costSnapshot', 'costSnapshot', 'D'],
  ['costType', 'costType', 'v'],
  ['isManual', 'isManual', 'v'],
  ['manualName', 'manualName', 'v'],
  ['skuSnapshot', 'skuSnapshot', 'v'],
  ['managedStockReserved', 'managedStockReserved', 'v'],
  ['managedStockDeducted', 'managedStockDeducted', 'v'],
  ['sourceWarehouseId', 'sourceWarehouseId', 'v'],
  ['sourceOrderItemId', 'sourceOrderItemId', 'v'],
  ['createdAt', 'createdAt', 't'],
];

const ORDER_STATUS_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['color', 'color', 'v'],
  ['nextStatuses', 'nextStatuses', 'j'],
  ['isInitial', 'isInitial', 'v'],
  ['isFinal', 'isFinal', 'v'],
  ['sortOrder', 'sortOrder', 'v'],
  ['createdAt', 'createdAt', 't'],
];

/** Product select of the findById items include. */
const PRODUCT_SELECT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['sku', 'sku', 'v'],
  ['images', 'images', 'j'],
];

/** Variant select of the findById items include. */
const VARIANT_SELECT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['sku', 'sku', 'v'],
];

/** Combo select of the findById items include. */
const COMBO_SELECT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
];

/** Prisma-shaped preview row (service shaping stays shared). */
export interface RtnPreviewRow {
  id: string;
  displayId: string;
  createdAt: Date;
  returnedAt: Date | null;
  status: { name: string };
  _count: { items: number };
}

function mapPreviewRow(row: Row): RtnPreviewRow {
  return {
    id: row.id as string,
    displayId: row.displayId as string,
    createdAt: toDate(row.createdAt),
    returnedAt:
      row.returnedAt === null || row.returnedAt === undefined
        ? null
        : toDate(row.returnedAt),
    status: { name: row.statusName as string },
    _count: { items: Number(row.itemsCount ?? 0) },
  };
}

const PREVIEW_SQL =
  `SELECT o.id, o."displayId", ` +
  `(o."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(o."returnedAt" AT TIME ZONE 'UTC') AS "returnedAt", ` +
  `s.name AS "statusName", ` +
  `(SELECT count(*)::text FROM "OrderItem" oi ` +
  `WHERE oi.tenant_id = $1 AND oi."orderId" = o.id) AS "itemsCount" ` +
  `FROM "Order" o ` +
  `JOIN "OrderStatus" s ON s.id = o."statusId" AND s.tenant_id = $1 ` +
  `WHERE o.tenant_id = $1 AND o."returnOfOrderId" = $2`;

export class RtnDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Open RTN for an original (returnedAt IS NULL), newest first. */
  async findForOriginalOrder(
    tenantId: string,
    originalOrderId: string,
  ): Promise<RtnPreviewRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `${PREVIEW_SQL} AND o."returnedAt" IS NULL ` +
            `ORDER BY o."createdAt" DESC, o.id DESC LIMIT 1`,
          [tenantId, originalOrderId],
        );
        return rows.length > 0 ? mapPreviewRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** Every RTN for an original, newest first. */
  async findAllForOriginalOrder(
    tenantId: string,
    originalOrderId: string,
  ): Promise<RtnPreviewRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `${PREVIEW_SQL} ORDER BY o."createdAt" DESC, o.id DESC`,
          [tenantId, originalOrderId],
        );
        return rows.map(mapPreviewRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Full RTN detail: order scalars + status + returnOfOrder
   * (scalars + its status) + items (scalars + product/variant/
   * combo selects), items createdAt asc. Null when no such
   * tenant order (service throws the identical 404, incl. the
   * trashedAt check on the returned row).
   */
  async findById(tenantId: string, id: string): Promise<Row | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${colsSql('o', ORDER_SPEC)}, ` +
            `${colsSql('s', ORDER_STATUS_SPEC, 'status__')}, ` +
            `${colsSql('ro', ORDER_SPEC, 'returnOf__')}, ` +
            `${colsSql('rs', ORDER_STATUS_SPEC, 'returnStatus__')} ` +
            `FROM "Order" o ` +
            `LEFT JOIN "OrderStatus" s ON s.id = o."statusId" ` +
            `AND s.tenant_id = $1 ` +
            `LEFT JOIN "Order" ro ON ro.id = o."returnOfOrderId" ` +
            `AND ro.tenant_id = $1 ` +
            `LEFT JOIN "OrderStatus" rs ON rs.id = ro."statusId" ` +
            `AND rs.tenant_id = $1 ` +
            `WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        const row = rows[0];
        const itemRows = await tx.query(
          `SELECT ${colsSql('oi', ORDER_ITEM_SPEC)}, ` +
            `${colsSql('p', PRODUCT_SELECT_SPEC, 'product__')}, ` +
            `${colsSql('v', VARIANT_SELECT_SPEC, 'variant__')}, ` +
            `${colsSql('c', COMBO_SELECT_SPEC, 'combo__')} ` +
            `FROM "OrderItem" oi ` +
            `LEFT JOIN "Product" p ON p.id = oi."productId" ` +
            `AND p.tenant_id = $1 ` +
            `LEFT JOIN "ProductVariant" v ON v.id = oi."variantId" ` +
            `AND v.tenant_id = $1 ` +
            `LEFT JOIN "Combo" c ON c.id = oi."comboId" ` +
            `AND c.tenant_id = $1 ` +
            `WHERE oi.tenant_id = $1 AND oi."orderId" = $2 ` +
            `ORDER BY oi."createdAt" ASC, oi.id ASC`,
          [tenantId, id],
        );
        const returnOf = mapJoined(row, ORDER_SPEC, 'returnOf__');
        return {
          ...mapSpecRow(row, ORDER_SPEC),
          status: mapJoined(row, ORDER_STATUS_SPEC, 'status__'),
          returnOfOrder: returnOf
            ? {
                ...returnOf,
                status: mapJoined(row, ORDER_STATUS_SPEC, 'returnStatus__'),
              }
            : null,
          items: itemRows.map((item) => ({
            ...mapSpecRow(item, ORDER_ITEM_SPEC),
            product: mapJoined(item, PRODUCT_SELECT_SPEC, 'product__'),
            variant: mapJoined(item, VARIANT_SELECT_SPEC, 'variant__'),
            combo: mapJoined(item, COMBO_SELECT_SPEC, 'combo__'),
          })),
        };
      },
      READ_OPTIONS,
    );
  }
}
