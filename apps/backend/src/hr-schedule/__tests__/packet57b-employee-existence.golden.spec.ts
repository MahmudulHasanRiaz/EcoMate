import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { HrScheduleService } from '../hr-schedule.service';

/**
 * Golden twin-path, packet57-B (flag OFF in prod): tenant
 * A = Prisma ensureEmployee (exact pre-packet leg, full-row
 * findFirst — hence the full scalar column set below),
 * tenant B = Drizzle 'hr-schedule.employee-existence'
 * (Prisma booby-trapped), tenant C = isolation. Employee
 * `id` is the global PK, so each tenant seeds its own id;
 * hit outcome (returned id equals the queried id) and
 * ghost/other-tenant outcome (identical 'Employee not
 * found') must match A vs B with zero diff, and no tenant
 * can prove existence of another tenant's employee.
 * ensureEmployee is private; exercised directly
 * (packet56b precedent) — its getSchedule / setSchedule /
 * getHistory callers stay pinned Prisma /
 * 'hr-schedule.reads' / 'hr-schedule.writes' on both
 * paths, and all three discard the return value (pinned
 * divergence: Drizzle { id } vs Prisma full row, internal
 * only).
 *
 * Run: PACKET57B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet57b-employee-existence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET57B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const SCHEMA_SQL = `
CREATE TYPE "EmploymentType" AS ENUM ('full_time','part_time','contract','internship');
CREATE TYPE "EmployeeStatus" AS ENUM ('active','inactive','terminated','resigned','on_leave','suspended');
CREATE TYPE "EmployeeGender" AS ENUM ('MALE','FEMALE','OTHER');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP','MACHINE','NONE');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "Employee" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "betterAuthUserId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "departmentId" TEXT,
  "designationId" TEXT,
  "accessPresetId" TEXT,
  "reportingToId" TEXT,
  "employmentType" "EmploymentType" NOT NULL DEFAULT 'full_time',
  "status" "EmployeeStatus" NOT NULL DEFAULT 'active',
  "joiningDate" TIMESTAMP(3) NOT NULL,
  "exitDate" TIMESTAMP(3),
  "salary" DECIMAL(10,2),
  "bankAccountNo" TEXT,
  "bankName" TEXT,
  "profilePictureUrl" TEXT,
  "notes" TEXT,
  "dateOfBirth" TIMESTAMP(3),
  "gender" "EmployeeGender",
  "nationality" TEXT,
  "nidNumber" TEXT,
  "presentAddress" TEXT,
  "permanentAddress" TEXT,
  "emergencyContactName" TEXT,
  "emergencyContactPhone" TEXT,
  "emergencyContactRelation" TEXT,
  "confirmationDate" TIMESTAMP(3),
  "exitReason" TEXT,
  "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "Employee" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Employee" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Employee"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "Employee"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "Employee" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEY = 'hr-schedule.employee-existence';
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
  return new HrScheduleService(boom as never, db, flags(true));
}
const serviceA = () => new HrScheduleService(prismaA, db, flags(false));

const ensure = (svc: HrScheduleService, id: string) =>
  (
    svc as never as {
      ensureEmployee: (id: string) => Promise<{ id: string }>;
    }
  ).ensureEmployee(id);

// Normalized outcome: hit proves the exact queried id came
// back; miss carries the identical message. A vs B must be
// byte-identical strings (zero diff).
const outcome = async (
  svc: HrScheduleService,
  tenantId: string,
  id: string,
): Promise<string> => {
  try {
    const row = await inTenant(tenantId, () => ensure(svc, id));
    return row.id === id ? 'ok:exact-id' : `ok:wrong-id:${row.id}`;
  } catch (err) {
    return `err:${(err as Error).message}`;
  }
};

async function seed(tenantId: string, id: string) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    await owner.query(
      `INSERT INTO "Employee" (id, "betterAuthUserId", "employeeId", "joiningDate", salary, "bankAccountNo", "nidNumber") VALUES ($1, $2, $3, '2026-01-01T00:00:00.000Z', 50000.00, 'secret-acct', 'secret-nid')`,
      [id, `central-${id}`, `code-${id}`],
    );
  } finally {
    await owner.end().catch(() => undefined);
  }
}

describeGolden('packet57-B hr-schedule.employee-existence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet57b] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seed(TENANT_A, 'emp-a');
    await seed(TENANT_B, 'emp-b');
    await seed(TENANT_C, 'emp-c');
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet57b',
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

  it('twin parity: own hit, ghost, and other-tenant id', async () => {
    // Own-tenant hit.
    expect(await outcome(serviceB(), TENANT_B, 'emp-b')).toBe(
      await outcome(serviceA(), TENANT_A, 'emp-a'),
    );
    expect(await outcome(serviceB(), TENANT_B, 'emp-b')).toBe('ok:exact-id');
    // Ghost id in both tenants.
    expect(await outcome(serviceB(), TENANT_B, 'ghost')).toBe(
      await outcome(serviceA(), TENANT_A, 'ghost'),
    );
    expect(await outcome(serviceB(), TENANT_B, 'ghost')).toBe(
      'err:Employee not found',
    );
    // Other tenant's real id reads as missing on both paths.
    expect(await outcome(serviceB(), TENANT_B, 'emp-a')).toBe(
      await outcome(serviceA(), TENANT_A, 'emp-b'),
    );
    expect(await outcome(serviceB(), TENANT_B, 'emp-a')).toBe(
      'err:Employee not found',
    );
  }, 60_000);

  it('isolation: C employee invisible to B, visible to C', async () => {
    expect(await outcome(serviceB(), TENANT_B, 'emp-c')).toBe(
      'err:Employee not found',
    );
    expect(await outcome(serviceB(), TENANT_C, 'emp-c')).toBe('ok:exact-id');
    expect(await outcome(serviceB(), TENANT_C, 'emp-b')).toBe(
      'err:Employee not found',
    );
    // A (Prisma) likewise cannot see C.
    expect(await outcome(serviceA(), TENANT_A, 'emp-c')).toBe(
      'err:Employee not found',
    );
  }, 60_000);
});
