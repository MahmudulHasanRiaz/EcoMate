import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { SyncRunService } from '../sync/sync-run.service';
import { SyncRetryService } from '../sync/sync-retry.service';
import { WebhookFailuresService } from '../webhooks/webhook-failures.service';

/**
 * Golden twin-path, packet27-D 'stores.sync-exactly-once'
 * (DEC-22, flag OFF in prod): tenant A = real Prisma services
 * (flag OFF), tenant B = same services with the closure
 * enabled (whole-method SQL txs). Identical inputs, zero-diff
 * final state except PINNED divergences asserted explicitly:
 * atomic delivery-key upsert (8 parallel -> 1 row,
 * occurrences exact), cross-tenant deliveryKey collision
 * P2002 (global unique, tenant-guarded DO UPDATE), one-tx
 * resolveReplay/ignoreAttempt, DB-clock timestamps.
 *
 * Run: PACKET27D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet27d-stores-sync-exactly-once.golden --runInBand
 */
const describeGolden =
  process.env.PACKET27D_GOLDEN === '1' ? describe : describe.skip;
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
CREATE TYPE "SyncRunScope" AS ENUM ('PRODUCT','STOCK','ORDER_INGEST','ORDER_PUSH','RECONCILE','MAINTENANCE','PUBLISH','PRODUCT_IMPORT');
CREATE TYPE "SyncRunStatus" AS ENUM ('RUNNING','SUCCESS','PARTIAL','FAILED','CANCELLED');
CREATE TYPE "SyncTriggerType" AS ENUM ('MANUAL','SCHEDULED','WEBHOOK','RETRY','SYSTEM');
CREATE TYPE "SyncItemStatus" AS ENUM ('PENDING','SUCCESS','SKIPPED','FAILED','DEAD');
CREATE TYPE "SyncObjectType" AS ENUM ('PRODUCT','VARIANT','CATEGORY','MEDIA','ORDER','PUBLICATION','DELETION');
CREATE TYPE "WebhookFailureStatus" AS ENUM ('OPEN','RESOLVED','IGNORED');
CREATE TABLE "SyncRun" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "scope" "SyncRunScope" NOT NULL, "status" "SyncRunStatus" NOT NULL DEFAULT 'RUNNING',
  "triggerType" "SyncTriggerType" NOT NULL DEFAULT 'MANUAL', "storeId" TEXT,
  "initiatedById" TEXT, "windowDays" INT, "wideningReason" TEXT,
  "createdCount" INT NOT NULL DEFAULT 0, "updatedCount" INT NOT NULL DEFAULT 0,
  "skippedCount" INT NOT NULL DEFAULT 0, "failedCount" INT NOT NULL DEFAULT 0,
  "totalCount" INT NOT NULL DEFAULT 0, "correlationId" TEXT, "errorCategory" TEXT,
  "parentRunId" TEXT, "metadata" JSONB,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "SyncRunItem" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "runId" TEXT NOT NULL REFERENCES "SyncRun"("id") ON DELETE CASCADE,
  "storeId" TEXT, "productId" TEXT, "objectType" "SyncObjectType" NOT NULL,
  "externalObjectId" TEXT, "status" "SyncItemStatus" NOT NULL DEFAULT 'PENDING',
  "reason" TEXT, "field" TEXT, "auditLevel" TEXT, "durationMs" INT,
  "errorCategory" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "SyncAttempt" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "runId" TEXT REFERENCES "SyncRun"("id") ON DELETE SET NULL,
  "storeId" TEXT, "objectType" "SyncObjectType" NOT NULL, "objectKey" TEXT NOT NULL,
  "productId" TEXT, "field" TEXT, "attemptNo" INT NOT NULL DEFAULT 1,
  "status" "SyncItemStatus" NOT NULL DEFAULT 'PENDING', "errorCategory" TEXT,
  "errorMessage" TEXT, "nextRetryAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "StoreWebhookFailure" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT, "deliveryKey" TEXT UNIQUE, "topic" TEXT, "reason" TEXT NOT NULL,
  "status" "WebhookFailureStatus" NOT NULL DEFAULT 'OPEN', "payload" JSONB,
  "occurrences" INT NOT NULL DEFAULT 1,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "resolvedAt" TIMESTAMP(3));
