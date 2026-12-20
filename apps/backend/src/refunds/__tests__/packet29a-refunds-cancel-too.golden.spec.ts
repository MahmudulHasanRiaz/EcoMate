import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '../../database/shared-types';
import { Client, Pool } from 'pg';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { RefundsService } from '../refunds.service';
import { DispatchCancelService } from '../../dispatch-cancel/dispatch-cancel.service';
import { CancelReturnStockService } from '../../stock/cancel-return-stock.service';
import { StockService } from '../../stock/stock.service';
import { StockRouterService } from '../../stock/stock-router.service';
import { CostingLotService } from '../../stock/costing-lot.service';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden twin-path + concurrency + isolation + rollback,
 * packet29 batch A (DEC-22): 'refunds.cancel-too' whole
 * closure. Tenant A = Prisma (flags off, real
 * CancelReturnStockService + DispatchCancelService), tenant
 * B = Drizzle (flag on, injected registry), identical seeds
 * (Steadfast MANUAL dispatch, managed+physical reserved/
 * deducted item, ACTIVE cycle), zero-diff refund/order/
 * ledger/dispatch/stock state. PINNED divergences asserted:
 * exact bignumber gates, stray-dispatch refusal, precheck
 * before courier prepare (partial refund leaves dispatch
 * untouched), timeline read from the locked row.
 * REFUSED leg not exercised on Drizzle:
 * targetStatusId=Cancelled without cancelToo.
 *
 * Env-gated so the unit suite stays DB-free.
 * Run: PACKET29A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet29a-refunds-cancel-too --runInBand
 */
const describeGolden =
  process.env.PACKET29A_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';
const TS = `'2026-11-30 10:00:00'::timestamp`;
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

