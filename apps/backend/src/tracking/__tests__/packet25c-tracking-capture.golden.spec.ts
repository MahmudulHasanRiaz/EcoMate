import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { assertZeroDiff } from '../../../test/golden/canonical';
import {
  TrackingCaptureService,
  type TrackingCaptureInput,
} from '../tracking-capture.service';
import { captureTrackingInTx } from '../tracking-capture-drizzle.repository';

/**
 * Golden equivalence + concurrency exactly-once + InTx atomicity,
 * packet25 batch C (DEC-22): 'tracking.capture' SQL InTx leaf,
 * flag OFF in production. Tenant A = Prisma capture (flags off),
 * tenant B = SQL leaf (flag on, injected registry), identical
 * inputs modulo eventId tenant suffix (eventId is GLOBALLY
 * unique, so twins cannot share one), zero-diff snapshot/outbox/
 * dedup-marker state.
 * PINNED divergences (asserted): DB-clock
 * timestamps; cross-tenant identical eventId DEDUPED with no
 * marker on both paths (global unique preserved).
 *
 * Env-gated so the unit suite stays DB-free.
 * Run: PACKET25C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet25c-tracking-capture --runInBand
 */
const describeGolden =
  process.env.PACKET25C_GOLDEN === '1' ? describe : describe.skip;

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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];

const REGISTRY = {
  'tracking.capture': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'tracking.capture',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 'golden' }, fn);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svcA = () =>
  new TrackingCaptureService(prismaA, db as never, makeFlags(false));
const svcB = () =>
  new TrackingCaptureService(prismaB, db as never, makeFlags(true));

const input = (
  suffix: string,
  over: Partial<TrackingCaptureInput> = {},
): TrackingCaptureInput => ({
  eventId: `purchase_ord-${suffix}`,
  eventType: 'Purchase',
  orderId: 'ORD-1',
  ctxId: 'ctx-1',
  eventTime: 1722585600,
  actionSource: 'website',
  payload: {
    triggerMode: 'instant',
    value: 1250.5,
    currency: 'BDT',
    content_ids: ['sku-1'],
    contents: [{ id: 'sku-1', quantity: 2, item_price: 625.25 }],
    customer: { email: 'buyer@example.com', country: 'BD' },
  },
  configSnapshot: { enabledProviders: ['meta'], currency: 'BDT' },
  ...over,
});

/** Normalised tenant state: ids/timestamps stripped, eventId suffix folded. */
async function stateView(tenantId: string, suffix: string) {
  return db.withTenant(tenantId, async (tx) => {
    const fold = (rows: Record<string, unknown>[]) =>
      rows.map((r) => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(r)) {
          out[k] =
            typeof v === 'string' ? v.replaceAll(`-${suffix}`, '-S') : v;
        }
        return out;
      });
    const snapshots = fold(
      await tx.query(
        `SELECT "eventId", "eventType", "orderId", "ctxId", ` +
          `"eventTime"::text AS "eventTime", "actionSource", ` +
          `"schemaVersion", payload FROM "TrackingSnapshot" ` +
          `WHERE tenant_id = $1 ORDER BY "eventId"`,
        [tenantId],
      ),
    );
    const outbox = fold(
      await tx.query(
        `SELECT o."configSnapshot", o.status, o."attemptCount", o.priority, ` +
          `o."lockedAt", o."lockedBy", o."lastError", o."publishedAt", ` +
          `o."dispatchedAt", s."eventId" AS "snapshotEventId" ` +
          `FROM "TrackingOutbox" o JOIN "TrackingSnapshot" s ` +
          `ON s.id = o."snapshotId" AND s.tenant_id = $1 ` +
          `WHERE o.tenant_id = $1 ORDER BY s."eventId"`,
        [tenantId],
      ),
    );
    const markers = fold(
      await tx.query(
        `SELECT "eventId", "orderId", "ctxId", provider, "queueJobId", ` +
          `"fromStatus", "toStatus", attempt, message ` +
          `FROM "TrackingDispatchEvent" WHERE tenant_id = $1 ` +
          `ORDER BY "eventId", message`,
        [tenantId],
      ),
    );
    return { snapshots, outbox, markers };
  });
}

async function counts(tenantId: string, eventId: string) {
  return db.withTenant(tenantId, async (tx) => {
    const one = async (sql: string) =>
      Number((await tx.query(sql, [tenantId, eventId]))[0].n);
    return {
      snapshots: await one(
        `SELECT count(*)::text AS n FROM "TrackingSnapshot" WHERE tenant_id = $1 AND "eventId" = $2`,
      ),
      outbox: await one(
        `SELECT count(*)::text AS n FROM "TrackingOutbox" o JOIN "TrackingSnapshot" s ON s.id = o."snapshotId" WHERE o.tenant_id = $1 AND s."eventId" = $2`,
      ),
      markers: await one(
        `SELECT count(*)::text AS n FROM "TrackingDispatchEvent" WHERE tenant_id = $1 AND "eventId" = $2 AND message = 'capture dedup'`,
      ),
    };
  });
}

