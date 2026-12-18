import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { CompensationExpenseService } from '../../expenses/compensation-expense.service';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { CommissionEngineService } from '../commission-engine.service';
import { CommissionsService } from '../commissions.service';
import { CommissionEngineDrizzleRepository } from '../commission-engine-drizzle.repository';
import { CommissionsDrizzleRepository } from '../commissions-drizzle.repository';

/**
 * Golden equivalence + isolation + rollback + advisory lock,
 * packet22-D 'commissions.engine' (DEC-22, flag OFF, repo direct).
 * Old path: REAL CommissionEngineService + CommissionsService on
 * PrismaClient tenant A (post-commit, no tx — as orders calls it).
 * New path: CommissionEngineDrizzleRepository tenant B, identical
 * seed. Pinned divergences (asserted, not diffed): single-tx
 * atomicity/rollback, advisory lock actually held (Prisma path:
 * xact lock outside tx = no-op), atomic counter increment,
 * reversal race lock, per-tenant Confirmed resolution, exact
 * bignumber product (unit spec). V2 rule-update self-overlap bug
 * re-asserted preserved. Run: PACKET22D_GOLDEN=1
 * NODE_OPTIONS=--experimental-vm-modules npx jest
 * src/commissions/__tests__/packet22d-commissions-engine.golden.spec.ts
 * --runInBand
 */
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'User',
  'Employee',
  'OrderStatus',
  'Order',
  'CommissionRule',
  'CommissionEarning',
  'CommissionReversal',
  'CommissionRuleV2',
  'CommissionLedgerV2',
  'CommissionThresholdCounter',
  'OrderStatusTransition',
  'expense_categories',
  'Expense',
];
const DUMP_TABLES = [
  'CommissionLedgerV2',
  'CommissionThresholdCounter',
  'OrderStatusTransition',
  'CommissionEarning',
  'CommissionReversal',
  'Expense',
  'expense_categories',
];

