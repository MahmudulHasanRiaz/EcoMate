import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { StoresProductSyncDrizzleRepository } from '../stores-product-sync-drizzle.repository';

/**
 * Golden twin-path, packet31-A (DEC-22, flags OFF in prod):
 * tenant A = Prisma legs exactly as ProductSyncService /
 * StoreProductImportService issue them today, tenant B = the
 * Drizzle repository. Zero-diff on field-state semantics
 * (externalValue undefined-keep / null-clear, rebase +
 * lastPushedAt undefined-keep), mapping/variant/media/SKU
 * legs, import LINK/CREATE/UNLINK whole txs (money exact
 * numeric text, baseline rows identical), skip + taxonomy.
 * Pinned divergences asserted explicitly: atomic no-steal
 * SKU anchor, media insert-or-adopt, taxonomy insert-or-adopt,
 * P2002 meta.target slug detection, parallel link race
 * exactly-one-winner with no partial rows, cross-tenant
 * isolation (other tenant's rows invisible / untouched).
 *
 * Run: PACKET31A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet31a-stores-product-sync.golden --runInBand
 */
const describeGolden =
  process.env.PACKET31A_GOLDEN === '1' ? describe : describe.skip;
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
CREATE TYPE "FieldOwnership" AS ENUM ('ECOMATE','EXTERNAL','CONFLICT');
CREATE TYPE "OwnershipEvidence" AS ENUM ('PLUGIN','INFERRED');
CREATE TYPE "MappingOrigin" AS ENUM ('PUSH','IMPORT_CREATE','IMPORT_LINK');
CREATE TYPE "StoreAssignmentSource" AS ENUM ('MANUAL','RULE');
CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK','MANAGED_STOCK','INVENTORY_CONTROLLED');
CREATE TYPE "SyncRunScope" AS ENUM ('PRODUCT','STOCK','ORDER_INGEST','ORDER_PUSH','RECONCILE','MAINTENANCE','PUBLISH','PRODUCT_IMPORT');
CREATE TYPE "SyncRunStatus" AS ENUM ('RUNNING','SUCCESS','PARTIAL','FAILED','CANCELLED');
CREATE TYPE "SyncTriggerType" AS ENUM ('MANUAL','SCHEDULED','WEBHOOK','RETRY','SYSTEM');
CREATE TYPE "SyncItemStatus" AS ENUM ('PENDING','SUCCESS','SKIPPED','FAILED','DEAD');
CREATE TYPE "SyncObjectType" AS ENUM ('PRODUCT','VARIANT','CATEGORY','MEDIA','ORDER','PUBLICATION','DELETION');
CREATE TABLE "StoreProductMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "productId" TEXT NOT NULL, "externalId" TEXT NOT NULL,
  "externalUrl" TEXT, "origin" "MappingOrigin" NOT NULL DEFAULT 'PUSH',
  "lastEvaluatedVersion" TEXT, "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("storeId", "productId"), UNIQUE ("storeId", "externalId"));
CREATE TABLE "StoreVariantMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT NOT NULL,
  "externalId" TEXT NOT NULL, "origin" "MappingOrigin" NOT NULL DEFAULT 'PUSH',
  "lastEvaluatedVersion" TEXT, "externalImageId" TEXT, "imageSrcHash" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("storeId", "variantId"), UNIQUE ("storeId", "externalId"));
CREATE TABLE "ProductStoreFieldState" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "productId" TEXT NOT NULL, "field" TEXT NOT NULL,
  "ownership" "FieldOwnership" NOT NULL DEFAULT 'ECOMATE',
  "baselineHash" TEXT, "externalHash" TEXT, "externalValue" JSONB,
  "ecoMateHashAtRebase" TEXT, "evidence" "OwnershipEvidence",
  "lastPushedAt" TIMESTAMP(3), "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("storeId", "productId", "field"));
CREATE TABLE "StoreMediaMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "mediaKey" TEXT NOT NULL, "externalId" TEXT NOT NULL,
  "createdAt" ${TS}, UNIQUE ("storeId", "mediaKey"));
CREATE TABLE "StoreSkuMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "sku" TEXT NOT NULL, "productId" TEXT, "variantId" TEXT,
  "lastVerifiedAt" TIMESTAMP(3), "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("storeId", "sku"));
