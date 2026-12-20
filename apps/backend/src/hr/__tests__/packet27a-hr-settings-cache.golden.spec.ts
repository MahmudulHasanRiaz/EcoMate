import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { HrDrizzleRepository } from '../hr-drizzle.repository';
import { SettingsDrizzleRepository } from '../../settings/settings-drizzle.repository';
import { CachePurgeDrizzleRepository } from '../../cache-purge/cache-purge-drizzle.repository';

/**
 * Golden equivalence + isolation, packet27 batch A (DEC-22):
 * 'hr.reads' (16 legs), 'settings.reads' (getSettings whole),
 * 'cache-purge.reads' (2 reads) — all flag OFF, registry/env
 * companions coordinator's. Tenant A = real Prisma queries
 * verbatim from the services (RLS alone, tenant A GUC pool),
 * tenant B = Drizzle repositories, identical seed, zero-diff.
 * PINNED: groupBy/session order normalised (Prisma unspecified);
 * settings create race returns winner row (hardening);
 * cross-tenant settings userId -> coded P2002.
 *
 * Run: PACKET27A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet27a-hr-settings-cache.golden --runInBand
 */
const describeGolden =
  process.env.PACKET27A_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const W = '2026-12-01 10:00:00';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;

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
CREATE TYPE "EmployeeStatus" AS ENUM ('active','inactive','terminated','resigned','on_leave','suspended');
CREATE TYPE "PayslipStatus" AS ENUM ('draft','reviewed','approved','partially_paid','paid','cancelled');
CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT','ABSENT','LATE','HALF_DAY','ON_LEAVE','WEEKLY_OFF');
CREATE TYPE "LeaveStatus" AS ENUM ('pending','approved','rejected','cancelled');
CREATE TYPE "TaskStatus" AS ENUM ('backlog','todo','in_progress','done','canceled');
CREATE TABLE "Employee" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "betterAuthUserId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL, "status" "EmployeeStatus" NOT NULL DEFAULT 'active',
  ${STAMPS}, CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Payslip" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "periodStart" TIMESTAMP(3) NOT NULL, "periodEnd" TIMESTAMP(3) NOT NULL,
  "netPay" DECIMAL(10,2) NOT NULL, "status" "PayslipStatus" NOT NULL DEFAULT 'draft',
  "paidAt" TIMESTAMP(3), "periodKey" TEXT, ${STAMPS},
  CONSTRAINT "Payslip_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AttendanceDay" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "date" DATE NOT NULL, "status" "AttendanceStatus" NOT NULL,
  "workedMinutes" INTEGER, "breakMinutes" INTEGER, "overtimeMinutes" INTEGER,
  ${STAMPS}, CONSTRAINT "AttendanceDay_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AttendanceSession" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "dayId" TEXT NOT NULL,
  "source" TEXT NOT NULL DEFAULT 'APP', "deviceId" TEXT,
  "checkInAt" TIMESTAMP(3) NOT NULL, "checkOutAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "AttendanceSession_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AttendanceBreak" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "sessionId" TEXT NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL, "endedAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "AttendanceBreak_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "LeaveRequest" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "status" "LeaveStatus" NOT NULL DEFAULT 'pending', ${STAMPS},
  CONSTRAINT "LeaveRequest_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Task" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "status" "TaskStatus" NOT NULL DEFAULT 'todo',
  "dueDate" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "Task_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "User" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "username" TEXT NOT NULL,
  "email" TEXT NOT NULL, ${STAMPS},
  CONSTRAINT "UserProfile_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "UserSettings" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "userId" TEXT NOT NULL,
  "theme" TEXT NOT NULL DEFAULT 'light', "font" TEXT NOT NULL DEFAULT 'inter',
  "username" TEXT, "email" TEXT, "bio" TEXT, "urls" TEXT,
  "accountName" TEXT, "accountDob" TEXT, "accountLanguage" TEXT,
  "notificationType" TEXT NOT NULL DEFAULT 'all',
  "notificationMobile" BOOLEAN NOT NULL DEFAULT false,
  "notificationCommunicationEmail" BOOLEAN NOT NULL DEFAULT false,
  "notificationSocialEmail" BOOLEAN NOT NULL DEFAULT false,
  "notificationMarketingEmail" BOOLEAN NOT NULL DEFAULT false,
  "notificationSecurityEmail" BOOLEAN NOT NULL DEFAULT true,
  "displayItems" TEXT, "autoVariantSelect" BOOLEAN NOT NULL DEFAULT true,
  ${STAMPS}, CONSTRAINT "UserSettings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "UserSettings_userId_key" UNIQUE ("userId"),
  CONSTRAINT "UserSettings_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE
);
CREATE TABLE "SystemSetting" (
  ${TENANT_COL}, "key" TEXT NOT NULL, "value" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("tenant_id","key")
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Employee','Payslip','AttendanceDay',
    'AttendanceSession','AttendanceBreak','LeaveRequest','Task',
    'User','UserSettings','SystemSetting'] LOOP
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];

