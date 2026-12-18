import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { TrackingDrizzleRepository } from '../../src/tracking/tracking-drizzle.repository';
import type { MonitoringDateRange } from '../../src/tracking/dto/monitoring.dto';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet9 batch A tracking
 * reads (PLAN-v3 §5/§3, DEC-22): monitoring aggregates (volume,
 * funnel, retry histogram, top failures, freshness, dedup-key
 * usage, relay health counts, mirror capture, sending count,
 * EMQ counts, quality counts, identity coverage), DLQ dead
 * count, per-event timeline. Purchase reconciliation and
 * settings reads stay Prisma and are NOT covered here.
 *
 * New path = the real TrackingDrizzleRepository on
 * DatabaseService.withTenant (explicit tenant_id predicate +
 * RLS). Old-shape = parameterized SQL on a raw pg client with
 * the tenant GUC set tx-locally by hand and NO explicit tenant
 * predicate anywhere — what Prisma effectively executes under
 * RLS alone (the tracking Prisma reads predicate tenantId
 * nowhere). Canonical-JSON zero-diff required every case.
 *
 * DDL mirrors prisma/schema.prisma models TrackingContext,
 * TrackingSnapshot, TrackingOutbox, TrackingDispatch,
 * TrackingDispatchEvent (no @@map on any of them; tenant_id
 * UUID GUC default; global uniques on ctxId/eventId/snapshotId
 * kept, so a second tenant cannot reuse an eventId — the
 * corrupt cross-tenant case is a TrackingDispatchEvent row in
 * tenant B carrying tenant A's eventId, which neither path may
 * leak into A's timeline). FK constraints omitted (packet6/7/8
 * precedent) so corrupt references can exist. RLS/guard posture
 * mirrors packet8 / the 0002_rls_and_tenant_guards migration.
 *
 * Seeds: two tenants with overlapping providers/statuses/
 * messages; JSON 'null' at identifiers.meta.fbp.value and
 * payload.customer.email (Prisma not-DbNull counts both — the
 * #> IS NOT NULL equivalence under test) beside missing paths;
 * configSnapshot source 'browser'/'server'/numeric; ip '' vs
 * NULL vs set; errorMsg count ties; createdAt exactly on both
 * window bounds and outside them; dispatchedAt NULLs; PENDING
 * nextAttemptAt ties.
 *
 * Deliberate stabilisations inside previously-unspecified
 * Prisma order, both sides equally: group keys ASC, top-failure
 * ties errorMsg ASC, timeline ties id ASC.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

const TENANT_TABLES = [
  'TrackingContext', 'TrackingSnapshot', 'TrackingOutbox',
  'TrackingDispatch', 'TrackingDispatchEvent',
];

const TENANT_COL =
  `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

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

CREATE TABLE "TrackingContext" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "ctxId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "ip" TEXT, "userAgent" TEXT, "url" TEXT, "referrer" TEXT,
    "identifiers" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TrackingContext_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TrackingContext_ctxId_key" ON "TrackingContext"("ctxId");

CREATE TABLE "TrackingSnapshot" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL, "orderId" TEXT, "ctxId" TEXT,
    "eventTime" BIGINT NOT NULL, "actionSource" TEXT,
    "schemaVersion" INTEGER NOT NULL DEFAULT 1,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TrackingSnapshot_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TrackingSnapshot_eventId_key" ON "TrackingSnapshot"("eventId");
CREATE UNIQUE INDEX "TrackingSnapshot_tenant_id_orderId_eventType_key"
  ON "TrackingSnapshot"("tenant_id", "orderId", "eventType");

CREATE TABLE "TrackingOutbox" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "snapshotId" TEXT NOT NULL,
    "configSnapshot" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "lockedAt" TIMESTAMP(3), "lockedBy" TEXT, "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3), "dispatchedAt" TIMESTAMP(3),
    CONSTRAINT "TrackingOutbox_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TrackingOutbox_snapshotId_key" ON "TrackingOutbox"("snapshotId");

CREATE TABLE "TrackingDispatch" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "snapshotId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL, "orderId" TEXT, "ctxId" TEXT,
    "queueJobId" TEXT, "provider" TEXT NOT NULL,
    "destinationId" TEXT NOT NULL DEFAULT 'default',
    "pixelId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "providerEventId" TEXT, "httpStatus" INTEGER,
    "responseBody" TEXT, "errorMsg" TEXT,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "payloadSnapshot" JSONB,
    "adapterVersion" INTEGER, "providerApiVersion" TEXT,
    "payloadVersion" INTEGER, "normalizerVersion" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TrackingDispatch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TrackingDispatch_snapshotId_provider_destinationId_key"
  ON "TrackingDispatch"("snapshotId", "provider", "destinationId");

CREATE TABLE "TrackingDispatchEvent" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "snapshotId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL, "orderId" TEXT, "ctxId" TEXT,
    "provider" TEXT, "queueJobId" TEXT,
    "fromStatus" TEXT, "toStatus" TEXT NOT NULL,
    "attempt" INTEGER, "message" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TrackingDispatchEvent_pkey" PRIMARY KEY ("id")
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'TrackingContext','TrackingSnapshot','TrackingOutbox',
    'TrackingDispatch','TrackingDispatchEvent'
  ] LOOP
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
let oldPool: Pool;
let tracking: TrackingDrizzleRepository;

function serviceConfig(connectionString: string, poolMax = 4): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet9-tracking',
  };
}

type SeedRow = Record<string, unknown>;

async function seed(tenantId: string, table: string, rows: SeedRow[]): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

const J = (v: unknown) => JSON.stringify(v);
const IN = '2026-12-17T10:00:00.000Z';
const FROM_BOUND = '2026-12-17T00:00:00.000Z';
const TO_BOUND = '2026-12-17T23:59:59.999Z';
const BEFORE = '2026-12-16T23:59:59.999Z';
const AFTER = '2026-12-18T00:00:00.000Z';

const range: MonitoringDateRange = {
  from: new Date(FROM_BOUND),
  to: new Date(TO_BOUND),
  fromStr: '2026-12-17',
  toStr: '2026-12-17',
} as MonitoringDateRange;

async function seedAll(): Promise<void> {
  const ctxBase = {
    url: null, referrer: null,
    firstSeenAt: IN, lastSeenAt: IN, updatedAt: IN,
  };
  await seed(TENANT_A, 'TrackingContext', [
    // fbp+fbc present, ip/ua set
    { ...ctxBase, id: 'ctx-a-1', ctxId: 'ctx-a-1', externalId: 'ext-a-1', ip: '203.0.113.1', userAgent: 'UA', identifiers: J({ meta: { fbp: { value: 'fb.1' }, fbc: { value: 'fb.2' } } }), createdAt: IN },
    // fbp JSON-null (counts for not-DbNull), fbc missing, ip '' ua NULL
    { ...ctxBase, id: 'ctx-a-2', ctxId: 'ctx-a-2', externalId: 'ext-a-2', ip: '', userAgent: null, identifiers: J({ meta: { fbp: { value: null } } }), createdAt: IN },
    // no meta at all, ip NULL ua ''
    { ...ctxBase, id: 'ctx-a-3', ctxId: 'ctx-a-3', externalId: 'ext-a-3', ip: null, userAgent: '', identifiers: J({}), createdAt: FROM_BOUND },
    // out of window
    { ...ctxBase, id: 'ctx-a-4', ctxId: 'ctx-a-4', externalId: 'ext-a-4', ip: '203.0.113.4', userAgent: 'UA', identifiers: J({ meta: { fbp: { value: 'x' } } }), createdAt: BEFORE },
  ]);
  await seed(TENANT_B, 'TrackingContext', [
    { ...ctxBase, id: 'ctx-b-1', ctxId: 'ctx-b-1', externalId: 'ext-b-1', ip: '198.51.100.1', userAgent: 'UA-B', identifiers: J({ meta: { fbp: { value: 'b' }, fbc: { value: 'b' } } }), createdAt: IN },
  ]);

  const snapBase = { orderId: null, ctxId: null, eventTime: 1765965600, actionSource: null, schemaVersion: 1 };
  await seed(TENANT_A, 'TrackingSnapshot', [
    { ...snapBase, id: 'snap-a-1', eventId: 'purchase_a1', eventType: 'Purchase', orderId: 'ORD-A1', payload: J({ customer: { email: 'a@example.test', phone: '01', firstName: 'রহিম', city: 'Dhaka', country: 'BD' } }), createdAt: IN },
    // email JSON-null (counts), rest missing
    { ...snapBase, id: 'snap-a-2', eventId: 'view_a2', eventType: 'ViewContent', payload: J({ customer: { email: null } }), createdAt: IN },
    { ...snapBase, id: 'snap-a-3', eventId: 'view_a3', eventType: 'ViewContent', payload: J({}), createdAt: TO_BOUND },
    { ...snapBase, id: 'snap-a-4', eventId: 'purchase_a4', eventType: 'Purchase', orderId: 'ORD-A4', payload: J({ customer: { email: 'old@example.test' } }), createdAt: AFTER },
  ]);
  await seed(TENANT_B, 'TrackingSnapshot', [
    { ...snapBase, id: 'snap-b-1', eventId: 'purchase_b1', eventType: 'Purchase', orderId: 'ORD-B1', payload: J({ customer: { email: 'b@example.test' } }), createdAt: IN },
  ]);

  const outBase = {
    attemptCount: 0, priority: 0, lockedAt: null, lockedBy: null,
    lastError: null, publishedAt: null,
  };
  await seed(TENANT_A, 'TrackingOutbox', [
    { ...outBase, id: 'out-a-1', snapshotId: 'snap-a-1', configSnapshot: J({ source: 'browser' }), status: 'SENT', nextAttemptAt: IN, createdAt: IN, dispatchedAt: '2026-12-17T10:00:30.000Z' },
    { ...outBase, id: 'out-a-2', snapshotId: 'snap-a-2', configSnapshot: J({ source: 'server' }), status: 'PENDING', nextAttemptAt: '2026-12-17T09:00:00.000Z', createdAt: IN, dispatchedAt: null },
    // numeric source must not match 'browser'; PENDING tie on nextAttemptAt
    { ...outBase, id: 'out-a-3', snapshotId: 'snap-a-3', configSnapshot: J({ source: 42 }), status: 'PENDING', nextAttemptAt: '2026-12-17T09:00:00.000Z', createdAt: IN, dispatchedAt: '2026-12-17T10:01:00.000Z' },
    { ...outBase, id: 'out-a-4', snapshotId: 'snap-a-4', configSnapshot: J({}), status: 'DEAD', nextAttemptAt: IN, createdAt: BEFORE, dispatchedAt: null },
    { ...outBase, id: 'out-a-5', snapshotId: 'snap-a-5', configSnapshot: J({ source: 'browser' }), status: 'CLAIMED', nextAttemptAt: IN, createdAt: IN, dispatchedAt: null },
    { ...outBase, id: 'out-a-6', snapshotId: 'snap-a-6', configSnapshot: J({}), status: 'DEAD', nextAttemptAt: IN, createdAt: IN, dispatchedAt: null },
  ]);
  await seed(TENANT_B, 'TrackingOutbox', [
    { ...outBase, id: 'out-b-1', snapshotId: 'snap-b-1', configSnapshot: J({ source: 'browser' }), status: 'DEAD', nextAttemptAt: IN, createdAt: IN, dispatchedAt: null },
  ]);

  const dispBase = {
    orderId: null, ctxId: null, queueJobId: null, destinationId: 'default',
    pixelId: null, providerEventId: null, httpStatus: null,
    responseBody: null, payloadSnapshot: null, adapterVersion: null,
    providerApiVersion: null, payloadVersion: null, normalizerVersion: null,
    updatedAt: IN,
  };
  await seed(TENANT_A, 'TrackingDispatch', [
    { ...dispBase, id: 'disp-a-1', snapshotId: 'snap-a-1', eventId: 'purchase_a1', provider: 'meta', status: 'SENT', errorMsg: null, attemptCount: 1, createdAt: IN },
    { ...dispBase, id: 'disp-a-2', snapshotId: 'snap-a-2', eventId: 'view_a2', provider: 'meta', status: 'FAILED', errorMsg: 'boom', attemptCount: 2, createdAt: IN },
    { ...dispBase, id: 'disp-a-3', snapshotId: 'snap-a-3', eventId: 'view_a3', provider: 'meta', status: 'DEAD', errorMsg: 'boom', attemptCount: 2, createdAt: IN },
    // errorMsg tie with 'boom' count broken by errorMsg ASC ('alpha' first at equal count after a-6)
    { ...dispBase, id: 'disp-a-4', snapshotId: 'snap-a-4', eventId: 'purchase_a4', provider: 'tiktok', status: 'FAILED', errorMsg: 'alpha', attemptCount: 0, createdAt: IN },
    { ...dispBase, id: 'disp-a-5', snapshotId: 'snap-a-5', eventId: 'evt_a5', provider: 'meta', status: 'SENDING', errorMsg: null, attemptCount: 0, createdAt: IN },
    { ...dispBase, id: 'disp-a-6', snapshotId: 'snap-a-6', eventId: 'evt_a6', provider: 'meta', status: 'RETRY', errorMsg: 'alpha', attemptCount: 3, createdAt: BEFORE },
  ]);
  await seed(TENANT_B, 'TrackingDispatch', [
    { ...dispBase, id: 'disp-b-1', snapshotId: 'snap-b-1', eventId: 'purchase_b1', provider: 'meta', status: 'SENT', errorMsg: null, attemptCount: 1, createdAt: IN },
  ]);

  const evBase = {
    orderId: null, ctxId: null, provider: null, queueJobId: null,
    fromStatus: null, attempt: null,
  };
  await seed(TENANT_A, 'TrackingDispatchEvent', [
    { ...evBase, id: 'ev-a-1', snapshotId: 'snap-a-1', eventId: 'purchase_a1', provider: 'meta', toStatus: 'PENDING', message: 'capture', createdAt: IN },
    // createdAt tie with ev-a-1 -> id ASC
    { ...evBase, id: 'ev-a-2', snapshotId: 'snap-a-1', eventId: 'purchase_a1', provider: 'meta', fromStatus: 'PENDING', toStatus: 'SENT', attempt: 1, message: 'match-key quality: NO_EM_PH', createdAt: IN },
    { ...evBase, id: 'ev-a-3', snapshotId: 'snap-a-2', eventId: 'view_a2', toStatus: 'DEDUPED', message: 'capture dedup', createdAt: IN },
    { ...evBase, id: 'ev-a-4', snapshotId: 'snap-a-2', eventId: 'view_a2', toStatus: 'PENDING', message: 'replay', createdAt: IN },
    { ...evBase, id: 'ev-a-5', snapshotId: 'snap-a-3', eventId: 'view_a3', toStatus: 'FAILED', message: 'match-key quality: NO_IDENTITY', createdAt: AFTER },
  ]);
  await seed(TENANT_B, 'TrackingDispatchEvent', [
    { ...evBase, id: 'ev-b-1', snapshotId: 'snap-b-1', eventId: 'purchase_b1', provider: 'meta', toStatus: 'SENT', message: 'capture', createdAt: IN },
    // corrupt cross-tenant: B row carrying A's eventId — must never leak into A
    { ...evBase, id: 'ev-b-2', snapshotId: 'snap-a-1', eventId: 'purchase_a1', provider: 'meta', toStatus: 'DEAD', message: 'corrupt-b-row', createdAt: IN },
  ]);
}

/* ---------------- old-shape (Prisma semantics, RLS only) ----------------
 * Raw pg client, tx-local GUC by hand, NO tenant_id predicate in any
 * query below. Window bounds bind as UTC wall-time text ::timestamp
 * (Prisma TIMESTAMP(3) semantics); emitted dates AT TIME ZONE 'UTC'. */

type Q = (text: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;

async function oldTx<T>(tenantId: string, fn: (q: Q) => Promise<T>): Promise<T> {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const q: Q = async (text, params) =>
      (await client.query(text, params as never[])).rows as Array<Record<string, unknown>>;
    const result = await fn(q);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const WALL = (d: Date) => d.toISOString().replace('Z', '');
const WIN = `"createdAt" >= $1::timestamp AND "createdAt" <= $2::timestamp`;
const winParams = () => [WALL(range.from), WALL(range.to)];

async function oldCount(q: Q, table: string, where: string, params: unknown[]): Promise<number> {
  const rows = await q(
    `SELECT count(*)::text AS count FROM "${table}" WHERE ${where}`, params,
  );
  return Number(rows[0]?.count ?? 0);
}

const old = {
  volume: (t: string) => oldTx(t, async (q) =>
    (await q(
      `SELECT "eventType" AS key, count(*)::text AS count FROM "TrackingSnapshot" ` +
        `WHERE ${WIN} GROUP BY "eventType" ORDER BY "eventType" ASC`, winParams(),
    )).map((r) => ({ key: r.key, count: Number(r.count) }))),
  funnel: (t: string, provider: string) => oldTx(t, async (q) =>
    (await q(
      `SELECT status AS key, count(*)::text AS count FROM "TrackingDispatch" ` +
        `WHERE provider = $3 AND "createdAt" >= $1::timestamp AND "createdAt" <= $2::timestamp ` +
        `GROUP BY status ORDER BY status ASC`, [...winParams(), provider],
    )).map((r) => ({ key: r.key, count: Number(r.count) }))),
  retry: (t: string, withRange: boolean) => oldTx(t, async (q) =>
    (await q(
      `SELECT "attemptCount", count(*)::text AS count FROM "TrackingDispatch" ` +
        `WHERE "attemptCount" > 0${withRange ? ` AND ${WIN}` : ''} ` +
        `GROUP BY "attemptCount" ORDER BY "attemptCount" ASC`,
      withRange ? winParams() : [],
    )).map((r) => ({ attemptCount: r.attemptCount, count: Number(r.count) }))),
  topFailures: (t: string, limit: number, withRange: boolean) => oldTx(t, async (q) => {
    const params = withRange ? [...winParams(), limit] : [limit];
    return (await q(
      `SELECT "errorMsg", count(*)::text AS count FROM "TrackingDispatch" ` +
        `WHERE "errorMsg" IS NOT NULL AND status IN ('FAILED', 'DEAD')` +
        `${withRange ? ` AND ${WIN}` : ''} GROUP BY "errorMsg" ` +
        `ORDER BY count(*) DESC, "errorMsg" ASC LIMIT $${params.length}`, params,
    )).map((r) => ({ errorMsg: r.errorMsg, count: Number(r.count) }));
  }),
  freshness: (t: string) => oldTx(t, async (q) =>
    (await q(
      `SELECT ("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
        `("dispatchedAt" AT TIME ZONE 'UTC') AS "dispatchedAt" FROM "TrackingOutbox" ` +
        `WHERE "dispatchedAt" IS NOT NULL AND ${WIN} ORDER BY "createdAt" ASC, id ASC`,
      winParams(),
    )).map((r) => ({ createdAt: r.createdAt, dispatchedAt: r.dispatchedAt }))),
  dedup: (t: string) => oldTx(t, async (q) => ({
    eventIdCount: await oldCount(q, 'TrackingSnapshot', WIN, winParams()),
    externalIdCount: await oldCount(q, 'TrackingContext', WIN, winParams()),
    fbpCount: await oldCount(q, 'TrackingContext',
      `${WIN} AND identifiers #> '{meta,fbp,value}' IS NOT NULL`, winParams()),
    fbcCount: await oldCount(q, 'TrackingContext',
      `${WIN} AND identifiers #> '{meta,fbc,value}' IS NOT NULL`, winParams()),
  })),
  relay: (t: string) => oldTx(t, async (q) => {
    const pendingCount = await oldCount(q, 'TrackingOutbox', `status = 'PENDING'`, []);
    const oldest = await q(
      `SELECT ("nextAttemptAt" AT TIME ZONE 'UTC') AS "nextAttemptAt" FROM "TrackingOutbox" ` +
        `WHERE status = 'PENDING' ORDER BY "nextAttemptAt" ASC LIMIT 1`, [],
    );
    const claimedCount = await oldCount(q, 'TrackingOutbox', `status = 'CLAIMED'`, []);
    return {
      pendingCount,
      oldestPendingNextAttemptAt: oldest.length === 0 ? null : oldest[0].nextAttemptAt,
      claimedCount,
    };
  }),
  mirror: (t: string) => oldTx(t, async (q) => ({
    browserOrigin: await oldCount(q, 'TrackingOutbox',
      `${WIN} AND "configSnapshot" #> '{source}' = '"browser"'::jsonb`, winParams()),
    total: await oldCount(q, 'TrackingOutbox', WIN, winParams()),
  })),
  sending: (t: string) => oldTx(t, (q) =>
    oldCount(q, 'TrackingDispatch', `status = 'SENDING'`, [])),
  emq: (t: string) => oldTx(t, async (q) => ({
    // Prisma startsWith is LIKE-based; fixed prefix has no metachars,
    // so LIKE 'match-key quality:%' and starts_with agree here.
    qualityFlagged: await oldCount(q, 'TrackingDispatchEvent',
      `${WIN} AND message LIKE 'match-key quality:%'`, winParams()),
    windowedDispatches: await oldCount(q, 'TrackingDispatch', WIN, winParams()),
  })),
  quality: (t: string) => oldTx(t, async (q) => ({
    statusRows: (await q(
      `SELECT status AS key, count(*)::text AS count FROM "TrackingDispatch" ` +
        `WHERE ${WIN} GROUP BY status ORDER BY status ASC`, winParams(),
    )).map((r) => ({ key: r.key, count: Number(r.count) })),
    retriedRows: await oldCount(q, 'TrackingDispatch',
      `${WIN} AND "attemptCount" > 0`, winParams()),
    windowedDispatches: await oldCount(q, 'TrackingDispatch', WIN, winParams()),
    replayed: await oldCount(q, 'TrackingDispatchEvent',
      `${WIN} AND message = 'replay'`, winParams()),
    dedupedCaptures: await oldCount(q, 'TrackingDispatchEvent',
      `${WIN} AND message = 'capture dedup'`, winParams()),
    capturedSnapshots: await oldCount(q, 'TrackingSnapshot', WIN, winParams()),
  })),
  coverage: (t: string) => oldTx(t, async (q) => {
    const path = (f: string) => oldCount(q, 'TrackingSnapshot',
      `${WIN} AND payload #> '{customer,${f}}' IS NOT NULL`, winParams());
    return {
      email: await path('email'),
      phone: await path('phone'),
      firstName: await path('firstName'),
      lastName: await path('lastName'),
      city: await path('city'),
      state: await path('state'),
      zip: await path('zip'),
      country: await path('country'),
      ip: await oldCount(q, 'TrackingContext', `${WIN} AND ip <> ''`, winParams()),
      userAgent: await oldCount(q, 'TrackingContext',
        `${WIN} AND "userAgent" <> ''`, winParams()),
      snapshotBase: await oldCount(q, 'TrackingSnapshot', WIN, winParams()),
      contextBase: await oldCount(q, 'TrackingContext', WIN, winParams()),
    };
  }),
  dead: (t: string) => oldTx(t, (q) =>
    oldCount(q, 'TrackingOutbox', `status = 'DEAD'`, [])),
  timeline: (t: string, eventId: string) => oldTx(t, async (q) => {
    const snapshots = await q(
      `SELECT id, "eventType" FROM "TrackingSnapshot" WHERE "eventId" = $1 LIMIT 1`,
      [eventId],
    );
    const events = await q(
      `SELECT tenant_id AS "tenantId", id, "snapshotId", "eventId", "orderId", ` +
        `"ctxId", provider, "queueJobId", "fromStatus", "toStatus", attempt, message, ` +
        `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" FROM "TrackingDispatchEvent" ` +
        `WHERE "eventId" = $1 ORDER BY "createdAt" ASC, id ASC`, [eventId],
    );
    let status: unknown = null;
    if (snapshots.length > 0) {
      const outboxes = await q(
        `SELECT status FROM "TrackingOutbox" WHERE "snapshotId" = $1 LIMIT 1`,
        [snapshots[0].id],
      );
      status = outboxes.length === 0 ? null : outboxes[0].status;
    }
    return {
      eventType: snapshots.length === 0 ? null : snapshots[0].eventType,
      status,
      events,
    };
  }),
};

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet9-tracking] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(SCHEMA_SQL);
  } finally {
    await owner.end();
  }
  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  tracking = new TrackingDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('tracking monitoring aggregates golden equivalence', () => {
  it('volume A+B (bounds inclusive, AFTER excluded)', async () => {
    assertZeroDiff('volume A', await old.volume(TENANT_A),
      await tracking.volumeByEventType(TENANT_A, range));
    assertZeroDiff('volume B', await old.volume(TENANT_B),
      await tracking.volumeByEventType(TENANT_B, range));
    expect(await tracking.volumeByEventType(TENANT_A, range)).toEqual([
      { key: 'Purchase', count: 1 },
      { key: 'ViewContent', count: 2 },
    ]);
  });

  it('funnel meta/tiktok/unknown provider', async () => {
    for (const provider of ['meta', 'tiktok', 'ga4']) {
      assertZeroDiff(`funnel ${provider}`, await old.funnel(TENANT_A, provider),
        await tracking.dispatchFunnelCounts(TENANT_A, provider, range));
    }
  });

  it('retry histogram with and without range', async () => {
    assertZeroDiff('retry ranged', await old.retry(TENANT_A, true),
      await tracking.retryHistogram(TENANT_A, range));
    assertZeroDiff('retry unranged', await old.retry(TENANT_A, false),
      await tracking.retryHistogram(TENANT_A));
  });

  it('top failures ties + limit, ranged and unranged', async () => {
    assertZeroDiff('top ranged', await old.topFailures(TENANT_A, 10, true),
      await tracking.topFailures(TENANT_A, 10, range));
    assertZeroDiff('top unranged limit1', await old.topFailures(TENANT_A, 1, false),
      await tracking.topFailures(TENANT_A, 1));
  });

  it('freshness rows (dispatchedAt NOT NULL only)', async () => {
    const fresh = await tracking.freshnessRows(TENANT_A, range);
    // Repo order unspecified (Prisma findMany too); sort both sides.
    const sorted = [...fresh].sort((a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.dispatchedAt?.getTime() ?? 0) - (b.dispatchedAt?.getTime() ?? 0));
    assertZeroDiff('freshness A', await old.freshness(TENANT_A), sorted);
    expect(fresh).toHaveLength(2);
  });

  it('dedup counts incl. JSON-null fbp counting, missing fbc excluded', async () => {
    assertZeroDiff('dedup A', await old.dedup(TENANT_A),
      await tracking.dedupKeyUsageCounts(TENANT_A, range));
    expect(await tracking.dedupKeyUsageCounts(TENANT_A, range)).toEqual({
      eventIdCount: 3, externalIdCount: 3, fbpCount: 2, fbcCount: 1,
    });
    assertZeroDiff('dedup B', await old.dedup(TENANT_B),
      await tracking.dedupKeyUsageCounts(TENANT_B, range));
  });

  it('relay health counts + oldest pending tie', async () => {
    assertZeroDiff('relay A', await old.relay(TENANT_A),
      await tracking.relayHealthCounts(TENANT_A));
    expect(await tracking.relayHealthCounts(TENANT_A)).toMatchObject({
      pendingCount: 2, claimedCount: 1,
    });
  });

  it('mirror counts: browser string only, numeric source excluded', async () => {
    assertZeroDiff('mirror A', await old.mirror(TENANT_A),
      await tracking.mirrorCaptureCounts(TENANT_A, range));
    expect(await tracking.mirrorCaptureCounts(TENANT_A, range)).toEqual({
      browserOrigin: 2, total: 5,
    });
  });

  it('sending + dead counts', async () => {
    assertZeroDiff('sending A', await old.sending(TENANT_A),
      await tracking.sendingCount(TENANT_A));
    assertZeroDiff('dead A', await old.dead(TENANT_A),
      await tracking.deadCount(TENANT_A));
    expect(await tracking.deadCount(TENANT_A)).toBe(2);
    expect(await tracking.deadCount(TENANT_B)).toBe(1);
  });

  it('emq counts (prefix, AFTER excluded)', async () => {
    assertZeroDiff('emq A', await old.emq(TENANT_A),
      await tracking.emqCounts(TENANT_A, range));
    expect(await tracking.emqCounts(TENANT_A, range)).toEqual({
      qualityFlagged: 1, windowedDispatches: 5,
    });
  });

  it('quality counts', async () => {
    assertZeroDiff('quality A', await old.quality(TENANT_A),
      await tracking.qualityCounts(TENANT_A, range));
    assertZeroDiff('quality B', await old.quality(TENANT_B),
      await tracking.qualityCounts(TENANT_B, range));
  });

  it('identity coverage: JSON-null email counts, ip/ua empty+NULL excluded', async () => {
    assertZeroDiff('coverage A', await old.coverage(TENANT_A),
      await tracking.identityCoverageCounts(TENANT_A, range));
    expect(await tracking.identityCoverageCounts(TENANT_A, range)).toEqual({
      email: 2, phone: 1, firstName: 1, lastName: 0, city: 1,
      state: 0, zip: 0, country: 1, ip: 1, userAgent: 1,
      snapshotBase: 3, contextBase: 3,
    });
  });

  it('timeline A: corrupt B event row never leaks; B sees only its own', async () => {
    assertZeroDiff('timeline A', await old.timeline(TENANT_A, 'purchase_a1'),
      await tracking.timeline(TENANT_A, 'purchase_a1'));
    const a = await tracking.timeline(TENANT_A, 'purchase_a1');
    expect(a.eventType).toBe('Purchase');
    expect(a.status).toBe('SENT');
    expect(a.events.map((e) => e.id)).toEqual(['ev-a-1', 'ev-a-2']);
    expect(a.events.every((e) => e.tenantId === TENANT_A)).toBe(true);
    const b = await tracking.timeline(TENANT_B, 'purchase_a1');
    expect(b.eventType).toBeNull();
    expect(b.status).toBeNull();
    expect(b.events.map((e) => e.id)).toEqual(['ev-b-2']);
  });

  it('timeline ghost event: nulls + empty, both paths', async () => {
    assertZeroDiff('timeline ghost', await old.timeline(TENANT_A, 'ghost_1'),
      await tracking.timeline(TENANT_A, 'ghost_1'));
    expect(await tracking.timeline(TENANT_A, 'ghost_1')).toEqual({
      eventType: null, status: null, events: [],
    });
  });
});

