import { Client, Pool } from 'pg';
import { Decimal } from '../../src/database/shared-types';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { AnalyticsDrizzleRepository } from '../../src/analytics/analytics-drizzle.repository';
import { SecurityDashboardDrizzleRepository } from '../../src/security-dashboard/services/security-dashboard-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet12-D (DEC-22):
 * analytics.reads + security-dashboard.reads. New path =
 * repositories on withTenant (explicit tenant_id=$1 + RLS).
 * Old-shape = the LIVE queries verbatim (raw unsafe SQL has NO
 * tenant predicate; Prisma aggregates likewise) under tx-local
 * app.tenant_id GUC — RLS alone, what production executes today.
 * FKs omitted so cross-tenant traps exist; enums TEXT (repo casts
 * ::text); money DECIMAL(10,2); SecurityEvent timestamps
 * TIMESTAMPTZ(6), aggregate dates DATE, naive analytics
 * timestamps TIMESTAMP(3) UTC wall time.
 * Deliberate diff (asserted, not zero-diff): trafficSources
 * numeric COUNT order vs live TEXT-alias lexicographic order.
 */

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const NOW = Date.now();
const H = 3600_000;

const TABLES: Record<string, string> = {
  Order: `"kind" TEXT, "total" DECIMAL(10,2), "trashedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3)`,
  Payment: `"orderId" TEXT, "amount" DECIMAL(10,2), "status" TEXT, "createdAt" TIMESTAMP(3)`,
  Refund: `"amount" DECIMAL(10,2), "status" TEXT, "createdAt" TIMESTAMP(3)`,
  PageView: `"source" TEXT, "sessionId" TEXT, "timestamp" TIMESTAMP(3)`,
  SecurityEvent:
    `"eventType" TEXT, "severity" TEXT, "category" TEXT, "source" TEXT, ` +
    `"timestamp" TIMESTAMPTZ(6), "actorType" TEXT, "ipAddress" TEXT, ` +
    `"userId" TEXT, "sessionId" TEXT, "browserTrustId" TEXT, "phone" TEXT, ` +
    `"trustTier" TEXT, "riskScore" INTEGER, "metadataVersion" INTEGER, ` +
    `"metadata" JSONB, "correlationId" TEXT, "parentCorrelationId" TEXT, ` +
    `"description" TEXT, "retentionOverride" BOOLEAN, "dedupKey" TEXT, ` +
    `"createdAt" TIMESTAMPTZ(6)`,
  SecurityEventHourly: `"bucket" TIMESTAMPTZ(6), "eventType" TEXT, "severity" TEXT, "category" TEXT, "count" INTEGER`,
  SecurityEventDaily: `"date" DATE, "eventType" TEXT, "severity" TEXT, "category" TEXT, "count" INTEGER`,
  SecurityBlockDaily: `"date" DATE, "blockSource" TEXT, "targetType" TEXT, "count" INTEGER`,
  SecurityRetentionPolicy: `"category" TEXT, "severity" TEXT, "retentionDays" INTEGER, "criticalRetentionDays" INTEGER`,
  BlockedIp: `"isActive" BOOLEAN`,
  BlockedPhone: `"isActive" BOOLEAN`,
};

