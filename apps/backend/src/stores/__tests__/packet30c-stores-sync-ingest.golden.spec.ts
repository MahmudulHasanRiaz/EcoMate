import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { StoresSyncIngestDrizzleRepository } from '../stores-sync-ingest-drizzle.repository';
import { CategorySyncService } from '../sync/category-sync.service';
import { SyncRetentionService } from '../sync/sync-retention.service';

/**
 * Golden twin-path, packet30-C (DEC-22, flags OFF in prod):
 * tenant A = Prisma services (flag OFF), tenant B = same
 * services with the three proposed closures enabled.
 * Pinned divergences asserted explicitly: atomic delivery
 * claim (8 parallel -> 1 inserted, occurrences exact),
 * cross-tenant deliveryKey collision (duplicate, no bump),
 * category mapping adopt-on-conflict, purge-failure issue
 * upsert occurrences exact, settings subkey-only read.
 *
 * Run: PACKET30C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet30c-stores-sync-ingest.golden --runInBand
 */
const describeGolden =
  process.env.PACKET30C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const OLD = `'2020-01-01T00:00:00Z'::timestamp`;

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
CREATE TYPE "StoreHealthState" AS ENUM ('HEALTHY','ATTENTION_REQUIRED','ERROR','DISCONNECTED');
CREATE TYPE "SyncRunScope" AS ENUM ('PRODUCT','STOCK','ORDER_INGEST','ORDER_PUSH','RECONCILE','MAINTENANCE','PUBLISH','PRODUCT_IMPORT');
CREATE TYPE "SyncRunStatus" AS ENUM ('RUNNING','SUCCESS','PARTIAL','FAILED','CANCELLED');
CREATE TYPE "SyncTriggerType" AS ENUM ('MANUAL','SCHEDULED','WEBHOOK','RETRY','SYSTEM');
CREATE TYPE "SyncItemStatus" AS ENUM ('PENDING','SUCCESS','SKIPPED','FAILED','DEAD');
CREATE TYPE "SyncObjectType" AS ENUM ('PRODUCT','VARIANT','CATEGORY','MEDIA','ORDER','PUBLICATION','DELETION');
CREATE TYPE "SyncIssueStatus" AS ENUM ('OPEN','RESOLVED','IGNORED');
CREATE TABLE "Store" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "kind" "StoreKind" NOT NULL, "name" TEXT NOT NULL, "logoUrl" TEXT,
  "domainNormalised" TEXT, "identityFingerprint" TEXT UNIQUE,
  "providerStoreId" TEXT, "status" "StoreStatus" NOT NULL DEFAULT 'PENDING',
  "healthState" "StoreHealthState" NOT NULL DEFAULT 'DISCONNECTED',
  "autoSyncEnabled" BOOLEAN NOT NULL DEFAULT true, "settings" JSONB DEFAULT '{}',
  "pluginVersion" TEXT, "capabilities" JSONB, "lastSyncAt" TIMESTAMP(3),
  "lastHealthCheckAt" TIMESTAMP(3), "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Category" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "parentId" TEXT, "image" TEXT,
  "sortOrder" INT NOT NULL DEFAULT 0, "showInMenu" BOOLEAN NOT NULL DEFAULT true,
  "menuSortOrder" INT NOT NULL DEFAULT 0, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sizeChartId" TEXT);
CREATE TABLE "StoreCategoryMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "categoryId" TEXT NOT NULL,
  "externalTermId" TEXT NOT NULL, "externalPath" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("storeId", "categoryId"));
CREATE TABLE "StoreWebhookDelivery" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "deliveryKey" TEXT NOT NULL UNIQUE, "retryKey" TEXT,
  "topic" TEXT, "occurrences" INT NOT NULL DEFAULT 1,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "StoreOrderMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "externalOrderId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL UNIQUE, "lastExternalStatus" TEXT,
  "externalUpdatedAt" TIMESTAMP(3), "lastPushedStatus" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("storeId", "externalOrderId"));
CREATE TABLE "Order" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "displayId" TEXT NOT NULL);
CREATE TABLE "StoreProductMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "productId" TEXT NOT NULL, "externalId" TEXT NOT NULL,
  "externalUrl" TEXT, "origin" TEXT NOT NULL DEFAULT 'PUSH',
  "lastEvaluatedVersion" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("storeId", "productId"), UNIQUE ("storeId", "externalId"));