const MONTH_START = new Date('2026-12-01T00:00:00.000Z');
const TODAY = new Date('2026-12-17T00:00:00.000Z');
const YESTERDAY = new Date('2026-12-16T00:00:00.000Z');
const NOW = new Date('2026-12-17T12:00:00.000Z');

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "Employee" (id,"betterAuthUserId","employeeId",status,"createdAt","updatedAt") VALUES
       ('emp1-${sfx}','auth1-${sfx}','EMP-1','active',$1,$1),
       ('emp2-${sfx}','auth2-${sfx}','EMP-2','active',$1,$1),
       ('emp3-${sfx}','auth3-${sfx}','EMP-3','on_leave',$1,$1),
       ('emp4-${sfx}','auth4-${sfx}','EMP-4','terminated',$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "Payslip" (id,"employeeId","periodStart","periodEnd","netPay",status,"paidAt","periodKey","createdAt","updatedAt") VALUES
       ('pay1-${sfx}','emp1-${sfx}','2026-11-01','2026-11-30',1000.10,'paid','2026-12-05 09:00:00','2026-11',$1,$1),
       ('pay2-${sfx}','emp2-${sfx}','2026-11-01','2026-11-30',2000.20,'approved',NULL,'2026-11',$1,$1),
       ('pay3-${sfx}','emp1-${sfx}','2026-12-01','2026-12-31',500.05,'draft',NULL,'2026-12',$1,$1),
       ('pay4-${sfx}','emp2-${sfx}','2026-12-01','2026-12-31',700.00,'reviewed',NULL,'2026-12',$1,$1),
       ('pay5-${sfx}','emp3-${sfx}','2026-10-01','2026-10-31',300.00,'paid','2026-11-05 09:00:00','2026-10',$1,$1),
       ('pay6-${sfx}','emp1-${sfx}','2026-12-01','2026-12-31',900.90,'partially_paid','2026-12-10 09:00:00','2026-12',$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "AttendanceDay" (id,"employeeId",date,status,"workedMinutes","breakMinutes","overtimeMinutes","createdAt","updatedAt") VALUES
       ('day1-${sfx}','emp1-${sfx}','2026-12-17','PRESENT',480,30,10,$1,$1),
       ('day2-${sfx}','emp2-${sfx}','2026-12-17','LATE',400,NULL,NULL,$1,$1),
       ('day3-${sfx}','emp3-${sfx}','2026-12-17','ABSENT',NULL,NULL,NULL,$1,$1),
       ('day4-${sfx}','emp1-${sfx}','2026-12-16','PRESENT',470,20,0,$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "AttendanceSession" (id,"dayId","checkInAt","checkOutAt","createdAt","updatedAt") VALUES
       ('ses1-${sfx}','day1-${sfx}','2026-12-17 08:00:00',NULL,$1,$1),
       ('ses2-${sfx}','day2-${sfx}','2026-12-17 08:30:00',NULL,$1,$1),
       ('ses3-${sfx}','day4-${sfx}','2026-12-16 08:00:00',NULL,$1,$1),
       ('ses4-${sfx}','day1-${sfx}','2026-12-17 07:00:00','2026-12-17 09:00:00',$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "AttendanceBreak" (id,"sessionId","startedAt","endedAt","createdAt","updatedAt") VALUES
       ('brk1-${sfx}','ses2-${sfx}','2026-12-17 10:00:00',NULL,$1,$1),
       ('brk2-${sfx}','ses1-${sfx}','2026-12-17 09:00:00','2026-12-17 09:15:00',$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "LeaveRequest" (id,"employeeId",status,"createdAt","updatedAt") VALUES
       ('lv1-${sfx}','emp1-${sfx}','pending',$1,$1),
       ('lv2-${sfx}','emp2-${sfx}','approved',$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "Task" (id,status,"dueDate","createdAt","updatedAt") VALUES
       ('tsk1-${sfx}','todo','2026-12-10 00:00:00','2026-12-17 01:00:00','2026-12-17 02:00:00'),
       ('tsk2-${sfx}','done',NULL,'2026-12-16 01:00:00','2026-12-17 03:00:00'),
       ('tsk3-${sfx}','in_progress','2026-12-20 00:00:00','2026-12-15 01:00:00','2026-12-15 02:00:00'),
       ('tsk4-${sfx}','canceled','2026-12-01 00:00:00','2026-12-01 01:00:00','2026-12-01 02:00:00')`,
    );
    await tx.query(
      `INSERT INTO "User" (id,username,email,"createdAt","updatedAt") VALUES
       ('user1-${sfx}','boss-${sfx}','boss-${sfx}@example.com',$1,$1),
       ('user2-${sfx}','fresh-${sfx}','fresh-${sfx}@example.com',$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "UserSettings" (id,"userId",theme,username,"createdAt","updatedAt") VALUES
       ('set1-${sfx}','user1-${sfx}','dark',NULL,$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "SystemSetting" (key,value,"updatedAt") VALUES
       ('cache_version','12345',$1),('storefront_url','https://shop.example.com',$1)`,
      [W],
    );
  });
}

const norm = (v: unknown) =>
  JSON.parse(
    JSON.stringify(v ?? null)
      .replace(/-(a|b)"/g, '-X"')
      .replace(/-(a|b)@/g, '-X@'),
  ) as unknown;
/** Prisma Decimal JSON strips trailing zeros; ::text keeps scale.
 *  Service shaping is Number() both paths — compare numerically. */
const moneyNorm = (v: unknown): unknown => {
  const o = norm(v) as Record<string, any>;
  o.paidThisMonth._sum.netPay = Number(o.paidThisMonth._sum.netPay);
  o.payable._sum.netPay = Number(o.payable._sum.netPay);
  o.lastPeriodNetSum = Number(o.lastPeriodNetSum);
  for (const p of o.recentPayments) p.netPay = Number(p.netPay);
  o.employeeCounts = byStatus(o.employeeCounts);
  o.attendanceToday = byStatus(o.attendanceToday);
  return o;
};
const byStatus = <T extends { status: string }>(rows: T[]) =>
  [...rows].sort((x, y) => x.status.localeCompare(y.status));

describeGolden('packet27a hr/settings/cache-purge reads golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet27a] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet27a',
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
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('hr.reads overview legs zero-diff vs Prisma', async () => {
    const tomorrow = new Date(TODAY.getTime() + 86400000);
    const a = {
      employeeCounts: byStatus(
        await prismaA.employee.groupBy({ by: ['status'], _count: { _all: true } }),
      ),
      pendingApprovals: await prismaA.payslip.count({
        where: { status: { in: ['draft', 'reviewed'] } },
      }),
      paidThisMonth: await prismaA.payslip.aggregate({
        where: { status: 'paid', paidAt: { gte: MONTH_START } },
        _sum: { netPay: true },
      }),
      lastPeriodPayslip: await prismaA.payslip.findFirst({
        where: { status: { in: ['paid', 'approved'] }, periodKey: { not: null } },
        orderBy: { periodStart: 'desc' },
        select: { periodKey: true },
      }),
      payable: await prismaA.payslip.aggregate({
        where: { status: { in: ['approved', 'partially_paid'] } },
        _sum: { netPay: true },
      }),
      recentPayments: await prismaA.payslip.findMany({
        where: { paidAt: { not: null } },
        orderBy: { paidAt: 'desc' },
        take: 5,
        select: {
          id: true, netPay: true, paidAt: true, periodKey: true,
          employee: { select: { employeeId: true, betterAuthUserId: true } },
        },
      }),
      attendanceToday: byStatus(
        await prismaA.attendanceDay.groupBy({
          by: ['status'], where: { date: TODAY }, _count: { _all: true },
        }),
      ),
      attendanceTotals: await prismaA.attendanceDay.aggregate({
        where: { date: TODAY },
        _sum: { workedMinutes: true, breakMinutes: true, overtimeMinutes: true },
      }),
      activeSessions: (
        await prismaA.attendanceSession.findMany({
          where: { day: { date: TODAY }, checkOutAt: null },
          include: { breaks: { where: { endedAt: null }, select: { id: true } } },
        })
      )
        .map((s: { id: string; breaks: Array<{ id: string }> }) => ({
          id: s.id, breaks: s.breaks,
        }))
        .sort((x: { id: string }, y: { id: string }) => x.id.localeCompare(y.id)),
      pendingLeaves: await prismaA.leaveRequest.count({
        where: { status: 'pending' },
      }),
      tasksCreatedToday: await prismaA.task.count({
        where: { createdAt: { gte: TODAY, lt: tomorrow } },
      }),
      tasksCompletedToday: await prismaA.task.count({
        where: { status: 'done', updatedAt: { gte: TODAY, lt: tomorrow } },
      }),
      tasksPending: await prismaA.task.count({
        where: { status: { notIn: ['done', 'canceled'] } },
      }),
      lastPeriodNetSum: (
        await prismaA.payslip.aggregate({
          where: { periodKey: '2026-11', status: { in: ['paid', 'approved'] } },
          _sum: { netPay: true },
        })
      )._sum.netPay,
      missingCheckout: await prismaA.attendanceSession.count({
        where: { day: { date: YESTERDAY }, checkOutAt: null },
      }),
      overdueTasksTotal: await prismaA.task.count({
        where: { status: { notIn: ['done', 'canceled'] }, dueDate: { lt: NOW } },
      }),
    };
    const repo = new HrDrizzleRepository(db);
    const b = await repo.overviewLegs(TENANT_B, {
      monthStart: MONTH_START, todayDate: TODAY,
      yesterdayDate: YESTERDAY, now: NOW,
    });
    assertZeroDiff('hr overview legs', moneyNorm(a), moneyNorm(b));
  });

  it('hr.reads isolation: empty tenant reads zeros', async () => {
    const repo = new HrDrizzleRepository(db);
    const c = await repo.overviewLegs(TENANT_C, {
      monthStart: MONTH_START, todayDate: TODAY,
      yesterdayDate: YESTERDAY, now: NOW,
    });
    expect(c.employeeCounts).toEqual([]);
    expect(c.pendingApprovals).toBe(0);
    expect(c.paidThisMonth._sum.netPay).toBeNull();
    expect(c.recentPayments).toEqual([]);
    expect(c.activeSessions).toEqual([]);
    expect(c.tasksPending).toBe(0);
    expect(c.overdueTasksTotal).toBe(0);
  });

  it('settings.reads existing + create-if-missing zero-diff', async () => {
    const repo = new SettingsDrizzleRepository(db);
    const strip = (v: unknown) => {
      const o = norm(v) as Record<string, unknown>;
      const s = { ...(o.settings as Record<string, unknown>) };
      delete s.id; delete s.tenantId; delete s.userId;
      delete s.createdAt; delete s.updatedAt;
      return { settings: s, account: o.account };
    };
    // Existing row.
    const aSettings = await prismaA.userSettings.findFirst({
      where: { userId: 'user1-a' },
    });
    const aAccount = await prismaA.userProfile.findFirst({
      where: { id: 'user1-a' }, select: { username: true, email: true },
    });
    const b = await repo.getSettingsLegs(TENANT_B, 'user1-b');
    assertZeroDiff(
      'settings existing',
      strip({ settings: aSettings, account: aAccount }),
      strip(b),
    );
    // Create-if-missing both paths.
    const aCreated = await prismaA.userSettings.create({
      data: { userId: 'user2-a' },
    });
    const aAccount2 = await prismaA.userProfile.findFirst({
      where: { id: 'user2-a' }, select: { username: true, email: true },
    });
    const b2 = await repo.getSettingsLegs(TENANT_B, 'user2-b');
    assertZeroDiff(
      'settings create-if-missing',
      strip({ settings: aCreated, account: aAccount2 }),
      strip(b2),
    );
    // Second call returns the created row, no duplicate.
    const b2again = await repo.getSettingsLegs(TENANT_B, 'user2-b');
    expect(b2again.settings.id).toBe(b2.settings.id);
  });

  it('settings.reads isolation: cross-tenant userId -> P2002', async () => {
    const repo = new SettingsDrizzleRepository(db);
    await expect(repo.getSettingsLegs(TENANT_B, 'user1-a')).rejects.toMatchObject({
      code: 'P2002',
    });
  });

  it('cache-purge.reads zero-diff + allowlist + isolation', async () => {
    const repo = new CachePurgeDrizzleRepository(db);
    for (const key of ['cache_version', 'storefront_url', 'missing_key']) {
      const a =
        key === 'missing_key'
          ? null
          : (await prismaA.systemSetting.findFirst({ where: { key } }))?.value ??
            null;
      const b =
        key === 'missing_key'
          ? await repo.getSettingValue(TENANT_C, 'cache_version')
          : await repo.getSettingValue(TENANT_B, key);
      expect(b).toBe(a);
    }
    await expect(repo.getSettingValue(TENANT_B, 'smtp_password')).rejects.toThrow(
      'allowlist only',
    );
  });
});
