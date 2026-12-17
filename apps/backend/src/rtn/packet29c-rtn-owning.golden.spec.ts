import { Client } from 'pg';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DatabaseService, type DatabaseConfig } from '../database';
import { bootGoldenDb, type GoldenDb } from '../../test/golden/embedded-pg';
import { RtnOwningDrizzleRepository } from './rtn-owning-drizzle.repository';

/**
 * Golden embedded-PG, packet29-C 'rtn.create' +
 * 'rtn.finalize-full-return' (DEC-22, flag OFF in prod):
 * repository whole-tx proof on real PostgreSQL + FORCE RLS.
 *  - 6 parallel creates: exactly 1 RTN, original Delivered
 *    once, exact totals, full-line hold released once.
 *  - 6 parallel full finalizes: 1 returned, 5 raced, stock
 *    restored exactly once, dispatch/order settled once.
 *  - cross-tenant create/finalize mutate nothing.
 * Run: PACKET29C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet29c-rtn-owning.golden --runInBand
 */
const describeGolden =
  process.env.PACKET29C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TC = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `'2026-11-30 10:00:00'::timestamp`;

const EXTRA_SCHEMA = `
DO $$ BEGIN CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','DELIVERED','PARTIAL','RETURN_PENDING','RETURNED','CANCELLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnType" AS ENUM ('FULL','PARTIAL','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnSource" AS ENUM ('STAFF','COURIER','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE "OrderStatus" (${TC}, id TEXT NOT NULL, name TEXT, color TEXT,
  "nextStatuses" JSONB, "isInitial" BOOLEAN, "isFinal" BOOLEAN,
  "sortOrder" INTEGER, "createdAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, id));
CREATE TABLE "Dispatch" (${TC}, id TEXT NOT NULL, "orderId" TEXT,
  courier TEXT, "consignmentId" TEXT, status "DispatchStatus",
  "deliveredAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, id));
CREATE TABLE "OrderStockCycle" (${TC}, id TEXT NOT NULL, "orderId" TEXT,
  status TEXT, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Return" (${TC}, id TEXT NOT NULL, "orderId" TEXT, "displayId" TEXT,
  type "ReturnType", status "ReturnStatus", items JSONB, reason TEXT,
  source "ReturnSource", courier TEXT, "createdBy" TEXT, "courierReturnId" TEXT,
  "courierStatus" TEXT, "stockReconciled" BOOLEAN, "stockReconciledAt" TIMESTAMP(3),
  "receivedAt" TIMESTAMP(3), "receivedById" TEXT, "refundId" TEXT,
  "exchangeOrderId" TEXT, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "SystemSetting" (${TC}, key TEXT NOT NULL, value TEXT,
  "updatedAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, key));
CREATE TABLE "InventoryLog" (${TC}, id TEXT NOT NULL, "productId" TEXT,
  "variantId" TEXT, "comboId" TEXT, quantity INTEGER, type TEXT, reason TEXT,
  "performedBy" TEXT, "createdAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, id));
CREATE TABLE "PhysicalReservationAllocation" (${TC}, id TEXT NOT NULL,
  "reservationId" TEXT, "physicalInventoryId" TEXT, "binLocationId" TEXT,
  quantity INTEGER, PRIMARY KEY (tenant_id, id));
CREATE TABLE "ComboComponentPhysicalReservationAllocation" (${TC}, id TEXT NOT NULL,
  "reservationId" TEXT, "physicalInventoryId" TEXT, "binLocationId" TEXT,
  quantity INTEGER, PRIMARY KEY (tenant_id, id));
CREATE TABLE "Combo" (${TC}, id TEXT NOT NULL, name TEXT, slug TEXT,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, id));
CREATE TABLE "ComboItem" (${TC}, id TEXT NOT NULL, "comboId" TEXT,
  "productId" TEXT, "variantId" TEXT, quantity INTEGER, price DECIMAL(10,2),
  "createdAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, id));
CREATE UNIQUE INDEX "Order_returnOfOrderId_open_key" ON "Order"("returnOfOrderId")
  WHERE "returnedAt" IS NULL AND "returnOfOrderId" IS NOT NULL;
CREATE UNIQUE INDEX "CostingLotRestoration_uniq" ON "CostingLotRestoration"("consumptionId", "returnReferenceId");
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['OrderStatus','Dispatch','OrderStockCycle','Return','SystemSetting','InventoryLog','PhysicalReservationAllocation','ComboComponentPhysicalReservationAllocation','Combo','ComboItem'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
`;

let golden: GoldenDb;
let db: DatabaseService;
let repo: RtnOwningDrizzleRepository;

