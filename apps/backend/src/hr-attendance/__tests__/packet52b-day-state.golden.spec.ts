import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { HrAttendanceService } from '../hr-attendance.service';

/**
 * Golden twin-path, packet52-B (flag OFF in prod): tenant
 * A = Prisma getDayState (exact pre-packet legs), tenant
 * B = Drizzle 'hr-attendance.day-state' (+ packet51-B
 * settings-mode, Prisma booby-trapped), tenant C =
 * isolation (NONE method + MACHINE mode + corrupt
 * cross-tenant day/session/break rows carrying B's
 * employee/day/session ids — DEC-29 class, must never
 * leak into B; Employee id is PK-global so a same-id
 * cross-tenant employee row cannot exist). Identical
 * logical seed in A/B; shift resolution is a shared stub
 * (packet44-B closure owns that leg) so derivation is
 * the same code on both paths. Pinned: checked_out
 * stored metrics, checked_out scheduled-null live
 * metrics, on_break open session/break, before_work,
 * none, missing-employee 404, gate fields.
 *
 * Run: PACKET52B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet52b-day-state.golden --runInBand
 */
const describeGolden =
  process.env.PACKET52B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const KEY = 'hr-attendance.day-state';
const SETTINGS_KEY = 'hr-attendance.settings-mode';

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
CREATE TYPE "AttendanceModeSetting" AS ENUM ('APP','MACHINE','BOTH');
CREATE TYPE "AttendanceSessionSource" AS ENUM ('APP','MACHINE','ADMIN');
CREATE TYPE "EmploymentType" AS ENUM ('full_time','part_time','contract','internship');
CREATE TYPE "EmployeeStatus" AS ENUM ('active','inactive','terminated','resigned','on_leave','suspended');
CREATE TYPE "EmployeeGender" AS ENUM ('MALE','FEMALE','OTHER');
CREATE TABLE "Employee" (
  tenant_id UUID NOT NULL, id TEXT NOT NULL,
  "betterAuthUserId" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "departmentId" TEXT, "designationId" TEXT, "accessPresetId" TEXT,
  "reportingToId" TEXT,
  "employmentType" "EmploymentType" NOT NULL DEFAULT 'full_time',
  status "EmployeeStatus" NOT NULL DEFAULT 'active',
  "joiningDate" TIMESTAMP(3) NOT NULL, "exitDate" TIMESTAMP(3),
  salary DECIMAL(10,2), "bankAccountNo" TEXT, "bankName" TEXT,
  "profilePictureUrl" TEXT, notes TEXT, "dateOfBirth" TIMESTAMP(3),
  gender "EmployeeGender", nationality TEXT, "nidNumber" TEXT,
  "presentAddress" TEXT, "permanentAddress" TEXT,
  "emergencyContactName" TEXT, "emergencyContactPhone" TEXT,
  "emergencyContactRelation" TEXT, "confirmationDate" TIMESTAMP(3),
  "exitReason" TEXT,
  "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
CREATE TABLE "AttendanceSettings" (
  tenant_id UUID NOT NULL, id TEXT NOT NULL DEFAULT 'global',
  mode "AttendanceModeSetting" NOT NULL DEFAULT 'APP',
  "updatedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE "AttendanceDay" (
  tenant_id UUID NOT NULL, id TEXT NOT NULL,
  "employeeId" TEXT NOT NULL, date DATE NOT NULL,
  status "AttendanceStatus" NOT NULL,
  "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
  "workedMinutes" INT, "breakMinutes" INT,
  "scheduledMinutes" INT, "overtimeMinutes" INT,
  "lateMinutes" INT, "earlyLeaveMinutes" INT,
  "outsideShift" BOOLEAN NOT NULL DEFAULT false, note TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
CREATE TABLE "AttendanceSession" (
  tenant_id UUID NOT NULL, id TEXT NOT NULL, "dayId" TEXT NOT NULL,
  source "AttendanceSessionSource" NOT NULL DEFAULT 'APP',
  "deviceId" TEXT,
  "checkInAt" TIMESTAMP(3) NOT NULL, "checkOutAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
CREATE TABLE "AttendanceBreak" (
  tenant_id UUID NOT NULL, id TEXT NOT NULL, "sessionId" TEXT NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL, "endedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);
${RLS('Employee')}
${RLS('AttendanceSettings')}
${RLS('AttendanceDay')}
${RLS('AttendanceSession')}
${RLS('AttendanceBreak')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
  [SETTINGS_KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: `${KEY},${SETTINGS_KEY}`,
        }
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

// Shared shift stub: packet44-B owns resolveFor's DB leg;
// derivation from this fixed shift is identical both paths.
const shifts = {
  resolveFor: async () => ({
    startTime: '09:00',
    endTime: '17:00',
    graceMinutes: 10,
    breakMinutes: 60,
    standardMinutes: 480,
    overnight: false,
  }),
};

function serviceB() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return new HrAttendanceService(
    boom as never,
    shifts as never,
    db,
    flags(true),
  );
}
const serviceA = () =>
  new HrAttendanceService(prismaA, shifts as never, db, flags(false));

async function seed(tenantId: string, p: string, method: string, mode: string) {
  await db.withTenant(tenantId, async (tx) => {
    const ts = '2026-08-03 03:10:00.123';
    await tx.query(
      `INSERT INTO "Employee" (tenant_id, id, "betterAuthUserId", "employeeId",
         "joiningDate", salary, "bankAccountNo", "nidNumber",
         "attendanceMethod", "createdAt", "updatedAt")
       VALUES ($1,$2,$3,$4,$5,99999.00,'secret-acct','secret-nid',
               $6::"AttendanceMethod",$7,$7)`,
      [
        tenantId,
        `${p}-emp`,
        `${p}-user`,
        `${p}-E1`,
        '2026-01-01 00:00:00',
        method,
        ts,
      ],
    );
    await tx.query(
      `INSERT INTO "AttendanceSettings" (tenant_id, id, mode, "createdAt", "updatedAt")
       VALUES ($1,'global',$2::"AttendanceModeSetting",$3,$3)`,
      [tenantId, mode, ts],
    );
    const day = `INSERT INTO "AttendanceDay"
      (tenant_id, id, "employeeId", date, status, "attendanceMethod",
       "workedMinutes", "breakMinutes", "scheduledMinutes",
       "overtimeMinutes", "lateMinutes", "earlyLeaveMinutes",
       "outsideShift", note, "createdAt", "updatedAt")
      VALUES ($1,$2,$3,$4::date,$5::"AttendanceStatus",
              'APP',$6,$7,$8,$9,$10,$11,false,$12,$13,$13)`;
    // 08-03 closed, stored metrics; 08-04 open (future punches
    // keep to-now minutes deterministically 0); 08-05 no
    // sessions; 08-07 closed, scheduled NULL -> live metrics.
    await tx.query(day, [
      tenantId,
      `${p}-d1`,
      `${p}-emp`,
      '2026-08-03',
      'LATE',
      480,
      30,
      480,
      30,
      10,
      0,
      'দেরি হয়েছে',
      ts,
    ]);
    await tx.query(day, [
      tenantId,
      `${p}-d2`,
      `${p}-emp`,
      '2026-08-04',
      'PRESENT',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      ts,
    ]);
    await tx.query(day, [
      tenantId,
      `${p}-d3`,
      `${p}-emp`,
      '2026-08-05',
      'ON_LEAVE',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      ts,
    ]);
    await tx.query(day, [
      tenantId,
      `${p}-d4`,
      `${p}-emp`,
      '2026-08-07',
      'PRESENT',
      450,
      30,
      null,
      null,
      null,
      null,
      null,
      ts,
    ]);
    const session = `INSERT INTO "AttendanceSession"
      (tenant_id, id, "dayId", source, "deviceId",
       "checkInAt", "checkOutAt", "createdAt", "updatedAt")
      VALUES ($1,$2,$3,'APP',NULL,$4,$5,$6,$6)`;
    await tx.query(session, [
      tenantId,
      `${p}-s1`,
      `${p}-d1`,
      '2026-08-03 03:10:00',
      '2026-08-03 07:00:00',
      ts,
    ]);
    await tx.query(session, [
      tenantId,
      `${p}-s2`,
      `${p}-d1`,
      '2026-08-03 08:00:00',
      '2026-08-03 11:40:00',
      ts,
    ]);
    await tx.query(session, [
      tenantId,
      `${p}-s3`,
      `${p}-d2`,
      '2099-08-04 03:00:00',
      null,
      ts,
    ]);
    await tx.query(session, [
      tenantId,
      `${p}-s4`,
      `${p}-d4`,
      '2026-08-07 03:00:00',
      '2026-08-07 11:00:00',
      ts,
    ]);
    const brk = `INSERT INTO "AttendanceBreak"
      (tenant_id, id, "sessionId", "startedAt", "endedAt",
       "createdAt", "updatedAt")
      VALUES ($1,$2,$3,$4,$5,$6,$6)`;
    await tx.query(brk, [
      tenantId,
      `${p}-b1`,
      `${p}-s1`,
      '2026-08-03 05:00:00',
      '2026-08-03 05:30:00',
      ts,
    ]);
    await tx.query(brk, [
      tenantId,
      `${p}-b2`,
      `${p}-s3`,
      '2099-08-04 07:00:00',
      null,
      ts,
    ]);
    await tx.query(brk, [
      tenantId,
      `${p}-b3`,
      `${p}-s4`,
      '2026-08-07 07:00:00',
      '2026-08-07 07:30:00',
      ts,
    ]);
  });
}

describeGolden('packet52-B hr-attendance.day-state golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet52b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet52b',
    };
    db = new DatabaseService({ config });
    await seed(TENANT_A, 'a', 'APP', 'BOTH');
    await seed(TENANT_B, 'b', 'APP', 'BOTH');
    await seed(TENANT_C, 'c', 'NONE', 'MACHINE');
    // Corrupt cross-tenant rows in C carrying B's ids.
    await db.withTenant(TENANT_C, async (tx) => {
      const ts = '2026-08-03 03:10:00.123';
      await tx.query(
        `INSERT INTO "AttendanceDay"
           (tenant_id, id, "employeeId", date, status, "attendanceMethod",
            "workedMinutes", "breakMinutes", "scheduledMinutes",
            "overtimeMinutes", "lateMinutes", "earlyLeaveMinutes",
            "outsideShift", note, "createdAt", "updatedAt")
         VALUES ($1,'c-dx','b-emp','2026-08-03'::date,'PRESENT','APP',
                 999,999,999,999,999,999,true,'corrupt',$2,$2)`,
        [TENANT_C, ts],
      );
      await tx.query(
        `INSERT INTO "AttendanceSession"
           (tenant_id, id, "dayId", source, "deviceId",
            "checkInAt", "checkOutAt", "createdAt", "updatedAt")
         VALUES ($1,'c-sx','b-d1','APP',NULL,'2026-08-03 01:00:00',NULL,$2,$2)`,
        [TENANT_C, ts],
      );
      await tx.query(
        `INSERT INTO "AttendanceBreak"
           (tenant_id, id, "sessionId", "startedAt", "endedAt",
            "createdAt", "updatedAt")
         VALUES ($1,'c-bx','b-s1','2026-08-03 04:00:00',NULL,$2,$2)`,
        [TENANT_C, ts],
      );
    });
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

  it.each([
    ['2026-08-03', 'checked_out'],
    ['2026-08-04', 'on_break'],
    ['2026-08-05', 'before_work'],
    ['2026-08-06', 'none'],
    ['2026-08-07', 'checked_out'],
  ] as const)(
    '%s %s: twin parity zero-diff',
    async (date, state) => {
      const a = await inTenant(TENANT_A, () =>
        serviceA().getDayState('a-emp', date),
      );
      const b = await inTenant(TENANT_B, () =>
        serviceB().getDayState('b-emp', date),
      );
      expect(b).toEqual(a);
      expect(b.state).toBe(state);
      expect(b.appAllowed).toBe(true);
    },
    60_000,
  );

  it('missing employee: identical 404 both paths', async () => {
    await expect(
      inTenant(TENANT_A, () => serviceA().getDayState('nope', '2026-08-03')),
    ).rejects.toThrow('Employee not found');
    await expect(
      inTenant(TENANT_B, () => serviceB().getDayState('nope', '2026-08-03')),
    ).rejects.toThrow('Employee not found');
  }, 60_000);

  it('isolation: C NONE/MACHINE blocked, B unaffected by corrupt C rows', async () => {
    const c = await inTenant(TENANT_C, () =>
      serviceB().getDayState('c-emp', '2026-08-03'),
    );
    expect(c.appAllowed).toBe(false);
    expect(c.appMethod).toBe('NONE');
    const b = await inTenant(TENANT_B, () =>
      serviceB().getDayState('b-emp', '2026-08-03'),
    );
    expect(b).toMatchObject({
      state: 'checked_out',
      workedMinutes: 480,
      breakMinutes: 30,
      scheduledMinutes: 480,
      appAllowed: true,
      appMethod: 'APP',
    });
  }, 60_000);
});
