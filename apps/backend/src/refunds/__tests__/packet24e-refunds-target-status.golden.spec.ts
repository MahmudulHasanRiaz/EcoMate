import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '../../database/shared-types';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { RefundsService } from '../refunds.service';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden equivalence + isolation + concurrency + rollback,
 * packet24 batch E (DEC-22): 'refunds.create-target-status'
 * whole closure (non-Cancelled targetStatusId). Tenant A =
 * Prisma (flags off), tenant B = Drizzle (flag on, injected
 * registry), identical seeds/inputs, zero-diff refund view +
 * order status/paymentStatus/timeline + ledger rows.
 * PINNED divergences (asserted, not zero-diff): invalid target
 * throws before any write on Drizzle (Prisma commits the refund
 * then 400s post-commit); exact bignumber full-refund compare.
 * REFUSED legs not exercised on Drizzle: cancelToo and
 * targetStatusId=Cancelled (CancelReturnStockService release +
 * dispatch-cancel apply + external courier prepare), exchange
 * createFromOrder, order-stock-deduct, cancel-return-stock —
 * see census comments in those modules.
 *
 * Env-gated so the unit suite stays DB-free.
 * Run: PACKET24E_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet24e-refunds-target-status --runInBand
 */
const describeGolden =
  process.env.PACKET24E_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

const rls = (t: string) => `
ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${t}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "${t}"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "${t}" TO ecomate_app;`;

const TABLES = [
  'Account', 'OrderStatus', 'Order', 'PaymentGateway', 'Payment',
  'Refund', 'User', 'Dispatch',
];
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
CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED','PAYMENT_VERIFYING','VOID');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE');
CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee');
CREATE TYPE "CourierCancelMode" AS ENUM ('API','MANUAL');
CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','ASSIGNED_TO_RIDER','PICKUP_FAILED','ASSIGNED_TO_HUB','HOLD','DELIVERED','PARTIAL','RETURN_PENDING','RETURNED','CANCELLED');
CREATE TYPE "AcquisitionType" AS ENUM ('PAID','ORGANIC','UNKNOWN');
CREATE TYPE "MarketingChannel" AS ENUM ('FACEBOOK','MESSENGER','INSTAGRAM','INSTAGRAM_INBOX','TIKTOK','TIKTOK_INBOX','WHATSAPP','THREADS','OTHER');
CREATE TYPE "OrderSource" AS ENUM ('POS','ECOMMERCE','MANUAL');
CREATE TYPE "SalesChannel" AS ENUM ('CALL','FACEBOOK','INSTAGRAM','TIKTOK','MESSENGER','WHATSAPP','THREADS','WALK_IN','WEBSITE','OFFLINE','POS','OTHER');
CREATE TYPE "SalesChannelType" AS ENUM ('ONLINE','OFFLINE');
CREATE TYPE "SalesChannelV2" AS ENUM ('WEBSITE','MESSAGING','PHONE_CALL','POS');
CREATE TABLE "Account" (${TENANT_COL}, id TEXT PRIMARY KEY, code TEXT NOT NULL,
  name TEXT NOT NULL, type "AccountType" NOT NULL, "parentId" TEXT,
  description TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isGroup" BOOLEAN NOT NULL DEFAULT false,
  "isSystem" BOOLEAN NOT NULL DEFAULT false, "createdBy" TEXT, "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "OrderStatus" (${TENANT_COL}, id TEXT PRIMARY KEY, name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#6B7280', "nextStatuses" JSONB DEFAULT '[]'::jsonb,
  "isInitial" BOOLEAN NOT NULL DEFAULT false,
  "isFinal" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, name));
