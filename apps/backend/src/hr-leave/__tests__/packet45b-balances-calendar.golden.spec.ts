import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { HrLeaveService } from '../hr-leave.service';

/**
 * Golden twin-path, packet45-B (flag OFF in prod): tenant A =
 * Prisma, tenant B = Drizzle ('hr-leave.balances-calendar'),
 * tenant C = isolation (same shapes, prefixed ids — must never
 * leak into B). Identical seed in A/B/C; pinned: active types
 * only in createdAt order, approved-only current-year used sum
 * (Dec-31 boundary in, prev/next Jan-1 out, pending/cancelled
 * out, other employee out), zero-use type, missing employee
 * 404 both paths, calendar approved-only with employee /
 * year / month windows, startDate order, typeName join.
 *
 * Run: PACKET45B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet45b-balances-calendar.golden --runInBand
 */
const describeGolden =
  process.env.PACKET45B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const KEY = 'hr-leave.balances-calendar';
const YEAR = new Date().getFullYear();

const RLS = (table: string) => `
ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${table}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO ecomate_app;
`;

const SCHEMA_SQL = `
CREATE TYPE "EmploymentType" AS ENUM ('full_time', 'part_time', 'contract', 'internship');
CREATE TYPE "EmployeeStatus" AS ENUM ('active', 'inactive', 'terminated', 'resigned', 'on_leave', 'suspended');
CREATE TYPE "EmployeeGender" AS ENUM ('MALE', 'FEMALE', 'OTHER');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP', 'MACHINE', 'NONE');
CREATE TYPE "LeaveStatus" AS ENUM ('pending', 'approved', 'rejected', 'cancelled');
CREATE TABLE "Employee" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL,
  "betterAuthUserId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "departmentId" TEXT, "designationId" TEXT,
  "accessPresetId" TEXT, "reportingToId" TEXT,
  "employmentType" "EmploymentType" NOT NULL DEFAULT 'full_time',
  status "EmployeeStatus" NOT NULL DEFAULT 'active',
  "joiningDate" TIMESTAMP(3) NOT NULL, "exitDate" TIMESTAMP(3),
  salary DECIMAL(10,2), "bankAccountNo" TEXT, "bankName" TEXT,
  "profilePictureUrl" TEXT, notes TEXT,
  "dateOfBirth" TIMESTAMP(3), gender "EmployeeGender",
  nationality TEXT, "nidNumber" TEXT, "presentAddress" TEXT,
  "permanentAddress" TEXT, "emergencyContactName" TEXT,
  "emergencyContactPhone" TEXT, "emergencyContactRelation" TEXT,
  "confirmationDate" TIMESTAMP(3), "exitReason" TEXT,
  "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
CREATE TABLE "LeaveType" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL, name TEXT NOT NULL, code TEXT NOT NULL,
  "daysPerYear" INT NOT NULL,
  "isPaid" BOOLEAN NOT NULL DEFAULT true,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
CREATE TABLE "LeaveRequest" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL, "employeeId" TEXT NOT NULL, "typeId" TEXT NOT NULL,
  "startDate" TIMESTAMP(3) NOT NULL, "endDate" TIMESTAMP(3) NOT NULL,
  days INT NOT NULL, reason TEXT NOT NULL,
  status "LeaveStatus" NOT NULL DEFAULT 'pending',
  "decisionNote" TEXT, "approvedById" TEXT,
  "approvedAt" TIMESTAMP(3), "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
${RLS('Employee')}
${RLS('LeaveType')}
${RLS('LeaveRequest')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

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

const service = (on: boolean) => new HrLeaveService(prismaA, db, flags(on));

const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

// Same logical seed per tenant; ids prefixed per tenant so a
// cross-tenant leak is visible in the returned rows.
async function seed(tenantId: string, p: string) {
  await db.withTenant(tenantId, async (tx) => {
    for (const e of ['emp-1', 'emp-2']) {
      await tx.query(
        `INSERT INTO "Employee"
           (tenant_id, id, "betterAuthUserId", "employeeId", "joiningDate")
         VALUES ($1, $2, $3, $4, '2025-01-01 00:00:00')`,
        [tenantId, `${p}-${e}`, `${p}-auth-${e}`, `${p}-${e}`],
      );
    }
    const type = `INSERT INTO "LeaveType"
      (tenant_id, id, name, code, "daysPerYear", "isPaid", "isActive",
       "createdAt")
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;
    // Inactive type created first: excluded from balances despite order.
    await tx.query(type, [
      tenantId,
      `${p}-lt-old`,
      'Old Leave',
      'OLD',
      5,
      true,
      false,
      '2024-12-01 00:00:00',
    ]);
    await tx.query(type, [
      tenantId,
      `${p}-lt-casual`,
      'Casual Leave',
      'CASUAL',
      10,
      true,
      true,
      '2025-01-01 00:00:00',
    ]);
    await tx.query(type, [
      tenantId,
      `${p}-lt-sick`,
      'Sick Leave',
      'SICK',
      14,
      false,
      true,
      '2025-01-02 00:00:00',
    ]);
    await tx.query(type, [
      tenantId,
      `${p}-lt-earned`,
      'Earned Leave',
      'EARNED',
      20,
      true,
      true,
      '2025-01-03 00:00:00',
    ]);
    const req = `INSERT INTO "LeaveRequest"
      (tenant_id, id, "employeeId", "typeId", "startDate", "endDate",
       days, reason, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'r', $8::"LeaveStatus")`;
    const rows: Array<
      [string, string, string, string, string, number, string]
    > = [
      // emp-1 casual approved Feb (3) + Dec-31 boundary (1) => used 4.
      [
        'lr-feb',
        'emp-1',
        'lt-casual',
        `${YEAR}-02-01 00:00:00`,
        `${YEAR}-02-03 00:00:00`,
        3,
        'approved',
      ],
      [
        'lr-dec31',
        'emp-1',
        'lt-casual',
        `${YEAR}-12-31 12:00:00`,
        `${YEAR}-12-31 12:00:00`,
        1,
        'approved',
      ],
      // Out of current-year window.
      [
        'lr-next',
        'emp-1',
        'lt-casual',
        `${YEAR + 1}-01-01 00:00:00`,
        `${YEAR + 1}-01-05 00:00:00`,
        5,
        'approved',
      ],
      [
        'lr-prev',
        'emp-1',
        'lt-casual',
        `${YEAR - 1}-01-01 00:00:00`,
        `${YEAR - 1}-01-07 00:00:00`,
        7,
        'approved',
      ],
      // Not approved.
      [
        'lr-pending',
        'emp-1',
        'lt-casual',
        `${YEAR}-03-01 00:00:00`,
        `${YEAR}-03-04 00:00:00`,
        4,
        'pending',
      ],
      [
        'lr-cancelled',
        'emp-1',
        'lt-casual',
        `${YEAR}-04-01 00:00:00`,
        `${YEAR}-04-02 00:00:00`,
        2,
        'cancelled',
      ],
      // emp-1 sick approved Feb (2); inactive-type approved May.
      [
        'lr-sick',
        'emp-1',
        'lt-sick',
        `${YEAR}-02-10 00:00:00`,
        `${YEAR}-02-11 00:00:00`,
        2,
        'approved',
      ],
      [
        'lr-old',
        'emp-1',
        'lt-old',
        `${YEAR}-05-01 00:00:00`,
        `${YEAR}-05-05 00:00:00`,
        5,
        'approved',
      ],
      // Other employee, same type/month.
      [
        'lr-emp2',
        'emp-2',
        'lt-casual',
        `${YEAR}-02-05 00:00:00`,
        `${YEAR}-02-10 00:00:00`,
        6,
        'approved',
      ],
    ];
    for (const [id, emp, lt, start, end, days, status] of rows) {
      await tx.query(req, [
        tenantId,
        `${p}-${id}`,
        `${p}-${emp}`,
        `${p}-${lt}`,
        start,
        end,
        days,
        status,
      ]);
    }
  });
}