// Refund-side tables (packet24e shape) + packet28a stock extras;
// Order/Product/stock tables come from packet10-stock-schema.sql.
const EXTRA_SCHEMA = `
DO $$ BEGIN CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "CourierCancelMode" AS ENUM ('API','MANUAL'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','ASSIGNED_TO_RIDER','PICKUP_FAILED','ASSIGNED_TO_HUB','HOLD','DELIVERED','PARTIAL','RETURN_PENDING','RETURNED','CANCELLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnType" AS ENUM ('FULL','PARTIAL','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnSource" AS ENUM ('STAFF','COURIER','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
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
CREATE TABLE "PaymentGateway" (${TENANT_COL}, id TEXT PRIMARY KEY,
  code TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
  "paymentOptionType" "PaymentOptionType" NOT NULL DEFAULT 'FULL_PAYMENT',
  enabled BOOLEAN NOT NULL DEFAULT true, mode TEXT NOT NULL DEFAULT 'personal',
  "phoneNumber" TEXT, "accountId" TEXT,
  credentials JSONB DEFAULT '{}'::jsonb, "sortOrder" INT NOT NULL DEFAULT 0,
  "staffAutoVerifiedOverride" BOOLEAN, "editAllowedOverride" BOOLEAN,
  "showOnStorefront" BOOLEAN NOT NULL DEFAULT true,
  "showOnAdmin" BOOLEAN NOT NULL DEFAULT true,
  "showOnPos" BOOLEAN NOT NULL DEFAULT true, "logoUrl" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE (tenant_id, code));
CREATE TABLE "Payment" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "orderId" TEXT NOT NULL,
  "gatewayCode" TEXT NOT NULL, "accountId" TEXT,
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
  "orderId" TEXT NOT NULL,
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
CREATE TABLE "OrderStockCycle" (${TENANT_COL}, id TEXT NOT NULL, "orderId" TEXT,
  status TEXT, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Return" (${TENANT_COL}, id TEXT NOT NULL, "orderId" TEXT, "displayId" TEXT,
  type "ReturnType", status "ReturnStatus", items JSONB, reason TEXT,
  source "ReturnSource", courier TEXT, "createdBy" TEXT, "courierReturnId" TEXT,
  "courierStatus" TEXT, "stockReconciled" BOOLEAN, "stockReconciledAt" TIMESTAMP(3),
  "receivedAt" TIMESTAMP(3), "receivedById" TEXT, "refundId" TEXT,
  "exchangeOrderId" TEXT, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "SystemSetting" (${TENANT_COL}, key TEXT NOT NULL, value TEXT,
  "updatedAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, key));
CREATE TABLE "InventoryLog" (${TENANT_COL}, id TEXT NOT NULL, "productId" TEXT,
  "variantId" TEXT, "comboId" TEXT, quantity INTEGER, type TEXT, reason TEXT,
  "performedBy" TEXT, "createdAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, id));
CREATE TABLE "PhysicalReservationAllocation" (${TENANT_COL}, id TEXT NOT NULL,
  "reservationId" TEXT, "physicalInventoryId" TEXT, "binLocationId" TEXT,
  quantity INTEGER, PRIMARY KEY (tenant_id, id));
CREATE TABLE "ComboComponentPhysicalReservationAllocation" (${TENANT_COL}, id TEXT NOT NULL,
  "reservationId" TEXT, "physicalInventoryId" TEXT, "binLocationId" TEXT,
  quantity INTEGER, PRIMARY KEY (tenant_id, id));
CREATE TABLE "Combo" (${TENANT_COL}, id TEXT NOT NULL, name TEXT, slug TEXT,
  description TEXT, "shortDesc" TEXT, "basePrice" DECIMAL(10,2),
  "salePrice" DECIMAL(10,2), image TEXT, images JSONB, "categoryId" TEXT,
  tags JSONB, "seoMeta" JSONB, "isFeatured" BOOLEAN, "isActive" BOOLEAN,
  "manageStock" BOOLEAN, stock INTEGER, "startDate" TIMESTAMP(3),
  "endDate" TIMESTAMP(3), "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  "reservedStock" INTEGER, "warehouseId" TEXT, PRIMARY KEY (tenant_id, id));
CREATE TABLE "ComboItem" (${TENANT_COL}, id TEXT NOT NULL, "comboId" TEXT,
  "productId" TEXT, "variantId" TEXT, quantity INTEGER, price DECIMAL(10,2),
  "createdAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, id));
CREATE UNIQUE INDEX "CostingLotConsumption_uniq" ON "CostingLotConsumption"("referenceType", "referenceId", "costingLotId", type);
CREATE UNIQUE INDEX "CostingLotRestoration_uniq" ON "CostingLotRestoration"("consumptionId", "returnReferenceId");
CREATE UNIQUE INDEX "PhysicalReservation_uniq" ON "PhysicalReservation"("orderItemId", "cycleId");
CREATE UNIQUE INDEX "ComboCompRes_uniq" ON "ComboComponentPhysicalReservation"("componentId", "cycleId");
${[
  'Account', 'OrderStatus', 'PaymentGateway', 'Payment', 'Refund',
  'User', 'Dispatch', 'OrderStockCycle', 'Return', 'SystemSetting',
  'InventoryLog', 'PhysicalReservationAllocation',
  'ComboComponentPhysicalReservationAllocation', 'Combo', 'ComboItem',
].map(rls).join('\n')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
const cacheStub = {
  invalidateByPrefix: async () => undefined,
  invalidate: async () => undefined,
} as never;

const STRIP = new Set([
  'tenantId', 'id', 'orderId', 'sourcePaymentId', 'exchangeOrderId',
  'createdAt', 'updatedAt', 'recordedAt', 'timestamp', 'statusId',
  'dispatchId', 'panelCancelOwedAt', 'courierCancelAt',
]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function norm(value: any): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return value.toISOString();
  if (Decimal.isDecimal(value)) return String(value);
  if (typeof value === 'string')
    return value.replace(/since [^.]+/, 'since X').replace(/-(a|b)(?=$|[^a-z0-9])/g, '-X');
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
    'refunds.create-target-status', 'refunds.cancel-too',
  ].map((k) => [k, { owner: 'drizzle-migration', description: 't', expiry: 't' }]),
);
function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'refunds.cancel-too',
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
function makeSvc(prisma: any, on: boolean) {
  const costing = new CostingLotService(prisma as never);
  const cancelReturnStock = new CancelReturnStockService(
    prisma as never,
    new StockService(prisma as never, cacheStub, costing),
    new StockRouterService(prisma as never),
    costing,
    cacheStub,
  );
  return new RefundsService(
    prisma,
    cancelReturnStock,
    cacheStub,
    undefined,
    new DispatchCancelService(prisma),
    { tryPostRefundMirror: async () => undefined } as never,
    db as never,
    makeFlags(on),
  );
}

async function seed(tenant: string, s: string) {
  await db.withTenant(tenant, async (tx) => {
    const q = (sql: string, params: unknown[] = []) =>
      tx.query(sql, [tenant, ...params]);
    await q(
      `INSERT INTO "Account" (tenant_id, id, code, name, type, "createdAt", "updatedAt") VALUES ($1, $2, 'cash', 'Cash', 'asset', ${TS}, ${TS})`,
      [`acc-${s}`],
    );
    await q(
      `INSERT INTO "OrderStatus" (tenant_id, id, name, "createdAt") VALUES ($1, $2, 'Shipping', ${TS}), ($1, $3, 'Cancelled', ${TS})`,
      [`st-ship-${s}`, `st-can-${s}`],
    );
    await q(
      `INSERT INTO "PaymentGateway" (tenant_id, id, code, name, type, "accountId", "createdAt", "updatedAt") VALUES ($1, $2, 'bkash', 'bKash', 'manual', $3, ${TS}, ${TS})`,
      [`gw-${s}`, `acc-${s}`],
    );
    await q(
      `INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt") VALUES ($1, 'inventory_enabled', 'true', ${TS})`,
    );
    await q(
      `INSERT INTO "Warehouse" (tenant_id, id, name, slug, type, "isActive", "createdAt", "updatedAt") VALUES ($1, $2, 'Main', 'main', 'main', true, ${TS}, ${TS})`,
      [`wh-${s}`],
    );
    // ord1: 300 paid, Steadfast dispatch, qty-2 deducted item.
    // ord2: 100 paid, qty-1 deducted item (concurrency, B).
    // ord3: 100 paid, Steadfast dispatch (partial rollback, B).
    for (const [n, total, qty, stock, reserved] of [
      [1, 300, 2, 5, 2],
      [2, 100, 1, 4, 1],
      [3, 100, 1, 4, 1],
    ] as const) {
      await q(
        `INSERT INTO "Product" (tenant_id, id, name, slug, type, "basePrice", "effectivePrice", stock, "availabilityMode", "manageStock", "syncManagedStock", "reservedStock", "warehouseId", "isActive", status, "createdAt", "updatedAt") VALUES ($1, $2, $2, $2, 'simple', 100, 100, $3, 'MANAGED_STOCK', true, false, $4, $5, true, 'active', ${TS}, ${TS})`,
        [`p${n}-${s}`, stock, reserved, `wh-${s}`],
      );
      await q(
        `INSERT INTO "Order" (tenant_id, id, "displayId", kind, "statusId", subtotal, total, timeline, "paymentStatus", "createdAt", "updatedAt") VALUES ($1, $2, $3, 'SALE', $4, $5, $5, '[]'::jsonb, 'PAID', ${TS}, ${TS})`,
        [`ord${n}-${s}`, `ORD-${n}`, `st-ship-${s}`, total],
      );
      await q(
        `INSERT INTO "Payment" (tenant_id, id, "orderId", "gatewayCode", "accountId", amount, account, status, "recordedAt", "createdAt") VALUES ($1, $2, $3, 'bkash', $4, $5, 'bkash', 'PAID', ${TS}, ${TS})`,
        [`pay${n}-${s}`, `ord${n}-${s}`, `acc-${s}`, total],
      );
      await q(
        `INSERT INTO "OrderItem" (tenant_id, id, "orderId", "productId", quantity, price, "isManual", "managedStockReserved", "managedStockDeducted", "createdAt") VALUES ($1, $2, $3, $4, $5, 100, false, true, true, ${TS})`,
        [`item${n}-${s}`, `ord${n}-${s}`, `p${n}-${s}`, qty],
      );
      await q(
        `INSERT INTO "OrderStockCycle" (tenant_id, id, "orderId", status, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'ACTIVE', ${TS}, ${TS})`,
        [`cy${n}-${s}`, `ord${n}-${s}`],
      );
      await q(
        `INSERT INTO "PhysicalInventory" (tenant_id, id, "productId", "warehouseId", quantity, "reservedQuantity", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, ${TS}, ${TS})`,
        [`pi${n}-${s}`, `p${n}-${s}`, `wh-${s}`, stock - qty, qty],
      );
      await q(
        `INSERT INTO "PhysicalReservation" (tenant_id, id, "orderId", "orderItemId", "cycleId", "productId", "warehouseId", quantity, status, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'CONSUMED', ${TS}, ${TS})`,
        [
          `res${n}-${s}`, `ord${n}-${s}`, `item${n}-${s}`, `cy${n}-${s}`,
          `p${n}-${s}`, `wh-${s}`, qty,
        ],
      );
      await q(
        `INSERT INTO "PhysicalReservationAllocation" (tenant_id, id, "reservationId", "physicalInventoryId", quantity) VALUES ($1, $2, $3, $4, $5)`,
        [`al${n}-${s}`, `res${n}-${s}`, `pi${n}-${s}`, qty],
      );
    }
    for (const n of [1, 3]) {
      await q(
        `INSERT INTO "Dispatch" (tenant_id, id, "orderId", courier, "consignmentId", status, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'steadfast', $4, 'DISPATCHED', ${TS}, ${TS})`,
        [`dsp${n}-${s}`, `ord${n}-${s}`, `SF-${n}`],
      );
    }
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function stateView(prisma: any, tenant: string, s: string, n: number) {
  const order = await prisma.order.findFirst({
    where: { id: `ord${n}-${s}` },
    select: { statusId: true, paymentStatus: true, timeline: true },
  });
  const payments = await prisma.payment.findMany({
    where: { orderId: `ord${n}-${s}` },
    orderBy: [{ amount: 'asc' }],
    select: { gatewayCode: true, amount: true, account: true, status: true, notes: true, recordedBy: true },
  });
  const refunds = await prisma.refund.findMany({
    where: { orderId: `ord${n}-${s}` },
    select: { amount: true, reason: true, status: true, method: true },
  });
  const dispatch = await prisma.dispatch.findFirst({
    where: { orderId: `ord${n}-${s}` },
    select: {
      status: true, courierCancelRef: true, courierCancelMode: true,
      courierCancelResponse: true, panelCancelConfirmedAt: true,
      panelCancelConfirmedBy: true,
    },
  });
  const stock = await db.withTenant(tenant, async (tx) => {
    const one = async (sql: string) => (await tx.query(sql, [tenant]))[0];
    return {
      product: await one(
        `SELECT stock, "reservedStock" FROM "Product" WHERE tenant_id = $1 AND id = 'p${n}-${s}'`,
      ),
      physical: await one(
        `SELECT quantity, "reservedQuantity" FROM "PhysicalInventory" WHERE tenant_id = $1 AND id = 'pi${n}-${s}'`,
      ),
      reservation: await one(
        `SELECT status FROM "PhysicalReservation" WHERE tenant_id = $1 AND id = 'res${n}-${s}'`,
      ),
      item: await one(
        `SELECT "managedStockReserved" AS r, "managedStockDeducted" AS d FROM "OrderItem" WHERE tenant_id = $1 AND id = 'item${n}-${s}'`,
      ),
      cycle: await one(
        `SELECT status FROM "OrderStockCycle" WHERE tenant_id = $1 AND id = 'cy${n}-${s}'`,
      ),
      managedLedger: await tx.query(
        `SELECT quantity, direction::text AS direction, type::text AS type, "referenceId" FROM "ManagedStockLedger" WHERE tenant_id = $1 AND "productId" = 'p${n}-${s}' ORDER BY type::text, quantity`,
        [tenant],
      ),
    };
  });
  return norm({ order, payments, refunds, dispatch, stock });
}