CREATE TABLE "StoreSkuMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "sku" TEXT NOT NULL, "productId" TEXT,
  "variantId" TEXT, "lastVerifiedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("storeId", "sku"));
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY, "sku" TEXT);
CREATE TABLE "ProductVariant" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL, "sku" TEXT NOT NULL);
CREATE TABLE "SyncRun" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "scope" "SyncRunScope" NOT NULL, "status" "SyncRunStatus" NOT NULL DEFAULT 'RUNNING',
  "triggerType" "SyncTriggerType" NOT NULL DEFAULT 'MANUAL', "storeId" TEXT,
  "initiatedById" TEXT, "windowDays" INT, "wideningReason" TEXT,
  "createdCount" INT NOT NULL DEFAULT 0, "updatedCount" INT NOT NULL DEFAULT 0,
  "skippedCount" INT NOT NULL DEFAULT 0, "failedCount" INT NOT NULL DEFAULT 0,
  "totalCount" INT NOT NULL DEFAULT 0, "correlationId" TEXT, "errorCategory" TEXT,
  "parentRunId" TEXT, "metadata" JSONB,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "SyncRunItem" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "runId" TEXT NOT NULL, "storeId" TEXT, "productId" TEXT,
  "objectType" "SyncObjectType" NOT NULL, "externalObjectId" TEXT,
  "status" "SyncItemStatus" NOT NULL DEFAULT 'PENDING', "reason" TEXT,
  "field" TEXT, "auditLevel" TEXT, "durationMs" INT, "errorCategory" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "SyncAttempt" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "runId" TEXT, "storeId" TEXT, "objectType" "SyncObjectType" NOT NULL,
  "objectKey" TEXT NOT NULL, "productId" TEXT, "field" TEXT,
  "attemptNo" INT NOT NULL DEFAULT 1,
  "status" "SyncItemStatus" NOT NULL DEFAULT 'PENDING', "errorCategory" TEXT,
  "errorMessage" TEXT, "nextRetryAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "StoreSyncIssue" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "code" TEXT NOT NULL,
  "objectType" "SyncObjectType" NOT NULL, "objectKey" TEXT NOT NULL,
  "productId" TEXT, "field" TEXT, "message" TEXT NOT NULL,
  "status" "SyncIssueStatus" NOT NULL DEFAULT 'OPEN',
  "occurrences" INT NOT NULL DEFAULT 1,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3), "resolveNote" TEXT,
  UNIQUE ("storeId", "code", "objectKey"));
