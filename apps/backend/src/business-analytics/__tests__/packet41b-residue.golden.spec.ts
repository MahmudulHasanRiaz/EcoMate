import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { AnalyticsDailyRollupRefreshService } from '../rollups/rollup-refresh.service';

/**
 * Golden twin-path, packet41-B (flag OFF in prod): tenant A =
 * Prisma, tenant B = Drizzle
 * ('business-analytics.rollup-coverage'), tenant C = isolation,
 * tenant D = empty. Pinned: coverageReport explicit range
 * (missing days, dup-date groupBy, out-of-range latest),
 * default fromDay via earliestOrderDay (trashed/RETURN orders
 * excluded, revenueDate vs createdAt min, Dhaka day), empty
 * tenant nulls, cross-tenant invisibility (the Prisma
 * aggregate had no where — RLS only).
 *
 * Run: PACKET41B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet41b-residue.golden --runInBand
 */
const describeGolden =
  process.env.PACKET41B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_D = '44444444-4444-4444-8444-444444444444';
const KEYS = ['business-analytics.rollup-coverage'];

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
CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE');
CREATE TABLE "Order" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY, kind "OrderKind" NOT NULL DEFAULT 'SALE', "trashedAt" TIMESTAMP(3), "revenueDate" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "AnalyticsDailyRollup" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY, date DATE NOT NULL, status TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'UNKNOWN');
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Order','AnalyticsDailyRollup'] LOOP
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

function service(on: boolean) {
  return new AnalyticsDailyRollupRefreshService(
    prismaA,
    undefined,
    undefined,
    db,
    flags(on),
  );
}

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    const ord = `INSERT INTO "Order" (tenant_id,id,kind,"trashedAt","revenueDate","createdAt") VALUES ($1,$2,$3::"OrderKind",$4,$5,$6)`;
    // Earliest SALE: createdAt 2026-01-02T10:00 wall-UTC.
    await q(ord, [tenantId, `o1-${sfx}`, 'SALE', null, '2026-01-03 20:00:00', '2026-01-02 10:00:00']);
    await q(ord, [tenantId, `o2-${sfx}`, 'SALE', null, null, '2026-01-06 10:00:00']);
    // Excluded: trashed + RETURN, both earlier.
    await q(ord, [tenantId, `o3-${sfx}`, 'SALE', '2025-12-02 00:00:00', '2025-12-01 00:00:00', '2025-12-01 00:00:00']);
    await q(ord, [tenantId, `o4-${sfx}`, 'RETURN', null, '2025-11-01 00:00:00', '2025-11-01 00:00:00']);
    const roll = `INSERT INTO "AnalyticsDailyRollup" (tenant_id,id,date,status) VALUES ($1,$2,$3::date,$4)`;
    await q(roll, [tenantId, `r1-${sfx}`, '2026-01-02', 'Delivered']);
    await q(roll, [tenantId, `r2-${sfx}`, '2026-01-02', 'Shipping']);
    await q(roll, [tenantId, `r3-${sfx}`, '2026-01-04', 'Delivered']);
    await q(roll, [tenantId, `r4-${sfx}`, '2026-01-10', 'Delivered']);
  });
}

describeGolden('packet41-B residue golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet41b] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet41b',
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
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
    // C: different, earlier data — must never leak into B.
    await db.withTenant(TENANT_C, async (tx) => {
      await tx.query(
        `INSERT INTO "AnalyticsDailyRollup" (tenant_id,id,date,status) VALUES ($1,'r1-c','2025-06-15'::date,'Delivered')`,
        [TENANT_C],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('coverage explicit range parity', async () => {
    const a = await service(false).coverageReport(TENANT_A, {
      fromDay: '2026-01-01',
      toDay: '2026-01-05',
    });
    const b = await service(true).coverageReport(TENANT_B, {
      fromDay: '2026-01-01',
      toDay: '2026-01-05',
    });
    expect({ ...b, tenantId: 'x' }).toEqual({ ...a, tenantId: 'x' });
    expect(a.missingDays).toEqual(['2026-01-01', '2026-01-03', '2026-01-05']);
    expect(a.daysWithRows).toBe(2);
    expect(a.totalRows).toBe(4);
    expect(a.earliestRollupDay).toBe('2026-01-02');
    expect(a.latestRollupDay).toBe('2026-01-10');
    expect(a.fullyCovered).toBe(false);
  });

  it('default fromDay parity via earliestOrderDay', async () => {
    const a = await service(false).coverageReport(TENANT_A, {
      toDay: '2026-01-05',
    });
    const b = await service(true).coverageReport(TENANT_B, {
      toDay: '2026-01-05',
    });
    expect({ ...b, tenantId: 'x' }).toEqual({ ...a, tenantId: 'x' });
    // min(createdAt)=2026-01-02T10:00Z -> Dhaka 2026-01-02.
    expect(a.fromDay).toBe('2026-01-02');
  });

  it('isolation + empty tenant', async () => {
    const c = await service(true).coverageReport(TENANT_C, {
      fromDay: '2026-01-01',
      toDay: '2026-01-05',
    });
    expect(c.totalRows).toBe(1);
    expect(c.earliestRollupDay).toBe('2025-06-15');
    expect(c.daysWithRows).toBe(0);
    const d = await service(true).coverageReport(TENANT_D, {
      toDay: '2026-01-05',
    });
    expect(d.fromDay).toBe('2026-01-05');
    expect(d.totalRows).toBe(0);
    expect(d.earliestRollupDay).toBeNull();
    expect(d.latestRollupDay).toBeNull();
    expect(d.missingDays).toEqual(['2026-01-05']);
  });
});
