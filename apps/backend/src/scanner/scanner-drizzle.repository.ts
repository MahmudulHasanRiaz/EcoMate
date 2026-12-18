import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { escapeLikePattern } from '../packing/packing-drizzle.repository';

/**
 * Drizzle read path for the generic scanner resolver (packet12-C,
 * dual-path flag-off, pos pattern). READ-ONLY — 3 Prisma sites in
 * resolveScanIdentifier: orderStatus list, order by displayId
 * (+status, items, dispatches), dispatch candidates
 * (+order/status/items).
 *
 * Packet20d write census: scanner owns ZERO direct writes, so
 * no 'scanner.writes' closure is minted. Every execute()
 * delegates to the domain service that owns the write closure
 * (handed-over -> DispatchService.updateStatus, order-status ->
 * OrdersService.updateStatus, return -> RtnService.
 * finalizeDispatchReturn, return-receive -> ReturnsService.restoreStockForReturn (stock),
 * sticker-print -> no mutation); those writes convert (or stay
 * PINNED money/stock) under their own modules' closures, never
 * split through the scanner.
 *
 * Wiring rule: only resolve() entry points pass the Drizzle
 * handle; every execute() path keeps calling the resolver on
 * Prisma, so no claim/lock/exactly-once read inside a write
 * closure (handed-over, order-status, return, return-receive,
 * sticker-print executes; linked-return-candidates loader;
 * enrichDispatches) changes pool. Those stay Prisma for their
 * own closures.
 *
 * SQL-first: parameterized pure SQL, tenant_id = $1 explicit on
 * every query/join plus withTenant RLS GUC. Includes assembled
 * parent-first with IN lists. Only fields toOrderPreview /
 * toDispatchPreview / orderItemPreview consume are selected
 * (order total ::text -> Number at map time exactly as the
 * preview does Number(o.total); item price ::text likewise);
 * no secret/credential column. Enums ::text. ILIKE escaped
 * % _ \ for equals/contains insensitive. Deliberate
 * stabilisations: id tiebreakers where Prisma order was
 * unspecified (status list, items, attribute values).
 * Failure contract: errors surface; flag-off is the rollback.
 */