CREATE TABLE "StoreOrderMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "externalOrderId" TEXT NOT NULL, "orderId" TEXT NOT NULL UNIQUE,
  "lastExternalStatus" TEXT, "externalUpdatedAt" TIMESTAMP(3), "lastPushedStatus" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "storeId", "externalOrderId")); -- golden: prod store ids are tenant-unique uuids
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['SyncRun','SyncRunItem','SyncAttempt','StoreWebhookFailure','StoreOrderMapping'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  'stores.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'stores.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'stores.sync-exactly-once': {
    owner: 'drizzle-migration', description: 't', expiry: 't',
  },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'stores.sync-exactly-once' }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
let runsA: SyncRunService, runsB: SyncRunService;
let failA: WebhookFailuresService, failB: WebhookFailuresService;
let retryB: SyncRetryService;
const inA = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_A, slug: 'a' }, fn);
const inB = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_B, slug: 'b' }, fn);

async function rows(tenantId: string, table: string, order: string) {
  return db.withTenant(tenantId, (tx) =>
    tx.query(
      `SELECT * FROM "${table}" WHERE tenant_id = $1 ORDER BY ${order}`,
      [tenantId],
    ),
  );
}
/** Strip identity/clock columns; presence of stamps kept. */
function norm(input: Record<string, unknown>[]) {
  return input.map((r) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      if (k === 'tenant_id' || k === 'id') continue;
      if (k === 'runId' || k === 'parentRunId') out[k] = v ? 'RUN' : null;
      else if (v instanceof Date) out[k] = 'DATE';
      else out[k] = v;
    }
    return out;
  });
}

