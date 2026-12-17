import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { TrackingCaptureService } from '../../tracking/tracking-capture.service';
import { captureTrackingInTx } from '../../tracking/tracking-capture-drizzle.repository';
import { OrdersService } from '../orders.service';
import { precomputeOrderCreateTracking } from '../order-tracking-precompute';

/**
 * Golden, packet26-B: tracking eligibility/config/ctx
 * precompute-before-tx + pass-in (packet25-D §4C).
 * Tenant A = Prisma caller-tx capture fed by the bundle
 * (flag OFF production shape); tenant B = packet25-C SQL leaf
 * captureTrackingInTx inside one withTenant tx fed by the SAME
 * bundle-built canonical data (future orders.create shape).
 * Zero-diff snapshot/outbox state modulo eventId suffix.
 * Pinned: MANUAL-source order captures (always-eligible quirk —
 * live gate stub says ineligible and is never called); caller-tx
 * rollback leaves no snapshot/outbox; frozen ctx identity +
 * config snapshot land in payload/outbox.
 *
 * Run: PACKET26B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet26b-tracking-precompute.golden --runInBand
 */
const describeGolden =
  process.env.PACKET26B_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TABLES = ['TrackingSnapshot', 'TrackingOutbox', 'TrackingDispatchEvent'];

const rls = (t: string) => `
ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${t}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "${t}"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "${t}" TO ecomate_app;`;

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
CREATE TABLE "TrackingSnapshot" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "eventId" TEXT NOT NULL UNIQUE, "eventType" TEXT NOT NULL, "orderId" TEXT,
  "ctxId" TEXT, "eventTime" BIGINT NOT NULL, "actionSource" TEXT,
  "schemaVersion" INT NOT NULL DEFAULT 1, "payload" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "orderId", "eventType"));
CREATE TABLE "TrackingOutbox" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "snapshotId" TEXT NOT NULL UNIQUE, "configSnapshot" JSONB NOT NULL DEFAULT '{}',
  "status" TEXT NOT NULL DEFAULT 'PENDING', "attemptCount" INT NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "priority" INT NOT NULL DEFAULT 0, "lockedAt" TIMESTAMP(3), "lockedBy" TEXT,
  "lastError" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "publishedAt" TIMESTAMP(3), "dispatchedAt" TIMESTAMP(3));
CREATE TABLE "TrackingDispatchEvent" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "snapshotId" TEXT NOT NULL, "eventId" TEXT NOT NULL, "orderId" TEXT,
  "ctxId" TEXT, "provider" TEXT, "queueJobId" TEXT, "fromStatus" TEXT,
  "toStatus" TEXT NOT NULL, "attempt" INT, "message" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
${TABLES.map(rls).join('\n')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];

const CONFIG = { enabledProviders: ['meta'], currency: 'BDT' };
const CTX = {
  ip: '203.0.113.7',
  userAgent: 'UA-precomputed',
  url: 'https://shop.example/checkout',
  referrer: 'https://ref.example/',
  externalId: 'ext-1',
  identifiers: {
    meta: { fbp: { value: 'fbp-pre' }, fbc: { value: 'fbc-pre' } },
    google: { gclid: { value: 'gclid-pre' } },
    tiktok: { ttclid: { value: 'ttclid-pre' } },
  },
};

const gateCalls: string[] = [];
const liveReads = { config: 0, ctx: 0 };

function makeOrders(captureSvc: TrackingCaptureService) {
  const stub = {} as never;
  const svc = new OrdersService(
    stub,
    captureSvc as never,
    {
      buildConfigSnapshot: async () => {
        liveReads.config += 1;
        throw new Error('live config read must not happen with bundle');
      },
    } as never,
    {
      getByCtxId: async () => {
        liveReads.ctx += 1;
        throw new Error('live ctx read must not happen with bundle');
      },
    } as never,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    {
      checkOrderEvent: async (eventType: string) => {
        gateCalls.push(eventType);
        return {
          eligible: false,
          category: 'MANUAL',
          configKey: 'tracking_send_manual_orders',
          configValue: false,
          reason: 'manual off',
          metadata: { orderId: 'x' },
        };
      },
    } as never,
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return svc as any;
}

const orderFor = (suffix: string) => ({
  id: `ord-${suffix}`,
  displayId: 'ORD-1',
  createdAt: new Date('2026-12-17T00:00:00Z'),
  source: 'MANUAL', // quirk: captures anyway on create path
  salesChannel: 'WEBSITE',
  trackingSessionId: 'ctx-1',
  total: 1250.5,
  subtotal: 1250.5,
  customerPhone: '01700000000',
  customerFirstName: 'Buyer',
  items: [
    {
      id: 'item-1',
      productId: 'prod-1',
      quantity: 2,
      price: 625.25,
      skuSnapshot: 'sku-1',
      product: { name: 'Panjabi', sku: 'sku-1', category: { name: 'Men' } },
    },
  ],
  payments: [],
});

const bundle = () =>
  precomputeOrderCreateTracking(
    {
      buildConfigSnapshot: async () => ({ ...CONFIG }),
      getTrackingContext: async () => CTX,
    },
    { trackingSessionId: 'ctx-1' },
  );

async function stateView(tenantId: string, suffix: string) {
  return db.withTenant(tenantId, async (tx) => {
    const fold = (rows: Record<string, unknown>[]) =>
      rows.map((r) => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(r)) {
          out[k] =
            typeof v === 'string'
              ? v.replaceAll(`-${suffix}`, '-S')
              : v && typeof v === 'object'
                ? JSON.parse(JSON.stringify(v).replaceAll(`-${suffix}`, '-S'))
                : v;
        }
        return out;
      });
    const snapshots = fold(
      await tx.query(
        `SELECT "eventId", "eventType", "orderId", "ctxId", ` +
          `"eventTime"::text AS "eventTime", "actionSource", payload ` +
          `FROM "TrackingSnapshot" WHERE tenant_id = $1 ORDER BY "eventId"`,
        [tenantId],
      ),
    );
    const outbox = fold(
      await tx.query(
        `SELECT o."configSnapshot", o.status, o.priority, ` +
          `s."eventId" AS "snapshotEventId" FROM "TrackingOutbox" o ` +
          `JOIN "TrackingSnapshot" s ON s.id = o."snapshotId" AND s.tenant_id = $1 ` +
          `WHERE o.tenant_id = $1 ORDER BY s."eventId"`,
        [tenantId],
      ),
    );
    return { snapshots, outbox };
  });
}

