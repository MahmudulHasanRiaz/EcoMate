import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { HrAttendanceService } from '../hr-attendance.service';

/**
 * Golden twin-path, packet48-B (flag OFF in prod): tenant A =
 * Prisma, tenant B = Drizzle ('hr-attendance.history'), tenant
 * C = isolation (same shapes, prefixed ids — must never leak
 * into B; plus corrupt cross-tenant rows: a tenant-C day
 * carrying B's employeeId, a tenant-C open session pointing at
 * B's closed day, a tenant-C break pointing at B's session —
 * DEC-29 class). Identical seed in A/B/C; pinned: full-row
 * nested shape (scalars + sessions + breaks, Prisma model
 * order), date DESC, NULL minutes/note/deviceId/checkOutAt/
 * endedAt, Bangla note, MACHINE method/source + deviceId,
 * open-session missingCheckout, day without sessions,
 * out-of-range + other-employee exclusion, independently
 * optional bounds, unknown employee -> [], invalid-date
 * BadRequest. Nested session/break order is unspecified under
 * Prisma; seed ids ascend with checkInAt/startedAt so the
 * pinned SQL order and Prisma's returned order coincide here.
 *
 * Run: PACKET48B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet48b-history.golden --runInBand
 */
const describeGolden =
  process.env.PACKET48B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const KEY = 'hr-attendance.history';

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
// cross-tenant leak changes the rows. Explicit createdAt/
// updatedAt everywhere so A/B/C rows are byte-identical modulo
// prefix + tenantId.
async function seed(tenantId: string, p: string) {
  await db.withTenant(tenantId, async (tx) => {
    const day = `INSERT INTO "AttendanceDay"
      (tenant_id, id, "employeeId", date, status, "attendanceMethod",
       "workedMinutes", "breakMinutes", "scheduledMinutes",
       "overtimeMinutes", "lateMinutes", "earlyLeaveMinutes",
       "outsideShift", note, "createdAt", "updatedAt")
      VALUES ($1, $2, $3, $4::date, $5::"AttendanceStatus",
              $6::"AttendanceMethod", $7, $8, $9, $10, $11, $12,
              $13, $14, $15, $16)`;
    const emp = `${p}-emp`;
    const ts = '2026-08-03 03:10:00.123';
    // d1 closed APP day (Bangla note), d2 open MACHINE day
    // (NULL minutes/note), d3 session-less ON_LEAVE day.
    await tx.query(day, [tenantId, `${p}-d1`, emp, '2026-08-03', 'LATE', 'APP', 480, 30, 480, 30, 10, 0, false, 'দেরি হয়েছে', ts, '2026-08-03 11:00:00.456']);
    await tx.query(day, [tenantId, `${p}-d2`, emp, '2026-08-04', 'PRESENT', 'MACHINE', null, null, 480, null, 15, 20, true, null, '2026-08-04 03:15:00', '2026-08-04 03:15:00']);
    await tx.query(day, [tenantId, `${p}-d3`, emp, '2026-08-05', 'ON_LEAVE', 'APP', null, null, null, null, null, null, false, null, '2026-08-05 00:00:00', '2026-08-05 00:00:00']);
    // Out of the Aug 3..5 range + other employee: excluded by
    // bounded queries, present unbounded (d0/d6 only).
    await tx.query(day, [tenantId, `${p}-d0`, emp, '2026-07-31', 'PRESENT', 'APP', 999, 999, 999, 999, 999, 999, true, 'before', ts, ts]);
    await tx.query(day, [tenantId, `${p}-d6`, emp, '2026-08-10', 'PRESENT', 'APP', 999, 999, 999, 999, 999, 999, true, 'after', ts, ts]);
    await tx.query(day, [tenantId, `${p}-dx`, `${p}-emp2`, '2026-08-03', 'PRESENT', 'APP', 999, 999, 999, 999, 999, 999, true, 'other', ts, ts]);

    const session = `INSERT INTO "AttendanceSession"
      (tenant_id, id, "dayId", source, "deviceId",
       "checkInAt", "checkOutAt", "createdAt", "updatedAt")
      VALUES ($1, $2, $3, $4::"AttendanceSessionSource", $5, $6, $7, $8, $9)`;
    await tx.query(session, [tenantId, `${p}-s1`, `${p}-d1`, 'APP', null, '2026-08-03 03:10:00', '2026-08-03 07:00:00', ts, ts]);
    await tx.query(session, [tenantId, `${p}-s2`, `${p}-d1`, 'ADMIN', null, '2026-08-03 08:00:00', '2026-08-03 11:00:00', ts, ts]);
    await tx.query(session, [tenantId, `${p}-s3`, `${p}-d2`, 'MACHINE', 'dev-1', '2026-08-04 03:15:00', null, ts, ts]);

    const brk = `INSERT INTO "AttendanceBreak"
      (tenant_id, id, "sessionId", "startedAt", "endedAt",
       "createdAt", "updatedAt")
      VALUES ($1, $2, $3, $4, $5, $6, $7)`;
    await tx.query(brk, [tenantId, `${p}-b1`, `${p}-s1`, '2026-08-03 05:00:00', '2026-08-03 05:30:00', ts, ts]);
    await tx.query(brk, [tenantId, `${p}-b2`, `${p}-s3`, '2026-08-04 07:00:00', null, ts, ts]);
  });
}