CREATE TABLE "Order" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "displayId" TEXT DEFAULT '',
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
  "statusId" TEXT DEFAULT '',
  "subtotal" DECIMAL(10,2) DEFAULT 0,
  "shippingCharge" DECIMAL(10,2) DEFAULT 0,
  "discount" DECIMAL(10,2) DEFAULT 0,
  "discountType" TEXT DEFAULT '',
  "autoDiscount" DECIMAL(10,2) DEFAULT 0,
  "autoDiscountBreakdown" JSONB,
  "total" DECIMAL(10,2) DEFAULT 0,
  "shippingAddress" JSONB,
  "billingAddress" JSONB,
  "customerNotes" TEXT,
  "officeNotes" TEXT,
  "courierService" "CourierService",
  "courierConsignmentId" TEXT,
  "courierTrackingCode" TEXT,
  "courierStatus" TEXT,
  "assignedToId" TEXT,
  "assignedAt" TIMESTAMP(3),
  "timeline" JSONB,
  "createdAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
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
  "customerCountry" TEXT,
  "paymentOptionType" "PaymentOptionType",
  "source" "OrderSource",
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
  "paymentProof" JSONB,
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
  "ingestFlags" TEXT[] DEFAULT '{}',
  "storeMetadata" JSONB);
CREATE TABLE "PaymentGateway" (${TENANT_COL}, id TEXT PRIMARY KEY,
  code TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
  "paymentOptionType" "PaymentOptionType" NOT NULL DEFAULT 'FULL_PAYMENT',
  enabled BOOLEAN NOT NULL DEFAULT true, mode TEXT NOT NULL DEFAULT 'personal',
  "phoneNumber" TEXT, "accountId" TEXT REFERENCES "Account"(id),
  credentials JSONB DEFAULT '{}'::jsonb, "sortOrder" INT NOT NULL DEFAULT 0,
  "staffAutoVerifiedOverride" BOOLEAN, "editAllowedOverride" BOOLEAN,
  "showOnStorefront" BOOLEAN NOT NULL DEFAULT true,
  "showOnAdmin" BOOLEAN NOT NULL DEFAULT true,
  "showOnPos" BOOLEAN NOT NULL DEFAULT true, "logoUrl" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE (tenant_id, code));
CREATE TABLE "Payment" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"(id) ON DELETE CASCADE,
  "gatewayCode" TEXT NOT NULL, "accountId" TEXT REFERENCES "Account"(id),
  amount DECIMAL(10,2) NOT NULL, "transactionId" TEXT,
  "providerPaymentId" TEXT, screenshot TEXT, account TEXT,
  "recordedBy" TEXT, "submittedBy" TEXT,
  "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status "PaymentStatus" NOT NULL DEFAULT 'PENDING',
  "verifiedBy" TEXT, "verifiedAt" TIMESTAMP(3),
  "verificationSource" TEXT, notes TEXT, "feeAmount" DECIMAL(10,2),
  "sourceOrderId" TEXT, "appliedCreditAmount" DECIMAL(10,2),
  "sourcePaymentId" TEXT, "journalEntryId" TEXT UNIQUE,
  "reversalJournalEntryId" TEXT UNIQUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "User" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL);
CREATE TABLE "Refund" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"(id) ON DELETE CASCADE,
  amount DECIMAL(10,2) NOT NULL, reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending', "processedBy" TEXT,
  "processedAt" TIMESTAMP(3), notes TEXT, method TEXT,
  "exchangeOrderId" TEXT, "sourcePaymentId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "Dispatch" (${TENANT_COL}, id TEXT PRIMARY KEY, "orderId" TEXT,
  courier "CourierService" NOT NULL, "courierInvoiceRef" TEXT,
  "consignmentId" TEXT, "trackingCode" TEXT, "trackingUrl" TEXT,
  status "DispatchStatus" NOT NULL DEFAULT 'DISPATCHED',
  "courierStatus" TEXT, "courierStatusAt" TIMESTAMP(3),
  "courierAmount" DECIMAL(10,2), "courierCancelRef" TEXT,
  "courierCancelAt" TIMESTAMP(3), "courierCancelResponse" JSONB,
  "courierCancelMode" "CourierCancelMode", "panelCancelConfirmedAt" TIMESTAMP(3),
  "panelCancelConfirmedBy" TEXT, "credentialSetId" TEXT,
  "courierStoreShopId" TEXT, "lastSyncedAt" TIMESTAMP(3),
  "handedOverAt" TIMESTAMP(3), "pickedUpAt" TIMESTAMP(3),
  "deliveredAt" TIMESTAMP(3), "productMapping" JSONB, notes TEXT,
  "flaggedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