CREATE TABLE "StoreCategoryMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "categoryId" TEXT NOT NULL,
  "externalTermId" TEXT NOT NULL, "externalPath" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS}, UNIQUE ("storeId", "categoryId"));
CREATE TABLE "Attribute" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "swatchFit" TEXT, "createdAt" ${TS},
  UNIQUE ("tenant_id", "name"));
CREATE TABLE "AttributeValue" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "value" TEXT NOT NULL, "hexCode" TEXT, "image" TEXT,
  "attributeId" TEXT NOT NULL, "sortOrder" INT NOT NULL DEFAULT 0,
  UNIQUE ("tenant_id", "attributeId", "value"));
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
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "type" TEXT NOT NULL DEFAULT 'simple',
  "description" TEXT, "shortDesc" TEXT,
  "basePrice" DECIMAL(10,2) NOT NULL, "salePrice" DECIMAL(10,2),
  "effectivePrice" DECIMAL(10,2) NOT NULL DEFAULT 0, "sku" TEXT,
  "stock" INT NOT NULL DEFAULT 0, "lowStockQty" INT, "weightGram" INT,
  "customizations" JSONB,
  "availabilityMode" "AvailabilityMode" NOT NULL DEFAULT 'MANAGED_STOCK',
  "standardCost" DECIMAL(10,2), "categoryId" TEXT,
  "tags" JSONB DEFAULT '[]', "images" JSONB DEFAULT '[]',
  "seoMeta" JSONB DEFAULT '{}', "isFeatured" BOOLEAN NOT NULL DEFAULT false,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "status" TEXT NOT NULL DEFAULT 'active',
  "manageStock" BOOLEAN NOT NULL DEFAULT false,
  "syncManagedStock" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" ${TS}, "updatedAt" ${TS}, "brandId" TEXT,
  "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT,
  "defaultBinLocationId" TEXT, "sizeChartId" TEXT, "videoUrl" TEXT,
  "detailRows" JSONB, "descriptionSections" JSONB,
  UNIQUE ("tenant_id", "slug"));
CREATE TABLE "ProductVariant" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL, "sku" TEXT NOT NULL,
  "sortOrder" INT NOT NULL DEFAULT 0,
  "price" DECIMAL(10,2), "salePrice" DECIMAL(10,2),
  "stock" INT NOT NULL DEFAULT 0, "standardCost" DECIMAL(10,2),
  "image" TEXT, "images" JSONB, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" ${TS}, "updatedAt" ${TS},
  "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT, "binLocationId" TEXT,
  UNIQUE ("tenant_id", "sku"));
CREATE TABLE "ProductVariantAttributeValue" (${TENANT_COL},
  "id" TEXT NOT NULL PRIMARY KEY, "variantId" TEXT NOT NULL,
  "attributeValueId" TEXT NOT NULL, UNIQUE ("variantId", "attributeValueId"));
CREATE TABLE "ProductCategory" (${TENANT_COL}, "productId" TEXT NOT NULL,
  "categoryId" TEXT NOT NULL, PRIMARY KEY ("productId", "categoryId"));
CREATE TABLE "ProductTag" (${TENANT_COL}, "productId" TEXT NOT NULL,
  "tagId" TEXT NOT NULL, PRIMARY KEY ("productId", "tagId"));
CREATE TABLE "ProductStoreAssignment" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "productId" TEXT NOT NULL,
  "source" "StoreAssignmentSource" NOT NULL DEFAULT 'MANUAL',
  "available" BOOLEAN NOT NULL DEFAULT true, "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("storeId", "productId"));
CREATE TABLE "StoreProductImportSkip" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "externalId" TEXT NOT NULL, "note" TEXT,
  "skippedBy" TEXT, "skippedAt" ${TS}, "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("storeId", "externalId"));
CREATE TABLE "Category" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "parentId" TEXT, "image" TEXT,
  "sortOrder" INT NOT NULL DEFAULT 0, "showInMenu" BOOLEAN NOT NULL DEFAULT true,
  "menuSortOrder" INT NOT NULL DEFAULT 0, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" ${TS}, "updatedAt" ${TS}, "sizeChartId" TEXT,
  UNIQUE ("tenant_id", "slug"));
CREATE TABLE "Tag" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
  "productCount" INT NOT NULL DEFAULT 0, "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("tenant_id", "name"), UNIQUE ("tenant_id", "slug"));
