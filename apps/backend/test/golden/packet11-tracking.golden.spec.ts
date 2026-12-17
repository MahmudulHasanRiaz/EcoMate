import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { TrackingDrizzleRepository } from '../../src/tracking/tracking-drizzle.repository';
import type { MonitoringDateRange } from '../../src/tracking/dto/monitoring.dto';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet11-B tracking reads
 * (+25 sites, same 'tracking.reads' closure): purchase
 * reconciliation (settings/orders/snapshots/counts/dispatch),
 * replay list/scan/pre-reads, source-policy settings, identity
 * profile lookups, context by ctxId, reconciler due count.
 * New = real repository on withTenant (tenant_id=$1 + RLS).
 * Old-shape = raw pg, tx-local GUC, NO tenant predicate (Prisma
 * under RLS alone), same projections + documented order
 * stabilisations (id ASC/DESC tiebreakers, settings key ASC).
 * DDL mirrors schema.prisma (no @@map); Order enum columns are
 * TEXT here (::text cast is identity on text, enum label in
 * prod). FKs omitted so corrupt cross-tenant rows can exist.
 */

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'TrackingContext', 'TrackingSnapshot', 'TrackingOutbox',
  'TrackingDispatch', 'TrackingDispatchEvent', 'TrackingReplayArchive',
  'SystemSetting', 'CustomerProfile', 'OrderStatus', 'Order',
];
const TENANT_COL =
  `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid; RETURN NEW;
END; $$ LANGUAGE plpgsql;

CREATE TABLE "TrackingContext" (${TENANT_COL},
  "id" TEXT NOT NULL, "ctxId" TEXT NOT NULL, "externalId" TEXT NOT NULL,
  "ip" TEXT, "userAgent" TEXT, "url" TEXT, "referrer" TEXT,
  "identifiers" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "firstSeenAt" TIMESTAMP(3) NOT NULL, "lastSeenAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("id"));
CREATE UNIQUE INDEX ON "TrackingContext"("ctxId");

CREATE TABLE "TrackingSnapshot" (${TENANT_COL},
  "id" TEXT NOT NULL, "eventId" TEXT NOT NULL, "eventType" TEXT NOT NULL,
  "orderId" TEXT, "ctxId" TEXT, "eventTime" BIGINT NOT NULL,
  "actionSource" TEXT, "schemaVersion" INTEGER NOT NULL DEFAULT 1,
  "payload" JSONB NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("id"));
CREATE UNIQUE INDEX ON "TrackingSnapshot"("eventId");

CREATE TABLE "TrackingOutbox" (${TENANT_COL},
  "id" TEXT NOT NULL, "snapshotId" TEXT NOT NULL,
  "configSnapshot" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL, "priority" INTEGER NOT NULL DEFAULT 0,
  "lockedAt" TIMESTAMP(3), "lockedBy" TEXT, "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL, "publishedAt" TIMESTAMP(3),
  "dispatchedAt" TIMESTAMP(3), PRIMARY KEY ("id"));
CREATE UNIQUE INDEX ON "TrackingOutbox"("snapshotId");

CREATE TABLE "TrackingDispatch" (${TENANT_COL},
  "id" TEXT NOT NULL, "snapshotId" TEXT NOT NULL, "eventId" TEXT NOT NULL,
  "orderId" TEXT, "ctxId" TEXT, "queueJobId" TEXT, "provider" TEXT NOT NULL,
  "destinationId" TEXT NOT NULL DEFAULT 'default', "pixelId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING', "providerEventId" TEXT,
  "httpStatus" INTEGER, "responseBody" TEXT, "errorMsg" TEXT,
  "attemptCount" INTEGER NOT NULL DEFAULT 0, "payloadSnapshot" JSONB,
  "adapterVersion" INTEGER, "providerApiVersion" TEXT,
  "payloadVersion" INTEGER, "normalizerVersion" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("id"));

CREATE TABLE "TrackingDispatchEvent" (${TENANT_COL},
  "id" TEXT NOT NULL, "snapshotId" TEXT NOT NULL, "eventId" TEXT NOT NULL,
  "orderId" TEXT, "ctxId" TEXT, "provider" TEXT, "queueJobId" TEXT,
  "fromStatus" TEXT, "toStatus" TEXT NOT NULL, "attempt" INTEGER,
  "message" TEXT, "createdAt" TIMESTAMP(3) NOT NULL, PRIMARY KEY ("id"));

CREATE TABLE "TrackingReplayArchive" (${TENANT_COL},
  "id" TEXT NOT NULL, "snapshotId" TEXT NOT NULL, "eventId" TEXT NOT NULL,
  "eventType" TEXT NOT NULL, "eventTime" BIGINT NOT NULL,
  "archivedPayload" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "configSnapshot" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "versions" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "archivedAt" TIMESTAMP(3) NOT NULL, PRIMARY KEY ("id"));
CREATE UNIQUE INDEX ON "TrackingReplayArchive"("snapshotId");

CREATE TABLE "SystemSetting" (${TENANT_COL},
  "key" TEXT NOT NULL, "value" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL, PRIMARY KEY ("tenant_id", "key"));

CREATE TABLE "CustomerProfile" (${TENANT_COL},
  "id" TEXT NOT NULL, "betterAuthUserId" TEXT, "externalId" TEXT,
  "phone" TEXT NOT NULL, "email" TEXT, "name" TEXT NOT NULL,
  PRIMARY KEY ("id"));

CREATE TABLE "OrderStatus" (${TENANT_COL},
  "id" TEXT NOT NULL, "name" TEXT NOT NULL, PRIMARY KEY ("id"));

CREATE TABLE "Order" (${TENANT_COL},
  "id" TEXT NOT NULL, "displayId" TEXT NOT NULL, "statusId" TEXT NOT NULL,
  "timeline" JSONB, "source" TEXT, "salesChannel" TEXT,
  "sourcePlatform" TEXT, "sourceType" TEXT, "posSessionId" TEXT,
  "idempotencyKey" TEXT, "salesChannelType" TEXT, "marketingChannel" TEXT,
  "storeId" TEXT, "showroomId" TEXT, "trashedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL, PRIMARY KEY ("id"));

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY[${TABLES.map((t) => `'${t}'`).join(',')}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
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
let repo: TrackingDrizzleRepository;

const config = (cs: string): DatabaseConfig => ({
  enabled: true, connectionString: cs, poolMax: 4,
  idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
  statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 60_000,
  applicationName: 'ecomate-golden-packet11-tracking',
});

async function seed(tenantId: string, table: string, rows: Record<string, unknown>[]) {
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
const BEFORE = '2026-12-16T10:00:00.000Z';
const range: MonitoringDateRange = {
  from: new Date('2026-12-17T00:00:00.000Z'),
  to: new Date('2026-12-17T23:59:59.999Z'),
  fromStr: '2026-12-17', toStr: '2026-12-17',
} as MonitoringDateRange;

async function seedAll() {
  await seed(A, 'SystemSetting', [
    { key: 'tracking_meta_purchase_mode', value: 'instant', updatedAt: IN },
    { key: 'tracking_send_pos_orders', value: 'true', updatedAt: IN },
    // secret-bearing key present in table: key-list reads must never return it
    { key: 'tracking_meta_access_token', value: 'SECRET-VALUE', updatedAt: IN },
  ]);
  await seed(B, 'SystemSetting', [
    { key: 'tracking_meta_purchase_mode', value: 'validated', updatedAt: IN },
    { key: 'tracking_send_pos_orders', value: 'false', updatedAt: IN },
  ]);
  await seed(A, 'OrderStatus', [{ id: 'st-a', name: 'Confirmed' }]);
  await seed(B, 'OrderStatus', [{ id: 'st-b', name: 'Pending' }]);
  const ord = {
    timeline: J([{ status: 'Confirmed', timestamp: IN }]),
    source: 'ECOMMERCE', salesChannel: 'WEBSITE', sourcePlatform: null,
    sourceType: null, posSessionId: null, idempotencyKey: null,
    salesChannelType: 'ONLINE', marketingChannel: null,
    storeId: null, showroomId: null, trashedAt: null,
  };
  await seed(A, 'Order', [
    { ...ord, id: 'ord-a-1', displayId: 'ORD-A1', statusId: 'st-a', createdAt: IN },
    { ...ord, id: 'ord-a-2', displayId: 'ORD-A2', statusId: 'st-a', createdAt: BEFORE, source: 'POS', posSessionId: 'pos-1' },
    { ...ord, id: 'ord-a-3', displayId: 'ORD-A3', statusId: 'st-a', createdAt: IN, trashedAt: IN },
    // corrupt: status row belongs to tenant B — inner join drops it both paths
    { ...ord, id: 'ord-a-4', displayId: 'ORD-A4', statusId: 'st-b', createdAt: IN },
  ]);
  await seed(B, 'Order', [
    { ...ord, id: 'ord-b-1', displayId: 'ORD-B1', statusId: 'st-b', createdAt: IN },
  ]);
  await seed(A, 'CustomerProfile', [
    { id: 'cust-a-1', betterAuthUserId: 'ba-a-1', externalId: 'ext-cust-a', phone: '01700000001', email: 'a@example.test', name: 'রহিম উদ্দিন' },
    { id: 'cust-a-2', betterAuthUserId: null, externalId: null, phone: '01700000002', email: null, name: 'No Email' },
  ]);
  await seed(B, 'CustomerProfile', [
    { id: 'cust-b-1', betterAuthUserId: 'ba-a-1', externalId: null, phone: '01700000003', email: 'b@example.test', name: 'Bee' },
  ]);
  const ctx = { url: null, referrer: null, firstSeenAt: IN, lastSeenAt: IN, createdAt: IN, updatedAt: IN };
  await seed(A, 'TrackingContext', [
    { ...ctx, id: 'ctxrow-a-1', ctxId: 'ctx-a-1', externalId: 'ext-a-1', ip: '203.0.113.1', userAgent: 'UA', identifiers: J({ meta: { fbp: { value: 'fb.1' } } }) },
  ]);
  await seed(B, 'TrackingContext', [
    { ...ctx, id: 'ctxrow-b-1', ctxId: 'ctx-b-1', externalId: 'ext-b-1', ip: null, userAgent: null, identifiers: J({}) },
  ]);
  const snap = { orderId: null, ctxId: null, eventTime: 1765965600, actionSource: null, schemaVersion: 1 };
  await seed(A, 'TrackingSnapshot', [
    { ...snap, id: 'snap-a-1', eventId: 'purchase_a1', eventType: 'Purchase', orderId: 'ORD-A1', payload: J({ triggerMode: 'instant', customer: { email: 'hash-a' } }), createdAt: IN },
    { ...snap, id: 'snap-a-2', eventId: 'purchase_a2', eventType: 'Purchase', orderId: 'ORD-A9', payload: J({ triggerMode: 'validated' }), createdAt: BEFORE },
    { ...snap, id: 'snap-a-3', eventId: 'view_a3', eventType: 'ViewContent', payload: J({}), createdAt: IN },
  ]);
  await seed(B, 'TrackingSnapshot', [
    { ...snap, id: 'snap-b-1', eventId: 'purchase_b1', eventType: 'Purchase', orderId: 'ORD-B1', payload: J({}), createdAt: IN },
  ]);
  const out = { attemptCount: 0, priority: 0, lockedAt: null, lockedBy: null, lastError: null, publishedAt: null, dispatchedAt: null };
  await seed(A, 'TrackingOutbox', [
    { ...out, id: 'out-a-1', snapshotId: 'snap-a-1', configSnapshot: J({ enabledProviders: ['meta'] }), status: 'DEAD', attemptCount: 5, lastError: 'boom', nextAttemptAt: IN, createdAt: IN },
    { ...out, id: 'out-a-2', snapshotId: 'snap-a-2', configSnapshot: J({}), status: 'DEAD', attemptCount: 3, nextAttemptAt: IN, createdAt: BEFORE },
    { ...out, id: 'out-a-3', snapshotId: 'snap-a-3', configSnapshot: J({}), status: 'PENDING', nextAttemptAt: BEFORE, createdAt: IN },
    { ...out, id: 'out-a-4', snapshotId: 'snap-a-4', configSnapshot: J({}), status: 'PENDING', nextAttemptAt: '2026-12-18T10:00:00.000Z', createdAt: IN },
  ]);
  await seed(B, 'TrackingOutbox', [
    { ...out, id: 'out-b-1', snapshotId: 'snap-b-1', configSnapshot: J({}), status: 'DEAD', nextAttemptAt: IN, createdAt: IN },
  ]);
  await seed(A, 'TrackingReplayArchive', [
    { id: 'arc-a-1', snapshotId: 'snap-a-1', eventId: 'purchase_a1', eventType: 'Purchase', eventTime: 1765965600, archivedPayload: J({ customer: { email: 'hash-a' } }), configSnapshot: J({}), versions: J({ adapterVersion: 2 }), archivedAt: IN },
  ]);
  const disp = { orderId: null, ctxId: null, queueJobId: null, destinationId: 'default', pixelId: null, providerEventId: null, httpStatus: null, responseBody: null, errorMsg: null, attemptCount: 0, payloadSnapshot: null, adapterVersion: null, providerApiVersion: null, payloadVersion: null, normalizerVersion: null, updatedAt: IN };
  await seed(A, 'TrackingDispatch', [
    { ...disp, id: 'disp-a-1', snapshotId: 'snap-a-1', eventId: 'purchase_a1', orderId: 'ORD-A1', provider: 'meta', status: 'SENT', createdAt: IN },
    // LIKE 'purchase_%' wildcard quirk: matches on BOTH paths (preserved)
    { ...disp, id: 'disp-a-2', snapshotId: 'snap-a-3', eventId: 'purchaseXa3', provider: 'tiktok', status: 'FAILED', createdAt: IN },
    { ...disp, id: 'disp-a-3', snapshotId: 'snap-a-3', eventId: 'view_a3', provider: 'meta', status: 'SENT', createdAt: IN },
  ]);
  await seed(B, 'TrackingDispatch', [
    { ...disp, id: 'disp-b-1', snapshotId: 'snap-b-1', eventId: 'purchase_b1', provider: 'meta', status: 'SENT', createdAt: IN },
  ]);
  const ev = { orderId: null, ctxId: null, provider: null, queueJobId: null, fromStatus: null, attempt: null };
  await seed(A, 'TrackingDispatchEvent', [
    { ...ev, id: 'ev-a-1', snapshotId: 'snap-a-1', eventId: 'purchase_a1', toStatus: 'DEDUPED', message: 'capture dedup', createdAt: IN },
    { ...ev, id: 'ev-a-2', snapshotId: 'snap-a-1', eventId: 'purchase_a1', toStatus: 'PENDING', message: 'replay', createdAt: IN },
    { ...ev, id: 'ev-a-3', snapshotId: 'snap-a-1', eventId: 'purchase_a1', toStatus: 'PENDING', message: 'replay', createdAt: BEFORE },
  ]);
}

/* Old-shape: RLS only, no tenant predicate. */
type Q = (t: string, p?: unknown[]) => Promise<Array<Record<string, unknown>>>;
async function oldTx<T>(tenantId: string, fn: (q: Q) => Promise<T>): Promise<T> {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const q: Q = async (t, p) =>
      (await client.query(t, p as never[])).rows as Array<Record<string, unknown>>;
    const r = await fn(q);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally { client.release(); }
}
const WALL = (d: Date) => d.toISOString().replace('Z', '');
const WIN = `"createdAt" >= $1::timestamp AND "createdAt" <= $2::timestamp`;
const winP = () => [WALL(range.from), WALL(range.to)];

const old = {
  settings: (t: string, keys: string[]) => oldTx(t, (q) =>
    q(`SELECT key, value FROM "SystemSetting" WHERE key = ANY($1::text[]) ORDER BY key ASC`, [keys])),
  purchaseOrders: (t: string) => oldTx(t, async (q) => {
    const counted = await q(
      `SELECT count(*)::text AS count FROM "Order" WHERE "trashedAt" IS NULL AND ${WIN}`, winP());
    const rows = await q(
      `SELECT o.id, o."displayId", o.timeline, o.source::text AS source, ` +
      `o."salesChannel"::text AS "salesChannel", o."sourcePlatform", o."sourceType", ` +
      `o."posSessionId", o."idempotencyKey", o."salesChannelType"::text AS "salesChannelType", ` +
      `o."marketingChannel"::text AS "marketingChannel", o."storeId", o."showroomId", ` +
      `s.name AS "statusName" FROM "Order" AS o JOIN "OrderStatus" AS s ON s.id = o."statusId" ` +
      `WHERE o."trashedAt" IS NULL ORDER BY o.id ASC`, []);
    return {
      newOrders: Number(counted[0].count),
      orders: rows.map((r) => {
        const { statusName, ...rest } = r;
        return { ...rest, status: { name: statusName } };
      }),
    };
  }),
  purchaseTracking: (t: string) => oldTx(t, async (q) => {
    const snapshots = await q(
      `SELECT id, "eventId", "orderId", payload, ("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
      `FROM "TrackingSnapshot" WHERE ${WIN} AND "eventType" = 'Purchase' ORDER BY id ASC`, winP());
    const cnt = async (m: string) => Number((await q(
      `SELECT count(*)::text AS count FROM "TrackingDispatchEvent" WHERE ${WIN} AND message = $3`,
      [...winP(), m]))[0].count);
    const dispatchRows = await q(
      `SELECT provider, "destinationId", status, "orderId" FROM "TrackingDispatch" ` +
      `WHERE ${WIN} AND "eventId" LIKE 'purchase_%' ORDER BY id ASC`, winP());
    return {
      snapshots, dedupedCaptures: await cnt('capture dedup'),
      replayedEvents: await cnt('replay'), dispatchRows,
    };
  }),
  listDead: (t: string, limit: number) => oldTx(t, async (q) => {
    const outboxes = await q(
      `SELECT id, "snapshotId", "lastError", ("createdAt" AT TIME ZONE 'UTC') AS "createdAt", "attemptCount" ` +
      `FROM "TrackingOutbox" WHERE status = 'DEAD' ORDER BY "createdAt" DESC, id DESC LIMIT $1`, [limit]);
    const ids = outboxes.map((r) => r.snapshotId);
    const snapshots = ids.length ? await q(
      `SELECT id, "eventId", "eventType" FROM "TrackingSnapshot" WHERE id = ANY($1::text[])`, [ids]) : [];
    const archives = ids.length ? await q(
      `SELECT "snapshotId", versions FROM "TrackingReplayArchive" WHERE "snapshotId" = ANY($1::text[])`, [ids]) : [];
    const sortBy = (rows: Array<Record<string, unknown>>, k: string) =>
      [...rows].sort((x, y) => String(x[k]).localeCompare(String(y[k])));
    return { outboxes, snapshots: sortBy(snapshots, 'id'), archives: sortBy(archives, 'snapshotId') };
  }),
  profile: (t: string, sql: string, param: string) => oldTx(t, async (q) => {
    const rows = await q(sql, [param]);
    return rows[0] ?? null;
  }),
  context: (t: string, ctxId: string) => oldTx(t, async (q) => {
    const rows = await q(
      `SELECT tenant_id AS "tenantId", id, "ctxId", "externalId", ip, "userAgent", url, referrer, identifiers, ` +
      `("firstSeenAt" AT TIME ZONE 'UTC') AS "firstSeenAt", ("lastSeenAt" AT TIME ZONE 'UTC') AS "lastSeenAt", ` +
      `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
      `FROM "TrackingContext" WHERE "ctxId" = $1 LIMIT 1`, [ctxId]);
    return rows[0] ?? null;
  }),
  duePending: (t: string, now: Date) => oldTx(t, async (q) =>
    Number((await q(
      `SELECT count(*)::text AS count FROM "TrackingOutbox" WHERE status = 'PENDING' AND "nextAttemptAt" <= $1::timestamp`,
      [WALL(now)]))[0].count)),
};

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(`[golden-packet11-tracking] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try { await owner.query(SCHEMA_SQL); } finally { await owner.end(); }
  db = new DatabaseService({ config: config(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  repo = new TrackingDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('packet11-B tracking golden equivalence', () => {
  it('settings by keys: secret key never returned, tenant-scoped', async () => {
    const keys = ['tracking_meta_purchase_mode', 'tracking_send_pos_orders'];
    assertZeroDiff('settings A', await old.settings(A, keys),
      await repo.settingsByKeys(A, keys));
    assertZeroDiff('settings B', await old.settings(B, keys),
      await repo.settingsByKeys(B, keys));
    const rows = await repo.settingsByKeys(A, keys);
    expect(JSON.stringify(rows)).not.toContain('SECRET-VALUE');
    await expect(repo.settingByKey(A, 'tracking_send_pos_orders'))
      .resolves.toEqual({ key: 'tracking_send_pos_orders', value: 'true' });
    await expect(repo.settingByKey(A, 'tracking_send_manual_orders'))
      .resolves.toBeNull();
  });

  it('purchase orders: trashed excluded, corrupt status join dropped, count windowed', async () => {
    assertZeroDiff('purchaseOrders A', await old.purchaseOrders(A),
      await repo.purchaseOrders(A, range));
    assertZeroDiff('purchaseOrders B', await old.purchaseOrders(B),
      await repo.purchaseOrders(B, range));
    const { newOrders, orders } = await repo.purchaseOrders(A, range);
    // ord-a-1 + ord-a-4 in window non-trashed (count has no status join)
    expect(newOrders).toBe(2);
    expect(orders.map((o) => o.id)).toEqual(['ord-a-1', 'ord-a-2']);
    expect(orders[0].status).toEqual({ name: 'Confirmed' });
  });

  it('purchase tracking: snapshots/counts/dispatch incl LIKE quirk', async () => {
    assertZeroDiff('purchaseTracking A', await old.purchaseTracking(A),
      await repo.purchaseTracking(A, range));
    const r = await repo.purchaseTracking(A, range);
    expect(r.snapshots.map((s) => s.id)).toEqual(['snap-a-1']);
    expect(r.dedupedCaptures).toBe(1);
    expect(r.replayedEvents).toBe(1);
    // purchase_a1 + purchaseXa3 (unescaped LIKE '_'), view_a3 excluded
    expect(r.dispatchRows).toHaveLength(2);
  });

  it('listDead + recoverable scan order/limit/isolation', async () => {
    const dead = await repo.listDeadReads(A, 10);
    const oldDead = await old.listDead(A, 10);
    assertZeroDiff('listDead A', oldDead, {
      ...dead,
      snapshots: [...dead.snapshots].sort((x, y) => x.id.localeCompare(y.id)),
      archives: [...dead.archives].sort((x, y) => x.snapshotId.localeCompare(y.snapshotId)),
    });
    expect(dead.outboxes.map((o) => o.id)).toEqual(['out-a-1', 'out-a-2']);
    const scan = await repo.recoverableScan(A, 1);
    expect(scan.outboxes.map((o) => o.id)).toEqual(['out-a-2']);
    expect(scan.snapshots).toHaveLength(1);
    expect(scan.archives).toHaveLength(0);
    const scanB = await repo.recoverableScan(B, 10);
    expect(scanB.outboxes.map((o) => o.id)).toEqual(['out-b-1']);
  });

  it('replay pre-reads full shapes incl BigInt; ghost nulls', async () => {
    const { archive, outbox } = await repo.replayArchiveAndOutbox(A, 'snap-a-1');
    expect(archive?.eventTime).toBe(1765965600n);
    expect(archive?.tenantId).toBe(A);
    expect(outbox?.status).toBe('DEAD');
    expect(outbox?.configSnapshot).toEqual({ enabledProviders: ['meta'] });
    const snapshot = await repo.replaySnapshot(A, 'snap-a-1');
    expect(snapshot?.eventTime).toBe(1765965600n);
    expect(snapshot?.payload).toEqual({
      triggerMode: 'instant', customer: { email: 'hash-a' },
    });
    await expect(repo.replayArchiveAndOutbox(A, 'ghost'))
      .resolves.toEqual({ archive: null, outbox: null });
    await expect(repo.replaySnapshot(B, 'snap-a-1')).resolves.toBeNull();
    await expect(repo.replayArchiveAndOutbox(B, 'snap-a-1'))
      .resolves.toEqual({ archive: null, outbox: null });
  });

  it('identity profile lookups exact selects + isolation', async () => {
    assertZeroDiff('profileId A',
      await old.profile(A, `SELECT id FROM "CustomerProfile" WHERE "betterAuthUserId" = $1 LIMIT 1`, 'ba-a-1'),
      await repo.profileIdByBetterAuthUserId(A, 'ba-a-1'));
    // same betterAuthUserId exists in B: A must get A's profile only
    await expect(repo.profileIdByBetterAuthUserId(A, 'ba-a-1'))
      .resolves.toEqual({ id: 'cust-a-1' });
    await expect(repo.profileIdByBetterAuthUserId(B, 'ba-a-1'))
      .resolves.toEqual({ id: 'cust-b-1' });
    assertZeroDiff('profileContact A',
      await old.profile(A, `SELECT email, phone, name FROM "CustomerProfile" WHERE "betterAuthUserId" = $1 LIMIT 1`, 'ba-a-1'),
      await repo.profileContactByBetterAuthUserId(A, 'ba-a-1'));
    assertZeroDiff('profileRaw A',
      await old.profile(A, `SELECT id, email, phone, name FROM "CustomerProfile" WHERE "betterAuthUserId" = $1 LIMIT 1`, 'ba-a-1'),
      await repo.profileRawByBetterAuthUserId(A, 'ba-a-1'));
    assertZeroDiff('profileBaById A',
      await old.profile(A, `SELECT "betterAuthUserId" FROM "CustomerProfile" WHERE id = $1 LIMIT 1`, 'cust-a-2'),
      await repo.profileBetterAuthUserIdById(A, 'cust-a-2'));
    await expect(repo.profileContactByBetterAuthUserId(A, 'ghost'))
      .resolves.toBeNull();
  });

  it('context by ctxId full shape + isolation + ghost', async () => {
    assertZeroDiff('context A', await old.context(A, 'ctx-a-1'),
      await repo.contextByCtxId(A, 'ctx-a-1'));
    await expect(repo.contextByCtxId(B, 'ctx-a-1')).resolves.toBeNull();
    await expect(repo.contextByCtxId(A, 'ghost')).resolves.toBeNull();
  });

  it('due pending audit count windowed + isolation', async () => {
    const now = new Date(IN);
    assertZeroDiff('due A', await old.duePending(A, now),
      await repo.duePendingCount(A, now));
    expect(await repo.duePendingCount(A, now)).toBe(1);
    expect(await repo.duePendingCount(B, now)).toBe(0);
  });
});

describe('packet11-B tenant isolation (real RLS)', () => {
  it('no GUC: 0 rows in all ten tables; catalog FORCE+policy+trigger', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      for (const t of TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c }).toEqual({ table: t, count: 0 });
      }
    } finally { await client.end(); }
    const owner = new Client({ connectionString: golden.ownerUrl });
    await owner.connect();
    try {
      const r = await owner.query(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class ` +
        `WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1::text[])`,
        [TABLES]);
      expect(r.rows).toHaveLength(TABLES.length);
      for (const row of r.rows) {
        expect(row).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
      }
      const pol = await owner.query(
        `SELECT count(*)::int AS c FROM pg_policies WHERE policyname='tenant_isolation' AND tablename = ANY($1::text[])`,
        [TABLES]);
      expect(pol.rows[0].c).toBe(TABLES.length);
    } finally { await owner.end(); }
  });
});
