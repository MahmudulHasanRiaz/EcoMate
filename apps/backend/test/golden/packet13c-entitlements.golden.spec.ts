import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { EntitlementsDrizzleRepository } from '../../src/entitlements/entitlements-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet13-C (DEC-22):
 * entitlements.reads. New path = EntitlementsDrizzleRepository on
 * withTenant (explicit tenant_id=$1 + RLS). Old-shape = the LIVE
 * Prisma queries' semantics verbatim (NO tenant predicate; RLS
 * alone under tx-local app.tenant_id GUC), with JS-side reduction
 * where Prisma reduces in JS (groupBy length, gauge/SWU row sums,
 * three breakdown counts). FKs omitted so cross-tenant traps
 * exist; enums TEXT (repo pins ::text); naive TIMESTAMP(3) UTC
 * wall time; gauge/counter DATE. No Decimal column exists in
 * this cluster (Int/BigInt counters only).
 */

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
// Dhaka December window: 2026-12-01T00+06 .. 2027-01-01T00+06.
const FROM = new Date('2026-12-01T00:00:00+06:00');
const TO = new Date('2027-01-01T00:00:00+06:00');

const TABLES: Record<string, string> = {
  Product: `"status" TEXT NOT NULL`,
  User: `"status" TEXT NOT NULL, "betterAuthUserId" TEXT`,
  Order:
    `"trashedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3), ` +
    `"storeId" TEXT, "source" TEXT`,
  Media: `"size" INTEGER NOT NULL`,
  Store: `"kind" TEXT NOT NULL, "status" TEXT NOT NULL`,
  Warehouse: `"name" TEXT`,
  LandingPage: `"slug" TEXT`,
  SyncRun: `"scope" TEXT NOT NULL, "startedAt" TIMESTAMP(3)`,
  SyncRunItem:
    `"runId" TEXT NOT NULL, "objectType" TEXT NOT NULL, ` +
    `"externalObjectId" TEXT, "productId" TEXT, ` +
    `"status" TEXT NOT NULL, "reason" TEXT`,
  TrackingDispatch: `"attemptCount" INTEGER NOT NULL, "createdAt" TIMESTAMP(3)`,
  TrackingSnapshot: `"eventType" TEXT NOT NULL, "createdAt" TIMESTAMP(3)`,
  CourierCredentialSet: `"courier" TEXT NOT NULL`,
  StorageDailyGauge: `"date" DATE NOT NULL, "bytes" BIGINT NOT NULL`,
  SwuDailyCounter:
    `"date" DATE NOT NULL, "renders" INTEGER NOT NULL, ` +
    `"missHeavy" INTEGER NOT NULL, "missMedium" INTEGER NOT NULL, ` +
    `"missLight" INTEGER NOT NULL, "apiCalls" INTEGER NOT NULL, ` +
    `"enumUnits" INTEGER NOT NULL`,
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
let repo: EntitlementsDrizzleRepository;

const config = (connectionString: string): DatabaseConfig => ({
  enabled: true,
  connectionString,
  poolMax: 4,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  statementTimeoutMs: 30_000,
  lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 60_000,
  applicationName: 'ecomate-golden-packet13c',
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

/** Old Prisma path: no tenant predicate, RLS GUC only. */
async function oldQuery(
  tenantId: string | null,
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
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

const bound = (n: number) => `($${n}::timestamptz AT TIME ZONE 'UTC')`;
async function oldCount(
  tenantId: string,
  sql: string,
  params: unknown[] = [],
): Promise<number> {
  const rows = await oldQuery(tenantId, sql, params);
  return Number(rows[0]?.count ?? 0);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet13c] mode=${golden.mode} server=${golden.serverVersion}`,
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
  repo = new EntitlementsDrizzleRepository(db);

  await seed(A, 'Product', [
    { id: 'p1', status: 'active' },
    { id: 'p2', status: 'draft' },
    { id: 'p3', status: 'archived' },
  ]);
  await seed(B, 'Product', [{ id: 'pb', status: 'active' }]);
  await seed(A, 'User', [
    { id: 'u1', status: 'active', betterAuthUserId: 'ba-1' },
    { id: 'u2', status: 'active', betterAuthUserId: null },
    { id: 'u3', status: 'inactive', betterAuthUserId: 'ba-2' },
    { id: 'u4', status: 'active', betterAuthUserId: 'ba-3' },
  ]);
  await seed(B, 'User', [
    { id: 'ub', status: 'active', betterAuthUserId: 'ba-1' },
  ]);
  // Naive UTC wall times; window = [2026-11-30 18:00, 2026-12-31 18:00).
  await seed(A, 'Order', [
    {
      id: 'o1',
      trashedAt: null,
      createdAt: '2026-11-30 18:00:00',
      storeId: null,
      source: 'ECOMMERCE',
    },
    {
      id: 'o2',
      trashedAt: null,
      createdAt: '2026-12-10 10:00:00',
      storeId: 's1',
      source: 'ECOMMERCE',
    },
    {
      id: 'o3',
      trashedAt: null,
      createdAt: '2026-12-11 10:00:00',
      storeId: null,
      source: 'POS',
    },
    {
      id: 'o4',
      trashedAt: null,
      createdAt: '2026-12-12 10:00:00',
      storeId: null,
      source: null,
    },
    {
      id: 'o5',
      trashedAt: '2026-12-13 10:00:00',
      createdAt: '2026-12-12 11:00:00',
      storeId: null,
      source: 'ECOMMERCE',
    },
    {
      id: 'o6',
      trashedAt: null,
      createdAt: '2026-11-30 17:59:59',
      storeId: null,
      source: 'ECOMMERCE',
    },
    {
      id: 'o7',
      trashedAt: null,
      createdAt: '2026-12-31 18:00:00',
      storeId: null,
      source: 'ECOMMERCE',
    },
  ]);
  await seed(B, 'Order', [
    {
      id: 'ob',
      trashedAt: null,
      createdAt: '2026-12-10 10:00:00',
      storeId: null,
      source: 'ECOMMERCE',
    },
  ]);
  await seed(A, 'Media', [
    { id: 'm1', size: 1048576 },
    { id: 'm2', size: 1 },
  ]);
  await seed(B, 'Media', [{ id: 'mb', size: 999999999 }]);
  await seed(A, 'Store', [
    { id: 'st1', kind: 'WOOCOMMERCE', status: 'CONNECTED' },
    { id: 'st2', kind: 'WOOCOMMERCE', status: 'DISCONNECTED' },
    { id: 'st3', kind: 'SHOPIFY', status: 'PENDING' },
    { id: 'st4', kind: 'NATIVE', status: 'CONNECTED' },
  ]);
  await seed(B, 'Store', [
    { id: 'stb', kind: 'WOOCOMMERCE', status: 'CONNECTED' },
  ]);
  await seed(A, 'Warehouse', [
    { id: 'w1', name: 'main' },
    { id: 'w2', name: 'showroom' },
  ]);
  await seed(B, 'Warehouse', [{ id: 'wb', name: 'b' }]);
  await seed(A, 'LandingPage', [{ id: 'l1', slug: 'x' }]);
  await seed(B, 'LandingPage', [
    { id: 'lb1', slug: 'y' },
    { id: 'lb2', slug: 'z' },
  ]);

  await seed(A, 'SyncRun', [
    { id: 'r1', scope: 'PRODUCT', startedAt: '2026-12-05 10:00:00' },
    { id: 'r2', scope: 'ORDER_INGEST', startedAt: '2026-12-05 10:00:00' },
    { id: 'r3', scope: 'STOCK', startedAt: '2026-11-01 10:00:00' },
  ]);
  await seed(B, 'SyncRun', [
    { id: 'rb', scope: 'PRODUCT', startedAt: '2026-12-05 10:00:00' },
  ]);
  const item = (
    id: string,
    over: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id,
    runId: 'r1',
    objectType: 'PRODUCT',
    externalObjectId: `ext-${id}`,
    productId: `prod-${id}`,
    status: 'SUCCESS',
    reason: 'UPDATED',
    ...over,
  });
  await seed(A, 'SyncRunItem', [
    item('i1'),
    // Duplicate dedupe tuple of i1 (retry) — counts once.
    item('i1b', { externalObjectId: 'ext-i1', productId: 'prod-i1' }),
    item('i2', { reason: null }),
    item('i3', { reason: 'IN_SYNC' }),
    item('i4', { reason: 'COOLDOWN_SUPPRESSED_X' }),
    // Underscore trap: literal prefix IN_SYNC does not match INXSYNC.
    item('i5', { reason: 'INXSYNC' }),
    item('i6', { status: 'FAILED' }),
    item('i7', { runId: 'r2' }),
    item('i8', { runId: 'r3' }),
    // Cross-tenant trap: A item pointing at B's run.
    item('i9', { runId: 'rb' }),
    item('i10', { externalObjectId: null, productId: null }),
    item('i10b', { externalObjectId: null, productId: null }),
  ]);
  await seed(B, 'SyncRunItem', [item('ib', { runId: 'rb' })]);

  await seed(A, 'TrackingDispatch', [
    { id: 'd1', attemptCount: 1, createdAt: '2026-12-05 10:00:00' },
    { id: 'd2', attemptCount: 0, createdAt: '2026-12-05 10:00:00' },
    { id: 'd3', attemptCount: 3, createdAt: '2026-11-01 10:00:00' },
  ]);
  await seed(B, 'TrackingDispatch', [
    { id: 'db', attemptCount: 1, createdAt: '2026-12-05 10:00:00' },
  ]);
  await seed(A, 'TrackingSnapshot', [
    {
      id: 'sn1',
      eventType: 'AttributionIntake',
      createdAt: '2026-12-05 10:00:00',
    },
    { id: 'sn2', eventType: 'Purchase', createdAt: '2026-12-05 10:00:00' },
  ]);
  await seed(B, 'TrackingSnapshot', [
    {
      id: 'snb',
      eventType: 'AttributionIntake',
      createdAt: '2026-12-05 10:00:00',
    },
  ]);
  await seed(A, 'CourierCredentialSet', [
    { id: 'c1', courier: 'steadfast' },
    { id: 'c2', courier: 'steadfast' },
    { id: 'c3', courier: 'pathao' },
  ]);
  await seed(B, 'CourierCredentialSet', [{ id: 'cb', courier: 'steadfast' }]);

  await seed(A, 'StorageDailyGauge', [
    { id: 'g0', date: '2026-11-30', bytes: '100' },
    { id: 'g1', date: '2026-12-01', bytes: '1073741824' },
    { id: 'g2', date: '2026-12-31', bytes: '2147483648' },
    { id: 'g3', date: '2027-01-01', bytes: '400' },
  ]);
  await seed(B, 'StorageDailyGauge', [
    { id: 'gb', date: '2026-12-01', bytes: '999' },
  ]);
  const swu = (id: string, date: string, n: number) => ({
    id,
    date,
    renders: n,
    missHeavy: n + 1,
    missMedium: n + 2,
    missLight: n + 3,
    apiCalls: n + 4,
    enumUnits: n + 5,
  });
  await seed(A, 'SwuDailyCounter', [
    swu('sw0', '2026-11-30', 1000),
    swu('sw1', '2026-12-01', 10),
    swu('sw2', '2026-12-31', 20),
    swu('sw3', '2027-01-01', 2000),
  ]);
  await seed(B, 'SwuDailyCounter', [swu('swb', '2026-12-01', 5000)]);
});

afterAll(async () => {
  await oldPool?.end().catch(() => undefined);
  await db?.onModuleDestroy?.().catch(() => undefined);
  await golden?.stop();
});

describe('packet13c entitlements golden', () => {
  it('limit counters match old RLS-only shape', async () => {
    assertZeroDiff(
      'products',
      await oldCount(
        A,
        `SELECT count(*)::text AS count FROM "Product" WHERE status <> 'draft'`,
      ),
      await repo.countProducts(A),
    );
    assertZeroDiff(
      'staff fallback',
      await oldCount(
        A,
        `SELECT count(*)::text AS count FROM "User" WHERE status::text = 'active' AND "betterAuthUserId" IS NOT NULL`,
      ),
      await repo.countStaffFallback(A),
    );
    assertZeroDiff(
      'staff by member ids',
      await oldCount(
        A,
        `SELECT count(*)::text AS count FROM "User" WHERE "betterAuthUserId" = ANY($1::text[])`,
        [['ba-1', 'ba-2', 'missing']],
      ),
      await repo.countStaffByMemberIds(A, ['ba-1', 'ba-2', 'missing']),
    );
    assertZeroDiff(
      'media bytes',
      Number(
        (
          await oldQuery(
            A,
            `SELECT COALESCE(SUM(size),0)::text AS bytes FROM "Media"`,
          )
        )[0].bytes,
      ),
      await repo.mediaBytes(A),
    );
    assertZeroDiff(
      'stores woo',
      await oldCount(
        A,
        `SELECT count(*)::text AS count FROM "Store" WHERE kind::text = 'WOOCOMMERCE' AND status::text <> 'DISCONNECTED'`,
      ),
      await repo.countStores(A, 'WOOCOMMERCE'),
    );
    assertZeroDiff(
      'warehouses',
      await oldCount(A, `SELECT count(*)::text AS count FROM "Warehouse"`),
      await repo.countWarehouses(A),
    );
    assertZeroDiff(
      'landing pages',
      await oldCount(A, `SELECT count(*)::text AS count FROM "LandingPage"`),
      await repo.countLandingPages(A),
    );
  });

  it('orders window + breakdown match three-count old shape', async () => {
    const params = [FROM.toISOString(), TO.toISOString()];
    const where = `"trashedAt" IS NULL AND "createdAt" >= ${bound(1)} AND "createdAt" < ${bound(2)}`;
    assertZeroDiff(
      'orders count',
      await oldCount(
        A,
        `SELECT count(*)::text AS count FROM "Order" WHERE ${where}`,
        params,
      ),
      await repo.countOrders(A, FROM, TO),
    );
    assertZeroDiff(
      'orders breakdown',
      {
        total: await oldCount(
          A,
          `SELECT count(*)::text AS count FROM "Order" WHERE ${where}`,
          params,
        ),
        storefront: await oldCount(
          A,
          `SELECT count(*)::text AS count FROM "Order" WHERE ${where} AND "storeId" IS NULL AND source::text = 'ECOMMERCE'`,
          params,
        ),
        imported: await oldCount(
          A,
          `SELECT count(*)::text AS count FROM "Order" WHERE ${where} AND "storeId" IS NOT NULL`,
          params,
        ),
      },
      await repo.ordersBreakdown(A, FROM, TO),
    );
    // Open-ended (Dhaka month to date) variant.
    assertZeroDiff(
      'orders open-ended',
      await oldCount(
        A,
        `SELECT count(*)::text AS count FROM "Order" WHERE "trashedAt" IS NULL AND "createdAt" >= ${bound(1)}`,
        [FROM.toISOString()],
      ),
      await repo.countOrders(A, FROM, null),
    );
  });

  it('sync operations dedupe + prefix exclusions match groupBy length', async () => {
    const scopes = [
      'PRODUCT',
      'STOCK',
      'ORDER_PUSH',
      'PUBLISH',
      'PRODUCT_IMPORT',
    ];
    // Old: Prisma groupBy returns one row per distinct tuple; the
    // service takes .length. Relation filter under RLS excludes
    // the A-item -> B-run trap (run invisible).
    const groups = await oldQuery(
      A,
      `SELECT DISTINCT i."runId", i."objectType", i."externalObjectId", i."productId" ` +
        `FROM "SyncRunItem" i JOIN "SyncRun" r ON r.id = i."runId" ` +
        `WHERE i.status::text = 'SUCCESS' AND r.scope::text = ANY($1::text[]) ` +
        `AND r."startedAt" >= ${bound(2)} AND r."startedAt" < ${bound(3)} ` +
        `AND (i.reason IS NULL OR NOT starts_with(i.reason, 'IN_SYNC')) ` +
        `AND (i.reason IS NULL OR NOT starts_with(i.reason, 'COOLDOWN_SUPPRESSED'))`,
      [scopes, FROM.toISOString(), TO.toISOString()],
    );
    const actual = await repo.countSyncOperations(
      A,
      scopes,
      ['IN_SYNC', 'COOLDOWN_SUPPRESSED'],
      FROM,
      TO,
    );
    assertZeroDiff('sync operations', groups.length, actual);
    // i1, i2, i5 (INXSYNC counts), i10 = 4.
    expect(actual).toBe(4);
  });

  it('tracked events + attribution + courier groups match', async () => {
    const params = [FROM.toISOString(), TO.toISOString()];
    assertZeroDiff(
      'dispatches',
      await oldCount(
        A,
        `SELECT count(*)::text AS count FROM "TrackingDispatch" WHERE "attemptCount" >= 1 AND "createdAt" >= ${bound(1)} AND "createdAt" < ${bound(2)}`,
        params,
      ),
      await repo.countTrackedDispatches(A, FROM, TO),
    );
    assertZeroDiff(
      'attribution',
      await oldCount(
        A,
        `SELECT count(*)::text AS count FROM "TrackingSnapshot" WHERE "eventType" = 'AttributionIntake' AND "createdAt" >= ${bound(1)} AND "createdAt" < ${bound(2)}`,
        params,
      ),
      await repo.countAttributionIntake(A, FROM, TO),
    );
    const oldGroups = (
      await oldQuery(
        A,
        `SELECT courier, count(*)::text AS count FROM "CourierCredentialSet" GROUP BY courier`,
      )
    )
      .map((r) => ({ courier: r.courier, count: Number(r.count) }))
      .sort((x, y) => String(x.courier).localeCompare(String(y.courier)));
    assertZeroDiff(
      'courier groups',
      oldGroups,
      await repo.courierGroupCounts(A),
    );
  });

  it('storage gauge + SWU aggregates match JS row reduction', async () => {
    const params = [FROM.toISOString(), TO.toISOString()];
    const gaugeRows = await oldQuery(
      A,
      `SELECT bytes::text AS bytes FROM "StorageDailyGauge" WHERE date >= ${bound(1)} AND date < ${bound(2)}`,
      params,
    );
    assertZeroDiff(
      'gauge aggregate',
      {
        gaugeDays: gaugeRows.length,
        totalBytes: gaugeRows.reduce(
          (sum, r) => sum + BigInt(r.bytes as string),
          0n,
        ),
      },
      await repo.storageGaugeAggregate(A, FROM, TO),
    );

    const swuRows = await oldQuery(
      A,
      `SELECT renders, "missHeavy", "missMedium", "missLight", "apiCalls", "enumUnits" ` +
        `FROM "SwuDailyCounter" WHERE date >= ${bound(1)} AND date < ${bound(2)}`,
      params,
    );
    const sums = {
      renders: 0,
      missHeavy: 0,
      missMedium: 0,
      missLight: 0,
      apiCalls: 0,
      enumUnits: 0,
    };
    for (const r of swuRows) {
      for (const k of Object.keys(sums) as Array<keyof typeof sums>) {
        sums[k] += Number(r[k]);
      }
    }
    assertZeroDiff('swu sums', sums, await repo.swuCounterSums(A, FROM, TO));
  });

  it('isolation: tenant B sees only B; no-tenant old path sees 0', async () => {
    expect(await repo.countProducts(B)).toBe(1);
    expect(await repo.countOrders(B, FROM, TO)).toBe(1);
    expect(await repo.mediaBytes(B)).toBe(999999999);
    const noTenant = await oldQuery(
      null,
      `SELECT count(*)::text AS count FROM "Product"`,
    );
    expect(Number(noTenant[0].count)).toBe(0);
  });
});
