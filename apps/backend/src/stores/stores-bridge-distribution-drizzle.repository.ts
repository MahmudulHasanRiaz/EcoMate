import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet31-E — stores residue: bridge-config-push read legs +
 * distribution bulk pre-reads (proposed keys
 * 'stores.bridge-config-push', 'stores.distribution-bulk'; all
 * flag OFF, registry + env companions coordinator-owned, NOT
 * edited here — ClosureKey casts go away at integration,
 * packet30-C pattern).
 *
 * Providers census: providers/** contains NO Prisma delegate
 * sites (pure HTTP contract implementations); its only DB legs
 * are the non-secret store/config reads in
 * BridgeConfigPushService converted here. Credential legs
 * (StoresService.storeWithSecrets/loadSecrets) stay Prisma,
 * pinned secret class.
 *
 * Converted legs (13; each was a Prisma autocommit read gating
 * an external provider call or a per-row upsert loop, so each
 * cluster converts as one read-only withTenant tx; provider
 * pushes stay OUTSIDE any tx exactly as today):
 * - connectedCustomStores (1): CUSTOM+CONNECTED store rows.
 * - configSources (4): coupons + system settings + active
 *   shipping options + active zone groups, one read tx
 *   (snapshot-consistent payload; Prisma Promise.all could
 *   straddle a concurrent edit — pinned hardening).
 * - paymentVerdictInputs (3): order mapping + store + order
 *   displayId, one read tx.
 * - reviewPushInputs (2): review+product SKU join + connected
 *   custom stores, one read tx.
 * - distributionBulkInputs (2): product existence + store
 *   id/kind list for bulkSet (writes already dual-path under
 *   'stores.writes'; pre-reads were the residue).
 * - distributionStoreList (1): runBulkJob store list.
 *
 * SECRETS: Store.settings JSON is never selected whole. Only
 * the four non-secret subkeys the custom-bridge provider
 * reads (baseUrl, mediaProbeUrl, shop, site) are projected;
 * any other settings key (incl. secret-shaped ones) never
 * leaves the DB on this path. Pinned divergence, flag-ON
 * only: the settings-only fallback shape (storeWithSecrets
 * failure) carries those four subkeys instead of the whole
 * settings object — provider behaviour identical.
 * identityFingerprint/capabilities/StoreCredential are never
 * selected.
 *
 * NOT converted (pinned): BridgeConfigPushService
 * .pushConfigToStore store-by-id lookup — it discovers the
 * tenant (no tenant context exists yet), a system-lookup leg;
 * its buildPayload inside the resolved tenant context DOES
 * convert. Context-less callers stay Prisma even flag-ON:
 * selectors return null with no tenant context (explicit
 * tenantId argument honoured where the caller resolved one);
 * enabled-but-unwired still throws.
 *
 * Money: Decimal columns selected ::text (exact string, no
 * float); the existing pure payload builder converts taka to
 * poisha identically for Decimal|string input. Dates read
 * AT TIME ZONE 'UTC'. Deterministic tiebreakers added where
 * Prisma order was unspecified (coupons createdAt+id,
 * shipping sortOrder+id, stores createdAt+id) — pinned.
 *
 * SQL-first: parameterized pure SQL on tx.query ($1
 * placeholders, Rust-shareable), explicit tenant_id predicate
 * + RLS, one shared pool via DatabaseService. Golden:
 * src/stores/__tests__/
 * packet31e-stores-bridge-distribution.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

type Row = Record<string, unknown>;
type Tx = Pick<TenantTx, 'query'>;

// Coordinator registers these keys + env companions at
// packet31 integration (not touched here).
const BRIDGE_CONFIG_PUSH_KEY = 'stores.bridge-config-push' as ClosureKey;
const DISTRIBUTION_BULK_KEY = 'stores.distribution-bulk' as ClosureKey;

function selector(
  key: ClosureKey,
  flags: ClosureFlagsService | undefined,
  repository: StoresBridgeDistributionDrizzleRepository | undefined,
  explicitTenantId?: string,
): {
  repository: StoresBridgeDistributionDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = explicitTenantId ?? getTenantContext()?.tenantId;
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

export function storesBridgeConfigPush(
  flags: ClosureFlagsService | undefined,
  repository: StoresBridgeDistributionDrizzleRepository | undefined,
  explicitTenantId?: string,
) {
  return selector(BRIDGE_CONFIG_PUSH_KEY, flags, repository, explicitTenantId);
}

export function storesDistributionBulk(
  flags: ClosureFlagsService | undefined,
  repository: StoresBridgeDistributionDrizzleRepository | undefined,
) {
  return selector(DISTRIBUTION_BULK_KEY, flags, repository);
}

/** Non-secret settings subkeys only — never the whole JSON. */
const STORE_COLS =
  `id, kind, status, ` +
  `jsonb_strip_nulls(jsonb_build_object(` +
  `'baseUrl', settings->'baseUrl', ` +
  `'mediaProbeUrl', settings->'mediaProbeUrl', ` +
  `'shop', settings->'shop', ` +
  `'site', settings->'site')) AS settings`;

export interface BridgeStoreRow {
  id: string;
  kind: string;
  status: string;
  settings: Record<string, unknown>;
}

