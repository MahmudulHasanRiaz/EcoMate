import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { StoresProductSyncDrizzleRepository } from '../stores-product-sync-drizzle.repository';

/**
 * Golden twin-path, packet32-A (DEC-22, flag OFF in prod):
 * SyncRun + product-import management (catalog annotate,
 * confirm idempotency/link-targets/totalCount, retry batch +
 * failed items, bump image/summary, getBatchRun, import-
 * images product update). Tenant A = Prisma legs exactly as
 * StoreProductImportService issues them, tenant B = repo.
 * Pinned flag-ON divergences asserted: atomic jsonb bump
 * (concurrent exactly-once, unrelated metadata preserved),
 * deterministic tiebreakers. Cross-tenant isolation.
 *
 * Run: PACKET32A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet32a-import-management.golden --runInBand
 */
const describeGolden =
  process.env.PACKET32A_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;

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
CREATE TYPE "MappingOrigin" AS ENUM ('PUSH','IMPORT_CREATE','IMPORT_LINK');
CREATE TYPE "SyncRunScope" AS ENUM ('PRODUCT','STOCK','ORDER_INGEST','ORDER_PUSH','RECONCILE','MAINTENANCE','PUBLISH','PRODUCT_IMPORT');
CREATE TYPE "SyncRunStatus" AS ENUM ('RUNNING','SUCCESS','PARTIAL','FAILED','CANCELLED');
CREATE TYPE "SyncTriggerType" AS ENUM ('MANUAL','SCHEDULED','WEBHOOK','RETRY','SYSTEM');
CREATE TYPE "SyncItemStatus" AS ENUM ('PENDING','SUCCESS','SKIPPED','FAILED','DEAD');
CREATE TYPE "SyncObjectType" AS ENUM ('PRODUCT','VARIANT','CATEGORY','MEDIA','ORDER','PUBLICATION','DELETION');
CREATE TABLE "SyncRun" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "scope" "SyncRunScope" NOT NULL, "status" "SyncRunStatus" NOT NULL DEFAULT 'RUNNING',
  "triggerType" "SyncTriggerType" NOT NULL DEFAULT 'MANUAL', "storeId" TEXT,
  "initiatedById" TEXT, "windowDays" INT, "wideningReason" TEXT,
  "createdCount" INT NOT NULL DEFAULT 0, "updatedCount" INT NOT NULL DEFAULT 0,
  "skippedCount" INT NOT NULL DEFAULT 0, "failedCount" INT NOT NULL DEFAULT 0,
  "totalCount" INT NOT NULL DEFAULT 0, "correlationId" TEXT, "errorCategory" TEXT,
  "parentRunId" TEXT, "metadata" JSONB,
  "startedAt" ${TS}, "finishedAt" TIMESTAMP(3), "createdAt" ${TS});
CREATE TABLE "SyncRunItem" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "runId" TEXT NOT NULL, "storeId" TEXT, "productId" TEXT,
  "objectType" "SyncObjectType" NOT NULL, "externalObjectId" TEXT,
  "status" "SyncItemStatus" NOT NULL DEFAULT 'PENDING', "reason" TEXT,
  "field" TEXT, "auditLevel" TEXT, "durationMs" INT, "errorCategory" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "StoreProductMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "productId" TEXT NOT NULL, "externalId" TEXT NOT NULL,
  "externalUrl" TEXT, "origin" "MappingOrigin" NOT NULL DEFAULT 'PUSH',
  "lastEvaluatedVersion" TEXT, "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("storeId", "productId"), UNIQUE ("storeId", "externalId"));
CREATE TABLE "StoreProductImportSkip" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "externalId" TEXT NOT NULL, "note" TEXT,
  "skippedBy" TEXT, "skippedAt" ${TS}, "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("storeId", "externalId"));
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "sku" TEXT,
  "images" JSONB DEFAULT '[]', "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "ProductVariant" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL, "sku" TEXT NOT NULL,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Category" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
  "createdAt" ${TS}, "updatedAt" ${TS});
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['SyncRun','SyncRunItem','StoreProductMapping',
    'StoreProductImportSkip','Product','ProductVariant','Category'] LOOP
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
let repo: StoresProductSyncDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];

