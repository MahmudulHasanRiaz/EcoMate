import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { HrLeaveDrizzleRepository } from '../../src/hr-leave/hr-leave-drizzle.repository';
import { HrShiftsDrizzleRepository } from '../../src/hr-shifts/hr-shifts-drizzle.repository';
import { HrScheduleDrizzleRepository } from '../../src/hr-schedule/hr-schedule-drizzle.repository';
import { AddressesDrizzleRepository } from '../../src/addresses/addresses-drizzle.repository';
import { MediaDrizzleRepository } from '../../src/media/media-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet17-F (DEC-22):
 * dual-path WRITE closures hr-leave.writes / hr-shifts.writes /
 * hr-schedule.writes / addresses.writes / media.writes (flags
 * OFF; repositories exercised directly, selection is unit-spec
 * territory). Packet16-J precedent: REAL PrismaClient per tenant
 * (adapter-pg, tenant GUC via pool options, RLS alone) as the
 * old-path twin where the model is fully mirrored; state-only
 * legs (rotation/schedule/folders) verified by tenant-scoped
 * SQL read-back. Media = metadata CRUD only; storage closures
 * are pinned Prisma and not exercised here. Address PII values
 * are synthetic fixtures, never logged.
 *
 * Schema mirrors prisma/schema.prisma for touched tables
 * (types/defaults/uniques/FK actions/enums); Employee/User
 * carry only id (+tenant) — the columns these closures touch.
 * RLS FORCE + tenant_isolation + guard trigger mirror 0002.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'Employee',
  'User',
  'LeaveType',
  'LeaveRequest',
  'ShiftPreset',
  'ShiftAssignment',
  'EmploymentHistory',
  'WeeklyOff',
  'Address',
  'Media',
  'MediaAttachment',
  'MediaFolder',
];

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

CREATE TABLE "Employee" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "User" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LeaveType" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "code" TEXT NOT NULL, "daysPerYear" INTEGER NOT NULL,
  "isPaid" BOOLEAN NOT NULL DEFAULT true,
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "LeaveType_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LeaveType_tenant_id_name_key"
  ON "LeaveType"("tenant_id", "name");
CREATE UNIQUE INDEX "LeaveType_tenant_id_code_key"
  ON "LeaveType"("tenant_id", "code");

CREATE TYPE "LeaveStatus" AS ENUM
  ('pending','approved','rejected','cancelled');
CREATE TABLE "LeaveRequest" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "typeId" TEXT NOT NULL, "startDate" TIMESTAMP(3) NOT NULL,
  "endDate" TIMESTAMP(3) NOT NULL, "days" INTEGER NOT NULL,
  "reason" TEXT NOT NULL,
  "status" "LeaveStatus" NOT NULL DEFAULT 'pending',
  "decisionNote" TEXT, "approvedById" TEXT,
  "approvedAt" TIMESTAMP(3), "createdById" TEXT, ${STAMPS},
  CONSTRAINT "LeaveRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LeaveRequest_employeeId_fkey"
    FOREIGN KEY ("employeeId") REFERENCES "Employee"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "LeaveRequest_typeId_fkey"
    FOREIGN KEY ("typeId") REFERENCES "LeaveType"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "ShiftPreset" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "code" TEXT NOT NULL, "startTime" TEXT NOT NULL,
  "endTime" TEXT NOT NULL,
  "graceMinutes" INTEGER NOT NULL DEFAULT 10,
  "breakMinutes" INTEGER NOT NULL DEFAULT 60,
  "standardMinutes" INTEGER NOT NULL,
  "overnight" BOOLEAN NOT NULL DEFAULT false,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "notes" TEXT, ${STAMPS},
  CONSTRAINT "ShiftPreset_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ShiftPreset_tenant_id_name_key"
  ON "ShiftPreset"("tenant_id", "name");
CREATE UNIQUE INDEX "ShiftPreset_tenant_id_code_key"
  ON "ShiftPreset"("tenant_id", "code");

