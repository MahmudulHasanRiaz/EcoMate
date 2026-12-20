import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '../../database/shared-types';
import { Client, Pool } from 'pg';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DispatchService } from '../dispatch.service';
import { CourierManagerService } from '../../courier-manager/courier-manager.service';
import { OrderStockDeductService } from '../../stock/order-stock-deduct.service';
import { CancelReturnStockService } from '../../stock/cancel-return-stock.service';
import { StockService } from '../../stock/stock.service';
import { StockRouterService } from '../../stock/stock-router.service';
import { CostingLotService } from '../../stock/costing-lot.service';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden twin-path + concurrency + isolation + rollback,
 * packet30 batch B (DEC-22): 'dispatch.create' +
 * 'dispatch.update-status' whole-tx closures. Tenant A =
 * Prisma (flags off, real stock/cancel-return services, real
 * getCollectableAmount via prototype), tenant B = SQL twin
 * (flags on, injected registry), identical seeds (MANAGED_STOCK
 * qty-2 reserved item, ACTIVE cycle, costing lot, partial
 * payment), zero-diff dispatch/order/stock/ledger state after
 * create + HANDED_OVER (strict deduct + order sync).
 * PINNED divergences asserted: parallel create serialises on
 * advisory lock (1 wins, losers duplicate-branch 23505, no
 * side effects), parallel updateStatus 1 claim wins.
 *
 * Env-gated so the unit suite stays DB-free.
 * Run: PACKET30B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet30b-dispatch-owning --runInBand
 */
const describeGolden =
  process.env.PACKET30B_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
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