describeGolden('packet27-D stores sync exactly-once golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet27d] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet27d',
    };
    db = new DatabaseService({ config });
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
    const queues = { enqueue: async () => undefined, enqueueOrThrow: async () => ({}) };
    runsA = new SyncRunService(prismaA, undefined, undefined, db as never, flags(false));
    runsB = new SyncRunService(prismaA, undefined, undefined, db as never, flags(true));
    failA = new WebhookFailuresService(prismaA, runsA, queues as never, db as never, flags(false));
    failB = new WebhookFailuresService(prismaA, runsB, queues as never, db as never, flags(true));
    retryB = new SyncRetryService(
      prismaA, runsB, queues as never, {} as never, db as never, flags(true),
    );
    for (const t of [TENANT_A, TENANT_B]) {
      await db.withTenant(t, (tx) =>
        tx.query(
          `INSERT INTO "StoreOrderMapping" (tenant_id, id, "storeId", "externalOrderId", "orderId") VALUES ($1, $2, 'store-1', 'ext-1', $3)`,
          [t, `map-${t.slice(0, 4)}`, `ord-${t.slice(0, 4)}`],
        ),
      );
    }
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('zero-diff run lifecycle: begin/items/attempt/finish/cancel/counts/children', async () => {
    const flow = async (runs: SyncRunService) => {
      const batch: any = await runs.begin({
        scope: 'PRODUCT_IMPORT', storeId: 'store-1',
        correlationId: 'corr-batch', metadata: { import: { imageJobsTotal: 5 } },
      });
      const run: any = await runs.begin({
        scope: 'PRODUCT', storeId: 'store-1', correlationId: 'corr-1',
        parentRunId: batch.id,
      });
      await runs.recordItems(run.id, [
        { storeId: 'store-1', productId: 'p1', objectType: 'PRODUCT', status: 'SUCCESS', reason: 'CREATED' },
        { storeId: 'store-1', objectType: 'MEDIA', status: 'FAILED', reason: 'X' },
        { storeId: 'store-1', objectType: 'PRODUCT', status: 'SKIPPED' },
      ]);
      await runs.recordAttempt({
        runId: run.id, storeId: 'store-1', objectType: 'PRODUCT',
        objectKey: 'store-1:p1', productId: 'p1', status: 'FAILED',
        errorMessage: 'boom',
      });
      const fin: any = await runs.finish(run.id, { created: 1, updated: 0, skipped: 1, failed: 1 });
      const cancelMe: any = await runs.begin({
        scope: 'STOCK', storeId: 'store-1', correlationId: 'corr-cancel',
      });
      await runs.cancel(cancelMe.id);
      return {
        finStatus: fin.status,
        total: fin.totalCount,
        attempts: await runs.countAttempts('store-1', 'store-1:p1'),
        reasons: (await runs.countItemsByReason([run.id, batch.id])).sort((x, y) => x.reason.localeCompare(y.reason)), // Prisma group order unspecified; SQL sorts (pinned)
        children: (await runs.childRuns(batch.id)).length,
      };
    };
    const a = await inA(() => flow(runsA));
    const b = await inB(() => flow(runsB));
    expect(b).toEqual(a);
    expect(b).toMatchObject({ finStatus: 'PARTIAL', total: 3, attempts: 1, children: 1 });
    for (const [table, order] of [
      ['SyncRun', '"correlationId"'],
      ['SyncRunItem', '"objectType", status'],
      ['SyncAttempt', '"objectKey"'],
    ] as const) {
      assertZeroDiff(
        table,
        norm(await rows(TENANT_A, table, order)),
        norm(await rows(TENANT_B, table, order)),
      );
    }
  });

  it('zero-diff delivery-key record/reopen/resolve + verified replay resolve', async () => {
    const flow = async (fail: WebhookFailuresService, key: string) => {
      const first: any = await fail.recordFailure({
        storeId: 'store-1', deliveryKey: key, topic: 'orders/create',
        reason: 'INGEST_FAILED', payload: { externalOrderId: 'ext-1' },
      });
      const bumped: any = await fail.recordFailure({
        storeId: 'store-1', deliveryKey: key, reason: 'INGEST_FAILED',
      });
      const resolved = await fail.resolveByDeliveryKey(key);
      const reopened: any = await fail.recordFailure({
        storeId: 'store-1', deliveryKey: key, topic: 'orders/updated',
        reason: 'ENQUEUE_FAILED', payload: { externalOrderId: 'ext-1' },
      });
      const replayResolved = await fail.resolveReplay(reopened.id, 'store-1', 'ext-1');
      const again = await fail.resolveReplay(reopened.id, 'store-1', 'ext-1');
      const noMapping = await fail.resolveReplay(reopened.id, 'store-1', 'ext-missing');
      return {
        firstOcc: first.occurrences, bumpedOcc: bumped.occurrences,
        bumpedTopic: bumped.topic, resolved,
        reopenedOcc: reopened.occurrences, reopenedStatus: reopened.status,
        reopenedTopic: reopened.topic, replayResolved, again, noMapping,
      };
    };
    const a = await inA(() => flow(failA, 'dk-a'));
    const b = await inB(() => flow(failB, 'dk-b'));
    expect(b).toEqual(a);
    expect(b).toMatchObject({
      firstOcc: 1, bumpedOcc: 2, bumpedTopic: 'orders/create', resolved: 1,
      reopenedOcc: 3, reopenedStatus: 'OPEN', replayResolved: true,
      again: false, noMapping: false,
    });
  });

  it('concurrency exactly-once: 8 parallel same deliveryKey -> 1 row, occ 8; parallel resolve sum=1', async () => {
    const results: any[] = await inB(() =>
      Promise.all(
        Array.from({ length: 8 }, () =>
          failB.recordFailure({
            storeId: 'store-1', deliveryKey: 'dk-race', reason: 'INGEST_FAILED',
          }),
        ),
      ),
    );
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect(Math.max(...results.map((r) => r.occurrences))).toBe(8);
    const race = (await rows(TENANT_B, 'StoreWebhookFailure', '"deliveryKey"'))
      .filter((r) => r.deliveryKey === 'dk-race');
    expect(race).toHaveLength(1);
    expect(race[0].occurrences).toBe(8);
    const resolves = await inB(() =>
      Promise.all(Array.from({ length: 4 }, () => failB.resolveByDeliveryKey('dk-race'))),
    );
    expect(resolves.reduce((s, n) => s + n, 0)).toBe(1);
  });

  it('concurrency: parallel ignoreAttempt all resolve, row SKIPPED once', async () => {
    const attemptId = await inB(async () => {
      const run: any = await runsB.begin({ scope: 'PRODUCT', storeId: 'store-1', correlationId: 'corr-ign' });
      await runsB.recordAttempt({
        runId: run.id, storeId: 'store-1', objectType: 'PRODUCT',
        objectKey: 'store-1:ign', status: 'FAILED', errorMessage: 'boom',
      });
      const list = await retryB.retryAllEligible('store-1');
      expect(list.retried).toBeGreaterThan(0);
      const all = await rows(TENANT_B, 'SyncAttempt', '"objectKey"');
      return all.find((r) => r.objectKey === 'store-1:ign')?.id as string;
    });
    const ignored: any[] = await inB(() =>
      Promise.all(Array.from({ length: 4 }, () => retryB.ignoreAttempt(attemptId, 'manual'))),
    );
    expect(ignored.every((r) => r.status === 'SKIPPED')).toBe(true);
    const final = (await rows(TENANT_B, 'SyncAttempt', '"objectKey"'))
      .filter((r) => r.id === attemptId);
    expect(final).toHaveLength(1);
    expect(final[0].status).toBe('SKIPPED');
  });

  it('isolation: cross-tenant deliveryKey P2002 + A unchanged; no-GUC sees 0', async () => {
    const before = (await rows(TENANT_A, 'StoreWebhookFailure', '"deliveryKey"'))
      .find((r) => r.deliveryKey === 'dk-a');
    await inB(async () => {
      await expect(
        failB.recordFailure({ storeId: 'store-1', deliveryKey: 'dk-a', reason: 'INGEST_FAILED' }),
      ).rejects.toMatchObject({ code: 'P2002' });
      expect(await runsB.countAttempts('store-1', 'no-such-key')).toBe(0);
      expect(await failB.resolveByDeliveryKey('dk-a')).toBe(0);
    });
    const after = (await rows(TENANT_A, 'StoreWebhookFailure', '"deliveryKey"'))
      .find((r) => r.deliveryKey === 'dk-a');
    expect(after?.occurrences).toBe(before?.occurrences);
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const r = await client.query(`SELECT count(*)::int AS n FROM "SyncRun"`);
      expect(r.rows[0].n).toBe(0);
    } finally {
      await client.end().catch(() => undefined);
    }
  });

  it('rollback/error parity: finish missing P2025; bad-run items P2003 atomic', async () => {
    await inB(async () => {
      await expect(
        runsB.finish('no-such-run', { created: 0, updated: 0, failed: 1 }),
      ).rejects.toMatchObject({ code: 'P2025' });
      await expect(
        runsB.recordItems('no-such-run', [
          { objectType: 'PRODUCT', status: 'SUCCESS' },
          { objectType: 'MEDIA', status: 'SUCCESS' },
        ]),
      ).rejects.toMatchObject({ code: 'P2003' });
    });
    const orphans = (await rows(TENANT_B, 'SyncRunItem', 'id'))
      .filter((r) => r.runId === 'no-such-run');
    expect(orphans).toHaveLength(0);
  });
});