CREATE TABLE "ShiftAssignment" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "shiftPresetId" TEXT NOT NULL, "dayOfWeek" INTEGER NOT NULL,
  "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "effectiveTo" TIMESTAMP(3), "createdById" TEXT, ${STAMPS},
  CONSTRAINT "ShiftAssignment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ShiftAssignment_employeeId_fkey"
    FOREIGN KEY ("employeeId") REFERENCES "Employee"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ShiftAssignment_shiftPresetId_fkey"
    FOREIGN KEY ("shiftPresetId") REFERENCES "ShiftPreset"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ShiftAssignment_createdById_fkey"
    FOREIGN KEY ("createdById") REFERENCES "User"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ShiftAssignment_employeeId_dayOfWeek_effectiveFrom_key"
  ON "ShiftAssignment"("employeeId", "dayOfWeek", "effectiveFrom");

CREATE TYPE "EmploymentHistoryField" AS ENUM
  ('status','department','designation','reporting_manager',
   'employment_type','weekly_off','shift','personalInformation',
   'employmentInformation','bankAccount');
CREATE TABLE "EmploymentHistory" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "field" "EmploymentHistoryField" NOT NULL, "oldValue" TEXT,
  "newValue" TEXT,
  "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "changedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EmploymentHistory_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EmploymentHistory_employeeId_fkey"
    FOREIGN KEY ("employeeId") REFERENCES "Employee"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "EmploymentHistory_changedById_fkey"
    FOREIGN KEY ("changedById") REFERENCES "User"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "WeeklyOff" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "dayOfWeek" INTEGER NOT NULL,
  "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "effectiveTo" TIMESTAMP(3), "createdById" TEXT, "note" TEXT,
  ${STAMPS},
  CONSTRAINT "WeeklyOff_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "WeeklyOff_employeeId_fkey"
    FOREIGN KEY ("employeeId") REFERENCES "Employee"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "WeeklyOff_createdById_fkey"
    FOREIGN KEY ("createdById") REFERENCES "User"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "Address" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "userId" TEXT,
  "label" TEXT NOT NULL, "fullName" TEXT NOT NULL,
  "phoneNumber" TEXT NOT NULL, "street" TEXT NOT NULL,
  "city" TEXT NOT NULL, "state" TEXT, "zipCode" TEXT,
  "country" TEXT NOT NULL DEFAULT 'Bangladesh',
  "isDefault" BOOLEAN NOT NULL DEFAULT false, ${STAMPS},
  "customerProfileId" TEXT,
  CONSTRAINT "Address_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Address_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TYPE "MediaProcessingStatus" AS ENUM
  ('UPLOADED','PROCESSING','READY','FAILED');
CREATE TABLE "Media" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "filename" TEXT NOT NULL,
  "url" TEXT NOT NULL, "mimeType" TEXT NOT NULL,
  "size" INTEGER NOT NULL, "hash" TEXT, "alt" TEXT,
  "width" INTEGER, "height" INTEGER, "sourceUrl" TEXT,
  "uploadedBy" TEXT,
  "processingStatus" "MediaProcessingStatus" NOT NULL DEFAULT 'UPLOADED',
  "processingError" TEXT, "derivativeManifest" JSONB,
  "blurUrl" TEXT, "folder" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Media_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "MediaAttachment" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "mediaId" TEXT NOT NULL,
  "entityType" TEXT NOT NULL, "entityId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MediaAttachment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MediaAttachment_mediaId_fkey"
    FOREIGN KEY ("mediaId") REFERENCES "Media"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "MediaAttachment_mediaId_entityType_entityId_key"
  ON "MediaAttachment"("mediaId", "entityType", "entityId");
CREATE TABLE "MediaFolder" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "path" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MediaFolder_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MediaFolder_tenant_id_path_key"
  ON "MediaFolder"("tenant_id", "path");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${TABLES.map((t) => `'${t}'`).join(',')}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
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
let leave: HrLeaveDrizzleRepository;
let shifts: HrShiftsDrizzleRepository;
let schedule: HrScheduleDrizzleRepository;
let addresses: AddressesDrizzleRepository;
let media: MediaDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
const W = '2026-02-01 10:00:00';

async function seed(
  tenantId: string,
  table: string,
  rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) ` +
          `RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

async function scalar<T>(
  tenantId: string,
  sql: string,
  params: unknown[] = [tenantId],
): Promise<T> {
  return db.withTenant(tenantId, async (tx) => {
    const rows = await tx.query(sql, params);
    return rows[0] as T;
  });
}

