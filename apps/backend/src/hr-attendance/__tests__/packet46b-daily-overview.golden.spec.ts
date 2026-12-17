import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { HrAttendanceService } from '../hr-attendance.service';

/**
 * Golden twin-path, packet46-B (flag OFF in prod): tenant A =
 * Prisma, tenant B = Drizzle ('hr-attendance.daily-overview'),
 * tenant C = isolation (same shapes, prefixed ids — must never
 * leak into B). Identical seed in A/B/C; pinned: per-status
 * counts zero-filled, INTEGER minute sums with NULLs ignored,
 * open-session currentlyWorking/onBreak (two open breaks on
 * one session count once, closed break/session out),
 * previous-day missingCheckout, other dates out, empty day.
 *
 * Run: PACKET46B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet46b-daily-overview.golden --runInBand
 */
const describeGolden =
  process.env.PACKET46B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const KEY = 'hr-attendance.daily-overview';
const DATE = '2026-08-28';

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
${RLS('AttendanceDay')}
${RLS('AttendanceSession')}
${RLS('AttendanceBreak')}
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
// cross-tenant leak changes the counts.
async function seed(tenantId: string, p: string) {
  await db.withTenant(tenantId, async (tx) => {
    const day = `INSERT INTO "AttendanceDay"
      (tenant_id, id, "employeeId", date, status, "workedMinutes",
       "breakMinutes", "overtimeMinutes", "lateMinutes")
      VALUES ($1, $2, $3, $4::date, $5::"AttendanceStatus", $6, $7, $8, $9)`;
    // Target date: 2 PRESENT, 1 LATE, 1 ON_LEAVE (NULL minutes).
    await tx.query(day, [
      tenantId,
      `${p}-d1`,
      `${p}-e1`,
      DATE,
      'PRESENT',
      480,
      60,
      30,
      0,
    ]);
    await tx.query(day, [
      tenantId,
      `${p}-d2`,
      `${p}-e2`,
      DATE,
      'PRESENT',
      300,
      null,
      null,
      null,
    ]);
    await tx.query(day, [
      tenantId,
      `${p}-d3`,
      `${p}-e3`,
      DATE,
      'LATE',
      420,
      30,
      105,
      25,
    ]);
    await tx.query(day, [
      tenantId,
      `${p}-d4`,
      `${p}-e4`,
      DATE,
      'ON_LEAVE',
      null,
      null,
      null,
      null,
    ]);
    // Previous day: 2 days (missing-checkout source), next day: out.
    await tx.query(day, [
      tenantId,
      `${p}-dp1`,
      `${p}-e1`,
      '2026-08-27',
      'PRESENT',
      480,
      0,
      0,
      0,
    ]);
    await tx.query(day, [
      tenantId,
      `${p}-dp2`,
      `${p}-e2`,
      '2026-08-27',
      'PRESENT',
      480,
      0,
      0,
      0,
    ]);
    await tx.query(day, [
      tenantId,
      `${p}-dn1`,
      `${p}-e1`,
      '2026-08-29',
      'ABSENT',
      999,
      999,
      999,
      999,
    ]);

    const session = `INSERT INTO "AttendanceSession"
      (tenant_id, id, "dayId", "checkInAt", "checkOutAt")
      VALUES ($1, $2, $3, $4, $5)`;
    // Target date: s1 open + 2 open breaks, s2 open + closed break,
    // s3 open no break, s4 closed (out).
    await tx.query(session, [
      tenantId,
      `${p}-s1`,
      `${p}-d1`,
      '2026-08-28 03:00:00',
      null,
    ]);
    await tx.query(session, [
      tenantId,
      `${p}-s2`,
      `${p}-d2`,
      '2026-08-28 03:05:00',
      null,
    ]);
    await tx.query(session, [
      tenantId,
      `${p}-s3`,
      `${p}-d3`,
      '2026-08-28 03:10:00',
      null,
    ]);
    await tx.query(session, [
      tenantId,
      `${p}-s4`,
      `${p}-d1`,
      '2026-08-28 01:00:00',
      '2026-08-28 02:00:00',
    ]);
    // Previous day: 1 open (missing), 1 closed. Next day open: out.
    await tx.query(session, [
      tenantId,
      `${p}-sp1`,
      `${p}-dp1`,
      '2026-08-27 03:00:00',
      null,
    ]);
    await tx.query(session, [
      tenantId,
      `${p}-sp2`,
      `${p}-dp2`,
      '2026-08-27 03:00:00',
      '2026-08-27 12:00:00',
    ]);
    await tx.query(session, [
      tenantId,
      `${p}-sn1`,
      `${p}-dn1`,
      '2026-08-29 03:00:00',
      null,
    ]);

    const brk = `INSERT INTO "AttendanceBreak"
      (tenant_id, id, "sessionId", "startedAt", "endedAt")
      VALUES ($1, $2, $3, $4, $5)`;
    await tx.query(brk, [
      tenantId,
      `${p}-b1`,
      `${p}-s1`,
      '2026-08-28 06:00:00',
      null,
    ]);
    await tx.query(brk, [
      tenantId,
      `${p}-b2`,
      `${p}-s1`,
      '2026-08-28 07:00:00',
      null,
    ]);
    await tx.query(brk, [
      tenantId,
      `${p}-b3`,
      `${p}-s2`,
      '2026-08-28 06:00:00',
      '2026-08-28 06:30:00',
    ]);
    await tx.query(brk, [
      tenantId,
      `${p}-b4`,
      `${p}-s4`,
      '2026-08-28 01:30:00',
      null,
    ]);
  });
}