describeGolden('packet26b tracking precompute golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet26b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      poolMax: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet26b',
    };
    db = new DatabaseService({ config });
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 10,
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

  it('bundle-fed capture: Prisma caller-tx vs SQL leaf zero-diff, quirk + frozen identity', async () => {
    const flagsOff = new ClosureFlagsService({
      env: {} as NodeJS.ProcessEnv,
      registry: {} as never,
      auditLog: () => {},
      warnLog: () => {},
    });
    const captureSvc = new TrackingCaptureService(
      prismaA,
      db as never,
      flagsOff,
    );
    const orders = makeOrders(captureSvc);
    const pre = await bundle();

    // Tenant A: create-path shape — bundle consumed inside caller tx.
    await runWithTenant({ tenantId: TENANT_A, slug: 'golden' }, () =>
      prismaA.$transaction(async (tx: unknown) => {
        await orders.firePurchaseInstant(
          orderFor('a'),
          tx,
          { tracking_meta_purchase_mode: 'instant' },
          pre,
        );
      }),
    );

    // Tenant B: future orders.create shape — canonical data built
    // from the same bundle, SQL leaf joins the withTenant tx.
    const base = await orders.buildCanonicalOrderTrackingData(orderFor('b'), {
      eventTimeSec: Math.floor(
        new Date('2026-12-17T00:00:00Z').getTime() / 1000,
      ),
      precomputed: pre,
    });
    const resultB = await db.withTenant(TENANT_B, (tx) =>
      captureTrackingInTx(tx, TENANT_B, {
        eventId: 'purchase_ord-b',
        eventType: 'Purchase',
        orderId: base.orderIdColumn,
        ctxId: base.ctxId,
        eventTime: base.eventTime,
        actionSource: base.actionSource,
        payload: { triggerMode: 'instant', ...base.payload },
        configSnapshot: base.configSnapshot,
      }),
    );
    expect(resultB.status).toBe('CAPTURED');

    // No live eligibility/config/ctx reads on either path.
    expect(gateCalls).toEqual([]);
    expect(liveReads).toEqual({ config: 0, ctx: 0 });

    const viewA = await stateView(TENANT_A, 'a');
    const viewB = await stateView(TENANT_B, 'b');
    assertZeroDiff('bundle-fed capture state', viewA, viewB);
    expect(viewA.snapshots).toHaveLength(1);
    expect(viewA.outbox).toEqual([
      {
        configSnapshot: CONFIG,
        status: 'PENDING',
        priority: 10,
        snapshotEventId: 'purchase_ord-S',
      },
    ]);
    const payload = viewA.snapshots[0].payload as Record<string, unknown>;
    expect(payload.trackingIdentity).toMatchObject({
      ip: '203.0.113.7',
      externalId: 'ext-1',
      fbp: 'fbp-pre',
      gclid: 'gclid-pre',
      ttclid: 'ttclid-pre',
    });
  });

  it('caller-tx rollback leaves no snapshot/outbox (instant contract)', async () => {
    const flagsOff = new ClosureFlagsService({
      env: {} as NodeJS.ProcessEnv,
      registry: {} as never,
      auditLog: () => {},
      warnLog: () => {},
    });
    const orders = makeOrders(
      new TrackingCaptureService(prismaA, db as never, flagsOff),
    );
    const pre = await bundle();
    await expect(
      runWithTenant({ tenantId: TENANT_A, slug: 'golden' }, () =>
        prismaA.$transaction(async (tx: unknown) => {
          await orders.firePurchaseInstant(
            orderFor('rollback'),
            tx,
            { tracking_meta_purchase_mode: 'instant' },
            pre,
          );
          throw new Error('order tx abort');
        }),
      ),
    ).rejects.toThrow('order tx abort');
    const view = await stateView(TENANT_A, 'rollback');
    expect(
      view.snapshots.filter((s) => String(s.eventId).includes('rollback')),
    ).toEqual([]);
    expect(gateCalls).toEqual([]);
  });
});
