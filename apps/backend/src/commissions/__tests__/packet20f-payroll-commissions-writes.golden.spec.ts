import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '../../database/shared-types';
import { Client, Pool } from 'pg';
import { loadProfileDisplay } from '../../common/identity/profile-display';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { PayrollDrizzleRepository } from '../../payroll/payroll-drizzle.repository';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { CommissionsDrizzleRepository } from '../commissions-drizzle.repository';
import { normalizeEffectiveTo, toDhakaDateString } from '../commission-dates';

/**
 * Golden equivalence + isolation + rollback, packet20f (DEC-22):
 * 'payroll.writes' (reviewed leg only) + 'commissions.writes'
 * (rule config only). Flags OFF; repositories direct. Old path:
 * REAL PrismaClient tenant A replicating exact service
 * statements. PINNED not exercised: accounting journal posting/
 * anchors (no accounting.writes), payroll salary/payslip
 * generation/approve/cancel expense legs, commission engine/
 * ledger/reversal/earning writes, legacy rule delete (cascade).
 * Run: PACKET20F_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules
 *   npx jest src/commissions/__tests__/packet20f-payroll-commissions-writes.golden.spec.ts --runInBand
 */
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'Employee',
  'Payslip',
  'PayslipItem',
  'CommissionRule',
  'CommissionRuleV2',
  'OrderStatus',
  'User',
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
CREATE TYPE "CommissionAmountType" AS ENUM ('fixed','percent');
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
CREATE TABLE "OrderStatus" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  CONSTRAINT "OrderStatus_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "CommissionRule" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "triggerStatusId" TEXT,
  "amountType" "CommissionAmountType" NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "valueBasis" TEXT NOT NULL DEFAULT 'order_total',
  "minOrderAmount" DECIMAL(10,2), "capPerOrder" DECIMAL(10,2),
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdById" TEXT, ${STAMPS},
  CONSTRAINT "CommissionRule_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CommissionRule_employeeId_fkey" FOREIGN KEY ("employeeId")
    REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CommissionRule_triggerStatusId_fkey" FOREIGN KEY ("triggerStatusId")
    REFERENCES "OrderStatus"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE TABLE "CommissionRuleV2" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "name" TEXT, "purpose" TEXT NOT NULL,
  "amountType" "CommissionAmountType" NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "valueBasis" TEXT NOT NULL DEFAULT 'order_total',
  "minOrderAmount" DECIMAL(10,2), "capPerOrder" DECIMAL(10,2),
  "minimumCount" INTEGER, "thresholdPeriod" TEXT,
  "effectiveFrom" TIMESTAMP(3), "effectiveTo" TIMESTAMP(3),
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdById" TEXT, ${STAMPS},
  CONSTRAINT "CommissionRuleV2_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CommissionRuleV2_employeeId_fkey" FOREIGN KEY ("employeeId")
    REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "User" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "firstName" TEXT NOT NULL,
  "lastName" TEXT NOT NULL, "email" TEXT NOT NULL,
  "betterAuthUserId" TEXT, ${STAMPS},
  CONSTRAINT "User_pkey" PRIMARY KEY ("id")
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
let payroll: PayrollDrizzleRepository;
let commissions: CommissionsDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const W = '2026-11-30 10:00:00';
const VOLATILE = new Set([
  'tenantId',
  'id',
  'createdAt',
  'updatedAt',
  'reviewedAt',
  'effectiveTo',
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

const describeGolden =
  process.env.PACKET20F_GOLDEN === '1' ? describe : describe.skip;

describeGolden('packet20f payroll+commissions writes golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet20f] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet20f',
    };
    db = new DatabaseService({ config });
    payroll = new PayrollDrizzleRepository(db);
    commissions = new CommissionsDrizzleRepository(db);

    for (const [tenant, s] of [
      [TENANT_A, 'a'],
      [TENANT_B, 'b'],
    ] as const) {
      await seed(tenant, 'Employee', [
        {
          id: `emp-${s}`,
          betterAuthUserId: `ba-${s}`,
          employeeId: 'E-001',
          joiningDate: W,
          salary: '50000.00',
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'User', [
        {
          id: `prof-${s}`,
          firstName: 'Rahim',
          lastName: 'Khan',
          email: 'rahim@example.com',
          betterAuthUserId: `ba-${s}`,
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'OrderStatus', [
        { id: `st-confirmed-${s}`, name: 'Confirmed' },
        { id: `st-packed-${s}`, name: 'Packed' },
      ]);
      await seed(tenant, 'Payslip', [
        {
          id: `ps-${s}`,
          employeeId: `emp-${s}`,
          periodStart: W,
          periodEnd: W,
          totalEarnings: '50000.00',
          totalDeductions: '0.00',
          netPay: '50000.00',
          status: 'draft',
          generatedAt: W,
          periodKey: '2026-11',
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'PayslipItem', [
        {
          id: `psi-${s}`,
          payslipId: `ps-${s}`,
          type: 'earnings',
          label: 'Basic Salary',
          amount: '50000.00',
        },
      ]);
      await seed(tenant, 'CommissionRuleV2', [
        {
          id: `r2-seed-${s}`,
          employeeId: `emp-${s}`,
          name: 'seed',
          purpose: 'Packed',
          amountType: 'fixed',
          amount: '10.00',
          valueBasis: 'order_total',
          isActive: false,
          createdAt: W,
          updatedAt: W,
        },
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

  it('RLS forced + policy all tables; no-GUC sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const policies = await client.query(
        `SELECT tablename FROM pg_policies WHERE policyname='tenant_isolation'
         AND tablename = ANY($1::text[])`,
        [TABLES],
      );
      expect(policies.rows).toHaveLength(TABLES.length);
      const forced = await client.query(
        `SELECT relname FROM pg_class WHERE relforcerowsecurity
         AND relname = ANY($1::text[])`,
        [TABLES],
      );
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "CommissionRuleV2"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('payroll reviewed zero-diff; wrong-status + cross-tenant exact', async () => {
    const now = new Date();
    const old = await prismaA.payslip.update({
      where: { id: 'ps-a' },
      data: { status: 'reviewed', reviewedAt: now, reviewedById: 'u1' },
      include: { items: true, employee: true },
    });
    const fresh = await payroll.markPayslipReviewed(
      TENANT_B,
      'ps-b',
      'u1',
      now,
    );
    expect((fresh as any).reviewedAt).toEqual(now);
    assertZeroDiff('payroll-reviewed', normalized(old), normalized(fresh));
    await expect(
      payroll.markPayslipReviewed(TENANT_B, 'ps-b', 'u1', now),
    ).rejects.toThrow('Invalid transition from "reviewed" to "reviewed"');
    await expect(
      payroll.markPayslipReviewed(TENANT_B, 'ps-a', 'u1', now),
    ).rejects.toThrow('Payslip with ID ps-a not found');
  });

  it('legacy rule create/update/setActive zero-diff', async () => {
    const oldCreated = await prismaA.commissionRule.create({
      data: {
        employeeId: 'emp-a',
        triggerStatusId: 'st-confirmed-a',
        amountType: 'fixed',
        amount: 50,
        valueBasis: 'order_total',
        minOrderAmount: null,
        capPerOrder: 200,
        isActive: true,
        createdById: 'u1',
      },
    });
    const newCreated: any = await commissions.createLegacyRule(
      TENANT_B,
      {
        employeeId: 'emp-b',
        triggerStatusId: 'st-confirmed-b',
        amountType: 'fixed',
        amount: 50,
        capPerOrder: 200,
      },
      'u1',
    );
    assertZeroDiff(
      'legacy-create',
      normalized(oldCreated),
      normalized(newCreated),
    );

    const oldUpdated = await prismaA.commissionRule.update({
      where: { id: oldCreated.id },
      data: { amount: 60, triggerStatusId: null },
    });
    const newUpdated = await commissions.updateLegacyRule(
      TENANT_B,
      newCreated.id,
      {
        amount: 60,
        triggerStatusId: null,
      },
    );
    assertZeroDiff(
      'legacy-update',
      normalized(oldUpdated),
      normalized(newUpdated),
    );

    const oldActive = await prismaA.commissionRule.update({
      where: { id: oldCreated.id },
      data: { isActive: false },
    });
    const newActive = await commissions.setLegacyRuleActive(
      TENANT_B,
      newCreated.id,
      false,
    );
    assertZeroDiff(
      'legacy-setActive',
      normalized(oldActive),
      normalized(newActive),
    );

    await expect(
      commissions.setLegacyRuleActive(TENANT_B, oldCreated.id, true),
    ).rejects.toThrow('Commission rule not found');
    await expect(
      commissions.createLegacyRule(TENANT_B, {
        employeeId: 'missing',
        amountType: 'fixed',
        amount: 1,
      }),
    ).rejects.toThrow('Employee not found');
  });

  async function oldDecorate(id: string) {
    const rule = await prismaA.commissionRuleV2.findFirst({
      where: { id },
      include: {
        employee: {
          select: {
            id: true,
            employeeId: true,
            betterAuthUserId: true,
            profilePictureUrl: true,
          },
        },
      },
    });
    const { employee, ...rest } = rule;
    const display = await loadProfileDisplay(
      prismaA,
      employee?.betterAuthUserId,
    );
    return { rule: rest, employee, display };
  }

  it('V2 create/update/setActive/endNow zero-diff incl decorate', async () => {
    const oldCreated = await prismaA.commissionRuleV2.create({
      data: {
        employee: { connect: { id: 'emp-a' } },
        name: null,
        purpose: 'Confirmed',
        amountType: 'percent',
        amount: new Decimal(5),
        valueBasis: 'order_total',
        minOrderAmount: null,
        capPerOrder: new Decimal(100),
        minimumCount: null,
        thresholdPeriod: null,
        effectiveFrom: null,
        effectiveTo: null,
        isActive: true,
      },
    });
    const newBundle = await commissions.createRuleV2(TENANT_B, {
      employeeId: 'emp-b',
      purpose: 'Confirmed',
      amountType: 'percent',
      amount: 5,
      capPerOrder: 100,
      createdById: 'u1',
    });
    assertZeroDiff(
      'v2-create',
      normalized(await oldDecorate(oldCreated.id)),
      normalized(newBundle),
    );

    // Update the seeded INACTIVE rule (active update self-conflicts
    // on both paths — parity quirk, asserted below).
    await prismaA.commissionRuleV2.update({
      where: { id: 'r2-seed-a' },
      data: { amount: new Decimal(15), name: 'seed2' },
    });
    const newUpdated = await commissions.updateRuleV2(TENANT_B, 'r2-seed-b', {
      amount: 15,
      name: 'seed2',
    });
    assertZeroDiff(
      'v2-update',
      normalized(await oldDecorate('r2-seed-a')),
      normalized(newUpdated),
    );

    await prismaA.commissionRuleV2.update({
      where: { id: 'r2-seed-a' },
      data: { isActive: true },
    });
    const newActive = await commissions.setRuleV2Active(
      TENANT_B,
      'r2-seed-b',
      true,
    );
    assertZeroDiff(
      'v2-setActive',
      normalized(await oldDecorate('r2-seed-a')),
      normalized(newActive),
    );

    const end = normalizeEffectiveTo(toDhakaDateString(new Date()));
    await prismaA.commissionRuleV2.update({
      where: { id: 'r2-seed-a' },
      data: { effectiveTo: end },
    });
    const newEnded: any = await commissions.endRuleV2Now(TENANT_B, 'r2-seed-b');
    expect(newEnded.rule.effectiveTo).toEqual(end);
    assertZeroDiff(
      'v2-endNow',
      normalized(await oldDecorate('r2-seed-a')),
      normalized(newEnded),
    );
    // Idempotent re-end: no change.
    const again: any = await commissions.endRuleV2Now(TENANT_B, 'r2-seed-b');
    expect(again.rule.effectiveTo).toEqual(end);
  });

  it('V2 overlap conflict + active-update self-conflict parity', async () => {
    await expect(
      commissions.createRuleV2(TENANT_B, {
        employeeId: 'emp-b',
        purpose: 'Confirmed',
        amountType: 'fixed',
        amount: 5,
      }),
    ).rejects.toThrow(
      'This employee already has an active commission rule for that action.',
    );
    const activeB = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT id FROM "CommissionRuleV2" WHERE tenant_id=$1 AND purpose='Confirmed'`,
        [TENANT_B],
      ),
    );
    await expect(
      commissions.updateRuleV2(TENANT_B, activeB[0].id as string, {
        amount: 6,
      }),
    ).rejects.toThrow(
      'This employee already has an active commission rule for that action.',
    );
  });

  it('rollback: failed write tx leaves no row', async () => {
    await expect(
      db.withTenant(TENANT_B, async (tx) => {
        await tx.query(
          `INSERT INTO "CommissionRule" (tenant_id, id, "employeeId",
             "amountType", amount, "createdAt", "updatedAt")
           VALUES ($1, 'lr-rollback', 'emp-b', 'fixed', 1, now(), now())`,
          [TENANT_B],
        );
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const kept = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT id FROM "CommissionRule" WHERE tenant_id=$1 AND id='lr-rollback'`,
        [TENANT_B],
      ),
    );
    expect(kept).toHaveLength(0);
  });
});
