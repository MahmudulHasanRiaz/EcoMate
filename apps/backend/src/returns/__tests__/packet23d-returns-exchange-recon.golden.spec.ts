import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '../../database/shared-types';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ReturnsService } from '../returns.service';
import { ExchangeService } from '../../exchange/exchange.service';
import { ReconciliationApplyService } from '../../reconciliation/reconciliation-apply.service';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden equivalence + isolation, packet23 batch D (DEC-22):
 * 'returns.create-adjust' + 'returns.courier-upsert' +
 * 'exchange.display-id' + 'reconciliation.run-claim'.
 * Tenant A = Prisma (flag off), tenant B = Drizzle (flag on,
 * injected registry), identical seeds/inputs, zero-diff views +
 * final rows EXCEPT pinned exact-money divergence (shipping
 * adjustment 1.005: exact 1.01 vs float round2 1.00).
 * PINNED Prisma, not exercised on Drizzle: exchange
 * createFromOrder settlement (stock reserve/verify inseparable),
 * reconciliation per-row stock apply, return restock/damage.
 * Run: PACKET23D_GOLDEN=1 npx jest packet23d-returns-exchange-recon
 */
const describeGolden =
  process.env.PACKET23D_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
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
  'OrderStatus', 'Order', 'OrderItem', 'Product', 'Return',
  'ReturnCounter', 'OrderCounter', 'ReconciliationRun',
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
CREATE TYPE "ReturnType" AS ENUM ('FULL','PARTIAL','EXCHANGE');
CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED');
CREATE TYPE "ReturnSource" AS ENUM ('STAFF','COURIER','EXCHANGE');
CREATE TYPE "AcquisitionType" AS ENUM ('PAID','ORGANIC','UNKNOWN');
CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK','MANAGED_STOCK','INVENTORY_CONTROLLED');
CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee');
CREATE TYPE "MarketingChannel" AS ENUM ('FACEBOOK','MESSENGER','INSTAGRAM','INSTAGRAM_INBOX','TIKTOK','TIKTOK_INBOX','WHATSAPP','THREADS','OTHER');
CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE');
CREATE TYPE "OrderSource" AS ENUM ('POS','ECOMMERCE','MANUAL');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED','PAYMENT_VERIFYING','VOID');
CREATE TYPE "SalesChannel" AS ENUM ('CALL','FACEBOOK','INSTAGRAM','TIKTOK','MESSENGER','WHATSAPP','THREADS','WALK_IN','WEBSITE','OFFLINE','POS','OTHER');
CREATE TYPE "SalesChannelType" AS ENUM ('ONLINE','OFFLINE');
CREATE TYPE "SalesChannelV2" AS ENUM ('WEBSITE','MESSAGING','PHONE_CALL','POS');
CREATE TABLE "OrderStatus" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL DEFAULT '', "color" TEXT NOT NULL DEFAULT '', "nextStatuses" JSONB, "isInitial" BOOLEAN NOT NULL DEFAULT false, "isFinal" BOOLEAN NOT NULL DEFAULT false, "sortOrder" INT NOT NULL DEFAULT 0, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Order" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY, "displayId" TEXT NOT NULL DEFAULT '', "kind" "OrderKind" NOT NULL DEFAULT 'SALE', "returnOfOrderId" TEXT, "exchangeOfOrderId" TEXT, "exchangeScope" TEXT, "returnedAt" TIMESTAMP(3), "firstDeliveredAt" TIMESTAMP(3), "revenueDate" TIMESTAMP(3), "revenueDateSource" TEXT, "stockRestored" BOOLEAN NOT NULL DEFAULT false, "customerId" TEXT, "statusId" TEXT NOT NULL DEFAULT '', "subtotal" DECIMAL(10,2) NOT NULL DEFAULT 0, "shippingCharge" DECIMAL(10,2) NOT NULL DEFAULT 0, "discount" DECIMAL(10,2) NOT NULL DEFAULT 0, "discountType" TEXT NOT NULL DEFAULT '', "autoDiscount" DECIMAL(10,2) NOT NULL DEFAULT 0, "autoDiscountBreakdown" JSONB, "total" DECIMAL(10,2) NOT NULL DEFAULT 0, "shippingAddress" JSONB, "billingAddress" JSONB, "customerNotes" TEXT, "officeNotes" TEXT, "courierService" "CourierService", "courierConsignmentId" TEXT, "courierTrackingCode" TEXT, "courierStatus" TEXT, "assignedToId" TEXT, "assignedAt" TIMESTAMP(3), "timeline" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "guestName" TEXT, "guestPhone" TEXT, "secondaryPhone" TEXT, "customerEmail" TEXT, "customerPhone" TEXT, "customerFirstName" TEXT, "customerLastName" TEXT, "customerCity" TEXT, "customerState" TEXT, "customerZip" TEXT, "customerCountry" TEXT, "paymentOptionType" "PaymentOptionType", "source" "OrderSource", "salesChannel" "SalesChannel", "sourcePlatform" TEXT, "sourceType" TEXT, "sourceEntity" TEXT, "channel" "SalesChannelV2", "channelEntity" TEXT, "sourceSlug" TEXT, "acquisitionType" "AcquisitionType", "channelMappedAt" TIMESTAMP(3), "posSessionId" TEXT, "idempotencyKey" TEXT, "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PAYMENT_PENDING', "paymentProof" JSONB, "partialAmount" DECIMAL(10,2), "viewToken" TEXT, "trackingSessionId" TEXT, "selectedShippingOptionId" TEXT, "shippingChargeOverridden" BOOLEAN NOT NULL DEFAULT false, "shippingCost" DECIMAL(10,2), "shippingCostSource" TEXT, "trashedAt" TIMESTAMP(3), "exchangedCreditAmount" DECIMAL(10,2), "settlementStatus" TEXT, "settlementDelta" DECIMAL(10,2), "settlementSettledAt" TIMESTAMP(3), "ipAddress" TEXT, "userAgent" TEXT, "attribution" JSONB, "salesChannelType" "SalesChannelType", "showroomId" TEXT, "marketingChannel" "MarketingChannel", "storeId" TEXT, "externalOrderId" TEXT, "ingestFlags" TEXT[] NOT NULL DEFAULT '{}', "storeMetadata" JSONB, "commissionLedgerV2" TEXT[] NOT NULL DEFAULT '{}');
CREATE TABLE "OrderItem" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY, "orderId" TEXT NOT NULL DEFAULT '', "productId" TEXT, "variantId" TEXT, "comboId" TEXT, "comboSelection" JSONB, "customization" JSONB, "addonAmount" DECIMAL(10,2), "addonCostAmount" DECIMAL(10,2), "quantity" INT NOT NULL DEFAULT 0, "price" DECIMAL(10,2) NOT NULL DEFAULT 0, "costSnapshot" DECIMAL(10,2), "costType" TEXT, "isManual" BOOLEAN NOT NULL DEFAULT false, "manualName" TEXT, "skuSnapshot" TEXT, "managedStockReserved" BOOLEAN NOT NULL DEFAULT false, "managedStockDeducted" BOOLEAN NOT NULL DEFAULT false, "sourceWarehouseId" TEXT, "sourceOrderItemId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL DEFAULT '', "slug" TEXT NOT NULL DEFAULT '', "type" TEXT NOT NULL DEFAULT '', "description" TEXT, "shortDesc" TEXT, "basePrice" DECIMAL(10,2) NOT NULL DEFAULT 0, "salePrice" DECIMAL(10,2), "effectivePrice" DECIMAL(10,2) NOT NULL DEFAULT 0, "sku" TEXT, "stock" INT NOT NULL DEFAULT 0, "lowStockQty" INT, "weightGram" INT, "customizations" JSONB, "availabilityMode" "AvailabilityMode" NOT NULL DEFAULT 'ALWAYS_IN_STOCK', "standardCost" DECIMAL(10,2), "categoryId" TEXT, "tags" JSONB, "images" JSONB, "seoMeta" JSONB, "isFeatured" BOOLEAN NOT NULL DEFAULT false, "isActive" BOOLEAN NOT NULL DEFAULT false, "status" TEXT NOT NULL DEFAULT '', "manageStock" BOOLEAN NOT NULL DEFAULT false, "syncManagedStock" BOOLEAN NOT NULL DEFAULT false, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "brandId" TEXT, "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT, "defaultBinLocationId" TEXT, "sizeChartId" TEXT, "videoUrl" TEXT, "detailRows" JSONB, "descriptionSections" JSONB);
CREATE TABLE "Return" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, "orderId" TEXT NOT NULL,
  "displayId" TEXT NOT NULL, type "ReturnType" NOT NULL,
  status "ReturnStatus" NOT NULL DEFAULT 'REQUESTED', items JSONB NOT NULL DEFAULT '[]',
  reason TEXT, source "ReturnSource" NOT NULL, courier TEXT, "createdBy" TEXT,
  "courierReturnId" TEXT, "courierStatus" TEXT,
  "stockReconciled" BOOLEAN NOT NULL DEFAULT false,
  "stockReconciledAt" TIMESTAMP(3), "receivedAt" TIMESTAMP(3),
  "receivedById" TEXT, "refundId" TEXT, "exchangeOrderId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "displayId"));
