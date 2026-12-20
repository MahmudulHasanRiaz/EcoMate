import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { TasksDrizzleRepository } from '../../src/tasks/tasks-drizzle.repository';
import type { TaskListReadQuery } from '../../src/tasks/tasks-drizzle.repository';
import { HrLeaveDrizzleRepository } from '../../src/hr-leave/hr-leave-drizzle.repository';
import { AddressesDrizzleRepository } from '../../src/addresses/addresses-drizzle.repository';
import { HrShiftsDrizzleRepository } from '../../src/hr-shifts/hr-shifts-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet-7 batches (PLAN-v3
 * §5/§3, DEC-22): tasks (findAll/findOne incl. latest-20
 * timeEntries), hr-leave (listTypes/listRequests), addresses
 * (findAll/findOne, user-scoped), hr-shifts
 * (listPresets/getPreset incl. open assignments).
 *
 * New path = the real Drizzle repositories on DatabaseService
 * .withTenant (explicit tenant_id predicate + RLS). Old-shape =
 * parameterized SQL on a raw pg client with the tenant GUC set
 * tx-locally by hand and NO explicit tenant predicate anywhere —
 * what Prisma effectively executes under RLS alone — mapped in JS
 * to the Prisma result shape (incl. the TaskStatus DB label
 * 'in progress' -> Prisma 'in_progress' translation and nested
 * includes). Canonical-JSON zero-diff required every case.
 *
 * All nine tables ("Task", "TaskTimeEntry", "User", "Employee",
 * "LeaveType", "LeaveRequest", "Address", "ShiftPreset",
 * "ShiftAssignment") are tenant tables: FORCE RLS +
 * tenant_isolation policy + guard trigger; no-GUC raw reads see
 * 0 rows. There is no global table in this packet.
 *
 * Deliberate deviations, both sides equally: list orderings add
 * the repositories' unique tiebreakers (task id in sort
 * direction, time-entry id DESC, leave-type id ASC, leave-request
 * id DESC, address id DESC, preset id ASC, nested assignment
 * id ASC). Production Prisma orders by the sort key only (nested
 * includes unordered), so tie order there is unspecified; seeds
 * include such pairs. ShiftPreset.name is unique per tenant, so
 * its id tiebreaker is unobservable by construction.
 *
 * Seeds: two tenants with overlapping displayIds, usernames,
 * emails, employee codes, leave name/codes, shift name/codes,
 * address label/name/phone; nulls on every nullable column the
 * repositories emit; createdAt/startedAt/(isDefault,createdAt)
 * ties; enum 'in progress' stored + filtered; ILIKE
 * metacharacters (%, _, \) in task title AND description; Bangla
 * text; 22 time entries on one task (latest-20 cap, startedAt
 * tie at the top, active/paused/completed, null endedAt/notes);
 * closed (effectiveTo set) vs open shift assignments; inactive
 * leave type + shift preset; a userId-NULL address and an address
 * owned by another user / by tenant A's userId inside tenant B
 * (cross-user + cross-tenant negatives); corrupt cross-tenant
 * references (task createdBy/assignedEmployee, time-entry
 * employee/taskId, leave type/employee, shift assignment
 * preset — both directions) that neither path may resolve or
 * leak. FK constraints are deliberately omitted from the DDL
 * (packet6 precedent) so those corrupt rows can exist; column
 * types/defaults/uniques/PKs/enums mirror prisma/schema.prisma
 * models Task, TaskTimeEntry, UserProfile (@@map "User"),
 * Employee, LeaveType, LeaveRequest, Address, ShiftPreset,
 * ShiftAssignment; RLS/guard posture mirrors packet6 / the
 * 0002_rls_and_tenant_guards migration. UserProfile's pg_trgm
 * GIN indexes are omitted (extension indexes, no read semantics).
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';

const TENANT_TABLES = [
  'Task', 'TaskTimeEntry', 'User', 'Employee', 'LeaveType',
  'LeaveRequest', 'Address', 'ShiftPreset', 'ShiftAssignment',
];