const EXTRA_SCHEMA = `
DO $$ BEGIN CREATE TYPE "CourierCancelMode" AS ENUM ('API','MANUAL'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','ASSIGNED_TO_RIDER','PICKUP_FAILED','ASSIGNED_TO_HUB','HOLD','DELIVERED','PARTIAL','RETURN_PENDING','RETURNED','CANCELLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnType" AS ENUM ('FULL','PARTIAL','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnSource" AS ENUM ('STAFF','COURIER','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE "OrderStatus" (${TENANT_COL}, id TEXT NOT NULL,
  name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '#6B7280',
  "nextStatuses" JSONB DEFAULT '[]'::jsonb,
  "isInitial" BOOLEAN NOT NULL DEFAULT false,
  "isFinal" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, name));
CREATE TABLE "Payment" (${TENANT_COL}, id TEXT NOT NULL,
  "orderId" TEXT NOT NULL, "gatewayCode" TEXT NOT NULL,
  "accountId" TEXT, amount DECIMAL(10,2) NOT NULL,
  "transactionId" TEXT, "providerPaymentId" TEXT, screenshot TEXT,
  account TEXT, "recordedBy" TEXT, "submittedBy" TEXT,
  "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status "PaymentStatus" NOT NULL DEFAULT 'PENDING',
  "verifiedBy" TEXT, "verifiedAt" TIMESTAMP(3),
  "verificationSource" TEXT, notes TEXT, "feeAmount" DECIMAL(10,2),
  "sourceOrderId" TEXT, "appliedCreditAmount" DECIMAL(10,2),
  "sourcePaymentId" TEXT, "journalEntryId" TEXT,
  "reversalJournalEntryId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Dispatch" (${TENANT_COL}, id TEXT NOT NULL, "orderId" TEXT,
  courier "CourierService" NOT NULL, "courierInvoiceRef" TEXT,
  "consignmentId" TEXT, "trackingCode" TEXT, "trackingUrl" TEXT,
  status "DispatchStatus" NOT NULL DEFAULT 'DISPATCHED',
  "courierStatus" TEXT, "courierStatusAt" TIMESTAMP(3),
  "courierAmount" DECIMAL(10,2), "courierCancelRef" TEXT,
  "courierCancelAt" TIMESTAMP(3), "courierCancelResponse" JSONB,
  "courierCancelMode" "CourierCancelMode",
  "panelCancelConfirmedAt" TIMESTAMP(3),
  "panelCancelConfirmedBy" TEXT, "credentialSetId" TEXT,
  "courierStoreShopId" TEXT, "lastSyncedAt" TIMESTAMP(3),
  "handedOverAt" TIMESTAMP(3), "pickedUpAt" TIMESTAMP(3),
  "deliveredAt" TIMESTAMP(3), "productMapping" JSONB, notes TEXT,
  "flaggedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, courier, "consignmentId"));
CREATE TABLE "CourierDispatchLog" (${TENANT_COL}, id TEXT NOT NULL,
  "orderId" TEXT NOT NULL, courier TEXT NOT NULL, status TEXT NOT NULL,
  message TEXT, "requestPayload" JSONB, "responsePayload" JSONB,
  "consignmentId" TEXT, "trackingCode" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "OrderStockCycle" (${TENANT_COL}, id TEXT NOT NULL,
  "orderId" TEXT, status TEXT, "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, id));
CREATE TABLE "Return" (${TENANT_COL}, id TEXT NOT NULL, "orderId" TEXT,
  "displayId" TEXT, type "ReturnType", status "ReturnStatus",
  items JSONB, reason TEXT, source "ReturnSource", courier TEXT,
  "createdBy" TEXT, "courierReturnId" TEXT, "courierStatus" TEXT,
  "stockReconciled" BOOLEAN, "stockReconciledAt" TIMESTAMP(3),
  "receivedAt" TIMESTAMP(3), "receivedById" TEXT, "refundId" TEXT,
  "exchangeOrderId" TEXT, "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, id));
CREATE TABLE "SystemSetting" (${TENANT_COL}, key TEXT NOT NULL,
  value TEXT, "updatedAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, key));
CREATE TABLE "InventoryLog" (${TENANT_COL}, id TEXT NOT NULL,
  "productId" TEXT, "variantId" TEXT, "comboId" TEXT,
  quantity INTEGER, type TEXT, reason TEXT, "performedBy" TEXT,
  "createdAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, id));
CREATE TABLE "PhysicalReservationAllocation" (${TENANT_COL},
  id TEXT NOT NULL, "reservationId" TEXT,
  "physicalInventoryId" TEXT, "binLocationId" TEXT, quantity INTEGER,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "ComboComponentPhysicalReservationAllocation" (${TENANT_COL},
  id TEXT NOT NULL, "reservationId" TEXT,
  "physicalInventoryId" TEXT, "binLocationId" TEXT, quantity INTEGER,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Combo" (${TENANT_COL}, id TEXT NOT NULL, name TEXT,
  slug TEXT, description TEXT, "shortDesc" TEXT,
  "basePrice" DECIMAL(10,2), "salePrice" DECIMAL(10,2), image TEXT,
  images JSONB, "categoryId" TEXT, tags JSONB, "seoMeta" JSONB,
  "isFeatured" BOOLEAN, "isActive" BOOLEAN, "manageStock" BOOLEAN,
  stock INTEGER, "startDate" TIMESTAMP(3), "endDate" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  "reservedStock" INTEGER, "warehouseId" TEXT,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "ComboItem" (${TENANT_COL}, id TEXT NOT NULL,
  "comboId" TEXT, "productId" TEXT, "variantId" TEXT,
  quantity INTEGER, price DECIMAL(10,2), "createdAt" TIMESTAMP(3),
  PRIMARY KEY (tenant_id, id));
CREATE UNIQUE INDEX "CostingLotConsumption_uniq" ON "CostingLotConsumption"("referenceType", "referenceId", "costingLotId", type);
CREATE UNIQUE INDEX "PhysicalReservation_uniq" ON "PhysicalReservation"("orderItemId", "cycleId");
${[
  'OrderStatus', 'Payment', 'Dispatch', 'CourierDispatchLog',
  'OrderStockCycle', 'Return', 'SystemSetting', 'InventoryLog',
  'PhysicalReservationAllocation',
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
const ordersStub = {
  fireOrderStatusLifecycleEvent: async () => undefined,
  maybeConvertReferralForOrder: async () => undefined,
} as never;

const STRIP = new Set([
  'tenantId', 'id', 'orderId', 'createdAt', 'updatedAt',
  'handedOverAt', 'pickedUpAt', 'deliveredAt', 'timestamp',
  'statusId', 'productId', 'referenceId', 'cycleId',
]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function norm(value: any): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return 'DATE';
  if (Decimal.isDecimal(value)) return String(value);
  if (typeof value === 'string') {
    return value.replace(/-(a|b)(?=$|[^a-z0-9])/g, '-X');
  }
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
  ['dispatch.reads', 'dispatch.writes', 'dispatch.create', 'dispatch.update-status']
    .map((k) => [k, { owner: 'drizzle-migration', description: 't', expiry: 't' }]),
);
function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'dispatch.create,dispatch.update-status',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 'golden' }, fn);

// Real pure collectable helper without constructor deps.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const courierManager: any = Object.create(CourierManagerService.prototype);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeSvc(prisma: any, on: boolean) {
  const costing = new CostingLotService(prisma as never);
  const stock = new StockService(prisma as never, cacheStub, costing);
  const router = new StockRouterService(prisma as never);
  return new DispatchService(
    prisma,
    new OrderStockDeductService(prisma as never, stock, router),
    new CancelReturnStockService(
      prisma as never, stock, router, costing, cacheStub,
    ),
    {} as never,
    ordersStub,
    cacheStub,
    courierManager,
    undefined,
    undefined,
    db as never,
    makeFlags(on),
  );
}

async function seed(tenant: string, s: string) {
  await db.withTenant(tenant, async (tx) => {
    const q = (sql: string, params: unknown[] = []) =>
      tx.query(sql, [tenant, ...params]);
    for (const name of ['Confirmed', 'Shipping', 'Delivered', 'Return Pending', 'Cancelled']) {
      await q(
        `INSERT INTO "OrderStatus" (tenant_id, id, name, "createdAt") VALUES ($1, $2, $3, ${TS})`,
        [`st-${name.replace(' ', '')}-${s}`, name],
      );
    }
    await q(
      `INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt") VALUES ($1, 'inventory_enabled', 'true', ${TS})`,
    );
    await q(
      `INSERT INTO "Warehouse" (tenant_id, id, name, slug, type, "isActive", "createdAt", "updatedAt") VALUES ($1, $2, 'Main', 'main', 'main', true, ${TS}, ${TS})`,
      [`wh-${s}`],
    );
    // ord1: twin-path create+HANDED_OVER. ord2: concurrency (B).
    for (const n of [1, 2]) {
      await q(
        `INSERT INTO "Product" (tenant_id, id, name, slug, type, "basePrice", "effectivePrice", stock, "availabilityMode", "manageStock", "syncManagedStock", "reservedStock", "warehouseId", "isActive", status, "createdAt", "updatedAt") VALUES ($1, $2, $2, $2, 'simple', 100, 100, 10, 'MANAGED_STOCK', true, false, 2, $3, true, 'active', ${TS}, ${TS})`,
        [`p${n}-${s}`, `wh-${s}`],
      );
      await q(
        `INSERT INTO "Order" (tenant_id, id, "displayId", kind, "statusId", subtotal, total, timeline, "paymentStatus", "guestName", "guestPhone", "createdAt", "updatedAt") VALUES ($1, $2, $3, 'SALE', $4, 200, 200, '[]'::jsonb, 'PARTIAL_PAID', 'Guest', '01', ${TS}, ${TS})`,
        [`ord${n}-${s}`, `ORD-202611-000${n}`, `st-Confirmed-${s}`],
      );
      await q(
        `INSERT INTO "Payment" (tenant_id, id, "orderId", "gatewayCode", amount, status, "recordedAt", "createdAt") VALUES ($1, $2, $3, 'bkash', 50, 'PAID', ${TS}, ${TS})`,
        [`pay${n}-${s}`, `ord${n}-${s}`],
      );
      await q(
        `INSERT INTO "OrderItem" (tenant_id, id, "orderId", "productId", quantity, price, "isManual", "managedStockReserved", "managedStockDeducted", "createdAt") VALUES ($1, $2, $3, $4, 2, 100, false, true, false, ${TS})`,
        [`item${n}-${s}`, `ord${n}-${s}`, `p${n}-${s}`],
      );
      await q(
        `INSERT INTO "OrderStockCycle" (tenant_id, id, "orderId", status, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'ACTIVE', ${TS}, ${TS})`,
        [`cy${n}-${s}`, `ord${n}-${s}`],
      );
      await q(
        `INSERT INTO "PhysicalInventory" (tenant_id, id, "productId", "warehouseId", quantity, "reservedQuantity", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 10, 2, ${TS}, ${TS})`,
        [`pi${n}-${s}`, `p${n}-${s}`, `wh-${s}`],
      );
      await q(
        `INSERT INTO "PhysicalReservation" (tenant_id, id, "orderId", "orderItemId", "cycleId", "productId", "warehouseId", quantity, status, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, $7, 2, 'ACTIVE', ${TS}, ${TS})`,
        [`res${n}-${s}`, `ord${n}-${s}`, `item${n}-${s}`, `cy${n}-${s}`, `p${n}-${s}`, `wh-${s}`],
      );
      await q(
        `INSERT INTO "PhysicalReservationAllocation" (tenant_id, id, "reservationId", "physicalInventoryId", quantity) VALUES ($1, $2, $3, $4, 2)`,
        [`al${n}-${s}`, `res${n}-${s}`, `pi${n}-${s}`],
      );
      await q(
        `INSERT INTO "CostingLot" (tenant_id, id, "productId", "warehouseId", "lotNumber", "unitCost", "totalCost", quantity, "remainingQty", "receivedAt", "createdAt") VALUES ($1, $2, $3, $4, 'L1', 50, 500, 10, 10, ${TS}, ${TS})`,
        [`lot${n}-${s}`, `p${n}-${s}`, `wh-${s}`],
      );
    }
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function stateView(tenant: string, s: string, n: number) {
  return db.withTenant(tenant, async (tx) => {
    const one = async (sql: string) =>
      (await tx.query(sql, [tenant]))[0] ?? null;
    const many = (sql: string) => tx.query(sql, [tenant]);
    return norm({
      dispatch: await one(
        `SELECT status::text AS status, courier::text AS courier,
                "consignmentId", "trackingCode",
                "courierAmount"::text AS "courierAmount", notes,
                ("handedOverAt" IS NOT NULL) AS handed,
                ("pickedUpAt" IS NOT NULL) AS picked
         FROM "Dispatch" WHERE tenant_id = $1 AND "orderId" = 'ord${n}-${s}'`,
      ),
      order: await one(
        `SELECT os.name AS status, o."courierService"::text AS "courierService",
                o."courierConsignmentId", o."courierTrackingCode",
                o."shippingCost"::text AS "shippingCost",
                o."shippingCostSource", o.timeline
         FROM "Order" o LEFT JOIN "OrderStatus" os
           ON os.id = o."statusId" AND os.tenant_id = $1
         WHERE o.tenant_id = $1 AND o.id = 'ord${n}-${s}'`,
      ),
      product: await one(
        `SELECT stock, "reservedStock" FROM "Product"
         WHERE tenant_id = $1 AND id = 'p${n}-${s}'`,
      ),
      physical: await one(
        `SELECT quantity, "reservedQuantity" FROM "PhysicalInventory"
         WHERE tenant_id = $1 AND id = 'pi${n}-${s}'`,
      ),
      reservation: await one(
        `SELECT status FROM "PhysicalReservation"
         WHERE tenant_id = $1 AND id = 'res${n}-${s}'`,
      ),
      item: await one(
        `SELECT "managedStockDeducted" AS deducted,
                "costSnapshot"::text AS "costSnapshot", "costType"
         FROM "OrderItem" WHERE tenant_id = $1 AND id = 'item${n}-${s}'`,
      ),
      lot: await one(
        `SELECT "remainingQty" FROM "CostingLot"
         WHERE tenant_id = $1 AND id = 'lot${n}-${s}'`,
      ),
      managedLedger: await many(
        `SELECT quantity, direction::text AS direction,
                type::text AS type, note FROM "ManagedStockLedger"
         WHERE tenant_id = $1 AND "productId" = 'p${n}-${s}'
         ORDER BY type::text, quantity`,
      ),
      physicalLedger: await many(
        `SELECT quantity, direction::text AS direction, type, reason
         FROM "PhysicalInventoryLedger"
         WHERE tenant_id = $1 AND "productId" = 'p${n}-${s}'
         ORDER BY type, quantity`,
      ),
      consumptions: await many(
        `SELECT c.quantity, c."unitCost"::text AS "unitCost",
                c.type::text AS type, c."referenceType"
         FROM "CostingLotConsumption" c
         JOIN "CostingLot" l ON l.id = c."costingLotId"
           AND l.tenant_id = $1
         WHERE c.tenant_id = $1 AND l."productId" = 'p${n}-${s}'
         ORDER BY c.quantity`,
      ),
    });
  });
}

