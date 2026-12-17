import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import { isValidTransition } from './shipment-transitions';

/**
 * Drizzle read path for shipment (packet16-E, dual-path
 * flag-off, hr-schedule pattern). Pure reads only: findAll
 * (page + count) and findByOrderId, both with the Prisma
 * include shape { order: { ...order scalars, customer
 * { id, name, email, phone }, items: [{ ...item scalars,
 * product { id, name, images } | null }] } }.
 * Writes (packet20i, 'shipment.writes'): createOrUpdate —
 * status/config only (trackingNo/courier/status; no money/
 * stock/exactly-once/secret surface). The Prisma path's
 * order-existence + existing-shipment + transition pre-reads
 * fold into the SAME read-write tx as the upsert (never
 * split across pools); identical NotFound/BadRequest
 * messages. Upsert conflict target is ("orderId") — the
 * live unique is NOT tenant-scoped — so DO UPDATE carries
 * WHERE s.tenant_id = $1: a cross-tenant conflicting row is
 * never updated, RETURNING yields 0 rows, and coded P2002
 * surfaces exactly as Prisma's RLS-invisible create did.
 * FK race (order deleted mid-tx) 23503 -> coded P2003.
 * Undefined DTO fields are stripped by the service (both
 * paths): absent = DB default on insert / untouched on
 * update; explicit null binds NULL. id app-generated
 * (Prisma uuid() client-side); updatedAt bumped on update.
 * Deliberate strengthening vs Prisma: existing row is
 * SELECT ... FOR UPDATE, serialising transition checks.
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1):
 * $1 is the tenant id in every query/join (explicit
 * tenant_id = $1 defence in depth on top of withTenant RLS).
 * Parent-first bounded child queries (= ANY($ids::text[]),
 * never a relational deep join / deep-OFFSET JSON trap,
 * never N+1): shipments page -> orders (+customer LEFT JOIN
 * with its own tenant predicate, so a cross-tenant profile
 * reads null exactly as under Prisma RLS) -> items
 * (+product LEFT JOIN, same predicate). A shipment whose
 * order row is not visible to the tenant reads order: null
 * here; Prisma's required-relation include under RLS is a
 * golden-proof question (DEC-22) before flag-on.
 *
 * Shape traps (orders precedent): column specs below are
 * the Prisma scalar fields in model order (tenantId first,
 * as Prisma returns it; counts verified against
 * schema.prisma: Shipment 8, Order 82, OrderItem 22 — a
 * schema change to a covered model must update its spec in
 * the same change or the golden diff fails). Kinds: v
 * verbatim, d/D Decimal (non-null/nullable) pinned ::text
 * -> Prisma.Decimal exact, never float (money read-only,
 * no arithmetic here), t/T DateTime via AT TIME ZONE 'UTC'
 * (TIMESTAMP(3) wall-time-as-UTC on any host TZ), j Json
 * passthrough, e enum ::text. Search/courier contains is
 * ILIKE with %, _ and \ escaped (ESCAPE '\') so a term can
 * never widen the match — Prisma's contains leaves %/_ as
 * LIKE wildcards (deliberate literal-match deviation,
 * media/products precedent). Ordering mirrors Prisma
 * (createdAt DESC); id ASC only orders Prisma-unspecified
 * ties, likewise items id ASC.
 *
 * Failure contract: errors surface; no silent Prisma
 * fallback. Selection lives in ShipmentService via
 * ClosureFlagsService ('shipment.reads'); this repository
 * is flag-agnostic.
 */

type ColKind = 'v' | 'd' | 'D' | 't' | 'T' | 'j' | 'e';
type ColSpec = readonly [field: string, column: string, kind: ColKind];
type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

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

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function toPrismaDecimal(value: unknown): Prisma.Decimal {
  if (value instanceof Prisma.Decimal) return value;
  if (typeof value !== 'string') {
    throw new Error(
      `Expected DECIMAL wire value as string, got ${typeof value}; ` +
        'refusing to map money through a non-string value',
    );
  }
  return new Prisma.Decimal(value);
}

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

