import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../../database';
import { bootGoldenDb, type GoldenDb } from '../../../../test/golden/embedded-pg';
import { StoresOrderSyncDrizzleRepository } from '../stores-order-sync-drizzle.repository';

/**
 * Golden, packet31-C (DEC-22, flags OFF in prod): real
 * embedded PG, FORCE RLS + tenant guard trigger, repo
 * legs under concurrency. Exactly-once: status-map seed,
 * SKU map upsert, order mapping create (P2002 losers),
 * attribution snapshot, timeline note, lastPushedStatus.
 * Isolation: cross-tenant reads null, cross-tenant
 * writes P2025/no-op. Exact money: bridge discount
 * LEAST/GREATEST numeric, clamp at total.
 *
 * Run: PACKET31C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet31c-order-sync.golden --runInBand
 */
const describeGolden =
  process.env.PACKET31C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TYPE "StoreKind" AS ENUM ('NATIVE','WOOCOMMERCE','SHOPIFY','CUSTOM');
CREATE TYPE "StoreStatus" AS ENUM ('PENDING','CONNECTED','DISCONNECTED','AUTH_FAILED','ATTENTION_REQUIRED');
CREATE TYPE "AvailabilityMode" AS ENUM ('MANAGED_STOCK','INVENTORY_CONTROLLED','ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK');
CREATE TYPE "SyncRunScope" AS ENUM ('ORDER_PUSH','RECONCILE','MAINTENANCE');
CREATE TYPE "SyncRunStatus" AS ENUM ('RUNNING','SUCCESS','PARTIAL','FAILED','CANCELLED');
CREATE TYPE "SyncTriggerType" AS ENUM ('MANUAL','SCHEDULED','WEBHOOK','RETRY','SYSTEM');
CREATE TABLE "Store" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "kind" "StoreKind" NOT NULL, "name" TEXT NOT NULL,
  "status" "StoreStatus" NOT NULL DEFAULT 'PENDING',
  "autoSyncEnabled" BOOLEAN NOT NULL DEFAULT true, "settings" JSONB DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "OrderStatus" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, UNIQUE ("tenant_id", "name"));
CREATE TABLE "Order" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "displayId" TEXT NOT NULL, "statusId" TEXT NOT NULL,
  "total" DECIMAL(10,2) NOT NULL, "discount" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "discountType" TEXT NOT NULL DEFAULT 'flat',
  "timeline" JSONB DEFAULT '[]', "paymentProof" JSONB DEFAULT '{}',
  "trashedAt" TIMESTAMP(3), "courierService" TEXT,
  "courierTrackingCode" TEXT, "courierConsignmentId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Dispatch" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL, "courier" TEXT, "trackingCode" TEXT,
  "consignmentId" TEXT, "trackingUrl" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "StoreOrderMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "externalOrderId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL UNIQUE, "lastExternalStatus" TEXT,
  "externalUpdatedAt" TIMESTAMP(3), "lastPushedStatus" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("storeId", "externalOrderId"));
CREATE TABLE "StoreOrderStatusMap" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "externalStatus" TEXT NOT NULL,
  "internalStatusName" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("storeId", "externalStatus"));
CREATE TABLE "StoreSkuMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "sku" TEXT NOT NULL, "productId" TEXT,
  "variantId" TEXT, "lastVerifiedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("storeId", "sku"));
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "sku" TEXT, "stock" INT NOT NULL DEFAULT 0,
  "reservedStock" INT NOT NULL DEFAULT 0,
  "availabilityMode" "AvailabilityMode" NOT NULL DEFAULT 'MANAGED_STOCK');
CREATE TABLE "ProductVariant" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL, "sku" TEXT NOT NULL,
  "stock" INT NOT NULL DEFAULT 0, "reservedStock" INT NOT NULL DEFAULT 0,
  UNIQUE ("tenant_id", "sku"));
CREATE TABLE "PhysicalInventory" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL, "variantId" TEXT,
  "quantity" INT NOT NULL DEFAULT 0, "reservedQuantity" INT NOT NULL DEFAULT 0);
CREATE TABLE "TrackingSnapshot" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "eventId" TEXT NOT NULL UNIQUE, "eventType" TEXT NOT NULL,
  "orderId" TEXT, "eventTime" BIGINT NOT NULL, "actionSource" TEXT,
  "payload" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("tenant_id", "orderId", "eventType"));
