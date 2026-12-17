import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { PayrollDrizzleRepository } from '../payroll-drizzle.repository';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet22-C (DEC-22):
 * payroll money closures (generate-pay, salary-structure, payment,
 * ledger, finalize), flags OFF, repository direct vs REAL Prisma
 * tenant A replicating the legacy float service statements.
 * Zero-diff except PINNED exact divergences:
 *  D1 salary components 0.005+0.005: legacy float total 0.01 vs
 *     exact rounded-component total 0.02.
 *  D2 pro-rata 1.15 x 1/2: legacy float item 0.57 vs exact 0.58.
 *  D3 payment 0.10 paid + 0.20 vs net 0.30: legacy float guard
 *     refuses (0.30000000000000004 > 0.3), exact pays in full.
 *  D4 concurrency hardening: concurrent generate/payment/approve
 *     second runner refused (legacy guard reads sat outside tx).
 * Journal post/reverse (post-commit PaymentJournalService) is the
 * same leg on both paths and not exercised here.
 * Run: PACKET22C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules
 *   npx jest src/payroll/__tests__/packet22c-payroll-money.golden.spec.ts --runInBand
 */
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'Employee',
  'SalaryStructure',
  'Payslip',
  'PayslipItem',
  'PayrollPayment',
  'EmployeeEarning',
  'EmployeeDeduction',
  'CommissionEarning',
  'CommissionReversal',
  'CommissionLedgerV2',
  'CommissionReversalV2',
  'PaymentGateway',
  'Account',
  'expense_categories',
  'Expense',
];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;

