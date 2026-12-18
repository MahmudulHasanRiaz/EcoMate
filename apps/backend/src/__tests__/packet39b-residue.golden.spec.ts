import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../database';
import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../test/golden/embedded-pg';
import { TrackingDispatcherService } from '../tracking/tracking-dispatcher.service';
import { TrackingEligibilityGate } from '../tracking/tracking-eligibility-gate';
import { buildAdapterRegistry } from '../tracking/adapters';

jest.mock('../tracking/adapters', () => ({
  ...jest.requireActual('../tracking/adapters'),
  buildAdapterRegistry: jest.fn(),
}));
const mockRegistry = buildAdapterRegistry as jest.MockedFunction<
  typeof buildAdapterRegistry
>;

/**
 * Golden twin-path, packet39-B (flags OFF in prod): tenant A =
 * Prisma, tenant B = Drizzle ('tracking.dispatcher',
 * 'tracking.eligibility-gate'), tenant C = isolation. Pinned:
 * SENT fan-out (2 providers), SKIPPED unsupported, retryable
 * failure -> outbox PENDING+backoff, archive fallback read,
 * release-stuck CLAIMED, eligibility order read, cross-tenant
 * invisibility. Adapter sends are stubbed identically both paths.
 *
 * Run: PACKET39B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet39b-residue.golden --runInBand
 */
const describeGolden =
  process.env.PACKET39B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const KEYS = ['tracking.dispatcher', 'tracking.eligibility-gate'];