CREATE TABLE "Brand" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "logo" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("tenant_id", "slug"));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['StoreProductMapping','StoreVariantMapping',
    'ProductStoreFieldState','StoreMediaMapping','StoreSkuMapping',
    'StoreCategoryMapping','Attribute','AttributeValue','SyncRun',
    'SyncRunItem','Product','ProductVariant','ProductVariantAttributeValue',
    'ProductCategory','ProductTag','ProductStoreAssignment',
    'StoreProductImportSkip','Category','Tag','Brand'] LOOP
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

async function rows(tenantId: string, sql: string) {
  return db.withTenant(tenantId, (tx) => tx.query(sql, [tenantId]));
}

describeGolden('packet31-A stores product sync/import golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet31a] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet31a',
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
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('field-state upsert twin: undefined-keep / null-clear / rebase / lastPushedAt', async () => {
    const pushed = new Date('2026-12-17T10:00:00Z');
    // Prisma twin (fieldStateUpsertArgs shape), tenant A.
    const prismaUpsert = (field: string, data: Record<string, unknown>) => {
      const externalValue =
        data.externalValue === undefined
          ? undefined
          : data.externalValue === null
            ? Prisma.DbNull
            : data.externalValue;
      const args = {
        where: {
          storeId_productId_field: { storeId: 'store-a', productId: 'prod-a', field },
        },
        create: {
          storeId: 'store-a', productId: 'prod-a', field,
          ownership: data.ownership, baselineHash: data.baselineHash,
          externalHash: data.externalHash,
          ...(externalValue !== undefined ? { externalValue } : {}),
          ecoMateHashAtRebase: data.ecoMateHashAtRebase,
          evidence: data.evidence ?? 'INFERRED',
          lastPushedAt: data.lastPushedAt,
        },
        update: {
          ownership: data.ownership, baselineHash: data.baselineHash,
          externalHash: data.externalHash,
          ...(externalValue !== undefined ? { externalValue } : {}),
          ecoMateHashAtRebase: data.ecoMateHashAtRebase,
          evidence: data.evidence ?? 'INFERRED',
          lastPushedAt: data.lastPushedAt,
        },
      };
      return prismaA.productStoreFieldState.upsert(args);
    };
    const seq: Array<[string, Record<string, unknown>]> = [
      ['name', { ownership: 'EXTERNAL', baselineHash: 'b1', externalHash: 'e1', externalValue: { v: 'drift' }, ecoMateHashAtRebase: 'r1', evidence: 'PLUGIN' }],
      // undefined externalValue/rebase/lastPushedAt: keep all three
      ['name', { ownership: 'EXTERNAL', baselineHash: 'b1', externalHash: 'e2' }],
      // null externalValue clears; lastPushedAt set
      ['name', { ownership: 'ECOMATE', baselineHash: 'b2', externalHash: 'b2', externalValue: null, lastPushedAt: pushed }],
      ['price', { ownership: 'CONFLICT', baselineHash: 'bp', externalHash: 'ep', externalValue: '999.50' }],
    ];
    for (const [field, data] of seq) await prismaUpsert(field, data);
    for (const [field, data] of seq) {
      await repo.upsertFieldStates(TENANT_B, 'store-b', 'prod-b', [
        { field, ...(data as never) },
      ]);
    }
    const shape = (tenantId: string) =>
      rows(
        tenantId,
        `SELECT field, ownership::text AS ownership, "baselineHash", ` +
          `"externalHash", "externalValue", "ecoMateHashAtRebase", ` +
          `evidence::text AS evidence, ` +
          `("lastPushedAt" AT TIME ZONE 'UTC') AS "lastPushedAt" ` +
          `FROM "ProductStoreFieldState" WHERE tenant_id = $1 ORDER BY field`,
      );
    const a = await shape(TENANT_A);
    const b = await shape(TENANT_B);
    expect(b).toEqual(a);
    expect(b).toEqual([
      {
        field: 'name', ownership: 'ECOMATE', baselineHash: 'b2',
        externalHash: 'b2', externalValue: null, ecoMateHashAtRebase: 'r1',
        evidence: 'INFERRED', lastPushedAt: pushed,
      },
      {
        field: 'price', ownership: 'CONFLICT', baselineHash: 'bp',
        externalHash: 'ep', externalValue: '999.50',
        ecoMateHashAtRebase: null, evidence: 'INFERRED', lastPushedAt: null,
      },
    ]);
    // reads + filters + isolation
    expect(
      (await repo.fieldStates(TENANT_B, 'store-b', 'prod-b', {
        ownershipIn: ['CONFLICT'],
      })).map((r) => r.field),
    ).toEqual(['price']);
    expect(await repo.fieldStates(TENANT_B, 'store-a', 'prod-a')).toEqual([]);
  });

  it('mapping legs twin + P2002 meta + remap stale + delete P2025', async () => {
    await prismaA.storeProductMapping.create({
      data: { storeId: 'store-a', productId: 'prod-a', externalId: 'ext-1', externalUrl: 'https://x/1' },
    });
    const created = await repo.createProductMapping(TENANT_B, {
      storeId: 'store-b', productId: 'prod-b', externalId: 'ext-1', externalUrl: 'https://x/1',
    });
    expect(created).toMatchObject({ externalId: 'ext-1', origin: 'PUSH' });
    await expect(
      repo.createProductMapping(TENANT_B, {
        storeId: 'store-b', productId: 'prod-b', externalId: 'ext-2',
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
    // variant mappings then stale remap resets them (one tx)
    await repo.upsertVariantMappings(TENANT_B, [
      { storeId: 'store-b', productId: 'prod-b', variantId: 'var-b', externalId: 'vext-1', externalImageId: 'img-1', imageSrcHash: 'h1' },
    ]);
    // absent image identity keeps stored identity
    await repo.upsertVariantMappings(TENANT_B, [
      { storeId: 'store-b', productId: 'prod-b', variantId: 'var-b', externalId: 'vext-2' },
    ]);
    const vms = await repo.variantMappings(TENANT_B, 'store-b', ['var-b']);
    expect(vms).toHaveLength(1);
    expect(vms[0]).toMatchObject({
      externalId: 'vext-2', externalImageId: 'img-1', imageSrcHash: 'h1',
    });
    const remapped = await repo.remapStaleMapping(TENANT_B, {
      id: String(created.id), storeId: 'store-b', productId: 'prod-b',
      externalId: 'ext-9', externalUrl: null,
    });
    expect(remapped).toMatchObject({ externalId: 'ext-9', externalUrl: null });
    expect(await repo.variantMappings(TENANT_B, 'store-b', ['var-b'])).toEqual([]);
    // isolation: tenant B cannot see/delete tenant A mapping
    expect(await repo.productMapping(TENANT_B, 'store-a', 'prod-a')).toBeNull();
    const aMapping = await prismaA.storeProductMapping.findUnique({
      where: { storeId_productId: { storeId: 'store-a', productId: 'prod-a' } },
    });
    await expect(
      repo.deleteProductMapping(TENANT_B, aMapping.id),
    ).rejects.toMatchObject({ code: 'P2025' });
    await repo.deleteProductMapping(TENANT_B, String(created.id));
    expect(await repo.productMapping(TENANT_B, 'store-b', 'prod-b')).toBeNull();
  });

  it('media adopt + sku upsert + category term + attribute names + audit', async () => {
    await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.createMediaMappings(TENANT_B, 'store-b', [
          { mediaKey: 'https://img/1.jpg', externalId: 'm-1' },
          { mediaKey: 'https://img/2.jpg', externalId: 'm-2' },
        ]),
      ),
    );
    expect(
      await repo.mediaMappedKeys(TENANT_B, 'store-b', [
        'https://img/1.jpg', 'https://img/2.jpg', 'https://img/3.jpg',
      ]),
    ).toHaveLength(2);
    await repo.upsertSkuMapping(TENANT_B, { storeId: 'store-b', sku: 'SKU-1', productId: 'prod-b' });
    await repo.upsertSkuMapping(TENANT_B, { storeId: 'store-b', sku: 'SKU-1', productId: 'prod-b2' });
    const skuRows = await rows(
      TENANT_B,
      `SELECT sku, "productId", ("lastVerifiedAt" IS NOT NULL) AS verified ` +
        `FROM "StoreSkuMapping" WHERE tenant_id = $1`,
    );
    expect(skuRows).toEqual([{ sku: 'SKU-1', productId: 'prod-b2', verified: true }]);

    await db.withTenant(TENANT_B, async (tx) => {
      await tx.query(
        `INSERT INTO "StoreCategoryMapping" (tenant_id, id, "storeId", "categoryId", "externalTermId") VALUES ($1, 'scm-b', 'store-b', 'cat-b', 'term-7')`,
        [TENANT_B],
      );
      await tx.query(
        `INSERT INTO "Attribute" (tenant_id, id, name) VALUES ($1, 'attr-b', 'Size')`,
        [TENANT_B],
      );
      await tx.query(
        `INSERT INTO "AttributeValue" (tenant_id, id, value, "attributeId") VALUES ($1, 'av-b', 'XL', 'attr-b')`,
        [TENANT_B],
      );
    });
    expect(await repo.categoryExternalTermId(TENANT_B, 'store-b', 'cat-b')).toBe('term-7');
    expect(await repo.categoryExternalTermId(TENANT_B, 'store-a', 'cat-b')).toBeNull();
    expect(await repo.attributeValueNames(TENANT_B, ['av-b'])).toEqual([
      { id: 'av-b', value: 'XL', attributeName: 'Size' },
    ]);

    await repo.auditOverride(TENANT_B, {
      storeId: 'store-b', productId: 'prod-b', field: 'name',
      auditLevel: 'F', reason: 'override:keep actor=u1', actorId: 'u1',
    });
    const audit = await rows(
      TENANT_B,
      `SELECT r.scope::text AS scope, r.status::text AS status, ` +
        `r."initiatedById", i.field, i.reason FROM "SyncRun" r ` +
        `JOIN "SyncRunItem" i ON i."runId" = r.id AND i.tenant_id = $1 ` +
        `WHERE r.tenant_id = $1`,
    );
    expect(audit).toEqual([
      {
        scope: 'PRODUCT', status: 'SUCCESS', initiatedById: 'u1',
        field: 'name', reason: 'override:keep actor=u1',
      },
    ]);
  });

  it('import LINK tx twin + parallel race exactly-one + no-steal anchor', async () => {
    const baseline = [
      { field: 'name', ownership: 'EXTERNAL', baselineHash: 'bn', externalHash: 'en', externalValue: 'Remote', ecoMateHashAtRebase: 'rn', evidence: 'INFERRED' },
      { field: 'price', ownership: 'ECOMATE', baselineHash: 'bp2', externalHash: 'bp2', externalValue: null, ecoMateHashAtRebase: 'rp', evidence: 'PLUGIN' },
    ];
    // Prisma twin tx, tenant A (linkProduct shape).
    await prismaA.$transaction(async (tx: never) => {
      const t = tx as typeof prismaA;
      await t.storeProductMapping.create({
        data: { storeId: 'store-a', productId: 'link-a', externalId: 'remote-1', externalUrl: 'https://x/r1', origin: 'IMPORT_LINK' },
      });
      await t.storeVariantMapping.createMany({
        data: [{ storeId: 'store-a', productId: 'link-a', variantId: 'lvar-a', externalId: 'rvar-1', origin: 'IMPORT_LINK' }],
      });
      for (const row of baseline) {
        await t.productStoreFieldState.upsert({
          where: { storeId_productId_field: { storeId: 'store-a', productId: 'link-a', field: row.field } },
          create: {
            storeId: 'store-a', productId: 'link-a', field: row.field,
            ownership: row.ownership, baselineHash: row.baselineHash,
            externalHash: row.externalHash,
            externalValue: row.externalValue === null ? Prisma.DbNull : row.externalValue,
            ecoMateHashAtRebase: row.ecoMateHashAtRebase, evidence: row.evidence,
          },
          update: {
            ownership: row.ownership, baselineHash: row.baselineHash,
            externalHash: row.externalHash,
            externalValue: row.externalValue === null ? Prisma.DbNull : row.externalValue,
            ecoMateHashAtRebase: row.ecoMateHashAtRebase, evidence: row.evidence,
          },
        });
      }
      await t.productStoreAssignment.create({
        data: { storeId: 'store-a', productId: 'link-a', source: 'MANUAL', available: true },
      });
      await t.storeSkuMapping.upsert({
        where: { storeId_sku: { storeId: 'store-a', sku: 'LINK-SKU' } },
        create: { storeId: 'store-a', sku: 'LINK-SKU', productId: 'link-a' },
        update: { productId: 'link-a' },
      });
    });
    const linked = await repo.importLinkTx(TENANT_B, {
      storeId: 'store-b', productId: 'link-b', externalId: 'remote-1',
      externalUrl: 'https://x/r1',
      variantPairs: [{ variantId: 'lvar-b', externalId: 'rvar-1' }],
      baselineRows: baseline,
      createAssignment: true,
      skuTargets: ['LINK-SKU'],
    });
    expect(linked.skuMismatch).toBeNull();
    const shape = async (tenantId: string, sfx: string) => ({
      mapping: await rows(tenantId, `SELECT "externalId", "externalUrl", origin::text AS origin FROM "StoreProductMapping" WHERE tenant_id = $1 AND "productId" = 'link-${sfx}'`),
      variants: await rows(tenantId, `SELECT "externalId", origin::text AS origin FROM "StoreVariantMapping" WHERE tenant_id = $1 AND "productId" = 'link-${sfx}'`),
      states: await rows(tenantId, `SELECT field, ownership::text AS ownership, "baselineHash", "externalValue", evidence::text AS evidence FROM "ProductStoreFieldState" WHERE tenant_id = $1 AND "productId" = 'link-${sfx}' ORDER BY field`),
      assignment: await rows(tenantId, `SELECT source::text AS source, available FROM "ProductStoreAssignment" WHERE tenant_id = $1 AND "productId" = 'link-${sfx}'`),
      sku: await rows(tenantId, `SELECT sku FROM "StoreSkuMapping" WHERE tenant_id = $1 AND sku = 'LINK-SKU'`),
    });
    expect(await shape(TENANT_B, 'b')).toEqual(await shape(TENANT_A, 'a'));

    // No-steal: LINK-SKU held by link-b; another link anchoring it mismatches, pointer kept.
    const steal = await repo.importLinkTx(TENANT_B, {
      storeId: 'store-b', productId: 'link-b2', externalId: 'remote-2',
      externalUrl: null, variantPairs: [], baselineRows: [],
      createAssignment: false, skuTargets: ['LINK-SKU'],
    });
    expect(steal.skuMismatch).toBe('LINK-SKU');
    const held = await rows(
      TENANT_B,
      `SELECT "productId" FROM "StoreSkuMapping" WHERE tenant_id = $1 AND sku = 'LINK-SKU'`,
    );
    expect(held).toEqual([{ productId: 'link-b' }]);

    // Parallel link race on one remote: exactly one winner, loser
    // P2002, no partial variant/assignment rows from the loser.
    const race = await Promise.allSettled(
      ['race-1', 'race-2'].map((pid) =>
        repo.importLinkTx(TENANT_B, {
          storeId: 'store-b', productId: pid, externalId: 'remote-race',
          externalUrl: null,
          variantPairs: [{ variantId: `v-${pid}`, externalId: `rv-${pid}` }],
          baselineRows: [], createAssignment: true, skuTargets: [],
        }),
      ),
    );
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const loser = race.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason).toMatchObject({ code: 'P2002' });
    const raceRows = await rows(
      TENANT_B,
      `SELECT (SELECT count(*)::int FROM "StoreProductMapping" WHERE tenant_id = $1 AND "externalId" = 'remote-race') AS mappings, ` +
        `(SELECT count(*)::int FROM "StoreVariantMapping" WHERE tenant_id = $1 AND "externalId" LIKE 'rv-race-%') AS variants, ` +
        `(SELECT count(*)::int FROM "ProductStoreAssignment" WHERE tenant_id = $1 AND "productId" LIKE 'race-%') AS assignments`,
    );
    expect(raceRows).toEqual([{ mappings: 1, variants: 1, assignments: 1 }]);
  });

  it('import CREATE tx twin: money exact, baselines, slug P2002 target', async () => {
    const baselineFor = (priceText: string) => [
      { field: 'price', ownership: 'ECOMATE', baselineHash: `h:${priceText}`, externalHash: `h:${priceText}`, externalValue: null, ecoMateHashAtRebase: `h:${priceText}`, evidence: 'INFERRED' },
    ];
    // Prisma twin, tenant A (createOnce shape, trimmed columns).
    let aProductId = '';
    await prismaA.$transaction(async (tx: never) => {
      const t = tx as typeof prismaA;
      const product = await t.product.create({
        data: {
          name: 'Panjabi', slug: 'panjabi-a', type: 'variable',
          description: 'desc', shortDesc: 'short',
          basePrice: 1250.5, salePrice: 999.99, effectivePrice: 899.1,
          sku: 'CREATE-SKU-A', managedStockQuantity: 7, manageStock: true,
          availabilityMode: 'MANAGED_STOCK', categoryId: null,
          tags: ['eid'], images: [], seoMeta: { weight: '500' },
          isActive: true, status: 'active', brandId: null,
        },
      });
      aProductId = product.id;
      const variant = await t.productVariant.create({
        data: {
          productId: product.id, sku: 'CREATE-VAR-A', sortOrder: 0,
          price: 899.1, salePrice: null, managedStockQuantity: 3,
          image: null, isActive: true,
        },
      });
      await t.storeProductMapping.create({
        data: { storeId: 'store-a', productId: product.id, externalId: 'remote-c', externalUrl: null, origin: 'IMPORT_CREATE' },
      });
      await t.storeVariantMapping.createMany({
        data: [{ storeId: 'store-a', productId: product.id, variantId: variant.id, externalId: 'rvar-c', origin: 'IMPORT_CREATE' }],
      });
      await t.productStoreFieldState.createMany({
        data: baselineFor(String(product.basePrice)).map((row) => ({
          storeId: 'store-a', productId: product.id, field: row.field,
          ownership: row.ownership, baselineHash: row.baselineHash,
          externalHash: row.externalHash, externalValue: Prisma.DbNull,
          ecoMateHashAtRebase: row.ecoMateHashAtRebase, evidence: row.evidence,
        })),
      });
      await t.productStoreAssignment.create({
        data: { storeId: 'store-a', productId: product.id, source: 'MANUAL', available: true },
      });
      await t.storeSkuMapping.upsert({
        where: { storeId_sku: { storeId: 'store-a', sku: 'CREATE-SKU-A' } },
        create: { storeId: 'store-a', sku: 'CREATE-SKU-A', productId: product.id },
        update: { productId: product.id },
      });
    });
    const created = await repo.importCreateTx(TENANT_B, {
      storeId: 'store-b', externalId: 'remote-c', externalUrl: null,
      product: {
        name: 'Panjabi', slug: 'panjabi-b', type: 'variable',
        description: 'desc', shortDesc: 'short',
        basePrice: 1250.5, salePrice: 999.99, effectivePrice: 899.1,
        sku: 'CREATE-SKU-B', managedStockQuantity: 7, manageStock: true,
        categoryId: null, tags: ['eid'], seoMeta: { weight: '500' },
        isActive: true, status: 'active', brandId: null,
      },
      variants: [
        {
          sku: 'CREATE-VAR-B', externalId: 'rvar-c', price: 899.1,
          salePrice: null, managedStockQuantity: 3, image: null,
          isActive: true, attributeValueIds: [],
        },
      ],
      categoryIds: [], tagIds: [], createAssignment: true,
      skuAnchor: 'CREATE-SKU-B',
      buildBaselineRows: ({ product }) => baselineFor(String(product.basePrice)),
    });
    expect(created.skuMismatch).toBe(false);
    expect(created.variants).toHaveLength(1);
    const shape = async (tenantId: string, productId: string) => ({
      product: await rows(tenantId, `SELECT name, type, "basePrice"::text AS "basePrice", "salePrice"::text AS "salePrice", "effectivePrice"::text AS "effectivePrice", stock, "manageStock", "availabilityMode"::text AS "availabilityMode", tags, images, "seoMeta", "isActive", status FROM "Product" WHERE tenant_id = $1 AND id = '${productId}'`),
      variants: await rows(tenantId, `SELECT "sortOrder", price::text AS price, "salePrice"::text AS "salePrice", stock, "isActive" FROM "ProductVariant" WHERE tenant_id = $1 AND "productId" = '${productId}'`),
      mapping: await rows(tenantId, `SELECT "externalId", origin::text AS origin FROM "StoreProductMapping" WHERE tenant_id = $1 AND "productId" = '${productId}'`),
      states: await rows(tenantId, `SELECT field, "baselineHash", "externalValue" FROM "ProductStoreFieldState" WHERE tenant_id = $1 AND "productId" = '${productId}'`),
      assignment: await rows(tenantId, `SELECT available FROM "ProductStoreAssignment" WHERE tenant_id = $1 AND "productId" = '${productId}'`),
    });
    expect(await shape(TENANT_B, created.productId)).toEqual(
      await shape(TENANT_A, aProductId),
    );
    // slug race detection: meta.target includes 'slug'
    const slugErr = await repo
      .importCreateTx(TENANT_B, {
        storeId: 'store-b', externalId: 'remote-c2', externalUrl: null,
        product: {
          name: 'Dup', slug: 'panjabi-b', type: 'simple',
          description: null, shortDesc: null, basePrice: 1, salePrice: null,
          effectivePrice: 1, sku: 'DUP-SKU', managedStockQuantity: 0,
          manageStock: false, categoryId: null, tags: [], seoMeta: {},
          isActive: true, status: 'active', brandId: null,
        },
        variants: [], categoryIds: [], tagIds: [],
        createAssignment: false, skuAnchor: null,
        buildBaselineRows: () => [],
      })
      .catch((err: unknown) => err as { code?: string; meta?: { target?: string[] } });
    expect(slugErr.code).toBe('P2002');
    expect(slugErr.meta?.target).toContain('slug');
    // failed create left nothing behind
    expect(await repo.slugTaken(TENANT_B, 'panjabi-b')).toBe(true);
    expect(await repo.productSkuExists(TENANT_B, 'DUP-SKU')).toBe(false);
    expect(await repo.variantSkuClash(TENANT_B, ['CREATE-VAR-B', 'NOPE'])).toBe('CREATE-VAR-B');
  });

  it('unlink tx + skip legs + taxonomy ensure concurrency', async () => {
    await repo.importUnlinkTx(TENANT_B, {
      storeId: 'store-b', productId: 'link-b', externalId: 'remote-1',
    });
    expect(await repo.productMappingByExternal(TENANT_B, 'store-b', 'remote-1')).toBeNull();
    expect(await repo.variantMappings(TENANT_B, 'store-b', ['lvar-b'])).toEqual([]);
    expect(await repo.fieldStates(TENANT_B, 'store-b', 'link-b')).toEqual([]);
    expect(await repo.assignmentExists(TENANT_B, 'store-b', 'link-b')).toBe(false);
    await expect(
      repo.importUnlinkTx(TENANT_B, {
        storeId: 'store-b', productId: 'link-b', externalId: 'remote-1',
      }),
    ).rejects.toMatchObject({ code: 'P2025' });

    const skip = await repo.upsertImportSkip(TENANT_B, {
      storeId: 'store-b', externalId: 'remote-s', note: 'n1', skippedBy: 'u1',
    });
    expect(skip).toMatchObject({ externalId: 'remote-s', note: 'n1' });
    const skip2 = await repo.upsertImportSkip(TENANT_B, {
      storeId: 'store-b', externalId: 'remote-s', note: null, skippedBy: null,
    });
    expect(skip2.id).toBe(skip.id);
    expect(skip2.note).toBeNull();
    expect(await repo.deleteImportSkips(TENANT_B, 'store-b', 'remote-s')).toBe(1);
    expect(await repo.deleteImportSkips(TENANT_B, 'store-b')).toBe(0);

    const cats = await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.ensureCategoryBySlug(TENANT_B, 'Eid', 'eid'),
      ),
    );
    expect(cats.filter((c) => c?.created)).toHaveLength(1);
    expect(new Set(cats.map((c) => c?.id)).size).toBe(1);
    expect(await repo.categoryExists(TENANT_B, String(cats[0]?.id))).toBe(true);
    const tags = await Promise.all(
      Array.from({ length: 6 }, () => repo.ensureTagByName(TENANT_B, 'New', 'new')),
    );
    expect(tags.filter((t) => t?.created)).toHaveLength(1);
    // tag slug collision under another name -> null (Prisma parity)
    expect(await repo.ensureTagByName(TENANT_B, 'Other', 'new')).toBeNull();
    const attr = await repo.ensureAttributeByName(TENANT_B, 'Color');
    const vals = await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.ensureAttributeValue(TENANT_B, String(attr?.id), 'Red'),
      ),
    );
    expect(vals.filter((v) => v?.created)).toHaveLength(1);
    const brandId = await repo.tryCreateBrand(TENANT_B, 'BrandX', 'brandx');
    expect(brandId).toBeTruthy();
    expect(await repo.tryCreateBrand(TENANT_B, 'BrandY', 'brandx')).toBeNull();
    expect(await repo.brandByName(TENANT_B, 'BrandX')).toBe(brandId);
    // isolation: tenant A sees none of tenant B taxonomy
    expect(await repo.brandByName(TENANT_A, 'BrandX')).toBeNull();
  });
});