CREATE TABLE "SyncRun" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "scope" "SyncRunScope" NOT NULL, "status" "SyncRunStatus" NOT NULL DEFAULT 'RUNNING',
  "triggerType" "SyncTriggerType" NOT NULL DEFAULT 'MANUAL', "storeId" TEXT,
  "windowDays" INT, "wideningReason" TEXT, "metadata" JSONB,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Store','OrderStatus','Order','Dispatch',
    'StoreOrderMapping','StoreOrderStatusMap','StoreSkuMapping','Product',
    'ProductVariant','PhysicalInventory','TrackingSnapshot','SyncRun'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let repo: StoresOrderSyncDrizzleRepository;

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "Store" (tenant_id, id, kind, name, status, settings) ` +
        `VALUES ($1, $2, 'CUSTOM', 'Shop', 'CONNECTED', $3::jsonb)`,
      [
        tenantId,
        `store-${sfx}`,
        JSON.stringify({
          baseUrl: 'https://shop.example',
          internalNote: 'SHOULD-NOT-SELECT',
        }),
      ],
    );
    await tx.query(
      `INSERT INTO "OrderStatus" (tenant_id, id, name) VALUES ($1, $2, 'Pending')`,
      [tenantId, `status-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "Order" (tenant_id, id, "displayId", "statusId", total) ` +
        `VALUES ($1, $2, 'EM-1001', $3, 100.00)`,
      [tenantId, `ord-${sfx}`, `status-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "Product" (tenant_id, id, sku, stock, "reservedStock", "availabilityMode") ` +
        `VALUES ($1, $2, 'SKU-PROD', 5, 2, 'MANAGED_STOCK'), ` +
        `($1, $3, 'SKU-INV', 0, 0, 'INVENTORY_CONTROLLED'), ` +
        `($1, $4, 'SKU-ZERO', 0, 0, 'ALWAYS_OUT_OF_STOCK')`,
      [tenantId, `prod-${sfx}`, `prodinv-${sfx}`, `prodzero-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "ProductVariant" (tenant_id, id, "productId", sku, stock, "reservedStock") ` +
        `VALUES ($1, $2, $3, 'SKU-VAR', 7, 1)`,
      [tenantId, `var-${sfx}`, `prod-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "PhysicalInventory" (tenant_id, id, "productId", "variantId", quantity, "reservedQuantity") ` +
        `VALUES ($1, $2, $3, NULL, 10, 3), ($1, $4, $3, NULL, 2, 2)`,
      [tenantId, `pi1-${sfx}`, `prodinv-${sfx}`, `pi2-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "SyncRun" (tenant_id, id, scope, "storeId", metadata) ` +
        `VALUES ($1, $2, 'RECONCILE', $3, $4::jsonb)`,
      [
        tenantId,
        `run-${sfx}`,
        `store-${sfx}`,
        JSON.stringify({ reconcileResume: { page: 2 } }),
      ],
    );
  });
}

describeGolden('packet31-C order sync/ingest golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet31c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet31c',
    };
    db = new DatabaseService({ config });
    repo = new StoresOrderSyncDrizzleRepository(db);
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('storeGate: subkey-only settings, cross-tenant null', async () => {
    const gate = await repo.storeGate(TENANT_A, 'store-a');
    expect(gate?.settings).toEqual({ baseUrl: 'https://shop.example' });
    expect(JSON.stringify(gate)).not.toContain('SHOULD-NOT-SELECT');
    await expect(repo.storeGate(TENANT_B, 'store-a')).resolves.toBeNull();
  });

  it('status-map seed: 8 parallel exactly-once, count sums to entries', async () => {
    const entries = [
      { externalStatus: 'processing', internalStatusName: 'Pending' },
      { externalStatus: 'completed', internalStatusName: 'Delivered' },
      { externalStatus: 'cancelled', internalStatusName: 'Cancelled' },
    ];
    const counts = await Promise.all(
      Array.from({ length: 8 }, () =>
        repo.seedStatusMaps(TENANT_A, 'store-a', entries),
      ),
    );
    expect(counts.reduce((a, b) => a + b, 0)).toBe(3);
    await expect(
      repo.statusMapName(TENANT_A, 'store-a', 'processing'),
    ).resolves.toBe('Pending');
    await expect(
      repo.statusMapName(TENANT_B, 'store-a', 'processing'),
    ).resolves.toBeNull();
  });

  it('SKU precedence + batch + map upsert exactly-once row', async () => {
    await expect(repo.resolveSku(TENANT_A, 'store-a', 'SKU-VAR')).resolves.toEqual(
      { productId: 'prod-a', variantId: 'var-a', resolved: true },
    );
    await expect(repo.resolveSku(TENANT_A, 'store-a', 'SKU-PROD')).resolves.toEqual(
      { productId: 'prod-a', resolved: true },
    );
    const rows = await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.mapSkuUpsert(TENANT_A, 'store-a', 'SKU-NEW', {
          productId: 'prod-a',
        }),
      ),
    );
    expect(new Set(rows.map((r) => r.id)).size).toBe(1);
    await expect(repo.resolveSku(TENANT_A, 'store-a', 'SKU-NEW')).resolves.toEqual(
      { productId: 'prod-a', variantId: undefined, resolved: true },
    );
    const batch = await repo.skuBatch(TENANT_A, 'store-a', [
      'SKU-VAR',
      'SKU-MISSING',
    ]);
    expect(batch.get('SKU-VAR')?.variantId).toBe('var-a');
    expect(batch.get('SKU-MISSING')).toEqual({ resolved: false });
    // Cross-tenant: tenant B sees none of A's mappings/products.
    await expect(repo.resolveSku(TENANT_B, 'store-a', 'SKU-NEW')).resolves.toEqual(
      { resolved: false },
    );
  });

  it('erpStock modes: managed, inventory sum, zero, variant-only', async () => {
    await expect(repo.erpStock(TENANT_A, 'prod-a', undefined)).resolves.toEqual({
      qty: 3,
      mode: 'MANAGED_STOCK',
    });
    await expect(
      repo.erpStock(TENANT_A, 'prodinv-a', undefined),
    ).resolves.toEqual({ qty: 7, mode: 'INVENTORY_CONTROLLED' });
    await expect(
      repo.erpStock(TENANT_A, 'prodzero-a', undefined),
    ).resolves.toEqual({ qty: 0, mode: 'ALWAYS_OUT_OF_STOCK' });
    await expect(repo.erpStock(TENANT_A, undefined, 'var-a')).resolves.toEqual({
      qty: 6,
      mode: 'MANAGED_STOCK',
    });
    await expect(repo.erpStock(TENANT_A, 'gone', undefined)).resolves.toBeNull();
    await expect(repo.erpStock(TENANT_B, 'prod-a', undefined)).resolves.toBeNull();
  });

  it('order mapping create: 6 parallel, one wins, losers P2002; isolation', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        repo.createOrderMapping(TENANT_A, {
          storeId: 'store-a',
          externalOrderId: 'ext-1',
          orderId: 'ord-a',
          lastExternalStatus: 'processing',
          externalUpdatedAt: new Date('2026-12-17T00:00:00Z'),
        }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results.filter((r) => r.status === 'rejected')) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({
        code: 'P2002',
      });
    }
    const mapping = await repo.mappingWithOrder(TENANT_A, 'store-a', 'ext-1');
    expect(mapping?.order).toEqual({
      displayId: 'EM-1001',
      total: '100.00',
      status: { name: 'Pending' },
    });
    await expect(
      repo.mappingWithOrder(TENANT_B, 'store-a', 'ext-1'),
    ).resolves.toBeNull();
    await expect(
      repo.updateMappingMirror(TENANT_B, 'store-a', 'ext-1', 'completed', null),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('snapshot + timeline note + markPushed: parallel exactly-once', async () => {
    const snaps = await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.createAttributionSnapshot(TENANT_A, {
          eventId: 'attribution_intake_ord-a',
          orderId: 'ord-a',
          eventTimeSeconds: 1_700_000_000,
          payload: { source: 'external_store' },
        }),
      ),
    );
    expect(snaps.filter(Boolean)).toHaveLength(1);

    const notes = await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.appendTimelineNote(
          TENANT_A,
          'ord-a',
          'Pending',
          'Reconcile note: delta',
        ),
      ),
    );
    expect(notes.filter(Boolean)).toHaveLength(1);

    const mapping = await repo.mappingByOrderId(TENANT_A, 'ord-a');
    const marks = await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.markPushed(TENANT_A, String(mapping?.id), 'on-hold'),
      ),
    );
    expect(marks.filter(Boolean)).toHaveLength(1);
    await expect(
      repo.markPushed(TENANT_B, String(mapping?.id), 'cancelled'),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('bridge extras exact money: 100.00 - 10.10 = 89.90, clamp, proof merge', async () => {
    const out = await repo.applyBridgeExtras(TENANT_A, 'ord-a', {
      discountTotal: '10.10',
      proofPatch: { gateway: 'bkash', source: 'external_store' },
    });
    expect(out.appliedDiscount).toBe('10.1');
    const after = await repo.orderTotalAndProof(TENANT_A, 'ord-a');
    expect(after?.total).toBe('89.90');
    expect(after?.paymentProof).toEqual({
      gateway: 'bkash',
      source: 'external_store',
    });
    // Clamp: reported > total applies total, total floors at 0.
    await repo.applyBridgeExtras(TENANT_B, 'ord-b', {
      discountTotal: '150.00',
      proofPatch: null,
    });
    const clamped = await repo.orderTotalAndProof(TENANT_B, 'ord-b');
    expect(clamped?.total).toBe('0.00');
    await expect(
      repo.applyBridgeExtras(TENANT_B, 'ord-a', {
        discountTotal: '1.00',
        proofPatch: null,
      }),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('reconcile legs: connected stores + window stamp/metadata + isolation', async () => {
    await expect(repo.connectedAutoSyncStores(TENANT_A)).resolves.toEqual([
      { id: 'store-a', kind: 'CUSTOM' },
    ]);
    const stamped = await repo.stampSyncRunWindow(
      TENANT_A,
      'run-a',
      7,
      undefined,
    );
    expect(stamped.metadata).toEqual({ reconcileResume: { page: 2 } });
    await expect(
      repo.stampSyncRunWindow(TENANT_B, 'run-a', 7, 'x'),
    ).rejects.toMatchObject({ code: 'P2025' });
    const order = await repo.orderForPush(TENANT_A, 'ord-a');
    expect(order?.status).toEqual({ name: 'Pending' });
    await expect(repo.orderForPush(TENANT_B, 'ord-a')).resolves.toBeNull();
  });
});
