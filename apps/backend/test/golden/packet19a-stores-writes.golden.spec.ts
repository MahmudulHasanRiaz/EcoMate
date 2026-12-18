import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { StoresWritesDrizzleRepository } from '../../src/stores/stores-writes-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet19a
 * (DEC-22): 'stores.writes' safe write closure (27 sites —
 * stores connect/update/outcome/probe/reconnect/disconnect/
 * release/native/health, distribution assignment/rule flags,
 * webhook-failure ignore + day-bucket, sync-issue
 * resolve/upsert/healed/close-group). Flags OFF; repository
 * exercised directly. Old path: REAL PrismaClient per tenant
 * (adapter-pg, tenant GUC via pool options, RLS alone, exact
 * service data shapes).
 *
 * PINNED Prisma (not exercised on Drizzle): StoreCredential
 * create + every token/credential column, delivery-keyed
 * webhook-failure record/resolve + replay, SyncRun/attempt
 * lifecycle + retry claim, product/stock/category sync +
 * mappings, order ingest/push/reconcile, import, webhook
 * delivery dedupe, bridge leads. No stock/money write here:
 * distribution writes availability flags only.
 *
 * Schema mirrors prisma/schema.prisma + baseline migration
 * for touched tables; Product/Category carry only id (FK
 * targets, never queried). RLS FORCE + policy + guard mirror
 * production on tenant tables.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'Store',
  'StoreHealthCheck',
  'Product',
  'Category',
  'ProductStoreAssignment',
  'StoreAvailabilityRule',
  'StoreWebhookFailure',
  'StoreSyncIssue',
];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN
    RAISE EXCEPTION 'tenant context missing';
  END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TYPE "StoreKind" AS ENUM ('NATIVE','WOOCOMMERCE','SHOPIFY','CUSTOM');
CREATE TYPE "StoreStatus" AS ENUM ('PENDING','CONNECTED','DISCONNECTED','AUTH_FAILED','ATTENTION_REQUIRED');
CREATE TYPE "StoreHealthState" AS ENUM ('HEALTHY','ATTENTION_REQUIRED','ERROR','DISCONNECTED');
CREATE TYPE "StoreAssignmentSource" AS ENUM ('MANUAL','RULE');
CREATE TYPE "WebhookFailureStatus" AS ENUM ('OPEN','RESOLVED','IGNORED');
CREATE TYPE "SyncObjectType" AS ENUM ('PRODUCT','VARIANT','CATEGORY','MEDIA','ORDER','PUBLICATION','DELETION');
CREATE TYPE "SyncIssueStatus" AS ENUM ('OPEN','RESOLVED','IGNORED');

CREATE TABLE "Store" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "kind" "StoreKind" NOT NULL,
  "name" TEXT NOT NULL, "logoUrl" TEXT, "domainNormalised" TEXT,
  "identityFingerprint" TEXT, "providerStoreId" TEXT,
  "status" "StoreStatus" NOT NULL DEFAULT 'PENDING',
  "healthState" "StoreHealthState" NOT NULL DEFAULT 'DISCONNECTED',
  "autoSyncEnabled" BOOLEAN NOT NULL DEFAULT true,
  "settings" JSONB DEFAULT '{}', "pluginVersion" TEXT,
  "capabilities" JSONB, "lastSyncAt" TIMESTAMP(3),
  "lastHealthCheckAt" TIMESTAMP(3), "lastError" TEXT, ${STAMPS},
  CONSTRAINT "Store_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Store_identityFingerprint_key"
  ON "Store"("identityFingerprint");
CREATE UNIQUE INDEX "Store_kind_domainNormalised_key"
  ON "Store"("kind", "domainNormalised");