describeGolden('packet45-B balances-calendar golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet45b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      poolMax: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet45b',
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
    await seed(TENANT_C, 'c');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  const strip = (id: string) => id.replace(/^[abc]-/, '');
  const shapeBalances = (
    rows: Awaited<ReturnType<HrLeaveService['leaveBalances']>>,
  ) => rows.map((r) => ({ ...r, typeId: strip(r.typeId) }));
  const shapeCalendar = (
    rows: Awaited<ReturnType<HrLeaveService['leaveCalendar']>>,
  ) =>
    rows.map((r) => ({
      ...r,
      id: strip(r.id),
      employeeId: strip(r.employeeId),
    }));

  it('leaveBalances parity: active-only, approved current-year sum', async () => {
    const a = await inTenant(TENANT_A, () =>
      service(false).leaveBalances('a-emp-1'),
    );
    const b = await inTenant(TENANT_B, () =>
      service(true).leaveBalances('b-emp-1'),
    );
    expect(shapeBalances(b)).toEqual(shapeBalances(a));
    expect(shapeBalances(b)).toEqual([
      {
        typeId: 'lt-casual',
        typeName: 'Casual Leave',
        isPaid: true,
        entitlement: 10,
        used: 4,
        remaining: 6,
      },
      {
        typeId: 'lt-sick',
        typeName: 'Sick Leave',
        isPaid: false,
        entitlement: 14,
        used: 2,
        remaining: 12,
      },
      {
        typeId: 'lt-earned',
        typeName: 'Earned Leave',
        isPaid: true,
        entitlement: 20,
        used: 0,
        remaining: 20,
      },
    ]);
  });

  it('leaveBalances missing employee 404 parity + isolation', async () => {
    await expect(
      inTenant(TENANT_A, () => service(false).leaveBalances('a-nope')),
    ).rejects.toThrow('Employee not found');
    await expect(
      inTenant(TENANT_B, () => service(true).leaveBalances('b-nope')),
    ).rejects.toThrow('Employee not found');
    // Tenant C's employee is invisible from B.
    await expect(
      inTenant(TENANT_B, () => service(true).leaveBalances('c-emp-1')),
    ).rejects.toThrow('Employee not found');
    const c = await inTenant(TENANT_C, () =>
      service(true).leaveBalances('c-emp-1'),
    );
    expect(c.map((r) => r.typeId)).toEqual([
      'c-lt-casual',
      'c-lt-sick',
      'c-lt-earned',
    ]);
  });

  it('leaveCalendar parity: year+month window, approved-only, ordered', async () => {
    const filter = { year: YEAR, month: 2 };
    const a = await inTenant(TENANT_A, () =>
      service(false).leaveCalendar(filter),
    );
    const b = await inTenant(TENANT_B, () =>
      service(true).leaveCalendar(filter),
    );
    expect(shapeCalendar(b)).toEqual(shapeCalendar(a));
    expect(b.map((r) => r.id)).toEqual(['b-lr-feb', 'b-lr-emp2', 'b-lr-sick']);
    expect(b.map((r) => r.typeName)).toEqual([
      'Casual Leave',
      'Casual Leave',
      'Sick Leave',
    ]);
  });

  it('leaveCalendar parity: employee+year and unfiltered', async () => {
    const aYear = await inTenant(TENANT_A, () =>
      service(false).leaveCalendar({ employeeId: 'a-emp-1', year: YEAR }),
    );
    const bYear = await inTenant(TENANT_B, () =>
      service(true).leaveCalendar({ employeeId: 'b-emp-1', year: YEAR }),
    );
    expect(shapeCalendar(bYear)).toEqual(shapeCalendar(aYear));
    expect(bYear.map((r) => r.id)).toEqual([
      'b-lr-feb',
      'b-lr-sick',
      'b-lr-old',
      'b-lr-dec31',
    ]);

    const aAll = await inTenant(TENANT_A, () =>
      service(false).leaveCalendar({}),
    );
    const bAll = await inTenant(TENANT_B, () =>
      service(true).leaveCalendar({}),
    );
    expect(shapeCalendar(bAll)).toEqual(shapeCalendar(aAll));
    // Approved only: 9 seeded - pending - cancelled = 7.
    expect(bAll).toHaveLength(7);
    expect(bAll[0].id).toBe('b-lr-prev');
    expect(bAll[bAll.length - 1].id).toBe('b-lr-next');
  });

  it('leaveCalendar December boundary + isolation', async () => {
    const b = await inTenant(TENANT_B, () =>
      service(true).leaveCalendar({ year: YEAR, month: 12 }),
    );
    expect(b.map((r) => r.id)).toEqual(['b-lr-dec31']);
    // Tenant C's employee yields nothing from B; C sees only its own.
    const leak = await inTenant(TENANT_B, () =>
      service(true).leaveCalendar({ employeeId: 'c-emp-1' }),
    );
    expect(leak).toEqual([]);
    const c = await inTenant(TENANT_C, () =>
      service(true).leaveCalendar({ employeeId: 'c-emp-1', year: YEAR }),
    );
    expect(c.length).toBeGreaterThan(0);
    expect(c.every((r) => r.id.startsWith('c-'))).toBe(true);
  });
});
