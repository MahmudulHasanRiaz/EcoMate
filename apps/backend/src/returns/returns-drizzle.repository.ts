import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  addMoney,
  divMoney,
  money,
  moneyToString,
  mulMoney,
  roundMoney,
  subMoney,
} from '../common/finance/money';
import { dhakaDateParts } from '../common/utils/dhaka-time';
import { hasCustomization } from '../customization/customization.types';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  assertNoCustomizedLines,
  assertNoManualLines,
  canonicalReturnKey,
  RETURN_ELIGIBLE_STATUSES,
  validateReturnItemsShape,
  type GuardReturnItem,
} from './return-guard';

/**
 * Drizzle read path for returns (packet15-G, dual-path flag-off,
 * suppliers pattern). Covers the safe pure reads:
 *   - list()  (Return list + receivedBy select + order{id,displayId,
 *              items{product/variant selects}} + count)
 *   - get()   (Return + receivedBy + order detail select incl.
 *              customer + items, + exchangeOrder{id,displayId} +
 *              refund full row, resolved best-effort as Prisma path)
 * Exact Prisma shape / key order on both paths.
 *
 * Packet20g writes ('returns.writes', flag-off): SAFE status /
 * courier-status / refund-link legs only — setReturnTransit (2),
 * recordCourierParcelBack (1), linkRefund (1, plain id, no FK),
 * close (1), markReceived's post-restock dispatch-status
 * updateMany (2; separate statement after the stock tx commits,
 * exactly as Prisma sequencing).
 *
 * Packet23-D harder money writes (flag-off, granular keys, never
 * extending coarse 'returns.writes'):
 *  - 'returns.create-adjust': standalone create() (NO caller tx)
 *    in ONE withTenant money tx — order row FOR UPDATE, shared
 *    guard eligibility + 60s duplicate re-checked inside the tx,
 *    ReturnCounter mint, Return insert, partial billing
 *    adjustments on the original order (shippingCharge/discount/
 *    total) with EXACT bignumber rounding-once HALF_UP 2dp
 *    (DEC-13/#32; Prisma float round2 path byte-identical flag
 *    OFF, 1.005-class divergence pinned), mark-original-delivered
 *    status leg, timeline append via jsonb || (entries carry
 *    type, never status='Delivered', so no recognition refresh —
 *    same as appendOrderTimeline on this path). Atomicity
 *    hardening vs Prisma: FULL/EXCHANGE no-adjustment creates
 *    also run in one tx (counter not burned on a late 400) and
 *    concurrent creates serialise on the order row.
 *  - 'returns.courier-upsert': upsertCourierReturn exactly-once
 *    (exchange-chain resolution + pg_advisory_xact_lock(hashtext)
 *    + link-first update / counter-minted create) in one tx.
 * PINNED to Prisma even flag-on: create() inside a caller's
 * Prisma tx (exchange leg — would split that closure),
 * restockReturn/restoreStockForReturn/markDamaged (stock
 * restore/write-off exactly-once), return-guard restore writes,
 * load() pre-reads, referral post-commit hook (service, both
 * paths).
 * 23505->P2002, 23503->P2003, missing-row update->P2025.
 *
 * SQL-first parameterized pure SQL, tenant_id = $1 on every table,
 * read-only withTenant tx. OrderItem.price / Refund.amount Decimal
 * ::text -> Prisma.Decimal exact, never float. TIMESTAMP(3)
 * AT TIME ZONE 'UTC'. Return.items Json passthrough (DbNull/JsonNull
 * preserved: SQL NULL -> null, jsonb 'null' -> null via pg parse —
 * same as Prisma Json read). ILIKE escapes % _ \. Nested items /
 * attributeValues: bound-array queries grouped in memory, id-ASC
 * pin inside Prisma's unspecified nested order.
 *
 * Errors surface, no silent fallback. 'returns.reads' default OFF
 * (fail-to-Prisma); golden proof (DEC-22) owed before enabling.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

// Coordinator registers 'returns.writes' + env companions in the
// packet20 integration (not touched here; cast goes away then).
const RETURNS_WRITES_KEY = 'returns.writes' as ClosureKey;

export function selectReturnsWrites(
  flags: ClosureFlagsService | undefined,
  repository: ReturnsDrizzleRepository | undefined,
): { repository: ReturnsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(RETURNS_WRITES_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "returns.writes" is enabled but DatabaseService is not ' +
        'wired into ReturnsModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;

// Coordinator registers 'returns.create-adjust' +
// 'returns.courier-upsert' + env companions in the packet23
// integration (not touched here; casts go away then). Granular
// keys: never extend coarse 'returns.writes'.
const RETURNS_CREATE_ADJUST_KEY = 'returns.create-adjust' as ClosureKey;
const RETURNS_COURIER_UPSERT_KEY = 'returns.courier-upsert' as ClosureKey;

export function selectReturnsCreateAdjust(
  flags: ClosureFlagsService | undefined,
  repository: ReturnsDrizzleRepository | undefined,
): { repository: ReturnsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(RETURNS_CREATE_ADJUST_KEY, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "returns.create-adjust" is enabled but DatabaseService ' +
        'is not wired into ReturnsModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export function selectReturnsCourierUpsert(
  flags: ClosureFlagsService | undefined,
  repository: ReturnsDrizzleRepository | undefined,
): { repository: ReturnsDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(RETURNS_COURIER_UPSERT_KEY, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "returns.courier-upsert" is enabled but DatabaseService ' +
        'is not wired into ReturnsModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export interface CreateReturnMoneyInput {
  orderId: string;
  type: string;
  items?: unknown[];
  reason?: string;
  source?: string;
  courier?: string;
  courierReturnId?: string;
  courierStatus?: string;
  exchangeOrderId?: string;
  shippingAdjustment?: number;
  discountAdjustment?: number;
  markOriginalDelivered?: boolean;
  performedBy?: string;
}

export interface CreateReturnOutcome {
  ret: Row;
  displayId: string;
  orderDisplayId: string | null;
  hasAdjustments: boolean;
  shippingAdjustment: number;
  discountAdjustment: number;
  markedDelivered: boolean | null;
}

export interface CourierUpsertInput {
  orderId: string;
  courier: string;
  courierReturnId?: string | null;
  courierStatus?: string | null;
  type?: string;
  reason?: string | null;
  createIfMissing?: boolean;
}

export interface CourierUpsertOutcome {
  ret: Row | null;
  created: boolean;
  warn: 'orphan' | 'exchange-no-leg' | 'partial' | null;
  displayId: string | null;
  orderDisplayId: string | null;
  effectiveOrderId: string | null;
  type: string;
}

function codedErrorRet(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowMappedRet(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505')
    throw codedErrorRet('P2002', 'Unique constraint failed (Return)', err);
  if (code === '23503')
    throw codedErrorRet('P2003', 'Foreign key constraint failed (Return)', err);
  throw err;
}

export interface ReturnWriteFields {
  status?: string;
  courierStatus?: string | null;
  refundId?: string;
}

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

function toDate(v: unknown): Date {
  return v instanceof Date ? v : new Date(v as string);
}
function dec(v: unknown): Prisma.Decimal {
  if (v instanceof Prisma.Decimal) return v;
  if (typeof v !== 'string')
    throw new Error(`Expected DECIMAL wire string, got ${typeof v}`);
  return new Prisma.Decimal(v);
}
export function escapeLike(v: string): string {
  return v.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const RETURN_COLS = (a: string) =>
  [
    `${a}.tenant_id AS "tenantId"`, `${a}.id`, `${a}."orderId"`,
    `${a}."displayId"`, `${a}.type::text AS type`,
    `${a}.status::text AS status`, `${a}.items`, `${a}.reason`,
    `${a}.source::text AS source`, `${a}.courier`, `${a}."createdBy"`,
    `${a}."courierReturnId"`, `${a}."courierStatus"`,
    `${a}."stockReconciled"`,
    `(${a}."stockReconciledAt" AT TIME ZONE 'UTC') AS "stockReconciledAt"`,
    `(${a}."receivedAt" AT TIME ZONE 'UTC') AS "receivedAt"`,
    `${a}."receivedById"`, `${a}."refundId"`, `${a}."exchangeOrderId"`,
    `(${a}."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    `(${a}."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  ].join(', ');

function mapReturn(r: Row): Row {
  return {
    tenantId: r.tenantId, id: r.id, orderId: r.orderId,
    displayId: r.displayId, type: r.type, status: r.status,
    items: r.items ?? null, reason: r.reason, source: r.source,
    courier: r.courier, createdBy: r.createdBy,
    courierReturnId: r.courierReturnId, courierStatus: r.courierStatus,
    stockReconciled: r.stockReconciled,
    stockReconciledAt:
      r.stockReconciledAt == null ? null : toDate(r.stockReconciledAt),
    receivedAt: r.receivedAt == null ? null : toDate(r.receivedAt),
    receivedById: r.receivedById, refundId: r.refundId,
    exchangeOrderId: r.exchangeOrderId,
    createdAt: toDate(r.createdAt), updatedAt: toDate(r.updatedAt),
  };
}

async function receivedByFor(
  tx: Tx,
  tenantId: string,
  ids: Array<string | null>,
): Promise<Map<string, Row>> {
  const unique = [...new Set(ids.filter(Boolean) as string[])];
  const map = new Map<string, Row>();
  if (unique.length === 0) return map;
  const rows = await tx.query(
    `SELECT id, "firstName", "lastName", email FROM "User" ` +
      `WHERE tenant_id = $1 AND id = ANY($2)`,
    [tenantId, unique],
  );
  for (const u of rows)
    map.set(u.id as string, {
      id: u.id, firstName: u.firstName, lastName: u.lastName, email: u.email,
    });
  return map;
}

/** orderId -> items[{productId,variantId,quantity,price,product,variant}] */
async function orderItemsFor(
  tx: Tx,
  tenantId: string,
  orderIds: string[],
): Promise<Map<string, Row[]>> {
  const byOrder = new Map<string, Row[]>();
  if (orderIds.length === 0) return byOrder;
  const rows = await tx.query(
    `SELECT oi."orderId", oi."productId", oi."variantId", oi.quantity, ` +
      `oi.price::text AS price, ` +
      `p.id AS "prod__id", p.name AS "prod__name", p.sku AS "prod__sku", p.images AS "prod__images", ` +
      `v.id AS "var__id", v.sku AS "var__sku", v.image AS "var__image", v.images AS "var__images" ` +
      `FROM "OrderItem" oi ` +
      `LEFT JOIN "Product" p ON p.id = oi."productId" AND p.tenant_id = $1 ` +
      `LEFT JOIN "ProductVariant" v ON v.id = oi."variantId" AND v.tenant_id = $1 ` +
      `WHERE oi.tenant_id = $1 AND oi."orderId" = ANY($2) ORDER BY oi.id ASC`,
    [tenantId, orderIds],
  );
  const variantIds = [
    ...new Set(rows.map((r) => r.variantId).filter(Boolean) as string[]),
  ];
  const avByVariant = new Map<string, Row[]>();
  if (variantIds.length) {
    const avRows = await tx.query(
      `SELECT pv."variantId", av.value, av."hexCode", a.name AS "attributeName" ` +
        `FROM "ProductVariantAttributeValue" pv ` +
        `JOIN "AttributeValue" av ON av.id = pv."attributeValueId" AND av.tenant_id = $1 ` +
        `JOIN "Attribute" a ON a.id = av."attributeId" AND a.tenant_id = $1 ` +
        `WHERE pv.tenant_id = $1 AND pv."variantId" = ANY($2) ORDER BY pv.id ASC`,
      [tenantId, variantIds],
    );
    for (const r of avRows) {
      const entry = {
        attributeValue: {
          value: r.value,
          hexCode: r.hexCode,
          attribute: { name: r.attributeName },
        },
      };
      const list = avByVariant.get(r.variantId as string);
      if (list) list.push(entry);
      else avByVariant.set(r.variantId as string, [entry]);
    }
  }
  for (const r of rows) {
    const item: Row = {
      productId: r.productId,
      variantId: r.variantId,
      quantity: r.quantity,
      price: dec(r.price),
      product:
        r.prod__id == null
          ? null
          : { id: r.prod__id, name: r.prod__name, sku: r.prod__sku, images: r.prod__images ?? null },
      variant:
        r.var__id == null
          ? null
          : {
              id: r.var__id, sku: r.var__sku, image: r.var__image,
              images: r.var__images ?? null,
              attributeValues: avByVariant.get(r.var__id as string) ?? [],
            },
    };
    const list = byOrder.get(r.orderId as string);
    if (list) list.push(item);
    else byOrder.set(r.orderId as string, [item]);
  }
  return byOrder;
}

