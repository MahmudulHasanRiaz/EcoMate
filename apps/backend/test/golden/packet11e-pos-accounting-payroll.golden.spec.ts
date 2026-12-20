import { Client, Pool } from 'pg';
import { Decimal } from '../../src/database/shared-types';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { PosDrizzleRepository } from '../../src/pos/pos-drizzle.repository';
import { AccountingDrizzleRepository } from '../../src/accounting/accounting-drizzle.repository';
import { PayrollDrizzleRepository } from '../../src/payroll/payroll-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet11-E (DEC-22):
 * pos.reads + accounting.reads + payroll.reads (incl. HR
 * ledgers/payments list reads). New path = the three
 * repositories on DatabaseService.withTenant (explicit
 * tenant_id = $1 + RLS). Old-shape = parameterized SQL with the
 * tenant GUC set tx-locally and NO explicit tenant predicate —
 * what Prisma executes under RLS alone — Prisma model order,
 * Decimal ::text wrapped in Prisma.Decimal, TIMESTAMP(3)
 * AT TIME ZONE 'UTC'. Canonical-JSON zero-diff required.
 * FKs omitted (precedent) so cross-tenant FK traps can exist;
 * enum columns are TEXT here (repo casts ::text either way);
 * money columns keep production DECIMAL precision. Id
 * tiebreakers applied on both sides inside previously
 * unspecified Prisma order; descendant ids compared as sets
 * (level order vs Prisma DFS pre-order — IN-list consumer).
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = (d: string) => `${d} 10:00:00`;

type F = [name: string, kind?: 'date' | 'dec'];
const T = 'TEXT';
const TS = 'TIMESTAMP(3)';
const D10 = 'DECIMAL(10,2)';
const D14 = 'DECIMAL(14,2)';
const B = 'BOOLEAN';
const I = 'INTEGER';