async function seed(tenantId: string) {
  await db.withTenant(tenantId, async (tx) => {
    const q = (sql: string, params: unknown[] = []) =>
      tx.query(sql, [tenantId, ...params]);
    await q(`INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt")
             VALUES ($1, 'inventory_enabled', 'true', ${TS})`);
    for (const [id, name] of [
      ['st-partial', 'Partial'],
      ['st-rp', 'Return Pending'],
      ['st-delivered', 'Delivered'],
      ['st-returned', 'Returned'],
    ]) {
      await q(
        `INSERT INTO "OrderStatus" (tenant_id, id, name, "createdAt")
               VALUES ($1, $2, $3, ${TS})`,
        [id, name],
      );
    }
    await q(`INSERT INTO "Warehouse" (tenant_id, id, name, slug, type, "isActive", "createdAt", "updatedAt")
             VALUES ($1, 'wh1', 'Main', 'main', 'main', true, ${TS}, ${TS})`);
    for (const [id, stock, reserved] of [
      ['p1', 10, 0],
      ['p2', 5, 1],
      ['p3', 8, 2],
    ] as const) {
      await q(
        `INSERT INTO "Product" (tenant_id, id, name, slug, type, "basePrice",
                 "effectivePrice", stock, "availabilityMode", "manageStock",
                 "syncManagedStock", "reservedStock", "warehouseId", "isActive",
                 status, "createdAt", "updatedAt")
               VALUES ($1, $2, $2, $2, 'simple', 100, 100, $3,
                       'MANAGED_STOCK', true, false, $4, 'wh1', true,
                       'active', ${TS}, ${TS})`,
        [id, stock, reserved],
      );
    }
    // Partial original: item1 qty3 @33.33 deducted, item2 qty1 @10 reserved-only.
    await q(`INSERT INTO "Order" (tenant_id, id, "displayId", kind, "statusId",
               subtotal, "shippingCharge", discount, "discountType", total,
               timeline, "shippingAddress", "createdAt", "updatedAt")
             VALUES ($1, 'ord1', 'ORD-1', 'SALE', 'st-partial', 109.99, 60, 0,
                     'flat', 169.99, '[]'::jsonb, '{}'::jsonb, ${TS}, ${TS})`);
    await q(`INSERT INTO "OrderItem" (tenant_id, id, "orderId", "productId",
               quantity, price, "isManual", "managedStockReserved",
               "managedStockDeducted", "createdAt")
             VALUES ($1, 'item1', 'ord1', 'p1', 3, 33.33, false, true, true, ${TS}),
                    ($1, 'item2', 'ord1', 'p2', 1, 10, false, true, false, ${TS})`);
    // Full-return order: Return Pending, item3 qty2 deducted+consumed.
    await q(`INSERT INTO "Order" (tenant_id, id, "displayId", kind, "statusId",
               subtotal, "shippingCharge", discount, "discountType", total,
               timeline, "createdAt", "updatedAt")
             VALUES ($1, 'ord2', 'ORD-2', 'SALE', 'st-rp', 200, 0, 0,
                     'flat', 200, '[]'::jsonb, ${TS}, ${TS})`);
    await q(`INSERT INTO "OrderItem" (tenant_id, id, "orderId", "productId",
               quantity, price, "isManual", "managedStockReserved",
               "managedStockDeducted", "createdAt")
             VALUES ($1, 'item3', 'ord2', 'p3', 2, 100, false, true, true, ${TS})`);
    await q(`INSERT INTO "Dispatch" (tenant_id, id, "orderId", courier,
               "consignmentId", status, "createdAt", "updatedAt")
             VALUES ($1, 'd1', 'ord2', 'steadfast', 'C1', 'RETURN_PENDING', ${TS}, ${TS})`);
    await q(`INSERT INTO "OrderStockCycle" (tenant_id, id, "orderId", status, "createdAt", "updatedAt")
             VALUES ($1, 'cy2', 'ord2', 'ACTIVE', ${TS}, ${TS})`);
    await q(`INSERT INTO "PhysicalInventory" (tenant_id, id, "productId", "warehouseId",
               quantity, "reservedQuantity", "createdAt", "updatedAt")
             VALUES ($1, 'pi3', 'p3', 'wh1', 6, 2, ${TS}, ${TS})`);
    await q(`INSERT INTO "PhysicalReservation" (tenant_id, id, "orderId", "orderItemId",
               "cycleId", "productId", "warehouseId", quantity, status, "createdAt", "updatedAt")
             VALUES ($1, 'res3', 'ord2', 'item3', 'cy2', 'p3', 'wh1', 2, 'CONSUMED', ${TS}, ${TS})`);
    await q(`INSERT INTO "PhysicalReservationAllocation" (tenant_id, id, "reservationId",
               "physicalInventoryId", quantity)
             VALUES ($1, 'al3', 'res3', 'pi3', 2)`);
  });
}

const rows = (tenantId: string, sql: string) =>
  db.withTenant(tenantId, (tx) => tx.query(sql, [tenantId]));

