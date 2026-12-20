import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet30-C — stores sync/ingest residue (proposed keys
 * 'stores.category-sync', 'stores.webhook-ingest',
 * 'stores.sync-maintenance'; all flag OFF, registry + env
 * companions coordinator-owned, NOT edited here — ClosureKey
 * casts go away at integration, packet19a/27-D pattern).
 *
 * Converted whole-leg clusters (each Prisma leg was one
 * autocommit or a read immediately gating one external call;
 * no caller Prisma tx spans them, so each converts as its
 * own withTenant tx without splitting anything):
 * - CategorySyncService (7 sites): category chain walk
 *   (recursive CTE, cycle-guarded), mapping reads, mapping
 *   create, rename path update, move refs (mapping+parent
 *   in ONE read tx). Provider ensure/rename/move calls stay
 *   OUTSIDE any tx exactly as today (precompute pattern):
 *   read mapping -> external call -> write mapping.
 * - StoreWebhookService intake legs (9 sites): store gate
 *   read, delivery dedupe claim (create + duplicate bump),
 *   Woo unseen-order mapping check, ack displayId lookup,
 *   bridge SKU resolution (3 reads, one tx), product-topic
 *   mapping lookup. HMAC verify (credential read stays in
 *   StoresService.storeWithSecrets, pinned), enqueue,
 *   lead/review ingest all stay OUTSIDE any tx.
 * - SyncRetentionService + SyncNotifyService +
 *   SyncQueuesService (21 legs): retention audit run
 *   create/finish, bounded purge batches (5 tables +
 *   resolved issues), purge-failure issue report, notify
 *   store-name read, queue provider-kind read. Email send
 *   and queue add stay OUTSIDE any tx. Each purge batch is
 *   ONE bounded DELETE (partial progress per batch exactly
 *   as Prisma autocommits; never one long purge tx).
 *   isRestoreWriteBlocked stays Prisma (restore infra flag,
 *   not tenant data).
 *
 * SECRETS: no credential/token column is ever selected,
 * inserted or logged. The Store gate read selects only
 * id/kind/status/autoSyncEnabled plus the two non-secret
 * settings subkeys the scope gates read (syncScope,
 * syncDirection) — never the whole settings JSON, never
 * capabilities/identityFingerprint, never StoreCredential.
 *
 * Exactly-once hardening (pinned divergences, flag-ON only):
 * - Delivery claim is ONE atomic INSERT ... ON CONFLICT
 *   ("deliveryKey") DO UPDATE occurrences+1 (tenant+store
 *   guarded) instead of create-then-P2002-then-update:
 *   concurrent duplicates serialise on the unique index,
 *   exactly one caller sees inserted=true, occurrences
 *   exact. A cross-tenant/store key collision returns no
 *   row and reads as duplicate (never re-enqueue, never
 *   bump another tenant's row).
 * - Category mapping create is ON CONFLICT
 *   ("storeId","categoryId") DO NOTHING + tenant-guarded
 *   re-read in the same tx: a concurrent ensure adopts the
 *   existing mapping instead of throwing P2002 into sync.
 * - Purge-failure issue is one atomic upsert on
 *   ("storeId",code,"objectKey") instead of
 *   find-then-create/update (occurrences exact under
 *   concurrent purge failures).
 * - Deterministic tiebreakers where Prisma order was
 *   unspecified (first store by createdAt+id, SKU fallback
 *   by id, purge batches by cutoff column+id).
 *
 * Context-less callers stay Prisma even flag-ON (webhook
 * intake without a resolver, retention fan-out before
 * runPerTenant): selectors return null with no tenant
 * context; enabled-but-unwired still throws.
 *
 * NOT in this closure (still pinned): product/stock sync +
 * mappings/field-states, order ingest/push/reconcile,
 * product import, bridge companion/tracking/config-push,
 * OAuth, and every credential/token column.
 *
 * SQL-first: parameterized pure SQL on tx.query ($1
 * placeholders, Rust-shareable), TIMESTAMP(3) read
 * AT TIME ZONE 'UTC' / written (now() AT TIME ZONE 'UTC'),
 * @updatedAt/lastSeenAt bumped on every update exactly as
 * Prisma does, ids app-generated. Error parity: 23505 ->
 * P2002, 23503 -> P2003, missing/other-tenant update ->
 * P2025. Golden: src/stores/__tests__/
 * packet30c-stores-sync-ingest.golden.spec.ts (DEC-22).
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

// Coordinator registers these keys + env companions at
// packet30 integration (not touched here).
const CATEGORY_SYNC_KEY = 'stores.category-sync' as ClosureKey;
const WEBHOOK_INGEST_KEY = 'stores.webhook-ingest' as ClosureKey;
const SYNC_MAINTENANCE_KEY = 'stores.sync-maintenance' as ClosureKey;

function selector(
  key: ClosureKey,
  flags: ClosureFlagsService | undefined,
  repository: StoresSyncIngestDrizzleRepository | undefined,
): { repository: StoresSyncIngestDrizzleRepository; tenantId: string } | null {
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

export function storesCategorySync(
  flags: ClosureFlagsService | undefined,
  repository: StoresSyncIngestDrizzleRepository | undefined,
) {
  return selector(CATEGORY_SYNC_KEY, flags, repository);
}
export function storesWebhookIngest(
  flags: ClosureFlagsService | undefined,
  repository: StoresSyncIngestDrizzleRepository | undefined,
) {
  return selector(WEBHOOK_INGEST_KEY, flags, repository);
}
export function storesSyncMaintenance(
  flags: ClosureFlagsService | undefined,
  repository: StoresSyncIngestDrizzleRepository | undefined,
) {
  return selector(SYNC_MAINTENANCE_KEY, flags, repository);
}

const CATEGORY_MAPPING_COLS =
  `tenant_id AS "tenantId", id, "storeId", "categoryId", ` +
  `"externalTermId", "externalPath", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

function mapCategoryMapping(row: Row): Row {
  return {
    ...row,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Fixed purge allowlist — table/cutoff column never caller input. */
const PURGE_TABLES = {
  syncRunItem: ['SyncRunItem', 'createdAt'],
  syncRun: ['SyncRun', 'startedAt'],
  syncAttempt: ['SyncAttempt', 'createdAt'],
  storeWebhookDelivery: ['StoreWebhookDelivery', 'lastSeenAt'],
  storeHealthCheck: ['StoreHealthCheck', 'checkedAt'],
} as const;
export type RetentionPurgeModel = keyof typeof PURGE_TABLES;

export class StoresSyncIngestDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }
  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  // ── CategorySyncService ──────────────────────────────────────

  /** Leaf->root chain, cycle-guarded, returned root->leaf. */
  async categoryChain(
    tenantId: string,
    leafId: string,
  ): Promise<{ id: string; name: string; parentId: string | null }[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `WITH RECURSIVE chain AS (` +
          `SELECT id, name, "parentId", 0 AS depth, ARRAY[id] AS seen ` +
          `FROM "Category" WHERE tenant_id = $1 AND id = $2 ` +
          `UNION ALL ` +
          `SELECT c.id, c.name, c."parentId", chain.depth + 1, ` +
          `chain.seen || c.id FROM "Category" c ` +
          `JOIN chain ON c.id = chain."parentId" ` +
          `WHERE c.tenant_id = $1 AND NOT (c.id = ANY(chain.seen))) ` +
          `SELECT id, name, "parentId" FROM chain ORDER BY depth DESC`,
        [tenantId, leafId],
      );
      return rows as { id: string; name: string; parentId: string | null }[];
    });
  }

  async categoryMapping(
    tenantId: string,
    storeId: string,
    categoryId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${CATEGORY_MAPPING_COLS} FROM "StoreCategoryMapping" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND "categoryId" = $3`,
        [tenantId, storeId, categoryId],
      );
      return rows[0] ? mapCategoryMapping(rows[0]) : null;
    });
  }

  /**
   * Insert-or-adopt: concurrent ensure for the same
   * (store, category) adopts the winner's mapping.
   */
  async createCategoryMapping(
    tenantId: string,
    input: {
      storeId: string;
      categoryId: string;
      externalTermId: string;
      externalPath: string;
    },
  ): Promise<{ row: Row; created: boolean }> {
    return this.write(tenantId, async (tx) => {
      try {
        const inserted = await tx.query(
          `INSERT INTO "StoreCategoryMapping" ` +
            `(tenant_id, id, "storeId", "categoryId", "externalTermId", ` +
            `"externalPath", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, ${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT ("storeId", "categoryId") DO NOTHING ` +
            `RETURNING ${CATEGORY_MAPPING_COLS}`,
          [
            tenantId,
            randomUUID(),
            input.storeId,
            input.categoryId,
            input.externalTermId,
            input.externalPath,
          ],
        );
        if (inserted[0]) {
          return { row: mapCategoryMapping(inserted[0]), created: true };
        }
        const existing = await tx.query(
          `SELECT ${CATEGORY_MAPPING_COLS} FROM "StoreCategoryMapping" ` +
            `WHERE tenant_id = $1 AND "storeId" = $2 AND "categoryId" = $3`,
          [tenantId, input.storeId, input.categoryId],
        );
        if (!existing[0]) {
          // Conflict row belongs to another tenant (store ids are
          // globally unique uuids, so this is defensive only).
          throw codedError(
            'P2002',
            'Unique constraint failed (StoreCategoryMapping)',
          );
        }
        return { row: mapCategoryMapping(existing[0]), created: false };
      } catch (err) {
        rethrowMapped(err, 'StoreCategoryMapping');
      }
    });
  }

  async updateCategoryMappingPath(
    tenantId: string,
    id: string,
    externalPath: string,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "StoreCategoryMapping" SET "externalPath" = $3, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
          [tenantId, id, externalPath],
        );
        if (!rows[0]) {
          throw codedError(
            'P2025',
            'Record to update not found (StoreCategoryMapping)',
          );
        }
      } catch (err) {
        rethrowMapped(err, 'StoreCategoryMapping');
      }
    });
  }

  /** move(): mapping + parent mapping in one read tx. */
  async categoryMoveRefs(
    tenantId: string,
    storeId: string,
    categoryId: string,
    newParentCategoryId: string | null,
  ): Promise<{ mapping: Row | null; parent: Row | null }> {
    return this.read(tenantId, async (tx) => {
      const one = async (catId: string) => {
        const rows = await tx.query(
          `SELECT ${CATEGORY_MAPPING_COLS} FROM "StoreCategoryMapping" ` +
            `WHERE tenant_id = $1 AND "storeId" = $2 AND "categoryId" = $3`,
          [tenantId, storeId, catId],
        );
        return rows[0] ? mapCategoryMapping(rows[0]) : null;
      };
      const mapping = await one(categoryId);
      const parent = newParentCategoryId
        ? await one(newParentCategoryId)
        : null;
      return { mapping, parent };
    });
  }

  // ── StoreWebhookService intake legs ──────────────────────────

  /**
   * Store gate read: only the fields intake consumes.
   * settings is reconstructed from the two non-secret
   * subkeys the scope gates read — never whole settings.
   */
  async webhookStore(tenantId: string, storeId: string): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT tenant_id AS "tenantId", id, kind::text AS kind, ` +
          `status::text AS status, "autoSyncEnabled", ` +
          `(settings -> 'syncScope') AS "syncScope", ` +
          `(settings -> 'syncDirection') AS "syncDirection" ` +
          `FROM "Store" WHERE tenant_id = $1 AND id = $2`,
        [tenantId, storeId],
      );
      if (!rows[0]) return null;
      const { syncScope, syncDirection, ...rest } = rows[0];
      const settings: Record<string, unknown> = {};
      if (syncScope !== null && syncScope !== undefined) {
        settings.syncScope = syncScope;
      }
      if (syncDirection !== null && syncDirection !== undefined) {
        settings.syncDirection = syncDirection;
      }
      return { ...rest, settings };
    });
  }

  /**
   * Atomic delivery claim. inserted=true only for the first
   * delivery; duplicates bump occurrences exactly once each.
   * Cross-tenant/store collision: duplicate, no bump.
   */
  async claimWebhookDelivery(
    tenantId: string,
    input: { storeId: string; deliveryKey: string; topic: string | null },
  ): Promise<{ inserted: boolean; occurrences: number | null }> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `INSERT INTO "StoreWebhookDelivery" ` +
            `(tenant_id, id, "storeId", "deliveryKey", topic, occurrences, ` +
            `"firstSeenAt", "lastSeenAt") ` +
            `VALUES ($1, $2, $3, $4, $5, 1, ${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT ("deliveryKey") DO UPDATE SET ` +
            `occurrences = "StoreWebhookDelivery".occurrences + 1, ` +
            `"lastSeenAt" = ${NOW_UTC} ` +
            `WHERE "StoreWebhookDelivery".tenant_id = $1 ` +
            `AND "StoreWebhookDelivery"."storeId" = $3 ` +
            `RETURNING occurrences, (xmax = 0) AS inserted`,
          [
            tenantId,
            randomUUID(),
            input.storeId,
            input.deliveryKey,
            input.topic,
          ],
        );
        if (!rows[0]) return { inserted: false, occurrences: null };
        return {
          inserted: rows[0].inserted === true,
          occurrences: Number(rows[0].occurrences),
        };
      } catch (err) {
        rethrowMapped(err, 'StoreWebhookDelivery');
      }
    });
  }

  async orderMappingExists(
    tenantId: string,
    storeId: string,
    externalOrderId: string,
  ): Promise<boolean> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "orderId" FROM "StoreOrderMapping" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND "externalOrderId" = $3`,
        [tenantId, storeId, externalOrderId],
      );
      return rows.length > 0;
    });
  }

  async orderMappingDisplayId(
    tenantId: string,
    storeId: string,
    externalOrderId: string,
  ): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT o."displayId" AS "displayId" FROM "StoreOrderMapping" m ` +
          `JOIN "Order" o ON o.id = m."orderId" AND o.tenant_id = $1 ` +
          `WHERE m.tenant_id = $1 AND m."storeId" = $2 ` +
          `AND m."externalOrderId" = $3`,
        [tenantId, storeId, externalOrderId],
      );
      return rows[0] ? String(rows[0].displayId ?? '') || null : null;
    });
  }

  async productMappingProductId(
    tenantId: string,
    storeId: string,
    externalId: string,
  ): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "productId" FROM "StoreProductMapping" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND "externalId" = $3`,
        [tenantId, storeId, externalId],
      );
      return rows[0] ? String(rows[0].productId) : null;
    });
  }

  /** Bridge SKU resolution, precedence preserved, one read tx. */
  async resolveBridgeSku(
    tenantId: string,
    storeId: string,
    sku: string,
  ): Promise<{ productId?: string; variantId?: string }> {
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
        };
      }
      const product = await tx.query(
        `SELECT id FROM "Product" WHERE tenant_id = $1 AND sku = $2 ` +
          `ORDER BY id LIMIT 1`,
        [tenantId, sku],
      );
      if (product[0]) return { productId: String(product[0].id) };
      return {};
    });
  }

  // ── Sync maintenance (retention / notify / queues) ───────────

  async retentionAuditBegin(
    tenantId: string,
    correlationId: string | undefined,
  ): Promise<string> {
    return this.write(tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO "SyncRun" (tenant_id, id, scope, status, ` +
          `"triggerType", "correlationId", "startedAt", "createdAt") ` +
          `VALUES ($1, $2, 'MAINTENANCE', 'RUNNING', 'SYSTEM', $3, ` +
          `${NOW_UTC}, ${NOW_UTC})`,
        [tenantId, id, correlationId ?? null],
      );
      return id;
    });
  }

  async retentionAuditFinish(
    tenantId: string,
    id: string,
    input: {
      status: string;
      finishedAt: Date;
      totalCount: number;
      failedCount: number;
    },
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `UPDATE "SyncRun" SET status = $3, ` +
          `"finishedAt" = ($4::timestamptz AT TIME ZONE 'UTC'), ` +
          `"skippedCount" = 0, "createdCount" = 0, "updatedCount" = 0, ` +
          `"failedCount" = $5, "totalCount" = $6 ` +
          `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
        [
          tenantId,
          id,
          input.status,
          input.finishedAt.toISOString(),
          input.failedCount,
          input.totalCount,
        ],
      );
      if (!rows[0]) {
        throw codedError('P2025', 'Record to update not found (SyncRun)');
      }
    });
  }

  /** One bounded purge batch; returns rows deleted. */
  async retentionPurgeBatch(
    tenantId: string,
    model: RetentionPurgeModel,
    cutoff: Date,
    batch: number,
  ): Promise<number> {
    const [table, column] = PURGE_TABLES[model];
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `DELETE FROM "${table}" WHERE tenant_id = $1 AND id IN (` +
          `SELECT id FROM "${table}" WHERE tenant_id = $1 ` +
          `AND "${column}" < ($2::timestamptz AT TIME ZONE 'UTC') ` +
          `ORDER BY "${column}", id LIMIT $3) RETURNING id`,
        [tenantId, cutoff.toISOString(), batch],
      );
      return rows.length;
    });
  }

  /** Resolved/ignored issues past cutoff; OPEN never deleted. */
  async retentionPurgeIssuesBatch(
    tenantId: string,
    cutoff: Date,
    batch: number,
  ): Promise<number> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `DELETE FROM "StoreSyncIssue" WHERE tenant_id = $1 AND id IN (` +
          `SELECT id FROM "StoreSyncIssue" WHERE tenant_id = $1 ` +
          `AND status IN ('RESOLVED', 'IGNORED') AND (` +
          `"resolvedAt" < ($2::timestamptz AT TIME ZONE 'UTC') OR ` +
          `("resolvedAt" IS NULL AND ` +
          `"lastSeenAt" < ($2::timestamptz AT TIME ZONE 'UTC'))) ` +
          `ORDER BY "lastSeenAt", id LIMIT $3) RETURNING id`,
        [tenantId, cutoff.toISOString(), batch],
      );
      return rows.length;
    });
  }

  /**
   * Purge-failure self-report: first store + atomic issue
   * upsert in one tx. Returns false when no store exists.
   * Email stays with the caller, after this commits.
   */
  async reportRetentionFailure(
    tenantId: string,
    message: string,
  ): Promise<boolean> {
    return this.write(tenantId, async (tx) => {
      const stores = await tx.query(
        `SELECT id FROM "Store" WHERE tenant_id = $1 ` +
          `ORDER BY "createdAt", id LIMIT 1`,
        [tenantId],
      );
      if (!stores[0]) return false;
      const rows = await tx.query(
        `INSERT INTO "StoreSyncIssue" (tenant_id, id, "storeId", code, ` +
          `"objectType", "objectKey", message, status, occurrences, ` +
          `"firstSeenAt", "lastSeenAt") VALUES ($1, $2, $3, ` +
          `'RETENTION_PURGE_FAILED', 'PRODUCT', 'global:retention-purge', ` +
          `$4, 'OPEN', 1, ${NOW_UTC}, ${NOW_UTC}) ` +
          `ON CONFLICT ("storeId", code, "objectKey") DO UPDATE SET ` +
          `occurrences = "StoreSyncIssue".occurrences + 1, ` +
          `message = $4, "lastSeenAt" = ${NOW_UTC} ` +
          `WHERE "StoreSyncIssue".tenant_id = $1 RETURNING id`,
        [tenantId, randomUUID(), String(stores[0].id), message],
      );
      return rows.length > 0;
    });
  }

  async storeName(tenantId: string, storeId: string): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT name FROM "Store" WHERE tenant_id = $1 AND id = $2`,
        [tenantId, storeId],
      );
      return rows[0] ? String(rows[0].name) : null;
    });
  }

  async storeKind(tenantId: string, storeId: string): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT kind::text AS kind FROM "Store" ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, storeId],
      );
      return rows[0] ? String(rows[0].kind) : null;
    });
  }
}