// DDL generated from prisma/schema.prisma scalar fields of the
// touched models (all nullable; simple @default translated) so
// the real Prisma services run unmodified; uniques/RLS below.
const SCHEMA_SQL = `
CREATE TYPE "AcquisitionType" AS ENUM ('PAID','ORGANIC','UNKNOWN');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP','MACHINE','NONE');
CREATE TYPE "CommissionAmountType" AS ENUM ('fixed','percent');
CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee');
CREATE TYPE "EmployeeGender" AS ENUM ('MALE','FEMALE','OTHER');
CREATE TYPE "EmployeeStatus" AS ENUM ('active','inactive','terminated','resigned','on_leave','suspended');
CREATE TYPE "EmploymentType" AS ENUM ('full_time','part_time','contract','internship');
CREATE TYPE "LedgerStatus" AS ENUM ('draft','approved','paid');
CREATE TYPE "MarketingChannel" AS ENUM ('FACEBOOK','MESSENGER','INSTAGRAM','INSTAGRAM_INBOX','TIKTOK','TIKTOK_INBOX','WHATSAPP','THREADS','OTHER');
CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE');
CREATE TYPE "OrderSource" AS ENUM ('POS','ECOMMERCE','MANUAL');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED','PAYMENT_VERIFYING','VOID');
CREATE TYPE "SalesChannel" AS ENUM ('CALL','FACEBOOK','INSTAGRAM','TIKTOK','MESSENGER','WHATSAPP','THREADS','WALK_IN','WEBSITE','OFFLINE','POS','OTHER');
CREATE TYPE "SalesChannelType" AS ENUM ('ONLINE','OFFLINE');
CREATE TYPE "SalesChannelV2" AS ENUM ('WEBSITE','MESSAGING','PHONE_CALL','POS');
CREATE TYPE "UserStatus" AS ENUM ('active','inactive','invited','suspended');
CREATE TABLE "User" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "firstName" TEXT,
  "lastName" TEXT,
  "username" TEXT,
  "email" TEXT,
  "phoneNumber" TEXT,
  "emailVerified" BOOLEAN DEFAULT false,
  "betterAuthUserId" TEXT,
  "status" "UserStatus" DEFAULT 'active',
  "moduleAccess" TEXT[],
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3)
);
CREATE TABLE "Employee" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "betterAuthUserId" TEXT,
  "employeeId" TEXT,
  "departmentId" TEXT,
  "designationId" TEXT,
  "accessPresetId" TEXT,
  "reportingToId" TEXT,
  "employmentType" "EmploymentType" DEFAULT 'full_time',
  "status" "EmployeeStatus" DEFAULT 'active',
  "joiningDate" TIMESTAMP(3),
  "exitDate" TIMESTAMP(3),
  "salary" DECIMAL(10,2),
  "bankAccountNo" TEXT,
  "bankName" TEXT,
  "profilePictureUrl" TEXT,
  "notes" TEXT,
  "dateOfBirth" TIMESTAMP(3),
  "gender" "EmployeeGender",
  "nationality" TEXT,
  "nidNumber" TEXT,
  "presentAddress" TEXT,
  "permanentAddress" TEXT,
  "emergencyContactName" TEXT,
  "emergencyContactPhone" TEXT,
  "emergencyContactRelation" TEXT,
  "confirmationDate" TIMESTAMP(3),
  "exitReason" TEXT,
  "attendanceMethod" "AttendanceMethod" DEFAULT 'APP',
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3)
);
CREATE TABLE "OrderStatus" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "name" TEXT,
  "color" TEXT DEFAULT '#6B7280',
  "nextStatuses" JSONB DEFAULT '[]'::jsonb,
  "isInitial" BOOLEAN DEFAULT false,
  "isFinal" BOOLEAN DEFAULT false,
  "sortOrder" INTEGER DEFAULT 0,
  "createdAt" TIMESTAMP(3)
);
CREATE TABLE "Order" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "displayId" TEXT,
  "kind" "OrderKind" DEFAULT 'SALE',
  "returnOfOrderId" TEXT,
  "exchangeOfOrderId" TEXT,
  "exchangeScope" TEXT,
  "returnedAt" TIMESTAMP(3),
  "firstDeliveredAt" TIMESTAMP(3),
  "revenueDate" TIMESTAMP(3),
  "revenueDateSource" TEXT,
  "stockRestored" BOOLEAN DEFAULT false,
  "customerId" TEXT,
  "statusId" TEXT,
  "subtotal" DECIMAL(10,2),
  "shippingCharge" DECIMAL(10,2) DEFAULT 0,
  "discount" DECIMAL(10,2) DEFAULT 0,
  "discountType" TEXT DEFAULT 'flat',
  "autoDiscount" DECIMAL(10,2) DEFAULT 0,
  "autoDiscountBreakdown" JSONB,
  "total" DECIMAL(10,2),
  "shippingAddress" JSONB DEFAULT '{}'::jsonb,
  "billingAddress" JSONB DEFAULT '{}'::jsonb,
  "customerNotes" TEXT,
  "officeNotes" TEXT,
  "courierService" "CourierService",
  "courierConsignmentId" TEXT,
  "courierTrackingCode" TEXT,
  "courierStatus" TEXT,
  "assignedToId" TEXT,
  "assignedAt" TIMESTAMP(3),
  "timeline" JSONB DEFAULT '[]'::jsonb,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  "guestName" TEXT,
  "guestPhone" TEXT,
  "secondaryPhone" TEXT,
  "customerEmail" TEXT,
  "customerPhone" TEXT,
  "customerFirstName" TEXT,
  "customerLastName" TEXT,
  "customerCity" TEXT,
  "customerState" TEXT,
  "customerZip" TEXT,
  "customerCountry" TEXT DEFAULT 'BD',
  "paymentOptionType" "PaymentOptionType",
  "source" "OrderSource" DEFAULT 'ECOMMERCE',
  "salesChannel" "SalesChannel",
  "sourcePlatform" TEXT,
  "sourceType" TEXT,
  "sourceEntity" TEXT,
  "channel" "SalesChannelV2",
  "channelEntity" TEXT,
  "sourceSlug" TEXT,
  "acquisitionType" "AcquisitionType",
  "channelMappedAt" TIMESTAMP(3),
  "posSessionId" TEXT,
  "idempotencyKey" TEXT,
  "paymentStatus" "PaymentStatus" DEFAULT 'PAYMENT_PENDING',
  "paymentProof" JSONB DEFAULT '{}'::jsonb,
  "partialAmount" DECIMAL(10,2),
  "viewToken" TEXT,
  "trackingSessionId" TEXT,
  "selectedShippingOptionId" TEXT,
  "shippingChargeOverridden" BOOLEAN DEFAULT false,
  "shippingCost" DECIMAL(10,2),
  "shippingCostSource" TEXT,
  "trashedAt" TIMESTAMP(3),
  "exchangedCreditAmount" DECIMAL(10,2),
  "settlementStatus" TEXT,
  "settlementDelta" DECIMAL(10,2),
  "settlementSettledAt" TIMESTAMP(3),
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "attribution" JSONB,
  "salesChannelType" "SalesChannelType",
  "showroomId" TEXT,
  "marketingChannel" "MarketingChannel",
  "storeId" TEXT,
  "externalOrderId" TEXT,
  "ingestFlags" TEXT[],
  "storeMetadata" JSONB
);
CREATE TABLE "CommissionRule" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "employeeId" TEXT,
  "triggerStatusId" TEXT,
  "amountType" "CommissionAmountType",
  "amount" DECIMAL(10,2),
  "valueBasis" TEXT DEFAULT 'order_total',
  "minOrderAmount" DECIMAL(10,2),
  "capPerOrder" DECIMAL(10,2),
  "isActive" BOOLEAN DEFAULT true,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3)
);
CREATE TABLE "CommissionEarning" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "employeeId" TEXT,
  "ruleId" TEXT,
  "orderId" TEXT,
  "amount" DECIMAL(10,2),
  "status" "LedgerStatus" DEFAULT 'approved',
  "payslipId" TEXT,
  "createdAt" TIMESTAMP(3)
);
CREATE TABLE "CommissionReversal" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "commissionEarningId" TEXT,
  "orderId" TEXT,
  "amount" DECIMAL(10,2),
  "reason" TEXT,
  "refundedAmount" DECIMAL(10,2),
  "reversedById" TEXT,
  "reversedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3)
);
CREATE TABLE "CommissionRuleV2" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "employeeId" TEXT,
  "name" TEXT,
  "purpose" TEXT,
  "amountType" "CommissionAmountType",
  "amount" DECIMAL(10,2),
  "valueBasis" TEXT DEFAULT 'order_total',
  "minOrderAmount" DECIMAL(10,2),
  "capPerOrder" DECIMAL(10,2),
  "minimumCount" INTEGER,
  "thresholdPeriod" TEXT,
  "effectiveFrom" TIMESTAMP(3),
  "effectiveTo" TIMESTAMP(3),
  "isActive" BOOLEAN DEFAULT true,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3)
);
CREATE TABLE "CommissionLedgerV2" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "employeeId" TEXT,
  "orderId" TEXT,
  "ruleId" TEXT,
  "purpose" TEXT,
  "transitionId" TEXT,
  "actorEmployeeId" TEXT,
  "qualifiedAt" TIMESTAMP(3),
  "amountType" "CommissionAmountType",
  "ruleAmount" DECIMAL(10,2),
  "valueBasis" TEXT,
  "sourceAmount" DECIMAL(10,2),
  "amount" DECIMAL(10,2),
  "capApplied" BOOLEAN DEFAULT false,
  "minimumCount" INTEGER,
  "thresholdPeriod" TEXT,
  "countAtQualification" INTEGER,
  "periodKey" TEXT,
  "status" "LedgerStatus" DEFAULT 'approved',
  "payslipId" TEXT,
  "createdAt" TIMESTAMP(3)
);
CREATE TABLE "CommissionThresholdCounter" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "employeeId" TEXT,
  "purpose" TEXT,
  "periodKey" TEXT,
  "count" INTEGER DEFAULT 0,
  "lastQualifiedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3)
);
CREATE TABLE "OrderStatusTransition" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "orderId" TEXT,
  "fromStatus" TEXT,
  "toStatus" TEXT,
  "actorUserId" TEXT,
  "actorEmployeeId" TEXT,
  "actorType" TEXT DEFAULT 'staff',
  "isFirstForStatus" BOOLEAN DEFAULT false,
  "idempotencyKey" TEXT,
  "note" TEXT,
  "metadata" JSONB DEFAULT '{}'::jsonb,
  "occurredAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3)
);
CREATE TABLE "expense_categories" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "name" TEXT,
  "slug" TEXT,
  "description" TEXT,
  "icon" TEXT,
  "color" TEXT,
  "expenseKind" TEXT DEFAULT 'unclassified',
  "isActive" BOOLEAN DEFAULT true,
  "sortOrder" INTEGER DEFAULT 0,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  "accountId" TEXT
);
CREATE TABLE "Expense" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT,
  "description" TEXT,
  "categoryId" TEXT,
  "amount" DECIMAL(10,2),
  "taxAmount" DECIMAL(10,2) DEFAULT 0,
  "expenseDate" TIMESTAMP(3),
  "paymentMethod" TEXT,
  "paymentAccountId" TEXT,
  "journalEntryId" TEXT,
  "referenceNo" TEXT,
  "notes" TEXT,
  "receiptUrl" TEXT,
  "sourceType" TEXT,
  "sourceId" TEXT,
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "CommissionEarning_order_rule_key"
  ON "CommissionEarning" ("orderId", "ruleId");
CREATE UNIQUE INDEX "CommissionLedgerV2_order_purpose_unique"
  ON "CommissionLedgerV2" ("orderId", purpose);
CREATE UNIQUE INDEX "OrderStatusTransition_first_for_status_key"
  ON "OrderStatusTransition" (tenant_id, "orderId", "toStatus")
  WHERE "isFirstForStatus" = true;
CREATE UNIQUE INDEX "OrderStatusTransition_idempotency_key"
  ON "OrderStatusTransition" (tenant_id, "idempotencyKey")
  WHERE "idempotencyKey" IS NOT NULL;
CREATE UNIQUE INDEX "Expense_tenant_source_key"
  ON "Expense" (tenant_id, "sourceType", "sourceId");
CREATE UNIQUE INDEX "expense_categories_tenant_slug_key"
  ON expense_categories (tenant_id, slug);
ALTER TABLE "CommissionThresholdCounter"
  ADD CONSTRAINT "CommissionThresholdCounter_pkey"
  PRIMARY KEY ("employeeId", purpose, "periodKey");
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${TABLES.map((t) => `'${t}'`).join(',')}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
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
let repo: CommissionEngineDrizzleRepository;
let engineA: CommissionEngineService;
let legacyA: CommissionsService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const AT = new Date('2026-11-30T04:00:00.000Z'); // 10:00 Dhaka

const VOLATILE = new Set([
  'id',
  'tenant_id',
  'createdAt',
  'updatedAt',
  'reversedAt',
  'expenseDate',
  'transitionId',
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
      if (VOLATILE.has(k) || k === 'warnings' || k === 'ledgerId') continue;
      out[k] = normalized(v);
    }
    return out;
  }
  if (typeof value === 'string') {
    return value
      .replace(/-[ab]\b/g, '-X')
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
        'UUID',
      );
  }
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
        `INSERT INTO "${table}" (tenant_id, ${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')})`,
        [tenantId, ...cols.map((c) => row[c])],
      );
    }
  });
}

