import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet31-B — stores stock/inventory sync owning closure
 * (proposed key 'stores.stock-sync'; flag OFF, registry + env
 * companions coordinator-owned, NOT edited here — ClosureKey
 * cast goes away at integration, packet30-C pattern).
 *
 * Owning closure = every direct Prisma leg of
 * StockStatusSyncService (20 sites): notify fan-out reads,
 * store/product/variant evaluation reads, product/variant
 * mapping reads, parent-mapping reads for variant provider
 * calls (x4), sweep + audit assignment paging, combo child
 * availability, physical-inventory quantity, version inputs
 * (managed ledger + physical max), and the mapping
 * lastEvaluatedVersion bump (product + variant).
 * SyncRun legs (begin/finish/recordItem/recordAttempt/
 * upsertIssue) already dual-path under their own closures
 * (stores-sync-exactly-once / stores-writes) — untouched.
 *
 * No caller Prisma tx spans any leg (each was an autocommit
 * read or updateMany) and every provider/queue call stays
 * OUTSIDE any tx exactly as today (precompute pattern):
 * read state -> external push/read-back -> bump version.
 * Legs that Prisma issued back-to-back gating one decision
 * share one withTenant read tx (notify assignments+stores,
 * product+variants, version ledger+physical).
 *
 * SECRETS: no credential/token column is ever selected or
 * logged. Store reads select only id/kind/status/
 * autoSyncEnabled plus the single non-secret settings
 * subkey stock evaluation consumes (stockLowThreshold) —
 * never whole settings, capabilities, identityFingerprint
 * or StoreCredential. StoresService.storeWithSecrets (the
 * credential leg) stays Prisma, pinned. Pinned divergence:
 * the settings-only fallback shape handed to a provider
 * when storeWithSecrets fails now carries only
 * stockLowThreshold instead of whole settings.
 *
 * Exactly-once / race hardening (pinned, flag-ON only):
 * - Version bump is monotonic-conditional: UPDATE ... WHERE
 *   lastEvaluatedVersion IS NULL OR lastEvaluatedVersion <
 *   $version. Concurrent evaluations can never regress the
 *   evaluated version (Prisma updateMany overwrote
 *   unconditionally, letting a slow older evaluation
 *   resurrect stale state); re-bumping the same version is
 *   an idempotent no-op. @updatedAt bumped as Prisma does.
 * - Deterministic order where Prisma order was unspecified:
 *   notify stores by id, variants by sortOrder+id, sweep
 *   assignments by productId (audit page already ordered).
 *
 * Exact stock: quantities are INT columns; physical sum is
 * computed in SQL as exact integer arithmetic
 * (SUM(quantity - reservedQuantity)) and returned as a JS
 * number exactly as the Prisma reduce did. No money column
 * is read by this closure.
 *
 * Preserved-as-is (pinned, not fixed here): skipCombo
 * filters ComboItem by "productId" (child product) exactly
 * as the Prisma query does, not by comboId.
 *
 * Context-less callers stay Prisma even flag-ON: selector
 * returns null with no tenant context; enabled-but-unwired
 * throws. SQL-first: parameterized pure SQL on tx.query
 * ($1 placeholders, Rust-shareable), explicit tenant_id +
 * RLS, TIMESTAMP(3) read AT TIME ZONE 'UTC'. Golden:
 * src/stores/__tests__/packet31b-stores-stock-sync.golden.spec.ts.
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

// Coordinator registers this key + env companions at
// packet31 integration (not touched here).
const STOCK_SYNC_KEY = 'stores.stock-sync' as ClosureKey;

export function storesStockSync(
  flags: ClosureFlagsService | undefined,
  repository: StoresStockSyncDrizzleRepository | undefined,
): { repository: StoresStockSyncDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(STOCK_SYNC_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${STOCK_SYNC_KEY}" is enabled but DatabaseService is not ` +
        'wired into StoresModule; refusing to silently fall ' +
        'back to Prisma',
    );
  }
  return { repository, tenantId };
}

type Row = Record<string, unknown>;
type Tx = Pick<TenantTx, 'query'>;

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value as string);
}

const STORE_COLS =
  `tenant_id AS "tenantId", id, kind::text AS kind, ` +
  `status::text AS status, "autoSyncEnabled", ` +
  `(settings -> 'stockLowThreshold') AS "stockLowThreshold"`;

function mapStore(row: Row): Row {
  const { stockLowThreshold, ...rest } = row;
  const settings: Record<string, unknown> = {};
  if (stockLowThreshold !== null && stockLowThreshold !== undefined) {
    settings.stockLowThreshold = stockLowThreshold;
  }
  return { ...rest, settings };
}

const PRODUCT_COLS =
  `tenant_id AS "tenantId", id, type, status, "isActive", ` +
  `"availabilityMode"::text AS "availabilityMode", "lowStockQty", ` +
  `stock AS "managedStockQuantity", "reservedStock", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

const VARIANT_COLS =
  `tenant_id AS "tenantId", id, "productId", "isActive", ` +
  `stock AS "managedStockQuantity", "reservedStock", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