describeGolden('packet30B dispatch owning golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet30b] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet30b',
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
        `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'Dispatch'`,
      );
      expect(forced.rows[0].relforcerowsecurity).toBe(true);
      const none = await client.query(`SELECT count(*)::text AS n FROM "Dispatch"`);
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('create + HANDED_OVER strict deduct + sync: zero-diff', async () => {
    const dto = (s: string) =>
      ({
        orderId: `ord1-${s}`,
        courier: 'steadfast',
        consignmentId: 'SF-1',
        trackingCode: 'TRK-1',
        shippingCost: 60,
      }) as never;
    const createdB = await inTenant(TENANT_B, () =>
      makeSvc(prismaB, true).create(dto('b')),
    );
    const createdA = await inTenant(TENANT_A, () =>
      makeSvc(prismaA, false).create(dto('a')),
    );
    assertZeroDiff('create view', norm(createdA), norm(createdB));
    const updB = await inTenant(TENANT_B, () =>
      makeSvc(prismaB, true).updateStatus(
        (createdB as { id: string }).id, 'HANDED_OVER', 'user-1',
      ),
    );
    const updA = await inTenant(TENANT_A, () =>
      makeSvc(prismaA, false).updateStatus(
        (createdA as { id: string }).id, 'HANDED_OVER', 'user-1',
      ),
    );
    assertZeroDiff('updateStatus view', norm(updA), norm(updB));
    const stateA = await stateView(TENANT_A, 'a', 1);
    const stateB = await stateView(TENANT_B, 'b', 1);
    assertZeroDiff('dispatch+order+stock state', stateA, stateB);
    const b = stateB as {
      dispatch: { courierAmount: string; status: string };
      order: { status: string; shippingCost: string };
      product: { stock: number; reservedStock: number };
      item: { deducted: boolean; costSnapshot: string };
    };
    expect(b.dispatch.courierAmount).toBe('150.00');
    expect(b.dispatch.status).toBe('HANDED_OVER');
    expect(b.order.status).toBe('Shipping');
    expect(b.order.shippingCost).toBe('60.00');
    expect(b.product).toEqual({ stock: 8, reservedStock: 0 });
    expect(b.item.deducted).toBe(true);
    expect(b.item.costSnapshot).toBe('50.00');
  });

  it('duplicate create: unique violation, whole tx rolls back', async () => {
    const before = await stateView(TENANT_B, 'b', 1);
    await expect(
      inTenant(TENANT_B, () =>
        makeSvc(prismaB, true).create({
          orderId: 'ord1-b', courier: 'steadfast',
          consignmentId: 'SF-1', shippingCost: 999,
        } as never),
      ),
    ).rejects.toThrow();
    assertZeroDiff('ord1-b unchanged', before, await stateView(TENANT_B, 'b', 1));
    const logs = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT count(*)::text AS n FROM "CourierDispatchLog" WHERE tenant_id = $1`,
        [TENANT_B],
      ),
    );
    expect(logs[0].n).toBe('0');
  });

  it('isolation: cross-tenant create/updateStatus match nothing', async () => {
    await expect(
      inTenant(TENANT_B, () =>
        makeSvc(prismaB, true).create({
          orderId: 'ord1-a', courier: 'pathao', consignmentId: 'PX-9',
        } as never),
      ),
    ).rejects.toMatchObject({ code: 'P2003' });
    const aDispatch = await prismaA.dispatch.findFirst({
      where: { orderId: 'ord1-a' }, select: { id: true },
    });
    await expect(
      inTenant(TENANT_B, () =>
        makeSvc(prismaB, true).updateStatus(aDispatch.id, 'PICKED_UP', 'user-1'),
      ),
    ).rejects.toThrow('Dispatch not found');
  });

  it('concurrency: 6 parallel creates 1 wins; 6 parallel HANDED_OVER 1 claims, stock once', async () => {
    const createAttempt = () =>
      inTenant(TENANT_B, () =>
        makeSvc(prismaB, true).create({
          orderId: 'ord2-b', courier: 'steadfast', consignmentId: 'SF-2',
        } as never),
      );
    const creates = await Promise.allSettled(
      Array.from({ length: 6 }, createAttempt),
    );
    expect(creates.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(creates.filter((r) => r.status === 'rejected')).toHaveLength(5);
    const winner = creates.find(
      (r): r is PromiseFulfilledResult<never> => r.status === 'fulfilled',
    )!.value as { id: string };
    const updateAttempt = () =>
      inTenant(TENANT_B, () =>
        makeSvc(prismaB, true).updateStatus(winner.id, 'HANDED_OVER', 'user-1'),
      );
    const updates = await Promise.allSettled(
      Array.from({ length: 6 }, updateAttempt),
    );
    // Losers either return the claimed row unclaimed or hit the
    // transition guard on the fresh status — never deduct twice.
    expect(updates.filter((r) => r.status === 'fulfilled').length)
      .toBeGreaterThanOrEqual(1);
    const state = (await stateView(TENANT_B, 'b', 2)) as {
      dispatch: { status: string };
      product: { stock: number; reservedStock: number };
      physical: { quantity: number; reservedQuantity: number };
      reservation: { status: string };
    };
    expect(state.dispatch.status).toBe('HANDED_OVER');
    expect(state.product).toEqual({ stock: 8, reservedStock: 0 });
    expect(state.physical).toEqual({ quantity: 8, reservedQuantity: 0 });
    expect(state.reservation.status).toBe('CONSUMED');
    const count = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT count(*)::text AS n FROM "Dispatch"
         WHERE tenant_id = $1 AND "consignmentId" = 'SF-2'`,
        [TENANT_B],
      ),
    );
    expect(count[0].n).toBe('1');
  });
});