/** Seed identical logical rows per tenant (ids suffixed). */
async function seed(tenantId: string, sfx: string) {
  await db.withTenant(
    tenantId,
    async (tx) => {
      const q = (sql: string, params: unknown[]) => tx.query(sql, params);
      await q(
        `INSERT INTO "Product" (tenant_id,id,name,slug,sku) VALUES
         ($1,$2,'Panjabi Cotton',$3,'ABC-1'),($1,$4,'Panjabi Silk',$5,NULL),
         ($1,$6,'100% Cotton Kurta',$7,'PCT-1')`,
        [tenantId, `p1-${sfx}`, `p1-${sfx}`, `p2-${sfx}`, `p2-${sfx}`, `p3-${sfx}`, `p3-${sfx}`],
      );
      await q(
        `INSERT INTO "ProductVariant" (tenant_id,id,"productId",sku) VALUES ($1,$2,$3,'VAR-1')`,
        [tenantId, `v1-${sfx}`, `p2-${sfx}`],
      );
      await q(
        `INSERT INTO "StoreProductMapping" (tenant_id,id,"storeId","productId","externalId") VALUES ($1,$2,$3,$4,'ext-1')`,
        [tenantId, `m1-${sfx}`, `store-${sfx}`, `p1-${sfx}`],
      );
      await q(
        `INSERT INTO "StoreProductImportSkip" (tenant_id,id,"storeId","externalId",note,"skippedAt") VALUES ($1,$2,$3,'ext-2','later','2026-12-01T10:00:00Z'::timestamptz AT TIME ZONE 'UTC')`,
        [tenantId, `sk1-${sfx}`, `store-${sfx}`],
      );
      const meta = JSON.stringify({
        keepTop: true,
        import: {
          idempotencyKey: 'key-1',
          imageJobsTotal: 2,
          summary: { variantsImported: 1, categoriesCreated: 2, categoriesReused: 3 },
          decisions: [{ remoteId: 'ext-9', action: 'create' }],
        },
      });
      await q(
        `INSERT INTO "SyncRun" (tenant_id,id,scope,status,"storeId",metadata,"startedAt","createdAt") VALUES
         ($1,$2,'PRODUCT_IMPORT','SUCCESS',$3,$4::jsonb,'2026-12-10T10:00:00Z'::timestamptz AT TIME ZONE 'UTC','2026-12-10T10:00:00Z'::timestamptz AT TIME ZONE 'UTC'),
         ($1,$5,'PRODUCT_IMPORT','PARTIAL',$3,NULL,'2026-12-09T10:00:00Z'::timestamptz AT TIME ZONE 'UTC','2026-12-09T10:00:00Z'::timestamptz AT TIME ZONE 'UTC'),
         ($1,$6,'PRODUCT_IMPORT','SUCCESS',$3,NULL,'2026-12-11T10:00:00Z'::timestamptz AT TIME ZONE 'UTC','2026-12-11T10:00:00Z'::timestamptz AT TIME ZONE 'UTC')`,
        [tenantId, `batch-${sfx}`, `store-${sfx}`, meta, `old-${sfx}`, `child-${sfx}`],
      );
      // child points at batch (started later: lastImport must
      // still be batch, parentRunId IS NULL filter)
      await q(`UPDATE "SyncRun" SET "parentRunId" = $2 WHERE tenant_id = $1 AND id = $3`,
        [tenantId, `batch-${sfx}`, `child-${sfx}`]);
      await q(
        `INSERT INTO "SyncRunItem" (tenant_id,id,"runId","objectType","externalObjectId",status,"createdAt","updatedAt") VALUES
         ($1,$2,$3,'PRODUCT','ext-9','FAILED','2026-12-10T11:00:00Z'::timestamptz AT TIME ZONE 'UTC','2026-12-10T11:00:00Z'::timestamptz AT TIME ZONE 'UTC'),
         ($1,$4,$3,'PRODUCT','ext-10','FAILED','2026-12-10T11:01:00Z'::timestamptz AT TIME ZONE 'UTC','2026-12-10T11:01:00Z'::timestamptz AT TIME ZONE 'UTC'),
         ($1,$5,$3,'PRODUCT','ext-11','SUCCESS','2026-12-10T11:02:00Z'::timestamptz AT TIME ZONE 'UTC','2026-12-10T11:02:00Z'::timestamptz AT TIME ZONE 'UTC')`,
        [tenantId, `i1-${sfx}`, `child-${sfx}`, `i2-${sfx}`, `i3-${sfx}`],
      );
    },
    { accessMode: 'read-write', operationClass: 'write' },
  );
}