function schemaSql(): string {
  const tables = Object.entries(TABLES)
    .map(
      ([name, defs]) =>
        `CREATE TABLE "${name}" ("tenant_id" UUID NOT NULL DEFAULT ` +
        `(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, ` +
        `"id" TEXT NOT NULL, ${defs}, CONSTRAINT "${name}_pkey" PRIMARY KEY ("id"));`,
    )
    .join('\n');
  const names = Object.keys(TABLES)
    .map((n) => `'${n}'`)
    .join(',');
  return `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
${tables}
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${names}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;
}

let golden: GoldenDb;
let db: DatabaseService;
let oldPool: Pool;
let analytics: AnalyticsDrizzleRepository;
let security: SecurityDashboardDrizzleRepository;

const config = (connectionString: string): DatabaseConfig => ({
  enabled: true,
  connectionString,
  poolMax: 4,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  statementTimeoutMs: 30_000,
  lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 60_000,
  applicationName: 'ecomate-golden-packet12d',
});

async function seed(
  tenantId: string,
  table: string,
  rows: Record<string, unknown>[],
) {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) => row[c]),
      );
    }
  });
}

async function oldQuery(
  tenantId: string | null,
  sql: string,
  params: unknown[] = [],
) {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    if (tenantId)
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
        tenantId,
      ]);
    const res = await client.query(sql, params as never[]);
    await client.query('COMMIT');
    return res.rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const ev = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  eventType: 'login_failed',
  severity: 'HIGH',
  category: 'AUTH',
  source: 'adaptive_rate_limiter',
  timestamp: new Date(NOW - 30 * 60_000),
  actorType: 'IP',
  ipAddress: '1.2.3.4',
  userId: null,
  sessionId: null,
  browserTrustId: null,
  phone: null,
  trustTier: 'UNKNOWN',
  riskScore: 80,
  metadataVersion: 1,
  metadata: JSON.stringify({ ua: 'test' }),
  correlationId: 'corr-1',
  parentCorrelationId: null,
  description: 'failed login',
  retentionOverride: false,
  dedupKey: `dk-${id}`,
  createdAt: new Date(NOW - 30 * 60_000),
  ...over,
});

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet12d] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(schemaSql());
  } finally {
    await owner.end();
  }
  db = new DatabaseService({ config: config(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  analytics = new AnalyticsDrizzleRepository(db);
  security = new SecurityDashboardDrizzleRepository(db);

  // Analytics A: 2 SALE (1 trashed), 1 RETURN; payments PAID/PENDING,
  // cross-tenant trap payment (A payment -> B order, B payment -> A order).
  await seed(A, 'Order', [
    {
      id: 'o-a1',
      kind: 'SALE',
      total: '1000.50',
      trashedAt: null,
      createdAt: '2026-11-25 10:00:00',
    },
    {
      id: 'o-a2',
      kind: 'SALE',
      total: '500.00',
      trashedAt: '2026-11-26 10:00:00',
      createdAt: '2026-11-25 11:00:00',
    },
    {
      id: 'o-a3',
      kind: 'RETURN',
      total: '200.00',
      trashedAt: null,
      createdAt: '2026-11-25 12:00:00',
    },
  ]);
  await seed(B, 'Order', [
    {
      id: 'o-b1',
      kind: 'SALE',
      total: '9999.00',
      trashedAt: null,
      createdAt: '2026-11-25 10:00:00',
    },
  ]);
  await seed(A, 'Payment', [
    {
      id: 'p-a1',
      orderId: 'o-a1',
      amount: '1000.50',
      status: 'PAID',
      createdAt: '2026-11-25 19:30:00',
    },
    {
      id: 'p-a2',
      orderId: 'o-a3',
      amount: '200.00',
      status: 'PAID',
      createdAt: '2026-11-25 12:30:00',
    },
    {
      id: 'p-a3',
      orderId: 'o-a1',
      amount: '50.00',
      status: 'PENDING',
      createdAt: '2026-11-25 13:00:00',
    },
    {
      id: 'p-a4',
      orderId: 'o-b1',
      amount: '777.00',
      status: 'PAID',
      createdAt: '2026-11-25 14:00:00',
    },
  ]);
  await seed(B, 'Payment', [
    {
      id: 'p-b1',
      orderId: 'o-a1',
      amount: '888.00',
      status: 'PAID',
      createdAt: '2026-11-25 15:00:00',
    },
    {
      id: 'p-b2',
      orderId: 'o-b1',
      amount: '9999.00',
      status: 'PAID',
      createdAt: '2026-11-25 10:30:00',
    },
  ]);
  await seed(A, 'Refund', [
    {
      id: 'r-a1',
      amount: '100.25',
      status: 'completed',
      createdAt: '2026-11-25 16:00:00',
    },
    {
      id: 'r-a2',
      amount: '40.00',
      status: 'pending',
      createdAt: '2026-11-25 17:00:00',
    },
  ]);
  await seed(B, 'Refund', [
    {
      id: 'r-b1',
      amount: '555.00',
      status: 'completed',
      createdAt: '2026-11-25 16:00:00',
    },
  ]);
  // PageView A: direct x10 (sessions s1 x2, s2..s9), facebook x9, null source x1 null session
  const pv: Record<string, unknown>[] = [];
  for (let i = 0; i < 10; i++)
    pv.push({
      id: `pv-d${i}`,
      source: 'direct',
      sessionId: i === 0 ? 's1' : `s${i}`,
      timestamp: '2026-11-25 10:00:00',
    });
  pv[1].sessionId = 's1';
  for (let i = 0; i < 9; i++)
    pv.push({
      id: `pv-f${i}`,
      source: 'facebook',
      sessionId: `f${i}`,
      timestamp: '2026-11-25 11:00:00',
    });
  pv.push({
    id: 'pv-n0',
    source: null,
    sessionId: null,
    timestamp: '2026-11-25 12:00:00',
  });
  await seed(A, 'PageView', pv);
  await seed(B, 'PageView', [
    {
      id: 'pv-b0',
      source: 'direct',
      sessionId: 'sb',
      timestamp: '2026-11-25 10:00:00',
    },
  ]);

  // Security A events: recent critical, auto_block, old, correlation child
  await seed(A, 'SecurityEvent', [
    ev('e-a1'),
    ev('e-a2', {
      severity: 'CRITICAL',
      timestamp: new Date(NOW - 2 * H),
      createdAt: new Date(NOW - 2 * H),
      ipAddress: '5.6.7.8',
    }),
    ev('e-a3', {
      eventType: 'auto_block_created',
      category: 'BLOCK',
      timestamp: new Date(NOW - 3 * H),
      createdAt: new Date(NOW - 3 * H),
    }),
    ev('e-a4', {
      timestamp: new Date(NOW - 48 * H),
      createdAt: new Date(NOW - 48 * H),
      correlationId: null,
      parentCorrelationId: 'corr-1',
    }),
    ev('e-a5', {
      actorType: 'USER',
      ipAddress: null,
      userId: 'user-9',
      timestamp: new Date(NOW - 10 * 60_000),
      createdAt: new Date(NOW - 10 * 60_000),
    }),
  ]);
  await seed(B, 'SecurityEvent', [ev('e-b1', { severity: 'CRITICAL' })]);
  await seed(A, 'BlockedIp', [
    { id: 'bi-a1', isActive: true },
    { id: 'bi-a2', isActive: false },
  ]);
  await seed(A, 'BlockedPhone', [{ id: 'bp-a1', isActive: true }]);
  await seed(B, 'BlockedIp', [{ id: 'bi-b1', isActive: true }]);
  const today = new Date(NOW).toISOString().slice(0, 10);
  await seed(A, 'SecurityEventDaily', [
    {
      id: 'd-a1',
      date: today,
      eventType: 'login_failed',
      severity: 'HIGH',
      category: 'AUTH',
      count: 42,
    },
    {
      id: 'd-a2',
      date: today,
      eventType: 'auto_block_created',
      severity: 'HIGH',
      category: 'BLOCK',
      count: 3,
    },
  ]);
  await seed(B, 'SecurityEventDaily', [
    {
      id: 'd-b1',
      date: today,
      eventType: 'login_failed',
      severity: 'HIGH',
      category: 'AUTH',
      count: 999,
    },
  ]);
  await seed(A, 'SecurityEventHourly', [
    {
      id: 'h-a1',
      bucket: new Date(NOW - H),
      eventType: 'login_failed',
      severity: 'HIGH',
      category: 'AUTH',
      count: 5,
    },
  ]);
  await seed(A, 'SecurityBlockDaily', [
    {
      id: 'bd-a1',
      date: today,
      blockSource: 'auto',
      targetType: 'ip',
      count: 4,
    },
    {
      id: 'bd-a2',
      date: today,
      blockSource: 'manual',
      targetType: 'phone',
      count: 2,
    },
  ]);
  await seed(A, 'SecurityRetentionPolicy', [
    {
      id: 'rp-a1',
      category: 'AUTH',
      severity: 'HIGH',
      retentionDays: 30,
      criticalRetentionDays: 90,
    },
  ]);
  await seed(B, 'SecurityRetentionPolicy', [
    {
      id: 'rp-b1',
      category: 'AUTH',
      severity: 'HIGH',
      retentionDays: 7,
      criticalRetentionDays: null,
    },
  ]);
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('analytics.reads golden', () => {
  const start = new Date('2026-11-24T18:00:00.000Z');
  const end = new Date('2026-11-26T17:59:59.999Z');

  it('salesAggregates zero-diff vs Prisma-shape aggregates, traps excluded', async () => {
    const got = await analytics.salesAggregates(A, start, end);
    const dec = (v: unknown) =>
      v == null ? null : new Decimal(v as string);
    const [o] = await oldQuery(
      A,
      `SELECT COUNT(*)::text AS count, SUM(total)::text AS total FROM "Order" WHERE "trashedAt" IS NULL AND kind = 'SALE' AND "createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC') AND "createdAt" <= ($2::timestamptz AT TIME ZONE 'UTC')`,
      [start, end],
    );
    const [p] = await oldQuery(
      A,
      `SELECT SUM(p.amount)::text AS amount FROM "Payment" p JOIN "Order" o ON o.id = p."orderId" WHERE p.status = 'PAID' AND o.kind = 'SALE' AND p."createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC') AND p."createdAt" <= ($2::timestamptz AT TIME ZONE 'UTC')`,
      [start, end],
    );
    const [r] = await oldQuery(
      A,
      `SELECT SUM(amount)::text AS amount FROM "Refund" WHERE status = 'completed' AND "createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC') AND "createdAt" <= ($2::timestamptz AT TIME ZONE 'UTC')`,
      [start, end],
    );
    assertZeroDiff(
      'salesAggregates',
      {
        orderAgg: { _count: Number(o.count), _sum: { total: dec(o.total) } },
        revenueAgg: { _sum: { amount: dec(p.amount) } },
        refundAgg: { _sum: { amount: dec(r.amount) } },
      },
      got,
    );
    expect(got.orderAgg._count).toBe(1);
    expect(got.revenueAgg._sum.amount!.toString()).toBe('1000.5');
    expect(got.refundAgg._sum.amount!.toString()).toBe('100.25');
  });

  it('revenueTrend zero-diff vs live raw SQL (Dhaka bucket, no tenant predicate)', async () => {
    const got = await analytics.revenueTrend(A, start, end);
    const old = await oldQuery(
      A,
      `SELECT ((p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date::text AS date, SUM(p.amount)::text AS revenue FROM "Payment" p JOIN "Order" o ON o.id = p."orderId" WHERE p.status = 'PAID' AND o.kind = 'SALE' AND ($1::timestamptz IS NULL OR (p."createdAt" AT TIME ZONE 'UTC') >= $1) AND ($2::timestamptz IS NULL OR (p."createdAt" AT TIME ZONE 'UTC') <= $2) GROUP BY ((p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date ORDER BY date ASC`,
      [start, end],
    );
    assertZeroDiff('revenueTrend', old, got);
    // 19:30 UTC = 01:30 Dhaka next day
    expect(got).toEqual([{ date: '2026-11-26', revenue: '1000.50' }]);
  });

  it('marketingKpi zero-diff vs live raw SQL', async () => {
    const got = await analytics.marketingKpi(A, start, end);
    const old = await oldQuery(
      A,
      `SELECT COALESCE(SUM(cnt), 0)::text AS "pageViews", COUNT(*) FILTER (WHERE "sessionId" IS NOT NULL)::text AS "uniqueVisitors", COUNT(*) FILTER (WHERE "sessionId" IS NOT NULL)::text AS sessions, COUNT(*) FILTER (WHERE "sessionId" IS NOT NULL AND cnt = 1)::text AS "bounceSessions" FROM (SELECT "sessionId", COUNT(*) AS cnt FROM "PageView" WHERE ($1::timestamptz IS NULL OR "timestamp" >= ($1::timestamptz AT TIME ZONE 'UTC')) AND ($2::timestamptz IS NULL OR "timestamp" <= ($2::timestamptz AT TIME ZONE 'UTC')) GROUP BY "sessionId") per_session`,
      [start, end],
    );
    assertZeroDiff('marketingKpi', old, got);
    expect(got[0].pageViews).toBe('20');
  });

  it('trafficSources: same numbers, numeric order (live TEXT order is lexicographic)', async () => {
    const got = await analytics.trafficSources(A, start, end);
    // NULL-source group coalesces to a second 'direct' row (live shape).
    expect(got).toEqual([
      { source: 'direct', visits: '10' },
      { source: 'facebook', visits: '9' },
      { source: 'direct', visits: '1' },
    ]);
    const old = await oldQuery(
      A,
      `SELECT COALESCE("source", 'direct') AS source, COUNT(*)::text AS visits FROM "PageView" WHERE ($1::timestamptz IS NULL OR ("timestamp" AT TIME ZONE 'UTC') >= $1) AND ($2::timestamptz IS NULL OR ("timestamp" AT TIME ZONE 'UTC') <= $2) GROUP BY "source" ORDER BY visits DESC`,
      [start, end],
    );
    // Live bug pinned: '9' > '11' as text, facebook first today.
    expect(old[0].source).toBe('facebook');
    expect([...old].sort((x, y) => x.source.localeCompare(y.source))).toEqual(
      [...got].sort((x, y) => x.source.localeCompare(y.source)),
    );
  });

  it('isolation: B aggregates see only B; empty range null sums', async () => {
    const b = await analytics.salesAggregates(B, start, end);
    expect(b.orderAgg._count).toBe(1);
    expect(b.revenueAgg._sum.amount!.toString()).toBe('9999');
    const empty = await analytics.salesAggregates(
      A,
      new Date('2030-01-01T00:00:00Z'),
      null,
    );
    expect(empty.orderAgg).toEqual({ _count: 0, _sum: { total: null } });
    expect(empty.revenueAgg._sum.amount).toBeNull();
  });
});