const TENANT_COL =
  `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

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

CREATE TYPE "TaskStatus" AS ENUM ('backlog', 'todo', 'in progress', 'done', 'canceled');
CREATE TYPE "TaskLabel" AS ENUM ('bug', 'feature', 'documentation');
CREATE TYPE "TaskPriority" AS ENUM ('low', 'medium', 'high', 'critical');
CREATE TYPE "TaskTimeEntryStatus" AS ENUM ('active', 'paused', 'completed');
CREATE TYPE "UserStatus" AS ENUM ('active', 'inactive', 'invited', 'suspended');
CREATE TYPE "EmploymentType" AS ENUM ('full_time', 'part_time', 'contract', 'internship');
CREATE TYPE "EmployeeStatus" AS ENUM ('active', 'inactive', 'terminated', 'resigned', 'on_leave', 'suspended');
CREATE TYPE "EmployeeGender" AS ENUM ('MALE', 'FEMALE', 'OTHER');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP', 'MACHINE', 'NONE');
CREATE TYPE "LeaveStatus" AS ENUM ('pending', 'approved', 'rejected', 'cancelled');

CREATE TABLE "User" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL,
    "username" TEXT NOT NULL, "email" TEXT NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "betterAuthUserId" TEXT,
    "status" "UserStatus" NOT NULL DEFAULT 'active',
    "moduleAccess" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "User_tenant_id_username_key" ON "User"("tenant_id", "username");
CREATE UNIQUE INDEX "User_tenant_id_email_key" ON "User"("tenant_id", "email");
CREATE UNIQUE INDEX "User_tenant_id_betterAuthUserId_key" ON "User"("tenant_id", "betterAuthUserId");

CREATE TABLE "Employee" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "betterAuthUserId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL, "departmentId" TEXT,
    "designationId" TEXT, "accessPresetId" TEXT, "reportingToId" TEXT,
    "employmentType" "EmploymentType" NOT NULL DEFAULT 'full_time',
    "status" "EmployeeStatus" NOT NULL DEFAULT 'active',
    "joiningDate" TIMESTAMP(3) NOT NULL, "exitDate" TIMESTAMP(3),
    "salary" DECIMAL(10,2), "bankAccountNo" TEXT, "bankName" TEXT,
    "profilePictureUrl" TEXT, "notes" TEXT,
    "dateOfBirth" TIMESTAMP(3), "gender" "EmployeeGender",
    "nationality" TEXT, "nidNumber" TEXT, "presentAddress" TEXT,
    "permanentAddress" TEXT, "emergencyContactName" TEXT,
    "emergencyContactPhone" TEXT, "emergencyContactRelation" TEXT,
    "confirmationDate" TIMESTAMP(3), "exitReason" TEXT,
    "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Employee_tenant_id_employeeId_key" ON "Employee"("tenant_id", "employeeId");
CREATE UNIQUE INDEX "Employee_tenant_id_betterAuthUserId_key" ON "Employee"("tenant_id", "betterAuthUserId");

CREATE TABLE "Task" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "displayId" TEXT NOT NULL, "title" TEXT NOT NULL,
    "status" "TaskStatus" NOT NULL DEFAULT 'todo',
    "label" "TaskLabel" NOT NULL DEFAULT 'feature',
    "priority" "TaskPriority" NOT NULL DEFAULT 'medium',
    "assignee" TEXT, "assignedEmployeeId" TEXT, "description" TEXT,
    "dueDate" TIMESTAMP(3), "estimatedMinutes" INTEGER,
    "actualMinutes" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Task_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Task_tenant_id_displayId_key" ON "Task"("tenant_id", "displayId");
CREATE INDEX "Task_tenant_id_status_idx" ON "Task"("tenant_id", "status");

CREATE TABLE "TaskTimeEntry" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "taskId" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3), "durationSec" INTEGER NOT NULL DEFAULT 0,
    "status" "TaskTimeEntryStatus" NOT NULL DEFAULT 'completed',
    "notes" TEXT, "source" TEXT NOT NULL DEFAULT 'manual',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TaskTimeEntry_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TaskTimeEntry_tenant_id_taskId_idx" ON "TaskTimeEntry"("tenant_id", "taskId");

CREATE TABLE "LeaveType" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "code" TEXT NOT NULL,
    "daysPerYear" INTEGER NOT NULL,
    "isPaid" BOOLEAN NOT NULL DEFAULT true,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LeaveType_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LeaveType_tenant_id_name_key" ON "LeaveType"("tenant_id", "name");
CREATE UNIQUE INDEX "LeaveType_tenant_id_code_key" ON "LeaveType"("tenant_id", "code");

CREATE TABLE "LeaveRequest" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL, "typeId" TEXT NOT NULL,
    "startDate" TIMESTAMP(3) NOT NULL, "endDate" TIMESTAMP(3) NOT NULL,
    "days" INTEGER NOT NULL, "reason" TEXT NOT NULL,
    "status" "LeaveStatus" NOT NULL DEFAULT 'pending',
    "decisionNote" TEXT, "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3), "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LeaveRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "LeaveRequest_tenant_id_status_idx" ON "LeaveRequest"("tenant_id", "status");

CREATE TABLE "Address" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "userId" TEXT, "label" TEXT NOT NULL,
    "fullName" TEXT NOT NULL, "phoneNumber" TEXT NOT NULL,
    "street" TEXT NOT NULL, "city" TEXT NOT NULL, "state" TEXT,
    "zipCode" TEXT, "country" TEXT NOT NULL DEFAULT 'Bangladesh',
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL, "customerProfileId" TEXT,
    CONSTRAINT "Address_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Address_tenant_id_userId_idx" ON "Address"("tenant_id", "userId");

CREATE TABLE "ShiftPreset" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "code" TEXT NOT NULL,
    "startTime" TEXT NOT NULL, "endTime" TEXT NOT NULL,
    "graceMinutes" INTEGER NOT NULL DEFAULT 10,
    "breakMinutes" INTEGER NOT NULL DEFAULT 60,
    "standardMinutes" INTEGER NOT NULL,
    "overnight" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true, "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ShiftPreset_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ShiftPreset_tenant_id_name_key" ON "ShiftPreset"("tenant_id", "name");
CREATE UNIQUE INDEX "ShiftPreset_tenant_id_code_key" ON "ShiftPreset"("tenant_id", "code");

CREATE TABLE "ShiftAssignment" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
    "shiftPresetId" TEXT NOT NULL, "dayOfWeek" INTEGER NOT NULL,
    "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "effectiveTo" TIMESTAMP(3), "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ShiftAssignment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ShiftAssignment_employeeId_dayOfWeek_effectiveFrom_key"
  ON "ShiftAssignment"("employeeId", "dayOfWeek", "effectiveFrom");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Task','TaskTimeEntry','User','Employee','LeaveType',
    'LeaveRequest','Address','ShiftPreset','ShiftAssignment'
  ] LOOP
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
let oldPool: Pool;
let tasks: TasksDrizzleRepository;
let hrLeave: HrLeaveDrizzleRepository;
let addresses: AddressesDrizzleRepository;
let hrShifts: HrShiftsDrizzleRepository;

function serviceConfig(connectionString: string, poolMax = 4): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet7',
  };
}

type SeedRow = Record<string, unknown>;

/** Insert seed rows through withTenant, omitting tenant_id (GUC default + guard stamp it). */
async function seed(tenantId: string, table: string, rows: SeedRow[]): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

const T = (d: string) => `${d}T10:00:00.000Z`;

async function seedAll(): Promise<void> {
  // --- users (same username/email in B; A2 unlinked legacy row) ---
  await seed(TENANT_A, 'User', [
    { id: 'user-a-1', firstName: 'রহিম', lastName: 'উদ্দিন', username: 'rahim', email: 'rahim@example.test', phoneNumber: '+8801000000001', emailVerified: true, betterAuthUserId: 'bau-a-1', status: 'active', moduleAccess: ['packing'], createdAt: T('2026-01-05'), updatedAt: T('2026-01-06') },
    { id: 'user-a-2', firstName: 'Karim', lastName: 'Hasan', username: 'karim', email: 'karim@example.test', phoneNumber: '+8801000000002', emailVerified: false, betterAuthUserId: null, status: 'invited', moduleAccess: [], createdAt: T('2026-01-05'), updatedAt: T('2026-01-06') },
  ]);
  await seed(TENANT_B, 'User', [
    { id: 'user-b-1', firstName: 'B Rahim', lastName: 'Uddin', username: 'rahim', email: 'rahim@example.test', phoneNumber: '+8801000000001', emailVerified: true, betterAuthUserId: 'bau-b-1', status: 'active', moduleAccess: [], createdAt: T('2026-01-05'), updatedAt: T('2026-01-06') },
  ]);

  // --- employees (same employeeId code in B; A2 null picture) ---
  const empBase = {
    departmentId: null, designationId: null, accessPresetId: null,
    reportingToId: null, exitDate: null, salary: null,
    bankAccountNo: null, bankName: null, profilePictureUrl: null,
    notes: null, dateOfBirth: null, gender: null, nationality: null,
    nidNumber: null, presentAddress: null, permanentAddress: null,
    emergencyContactName: null, emergencyContactPhone: null,
    emergencyContactRelation: null, confirmationDate: null,
    exitReason: null,
  };
  await seed(TENANT_A, 'Employee', [
    { ...empBase, id: 'emp-a-1', betterAuthUserId: 'bau-a-1', employeeId: 'EMP-001', employmentType: 'full_time', status: 'active', joiningDate: T('2025-06-01'), salary: '50000.50', profilePictureUrl: 'https://cdn.example.test/a1.png', gender: 'MALE', attendanceMethod: 'APP', createdAt: T('2026-01-05'), updatedAt: T('2026-01-06') },
    { ...empBase, id: 'emp-a-2', betterAuthUserId: 'bau-a-2', employeeId: 'EMP-002', employmentType: 'part_time', status: 'on_leave', joiningDate: T('2025-07-01'), attendanceMethod: 'NONE', createdAt: T('2026-01-05'), updatedAt: T('2026-01-06') },
  ]);
  await seed(TENANT_B, 'Employee', [
    { ...empBase, id: 'emp-b-1', betterAuthUserId: 'bau-b-1', employeeId: 'EMP-001', employmentType: 'contract', status: 'active', joiningDate: T('2025-06-01'), profilePictureUrl: 'https://cdn.example.test/b1.png', attendanceMethod: 'MACHINE', createdAt: T('2026-01-05'), updatedAt: T('2026-01-06') },
  ]);

  // --- tasks (createdAt tie a-001/a-002; 'in progress' stored;
  // ILIKE metachars in a-002 title + a-006 description; nulls on
  // a-002/a-005; corrupt a-005 createdBy/assignedEmployee -> B;
  // same displayId/title/status in B) ---
  const taskNulls = {
    assignee: null, assignedEmployeeId: null, description: null,
    dueDate: null, estimatedMinutes: null,
  };
  await seed(TENANT_A, 'Task', [
    { ...taskNulls, id: 't-a-001', displayId: 'TASK-1', title: 'ঈদ ক্যাম্পেইন চালু', status: 'in progress', label: 'feature', priority: 'high', assignee: 'রহিম', assignedEmployeeId: 'emp-a-1', description: 'ঈদের অফার পেজ তৈরি', dueDate: T('2026-02-10'), estimatedMinutes: 120, actualMinutes: 30, createdById: 'user-a-1', createdAt: T('2026-02-03'), updatedAt: T('2026-02-04') },
    { ...taskNulls, id: 't-a-002', displayId: 'TASK-2', title: 'Fix 100%_x \\ bug ঢাকা', status: 'todo', label: 'bug', priority: 'critical', actualMinutes: 0, createdById: 'user-a-2', createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    { ...taskNulls, id: 't-a-003', displayId: 'TASK-3', title: 'Write docs', status: 'backlog', label: 'documentation', priority: 'low', assignedEmployeeId: 'emp-a-2', description: 'API docs', dueDate: T('2026-02-08'), estimatedMinutes: 60, actualMinutes: 0, createdById: 'user-a-1', createdAt: T('2026-02-02'), updatedAt: T('2026-02-02') },
    { ...taskNulls, id: 't-a-004', displayId: 'TASK-4', title: 'Ship banner', status: 'done', label: 'feature', priority: 'medium', assignedEmployeeId: 'emp-a-1', description: 'Homepage banner', dueDate: T('2026-02-09'), estimatedMinutes: 45, actualMinutes: 50, createdById: 'user-a-2', createdAt: T('2026-02-04'), updatedAt: T('2026-02-05') },
    // Corrupt: tenant A row referencing tenant B's user + employee.
    { ...taskNulls, id: 't-a-005', displayId: 'TASK-5', title: 'Corrupt refs', status: 'canceled', label: 'bug', priority: 'low', assignedEmployeeId: 'emp-b-1', actualMinutes: 0, createdById: 'user-b-1', createdAt: T('2026-02-01'), updatedAt: T('2026-02-01') },
    { ...taskNulls, id: 't-a-006', displayId: 'TASK-6', title: 'Plain title', status: 'in progress', label: 'feature', priority: 'medium', assignedEmployeeId: 'emp-a-2', description: 'Contains 50%_y \\ note', dueDate: T('2026-02-11'), estimatedMinutes: 90, actualMinutes: 15, createdById: 'user-a-1', createdAt: T('2026-02-05'), updatedAt: T('2026-02-05') },
  ]);
  await seed(TENANT_B, 'Task', [
    { ...taskNulls, id: 't-b-001', displayId: 'TASK-1', title: 'ঈদ ক্যাম্পেইন চালু', status: 'in progress', label: 'feature', priority: 'high', assignedEmployeeId: 'emp-b-1', description: 'B ঈদ', dueDate: T('2026-02-10'), estimatedMinutes: 120, actualMinutes: 5, createdById: 'user-b-1', createdAt: T('2026-02-03'), updatedAt: T('2026-02-04') },
    { ...taskNulls, id: 't-b-002', displayId: 'TASK-2', title: 'B only task', status: 'todo', label: 'bug', priority: 'low', actualMinutes: 0, createdById: 'user-b-1', createdAt: T('2026-02-06'), updatedAt: T('2026-02-06') },
  ]);

  // --- time entries: 22 on t-a-001 (latest-20 cap; startedAt tie
  // te-a-021/022 at the top; te-a-022 active + null endedAt/notes
  // + corrupt employee emp-b-1; te-a-021 paused), one on t-a-002,
  // corrupt A entry pointing at B's task and vice versa ---
  const entries: SeedRow[] = [];
  for (let i = 1; i <= 22; i++) {
    const id = `te-a-${String(i).padStart(3, '0')}`;
    entries.push({
      id,
      taskId: 't-a-001',
      employeeId: i % 2 === 0 ? 'emp-a-2' : 'emp-a-1',
      startedAt: `2026-02-${String(Math.min(i, 21)).padStart(2, '0')}T09:00:00.000Z`,
      endedAt: `2026-02-${String(Math.min(i, 21)).padStart(2, '0')}T10:00:00.000Z`,
      durationSec: i * 60,
      status: 'completed',
      notes: i % 3 === 0 ? null : `note ${i}`,
      source: i % 2 === 0 ? 'timer' : 'manual',
      createdAt: T('2026-02-03'),
      updatedAt: T('2026-02-03'),
    });
  }
  Object.assign(entries[20], { status: 'paused', notes: 'paused note' });
  Object.assign(entries[21], {
    employeeId: 'emp-b-1', status: 'active', endedAt: null, notes: null,
  });
  entries.push({
    id: 'te-a-other', taskId: 't-a-002', employeeId: 'emp-a-1',
    startedAt: T('2026-02-03'), endedAt: null, durationSec: 0,
    status: 'active', notes: null, source: 'manual',
    createdAt: T('2026-02-03'), updatedAt: T('2026-02-03'),
  });
  // Corrupt: A entry on B's task; B entry on A's task (below).
  entries.push({
    id: 'te-a-corrupt', taskId: 't-b-001', employeeId: 'emp-a-1',
    startedAt: T('2026-02-07'), endedAt: T('2026-02-07'), durationSec: 60,
    status: 'completed', notes: 'corrupt', source: 'manual',
    createdAt: T('2026-02-07'), updatedAt: T('2026-02-07'),
  });
  await seed(TENANT_A, 'TaskTimeEntry', entries);
  await seed(TENANT_B, 'TaskTimeEntry', [
    { id: 'te-b-001', taskId: 't-b-001', employeeId: 'emp-b-1', startedAt: T('2026-02-03'), endedAt: T('2026-02-03'), durationSec: 3600, status: 'completed', notes: 'B note', source: 'manual', createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    { id: 'te-b-corrupt', taskId: 't-a-001', employeeId: 'emp-b-1', startedAt: T('2026-02-08'), endedAt: null, durationSec: 0, status: 'active', notes: null, source: 'timer', createdAt: T('2026-02-08'), updatedAt: T('2026-02-08') },
  ]);

  // --- leave types (createdAt tie a-001/a-002; inactive a-003;
  // same name/code in B with different days) ---
  await seed(TENANT_A, 'LeaveType', [
    { id: 'lt-a-001', name: 'Annual', code: 'AL', daysPerYear: 20, isPaid: true, isActive: true, createdAt: T('2026-01-10'), updatedAt: T('2026-01-10') },
    { id: 'lt-a-002', name: 'Sick', code: 'SL', daysPerYear: 14, isPaid: true, isActive: true, createdAt: T('2026-01-10'), updatedAt: T('2026-01-11') },
    { id: 'lt-a-003', name: 'Unpaid', code: 'UL', daysPerYear: 30, isPaid: false, isActive: false, createdAt: T('2026-01-09'), updatedAt: T('2026-01-09') },
  ]);
  await seed(TENANT_B, 'LeaveType', [
    { id: 'lt-b-001', name: 'Annual', code: 'AL', daysPerYear: 25, isPaid: true, isActive: true, createdAt: T('2026-01-10'), updatedAt: T('2026-01-10') },
  ]);

  // --- leave requests (createdAt tie a-001/a-002; approved /
  // pending-nulls / rejected / cancelled; corrupt a-004 type +
  // employee -> B; same dates/reason in B) ---
  const lrNulls = {
    decisionNote: null, approvedById: null, approvedAt: null,
    createdById: null,
  };
  await seed(TENANT_A, 'LeaveRequest', [
    { ...lrNulls, id: 'lr-a-001', employeeId: 'emp-a-1', typeId: 'lt-a-001', startDate: T('2026-03-01'), endDate: T('2026-03-03'), days: 3, reason: 'ঈদের ছুটি', status: 'approved', decisionNote: 'Approved, enjoy', approvedById: 'user-a-1', approvedAt: T('2026-02-20'), createdById: 'user-a-1', createdAt: T('2026-02-15'), updatedAt: T('2026-02-20') },
    { ...lrNulls, id: 'lr-a-002', employeeId: 'emp-a-2', typeId: 'lt-a-002', startDate: T('2026-02-16'), endDate: T('2026-02-16'), days: 1, reason: 'Fever', status: 'pending', createdAt: T('2026-02-15'), updatedAt: T('2026-02-15') },
    { ...lrNulls, id: 'lr-a-003', employeeId: 'emp-a-1', typeId: 'lt-a-003', startDate: T('2026-04-01'), endDate: T('2026-04-05'), days: 5, reason: 'Personal', status: 'rejected', decisionNote: 'Peak season', approvedById: 'user-a-2', approvedAt: T('2026-02-18'), createdById: 'user-a-1', createdAt: T('2026-02-14'), updatedAt: T('2026-02-18') },
    // Corrupt: tenant A request referencing B's type + employee.
    { ...lrNulls, id: 'lr-a-004', employeeId: 'emp-b-1', typeId: 'lt-b-001', startDate: T('2026-05-01'), endDate: T('2026-05-02'), days: 2, reason: 'Corrupt refs', status: 'pending', createdAt: T('2026-02-13'), updatedAt: T('2026-02-13') },
    { ...lrNulls, id: 'lr-a-005', employeeId: 'emp-a-2', typeId: 'lt-a-001', startDate: T('2026-06-01'), endDate: T('2026-06-02'), days: 2, reason: 'Changed plan', status: 'cancelled', createdById: 'user-a-2', createdAt: T('2026-02-12'), updatedAt: T('2026-02-12') },
  ]);
  await seed(TENANT_B, 'LeaveRequest', [
    { ...lrNulls, id: 'lr-b-001', employeeId: 'emp-b-1', typeId: 'lt-b-001', startDate: T('2026-03-01'), endDate: T('2026-03-03'), days: 3, reason: 'ঈদের ছুটি', status: 'approved', decisionNote: 'B approved', approvedById: 'user-b-1', approvedAt: T('2026-02-20'), createdById: 'user-b-1', createdAt: T('2026-02-15'), updatedAt: T('2026-02-20') },
  ]);

  // --- addresses (isDefault+createdAt tie a-001/a-003; null
  // state/zip/customerProfile; a-004 other user; a-005 userId
  // NULL; same label/name/phone in B; corrupt b-002 carrying
  // tenant A's userId inside tenant B) ---
  const addrNulls = { state: null, zipCode: null, customerProfileId: null };
  await seed(TENANT_A, 'Address', [
    { ...addrNulls, id: 'addr-a-001', userId: 'user-a-1', label: 'Home', fullName: 'রহিম উদ্দিন', phoneNumber: '+8801000000001', street: 'বাসা ১, রোড ২', city: 'ঢাকা', country: 'Bangladesh', isDefault: true, createdAt: T('2026-01-20'), updatedAt: T('2026-01-21') },
    { ...addrNulls, id: 'addr-a-002', userId: 'user-a-1', label: 'Office', fullName: 'Rahim Uddin', phoneNumber: '+8801000000009', street: 'House 9, Road 9', city: 'Dhaka', state: 'Dhaka Division', zipCode: '1212', country: 'Bangladesh', isDefault: false, customerProfileId: 'cp-a-1', createdAt: T('2026-01-25'), updatedAt: T('2026-01-25') },
    { ...addrNulls, id: 'addr-a-003', userId: 'user-a-1', label: 'Village', fullName: 'রহিম উদ্দিন', phoneNumber: '+8801000000001', street: 'গ্রাম পোস্ট', city: 'কুমিল্লা', zipCode: '3500', country: 'Bangladesh', isDefault: true, createdAt: T('2026-01-20'), updatedAt: T('2026-01-20') },
    { ...addrNulls, id: 'addr-a-004', userId: 'user-a-2', label: 'Home', fullName: 'রহিম উদ্দিন', phoneNumber: '+8801000000001', street: 'Other user street', city: 'ঢাকা', country: 'Bangladesh', isDefault: true, createdAt: T('2026-01-26'), updatedAt: T('2026-01-26') },
    { ...addrNulls, id: 'addr-a-005', userId: null, label: 'Guest', fullName: 'Guest User', phoneNumber: '+8801000000005', street: 'Guest street', city: 'Dhaka', country: 'Bangladesh', isDefault: false, createdAt: T('2026-01-27'), updatedAt: T('2026-01-27') },
  ]);
  await seed(TENANT_B, 'Address', [
    { ...addrNulls, id: 'addr-b-001', userId: 'user-b-1', label: 'Home', fullName: 'রহিম উদ্দিন', phoneNumber: '+8801000000001', street: 'বাসা ১, রোড ২', city: 'ঢাকা', country: 'Bangladesh', isDefault: true, createdAt: T('2026-01-20'), updatedAt: T('2026-01-21') },
    // Corrupt: tenant B row carrying tenant A's userId.
    { ...addrNulls, id: 'addr-b-002', userId: 'user-a-1', label: 'Corrupt', fullName: 'Corrupt Row', phoneNumber: '+8801000000007', street: 'B street', city: 'Dhaka', country: 'Bangladesh', isDefault: true, createdAt: T('2026-01-28'), updatedAt: T('2026-01-28') },
  ]);

  // --- shift presets (name asc: Afternoon inactive, Morning,
  // Night overnight + null notes; same name/code in B) ---
  await seed(TENANT_A, 'ShiftPreset', [
    { id: 'sp-a-001', name: 'Morning', code: 'MOR', startTime: '09:00', endTime: '17:00', graceMinutes: 10, breakMinutes: 60, standardMinutes: 420, overnight: false, isActive: true, notes: 'সকালের শিফট', createdAt: T('2026-01-10'), updatedAt: T('2026-01-10') },
    { id: 'sp-a-002', name: 'Night', code: 'NIGHT', startTime: '22:00', endTime: '06:00', graceMinutes: 15, breakMinutes: 45, standardMinutes: 435, overnight: true, isActive: true, notes: null, createdAt: T('2026-01-10'), updatedAt: T('2026-01-12') },
    { id: 'sp-a-003', name: 'Afternoon', code: 'AFT', startTime: '14:00', endTime: '22:00', graceMinutes: 10, breakMinutes: 30, standardMinutes: 450, overnight: false, isActive: false, notes: 'Inactive preset', createdAt: T('2026-01-09'), updatedAt: T('2026-01-09') },
  ]);
  await seed(TENANT_B, 'ShiftPreset', [
    { id: 'sp-b-001', name: 'Morning', code: 'MOR', startTime: '08:00', endTime: '16:00', graceMinutes: 5, breakMinutes: 60, standardMinutes: 420, overnight: false, isActive: true, notes: 'B morning', createdAt: T('2026-01-10'), updatedAt: T('2026-01-10') },
  ]);

  // --- shift assignments (open a-001/a-002 on Morning, closed
  // a-003 excluded, open on Night + inactive Afternoon, corrupt
  // a-005 -> B preset and b-002 -> A preset) ---
  await seed(TENANT_A, 'ShiftAssignment', [
    { id: 'sa-a-001', employeeId: 'emp-a-1', shiftPresetId: 'sp-a-001', dayOfWeek: 1, effectiveFrom: T('2026-02-01'), effectiveTo: null, createdById: 'user-a-1', createdAt: T('2026-01-15'), updatedAt: T('2026-01-15') },
    { id: 'sa-a-002', employeeId: 'emp-a-2', shiftPresetId: 'sp-a-001', dayOfWeek: 2, effectiveFrom: T('2026-02-01'), effectiveTo: null, createdById: null, createdAt: T('2026-01-15'), updatedAt: T('2026-01-15') },
    { id: 'sa-a-003', employeeId: 'emp-a-1', shiftPresetId: 'sp-a-001', dayOfWeek: 3, effectiveFrom: T('2026-01-01'), effectiveTo: T('2026-01-31'), createdById: 'user-a-1', createdAt: T('2026-01-01'), updatedAt: T('2026-01-31') },
    { id: 'sa-a-004', employeeId: 'emp-a-2', shiftPresetId: 'sp-a-002', dayOfWeek: 4, effectiveFrom: T('2026-02-01'), effectiveTo: null, createdById: 'user-a-2', createdAt: T('2026-01-16'), updatedAt: T('2026-01-16') },
    { id: 'sa-a-006', employeeId: 'emp-a-1', shiftPresetId: 'sp-a-003', dayOfWeek: 5, effectiveFrom: T('2026-02-01'), effectiveTo: null, createdById: null, createdAt: T('2026-01-16'), updatedAt: T('2026-01-16') },
    // Corrupt: tenant A assignment pointing at B's preset.
    { id: 'sa-a-005', employeeId: 'emp-a-1', shiftPresetId: 'sp-b-001', dayOfWeek: 6, effectiveFrom: T('2026-02-01'), effectiveTo: null, createdById: 'user-a-1', createdAt: T('2026-01-17'), updatedAt: T('2026-01-17') },
  ]);
  await seed(TENANT_B, 'ShiftAssignment', [
    { id: 'sa-b-001', employeeId: 'emp-b-1', shiftPresetId: 'sp-b-001', dayOfWeek: 1, effectiveFrom: T('2026-02-01'), effectiveTo: null, createdById: 'user-b-1', createdAt: T('2026-01-15'), updatedAt: T('2026-01-15') },
    // Corrupt: tenant B assignment pointing at A's preset.
    { id: 'sa-b-002', employeeId: 'emp-b-1', shiftPresetId: 'sp-a-001', dayOfWeek: 2, effectiveFrom: T('2026-02-01'), effectiveTo: null, createdById: null, createdAt: T('2026-01-15'), updatedAt: T('2026-01-15') },
  ]);
}

/* ---------------- old-shape (Prisma semantics, RLS only) ----------------
 * Raw pg client, tx-local GUC set by hand, NO tenant_id predicate in
 * any query or join below (the userId/employeeId/status filters are
 * Prisma's own where clauses and stay). Timestamps read AT TIME
 * ZONE 'UTC' (Prisma reads TIMESTAMP(3) wall time as UTC); enum
 * label 'in progress' mapped back to 'in_progress' in JS. */

type Q = (text: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;

async function oldTx<T>(tenantId: string, fn: (q: Q) => Promise<T>): Promise<T> {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const q: Q = async (text, params) =>
      (await client.query(text, params as never[])).rows as Array<Record<string, unknown>>;
    const result = await fn(q);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const escapeLike = (v: string) => v.replace(/[\\%_]/g, '\\$&');

/* tasks */
const TASK_COLS =
  `t.tenant_id AS "tenantId", t.id, t."displayId", t.title, t.status,
   t.label, t.priority, t.assignee, t."assignedEmployeeId",
   t.description, (t."dueDate" AT TIME ZONE 'UTC') AS "dueDate",
   t."estimatedMinutes", t."actualMinutes", t."createdById",
   (t."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (t."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt",
   cb.id AS "createdBy__id", cb."firstName" AS "createdBy__firstName",
   cb."lastName" AS "createdBy__lastName", cb.email AS "createdBy__email",
   ae.id AS "assignedEmployee__id",
   ae."employeeId" AS "assignedEmployee__employeeId",
   ae."betterAuthUserId" AS "assignedEmployee__betterAuthUserId",
   ae."profilePictureUrl" AS "assignedEmployee__profilePictureUrl"`;
const TASK_JOINS =
  `LEFT JOIN "User" cb ON cb.id = t."createdById" ` +
  `LEFT JOIN "Employee" ae ON ae.id = t."assignedEmployeeId"`;

function mapOldTask(row: Record<string, unknown>) {
  return {
    tenantId: row.tenantId, id: row.id, displayId: row.displayId,
    title: row.title,
    status: row.status === 'in progress' ? 'in_progress' : row.status,
    label: row.label, priority: row.priority, assignee: row.assignee,
    assignedEmployeeId: row.assignedEmployeeId,
    description: row.description, dueDate: row.dueDate,
    estimatedMinutes: row.estimatedMinutes,
    actualMinutes: row.actualMinutes, createdById: row.createdById,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
    createdBy: row.createdBy__id == null ? null : {
      id: row.createdBy__id, firstName: row.createdBy__firstName,
      lastName: row.createdBy__lastName, email: row.createdBy__email,
    },
    assignedEmployee: row.assignedEmployee__id == null ? null : {
      id: row.assignedEmployee__id,
      employeeId: row.assignedEmployee__employeeId,
      betterAuthUserId: row.assignedEmployee__betterAuthUserId,
      profilePictureUrl: row.assignedEmployee__profilePictureUrl,
    },
  };
}

const OLD_STATUS: Record<string, string> = {
  backlog: 'backlog', todo: 'todo', in_progress: 'in progress',
  done: 'done', canceled: 'canceled',
};
const OLD_LABEL: Record<string, string> = {
  bug: 'bug', feature: 'feature', documentation: 'documentation',
};
const OLD_PRIORITY: Record<string, string> = {
  low: 'low', medium: 'medium', high: 'high', critical: 'critical',
};
const OLD_SORT: Record<string, string> = {
  tenantId: 't.tenant_id', id: 't.id', displayId: 't."displayId"',
  title: 't.title', status: 't.status', label: 't.label',
  priority: 't.priority', assignee: 't.assignee',
  assignedEmployeeId: 't."assignedEmployeeId"',
  description: 't.description', dueDate: 't."dueDate"',
  estimatedMinutes: 't."estimatedMinutes"',
  actualMinutes: 't."actualMinutes"', createdById: 't."createdById"',
  createdAt: 't."createdAt"', updatedAt: 't."updatedAt"',
};

function oldEnum(map: Record<string, string>, field: string, value: string): string {
  const label = map[value];
  if (label === undefined) throw new Error(`Invalid task ${field} filter: ${value}`);
  return label;
}

async function oldTaskFindAll(tenantId: string, query: TaskListReadQuery) {
  const statusLabel = query.status
    ? oldEnum(OLD_STATUS, 'status', query.status) : undefined;
  const labelLabel = query.label
    ? oldEnum(OLD_LABEL, 'label', query.label) : undefined;
  const priorityLabel = query.priority
    ? oldEnum(OLD_PRIORITY, 'priority', query.priority) : undefined;
  const sortColumn = OLD_SORT[query.sort || 'createdAt'];
  if (sortColumn === undefined) {
    throw new Error(`Invalid task sort field: ${query.sort}`);
  }
  const order = query.order || 'desc';
  if (order !== 'asc' && order !== 'desc') {
    throw new Error(`Invalid task sort order: ${order}`);
  }
  const dir = order === 'asc' ? 'ASC' : 'DESC';
  const nulls = order === 'asc' ? 'NULLS LAST' : 'NULLS FIRST';
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [];
    const where: string[] = [];
    const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    if (query.search) {
      const p = bind(`%${escapeLike(query.search)}%`);
      where.push(`(t.title ILIKE ${p} ESCAPE '\\' OR t.description ILIKE ${p} ESCAPE '\\')`);
    }
    if (statusLabel !== undefined) where.push(`t.status = ${bind(statusLabel)}::"TaskStatus"`);
    if (labelLabel !== undefined) where.push(`t.label = ${bind(labelLabel)}::"TaskLabel"`);
    if (priorityLabel !== undefined) where.push(`t.priority = ${bind(priorityLabel)}::"TaskPriority"`);
    if (query.assignedEmployeeId) {
      where.push(`t."assignedEmployeeId" = ${bind(query.assignedEmployeeId)}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await q(
      `SELECT ${TASK_COLS} FROM "Task" t ${TASK_JOINS} ${whereSql} ` +
        `ORDER BY ${sortColumn} ${dir} ${nulls}, t.id ${dir} ` +
        `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, query.perPage, (query.page - 1) * query.perPage],
    );
    const countRows = await q(
      `SELECT count(*)::int AS total FROM "Task" t ${whereSql}`, params,
    );
    const total = countRows[0].total as number;
    return {
      data: rows.map(mapOldTask),
      meta: {
        total, page: query.page, perPage: query.perPage,
        totalPages: Math.ceil(total / query.perPage),
      },
    };
  });
}

async function oldTaskFindOne(tenantId: string, id: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT ${TASK_COLS} FROM "Task" t ${TASK_JOINS} WHERE t.id = $1 LIMIT 1`,
      [id],
    );
    if (rows.length === 0) return null;
    const entryRows = await q(
      `SELECT te.tenant_id AS "tenantId", te.id, te."taskId",
              te."employeeId",
              (te."startedAt" AT TIME ZONE 'UTC') AS "startedAt",
              (te."endedAt" AT TIME ZONE 'UTC') AS "endedAt",
              te."durationSec", te.status, te.notes, te.source,
              (te."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              (te."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt",
              e.id AS "employee__id",
              e."employeeId" AS "employee__employeeId",
              e."betterAuthUserId" AS "employee__betterAuthUserId"
       FROM "TaskTimeEntry" te
       LEFT JOIN "Employee" e ON e.id = te."employeeId"
       WHERE te."taskId" = $1
       ORDER BY te."startedAt" DESC, te.id DESC LIMIT 20`,
      [id],
    );
    return {
      ...mapOldTask(rows[0]),
      timeEntries: entryRows.map((row) => ({
        tenantId: row.tenantId, id: row.id, taskId: row.taskId,
        employeeId: row.employeeId, startedAt: row.startedAt,
        endedAt: row.endedAt, durationSec: row.durationSec,
        status: row.status, notes: row.notes, source: row.source,
        createdAt: row.createdAt, updatedAt: row.updatedAt,
        employee: row.employee__id == null ? null : {
          id: row.employee__id, employeeId: row.employee__employeeId,
          betterAuthUserId: row.employee__betterAuthUserId,
        },
      })),
    };
  });
}

