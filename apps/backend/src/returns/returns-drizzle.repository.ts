import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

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
 * EXCLUDED (stay on Prisma, documented): ALL stock/money writes —
 * create/createInner (stock restore + order billing adjustments),
 * markReceived, restockReturn, restoreStockForReturn, markDamaged
 * (write-off), setReturnTransit, recordCourierParcelBack,
 * linkRefund, close, upsertCourierReturn, resolveCourierReturnOrder,
 * lockOrderReturnSignal, generateDisplayId(InTx), load (private
 * read inside write closures), orderItemsSnapshot +
 * findOpenStaffReturnWithItems (reads feeding create/exchange write
 * decisions — never split a write closure across pools).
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
    `SELECT id, "firstName", "lastName", email FROM "UserProfile" ` +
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
}