function normalized(row: Record<string, unknown>): Record<string, unknown> {
  const { tenantId: _t, id: _i, createdAt, updatedAt, ...rest } = row;
  expect((createdAt as Date).getTime()).toBe((updatedAt as Date).getTime());
  return rest;
}
const codeOf = (err: unknown) => (err as { code?: string })?.code;

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet17f] mode=${golden.mode} server=${golden.serverVersion}`,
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
    applicationName: 'ecomate-golden-packet17f',
  };
  db = new DatabaseService({ config });
  leave = new HrLeaveDrizzleRepository(db);
  shifts = new HrShiftsDrizzleRepository(db);
  schedule = new HrScheduleDrizzleRepository(db);
  addresses = new AddressesDrizzleRepository(db);
  media = new MediaDrizzleRepository(db);

  for (const tenant of [TENANT_A, TENANT_B]) {
    const tag = tenant === TENANT_A ? 'a' : 'b';
    await seed(tenant, 'Employee', [{ id: `emp-${tag}` }]);
    await seed(tenant, 'User', [{ id: `user-${tag}` }]);
    await seed(tenant, 'LeaveType', [
      {
        id: `lt-${tag}`,
        name: 'Casual',
        code: 'CL',
        daysPerYear: 10,
        isPaid: true,
        isActive: true,
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await seed(tenant, 'ShiftPreset', [
      {
        id: `sp-${tag}`,
        name: 'General',
        code: 'GEN',
        startTime: '09:00',
        endTime: '17:00',
        graceMinutes: 10,
        breakMinutes: 60,
        standardMinutes: 420,
        overnight: false,
        isActive: true,
        notes: null,
        createdAt: W,
        updatedAt: W,
      },
      {
        id: `sp2-${tag}`,
        name: 'Night',
        code: 'NIGHT',
        startTime: '22:00',
        endTime: '06:00',
        graceMinutes: 10,
        breakMinutes: 60,
        standardMinutes: 420,
        overnight: true,
        isActive: true,
        notes: null,
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await seed(tenant, 'Media', [
      {
        id: `m-${tag}`,
        filename: `t/${tenant}/a.jpg`,
        url: '/api/files?key=a',
        mimeType: 'image/jpeg',
        size: 10,
        hash: null,
        alt: 'old',
        width: null,
        height: null,
        sourceUrl: null,
        uploadedBy: null,
        processingStatus: 'READY',
        processingError: null,
        derivativeManifest: null,
        blurUrl: null,
        folder: 'summer/sale',
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await seed(tenant, 'MediaFolder', [
      { id: `mf-${tag}`, path: 'summer', createdAt: W, updatedAt: W },
      { id: `mf2-${tag}`, path: 'summer/sale', createdAt: W, updatedAt: W },
    ]);
  }

  const mkPrisma = (tenantId: string) => {
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${tenantId}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    return new PrismaClient({ adapter: new PrismaPg(pool) });
  };
  prismaA = mkPrisma(TENANT_A);
  prismaB = mkPrisma(TENANT_B);
}, 120_000);

afterAll(async () => {
  await prismaA?.$disconnect().catch(() => undefined);
  await prismaB?.$disconnect().catch(() => undefined);
  for (const pool of pools) await pool.end().catch(() => undefined);
  await db?.onModuleDestroy();
  await golden?.stop();
});

describe('packet17f golden posture', () => {
  it('RLS forced + policy on all tables; no-GUC raw read sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const policies = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [TABLES],
      );
      expect(policies.rows).toHaveLength(TABLES.length);
      const forced = await client.query(
        `SELECT relname FROM pg_class
         WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
        [TABLES],
      );
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "Media"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });
});