describeGolden('packet25C tracking.capture golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet25c] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet25c',
    };
    db = new DatabaseService({ config });
    const mkPrisma = (tenantId: string) => {
      const pool = new Pool({
        connectionString: golden.appUrl,
        options: `-c app.tenant_id=${tenantId}`,
        max: 10,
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

  it('posture: FORCE RLS; no-GUC raw read sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const forced = await client.query(
        `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'TrackingSnapshot'`,
      );
      expect(forced.rows[0].relforcerowsecurity).toBe(true);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "TrackingSnapshot"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('capture + dedup + priorities: zero-diff Prisma vs SQL leaf', async () => {
    const seq = async (
      svc: TrackingCaptureService,
      tenantId: string,
      suffix: string,
    ) => {
      const results: string[] = [];
      const run = (i: TrackingCaptureInput) =>
        inTenant(tenantId, () => svc.capture(i));
      results.push((await run(input(suffix))).status);
      results.push((await run(input(suffix))).status); // dedup + marker
      results.push(
        (
          await run(
            input(suffix, {
              eventId: `refund_ord-${suffix}`,
              eventType: 'Refund',
            }),
          )
        ).status,
      );
      results.push(
        (
          await run(
            input(suffix, {
              eventId: `lead_lead-${suffix}`,
              eventType: 'Lead',
              orderId: undefined,
              configSnapshot: undefined,
            }),
          )
        ).status,
      );
      return results;
    };
    const a = await seq(svcA(), TENANT_A, 'a');
    const b = await seq(svcB(), TENANT_B, 'b');
    expect(a).toEqual(['CAPTURED', 'DEDUPED', 'CAPTURED', 'CAPTURED']);
    assertZeroDiff('capture results', a, b);
    assertZeroDiff(
      'capture state',
      await stateView(TENANT_A, 'a'),
      await stateView(TENANT_B, 'b'),
    );
    // Priority pinned in the zero-diff outbox: Purchase/Refund 10, Lead 0.
    const view = await stateView(TENANT_B, 'b');
    expect(view.outbox.map((o) => o.priority)).toEqual([0, 10, 10]);
  });

  it('ledger guard: different eventId, same order+type -> DEDUPED, no marker/outbox, both paths', async () => {
    const a = await inTenant(TENANT_A, () =>
      svcA().capture(input('a', { eventId: 'purchase_other-a' })),
    );
    const b = await inTenant(TENANT_B, () =>
      svcB().capture(input('b', { eventId: 'purchase_other-b' })),
    );
    expect(a).toEqual({ status: 'DEDUPED' });
    expect(b).toEqual({ status: 'DEDUPED' });
    expect(await counts(TENANT_A, 'purchase_other-a')).toEqual({
      snapshots: 0,
      outbox: 0,
      markers: 0,
    });
    expect(await counts(TENANT_B, 'purchase_other-b')).toEqual({
      snapshots: 0,
      outbox: 0,
      markers: 0,
    });
  });

  it('NULL orderId: repeated type with fresh eventIds captures (ledger never conflicts)', async () => {
    for (const id of ['browser_evt-b1', 'browser_evt-b2']) {
      const r = await inTenant(TENANT_B, () =>
        svcB().capture(
          input('b', { eventId: id, eventType: 'ViewContent', orderId: undefined }),
        ),
      );
      expect(r.status).toBe('CAPTURED');
    }
  });

  it('concurrency exactly-once: 20 parallel same eventId -> 1 CAPTURED, 19 DEDUPED, 1/1/19 rows, both paths', async () => {
    const race = async (
      svc: TrackingCaptureService,
      tenantId: string,
      eventId: string,
    ) => {
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          inTenant(tenantId, () =>
            svc.capture(input('x', { eventId, orderId: `ORD-${eventId}` })),
          ),
        ),
      );
      expect(results.filter((r) => r.status === 'CAPTURED')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'DEDUPED')).toHaveLength(19);
      expect(await counts(tenantId, eventId)).toEqual({
        snapshots: 1,
        outbox: 1,
        markers: 19,
      });
    };
    await race(svcA(), TENANT_A, 'purchase_race-a');
    await race(svcB(), TENANT_B, 'purchase_race-b');
  });

  it('InTx leaf: caller rollback burns nothing; same eventId then captures', async () => {
    const evt = input('b', { eventId: 'purchase_intx-rollback-b', orderId: 'ORD-INTX' });
    await expect(
      db.withTenant(TENANT_B, async (tx) => {
        const r = await captureTrackingInTx(tx, TENANT_B, evt);
        expect(r.status).toBe('CAPTURED');
        throw new Error('caller abort');
      }),
    ).rejects.toThrow('caller abort');
    expect(await counts(TENANT_B, evt.eventId)).toEqual({
      snapshots: 0,
      outbox: 0,
      markers: 0,
    });
    const r = await inTenant(TENANT_B, () => svcB().capture(evt));
    expect(r.status).toBe('CAPTURED');
  });

  it('InTx leaf: dedup inside committing caller tx persists marker + caller work', async () => {
    const evt = input('b', { eventId: 'purchase_intx-rollback-b', orderId: 'ORD-INTX' });
    const r = await db.withTenant(TENANT_B, async (tx) => {
      const res = await captureTrackingInTx(tx, TENANT_B, evt);
      await tx.query(
        `INSERT INTO "TrackingDispatchEvent" (tenant_id, id, "snapshotId", ` +
          `"eventId", "toStatus", message, "createdAt") VALUES ($1, $2, $3, $4, ` +
          `'PENDING', 'caller work', now() AT TIME ZONE 'UTC')`,
        [TENANT_B, 'caller-work-1', 'snap-x', evt.eventId],
      );
      return res;
    });
    expect(r).toEqual({ status: 'DEDUPED' });
    expect(await counts(TENANT_B, evt.eventId)).toEqual({
      snapshots: 1,
      outbox: 1,
      markers: 1,
    });
  });

  it('InTx concurrency: two caller txs, same eventId -> exactly one CAPTURED', async () => {
    const evt = input('b', { eventId: 'purchase_intx-race-b', orderId: 'ORD-INTXRACE' });
    const results = await Promise.all([
      db.withTenant(TENANT_B, (tx) => captureTrackingInTx(tx, TENANT_B, evt)),
      db.withTenant(TENANT_B, (tx) => captureTrackingInTx(tx, TENANT_B, evt)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([
      'CAPTURED',
      'DEDUPED',
    ]);
    expect(await counts(TENANT_B, evt.eventId)).toEqual({
      snapshots: 1,
      outbox: 1,
      markers: 1,
    });
  });

  it('cross-tenant identical eventId: second tenant DEDUPED, no snapshot/marker (global unique pinned)', async () => {
    const evt = input('x', { eventId: 'purchase_cross-tenant', orderId: 'ORD-XT' });
    const first = await inTenant(TENANT_B, () => svcB().capture(evt));
    expect(first.status).toBe('CAPTURED');
    const second = await inTenant(TENANT_A, () => svcA().capture(evt));
    expect(second).toEqual({ status: 'DEDUPED' });
    expect(await counts(TENANT_A, evt.eventId)).toEqual({
      snapshots: 0,
      outbox: 0,
      markers: 0,
    });
  });

  it('caller Prisma tx pinned: flag-on service inside Prisma tx still captures atomically', async () => {
    const evt = input('b', { eventId: 'purchase_pinned-b', orderId: 'ORD-PIN' });
    const svc = svcB();
    await expect(
      inTenant(TENANT_B, () =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        prismaB.$transaction(async (tx: any) => {
          const r = await svc.capture(evt, tx);
          expect(r.status).toBe('CAPTURED');
          throw new Error('abort pinned');
        }),
      ),
    ).rejects.toThrow('abort pinned');
    expect((await counts(TENANT_B, evt.eventId)).snapshots).toBe(0);
    const r = await inTenant(TENANT_B, () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      prismaB.$transaction((tx: any) => svc.capture(evt, tx)),
    );
    expect(r.status).toBe('CAPTURED');
  });

  it('flag on + no tenant context: fails closed, never Prisma fallback', async () => {
    await expect(
      svcB().capture(input('b', { eventId: 'purchase_noctx-b' })),
    ).rejects.toThrow(/Tenant context is required/);
  });

  it('marker failure: savepoint-contained both paths, caller tx survives, marker lost', async () => {
    const owner = new Client({ connectionString: golden.ownerUrl });
    await owner.connect();
    try {
      await owner.query(`
        CREATE OR REPLACE FUNCTION fail_marker() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'marker boom'; END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER fail_marker_trg BEFORE INSERT ON "TrackingDispatchEvent"
          FOR EACH ROW WHEN (NEW.message = 'capture dedup')
          EXECUTE FUNCTION fail_marker();`);
      // SQL leaf: dedup still returns, tx remains usable + commits.
      const evt = input('b', { eventId: 'purchase_ord-b' });
      const r = await db.withTenant(TENANT_B, async (tx) => {
        const res = await captureTrackingInTx(tx, TENANT_B, evt);
        const alive = await tx.query(`SELECT 1 AS ok`);
        expect(alive[0].ok).toBe(1);
        return res;
      });
      expect(r).toEqual({ status: 'DEDUPED' });
      // Prisma: its interactive-tx engine savepoints each query, so
      // the bare catch also survives — same observable contract.
      const a = await inTenant(TENANT_A, () => svcA().capture(input('a')));
      expect(a).toEqual({ status: 'DEDUPED' });
    } finally {
      await owner
        .query(
          `DROP TRIGGER IF EXISTS fail_marker_trg ON "TrackingDispatchEvent";` +
            `DROP FUNCTION IF EXISTS fail_marker();`,
        )
        .catch(() => undefined);
      await owner.end().catch(() => undefined);
    }
  });
});