const SCHEMA_HEAD = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const SCHEMA_SQL = `
CREATE TYPE "OrderSource" AS ENUM ('POS','ECOMMERCE','MANUAL');
CREATE TYPE "SalesChannel" AS ENUM ('CALL','FACEBOOK','INSTAGRAM','TIKTOK','MESSENGER','WHATSAPP','THREADS','WALK_IN','WEBSITE','OFFLINE','POS','OTHER');
CREATE TYPE "SalesChannelType" AS ENUM ('ONLINE','OFFLINE');
CREATE TYPE "MarketingChannel" AS ENUM ('FACEBOOK','MESSENGER','INSTAGRAM','INSTAGRAM_INBOX','TIKTOK','TIKTOK_INBOX','WHATSAPP','THREADS','OTHER');
CREATE TABLE "TrackingSnapshot" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY, "eventId" TEXT NOT NULL UNIQUE, "eventType" TEXT NOT NULL, "orderId" TEXT, "ctxId" TEXT, "eventTime" BIGINT NOT NULL, "actionSource" TEXT, "schemaVersion" INT NOT NULL DEFAULT 1, payload JSONB NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "TrackingOutbox" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY, "snapshotId" TEXT NOT NULL UNIQUE, "configSnapshot" JSONB NOT NULL DEFAULT '{}'::jsonb, status TEXT NOT NULL DEFAULT 'PENDING', "attemptCount" INT NOT NULL DEFAULT 0, "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, priority INT NOT NULL DEFAULT 0, "lockedAt" TIMESTAMP(3), "lockedBy" TEXT, "lastError" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "publishedAt" TIMESTAMP(3), "dispatchedAt" TIMESTAMP(3));
CREATE TABLE "TrackingDispatch" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY, "snapshotId" TEXT NOT NULL, "eventId" TEXT NOT NULL, "orderId" TEXT, "ctxId" TEXT, "queueJobId" TEXT, provider TEXT NOT NULL, "destinationId" TEXT NOT NULL DEFAULT 'default', "pixelId" TEXT, status TEXT NOT NULL DEFAULT 'PENDING', "providerEventId" TEXT, "httpStatus" INT, "responseBody" TEXT, "errorMsg" TEXT, "attemptCount" INT NOT NULL DEFAULT 0, "payloadSnapshot" JSONB, "adapterVersion" INT, "providerApiVersion" TEXT, "payloadVersion" INT, "normalizerVersion" INT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE ("snapshotId", provider, "destinationId"));
CREATE TABLE "TrackingDispatchEvent" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY, "snapshotId" TEXT NOT NULL, "eventId" TEXT NOT NULL, "orderId" TEXT, "ctxId" TEXT, provider TEXT, "queueJobId" TEXT, "fromStatus" TEXT, "toStatus" TEXT NOT NULL, attempt INT, message TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "TrackingReplayArchive" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY, "snapshotId" TEXT NOT NULL UNIQUE, "eventId" TEXT NOT NULL, "eventType" TEXT NOT NULL, "eventTime" BIGINT NOT NULL, "archivedPayload" JSONB NOT NULL DEFAULT '{}'::jsonb, "configSnapshot" JSONB NOT NULL DEFAULT '{}'::jsonb, versions JSONB NOT NULL DEFAULT '{}'::jsonb, "archivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Order" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY, source "OrderSource" DEFAULT 'ECOMMERCE', "salesChannel" "SalesChannel", "sourcePlatform" TEXT, "sourceType" TEXT, "posSessionId" TEXT, "idempotencyKey" TEXT, "salesChannelType" "SalesChannelType", "marketingChannel" "MarketingChannel", "storeId" TEXT, "showroomId" TEXT);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['TrackingSnapshot','TrackingOutbox','TrackingDispatch','TrackingDispatchEvent','TrackingReplayArchive','Order'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [k, { owner: 'drizzle-migration', description: 't', expiry: 't' }]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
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
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

const sendMode = { fail: false };
function stubAdapters() {
  const mk = (provider: string, supports: boolean) => ({
    provider,
    version: 1,
    providerApiVersion: 'v1',
    supports: () => supports,
    build: (s: { eventType: string }) => ({
      eventName: s.eventType,
      eventId: 'ev',
      eventType: s.eventType,
    }),
    send: async () =>
      sendMode.fail
        ? { ok: false, retryable: true, rawResponse: 'boom', httpStatus: 500 }
        : { ok: true, retryable: false, providerEventId: 'pe-1', httpStatus: 200, rawResponse: '{"ok":true}' },
  });
  mockRegistry.mockReturnValue([
    mk('meta', true),
    mk('tiktok', true),
    mk('ga4', false),
  ] as never);
}

function dispatcher(on: boolean) {
  return new TrackingDispatcherService(
    prismaA,
    { getByCtxId: async () => null } as never,
    {
      get: async () => null,
      getTestEventCode: async () => null,
      isEnabledOrDefault: async () => false,
      getMetaDestinations: async () => [],
    } as never,
    { get: () => undefined } as never,
    { mirror: async () => undefined } as never,
    { archive: async () => undefined } as never,
    {
      resolveForOrder: async (_c: unknown, ext: unknown) => ext,
      resolveFbLoginIdForCustomer: async () => undefined,
    } as never,
    db,
    flags(on),
  );
}

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    const snap = async (id: string, providers: string[]) => {
      await q(
        `INSERT INTO "TrackingSnapshot" (tenant_id,id,"eventId","eventType","orderId","eventTime","actionSource",payload) VALUES ($1,$2,$3,'Purchase',$4,1722585600,'website','{"value":100}'::jsonb)`,
        [tenantId, `${id}-${sfx}`, `ev-${id}-${sfx}`, `ord-${sfx}`],
      );
      await q(
        `INSERT INTO "TrackingOutbox" (tenant_id,id,"snapshotId","configSnapshot",status) VALUES ($1,$2,$3,$4::jsonb,'CLAIMED')`,
        [
          tenantId,
          `out-${id}-${sfx}`,
          `${id}-${sfx}`,
          JSON.stringify({ enabledProviders: providers, successPolicy: 'ALL_SENT' }),
        ],
      );
    };
    await snap('snap1', ['meta', 'tiktok', 'ga4']);
    await snap('snap2', ['meta']);
    // archive-only snapshot (purged live row) + its outbox
    await q(
      `INSERT INTO "TrackingReplayArchive" (tenant_id,id,"snapshotId","eventId","eventType","eventTime","archivedPayload") VALUES ($1,$2,$3,$4,'Purchase',1722585600,'{"value":50}'::jsonb)`,
      [tenantId, `arc-${sfx}`, `snap3-${sfx}`, `ev-snap3-${sfx}`],
    );
    await q(
      `INSERT INTO "TrackingOutbox" (tenant_id,id,"snapshotId","configSnapshot",status) VALUES ($1,$2,$3,'{"enabledProviders":["meta"],"successPolicy":"ALL_SENT"}'::jsonb,'CLAIMED')`,
      [tenantId, `out-snap3-${sfx}`, `snap3-${sfx}`],
    );
    // stuck CLAIMED outbox for release path (no snapshot needed:
    // process() throws on missing snapshot, then releases)
    await q(
      `INSERT INTO "TrackingOutbox" (tenant_id,id,"snapshotId",status,"attemptCount","lockedBy") VALUES ($1,$2,$3,'CLAIMED',1,'dead')`,
      [tenantId, `out-stuck-${sfx}`, `snap-stuck-${sfx}`],
    );
    await q(
      `INSERT INTO "Order" (tenant_id,id,source,"salesChannel","sourcePlatform","salesChannelType","marketingChannel","storeId") VALUES ($1,$2,'ECOMMERCE','WEBSITE','web','ONLINE','FACEBOOK','store1')`,
      [tenantId, `ord-${sfx}`],
    );
  });
}

const strip = (v: unknown, sfx: string): unknown =>
  JSON.parse(
    JSON.stringify(v).split(`-${sfx}`).join('-x'),
  );

async function state(tenantId: string) {
  return db.withTenant(tenantId, async (tx) => ({
    dispatch: await tx.query(
      `SELECT "snapshotId",provider,"destinationId",status,"attemptCount","providerEventId","httpStatus","errorMsg","adapterVersion","providerApiVersion","payloadVersion","normalizerVersion",("payloadSnapshot" IS NOT NULL) AS has_payload FROM "TrackingDispatch" WHERE tenant_id=$1 ORDER BY "snapshotId",provider`,
      [tenantId],
    ),
    outbox: await tx.query(
      `SELECT id,status,"attemptCount","lastError",("dispatchedAt" IS NOT NULL) AS dispatched,("lockedBy" IS NULL) AS unlocked FROM "TrackingOutbox" WHERE tenant_id=$1 ORDER BY id`,
      [tenantId],
    ),
    events: await tx.query(
      `SELECT "snapshotId",provider,"fromStatus","toStatus",attempt,message FROM "TrackingDispatchEvent" WHERE tenant_id=$1 ORDER BY "snapshotId",provider NULLS LAST,"toStatus",attempt NULLS LAST,message NULLS LAST`,
      [tenantId],
    ),
  }));
}

describeGolden('packet39-B residue golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet39b] mode=${golden.mode} server=${golden.serverVersion}`);
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_HEAD + SCHEMA_SQL);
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
      applicationName: 'ecomate-golden-packet39b',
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
    stubAdapters();
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
    await seed(TENANT_C, 'c');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  const job = (tenantId: string, sfx: string, snap: string) => ({
    tenantId,
    snapshotId: `${snap}-${sfx}`,
    outboxId: `out-${snap}-${sfx}`,
    attemptCount: 0,
  });

  it('SENT fan-out + SKIPPED unsupported parity, isolation', async () => {
    sendMode.fail = false;
    await inTenant(TENANT_A, () =>
      dispatcher(false).process(job(TENANT_A, 'a', 'snap1'), 'q1'),
    );
    await inTenant(TENANT_B, () =>
      dispatcher(true).process(job(TENANT_B, 'b', 'snap1'), 'q1'),
    );
    const sa = await state(TENANT_A);
    const sb = await state(TENANT_B);
    expect(strip(sb, 'b')).toEqual(strip(sa, 'a'));
    expect(sb.dispatch.map((r: any) => `${r.provider}:${r.status}`).sort()).toEqual([
      'ga4:SKIPPED',
      'meta:SENT',
      'tiktok:SENT',
    ]);
    expect(sb.outbox.find((r: any) => r.id === 'out-snap1-b')).toMatchObject({
      status: 'SENT',
      dispatched: true,
    });
    // isolation: tenant C dispatching B's ids sees nothing
    await expect(
      inTenant(TENANT_C, () =>
        dispatcher(true).process(job(TENANT_C, 'b', 'snap1'), 'q1'),
      ),
    ).rejects.toThrow(/not found/);
    const sc = await state(TENANT_C);
    expect(sc.dispatch).toHaveLength(0);
  });

  it('retryable failure -> PENDING backoff parity + archive fallback', async () => {
    sendMode.fail = true;
    await inTenant(TENANT_A, () =>
      dispatcher(false).process(job(TENANT_A, 'a', 'snap2'), 'q2'),
    );
    await inTenant(TENANT_B, () =>
      dispatcher(true).process(job(TENANT_B, 'b', 'snap2'), 'q2'),
    );
    sendMode.fail = false;
    await inTenant(TENANT_A, () =>
      dispatcher(false).process(job(TENANT_A, 'a', 'snap3'), 'q3'),
    );
    await inTenant(TENANT_B, () =>
      dispatcher(true).process(job(TENANT_B, 'b', 'snap3'), 'q3'),
    );
    const sa = await state(TENANT_A);
    const sb = await state(TENANT_B);
    expect(strip(sb, 'b')).toEqual(strip(sa, 'a'));
    expect(sb.outbox.find((r: any) => r.id === 'out-snap2-b')).toMatchObject({
      status: 'PENDING',
      attemptCount: 1,
      unlocked: true,
    });
    expect(sb.outbox.find((r: any) => r.id === 'out-snap3-b')).toMatchObject({
      status: 'SENT',
    });
  });

  it('release-stuck CLAIMED parity', async () => {
    for (const [tenantId, sfx, on] of [
      [TENANT_A, 'a', false],
      [TENANT_B, 'b', true],
    ] as const) {
      await expect(
        inTenant(tenantId, () =>
          dispatcher(on).process(
            {
              tenantId,
              snapshotId: `snap-stuck-${sfx}`,
              outboxId: `out-stuck-${sfx}`,
              attemptCount: 1,
            },
            'q4',
          ),
        ),
      ).rejects.toThrow(/not found/);
    }
    const sa = await state(TENANT_A);
    const sb = await state(TENANT_B);
    expect(strip(sb.outbox, 'b')).toEqual(strip(sa.outbox, 'a'));
    expect(sb.outbox.find((r: any) => r.id === 'out-stuck-b')).toMatchObject({
      status: 'PENDING',
      attemptCount: 2,
      unlocked: true,
    });
  });

  it('eligibility gate order read parity', async () => {
    const seen: unknown[] = [];
    const policy = {
      checkEligibility: async (order: unknown) => {
        seen.push(order);
        return {
          eligible: true,
          category: 'DIRECT_WEBSITE',
          configKey: 'k',
          configValue: true,
          reason: 'ok',
        };
      },
    };
    const gateA = new TrackingEligibilityGate(prismaA, policy as never, db, flags(false));
    const gateB = new TrackingEligibilityGate(prismaA, policy as never, db, flags(true));
    const ra = await inTenant(TENANT_A, () =>
      gateA.checkOrderEvent('Purchase', 'ord-a'),
    );
    const rb = await inTenant(TENANT_B, () =>
      gateB.checkOrderEvent('Purchase', 'ord-b'),
    );
    expect(strip(rb, 'b')).toEqual(strip(ra, 'a'));
    expect(strip(seen[1], 'b')).toEqual(strip(seen[0], 'a'));
    expect(seen[1]).toMatchObject({
      source: 'ECOMMERCE',
      salesChannel: 'WEBSITE',
      marketingChannel: 'FACEBOOK',
    });
    const rc = await inTenant(TENANT_C, () =>
      gateB.checkOrderEvent('Purchase', 'ord-b'),
    );
    expect(rc.reason).toMatch(/not found/);
  });
});