describe('hr-leave.writes golden', () => {
  it('createType equivalence Prisma A vs repo B; conflicts; cross-tenant update 404', async () => {
    const oldRow = await prismaA.leaveType.create({
      data: { name: 'Sick', code: 'SL', daysPerYear: 14 },
    });
    const newRow = await leave.createType(TENANT_B, {
      name: 'Sick',
      code: 'SL',
      daysPerYear: 14,
      isPaid: true,
      isActive: true,
    });
    assertZeroDiff('leaveType create', normalized(oldRow), normalized(newRow));
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));
    await expect(
      leave.createType(TENANT_A, {
        name: 'Sick',
        code: 'XX',
        daysPerYear: 1,
        isPaid: true,
        isActive: true,
      }),
    ).rejects.toThrow('Leave type with this name already exists');
    await expect(
      leave.updateType(TENANT_A, 'lt-b', { daysPerYear: 1 }),
    ).rejects.toThrow('Leave type not found');
    const bumped = await leave.updateType(TENANT_A, 'lt-a', {});
    expect(bumped.updatedAt.getTime()).toBeGreaterThan(
      new Date('2026-02-01T10:00:00Z').getTime(),
    );
    assertZeroDiff(
      'leaveType update read-back',
      await prismaA.leaveType.findFirst({ where: { id: 'lt-a' } }),
      bumped,
    );
  });

  it('request lifecycle: create/overlap/approve/reject/cancel/deleteType guard', async () => {
    const req = await leave.createRequest(TENANT_A, {
      employeeId: 'emp-a',
      typeId: 'lt-a',
      startDate: new Date('2026-12-20T00:00:00Z'),
      endDate: new Date('2026-12-21T00:00:00Z'),
      days: 2,
      reason: 'family',
      actorId: 'user-a',
    });
    expect(req.status).toBe('pending');
    assertZeroDiff(
      'leaveRequest create read-back',
      await prismaA.leaveRequest.findFirst({ where: { id: req.id } }),
      req,
    );
    await expect(
      leave.createRequest(TENANT_A, {
        employeeId: 'emp-a',
        typeId: 'lt-a',
        startDate: new Date('2026-12-21T00:00:00Z'),
        endDate: new Date('2026-12-22T00:00:00Z'),
        days: 2,
        reason: 'overlap',
      }),
    ).rejects.toThrow(/Overlapping leave request/);
    // Cross-tenant employee id is invisible.
    await expect(
      leave.createRequest(TENANT_A, {
        employeeId: 'emp-b',
        typeId: 'lt-a',
        startDate: new Date('2027-01-01T00:00:00Z'),
        endDate: new Date('2027-01-01T00:00:00Z'),
        days: 1,
        reason: 'x',
      }),
    ).rejects.toThrow('Employee not found');
    await expect(leave.deleteType(TENANT_A, 'lt-a')).rejects.toThrow(
      'Cannot delete leave type that has requests',
    );

    const approved = await leave.approveRequest(
      TENANT_A,
      req.id,
      'ok',
      'user-a',
    );
    expect(approved.status).toBe('approved');
    expect(approved.approvedAt).not.toBeNull();
    await expect(
      leave.approveRequest(TENANT_A, req.id, undefined),
    ).rejects.toThrow(/already approved/);
    const cancelled = await leave.cancelRequest(TENANT_A, req.id);
    expect(cancelled.status).toBe('cancelled');

    const req2 = await leave.createRequest(TENANT_A, {
      employeeId: 'emp-a',
      typeId: 'lt-a',
      startDate: new Date('2026-12-20T00:00:00Z'),
      endDate: new Date('2026-12-21T00:00:00Z'),
      days: 2,
      reason: 'again',
    });
    const rejected = await leave.rejectRequest(
      TENANT_A,
      req2.id,
      'no',
      'user-a',
    );
    expect(rejected.status).toBe('rejected');
    expect(rejected.decisionNote).toBe('no');
  });

  it('concurrent duplicate createType converges: one row, one conflict/P2002', async () => {
    const input = {
      name: 'Race',
      code: 'RACE',
      daysPerYear: 1,
      isPaid: true,
      isActive: true,
    };
    const results = await Promise.allSettled([
      leave.createType(TENANT_A, input),
      leave.createType(TENANT_A, input),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find(
      (r) => r.status === 'rejected',
    ) as PromiseRejectedResult;
    expect(
      codeOf(failed.reason) === 'P2002' ||
        /already exists/.test((failed.reason as Error).message),
    ).toBe(true);
  });
});