function mapSpecRow(
  row: Row,
  spec: readonly ColSpec[],
  prefix = '',
): Row {
  const out: Row = {};
  for (const [field, , kind] of spec) {
    const value = row[`${prefix}${field}`];
    if (kind === 'd') out[field] = toPrismaDecimal(value);
    else if (kind === 'D') {
      out[field] =
        value === null || value === undefined
          ? null
          : toPrismaDecimal(value);
    } else if (kind === 't') out[field] = toDate(value);
    else if (kind === 'T') {
      out[field] =
        value === null || value === undefined ? null : toDate(value);
    } else out[field] = value ?? null;
  }
  return out;
}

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

const SHIPMENT_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['trackingNo', 'trackingNo', 'v'],
  ['courier', 'courier', 'v'],
  ['status', 'status', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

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

const CUSTOMER_SELECT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['email', 'email', 'v'],
  ['phone', 'phone', 'v'],
];

const PRODUCT_SELECT_SPEC: ColSpec[] = [
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['images', 'images', 'j'],
];

export interface ShipmentListQuery {
  page: number;
  perPage: number;
  search?: string;
  courier?: string;
  status?: string;
}

export class ShipmentDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /** Hydrate shipment rows with order/customer/items/product. */
  private async hydrate(
    tx: Tx,
    tenantId: string,
    shipmentRows: Row[],
  ): Promise<Row[]> {
    const shipments = shipmentRows.map((row) =>
      mapSpecRow(row, SHIPMENT_SPEC),
    );
    if (shipments.length === 0) return shipments;
    const orderIds = shipments.map((s) => s.orderId as string);

    const orderRows = await tx.query(
      `SELECT ${colsSql('o', ORDER_SPEC)}, ` +
        `${colsSql('c', CUSTOMER_SELECT_SPEC, 'cust__')} ` +
        `FROM "Order" o ` +
        `LEFT JOIN "CustomerProfile" c ON c.id = o."customerId" ` +
        `AND c.tenant_id = $1 ` +
        `WHERE o.tenant_id = $1 AND o.id = ANY($2::text[])`,
      [tenantId, orderIds],
    );
    const itemRows = await tx.query(
      `SELECT ${colsSql('i', ORDER_ITEM_SPEC)}, ` +
        `${colsSql('p', PRODUCT_SELECT_SPEC, 'prod__')} ` +
        `FROM "OrderItem" i ` +
        `LEFT JOIN "Product" p ON p.id = i."productId" ` +
        `AND p.tenant_id = $1 ` +
        `WHERE i.tenant_id = $1 AND i."orderId" = ANY($2::text[]) ` +
        `ORDER BY i.id ASC`,
      [tenantId, orderIds],
    );

    const itemsByOrder = new Map<string, Row[]>();
    for (const row of itemRows) {
      const item = mapSpecRow(row, ORDER_ITEM_SPEC);
      item.product = mapJoined(row, PRODUCT_SELECT_SPEC, 'prod__');
      const list = itemsByOrder.get(item.orderId as string) ?? [];
      list.push(item);
      itemsByOrder.set(item.orderId as string, list);
    }
    const orderById = new Map<string, Row>();
    for (const row of orderRows) {
      const order = mapSpecRow(row, ORDER_SPEC);
      order.customer = mapJoined(row, CUSTOMER_SELECT_SPEC, 'cust__');
      order.items = itemsByOrder.get(order.id as string) ?? [];
      orderById.set(order.id as string, order);
    }
    for (const shipment of shipments) {
      shipment.order = orderById.get(shipment.orderId as string) ?? null;
    }
    return shipments;
  }

  /** findAll page + count in one read-only tx. */
  async findAllPage(
    tenantId: string,
    query: ShipmentListQuery,
  ): Promise<{ data: Row[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        const where = ['s.tenant_id = $1'];
        if (query.search) {
          const needle = bind(`%${escapeLikePattern(query.search)}%`);
          where.push(
            `(s."trackingNo" ILIKE ${needle} ESCAPE '\\' ` +
              `OR s."orderId" ILIKE ${needle} ESCAPE '\\')`,
          );
        }
        if (query.courier) {
          const needle = bind(`%${escapeLikePattern(query.courier)}%`);
          where.push(`s.courier ILIKE ${needle} ESCAPE '\\'`);
        }
        if (query.status) {
          where.push(`s.status = ${bind(query.status)}`);
        }
        const whereSql = where.join(' AND ');
        const rows = await tx.query(
          `SELECT ${colsSql('s', SHIPMENT_SPEC)} FROM "Shipment" s ` +
            `WHERE ${whereSql} ` +
            `ORDER BY s."createdAt" DESC, s.id ASC ` +
            `LIMIT ${bind(query.perPage)} ` +
            `OFFSET ${bind((query.page - 1) * query.perPage)}`,
          params,
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Shipment" s ` +
            `WHERE ${whereSql}`,
          params.slice(0, params.length - 2),
        );
        return {
          data: await this.hydrate(tx, tenantId, rows),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /** findByOrderId, or null when no shipment for the order. */
  async findByOrderId(
    tenantId: string,
    orderId: string,
  ): Promise<Row | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${colsSql('s', SHIPMENT_SPEC)} FROM "Shipment" s ` +
            `WHERE s.tenant_id = $1 AND s."orderId" = $2 LIMIT 1`,
          [tenantId, orderId],
        );
        if (rows.length === 0) return null;
        const [shipment] = await this.hydrate(tx, tenantId, rows);
        return shipment;
      },
      READ_OPTIONS,
    );
  }

  /**
   * createOrUpdate write leg (packet20i): order existence ->
   * existing shipment (FOR UPDATE) -> transition validation
   * -> upsert -> order-include hydrate, ONE read-write tx.
   * `input` is the service's undefined-stripped DTO; only
   * whitelisted columns are ever bound/set.
   */
  async createOrUpdate(
    tenantId: string,
    orderId: string,
    input: { trackingNo?: string | null; courier?: string | null; status?: string | null },
  ): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const orders = await tx.query(
          `SELECT o.id FROM "Order" o ` +
            `WHERE o.tenant_id = $1 AND o.id = $2 ` +
            `AND o."trashedAt" IS NULL LIMIT 1`,
          [tenantId, orderId],
        );
        if (orders.length === 0) {
          throw new NotFoundException('Order not found');
        }
        const existing = await tx.query(
          `SELECT s.id, s.status FROM "Shipment" s ` +
            `WHERE s.tenant_id = $1 AND s."orderId" = $2 ` +
            `LIMIT 1 FOR UPDATE`,
          [tenantId, orderId],
        );
        if (input.status && existing.length > 0) {
          const from = existing[0].status as string;
          if (!isValidTransition(from, input.status)) {
            throw new BadRequestException(
              `Cannot transition shipment from '${from}' to '${input.status}'`,
            );
          }
        }
        const fields: Array<['trackingNo' | 'courier' | 'status', string]> = [
          ['trackingNo', '"trackingNo"'],
          ['courier', 'courier'],
          ['status', 'status'],
        ];
        const params: unknown[] = [tenantId, randomUUID(), orderId];
        const insertCols = ['tenant_id', 'id', '"orderId"'];
        const insertVals = ['$1', '$2', '$3'];
        const sets: string[] = [];
        for (const [key, column] of fields) {
          if (input[key] !== undefined) {
            params.push(input[key]);
            insertCols.push(column);
            insertVals.push(`$${params.length}`);
            sets.push(`${column} = EXCLUDED.${column}`);
          }
        }
        insertCols.push('"createdAt"', '"updatedAt"');
        insertVals.push(NOW_UTC, NOW_UTC);
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        let rows: Row[];
        try {
          rows = await tx.query(
            `INSERT INTO "Shipment" AS s (${insertCols.join(', ')}) ` +
              `VALUES (${insertVals.join(', ')}) ` +
              `ON CONFLICT ("orderId") DO UPDATE ` +
              `SET ${sets.join(', ')} WHERE s.tenant_id = $1 ` +
              `RETURNING ${colsSql('s', SHIPMENT_SPEC)}`,
            params,
          );
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if (code === '23505') {
            throw codedError(
              'P2002',
              'Unique constraint failed (Shipment orderId)',
              err,
            );
          }
          if (code === '23503') {
            throw codedError(
              'P2003',
              'Foreign key constraint failed (Shipment orderId)',
              err,
            );
          }
          throw err;
        }
        if (rows.length === 0) {
          // Conflicting row owned by another tenant: DO UPDATE
          // WHERE filtered it out. Prisma parity = P2002.
          throw codedError(
            'P2002',
            'Unique constraint failed (Shipment orderId)',
          );
        }
        const [shipment] = await this.hydrate(tx, tenantId, rows);
        return shipment;
      },
      WRITE_OPTIONS,
    );
  }
}