describe('packet9 tracking tenant isolation (real RLS, ecomate_app NOBYPASSRLS)', () => {
  it('no GUC: raw ecomate_app sees 0 rows in all five tenant tables', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      for (const t of TENANT_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c }).toEqual({ table: t, count: 0 });
      }
    } finally {
      await client.end();
    }
  });

  it('catalog: RLS enabled+forced, tenant_isolation policy, guard trigger on all five', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      const r = await client.query(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [TENANT_TABLES],
      );
      expect(r.rows).toHaveLength(TENANT_TABLES.length);
      for (const row of r.rows) {
        expect(row).toMatchObject({
          relrowsecurity: true, relforcerowsecurity: true,
          owner: 'ecomate_owner',
        });
      }
      const pol = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [TENANT_TABLES],
      );
      expect(pol.rowCount).toBe(TENANT_TABLES.length);
      const trg = await client.query(
        `SELECT c.relname FROM pg_trigger tr
         JOIN pg_class c ON c.oid = tr.tgrelid
         WHERE tr.tgname = 'tenant_id_guard' AND NOT tr.tgisinternal
           AND c.relname = ANY($1::text[])`,
        [TENANT_TABLES],
      );
      expect(trg.rowCount).toBe(TENANT_TABLES.length);
    } finally {
      await client.end();
    }
  });
});