describe('security-dashboard.reads golden', () => {
  it('summary counts + top type, B invisible', async () => {
    const got = await security.summary(
      A,
      new Date(NOW - H),
      new Date(NOW - 24 * H),
    );
    expect(got).toEqual({
      totalEvents1h: 2,
      totalEvents24h: 4,
      activeBlocks: 2,
      autoBlocks24h: 1,
      criticalEvents24h: 1,
      topEventType: { eventType: 'login_failed', count: 42 },
    });
  });

  it('timeline page+total+filter+cursor, isolation', async () => {
    const page = await security.timeline(A, 2);
    expect(page.total).toBe(5);
    expect(page.events.map((e: any) => e.id)).toEqual(['e-a5', 'e-a1', 'e-a2']);
    const filtered = await security.timeline(A, 50, undefined, {
      severity: 'CRITICAL',
    });
    expect(filtered.events.map((e: any) => e.id)).toEqual(['e-a2']);
    expect(filtered.total).toBe(1);
    const afterCursor = await security.timeline(A, 50, 'e-a1');
    expect(afterCursor.events.map((e: any) => e.id)).toEqual([
      'e-a2',
      'e-a3',
      'e-a4',
    ]);
    const foreignCursor = await security.timeline(A, 50, 'e-b1');
    expect(foreignCursor.total).toBe(5);
  });

  it('trends hourly/daily + blockActivity date shapes', async () => {
    const from = new Date(NOW - 24 * H);
    const to = new Date(NOW + H);
    const hourly = await security.trends(A, 'hourly', from, to);
    expect(hourly).toHaveLength(1);
    expect(hourly[0].count).toBe(5);
    expect(hourly[0].bucket).toBeInstanceOf(Date);
    const daily = await security.trends(A, 'daily', from, to);
    expect(daily.map((d: any) => d.count)).toEqual([3, 42]);
    expect((daily[0].bucket as Date).toISOString()).toMatch(/T00:00:00\.000Z$/);
    const blocks = await security.blockActivity(A, from, to);
    expect(
      blocks.map((b: any) => [b.blockSource, b.targetType, b.count]),
    ).toEqual([
      ['auto', 'ip', 4],
      ['manual', 'phone', 2],
    ]);
  });

  it('topOffenders zero-diff vs live raw SQL (+tenant predicate)', async () => {
    const since = new Date(NOW - 24 * H);
    const got = await security.topOffenders(A, since, 10, null);
    const old = await oldQuery(
      A,
      `SELECT "actorType"::text as "actorType", COALESCE("ipAddress", "userId", 'unknown') as "actorId", COUNT(*)::int as count, MAX("timestamp")::text as "lastSeen" FROM "SecurityEvent" WHERE "timestamp" >= $1 AND ("ipAddress" IS NOT NULL OR "userId" IS NOT NULL) GROUP BY "actorType", COALESCE("ipAddress", "userId", 'unknown') ORDER BY count DESC LIMIT $2`,
      [since, 10],
    );
    const byActor = (rows: any[]) =>
      [...rows].sort((x, y) =>
        `${x.actorType}${x.actorId}`.localeCompare(
          `${y.actorType}${y.actorId}`,
        ),
      );
    assertZeroDiff('topOffenders', byActor(old), byActor(got));
    expect(got[0]).toMatchObject({
      actorType: 'IP',
      actorId: '1.2.3.4',
      count: 2,
    });
    const usersOnly = await security.topOffenders(A, since, 10, 'USER');
    expect(usersOnly).toHaveLength(1);
    expect(usersOnly[0].actorId).toBe('user-9');
  });

  it('eventDetail/correlation/retention + cross-tenant null', async () => {
    const detail: any = await security.eventDetail(A, 'e-a1');
    expect(detail.id).toBe('e-a1');
    expect(detail.metadata).toEqual({ ua: 'test' });
    expect(detail).not.toHaveProperty('dedupKey');
    expect(await security.eventDetail(A, 'e-b1')).toBeNull();
    const chain = await security.correlationChain(A, 'corr-1');
    expect(chain.map((e: any) => e.id)).toEqual([
      'e-a4',
      'e-a3',
      'e-a2',
      'e-a1',
      'e-a5',
    ]);
    const policies = await security.retentionConfig(A);
    expect(policies).toEqual([
      {
        id: 'rp-a1',
        category: 'AUTH',
        severity: 'HIGH',
        retentionDays: 30,
        criticalRetentionDays: 90,
      },
    ]);
  });

  it('no-GUC old-shape reads zero rows (RLS floor)', async () => {
    const rows = await oldQuery(
      null,
      `SELECT COUNT(*)::text AS c FROM "SecurityEvent"`,
    );
    expect(rows[0].c).toBe('0');
    const pv = await oldQuery(
      null,
      `SELECT COUNT(*)::text AS c FROM "PageView"`,
    );
    expect(pv[0].c).toBe('0');
  });
});