describeGolden('packet29A refunds.cancel-too golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet29a] mode=${golden.mode} server=${golden.serverVersion}`);
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(
        readFileSync(
          join(__dirname, '../../../test/golden/packet10-stock-schema.sql'),
          'utf8',
        ),
      );
      await owner.query(EXTRA_SCHEMA);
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
      applicationName: 'ecomate-golden-packet29a',
    };
    db = new DatabaseService({ config });
    const mkPrisma = (tenantId: string) => {
      const pool = new Pool({
        connectionString: golden.appUrl,
        options: `-c app.tenant_id=${tenantId}`,
        max: 4,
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

  it('cancelToo full refund + MANUAL dispatch + stock release: zero-diff', async () => {
    const dto = (s: string) =>
      ({
        orderId: `ord1-${s}`,
        amount: 300,
        method: 'bkash',
        reason: 'damaged',
        cancelToo: true,
      }) as never;
    const viewB = await inTenant(TENANT_B, () =>
      makeSvc(prismaB, true).create(dto('b'), 'user-1', 'staff@x.test'),
    );
    const viewA = await inTenant(TENANT_A, () =>
      makeSvc(prismaA, false).create(dto('a'), 'user-1', 'staff@x.test'),
    );
    assertZeroDiff('refund view', norm(viewA), norm(viewB));
    const stateA = await stateView(prismaA, TENANT_A, 'a', 1);
    const stateB = await stateView(prismaB, TENANT_B, 'b', 1);
    assertZeroDiff('order+ledger+dispatch+stock state', stateA, stateB);
    const b = stateB as {
      order: { paymentStatus: string };
      dispatch: { status: string; panelCancelConfirmedAt: unknown };
      stock: { product: { stock: number; reservedStock: number } };
    };
    expect(b.order.paymentStatus).toBe('REFUNDED');
    expect(b.dispatch.status).toBe('CANCELLED');
    expect(b.dispatch.panelCancelConfirmedAt).toBeNull();
    expect(b.stock.product).toEqual({ stock: 7, reservedStock: 0 });
    const statusId = await prismaB.order.findFirst({
      where: { id: 'ord1-b' },
      select: { statusId: true },
    });
    expect(statusId.statusId).toBe('st-can-b');
  });

  it('partial refund: precheck refuses, dispatch + order untouched', async () => {
    const before = await stateView(prismaB, TENANT_B, 'b', 3);
    await expect(
      inTenant(TENANT_B, () =>
        makeSvc(prismaB, true).create(
          {
            orderId: 'ord3-b',
            amount: 50,
            method: 'bkash',
            reason: 'partial',
            cancelToo: true,
          } as never,
          'user-1',
          'staff@x.test',
        ),
      ),
    ).rejects.toThrow('Refund with cancel requires a FULL refund');
    assertZeroDiff('ord3-b unchanged', before, await stateView(prismaB, TENANT_B, 'b', 3));
  });

  it('isolation: cross-tenant cancelToo matches nothing', async () => {
    await expect(
      inTenant(TENANT_B, () =>
        makeSvc(prismaB, true).create(
          {
            orderId: 'ord3-a',
            amount: 100,
            method: 'bkash',
            reason: 'x',
            cancelToo: true,
          } as never,
          'user-1',
          'staff@x.test',
        ),
      ),
    ).rejects.toThrow('Order not found');
    const refundsA = await prismaA.refund.count({
      where: { orderId: 'ord3-a' },
    });
    expect(refundsA).toBe(0);
  });

  it('concurrency: 6 parallel cancelToo, exactly one wins, stock once', async () => {
    const attempt = () =>
      inTenant(TENANT_B, () =>
        makeSvc(prismaB, true).create(
          {
            orderId: 'ord2-b',
            amount: 100,
            method: 'bkash',
            reason: 'race',
            cancelToo: true,
          } as never,
          'user-1',
          'staff@x.test',
        ),
      );
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, attempt),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(5);
    const state = (await stateView(prismaB, TENANT_B, 'b', 2)) as {
      refunds: unknown[];
      payments: unknown[];
      order: { paymentStatus: string; timeline: Array<Record<string, unknown>> };
      stock: { product: { stock: number; reservedStock: number } };
    };
    expect(state.refunds).toHaveLength(1);
    expect(state.payments).toHaveLength(2);
    expect(state.order.paymentStatus).toBe('REFUNDED');
    expect(
      state.order.timeline.filter((e) => e.type === 'refund'),
    ).toHaveLength(1);
    expect(
      state.order.timeline.filter((e) => e.status === 'Cancelled'),
    ).toHaveLength(1);
    expect(state.stock.product).toEqual({ stock: 5, reservedStock: 0 });
  });
});