async function dump(tenantId: string): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const table of DUMP_TABLES) {
    const rows = await db.withTenant(tenantId, (tx) =>
      tx.query(
        `SELECT to_jsonb(t) AS j FROM "${table}" t WHERE tenant_id = $1`,
        [tenantId],
      ),
    );
    out[table] = rows
      .map((r) => normalized(r.j))
      .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
  }
  return out;
}

async function expectZeroDiffState(label: string): Promise<void> {
  assertZeroDiff(label, await dump(TENANT_A), await dump(TENANT_B));
}

const describeGolden =
  process.env.PACKET22D_GOLDEN === '1' ? describe : describe.skip;

describeGolden('packet22d commissions engine golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet22d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet22d',
    };
    db = new DatabaseService({ config });
    repo = new CommissionEngineDrizzleRepository(db);

    for (const [tenant, s] of [
      [TENANT_A, 'a'],
      [TENANT_B, 'b'],
    ] as const) {
      await seed(tenant, 'Employee', [
        { id: `emp-${s}`, betterAuthUserId: `ba-${s}`, employeeId: 'E-001' },
      ]);
      await seed(tenant, 'User', [
        {
          id: `prof-${s}`,
          firstName: 'Rahim',
          lastName: 'Khan',
          username: `rahim-${s}`,
          email: `rahim-${s}@example.com`,
          phoneNumber: '01000000000',
          betterAuthUserId: `ba-${s}`,
        },
      ]);
      await seed(tenant, 'OrderStatus', [
        { id: `st-confirmed-${s}`, name: 'Confirmed' },
        { id: `st-packed-${s}`, name: 'Packed' },
      ]);
      await seed(tenant, 'Order', [
        { id: `ord1-${s}`, displayId: 'ORD-1', statusId: `st-confirmed-${s}`, total: '1000.00', subtotal: '900.00' },
        { id: `ord2-${s}`, displayId: 'ORD-2', statusId: `st-confirmed-${s}`, total: '53.50', subtotal: '53.50' },
        { id: `ord3-${s}`, displayId: 'ORD-3', statusId: `st-confirmed-${s}`, total: '0.08', subtotal: '0.08' },
        { id: `ord4-${s}`, displayId: 'ORD-4', statusId: `st-packed-${s}`, total: '200.00', subtotal: '200.00' },
      ]);
      await seed(tenant, 'CommissionRuleV2', [
        {
          id: `r2-conf-${s}`, employeeId: `emp-${s}`, purpose: 'Confirmed',
          amountType: 'percent', amount: '5.00', valueBasis: 'order_total',
          capPerOrder: '40.00', isActive: true,
        },
        {
          id: `r2-pack-${s}`, employeeId: `emp-${s}`, purpose: 'Packed',
          amountType: 'fixed', amount: '10.00', valueBasis: 'order_total',
          minimumCount: 2, thresholdPeriod: 'daily', isActive: true,
        },
      ]);
      await seed(tenant, 'CommissionRule', [
        {
          id: `r1-pct-${s}`, employeeId: `emp-${s}`, triggerStatusId: null,
          amountType: 'percent', amount: '5.00', valueBasis: 'subtotal',
          isActive: true,
        },
        {
          id: `r1-fixed-${s}`, employeeId: `emp-${s}`,
          triggerStatusId: `st-confirmed-${s}`, amountType: 'fixed',
          amount: '7.00', valueBasis: 'order_total', isActive: true,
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
    const compensation = new CompensationExpenseService(prismaA);
    engineA = new CommissionEngineService(prismaA, compensation);
    legacyA = new CommissionsService(prismaA, compensation);
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('RLS forced; no-GUC sees 0; cross-tenant ids refused', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const forced = await client.query(
        `SELECT relname FROM pg_class WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
        [TABLES],
      );
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "CommissionLedgerV2"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
    await expect(repo.reverseEarning(TENANT_B, 'earn-a', { reason: 'x' })).rejects.toThrow(
      'Commission earning not found',
    );
    expect((await repo.processOrderCommissions(TENANT_B, 'ord1-a')).count).toBe(0);
  });

  it('engine percent+cap+expense zero-diff; replay exactly-once', async () => {
    const input = (s: string) => ({
      orderId: `ord1-${s}`,
      fromStatus: 'Pending',
      toStatus: 'Confirmed',
      actorUserId: `prof-${s}`,
      occurredAt: AT,
      idempotencyKey: `key1-${s}`,
    });
    const old = await engineA.recordTransition(input('a'));
    const fresh = await repo.recordTransition(TENANT_B, input('b'));
    expect(old.earned).toHaveLength(1);
    expect(old.earned[0].amount).toBe('40');
    assertZeroDiff('engine-confirmed', normalized(old), normalized(fresh));
    await expectZeroDiffState('engine-confirmed-state');

    // Idempotent replay: same key, no second transition/credit.
    const oldReplay = await engineA.recordTransition(input('a'));
    const freshReplay = await repo.recordTransition(TENANT_B, input('b'));
    assertZeroDiff('engine-replay', normalized(oldReplay), normalized(freshReplay));
    // New key, same status: non-first history row, no second credit.
    const oldSecond = await engineA.recordTransition({ ...input('a'), idempotencyKey: 'key2-a' });
    const freshSecond = await repo.recordTransition(TENANT_B, { ...input('b'), idempotencyKey: 'key2-b' });
    expect(oldSecond.isFirstForStatus).toBe(false);
    assertZeroDiff('engine-second', normalized(oldSecond), normalized(freshSecond));
    await expectZeroDiffState('engine-replay-state');
  });

  it('threshold counter: 1,2 skipped, 3rd earns; reconcile lowers', async () => {
    for (const ord of ['ord2', 'ord3', 'ord4']) {
      const input = (s: string) => ({
        orderId: `${ord}-${s}`,
        fromStatus: 'Confirmed',
        toStatus: 'Packed',
        actorUserId: `prof-${s}`,
        occurredAt: AT,
      });
      const old = await engineA.recordTransition(input('a'));
      const fresh = await repo.recordTransition(TENANT_B, input('b'));
      assertZeroDiff(`threshold-${ord}`, normalized(old), normalized(fresh));
    }
    await expectZeroDiffState('threshold-state');

    const oldBuckets = await engineA.reconcileThresholdCounters(
      'emp-a', 'Packed', 'daily', new Date('2026-12-31T00:00:00Z'),
    );
    const freshBuckets = await repo.reconcileThresholdCounters(
      TENANT_B, 'emp-b', 'Packed', 'daily', new Date('2026-12-31T00:00:00Z'),
    );
    expect(freshBuckets).toBe(oldBuckets);
    // Counter overwritten 3 -> 1 (ledger count) on BOTH paths: pinned.
    await expectZeroDiffState('reconcile-state');
  });

  it('legacy earning create zero-diff incl unrounded 0.004; replay once', async () => {
    for (const ord of ['ord1', 'ord3']) {
      const old = await legacyA.processOrderCommissions(`${ord}-a`);
      const fresh = await repo.processOrderCommissions(TENANT_B, `${ord}-b`);
      expect(fresh.count).toBe(old);
      expect(fresh.warnings).toEqual([]);
    }
    await expectZeroDiffState('legacy-earning-state');
    // Replay: count still reported, rows/expenses exactly once.
    expect(await legacyA.processOrderCommissions('ord1-a')).toBe(2);
    expect((await repo.processOrderCommissions(TENANT_B, 'ord1-b')).count).toBe(2);
    await expectZeroDiffState('legacy-earning-replay-state');
  });

  it('reversal proportional + idempotent + manual conflict zero-diff', async () => {
    const earningId = async (tenant: string, s: string) => {
      const rows = await db.withTenant(tenant, (tx) =>
        tx.query(
          `SELECT id FROM "CommissionEarning" WHERE tenant_id = $1 AND "orderId" = $2 AND "ruleId" = $3`,
          [tenant, `ord1-${s}`, `r1-pct-${s}`],
        ),
      );
      return rows[0].id as string;
    };
    const dto = (s: string) => ({
      orderId: `ord1-${s}`,
      reason: 'partial refund',
      refundedAmount: 250,
    });
    const old = await legacyA.reverseEarning(await earningId(TENANT_A, 'a'), dto('a'), 'prof-a');
    const fresh = await repo.reverseEarning(TENANT_B, await earningId(TENANT_B, 'b'), dto('b'), 'prof-b');
    expect(String(old.amount)).toBe('12.5');
    assertZeroDiff('reversal', normalized(old), normalized(fresh.reversal));
    await expectZeroDiffState('reversal-state');

    const oldAgain = await legacyA.reverseEarning(await earningId(TENANT_A, 'a'), dto('a'), 'prof-a');
    const freshAgain = await repo.reverseEarning(TENANT_B, await earningId(TENANT_B, 'b'), dto('b'), 'prof-b');
    expect(oldAgain.id).toBe(old.id);
    expect(freshAgain.reversal.id).toBe(fresh.reversal.id);

    // Manual reversal after order reversal succeeds (full amount),
    // second manual is the friendly 409 — both paths.
    const oldManual = await legacyA.reverseEarning(await earningId(TENANT_A, 'a'), { reason: 'manual' }, 'prof-a');
    const freshManual = await repo.reverseEarning(TENANT_B, await earningId(TENANT_B, 'b'), { reason: 'manual' }, 'prof-b');
    assertZeroDiff('reversal-manual', normalized(oldManual), normalized(freshManual.reversal));
    await expect(
      legacyA.reverseEarning(await earningId(TENANT_A, 'a'), { reason: 'manual' }, 'prof-a'),
    ).rejects.toThrow('This commission is already reversed');
    await expect(
      repo.reverseEarning(TENANT_B, await earningId(TENANT_B, 'b'), { reason: 'manual' }, 'prof-b'),
    ).rejects.toThrow('This commission is already reversed');
    await expectZeroDiffState('reversal-manual-state');
  });

  it('advisory lock held for tx duration; concurrent first-claim once', async () => {
    // Hold the trigger lock key in a manual tx; repo fallback
    // insert must block until commit (Prisma path: lock outside
    // tx, no blocking — documented divergence).
    const holder = new Client({ connectionString: golden.appUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_B]);
      await holder.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`${TENANT_B}:ord2-b:Delivered`],
      );
      let settled = false;
      const pending = repo
        .recordTransition(TENANT_B, {
          orderId: 'ord2-b',
          fromStatus: 'Packed',
          toStatus: 'Delivered',
          actorUserId: 'prof-b',
          occurredAt: AT,
        })
        .then((r) => {
          settled = true;
          return r;
        });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false);
      await holder.query('COMMIT');
      const outcome = await pending;
      expect(outcome.isFirstForStatus).toBe(true);
    } finally {
      await holder.end().catch(() => undefined);
    }

    const [one, two] = await Promise.all([
      repo.recordTransition(TENANT_B, {
        orderId: 'ord4-b', fromStatus: 'Packed', toStatus: 'Delivered',
        actorUserId: 'prof-b', occurredAt: AT, idempotencyKey: 'race-1',
      }),
      repo.recordTransition(TENANT_B, {
        orderId: 'ord4-b', fromStatus: 'Packed', toStatus: 'Delivered',
        actorUserId: 'prof-b', occurredAt: AT, idempotencyKey: 'race-2',
      }),
    ]);
    expect([one.isFirstForStatus, two.isFirstForStatus].sort()).toEqual([false, true]);
  });

  it('rollback: mid-closure failure leaves no partial legs (pinned)', async () => {
    await seed(TENANT_B, 'CommissionRuleV2', [
      {
        id: 'r2-overflow-b', employeeId: 'emp-b', purpose: 'Returned',
        amountType: 'percent', amount: '99999999.99',
        valueBasis: 'order_total', isActive: true,
      },
    ]);
    await expect(
      repo.recordTransition(TENANT_B, {
        orderId: 'ord1-b', fromStatus: 'Delivered', toStatus: 'Returned',
        actorUserId: 'prof-b', occurredAt: AT,
      }),
    ).rejects.toThrow();
    const rows = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT id FROM "OrderStatusTransition" WHERE tenant_id = $1 AND "toStatus" = 'Returned'`,
        [TENANT_B],
      ),
    );
    expect(rows).toHaveLength(0);
  });

  it('V2 update self-overlap bug preserved (packet20f pin)', async () => {
    const writes = new CommissionsDrizzleRepository(db);
    await expect(
      writes.updateRuleV2(TENANT_B, 'r2-conf-b', { amount: 6 }),
    ).rejects.toThrow(
      'This employee already has an active commission rule for that action.',
    );
  });
});
