import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { TasksService } from '../tasks.service';
import { WarehousesService } from '../../warehouses/warehouses.service';

/**
 * Golden twin-path, packet35-B residue (flags OFF in prod):
 * tenant A = Prisma, tenant B = SQL ('tasks.timer',
 * 'tasks.reports', 'warehouses.bin-manage'), tenant C =
 * isolation. Pinned: timer lifecycle + duplicate/race refusals,
 * recalc exact, reports parity, bin move/guards/delete,
 * cross-tenant invisibility, salary/bank/NID sentinel absence
 * from reports output.
 *
 * Run: PACKET35B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet35b-residue.golden --runInBand
 */
const describeGolden =
  process.env.PACKET35B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;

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
CREATE TYPE "TaskStatus" AS ENUM ('backlog','todo','in progress','done','canceled');
CREATE TYPE "TaskLabel" AS ENUM ('bug','feature','documentation');
CREATE TYPE "TaskPriority" AS ENUM ('low','medium','high','critical');
CREATE TYPE "TaskTimeEntryStatus" AS ENUM ('active','paused','completed');
CREATE TYPE "EmployeeStatus" AS ENUM ('active','inactive','terminated','resigned','on_leave','suspended');
CREATE TYPE "EmploymentType" AS ENUM ('full_time','part_time','contract','internship');
CREATE TYPE "EmployeeGender" AS ENUM ('MALE','FEMALE','OTHER');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP','MACHINE','NONE');
CREATE TYPE "WarehouseType" AS ENUM ('main','showroom','storage');
CREATE TABLE "User" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL,
  "username" TEXT NOT NULL DEFAULT '', "email" TEXT NOT NULL,
  "betterAuthUserId" TEXT);
CREATE TABLE "Department" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "description" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Designation" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "level" INT NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Employee" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "betterAuthUserId" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "departmentId" TEXT, "designationId" TEXT, "accessPresetId" TEXT,
  "reportingToId" TEXT,
  "employmentType" "EmploymentType" NOT NULL DEFAULT 'full_time',
  "status" "EmployeeStatus" NOT NULL DEFAULT 'active',
  "joiningDate" ${TS}, "exitDate" TIMESTAMP(3), "salary" DECIMAL(10,2),
  "bankAccountNo" TEXT, "bankName" TEXT, "profilePictureUrl" TEXT,
  "notes" TEXT, "dateOfBirth" TIMESTAMP(3), "gender" "EmployeeGender",
  "nationality" TEXT, "nidNumber" TEXT, "presentAddress" TEXT,
  "permanentAddress" TEXT, "emergencyContactName" TEXT,
  "emergencyContactPhone" TEXT, "emergencyContactRelation" TEXT,
  "confirmationDate" TIMESTAMP(3), "exitReason" TEXT,
  "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Task" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "displayId" TEXT NOT NULL, "title" TEXT NOT NULL,
  "status" "TaskStatus" NOT NULL DEFAULT 'todo',
  "label" "TaskLabel" NOT NULL DEFAULT 'feature',
  "priority" "TaskPriority" NOT NULL DEFAULT 'medium',
  "assignee" TEXT, "assignedEmployeeId" TEXT, "description" TEXT,
  "dueDate" TIMESTAMP(3), "estimatedMinutes" INT,
  "actualMinutes" INT NOT NULL DEFAULT 0, "createdById" TEXT NOT NULL,
  "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("tenant_id", "displayId"));
CREATE TABLE "TaskTimeEntry" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "taskId" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "startedAt" ${TS}, "endedAt" TIMESTAMP(3),
  "durationSec" INT NOT NULL DEFAULT 0,
  "status" "TaskTimeEntryStatus" NOT NULL DEFAULT 'completed',
  "notes" TEXT, "source" TEXT NOT NULL DEFAULT 'manual',
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE UNIQUE INDEX "TaskTimeEntry_one_active_per_task_employee_idx"
  ON "TaskTimeEntry" ("tenant_id", "taskId", "employeeId")
  WHERE status = 'active';
CREATE TABLE "Warehouse" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
  "type" "WarehouseType" NOT NULL DEFAULT 'main', "address" TEXT,
  "city" TEXT, "country" TEXT NOT NULL DEFAULT 'Bangladesh',
  "phone" TEXT, "email" TEXT, "logoUrl" TEXT, "hours" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Zone" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "warehouseId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Rack" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "zoneId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Shelf" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "rackId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "BinLocation" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "warehouseId" TEXT NOT NULL, "code" TEXT NOT NULL, "zoneId" TEXT,
  "rackId" TEXT, "shelfId" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" ${TS}, UNIQUE ("warehouseId", "code"));