const strip = (v: unknown, sfx: string): unknown =>
  JSON.parse(JSON.stringify(v).split(`-${sfx}`).join('-X'));

describeGolden('packet32-A import management golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet32a] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet32a',
    };
    db = new DatabaseService({ config });
    repo = new StoresProductSyncDrizzleRepository(db);
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('management reads twin: lastImport/annotate/targets/idempotent/batch/failed', async () => {
    const lastA = await prismaA.syncRun.findFirst({
      where: { storeId: 'store-a', scope: 'PRODUCT_IMPORT', parentRunId: null },
      orderBy: { startedAt: 'desc' },
      select: { startedAt: true },
    });
    expect(await repo.importLastStartedAt(TENANT_B, 'store-b')).toEqual(lastA.startedAt);
    expect(lastA.startedAt.toISOString()).toBe('2026-12-10T10:00:00.000Z');

    const annB = await repo.catalogAnnotateRows(
      TENANT_B, 'store-b', ['ext-1', 'ext-2'],
      ['VAR-1', 'var-1', 'ABC-1'], ['panjabi', '100%'],
    );
    const [mapA, skipA] = await Promise.all([
      prismaA.storeProductMapping.findMany({
        where: { storeId: 'store-a', externalId: { in: ['ext-1', 'ext-2'] } },
        select: { externalId: true, productId: true },
      }),
      prismaA.storeProductImportSkip.findMany({
        where: { storeId: 'store-a', externalId: { in: ['ext-1', 'ext-2'] } },
        select: { externalId: true, note: true, skippedAt: true },
      }),
    ]);
    expect(strip(annB.mappings, 'b')).toEqual(strip(mapA, 'a'));
    expect(strip(annB.skips, 'b')).toEqual(strip(skipA, 'a'));
    expect(strip(annB.linkedProducts, 'b')).toEqual([
      { id: 'p1-X', name: 'Panjabi Cotton', sku: 'ABC-1' },
    ]);
    expect(strip(annB.skuProducts, 'b')).toEqual([
      { id: 'p1-X', name: 'Panjabi Cotton', sku: 'ABC-1' },
    ]);
    expect(strip(annB.skuVariants, 'b')).toEqual([
      { sku: 'VAR-1', productId: 'p2-X', product: { id: 'p2-X', name: 'Panjabi Silk', sku: null } },
    ]);
    // ILIKE escape: '100%' matches only the literal-% product,
    // 'panjabi' the two panjabis (Prisma contains twin below).
    const poolA = await prismaA.product.findMany({
      where: { OR: ['panjabi', '100%'].map((w) => ({ name: { contains: w, mode: 'insensitive' } })) },
      take: 50,
      select: { id: true, name: true, sku: true },
    });
    expect(strip(annB.namePool, 'b')).toEqual(
      expect.arrayContaining(strip(poolA, 'a') as unknown[]),
    );
    expect(annB.namePool).toHaveLength(3);

    expect(await repo.importLinkTargetIds(TENANT_B, ['p1-b', 'ghost'])).toEqual(['p1-b']);
    expect(await repo.importIdempotentRunId(TENANT_B, 'store-b', 'key-1')).toBe('batch-b');
    expect(await repo.importIdempotentRunId(TENANT_B, 'store-b', 'nope')).toBeNull();

    const batchA = await prismaA.syncRun.findUnique({ where: { id: 'batch-a' } });
    const batchB = await repo.syncRunById(TENANT_B, 'batch-b');
    expect(strip(batchB, 'b')).toEqual(strip({ ...batchA, tenantId: TENANT_B }, 'a'));

    const failedA = await prismaA.syncRunItem.findMany({
      where: { runId: { in: ['child-a'] }, status: 'FAILED' },
      select: { externalObjectId: true },
    });
    expect(await repo.failedImportExternalIds(TENANT_B, ['child-b'])).toEqual(
      failedA.map((i: { externalObjectId: string }) => i.externalObjectId),
    );
    expect(await repo.failedImportExternalIds(TENANT_B, [])).toEqual([]);
  });

  it('writes twin + concurrent atomic bumps exactly-once + P2025', async () => {
    await prismaA.syncRun.update({ where: { id: 'batch-a' }, data: { totalCount: 42 } });
    await repo.setSyncRunTotalCount(TENANT_B, 'batch-b', 42);
    expect((await repo.syncRunById(TENANT_B, 'batch-b'))?.totalCount).toBe(42);
    await expect(repo.setSyncRunTotalCount(TENANT_B, 'ghost', 1)).rejects.toMatchObject({ code: 'P2025' });

    // 20 concurrent bumps each: no lost delta (atomic jsonb).
    await Promise.all(
      Array.from({ length: 20 }, () => repo.bumpImageJobsTotal(TENANT_B, 'batch-b', 1)),
    );
    await Promise.all(
      Array.from({ length: 20 }, () =>
        repo.bumpImportSummary(TENANT_B, 'batch-b', {
          variantsImported: 1, categoriesCreated: 1, categoriesReused: 1,
        }),
      ),
    );
    const metaB = (await repo.syncRunById(TENANT_B, 'batch-b'))?.metadata as {
      keepTop?: boolean;
      import: { imageJobsTotal: number; summary: Record<string, number>; decisions: unknown[] };
    };
    expect(metaB.import.imageJobsTotal).toBe(22);
    expect(metaB.import.summary).toEqual({
      variantsImported: 21, categoriesCreated: 22, categoriesReused: 23,
    });
    // Hardening divergence: unrelated keys preserved.
    expect(metaB.keepTop).toBe(true);
    expect(metaB.import.decisions).toHaveLength(1);

    // No-meta / missing run bumps are no-ops (Prisma parity).
    await repo.bumpImageJobsTotal(TENANT_B, 'old-b', 5);
    await repo.bumpImportSummary(TENANT_B, 'ghost', {
      variantsImported: 1, categoriesCreated: 0, categoriesReused: 0,
    });
    expect((await repo.syncRunById(TENANT_B, 'old-b'))?.metadata).toBeNull();

    await prismaA.product.update({ where: { id: 'p1-a' }, data: { images: ['https://x/1.jpg'] }, select: { id: true } });
    await repo.setProductImages(TENANT_B, 'p1-b', ['https://x/1.jpg']);
    const imgB = await db.withTenant(TENANT_B, (tx) =>
      tx.query(`SELECT images FROM "Product" WHERE tenant_id = $1 AND id = $2`, [TENANT_B, 'p1-b']),
    );
    expect(imgB[0].images).toEqual(['https://x/1.jpg']);
    await expect(repo.setProductImages(TENANT_B, 'ghost', [])).rejects.toMatchObject({ code: 'P2025' });
  });

  it('cross-tenant isolation: other tenant rows invisible/untouched', async () => {
    expect(await repo.syncRunById(TENANT_B, 'batch-a')).toBeNull();
    expect(await repo.importLastStartedAt(TENANT_B, 'store-a')).toBeNull();
    expect(await repo.importIdempotentRunId(TENANT_B, 'store-a', 'key-1')).toBeNull();
    expect(await repo.failedImportExternalIds(TENANT_B, ['child-a'])).toEqual([]);
    const ann = await repo.catalogAnnotateRows(TENANT_B, 'store-a', ['ext-1'], [], []);
    expect(ann.mappings).toEqual([]);
    await expect(repo.setSyncRunTotalCount(TENANT_B, 'batch-a', 999)).rejects.toMatchObject({ code: 'P2025' });
    await expect(repo.setProductImages(TENANT_B, 'p1-a', ['evil'])).rejects.toMatchObject({ code: 'P2025' });
    const batchA = await prismaA.syncRun.findUnique({ where: { id: 'batch-a' } });
    expect(batchA.totalCount).toBe(42);
    // Concurrent tenant-mix bumps stay separate.
    await Promise.all([
      ...Array.from({ length: 5 }, () => repo.bumpImageJobsTotal(TENANT_B, 'batch-b', 1)),
      ...Array.from({ length: 5 }, () => repo.bumpImageJobsTotal(TENANT_A, 'batch-a', 1)),
    ]);
    const metaB = (await repo.syncRunById(TENANT_B, 'batch-b'))?.metadata as { import: { imageJobsTotal: number } };
    expect(metaB.import.imageJobsTotal).toBe(27);
  });
});