/* hr-leave */
const LT_COLS = (alias: string, prefix = '') =>
  `${alias}.tenant_id AS "${prefix}tenantId", ${alias}.id AS "${prefix}id",
   ${alias}.name AS "${prefix}name", ${alias}.code AS "${prefix}code",
   ${alias}."daysPerYear" AS "${prefix}daysPerYear",
   ${alias}."isPaid" AS "${prefix}isPaid",
   ${alias}."isActive" AS "${prefix}isActive",
   (${alias}."createdAt" AT TIME ZONE 'UTC') AS "${prefix}createdAt",
   (${alias}."updatedAt" AT TIME ZONE 'UTC') AS "${prefix}updatedAt"`;

function mapOldLeaveType(row: Record<string, unknown>, prefix = '') {
  const get = (n: string) => row[`${prefix}${n}`];
  return {
    tenantId: get('tenantId'), id: get('id'), name: get('name'),
    code: get('code'), daysPerYear: get('daysPerYear'),
    isPaid: get('isPaid'), isActive: get('isActive'),
    createdAt: get('createdAt'), updatedAt: get('updatedAt'),
  };
}

async function oldLeaveTypes(tenantId: string, isActive?: boolean) {
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [];
    let where = '';
    if (isActive !== undefined) {
      params.push(isActive);
      where = `WHERE t."isActive" = $${params.length}`;
    }
    const rows = await q(
      `SELECT ${LT_COLS('t')} FROM "LeaveType" t ${where} ` +
        `ORDER BY t."createdAt" ASC, t.id ASC`,
      params,
    );
    return rows.map((r) => mapOldLeaveType(r));
  });
}

