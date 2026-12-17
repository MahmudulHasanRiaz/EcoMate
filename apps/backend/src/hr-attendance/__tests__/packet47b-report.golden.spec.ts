import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { HrAttendanceService } from '../hr-attendance.service';

/**
 * Golden twin-path, packet47-B (flag OFF in prod): tenant A =
 * Prisma, tenant B = Drizzle ('hr-attendance.report'), tenant C
 * = isolation (same shapes, prefixed ids — must never leak into
 * B; plus a corrupt cross-tenant session row pointing at B's
 * day, DEC-29 class). Identical seed in A/B/C; pinned: present/
 * absent/leave/weekly-off derivation, NULL shift metrics ignored
 * in totals but null in rows, open-session missingCheckout,
 * leave clipping at range edges + sub-day leave cursor,
 * weekly-off effective window, pending leave / out-of-range /
 * other-employee exclusion, empty employee, missing-employee
 * 404 (incl. before invalid-date BadRequest).
 *
 * Run: PACKET47B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet47b-report.golden --runInBand
 */
const describeGolden =
  process.env.PACKET47B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const KEY = 'hr-attendance.report';

const RLS = (table: string) => `
ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${table}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO ecomate_app;
`;

const SCHEMA_SQL = `
CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT','ABSENT','LATE','HALF_DAY','ON_LEAVE','WEEKLY_OFF');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP','MACHINE','NONE');
CREATE TYPE "AttendanceSessionSource" AS ENUM ('APP','MACHINE','ADMIN');
CREATE TYPE "EmploymentType" AS ENUM ('full_time', 'part_time', 'contract', 'internship');
CREATE TYPE "EmployeeStatus" AS ENUM ('active', 'inactive', 'terminated', 'resigned', 'on_leave', 'suspended');
CREATE TYPE "EmployeeGender" AS ENUM ('MALE', 'FEMALE', 'OTHER');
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
CREATE TABLE "AttendanceDay" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  date DATE NOT NULL,
  status "AttendanceStatus" NOT NULL,
  "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
  "workedMinutes" INT, "breakMinutes" INT,
  "scheduledMinutes" INT, "overtimeMinutes" INT,
  "lateMinutes" INT, "earlyLeaveMinutes" INT,
  "outsideShift" BOOLEAN NOT NULL DEFAULT false,
  note TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
CREATE TABLE "AttendanceSession" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL,
  "dayId" TEXT NOT NULL,
  source "AttendanceSessionSource" NOT NULL DEFAULT 'APP',
  "deviceId" TEXT,
  "checkInAt" TIMESTAMP(3) NOT NULL,
  "checkOutAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
CREATE TABLE "AttendanceBreak" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL,
  "endedAt" TIMESTAMP(3),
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
CREATE TABLE "WeeklyOff" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "dayOfWeek" INT NOT NULL,
  "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "effectiveTo" TIMESTAMP(3),
  "createdById" TEXT, note TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
${RLS('Employee')}
${RLS('AttendanceDay')}
${RLS('AttendanceSession')}
${RLS('AttendanceBreak')}
${RLS('LeaveRequest')}
${RLS('WeeklyOff')}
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

const service = (on: boolean) =>
  new HrAttendanceService(prismaA, {} as never, db, flags(on));

const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

// Same logical seed per tenant; ids prefixed per tenant so a
// cross-tenant leak changes the rollup. Range under test:
// 2026-08-01..09 (Aug 1 = Saturday).
async function seed(tenantId: string, p: string) {
  await db.withTenant(tenantId, async (tx) => {
    const employee = `INSERT INTO "Employee"
      (tenant_id, id, "betterAuthUserId", "employeeId", "joiningDate")
      VALUES ($1, $2, $3, $4, '2026-01-01 00:00:00')`;
    await tx.query(employee, [tenantId, `${p}-emp`, `${p}-u1`, `${p}-E1`]);
    await tx.query(employee, [tenantId, `${p}-emp2`, `${p}-u2`, `${p}-E2`]);
    await tx.query(employee, [tenantId, `${p}-emp3`, `${p}-u3`, `${p}-E3`]);

    const day = `INSERT INTO "AttendanceDay"
      (tenant_id, id, "employeeId", date, status, "workedMinutes",
       "breakMinutes", "scheduledMinutes", "overtimeMinutes",
       "lateMinutes", "earlyLeaveMinutes", "outsideShift")
      VALUES ($1, $2, $3, $4::date, $5::"AttendanceStatus",
              $6, $7, $8, $9, $10, $11, $12)`;
    const emp = `${p}-emp`;
    // In range: present closed, present open (NULL worked/overtime),
    // on-leave, absent, weekly-off status day.
    await tx.query(day, [tenantId, `${p}-d1`, emp, '2026-08-03', 'PRESENT', 480, 30, 480, 30, 0, 0, false]);
    await tx.query(day, [tenantId, `${p}-d2`, emp, '2026-08-04', 'PRESENT', null, null, 480, null, 15, 20, true]);
    await tx.query(day, [tenantId, `${p}-d3`, emp, '2026-08-05', 'ON_LEAVE', null, null, null, null, null, null, false]);
    await tx.query(day, [tenantId, `${p}-d4`, emp, '2026-08-06', 'ABSENT', 0, 0, null, null, null, null, false]);
    await tx.query(day, [tenantId, `${p}-d5`, emp, '2026-08-08', 'WEEKLY_OFF', null, null, null, null, null, null, false]);
    // Out of range + other employee: must never count.
    await tx.query(day, [tenantId, `${p}-d0`, emp, '2026-07-31', 'PRESENT', 999, 999, 999, 999, 999, 999, true]);
    await tx.query(day, [tenantId, `${p}-d6`, emp, '2026-08-10', 'PRESENT', 999, 999, 999, 999, 999, 999, true]);
    await tx.query(day, [tenantId, `${p}-dx`, `${p}-emp2`, '2026-08-03', 'PRESENT', 999, 999, 999, 999, 999, 999, true]);

    const session = `INSERT INTO "AttendanceSession"
      (tenant_id, id, "dayId", "checkInAt", "checkOutAt")
      VALUES ($1, $2, $3, $4, $5)`;
    await tx.query(session, [tenantId, `${p}-s1`, `${p}-d1`, '2026-08-03 03:00:00', '2026-08-03 11:00:00']);
    await tx.query(session, [tenantId, `${p}-s2`, `${p}-d1`, '2026-08-03 12:00:00', '2026-08-03 13:00:00']);
    await tx.query(session, [tenantId, `${p}-s3`, `${p}-d2`, '2026-08-04 03:00:00', null]);

    const leave = `INSERT INTO "LeaveRequest"
      (tenant_id, id, "employeeId", "typeId", "startDate", "endDate",
       days, reason, status)
      VALUES ($1, $2, $3, $4, $5, $6, 1, 'r', $7::"LeaveStatus")`;
    // Approved in-range, approved clipping the range start,
    // approved sub-day, pending (out).
    await tx.query(leave, [tenantId, `${p}-l1`, emp, `${p}-t1`, '2026-08-05 00:00:00', '2026-08-05 00:00:00', 'approved']);
    await tx.query(leave, [tenantId, `${p}-l2`, emp, `${p}-t1`, '2026-07-30 00:00:00', '2026-08-02 00:00:00', 'approved']);
    await tx.query(leave, [tenantId, `${p}-l3`, emp, `${p}-t1`, '2026-08-07 12:00:00', '2026-08-07 12:00:00', 'approved']);
    await tx.query(leave, [tenantId, `${p}-l4`, emp, `${p}-t1`, '2026-08-06 00:00:00', '2026-08-06 00:00:00', 'pending']);

    const weeklyOff = `INSERT INTO "WeeklyOff"
      (tenant_id, id, "employeeId", "dayOfWeek",
       "effectiveFrom", "effectiveTo")
      VALUES ($1, $2, $3, $4, $5, $6)`;
    // Saturday open-ended (Aug 1 + 8); Sunday effective only
    // Aug 9 (Aug 2 skipped); future-effective (filtered out).
    await tx.query(weeklyOff, [tenantId, `${p}-w1`, emp, 6, '2026-07-01 00:00:00', null]);
    await tx.query(weeklyOff, [tenantId, `${p}-w2`, emp, 0, '2026-08-09 00:00:00', '2026-08-09 00:00:00']);
    await tx.query(weeklyOff, [tenantId, `${p}-w3`, emp, 3, '2026-09-01 00:00:00', null]);
  });
}

describeGolden('packet47-B report golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet47b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet47b',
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
    // Corrupt cross-tenant FK row (DEC-29 class): a tenant-C open
    // session pointing at tenant B's closed day. If it leaked
    // into B, missingCheckout would rise from 1 to 2.
    await db.withTenant(TENANT_C, async (tx) => {
      await tx.query(
        `INSERT INTO "AttendanceSession"
          (tenant_id, id, "dayId", "checkInAt", "checkOutAt")
         VALUES ($1, 'c-corrupt', 'b-d1', '2026-08-03 03:00:00', NULL)`,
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

  const normalize = (res: Record<string, unknown>) => ({
    ...res,
    employeeId: 'emp',
  });

  it('report parity: rollup, NULL metrics, leave/weekly-off windows', async () => {
    const a = await inTenant(TENANT_A, () =>
      service(false).report('a-emp', '2026-08-01', '2026-08-09'),
    );
    const b = await inTenant(TENANT_B, () =>
      service(true).report('b-emp', '2026-08-01', '2026-08-09'),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect(b).toMatchObject({
      employeeId: 'b-emp',
      from: '2026-08-01',
      to: '2026-08-09',
      daysInRange: 9,
      present: 2,
      absent: 0,
      leaveDays: 4,
      weeklyOffDays: 3,
      missingCheckout: 1,
      workedMinutes: 480,
      breakMinutes: 30,
      hasShiftData: true,
      scheduledMinutes: 960,
      overtimeMinutes: 30,
      daysWithOvertime: 1,
      daysLate: 1,
      lateMinutes: 15,
      earlyLeaveMinutes: 20,
      daysOutsideShift: 1,
    });
    expect(b.days).toHaveLength(9);
    expect(b.days[0]).toMatchObject({
      date: '2026-08-01',
      status: null,
      leave: true,
      weeklyOff: true,
    });
    expect(b.days[3]).toMatchObject({
      date: '2026-08-04',
      present: true,
      missingCheckout: true,
      workedMinutes: 0,
      overtimeMinutes: null,
      lateMinutes: 15,
      outsideShift: true,
    });
    expect(b.days[4]).toMatchObject({
      date: '2026-08-05',
      status: 'ON_LEAVE',
      leave: true,
      scheduledMinutes: null,
    });
    expect(b.days[6]).toMatchObject({ date: '2026-08-07', leave: true });
    expect(b.days[8]).toMatchObject({ date: '2026-08-09', weeklyOff: true });
  });

  it('subrange parity (clipping moves with the range)', async () => {
    const a = await inTenant(TENANT_A, () =>
      service(false).report('a-emp', '2026-08-03', '2026-08-05'),
    );
    const b = await inTenant(TENANT_B, () =>
      service(true).report('b-emp', '2026-08-03', '2026-08-05'),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect(b).toMatchObject({
      daysInRange: 3,
      present: 2,
      leaveDays: 1,
      weeklyOffDays: 0,
      absent: 0,
      missingCheckout: 1,
    });
  });

  it('empty employee + missing employee + isolation', async () => {
    const a = await inTenant(TENANT_A, () =>
      service(false).report('a-emp3', '2026-08-01', '2026-08-09'),
    );
    const b = await inTenant(TENANT_B, () =>
      service(true).report('b-emp3', '2026-08-01', '2026-08-09'),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect(b).toMatchObject({ present: 0, absent: 9, hasShiftData: false });

    await expect(
      inTenant(TENANT_A, () =>
        service(false).report('missing', '2026-08-01', '2026-08-09'),
      ),
    ).rejects.toThrow('Employee not found');
    await expect(
      inTenant(TENANT_B, () =>
        service(true).report('missing', 'not-a-date', '2026-08-09'),
      ),
    ).rejects.toThrow('Employee not found');
    await expect(
      inTenant(TENANT_B, () =>
        service(true).report('b-emp', 'not-a-date', '2026-08-09'),
      ),
    ).rejects.toThrow("Invalid date 'not-a-date'");

    const c = await inTenant(TENANT_C, () =>
      service(true).report('c-emp', '2026-08-01', '2026-08-09'),
    );
    const bAgain = await inTenant(TENANT_B, () =>
      service(true).report('b-emp', '2026-08-01', '2026-08-09'),
    );
    expect(normalize(c)).toEqual(normalize(bAgain));
    expect(bAgain.missingCheckout).toBe(1);
  });
});