describeGolden('packet46-B daily-overview golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet46b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet46b',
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

  it('dailyOverview parity: counts, sums, working/onBreak, missing', async () => {
    const a = await inTenant(TENANT_A, () =>
      service(false).dailyOverview(DATE),
    );
    const b = await inTenant(TENANT_B, () => service(true).dailyOverview(DATE));
    expect(b).toEqual(a);
    expect(b).toEqual({
      date: new Date('2026-08-28T00:00:00.000Z'),
      total: 4,
      counts: {
        PRESENT: 2,
        ABSENT: 0,
        LATE: 1,
        HALF_DAY: 0,
        ON_LEAVE: 1,
        WEEKLY_OFF: 0,
      },
      currentlyWorking: 2,
      onBreak: 1,
      missingCheckout: 1,
      workedMinutes: 1200,
      breakMinutes: 90,
      overtimeMinutes: 135,
      lateMinutes: 25,
    });
  });

  it('previous/next day parity (missingCheckout shifts with date)', async () => {
    for (const date of ['2026-08-27', '2026-08-29']) {
      const a = await inTenant(TENANT_A, () =>
        service(false).dailyOverview(date),
      );
      const b = await inTenant(TENANT_B, () =>
        service(true).dailyOverview(date),
      );
      expect(b).toEqual(a);
    }
    const prev = await inTenant(TENANT_B, () =>
      service(true).dailyOverview('2026-08-27'),
    );
    expect(prev.total).toBe(2);
    expect(prev.currentlyWorking).toBe(1);
    expect(prev.missingCheckout).toBe(0);
    const next = await inTenant(TENANT_B, () =>
      service(true).dailyOverview('2026-08-29'),
    );
    expect(next.counts.ABSENT).toBe(1);
    expect(next.missingCheckout).toBe(3);
  });

  it('empty day parity + isolation (C never leaks into B)', async () => {
    const a = await inTenant(TENANT_A, () =>
      service(false).dailyOverview('2026-09-15'),
    );
    const b = await inTenant(TENANT_B, () =>
      service(true).dailyOverview('2026-09-15'),
    );
    expect(b).toEqual(a);
    expect(b.total).toBe(0);
    expect(b.workedMinutes).toBe(0);
    const c = await inTenant(TENANT_C, () => service(true).dailyOverview(DATE));
    const bAgain = await inTenant(TENANT_B, () =>
      service(true).dailyOverview(DATE),
    );
    expect(c).toEqual(bAgain);
    expect(c.total).toBe(4);
  });
});