export class StoresBridgeDistributionDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  private async connectedCustomStoresTx(
    tx: Tx,
    tenantId: string,
  ): Promise<BridgeStoreRow[]> {
    const rows = await tx.query(
      `SELECT ${STORE_COLS} FROM "Store" ` +
        `WHERE tenant_id = $1 AND kind = 'CUSTOM' AND status = 'CONNECTED' ` +
        `ORDER BY "createdAt" ASC, id ASC`,
      [tenantId],
    );
    return rows as unknown as BridgeStoreRow[];
  }

  async connectedCustomStores(tenantId: string): Promise<BridgeStoreRow[]> {
    return this.read(tenantId, (tx) =>
      this.connectedCustomStoresTx(tx, tenantId),
    );
  }

  /** Config payload sources: 4 reads, one snapshot tx. */
  async configSources(
    tenantId: string,
    settingKeys: readonly string[],
  ): Promise<{
    coupons: Row[];
    settings: Record<string, string>;
    shippingOptions: Row[];
    zoneGroups: Row[];
  }> {
    return this.read(tenantId, async (tx) => {
      const coupons = await tx.query(
        `SELECT id, code, type, value::text AS value, ` +
          `"minOrderValue"::text AS "minOrderValue", "maxUses", ` +
          `"percentageCap"::text AS "percentageCap", ` +
          `("startsAt" AT TIME ZONE 'UTC') AS "startsAt", ` +
          `("expiresAt" AT TIME ZONE 'UTC') AS "expiresAt", "isActive" ` +
          `FROM "Coupon" WHERE tenant_id = $1 ` +
          `ORDER BY "createdAt" DESC, id DESC`,
        [tenantId],
      );
      const settingRows = await tx.query(
        `SELECT key, value FROM "SystemSetting" ` +
          `WHERE tenant_id = $1 AND key = ANY($2::text[])`,
        [tenantId, [...settingKeys]],
      );
      const shippingOptions = await tx.query(
        `SELECT id, name, amount::text AS amount, "isActive" ` +
          `FROM "ShippingOption" ` +
          `WHERE tenant_id = $1 AND "isActive" = true ` +
          `ORDER BY "sortOrder" ASC, id ASC`,
        [tenantId],
      );
      const zoneGroups = await tx.query(
        `SELECT id, type, amount::text AS amount, districts, "isActive" ` +
          `FROM "ShippingZoneGroup" ` +
          `WHERE tenant_id = $1 AND "isActive" = true ORDER BY id ASC`,
        [tenantId],
      );
      const settings: Record<string, string> = {};
      for (const row of settingRows as Row[]) {
        settings[row.key as string] = row.value as string;
      }
      return {
        coupons: coupons as Row[],
        settings,
        shippingOptions: shippingOptions as Row[],
        zoneGroups: zoneGroups as Row[],
      };
    });
  }

  /** Payment-verdict gate reads: mapping + store + displayId. */
  async paymentVerdictInputs(
    tenantId: string,
    orderId: string,
  ): Promise<{
    mapping: { storeId: string; externalOrderId: string } | null;
    store: BridgeStoreRow | null;
    displayId: string | null;
  }> {
    return this.read(tenantId, async (tx) => {
      const mappings = await tx.query(
        `SELECT "storeId", "externalOrderId" FROM "StoreOrderMapping" ` +
          `WHERE tenant_id = $1 AND "orderId" = $2`,
        [tenantId, orderId],
      );
      const mapping = (mappings[0] as Row | undefined) ?? null;
      if (!mapping) return { mapping: null, store: null, displayId: null };
      const stores = await tx.query(
        `SELECT ${STORE_COLS} FROM "Store" ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, mapping.storeId],
      );
      const orders = await tx.query(
        `SELECT "displayId" FROM "Order" ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, orderId],
      );
      return {
        mapping: {
          storeId: mapping.storeId as string,
          externalOrderId: mapping.externalOrderId as string,
        },
        store: (stores[0] as unknown as BridgeStoreRow | undefined) ?? null,
        displayId:
          ((orders[0] as Row | undefined)?.displayId as string) ?? null,
      };
    });
  }

  /** Review-push gate reads: review+SKU join + custom stores. */
  async reviewPushInputs(
    tenantId: string,
    reviewId: string,
  ): Promise<{ review: Row | null; stores: BridgeStoreRow[] }> {
    return this.read(tenantId, async (tx) => {
      const reviews = await tx.query(
        `SELECT r.id, r."customerName", r.rating, r.text, r.approved, ` +
          `p.sku AS "productSku" FROM "reviews" r ` +
          `LEFT JOIN "Product" p ` +
          `ON p.id = r."productId" AND p.tenant_id = $1 ` +
          `WHERE r.tenant_id = $1 AND r.id = $2`,
        [tenantId, reviewId],
      );
      const review = (reviews[0] as Row | undefined) ?? null;
      if (!review) return { review: null, stores: [] };
      const stores = await this.connectedCustomStoresTx(tx, tenantId);
      return { review, stores };
    });
  }

  /** bulkSet pre-reads: product existence + ordered store list. */
  async distributionBulkInputs(
    tenantId: string,
    productId: string,
  ): Promise<{ productExists: boolean; stores: { id: string; kind: string }[] }> {
    return this.read(tenantId, async (tx) => {
      const products = await tx.query(
        `SELECT id FROM "Product" WHERE tenant_id = $1 AND id = $2`,
        [tenantId, productId],
      );
      const stores = await tx.query(
        `SELECT id, kind FROM "Store" WHERE tenant_id = $1 ` +
          `ORDER BY "createdAt" ASC, id ASC`,
        [tenantId],
      );
      return {
        productExists: products.length > 0,
        stores: stores as unknown as { id: string; kind: string }[],
      };
    });
  }

  /** runBulkJob store list (Prisma had no order; pinned ASC). */
  async distributionStoreList(
    tenantId: string,
  ): Promise<{ id: string; kind: string }[]> {
    return this.read(tenantId, async (tx) => {
      const stores = await tx.query(
        `SELECT id, kind FROM "Store" WHERE tenant_id = $1 ` +
          `ORDER BY "createdAt" ASC, id ASC`,
        [tenantId],
      );
      return stores as unknown as { id: string; kind: string }[];
    });
  }
}
