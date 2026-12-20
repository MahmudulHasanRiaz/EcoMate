import { sql } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  numeric,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { Prisma } from '@prisma/client';
import { department } from './department';
import { designation } from './designation';
import { accessPreset } from './gate-a-pilot';

/**
 * Drizzle schema for the existing "Employee", "EmployeeBankAccount"
 * and "SalaryStructure" tables — a faithful description of the live
 * tables, NOT a new DDL owner. Prisma still owns DDL for these tables
 * until their per-DB cutover (PLAN-v3 single-DDL-owner rule); nothing
 * here generates or applies a migration. BankAccount/SalaryStructure
 * live in this file because the employees read closure nests them
 * (findOne bankAccounts + salaryStructures includes); this closure is
 * READS ONLY — no employee/bank/salary write path is described or
 * enabled here.
 *
 * Source of truth checked 2026-12-17:
 * - prisma/schema.prisma models Employee / EmployeeBankAccount /
 *   SalaryStructure (no @@map; only tenantId has @map("tenant_id"),
 *   every other column keeps its camelCase name) and enums
 *   EmploymentType, EmployeeStatus, EmployeeGender, AttendanceMethod,
 *   BankAccountType, BankVerificationStatus. Column order below
 *   follows the Prisma scalar order, so a mapped row's key order
 *   matches a Prisma row exactly.
 * - prisma/migrations/0001_saas_baseline/migration.sql CREATE TABLE
 *   "Employee": tenant_id UUID NOT NULL DEFAULT
 *   (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
 *   id/"betterAuthUserId"/"employeeId" TEXT NOT NULL,
 *   "departmentId"/"designationId"/"accessPresetId"/"reportingToId"
 *   TEXT, "employmentType" "EmploymentType" NOT NULL DEFAULT
 *   'full_time', status "EmployeeStatus" NOT NULL DEFAULT 'active',
 *   "joiningDate" TIMESTAMP(3) NOT NULL, "exitDate" TIMESTAMP(3),
 *   salary DECIMAL(10,2), "bankAccountNo"/"bankName"/
 *   "profilePictureUrl"/notes TEXT, "dateOfBirth" TIMESTAMP(3),
 *   gender "EmployeeGender", nationality/"nidNumber"/
 *   "presentAddress"/"permanentAddress"/"emergencyContactName"/
 *   "emergencyContactPhone"/"emergencyContactRelation" TEXT,
 *   "confirmationDate" TIMESTAMP(3), "exitReason" TEXT,
 *   "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
 *   "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 *   "updatedAt" TIMESTAMP(3) NOT NULL (no DB default — Prisma
 *   @updatedAt is client-side), PK on id, indexes
 *   Employee_tenant_id_{departmentId,designationId,accessPresetId,
 *   reportingToId,status,status_departmentId}_idx, uniques
 *   Employee_tenant_id_employeeId_key and (baseline, global)
 *   Employee_betterAuthUserId_key, FKs department/designation/
 *   accessPreset/reportingTo (self) ON DELETE SET NULL and the
 *   betterAuthUserId FK to the since-deleted tenant BA table.
 *   CREATE TABLE "EmployeeBankAccount" / "SalaryStructure" as below
 *   (salary-structure money columns DECIMAL(10,2), allowance/
 *   deduction columns NOT NULL DEFAULT 0), indexes
 *   EmployeeBankAccount_tenant_id_employeeId_idx,
 *   SalaryStructure_tenant_id_employeeId_idx, FKs to "Employee"
 *   (bank CASCADE, salary RESTRICT).
 * - Later migrations: 20261207120000 adds
 *   Employee_tenant_id_createdAt_idx +
 *   Employee_tenant_id_status_createdAt_idx; 20261207160000 drops
 *   Employee_betterAuthUserId_fkey (identity collapse — the column is
 *   now a bare central-user scalar, no FK); 20261210010000 replaces
 *   the global betterAuthUserId unique with
 *   Employee_tenant_id_betterAuthUserId_key. The one-primary bank
 *   account partial unique index (migration M3, WHERE "isPrimary")
 *   cannot be expressed in Prisma and is not declared here either.
 *   Other later migrations only re-assert the tenant_id default.
 * - prisma/migrations/0002_rls_and_tenant_guards/migration.sql:
 *   ENABLE + FORCE ROW LEVEL SECURITY, policy tenant_isolation
 *   USING/WITH CHECK tenant_id = (NULLIF(current_setting(
 *   'app.tenant_id', true), ''))::uuid, plus the tenant_id_guard
 *   trigger. drizzle-kit can generate ENABLE + policy from
 *   .enableRLS()/pgPolicy() but never FORCE (skill, measured
 *   0.45.3/kit 0.31.11) — FORCE and the trigger stay SQL-owned there.
 *
 * The "AccessPreset" FK target has no Drizzle schema yet, so that FK
 * is documented here but not declared below; it joins this file when
 * the AccessPreset schema lands. Department/Designation schemas
 * exist, so those FKs are declared.
 *
 * DECIMAL / MONEY (prep-only, NOT finalised): salary and every
 * SalaryStructure amount are DECIMAL(10,2). Drizzle numeric() in its
 * default mode types the column as string, which is also what
 * node-pg returns for numeric (no custom type parser is registered
 * in database.service.ts) — a scale-preserving string such as
 * "50000.00". That string is NOT the Prisma shape: Prisma returns a
 * Prisma.Decimal whose JSON form normalises scale away
 * ({"salary":"50000"}). The read repository therefore maps each
 * numeric string through `new Prisma.Decimal(value)` — never
 * Number()/parseFloat — so callers get the identical class, JSON
 * and arithmetic surface as the Prisma path. This is exact-shape
 * prep behind a flag that stays OFF: no golden/equivalence proof
 * against a real DB exists yet (DEC-22), and money handling is not
 * finalised until that proof passes on staging. See
 * employees/employees-drizzle.repository.ts.
 *
 * id has no DB default: Prisma @default(uuid()) generates
 * client-side. All DateTime columns are TIMESTAMP(3) without time
 * zone; Prisma reads the wall time as UTC, so timestamp mode 'date'
 * (the default) matches the Prisma row shape (JS Date). The read
 * repository additionally casts AT TIME ZONE 'UTC' in pure SQL so
 * the instant never depends on the process time zone.
 */