describe('hr-shifts.writes golden', () => {
  it('createPreset equivalence; updatePreset derive; deactivate guard', async () => {
    const data = {
      name: 'Evening',
      code: 'EVE',
      startTime: '14:00',
      endTime: '22:00',
      graceMinutes: 5,
      breakMinutes: 30,
      standardMinutes: 450,
      overnight: false,
      notes: null,
    };
    const oldRow = await prismaA.shiftPreset.create({ data });
    const newRow = await shifts.createPreset(TENANT_B, data);
    assertZeroDiff(
      'shiftPreset create',
      normalized(oldRow),
      normalized(newRow),
    );
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));

    const updated = await shifts.updatePreset(
      TENANT_A,
      'sp-a',
      { graceMinutes: 15 },
      (existing) => ({
        startTime: existing.startTime,
        endTime: existing.endTime,
        breakMinutes: existing.breakMinutes,
        standardMinutes: 420,
        overnight: false,
      }),
    );
    expect(updated.graceMinutes).toBe(15);
    assertZeroDiff(
      'shiftPreset update read-back',
      await prismaA.shiftPreset.findFirst({ where: { id: 'sp-a' } }),
      updated,
    );
    const err = await shifts
      .createPreset(TENANT_A, { ...data, name: 'Other' })
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2002');
  });

  it('rotation set/noop/clear/bulk + history; bulk invalid preset rolls back', async () => {
    const set = await shifts.setRotationDay(
      TENANT_A,
      'emp-a',
      1,
      'sp-a',
      'user-a',
    );
    expect(set.changed).toBe(true);
    const noop = await shifts.setRotationDay(
      TENANT_A,
      'emp-a',
      1,
      'sp-a',
      'user-a',
    );
    expect(noop.changed).toBe(false);
    await expect(shifts.deactivatePreset(TENANT_A, 'sp-a')).rejects.toThrow(
      /employee rotation/,
    );
    const change = await shifts.setRotationDay(
      TENANT_A,
      'emp-a',
      1,
      'sp2-a',
      'user-a',
    );
    expect(change.changed).toBe(true);
    const hist = await scalar<{ n: number }>(
      TENANT_A,
      `SELECT count(*)::int AS n FROM "EmploymentHistory"
       WHERE tenant_id = $1 AND "employeeId" = 'emp-a' AND field = 'shift'`,
    );
    expect(hist.n).toBe(2);
    const open = await scalar<{ shiftPresetId: string }>(
      TENANT_A,
      `SELECT "shiftPresetId" FROM "ShiftAssignment"
       WHERE tenant_id = $1 AND "employeeId" = 'emp-a' AND "effectiveTo" IS NULL`,
    );
    expect(open.shiftPresetId).toBe('sp2-a');

    // Bulk: first item valid, second invalid -> whole tx rolls back.
    await expect(
      shifts.bulkSetRotation(
        TENANT_A,
        'emp-a',
        [
          { dayOfWeek: 2, shiftPresetId: 'sp-a' },
          { dayOfWeek: 3, shiftPresetId: 'sp-b' },
        ],
        'user-a',
      ),
    ).rejects.toThrow(/invalid or retired/);
    const day2 = await scalar<{ n: number }>(
      TENANT_A,
      `SELECT count(*)::int AS n FROM "ShiftAssignment"
       WHERE tenant_id = $1 AND "employeeId" = 'emp-a'
       AND "dayOfWeek" = 2 AND "effectiveTo" IS NULL`,
    );
    expect(day2.n).toBe(0);

    const cleared = await shifts.clearRotationDay(
      TENANT_A,
      'emp-a',
      1,
      'user-a',
    );
    expect(cleared.changed).toBe(true);
    const clearedAgain = await shifts.clearRotationDay(
      TENANT_A,
      'emp-a',
      1,
      'user-a',
    );
    expect(clearedAgain.changed).toBe(false);
  });

  it('findOrCreateCustomPreset hit + create with code suffix', async () => {
    const hit = await shifts.findOrCreateCustomPreset(
      TENANT_A,
      {
        startTime: '09:00',
        endTime: '17:00',
        graceMinutes: 15,
        breakMinutes: 60,
        name: 'X',
        baseCode: 'CUSTOM_0900_1700',
        overnight: false,
      },
      () => {
        throw new Error('must not derive on hit');
      },
    );
    expect(hit.id).toBe('sp-a');
    const created = await shifts.findOrCreateCustomPreset(
      TENANT_A,
      {
        startTime: '08:00',
        endTime: '16:00',
        graceMinutes: 10,
        breakMinutes: 60,
        name: 'Custom (08:00–16:00)',
        baseCode: 'GEN',
        overnight: false,
      },
      () => 420,
    );
    expect(created.code).toBe('GEN_1');
  });
});