CREATE TABLE "StoreHealthCheck" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "storeId" TEXT NOT NULL,
  "state" "StoreHealthState" NOT NULL, "reason" TEXT,
  "reachable" BOOLEAN NOT NULL DEFAULT false,
  "authenticated" BOOLEAN NOT NULL DEFAULT false,
  "permissionsOk" BOOLEAN NOT NULL DEFAULT false,
  "mediaReachable" BOOLEAN, "detail" JSONB,
  "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "StoreHealthCheck_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "StoreHealthCheck_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "Product" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Category" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ProductStoreAssignment" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "storeId" TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "source" "StoreAssignmentSource" NOT NULL DEFAULT 'MANUAL',
  "available" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "ProductStoreAssignment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProductStoreAssignment_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ProductStoreAssignment_productId_fkey"
    FOREIGN KEY ("productId") REFERENCES "Product"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ProductStoreAssignment_storeId_productId_key"
  ON "ProductStoreAssignment"("storeId", "productId");
CREATE TABLE "StoreAvailabilityRule" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "storeId" TEXT NOT NULL,
  "categoryId" TEXT NOT NULL,
  "available" BOOLEAN NOT NULL DEFAULT true,
  "inheritFromParent" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "StoreAvailabilityRule_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "StoreAvailabilityRule_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "StoreAvailabilityRule_categoryId_fkey"
    FOREIGN KEY ("categoryId") REFERENCES "Category"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "StoreAvailabilityRule_storeId_categoryId_key"
  ON "StoreAvailabilityRule"("storeId", "categoryId");
CREATE TABLE "StoreWebhookFailure" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "storeId" TEXT,
  "deliveryKey" TEXT, "topic" TEXT, "reason" TEXT NOT NULL,
  "status" "WebhookFailureStatus" NOT NULL DEFAULT 'OPEN',
  "payload" JSONB, "occurrences" INTEGER NOT NULL DEFAULT 1,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL, "resolvedAt" TIMESTAMP(3),
  CONSTRAINT "StoreWebhookFailure_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "StoreWebhookFailure_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "StoreWebhookFailure_deliveryKey_key"
  ON "StoreWebhookFailure"("deliveryKey");
CREATE TABLE "StoreSyncIssue" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "storeId" TEXT NOT NULL,
  "code" TEXT NOT NULL, "objectType" "SyncObjectType" NOT NULL,
  "objectKey" TEXT NOT NULL, "productId" TEXT, "field" TEXT,
  "message" TEXT NOT NULL,
  "status" "SyncIssueStatus" NOT NULL DEFAULT 'OPEN',
  "occurrences" INTEGER NOT NULL DEFAULT 1,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL, "resolvedAt" TIMESTAMP(3),
  "resolveNote" TEXT,
  CONSTRAINT "StoreSyncIssue_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "StoreSyncIssue_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "StoreSyncIssue_storeId_code_objectKey_key"
  ON "StoreSyncIssue"("storeId", "code", "objectKey");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Store','StoreHealthCheck','Product',
    'Category','ProductStoreAssignment','StoreAvailabilityRule',
    'StoreWebhookFailure','StoreSyncIssue'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let repo: StoresWritesDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
const W = '2026-11-30 10:00:00';

async function seed(
  tenantId: string,
  table: string,
  rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) ` +
          `RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