CREATE TABLE "PhysicalInventory" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "binLocationId" TEXT);
CREATE TABLE "PhysicalReservationAllocation" (${TENANT_COL},
  "id" TEXT NOT NULL PRIMARY KEY, "binLocationId" TEXT);
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "defaultBinLocationId" TEXT);
CREATE TABLE "ProductVariant" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "binLocationId" TEXT);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['User','Department','Designation','Employee','Task','TaskTimeEntry','Warehouse','Zone','Rack','Shelf','BinLocation','PhysicalInventory','PhysicalReservationAllocation','Product','ProductVariant'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEYS = ['tasks.timer', 'tasks.reports', 'warehouses.bin-manage'];
const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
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

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    await q(
      `INSERT INTO "User" (tenant_id,id,"firstName","lastName",email,"betterAuthUserId") VALUES ($1,$2,'Rahim','Uddin','r@x.test','central-1')`,
      [tenantId, `user-${sfx}`],
    );
    await q(
      `INSERT INTO "Department" (tenant_id,id,name,slug) VALUES ($1,$2,'Ops','ops')`,
      [tenantId, `dept-${sfx}`],
    );
    await q(
      `INSERT INTO "Designation" (tenant_id,id,name,slug) VALUES ($1,$2,'Lead','lead')`,
      [tenantId, `desg-${sfx}`],
    );
    await q(
      `INSERT INTO "Employee" (tenant_id,id,"betterAuthUserId","employeeId","departmentId","designationId",salary,"bankAccountNo","nidNumber","createdAt") VALUES ($1,$2,'central-1','EMP-1',$3,$4,99999.99,'SENTINEL-BANK','SENTINEL-NID','2026-01-01T00:00:00Z')`,
      [tenantId, `emp-${sfx}`, `dept-${sfx}`, `desg-${sfx}`],
    );
    await q(
      `INSERT INTO "Task" (tenant_id,id,"displayId",title,status,"createdById","createdAt","updatedAt") VALUES ($1,$2,'TASK-1','Fix shelf','todo',$3,'2026-01-05T00:00:00Z','2026-01-05T00:00:00Z'),($1,$4,'TASK-2','Done task','done',$3,'2026-01-06T00:00:00Z','2026-01-07T00:00:00Z')`,
      [tenantId, `task-${sfx}`, `user-${sfx}`, `task2-${sfx}`],
    );
    await q(
      `UPDATE "Task" SET "assignedEmployeeId"=$2 WHERE tenant_id=$1 AND id=$3`,
      [tenantId, `emp-${sfx}`, `task2-${sfx}`],
    );
    await q(
      `INSERT INTO "TaskTimeEntry" (tenant_id,id,"taskId","employeeId","startedAt","endedAt","durationSec",status) VALUES ($1,$2,$3,$4,'2026-01-06T01:00:00Z','2026-01-06T02:00:00Z',3600,'completed')`,
      [tenantId, `te-seed-${sfx}`, `task2-${sfx}`, `emp-${sfx}`],
    );
    await q(
      `INSERT INTO "Warehouse" (tenant_id,id,name,slug) VALUES ($1,$2,'Main','main'),($1,$3,'Showroom','show')`,
      [tenantId, `wh1-${sfx}`, `wh2-${sfx}`],
    );
    await q(
      `INSERT INTO "Zone" (tenant_id,id,"warehouseId",name) VALUES ($1,$2,$3,'Z1'),($1,$4,$5,'Z2')`,
      [tenantId, `zone1-${sfx}`, `wh1-${sfx}`, `zone2-${sfx}`, `wh2-${sfx}`],
    );
    await q(
      `INSERT INTO "Rack" (tenant_id,id,"zoneId",name) VALUES ($1,$2,$3,'R2')`,
      [tenantId, `rack2-${sfx}`, `zone2-${sfx}`],
    );
    await q(
      `INSERT INTO "BinLocation" (tenant_id,id,"warehouseId",code,"zoneId") VALUES ($1,$2,$3,'A1',$4),($1,$5,$3,'A2',NULL),($1,$6,$7,'B1',NULL)`,
      [
        tenantId, `bin-${sfx}`, `wh1-${sfx}`, `zone1-${sfx}`,
        `bin-guard-${sfx}`, `bin-dup-${sfx}`, `wh2-${sfx}`,
      ],
    );
    await q(
      `INSERT INTO "PhysicalInventory" (tenant_id,id,"binLocationId") VALUES ($1,$2,$3)`,
      [tenantId, `pi-${sfx}`, `bin-guard-${sfx}`],
    );
  });
}