type Row = Record<string, any>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export function selectScannerReads(
  flags: ClosureFlagsService | undefined,
  repository: ScannerDrizzleRepository | undefined,
): { repository: ScannerDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('scanner.reads', tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "scanner.reads" is enabled but DatabaseService is not wired ' +
        'into ScannerModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export type ScannerReadsHandle = {
  repository: ScannerDrizzleRepository;
  tenantId: string;
};

const ORDER_COLS =
  `o.id, o."displayId", o.kind::text AS kind, o.total::text AS total, ` +
  `o."customerFirstName", o."customerLastName", o."customerPhone", ` +
  `o."guestName", o."guestPhone", ` +
  `os.id AS "status__id", os.name AS "status__name", ` +
  `os."nextStatuses" AS "status__nextStatuses"`;

const ORDER_JOINS = `LEFT JOIN "OrderStatus" os ON os.id = o."statusId" AND os.tenant_id = $1`;

function orderShape(r: Row): Row {
  return {
    id: r.id,
    displayId: r.displayId,
    kind: r.kind,
    total: r.total,
    customerFirstName: r.customerFirstName,
    customerLastName: r.customerLastName,
    customerPhone: r.customerPhone,
    guestName: r.guestName,
    guestPhone: r.guestPhone,
    status:
      r['status__id'] == null
        ? null
        : {
            id: r['status__id'],
            name: r['status__name'],
            nextStatuses: r['status__nextStatuses'],
          },
    items: [] as Row[],
  };
}

const DISPATCH_COLS =
  `d.id, d.courier::text AS courier, d."consignmentId", ` +
  `d."trackingCode", d.status::text AS status, d."orderId"`;

export class ScannerDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Attach ORDER_ITEM_SELECT-shaped items to order shapes in-place. */
  private async attachItems(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> },
    tenantId: string,
    orders: Row[],
  ): Promise<void> {
    if (!orders.length) return;
    const items = await tx.query(
      `SELECT id, "orderId", quantity, "productId", "variantId", ` +
        `price::text AS price FROM "OrderItem" ` +
        `WHERE tenant_id = $1 AND "orderId" = ANY($2) ` +
        `ORDER BY "createdAt" ASC, id ASC`,
      [tenantId, orders.map((o) => o.id)],
    );
    const productIds = [
      ...new Set(items.map((i) => i.productId).filter(Boolean)),
    ] as string[];
    const variantIds = [
      ...new Set(items.map((i) => i.variantId).filter(Boolean)),
    ] as string[];
    const products = productIds.length
      ? await tx.query(
          `SELECT id, name, sku, images FROM "Product" ` +
            `WHERE tenant_id = $1 AND id = ANY($2)`,
          [tenantId, productIds],
        )
      : [];
    const productById = new Map(products.map((p) => [p.id, p]));
    const variants = variantIds.length
      ? await tx.query(
          `SELECT id, sku, image, images, "productId" ` +
            `FROM "ProductVariant" WHERE tenant_id = $1 AND id = ANY($2)`,
          [tenantId, variantIds],
        )
      : [];
    const variantById = new Map(variants.map((v) => [v.id, v]));
    const missing = [
      ...new Set(
        variants
          .map((v) => v.productId as string)
          .filter((id) => id && !productById.has(id)),
      ),
    ];
    if (missing.length) {
      const extra = await tx.query(
        `SELECT id, name, sku, images FROM "Product" ` +
          `WHERE tenant_id = $1 AND id = ANY($2)`,
        [tenantId, missing],
      );
      for (const p of extra) productById.set(p.id, p);
    }
    const attrRows = variantIds.length
      ? await tx.query(
          `SELECT pvav."variantId" AS "variantId", av.value AS value, ` +
            `av."hexCode" AS "hexCode", a.name AS "attributeName" ` +
            `FROM "ProductVariantAttributeValue" pvav ` +
            `JOIN "AttributeValue" av ON av.id = pvav."attributeValueId" ` +
            `AND av.tenant_id = $1 ` +
            `JOIN "Attribute" a ON a.id = av."attributeId" ` +
            `AND a.tenant_id = $1 ` +
            `WHERE pvav.tenant_id = $1 AND pvav."variantId" = ANY($2) ` +
            `ORDER BY pvav.id ASC`,
          [tenantId, variantIds],
        )
      : [];
    const attrsByVariant = new Map<string, Row[]>();
    for (const r of attrRows) {
      const list = attrsByVariant.get(r.variantId) ?? [];
      list.push({
        attributeValue: {
          value: r.value,
          hexCode: r.hexCode,
          attribute: { name: r.attributeName },
        },
      });
      attrsByVariant.set(r.variantId, list);
    }
    const ordersById = new Map<string, Row[]>();
    for (const o of orders) {
      const list = ordersById.get(o.id) ?? [];
      list.push(o);
      ordersById.set(o.id, list);
    }
    for (const i of items) {
      const targets = ordersById.get(i.orderId);
      if (!targets) continue;
      const product = i.productId ? productById.get(i.productId) : undefined;
      const variant = i.variantId ? variantById.get(i.variantId) : undefined;
      const variantProduct = variant
        ? productById.get(variant.productId)
        : undefined;
      const itemShape = {
        quantity: i.quantity,
        productId: i.productId,
        variantId: i.variantId,
        price: i.price,
        product: product
          ? {
              id: product.id,
              name: product.name,
              sku: product.sku,
              images: product.images,
            }
          : null,
        variant: variant
          ? {
              id: variant.id,
              sku: variant.sku,
              image: variant.image,
              images: variant.images,
              productId: variant.productId,
              product: variantProduct
                ? { id: variantProduct.id, name: variantProduct.name }
                : null,
              attributeValues: attrsByVariant.get(variant.id) ?? [],
            }
          : null,
      };
      for (const order of targets) order.items.push(itemShape);
    }
  }

  async statusMap(tenantId: string): Promise<Map<string, string>> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, name FROM "OrderStatus" WHERE tenant_id = $1 ` +
            `ORDER BY id ASC`,
          [tenantId],
        );
        return new Map(rows.map((r) => [r.id as string, r.name as string]));
      },
      READ_OPTIONS,
    );
  }

  /** Order-number branch: order + status + items + dispatches. */
  async orderByDisplayId(tenantId: string, identifier: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${ORDER_COLS} FROM "Order" o ${ORDER_JOINS} ` +
            `WHERE o.tenant_id = $1 ` +
            `AND o."displayId" ILIKE $2 ESCAPE '\\' ` +
            `ORDER BY o.id ASC LIMIT 1`,
          [tenantId, escapeLikePattern(identifier)],
        );
        if (!rows[0]) return null;
        const order = orderShape(rows[0]);
        await this.attachItems(tx, tenantId, [order]);
        const dispatches = await tx.query(
          `SELECT ${DISPATCH_COLS} FROM "Dispatch" d ` +
            `WHERE d.tenant_id = $1 AND d."orderId" = $2 ` +
            `ORDER BY d."createdAt" DESC, d.id ASC`,
          [tenantId, order.id],
        );
        // toDispatchPreview reads d.order facts; Prisma include here
        // fetched dispatches WITHOUT order, so preview facts came
        // from undefined (Guest/''/0). Preserve that exact shape:
        // do not attach order.
        return { ...order, dispatches };
      },
      READ_OPTIONS,
    );
  }

  /** Dispatch-identifier branch: candidates + order/status/items. */
  async dispatchCandidates(tenantId: string, identifier: string, core: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const exact = escapeLikePattern(identifier);
        const params: unknown[] = [tenantId, exact];
        let coreSql = '';
        if (core.length >= 6) {
          params.push(`%${escapeLikePattern(core)}%`);
          coreSql =
            ` OR d."consignmentId" ILIKE $3 ESCAPE '\\' ` +
            `OR d."trackingCode" ILIKE $3 ESCAPE '\\'`;
        }
        const rows = await tx.query(
          `SELECT ${DISPATCH_COLS}, ` +
            `o.id AS "order__id", o."displayId" AS "order__displayId", ` +
            `o.kind::text AS "order__kind", o.total::text AS "order__total", ` +
            `o."customerFirstName" AS "order__customerFirstName", ` +
            `o."customerLastName" AS "order__customerLastName", ` +
            `o."customerPhone" AS "order__customerPhone", ` +
            `o."guestName" AS "order__guestName", ` +
            `o."guestPhone" AS "order__guestPhone", ` +
            `os.id AS "order__status__id", ` +
            `os.name AS "order__status__name", ` +
            `os."nextStatuses" AS "order__status__nextStatuses" ` +
            `FROM "Dispatch" d ` +
            `LEFT JOIN "Order" o ON o.id = d."orderId" AND o.tenant_id = $1 ` +
            `LEFT JOIN "OrderStatus" os ON os.id = o."statusId" ` +
            `AND os.tenant_id = $1 ` +
            `WHERE d.tenant_id = $1 AND (` +
            `d."consignmentId" ILIKE $2 ESCAPE '\\' ` +
            `OR d."trackingCode" ILIKE $2 ESCAPE '\\'${coreSql}) ` +
            `ORDER BY d."createdAt" ASC, d.id ASC LIMIT 20`,
          params,
        );
        const dispatches = rows.map((r) => ({
          id: r.id,
          courier: r.courier,
          consignmentId: r.consignmentId,
          trackingCode: r.trackingCode,
          status: r.status,
          orderId: r.orderId,
          order:
            r['order__id'] == null
              ? null
              : orderShape({
                  id: r['order__id'],
                  displayId: r['order__displayId'],
                  kind: r['order__kind'],
                  total: r['order__total'],
                  customerFirstName: r['order__customerFirstName'],
                  customerLastName: r['order__customerLastName'],
                  customerPhone: r['order__customerPhone'],
                  guestName: r['order__guestName'],
                  guestPhone: r['order__guestPhone'],
                  status__id: r['order__status__id'],
                  status__name: r['order__status__name'],
                  status__nextStatuses: r['order__status__nextStatuses'],
                }),
        }));
        const orders = dispatches.map((d) => d.order).filter(Boolean) as Row[];
        // Same order may repeat across dispatches; attach once per
        // distinct shape object (items are per-object arrays).
        await this.attachItems(tx, tenantId, orders);
        return dispatches;
      },
      READ_OPTIONS,
    );
  }
}