async function oldLeaveRequests(
  tenantId: string, page: number, perPage: number,
  employeeId?: string, status?: string,
) {
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [];
    const where: string[] = [];
    const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    if (employeeId) where.push(`r."employeeId" = ${bind(employeeId)}`);
    if (status) where.push(`r.status = ${bind(status)}::"LeaveStatus"`);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await q(
      `SELECT r.tenant_id AS "tenantId", r.id, r."employeeId", r."typeId",
              (r."startDate" AT TIME ZONE 'UTC') AS "startDate",
              (r."endDate" AT TIME ZONE 'UTC') AS "endDate",
              r.days, r.reason, r.status, r."decisionNote",
              r."approvedById",
              (r."approvedAt" AT TIME ZONE 'UTC') AS "approvedAt",
              r."createdById",
              (r."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              (r."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt",
              ${LT_COLS('t', 'type__')},
              e.id AS "employee__id",
              e."employeeId" AS "employee__employeeId",
              e."betterAuthUserId" AS "employee__betterAuthUserId"
       FROM "LeaveRequest" r
       LEFT JOIN "LeaveType" t ON t.id = r."typeId"
       LEFT JOIN "Employee" e ON e.id = r."employeeId"
       ${whereSql}
       ORDER BY r."createdAt" DESC, r.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, perPage, (page - 1) * perPage],
    );
    const countRows = await q(
      `SELECT count(*)::int AS total FROM "LeaveRequest" r ${whereSql}`, params,
    );
    const total = countRows[0].total as number;
    return {
      data: rows.map((row) => ({
        tenantId: row.tenantId, id: row.id, employeeId: row.employeeId,
        typeId: row.typeId, startDate: row.startDate, endDate: row.endDate,
        days: row.days, reason: row.reason, status: row.status,
        decisionNote: row.decisionNote, approvedById: row.approvedById,
        approvedAt: row.approvedAt, createdById: row.createdById,
        createdAt: row.createdAt, updatedAt: row.updatedAt,
        type: row['type__id'] == null ? null : mapOldLeaveType(row, 'type__'),
        employee: row['employee__id'] == null ? null : {
          id: row['employee__id'], employeeId: row['employee__employeeId'],
          betterAuthUserId: row['employee__betterAuthUserId'],
        },
      })),
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  });
}

/* addresses */
const ADDR_COLS =
  `tenant_id AS "tenantId", id, "userId", label, "fullName",
   "phoneNumber", street, city, state, "zipCode", country, "isDefault",
   ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", "customerProfileId"`;

async function oldAddressFindAll(tenantId: string, userId: string) {
  return oldTx(tenantId, (q) =>
    q(
      `SELECT ${ADDR_COLS} FROM "Address" WHERE "userId" = $1 ` +
        `ORDER BY "isDefault" DESC, "createdAt" DESC, id DESC`,
      [userId],
    ),
  );
}

async function oldAddressFindOne(tenantId: string, userId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(
      `SELECT ${ADDR_COLS} FROM "Address" WHERE "userId" = $1 AND id = $2`,
      [userId, id],
    ),
  );
  return rows.length > 0 ? rows[0] : null;
}

/* hr-shifts */
const PRESET_COLS =
  `tenant_id AS "tenantId", id, name, code, "startTime", "endTime",
   "graceMinutes", "breakMinutes", "standardMinutes", overnight,
   "isActive", notes,
   ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;
const ASSIGNMENT_COLS =
  `tenant_id AS "tenantId", id, "employeeId", "shiftPresetId",
   "dayOfWeek", ("effectiveFrom" AT TIME ZONE 'UTC') AS "effectiveFrom",
   ("effectiveTo" AT TIME ZONE 'UTC') AS "effectiveTo", "createdById",
   ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

async function oldListPresets(tenantId: string, includeInactive = false) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT ${PRESET_COLS} FROM "ShiftPreset" ` +
        `${includeInactive ? '' : 'WHERE "isActive" = true '} ` +
        `ORDER BY name ASC, id ASC`,
    );
    if (rows.length === 0) return [];
    const assignmentRows = await q(
      `SELECT id, "employeeId", "shiftPresetId" FROM "ShiftAssignment" ` +
        `WHERE "shiftPresetId" = ANY($1::text[]) AND "effectiveTo" IS NULL ` +
        `ORDER BY id ASC`,
      [rows.map((r) => r.id as string)],
    );
    const byPreset = new Map<string, Array<{ id: unknown; employeeId: unknown }>>();
    for (const a of assignmentRows) {
      const list = byPreset.get(a.shiftPresetId as string) ?? [];
      list.push({ id: a.id, employeeId: a.employeeId });
      byPreset.set(a.shiftPresetId as string, list);
    }
    return rows.map((row) => ({
      ...row,
      assignments: byPreset.get(row.id as string) ?? [],
    }));
  });
}

async function oldGetPreset(tenantId: string, id: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT ${PRESET_COLS} FROM "ShiftPreset" WHERE id = $1 LIMIT 1`, [id],
    );
    if (rows.length === 0) return null;
    const assignmentRows = await q(
      `SELECT ${ASSIGNMENT_COLS} FROM "ShiftAssignment" ` +
        `WHERE "shiftPresetId" = $1 AND "effectiveTo" IS NULL ORDER BY id ASC`,
      [id],
    );
    return { ...rows[0], assignments: assignmentRows };
  });
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet7] mode=${golden.mode} server=${golden.serverVersion}`);

  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(SCHEMA_SQL);
  } finally {
    await owner.end();
  }

  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  tasks = new TasksDrizzleRepository(db);
  hrLeave = new HrLeaveDrizzleRepository(db);
  addresses = new AddressesDrizzleRepository(db);
  hrShifts = new HrShiftsDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('tasks golden equivalence', () => {
  it('findAll A page1 (createdAt tie id DESC) + page2 + beyond', async () => {
    const page1 = await tasks.findAll(TENANT_A, { page: 1, perPage: 4 });
    expect(page1.data.map((r) => r.id)).toEqual([
      't-a-006', 't-a-004', 't-a-002', 't-a-001',
    ]);
    expect(page1.meta).toEqual({ total: 6, page: 1, perPage: 4, totalPages: 2 });
    assertZeroDiff('tasks list A p1', await oldTaskFindAll(TENANT_A, { page: 1, perPage: 4 }), page1);
    const page2 = await tasks.findAll(TENANT_A, { page: 2, perPage: 4 });
    expect(page2.data.map((r) => r.id)).toEqual(['t-a-003', 't-a-005']);
    assertZeroDiff('tasks list A p2', await oldTaskFindAll(TENANT_A, { page: 2, perPage: 4 }), page2);
    assertZeroDiff(
      'tasks list A beyond',
      await oldTaskFindAll(TENANT_A, { page: 99, perPage: 4 }),
      await tasks.findAll(TENANT_A, { page: 99, perPage: 4 }),
    );
  });

  it('findAll B (same displayId/title/status as A, own rows only) + C empty', async () => {
    const rows = await tasks.findAll(TENANT_B, { page: 1, perPage: 20 });
    expect(rows.data.map((r) => r.id)).toEqual(['t-b-002', 't-b-001']);
    assertZeroDiff('tasks list B', await oldTaskFindAll(TENANT_B, { page: 1, perPage: 20 }), rows);
    const c = await tasks.findAll(TENANT_C, { page: 1, perPage: 20 });
    expect(c).toEqual({
      data: [], meta: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    });
    assertZeroDiff('tasks list C empty', await oldTaskFindAll(TENANT_C, { page: 1, perPage: 20 }), c);
  });

  const filterCases: Array<[string, Partial<TaskListReadQuery>, string[]]> = [
    ['filter status in_progress (DB label in progress)', { status: 'in_progress' }, ['t-a-006', 't-a-001']],
    ['filter status todo', { status: 'todo' }, ['t-a-002']],
    ['filter status canceled', { status: 'canceled' }, ['t-a-005']],
    ['filter label bug', { label: 'bug' }, ['t-a-002', 't-a-005']],
    ['filter label documentation', { label: 'documentation' }, ['t-a-003']],
    ['filter priority low', { priority: 'low' }, ['t-a-003', 't-a-005']],
    ['filter priority critical', { priority: 'critical' }, ['t-a-002']],
    ['filter assignedEmployeeId emp-a-1', { assignedEmployeeId: 'emp-a-1' }, ['t-a-004', 't-a-001']],
    // Scalar filter matches the corrupt row; its include stays null.
    ['filter assignedEmployeeId corrupt emp-b-1 in A', { assignedEmployeeId: 'emp-b-1' }, ['t-a-005']],
    ['filter assignedEmployeeId unknown', { assignedEmployeeId: 'nope' }, []],
    ['filter combined status+label+priority+assignee',
      { status: 'in_progress', label: 'feature', priority: 'medium', assignedEmployeeId: 'emp-a-2' },
      ['t-a-006']],
    ['filter combined no match', { status: 'done', label: 'bug' }, []],
    ['filter empty strings = no filter',
      { search: '', status: '', label: '', priority: '', assignedEmployeeId: '' },
      ['t-a-006', 't-a-004', 't-a-002', 't-a-001', 't-a-003', 't-a-005']],
  ];
  it.each(filterCases)('%s', async (label, query, ids) => {
    const full = { page: 1, perPage: 20, ...query };
    const rows = await tasks.findAll(TENANT_A, full);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(label, await oldTaskFindAll(TENANT_A, full), rows);
  });

  const searchCases: Array<[string, string, string, string[]]> = [
    ['search Bangla title', TENANT_A, 'ঈদ ক্যাম্পেইন', ['t-a-001']],
    ['search Bangla description', TENANT_A, 'অফার পেজ', ['t-a-001']],
    ['search title case-insensitive', TENANT_A, 'WRITE DOCS', ['t-a-003']],
    ['search description case-insensitive', TENANT_A, 'homepage', ['t-a-004']],
    ['search literal 100% title', TENANT_A, '100%', ['t-a-002']],
    ['search literal 100%_x underscore title', TENANT_A, '100%_x', ['t-a-002']],
    ['search literal 50%_y underscore description', TENANT_A, '50%_y', ['t-a-006']],
    ['search literal backslash title+description', TENANT_A, '\\', ['t-a-006', 't-a-002']],
    ['search no match', TENANT_A, 'nope-xyz', []],
    // B's title is the identical string; A search must not see B.
    ['search B own Bangla title', TENANT_B, 'ঈদ ক্যাম্পেইন', ['t-b-001']],
  ];
  it.each(searchCases)('%s', async (label, tenantId, search, ids) => {
    const full = { page: 1, perPage: 20, search };
    const rows = await tasks.findAll(tenantId, full);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(label, await oldTaskFindAll(tenantId, full), rows);
  });

  const sortCases: Array<[string, Partial<TaskListReadQuery>, string[]]> = [
    ['sort createdAt asc (tie id ASC)', { sort: 'createdAt', order: 'asc' },
      ['t-a-005', 't-a-003', 't-a-001', 't-a-002', 't-a-004', 't-a-006']],
    ['sort dueDate asc NULLS LAST', { sort: 'dueDate', order: 'asc' },
      ['t-a-003', 't-a-004', 't-a-001', 't-a-006', 't-a-002', 't-a-005']],
    ['sort dueDate desc NULLS FIRST', { sort: 'dueDate', order: 'desc' },
      ['t-a-005', 't-a-002', 't-a-006', 't-a-001', 't-a-004', 't-a-003']],
    ['sort estimatedMinutes asc NULLS LAST', { sort: 'estimatedMinutes', order: 'asc' },
      ['t-a-004', 't-a-003', 't-a-006', 't-a-001', 't-a-002', 't-a-005']],
    // Enum declaration order (low<medium<high<critical), not alpha.
    ['sort priority asc enum order', { sort: 'priority', order: 'asc' },
      ['t-a-003', 't-a-005', 't-a-004', 't-a-006', 't-a-001', 't-a-002']],
    ['sort status asc enum order', { sort: 'status', order: 'asc' },
      ['t-a-003', 't-a-002', 't-a-001', 't-a-006', 't-a-004', 't-a-005']],
    ['sort actualMinutes desc', { sort: 'actualMinutes', order: 'desc' },
      ['t-a-004', 't-a-001', 't-a-006', 't-a-005', 't-a-003', 't-a-002']],
    ['sort empty sort/order = createdAt desc default', { sort: '', order: '' },
      ['t-a-006', 't-a-004', 't-a-002', 't-a-001', 't-a-003', 't-a-005']],
  ];
  it.each(sortCases)('%s', async (label, query, ids) => {
    const full = { page: 1, perPage: 20, ...query };
    const rows = await tasks.findAll(TENANT_A, full);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    assertZeroDiff(label, await oldTaskFindAll(TENANT_A, full), rows);
  });

  it('invalid enum/sort/order errors on both paths (incl. literal in progress)', async () => {
    for (const query of [
      { status: 'in progress' }, { status: 'bogus' },
      { label: 'chore' }, { priority: 'urgent' },
      { sort: 'createdBy' }, { sort: 'bogus' }, { order: 'sideways' },
    ]) {
      const full = { page: 1, perPage: 20, ...query };
      await expect(tasks.findAll(TENANT_A, full)).rejects.toThrow(/Invalid task/);
      await expect(oldTaskFindAll(TENANT_A, full)).rejects.toThrow(/Invalid task/);
    }
  });

  it('enum + null + include shapes identical (in_progress, corrupt refs null)', async () => {
    const byId = new Map(
      (await tasks.findAll(TENANT_A, { page: 1, perPage: 20 })).data
        .map((r) => [r.id, r]),
    );
    expect(byId.get('t-a-001')?.status).toBe('in_progress');
    expect(byId.get('t-a-001')?.createdBy).toEqual({
      id: 'user-a-1', firstName: 'রহিম', lastName: 'উদ্দিন',
      email: 'rahim@example.test',
    });
    expect(byId.get('t-a-001')?.assignedEmployee).toEqual({
      id: 'emp-a-1', employeeId: 'EMP-001', betterAuthUserId: 'bau-a-1',
      profilePictureUrl: 'https://cdn.example.test/a1.png',
    });
    expect(byId.get('t-a-001')?.dueDate).toBeInstanceOf(Date);
    expect(byId.get('t-a-002')?.assignee).toBeNull();
    expect(byId.get('t-a-002')?.assignedEmployeeId).toBeNull();
    expect(byId.get('t-a-002')?.assignedEmployee).toBeNull();
    expect(byId.get('t-a-002')?.description).toBeNull();
    expect(byId.get('t-a-002')?.dueDate).toBeNull();
    expect(byId.get('t-a-002')?.estimatedMinutes).toBeNull();
    expect(byId.get('t-a-003')?.assignedEmployee?.profilePictureUrl).toBeNull();
    // Corrupt references: scalar ids pass through, includes are null,
    // never tenant B's user/employee rows.
    expect(byId.get('t-a-005')?.createdById).toBe('user-b-1');
    expect(byId.get('t-a-005')?.createdBy).toBeNull();
    expect(byId.get('t-a-005')?.assignedEmployeeId).toBe('emp-b-1');
    expect(byId.get('t-a-005')?.assignedEmployee).toBeNull();
    expect(byId.get('t-a-005')?.tenantId).toBe(TENANT_A);
  });

  it('findOne latest-20 cap, startedAt tie id DESC, corrupt entry employee null', async () => {
    const detail = await tasks.findOne(TENANT_A, 't-a-001');
    expect(detail?.status).toBe('in_progress');
    expect(detail?.timeEntries).toHaveLength(20);
    expect(detail?.timeEntries.map((e) => e.id)).toEqual([
      'te-a-022', 'te-a-021',
      ...Array.from({ length: 18 }, (_, i) =>
        `te-a-${String(20 - i).padStart(3, '0')}`),
    ]);
    // Oldest two capped out; B's corrupt entry on this task absent.
    expect(detail?.timeEntries.some((e) => e.id === 'te-a-001')).toBe(false);
    expect(detail?.timeEntries.some((e) => e.id === 'te-b-corrupt')).toBe(false);
    const [top, second] = detail!.timeEntries;
    expect(top).toMatchObject({
      employeeId: 'emp-b-1', status: 'active', endedAt: null,
      notes: null, employee: null, tenantId: TENANT_A,
    });
    expect(second).toMatchObject({ status: 'paused', notes: 'paused note' });
    expect(second.employee).toEqual({
      id: 'emp-a-1', employeeId: 'EMP-001', betterAuthUserId: 'bau-a-1',
    });
    expect(top.startedAt).toBeInstanceOf(Date);
    assertZeroDiff('task findOne A', await oldTaskFindOne(TENANT_A, 't-a-001'), detail);
  });

  it('findOne no entries / miss / cross-tenant', async () => {
    const empty = await tasks.findOne(TENANT_A, 't-a-003');
    expect(empty?.timeEntries).toEqual([]);
    assertZeroDiff('task findOne no entries', await oldTaskFindOne(TENANT_A, 't-a-003'), empty);
    const withOne = await tasks.findOne(TENANT_A, 't-a-002');
    expect(withOne?.timeEntries.map((e) => e.id)).toEqual(['te-a-other']);
    assertZeroDiff('task findOne one entry', await oldTaskFindOne(TENANT_A, 't-a-002'), withOne);
    expect(await tasks.findOne(TENANT_A, 't-nope')).toBeNull();
    assertZeroDiff('task findOne miss', await oldTaskFindOne(TENANT_A, 't-nope'), null);
    expect(await tasks.findOne(TENANT_A, 't-b-001')).toBeNull();
    assertZeroDiff('task findOne cross', await oldTaskFindOne(TENANT_A, 't-b-001'), null);
    expect(await tasks.findOne(TENANT_B, 't-a-001')).toBeNull();
    assertZeroDiff('task findOne cross B->A', await oldTaskFindOne(TENANT_B, 't-a-001'), null);
    // B's own detail: only its real entry, not A's corrupt one.
    const bOwn = await tasks.findOne(TENANT_B, 't-b-001');
    expect(bOwn?.timeEntries.map((e) => e.id)).toEqual(['te-b-001']);
    expect(bOwn?.createdBy?.firstName).toBe('B Rahim');
    assertZeroDiff('task findOne B own', await oldTaskFindOne(TENANT_B, 't-b-001'), bOwn);
  });
});

describe('hr-leave golden equivalence', () => {
  it('listTypes A all (createdAt tie id ASC) / active / inactive / B / C', async () => {
    const all = await hrLeave.listTypes(TENANT_A);
    expect(all.map((r) => r.id)).toEqual(['lt-a-003', 'lt-a-001', 'lt-a-002']);
    assertZeroDiff('leave types A', await oldLeaveTypes(TENANT_A), all);
    const active = await hrLeave.listTypes(TENANT_A, true);
    expect(active.map((r) => r.id)).toEqual(['lt-a-001', 'lt-a-002']);
    assertZeroDiff('leave types A active', await oldLeaveTypes(TENANT_A, true), active);
    const inactive = await hrLeave.listTypes(TENANT_A, false);
    expect(inactive.map((r) => r.id)).toEqual(['lt-a-003']);
    expect(inactive[0]).toMatchObject({ isPaid: false, isActive: false, daysPerYear: 30 });
    assertZeroDiff('leave types A inactive', await oldLeaveTypes(TENANT_A, false), inactive);
    const b = await hrLeave.listTypes(TENANT_B);
    expect(b.map((r) => r.id)).toEqual(['lt-b-001']);
    expect(b[0]).toMatchObject({ name: 'Annual', code: 'AL', daysPerYear: 25 });
    assertZeroDiff('leave types B', await oldLeaveTypes(TENANT_B), b);
    expect(await hrLeave.listTypes(TENANT_C)).toEqual([]);
    assertZeroDiff('leave types C empty', await oldLeaveTypes(TENANT_C), []);
    expect(all[1].createdAt).toBeInstanceOf(Date);
  });

  it('listRequests A page1 (createdAt tie id DESC) + page2 + beyond', async () => {
    const page1 = await hrLeave.listRequests(TENANT_A, 1, 3);
    expect(page1.data.map((r) => r.id)).toEqual(['lr-a-002', 'lr-a-001', 'lr-a-003']);
    expect(page1.meta).toEqual({ total: 5, page: 1, perPage: 3, totalPages: 2 });
    assertZeroDiff('leave requests A p1', await oldLeaveRequests(TENANT_A, 1, 3), page1);
    const page2 = await hrLeave.listRequests(TENANT_A, 2, 3);
    expect(page2.data.map((r) => r.id)).toEqual(['lr-a-004', 'lr-a-005']);
    assertZeroDiff('leave requests A p2', await oldLeaveRequests(TENANT_A, 2, 3), page2);
    assertZeroDiff(
      'leave requests A beyond',
      await oldLeaveRequests(TENANT_A, 99, 3),
      await hrLeave.listRequests(TENANT_A, 99, 3),
    );
  });

  it('listRequests B own row only + C empty', async () => {
    const b = await hrLeave.listRequests(TENANT_B, 1, 20);
    expect(b.data.map((r) => r.id)).toEqual(['lr-b-001']);
    expect(b.data[0].type?.daysPerYear).toBe(25);
    assertZeroDiff('leave requests B', await oldLeaveRequests(TENANT_B, 1, 20), b);
    const c = await hrLeave.listRequests(TENANT_C, 1, 20);
    expect(c).toEqual({
      data: [], meta: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    });
    assertZeroDiff('leave requests C empty', await oldLeaveRequests(TENANT_C, 1, 20), c);
  });

  const filterCases: Array<
    [string, string | undefined, string | undefined, string[]]
  > = [
    ['filter employeeId emp-a-1', 'emp-a-1', undefined, ['lr-a-001', 'lr-a-003']],
    ['filter employeeId emp-a-2', 'emp-a-2', undefined, ['lr-a-002', 'lr-a-005']],
    // Scalar filter matches the corrupt row; includes stay null.
    ['filter employeeId corrupt emp-b-1 in A', 'emp-b-1', undefined, ['lr-a-004']],
    ['filter employeeId unknown', 'nope', undefined, []],
    ['filter status approved', undefined, 'approved', ['lr-a-001']],
    ['filter status pending', undefined, 'pending', ['lr-a-002', 'lr-a-004']],
    ['filter status rejected', undefined, 'rejected', ['lr-a-003']],
    ['filter status cancelled', undefined, 'cancelled', ['lr-a-005']],
    ['filter employee+status', 'emp-a-1', 'approved', ['lr-a-001']],
    ['filter employee+status no match', 'emp-a-2', 'approved', []],
    ['filter empty strings = no filter', '', '',
      ['lr-a-002', 'lr-a-001', 'lr-a-003', 'lr-a-004', 'lr-a-005']],
  ];
  it.each(filterCases)('%s', async (label, employeeId, status, ids) => {
    const rows = await hrLeave.listRequests(TENANT_A, 1, 20, employeeId, status);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(
      label, await oldLeaveRequests(TENANT_A, 1, 20, employeeId, status), rows,
    );
  });

  it('invalid status errors on both paths (enum cast, never match-all)', async () => {
    await expect(hrLeave.listRequests(TENANT_A, 1, 20, undefined, 'bogus'))
      .rejects.toThrow();
    await expect(oldLeaveRequests(TENANT_A, 1, 20, undefined, 'bogus'))
      .rejects.toThrow();
    // Task spelling 'canceled' is not a LeaveStatus label.
    await expect(hrLeave.listRequests(TENANT_A, 1, 20, undefined, 'canceled'))
      .rejects.toThrow();
  });

  it('null + include shapes identical (corrupt type/employee null)', async () => {
    const byId = new Map(
      (await hrLeave.listRequests(TENANT_A, 1, 20)).data.map((r) => [r.id, r]),
    );
    expect(byId.get('lr-a-001')?.type).toMatchObject({
      id: 'lt-a-001', name: 'Annual', tenantId: TENANT_A,
    });
    expect(byId.get('lr-a-001')?.employee).toEqual({
      id: 'emp-a-1', employeeId: 'EMP-001', betterAuthUserId: 'bau-a-1',
    });
    expect(byId.get('lr-a-001')?.approvedAt).toBeInstanceOf(Date);
    expect(byId.get('lr-a-001')?.startDate).toBeInstanceOf(Date);
    expect(byId.get('lr-a-002')?.decisionNote).toBeNull();
    expect(byId.get('lr-a-002')?.approvedById).toBeNull();
    expect(byId.get('lr-a-002')?.approvedAt).toBeNull();
    expect(byId.get('lr-a-002')?.createdById).toBeNull();
    expect(byId.get('lr-a-004')?.typeId).toBe('lt-b-001');
    expect(byId.get('lr-a-004')?.type).toBeNull();
    expect(byId.get('lr-a-004')?.employeeId).toBe('emp-b-1');
    expect(byId.get('lr-a-004')?.employee).toBeNull();
    expect(byId.get('lr-a-004')?.tenantId).toBe(TENANT_A);
  });
});

describe('addresses golden equivalence (tenant + user scoped)', () => {
  it('findAll A user-a-1 (isDefault desc, createdAt tie id DESC)', async () => {
    const rows = await addresses.findAll(TENANT_A, 'user-a-1');
    expect(rows.map((r) => r.id)).toEqual([
      'addr-a-003', 'addr-a-001', 'addr-a-002',
    ]);
    // Cross-user, userId-NULL and tenant-B corrupt rows all absent.
    expect(rows.some((r) => r.id === 'addr-a-004')).toBe(false);
    expect(rows.some((r) => r.id === 'addr-a-005')).toBe(false);
    expect(rows.some((r) => r.id === 'addr-b-002')).toBe(false);
    assertZeroDiff('addresses A user-a-1', await oldAddressFindAll(TENANT_A, 'user-a-1'), rows);
  });

  it('findAll other user / unknown user / B users / C', async () => {
    const other = await addresses.findAll(TENANT_A, 'user-a-2');
    expect(other.map((r) => r.id)).toEqual(['addr-a-004']);
    assertZeroDiff('addresses A user-a-2', await oldAddressFindAll(TENANT_A, 'user-a-2'), other);
    expect(await addresses.findAll(TENANT_A, 'nope')).toEqual([]);
    assertZeroDiff('addresses A unknown', await oldAddressFindAll(TENANT_A, 'nope'), []);
    const bOwn = await addresses.findAll(TENANT_B, 'user-b-1');
    expect(bOwn.map((r) => r.id)).toEqual(['addr-b-001']);
    assertZeroDiff('addresses B user-b-1', await oldAddressFindAll(TENANT_B, 'user-b-1'), bOwn);
    // Inside B, A's userId resolves to B's corrupt row only — the
    // tenant boundary, not the userId, decides which row exists.
    const bCorrupt = await addresses.findAll(TENANT_B, 'user-a-1');
    expect(bCorrupt.map((r) => r.id)).toEqual(['addr-b-002']);
    assertZeroDiff('addresses B user-a-1 corrupt', await oldAddressFindAll(TENANT_B, 'user-a-1'), bCorrupt);
    expect(await addresses.findAll(TENANT_C, 'user-a-1')).toEqual([]);
    assertZeroDiff('addresses C empty', await oldAddressFindAll(TENANT_C, 'user-a-1'), []);
  });

  it('null + PII shapes identical', async () => {
    const byId = new Map(
      (await addresses.findAll(TENANT_A, 'user-a-1')).map((r) => [r.id, r]),
    );
    expect(byId.get('addr-a-001')).toMatchObject({
      tenantId: TENANT_A, label: 'Home', fullName: 'রহিম উদ্দিন',
      city: 'ঢাকা', state: null, zipCode: null, country: 'Bangladesh',
      isDefault: true, customerProfileId: null,
    });
    expect(byId.get('addr-a-001')?.createdAt).toBeInstanceOf(Date);
    expect(byId.get('addr-a-002')).toMatchObject({
      state: 'Dhaka Division', zipCode: '1212',
      customerProfileId: 'cp-a-1', isDefault: false,
    });
    expect(byId.get('addr-a-003')?.state).toBeNull();
    expect(byId.get('addr-a-003')?.zipCode).toBe('3500');
  });

  it('findOne hit / miss / cross-user / cross-tenant / userId-NULL row', async () => {
    const hit = await addresses.findOne(TENANT_A, 'user-a-1', 'addr-a-001');
    expect(hit?.id).toBe('addr-a-001');
    assertZeroDiff('address findOne A', await oldAddressFindOne(TENANT_A, 'user-a-1', 'addr-a-001'), hit);
    expect(await addresses.findOne(TENANT_A, 'user-a-1', 'addr-nope')).toBeNull();
    assertZeroDiff('address findOne miss', await oldAddressFindOne(TENANT_A, 'user-a-1', 'addr-nope'), null);
    // Same tenant, another user's address: indistinguishable 404.
    expect(await addresses.findOne(TENANT_A, 'user-a-1', 'addr-a-004')).toBeNull();
    assertZeroDiff('address findOne cross-user', await oldAddressFindOne(TENANT_A, 'user-a-1', 'addr-a-004'), null);
    expect(await addresses.findOne(TENANT_A, 'user-a-2', 'addr-a-001')).toBeNull();
    assertZeroDiff('address findOne cross-user reverse', await oldAddressFindOne(TENANT_A, 'user-a-2', 'addr-a-001'), null);
    // Cross-tenant both ways, incl. B's row carrying A's userId.
    expect(await addresses.findOne(TENANT_A, 'user-a-1', 'addr-b-002')).toBeNull();
    assertZeroDiff('address findOne cross-tenant corrupt', await oldAddressFindOne(TENANT_A, 'user-a-1', 'addr-b-002'), null);
    expect(await addresses.findOne(TENANT_A, 'user-b-1', 'addr-b-001')).toBeNull();
    assertZeroDiff('address findOne cross-tenant', await oldAddressFindOne(TENANT_A, 'user-b-1', 'addr-b-001'), null);
    expect(await addresses.findOne(TENANT_B, 'user-a-1', 'addr-a-001')).toBeNull();
    assertZeroDiff('address findOne cross B->A', await oldAddressFindOne(TENANT_B, 'user-a-1', 'addr-a-001'), null);
    // userId-NULL row matches no userId, not even empty string.
    expect(await addresses.findOne(TENANT_A, '', 'addr-a-005')).toBeNull();
    assertZeroDiff('address findOne null-user', await oldAddressFindOne(TENANT_A, '', 'addr-a-005'), null);
    const bOwn = await addresses.findOne(TENANT_B, 'user-b-1', 'addr-b-001');
    expect(bOwn?.tenantId).toBe(TENANT_B);
    assertZeroDiff('address findOne B own', await oldAddressFindOne(TENANT_B, 'user-b-1', 'addr-b-001'), bOwn);
  });
});

describe('hr-shifts golden equivalence', () => {
  it('listPresets A active only (name asc, open summaries, closed excluded)', async () => {
    const rows = await hrShifts.listPresets(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual(['sp-a-001', 'sp-a-002']);
    expect(rows[0].assignments).toEqual([
      { id: 'sa-a-001', employeeId: 'emp-a-1' },
      { id: 'sa-a-002', employeeId: 'emp-a-2' },
    ]);
    // Closed sa-a-003 and B's corrupt sa-b-002 never surface.
    expect(rows[0].assignments.some((a) => a.id === 'sa-a-003')).toBe(false);
    expect(rows[0].assignments.some((a) => a.id === 'sa-b-002')).toBe(false);
    expect(rows[1].assignments).toEqual([
      { id: 'sa-a-004', employeeId: 'emp-a-2' },
    ]);
    assertZeroDiff('presets A active', await oldListPresets(TENANT_A), rows);
    assertZeroDiff(
      'presets A explicit false',
      await oldListPresets(TENANT_A, false),
      await hrShifts.listPresets(TENANT_A, false),
    );
  });

  it('listPresets A includeInactive (Afternoon first, its open assignment)', async () => {
    const rows = await hrShifts.listPresets(TENANT_A, true);
    expect(rows.map((r) => r.id)).toEqual(['sp-a-003', 'sp-a-001', 'sp-a-002']);
    expect(rows[0]).toMatchObject({ isActive: false, name: 'Afternoon' });
    expect(rows[0].assignments).toEqual([
      { id: 'sa-a-006', employeeId: 'emp-a-1' },
    ]);
    assertZeroDiff('presets A all', await oldListPresets(TENANT_A, true), rows);
  });

  it('listPresets B own Morning only (A corrupt assignment absent) + C empty', async () => {
    const b = await hrShifts.listPresets(TENANT_B, true);
    expect(b.map((r) => r.id)).toEqual(['sp-b-001']);
    expect(b[0]).toMatchObject({ name: 'Morning', code: 'MOR', startTime: '08:00' });
    expect(b[0].assignments).toEqual([
      { id: 'sa-b-001', employeeId: 'emp-b-1' },
    ]);
    assertZeroDiff('presets B', await oldListPresets(TENANT_B, true), b);
    expect(await hrShifts.listPresets(TENANT_C)).toEqual([]);
    assertZeroDiff('presets C empty', await oldListPresets(TENANT_C), []);
    expect(await hrShifts.listPresets(TENANT_C, true)).toEqual([]);
    assertZeroDiff('presets C empty all', await oldListPresets(TENANT_C, true), []);
  });

  it('wall-clock text + null notes + overnight shapes identical', async () => {
    const rows = await hrShifts.listPresets(TENANT_A, true);
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get('sp-a-001')).toMatchObject({
      startTime: '09:00', endTime: '17:00', overnight: false,
      notes: 'সকালের শিফট', standardMinutes: 420,
    });
    expect(byId.get('sp-a-002')).toMatchObject({
      startTime: '22:00', endTime: '06:00', overnight: true, notes: null,
    });
    expect(typeof byId.get('sp-a-001')?.startTime).toBe('string');
    expect(byId.get('sp-a-001')?.createdAt).toBeInstanceOf(Date);
    // Summary shape is exactly { id, employeeId } — no extra keys.
    expect(Object.keys(rows[1].assignments[0]).sort())
      .toEqual(['employeeId', 'id']);
  });

  it('getPreset full open assignments / inactive / no-open / miss / cross', async () => {
    const morning = await hrShifts.getPreset(TENANT_A, 'sp-a-001');
    expect(morning?.assignments.map((a) => a.id)).toEqual(['sa-a-001', 'sa-a-002']);
    expect(morning?.assignments[0]).toMatchObject({
      tenantId: TENANT_A, shiftPresetId: 'sp-a-001', dayOfWeek: 1,
      effectiveTo: null, createdById: 'user-a-1',
    });
    expect(morning?.assignments[0].effectiveFrom).toBeInstanceOf(Date);
    expect(morning?.assignments[1].createdById).toBeNull();
    assertZeroDiff('preset get A morning', await oldGetPreset(TENANT_A, 'sp-a-001'), morning);
    // Inactive preset is still gettable by id, with its assignments.
    const afternoon = await hrShifts.getPreset(TENANT_A, 'sp-a-003');
    expect(afternoon?.isActive).toBe(false);
    expect(afternoon?.assignments.map((a) => a.id)).toEqual(['sa-a-006']);
    assertZeroDiff('preset get A inactive', await oldGetPreset(TENANT_A, 'sp-a-003'), afternoon);
    expect(await hrShifts.getPreset(TENANT_A, 'sp-nope')).toBeNull();
    assertZeroDiff('preset get miss', await oldGetPreset(TENANT_A, 'sp-nope'), null);
    expect(await hrShifts.getPreset(TENANT_A, 'sp-b-001')).toBeNull();
    assertZeroDiff('preset get cross', await oldGetPreset(TENANT_A, 'sp-b-001'), null);
    expect(await hrShifts.getPreset(TENANT_B, 'sp-a-001')).toBeNull();
    assertZeroDiff('preset get cross B->A', await oldGetPreset(TENANT_B, 'sp-a-001'), null);
    const bOwn = await hrShifts.getPreset(TENANT_B, 'sp-b-001');
    expect(bOwn?.assignments.map((a) => a.id)).toEqual(['sa-b-001']);
    assertZeroDiff('preset get B own', await oldGetPreset(TENANT_B, 'sp-b-001'), bOwn);
  });
});

describe('packet-7 tenant isolation (real RLS, ecomate_app NOBYPASSRLS)', () => {
  it('tenant lists contain no tenant B rows (all four modules, as A)', async () => {
    const taskRows = (await tasks.findAll(TENANT_A, { page: 1, perPage: 20 })).data;
    const leaveRows = (await hrLeave.listRequests(TENANT_A, 1, 20)).data;
    const typeRows = await hrLeave.listTypes(TENANT_A, undefined);
    const addrRows = await addresses.findAll(TENANT_A, 'user-a-1');
    const presetRows = await hrShifts.listPresets(TENANT_A, true);
    for (const rows of [taskRows, leaveRows, typeRows, addrRows, presetRows]) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenantId === TENANT_A)).toBe(true);
      expect(rows.some((r) => r.id.includes('-b-'))).toBe(false);
    }
    const nested = [
      ...(await tasks.findOne(TENANT_A, 't-a-001'))!.timeEntries,
      ...(await hrShifts.getPreset(TENANT_A, 'sp-a-001'))!.assignments,
    ];
    expect(nested.every((r) => r.tenantId === TENANT_A)).toBe(true);
  });

  it('no GUC: raw ecomate_app sees 0 rows in all nine tenant tables', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      for (const t of TENANT_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c }).toEqual({ table: t, count: 0 });
      }
    } finally {
      await client.end();
    }
  });

  it('catalog: RLS enabled+forced, tenant_isolation policy, guard trigger on all nine', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      const r = await client.query(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [TENANT_TABLES],
      );
      expect(r.rows).toHaveLength(TENANT_TABLES.length);
      for (const row of r.rows) {
        expect(row).toMatchObject({
          relrowsecurity: true, relforcerowsecurity: true,
          owner: 'ecomate_owner',
        });
      }
      const pol = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [TENANT_TABLES],
      );
      expect(pol.rowCount).toBe(TENANT_TABLES.length);
      const trg = await client.query(
        `SELECT c.relname FROM pg_trigger tr
         JOIN pg_class c ON c.oid = tr.tgrelid
         WHERE tr.tgname = 'tenant_id_guard' AND NOT tr.tgisinternal
           AND c.relname = ANY($1::text[])`,
        [TENANT_TABLES],
      );
      expect(trg.rowCount).toBe(TENANT_TABLES.length);
    } finally {
      await client.end();
    }
  });

  it('FORCE RLS: owner without GUC sees 0 rows, with GUC A sees A counts only', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      for (const t of TENANT_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c }).toEqual({ table: t, count: 0 });
      }
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      const expected: Record<string, number> = {
        Task: 6, TaskTimeEntry: 24, User: 2, Employee: 2,
        LeaveType: 3, LeaveRequest: 5, Address: 5,
        ShiftPreset: 3, ShiftAssignment: 6,
      };
      for (const t of TENANT_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c })
          .toEqual({ table: t, count: expected[t] });
      }
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
  });

  it('cross-tenant insert: explicit tenant_id=B under GUC A overwritten to A by guard', async () => {
    const inserted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ tenant_id: string }>(
        `INSERT INTO "LeaveType"
           (tenant_id, id, name, code, "daysPerYear", "updatedAt")
         VALUES ($1, 'lt-cross-001', 'Cross', 'XX', 1, now())
         RETURNING tenant_id`,
        [TENANT_B],
      ),
    );
    expect(inserted[0].tenant_id).toBe(TENANT_A);
    expect((await hrLeave.listTypes(TENANT_B)).some((r) => r.id === 'lt-cross-001'))
      .toBe(false);
    await db.withTenant(TENANT_A, (tx) =>
      tx.query(`DELETE FROM "LeaveType" WHERE id = 'lt-cross-001'`),
    );
  });

  it('insert with no GUC rejected by guard trigger (tenant tables)', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      await expect(
        client.query(
          `INSERT INTO "Task" (id, "displayId", title, "createdById", "updatedAt")
           VALUES ('t-noguc-001', 'TASK-X', 'No GUC', 'user-a-1', now())`,
        ),
      ).rejects.toThrow(/tenant context missing/);
      await expect(
        client.query(
          `INSERT INTO "Address"
             (id, "userId", label, "fullName", "phoneNumber", street, city, "updatedAt")
           VALUES ('addr-noguc-001', 'user-a-1', 'Home', 'No GUC',
                   '+8801000000000', 'Street', 'Dhaka', now())`,
        ),
      ).rejects.toThrow(/tenant context missing/);
    } finally {
      await client.end();
    }
  });

  it('cross-tenant UPDATE/DELETE affect 0 rows (task, leave, address, preset)', async () => {
    const attempts: Array<[string, unknown[]?]> = [
      [`UPDATE "Task" SET title = 'Hijacked' WHERE id = 't-b-001' RETURNING id`],
      [`DELETE FROM "LeaveRequest" WHERE id = 'lr-b-001' RETURNING id`],
      [`UPDATE "Address" SET city = 'Hijacked' WHERE id = 'addr-b-001' RETURNING id`],
      [`DELETE FROM "ShiftPreset" WHERE id = 'sp-b-001' RETURNING id`],
      [`UPDATE "ShiftAssignment" SET "dayOfWeek" = 0 WHERE id = 'sa-b-001' RETURNING id`],
      // Explicit foreign tenant_id in the predicate changes nothing.
      [`DELETE FROM "LeaveType" WHERE tenant_id = $1 RETURNING id`, [TENANT_B]],
    ];
    for (const [sql, params] of attempts) {
      const rows = await db.withTenant(TENANT_A, (tx) =>
        tx.query<{ id: string }>(sql, params),
      );
      expect(rows).toHaveLength(0);
    }
    expect((await tasks.findOne(TENANT_B, 't-b-001'))?.title)
      .toBe('ঈদ ক্যাম্পেইন চালু');
    expect((await hrLeave.listRequests(TENANT_B, 1, 20)).meta.total).toBe(1);
    expect((await addresses.findOne(TENANT_B, 'user-b-1', 'addr-b-001'))?.city)
      .toBe('ঢাকা');
    expect((await hrShifts.getPreset(TENANT_B, 'sp-b-001'))?.name).toBe('Morning');
    expect((await hrLeave.listTypes(TENANT_B)).map((r) => r.id))
      .toEqual(['lt-b-001']);
  });
});