const tasksSvc = (on: boolean) =>
  new TasksService(prismaA, db, flags(on));
const whSvc = (on: boolean) =>
  new WarehousesService(prismaA, db, flags(on));
const strip = (v: unknown) =>
  JSON.parse(
    JSON.stringify(v, (k, val) => {
      if (typeof val !== 'string') return val;
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(val))
        return 'uuid';
      if (/^2026-(?!01-)/.test(val)) return 'now-ish';
      return val.replace(/-[abc]$/, '-x');
    }),
  );

describeGolden('packet35-B residue golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet35b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet35b',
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

  it('timer lifecycle parity + refusals + race', async () => {
    const off = tasksSvc(false);
    const on = tasksSvc(true);
    const run = async (
      tenantId: string,
      svc: TasksService,
      sfx: string,
    ) => {
      const started: any = await inTenant(tenantId, () =>
        svc.startTimer(`task-${sfx}`, { employeeId: `emp-${sfx}` }),
      );
      expect(started.status).toBe('active');
      expect(started.employee).toBeUndefined();
      await expect(
        inTenant(tenantId, () =>
          svc.startTimer(`task-${sfx}`, { employeeId: `emp-${sfx}` }),
        ),
      ).rejects.toThrow('A timer is already running');
      const paused: any = await inTenant(tenantId, () =>
        svc.pauseTimer(`task-${sfx}`, { employeeId: `emp-${sfx}` }),
      );
      expect(paused.status).toBe('paused');
      // Pin duration for exact recalc parity.
      await db.withTenant(tenantId, async (tx) => {
        await tx.query(
          `UPDATE "TaskTimeEntry" SET "durationSec"=1800 WHERE tenant_id=$1 AND id=$2`,
          [tenantId, paused.id],
        );
      });
      const resumed: any = await inTenant(tenantId, () =>
        svc.resumeTimer(`task-${sfx}`, { employeeId: `emp-${sfx}` }),
      );
      expect(resumed.status).toBe('active');
      const stopped: any = await inTenant(tenantId, () =>
        svc.stopTimer(`task-${sfx}`, {
          employeeId: `emp-${sfx}`,
          markDone: true,
        }),
      );
      expect(stopped.status).toBe('completed');
      await db.withTenant(tenantId, async (tx) => {
        await tx.query(
          `UPDATE "TaskTimeEntry" SET "durationSec"=600 WHERE tenant_id=$1 AND id=$2`,
          [tenantId, stopped.id],
        );
      });
      const logged: any = await inTenant(tenantId, () =>
        svc.logTime(`task-${sfx}`, {
          employeeId: `emp-${sfx}`,
          durationMinutes: 30,
          startedAt: '2026-01-08T00:00:00.000Z',
        }),
      );
      expect(logged.durationSec).toBe(1800);
      const taskRows = await db.withTenant(tenantId, (tx) =>
        tx.query(
          `SELECT status::text AS status, "assignedEmployeeId", "actualMinutes" FROM "Task" WHERE tenant_id=$1 AND id=$2`,
          [tenantId, `task-${sfx}`],
        ),
      );
      // ceil((1800 paused + 600 completed + 1800 logged)/60) = 70
      expect(taskRows[0].actualMinutes).toBe(70);
      expect(taskRows[0].status).toBe('done');
      expect(taskRows[0].assignedEmployeeId).toBe(`emp-${sfx}`);
      await expect(
        inTenant(tenantId, () =>
          svc.pauseTimer(`task-${sfx}`, { employeeId: `emp-${sfx}` }),
        ),
      ).rejects.toThrow('No active timer');
      await expect(
        inTenant(tenantId, () =>
          svc.logTime('task-missing', {
            employeeId: `emp-${sfx}`,
            durationMinutes: 5,
          }),
        ),
      ).rejects.toThrow('Task not found');
    };
    await run(TENANT_A, off, 'a');
    await run(TENANT_B, on, 'b');
    // Concurrent start race on B: exactly one wins.
    const race = await Promise.allSettled([
      inTenant(TENANT_B, () =>
        on.startTimer('task2-b', { employeeId: 'emp-b' }),
      ),
      inTenant(TENANT_B, () =>
        on.startTimer('task2-b', { employeeId: 'emp-b' }),
      ),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(race.filter((r) => r.status === 'rejected')).toHaveLength(1);
    // Cross-tenant: B cannot start timer on A-only task id shape.
    await expect(
      inTenant(TENANT_C, () =>
        on.startTimer('task-a', { employeeId: 'emp-c' }),
      ),
    ).rejects.toThrow('Task not found');
  });

  it('reports parity + sentinel absence + isolation', async () => {
    const off = tasksSvc(false);
    const on = tasksSvc(true);
    const entriesA: any = await inTenant(TENANT_A, () =>
      off.getTimeEntries('task-a', 1, 20),
    );
    const entriesB: any = await inTenant(TENANT_B, () =>
      on.getTimeEntries('task-b', 1, 20),
    );
    expect(strip(entriesB)).toEqual(strip(entriesA));
    expect(entriesB.data[0].employee.betterAuthUser.name).toContain('Rahim');

    const query = { from: '2026-01-01', to: '2026-01-31' };
    const prodA: any = await inTenant(TENANT_A, () =>
      off.getProductivityReport(query),
    );
    const prodB: any = await inTenant(TENANT_B, () =>
      on.getProductivityReport(query),
    );
    expect(strip(prodB)).toEqual(strip(prodA));
    expect(prodB.data[0].assigned).toBe(2);
    expect(prodB.data[0].completed).toBe(1);
    expect(prodB.data[0].timeSpentMinutes).toBe(90);
    expect(JSON.stringify(prodB)).not.toMatch(/SENTINEL|99999/);

    const listA: any = await inTenant(TENANT_A, () =>
      off.getEmployeeTaskList('emp-a', {}),
    );
    const listB: any = await inTenant(TENANT_B, () =>
      on.getEmployeeTaskList('emp-b', {}),
    );
    expect(strip(listB)).toEqual(strip(listA));
    // Isolation: C employee list via B context is empty.
    const iso: any = await inTenant(TENANT_B, () =>
      on.getEmployeeTaskList('emp-c', {}),
    );
    expect(iso.data).toHaveLength(0);
  });

  it('bin move/guards/delete parity', async () => {
    const off = whSvc(false);
    const on = whSvc(true);
    const run = async (
      tenantId: string,
      svc: WarehousesService,
      sfx: string,
    ) => {
      // Move bin A1 wh1 -> wh2 with target hierarchy.
      const moved: any = await inTenant(tenantId, () =>
        svc.updateBinLocation(`bin-${sfx}`, {
          warehouseId: `wh2-${sfx}`,
          zoneId: `zone2-${sfx}`,
          rackId: `rack2-${sfx}`,
        } as never),
      );
      expect(moved.warehouseId).toBe(`wh2-${sfx}`);
      expect(moved.zoneId).toBe(`zone2-${sfx}`);
      // Duplicate code in target warehouse (B1 exists in wh2).
      await expect(
        inTenant(tenantId, () =>
          svc.updateBinLocation(`bin-${sfx}`, { code: 'B1' } as never),
        ),
      ).rejects.toThrow('Bin code already in use');
      // Zone from wrong warehouse on move back.
      await expect(
        inTenant(tenantId, () =>
          svc.updateBinLocation(`bin-${sfx}`, {
            warehouseId: `wh1-${sfx}`,
            zoneId: `zone2-${sfx}`,
          } as never),
        ),
      ).rejects.toThrow('Zone does not belong to the target warehouse');
      // Guarded delete.
      await expect(
        inTenant(tenantId, () => svc.deleteBinLocation(`bin-guard-${sfx}`)),
      ).rejects.toThrow('physical inventory records');
      // Clean delete returns row.
      const deleted: any = await inTenant(tenantId, () =>
        svc.deleteBinLocation(`bin-dup-${sfx}`),
      );
      expect(deleted.code).toBe('B1');
      await expect(
        inTenant(tenantId, () => svc.deleteBinLocation(`bin-dup-${sfx}`)),
      ).rejects.toThrow('Bin location not found');
    };
    await run(TENANT_A, off, 'a');
    await run(TENANT_B, on, 'b');
    await expect(
      inTenant(TENANT_C, () => on.deleteBinLocation('bin-a')),
    ).rejects.toThrow('Bin location not found');
  });
});