function mapDated(row: Row): Row {
  return { ...row, updatedAt: toDate(row.updatedAt) };
}

export class StoresStockSyncDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }
  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  /** notifyStockChanged fan-out: assignments + connected non-NATIVE stores, one read tx. */
  async notifyStoreIds(tenantId: string, productId: string): Promise<string[]> {
    return this.read(tenantId, async (tx) => {
      const assignments = await tx.query(
        `SELECT "storeId" FROM "ProductStoreAssignment" ` +
          `WHERE tenant_id = $1 AND "productId" = $2`,
        [tenantId, productId],
      );
      if (assignments.length === 0) return [];
      const stores = await tx.query(
        `SELECT id FROM "Store" WHERE tenant_id = $1 ` +
          `AND id = ANY($2::text[]) AND kind <> 'NATIVE' ` +
          `AND status = 'CONNECTED' ORDER BY id`,
        [tenantId, assignments.map((a) => String(a.storeId))],
      );
      return stores.map((s) => String(s.id));
    });
  }

  async stockStore(tenantId: string, storeId: string): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${STORE_COLS} FROM "Store" ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, storeId],
      );
      return rows[0] ? mapStore(rows[0]) : null;
    });
  }

  /** Daily audit store list, id order exactly as Prisma. */
  async auditStores(tenantId: string): Promise<Row[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${STORE_COLS} FROM "Store" WHERE tenant_id = $1 ` +
          `AND kind <> 'NATIVE' AND status = 'CONNECTED' ` +
          `AND "autoSyncEnabled" = true ORDER BY id ASC`,
        [tenantId],
      );
      return rows.map(mapStore);
    });
  }

  /** Product + variants in one read tx (Prisma include). */
  async productWithVariants(
    tenantId: string,
    productId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const products = await tx.query(
        `SELECT ${PRODUCT_COLS} FROM "Product" ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, productId],
      );
      if (!products[0]) return null;
      const variants = await tx.query(
        `SELECT ${VARIANT_COLS} FROM "ProductVariant" ` +
          `WHERE tenant_id = $1 AND "productId" = $2 ` +
          `ORDER BY "sortOrder" ASC, id ASC`,
        [tenantId, productId],
      );
      return { ...mapDated(products[0]), variants: variants.map(mapDated) };
    });
  }

  async variantById(tenantId: string, variantId: string): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${VARIANT_COLS} FROM "ProductVariant" ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, variantId],
      );
      return rows[0] ? mapDated(rows[0]) : null;
    });
  }

  async productMapping(
    tenantId: string,
    storeId: string,
    productId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT tenant_id AS "tenantId", id, "storeId", "productId", ` +
          `"externalId", "lastEvaluatedVersion" ` +
          `FROM "StoreProductMapping" WHERE tenant_id = $1 ` +
          `AND "storeId" = $2 AND "productId" = $3`,
        [tenantId, storeId, productId],
      );
      return rows[0] ?? null;
    });
  }

  async variantMapping(
    tenantId: string,
    storeId: string,
    variantId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT tenant_id AS "tenantId", id, "storeId", "productId", ` +
          `"variantId", "externalId", "lastEvaluatedVersion" ` +
          `FROM "StoreVariantMapping" WHERE tenant_id = $1 ` +
          `AND "storeId" = $2 AND "variantId" = $3`,
        [tenantId, storeId, variantId],
      );
      return rows[0] ?? null;
    });
  }

  /** sweepStore: available assignments, bounded 500. */
  async sweepProductIds(tenantId: string, storeId: string): Promise<string[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "productId" FROM "ProductStoreAssignment" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND available = true ` +
          `ORDER BY "productId" ASC LIMIT 500`,
        [tenantId, storeId],
      );
      return rows.map((r) => String(r.productId));
    });
  }

  /** Daily audit assignment page, cursor + order exactly as Prisma. */
  async auditAssignmentPage(
    tenantId: string,
    storeId: string,
    pageCursor: string | undefined,
    limit: number,
  ): Promise<string[]> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT "productId" FROM "ProductStoreAssignment" ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 ` +
          `AND ($3::text IS NULL OR "productId" > $3) ` +
          `ORDER BY "productId" ASC LIMIT $4`,
        [tenantId, storeId, pageCursor ?? null, limit],
      );
      return rows.map((r) => String(r.productId));
    });
  }

  /**
   * Combo child availability rows. Exact Prisma semantics:
   * filtered by ComboItem."productId" (pinned, see header),
   * child product/variant stock fields joined tenant-scoped.
   */
  async comboChildren(
    tenantId: string,
    productId: string,
  ): Promise<
    {
      product: Row | null;
      variant: Row | null;
    }[]
  > {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT p.id AS "pId", ` +
          `p."availabilityMode"::text AS "pAvailabilityMode", ` +
          `p.stock AS "pManagedStockQuantity", ` +
          `p."reservedStock" AS "pReservedStock", ` +
          `v.id AS "vId", v.stock AS "vManagedStockQuantity", ` +
          `v."reservedStock" AS "vReservedStock" ` +
          `FROM "ComboItem" ci ` +
          `LEFT JOIN "Product" p ON p.id = ci."productId" ` +
          `AND p.tenant_id = $1 ` +
          `LEFT JOIN "ProductVariant" v ON v.id = ci."variantId" ` +
          `AND v.tenant_id = $1 ` +
          `WHERE ci.tenant_id = $1 AND ci."productId" = $2 ` +
          `ORDER BY ci.id ASC`,
        [tenantId, productId],
      );
      return rows.map((r) => ({
        product: r.pId
          ? {
              id: r.pId,
              availabilityMode: r.pAvailabilityMode,
              managedStockQuantity: r.pManagedStockQuantity,
              reservedStock: r.pReservedStock,
            }
          : null,
        variant: r.vId
          ? {
              id: r.vId,
              managedStockQuantity: r.vManagedStockQuantity,
              reservedStock: r.vReservedStock,
            }
          : null,
      }));
    });
  }

  /**
   * INVENTORY_CONTROLLED quantity: exact integer
   * SUM(quantity - reservedQuantity). allVariants mirrors
   * the Prisma where for a variable product with no variant
   * target (productId only); otherwise variantId matches
   * exactly, NULL matching NULL (Prisma variantId: null).
   */
  async physicalQuantity(
    tenantId: string,
    productId: string,
    variantId: string | null,
    allVariants: boolean,
  ): Promise<number> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT COALESCE(SUM(quantity - "reservedQuantity"), 0)::text ` +
          `AS qty FROM "PhysicalInventory" WHERE tenant_id = $1 ` +
          `AND "productId" = $2 ` +
          `AND ($3::boolean OR "variantId" IS NOT DISTINCT FROM $4::text)`,
        [tenantId, productId, allVariants, variantId],
      );
      return Number(rows[0]?.qty ?? 0);
    });
  }

  /**
   * Version inputs in one read tx: latest managed-ledger
   * performedAt (Prisma findFirst desc; variantId NULL
   * matches NULL exactly) + physical max updatedAt when
   * inventory-controlled. Caller keeps its .catch-to-null
   * parity per input via the flags it passes.
   */
  async versionInputs(
    tenantId: string,
    productId: string,
    variantId: string | null,
    inventoryControlled: boolean,
  ): Promise<{ ledgerAt: Date | null; physicalAt: Date | null }> {
    return this.read(tenantId, async (tx) => {
      const ledger = await tx.query(
        `SELECT (MAX("performedAt") AT TIME ZONE 'UTC') AS "performedAt" ` +
          `FROM "ManagedStockLedger" WHERE tenant_id = $1 ` +
          `AND "productId" = $2 ` +
          `AND "variantId" IS NOT DISTINCT FROM $3::text`,
        [tenantId, productId, variantId],
      );
      let physicalAt: Date | null = null;
      if (inventoryControlled) {
        const agg = await tx.query(
          `SELECT (MAX("updatedAt") AT TIME ZONE 'UTC') AS "updatedAt" ` +
            `FROM "PhysicalInventory" WHERE tenant_id = $1 ` +
            `AND "productId" = $2 ` +
            `AND ($3::text IS NULL OR "variantId" = $3)`,
          [tenantId, productId, variantId],
        );
        physicalAt = toDate(agg[0]?.updatedAt);
      }
      return { ledgerAt: toDate(ledger[0]?.performedAt), physicalAt };
    });
  }

  /**
   * Monotonic version bump (see header). Returns rows
   * actually advanced; 0 = already at/past this version or
   * mapping gone — both silent no-ops, as updateMany was.
   */
  async bumpProductVersion(
    tenantId: string,
    storeId: string,
    productId: string,
    version: string,
  ): Promise<number> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `UPDATE "StoreProductMapping" SET ` +
          `"lastEvaluatedVersion" = $4, "updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND "productId" = $3 ` +
          `AND ("lastEvaluatedVersion" IS NULL ` +
          `OR "lastEvaluatedVersion" < $4) RETURNING id`,
        [tenantId, storeId, productId, version],
      );
      return rows.length;
    });
  }

  async bumpVariantVersion(
    tenantId: string,
    storeId: string,
    variantId: string,
    version: string,
  ): Promise<number> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `UPDATE "StoreVariantMapping" SET ` +
          `"lastEvaluatedVersion" = $4, "updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND "storeId" = $2 AND "variantId" = $3 ` +
          `AND ("lastEvaluatedVersion" IS NULL ` +
          `OR "lastEvaluatedVersion" < $4) RETURNING id`,
        [tenantId, storeId, variantId, version],
      );
      return rows.length;
    });
  }
}