describeGolden('packet29-C rtn owning golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet29c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(
        readFileSync(
          join(__dirname, '../../test/golden/packet10-stock-schema.sql'),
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
      applicationName: 'ecomate-golden-packet29c',
    };
    db = new DatabaseService({ config });
    repo = new RtnOwningDrizzleRepository(db);
    await seed(TENANT_A);
    await seed(TENANT_B);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('create: 6 parallel, exactly one RTN, exact totals, hold released once', async () => {
    const ctx = {
      originalOrderId: 'ord1',
      rtnDisplayId: 'RTN-1',
      lines: [
        { orderItemId: 'item1', quantity: 1 },
        { orderItemId: 'item2', quantity: 1 },
      ],
      adjustShipping: null,
      adjustDiscount: null,
      adjustDiscountType: null,
      deliverImmediately: true,
      reason: 'damaged box',
      actorEmail: 'a@b.c',
      nowIso: new Date().toISOString(),
    };
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => repo.createFromPartial(TENANT_A, ctx)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rtn = await rows(
      TENANT_A,
      `SELECT "displayId", kind::text AS kind, subtotal::text AS subtotal,
              total::text AS total, "statusId" FROM "Order"
       WHERE tenant_id = $1 AND "returnOfOrderId" = 'ord1'`,
    );
    expect(rtn).toEqual([
      {
        displayId: 'RTN-1',
        kind: 'RETURN',
        subtotal: '43.33',
        total: '43.33',
        statusId: 'st-rp',
      },
    ]);
    const original = await rows(
      TENANT_A,
      `SELECT "statusId", subtotal::text AS subtotal, total::text AS total,
              "revenueDateSource" FROM "Order"
       WHERE tenant_id = $1 AND id = 'ord1'`,
    );
    // Remaining 2*33.33=66.66 + shipping 60 = 126.66, Delivered + recognition.
    expect(original).toEqual([
      {
        statusId: 'st-delivered',
        subtotal: '66.66',
        total: '126.66',
        revenueDateSource: 'timeline',
      },
    ]);
    const items = await rows(
      TENANT_A,
      `SELECT "orderId", quantity FROM "OrderItem"
       WHERE tenant_id = $1 AND id IN ('item1','item2') ORDER BY id`,
    );
    expect(items).toEqual([{ orderId: 'ord1', quantity: 2 }]);
    const p2 = await rows(
      TENANT_A,
      `SELECT stock, "reservedStock" FROM "Product" WHERE tenant_id = $1 AND id = 'p2'`,
    );
    expect(p2).toEqual([{ stock: 5, reservedStock: 0 }]);
  });

  it('finalize full: 6 parallel, one returned, stock restored once', async () => {
    const ctx = {
      dispatchId: 'd1',
      expectedDispatchStatus: 'RETURN_PENDING',
      orderId: 'ord2',
      orderStatusName: 'Return Pending',
      consignmentId: 'C1',
      actorEmail: 'a@b.c',
    };
    const results = await Promise.all(
      Array.from({ length: 6 }, () => repo.finalizeFullReturn(TENANT_A, ctx)),
    );
    expect(results.filter((r) => !r.raced)).toHaveLength(1);
    expect(results.filter((r) => r.raced)).toHaveLength(5);
    const order = await rows(
      TENANT_A,
      `SELECT "statusId" FROM "Order" WHERE tenant_id = $1 AND id = 'ord2'`,
    );
    expect(order).toEqual([{ statusId: 'st-returned' }]);
    const dispatch = await rows(
      TENANT_A,
      `SELECT status::text AS status FROM "Dispatch" WHERE tenant_id = $1 AND id = 'd1'`,
    );
    expect(dispatch).toEqual([{ status: 'RETURNED' }]);
    const p3 = await rows(
      TENANT_A,
      `SELECT stock, "reservedStock" FROM "Product" WHERE tenant_id = $1 AND id = 'p3'`,
    );
    // Managed add exactly once: 8+2=10, reserved hold settled 2->0.
    expect(p3).toEqual([{ stock: 10, reservedStock: 0 }]);
    const pi = await rows(
      TENANT_A,
      `SELECT quantity, "reservedQuantity" FROM "PhysicalInventory"
       WHERE tenant_id = $1 AND id = 'pi3'`,
    );
    expect(pi[0].quantity).toBe(8);
  });

  it('isolation: A create/finalize never touched B rows', async () => {
    const bOriginal = await rows(
      TENANT_B,
      `SELECT "statusId" FROM "Order" WHERE tenant_id = $1 AND id = 'ord1'`,
    );
    expect(bOriginal).toEqual([{ statusId: 'st-partial' }]);
    const bDispatch = await rows(
      TENANT_B,
      `SELECT status::text AS status FROM "Dispatch" WHERE tenant_id = $1 AND id = 'd1'`,
    );
    expect(bDispatch).toEqual([{ status: 'RETURN_PENDING' }]);
    const bRtn = await rows(
      TENANT_B,
      `SELECT count(*)::text AS n FROM "Order"
       WHERE tenant_id = $1 AND "returnOfOrderId" = 'ord1'`,
    );
    expect(bRtn).toEqual([{ n: '0' }]);
    // Unknown dispatch id in-tenant: raced, zero mutation.
    const out = await repo.finalizeFullReturn(TENANT_B, {
      dispatchId: 'd-missing',
      expectedDispatchStatus: 'RETURN_PENDING',
      orderId: 'ord2',
      orderStatusName: 'Return Pending',
      consignmentId: 'C1',
      actorEmail: 'x@y.z',
    });
    expect(out.raced).toBe(true);
  });
});
