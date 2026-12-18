import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../../database/flags';
import { getTenantContext } from '../../tenancy/tenant-context';

/**
 * Packet37-C 'scanner.linked-return-candidates' (proposed key,
 * flag OFF, coordinator registers + env companions): whole-op
 * read closure for loadLinkedReturnCandidates /
 * loadReturnCandidatesForScannedOrder — active Return rows,
 * exchange-order children (+status name, item previews),
 * coverage order items, product/variant catalog lookups, and
 * the scanned/parent order pointers. ONE read-only withTenant
 * snapshot (Prisma issued the same reads untransacted in
 * parallel rounds; same rows, same shared shaping in
 * linked-return-candidates.ts).
 *
 * SQL-first parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 on every table/join. Item price ::text ->
 * Prisma.Decimal exact (preview Number() shaping unchanged on
 * both paths). Enums ::text. Id tiebreakers only inside
 * previously unspecified order (createdAt ties).
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export interface LinkedBundle {
  returns: Record<string, any>[];
  exchanges: Record<string, any>[];
  order: Record<string, any> | null;
  products: Record<string, any>[];
  variants: Record<string, any>[];
}

export interface ScannedBundle {
  scanned: Record<string, any> | null;
  direct: LinkedBundle;
  parent: Record<string, any> | null;
  parentCandidates: LinkedBundle | null;
}

const ITEM_COLS =
  `i."orderId" AS "_orderId", i.quantity, i."productId", i."variantId", ` +
  `i.price::text AS price, ` +
  `p.id AS "p_id", p.name AS "p_name", p.sku AS "p_sku", p.images AS "p_images", ` +
  `v.id AS "v_id", v.sku AS "v_sku", v.image AS "v_image", v.images AS "v_images", ` +
  `vp.id AS "vp_id", vp.name AS "vp_name"`;

const ITEM_JOINS =
  `FROM "OrderItem" i ` +
  `LEFT JOIN "Product" p ON p.id = i."productId" AND p.tenant_id = $1 ` +
  `LEFT JOIN "ProductVariant" v ON v.id = i."variantId" AND v.tenant_id = $1 ` +
  `LEFT JOIN "Product" vp ON vp.id = v."productId" AND vp.tenant_id = $1 `;

function shapeItem(r: Row, attributeValues: Map<string, any[]>): any {
  return {
    quantity: r.quantity,
    productId: r.productId,
    variantId: r.variantId,
    price: new Prisma.Decimal(r.price as string),
    product:
      r.p_id === null || r.p_id === undefined
        ? null
        : { id: r.p_id, name: r.p_name, sku: r.p_sku, images: r.p_images },
    variant:
      r.v_id === null || r.v_id === undefined
        ? null
        : {
            id: r.v_id,
            sku: r.v_sku,
            image: r.v_image,
            images: r.v_images,
            product:
              r.vp_id === null || r.vp_id === undefined
                ? null
                : { id: r.vp_id, name: r.vp_name },
            attributeValues: attributeValues.get(r.v_id as string) ?? [],
          },
  };
}

async function attributeValuesFor(
  tx: Tx,
  tenantId: string,
  variantIds: string[],
): Promise<Map<string, any[]>> {
  const map = new Map<string, any[]>();
  if (variantIds.length === 0) return map;
  const rows = await tx.query(
    `SELECT pvav."variantId" AS "_variantId", av.value, av."hexCode", ` +
      `a.name AS "attributeName" ` +
      `FROM "ProductVariantAttributeValue" pvav ` +
      `JOIN "AttributeValue" av ON av.id = pvav."attributeValueId" ` +
      `AND av.tenant_id = $1 ` +
      `JOIN "Attribute" a ON a.id = av."attributeId" AND a.tenant_id = $1 ` +
      `WHERE pvav.tenant_id = $1 AND pvav."variantId" = ANY($2) ` +
      `ORDER BY pvav.id ASC`,
    [tenantId, variantIds],
  );
  for (const r of rows) {
    const list = map.get(r._variantId as string) ?? [];
    list.push({
      attributeValue: {
        value: r.value,
        hexCode: r.hexCode,
        attribute: { name: r.attributeName },
      },
    });
    map.set(r._variantId as string, list);
  }
  return map;
}

async function itemsForOrders(
  tx: Tx,
  tenantId: string,
  orderIds: string[],
): Promise<Map<string, any[]>> {
  const map = new Map<string, any[]>();
  if (orderIds.length === 0) return map;
  const rows = await tx.query(
    `SELECT ${ITEM_COLS} ${ITEM_JOINS}` +
      `WHERE i.tenant_id = $1 AND i."orderId" = ANY($2) ` +
      `ORDER BY i."createdAt" ASC, i.id ASC`,
    [tenantId, orderIds],
  );
  const variantIds = [
    ...new Set(rows.map((r) => r.v_id).filter(Boolean) as string[]),
  ];
  const avs = await attributeValuesFor(tx, tenantId, variantIds);
  for (const r of rows) {
    const list = map.get(r._orderId as string) ?? [];
    list.push(shapeItem(r, avs));
    map.set(r._orderId as string, list);
  }
  return map;
}

async function linkedBundle(
  tx: Tx,
  tenantId: string,
  orderId: string,
): Promise<LinkedBundle> {
  const returnRows = await tx.query(
    `SELECT id, "orderId", "displayId", type::text AS type, ` +
      `status::text AS status, items, "stockReconciled", ` +
      `"exchangeOrderId" FROM "Return" ` +
      `WHERE tenant_id = $1 AND "orderId" = $2 ` +
      `AND status::text <> 'CLOSED' ` +
      `ORDER BY "createdAt" DESC, id DESC`,
    [tenantId, orderId],
  );
  const exchangeRows = await tx.query(
    `SELECT o.id, o."displayId", s.name AS "statusName" ` +
      `FROM "Order" o ` +
      `LEFT JOIN "OrderStatus" s ON s.id = o."statusId" ` +
      `AND s.tenant_id = $1 ` +
      `WHERE o.tenant_id = $1 AND o."exchangeOfOrderId" = $2 ` +
      `AND o."trashedAt" IS NULL ` +
      `ORDER BY o."createdAt" ASC, o.id ASC`,
    [tenantId, orderId],
  );
  const orderRows = await tx.query(
    `SELECT id, "displayId" FROM "Order" ` +
      `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
    [tenantId, orderId],
  );
  const itemOrderIds = [
    ...exchangeRows.map((r) => r.id as string),
    ...(orderRows[0] ? [orderId] : []),
  ];
  const items = await itemsForOrders(tx, tenantId, itemOrderIds);

  const productIds = new Set<string>();
  const variantIds = new Set<string>();
  for (const r of returnRows) {
    for (const it of Array.isArray(r.items) ? (r.items as any[]) : []) {
      if (it?.productId) productIds.add(it.productId);
      if (it?.variantId) variantIds.add(it.variantId);
    }
  }
  let products: Record<string, any>[] = [];
  let variants: Record<string, any>[] = [];
  if (returnRows.length > 0 && productIds.size > 0) {
    products = await tx.query(
      `SELECT id, name, sku, images FROM "Product" ` +
        `WHERE tenant_id = $1 AND id = ANY($2)`,
      [tenantId, [...productIds]],
    );
  }
  if (returnRows.length > 0 && variantIds.size > 0) {
    const vRows = await tx.query(
      `SELECT v.id, v.sku, v.image, v.images, ` +
        `p.id AS "p_id", p.name AS "p_name", p.images AS "p_images" ` +
        `FROM "ProductVariant" v ` +
        `LEFT JOIN "Product" p ON p.id = v."productId" ` +
        `AND p.tenant_id = $1 ` +
        `WHERE v.tenant_id = $1 AND v.id = ANY($2)`,
      [tenantId, [...variantIds]],
    );
    const avs = await attributeValuesFor(tx, tenantId, [...variantIds]);
    variants = vRows.map((r) => ({
      id: r.id,
      sku: r.sku,
      image: r.image,
      images: r.images,
      product:
        r.p_id === null || r.p_id === undefined
          ? null
          : { id: r.p_id, name: r.p_name, images: r.p_images },
      attributeValues: avs.get(r.id as string) ?? [],
    }));
  }

  return {
    returns: returnRows,
    exchanges: exchangeRows.map((r) => ({
      id: r.id,
      displayId: r.displayId,
      status:
        r.statusName === null || r.statusName === undefined
          ? null
          : { name: r.statusName },
      items: items.get(r.id as string) ?? [],
    })),
    order: orderRows[0]
      ? { displayId: orderRows[0].displayId, items: items.get(orderId) ?? [] }
      : null,
    products,
    variants,
  };
}

export class LinkedReturnCandidatesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async loadLinked(
    tenantId: string,
    orderId: string,
  ): Promise<LinkedBundle> {
    return this.database.withTenant(
      tenantId,
      (tx: Tx) => linkedBundle(tx, tenantId, orderId),
      READ_OPTIONS,
    );
  }

  async loadScanned(
    tenantId: string,
    scannedOrderId: string,
  ): Promise<ScannedBundle> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const scannedRows = await tx.query(
          `SELECT id, "displayId", "exchangeOfOrderId", ` +
            `"returnOfOrderId" FROM "Order" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, scannedOrderId],
        );
        const scanned = scannedRows[0] ?? null;
        const direct = await linkedBundle(tx, tenantId, scannedOrderId);
        const parentOrderId =
          (scanned?.exchangeOfOrderId as string | null) ??
          (scanned?.returnOfOrderId as string | null) ??
          null;
        if (!scanned || !parentOrderId) {
          return { scanned, direct, parent: null, parentCandidates: null };
        }
        const parentRows = await tx.query(
          `SELECT "displayId" FROM "Order" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, parentOrderId],
        );
        const parentCandidates = await linkedBundle(
          tx,
          tenantId,
          parentOrderId,
        );
        return {
          scanned,
          direct,
          parent: parentRows[0] ?? null,
          parentCandidates,
        };
      },
      READ_OPTIONS,
    );
  }
}

/**
 * Packet37-C selection (proposed key, flag OFF until coordinator
 * registers it + env companions; ClosureKey cast goes away then).
 * Context-less callers stay Prisma; enabled-but-unwired throws.
 */
export function scannerDrizzleLinkedReturnCandidates(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: LinkedReturnCandidatesDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (
    !flags.isClosureEnabled(
      'scanner.linked-return-candidates' as ClosureKey,
      tenantId,
    )
  ) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "scanner.linked-return-candidates" is enabled but ' +
        'DatabaseService is not wired into ScannerModule; refusing ' +
        'to silently fall back to Prisma',
    );
  }
  return {
    repository: new LinkedReturnCandidatesDrizzleRepository(database),
    tenantId,
  };
}