CREATE TABLE "ReturnCounter" (
  ${TENANT_COL}, date TEXT NOT NULL, seq INT NOT NULL,
  PRIMARY KEY (tenant_id, date));
CREATE TABLE "OrderCounter" (
  ${TENANT_COL}, date TEXT NOT NULL, family TEXT NOT NULL DEFAULT 'ORD',
  seq INT NOT NULL, PRIMARY KEY (tenant_id, date, family));
CREATE TABLE "ReconciliationRun" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, "performedBy" TEXT NOT NULL, "backupId" TEXT,
  "appliedCount" INT NOT NULL DEFAULT 0, "skippedCount" INT NOT NULL DEFAULT 0,
  result JSONB, status TEXT NOT NULL DEFAULT 'RUNNING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3));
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
  'tenantId', 'id', 'orderId', 'statusId', 'productId', 'variantId',
  'createdAt', 'updatedAt', 'finishedAt', 'timestamp', 'runId',
]);
function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return value.toISOString();
  if (
    value !== null &&
    typeof value === 'object' &&
    Decimal.isDecimal(value)
  )
    return String(value);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!STRIP.has(k)) out[k] = norm(v);
    }
    return out;
  }
  return value;
}

const KEYS = [
  'returns.create-adjust', 'returns.courier-upsert',
  'exchange.display-id', 'reconciliation.run-claim',
];
const REGISTRY = Object.fromEntries(
  // reconciliation.writes registered (not enabled) so finishRun's
  // flag check is a known key; claim is the closure under test.
  [...KEYS, 'reconciliation.writes'].map((k) => [
    k, { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 'golden' }, fn);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const returnsSvc = (prisma: any, on: boolean) =>
  new ReturnsService(prisma, {} as never, undefined, db as never, makeFlags(on));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const exchangeSvc = (prisma: any, on: boolean) =>
  new ExchangeService(
    prisma, {} as never, { emit: () => {} } as never,
    { invalidateByPrefix: async () => {} } as never,
    returnsSvc(prisma, on), db as never, makeFlags(on),
  );
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const reconSvc = (prisma: any, on: boolean) =>
  new ReconciliationApplyService(
    prisma,
    {
      buildReport: async () => ({
        rows: [], counts: { R1: 0, R2: 0, R6: 0, R8: 0 }, checks: [],
      }),
    } as never,
    {} as never, {} as never, db as never, makeFlags(on),
  );

async function seed(tenant: string, s: string) {
  await db.withTenant(tenant, async (tx) => {
    for (const [id, name] of [
      [`st-ship-${s}`, 'Shipping'], [`st-del-${s}`, 'Delivered'],
      [`st-pend-${s}`, 'Pending'],
    ]) {
      await tx.query(
        `INSERT INTO "OrderStatus" (id, name) VALUES ($1, $2)`, [id, name],
      );
    }
    await tx.query(
      `INSERT INTO "Product" (id, name, slug, "basePrice") VALUES ($1, 'Widget', $2, 500)`,
      [`prod-${s}`, `widget-${s}`],
    );
    // [suffix, status, subtotal, shipping, discount, discountType, total, kind, exchangeOf]
    const orders: unknown[][] = [
      ['1', 'ship', 1000, 60, 100, 'flat', 960, 'SALE', null],
      ['2', 'ship', 999, 0, 10, 'percentage', 899.1, 'SALE', null],
      ['3', 'ship', 100, 0, 0, 'flat', 100, 'SALE', null],
      ['4', 'del', 500, 50, 0, 'flat', 550, 'SALE', null],
      ['5', 'del', 500, 50, 0, 'flat', 550, 'SALE', null],
      ['6', 'pend', 500, 50, 0, 'flat', 550, 'SALE', null],
      ['7', 'ship', 200, 0, 0, 'flat', 200, 'SALE', null],
      ['8', 'ship', 500, 50, 0, 'flat', 550, 'SALE', null],
      ['9', 'ship', 500, 50, 0, 'flat', 550, 'SALE', null],
      ['10', 'ship', 500, 50, 0, 'flat', 550, 'EXCHANGE', `ord8-${s}`],
      ['11', 'ship', 500, 50, 0, 'flat', 550, 'EXCHANGE', `missing-${s}`],
    ];
    for (const [n, st, sub, ship, disc, dt, tot, kind, exOf] of orders) {
      await tx.query(
        `INSERT INTO "Order" (id, "displayId", kind, "exchangeOfOrderId", ` +
          `"statusId", subtotal, "shippingCharge", discount, "discountType", ` +
          `total, timeline) VALUES ($1,$2,$3::"OrderKind",$4,$5,$6,$7,$8,$9,$10,'[]'::jsonb)`,
        [`ord${n}-${s}`, `ORD-${n}`, kind, exOf, `st-${st}-${s}`, sub, ship, disc, dt, tot],
      );
      await tx.query(
        `INSERT INTO "OrderItem" (id, "orderId", "productId", quantity, price) ` +
          `VALUES ($1, $2, $3, 3, 500)`,
        [`item${n}-${s}`, `ord${n}-${s}`, `prod-${s}`],
      );
    }
    await tx.query(
      `INSERT INTO "ReconciliationRun" (id, "performedBy", "backupId", status, "createdAt") ` +
        `VALUES ($1, 'boss', 'bk-old', 'RUNNING', (now() AT TIME ZONE 'UTC') - INTERVAL '2 hours')`,
      [`run-stale-${s}`],
    );
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function orderMoney(prisma: any, id: string) {
  const o = await prisma.order.findFirst({
    where: { id },
    select: {
      displayId: true, subtotal: true, shippingCharge: true,
      discount: true, discountType: true, total: true, timeline: true,
      status: { select: { name: true } },
    },
  });
  return norm(o);
}

describeGolden('packet23d returns/exchange/reconciliation money golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet23d] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet23d',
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
        `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'Return'`,
      );
      expect(forced.rows[0].relforcerowsecurity).toBe(true);
      const none = await client.query(`SELECT count(*)::text AS n FROM "Return"`);
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('partial flat adjustments + mark-delivered: zero-diff view+order', async () => {
    const dto = (s: string) => ({
      orderId: `ord1-${s}`, type: 'PARTIAL' as const,
      items: [{ productId: `prod-${s}`, quantity: 1 }],
      shippingAdjustment: 20, discountAdjustment: -30, reason: 'partial',
    });
    const viewB = await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).create(dto('b'), 'staff@x'));
    const viewA = await inTenant(TENANT_A, () =>
      returnsSvc(prismaA, false).create(dto('a'), 'staff@x'));
    assertZeroDiff('return view', norm(viewA), norm(viewB));
    assertZeroDiff('order money',
      await orderMoney(prismaA, 'ord1-a'), await orderMoney(prismaB, 'ord1-b'));
    const moneyB = await orderMoney(prismaB, 'ord1-b') as Record<string, unknown>;
    expect(moneyB.shippingCharge).toBe('80');
    expect(moneyB.discount).toBe('70');
    expect(moneyB.total).toBe('1010');
    expect((moneyB.status as { name: string }).name).toBe('Delivered');
  });

  it('partial percentage discount, mark-delivered off: zero-diff', async () => {
    const dto = (s: string) => ({
      orderId: `ord2-${s}`, type: 'PARTIAL' as const,
      items: [{ productId: `prod-${s}`, quantity: 1 }],
      discountAdjustment: 5, markOriginalDelivered: false,
    });
    const viewB = await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).create(dto('b'), 'staff@x'));
    const viewA = await inTenant(TENANT_A, () =>
      returnsSvc(prismaA, false).create(dto('a'), 'staff@x'));
    assertZeroDiff('return view', norm(viewA), norm(viewB));
    assertZeroDiff('order money',
      await orderMoney(prismaA, 'ord2-a'), await orderMoney(prismaB, 'ord2-b'));
    const moneyB = await orderMoney(prismaB, 'ord2-b') as Record<string, unknown>;
    expect(moneyB.discount).toBe('15');
    expect(moneyB.total).toBe('849.15');
    expect((moneyB.status as { name: string }).name).toBe('Shipping');
  });

  it('PINNED exact divergence: shippingAdj 1.005 exact 1.01 vs float 1.00', async () => {
    const dto = (s: string) => ({
      orderId: `ord3-${s}`, type: 'PARTIAL' as const,
      items: [{ productId: `prod-${s}`, quantity: 1 }],
      shippingAdjustment: 1.005,
    });
    await inTenant(TENANT_B, () => returnsSvc(prismaB, true).create(dto('b'), 'staff@x'));
    await inTenant(TENANT_A, () => returnsSvc(prismaA, false).create(dto('a'), 'staff@x'));
    const a = await orderMoney(prismaA, 'ord3-a') as Record<string, unknown>;
    const b = await orderMoney(prismaB, 'ord3-b') as Record<string, unknown>;
    expect(a.shippingCharge).toBe('1');
    expect(a.total).toBe('101');
    expect(b.shippingCharge).toBe('1.01');
    expect(b.total).toBe('101.01');
  });

  it('FULL create + EXCHANGE duplicate 409 + eligibility 400: zero-diff', async () => {
    const full = (s: string) => ({
      orderId: `ord4-${s}`, type: 'FULL' as const,
      items: [{ productId: `prod-${s}`, quantity: 3 }],
    });
    const viewB = await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).create(full('b'), 'staff@x'));
    const viewA = await inTenant(TENANT_A, () =>
      returnsSvc(prismaA, false).create(full('a'), 'staff@x'));
    assertZeroDiff('full view', norm(viewA), norm(viewB));

    const ex = (s: string) => ({
      orderId: `ord5-${s}`, type: 'EXCHANGE' as const, source: 'EXCHANGE' as const,
      items: [{ productId: `prod-${s}`, quantity: 1 }],
    });
    await inTenant(TENANT_B, () => returnsSvc(prismaB, true).create(ex('b'), 'staff@x'));
    await inTenant(TENANT_A, () => returnsSvc(prismaA, false).create(ex('a'), 'staff@x'));
    const errB = await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).create(ex('b'), 'staff@x')).catch((e: Error) => e);
    const errA = await inTenant(TENANT_A, () =>
      returnsSvc(prismaA, false).create(ex('a'), 'staff@x')).catch((e: Error) => e);
    expect((errB as Error).message).toBe((errA as Error).message);
    expect((errB as Error).message).toContain('Duplicate return request');

    const ineligible = (s: string) => ({
      orderId: `ord6-${s}`, type: 'FULL' as const,
      items: [{ productId: `prod-${s}`, quantity: 1 }],
    });
    const eB = await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).create(ineligible('b'))).catch((e: Error) => e);
    const eA = await inTenant(TENANT_A, () =>
      returnsSvc(prismaA, false).create(ineligible('a'))).catch((e: Error) => e);
    expect((eB as Error).message).toBe((eA as Error).message);
    expect((eB as Error).message).toContain('not eligible');
  });

  it('negative-total adjustment rejected, rollback zero-diff', async () => {
    const dto = (s: string) => ({
      orderId: `ord7-${s}`, type: 'PARTIAL' as const,
      items: [{ productId: `prod-${s}`, quantity: 1 }],
      discountAdjustment: 500,
    });
    const eB = await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).create(dto('b'))).catch((e: Error) => e);
    const eA = await inTenant(TENANT_A, () =>
      returnsSvc(prismaA, false).create(dto('a'))).catch((e: Error) => e);
    expect((eB as Error).message).toBe((eA as Error).message);
    assertZeroDiff('order untouched',
      await orderMoney(prismaA, 'ord7-a'), await orderMoney(prismaB, 'ord7-b'));
    expect(await prismaB.return.count({ where: { orderId: 'ord7-b' } })).toBe(0);
    expect(await prismaA.return.count({ where: { orderId: 'ord7-a' } })).toBe(0);
  });

  it('courier upsert create/link/partial-hold/exchange-redirect/orphan: zero-diff', async () => {
    const signal = (s: string) => ({
      orderId: `ord8-${s}`, courier: 'pathao',
      courierReturnId: 'CR-1', courierStatus: 'returning', reason: 'courier says',
    });
    const createdB = await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).upsertCourierReturn(signal('b')));
    const createdA = await inTenant(TENANT_A, () =>
      returnsSvc(prismaA, false).upsertCourierReturn(signal('a')));
    assertZeroDiff('courier created', norm(createdA), norm(createdB));

    const link = (s: string) => ({
      orderId: `ord8-${s}`, courier: 'steadfast',
      courierReturnId: 'CR-2', courierStatus: 'returned', reason: 'overwrite?',
    });
    const linkedB = await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).upsertCourierReturn(link('b')));
    const linkedA = await inTenant(TENANT_A, () =>
      returnsSvc(prismaA, false).upsertCourierReturn(link('a')));
    assertZeroDiff('courier linked', norm(linkedA), norm(linkedB));
    expect(linkedB.courier).toBe('pathao');
    expect(linkedB.courierReturnId).toBe('CR-1');
    expect(linkedB.courierStatus).toBe('returned');
    expect(linkedB.reason).toBe('courier says');

    const partial = (s: string) => ({
      orderId: `ord9-${s}`, courier: 'pathao', type: 'PARTIAL' as const,
      courierStatus: 'partial-return',
    });
    expect(await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).upsertCourierReturn(partial('b')))).toBeNull();
    expect(await inTenant(TENANT_A, () =>
      returnsSvc(prismaA, false).upsertCourierReturn(partial('a')))).toBeNull();

    // Exchange signal redirects to source ord8 and links existing leg.
    const exSignal = (s: string) => ({
      orderId: `ord10-${s}`, courier: 'pathao', courierStatus: 'ex-back',
    });
    const exB = await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).upsertCourierReturn(exSignal('b')));
    const exA = await inTenant(TENANT_A, () =>
      returnsSvc(prismaA, false).upsertCourierReturn(exSignal('a')));
    assertZeroDiff('exchange redirect link', norm(exA), norm(exB));
    expect(exB.orderId).toBe('ord8-b');

    const orphan = (s: string) => ({
      orderId: `ord11-${s}`, courier: 'pathao', courierStatus: 'back',
    });
    expect(await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).upsertCourierReturn(orphan('b')))).toBeNull();
    expect(await inTenant(TENANT_A, () =>
      returnsSvc(prismaA, false).upsertCourierReturn(orphan('a')))).toBeNull();
    expect(await prismaB.return.count()).toBe(await prismaA.return.count());
  });

  it('exchange display-id mint sequence: identical', async () => {
    const mint = (svc: ExchangeService) =>
      (svc as unknown as { deriveExchangeDisplayId(): Promise<string> })
        .deriveExchangeDisplayId();
    const b1 = await inTenant(TENANT_B, () => mint(exchangeSvc(prismaB, true)));
    const a1 = await inTenant(TENANT_A, () => mint(exchangeSvc(prismaA, false)));
    const b2 = await inTenant(TENANT_B, () => mint(exchangeSvc(prismaB, true)));
    const a2 = await inTenant(TENANT_A, () => mint(exchangeSvc(prismaA, false)));
    expect(b1).toBe(a1);
    expect(b2).toBe(a2);
    expect(b1).toMatch(/^Ex-\d{6}-0001$/);
    expect(b2).toMatch(/^Ex-\d{6}-0002$/);
  });

  it('reconciliation run-claim: stale swept, claim+finish zero-diff, fresh RUNNING conflicts', async () => {
    const input = { performedBy: 'boss', backupId: 'bk-1', confirmed: true, rowIds: [] };
    const resB = await inTenant(TENANT_B, () => reconSvc(prismaB, true).apply(input));
    const resA = await inTenant(TENANT_A, () => reconSvc(prismaA, false).apply(input));
    assertZeroDiff('apply result', norm(resA), norm(resB));
    const runs = async (prisma: never) =>
      norm(await (prisma as typeof prismaA).reconciliationRun.findMany({
        orderBy: { backupId: 'asc' },
        select: {
          performedBy: true, backupId: true, status: true,
          appliedCount: true, skippedCount: true,
        },
      }));
    assertZeroDiff('runs', await runs(prismaA), await runs(prismaB));

    for (const [tenant, s] of [[TENANT_A, 'a'], [TENANT_B, 'b']] as const) {
      await db.withTenant(tenant, async (tx) => {
        await tx.query(
          `INSERT INTO "ReconciliationRun" (id, "performedBy", "backupId", status, "createdAt") ` +
            `VALUES ($1, 'boss', 'bk-live', 'RUNNING', (now() AT TIME ZONE 'UTC'))`,
          [`run-live-${s}`],
        );
      });
    }
    const eB = await inTenant(TENANT_B, () =>
      reconSvc(prismaB, true).apply(input)).catch((e: Error) => e);
    const eA = await inTenant(TENANT_A, () =>
      reconSvc(prismaA, false).apply(input)).catch((e: Error) => e);
    expect((eB as Error).message).toBe((eA as Error).message);
    expect((eB as Error).message).toContain('already RUNNING');
  });

  it('isolation: cross-tenant create/upsert NotFound, A untouched', async () => {
    const before = norm(await prismaA.return.findMany({ orderBy: { displayId: 'asc' } }));
    const e1 = await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).create({
        orderId: 'ord1-a', type: 'FULL',
        items: [{ productId: 'prod-a', quantity: 1 }],
      })).catch((e: Error) => e);
    expect((e1 as Error).message).toContain('Order not found');
    const e2 = await inTenant(TENANT_B, () =>
      returnsSvc(prismaB, true).upsertCourierReturn({
        orderId: 'ord8-a', courier: 'pathao',
      })).catch((e: Error) => e);
    expect((e2 as Error).message).toContain('Order not found');
    assertZeroDiff('A untouched', before,
      norm(await prismaA.return.findMany({ orderBy: { displayId: 'asc' } })));
  });
});