/** table -> [column, pgType, kind?] in Prisma model order (excl tenant_id/id). */
const TABLES: Record<string, [string, string, ('date' | 'dec')?][]> = {
  Warehouse: [
    ['name', T],
    ['slug', T],
    ['type', T],
    ['address', T],
    ['city', T],
    ['country', T],
    ['phone', T],
    ['email', T],
    ['logoUrl', T],
    ['hours', T],
    ['isActive', B],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  PosSession: [
    ['showroomId', T],
    ['cashierId', T],
    ['openingBalance', D10, 'dec'],
    ['closingBalance', D10, 'dec'],
    ['expectedBalance', D10, 'dec'],
    ['status', T],
    ['terminalId', T],
    ['openedAt', TS, 'date'],
    ['closedAt', TS, 'date'],
    ['notes', T],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  Category: [
    ['name', T],
    ['slug', T],
    ['parentId', T],
    ['isActive', B],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  Product: [
    ['name', T],
    ['availabilityMode', T],
  ],
  ProductVariant: [
    ['productId', T],
    ['sku', T],
  ],
  PhysicalInventory: [
    ['productId', T],
    ['variantId', T],
    ['warehouseId', T],
    ['binLocationId', T],
    ['quantity', I],
    ['reservedQuantity', I],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  Account: [
    ['code', T],
    ['name', T],
    ['type', T],
    ['parentId', T],
    ['description', T],
    ['isActive', B],
    ['isGroup', B],
    ['isSystem', B],
    ['createdBy', T],
    ['updatedBy', T],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  FinancialPeriod: [
    ['name', T],
    ['startDate', TS, 'date'],
    ['endDate', TS, 'date'],
    ['isClosed', B],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  JournalEntry: [
    ['entryNo', T],
    ['periodId', T],
    ['entryDate', TS, 'date'],
    ['description', T],
    ['totalDebit', D14, 'dec'],
    ['totalCredit', D14, 'dec'],
    ['isOpening', B],
    ['referenceNo', T],
    ['createdBy', T],
    ['updatedBy', T],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  JournalEntryLine: [
    ['entryId', T],
    ['accountId', T],
    ['debit', D14, 'dec'],
    ['credit', D14, 'dec'],
    ['description', T],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  Employee: [
    ['betterAuthUserId', T],
    ['employeeId', T],
    ['departmentId', T],
    ['designationId', T],
    ['accessPresetId', T],
    ['reportingToId', T],
    ['employmentType', T],
    ['status', T],
    ['joiningDate', TS, 'date'],
    ['exitDate', TS, 'date'],
    ['salary', D10, 'dec'],
    ['bankAccountNo', T],
    ['bankName', T],
    ['profilePictureUrl', T],
    ['notes', T],
    ['dateOfBirth', TS, 'date'],
    ['gender', T],
    ['nationality', T],
    ['nidNumber', T],
    ['presentAddress', T],
    ['permanentAddress', T],
    ['emergencyContactName', T],
    ['emergencyContactPhone', T],
    ['emergencyContactRelation', T],
    ['confirmationDate', TS, 'date'],
    ['exitReason', T],
    ['attendanceMethod', T],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  SalaryStructure: [
    ['employeeId', T],
    ['basicSalary', D10, 'dec'],
    ['houseAllowance', D10, 'dec'],
    ['medicalAllowance', D10, 'dec'],
    ['transportAllowance', D10, 'dec'],
    ['otherAllowance', D10, 'dec'],
    ['taxDeduction', D10, 'dec'],
    ['insuranceDeduction', D10, 'dec'],
    ['otherDeduction', D10, 'dec'],
    ['totalEarnings', D10, 'dec'],
    ['totalDeductions', D10, 'dec'],
    ['netSalary', D10, 'dec'],
    ['effectiveFrom', TS, 'date'],
    ['effectiveTo', TS, 'date'],
    ['isActive', B],
    ['createdById', T],
    ['updatedById', T],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  Payslip: [
    ['employeeId', T],
    ['periodStart', TS, 'date'],
    ['periodEnd', TS, 'date'],
    ['totalEarnings', D10, 'dec'],
    ['totalDeductions', D10, 'dec'],
    ['netPay', D10, 'dec'],
    ['status', T],
    ['generatedAt', TS, 'date'],
    ['paidAt', TS, 'date'],
    ['reviewedAt', TS, 'date'],
    ['approvedAt', TS, 'date'],
    ['reviewedById', T],
    ['approvedById', T],
    ['periodKey', T],
    ['notes', T],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  PayslipItem: [
    ['payslipId', T],
    ['type', T],
    ['label', T],
    ['amount', D10, 'dec'],
  ],
  PayrollPayment: [
    ['payslipId', T],
    ['amount', D10, 'dec'],
    ['paidAt', TS, 'date'],
    ['method', T],
    ['accountId', T],
    ['referenceNo', T],
    ['note', T],
    ['recordedById', T],
    ['voidedAt', TS, 'date'],
    ['voidedById', T],
    ['voidReason', T],
    ['journalEntryId', T],
    ['reversalJournalEntryId', T],
    ['createdAt', TS, 'date'],
  ],
  EmployeeEarning: [
    ['employeeId', T],
    ['type', T],
    ['amount', D10, 'dec'],
    ['reason', T],
    ['applicableFrom', TS, 'date'],
    ['applicableTo', TS, 'date'],
    ['status', T],
    ['payslipId', T],
    ['createdById', T],
    ['approvedById', T],
    ['approvedAt', TS, 'date'],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
  EmployeeDeduction: [
    ['employeeId', T],
    ['type', T],
    ['amount', D10, 'dec'],
    ['reason', T],
    ['applicableFrom', TS, 'date'],
    ['applicableTo', TS, 'date'],
    ['status', T],
    ['payslipId', T],
    ['createdById', T],
    ['approvedById', T],
    ['approvedAt', TS, 'date'],
    ['createdAt', TS, 'date'],
    ['updatedAt', TS, 'date'],
  ],
};

function schemaSql(): string {
  const tables = Object.entries(TABLES)
    .map(([name, cols]) => {
      const defs = cols.map(([c, ty]) => `"${c}" ${ty}`).join(', ');
      return (
        `CREATE TABLE "${name}" ("tenant_id" UUID NOT NULL DEFAULT ` +
        `(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, ` +
        `"id" TEXT NOT NULL, ${defs}, CONSTRAINT "${name}_pkey" PRIMARY KEY ("id"));`
      );
    })
    .join('\n');
  const names = Object.keys(TABLES)
    .map((n) => `'${n}'`)
    .join(',');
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
let pos: PosDrizzleRepository;
let acc: AccountingDrizzleRepository;
let pay: PayrollDrizzleRepository;

function serviceConfig(connectionString: string): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet11e',
  };
}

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
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

async function oldQuery(
  tenantId: string,
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      tenantId,
    ]);
    const res = await client.query(sql, params as never[]);
    await client.query('COMMIT');
    return res.rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Old-shape full-row select (Prisma model order, no tenant predicate). */
async function oldRows(
  tenantId: string,
  table: string,
  where = '',
  params: unknown[] = [],
  order = 'id ASC',
): Promise<any[]> {
  const cols = TABLES[table];
  const select = [
    'tenant_id AS "tenantId"',
    'id',
    ...cols.map(([c, , kind]) =>
      kind === 'date'
        ? `("${c}" AT TIME ZONE 'UTC') AS "${c}"`
        : kind === 'dec'
          ? `"${c}"::text AS "${c}"`
          : `"${c}"`,
    ),
  ].join(', ');
  const rows = await oldQuery(
    tenantId,
    `SELECT ${select} FROM "${table}" ${where} ORDER BY ${order}`,
    params,
  );
  const decFields = cols.filter(([, , k]) => k === 'dec').map(([c]) => c);
  return rows.map((r) => {
    const out: Record<string, unknown> = { ...r };
    for (const f of decFields) {
      out[f] = r[f] == null ? null : new Decimal(r[f] as string);
    }
    return out;
  });
}

const emp = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  betterAuthUserId: `ba-${id}`,
  employeeId: `E-${id}`,
  departmentId: null,
  designationId: null,
  accessPresetId: null,
  reportingToId: null,
  employmentType: 'full_time',
  status: 'active',
  joiningDate: W('2025-01-01'),
  exitDate: null,
  salary: '49999.90',
  bankAccountNo: null,
  bankName: null,
  profilePictureUrl: null,
  notes: null,
  dateOfBirth: null,
  gender: null,
  nationality: 'Bangladeshi',
  nidNumber: null,
  presentAddress: null,
  permanentAddress: null,
  emergencyContactName: null,
  emergencyContactPhone: null,
  emergencyContactRelation: null,
  confirmationDate: null,
  exitReason: null,
  attendanceMethod: 'APP',
  createdAt: W('2025-01-01'),
  updatedAt: W('2025-01-01'),
  ...over,
});
const structure = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  employeeId: 'emp-a1',
  basicSalary: '40000.00',
  houseAllowance: '8000.00',
  medicalAllowance: '2000.00',
  transportAllowance: '0.10',
  otherAllowance: '0.00',
  taxDeduction: '0.20',
  insuranceDeduction: '0.00',
  otherDeduction: '0.00',
  totalEarnings: '50000.10',
  totalDeductions: '0.20',
  netSalary: '49999.90',
  effectiveFrom: W('2026-01-01'),
  effectiveTo: null,
  isActive: true,
  createdById: null,
  updatedById: null,
  createdAt: W('2026-01-01'),
  updatedAt: W('2026-01-01'),
  ...over,
});
const payslip = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  employeeId: 'emp-a1',
  periodStart: W('2026-12-01'),
  periodEnd: W('2026-12-31'),
  totalEarnings: '50000.10',
  totalDeductions: '0.20',
  netPay: '49999.90',
  status: 'approved',
  generatedAt: W('2026-12-28'),
  paidAt: null,
  reviewedAt: null,
  approvedAt: W('2026-12-29'),
  reviewedById: null,
  approvedById: 'u1',
  periodKey: '2026-12',
  notes: null,
  createdAt: W('2026-12-28'),
  updatedAt: W('2026-12-28'),
  ...over,
});
const payment = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  payslipId: 'ps-a1',
  amount: '20000.00',
  paidAt: W('2026-12-30'),
  method: 'bank',
  accountId: null,
  referenceNo: null,
  note: null,
  recordedById: 'u1',
  voidedAt: null,
  voidedById: null,
  voidReason: null,
  journalEntryId: null,
  reversalJournalEntryId: null,
  createdAt: W('2026-12-30'),
  ...over,
});

async function seedAll(): Promise<void> {
  await seed(TENANT_A, 'Warehouse', [
    {
      id: 'wh-a1',
      name: 'শোরুম',
      slug: 'showroom',
      type: 'showroom',
      address: null,
      city: 'Dhaka',
      country: 'Bangladesh',
      phone: null,
      email: null,
      logoUrl: null,
      hours: null,
      isActive: true,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
    {
      id: 'wh-a2',
      name: 'Godown',
      slug: 'godown',
      type: 'main',
      address: null,
      city: 'Dhaka',
      country: 'Bangladesh',
      phone: null,
      email: null,
      logoUrl: null,
      hours: null,
      isActive: true,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
  ]);
  await seed(TENANT_B, 'Warehouse', [
    {
      id: 'wh-b1',
      name: 'B Showroom',
      slug: 'showroom',
      type: 'showroom',
      address: null,
      city: 'Dhaka',
      country: 'Bangladesh',
      phone: null,
      email: null,
      logoUrl: null,
      hours: null,
      isActive: true,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
  ]);
  await seed(TENANT_A, 'PosSession', [
    {
      id: 'ses-a1',
      showroomId: 'wh-a1',
      cashierId: 'cash-1',
      openingBalance: '1000.50',
      closingBalance: null,
      expectedBalance: null,
      status: 'open',
      terminalId: null,
      openedAt: W('2026-12-01'),
      closedAt: null,
      notes: null,
      createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-01'),
    },
    {
      id: 'ses-a2',
      showroomId: 'wh-a1',
      cashierId: 'cash-1',
      openingBalance: '500.00',
      closingBalance: '700.00',
      expectedBalance: '700.00',
      status: 'closed',
      terminalId: null,
      openedAt: W('2026-11-01'),
      closedAt: W('2026-11-01'),
      notes: null,
      createdAt: W('2026-11-01'),
      updatedAt: W('2026-11-01'),
    },
  ]);
  await seed(TENANT_B, 'PosSession', [
    {
      id: 'ses-b1',
      showroomId: 'wh-b1',
      cashierId: 'cash-1',
      openingBalance: '9999.99',
      closingBalance: null,
      expectedBalance: null,
      status: 'open',
      terminalId: null,
      openedAt: W('2026-12-01'),
      closedAt: null,
      notes: null,
      createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-01'),
    },
  ]);
  await seed(TENANT_A, 'Category', [
    {
      id: 'cat-1',
      name: 'Root',
      slug: 'root',
      parentId: null,
      isActive: true,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
    {
      id: 'cat-2',
      name: 'Child',
      slug: 'child',
      parentId: 'cat-1',
      isActive: true,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
    {
      id: 'cat-3',
      name: 'Grandchild',
      slug: 'gc',
      parentId: 'cat-2',
      isActive: true,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
    {
      id: 'cat-4',
      name: 'Inactive',
      slug: 'inactive',
      parentId: 'cat-1',
      isActive: false,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
    {
      id: 'cat-5',
      name: 'UnderInactive',
      slug: 'ui',
      parentId: 'cat-4',
      isActive: true,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
  ]);
  await seed(TENANT_A, 'Product', [
    { id: 'prod-1', name: 'পাঞ্জাবি', availabilityMode: 'INVENTORY_CONTROLLED' },
    { id: 'prod-2', name: 'Shirt', availabilityMode: 'MANAGED_STOCK' },
  ]);
  await seed(TENANT_A, 'ProductVariant', [
    { id: 'var-1', productId: 'prod-1', sku: 'SKU-1' },
  ]);
  await seed(TENANT_A, 'PhysicalInventory', [
    {
      id: 'pi-1',
      productId: 'prod-1',
      variantId: 'var-1',
      warehouseId: 'wh-a1',
      binLocationId: null,
      quantity: 3,
      reservedQuantity: 1,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
    {
      id: 'pi-2',
      productId: 'prod-1',
      variantId: 'var-1',
      warehouseId: 'wh-a2',
      binLocationId: null,
      quantity: 10,
      reservedQuantity: 2,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
    {
      id: 'pi-3',
      productId: 'prod-2',
      variantId: null,
      warehouseId: 'wh-a2',
      binLocationId: null,
      quantity: 7,
      reservedQuantity: 0,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
    {
      id: 'pi-4',
      productId: 'prod-1',
      variantId: null,
      warehouseId: 'wh-a2',
      binLocationId: null,
      quantity: 0,
      reservedQuantity: 0,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
  ]);
  await seed(TENANT_B, 'PhysicalInventory', [
    {
      id: 'pi-b1',
      productId: 'prod-1',
      variantId: 'var-1',
      warehouseId: 'wh-b1',
      binLocationId: null,
      quantity: 99,
      reservedQuantity: 0,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
  ]);

  // Accounting
  await seed(TENANT_A, 'FinancialPeriod', [
    {
      id: 'per-1',
      name: 'Dec 2026',
      startDate: W('2026-12-01'),
      endDate: W('2026-12-31'),
      isClosed: false,
      createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-01'),
    },
    {
      id: 'per-2',
      name: 'Nov 2026',
      startDate: W('2026-11-01'),
      endDate: W('2026-11-30'),
      isClosed: true,
      createdAt: W('2026-11-01'),
      updatedAt: W('2026-11-01'),
    },
  ]);
  await seed(TENANT_A, 'Account', [
    {
      id: 'acc-1',
      code: '1000',
      name: 'Cash',
      type: 'asset',
      parentId: null,
      description: null,
      isActive: true,
      isGroup: false,
      isSystem: true,
      createdBy: null,
      updatedBy: null,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
    {
      id: 'acc-2',
      code: '4000',
      name: 'Sales',
      type: 'income',
      parentId: null,
      description: null,
      isActive: true,
      isGroup: false,
      isSystem: true,
      createdBy: null,
      updatedBy: null,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
    {
      id: 'acc-3',
      code: '5000',
      name: 'Salary Expense',
      type: 'expense',
      parentId: null,
      description: null,
      isActive: true,
      isGroup: false,
      isSystem: false,
      createdBy: null,
      updatedBy: null,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
    {
      id: 'acc-4',
      code: '2000',
      name: 'Payable',
      type: 'liability',
      parentId: null,
      description: null,
      isActive: false,
      isGroup: false,
      isSystem: false,
      createdBy: null,
      updatedBy: null,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
  ]);
  await seed(TENANT_B, 'Account', [
    {
      id: 'acc-b1',
      code: '1000',
      name: 'B Cash',
      type: 'asset',
      parentId: null,
      description: null,
      isActive: true,
      isGroup: false,
      isSystem: true,
      createdBy: null,
      updatedBy: null,
      createdAt: W('2026-01-01'),
      updatedAt: W('2026-01-01'),
    },
  ]);
  await seed(TENANT_A, 'JournalEntry', [
    {
      id: 'je-1',
      entryNo: 'JE-1',
      periodId: 'per-1',
      entryDate: W('2026-12-02'),
      description: 'বিক্রয়',
      totalDebit: '1234567.89',
      totalCredit: '1234567.89',
      isOpening: false,
      referenceNo: null,
      createdBy: 'u1',
      updatedBy: null,
      createdAt: W('2026-12-02'),
      updatedAt: W('2026-12-02'),
    },
    {
      id: 'je-2',
      entryNo: 'JE-2',
      periodId: 'per-2',
      entryDate: W('2026-11-02'),
      description: 'Nov sale',
      totalDebit: '100.10',
      totalCredit: '100.10',
      isOpening: false,
      referenceNo: null,
      createdBy: 'u1',
      updatedBy: null,
      createdAt: W('2026-11-02'),
      updatedAt: W('2026-11-02'),
    },
  ]);
  await seed(TENANT_A, 'JournalEntryLine', [
    {
      id: 'jl-1',
      entryId: 'je-1',
      accountId: 'acc-1',
      debit: '1234567.89',
      credit: '0.00',
      description: null,
      createdAt: W('2026-12-02'),
      updatedAt: W('2026-12-02'),
    },
    {
      id: 'jl-2',
      entryId: 'je-1',
      accountId: 'acc-2',
      debit: '0.00',
      credit: '1234567.89',
      description: null,
      createdAt: W('2026-12-02'),
      updatedAt: W('2026-12-02'),
    },
    {
      id: 'jl-3',
      entryId: 'je-2',
      accountId: 'acc-1',
      debit: '100.10',
      credit: '0.00',
      description: null,
      createdAt: W('2026-11-02'),
      updatedAt: W('2026-11-02'),
    },
    {
      id: 'jl-4',
      entryId: 'je-2',
      accountId: 'acc-2',
      debit: '0.00',
      credit: '100.10',
      description: null,
      createdAt: W('2026-11-02'),
      updatedAt: W('2026-11-02'),
    },
  ]);

  // Payroll
  await seed(TENANT_A, 'Employee', [emp('emp-a1')]);
  await seed(TENANT_B, 'Employee', [emp('emp-b1')]);
  await seed(TENANT_A, 'SalaryStructure', [
    structure('ss-1'),
    structure('ss-0', {
      isActive: false,
      effectiveFrom: W('2025-01-01'),
      basicSalary: '30000.00',
    }),
  ]);
  await seed(TENANT_A, 'Payslip', [
    payslip('ps-a1'),
    payslip('ps-a2', {
      periodKey: '2026-11',
      status: 'paid',
      createdAt: W('2026-11-28'),
    }),
    // Cross-tenant FK trap: employee lives in B.
    payslip('ps-a3', {
      employeeId: 'emp-b1',
      periodKey: '2026-10',
      createdAt: W('2026-10-28'),
    }),
  ]);
  await seed(TENANT_B, 'Payslip', [payslip('ps-b1', { employeeId: 'emp-b1' })]);
  await seed(TENANT_A, 'PayslipItem', [
    {
      id: 'item-1',
      payslipId: 'ps-a1',
      type: 'earnings',
      label: 'Basic',
      amount: '49000.10',
    },
    {
      id: 'item-2',
      payslipId: 'ps-a1',
      type: 'earnings',
      label: 'Commission',
      amount: '1000.00',
    },
    {
      id: 'item-3',
      payslipId: 'ps-a1',
      type: 'deductions',
      label: 'Tax',
      amount: '0.20',
    },
  ]);
  await seed(TENANT_A, 'PayrollPayment', [
    payment('pay-1'),
    payment('pay-2', {
      amount: '5000.00',
      paidAt: W('2026-12-29'),
      voidedAt: W('2026-12-30'),
      voidedById: 'u1',
      voidReason: 'mistake',
    }),
    payment('pay-3', {
      payslipId: 'ps-a2',
      amount: '49999.90',
      paidAt: W('2026-11-30'),
    }),
  ]);
  const ledger = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    employeeId: 'emp-a1',
    type: 'bonus',
    amount: '2500.75',
    reason: 'ঈদ বোনাস',
    applicableFrom: null,
    applicableTo: null,
    status: 'approved',
    payslipId: null,
    createdById: null,
    approvedById: 'u1',
    approvedAt: W('2026-12-01'),
    createdAt: W('2026-12-01'),
    updatedAt: W('2026-12-01'),
    ...over,
  });
  await seed(TENANT_A, 'EmployeeEarning', [
    ledger('earn-1'),
    ledger('earn-2', { status: 'draft', createdAt: W('2026-12-02') }),
  ]);
  await seed(TENANT_A, 'EmployeeDeduction', [
    ledger('ded-1', { type: 'advance', amount: '100.10' }),
  ]);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet11e] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(schemaSql());
  } finally {
    await owner.end();
  }
  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  pos = new PosDrizzleRepository(db);
  acc = new AccountingDrizzleRepository(db);
  pay = new PayrollDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('pos.reads golden', () => {
  it('getActiveSession zero-diff + isolation', async () => {
    const got: any = await pos.getActiveSession(TENANT_A, 'cash-1', 'wh-a1');
    const [oldSession] = await oldRows(
      TENANT_A,
      'PosSession',
      `WHERE id = 'ses-a1'`,
    );
    const [oldWh] = await oldRows(TENANT_A, 'Warehouse', `WHERE id = 'wh-a1'`);
    assertZeroDiff('getActiveSession', { ...oldSession, showroom: oldWh }, got);
    expect(got.openingBalance.toString()).toBe('1000.5');
    // B's open session for same cashier invisible to A and vice versa.
    expect(await pos.getActiveSession(TENANT_A, 'cash-1', 'wh-b1')).toBeNull();
    expect((await pos.getActiveSession(TENANT_B, 'cash-1', 'wh-b1'))?.id).toBe(
      'ses-b1',
    );
  });

  it('getSessionShowroom + descendantCategoryIds (set, inactive pruned)', async () => {
    expect(await pos.getSessionShowroom(TENANT_A, 'ses-a1')).toEqual({
      showroomId: 'wh-a1',
    });
    expect(await pos.getSessionShowroom(TENANT_A, 'ses-b1')).toBeNull();
    const ids = await pos.descendantCategoryIds(TENANT_A, 'cat-1');
    expect([...ids].sort()).toEqual(['cat-2', 'cat-3']);
    expect(await pos.descendantCategoryIds(TENANT_B, 'cat-1')).toEqual([]);
  });

  it('physicalForProducts + otherLocations zero-diff, B stock invisible', async () => {
    const { showroomRecords, networkRecords } = await pos.physicalForProducts(
      TENANT_A,
      ['prod-2'],
      ['var-1'],
      'wh-a1',
    );
    const oldNetwork = await oldRows(
      TENANT_A,
      'PhysicalInventory',
      `WHERE (("productId" = ANY($1) AND "variantId" IS NULL) OR "variantId" = ANY($2))`,
      [['prod-2'], ['var-1']],
    );
    const sortById = (a: any, b: any) => a.id.localeCompare(b.id);
    assertZeroDiff(
      'physical network',
      [...oldNetwork].sort(sortById),
      [...networkRecords].sort(sortById),
    );
    expect(showroomRecords.map((r: any) => r.id)).toEqual(['pi-1']);
    expect(networkRecords.map((r: any) => r.id)).not.toContain('pi-b1');

    const other = await pos.otherLocations(TENANT_A, 'prod-1', 'wh-a1');
    expect(other.map((r: any) => r.id)).toEqual(['pi-2']);
    expect(other[0].warehouse).toEqual({
      id: 'wh-a2',
      name: 'Godown',
      type: 'main',
    });
  });

  it('variantProducts + productModes/mode', async () => {
    expect(await pos.variantProducts(TENANT_A, ['var-1'])).toEqual([
      { id: 'var-1', productId: 'prod-1' },
    ]);
    expect(await pos.productMode(TENANT_A, 'prod-1')).toEqual({
      availabilityMode: 'INVENTORY_CONTROLLED',
    });
    expect(await pos.productModes(TENANT_B, ['prod-1'])).toEqual([]);
  });
});

describe('accounting.reads golden', () => {
  it('listEntries + getEntry zero-diff nested, period filter, isolation', async () => {
    const { data, total } = await acc.listEntries(TENANT_A, 1, 10);
    expect(total).toBe(2);
    expect(data.map((e: any) => e.id)).toEqual(['je-1', 'je-2']);
    const oldEntries = await oldRows(
      TENANT_A,
      'JournalEntry',
      '',
      [],
      '"entryDate" DESC, "createdAt" DESC, id DESC',
    );
    const oldPeriods = await oldRows(TENANT_A, 'FinancialPeriod');
    const oldLines = await oldRows(TENANT_A, 'JournalEntryLine');
    const oldAccounts = await oldRows(TENANT_A, 'Account');
    const oldShape = oldEntries.map((e) => ({
      ...e,
      lines: oldLines
        .filter((l) => l.entryId === e.id)
        .map((l) => ({
          ...l,
          account: oldAccounts.find((a) => a.id === l.accountId),
        })),
      period: oldPeriods.find((p) => p.id === e.periodId),
    }));
    assertZeroDiff('listEntries', oldShape, data);
    expect(data[0].totalDebit.toString()).toBe('1234567.89');

    const filtered = await acc.listEntries(TENANT_A, 1, 10, 'per-2');
    expect(filtered.total).toBe(1);
    expect(filtered.data[0].id).toBe('je-2');
    const one = await acc.getEntry(TENANT_A, 'je-1');
    assertZeroDiff('getEntry', oldShape[0], one);
    expect(await acc.getEntry(TENANT_B, 'je-1')).toBeNull();
    expect((await acc.listEntries(TENANT_B, 1, 10)).total).toBe(0);
  });

  it('accountLedger zero-diff + period filter', async () => {
    const bundle: any = await acc.accountLedger(TENANT_A, 'acc-1');
    const [oldAccount] = await oldRows(
      TENANT_A,
      'Account',
      `WHERE id = 'acc-1'`,
    );
    const oldLines = await oldRows(
      TENANT_A,
      'JournalEntryLine',
      `WHERE "accountId" = 'acc-1'`,
      [],
      'id ASC',
    );
    // Ledger order is entryDate ASC: je-2 line (jl-3) before je-1 (jl-1).
    const byId = new Map(oldLines.map((l) => [l.id, l]));
    const oldShape = {
      account: oldAccount,
      lines: [
        {
          ...byId.get('jl-3'),
          entry: {
            entryNo: 'JE-2',
            entryDate: new Date('2026-11-02T10:00:00.000Z'),
            description: 'Nov sale',
          },
        },
        {
          ...byId.get('jl-1'),
          entry: {
            entryNo: 'JE-1',
            entryDate: new Date('2026-12-02T10:00:00.000Z'),
            description: 'বিক্রয়',
          },
        },
      ],
    };
    assertZeroDiff('accountLedger', oldShape, bundle);
    const filtered: any = await acc.accountLedger(TENANT_A, 'acc-1', 'per-1');
    expect(filtered.lines.map((l: any) => l.id)).toEqual(['jl-1']);
    expect(await acc.accountLedger(TENANT_B, 'acc-1')).toBeNull();
  });

  it('trial/P&L/BS rows vs legacy raw shape (tenant-scoped now)', async () => {
    const trial = await acc.trialBalanceRows(TENANT_A, 'per-1');
    const oldTrial = await oldQuery(
      TENANT_A,
      `SELECT a.type, a.id AS account_id, a.code AS account_code, a.name AS account_name,
              COALESCE(SUM(CASE WHEN je.id IS NOT NULL AND je."periodId" = $1 THEN jel.debit ELSE 0 END), 0)::text AS total_debit,
              COALESCE(SUM(CASE WHEN je.id IS NOT NULL AND je."periodId" = $1 THEN jel.credit ELSE 0 END), 0)::text AS total_credit
       FROM "Account" a
       LEFT JOIN "JournalEntryLine" jel ON jel."accountId" = a.id
       LEFT JOIN "JournalEntry" je ON je.id = jel."entryId"
       WHERE a."isActive" = true
       GROUP BY a.id, a.code, a.name, a.type ORDER BY a.code ASC, a.id ASC`,
      ['per-1'],
    );
    assertZeroDiff('trialBalance', oldTrial, trial);
    expect(trial.find((r: any) => r.account_id === 'acc-1')?.total_debit).toBe(
      '1234567.89',
    );
    // Inactive account excluded; B sees only own account, zero sums.
    expect(trial.map((r: any) => r.account_id)).not.toContain('acc-4');
    const trialB = await acc.trialBalanceRows(TENANT_B, 'per-1');
    expect(trialB.map((r: any) => r.account_id)).toEqual(['acc-b1']);
    expect(trialB[0].total_debit).toBe('0');

    const pnl = await acc.profitAndLossRows(TENANT_A, 'per-1');
    expect(pnl.map((r: any) => r.account_id)).toEqual(['acc-2', 'acc-3']);
    expect(pnl[0].balance).toBe('-1234567.89');
    const bs = await acc.balanceSheetRows(TENANT_A, 'per-1');
    expect(bs.map((r: any) => r.account_id)).toEqual(['acc-1']);
    expect(bs[0].balance).toBe('1234567.89');
  });
});

describe('payroll.reads golden', () => {
  it('listPayslips + summaryRaw zero-diff, voided excluded from paid', async () => {
    const { data, total, summaryRaw } = await pay.listPayslips(
      TENANT_A,
      1,
      20,
      '2026-12',
    );
    expect(total).toBe(1);
    const [oldPayslip] = await oldRows(
      TENANT_A,
      'Payslip',
      `WHERE id = 'ps-a1'`,
    );
    assertZeroDiff(
      'listPayslips row',
      [
        {
          ...oldPayslip,
          employee: {
            id: 'emp-a1',
            employeeId: 'E-emp-a1',
            betterAuthUserId: 'ba-emp-a1',
          },
        },
      ],
      data,
    );
    expect(summaryRaw).toEqual({
      employeeCount: 1,
      totalEarnings: '50000.10',
      totalDeductions: '0.20',
      netPay: '49999.90',
      totalCommission: '1000.00',
      totalPaid: '20000.00', // voided 5000 excluded
    });
    const all = await pay.listPayslips(TENANT_A, 1, 20);
    expect(all.total).toBe(3);
    // Cross-tenant FK trap: ps-a3 employee (in B) reads null.
    expect(all.data.find((p: any) => p.id === 'ps-a3')?.employee).toBeNull();
    expect((await pay.listPayslips(TENANT_B, 1, 20)).total).toBe(1);
  });

  it('findPayslip detail zero-diff + isolation', async () => {
    const got: any = await pay.findPayslip(TENANT_A, 'ps-a1');
    const [oldPayslip] = await oldRows(
      TENANT_A,
      'Payslip',
      `WHERE id = 'ps-a1'`,
    );
    const oldItems = await oldRows(
      TENANT_A,
      'PayslipItem',
      `WHERE "payslipId" = 'ps-a1'`,
    );
    const [oldEmp] = await oldRows(TENANT_A, 'Employee', `WHERE id = 'emp-a1'`);
    assertZeroDiff(
      'findPayslip',
      { ...oldPayslip, items: oldItems, employee: oldEmp },
      got,
    );
    expect(got.netPay.toString()).toBe('49999.9');
    expect(await pay.findPayslip(TENANT_B, 'ps-a1')).toBeNull();
  });

  it('payments, structure, history zero-diff', async () => {
    const payments = await pay.getPayments(TENANT_A, 'ps-a1');
    const oldPayments = await oldRows(
      TENANT_A,
      'PayrollPayment',
      `WHERE "payslipId" = 'ps-a1'`,
      [],
      '"paidAt" DESC, id DESC',
    );
    assertZeroDiff('getPayments', oldPayments, payments);
    expect(await pay.findPayments(TENANT_A, 'ps-b1')).toBeNull();
    expect((await pay.findPayments(TENANT_A, 'ps-a1'))?.length).toBe(2);

    const active: any = await pay.activeStructure(TENANT_A, 'emp-a1');
    const [oldActive] = await oldRows(
      TENANT_A,
      'SalaryStructure',
      `WHERE id = 'ss-1'`,
    );
    assertZeroDiff('activeStructure', oldActive, active);
    expect(active.netSalary.toString()).toBe('49999.9');

    const history = await pay.structureHistory(TENANT_A, 'emp-a1');
    expect(history?.map((s: any) => s.id)).toEqual(['ss-1', 'ss-0']);
    expect(await pay.structureHistory(TENANT_B, 'emp-a1')).toBeNull();
  });

  it('employeeSummary bundle zero-diff pieces + paid aggregate', async () => {
    const bundle: any = await pay.employeeSummary(TENANT_A, 'emp-a1');
    const [oldEmp] = await oldRows(TENANT_A, 'Employee', `WHERE id = 'emp-a1'`);
    assertZeroDiff('summary employee', oldEmp, bundle.employee);
    expect(bundle.currentStructure.id).toBe('ss-1');
    expect(bundle.structures.map((s: any) => s.id)).toEqual(['ss-1', 'ss-0']);
    expect(bundle.recentPayslips.map((p: any) => p.id)).toEqual([
      'ps-a1',
      'ps-a2',
    ]);
    expect(bundle.recentPayslips[0].netPay.toString()).toBe('49999.9');
    const settled = Object.fromEntries(
      bundle.settledPayslips.map((p: any) => [
        p.id,
        p.payments.map((x: any) => x.amount.toString()),
      ]),
    );
    expect(settled).toEqual({
      'ps-a1': ['20000', '5000'],
      'ps-a2': ['49999.9'],
    });
    // Paid aggregate includes voided (legacy getSummary has no void filter).
    expect(bundle.paidAmount).toBe('74999.90');
    expect(await pay.employeeSummary(TENANT_B, 'emp-a1')).toBeNull();
  });

  it('ledger lists zero-diff + status filter + isolation', async () => {
    const earnings = await pay.listEarnings(TENANT_A, 1, 20);
    expect(earnings.total).toBe(2);
    const oldEarnings = await oldRows(
      TENANT_A,
      'EmployeeEarning',
      '',
      [],
      '"createdAt" DESC, id DESC',
    );
    assertZeroDiff('listEarnings', oldEarnings, earnings.data);
    expect(earnings.data[0].amount.toString()).toBe('2500.75');
    const approved = await pay.listEarnings(
      TENANT_A,
      1,
      20,
      undefined,
      'approved',
    );
    expect(approved.data.map((r: any) => r.id)).toEqual(['earn-1']);
    const deductions = await pay.listDeductions(TENANT_A, 1, 20, 'emp-a1');
    expect(deductions.total).toBe(1);
    expect((await pay.listEarnings(TENANT_B, 1, 20)).total).toBe(0);
  });

  it('no-GUC old-shape reads zero rows (RLS floor)', async () => {
    const client = await oldPool.connect();
    try {
      const res = await client.query(
        `SELECT count(*)::text AS n FROM "Payslip"`,
      );
      expect(res.rows[0].n).toBe('0');
    } finally {
      client.release();
    }
  });
});