export interface ReturnListFilters {
  orderId?: string;
  status?: string;
  type?: string;
  source?: string;
  courier?: string;
  dateFrom?: string;
  dateTo?: string;
  exchangeOrderId?: string;
  search?: string;
  page: number;
  limit: number;
}

export class ReturnsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async list(
    tenantId: string,
    f: ReturnListFilters,
  ): Promise<{ data: Row[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['r.tenant_id = $1'];
        const bind = (v: unknown) => {
          params.push(v);
          return `$${params.length}`;
        };
        if (f.orderId) where.push(`r."orderId" = ${bind(f.orderId)}`);
        if (f.status) where.push(`r.status::text = ${bind(f.status)}`);
        if (f.type) where.push(`r.type::text = ${bind(f.type)}`);
        if (f.source) where.push(`r.source::text = ${bind(f.source)}`);
        if (f.courier) where.push(`r.courier = ${bind(f.courier)}`);
        if (f.exchangeOrderId)
          where.push(`r."exchangeOrderId" = ${bind(f.exchangeOrderId)}`);
        // Prisma compares TIMESTAMP(3) wall-time; bind the same Date
        // instant as UTC wall-time text so host TZ cannot shift it.
        const wall = (iso: string) =>
          new Date(iso).toISOString().replace('T', ' ').replace('Z', '');
        if (f.dateFrom) where.push(`r."createdAt" >= ${bind(wall(f.dateFrom))}::timestamp`);
        if (f.dateTo) where.push(`r."createdAt" <= ${bind(wall(f.dateTo))}::timestamp`);
        if (f.search)
          where.push(
            `r."displayId" ILIKE ${bind(`%${escapeLike(f.search)}%`)} ESCAPE '\\'`,
          );
        const whereSql = where.join(' AND ');
        const rows = await tx.query(
          `SELECT ${RETURN_COLS('r')}, o.id AS "ord__id", o."displayId" AS "ord__displayId" ` +
            `FROM "Return" r ` +
            `LEFT JOIN "Order" o ON o.id = r."orderId" AND o.tenant_id = $1 ` +
            `WHERE ${whereSql} ORDER BY r."createdAt" DESC, r.id DESC ` +
            `LIMIT ${bind(f.limit)} OFFSET ${bind((f.page - 1) * f.limit)}`,
          params,
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Return" r WHERE ${whereSql}`,
          params.slice(0, params.length - 2),
        );
        const receivedBy = await receivedByFor(
          tx, tenantId, rows.map((r) => r.receivedById as string | null),
        );
        const items = await orderItemsFor(
          tx, tenantId, rows.map((r) => r.orderId as string),
        );
        const data = rows.map((r) => ({
          ...mapReturn(r),
          receivedBy: r.receivedById
            ? receivedBy.get(r.receivedById as string) ?? null
            : null,
          order:
            r.ord__id == null
              ? null
              : {
                  id: r.ord__id,
                  displayId: r.ord__displayId,
                  items: items.get(r.orderId as string) ?? [],
                },
        }));
        return { data, total: Number(countRows[0]?.total ?? 0) };
      },
      READ_OPTIONS,
    );
  }

  async get(tenantId: string, id: string): Promise<Row | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${RETURN_COLS('r')}, o.id AS "ord__id", o."displayId" AS "ord__displayId", ` +
            `o.kind::text AS "ord__kind", (o."createdAt" AT TIME ZONE 'UTC') AS "ord__createdAt", ` +
            `o."customerFirstName" AS "ord__customerFirstName", ` +
            `o."customerLastName" AS "ord__customerLastName", ` +
            `o."guestName" AS "ord__guestName", o."customerPhone" AS "ord__customerPhone", ` +
            `o."guestPhone" AS "ord__guestPhone", o."secondaryPhone" AS "ord__secondaryPhone", ` +
            `c.id AS "cust__id", c.name AS "cust__name", c.email AS "cust__email", c.phone AS "cust__phone" ` +
            `FROM "Return" r ` +
            `LEFT JOIN "Order" o ON o.id = r."orderId" AND o.tenant_id = $1 ` +
            `LEFT JOIN "CustomerProfile" c ON c.id = o."customerId" AND c.tenant_id = $1 ` +
            `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        const r = rows[0];
        const receivedBy = await receivedByFor(tx, tenantId, [
          r.receivedById as string | null,
        ]);
        const items = await orderItemsFor(tx, tenantId, [r.orderId as string]);

        let exchangeOrder: Row | null = null;
        if (r.exchangeOrderId) {
          const ex = await tx.query(
            `SELECT id, "displayId" FROM "Order" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, r.exchangeOrderId],
          );
          if (ex.length)
            exchangeOrder = { id: ex[0].id, displayId: ex[0].displayId };
        }
        let refund: Row | null = null;
        if (r.refundId) {
          const rf = await tx.query(
            `SELECT tenant_id AS "tenantId", id, "orderId", amount::text AS amount, ` +
              `reason, status, "processedBy", ` +
              `("processedAt" AT TIME ZONE 'UTC') AS "processedAt", notes, method, ` +
              `"exchangeOrderId", "sourcePaymentId", ` +
              `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
              `FROM "Refund" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, r.refundId],
          );
          if (rf.length) {
            const x = rf[0];
            refund = {
              tenantId: x.tenantId, id: x.id, orderId: x.orderId,
              amount: dec(x.amount), reason: x.reason, status: x.status,
              processedBy: x.processedBy,
              processedAt: x.processedAt == null ? null : toDate(x.processedAt),
              notes: x.notes, method: x.method,
              exchangeOrderId: x.exchangeOrderId,
              sourcePaymentId: x.sourcePaymentId,
              createdAt: toDate(x.createdAt), updatedAt: toDate(x.updatedAt),
            };
          }
        }

        return {
          ...mapReturn(r),
          receivedBy: r.receivedById
            ? receivedBy.get(r.receivedById as string) ?? null
            : null,
          order:
            r.ord__id == null
              ? null
              : {
                  id: r.ord__id,
                  displayId: r.ord__displayId,
                  kind: r.ord__kind,
                  createdAt: toDate(r.ord__createdAt),
                  customerFirstName: r.ord__customerFirstName,
                  customerLastName: r.ord__customerLastName,
                  guestName: r.ord__guestName,
                  customerPhone: r.ord__customerPhone,
                  guestPhone: r.ord__guestPhone,
                  secondaryPhone: r.ord__secondaryPhone,
                  customer:
                    r.cust__id == null
                      ? null
                      : {
                          id: r.cust__id, name: r.cust__name,
                          email: r.cust__email, phone: r.cust__phone,
                        },
                  items: items.get(r.orderId as string) ?? [],
                },
          exchangeOrder,
          refund,
        };
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet20g, 'returns.writes', flag-off) ──────────

  /** Whitelisted status/courierStatus/refundId update; full row. */
  async updateReturnFields(
    tenantId: string,
    id: string,
    fields: ReturnWriteFields,
  ): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, id];
        const sets: string[] = [];
        if (fields.status !== undefined) {
          params.push(fields.status);
          sets.push(`status = $${params.length}::"ReturnStatus"`);
        }
        if (fields.courierStatus !== undefined) {
          params.push(fields.courierStatus);
          sets.push(`"courierStatus" = $${params.length}`);
        }
        if (fields.refundId !== undefined) {
          params.push(fields.refundId);
          sets.push(`"refundId" = $${params.length}`);
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "Return" AS r SET ${sets.join(', ')} ` +
              `WHERE r.tenant_id = $1 AND r.id = $2 ` +
              `RETURNING ${RETURN_COLS('r')}`,
            params,
          );
          if (!rows.length)
            throw codedErrorRet('P2025', 'Record to update not found (Return)');
          return mapReturn(rows[0]);
        } catch (err) {
          rethrowMappedRet(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** markReceived dispatch-status updateMany; returns count. */
  async updateDispatchStatusForReturn(
    tenantId: string,
    orderId: string,
    courier: string | null,
    status: 'RETURNED' | 'PARTIAL',
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, orderId, status];
        let where = 'd.tenant_id = $1 AND d."orderId" = $2';
        if (courier) {
          params.push(courier);
          where += ` AND d.courier::text = $${params.length}`;
        }
        try {
          const rows = await tx.query(
            `UPDATE "Dispatch" AS d SET status = $3::"DispatchStatus", ` +
              `"updatedAt" = ${NOW_UTC} WHERE ${where} RETURNING d.id`,
            params,
          );
          return rows.length;
        } catch (err) {
          rethrowMappedRet(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  // ── Packet23-D money writes (flag-off) ─────────────────────

  private async mintReturnDisplayId(
    tx: Tx,
    tenantId: string,
  ): Promise<string> {
    const { year, month, day } = dhakaDateParts();
    const dateStr =
      `${String(year).slice(2)}${String(month).padStart(2, '0')}` +
      `${String(day).padStart(2, '0')}`;
    const rows = await tx.query(
      `INSERT INTO "ReturnCounter" AS c (tenant_id, date, seq) ` +
        `VALUES ($1, $2, 1) ` +
        `ON CONFLICT (tenant_id, date) DO UPDATE SET seq = c.seq + 1 ` +
        `RETURNING c.seq`,
      [tenantId, dateStr],
    );
    return `RTN-${dateStr}-${String(rows[0].seq).padStart(4, '0')}`;
  }

  /**
   * Standalone create() money closure ('returns.create-adjust').
   * Mirrors ReturnsService.createInner check order/messages;
   * exact bignumber replaces float round2 (pinned divergence).
   */
  async createReturn(
    tenantId: string,
    input: CreateReturnMoneyInput,
  ): Promise<CreateReturnOutcome> {
    const shippingAdjustment = input.shippingAdjustment ?? 0;
    const discountAdjustment = input.discountAdjustment ?? 0;
    const hasAdjustments =
      shippingAdjustment !== 0 || discountAdjustment !== 0;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const orderRows = await tx.query(
            `SELECT o.id, o."displayId", o."statusId", o."trashedAt", ` +
              `o.subtotal::text AS subtotal, ` +
              `o."shippingCharge"::text AS "shippingCharge", ` +
              `o.discount::text AS discount, o."discountType", ` +
              `s.name AS "statusName" ` +
              `FROM "Order" o ` +
              `LEFT JOIN "OrderStatus" s ON s.id = o."statusId" ` +
              `AND s.tenant_id = $1 ` +
              `WHERE o.tenant_id = $1 AND o.id = $2 FOR UPDATE OF o`,
            [tenantId, input.orderId],
          );
          const order = orderRows[0];
          if (!order || order.trashedAt) {
            throw new NotFoundException(`Order not found: ${input.orderId}`);
          }
          if (!['FULL', 'PARTIAL', 'EXCHANGE'].includes(input.type)) {
            throw new BadRequestException(
              `Invalid return type: ${input.type}`,
            );
          }
          const source = input.source ?? 'STAFF';
          if (!['STAFF', 'COURIER', 'EXCHANGE'].includes(source)) {
            throw new BadRequestException(
              `Invalid return source: ${input.source}`,
            );
          }
          if (source !== 'COURIER') {
            assertNoManualLines([], (input.items ?? []) as never[]);
          }
          const items = validateReturnItemsShape(input.items ?? []);
          const orderItems = await tx.query(
            `SELECT oi.quantity, oi."productId", oi."variantId", ` +
              `oi.customization, oi."isManual", oi."manualName", ` +
              `p.name AS "productName" ` +
              `FROM "OrderItem" oi ` +
              `LEFT JOIN "Product" p ON p.id = oi."productId" ` +
              `AND p.tenant_id = $1 ` +
              `WHERE oi.tenant_id = $1 AND oi."orderId" = $2 ` +
              `ORDER BY oi.id ASC`,
            [tenantId, input.orderId],
          );
          const guardItems = orderItems.map((r) => ({
            quantity: r.quantity,
            productId: r.productId,
            variantId: r.variantId,
            customization: r.customization,
            isManual: r.isManual,
            manualName: r.manualName,
            product:
              r.productName == null ? null : { name: r.productName },
          }));
          if (source !== 'COURIER') {
            assertNoCustomizedLines(
              guardItems as never[],
              items as never[],
              hasCustomization,
            );
            assertNoManualLines(guardItems as never[], items as never[]);
          }

          // Shared eligibility guard (assertReturnEligible parity).
          if (input.type !== 'EXCHANGE') {
            const statusName = order.statusName as string | null;
            if (!RETURN_ELIGIBLE_STATUSES.includes(statusName as string)) {
              throw new BadRequestException(
                `Order is not eligible for return (current: ${statusName ?? 'unknown'}). ` +
                  `Returns can only be created from ${RETURN_ELIGIBLE_STATUSES.join(', ')} orders.`,
              );
            }
            const active = await tx.query(
              `SELECT r.id, r."displayId", r.type::text AS type, r.items ` +
                `FROM "Return" r WHERE r.tenant_id = $1 ` +
                `AND r."orderId" = $2 AND r.status::text <> 'CLOSED' ` +
                `ORDER BY r."createdAt" DESC, r.id ASC`,
              [tenantId, input.orderId],
            );
            if (input.type === 'FULL' && active.length > 0) {
              throw new BadRequestException(
                `Order already has an active return ${active[0].displayId ?? active[0].id}; ` +
                  `close or cancel it first.`,
              );
            }
            if (input.type === 'PARTIAL') {
              const activeFull = active.find((r) => r.type === 'FULL');
              if (activeFull) {
                throw new BadRequestException(
                  `Order already has an active return ${activeFull.displayId ?? activeFull.id}; ` +
                    `close or cancel it first.`,
                );
              }
              if (items.length === 0) {
                throw new BadRequestException(
                  'Select at least one product to return.',
                );
              }
              const keyOf = (p: string, v?: string | null) =>
                `${p}::${v ?? ''}`;
              const orderedQty = new Map<string, number>();
              for (const line of guardItems) {
                if (!line.productId) continue;
                const k = keyOf(
                  line.productId as string,
                  line.variantId as string | null,
                );
                orderedQty.set(
                  k,
                  (orderedQty.get(k) ?? 0) + Number(line.quantity ?? 0),
                );
              }
              const returnedQty = new Map<string, number>();
              for (const row of active) {
                const rowItems = Array.isArray(row.items) ? row.items : [];
                for (const it of rowItems as GuardReturnItem[]) {
                  if (!it?.productId) continue;
                  const k = keyOf(it.productId, it.variantId ?? null);
                  returnedQty.set(
                    k,
                    (returnedQty.get(k) ?? 0) +
                      Math.max(0, Math.floor(Number(it.quantity ?? 0))),
                  );
                }
              }
              const fullyReturned =
                orderedQty.size > 0 &&
                [...orderedQty.entries()].every(
                  ([k, ordered]) => (returnedQty.get(k) ?? 0) >= ordered,
                );
              if (fullyReturned) {
                throw new BadRequestException('Nothing left to return.');
              }
              const names = new Map<string, string>();
              const nameRows = await tx.query(
                `SELECT id, name FROM "Product" ` +
                  `WHERE tenant_id = $1 AND id = ANY($2)`,
                [tenantId, items.map((i) => i.productId)],
              );
              for (const r of nameRows)
                if (r.id)
                  names.set(
                    r.id as string,
                    (r.name as string) ?? (r.id as string),
                  );
              for (const it of items) {
                const k = keyOf(it.productId, it.variantId ?? null);
                const left =
                  (orderedQty.get(k) ?? 0) - (returnedQty.get(k) ?? 0);
                if (it.quantity > left) {
                  throw new BadRequestException(
                    `Only ${Math.max(0, left)} left to return for ${names.get(it.productId) ?? it.productId}.`,
                  );
                }
              }
            }
          }

          // 60s duplicate guard, DB-clock window (parity).
          const recent = await tx.query(
            `SELECT r.id, r."displayId", r.type::text AS type, r.items, ` +
              `(r."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
              `FROM "Return" r WHERE r.tenant_id = $1 ` +
              `AND r."orderId" = $2 AND r.type::text = $3 ` +
              `AND r."createdAt" >= ${NOW_UTC} - INTERVAL '60 seconds' ` +
              `ORDER BY r."createdAt" DESC, r.id ASC`,
            [tenantId, input.orderId, input.type],
          );
          const wanted = canonicalReturnKey(input.orderId, input.type, items);
          for (const row of recent) {
            const rowItems = (
              Array.isArray(row.items) ? row.items : []
            ) as GuardReturnItem[];
            if (
              canonicalReturnKey(
                input.orderId,
                (row.type as string) ?? input.type,
                rowItems,
              ) === wanted
            ) {
              throw new ConflictException(
                `Duplicate return request — ${row.displayId ?? row.id} ` +
                  `with the same items was created less than a minute ago.`,
              );
            }
          }

          const displayId = await this.mintReturnDisplayId(tx, tenantId);

          // Exact-money partial adjustments (resolvePartialAdjustments
          // parity; adjustment inputs are DTO numbers — String()
          // shortest-repr into bignumber, stored fields exact ::text).
          const fmt = (v: string) => moneyToString(roundMoney(v));
          const signedFmt = (n: number) =>
            `${n > 0 ? '+' : ''}${fmt(String(n))}`;
          let adjustment: {
            newShipping: string;
            newDiscount: string;
            newTotal: string;
            entries: unknown[];
          } | null = null;
          if (hasAdjustments) {
            if (input.type !== 'PARTIAL') {
              throw new BadRequestException(
                'Billing adjustments are only supported on partial returns.',
              );
            }
            const shipping = order.shippingCharge as string;
            const discount = order.discount as string;
            const subtotal = order.subtotal as string;
            const discountType =
              order.discountType === 'percentage' ? 'percentage' : 'flat';
            const newShipping = roundMoney(
              addMoney(shipping, String(shippingAdjustment)),
            );
            const newDiscount = roundMoney(
              addMoney(discount, String(discountAdjustment)),
            );
            if (newShipping.isNegative()) {
              throw new BadRequestException(
                `Shipping charge cannot go below 0 — currently ${fmt(shipping)}, adjustment ${signedFmt(shippingAdjustment)} leaves ${fmt(newShipping.toString())}.`,
              );
            }
            if (newDiscount.isNegative()) {
              throw new BadRequestException(
                `Discount cannot go below 0 — currently ${fmt(discount)}, adjustment ${signedFmt(discountAdjustment)} leaves ${fmt(newDiscount.toString())}.`,
              );
            }
            const effectiveDiscount =
              discountType === 'percentage'
                ? divMoney(mulMoney(subtotal, newDiscount), '100')
                : newDiscount;
            const rawTotal = subMoney(
              addMoney(subtotal, newShipping),
              effectiveDiscount,
            );
            if (rawTotal.isNegative()) {
              throw new BadRequestException(
                `Order total cannot go negative — subtotal ${fmt(subtotal)} + shipping ${fmt(newShipping.toString())} − discount ${fmt(effectiveDiscount.toString())} = ${fmt(rawTotal.toString())}. Reduce the adjustments and try again.`,
              );
            }
            const by = input.performedBy ?? 'staff';
            const timestamp = new Date().toISOString();
            const entries: unknown[] = [];
            if (shippingAdjustment !== 0) {
              entries.push({
                type: 'shipping',
                visibility: 'public',
                timestamp,
                oldValue: Number(money(shipping).toString()),
                newValue: Number(newShipping.toString()),
                note: `Shipping charge ${signedFmt(shippingAdjustment)} by ${by} during partial return ${displayId}`,
                performedBy: by,
              });
            }
            if (discountAdjustment !== 0) {
              entries.push({
                type: 'discount',
                visibility: 'public',
                timestamp,
                oldValue: Number(money(discount).toString()),
                newValue: Number(newDiscount.toString()),
                ...(discountType === 'percentage' ? { discountType } : {}),
                note: `Discount ${signedFmt(discountAdjustment)} by ${by} during partial return ${displayId}`,
                performedBy: by,
              });
            }
            adjustment = {
              newShipping: newShipping.toString(),
              newDiscount: newDiscount.toString(),
              newTotal: roundMoney(rawTotal).toString(),
              entries,
            };
          }

          // Mark-original-delivered decision (parity).
          let decision: {
            entry: unknown;
            statusId?: string;
            markedDelivered: boolean;
          } | null = null;
          if (
            input.markOriginalDelivered !== undefined &&
            input.type !== 'PARTIAL'
          ) {
            throw new BadRequestException(
              'Marking the original order as delivered is only supported on partial returns.',
            );
          }
          if (input.type === 'PARTIAL') {
            const by = input.performedBy ?? 'staff';
            const timestamp = new Date().toISOString();
            const orderUnits = guardItems
              .filter((item) => !item.isManual)
              .reduce(
                (sum, item) => sum + (Number(item.quantity) || 0),
                0,
              );
            const returnUnits = (input.items ?? []).reduce(
              (sum: number, item) =>
                sum + (Number((item as GuardReturnItem)?.quantity) || 0),
              0,
            );
            const coversEveryItem =
              orderUnits > 0 && returnUnits >= orderUnits;
            if (coversEveryItem) {
              if (input.markOriginalDelivered === true) {
                throw new BadRequestException(
                  'This return covers all items — it cannot mark the original order as Delivered.',
                );
              }
              decision = {
                markedDelivered: false,
                entry: {
                  type: 'status',
                  visibility: 'public',
                  timestamp,
                  note: `Delivered-marking skipped — this return covers all items (partial return ${displayId} by ${by})`,
                  performedBy: by,
                },
              };
            } else if (!(input.markOriginalDelivered ?? true)) {
              decision = {
                markedDelivered: false,
                entry: {
                  type: 'status',
                  visibility: 'public',
                  timestamp,
                  note: `Order left for courier status updates on partial return ${displayId} by ${by}`,
                  performedBy: by,
                },
              };
            } else {
              const deliveredRows = await tx.query(
                `SELECT id FROM "OrderStatus" ` +
                  `WHERE tenant_id = $1 AND name = 'Delivered' ` +
                  `ORDER BY id ASC LIMIT 1`,
                [tenantId],
              );
              if (!deliveredRows.length) {
                throw new BadRequestException(
                  'Order status configuration is incomplete',
                );
              }
              const deliveredId = deliveredRows[0].id as string;
              decision = {
                markedDelivered: true,
                entry: {
                  type: 'status',
                  visibility: 'public',
                  timestamp,
                  oldValue: (order.statusName as string | null) ?? null,
                  newValue: 'Delivered',
                  note: `Original order marked Delivered on partial return ${displayId} by ${by}`,
                  performedBy: by,
                },
                ...(order.statusId !== deliveredId
                  ? { statusId: deliveredId }
                  : {}),
              };
            }
          }

          const inserted = await tx.query(
            `INSERT INTO "Return" AS r (tenant_id, id, "orderId", ` +
              `"displayId", type, status, items, reason, source, ` +
              `courier, "createdBy", "courierReturnId", "courierStatus", ` +
              `"exchangeOrderId", "createdAt", "updatedAt") VALUES ` +
              `($1, gen_random_uuid()::text, $2, $3, $4::"ReturnType", ` +
              `'REQUESTED'::"ReturnStatus", $5::jsonb, $6, ` +
              `$7::"ReturnSource", $8, $9, $10, $11, $12, ` +
              `${NOW_UTC}, ${NOW_UTC}) RETURNING ${RETURN_COLS('r')}`,
            [
              tenantId,
              input.orderId,
              displayId,
              input.type,
              JSON.stringify(items),
              input.reason ?? null,
              source,
              input.courier ?? null,
              input.performedBy ?? null,
              input.courierReturnId ?? null,
              input.courierStatus ?? null,
              input.exchangeOrderId ?? null,
            ],
          );
          const ret = mapReturn(inserted[0]);

          if (adjustment || decision?.statusId) {
            const params: unknown[] = [tenantId, input.orderId];
            const sets: string[] = [];
            if (adjustment) {
              params.push(
                adjustment.newShipping,
                adjustment.newDiscount,
                adjustment.newTotal,
              );
              sets.push(
                `"shippingCharge" = $${params.length - 2}::numeric`,
                `discount = $${params.length - 1}::numeric`,
                `total = $${params.length}::numeric`,
              );
            }
            if (decision?.statusId) {
              params.push(decision.statusId);
              sets.push(`"statusId" = $${params.length}`);
            }
            sets.push(`"updatedAt" = ${NOW_UTC}`);
            const updated = await tx.query(
              `UPDATE "Order" AS o SET ${sets.join(', ')} ` +
                `WHERE o.tenant_id = $1 AND o.id = $2 RETURNING o.id`,
              params,
            );
            if (!updated.length)
              throw codedErrorRet('P2025', 'Record to update not found (Order)');
          }
          const timelineEntries = [
            ...(adjustment?.entries ?? []),
            ...(decision ? [decision.entry] : []),
          ];
          if (timelineEntries.length) {
            await tx.query(
              `UPDATE "Order" AS o SET timeline = ` +
                `COALESCE(o.timeline, '[]'::jsonb) || $3::jsonb, ` +
                `"updatedAt" = ${NOW_UTC} ` +
                `WHERE o.tenant_id = $1 AND o.id = $2 RETURNING o.id`,
              [tenantId, input.orderId, JSON.stringify(timelineEntries)],
            );
          }
          return {
            ret,
            displayId,
            orderDisplayId: (order.displayId as string | null) ?? null,
            hasAdjustments,
            shippingAdjustment,
            discountAdjustment,
            markedDelivered: decision ? decision.markedDelivered : null,
          };
        } catch (err) {
          rethrowMappedRet(err);
        }
      },
      MONEY_OPTIONS,
    );
  }

  /**
   * Courier-signal exactly-once upsert ('returns.courier-upsert').
   * Mirrors upsertCourierReturn + resolveCourierReturnOrder;
   * warn/create logging stays in the service via the outcome.
   */
  async upsertCourierReturn(
    tenantId: string,
    input: CourierUpsertInput,
  ): Promise<CourierUpsertOutcome> {
    const type = input.type ?? 'FULL';
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const loadOrder = async (id: string) => {
            const rows = await tx.query(
              `SELECT id, "displayId", kind::text AS kind, ` +
                `"exchangeOfOrderId", "trashedAt" FROM "Order" ` +
                `WHERE tenant_id = $1 AND id = $2`,
              [tenantId, id],
            );
            return rows[0] ?? null;
          };
          const order = await loadOrder(input.orderId);
          if (!order || order.trashedAt) {
            throw new NotFoundException(`Order not found: ${input.orderId}`);
          }
          const orderDisplayId =
            (order.displayId as string | null) ?? null;
          let effectiveOrderId: string | null = null;
          let isExchangeSignal = false;
          if (order.kind !== 'EXCHANGE') {
            effectiveOrderId = order.id as string;
          } else {
            isExchangeSignal = true;
            const seen = new Set<string>([order.id as string]);
            let current: Row = order;
            for (let hops = 0; hops < 5; hops += 1) {
              const sourceId = current.exchangeOfOrderId as
                | string
                | null
                | undefined;
              if (!sourceId || seen.has(sourceId)) break;
              seen.add(sourceId);
              const sourceOrder = await loadOrder(sourceId);
              if (!sourceOrder || sourceOrder.trashedAt) break;
              if (sourceOrder.kind !== 'EXCHANGE') {
                effectiveOrderId = sourceOrder.id as string;
                break;
              }
              current = sourceOrder;
            }
          }
          if (!effectiveOrderId) {
            return {
              ret: null,
              created: false,
              warn: 'orphan' as const,
              displayId: null,
              orderDisplayId,
              effectiveOrderId: null,
              type,
            };
          }
          const createIfMissing =
            !isExchangeSignal &&
            type !== 'PARTIAL' &&
            input.createIfMissing !== false;

          await tx.query(
            `SELECT pg_advisory_xact_lock(hashtext($1))`,
            [effectiveOrderId],
          );
          const existingRows = await tx.query(
            `SELECT ${RETURN_COLS('r')} FROM "Return" r ` +
              `WHERE r.tenant_id = $1 AND r."orderId" = $2 ` +
              `AND r.status::text <> 'CLOSED' ` +
              `ORDER BY r."createdAt" DESC, r.id ASC LIMIT 1`,
            [tenantId, effectiveOrderId],
          );
          if (existingRows.length) {
            const existing = mapReturn(existingRows[0]);
            const params: unknown[] = [tenantId, existing.id];
            const sets: string[] = [];
            const setField = (col: string, value: unknown) => {
              params.push(value);
              sets.push(`"${col}" = $${params.length}`);
            };
            if (
              input.courierStatus &&
              input.courierStatus !== existing.courierStatus
            )
              setField('courierStatus', input.courierStatus);
            if (!existing.courierReturnId && input.courierReturnId)
              setField('courierReturnId', input.courierReturnId);
            if (!existing.courier && input.courier)
              setField('courier', input.courier);
            if (input.reason && !existing.reason)
              setField('reason', input.reason);
            if (!sets.length) {
              return {
                ret: existing,
                created: false,
                warn: null,
                displayId: existing.displayId as string,
                orderDisplayId,
                effectiveOrderId,
                type,
              };
            }
            sets.push(`"updatedAt" = ${NOW_UTC}`);
            const updated = await tx.query(
              `UPDATE "Return" AS r SET ${sets.join(', ')} ` +
                `WHERE r.tenant_id = $1 AND r.id = $2 ` +
                `RETURNING ${RETURN_COLS('r')}`,
              params,
            );
            if (!updated.length)
              throw codedErrorRet('P2025', 'Record to update not found (Return)');
            const ret = mapReturn(updated[0]);
            return {
              ret,
              created: false,
              warn: null,
              displayId: ret.displayId as string,
              orderDisplayId,
              effectiveOrderId,
              type,
            };
          }
          if (!createIfMissing) {
            return {
              ret: null,
              created: false,
              warn: isExchangeSignal
                ? ('exchange-no-leg' as const)
                : type === 'PARTIAL'
                  ? ('partial' as const)
                  : null,
              displayId: null,
              orderDisplayId,
              effectiveOrderId,
              type,
            };
          }
          const displayId = await this.mintReturnDisplayId(tx, tenantId);
          const inserted = await tx.query(
            `INSERT INTO "Return" AS r (tenant_id, id, "orderId", ` +
              `"displayId", type, status, items, courier, ` +
              `"courierReturnId", "courierStatus", reason, source, ` +
              `"createdAt", "updatedAt") VALUES ` +
              `($1, gen_random_uuid()::text, $2, $3, $4::"ReturnType", ` +
              `'REQUESTED'::"ReturnStatus", '[]'::jsonb, $5, $6, $7, $8, ` +
              `'COURIER'::"ReturnSource", ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${RETURN_COLS('r')}`,
            [
              tenantId,
              effectiveOrderId,
              displayId,
              type,
              input.courier,
              input.courierReturnId ?? null,
              input.courierStatus ?? null,
              input.reason ?? null,
            ],
          );
          return {
            ret: mapReturn(inserted[0]),
            created: true,
            warn: null,
            displayId,
            orderDisplayId,
            effectiveOrderId,
            type,
          };
        } catch (err) {
          rethrowMappedRet(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
