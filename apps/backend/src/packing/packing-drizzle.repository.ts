import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import type { ClosureKey } from '../database/flags';
import { isOrderReference } from './packing-scan';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for packing (packet12-C, dual-path flag-off,
 * pos pattern). READ-ONLY cluster ONLY — 19 Prisma sites:
 * getQueue (2 status + orders + count), getOrderDetail (2 status
 * + order), getActiveLocks (1), getStats (3 status + 3 counts),
 * getHistory (2 status + orders + events), checkOrderStatus (1).
 *
 * EXCLUSIONS — stay on Prisma: pruneExpiredLocks (write, runs
 * before getQueue on both paths), openOrder / scanOrder /
 * markDone / markHold / releaseLock and every guard/lock/
 * exactly-once read inside them (packingLock claim reads,
 * getScanVerification, assertStillPackable, FOR UPDATE), because
 * splitting a claim/lock read from its write across pools would
 * break the closure.
 *
 * SQL-first: parameterized pure SQL on tx.query, tenant_id = $1
 * explicit on every query/join plus withTenant RLS GUC. The deep
 * QUEUE_ORDER_INCLUDE is assembled parent-first with IN lists
 * (orders -> items -> products/variants -> attribute values),
 * never a nested relational query. Only fields the service maps
 * are selected; no secret/credential column. TIMESTAMP(3) via
 * AT TIME ZONE 'UTC' (Prisma wall-time-as-UTC), enum ::text,
 * ILIKE with escaped % _ \ (mode:'insensitive'). Deliberate
 * stabilisations where Prisma left order unspecified: id
 * tiebreakers on queue/history/event sorts, items by
 * (createdAt,id), attribute values by join-row id, exact-id
 * match first in checkOrderStatus. Missing-status returns null
 * so the service throws its exact existing message.
 * Failure contract: errors surface; flag-off is the rollback.
 */

type Row = Record<string, any>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
function wallTime(d: Date): string { return d.toISOString().replace('Z',''); }
function codedError(code: string, message: string): Error {
  const e = new Error(message) as Error & { code: string }; e.code = code; return e;
}

/**
 * Packet18-E writes ('packing.writes', flag OFF, coordinator
 * registers + env): pruneExpiredLocks, openOrder (order/status/lock
 * pre-checks + lock upsert, one tx), recordEventBestEffort,
 * scanOrder (lock/order/items/verified-count + SCAN_VERIFIED
 * insert, one tx), releaseLock (lock check + delete, one tx) —
 * 5 Prisma write sites. PINNED Prisma: markDone/markHold
 * (OrdersService.updateStatus tx span: status/stock/timeline),
 * getScanVerification reads inside markDone. Best-effort event
 * after open/release stays a separate service call in Prisma
 * order. Errors/exact messages mirror Prisma path; 23505/23503
 * -> P2002/P2003. Lock upsert conflict target is the global
 * orderId unique; DO UPDATE is tenant-guarded so another
 * tenant's lock can never be stolen (0 rows -> P2002).
 */
export function selectPackingWrites(
  flags: ClosureFlagsService | undefined,
  repository: PackingDrizzleRepository | undefined,
): { repository: PackingDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('packing.writes' as ClosureKey, tenantId)) return null;
  if (!repository) throw new Error('Closure "packing.writes" is enabled but DatabaseService is not wired into PackingModule; refusing to silently fall back to Prisma');
  return { repository, tenantId: requireTenantId() };
}

const LOCK_COLUMNS = [
  'pl.tenant_id AS "tenantId"', 'pl.id', 'pl."orderId"', 'pl."packerId"',
  `(pl."startedAt" AT TIME ZONE 'UTC') AS "startedAt"`,
  `(pl."expiresAt" AT TIME ZONE 'UTC') AS "expiresAt"`,
].join(', ');
function mapLock(r: Row): Row {
  return { tenantId: r.tenantId, id: r.id, orderId: r.orderId, packerId: r.packerId,
    startedAt: dateOrNull(r.startedAt), expiresAt: dateOrNull(r.expiresAt) };
}
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') throw codedError('P2002', 'Unique constraint failed (Packing)');
  if (code === '23503') throw codedError('P2003', 'Foreign key constraint failed (Packing)');
  throw err;
}

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[%_\\]/g, (c) => `\\${c}`);
}

