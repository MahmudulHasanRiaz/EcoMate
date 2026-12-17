import { randomUUID } from 'node:crypto';
import BigNumber from 'bignumber.js';
import type { DatabaseService } from '../../database/database.service';
import type { TenantTx } from '../../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../../database/flags';
import { getTenantContext } from '../../tenancy/tenant-context';

/**
 * Packet31-C — stores order sync/ingest owning closure
 * (proposed keys 'stores.order-ingest' requires
 * 'orders.create', 'stores.order-push',
 * 'stores.order-reconcile'; all flag OFF, registry + env
 * companions coordinator-owned, NOT edited here — ClosureKey
 * casts go away at integration, packet30-C pattern).
 *
 * Census (head 0f22f7cd): ~45 Prisma sites in
 * stores/orders/** — ingest 29, push 12, reconcile 3,
 * controller 1. Webhook order-ingest intake legs already
 * converted packet30-C ('stores.webhook-ingest'); this
 * packet owns the worker legs they enqueue into.
 *
 * Whole-tx boundaries preserved, never split: today no
 * caller Prisma $transaction spans these legs — each leg
 * is an autocommit read/write gating an external call
 * (provider HTTP, queue enqueue) or composing
 * OrdersService.create, whose packet26-D 'orders.create'
 * whole-tx closure is COMPOSED via its existing selection,
 * never duplicated here. External calls stay OUTSIDE any
 * tx exactly as today. Each converted cluster is one
 * withTenant tx. Packet32-B: post-create legs (bridge
 * extras, mapping, attribution snapshot) join the
 * orders.create tx via its tx-composable postCreateLeaf
 * (ingestPostCreateInTx below) under this same
 * 'stores.order-ingest' key (flag OFF; requires
 * orders.create, so the leaf always lands on the Drizzle
 * create tx). Mapping failure now rolls the order back
 * with it (P2002 race net reconciles the loser — no
 * orphan order, exactly-once hardening); bridge extras +
 * attribution stay best-effort via SAVEPOINT isolation
 * (BR-13: never fail the ingest). Issues/run-item
 * (SyncRun closure), Purchase fire and hold push stay
 * post-commit exactly as today.
 *
 * SECRETS: no credential/token column is ever selected,
 * inserted or logged. Store reads select id/kind/name/
 * status plus only the settings subkeys capability
 * resolution reads today (baseUrl/shop/mediaProbeUrl) —
 * never whole settings, never StoreCredential. Credential
 * reads stay in StoresService.storeWithSecrets (pinned).
 *
 * Exactly-once hardening (pinned divergences, flag-ON):
 * - Status-map seeding: one batch INSERT ON CONFLICT
 *   ("storeId","externalStatus") DO NOTHING; concurrent
 *   ensure adopts instead of P2002, count = inserted.
 * - SKU map upsert: ON CONFLICT DO UPDATE tenant-guarded;
 *   cross-tenant collision returns no row -> P2002.
 * - Timeline delta note: single conditional UPDATE with
 *   jsonb NOT EXISTS dedupe (Prisma read-modify-write
 *   could double-append under concurrent funnels).
 * - Attribution snapshot: ON CONFLICT DO NOTHING
 *   (any unique) instead of insert-then-catch-P2002.
 * - lastPushedStatus record: conditional UPDATE
 *   (IS DISTINCT FROM) so concurrent pushes record once.
 * - Bridge discount: exact SQL numeric LEAST/GREATEST
 *   (DEC-13) instead of float Math.min/Math.max; applied
 *   amount returned as exact string via bignumber.js.
 * - Deterministic ORDER BY id tiebreakers where Prisma
 *   findFirst order was unspecified.
 *
 * Context-less callers stay Prisma even flag-ON:
 * selectors return null with no tenant context;
 * enabled-but-unwired throws.
 *
 * NOT in this closure: orders.create internals (packet26),
 * SyncRunService legs (stores.sync-exactly-once /
 * stores.writes), storeWithSecrets, provider HTTP, queue
 * enqueue, product/stock sync.
 *
 * SQL-first: parameterized pure SQL on tx.query ($1
 * placeholders, Rust-shareable), TIMESTAMP(3) read
 * AT TIME ZONE 'UTC' / written (now() AT TIME ZONE 'UTC'),
 * @updatedAt bumped on every update exactly as Prisma
 * does, ids app-generated, money ::text exact. Error
 * parity: 23505 -> P2002, 23503 -> P2003, missing/
 * other-tenant update -> P2025. Golden:
 * __tests__/packet31c-order-sync.golden.spec.ts (DEC-22).
 */

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