describeGolden('packet48-B history golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet48b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet48b',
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
    // Corrupt cross-tenant FK rows (DEC-29 class), all owned by
    // tenant C: a day carrying B's employeeId (would add a row
    // to B), an open session on B's closed day (would flip
    // missingCheckout), a break on B's session (would nest).
    await db.withTenant(TENANT_C, async (tx) => {
      await tx.query(
        `INSERT INTO "AttendanceDay"
          (tenant_id, id, "employeeId", date, status)
         VALUES ($1, 'c-corrupt-day', 'b-emp', '2026-08-04', 'PRESENT')`,
        [TENANT_C],
      );
      await tx.query(
        `INSERT INTO "AttendanceSession"
          (tenant_id, id, "dayId", "checkInAt", "checkOutAt")
         VALUES ($1, 'c-corrupt-session', 'b-d1', '2026-08-03 03:00:00', NULL)`,
        [TENANT_C],
      );
      await tx.query(
        `INSERT INTO "AttendanceBreak"
          (tenant_id, id, "sessionId", "startedAt", "endedAt")
         VALUES ($1, 'c-corrupt-break', 'b-s1', '2026-08-03 06:00:00', NULL)`,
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

  // Strip the per-tenant id prefix + tenantId so A/B/C compare
  // byte-for-byte (Dates survive as Dates).
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value instanceof Date) return value;
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [
          k,
          k === 'tenantId' ? 'TENANT' : normalize(v),
        ]),
      );
    }
    if (typeof value === 'string') return value.replace(/^[abc]-/, '');
    return value;
  };

  const parity = async (from?: string, to?: string) => {
    const a = await inTenant(TENANT_A, () =>
      service(false).history('a-emp', from, to),
    );
    const b = await inTenant(TENANT_B, () =>
      service(true).history('b-emp', from, to),
    );
    expect(normalize(b)).toEqual(normalize(a));
    return b;
  };

  it('bounded parity: nested full rows, NULLs, open session/break', async () => {
    const b = await parity('2026-08-03', '2026-08-05');
    expect(b.map((d) => d.id)).toEqual(['b-d3', 'b-d2', 'b-d1']);
    expect(b[0].sessions).toEqual([]);
    expect(b[0].missingCheckout).toBe(false);
    expect(b[1]).toMatchObject({
      status: 'PRESENT',
      attendanceMethod: 'MACHINE',
      workedMinutes: null,
      note: null,
      outsideShift: true,
      missingCheckout: true,
    });
    expect(b[1].sessions).toHaveLength(1);
    expect(b[1].sessions[0]).toMatchObject({
      id: 'b-s3',
      source: 'MACHINE',
      deviceId: 'dev-1',
      checkOutAt: null,
    });
    expect(b[1].sessions[0].breaks).toHaveLength(1);
    expect(b[1].sessions[0].breaks[0].endedAt).toBeNull();
    expect(b[2]).toMatchObject({
      status: 'LATE',
      note: 'দেরি হয়েছে',
      missingCheckout: false,
    });
    expect(b[2].sessions.map((s) => s.id)).toEqual(['b-s1', 'b-s2']);
    expect(b[2].sessions[0].breaks.map((x) => x.id)).toEqual(['b-b1']);
    expect(b[2].sessions[1].breaks).toEqual([]);
    expect(b[2].date).toEqual(new Date('2026-08-03T00:00:00.000Z'));
  });

  it('subrange + independently optional bounds parity', async () => {
    const sub = await parity('2026-08-04', '2026-08-04');
    expect(sub.map((d) => d.id)).toEqual(['b-d2']);
    const fromOnly = await parity('2026-08-05', undefined);
    expect(fromOnly.map((d) => d.id)).toEqual(['b-d6', 'b-d3']);
    const toOnly = await parity(undefined, '2026-08-03');
    expect(toOnly.map((d) => d.id)).toEqual(['b-d1', 'b-d0']);
    const unbounded = await parity(undefined, undefined);
    expect(unbounded.map((d) => d.id)).toEqual([
      'b-d6',
      'b-d3',
      'b-d2',
      'b-d1',
      'b-d0',
    ]);
  });

  it('unknown employee + invalid date + isolation', async () => {
    await expect(
      inTenant(TENANT_A, () =>
        service(false).history('missing', '2026-08-03', '2026-08-05'),
      ),
    ).resolves.toEqual([]);
    await expect(
      inTenant(TENANT_B, () =>
        service(true).history('missing', '2026-08-03', '2026-08-05'),
      ),
    ).resolves.toEqual([]);
    await expect(
      inTenant(TENANT_A, () => service(false).history('a-emp', 'not-a-date')),
    ).rejects.toThrow("Invalid date 'not-a-date'");
    await expect(
      inTenant(TENANT_B, () => service(true).history('b-emp', 'not-a-date')),
    ).rejects.toThrow("Invalid date 'not-a-date'");

    // Tenant C serves its own identical history; B is unchanged
    // by C's corrupt rows (parity above already proves the day/
    // session/break exclusions against A's clean seed).
    const c = await inTenant(TENANT_C, () =>
      service(true).history('c-emp', '2026-08-03', '2026-08-05'),
    );
    const b = await inTenant(TENANT_B, () =>
      service(true).history('b-emp', '2026-08-03', '2026-08-05'),
    );
    expect(normalize(c)).toEqual(normalize(b));
    expect(b).toHaveLength(3);
    expect(b[2].missingCheckout).toBe(false);
    expect(b[2].sessions).toHaveLength(2);
    expect(b[2].sessions[0].breaks).toHaveLength(1);
  });
});