const SCHEMA_SQL = `
CREATE TYPE "EmploymentType" AS ENUM ('full_time','part_time','contract','internship');
CREATE TYPE "EmployeeStatus" AS ENUM ('active','inactive','terminated','resigned','on_leave','suspended');
CREATE TYPE "EmployeeGender" AS ENUM ('MALE','FEMALE','OTHER');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP','MACHINE','NONE');
CREATE TYPE "PayslipStatus" AS ENUM ('draft','reviewed','approved','partially_paid','paid','cancelled');
CREATE TYPE "LedgerStatus" AS ENUM ('draft','approved','paid');
CREATE TYPE "EarningType" AS ENUM ('bonus','incentive','commission','other');
CREATE TYPE "DeductionType" AS ENUM ('fine','other');
CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "Employee" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "betterAuthUserId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL, "departmentId" TEXT, "designationId" TEXT,
  "accessPresetId" TEXT, "reportingToId" TEXT,
  "employmentType" "EmploymentType" NOT NULL DEFAULT 'full_time',
  "status" "EmployeeStatus" NOT NULL DEFAULT 'active',
  "joiningDate" TIMESTAMP(3) NOT NULL, "exitDate" TIMESTAMP(3),
  "salary" DECIMAL(10,2), "bankAccountNo" TEXT, "bankName" TEXT,
  "profilePictureUrl" TEXT, "notes" TEXT, "dateOfBirth" TIMESTAMP(3),
  "gender" "EmployeeGender", "nationality" TEXT, "nidNumber" TEXT,
  "presentAddress" TEXT, "permanentAddress" TEXT,
  "emergencyContactName" TEXT, "emergencyContactPhone" TEXT,
  "emergencyContactRelation" TEXT, "confirmationDate" TIMESTAMP(3),
  "exitReason" TEXT,
  "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP', ${STAMPS},
  CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "SalaryStructure" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "basicSalary" DECIMAL(10,2) NOT NULL,
  "houseAllowance" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "medicalAllowance" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "transportAllowance" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "otherAllowance" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "taxDeduction" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "insuranceDeduction" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "otherDeduction" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "totalEarnings" DECIMAL(10,2) NOT NULL,
  "totalDeductions" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "netSalary" DECIMAL(10,2) NOT NULL,
  "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "effectiveTo" TIMESTAMP(3), "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdById" TEXT, "updatedById" TEXT, ${STAMPS},
  CONSTRAINT "SalaryStructure_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SalaryStructure_employeeId_fkey" FOREIGN KEY ("employeeId")
    REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE TABLE "Payslip" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "periodStart" TIMESTAMP(3) NOT NULL, "periodEnd" TIMESTAMP(3) NOT NULL,
  "totalEarnings" DECIMAL(10,2) NOT NULL,
  "totalDeductions" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "netPay" DECIMAL(10,2) NOT NULL,
  "status" "PayslipStatus" NOT NULL DEFAULT 'draft',
  "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "paidAt" TIMESTAMP(3), "reviewedAt" TIMESTAMP(3),
  "approvedAt" TIMESTAMP(3), "reviewedById" TEXT, "approvedById" TEXT,
  "periodKey" TEXT, "notes" TEXT, ${STAMPS},
  CONSTRAINT "Payslip_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Payslip_employeeId_periodKey_key" UNIQUE ("employeeId", "periodKey"),
  CONSTRAINT "Payslip_employeeId_fkey" FOREIGN KEY ("employeeId")
    REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE TABLE "PayslipItem" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "payslipId" TEXT NOT NULL,
  "type" TEXT NOT NULL, "label" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  CONSTRAINT "PayslipItem_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PayslipItem_payslipId_fkey" FOREIGN KEY ("payslipId")
    REFERENCES "Payslip"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "Account" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "code" TEXT NOT NULL,
  "name" TEXT NOT NULL, "type" "AccountType" NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isGroup" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PaymentGateway" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "code" TEXT NOT NULL,
  "accountId" TEXT,
  CONSTRAINT "PaymentGateway_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PayrollPayment" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "payslipId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "paidAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "method" TEXT, "accountId" TEXT, "referenceNo" TEXT, "note" TEXT,
  "recordedById" TEXT, "voidedAt" TIMESTAMP(3), "voidedById" TEXT,
  "voidReason" TEXT, "journalEntryId" TEXT UNIQUE,
  "reversalJournalEntryId" TEXT UNIQUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PayrollPayment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PayrollPayment_payslipId_fkey" FOREIGN KEY ("payslipId")
    REFERENCES "Payslip"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "EmployeeEarning" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "type" "EarningType" NOT NULL, "amount" DECIMAL(10,2) NOT NULL,
  "reason" TEXT NOT NULL, "applicableFrom" TIMESTAMP(3),
  "applicableTo" TIMESTAMP(3),
  "status" "LedgerStatus" NOT NULL DEFAULT 'draft',
  "payslipId" TEXT, "createdById" TEXT, "approvedById" TEXT,
  "approvedAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "EmployeeEarning_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "EmployeeDeduction" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "type" "DeductionType" NOT NULL, "amount" DECIMAL(10,2) NOT NULL,
  "reason" TEXT NOT NULL, "applicableFrom" TIMESTAMP(3),
  "applicableTo" TIMESTAMP(3),
  "status" "LedgerStatus" NOT NULL DEFAULT 'draft',
  "payslipId" TEXT, "createdById" TEXT, "approvedById" TEXT,
  "approvedAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "EmployeeDeduction_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "CommissionEarning" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "status" "LedgerStatus" NOT NULL DEFAULT 'approved',
  "payslipId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CommissionEarning_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "CommissionReversal" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "commissionEarningId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  CONSTRAINT "CommissionReversal_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "CommissionLedgerV2" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "qualifiedAt" TIMESTAMP(3) NOT NULL,
  "status" "LedgerStatus" NOT NULL DEFAULT 'approved',
  "payslipId" TEXT,
  CONSTRAINT "CommissionLedgerV2_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "CommissionReversalV2" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "ledgerId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  CONSTRAINT "CommissionReversalV2_pkey" PRIMARY KEY ("id")
);
CREATE TABLE expense_categories (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "description" TEXT, "icon" TEXT, "color" TEXT,
  "expenseKind" TEXT NOT NULL DEFAULT 'unclassified',
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, "accountId" TEXT, ${STAMPS},
  CONSTRAINT "expense_categories_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expense_categories_tenant_slug_key" UNIQUE ("tenant_id", "slug")
);
CREATE TABLE "Expense" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "description" TEXT NOT NULL,
  "categoryId" TEXT NOT NULL, "amount" DECIMAL(10,2) NOT NULL,
  "taxAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "expenseDate" TIMESTAMP(3) NOT NULL, "paymentMethod" TEXT,
  "paymentAccountId" TEXT, "journalEntryId" TEXT UNIQUE,
  "referenceNo" TEXT, "notes" TEXT, "receiptUrl" TEXT,
  "sourceType" TEXT, "sourceId" TEXT,
  "createdBy" TEXT, "updatedBy" TEXT, ${STAMPS},
  CONSTRAINT "Expense_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Expense_tenant_source_key" UNIQUE ("tenant_id", "sourceType", "sourceId"),
  CONSTRAINT "Expense_categoryId_fkey" FOREIGN KEY ("categoryId")
    REFERENCES expense_categories("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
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
let repo: PayrollDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const VOLATILE = new Set([
  'tenantId',
  'id',
  'createdAt',
  'updatedAt',
  'generatedAt',
  'paidAt',
  'approvedAt',
  'expenseDate',
  'voidedAt',
  'payslipId',
  'categoryId',
  'employeeId',
  'sourceId',
]);
function normalized(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalized);
  if (value !== null && typeof value === 'object') {
    if ((value as object).constructor?.name === 'Decimal') {
      return `dec:${(value as { toString(): string }).toString()}`;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (VOLATILE.has(k)) continue;
      out[k] = normalized(v);
    }
    return out;
  }
  if (typeof value === 'string') return value.replace(/-[ab]\b/g, '-X');
  return value;
}
async function seed(
  tenantId: string,
  table: string,
  rows: Record<string, unknown>[],
): Promise<void> {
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
async function queryB(sql: string, params: unknown[] = []) {
  return db.withTenant(TENANT_B, (tx) => tx.query(sql, [TENANT_B, ...params]));
}
const W = '2026-11-30 10:00:00';
const PERIOD_START = new Date('2026-12-01T00:00:00.000Z');
const PERIOD_END = new Date('2026-12-31T00:00:00.000Z');

const describeGolden =
  process.env.PACKET22C_GOLDEN === '1' ? describe : describe.skip;

describeGolden('packet22c payroll money golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet22c] mode=${golden.mode} server=${golden.serverVersion}`,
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
      poolMax: 6,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet22c',
    };
    db = new DatabaseService({ config });
    repo = new PayrollDrizzleRepository(db);

    for (const [tenant, s] of [
      [TENANT_A, 'a'],
      [TENANT_B, 'b'],
    ] as const) {
      await seed(tenant, 'Employee', [
        {
          id: `emp-${s}`,
          betterAuthUserId: `ba-${s}`,
          employeeId: 'E-001',
          joiningDate: '2026-01-01 00:00:00',
          createdAt: W,
          updatedAt: W,
        },
        {
          id: `emp2-${s}`,
          betterAuthUserId: `ba2-${s}`,
          employeeId: 'E-002',
          joiningDate: '2026-12-16 00:00:00',
          createdAt: W,
          updatedAt: W,
        },
        {
          id: `emp3-${s}`,
          betterAuthUserId: `ba3-${s}`,
          employeeId: 'E-003',
          joiningDate: '2026-01-01 00:00:00',
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'SalaryStructure', [
        {
          id: `ss-${s}`,
          employeeId: `emp-${s}`,
          basicSalary: '50000.00',
          houseAllowance: '10000.00',
          taxDeduction: '2000.00',
          totalEarnings: '60000.00',
          totalDeductions: '2000.00',
          netSalary: '58000.00',
          effectiveFrom: '2026-01-01 00:00:00',
          isActive: true,
          createdAt: W,
          updatedAt: W,
        },
        {
          id: `ss2-${s}`,
          employeeId: `emp2-${s}`,
          basicSalary: '1.15',
          totalEarnings: '1.15',
          totalDeductions: '0.00',
          netSalary: '1.15',
          effectiveFrom: '2026-12-16 00:00:00',
          isActive: true,
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'EmployeeEarning', [
        {
          id: `earn-${s}`,
          employeeId: `emp-${s}`,
          type: 'bonus',
          amount: '5000.00',
          reason: 'Festival bonus',
          status: 'approved',
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'EmployeeDeduction', [
        {
          id: `ded-${s}`,
          employeeId: `emp-${s}`,
          type: 'fine',
          amount: '300.00',
          reason: 'Late',
          status: 'approved',
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'CommissionEarning', [
        {
          id: `ce-${s}`,
          employeeId: `emp-${s}`,
          amount: '1200.00',
          status: 'approved',
          createdAt: '2026-12-10 00:00:00',
        },
        {
          id: `ce-rev-${s}`,
          employeeId: `emp-${s}`,
          amount: '999.00',
          status: 'approved',
          createdAt: '2026-12-10 00:00:00',
        },
      ]);
      await seed(tenant, 'CommissionReversal', [
        { id: `cr-${s}`, commissionEarningId: `ce-rev-${s}`, amount: '999.00' },
      ]);
      await seed(tenant, 'CommissionLedgerV2', [
        {
          id: `cv2-${s}`,
          employeeId: `emp-${s}`,
          amount: '2000.00',
          qualifiedAt: '2026-12-10 00:00:00',
          status: 'approved',
        },
      ]);
      await seed(tenant, 'CommissionReversalV2', [
        { id: `crv2-${s}`, ledgerId: `cv2-${s}`, amount: '500.00' },
      ]);
      await seed(tenant, 'Account', [
        {
          id: `acct-${s}`,
          code: '1001',
          name: 'Cash',
          type: 'asset',
          isActive: true,
          isGroup: false,
        },
      ]);
      await seed(tenant, 'PaymentGateway', [
        { id: `gw-${s}`, code: 'cash', accountId: `acct-${s}` },
      ]);
    }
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

  it('RLS forced; no-GUC sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const forced = await client.query(
        `SELECT relname FROM pg_class WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
        [TABLES],
      );
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "Payslip"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('salary-structure zero-diff + mirror; D1 pinned divergence', async () => {
    const dto = {
      employeeId: 'emp3-a',
      effectiveFrom: '2026-12-01',
      basicSalary: 40000,
      houseAllowance: 8000,
      taxDeduction: 1500,
    };
    // Legacy float replicate (service statements).
    const totalEarnings = dto.basicSalary + dto.houseAllowance;
    const totalDeductions = dto.taxDeduction;
    const netSalary = totalEarnings - totalDeductions;
    const old = await prismaA.$transaction(async (tx: any) => {
      await tx.salaryStructure.updateMany({
        where: { employeeId: dto.employeeId, isActive: true },
        data: {
          isActive: false,
          effectiveTo: new Date('2026-11-30T00:00:00Z'),
        },
      });
      const structure = await tx.salaryStructure.create({
        data: {
          employeeId: dto.employeeId,
          basicSalary: dto.basicSalary,
          houseAllowance: dto.houseAllowance,
          medicalAllowance: 0,
          transportAllowance: 0,
          otherAllowance: 0,
          taxDeduction: dto.taxDeduction,
          insuranceDeduction: 0,
          otherDeduction: 0,
          totalEarnings,
          totalDeductions,
          netSalary,
          effectiveFrom: new Date('2026-12-01T00:00:00Z'),
          effectiveTo: null,
          isActive: true,
          createdById: 'u1',
        },
      });
      await tx.employee.update({
        where: { id: dto.employeeId },
        data: { salary: netSalary },
      });
      return structure;
    });
    const fresh: any = await repo.setSalaryStructureMoney(
      TENANT_B,
      { ...dto, employeeId: 'emp3-b' },
      'u1',
    );
    assertZeroDiff('salary-structure', normalized(old), normalized(fresh));
    const mirror = await queryB(
      `SELECT salary::text AS salary FROM "Employee" WHERE tenant_id=$1 AND id='emp3-b'`,
    );
    expect(mirror[0].salary).toBe('46500.00');

    // D1: 0.005 + 0.005 components.
    const oldD1 = await prismaA.salaryStructure.create({
      data: {
        employeeId: 'emp3-a',
        basicSalary: 0.005,
        houseAllowance: 0.005,
        totalEarnings: 0.005 + 0.005,
        totalDeductions: 0,
        netSalary: 0.005 + 0.005,
        effectiveFrom: PERIOD_START,
        isActive: false,
      },
    });
    const freshD1: any = await repo.setSalaryStructureMoney(TENANT_B, {
      employeeId: 'emp3-b',
      effectiveFrom: '2027-01-01',
      basicSalary: 0.005,
      houseAllowance: 0.005,
    });
    // eslint-disable-next-line no-console
    console.log(
      `[D1] legacy total=${oldD1.totalEarnings} exact total=${freshD1.totalEarnings}`,
    );
    expect(freshD1.totalEarnings.toString()).toBe('0.02');
    expect(oldD1.totalEarnings.toString()).not.toBe('0.02');
  });

  it('generate-pay zero-diff incl commission claim; duplicate refused', async () => {
    // Legacy float replicate for emp-a (ratio 1, joining before period).
    const prorated = [
      {
        type: 'earnings',
        label: 'Basic Salary',
        amount: Math.round(50000 * 1 * 100) / 100,
      },
      { type: 'earnings', label: 'House Allowance', amount: 10000 },
      { type: 'earnings', label: 'Medical Allowance', amount: 0 },
      { type: 'earnings', label: 'Transport Allowance', amount: 0 },
      { type: 'earnings', label: 'Other Allowance', amount: 0 },
    ];
    const items = [
      ...prorated,
      { type: 'deductions', label: 'Tax', amount: 2000 },
      { type: 'deductions', label: 'Insurance', amount: 0 },
      { type: 'deductions', label: 'Other Deduction', amount: 0 },
      { type: 'earnings', label: 'Festival bonus', amount: 5000 },
      { type: 'deductions', label: 'Late', amount: 300 },
      { type: 'earnings', label: 'Commission', amount: 1200 },
      {
        type: 'earnings',
        label: 'Commission',
        amount: Math.round((2000 - 500) * 100) / 100,
      },
    ];
    const gross = 60000 + 5000 + 1200 + 1500;
    const deduct = 2000 + 300;
    const old = await prismaA.$transaction(async (tx: any) => {
      const payslip = await tx.payslip.create({
        data: {
          employeeId: 'emp-a',
          periodStart: PERIOD_START,
          periodEnd: PERIOD_END,
          periodKey: '2026-12',
          totalEarnings: gross,
          totalDeductions: deduct,
          netPay: Math.round((gross - deduct) * 100) / 100,
          status: 'draft',
        },
      });
      await tx.payslipItem.createMany({
        data: items.map((i) => ({ ...i, payslipId: payslip.id })),
      });
      await tx.$executeRawUnsafe(
        `UPDATE "CommissionLedgerV2" SET "payslipId"=$1 WHERE id='cv2-a' AND "payslipId" IS NULL`,
        payslip.id,
      );
      await tx.$executeRawUnsafe(
        `UPDATE "CommissionEarning" SET "payslipId"=$1 WHERE id='ce-a' AND "payslipId" IS NULL`,
        payslip.id,
      );
      return tx.payslip.findFirst({
        where: { id: payslip.id },
        include: { items: true, employee: true },
      });
    });
    const fresh: any = await repo.generatePayslipMoney(
      TENANT_B,
      'emp-b',
      PERIOD_START,
      PERIOD_END,
      '2026-12',
    );
    const sortItems = (p: any) => ({
      ...p,
      items: [...p.items].sort((x: any, y: any) =>
        `${x.type}|${x.label}|${x.amount}`.localeCompare(
          `${y.type}|${y.label}|${y.amount}`,
        ),
      ),
    });
    assertZeroDiff(
      'generate-pay',
      normalized(sortItems(old)),
      normalized(sortItems(fresh)),
    );
    // Claims landed both sides; reversed v1 earning never claimed.
    const claims = await queryB(
      `SELECT (SELECT "payslipId" IS NOT NULL FROM "CommissionEarning" WHERE tenant_id=$1 AND id='ce-b') AS v1,
              (SELECT "payslipId" IS NOT NULL FROM "CommissionLedgerV2" WHERE tenant_id=$1 AND id='cv2-b') AS v2,
              (SELECT "payslipId" IS NULL FROM "CommissionEarning" WHERE tenant_id=$1 AND id='ce-rev-b') AS rev_unclaimed`,
    );
    expect(claims[0]).toEqual({ v1: true, v2: true, rev_unclaimed: true });

    await expect(
      repo.generatePayslipMoney(
        TENANT_B,
        'emp-b',
        PERIOD_START,
        PERIOD_END,
        '2026-12',
      ),
    ).rejects.toThrow('Payslip already exists for this period');
    // Cross-tenant employee id refused.
    await expect(
      repo.generatePayslipMoney(
        TENANT_B,
        'emp-a',
        PERIOD_START,
        PERIOD_END,
        '2027-01',
      ),
    ).rejects.toThrow('Employee with ID emp-a not found');
  });

  it('D2 pro-rata divergence + D4 concurrent generate exactly-once', async () => {
    const fresh: any = await repo.generatePayslipMoney(
      TENANT_B,
      'emp2-b',
      PERIOD_START,
      PERIOD_END,
      '2026-12',
    );
    expect(fresh.items[0].amount.toString()).toBe('0.58');
    expect(Math.round(1.15 * 0.5 * 100) / 100).toBe(0.57);

    const results = await Promise.allSettled([
      repo.generatePayslipMoney(
        TENANT_B,
        'emp2-b',
        new Date('2027-01-01T00:00:00Z'),
        new Date('2027-01-31T00:00:00Z'),
        '2027-01',
      ),
      repo.generatePayslipMoney(
        TENANT_B,
        'emp2-b',
        new Date('2027-01-01T00:00:00Z'),
        new Date('2027-01-31T00:00:00Z'),
        '2027-01',
      ),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const count = await queryB(
      `SELECT count(*)::text AS n FROM "Payslip" WHERE tenant_id=$1 AND "employeeId"='emp2-b' AND "periodKey"='2027-01'`,
    );
    expect(count[0].n).toBe('1');
  });

  it('rollback: overflow generate leaves no payslip/items, commission unclaimed', async () => {
    await seed(TENANT_B, 'Employee', [
      {
        id: 'emp-big-b',
        betterAuthUserId: 'ba-big-b',
        employeeId: 'E-BIG',
        joiningDate: '2026-01-01 00:00:00',
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await seed(TENANT_B, 'SalaryStructure', [
      {
        id: 'ss-big-b',
        employeeId: 'emp-big-b',
        basicSalary: '99999999.99',
        totalEarnings: '99999999.99',
        totalDeductions: '0.00',
        netSalary: '99999999.99',
        effectiveFrom: '2026-01-01 00:00:00',
        isActive: true,
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await seed(TENANT_B, 'CommissionEarning', [
      {
        id: 'ce-big-b',
        employeeId: 'emp-big-b',
        amount: '99999999.99',
        status: 'approved',
        createdAt: '2026-12-10 00:00:00',
      },
    ]);
    await expect(
      repo.generatePayslipMoney(
        TENANT_B,
        'emp-big-b',
        PERIOD_START,
        PERIOD_END,
        '2026-12',
      ),
    ).rejects.toThrow();
    const state = await queryB(
      `SELECT (SELECT count(*)::text FROM "Payslip" WHERE tenant_id=$1 AND "employeeId"='emp-big-b') AS slips,
              (SELECT "payslipId" IS NULL FROM "CommissionEarning" WHERE tenant_id=$1 AND id='ce-big-b') AS unclaimed`,
    );
    expect(state[0]).toEqual({ slips: '0', unclaimed: true });
  });

  it('payment zero-diff partial/full/void; D3 + D4 pinned', async () => {
    // Approve both payslips directly (finalize covered separately).
    await prismaA.payslip.updateMany({
      where: { employeeId: 'emp-a' },
      data: { status: 'approved' },
    });
    await queryB(
      `UPDATE "Payslip" SET status='approved' WHERE tenant_id=$1 AND "employeeId"='emp-b'`,
    );
    const slipA = await prismaA.payslip.findFirst({
      where: { employeeId: 'emp-a' },
    });
    const slipB = await queryB(
      `SELECT id FROM "Payslip" WHERE tenant_id=$1 AND "employeeId"='emp-b'`,
    );
    const net = Number(slipA.netPay);
    // Legacy partial payment replicate.
    const oldPartial = await prismaA.$transaction(async (tx: any) => {
      const payment = await tx.payrollPayment.create({
        data: {
          payslipId: slipA.id,
          amount: 10000,
          method: null,
          accountId: null,
        },
      });
      const payslip = await tx.payslip.update({
        where: { id: slipA.id },
        data: { status: 'partially_paid' },
      });
      return { payment, payslip };
    });
    const freshPartial: any = await repo.createPaymentMoney(TENANT_B, {
      payslipId: slipB[0].id as string,
      amount: 10000,
    });
    assertZeroDiff(
      'payment-partial',
      normalized(oldPartial),
      normalized(freshPartial),
    );

    // Void both -> approved at zero.
    const oldVoid = await prismaA.$transaction(async (tx: any) => {
      const payment = await tx.payrollPayment.update({
        where: { id: oldPartial.payment.id },
        data: { voidedAt: new Date(), voidedById: 'u1', voidReason: 'oops' },
      });
      const payslip = await tx.payslip.update({
        where: { id: slipA.id },
        data: { status: 'approved', paidAt: null },
      });
      return { payment, payslip };
    });
    const freshVoid: any = await repo.voidPaymentMoney(
      TENANT_B,
      slipB[0].id as string,
      freshPartial.payment.id,
      'oops',
      'u1',
    );
    assertZeroDiff('payment-void', normalized(oldVoid), normalized(freshVoid));
    await expect(
      repo.voidPaymentMoney(
        TENANT_B,
        slipB[0].id as string,
        freshPartial.payment.id,
        'again',
      ),
    ).rejects.toThrow('Payment is already voided');

    // D4: concurrent payments cannot overpay (net = 65400).
    expect(net).toBe(65400);
    const race = await Promise.allSettled([
      repo.createPaymentMoney(TENANT_B, {
        payslipId: slipB[0].id as string,
        amount: 40000,
      }),
      repo.createPaymentMoney(TENANT_B, {
        payslipId: slipB[0].id as string,
        amount: 40000,
      }),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = race.find(
      (r) => r.status === 'rejected',
    ) as PromiseRejectedResult;
    expect(String(rejected.reason)).toContain('Payment exceeds net pay');

    // Gateway resolution stamps the mapped account.
    const gwPay: any = await repo.createPaymentMoney(TENANT_B, {
      payslipId: slipB[0].id as string,
      amount: 100,
      method: 'cash',
    });
    expect(gwPay.payment.accountId).toBe('acct-b');
    await expect(
      repo.createPaymentMoney(TENANT_B, {
        payslipId: slipB[0].id as string,
        amount: 100,
        method: 'nope',
      }),
    ).rejects.toThrow('Unknown payment gateway "nope"');
    // Cross-tenant payslip refused.
    await expect(
      repo.createPaymentMoney(TENANT_B, { payslipId: slipA.id, amount: 1 }),
    ).rejects.toThrow(`Payslip with ID ${slipA.id} not found`);

    // D3: exact full payment on a 0.30 payslip.
    await seed(TENANT_B, 'Payslip', [
      {
        id: 'ps-small-b',
        employeeId: 'emp3-b',
        periodStart: W,
        periodEnd: W,
        totalEarnings: '0.30',
        totalDeductions: '0.00',
        netPay: '0.30',
        status: 'approved',
        periodKey: '2026-11',
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await repo.createPaymentMoney(TENANT_B, {
      payslipId: 'ps-small-b',
      amount: 0.1,
    });
    expect(0.1 + 0.2 > 0.3).toBe(true); // legacy guard would refuse
    const full: any = await repo.createPaymentMoney(TENANT_B, {
      payslipId: 'ps-small-b',
      amount: 0.2,
    });
    expect(full.payslip.status).toBe('paid');
  });

  it('ledger create/approve zero-diff; double-approve refused', async () => {
    const old = await prismaA.employeeEarning.create({
      data: {
        employeeId: 'emp-a',
        type: 'bonus',
        amount: 750.25,
        reason: 'Bonus',
        status: 'draft',
        createdById: 'u1',
      },
    });
    const fresh: any = await repo.createLedgerMoney(
      TENANT_B,
      'earning',
      {
        employeeId: 'emp-b',
        type: 'bonus',
        amount: 750.25,
        reason: 'Bonus',
      },
      'u1',
    );
    assertZeroDiff('ledger-create', normalized(old), normalized(fresh));
    const oldApproved = await prismaA.employeeEarning.update({
      where: { id: old.id },
      data: { status: 'approved', approvedById: 'u2', approvedAt: new Date() },
    });
    const freshApproved: any = await repo.approveLedgerMoney(
      TENANT_B,
      'earning',
      fresh.id,
      'u2',
    );
    assertZeroDiff(
      'ledger-approve',
      normalized(oldApproved),
      normalized(freshApproved),
    );
    await expect(
      repo.approveLedgerMoney(TENANT_B, 'earning', fresh.id),
    ).rejects.toThrow('Cannot approve earning with status "approved"');
    await expect(
      repo.approveLedgerMoney(TENANT_B, 'earning', old.id),
    ).rejects.toThrow('Earning not found');
  });

  it('finalize zero-diff expense; exactly-once; cancel reversal', async () => {
    // Fresh reviewed payslips with a Commission item on both sides.
    for (const [tenant, s] of [
      [TENANT_A, 'a'],
      [TENANT_B, 'b'],
    ] as const) {
      await seed(tenant, 'Payslip', [
        {
          id: `ps-fin-${s}`,
          employeeId: `emp3-${s}`,
          periodStart: W,
          periodEnd: W,
          totalEarnings: '1000.00',
          totalDeductions: '0.00',
          netPay: '1000.00',
          status: 'reviewed',
          periodKey: '2026-10',
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'PayslipItem', [
        {
          id: `psi-fin1-${s}`,
          payslipId: `ps-fin-${s}`,
          type: 'earnings',
          label: 'Basic Salary',
          amount: '800.00',
        },
        {
          id: `psi-fin2-${s}`,
          payslipId: `ps-fin-${s}`,
          type: 'earnings',
          label: 'Commission',
          amount: '200.00',
        },
      ]);
    }
    // Legacy replicate: status update + compensation expense (800).
    const old = await prismaA.$transaction(async (tx: any) => {
      const payslip = await tx.payslip.update({
        where: { id: 'ps-fin-a' },
        data: {
          status: 'approved',
          approvedAt: new Date(),
          approvedById: 'u1',
        },
        include: { items: true, employee: true },
      });
      const category = await tx.expenseCategory.create({
        data: {
          name: 'Salaries',
          slug: 'salaries',
          description: 'Salaries and payroll compensation',
          color: '#3B82F6',
          expenseKind: 'fixed',
          isActive: true,
          sortOrder: 3,
        },
      });
      await tx.expense.create({
        data: {
          description: 'Salary — 2026-10',
          categoryId: category.id,
          amount: 800,
          expenseDate: new Date(),
          sourceType: 'payroll',
          sourceId: 'ps-fin-a',
          createdBy: 'system',
        },
      });
      return payslip;
    });
    const fresh: any = await repo.setStatusMoney(
      TENANT_B,
      'ps-fin-b',
      'approved',
      'u1',
    );
    // Employee mirror salary legitimately differs (D1 ran on B);
    // employee shape itself is zero-diff-proven in generate-pay.
    const sortItems = (p: any) => {
      const { employee: _employee, ...rest } = p;
      return {
        ...rest,
        items: [...p.items].sort((x: any, y: any) =>
          x.label.localeCompare(y.label),
        ),
      };
    };
    assertZeroDiff(
      'finalize',
      normalized(sortItems(old)),
      normalized(sortItems(fresh)),
    );
    const expenses = await queryB(
      `SELECT description, amount::text AS amount, "sourceType", "createdBy"
       FROM "Expense" WHERE tenant_id=$1 AND "sourceId"='ps-fin-b'`,
    );
    expect(expenses).toEqual([
      {
        description: 'Salary — 2026-10',
        amount: '800.00',
        sourceType: 'payroll',
        createdBy: 'system',
      },
    ]);
    // Re-approve refused by guard; expense stays exactly one.
    await expect(
      repo.setStatusMoney(TENANT_B, 'ps-fin-b', 'approved'),
    ).rejects.toThrow('Invalid transition from "approved" to "approved"');
    const count = await queryB(
      `SELECT count(*)::text AS n FROM "Expense" WHERE tenant_id=$1 AND "sourceId"='ps-fin-b'`,
    );
    expect(count[0].n).toBe('1');

    // Cancel with a pre-posted expense -> reversal row; without -> none.
    await seed(TENANT_B, 'Payslip', [
      {
        id: 'ps-cancel-b',
        employeeId: 'emp3-b',
        periodStart: W,
        periodEnd: W,
        totalEarnings: '500.00',
        totalDeductions: '0.00',
        netPay: '500.00',
        status: 'draft',
        periodKey: '2026-09',
        createdAt: W,
        updatedAt: W,
      },
    ]);
    const cat = await queryB(
      `SELECT id FROM expense_categories WHERE tenant_id=$1 AND slug='salaries'`,
    );
    await seed(TENANT_B, 'Expense', [
      {
        id: 'exp-cancel-b',
        description: 'Salary — 2026-09',
        categoryId: cat[0].id as string,
        amount: '500.00',
        expenseDate: W,
        sourceType: 'payroll',
        sourceId: 'ps-cancel-b',
        createdBy: 'system',
        createdAt: W,
        updatedAt: W,
      },
    ]);
    const cancelled: any = await repo.setStatusMoney(
      TENANT_B,
      'ps-cancel-b',
      'cancelled',
    );
    expect(cancelled.status).toBe('cancelled');
    const reversal = await queryB(
      `SELECT amount::text AS amount, description FROM "Expense"
       WHERE tenant_id=$1 AND "sourceType"='payroll_reversal' AND "sourceId"='ps-cancel-b'`,
    );
    expect(reversal).toEqual([
      { amount: '-500.00', description: 'Salary reversal — 2026-09' },
    ]);
  });
});