type Row = Record<string, unknown>;
type Tx = Pick<TenantTx, 'query'>;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowMapped(err: unknown, table: string): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025' || code === 'P2002') throw err;
  if (code === '23505') {
    throw codedError('P2002', `Unique constraint failed (${table})`, err);
  }
  if (code === '23503') {
    throw codedError('P2003', `Foreign key constraint failed (${table})`, err);
  }
  throw err;
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}
function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

// Coordinator registers these keys + env companions at
// packet31 integration (not touched here). Proposed:
// 'stores.order-ingest' requires ['orders.create'].
const ORDER_INGEST_KEY = 'stores.order-ingest' as ClosureKey;
const ORDER_PUSH_KEY = 'stores.order-push' as ClosureKey;
const ORDER_RECONCILE_KEY = 'stores.order-reconcile' as ClosureKey;

function selector(
  key: ClosureKey,
  flags: ClosureFlagsService | undefined,
  repository: StoresOrderSyncDrizzleRepository | undefined,
): { repository: StoresOrderSyncDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(key, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not ` +
        'wired into StoresModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

export function storesOrderIngest(
  flags: ClosureFlagsService | undefined,
  repository: StoresOrderSyncDrizzleRepository | undefined,
) {
  return selector(ORDER_INGEST_KEY, flags, repository);
}
export function storesOrderPush(
  flags: ClosureFlagsService | undefined,
  repository: StoresOrderSyncDrizzleRepository | undefined,
) {
  return selector(ORDER_PUSH_KEY, flags, repository);
}
export function storesOrderReconcile(
  flags: ClosureFlagsService | undefined,
  repository: StoresOrderSyncDrizzleRepository | undefined,
) {
  return selector(ORDER_RECONCILE_KEY, flags, repository);
}

export interface SkuHit {
  productId?: string;
  variantId?: string;
  resolved: boolean;
}

const MAPPING_COLS =
  `m.tenant_id AS "tenantId", m.id, m."storeId", m."externalOrderId", ` +
  `m."orderId", m."lastExternalStatus", ` +
  `(m."externalUpdatedAt" AT TIME ZONE 'UTC') AS "externalUpdatedAt", ` +
  `m."lastPushedStatus", ` +
  `(m."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(m."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

function mapMapping(row: Row): Row {
  return {
    ...row,
    externalUpdatedAt: toDateOrNull(row.externalUpdatedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export class StoresOrderSyncDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }
  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  // ── Shared store gate (ingest / push / controller) ───────────

  /**
   * Only fields callers consume; settings reconstructed
   * from the non-secret subkeys capability resolution
   * reads (baseUrl/shop/mediaProbeUrl) — never whole
   * settings, never credentials.
   */
  async storeGate(tenantId: string, storeId: string): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT tenant_id AS "tenantId", id, kind::text AS kind, name, ` +
          `status::text AS status, ` +
          `(settings -> 'baseUrl') AS "baseUrl", ` +
          `(settings -> 'shop') AS "shop", ` +
          `(settings -> 'mediaProbeUrl') AS "mediaProbeUrl" ` +
          `FROM "Store" WHERE tenant_id = $1 AND id = $2`,
        [tenantId, storeId],
      );
      if (!rows[0]) return null;
      const { baseUrl, shop, mediaProbeUrl, ...rest } = rows[0];
      const settings: Record<string, unknown> = {};
      if (baseUrl !== null && baseUrl !== undefined) settings.baseUrl = baseUrl;
      if (shop !== null && shop !== undefined) settings.shop = shop;
      if (mediaProbeUrl !== null && mediaProbeUrl !== undefined) {
        settings.mediaProbeUrl = mediaProbeUrl;
      }
      return { ...rest, settings };
    });
  }

  // ── Ingest: status maps ──────────────────────────────────────

  /** Store kind + already-seeded external statuses, one read tx. */
  async statusMapState(
    tenantId: string,
    storeId: string,
  ): Promise<{ kind: string | null; existing: string[] }> {
    return this.read(tenantId, async (tx) => {
      const store = await tx.query(
        `SELECT kind::text AS kind FROM "Store" ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, storeId],
      );
      const maps = await tx.query(
        `SELECT "externalStatus" FROM "StoreOrderStatusMap" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2`,
        [tenantId, storeId],
      );
      return {
        kind: store[0] ? String(store[0].kind) : null,
        existing: maps.map((r) => String(r.externalStatus)),
      };
    });
  }

  /** Batch seed missing rows; concurrent ensure adopts. */
  async seedStatusMaps(
    tenantId: string,
    storeId: string,
    entries: { externalStatus: string; internalStatusName: string }[],
  ): Promise<number> {
    if (entries.length === 0) return 0;
    return this.write(tenantId, async (tx) => {
      try {
        let seeded = 0;
        for (const e of entries) {
          const rows = await tx.query(
            `INSERT INTO "StoreOrderStatusMap" AS s ` +
              `(tenant_id, id, "storeId", "externalStatus", ` +
              `"internalStatusName", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, ${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT ("storeId", "externalStatus") DO NOTHING ` +
              `RETURNING s.id`,
            [
              tenantId,
              randomUUID(),
              storeId,
              e.externalStatus,
              e.internalStatusName,
            ],
          );
          seeded += rows.length;
        }
        return seeded;
      } catch (err) {
        rethrowMapped(err, 'StoreOrderStatusMap');
      }
    });
  }

  async statusMapName(
    tenantId: string,
    storeId: string,
    externalStatus: string,
  ): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "internalStatusName" FROM "StoreOrderStatusMap" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND "externalStatus" = $3`,
        [tenantId, storeId, externalStatus],
      );
      return rows[0] ? String(rows[0].internalStatusName) : null;
    });
  }

  async orderStatusExists(tenantId: string, name: string): Promise<boolean> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "OrderStatus" WHERE tenant_id = $1 AND name = $2`,
        [tenantId, name],
      );
      return rows.length > 0;
    });
  }

  // ── Ingest: SKU resolution ───────────────────────────────────

  /** Precedence StoreSkuMapping -> variant SKU -> product SKU, one read tx. */
  async resolveSku(
    tenantId: string,
    storeId: string,
    sku: string,
  ): Promise<SkuHit> {
    return this.read(tenantId, async (tx) => {
      const mapped = await tx.query(
        `SELECT "productId", "variantId" FROM "StoreSkuMapping" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND sku = $3`,
        [tenantId, storeId, sku],
      );
      if (mapped[0] && (mapped[0].productId || mapped[0].variantId)) {
        return {
          productId: (mapped[0].productId as string) ?? undefined,
          variantId: (mapped[0].variantId as string) ?? undefined,
          resolved: true,
        };
      }
      const variant = await tx.query(
        `SELECT id, "productId" FROM "ProductVariant" ` +
          `WHERE tenant_id = $1 AND sku = $2 ORDER BY id LIMIT 1`,
        [tenantId, sku],
      );
      if (variant[0]) {
        return {
          productId: String(variant[0].productId),
          variantId: String(variant[0].id),
          resolved: true,
        };
      }
      const product = await tx.query(
        `SELECT id FROM "Product" WHERE tenant_id = $1 AND sku = $2 ` +
          `ORDER BY id LIMIT 1`,
        [tenantId, sku],
      );
      if (product[0])
        return { productId: String(product[0].id), resolved: true };
      return { resolved: false };
    });
  }

  /** J-10 batch: 3 queries, same precedence, one read tx. */
  async skuBatch(
    tenantId: string,
    storeId: string,
    skus: string[],
  ): Promise<Map<string, SkuHit>> {
    const resolutions = new Map<string, SkuHit>();
    if (skus.length === 0) return resolutions;
    return this.read(tenantId, async (tx) => {
      const mappings = await tx.query(
        `SELECT sku, "productId", "variantId" FROM "StoreSkuMapping" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND sku = ANY($3) ` +
          `ORDER BY id`,
        [tenantId, storeId, skus],
      );
      const variants = await tx.query(
        `SELECT id, "productId", sku FROM "ProductVariant" ` +
          `WHERE tenant_id = $1 AND sku = ANY($2) ORDER BY id`,
        [tenantId, skus],
      );
      const products = await tx.query(
        `SELECT id, sku FROM "Product" ` +
          `WHERE tenant_id = $1 AND sku = ANY($2) ORDER BY id`,
        [tenantId, skus],
      );
      const firstBySku = (rows: Row[]) => {
        const m = new Map<string, Row>();
        for (const r of rows)
          if (!m.has(String(r.sku))) m.set(String(r.sku), r);
        return m;
      };
      const mappingBySku = firstBySku(mappings);
      const variantBySku = firstBySku(variants);
      const productBySku = firstBySku(products);
      for (const sku of skus) {
        const mapped = mappingBySku.get(sku);
        if (mapped && (mapped.productId || mapped.variantId)) {
          resolutions.set(sku, {
            productId: (mapped.productId as string) ?? undefined,
            variantId: (mapped.variantId as string) ?? undefined,
            resolved: true,
          });
          continue;
        }
        const variant = variantBySku.get(sku);
        if (variant) {
          resolutions.set(sku, {
            productId: String(variant.productId),
            variantId: String(variant.id),
            resolved: true,
          });
          continue;
        }
        const product = productBySku.get(sku);
        if (product) {
          resolutions.set(sku, {
            productId: String(product.id),
            resolved: true,
          });
          continue;
        }
        resolutions.set(sku, { resolved: false });
      }
      return resolutions;
    });
  }

  /** One-click map upsert; returns the Prisma-shaped row. */
  async mapSkuUpsert(
    tenantId: string,
    storeId: string,
    sku: string,
    target: { productId?: string; variantId?: string },
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `INSERT INTO "StoreSkuMapping" AS s ` +
            `(tenant_id, id, "storeId", sku, "productId", "variantId", ` +
            `"lastVerifiedAt", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, ${NOW_UTC}, ${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT ("storeId", sku) DO UPDATE SET ` +
            `"productId" = $5, "variantId" = $6, ` +
            `"lastVerifiedAt" = ${NOW_UTC}, "updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 ` +
            `RETURNING s.tenant_id AS "tenantId", s.id, s."storeId", s.sku, ` +
            `s."productId", s."variantId", ` +
            `(s."lastVerifiedAt" AT TIME ZONE 'UTC') AS "lastVerifiedAt", ` +
            `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
          [
            tenantId,
            randomUUID(),
            storeId,
            sku,
            target.productId ?? null,
            target.variantId ?? null,
          ],
        );
        if (!rows[0]) {
          throw codedError(
            'P2002',
            'Unique constraint failed (StoreSkuMapping)',
          );
        }
        const row = rows[0];
        return {
          ...row,
          lastVerifiedAt: toDateOrNull(row.lastVerifiedAt),
          createdAt: toDate(row.createdAt),
          updatedAt: toDate(row.updatedAt),
        };
      } catch (err) {
        rethrowMapped(err, 'StoreSkuMapping');
      }
    });
  }

  // ── Ingest: ERP stock (P13 zero-stock reject read) ───────────

  /**
   * Same truth as the Prisma leg: INVENTORY_CONTROLLED ->
   * physical available sum, else managed available.
   * Null = unresolvable (caller must not reject).
   */
  async erpStock(
    tenantId: string,
    productId: string | undefined,
    variantId: string | undefined,
  ): Promise<{ qty: number; mode: string | null } | null> {
    if (!productId && !variantId) return null;
    return this.read(tenantId, async (tx) => {
      const physicalQty = async (
        pid: string,
        vid: string | null,
      ): Promise<number> => {
        const rows = await tx.query(
          `SELECT COALESCE(SUM(quantity - "reservedQuantity"), 0)::int AS qty ` +
            `FROM "PhysicalInventory" WHERE tenant_id = $1 ` +
            `AND "productId" = $2 AND "variantId" IS NOT DISTINCT FROM $3`,
          [tenantId, pid, vid],
        );
        return Number(rows[0]?.qty ?? 0);
      };
      const variantQty = async (vid: string): Promise<number | null> => {
        const rows = await tx.query(
          `SELECT stock AS "managedStockQuantity", "reservedStock" ` +
            `FROM "ProductVariant" WHERE tenant_id = $1 AND id = $2`,
          [tenantId, vid],
        );
        if (!rows[0]) return null;
        return (
          Number(rows[0].managedStockQuantity ?? 0) -
          Number(rows[0].reservedStock ?? 0)
        );
      };

      let product: Row | null = null;
      if (productId) {
        const rows = await tx.query(
          `SELECT id, "availabilityMode"::text AS "availabilityMode", ` +
            `stock AS "managedStockQuantity", "reservedStock" ` +
            `FROM "Product" WHERE tenant_id = $1 AND id = $2`,
          [tenantId, productId],
        );
        product = rows[0] ?? null;
      }
      let mode: string | null =
        (product?.availabilityMode as string | undefined) ?? null;

      if (!product && variantId) {
        const rows = await tx.query(
          `SELECT v."productId" AS "productId", ` +
            `p."availabilityMode"::text AS "availabilityMode" ` +
            `FROM "ProductVariant" AS v ` +
            `JOIN "Product" AS p ON p.id = v."productId" AND p.tenant_id = $1 ` +
            `WHERE v.tenant_id = $1 AND v.id = $2`,
          [tenantId, variantId],
        );
        if (!rows[0]) return null;
        mode = (rows[0].availabilityMode as string | undefined) ?? null;
        if (mode === 'INVENTORY_CONTROLLED') {
          return {
            qty: await physicalQty(String(rows[0].productId), variantId),
            mode,
          };
        }
        const qty = await variantQty(variantId);
        return qty === null ? null : { qty, mode };
      }
      if (!product) return null;
      if (mode === 'ALWAYS_IN_STOCK') {
        return { qty: Number.POSITIVE_INFINITY, mode };
      }
      if (mode === 'ALWAYS_OUT_OF_STOCK') return { qty: 0, mode };
      if (mode === 'INVENTORY_CONTROLLED') {
        return {
          qty: await physicalQty(String(product.id), variantId ?? null),
          mode,
        };
      }
      if (variantId) {
        const qty = await variantQty(variantId);
        return qty === null ? null : { qty, mode };
      }
      return {
        qty:
          Number(product.managedStockQuantity ?? 0) -
          Number(product.reservedStock ?? 0),
        mode,
      };
    });
  }

  // ── Ingest: mapping + order reads/writes ─────────────────────

  /** Mapping + order status/total/displayId in one read tx. */
  async mappingWithOrder(
    tenantId: string,
    storeId: string,
    externalOrderId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${MAPPING_COLS}, o."displayId" AS "orderDisplayId", ` +
          `o.total::text AS "orderTotal", s.name AS "orderStatusName" ` +
          `FROM "StoreOrderMapping" AS m ` +
          `JOIN "Order" AS o ON o.id = m."orderId" AND o.tenant_id = $1 ` +
          `JOIN "OrderStatus" AS s ON s.id = o."statusId" AND s.tenant_id = $1 ` +
          `WHERE m.tenant_id = $1 AND m."storeId" = $2 ` +
          `AND m."externalOrderId" = $3`,
        [tenantId, storeId, externalOrderId],
      );
      if (!rows[0]) return null;
      const { orderDisplayId, orderTotal, orderStatusName, ...mapping } =
        rows[0];
      return {
        ...mapMapping(mapping),
        order: {
          displayId: orderDisplayId,
          // Exact string; caller Number()s it exactly as it
          // Number()s the Prisma Decimal today (pinned).
          total: orderTotal,
          status: { name: orderStatusName },
        },
      };
    });
  }

  /**
   * Mapping create after orders.create commits. P2002
   * propagates so the ingest race net reconciles the
   * loser exactly as today — never adopt silently here.
   */
  async createOrderMapping(
    tenantId: string,
    input: {
      storeId: string;
      externalOrderId: string;
      orderId: string;
      lastExternalStatus: string;
      externalUpdatedAt: Date | null;
    },
  ): Promise<void> {
    return this.write(tenantId, (tx) =>
      this.createOrderMappingInTx(tx, tenantId, input),
    );
  }

  /** Tx-composable twin (packet32-B leaf); P2002 propagates. */
  async createOrderMappingInTx(
    tx: Tx,
    tenantId: string,
    input: {
      storeId: string;
      externalOrderId: string;
      orderId: string;
      lastExternalStatus: string;
      externalUpdatedAt: Date | null;
    },
  ): Promise<void> {
    try {
      await tx.query(
        `INSERT INTO "StoreOrderMapping" AS m ` +
          `(tenant_id, id, "storeId", "externalOrderId", "orderId", ` +
          `"lastExternalStatus", "externalUpdatedAt", ` +
          `"createdAt", "updatedAt") ` +
          `VALUES ($1, $2, $3, $4, $5, $6, ` +
          `($7::timestamptz AT TIME ZONE 'UTC'), ${NOW_UTC}, ${NOW_UTC})`,
        [
          tenantId,
          randomUUID(),
          input.storeId,
          input.externalOrderId,
          input.orderId,
          input.lastExternalStatus,
          input.externalUpdatedAt
            ? input.externalUpdatedAt.toISOString()
            : null,
        ],
      );
    } catch (err) {
      rethrowMapped(err, 'StoreOrderMapping');
    }
  }

  /** Existing-order mirror refresh (BR-17: mirror only). */
  async updateMappingMirror(
    tenantId: string,
    storeId: string,
    externalOrderId: string,
    lastExternalStatus: string,
    externalUpdatedAt: Date | null,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "StoreOrderMapping" SET ` +
            `"lastExternalStatus" = $4, ` +
            `"externalUpdatedAt" = ($5::timestamptz AT TIME ZONE 'UTC'), ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE tenant_id = $1 AND "storeId" = $2 ` +
            `AND "externalOrderId" = $3 RETURNING id`,
          [
            tenantId,
            storeId,
            externalOrderId,
            lastExternalStatus,
            externalUpdatedAt ? externalUpdatedAt.toISOString() : null,
          ],
        );
        if (!rows[0]) {
          throw codedError(
            'P2025',
            'Record to update not found (StoreOrderMapping)',
          );
        }
      } catch (err) {
        rethrowMapped(err, 'StoreOrderMapping');
      }
    });
  }

  /**
   * BR-17 delta note: one conditional UPDATE, identical
   * note never appended twice even under concurrent
   * funnels. Returns true when appended.
   */
  async appendTimelineNote(
    tenantId: string,
    orderId: string,
    statusName: string,
    note: string,
  ): Promise<boolean> {
    return this.write(tenantId, async (tx) => {
      const entry = JSON.stringify({
        status: statusName,
        timestamp: new Date().toISOString(),
        note,
      });
      const rows = await tx.query(
        `UPDATE "Order" SET timeline = ` +
          `(CASE WHEN jsonb_typeof(timeline) = 'array' THEN timeline ` +
          `ELSE '[]'::jsonb END) || $3::jsonb, ` +
          `"updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND id = $2 AND NOT EXISTS (` +
          `SELECT 1 FROM jsonb_array_elements(` +
          `CASE WHEN jsonb_typeof(timeline) = 'array' THEN timeline ` +
          `ELSE '[]'::jsonb END) AS e WHERE e ->> 'note' = $4) ` +
          `RETURNING id`,
        [tenantId, orderId, entry, note],
      );
      return rows.length > 0;
    });
  }

  /** Attribution-intake ledger row; exactly-once on any unique. */
  async createAttributionSnapshot(
    tenantId: string,
    input: {
      eventId: string;
      orderId: string;
      eventTimeSeconds: number;
      payload: Record<string, unknown>;
    },
  ): Promise<boolean> {
    return this.write(tenantId, (tx) =>
      this.createAttributionSnapshotInTx(tx, tenantId, input),
    );
  }

  /** Tx-composable twin (packet32-B leaf). */
  async createAttributionSnapshotInTx(
    tx: Tx,
    tenantId: string,
    input: {
      eventId: string;
      orderId: string;
      eventTimeSeconds: number;
      payload: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const rows = await tx.query(
      `INSERT INTO "TrackingSnapshot" AS t ` +
        `(tenant_id, id, "eventId", "eventType", "orderId", ` +
        `"eventTime", "actionSource", payload, "createdAt") ` +
        `VALUES ($1, $2, $3, 'AttributionIntake', $4, $5, 'website', ` +
        `$6::jsonb, ${NOW_UTC}) ON CONFLICT DO NOTHING RETURNING t.id`,
      [
        tenantId,
        randomUUID(),
        input.eventId,
        input.orderId,
        String(input.eventTimeSeconds),
        JSON.stringify(input.payload),
      ],
    );
    return rows.length > 0;
  }

  // ── Ingest: bridge extras (exact money) ──────────────────────

  async orderTotalAndProof(
    tenantId: string,
    orderId: string,
  ): Promise<{ total: string; paymentProof: unknown } | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT total::text AS total, "paymentProof" FROM "Order" ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, orderId],
      );
      if (!rows[0]) return null;
      return {
        total: String(rows[0].total),
        paymentProof: rows[0].paymentProof,
      };
    });
  }

  /**
   * Discount + payment-proof in ONE conditional UPDATE.
   * Exact numeric: applied = LEAST(reported, total) when
   * total > 0, total = GREATEST(0, total - applied)
   * (DEC-13; Prisma float path pinned divergence).
   * Proof merges over existing object proof (jsonb ||),
   * non-object proof treated as {} exactly as today.
   * Returns applied discount exact string, or null when
   * no discount leg applied.
   */
  async applyBridgeExtras(
    tenantId: string,
    orderId: string,
    input: {
      discountTotal: string | null;
      proofPatch: Record<string, unknown> | null;
    },
  ): Promise<{
    appliedDiscount: string | null;
    total: string | null;
    paymentProof: unknown;
  }> {
    return this.write(tenantId, (tx) =>
      this.applyBridgeExtrasInTx(tx, tenantId, orderId, input),
    );
  }

  /** Tx-composable twin (packet32-B leaf). */
  async applyBridgeExtrasInTx(
    tx: Tx,
    tenantId: string,
    orderId: string,
    input: {
      discountTotal: string | null;
      proofPatch: Record<string, unknown> | null;
    },
  ): Promise<{
    appliedDiscount: string | null;
    total: string | null;
    paymentProof: unknown;
  }> {
    try {
      const sets: string[] = [];
      const params: unknown[] = [tenantId, orderId];
      if (input.discountTotal !== null) {
        // Validate exactness before binding (never float).
        const reported = new BigNumber(input.discountTotal);
        if (!reported.isFinite() || reported.isLessThanOrEqualTo(0)) {
          throw new Error('discountTotal must be a positive exact decimal');
        }
        params.push(reported.toFixed());
        const p = `$${params.length}`;
        sets.push(
          `discount = CASE WHEN total > 0 THEN LEAST(${p}::numeric, total) ` +
            `ELSE discount END`,
          `"discountType" = CASE WHEN total > 0 THEN 'flat' ` +
            `ELSE "discountType" END`,
          `total = CASE WHEN total > 0 THEN ` +
            `GREATEST(0::numeric, total - LEAST(${p}::numeric, total)) ` +
            `ELSE total END`,
        );
      }
      if (input.proofPatch !== null) {
        params.push(JSON.stringify(input.proofPatch));
        const p = `$${params.length}`;
        sets.push(
          `"paymentProof" = (CASE WHEN jsonb_typeof("paymentProof") = 'object' ` +
            `THEN "paymentProof" ELSE '{}'::jsonb END) || ${p}::jsonb`,
        );
      }
      if (sets.length === 0) {
        return { appliedDiscount: null, total: null, paymentProof: null };
      }
      sets.push(`"updatedAt" = ${NOW_UTC}`);
      const rows = await tx.query(
        `UPDATE "Order" SET ${sets.join(', ')} ` +
          `WHERE tenant_id = $1 AND id = $2 ` +
          `RETURNING discount::text AS discount, total::text AS total, ` +
          `"paymentProof"`,
        params,
      );
      if (!rows[0]) {
        throw codedError('P2025', 'Record to update not found (Order)');
      }
      return {
        appliedDiscount:
          input.discountTotal !== null
            ? new BigNumber(String(rows[0].discount)).toFixed()
            : null,
        total: String(rows[0].total),
        paymentProof: rows[0].paymentProof ?? null,
      };
    } catch (err) {
      rethrowMapped(err, 'Order');
    }
  }

  /**
   * Best-effort leg isolation inside a caller tx: a PG error
   * rolls back to the savepoint (tx survives), a JS error
   * just releases it. Fixed savepoint names only (internal
   * constants, never caller input).
   */
  private async savepointLeg<T>(
    tx: Tx,
    name: 'ingest_bridge_extras' | 'ingest_attribution',
    run: () => Promise<T>,
  ): Promise<{ value: T | null; error: string | null }> {
    await tx.query(`SAVEPOINT ${name}`);
    try {
      const value = await run();
      await tx.query(`RELEASE SAVEPOINT ${name}`);
      return { value, error: null };
    } catch (err) {
      try {
        await tx.query(`ROLLBACK TO SAVEPOINT ${name}`);
        await tx.query(`RELEASE SAVEPOINT ${name}`);
      } catch {
        // Savepoint absent: the caller tx is already aborted;
        // surface the original error, never swallow it.
        throw err;
      }
      return {
        value: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Packet32-B post-create leaf: bridge extras + mapping +
   * attribution snapshot inside the orders.create tx, in
   * today's leg order. Bridge/attribution are best-effort
   * (savepoint-isolated, error returned for caller logging);
   * mapping propagates (P2002 rolls the whole create back,
   * ingest race net reconciles). No external calls, no
   * credential columns — order row fields only.
   */
  async ingestPostCreateInTx(
    tx: {
      query: (text: string, params?: unknown[]) => Promise<Row[]>;
    },
    tenantId: string,
    input: {
      orderId: string;
      storeId: string;
      externalOrderId: string;
      lastExternalStatus: string;
      externalUpdatedAt: Date | null;
      bridge: {
        discountTotal: string | null;
        proofPatch: Record<string, unknown> | null;
      } | null;
      attribution: {
        eventId: string;
        eventTimeSeconds: number;
        payload: Record<string, unknown>;
      } | null;
    },
  ): Promise<{
    appliedDiscount: string | null;
    total: string | null;
    paymentProof: unknown;
    bridgeError: string | null;
    attributionError: string | null;
  }> {
    const t = tx as Tx;
    let bridgeError: string | null = null;
    let attributionError: string | null = null;
    let appliedDiscount: string | null = null;
    let total: string | null = null;
    let paymentProof: unknown = null;
    if (input.bridge) {
      const leg = await this.savepointLeg(t, 'ingest_bridge_extras', () =>
        this.applyBridgeExtrasInTx(t, tenantId, input.orderId, input.bridge!),
      );
      bridgeError = leg.error;
      if (leg.value) {
        appliedDiscount = leg.value.appliedDiscount;
        total = leg.value.total;
        paymentProof = leg.value.paymentProof;
      }
    }
    await this.createOrderMappingInTx(t, tenantId, {
      storeId: input.storeId,
      externalOrderId: input.externalOrderId,
      orderId: input.orderId,
      lastExternalStatus: input.lastExternalStatus,
      externalUpdatedAt: input.externalUpdatedAt,
    });
    if (input.attribution) {
      const leg = await this.savepointLeg(t, 'ingest_attribution', () =>
        this.createAttributionSnapshotInTx(t, tenantId, {
          eventId: input.attribution!.eventId,
          orderId: input.orderId,
          eventTimeSeconds: input.attribution!.eventTimeSeconds,
          payload: input.attribution!.payload,
        }),
      );
      attributionError = leg.error;
    }
    return {
      appliedDiscount,
      total,
      paymentProof,
      bridgeError,
      attributionError,
    };
  }

  // ── Push ─────────────────────────────────────────────────────

  async mappingByOrderId(
    tenantId: string,
    orderId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${MAPPING_COLS} FROM "StoreOrderMapping" AS m ` +
          `WHERE m.tenant_id = $1 AND m."orderId" = $2`,
        [tenantId, orderId],
      );
      return rows[0] ? mapMapping(rows[0]) : null;
    });
  }

  /**
   * Live order for push/write-back: status, trashedAt,
   * displayId, courier fallback columns + latest dispatch,
   * one read tx. CourierService enum read ::text.
   */
  async orderForPush(tenantId: string, orderId: string): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT o.id, o."displayId", ` +
          `(o."trashedAt" AT TIME ZONE 'UTC') AS "trashedAt", ` +
          `o."courierService"::text AS "courierService", ` +
          `o."courierTrackingCode", o."courierConsignmentId", ` +
          `s.name AS "statusName" FROM "Order" AS o ` +
          `JOIN "OrderStatus" AS s ON s.id = o."statusId" AND s.tenant_id = $1 ` +
          `WHERE o.tenant_id = $1 AND o.id = $2`,
        [tenantId, orderId],
      );
      if (!rows[0]) return null;
      const dispatches = await tx.query(
        `SELECT courier, "trackingCode", "consignmentId", "trackingUrl" ` +
          `FROM "Dispatch" WHERE tenant_id = $1 AND "orderId" = $2 ` +
          `ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
        [tenantId, orderId],
      );
      const { statusName, trashedAt, ...rest } = rows[0];
      return {
        ...rest,
        trashedAt: toDateOrNull(trashedAt),
        status: { name: statusName },
        dispatches,
      };
    });
  }

  /** Record confirmed target once; false if already recorded. */
  async markPushed(
    tenantId: string,
    mappingId: string,
    target: string,
  ): Promise<boolean> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "StoreOrderMapping" SET "lastPushedStatus" = $3, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `AND "lastPushedStatus" IS DISTINCT FROM $3 RETURNING id`,
          [tenantId, mappingId, target],
        );
        if (rows.length > 0) return true;
        const existing = await tx.query(
          `SELECT id FROM "StoreOrderMapping" ` +
            `WHERE tenant_id = $1 AND id = $2`,
          [tenantId, mappingId],
        );
        if (!existing[0]) {
          throw codedError(
            'P2025',
            'Record to update not found (StoreOrderMapping)',
          );
        }
        return false;
      } catch (err) {
        rethrowMapped(err, 'StoreOrderMapping');
      }
    });
  }

  // ── Reconcile ────────────────────────────────────────────────

  async connectedAutoSyncStores(
    tenantId: string,
  ): Promise<{ id: string; kind: string }[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id, kind::text AS kind FROM "Store" ` +
          `WHERE tenant_id = $1 AND status = 'CONNECTED' ` +
          `AND "autoSyncEnabled" = true ORDER BY "createdAt", id`,
        [tenantId],
      );
      return rows.map((r) => ({ id: String(r.id), kind: String(r.kind) }));
    });
  }

  /**
   * Window stamp + resume metadata read in one write tx
   * (Prisma: update then findUnique autocommits; missing
   * run -> P2025 exactly as the Prisma update throws).
   */
  async stampSyncRunWindow(
    tenantId: string,
    runId: string,
    windowDays: number,
    wideningReason: string | null | undefined,
  ): Promise<{ metadata: unknown }> {
    return this.write(tenantId, async (tx) => {
      try {
        // Prisma skips undefined fields: wideningReason
        // undefined leaves the column untouched, never NULL.
        const rows =
          wideningReason === undefined
            ? await tx.query(
                `UPDATE "SyncRun" SET "windowDays" = $3 ` +
                  `WHERE tenant_id = $1 AND id = $2 RETURNING metadata`,
                [tenantId, runId, windowDays],
              )
            : await tx.query(
                `UPDATE "SyncRun" SET "windowDays" = $3, ` +
                  `"wideningReason" = $4 ` +
                  `WHERE tenant_id = $1 AND id = $2 RETURNING metadata`,
                [tenantId, runId, windowDays, wideningReason],
              );
        if (!rows[0]) {
          throw codedError('P2025', 'Record to update not found (SyncRun)');
        }
        return { metadata: rows[0].metadata };
      } catch (err) {
        rethrowMapped(err, 'SyncRun');
      }
    });
  }
}
