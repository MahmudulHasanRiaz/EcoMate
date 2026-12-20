import { Client, Pool } from 'pg';
import { Decimal } from '../../src/database/shared-types';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { JobApplicationsDrizzleRepository } from '../../src/job-applications/job-applications-drizzle.repository';
import { HrSelfServiceDrizzleRepository } from '../../src/hr-self-service/hr-self-service-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet13-D (DEC-22):
 * job-applications.reads + hr-self-service.reads. New path =
 * repositories on withTenant (explicit tenant_id=$1 + RLS).
 * Old-shape = the exact Prisma row/include/select shapes the
 * services return today, built from the seed values (PII fields
 * pinned — no widening). FKs omitted so cross-tenant traps
 * exist: A application -> B posting, A employee -> B manager /
 * B department, B report -> A employee, A order -> B customer /
 * B status, B rows sharing filter keys. Enums TEXT (repo casts
 * ::text; TaskStatus DB value 'in progress'), money
 * DECIMAL(10,2), naive TIMESTAMP(3) UTC wall time,
 * AttendanceDay DATE.
 *
 * Leads note: backend checkout-leads.reads already converted +
 * golden-proven in packet8; platform-api leads has no
 * tenant_id/RLS/Drizzle infra (platform scope) and is NOT
 * covered here — see packet13-D report.
 */

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const TABLES: Record<string, string> = {
  JobPosting: `slug TEXT, title TEXT, location TEXT, "employmentType" TEXT`,
  JobApplication:
    `"jobPostingId" TEXT, "fullName" TEXT, email TEXT, phone TEXT, ` +
    `"coverLetter" TEXT, "cvUrl" TEXT, "cvOriginalName" TEXT, ` +
    `"cvDeletedAt" TIMESTAMP(3), "cvDeletedById" TEXT, "portfolioUrl" TEXT, ` +
    `status TEXT, "internalNote" TEXT, "reviewedById" TEXT, ` +
    `"reviewedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
  Department:
    `name TEXT, slug TEXT, description TEXT, "isActive" BOOLEAN, ` +
    `"createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
  Designation:
    `name TEXT, slug TEXT, level INTEGER, "isActive" BOOLEAN, ` +
    `"createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
  Employee:
    `"betterAuthUserId" TEXT, "employeeId" TEXT, "departmentId" TEXT, ` +
    `"designationId" TEXT, "accessPresetId" TEXT, "reportingToId" TEXT, ` +
    `"employmentType" TEXT, status TEXT, "joiningDate" TIMESTAMP(3), ` +
    `"exitDate" TIMESTAMP(3), salary DECIMAL(10,2), "bankAccountNo" TEXT, ` +
    `"bankName" TEXT, "profilePictureUrl" TEXT, notes TEXT, ` +
    `"dateOfBirth" TIMESTAMP(3), gender TEXT, nationality TEXT, ` +
    `"nidNumber" TEXT, "presentAddress" TEXT, "permanentAddress" TEXT, ` +
    `"emergencyContactName" TEXT, "emergencyContactPhone" TEXT, ` +
    `"emergencyContactRelation" TEXT, "confirmationDate" TIMESTAMP(3), ` +
    `"exitReason" TEXT, "attendanceMethod" TEXT, ` +
    `"createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
  SalaryStructure:
    `"employeeId" TEXT, "basicSalary" DECIMAL(10,2), "houseAllowance" DECIMAL(10,2), ` +
    `"medicalAllowance" DECIMAL(10,2), "transportAllowance" DECIMAL(10,2), ` +
    `"otherAllowance" DECIMAL(10,2), "taxDeduction" DECIMAL(10,2), ` +
    `"insuranceDeduction" DECIMAL(10,2), "otherDeduction" DECIMAL(10,2), ` +
    `"totalEarnings" DECIMAL(10,2), "totalDeductions" DECIMAL(10,2), ` +
    `"netSalary" DECIMAL(10,2), "effectiveFrom" TIMESTAMP(3), ` +
    `"effectiveTo" TIMESTAMP(3), "isActive" BOOLEAN, "createdById" TEXT, ` +
    `"updatedById" TEXT, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
  EmployeeBankAccount:
    `"employeeId" TEXT, "bankName" TEXT, "branchName" TEXT, "accountName" TEXT, ` +
    `"accountNumber" TEXT, "accountType" TEXT, "routingNumber" TEXT, ` +
    `"isPrimary" BOOLEAN, "verificationStatus" TEXT, notes TEXT, ` +
    `"verificationNote" TEXT, "createdById" TEXT, "updatedById" TEXT, ` +
    `"createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
  WeeklyOff:
    `"employeeId" TEXT, "dayOfWeek" INTEGER, "effectiveFrom" TIMESTAMP(3), ` +
    `"effectiveTo" TIMESTAMP(3), "createdById" TEXT, note TEXT, ` +
    `"createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
  User:
    `"firstName" TEXT, "lastName" TEXT, username TEXT, email TEXT, ` +
    `"phoneNumber" TEXT, "betterAuthUserId" TEXT`,
  OrderStatus: `name TEXT, color TEXT`,
  CustomerProfile: `name TEXT, phone TEXT`,
  Order:
    `"displayId" TEXT, "customerId" TEXT, "statusId" TEXT, total DECIMAL(10,2), ` +
    `"assignedToId" TEXT, "trashedAt" TIMESTAMP(3), "guestName" TEXT, ` +
    `"guestPhone" TEXT, "createdAt" TIMESTAMP(3)`,
  CheckoutLead: `"assignedToId" TEXT, "convertedById" TEXT`,
  Task:
    `"displayId" TEXT, title TEXT, status TEXT, priority TEXT, assignee TEXT, ` +
    `"createdById" TEXT, "dueDate" TIMESTAMP(3), "createdAt" TIMESTAMP(3)`,
  AttendanceDay:
    `"employeeId" TEXT, date DATE, status TEXT, "workedMinutes" INTEGER`,
  CommissionEarning:
    `"employeeId" TEXT, amount DECIMAL(10,2), status TEXT, "createdAt" TIMESTAMP(3)`,
  EmployeeEarning: `"employeeId" TEXT, amount DECIMAL(10,2), status TEXT`,
  Payslip:
    `"employeeId" TEXT, "periodStart" TIMESTAMP(3), "periodKey" TEXT, ` +
    `"netPay" DECIMAL(10,2), status TEXT, "paidAt" TIMESTAMP(3)`,
  LeaveRequest: `"employeeId" TEXT, status TEXT`,
};

function schemaSql(): string {
  const tables = Object.entries(TABLES)
    .map(
      ([name, defs]) =>
        `CREATE TABLE "${name}" ("tenant_id" UUID NOT NULL DEFAULT ` +
        `(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, ` +
        `"id" TEXT NOT NULL, ${defs}, CONSTRAINT "${name}_pkey" PRIMARY KEY ("id"));`,
    )
    .join('\n');
  const names = Object.keys(TABLES).map((n) => `'${n}'`).join(',');
  return `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
${tables}
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${names}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;
}

let golden: GoldenDb;
let db: DatabaseService;
let oldPool: Pool;
let applications: JobApplicationsDrizzleRepository;
let hrSelf: HrSelfServiceDrizzleRepository;

const config = (connectionString: string): DatabaseConfig => ({
  enabled: true,
  connectionString,
  poolMax: 4,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  statementTimeoutMs: 30_000,
  lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 60_000,
  applicationName: 'ecomate-golden-packet13d',
});

async function seed(
  tenantId: string,
  table: string,
  rows: Record<string, unknown>[],
) {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) => row[c]),
      );
    }
  });
}

