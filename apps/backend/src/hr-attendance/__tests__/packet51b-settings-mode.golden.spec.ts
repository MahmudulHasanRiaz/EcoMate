import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { HrAttendanceService } from '../hr-attendance.service';

/**
 * Golden twin-path, packet51-B (flag OFF in prod): tenant
 * A = Prisma getSettings (exact pre-packet leg), tenant
 * B = Drizzle 'hr-attendance.settings-mode' (Prisma
 * booby-trapped), tenant C = isolation. Identical seeded
 * mode sequence (missing / APP / MACHINE / BOTH):
 * getSettings + effectiveMethod must match A vs B, and
 * each tenant's mode stays its own.
 *
 * Run: PACKET51B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet51b-settings-mode.golden --runInBand
 */
const describeGolden =
  process.env.PACKET51B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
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
CREATE TYPE "AttendanceModeSetting" AS ENUM ('APP','MACHINE','BOTH');
CREATE TABLE "AttendanceSettings" (
  ${TENANT_COL}, "id" TEXT NOT NULL DEFAULT 'global',
  "mode" "AttendanceModeSetting" NOT NULL DEFAULT 'APP',
  "updatedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AttendanceSettings_pkey" PRIMARY KEY ("tenant_id","id")
);
ALTER TABLE "AttendanceSettings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AttendanceSettings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AttendanceSettings"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "AttendanceSettings"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "AttendanceSettings" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEY = 'hr-attendance.settings-mode';
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEY }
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

function serviceB() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return new HrAttendanceService(boom as never, {} as never, db, flags(true));
}
const serviceA = () =>
  new HrAttendanceService(prismaA, {} as never, db, flags(false));

async function seed(tenantId: string, mode: string | null) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    await owner.query(
      `DELETE FROM "AttendanceSettings" WHERE tenant_id = $1`,
      [tenantId],
    );
    if (mode) {
      await owner.query(
        `INSERT INTO "AttendanceSettings" (id, mode, "updatedById") VALUES ('global', $1::"AttendanceModeSetting", 'seed')`,
        [mode],
      );
    }
  } finally {
    await owner.end().catch(() => undefined);
  }
}
const seedBoth = async (mode: string | null) => {
  await seed(TENANT_A, mode);
  await seed(TENANT_B, mode);
};

describeGolden('packet51-B hr-attendance.settings-mode golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet51b] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seed(TENANT_C, 'MACHINE');
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet51b',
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
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it.each([null, 'APP', 'MACHINE', 'BOTH'] as const)(
    'mode %s: getSettings twin parity',
    async (mode) => {
      await seedBoth(mode);
      const a = await inTenant(TENANT_A, () => serviceA().getSettings());
      const b = await inTenant(TENANT_B, () => serviceB().getSettings());
      expect(b).toEqual(a);
      expect(b).toEqual({ mode: mode ?? 'APP' });
    },
    60_000,
  );

  it('effectiveMethod twin parity under BOTH and MACHINE', async () => {
    for (const mode of ['BOTH', 'MACHINE'] as const) {
      await seedBoth(mode);
      for (const attendanceMethod of ['APP', 'MACHINE', 'NONE', null]) {
        const a = await inTenant(TENANT_A, () =>
          serviceA().effectiveMethod({ attendanceMethod }),
        );
        const b = await inTenant(TENANT_B, () =>
          serviceB().effectiveMethod({ attendanceMethod }),
        );
        expect(b).toEqual(a);
      }
    }
  }, 60_000);

  it('isolation: C=MACHINE while B missing; modes stay per-tenant', async () => {
    await seed(TENANT_B, null);
    const c = await inTenant(TENANT_C, () => serviceB().getSettings());
    expect(c).toEqual({ mode: 'MACHINE' });
    const b = await inTenant(TENANT_B, () => serviceB().getSettings());
    expect(b).toEqual({ mode: 'APP' });
    const cAccess = await inTenant(TENANT_C, () =>
      serviceB().effectiveMethod({ attendanceMethod: 'APP' }),
    );
    expect(cAccess.allowed).toBe(false);
  }, 60_000);
});