const STRIP = new Set([
  'tenantId',
  'id',
  'createdAt',
  'updatedAt',
  'firstSeenAt',
  'lastSeenAt',
  'checkedAt',
  'resolvedAt',
  'lastHealthCheckAt',
]);
/** Strip volatile keys; fold -a/-b id suffixes to -x. */
function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return value.toISOString();
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!STRIP.has(k)) out[k] = norm(v);
    }
    return out;
  }
  if (typeof value === 'string')
    return value.replace(/-[ab](?=$|[^a-z])/g, '-x').replace(/ [ab]$/, ' x');
  return value;
}
const codeOf = (err: unknown) => (err as { code?: string })?.code;

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet19a] mode=${golden.mode} server=${golden.serverVersion}`,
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
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet19a',
  };
  db = new DatabaseService({ config });
  repo = new StoresWritesDrizzleRepository(db);

  for (const [tenant, s] of [
    [TENANT_A, 'a'],
    [TENANT_B, 'b'],
  ] as const) {
    const store = (id: string, kind: string, extra: object = {}) => ({
      id,
      kind,
      name: `Shop ${s}`,
      logoUrl: null,
      domainNormalised: `shop-${s}.example`,
      identityFingerprint: `fp-${s}`,
      providerStoreId: null,
      status: 'CONNECTED',
      healthState: 'HEALTHY',
      autoSyncEnabled: true,
      settings: JSON.stringify({ baseUrl: `https://shop-${s}.example` }),
      pluginVersion: null,
      capabilities: null,
      lastSyncAt: null,
      lastHealthCheckAt: null,
      lastError: null,
      createdAt: W,
      updatedAt: W,
      ...extra,
    });
    await seed(tenant, 'Store', [
      store(`store-${s}`, 'WOOCOMMERCE'),
      store(`store2-${s}`, 'SHOPIFY', {
        domainNormalised: null,
        identityFingerprint: `fp2-${s}`,
        status: 'PENDING',
        healthState: 'DISCONNECTED',
        settings: JSON.stringify({}),
      }),
    ]);
    await seed(tenant, 'Product', [{ id: `prod-${s}` }, { id: `prod2-${s}` }]);
    await seed(tenant, 'Category', [{ id: `cat-${s}` }]);
    await seed(tenant, 'ProductStoreAssignment', [
      {
        id: `asg-${s}`,
        storeId: `store-${s}`,
        productId: `prod-${s}`,
        source: 'MANUAL',
        available: true,
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await seed(tenant, 'StoreAvailabilityRule', [
      {
        id: `rule-${s}`,
        storeId: `store-${s}`,
        categoryId: `cat-${s}`,
        available: true,
        inheritFromParent: true,
        createdAt: W,
        updatedAt: W,
      },
    ]);
    const failure = (id: string, status: string, reason: string) => ({
      id,
      storeId: `store-${s}`,
      deliveryKey: null,
      topic: 'orders',
      reason,
      status,
      payload: JSON.stringify({ externalOrderId: `ext-${s}` }),
      occurrences: 1,
      firstSeenAt: W,
      lastSeenAt: W,
      resolvedAt: status === 'OPEN' ? null : W,
    });
    await seed(tenant, 'StoreWebhookFailure', [
      failure(`fail-${s}`, 'OPEN', 'SIGNATURE_MISMATCH'),
      failure(`fail-done-${s}`, 'RESOLVED', 'INGEST_FAILED'),
    ]);
    const issue = (
      id: string,
      code: string,
      objectKey: string,
      status: string,
      message = 'Missing SKU',
    ) => ({
      id,
      storeId: `store-${s}`,
      code,
      objectType: 'PRODUCT',
      objectKey,
      productId: null,
      field: null,
      message,
      status,
      occurrences: 1,
      firstSeenAt: W,
      lastSeenAt: W,
      resolvedAt: status === 'OPEN' ? null : W,
      resolveNote: null,
    });
    await seed(tenant, 'StoreSyncIssue', [
      issue(`iss-${s}`, 'MISSING_SKU', 'p1', 'OPEN'),
      issue(`iss-twin-${s}`, 'MISSING_SKU', 'p2', 'OPEN'),
      issue(`iss-resolved-${s}`, 'OLD_KEY', 'p3', 'RESOLVED', 'Old issue'),
      issue(`iss-ignored-${s}`, 'IGN_KEY', 'p4', 'IGNORED', 'Ignored issue'),
      issue(`iss-resolve-${s}`, 'STALE', 'p5', 'OPEN', 'Stale issue'),
    ]);
  }

  const mkPrisma = (tenantId: string) => {
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${tenantId}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    return new PrismaClient({ adapter: new PrismaPg(pool) });
  };
  prismaA = mkPrisma(TENANT_A);
  prismaB = mkPrisma(TENANT_B);
}, 120_000);

afterAll(async () => {
  await prismaA?.$disconnect().catch(() => undefined);
  await prismaB?.$disconnect().catch(() => undefined);
  for (const pool of pools) await pool.end().catch(() => undefined);
  await db?.onModuleDestroy();
  await golden?.stop();
});