/** RLS-only old path probe (no tenant predicate), as Prisma runs. */
async function oldQuery(tenantId: string | null, sql: string) {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    if (tenantId)
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const res = await client.query(sql);
    await client.query('COMMIT');
    return res.rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const D = (s: string) => new Date(`${s.replace(' ', 'T')}.000Z`);

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet13d] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(schemaSql());
  } finally {
    await owner.end();
  }
  db = new DatabaseService({ config: config(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  applications = new JobApplicationsDrizzleRepository(db);
  hrSelf = new HrSelfServiceDrizzleRepository(db);

  await seed(A, 'JobPosting', [
    { id: 'job-a1', slug: 'packer', title: 'Packer', location: 'Dhaka', employmentType: 'Full-time' },
  ]);
  await seed(B, 'JobPosting', [
    { id: 'job-b1', slug: 'packer', title: 'B Packer', location: 'Chattogram', employmentType: 'Part-time' },
  ]);
  const app = (id: string, over: Record<string, unknown> = {}) => ({
    id, jobPostingId: 'job-a1', fullName: 'Ayesha Rahman',
    email: 'ayesha@example.com', phone: '01700000000', coverLetter: 'আমি আবেদন করছি',
    cvUrl: 'private-local/cv/x.pdf', cvOriginalName: 'cv.pdf', cvDeletedAt: null,
    cvDeletedById: null, portfolioUrl: null, status: 'NEW', internalNote: null,
    reviewedById: null, reviewedAt: null,
    createdAt: '2026-12-01 10:00:00', updatedAt: '2026-12-02 10:00:00', ...over,
  });
  await seed(A, 'JobApplication', [
    app('app-a1'),
    app('app-a2', { jobPostingId: 'job-b1', status: 'SHORTLISTED', createdAt: '2026-12-03 10:00:00' }),
    app('app-a3', { status: 'REJECTED', createdAt: '2026-11-30 10:00:00' }),
  ]);
  await seed(B, 'JobApplication', [app('app-b1', { jobPostingId: 'job-b1' })]);

  await seed(A, 'Department', [
    { id: 'dept-a1', name: 'Ops', slug: 'ops', description: null, isActive: true, createdAt: '2025-01-01 00:00:00', updatedAt: '2025-01-01 00:00:00' },
  ]);
  await seed(B, 'Department', [
    { id: 'dept-b1', name: 'B Ops', slug: 'ops', description: null, isActive: true, createdAt: '2025-01-01 00:00:00', updatedAt: '2025-01-01 00:00:00' },
  ]);
  await seed(A, 'Designation', [
    { id: 'desig-a1', name: 'Manager', slug: 'manager', level: 3, isActive: true, createdAt: '2025-01-01 00:00:00', updatedAt: '2025-01-01 00:00:00' },
    { id: 'desig-a2', name: 'Packer', slug: 'packer', level: 1, isActive: true, createdAt: '2025-01-01 00:00:00', updatedAt: '2025-01-01 00:00:00' },
  ]);
  const emp = (id: string, over: Record<string, unknown> = {}) => ({
    id, betterAuthUserId: `central-${id}`, employeeId: `E-${id}`,
    departmentId: 'dept-a1', designationId: 'desig-a1', accessPresetId: null,
    reportingToId: null, employmentType: 'full_time', status: 'active',
    joiningDate: '2025-01-01 00:00:00', exitDate: null, salary: '50000.00',
    bankAccountNo: null, bankName: null, profilePictureUrl: null, notes: null,
    dateOfBirth: null, gender: 'FEMALE', nationality: 'Bangladeshi',
    nidNumber: '1234567890', presentAddress: 'Dhaka', permanentAddress: null,
    emergencyContactName: null, emergencyContactPhone: null,
    emergencyContactRelation: null, confirmationDate: null, exitReason: null,
    attendanceMethod: 'APP', createdAt: '2025-01-01 00:00:00',
    updatedAt: '2025-01-02 00:00:00', ...over,
  });
  await seed(A, 'Employee', [
    emp('emp-a1', { betterAuthUserId: 'central-1', reportingToId: 'emp-b1' }),
    emp('emp-a2', { reportingToId: 'emp-a1', designationId: 'desig-a2' }),
    emp('emp-a3', { departmentId: 'dept-b1' }),
  ]);
  await seed(B, 'Employee', [
    emp('emp-b1', { betterAuthUserId: 'central-1' }),
    emp('emp-b2', { reportingToId: 'emp-a1' }),
  ]);
  await seed(A, 'SalaryStructure', [
    {
      id: 'sal-a1', employeeId: 'emp-a1', basicSalary: '40000.00',
      houseAllowance: '10000.00', medicalAllowance: '0.00',
      transportAllowance: '0.00', otherAllowance: '0.00', taxDeduction: '0.00',
      insuranceDeduction: '0.00', otherDeduction: '0.00',
      totalEarnings: '50000.00', totalDeductions: '0.00', netSalary: '50000.00',
      effectiveFrom: '2025-01-01 00:00:00', effectiveTo: null, isActive: true,
      createdById: null, updatedById: null,
      createdAt: '2025-01-01 00:00:00', updatedAt: '2025-01-01 00:00:00',
    },
    {
      id: 'sal-a0', employeeId: 'emp-a1', basicSalary: '1.00',
      houseAllowance: '0.00', medicalAllowance: '0.00', transportAllowance: '0.00',
      otherAllowance: '0.00', taxDeduction: '0.00', insuranceDeduction: '0.00',
      otherDeduction: '0.00', totalEarnings: '1.00', totalDeductions: '0.00',
      netSalary: '1.00', effectiveFrom: '2024-01-01 00:00:00', effectiveTo: null,
      isActive: false, createdById: null, updatedById: null,
      createdAt: '2024-01-01 00:00:00', updatedAt: '2024-01-01 00:00:00',
    },
  ]);
  await seed(A, 'EmployeeBankAccount', [
    {
      id: 'bank-a1', employeeId: 'emp-a1', bankName: 'BRAC', branchName: null,
      accountName: 'Ayesha', accountNumber: '12345', accountType: 'SAVINGS',
      routingNumber: null, isPrimary: true, verificationStatus: 'VERIFIED',
      notes: null, verificationNote: null, createdById: null, updatedById: null,
      createdAt: '2025-01-01 00:00:00', updatedAt: '2025-01-01 00:00:00',
    },
  ]);
  await seed(A, 'WeeklyOff', [
    { id: 'off-a1', employeeId: 'emp-a1', dayOfWeek: 5, effectiveFrom: '2025-01-01 00:00:00', effectiveTo: null, createdById: null, note: null, createdAt: '2025-01-01 00:00:00', updatedAt: '2025-01-01 00:00:00' },
    { id: 'off-a2', employeeId: 'emp-a1', dayOfWeek: 6, effectiveFrom: '2024-01-01 00:00:00', effectiveTo: '2024-12-31 00:00:00', createdById: null, note: null, createdAt: '2024-01-01 00:00:00', updatedAt: '2024-01-01 00:00:00' },
  ]);
  await seed(A, 'User', [
    { id: 'up-a1', firstName: 'Ayesha', lastName: 'Rahman', username: 'ayesha', email: 'a@example.com', phoneNumber: '01700000000', betterAuthUserId: 'central-1' },
    { id: 'up-a2', firstName: 'Report', lastName: 'One', username: 'report1', email: 'r@example.com', phoneNumber: '01800000000', betterAuthUserId: 'central-emp-a2' },
  ]);
  await seed(B, 'User', [
    { id: 'up-b1', firstName: 'Bee', lastName: 'User', username: 'ayesha', email: 'b@example.com', phoneNumber: '01900000000', betterAuthUserId: 'central-1' },
  ]);

  await seed(A, 'OrderStatus', [{ id: 'st-a1', name: 'Delivered', color: '#00ff00' }]);
  await seed(B, 'OrderStatus', [{ id: 'st-b1', name: 'Delivered', color: '#000000' }]);
  await seed(A, 'CustomerProfile', [{ id: 'cust-a1', name: 'Buyer', phone: '01800000000' }]);
  await seed(B, 'CustomerProfile', [{ id: 'cust-b1', name: 'B Buyer', phone: '01900000000' }]);
  const ord = (id: string, over: Record<string, unknown> = {}) => ({
    id, displayId: `D-${id}`, customerId: 'cust-a1', statusId: 'st-a1',
    total: '1500.50', assignedToId: 'up-a1', trashedAt: null, guestName: null,
    guestPhone: null, createdAt: '2026-12-10 10:00:00', ...over,
  });
  await seed(A, 'Order', [
    ord('ord-a1'),
    ord('ord-a2', { customerId: 'cust-b1', statusId: 'st-b1', total: '200.00', createdAt: '2026-12-09 10:00:00' }),
    ord('ord-a3', { trashedAt: '2026-12-11 10:00:00' }),
  ]);
  await seed(B, 'Order', [ord('ord-b1')]);
  await seed(A, 'CheckoutLead', [
    { id: 'lead-a1', assignedToId: 'up-a1', convertedById: 'up-a1' },
    { id: 'lead-a2', assignedToId: 'up-a1', convertedById: null },
  ]);
  await seed(B, 'CheckoutLead', [{ id: 'lead-b1', assignedToId: 'up-a1', convertedById: 'up-a1' }]);
  await seed(A, 'Task', [
    { id: 'task-a1', displayId: 'T-1', title: 'Call buyer', status: 'in progress', priority: 'high', assignee: 'ayesha', createdById: 'up-a9', dueDate: null, createdAt: '2026-12-09 10:00:00' },
    { id: 'task-a2', displayId: 'T-2', title: 'Done thing', status: 'done', priority: 'low', assignee: null, createdById: 'up-a1', dueDate: '2026-12-20 00:00:00', createdAt: '2026-12-08 10:00:00' },
  ]);
  await seed(B, 'Task', [
    { id: 'task-b1', displayId: 'T-9', title: 'B task', status: 'done', priority: 'low', assignee: 'ayesha', createdById: 'up-a1', dueDate: null, createdAt: '2026-12-09 10:00:00' },
  ]);
  await seed(A, 'AttendanceDay', [
    { id: 'att-a1', employeeId: 'emp-a1', date: '2026-12-01', status: 'PRESENT', workedMinutes: 480 },
    { id: 'att-a2', employeeId: 'emp-a1', date: '2026-11-30', status: 'ABSENT', workedMinutes: 0 },
  ]);
  await seed(A, 'CommissionEarning', [
    { id: 'com-a1', employeeId: 'emp-a1', amount: '200.00', status: 'approved', createdAt: '2026-12-05 10:00:00' },
    { id: 'com-a2', employeeId: 'emp-a1', amount: '999.00', status: 'draft', createdAt: '2026-12-05 10:00:00' },
  ]);
  await seed(A, 'EmployeeEarning', [
    { id: 'earn-a1', employeeId: 'emp-a1', amount: '50.00', status: 'paid' },
  ]);
  await seed(A, 'Payslip', [
    { id: 'pay-a1', employeeId: 'emp-a1', periodStart: '2026-11-01 00:00:00', periodKey: '2026-11', netPay: '48000.00', status: 'paid', paidAt: '2026-12-01 00:00:00' },
    { id: 'pay-a2', employeeId: 'emp-a1', periodStart: '2026-10-01 00:00:00', periodKey: '2026-10', netPay: '47000.00', status: 'paid', paidAt: null },
  ]);
  await seed(A, 'LeaveRequest', [
    { id: 'lv-a1', employeeId: 'emp-a1', status: 'pending' },
    { id: 'lv-a2', employeeId: 'emp-a1', status: 'approved' },
  ]);
  await seed(B, 'LeaveRequest', [{ id: 'lv-b1', employeeId: 'emp-a1', status: 'pending' }]);
});

afterAll(async () => {
  await oldPool?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('job-applications golden equivalence', () => {
  it('listAdmin: shape/meta/order, cross-tenant posting -> null', async () => {
    const got = await applications.listAdmin(A, { page: 1, perPage: 20 });
    expect(got.meta).toEqual({ total: 3, page: 1, perPage: 20, totalPages: 1 });
    expect(got.data.map((d) => d.id)).toEqual(['app-a2', 'app-a1', 'app-a3']);
    expect(got.data[0].jobPosting).toBeNull();
    expect(got.data[1].jobPosting).toEqual({ id: 'job-a1', title: 'Packer', slug: 'packer' });
    assertZeroDiff('application row', {
      tenantId: A, id: 'app-a1', jobPostingId: 'job-a1',
      fullName: 'Ayesha Rahman', email: 'ayesha@example.com',
      phone: '01700000000', coverLetter: 'আমি আবেদন করছি',
      cvUrl: 'private-local/cv/x.pdf', cvOriginalName: 'cv.pdf',
      cvDeletedAt: null, cvDeletedById: null, portfolioUrl: null,
      status: 'NEW', internalNote: null, reviewedById: null, reviewedAt: null,
      createdAt: D('2026-12-01 10:00:00'), updatedAt: D('2026-12-02 10:00:00'),
      jobPosting: { id: 'job-a1', title: 'Packer', slug: 'packer' },
    }, got.data[1]);
  });

  it('listAdmin filters + findAdmin + findCvMeta; B invisible from A', async () => {
    const filtered = await applications.listAdmin(A, { status: 'NEW', page: 1, perPage: 20 });
    expect(filtered.data.map((d) => d.id)).toEqual(['app-a1']);
    const detail = await applications.findAdmin(A, 'app-a1');
    expect(detail?.jobPosting).toEqual({
      id: 'job-a1', title: 'Packer', slug: 'packer',
      location: 'Dhaka', employmentType: 'Full-time',
    });
    expect(await applications.findAdmin(A, 'app-b1')).toBeNull();
    expect(await applications.findCvMeta(A, 'app-a1')).toEqual({
      cvUrl: 'private-local/cv/x.pdf', cvOriginalName: 'cv.pdf',
    });
    expect(await applications.findCvMeta(A, 'app-b1')).toBeNull();
    const rls = await oldQuery(A, `SELECT id FROM "JobApplication" ORDER BY id`);
    expect(rls.map((r: any) => r.id)).toEqual(['app-a1', 'app-a2', 'app-a3']);
    const none = await oldQuery(null, `SELECT id FROM "JobApplication"`);
    expect(none).toEqual([]);
  });
});

describe('hr-self-service golden equivalence', () => {
  it('resolveEmployee: exact includes, traps nulled/excluded, displays', async () => {
    const read = await hrSelf.resolveEmployee(A, 'central-1');
    expect(read).not.toBeNull();
    const e: any = read!.employee;
    expect(e.id).toBe('emp-a1');
    expect(e.salary).toBeInstanceOf(Decimal);
    expect(e.salary.toString()).toBe('50000');
    expect(e.department.name).toBe('Ops');
    expect(e.designation).toMatchObject({ name: 'Manager', level: 3 });
    // Manager is B tenant -> invisible under RLS -> null.
    expect(e.reportingTo).toBeNull();
    expect(e.salaryStructures).toHaveLength(1);
    expect(e.salaryStructures[0].id).toBe('sal-a1');
    expect(e.bankAccounts).toHaveLength(1);
    expect(e.weeklyOffs.map((w: any) => w.id)).toEqual(['off-a1']);
    // B report (emp-b2) excluded; A report with designation name.
    expect(e.reports).toEqual([{
      id: 'emp-a2', employeeId: 'E-emp-a2', status: 'active',
      betterAuthUserId: 'central-emp-a2', designation: { name: 'Packer' },
    }]);
    expect(read!.displays.get('central-1')).toEqual({
      centralUserId: 'central-1', name: 'Ayesha Rahman', email: 'a@example.com',
    });
    expect(await hrSelf.resolveEmployee(A, 'central-nope')).toBeNull();
  });

  it('userProfile selects pinned; B profile with same link invisible', async () => {
    expect(await hrSelf.userProfileForProfile(A, 'central-1')).toEqual({
      id: 'up-a1', username: 'ayesha', phoneNumber: '01700000000',
    });
    expect(await hrSelf.userProfileForPerformance(A, 'central-1')).toEqual({
      id: 'up-a1', username: 'ayesha',
    });
  });

  it('performanceInputs: traps, enum map, money ::text, counts', async () => {
    const got = await hrSelf.performanceInputs(
      A, 'emp-a1', { id: 'up-a1', username: 'ayesha' },
      new Date(Date.UTC(2026, 11, 1)),
    );
    expect(got.orders.map((o) => o.id)).toEqual(['ord-a1', 'ord-a2']);
    expect(got.orders[0]).toMatchObject({
      total: '1500.50',
      status: { id: 'st-a1', name: 'Delivered', color: '#00ff00' },
      customer: { name: 'Buyer', phone: '01800000000' },
    });
    expect(got.orders[1].status).toBeNull();
    expect(got.orders[1].customer).toBeNull();
    expect(got.assignedLeads).toBe(2);
    expect(got.convertedLeads).toBe(1);
    expect(got.tasks.map((t) => [t.id, t.status])).toEqual([
      ['task-a1', 'in_progress'],
      ['task-a2', 'done'],
    ]);
    expect(got.attendanceDays).toEqual([{ status: 'PRESENT', workedMinutes: 480 }]);
    expect(got.commissions).toEqual([
      { amount: '200.00', createdAt: D('2026-12-05 10:00:00') },
    ]);
    expect(got.earnings).toEqual([{ amount: '50.00' }]);
    expect(got.latestPayslip).toEqual({
      periodKey: '2026-11', netPay: '48000.00', status: 'paid',
      paidAt: D('2026-12-01 00:00:00'),
    });
    expect(got.pendingLeaveCount).toBe(1);
  });

  it('performanceInputs without profile: orders/leads/tasks empty', async () => {
    const got = await hrSelf.performanceInputs(
      A, 'emp-a1', null, new Date(Date.UTC(2026, 11, 1)),
    );
    expect(got.orders).toEqual([]);
    expect(got.tasks).toEqual([]);
    expect(got.assignedLeads).toBe(0);
    expect(got.pendingLeaveCount).toBe(1);
  });
});