CREATE TABLE "StoreHealthCheck" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "state" "StoreHealthState" NOT NULL, "reason" TEXT,
  "reachable" BOOLEAN NOT NULL DEFAULT false,
  "authenticated" BOOLEAN NOT NULL DEFAULT false,
  "permissionsOk" BOOLEAN NOT NULL DEFAULT false, "mediaReachable" BOOLEAN,
  "detail" JSONB,
  "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Store','Category','StoreCategoryMapping',
    'StoreWebhookDelivery','StoreOrderMapping','Order','StoreProductMapping',
    'StoreSkuMapping','Product','ProductVariant','SyncRun','SyncRunItem',
    'SyncAttempt','StoreSyncIssue','StoreHealthCheck'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEYS = [
  'stores.category-sync',
  'stores.webhook-ingest',
  'stores.sync-maintenance',
];
const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: KEYS.join(','),
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
let repo: StoresSyncIngestDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const inA = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_A, slug: 'a' }, fn);
const inB = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_B, slug: 'b' }, fn);

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "Store" (tenant_id, id, kind, name, status, settings) ` +
        `VALUES ($1, $2, 'CUSTOM', 'Shop', 'CONNECTED', $3::jsonb)`,
      [
        tenantId,
        `store-${sfx}`,
        JSON.stringify({
          syncScope: { orders: false },
          syncDirection: { orders: 'push' },
          internalNote: 'SHOULD-NOT-SELECT',
        }),
      ],
    );
    await tx.query(
      `INSERT INTO "Category" (tenant_id, id, name, slug, "parentId") VALUES ` +
        `($1, $2, 'Root', 'root', NULL), ($1, $3, 'Leaf', 'leaf', $2)`,
      [tenantId, `cat-root-${sfx}`, `cat-leaf-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "Order" (tenant_id, id, "displayId") VALUES ($1, $2, 'EM-1001')`,
      [tenantId, `ord-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "StoreOrderMapping" (tenant_id, id, "storeId", "externalOrderId", "orderId") ` +
        `VALUES ($1, $2, $3, 'ext-1', $4)`,
      [tenantId, `som-${sfx}`, `store-${sfx}`, `ord-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "StoreProductMapping" (tenant_id, id, "storeId", "productId", "externalId") ` +
        `VALUES ($1, $2, $3, $4, 'remote-9')`,
      [tenantId, `spm-${sfx}`, `store-${sfx}`, `prod-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "StoreSkuMapping" (tenant_id, id, "storeId", sku, "productId", "variantId") ` +
        `VALUES ($1, $2, $3, 'SKU-MAP', $4, $5)`,
      [tenantId, `ssm-${sfx}`, `store-${sfx}`, `prod-${sfx}`, `var-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "ProductVariant" (tenant_id, id, "productId", sku) VALUES ($1, $2, $3, 'SKU-VAR')`,
      [tenantId, `var2-${sfx}`, `prod2-${sfx}`],
    );
    // Retention: one old row per purge table + OPEN issue kept.
    await tx.query(
      `INSERT INTO "SyncRun" (tenant_id, id, scope, status, "triggerType", "startedAt", "createdAt") ` +
        `VALUES ($1, $2, 'PRODUCT', 'SUCCESS', 'MANUAL', ${OLD}, ${OLD})`,
      [tenantId, `oldrun-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "SyncRunItem" (tenant_id, id, "runId", "objectType", "createdAt", "updatedAt") ` +
        `VALUES ($1, $2, $3, 'PRODUCT', ${OLD}, ${OLD})`,
      [tenantId, `olditem-${sfx}`, `oldrun-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "SyncAttempt" (tenant_id, id, "objectType", "objectKey", "createdAt") ` +
        `VALUES ($1, $2, 'PRODUCT', 'k', ${OLD})`,
      [tenantId, `oldatt-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "StoreWebhookDelivery" (tenant_id, id, "storeId", "deliveryKey", "firstSeenAt", "lastSeenAt") ` +
        `VALUES ($1, $2, $3, $4, ${OLD}, ${OLD})`,
      [tenantId, `olddel-${sfx}`, `store-${sfx}`, `old-dk-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "StoreHealthCheck" (tenant_id, id, "storeId", state, "checkedAt") ` +
        `VALUES ($1, $2, $3, 'HEALTHY', ${OLD})`,
      [tenantId, `oldhc-${sfx}`, `store-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "StoreSyncIssue" (tenant_id, id, "storeId", code, "objectType", "objectKey", message, status, "firstSeenAt", "lastSeenAt", "resolvedAt") VALUES ` +
        `($1, $2, $4, 'OLD_RESOLVED', 'PRODUCT', 'k1', 'm', 'RESOLVED', ${OLD}, ${OLD}, ${OLD}), ` +
        `($1, $3, $4, 'OLD_OPEN', 'PRODUCT', 'k2', 'm', 'OPEN', ${OLD}, ${OLD}, NULL)`,
      [tenantId, `issres-${sfx}`, `issopen-${sfx}`, `store-${sfx}`],
    );
  });
}

describeGolden('packet30-C stores sync/ingest golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet30c] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet30c',
    };
    db = new DatabaseService({ config });
    repo = new StoresSyncIngestDrizzleRepository(db);
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
    prismaA.isRestoreWriteBlocked = async () => false;
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('category twin: ensurePath + rename zero-diff', async () => {
    const runs = {
      upsertIssue: async () => undefined,
      recordItem: async () => undefined,
    };
    const provider = {
      declaredCapabilities: { categories: true, categoryModel: 'tree' },
      ensureCategories: async (
        _s: unknown,
        paths: string[][],
      ) =>
        new Map(
          paths.map((p) => [
            p.join(' / '),
            { providerId: `ext:${p.join('/')}` },
          ]),
        ),
      renameCategory: async () => undefined,
    };
    const flow = async (
      svc: CategorySyncService,
      sfx: string,
    ) => {
      const ref = await svc.ensurePath(
        { id: `store-${sfx}` },
        provider as never,
        {} as never,
        `cat-leaf-${sfx}`,
      );
      await svc.rename(
        `store-${sfx}`,
        provider as never,
        {} as never,
        `cat-leaf-${sfx}`,
        'Leaf2',
      );
      return ref;
    };
    const a = await inA(() =>
      flow(
        new CategorySyncService(
          prismaA,
          runs as never,
          db as never,
          flags(false),
        ),
        'a',
      ),
    );
    const b = await inB(() =>
      flow(
        new CategorySyncService(
          prismaA,
          runs as never,
          db as never,
          flags(true),
        ),
        'b',
      ),
    );
    expect(b).toEqual(a);
    const mappings = async (tenantId: string) =>
      db.withTenant(tenantId, (tx) =>
        tx.query(
          `SELECT "externalTermId", "externalPath" FROM "StoreCategoryMapping" ` +
            `WHERE tenant_id = $1 ORDER BY "externalPath"`,
          [tenantId],
        ),
      );
    expect(await mappings(TENANT_B)).toEqual(await mappings(TENANT_A));
  });

  it('webhook legs: gate read subkeys-only, mappings, sku precedence', async () => {
    const store = await repo.webhookStore(TENANT_B, 'store-b');
    expect(store).toMatchObject({ kind: 'CUSTOM', status: 'CONNECTED' });
    expect(store?.settings).toEqual({
      syncScope: { orders: false },
      syncDirection: { orders: 'push' },
    });
    expect(JSON.stringify(store)).not.toContain('SHOULD-NOT-SELECT');
    expect(await repo.webhookStore(TENANT_B, 'store-a')).toBeNull();
    expect(await repo.orderMappingExists(TENANT_B, 'store-b', 'ext-1')).toBe(true);
    expect(await repo.orderMappingExists(TENANT_B, 'store-b', 'nope')).toBe(false);
    expect(
      await repo.orderMappingDisplayId(TENANT_B, 'store-b', 'ext-1'),
    ).toBe('EM-1001');
    expect(
      await repo.productMappingProductId(TENANT_B, 'store-b', 'remote-9'),
    ).toBe('prod-b');
    expect(await repo.resolveBridgeSku(TENANT_B, 'store-b', 'SKU-MAP')).toEqual(
      { productId: 'prod-b', variantId: 'var-b' },
    );
    expect(await repo.resolveBridgeSku(TENANT_B, 'store-b', 'SKU-VAR')).toEqual(
      { productId: 'prod2-b', variantId: 'var2-b' },
    );
    expect(await repo.storeKind(TENANT_B, 'store-b')).toBe('CUSTOM');
    expect(await repo.storeName(TENANT_B, 'store-b')).toBe('Shop');
  });

  it('delivery claim: 8 parallel -> 1 inserted, occurrences exact; cross-tenant no bump', async () => {
    const claims = await Promise.all(
      Array.from({ length: 8 }, () =>
        repo.claimWebhookDelivery(TENANT_B, {
          storeId: 'store-b',
          deliveryKey: 'dk-parallel',
          topic: 'orders/create',
        }),
      ),
    );
    expect(claims.filter((c) => c.inserted)).toHaveLength(1);
    expect(Math.max(...claims.map((c) => c.occurrences ?? 0))).toBe(8);
    const cross = await repo.claimWebhookDelivery(TENANT_A, {
      storeId: 'store-a',
      deliveryKey: 'dk-parallel',
      topic: 'orders/create',
    });
    expect(cross).toEqual({ inserted: false, occurrences: null });
    const rows = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT occurrences FROM "StoreWebhookDelivery" WHERE tenant_id = $1 AND "deliveryKey" = 'dk-parallel'`,
        [TENANT_B],
      ),
    );
    expect(rows).toEqual([{ occurrences: 8 }]);
  });

  it('category mapping create: 6 parallel -> 1 created, adopt winner', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        repo.createCategoryMapping(TENANT_B, {
          storeId: 'store-b',
          categoryId: 'cat-race',
          externalTermId: `ext-${i}`,
          externalPath: 'Race',
        }),
      ),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.row.id)).size).toBe(1);
    expect(new Set(results.map((r) => r.row.externalTermId)).size).toBe(1);
  });

  it('retention twin: purge counts zero-diff, OPEN kept, audit finished', async () => {
    const now = new Date('2026-12-17T00:00:00Z');
    const a = await inA(() =>
      new SyncRetentionService(
        prismaA,
        undefined,
        db as never,
        flags(false),
      ).purge(now, 'corr-a'),
    );
    const b = await inB(() =>
      new SyncRetentionService(
        prismaA,
        undefined,
        db as never,
        flags(true),
      ).purge(now, 'corr-b'),
    );
    expect(b).toEqual(a);
    expect(b).toEqual({
      runs: 1,
      items: 1,
      attempts: 1,
      issues: 1,
      deliveries: 1,
      healthChecks: 1,
    });
    for (const tenantId of [TENANT_A, TENANT_B]) {
      const open = await db.withTenant(tenantId, (tx) =>
        tx.query(
          `SELECT code FROM "StoreSyncIssue" WHERE tenant_id = $1 ORDER BY code`,
          [tenantId],
        ),
      );
      expect(open).toEqual([{ code: 'OLD_OPEN' }]);
      const audit = await db.withTenant(tenantId, (tx) =>
        tx.query(
          `SELECT status::text AS status, "totalCount" FROM "SyncRun" ` +
            `WHERE tenant_id = $1 AND scope = 'MAINTENANCE'`,
          [tenantId],
        ),
      );
      expect(audit).toEqual([{ status: 'SUCCESS', totalCount: 6 }]);
    }
  });

  it('purge-failure report: 6 parallel -> 1 row, occurrences exact', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.reportRetentionFailure(TENANT_B, 'Retention purge failed: boom'),
      ),
    );
    expect(results.every(Boolean)).toBe(true);
    const rows = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT occurrences, status::text AS status FROM "StoreSyncIssue" ` +
          `WHERE tenant_id = $1 AND code = 'RETENTION_PURGE_FAILED'`,
        [TENANT_B],
      ),
    );
    expect(rows).toEqual([{ occurrences: 6, status: 'OPEN' }]);
  });
});
