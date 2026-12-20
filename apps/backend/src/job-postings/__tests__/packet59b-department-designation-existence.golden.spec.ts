import { Client, Pool } from 'pg';
import { createThrowingPrismaFake } from '../../testing/fake-prisma-client';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { JobPostingsService } from '../job-postings.service';

/**
 * Golden twin-path, packet59-B (flag OFF in prod): tenant
 * A = Prisma assertDepartmentAndDesignation (exact
 * pre-packet leg, id-only select), tenant B = Drizzle
 * 'job-postings.department-designation-existence' (Prisma
 * booby-trapped), tenant C = isolation. Department and
 * Designation `id` are global PKs, so each tenant seeds
 * its own ids; hit outcome and ghost/other-tenant outcome
 * (identical 'Department not found' / 'Designation not
 * found', department short-circuiting first) must match
 * A vs B with zero diff, and no tenant can prove
 * existence of another tenant's department/designation.
 * assertDepartmentAndDesignation is private; exercised
 * directly (packet58b precedent) — its create/update
 * callers stay pinned Prisma / 'job-postings.writes' on
 * both paths (posting/salary/slug legs never converted
 * here), and both discard the return value. No pinned
 * divergence: Prisma already selects id only.
 *
 * Run: PACKET59B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet59b-department-designation-existence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET59B_GOLDEN === '1' ? describe : describe.skip;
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
CREATE TABLE "Department" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "description" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Designation" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "level" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Designation_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "Department" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Department" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Department"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "Department"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
ALTER TABLE "Designation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Designation" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Designation"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "Designation"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "Department" TO ecomate_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "Designation" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEY = 'job-postings.department-designation-existence';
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
  return new JobPostingsService(
    boom as never,
    { canUse: () => true } as never,
    db,
    flags(true),
  );
}
const serviceA = () =>
  new JobPostingsService(
    prismaA,
    { canUse: () => true } as never,
    db,
    flags(false),
  );

const assertGate = (
  svc: JobPostingsService,
  departmentId?: string | null,
  designationId?: string | null,
) =>
  (
    svc as never as {
      assertDepartmentAndDesignation: (
        d?: string | null,
        e?: string | null,
      ) => Promise<void>;
    }
  ).assertDepartmentAndDesignation(departmentId, designationId);

const outcome = async (
  svc: JobPostingsService,
  tenantId: string,
  departmentId?: string | null,
  designationId?: string | null,
): Promise<string> => {
  try {
    await inTenant(tenantId, () =>
      assertGate(svc, departmentId, designationId),
    );
    return 'ok';
  } catch (err) {
    return `err:${(err as Error).message}`;
  }
};

async function seed(tenantId: string, suffix: string) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    await owner.query(
      `INSERT INTO "Department" (id, name, slug, description) VALUES ($1, $2, $3, 'secret-desc')`,
      [`dept-${suffix}`, `Dept ${suffix}`, `dept-${suffix}`],
    );
    await owner.query(
      `INSERT INTO "Designation" (id, name, slug, level) VALUES ($1, $2, $3, 7)`,
      [`des-${suffix}`, `Des ${suffix}`, `des-${suffix}`],
    );
  } finally {
    await owner.end().catch(() => undefined);
  }
}

describeGolden(
  'packet59-B job-postings.department-designation-existence golden',
  () => {
    beforeAll(async () => {
      golden = await bootGoldenDb();
      // eslint-disable-next-line no-console
      console.log(
        `[golden-packet59b] mode=${golden.mode} server=${golden.serverVersion}`,
      );
      const owner = new Client({ connectionString: golden.ownerUrl });
      try {
        await owner.connect();
        await owner.query(SCHEMA_SQL);
      } finally {
        await owner.end().catch(() => undefined);
      }
      await seed(TENANT_A, 'a');
      await seed(TENANT_B, 'b');
      await seed(TENANT_C, 'c');
      const config: DatabaseConfig = {
        enabled: true,
        connectionString: golden.appUrl,
        poolMax: 4,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
        statementTimeoutMs: 30_000,
        lockTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 60_000,
        applicationName: 'ecomate-golden-packet59b',
      };
      db = new DatabaseService({ config });
      const pool = new Pool({
        connectionString: golden.appUrl,
        options: `-c app.tenant_id=${TENANT_A}`,
        max: 2,
      });
      pool.on('error', () => undefined);
      pools.push(pool);
      prismaA = createThrowingPrismaFake('packet59b-department-designation-existence');
    }, 120_000);

    afterAll(async () => {
      await prismaA?.$disconnect().catch(() => undefined);
      for (const pool of pools) await pool.end().catch(() => undefined);
      await db?.onModuleDestroy();
      await golden?.stop();
    });

    it('twin parity: own hit, ghosts, short-circuit, other-tenant ids', async () => {
      // Own-tenant hit (both ids).
      expect(await outcome(serviceB(), TENANT_B, 'dept-b', 'des-b')).toBe(
        await outcome(serviceA(), TENANT_A, 'dept-a', 'des-a'),
      );
      expect(await outcome(serviceB(), TENANT_B, 'dept-b', 'des-b')).toBe('ok');
      // Ghost department short-circuits before designation.
      expect(await outcome(serviceB(), TENANT_B, 'ghost', 'ghost')).toBe(
        await outcome(serviceA(), TENANT_A, 'ghost', 'ghost'),
      );
      expect(await outcome(serviceB(), TENANT_B, 'ghost', 'des-b')).toBe(
        'err:Department not found',
      );
      // Ghost designation after a real department.
      expect(await outcome(serviceB(), TENANT_B, 'dept-b', 'ghost')).toBe(
        await outcome(serviceA(), TENANT_A, 'dept-a', 'ghost'),
      );
      expect(await outcome(serviceB(), TENANT_B, 'dept-b', 'ghost')).toBe(
        'err:Designation not found',
      );
      // Id-less gate is a no-op on both paths.
      expect(await outcome(serviceB(), TENANT_B, undefined, null)).toBe(
        await outcome(serviceA(), TENANT_A, undefined, null),
      );
      expect(await outcome(serviceB(), TENANT_B, undefined, null)).toBe('ok');
      // Other tenant's real ids read as missing on both paths.
      expect(await outcome(serviceB(), TENANT_B, 'dept-a', 'des-b')).toBe(
        await outcome(serviceA(), TENANT_A, 'dept-b', 'des-a'),
      );
      expect(await outcome(serviceB(), TENANT_B, 'dept-a', 'des-b')).toBe(
        'err:Department not found',
      );
      expect(await outcome(serviceB(), TENANT_B, 'dept-b', 'des-a')).toBe(
        'err:Designation not found',
      );
    }, 60_000);

    it('isolation: C rows invisible to B, visible to C', async () => {
      expect(await outcome(serviceB(), TENANT_B, 'dept-c', 'des-c')).toBe(
        'err:Department not found',
      );
      expect(await outcome(serviceB(), TENANT_C, 'dept-c', 'des-c')).toBe('ok');
      expect(await outcome(serviceB(), TENANT_C, 'dept-b', 'des-c')).toBe(
        'err:Department not found',
      );
      expect(await outcome(serviceB(), TENANT_C, 'dept-c', 'des-b')).toBe(
        'err:Designation not found',
      );
      // A (Prisma) likewise cannot see C.
      expect(await outcome(serviceA(), TENANT_A, 'dept-c', 'des-c')).toBe(
        'err:Department not found',
      );
    }, 60_000);
  },
);