describe('hr-schedule.writes golden', () => {
  it('set days + history; same-days quirk; clear; cross-tenant 404', async () => {
    const prepare = (days: number[]) => () =>
      [...new Set(days)].sort((a, b) => a - b);
    await expect(
      schedule.setSchedule(TENANT_A, 'emp-a', 'Fri', 'user-a', prepare([5])),
    ).resolves.toEqual({ days: [5] });
    let open = await scalar<{ n: number }>(
      TENANT_A,
      `SELECT count(*)::int AS n FROM "WeeklyOff"
       WHERE tenant_id = $1 AND "employeeId" = 'emp-a' AND "effectiveTo" IS NULL`,
    );
    expect(open.n).toBe(1);
    // Same days again: Prisma quirk preserved — open rows close,
    // none recreated, no extra history.
    await schedule.setSchedule(
      TENANT_A,
      'emp-a',
      'Fri',
      'user-a',
      prepare([5]),
    );
    open = await scalar<{ n: number }>(
      TENANT_A,
      `SELECT count(*)::int AS n FROM "WeeklyOff"
       WHERE tenant_id = $1 AND "employeeId" = 'emp-a' AND "effectiveTo" IS NULL`,
    );
    expect(open.n).toBe(0);
    const hist = await scalar<{ n: number }>(
      TENANT_A,
      `SELECT count(*)::int AS n FROM "EmploymentHistory"
       WHERE tenant_id = $1 AND "employeeId" = 'emp-a' AND field = 'weekly_off'`,
    );
    expect(hist.n).toBe(1);
    await schedule.setSchedule(
      TENANT_A,
      'emp-a',
      undefined,
      'user-a',
      prepare([5, 6]),
    );
    await schedule.setSchedule(
      TENANT_A,
      'emp-a',
      undefined,
      'user-a',
      prepare([]),
    );
    open = await scalar<{ n: number }>(
      TENANT_A,
      `SELECT count(*)::int AS n FROM "WeeklyOff"
       WHERE tenant_id = $1 AND "employeeId" = 'emp-a' AND "effectiveTo" IS NULL`,
    );
    expect(open.n).toBe(0);
    await expect(
      schedule.setSchedule(
        TENANT_A,
        'emp-b',
        undefined,
        'user-a',
        prepare([5]),
      ),
    ).rejects.toThrow('Employee not found');
  });
});

describe('addresses.writes golden', () => {
  const dto = {
    label: 'Home',
    fullName: 'Synthetic Person',
    phoneNumber: '01000000000',
    street: '1 Test Road',
    city: 'Dhaka',
  };
  it('first default, second default clears, setDefault/update/remove, isolation', async () => {
    const first = await addresses.create(TENANT_A, 'user-a', dto);
    expect(first.isDefault).toBe(true);
    expect(first.country).toBe('Bangladesh');
    assertZeroDiff(
      'address create read-back',
      await prismaA.address.findFirst({ where: { id: first.id } }),
      first,
    );
    const second = await addresses.create(TENANT_A, 'user-a', {
      ...dto,
      label: 'Office',
      isDefault: true,
    });
    const firstAfter = await prismaA.address.findFirst({
      where: { id: first.id },
    });
    expect(firstAfter.isDefault).toBe(false);
    const reset = await addresses.setDefault(TENANT_A, 'user-a', first.id);
    expect(reset.isDefault).toBe(true);
    const updated = await addresses.update(TENANT_A, 'user-a', second.id, {
      city: 'Chattogram',
    });
    expect(updated.city).toBe('Chattogram');
    // Cross-user and cross-tenant are indistinguishable 404s.
    await expect(
      addresses.update(TENANT_A, 'user-b', first.id, { city: 'X' }),
    ).rejects.toThrow('Address not found');
    await expect(
      addresses.remove(TENANT_B, 'user-a', first.id),
    ).rejects.toThrow('Address not found');
    await addresses.remove(TENANT_A, 'user-a', second.id);
    expect(
      await prismaA.address.findFirst({ where: { id: second.id } }),
    ).toBeNull();
    // Unknown user FK -> P2003 parity.
    const err = await addresses
      .create(TENANT_A, 'user-missing', dto)
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2003');
  });
});