${TABLES.map(rls).join('\n')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];

const STRIP = new Set([
  'tenantId', 'id', 'orderId', 'sourcePaymentId', 'exchangeOrderId',
  'createdAt', 'updatedAt', 'recordedAt', 'timestamp', 'statusId',
]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function norm(value: any): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return value.toISOString();
  if (Decimal.isDecimal(value)) return String(value);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (!STRIP.has(k)) out[k] = norm(v);
    }
    return out;
  }
  return value;
}

const REGISTRY = Object.fromEntries(
  [
    'refunds.reads', 'refunds.writes', 'refunds.create-approve',
    'refunds.create-target-status',
  ].map((k) => [k, { owner: 'drizzle-migration', description: 't', expiry: 't' }]),
);
function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'refunds.create-target-status',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 'golden' }, fn);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = (prisma: any, on: boolean) =>
  new RefundsService(
    prisma,
    {} as never,
    undefined,
    undefined,
    undefined,
    { tryPostRefundMirror: async () => undefined } as never,
    db as never,
    makeFlags(on),
  );

async function seed(tenant: string, s: string) {
  await db.withTenant(tenant, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    await q(
      `INSERT INTO "Account" (id, code, name, type, "createdAt", "updatedAt") VALUES ($1, 'cash', 'Cash', 'asset', $2, $2)`,
      [`acc-${s}`, W],
    );
    await q(
      `INSERT INTO "OrderStatus" (id, name, "createdAt") VALUES ($1, 'Delivered', $3), ($2, 'Returned', $3)`,
      [`st-del-${s}`, `st-ret-${s}`, W],
    );
    await q(
      `INSERT INTO "PaymentGateway" (id, code, name, type, "accountId", "createdAt", "updatedAt") VALUES ($1, 'bkash', 'bKash', 'manual', $2, $3, $3)`,
      [`gw-${s}`, `acc-${s}`, W],
    );
    // ord1: total 300, paid 300, prior approved refund 200 (method set,
    // counted via ledger mirror -200) -> outstanding 100.
    // ord2: total 500, paid 500, no prior refunds (concurrency/rollback).
    await q(
      `INSERT INTO "Order" (id, "displayId", "statusId", subtotal, total, timeline, "paymentStatus", "createdAt", "updatedAt") VALUES ($1, 'ORD-1', $2, 300, 300, '[]'::jsonb, 'PAID', $5, $5), ($3, 'ORD-2', $2, 500, 500, '[]'::jsonb, 'PAID', $5, $5), ($4, 'ORD-3', $2, 100, 100, '[]'::jsonb, 'PAID', $5, $5)`,
      [`ord1-${s}`, `st-del-${s}`, `ord2-${s}`, `ord3-${s}`, W],
    );
    await q(
      `INSERT INTO "Payment" (id, "orderId", "gatewayCode", "accountId", amount, account, status, "recordedAt", "createdAt") VALUES ($1, $2, 'bkash', $3, 300, 'bkash', 'PAID', $4, $4), ($5, $2, 'bkash', $3, -200, 'bkash', 'PAID', $4, $4), ($6, $7, 'bkash', $3, 500, 'bkash', 'PAID', $4, $4), ($8, $9, 'bkash', $3, 100, 'bkash', 'PAID', $4, $4)`,
      [
        `pay1-${s}`, `ord1-${s}`, `acc-${s}`, W, `pay1neg-${s}`,
        `pay2-${s}`, `ord2-${s}`, `pay3-${s}`, `ord3-${s}`,
      ],
    );
    await q(
      `INSERT INTO "Refund" (id, "orderId", amount, reason, status, method, "sourcePaymentId", "createdAt", "updatedAt") VALUES ($1, $2, 200, 'prior', 'approved', 'bkash', $3, $4, $4)`,
      [`ref-prior-${s}`, `ord1-${s}`, `pay1-${s}`, W],
    );
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function orderView(prisma: any, id: string) {
  const o = await prisma.order.findFirst({
    where: { id },
    select: { statusId: true, paymentStatus: true, timeline: true, total: true },
  });
  const payments = await prisma.payment.findMany({
    where: { orderId: id },
    orderBy: [{ amount: 'asc' }],
    select: {
      gatewayCode: true, amount: true, account: true, status: true,
      notes: true, recordedBy: true,
    },
  });
  const refunds = await prisma.refund.findMany({
    where: { orderId: id },
    orderBy: [{ amount: 'asc' }],
    select: { amount: true, reason: true, status: true, method: true },
  });
  return { order: norm(o), payments: norm(payments), refunds: norm(refunds) };
}

describeGolden('packet24E refunds.create-target-status golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet24e] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet24e',
    };
    db = new DatabaseService({ config });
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
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    await prismaB?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('posture: FORCE RLS; no-GUC raw read sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const forced = await client.query(
        `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'Refund'`,
      );
      expect(forced.rows[0].relforcerowsecurity).toBe(true);
      const none = await client.query(`SELECT count(*)::text AS n FROM "Refund"`);
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('target Returned, prior approved 200 + new pending 100: zero-diff, PARTIAL_REFUNDED both', async () => {
    const dto = (s: string) =>
      ({
        orderId: `ord1-${s}`,
        amount: 100,
        method: 'bkash',
        reason: 'damaged',
        targetStatusId: `st-ret-${s}`,
      }) as never;
    const viewB = await inTenant(TENANT_B, () =>
      svc(prismaB, true).create(dto('b'), 'user-1', 'staff@x.test'),
    );
    const viewA = await inTenant(TENANT_A, () =>
      svc(prismaA, false).create(dto('a'), 'user-1', 'staff@x.test'),
    );
    assertZeroDiff('refund view', norm(viewA), norm(viewB));
    const stateA = await orderView(prismaA, 'ord1-a');
    const stateB = await orderView(prismaB, 'ord1-b');
    assertZeroDiff('order+ledger state', stateA, stateB);
    expect((stateB.order as { paymentStatus: string }).paymentStatus).toBe(
      'PARTIAL_REFUNDED',
    );
  });

  it('isolation: cross-tenant order/target ids match nothing', async () => {
    await expect(
      inTenant(TENANT_B, () =>
        svc(prismaB, true).create(
          {
            orderId: 'ord2-a',
            amount: 10,
            method: 'bkash',
            reason: 'x',
            targetStatusId: 'st-ret-b',
          } as never,
          'user-1',
          'staff@x.test',
        ),
      ),
    ).rejects.toThrow('Order not found');
    await expect(
      inTenant(TENANT_B, () =>
        svc(prismaB, true).create(
          {
            orderId: 'ord2-b',
            amount: 10,
            method: 'bkash',
            reason: 'x',
            targetStatusId: 'st-ret-a',
          } as never,
          'user-1',
          'staff@x.test',
        ),
      ),
    ).rejects.toThrow('Invalid target status');
  });

  it('rollback: invalid target writes nothing on Drizzle (pinned divergence)', async () => {
    const before = await orderView(prismaB, 'ord2-b');
    await expect(
      inTenant(TENANT_B, () =>
        svc(prismaB, true).create(
          {
            orderId: 'ord2-b',
            amount: 10,
            method: 'bkash',
            reason: 'x',
            targetStatusId: 'st-missing-b',
          } as never,
          'user-1',
          'staff@x.test',
        ),
      ),
    ).rejects.toThrow('Invalid target status');
    assertZeroDiff('ord2-b unchanged', before, await orderView(prismaB, 'ord2-b'));
  });

  it('concurrency: two full refunds race, exactly one wins (order lock)', async () => {
    const attempt = () =>
      inTenant(TENANT_B, () =>
        svc(prismaB, true).create(
          {
            orderId: 'ord3-b',
            amount: 100,
            method: 'bkash',
            reason: 'race',
            targetStatusId: 'st-ret-b',
          } as never,
          'user-1',
          'staff@x.test',
        ),
      );
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const state = await orderView(prismaB, 'ord3-b');
    // one refund slice + one negative mirror only
    expect(state.refunds).toHaveLength(1);
    expect(state.payments).toHaveLength(2);
  });
});