describe('packet19a golden posture', () => {
  it('RLS forced + policy on all tables; no-GUC raw read sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const policies = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [TABLES],
      );
      expect(policies.rows).toHaveLength(TABLES.length);
      const forced = await client.query(
        `SELECT relname FROM pg_class
         WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
        [TABLES],
      );
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "Store"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });
});

describe('packet19a stores.writes golden', () => {
  it('connect insert + identity conflict equivalence; P2002 parity', async () => {
    const input = (s: string) => ({
      id: `store-new-${s}`,
      kind: 'CUSTOM',
      name: 'নতুন দোকান',
      domainNormalised: `new-${s}.example`,
      identityFingerprint: `fp-new-${s}`,
      providerStoreId: `prov-${s}`,
    });
    const oldRow = await prismaA.store.create({
      data: {
        ...input('a'),
        status: 'PENDING',
        healthState: 'DISCONNECTED',
      },
    });
    const newRow = await repo.createStore(TENANT_B, input('b'));
    assertZeroDiff('createStore', norm(oldRow), norm(newRow));
    expect(newRow).not.toHaveProperty('credentialsEnc');

    const oldConflict = await prismaA.store.findFirst({
      where: {
        OR: [
          { identityFingerprint: 'fp-new-a' },
          { kind: 'CUSTOM', domainNormalised: 'new-a.example' },
        ],
      },
    });
    const newConflict = await repo.findStoreIdentityConflict(
      TENANT_B,
      'fp-new-b',
      'CUSTOM',
      'new-b.example',
    );
    assertZeroDiff('identityConflict', norm(oldConflict), norm(newConflict));
    // Cross-tenant identity is invisible to the pre-check (RLS),
    // but the global unique still arbitrates with P2002 (D-2).
    await expect(
      repo.findStoreIdentityConflict(TENANT_B, 'fp-new-a', 'CUSTOM', null),
    ).resolves.toBeNull();
    await expect(
      repo.createStore(TENANT_B, { ...input('b'), id: 'store-dupe-b' }),
    ).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      prismaA.store.create({
        data: {
          ...input('a'),
          id: 'store-dupe-a',
          status: 'PENDING',
          healthState: 'DISCONNECTED',
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('update + settings merge equivalence; cross-tenant P2025', async () => {
    const oldRow = await prismaA.store.update({
      where: { id: 'store-a' },
      data: { name: 'Renamed', autoSyncEnabled: false, logoUrl: null },
    });
    const newRow = await repo.updateStore(TENANT_B, 'store-b', {
      name: 'Renamed',
      autoSyncEnabled: false,
      logoUrl: null,
    });
    assertZeroDiff('updateStore', norm(oldRow), norm(newRow));

    const outcome = {
      status: 'ok',
      topics: ['orders'],
      created: [],
      recreated: [],
      deleted: 0,
      at: '2026-12-17T00:00:00.000Z',
    };
    const prevA = await prismaA.store.findUnique({ where: { id: 'store-a' } });
    await prismaA.store.update({
      where: { id: 'store-a' },
      data: { settings: { ...prevA.settings, webhookEnsure: outcome } },
    });
    await repo.mergeStoreSettingsKey(
      TENANT_B,
      'store-b',
      'webhookEnsure',
      outcome,
    );
    const readA = await prismaA.store.findUnique({ where: { id: 'store-a' } });
    const readB = await prismaB.store.findUnique({ where: { id: 'store-b' } });
    assertZeroDiff('mergeSettingsKey', norm(readA), norm(readB));

    await expect(
      repo.updateStore(TENANT_B, 'store-a', { name: 'Hijack' }),
    ).rejects.toMatchObject({ code: 'P2025' });
    await expect(
      repo.mergeStoreSettingsKey(TENANT_B, 'missing', 'k', {}),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('probe flips + reconnect + disconnect equivalence', async () => {
    await prismaA.store.update({
      where: { id: 'store2-a' },
      data: { providerStoreId: 'prov-9' },
    });
    await prismaA.store.update({
      where: { id: 'store2-a' },
      data: { status: 'CONNECTED' },
    });
    await repo.applyProbeStoreUpdates(TENANT_B, 'store2-b', {
      providerStoreId: 'prov-9',
      markConnected: true,
    });
    assertZeroDiff(
      'probeUpdates',
      norm(await prismaA.store.findUnique({ where: { id: 'store2-a' } })),
      norm(await prismaB.store.findUnique({ where: { id: 'store2-b' } })),
    );

    const oldRe = await prismaA.store.update({
      where: { id: 'store2-a' },
      data: { status: 'PENDING', lastError: null },
    });
    const newRe = await repo.reconnectStore(TENANT_B, 'store2-b');
    assertZeroDiff('reconnectStore', norm(oldRe), norm(newRe));

    const oldDis = await prismaA.store.update({
      where: { id: 'store2-a' },
      data: { status: 'DISCONNECTED', healthState: 'DISCONNECTED' },
    });
    const newDis = await repo.disconnectStore(TENANT_B, 'store2-b');
    assertZeroDiff('disconnectStore', norm(oldDis), norm(newDis));
  });

  it('recordHealthCheck equivalence; missing store P2003', async () => {
    const check = {
      state: 'ATTENTION_REQUIRED',
      reason: 'auth_error',
      reachable: true,
      authenticated: false,
      permissionsOk: false,
      mediaReachable: true,
      detail: { plugin: 'bridge', version: '1.2' },
    };
    await prismaA.storeHealthCheck.create({
      data: { storeId: 'store-a', ...check },
    });
    await prismaA.store.update({
      where: { id: 'store-a' },
      data: { healthState: check.state, lastHealthCheckAt: new Date() },
    });
    await repo.recordHealthCheck(TENANT_B, 'store-b', check);
    const rowsA = await prismaA.storeHealthCheck.findMany({
      where: { storeId: 'store-a' },
    });
    const rowsB = await prismaB.storeHealthCheck.findMany({
      where: { storeId: 'store-b' },
    });
    assertZeroDiff('healthCheck', norm(rowsA), norm(rowsB));
    assertZeroDiff(
      'healthStoreFlip',
      norm(await prismaA.store.findUnique({ where: { id: 'store-a' } })),
      norm(await prismaB.store.findUnique({ where: { id: 'store-b' } })),
    );
    await expect(
      repo.recordHealthCheck(TENANT_B, 'missing-store', check),
    ).rejects.toMatchObject({ code: 'P2003' });
  });

  it('ensureNative create/existing + releaseIdentity equivalence', async () => {
    const oldNative = await prismaA.store.create({
      data: {
        kind: 'NATIVE',
        name: 'Native Website',
        status: 'CONNECTED',
        healthState: 'HEALTHY',
      },
    });
    const newNative = await repo.ensureNativeStore(TENANT_B);
    assertZeroDiff('ensureNative', norm(oldNative), norm(newNative));
    const again = await repo.ensureNativeStore(TENANT_B);
    expect(again.id).toBe(newNative.id);

    // NATIVE is never released; unknown/other-tenant counts 0.
    await expect(
      repo.releaseStoreIdentity(TENANT_B, newNative.id as string),
    ).resolves.toBe(0);
    await expect(repo.releaseStoreIdentity(TENANT_B, 'store-a')).resolves.toBe(
      0,
    );

    const oldRel = await prismaA.store.updateMany({
      where: { id: 'store-new-a', kind: { not: 'NATIVE' } },
      data: {
        identityFingerprint: null,
        domainNormalised: null,
        status: 'DISCONNECTED',
      },
    });
    const newCount = await repo.releaseStoreIdentity(TENANT_B, 'store-new-b');
    expect(newCount).toBe(oldRel.count);
    assertZeroDiff(
      'releaseIdentity',
      norm(await prismaA.store.findUnique({ where: { id: 'store-new-a' } })),
      norm(await prismaB.store.findUnique({ where: { id: 'store-new-b' } })),
    );
    // Idempotent re-release still matches.
    await expect(
      repo.releaseStoreIdentity(TENANT_B, 'store-new-b'),
    ).resolves.toBe(1);
  });
});

describe('packet19a distribution writes golden', () => {
  it('ensureAssignment create/existing/guards equivalence', async () => {
    const oldCreated = await prismaA.productStoreAssignment.create({
      data: {
        storeId: 'store-a',
        productId: 'prod2-a',
        source: 'MANUAL',
        available: true,
      },
    });
    const created = await repo.ensureAssignment(TENANT_B, 'prod2-b', 'store-b');
    expect(created).toEqual({ created: true });
    const readB = await prismaB.productStoreAssignment.findUnique({
      where: {
        storeId_productId: { storeId: 'store-b', productId: 'prod2-b' },
      },
    });
    assertZeroDiff('ensureAssignment', norm(oldCreated), norm(readB));
    await expect(
      repo.ensureAssignment(TENANT_B, 'prod2-b', 'store-b'),
    ).resolves.toEqual({ created: false });
    await expect(
      repo.ensureAssignment(TENANT_B, 'prod-b', 'missing-store'),
    ).rejects.toThrow('Store not found');
    await expect(
      repo.ensureAssignment(TENANT_B, 'missing-prod', 'store-b'),
    ).rejects.toThrow('Product not found');
    const nativeB = await prismaB.store.findFirst({
      where: { kind: 'NATIVE' },
    });
    await expect(
      repo.ensureAssignment(TENANT_B, 'prod-b', nativeB.id),
    ).rejects.toThrow('never a distribution target');
  });

  it('assignment upsert update + clear equivalence', async () => {
    const oldRow = await prismaA.productStoreAssignment.upsert({
      where: { storeId_productId: { storeId: 'store-a', productId: 'prod-a' } },
      create: {
        storeId: 'store-a',
        productId: 'prod-a',
        source: 'MANUAL',
        available: false,
      },
      update: { source: 'MANUAL', available: false },
    });
    const newRow = await repo.upsertAssignment(
      TENANT_B,
      'prod-b',
      'store-b',
      false,
      { guard: true },
    );
    assertZeroDiff('upsertAssignment', norm(oldRow), norm(newRow));

    await prismaA.productStoreAssignment.deleteMany({
      where: { productId: 'prod2-a', storeId: 'store-a' },
    });
    await repo.clearAssignment(TENANT_B, 'prod2-b', 'store-b');
    await expect(
      prismaB.productStoreAssignment.findUnique({
        where: {
          storeId_productId: { storeId: 'store-b', productId: 'prod2-b' },
        },
      }),
    ).resolves.toBeNull();
  });

  it('rule upsert preserves inheritFromParent equivalence', async () => {
    const existingA = await prismaA.storeAvailabilityRule.findUnique({
      where: {
        storeId_categoryId: { storeId: 'store-a', categoryId: 'cat-a' },
      },
    });
    const oldRow = await prismaA.storeAvailabilityRule.upsert({
      where: {
        storeId_categoryId: { storeId: 'store-a', categoryId: 'cat-a' },
      },
      create: {
        storeId: 'store-a',
        categoryId: 'cat-a',
        available: false,
        inheritFromParent: existingA.inheritFromParent,
      },
      update: {
        available: false,
        inheritFromParent: existingA.inheritFromParent,
      },
    });
    const newRow = await repo.upsertAvailabilityRule(
      TENANT_B,
      'store-b',
      'cat-b',
      { available: false },
    );
    assertZeroDiff('upsertRule', norm(oldRow), norm(newRow));
    expect(newRow.inheritFromParent).toBe(true);
    await expect(
      repo.upsertAvailabilityRule(TENANT_B, 'store-b', 'missing-cat', {
        available: true,
      }),
    ).rejects.toThrow('Category not found');
  });
});

describe('packet19a webhook-failure writes golden', () => {
  it('ignore equivalence + status/store guards', async () => {
    const oldRow = await prismaA.storeWebhookFailure.update({
      where: { id: 'fail-a' },
      data: { status: 'IGNORED', resolvedAt: new Date() },
    });
    const newRow = await repo.ignoreWebhookFailure(
      TENANT_B,
      'fail-b',
      'store-b',
    );
    assertZeroDiff('ignoreFailure', norm(oldRow), norm(newRow));
    await expect(
      repo.ignoreWebhookFailure(TENANT_B, 'fail-done-b', 'store-b'),
    ).rejects.toThrow('Webhook failure is RESOLVED');
    await expect(
      repo.ignoreWebhookFailure(TENANT_B, 'fail-b', 'store-a'),
    ).rejects.toThrow('Webhook failure not found');
  });

  it('day-bucket create then bump equivalence', async () => {
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const input = (s: string) => ({
      storeId: `store-${s}`,
      topic: 'orders',
      reason: 'MISSING_DELIVERY_ID',
      payload: { externalOrderId: `ext-${s}` },
    });
    const oldCreated = await prismaA.storeWebhookFailure.create({
      data: { ...input('a') },
    });
    const newCreated = await repo.recordFailureDayBucket(
      TENANT_B,
      input('b'),
      dayStart,
    );
    assertZeroDiff('dayBucketCreate', norm(oldCreated), norm(newCreated));

    const oldBumped = await prismaA.storeWebhookFailure.update({
      where: { id: oldCreated.id },
      data: {
        occurrences: { increment: 1 },
        topic: 'orders/create',
        payload: { externalOrderId: 'ext-a', total: 500 },
      },
    });
    const newBumped = await repo.recordFailureDayBucket(
      TENANT_B,
      {
        ...input('b'),
        topic: 'orders/create',
        payload: { externalOrderId: 'ext-b', total: 500 },
      },
      dayStart,
    );
    assertZeroDiff('dayBucketBump', norm(oldBumped), norm(newBumped));
    expect(newBumped.occurrences).toBe(2);
  });
});

describe('packet19a sync-issue writes golden', () => {
  it('resolveIssue + upsertIssue create/bump/reopen/ignored', async () => {
    await prismaA.storeSyncIssue.updateMany({
      where: {
        storeId: 'store-a',
        code: 'STALE',
        objectKey: 'p5',
        status: 'OPEN',
      },
      data: {
        status: 'RESOLVED',
        resolvedAt: new Date(),
        resolveNote: 'fixed',
      },
    });
    await repo.resolveSyncIssue(TENANT_B, 'store-b', 'STALE', 'p5', 'fixed');
    assertZeroDiff(
      'resolveIssue',
      norm(
        await prismaA.storeSyncIssue.findUnique({
          where: { id: 'iss-resolve-a' },
        }),
      ),
      norm(
        await prismaB.storeSyncIssue.findUnique({
          where: { id: 'iss-resolve-b' },
        }),
      ),
    );

    const issue = (s: string) => ({
      storeId: `store-${s}`,
      code: 'NEW_CODE',
      objectType: 'PRODUCT',
      objectKey: 'p9',
      message: 'New issue',
    });
    const oldCreated = await prismaA.storeSyncIssue.create({
      data: { ...issue('a'), status: 'OPEN' },
    });
    const newCreated = await repo.upsertSyncIssue(TENANT_B, issue('b'));
    assertZeroDiff('upsertIssueCreate', norm(oldCreated), norm(newCreated));

    const bumped = await repo.upsertSyncIssue(TENANT_B, {
      ...issue('b'),
      message: 'New issue again',
    });
    expect(bumped.occurrences).toBe(2);
    expect(bumped.message).toBe('New issue again');

    const reopened = await repo.upsertSyncIssue(TENANT_B, {
      storeId: 'store-b',
      code: 'OLD_KEY',
      objectType: 'PRODUCT',
      objectKey: 'p3',
      message: 'Old issue returns',
    });
    expect(reopened.status).toBe('OPEN');
    expect(reopened.resolvedAt).toBeNull();
    const ignored = await repo.upsertSyncIssue(TENANT_B, {
      storeId: 'store-b',
      code: 'IGN_KEY',
      objectType: 'PRODUCT',
      objectKey: 'p4',
      message: 'Ignored issue returns',
    });
    expect(ignored.status).toBe('IGNORED');
    expect(ignored.occurrences).toBe(2);
  });

  it('recordHealed create then bump equivalence', async () => {
    const message =
      'Webhook health check healed this store (recreated: orders; hooks deleted: 1).';
    await prismaA.storeSyncIssue.create({
      data: {
        storeId: 'store-a',
        code: 'WEBHOOK_HEALED',
        objectType: 'ORDER',
        objectKey: 'webhook-heal',
        message,
        status: 'RESOLVED',
        resolvedAt: new Date(),
        resolveNote: 'Auto-healed by the hourly webhook health check.',
      },
    });
    await repo.recordHealedIssue(
      TENANT_B,
      'store-b',
      'WEBHOOK_HEALED',
      message,
    );
    const readA = await prismaA.storeSyncIssue.findUnique({
      where: {
        storeId_code_objectKey: {
          storeId: 'store-a',
          code: 'WEBHOOK_HEALED',
          objectKey: 'webhook-heal',
        },
      },
    });
    const readB = await prismaB.storeSyncIssue.findUnique({
      where: {
        storeId_code_objectKey: {
          storeId: 'store-b',
          code: 'WEBHOOK_HEALED',
          objectKey: 'webhook-heal',
        },
      },
    });
    assertZeroDiff('recordHealed', norm(readA), norm(readB));
    await repo.recordHealedIssue(
      TENANT_B,
      'store-b',
      'WEBHOOK_HEALED',
      message,
    );
    const bumped = await prismaB.storeSyncIssue.findUnique({
      where: { id: readB.id },
    });
    expect(bumped.occurrences).toBe(2);
  });

  it('closeIssueGroup closes deduped twins; P2025 + isolation', async () => {
    const { target, closedCount } = await repo.closeSyncIssueGroup(
      TENANT_B,
      'iss-b',
      'RESOLVED',
      'done',
    );
    expect(closedCount).toBe(2);
    expect(target.id).toBe('iss-b');
    const rowsB = await prismaB.storeSyncIssue.findMany({
      where: { id: { in: ['iss-b', 'iss-twin-b'] } },
      orderBy: { id: 'asc' },
    });
    expect(rowsB.map((r: { status: string }) => r.status)).toEqual([
      'RESOLVED',
      'RESOLVED',
    ]);
    expect(rowsB[0].resolveNote).toBe('done');
    // Tenant A twins untouched.
    const rowsA = await prismaA.storeSyncIssue.findMany({
      where: { id: { in: ['iss-a', 'iss-twin-a'] } },
    });
    expect(rowsA.every((r: { status: string }) => r.status === 'OPEN')).toBe(
      true,
    );

    await expect(
      repo.closeSyncIssueGroup(TENANT_B, 'missing', 'IGNORED', 'x'),
    ).rejects.toMatchObject({ code: 'P2025' });
    await expect(
      repo.closeSyncIssueGroup(TENANT_B, 'iss-a', 'IGNORED', 'x'),
    ).rejects.toMatchObject({ code: 'P2025' });
    expect(codeOf(new Error('x'))).toBeUndefined();
  });

  it('withTenant throw rolls back the insert', async () => {
    await expect(
      db.withTenant(TENANT_B, async (tx) => {
        await tx.query(
          `INSERT INTO "Store" AS s (tenant_id, id, kind, name, ` +
            `"createdAt", "updatedAt") VALUES ($1, $2, 'CUSTOM', ` +
            `'Rollback', (now() AT TIME ZONE 'UTC'), ` +
            `(now() AT TIME ZONE 'UTC')) RETURNING s.id`,
          [TENANT_B, 'store-rollback-b'],
        );
        throw new Error('rollback probe');
      }),
    ).rejects.toThrow('rollback probe');
    await expect(
      prismaB.store.findUnique({ where: { id: 'store-rollback-b' } }),
    ).resolves.toBeNull();
  });
});