export const employmentType = pgEnum('EmploymentType', [
  'full_time',
  'part_time',
  'contract',
  'internship',
]);

export const employeeStatus = pgEnum('EmployeeStatus', [
  'active',
  'inactive',
  'terminated',
  'resigned',
  'on_leave',
  'suspended',
]);

export const employeeGender = pgEnum('EmployeeGender', [
  'MALE',
  'FEMALE',
  'OTHER',
]);

export const attendanceMethod = pgEnum('AttendanceMethod', [
  'APP',
  'MACHINE',
  'NONE',
]);

export const bankAccountType = pgEnum('BankAccountType', [
  'SAVINGS',
  'CURRENT',
  'OTHERS',
]);

export const bankVerificationStatus = pgEnum('BankVerificationStatus', [
  'PENDING',
  'VERIFIED',
  'REJECTED',
]);

const tenantIdColumn = () =>
  uuid('tenant_id')
    .notNull()
    .default(
      sql`(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`,
    );

const tenantIsolationPolicy = () =>
  pgPolicy('tenant_isolation', {
    using: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
    withCheck: sql`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid`,
  });

export const employee = pgTable(
  'Employee',
  {
    tenantId: tenantIdColumn(),
    id: text('id').primaryKey(),
    betterAuthUserId: text('betterAuthUserId').notNull(),
    employeeId: text('employeeId').notNull(),
    departmentId: text('departmentId'),
    designationId: text('designationId'),
    accessPresetId: text('accessPresetId'),
    reportingToId: text('reportingToId'),
    employmentType: employmentType('employmentType')
      .notNull()
      .default('full_time'),
    status: employeeStatus('status').notNull().default('active'),
    joiningDate: timestamp('joiningDate', { precision: 3 }).notNull(),
    exitDate: timestamp('exitDate', { precision: 3 }),
    // DECIMAL(10,2); default numeric mode = string (see money note).
    salary: numeric('salary', { precision: 10, scale: 2 }),
    bankAccountNo: text('bankAccountNo'),
    bankName: text('bankName'),
    profilePictureUrl: text('profilePictureUrl'),
    notes: text('notes'),
    dateOfBirth: timestamp('dateOfBirth', { precision: 3 }),
    gender: employeeGender('gender'),
    nationality: text('nationality'),
    nidNumber: text('nidNumber'),
    presentAddress: text('presentAddress'),
    permanentAddress: text('permanentAddress'),
    emergencyContactName: text('emergencyContactName'),
    emergencyContactPhone: text('emergencyContactPhone'),
    emergencyContactRelation: text('emergencyContactRelation'),
    confirmationDate: timestamp('confirmationDate', { precision: 3 }),
    exitReason: text('exitReason'),
    attendanceMethod: attendanceMethod('attendanceMethod')
      .notNull()
      .default('APP'),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    index('Employee_tenant_id_departmentId_idx').on(
      table.tenantId,
      table.departmentId,
    ),
    index('Employee_tenant_id_designationId_idx').on(
      table.tenantId,
      table.designationId,
    ),
    index('Employee_tenant_id_accessPresetId_idx').on(
      table.tenantId,
      table.accessPresetId,
    ),
    index('Employee_tenant_id_reportingToId_idx').on(
      table.tenantId,
      table.reportingToId,
    ),
    index('Employee_tenant_id_status_idx').on(table.tenantId, table.status),
    index('Employee_tenant_id_status_departmentId_idx').on(
      table.tenantId,
      table.status,
      table.departmentId,
    ),
    index('Employee_tenant_id_createdAt_idx').on(
      table.tenantId,
      table.createdAt,
    ),
    index('Employee_tenant_id_status_createdAt_idx').on(
      table.tenantId,
      table.status,
      table.createdAt,
    ),
    uniqueIndex('Employee_tenant_id_employeeId_key').on(
      table.tenantId,
      table.employeeId,
    ),
    uniqueIndex('Employee_tenant_id_betterAuthUserId_key').on(
      table.tenantId,
      table.betterAuthUserId,
    ),
    foreignKey({
      name: 'Employee_departmentId_fkey',
      columns: [table.departmentId],
      foreignColumns: [department.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    foreignKey({
      name: 'Employee_designationId_fkey',
      columns: [table.designationId],
      foreignColumns: [designation.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    foreignKey({
      name: 'Employee_accessPresetId_fkey',
      columns: [table.accessPresetId],
      foreignColumns: [accessPreset.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    foreignKey({
      name: 'Employee_reportingToId_fkey',
      columns: [table.reportingToId],
      foreignColumns: [table.id],
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    tenantIsolationPolicy(),
  ],
).enableRLS();

export const employeeBankAccount = pgTable(
  'EmployeeBankAccount',
  {
    tenantId: tenantIdColumn(),
    id: text('id').primaryKey(),
    employeeId: text('employeeId').notNull(),
    bankName: text('bankName').notNull(),
    branchName: text('branchName'),
    accountName: text('accountName').notNull(),
    accountNumber: text('accountNumber').notNull(),
    accountType: bankAccountType('accountType'),
    routingNumber: text('routingNumber'),
    isPrimary: boolean('isPrimary').notNull().default(false),
    verificationStatus: bankVerificationStatus('verificationStatus')
      .notNull()
      .default('PENDING'),
    notes: text('notes'),
    verificationNote: text('verificationNote'),
    createdById: text('createdById'),
    updatedById: text('updatedById'),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    index('EmployeeBankAccount_tenant_id_employeeId_idx').on(
      table.tenantId,
      table.employeeId,
    ),
    foreignKey({
      name: 'EmployeeBankAccount_employeeId_fkey',
      columns: [table.employeeId],
      foreignColumns: [employee.id],
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    tenantIsolationPolicy(),
  ],
).enableRLS();

export const salaryStructure = pgTable(
  'SalaryStructure',
  {
    tenantId: tenantIdColumn(),
    id: text('id').primaryKey(),
    employeeId: text('employeeId').notNull(),
    // DECIMAL(10,2) money columns; default numeric mode = string.
    basicSalary: numeric('basicSalary', { precision: 10, scale: 2 }).notNull(),
    houseAllowance: numeric('houseAllowance', { precision: 10, scale: 2 })
      .notNull()
      .default('0'),
    medicalAllowance: numeric('medicalAllowance', { precision: 10, scale: 2 })
      .notNull()
      .default('0'),
    transportAllowance: numeric('transportAllowance', {
      precision: 10,
      scale: 2,
    })
      .notNull()
      .default('0'),
    otherAllowance: numeric('otherAllowance', { precision: 10, scale: 2 })
      .notNull()
      .default('0'),
    taxDeduction: numeric('taxDeduction', { precision: 10, scale: 2 })
      .notNull()
      .default('0'),
    insuranceDeduction: numeric('insuranceDeduction', {
      precision: 10,
      scale: 2,
    })
      .notNull()
      .default('0'),
    otherDeduction: numeric('otherDeduction', { precision: 10, scale: 2 })
      .notNull()
      .default('0'),
    totalEarnings: numeric('totalEarnings', {
      precision: 10,
      scale: 2,
    }).notNull(),
    totalDeductions: numeric('totalDeductions', { precision: 10, scale: 2 })
      .notNull()
      .default('0'),
    netSalary: numeric('netSalary', { precision: 10, scale: 2 }).notNull(),
    effectiveFrom: timestamp('effectiveFrom', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    effectiveTo: timestamp('effectiveTo', { precision: 3 }),
    isActive: boolean('isActive').notNull().default(true),
    createdById: text('createdById'),
    updatedById: text('updatedById'),
    createdAt: timestamp('createdAt', { precision: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (table) => [
    index('SalaryStructure_tenant_id_employeeId_idx').on(
      table.tenantId,
      table.employeeId,
    ),
    foreignKey({
      name: 'SalaryStructure_employeeId_fkey',
      columns: [table.employeeId],
      foreignColumns: [employee.id],
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    tenantIsolationPolicy(),
  ],
).enableRLS();

/**
 * Row shape returned to callers. Identical to the Prisma Employee
 * row, including salary as Prisma.Decimal | null (the $inferSelect
 * string is overridden — see the money note above; the repository
 * performs that mapping, never a float conversion).
 */
export type EmployeeRow = Omit<typeof employee.$inferSelect, 'salary'> & {
  salary: Prisma.Decimal | null;
};

/** Identical to the Prisma EmployeeBankAccount row. */
export type EmployeeBankAccountRow =
  typeof employeeBankAccount.$inferSelect;

/**
 * Identical to the Prisma SalaryStructure row, with every DECIMAL
 * amount as Prisma.Decimal (never string, never number).
 */
export type SalaryStructureRow = Omit<
  typeof salaryStructure.$inferSelect,
  | 'basicSalary'
  | 'houseAllowance'
  | 'medicalAllowance'
  | 'transportAllowance'
  | 'otherAllowance'
  | 'taxDeduction'
  | 'insuranceDeduction'
  | 'otherDeduction'
  | 'totalEarnings'
  | 'totalDeductions'
  | 'netSalary'
> & {
  basicSalary: Prisma.Decimal;
  houseAllowance: Prisma.Decimal;
  medicalAllowance: Prisma.Decimal;
  transportAllowance: Prisma.Decimal;
  otherAllowance: Prisma.Decimal;
  taxDeduction: Prisma.Decimal;
  insuranceDeduction: Prisma.Decimal;
  otherDeduction: Prisma.Decimal;
  totalEarnings: Prisma.Decimal;
  totalDeductions: Prisma.Decimal;
  netSalary: Prisma.Decimal;
};

/** findAll/findOne department include select: { id, name, slug }. */
export interface EmployeeDepartmentSummary {
  id: string;
  name: string;
  slug: string;
}

/** findAll/findOne designation include select. */
export interface EmployeeDesignationSummary {
  id: string;
  name: string;
  slug: string;
  level: number;
}

/** findAll/findOne accessPreset include select (permissions TEXT[]). */
export interface EmployeeAccessPresetSummary {
  id: string;
  name: string;
  permissions: string[];
}

/** findAll/findOne reportingTo include select (self-relation). */
export interface EmployeeReportingToSummary {
  id: string;
  employeeId: string;
  betterAuthUserId: string;
}

/**
 * findAll row: employee scalars + the four to-one includes, exactly
 * the Prisma include shape (the service then attaches the
 * betterAuthUser compatibility shape on both paths).
 */
export type EmployeeListRow = EmployeeRow & {
  department: EmployeeDepartmentSummary | null;
  designation: EmployeeDesignationSummary | null;
  accessPreset: EmployeeAccessPresetSummary | null;
  reportingTo: EmployeeReportingToSummary | null;
};

/** findOne row: list row + bankAccounts + salaryStructures includes. */
export type EmployeeDetailRow = EmployeeListRow & {
  bankAccounts: EmployeeBankAccountRow[];
  salaryStructures: SalaryStructureRow[];
};