export function selectPackingReads(
  flags: ClosureFlagsService | undefined,
  repository: PackingDrizzleRepository | undefined,
): { repository: PackingDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('packing.reads', tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "packing.reads" is enabled but DatabaseService is not wired ' +
        'into PackingModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

const ORDER_QUEUE_COLS =
  `o.id, o."displayId", o."customerId", o."customerFirstName", ` +
  `o."customerLastName", o."customerPhone", o."guestName", o."guestPhone", ` +
  `(o."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `os.id AS "status__id", os.name AS "status__name", ` +
  `os.color AS "status__color", ` +
  `pl.id AS "lock__id", pl."packerId" AS "lock__packerId", ` +
  `(pl."startedAt" AT TIME ZONE 'UTC') AS "lock__startedAt", ` +
  `(pl."expiresAt" AT TIME ZONE 'UTC') AS "lock__expiresAt", ` +
  `u.id AS "packer__id", u."firstName" AS "packer__firstName", ` +
  `u."lastName" AS "packer__lastName"`;

const ORDER_QUEUE_JOINS =
  `JOIN "OrderStatus" os ON os.id = o."statusId" AND os.tenant_id = $1 ` +
  `LEFT JOIN "PackingLock" pl ON pl."orderId" = o.id AND pl.tenant_id = $1 ` +
  `LEFT JOIN "User" u ON u.id = pl."packerId" AND u.tenant_id = $1`;

function dateOrNull(v: unknown): Date | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v : new Date(v as string);
}

export class PackingDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async statuses(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> },
    tenantId: string,
    names: string[],
  ): Promise<Map<string, string>> {
    const rows = await tx.query(
      `SELECT id, name FROM "OrderStatus" ` +
        `WHERE tenant_id = $1 AND name = ANY($2)`,
      [tenantId, names],
    );
    return new Map(rows.map((r) => [r.name as string, r.id as string]));
  }

  /** Assemble QUEUE_ORDER_INCLUDE shape for already-fetched order rows. */
  private async assembleQueueOrders(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> },
    tenantId: string,
    orderRows: Row[],
  ): Promise<Row[]> {
    const orders = orderRows.map((r) => ({
      id: r.id,
      displayId: r.displayId,
      customerId: r.customerId,
      customerFirstName: r.customerFirstName,
      customerLastName: r.customerLastName,
      customerPhone: r.customerPhone,
      guestName: r.guestName,
      guestPhone: r.guestPhone,
      createdAt: dateOrNull(r.createdAt),
      status: {
        id: r['status__id'],
        name: r['status__name'],
        color: r['status__color'],
      },
      packingLock:
        r['lock__id'] == null
          ? null
          : {
              packerId: r['lock__packerId'],
              startedAt: dateOrNull(r['lock__startedAt']),
              expiresAt: dateOrNull(r['lock__expiresAt']),
              packer: {
                id: r['packer__id'],
                firstName: r['packer__firstName'],
                lastName: r['packer__lastName'],
              },
            },
      items: [] as Row[],
    }));
    if (!orders.length) return orders;
    const orderIds = orders.map((o) => o.id as string);
    const items = await tx.query(
      `SELECT id, "orderId", "productId", "variantId", quantity, ` +
        `"isManual", "manualName" FROM "OrderItem" ` +
        `WHERE tenant_id = $1 AND "orderId" = ANY($2) ` +
        `ORDER BY "createdAt" ASC, id ASC`,
      [tenantId, orderIds],
    );
    const productIds = [
      ...new Set(items.map((i) => i.productId).filter(Boolean)),
    ] as string[];
    const variantIds = [
      ...new Set(items.map((i) => i.variantId).filter(Boolean)),
    ] as string[];
    const products = productIds.length
      ? await tx.query(
          `SELECT id, name, images FROM "Product" ` +
            `WHERE tenant_id = $1 AND id = ANY($2)`,
          [tenantId, productIds],
        )
      : [];
    const productById = new Map(products.map((p) => [p.id, p]));
    // Catalog variants (of item products) + the item variants themselves.
    const variants =
      productIds.length || variantIds.length
        ? await tx.query(
            `SELECT id, "productId", sku, image, images ` +
              `FROM "ProductVariant" WHERE tenant_id = $1 ` +
              `AND ("productId" = ANY($2) OR id = ANY($3)) ` +
              `ORDER BY id ASC`,
            [tenantId, productIds, variantIds],
          )
        : [];
    const variantById = new Map(variants.map((v) => [v.id, v]));
    // variant.product scalar branch for products not already fetched.
    const missingProductIds = [
      ...new Set(
        variants
          .map((v) => v.productId as string)
          .filter((id) => id && !productById.has(id)),
      ),
    ];
    if (missingProductIds.length) {
      const extra = await tx.query(
        `SELECT id, name, images FROM "Product" ` +
          `WHERE tenant_id = $1 AND id = ANY($2)`,
        [tenantId, missingProductIds],
      );
      for (const p of extra) productById.set(p.id, p);
    }
    const allVariantIds = variants.map((v) => v.id as string);
    const attrRows = allVariantIds.length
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
          [tenantId, allVariantIds],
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
    const variantShape = (v: Row) => ({
      id: v.id,
      sku: v.sku,
      image: v.image,
      images: v.images,
      attributeValues: attrsByVariant.get(v.id) ?? [],
    });
    const variantsByProduct = new Map<string, Row[]>();
    for (const v of variants) {
      if (!productIds.includes(v.productId)) continue;
      const list = variantsByProduct.get(v.productId) ?? [];
      list.push(variantShape(v));
      variantsByProduct.set(v.productId, list);
    }
    const orderById = new Map(orders.map((o) => [o.id, o]));
    for (const i of items) {
      const order = orderById.get(i.orderId);
      if (!order) continue;
      const product = i.productId ? productById.get(i.productId) : undefined;
      const variant = i.variantId ? variantById.get(i.variantId) : undefined;
      const variantProduct = variant
        ? productById.get(variant.productId)
        : undefined;
      order.items.push({
        id: i.id,
        productId: i.productId,
        variantId: i.variantId,
        quantity: i.quantity,
        isManual: i.isManual,
        manualName: i.manualName,
        product: product
          ? {
              id: product.id,
              name: product.name,
              images: product.images,
              variants: variantsByProduct.get(product.id) ?? [],
            }
          : null,
        variant: variant
          ? {
              ...variantShape(variant),
              product: variantProduct
                ? {
                    id: variantProduct.id,
                    name: variantProduct.name,
                    images: variantProduct.images,
                  }
                : null,
            }
          : null,
      });
    }
    return orders;
  }

  /** getQueue reads; null = required status missing (service throws). */
  async queue(tenantId: string, search: string | undefined, limit: number) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const statusIds = await this.statuses(tx, tenantId, [
          'Confirmed',
          'Packing Hold',
        ]);
        const confirmed = statusIds.get('Confirmed');
        const hold = statusIds.get('Packing Hold');
        if (!confirmed || !hold) return null;
        const params: unknown[] = [tenantId, [confirmed, hold]];
        let searchSql = '';
        if (search) {
          params.push(`%${escapeLikePattern(search)}%`);
          searchSql =
            ` AND (o."displayId" ILIKE $3 ESCAPE '\\' ` +
            `OR o."guestName" ILIKE $3 ESCAPE '\\' ` +
            `OR o."guestPhone" ILIKE $3 ESCAPE '\\')`;
        }
        const where =
          `o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
          `AND o."statusId" = ANY($2)${searchSql}`;
        const countRows = await tx.query(
          `SELECT count(*)::int AS total FROM "Order" o WHERE ${where}`,
          params,
        );
        const rows = await tx.query(
          `SELECT ${ORDER_QUEUE_COLS} FROM "Order" o ${ORDER_QUEUE_JOINS} ` +
            `WHERE ${where} ORDER BY o."createdAt" ASC, o.id ASC ` +
            `LIMIT $${params.length + 1}::int`,
          [...params, limit],
        );
        return {
          orders: await this.assembleQueueOrders(tx, tenantId, rows),
          total: countRows[0].total as number,
        };
      },
      READ_OPTIONS,
    );
  }

  /** getOrderDetail reads; statusesFound=false mirrors Prisma throw. */
  async orderDetail(tenantId: string, orderId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const statusIds = await this.statuses(tx, tenantId, [
          'Confirmed',
          'Packing Hold',
        ]);
        const confirmed = statusIds.get('Confirmed');
        const hold = statusIds.get('Packing Hold');
        if (!confirmed || !hold)
          return { statusesFound: false, order: null as Row | null };
        const rows = await tx.query(
          `SELECT ${ORDER_QUEUE_COLS} FROM "Order" o ${ORDER_QUEUE_JOINS} ` +
            `WHERE o.tenant_id = $1 AND o.id = $2 ` +
            `AND o."trashedAt" IS NULL AND o."statusId" = ANY($3) LIMIT 1`,
          [tenantId, orderId, [confirmed, hold]],
        );
        const orders = await this.assembleQueueOrders(tx, tenantId, rows);
        return { statusesFound: true, order: orders[0] ?? null };
      },
      READ_OPTIONS,
    );
  }

  async activeLocks(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT pl.id, pl."orderId", ` +
            `(pl."startedAt" AT TIME ZONE 'UTC') AS "startedAt", ` +
            `(pl."expiresAt" AT TIME ZONE 'UTC') AS "expiresAt", ` +
            `o.id AS "order__id", o."displayId" AS "order__displayId", ` +
            `u.id AS "packer__id", u."firstName" AS "packer__firstName", ` +
            `u."lastName" AS "packer__lastName" ` +
            `FROM "PackingLock" pl ` +
            `JOIN "Order" o ON o.id = pl."orderId" AND o.tenant_id = $1 ` +
            `JOIN "User" u ON u.id = pl."packerId" AND u.tenant_id = $1 ` +
            `WHERE pl.tenant_id = $1 ` +
            `ORDER BY pl."startedAt" ASC, pl.id ASC`,
          [tenantId],
        );
        return rows.map((r) => ({
          id: r.id,
          orderId: r.orderId,
          startedAt: dateOrNull(r.startedAt),
          expiresAt: dateOrNull(r.expiresAt),
          order: { id: r['order__id'], displayId: r['order__displayId'] },
          packer: {
            id: r['packer__id'],
            firstName: r['packer__firstName'],
            lastName: r['packer__lastName'],
          },
        }));
      },
      READ_OPTIONS,
    );
  }

  /** getStats reads; null = required status missing. */
  async stats(tenantId: string, packerId: string | undefined, today: Date) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const statusIds = await this.statuses(tx, tenantId, [
          'Packed',
          'Packing Hold',
          'Confirmed',
        ]);
        const packed = statusIds.get('Packed');
        const hold = statusIds.get('Packing Hold');
        const confirmed = statusIds.get('Confirmed');
        if (!packed || !hold || !confirmed) return null;
        const rows = await tx.query(
          `SELECT ` +
            `count(*) FILTER (WHERE o."statusId" = $2 ` +
            `AND o."updatedAt" >= ($5::timestamptz AT TIME ZONE 'UTC'))::int AS packed, ` +
            `count(*) FILTER (WHERE o."statusId" = $3 ` +
            `AND o."updatedAt" >= ($5::timestamptz AT TIME ZONE 'UTC'))::int AS held, ` +
            `count(*) FILTER (WHERE o."statusId" = $4)::int AS pending ` +
            `FROM "Order" o WHERE o.tenant_id = $1 ` +
            `AND o."trashedAt" IS NULL ` +
            `AND ($6::text IS NULL OR o."assignedToId" = $6)`,
          [
            tenantId,
            packed,
            hold,
            confirmed,
            today.toISOString(),
            packerId ?? null,
          ],
        );
        return {
          packed: rows[0].packed as number,
          held: rows[0].held as number,
          pending: rows[0].pending as number,
        };
      },
      READ_OPTIONS,
    );
  }

  /** getHistory reads; null = required status missing. */
  async history(tenantId: string, packerId: string | undefined) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const statusIds = await this.statuses(tx, tenantId, [
          'Packed',
          'Packing Hold',
        ]);
        const packed = statusIds.get('Packed');
        const hold = statusIds.get('Packing Hold');
        if (!packed || !hold) return null;
        const rows = await tx.query(
          `SELECT o.id, o."displayId", o."assignedToId", ` +
            `(o."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
            `os.id AS "status__id", os.name AS "status__name", ` +
            `os.color AS "status__color", ` +
            `u."firstName" AS "assignee__firstName", ` +
            `u."lastName" AS "assignee__lastName" ` +
            `FROM "Order" o ` +
            `JOIN "OrderStatus" os ON os.id = o."statusId" AND os.tenant_id = $1 ` +
            `LEFT JOIN "User" u ON u.id = o."assignedToId" AND u.tenant_id = $1 ` +
            `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
            `AND o."statusId" = ANY($2) ` +
            `ORDER BY o."updatedAt" DESC, o.id ASC LIMIT 50`,
          [tenantId, [packed, hold]],
        );
        const orders = rows.map((r) => ({
          id: r.id,
          displayId: r.displayId,
          assignedToId: r.assignedToId,
          updatedAt: dateOrNull(r.updatedAt),
          status: {
            id: r['status__id'],
            name: r['status__name'],
            color: r['status__color'],
          },
          assignee:
            r['assignee__firstName'] == null
              ? null
              : {
                  firstName: r['assignee__firstName'],
                  lastName: r['assignee__lastName'],
                },
        }));
        const events =
          packerId && orders.length
            ? await tx.query(
                `SELECT id, "orderId", "packerId", type::text AS type, ` +
                  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
                  `FROM "PackingEvent" WHERE tenant_id = $1 ` +
                  `AND "orderId" = ANY($2) AND type::text = ANY($3) ` +
                  `ORDER BY "createdAt" DESC, id DESC`,
                [tenantId, orders.map((o) => o.id), ['HELD', 'PACKED']],
              )
            : [];
        return {
          orders,
          events: events.map((e) => ({
            ...e,
            createdAt: dateOrNull(e.createdAt),
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  async checkOrderStatus(tenantId: string, code: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT o.id, o."displayId", os.name AS "statusName" ` +
            `FROM "Order" o ` +
            `JOIN "OrderStatus" os ON os.id = o."statusId" AND os.tenant_id = $1 ` +
            `WHERE o.tenant_id = $1 AND o."trashedAt" IS NULL ` +
            `AND (o.id = $2 OR o."displayId" ILIKE $3 ESCAPE '\\') ` +
            `ORDER BY (o.id = $2) DESC, o.id ASC LIMIT 1`,
          [tenantId, code, escapeLikePattern(code)],
        );
        return rows[0]
          ? {
              id: rows[0].id as string,
              displayId: rows[0].displayId as string,
              status: { name: rows[0].statusName as string },
            }
          : null;
      },
      READ_OPTIONS,
    );
  }

  async pruneExpiredLocks(tenantId: string, now: Date): Promise<void> {
    return this.database.withTenant(tenantId, async (tx) => {
      await tx.query(
        `DELETE FROM "PackingLock" AS pl WHERE pl.tenant_id = $1 ` +
          `AND pl."expiresAt" IS NOT NULL AND pl."expiresAt" < $2::timestamp RETURNING pl.id`,
        [tenantId, wallTime(now)],
      );
    }, WRITE_OPTIONS);
  }

  async openOrder(tenantId: string, orderId: string, packerId: string, expiresAt: Date): Promise<Row> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT o.id, os.name AS "statusName", pl."packerId" AS "lockPackerId", ` +
          `(pl."expiresAt" AT TIME ZONE 'UTC') AS "lockExpiresAt" FROM "Order" o ` +
          `JOIN "OrderStatus" os ON os.id = o."statusId" AND os.tenant_id = $1 ` +
          `LEFT JOIN "PackingLock" pl ON pl."orderId" = o.id AND pl.tenant_id = $1 ` +
          `WHERE o.tenant_id = $1 AND o.id = $2 AND o."trashedAt" IS NULL LIMIT 1`,
        [tenantId, orderId],
      );
      if (!rows.length) throw new NotFoundException('Order not found');
      const statusName = rows[0].statusName as string;
      if (statusName !== 'Confirmed' && statusName !== 'Packing Hold') {
        throw new BadRequestException('Order is not in Confirmed or Packing Hold status');
      }
      const lockPacker = rows[0].lockPackerId as string | null;
      if (lockPacker && lockPacker !== packerId) {
        const exp = dateOrNull(rows[0].lockExpiresAt);
        if (!(exp && new Date() > exp)) {
          throw new ConflictException('Order is being packed by another user');
        }
      }
      try {
        const out = await tx.query(
          `INSERT INTO "PackingLock" AS pl (tenant_id, id, "orderId", "packerId", "startedAt", "expiresAt") ` +
            `VALUES ($1, $2, $3, $4, ${NOW_UTC}, $5::timestamp) ` +
            `ON CONFLICT ("orderId") DO UPDATE SET "packerId" = EXCLUDED."packerId", ` +
            `"startedAt" = ${NOW_UTC}, "expiresAt" = EXCLUDED."expiresAt" ` +
            `WHERE pl.tenant_id = $1 RETURNING ${LOCK_COLUMNS}`,
          [tenantId, randomUUID(), orderId, packerId, wallTime(expiresAt)],
        );
        if (!out.length) throw codedError('P2002', 'Unique constraint failed (PackingLock orderId)');
        return mapLock(out[0]);
      } catch (err) {
        if ((err as { code?: string })?.code === 'P2002') throw err;
        rethrowMapped(err);
      }
    }, WRITE_OPTIONS);
  }

  async recordEvent(tenantId: string, data: { orderId: string; packerId: string; type: string }): Promise<void> {
    return this.database.withTenant(tenantId, async (tx) => {
      try {
        await tx.query(
          `INSERT INTO "PackingEvent" AS pe (tenant_id, id, "orderId", "packerId", type, "createdAt") ` +
            `VALUES ($1, $2, $3, $4, $5::"PackingEventType", ${NOW_UTC}) RETURNING pe.id`,
          [tenantId, randomUUID(), data.orderId, data.packerId, data.type],
        );
      } catch (err) { rethrowMapped(err); }
    }, WRITE_OPTIONS);
  }

  /** scanOrder closure; leak/empty-code guard stays in service (pure). */
  async scanOrder(tenantId: string, orderId: string, packerId: string, code: string): Promise<Row> {
    return this.database.withTenant(tenantId, async (tx) => {
      const locks = await tx.query(
        `SELECT pl."packerId" FROM "PackingLock" pl WHERE pl.tenant_id = $1 AND pl."orderId" = $2 LIMIT 1`,
        [tenantId, orderId],
      );
      if (!locks.length) throw new BadRequestException('Order is not opened for packing');
      if (locks[0].packerId !== packerId) throw new ConflictException('Order is locked by another packer');
      const orders = await tx.query(
        `SELECT o.id, os.name AS "statusName" FROM "Order" o ` +
          `JOIN "OrderStatus" os ON os.id = o."statusId" AND os.tenant_id = $1 ` +
          `WHERE o.tenant_id = $1 AND o.id = $2 AND o."trashedAt" IS NULL LIMIT 1`,
        [tenantId, orderId],
      );
      if (!orders.length) throw new NotFoundException('Order not found');
      const statusName = orders[0].statusName as string;
      if (statusName !== 'Confirmed' && statusName !== 'Packing Hold') {
        throw new BadRequestException('Order is not in Confirmed or Packing Hold status');
      }
      const trimmed = code.trim();
      if (!trimmed || isOrderReference(trimmed)) return { matched: false, code };
      const items = await tx.query(
        `SELECT oi.id, oi.quantity, oi."isManual", oi."manualName", ` +
          `p.name AS "productName", v.sku AS "variantSku", vp.name AS "variantProductName" ` +
          `FROM "OrderItem" oi ` +
          `LEFT JOIN "Product" p ON p.id = oi."productId" AND p.tenant_id = $1 ` +
          `LEFT JOIN "ProductVariant" v ON v.id = oi."variantId" AND v.tenant_id = $1 ` +
          `LEFT JOIN "Product" vp ON vp.id = v."productId" AND vp.tenant_id = $1 ` +
          `WHERE oi.tenant_id = $1 AND oi."orderId" = $2 ORDER BY oi.id ASC`,
        [tenantId, orderId],
      );
      const normalized = code.trim().toLowerCase();
      const item = items.find((i) => (i.variantSku as string | null)?.toLowerCase() === normalized);
      if (!item) return { matched: false, code };
      const counts = await tx.query(
        `SELECT pe."itemId", count(*)::text AS n FROM "PackingEvent" pe ` +
          `WHERE pe.tenant_id = $1 AND pe."orderId" = $2 AND pe.type = 'SCAN_VERIFIED'::"PackingEventType" ` +
          `GROUP BY pe."itemId"`,
        [tenantId, orderId],
      );
      const verifiedByItem = new Map<string, number>();
      for (const c of counts) if (c.itemId) verifiedByItem.set(c.itemId as string, Number(c.n));
      const requiredQty = item.quantity as number;
      const verifiedQty = verifiedByItem.get(item.id as string) ?? 0;
      if (verifiedQty >= requiredQty) {
        return { matched: true, alreadyComplete: true, itemId: item.id, verifiedQty, requiredQty };
      }
      try {
        await tx.query(
          `INSERT INTO "PackingEvent" AS pe (tenant_id, id, "orderId", "packerId", type, "itemId", sku, "createdAt") ` +
            `VALUES ($1, $2, $3, $4, 'SCAN_VERIFIED'::"PackingEventType", $5, $6, ${NOW_UTC}) RETURNING pe.id`,
          [tenantId, randomUUID(), orderId, packerId, item.id, code],
        );
      } catch (err) { rethrowMapped(err); }
      const nextVerified = verifiedQty + 1;
      verifiedByItem.set(item.id as string, nextVerified);
      const allVerified = items.every((i) => (verifiedByItem.get(i.id as string) ?? 0) >= (i.quantity as number));
      const productName = (item.productName as string | null) ?? (item.variantProductName as string | null) ??
        (item.isManual ? (item.manualName as string | null) : null) ?? 'Unknown';
      return { matched: true, itemId: item.id, productName, verifiedQty: nextVerified, requiredQty, allVerified };
    }, WRITE_OPTIONS);
  }

  /** Returns true when a lock was deleted (event leg stays in service). */
  async releaseLock(tenantId: string, orderId: string, packerId: string): Promise<boolean> {
    return this.database.withTenant(tenantId, async (tx) => {
      const locks = await tx.query(
        `SELECT pl."packerId" FROM "PackingLock" pl WHERE pl.tenant_id = $1 AND pl."orderId" = $2 LIMIT 1`,
        [tenantId, orderId],
      );
      if (!locks.length) return false;
      if (locks[0].packerId !== packerId) {
        throw new ConflictException('Cannot release lock held by another packer');
      }
      await tx.query(
        `DELETE FROM "PackingLock" AS pl WHERE pl.tenant_id = $1 AND pl."orderId" = $2 RETURNING pl.id`,
        [tenantId, orderId],
      );
      return true;
    }, WRITE_OPTIONS);
  }
}