describe('media.writes golden (metadata only)', () => {
  it('updateMeta/moveMedia do not bump updatedAt; cross-tenant 404', async () => {
    const updated = await media.updateMeta(TENANT_A, 'm-a', 'new alt');
    expect(updated.alt).toBe('new alt');
    expect(updated.updatedAt.toISOString()).toBe('2026-02-01T10:00:00.000Z');
    assertZeroDiff(
      'media updateMeta read-back',
      await prismaA.media.findFirst({ where: { id: 'm-a' } }),
      updated,
    );
    const kept = await media.updateMeta(TENANT_A, 'm-a', undefined);
    expect(kept.alt).toBe('new alt');
    await expect(media.moveMedia(TENANT_B, 'm-a', 'x')).rejects.toThrow(
      'Media not found',
    );
    const moved = await media.moveMedia(TENANT_A, 'm-a', 'winter');
    expect(moved.folder).toBe('winter');
    expect(moved.updatedAt.toISOString()).toBe('2026-02-01T10:00:00.000Z');
    await media.moveMedia(TENANT_A, 'm-a', 'summer/sale');
  });

  it('attach idempotent, detach, detachAll tenant isolation', async () => {
    const a1 = await media.attach(TENANT_A, 'm-a', 'product', 'p-1');
    const a2 = await media.attach(TENANT_A, 'm-a', 'product', 'p-1');
    expect(a2.id).toBe(a1.id);
    await media.attach(TENANT_B, 'm-b', 'product', 'p-1');
    await media.detachAll(TENANT_A, 'product', 'p-1');
    const remainingB = await scalar<{ n: number }>(
      TENANT_B,
      `SELECT count(*)::int AS n FROM "MediaAttachment" WHERE tenant_id = $1`,
    );
    expect(remainingB.n).toBe(1);
    await media.attach(TENANT_A, 'm-a', 'product', 'p-2');
    await media.detach(TENANT_A, 'm-a', 'product', 'p-2');
    const remainingA = await scalar<{ n: number }>(
      TENANT_A,
      `SELECT count(*)::int AS n FROM "MediaAttachment" WHERE tenant_id = $1`,
    );
    expect(remainingA.n).toBe(0);
    await expect(
      media.attach(TENANT_A, 'm-b', 'product', 'p-3'),
    ).rejects.toThrow('Media not found');
  });

  it('folder create ancestors/conflict, rename subtree, delete guards', async () => {
    await media.createFolder(TENANT_A, 'winter/coats');
    const folders = await scalar<{ paths: string }>(
      TENANT_A,
      `SELECT string_agg(path, ',' ORDER BY path) AS paths
       FROM "MediaFolder" WHERE tenant_id = $1 AND path LIKE 'winter%'`,
    );
    expect(folders.paths).toBe('winter,winter/coats');
    await expect(media.createFolder(TENANT_A, 'winter')).rejects.toThrow(
      /already exists/,
    );
    await expect(media.createFolder(TENANT_A, 'products')).rejects.toThrow(
      /already exists/,
    );

    await expect(media.deleteFolder(TENANT_A, 'summer')).rejects.toThrow(
      /not empty/,
    );
    await media.renameFolder(TENANT_A, 'summer', 'autumn');
    const mediaFolder = await scalar<{ folder: string }>(
      TENANT_A,
      `SELECT folder FROM "Media" WHERE tenant_id = $1 AND id = 'm-a'`,
    );
    expect(mediaFolder.folder).toBe('autumn/sale');
    const renamed = await scalar<{ paths: string }>(
      TENANT_A,
      `SELECT string_agg(path, ',' ORDER BY path) AS paths
       FROM "MediaFolder" WHERE tenant_id = $1 AND path LIKE 'autumn%'`,
    );
    expect(renamed.paths).toBe('autumn,autumn/sale');
    // Tenant B folders untouched.
    const bFolders = await scalar<{ n: number }>(
      TENANT_B,
      `SELECT count(*)::int AS n FROM "MediaFolder"
       WHERE tenant_id = $1 AND path LIKE 'summer%'`,
    );
    expect(bFolders.n).toBe(2);
    await expect(media.renameFolder(TENANT_A, 'nope', 'x')).rejects.toThrow(
      'Folder not found',
    );
    await media.deleteFolder(TENANT_A, 'winter/coats');
    await media.deleteFolder(TENANT_A, 'winter');
  });

  it('rollback: throw inside withTenant discards the insert', async () => {
    await expect(
      db.withTenant(TENANT_A, async (tx) => {
        await tx.query(
          `INSERT INTO "MediaFolder" (tenant_id, id, path, "createdAt", "updatedAt")
           VALUES ($1, 'mf-rollback', 'rollback', now(), now())`,
          [TENANT_A],
        );
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const row = await scalar<{ n: number }>(
      TENANT_A,
      `SELECT count(*)::int AS n FROM "MediaFolder"
       WHERE tenant_id = $1 AND path = 'rollback'`,
    );
    expect(row.n).toBe(0);
  });
});
