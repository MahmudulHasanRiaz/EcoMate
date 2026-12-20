import { Client, Pool } from 'pg';
import { createThrowingPrismaFake, type FakePrismaClient } from '../../testing/fake-prisma-client';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { CancelReturnStockService } from '../cancel-return-stock.service';
import { StockService } from '../stock.service';
import { StockRouterService } from '../stock-router.service';
import { CostingLotService } from '../costing-lot.service';
import { CancelReturnStockDrizzleRepository } from '../cancel-return-stock-drizzle.repository';

/**
 * Golden twin-path, packet28-A 'orders.cancel-return-stock'
 * (DEC-22, flag OFF in prod): tenant A = real Prisma
 * CancelReturnStockService.restoreForOrder in a Prisma tx,
 * tenant B = SQL leaf via heal owning closure. Identical
 * seeds (same ids, tenant-scoped), zero-diff final state
 * except PINNED divergences asserted explicitly: order-row
 * lock + conditional claims (parallel dispatch-cancel one
 * wins, parallel trash one wins, stock restored once),
 * claim-first reservation status, costing ON CONFLICT,
 * in-tx inventory_enabled read, post-commit cache.
 *
 * Run: PACKET28A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet28a-cancel-return-stock.golden --runInBand
 */
const describeGolden =
  process.env.PACKET28A_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TC = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `'2026-11-30 10:00:00'::timestamp`;

const EXTRA_SCHEMA = `
DO $$ BEGIN CREATE TYPE "ReturnType" AS ENUM ('FULL','PARTIAL','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnSource" AS ENUM ('STAFF','COURIER','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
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
  description TEXT, "shortDesc" TEXT, "basePrice" DECIMAL(10,2),
  "salePrice" DECIMAL(10,2), image TEXT, images JSONB, "categoryId" TEXT,
  tags JSONB, "seoMeta" JSONB, "isFeatured" BOOLEAN, "isActive" BOOLEAN,
  "manageStock" BOOLEAN, stock INTEGER, "startDate" TIMESTAMP(3),
  "endDate" TIMESTAMP(3), "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  "reservedStock" INTEGER, "warehouseId" TEXT, PRIMARY KEY (tenant_id, id));
CREATE TABLE "ComboItem" (${TC}, id TEXT NOT NULL, "comboId" TEXT,
  "productId" TEXT, "variantId" TEXT, quantity INTEGER, price DECIMAL(10,2),
  "createdAt" TIMESTAMP(3), PRIMARY KEY (tenant_id, id));
CREATE UNIQUE INDEX "CostingLotConsumption_uniq" ON "CostingLotConsumption"("referenceType", "referenceId", "costingLotId", type);
CREATE UNIQUE INDEX "CostingLotRestoration_uniq" ON "CostingLotRestoration"("consumptionId", "returnReferenceId");
CREATE UNIQUE INDEX "PhysicalReservation_uniq" ON "PhysicalReservation"("orderItemId", "cycleId");
CREATE UNIQUE INDEX "ComboCompRes_uniq" ON "ComboComponentPhysicalReservation"("componentId", "cycleId");
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['OrderStockCycle','Return','SystemSetting','InventoryLog','PhysicalReservationAllocation','ComboComponentPhysicalReservationAllocation','Combo','ComboItem'] LOOP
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
let prismaA: FakePrismaClient;
let cancelA: CancelReturnStockService;
let repoB: CancelReturnStockDrizzleRepository;
const pools: Pool[] = [];
const cacheStub = { invalidateByPrefix: async () => undefined } as never;

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    const q = (sql: string, params: unknown[] = []) =>
      tx.query(sql, [tenantId, ...params]);
    await q(`INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt")
             VALUES ($1, 'inventory_enabled', 'true', ${TS})`);
    await q(`INSERT INTO "Warehouse" (tenant_id, id, name, slug, type, "isActive", "createdAt", "updatedAt")
             VALUES ($1, 'wh1${sfx}', 'Main', 'main', 'main', true, ${TS}, ${TS})`);
    const product = async (
      id: string, mode: string, manage: boolean, stock: number, reserved: number,
    ) =>
      q(
        `INSERT INTO "Product" (tenant_id, id, name, slug, type, "basePrice",
           "effectivePrice", stock, "availabilityMode", "manageStock",
           "syncManagedStock", "reservedStock", "warehouseId", "isActive",
           status, "createdAt", "updatedAt")
         VALUES ($1, $2, $2, $2, 'simple', 100, 100, $3, $4::"AvailabilityMode",
                 $5, false, $6, 'wh1${sfx}', true, 'active', ${TS}, ${TS})`,
        [id, stock, mode, manage, reserved],
      );
    await product(`p1${sfx}`, 'MANAGED_STOCK', true, 10, 3);
    await product(`p2${sfx}`, 'MANAGED_STOCK', true, 20, 4);
    await product(`p3${sfx}`, 'INVENTORY_CONTROLLED', false, 0, 0);
    await q(`INSERT INTO "Combo" (tenant_id, id, name, slug, "createdAt", "updatedAt")
             VALUES ($1, 'combo1${sfx}', 'Combo', 'combo1${sfx}', ${TS}, ${TS})`);
    await q(`INSERT INTO "Order" (tenant_id, id, "displayId", kind, "statusId",
               subtotal, total, timeline, "createdAt", "updatedAt")
             VALUES ($1, 'ord1${sfx}', 'ORD-1', 'SALE', 'st-shipping', 100, 100,
                     '[]'::jsonb, ${TS}, ${TS})`);
    const item = async (
      id: string, productId: string | null, comboId: string | null,
      qty: number, reserved: boolean, deducted: boolean,
    ) =>
      q(
        `INSERT INTO "OrderItem" (tenant_id, id, "orderId", "productId",
           "comboId", quantity, price, "isManual", "managedStockReserved",
           "managedStockDeducted", "createdAt")
         VALUES ($1, $2, 'ord1${sfx}', $3, $4, $5, 100, false, $6, $7, ${TS})`,
        [id, productId, comboId, qty, reserved, deducted],
      );
    await item(`item1${sfx}`, `p1${sfx}`, null, 5, true, true);
    await item(`item2${sfx}`, null, `combo1${sfx}`, 2, false, false);
    await item(`item3${sfx}`, `p3${sfx}`, null, 4, true, false);
    await q(`INSERT INTO "OrderItemComboComponent" (tenant_id, id, "orderItemId",
               "comboItemId", "productId", "unitQuantity", "totalQuantity",
               "managedStockReserved", "managedStockDeducted", "createdAt", "updatedAt")
             VALUES ($1, 'snap1${sfx}', 'item2${sfx}', 'ci1${sfx}', 'p2${sfx}', 2, 4, true, true, ${TS}, ${TS})`);
    await q(`INSERT INTO "OrderStockCycle" (tenant_id, id, "orderId", status, "createdAt", "updatedAt")
             VALUES ($1, 'cy1${sfx}', 'ord1${sfx}', 'ACTIVE', ${TS}, ${TS})`);
    const pi = async (id: string, productId: string, qty: number, reserved: number) =>
      q(
        `INSERT INTO "PhysicalInventory" (tenant_id, id, "productId", "warehouseId",
           quantity, "reservedQuantity", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, 'wh1${sfx}', $4, $5, ${TS}, ${TS})`,
        [id, productId, qty, reserved],
      );
    await pi(`pi1${sfx}`, `p1${sfx}`, 7, 3);
    await pi(`pi2${sfx}`, `p2${sfx}`, 16, 4);
    await pi(`pi3${sfx}`, `p3${sfx}`, 9, 4);
    await q(`INSERT INTO "PhysicalReservation" (tenant_id, id, "orderId", "orderItemId",
               "cycleId", "productId", "warehouseId", quantity, status, "createdAt", "updatedAt")
             VALUES ($1, 'res1${sfx}', 'ord1${sfx}', 'item1${sfx}', 'cy1${sfx}', 'p1${sfx}', 'wh1${sfx}', 5, 'CONSUMED', ${TS}, ${TS}),
                    ($1, 'res3${sfx}', 'ord1${sfx}', 'item3${sfx}', 'cy1${sfx}', 'p3${sfx}', 'wh1${sfx}', 4, 'ACTIVE', ${TS}, ${TS})`);
    await q(`INSERT INTO "PhysicalReservationAllocation" (tenant_id, id, "reservationId",
               "physicalInventoryId", quantity)
             VALUES ($1, 'al1${sfx}', 'res1${sfx}', 'pi1${sfx}', 5), ($1, 'al3${sfx}', 'res3${sfx}', 'pi3${sfx}', 4)`);
    await q(`INSERT INTO "ComboComponentPhysicalReservation" (tenant_id, id, "componentId",
               "orderId", "cycleId", "productId", "warehouseId", quantity, status, "createdAt", "updatedAt")
             VALUES ($1, 'res2${sfx}', 'snap1${sfx}', 'ord1${sfx}', 'cy1${sfx}', 'p2${sfx}', 'wh1${sfx}', 4, 'CONSUMED', ${TS}, ${TS})`);
    await q(`INSERT INTO "ComboComponentPhysicalReservationAllocation" (tenant_id, id,
               "reservationId", "physicalInventoryId", quantity)
             VALUES ($1, 'al2${sfx}', 'res2${sfx}', 'pi2${sfx}', 4)`);
    const lot = async (id: string, productId: string, unit: string, qty: number) =>
      q(
        `INSERT INTO "CostingLot" (tenant_id, id, "productId", "warehouseId",
           "lotNumber", "unitCost", "totalCost", quantity, "remainingQty",
           "receivedAt", "createdAt")
         VALUES ($1, $2, $3, 'wh1${sfx}', $2, $4::numeric, $5::numeric, $6, 0, ${TS}, ${TS})`,
        [id, productId, unit, String(Number(unit) * qty), qty],
      );
    await lot(`lot1${sfx}`, `p1${sfx}`, '10.50', 5);
    await lot(`lot2${sfx}`, `p2${sfx}`, '3.25', 4);
    await q(`INSERT INTO "CostingLotConsumption" (tenant_id, id, "costingLotId", type,
               quantity, "unitCost", "referenceType", "referenceId", "cycleId", "createdAt")
             VALUES ($1, 'cc1${sfx}', 'lot1${sfx}', 'FULFILLMENT', 5, 10.50, 'ORDER_ITEM', 'item1${sfx}', 'cy1${sfx}', ${TS}),
                    ($1, 'cc2${sfx}', 'lot2${sfx}', 'FULFILLMENT', 4, 3.25, 'COMBO_COMPONENT', 'snap1${sfx}', 'cy1${sfx}', ${TS})`);
    await q(`INSERT INTO "Return" (tenant_id, id, "orderId", "displayId", type, status,
               items, source, "stockReconciled", "createdAt", "updatedAt")
             VALUES ($1, 'ret1${sfx}', 'ord1${sfx}', 'RTN-1', 'PARTIAL', 'RESTOCKED',
                     $2::jsonb, 'STAFF', true, ${TS}, ${TS})`,
      [JSON.stringify([{ productId: `p1${sfx}`, quantity: 3, damagedQuantity: 1 }])]);
  });
}

const SNAP: Record<string, string> = {
  products: `SELECT id, "availabilityMode"::text AS mode, stock, "reservedStock" FROM "Product" WHERE tenant_id = $1 ORDER BY id`,
  items: `SELECT id, "managedStockReserved" AS r, "managedStockDeducted" AS d FROM "OrderItem" WHERE tenant_id = $1 ORDER BY id`,
  snaps: `SELECT id, "managedStockReserved" AS r, "managedStockDeducted" AS d FROM "OrderItemComboComponent" WHERE tenant_id = $1 ORDER BY id`,
  cycle: `SELECT id, status FROM "OrderStockCycle" WHERE tenant_id = $1 ORDER BY id`,
  physical: `SELECT id, quantity, "reservedQuantity" FROM "PhysicalInventory" WHERE tenant_id = $1 ORDER BY id`,
  reservations: `SELECT id, status FROM "PhysicalReservation" WHERE tenant_id = $1 ORDER BY id`,
  comboReservations: `SELECT id, status FROM "ComboComponentPhysicalReservation" WHERE tenant_id = $1 ORDER BY id`,
  lots: `SELECT id, "remainingQty", "unitCost"::text AS "unitCost" FROM "CostingLot" WHERE tenant_id = $1 ORDER BY id`,
  restorations: `SELECT "consumptionId", "returnReferenceId", quantity, "unitCost"::text AS "unitCost" FROM "CostingLotRestoration" WHERE tenant_id = $1 ORDER BY "consumptionId"`,
  managedLedger: `SELECT "productId", quantity, direction::text AS direction, type::text AS type, "stockBefore", "stockAfter", "reservedBefore", "reservedAfter", "referenceType"::text AS "referenceType", "referenceId", note, reason, "performedById" FROM "ManagedStockLedger" WHERE tenant_id = $1 ORDER BY "productId", type::text, quantity`,
  physicalLedger: `SELECT "productId", quantity, direction::text AS direction, "stockBefore", "stockAfter", "reservedBefore", "reservedAfter", type, reason, "performedBy" FROM "PhysicalInventoryLedger" WHERE tenant_id = $1 ORDER BY "productId", type`,
  inventoryLog: `SELECT "productId", quantity, type, reason, "performedBy" FROM "InventoryLog" WHERE tenant_id = $1 ORDER BY "productId", type, quantity`,
};

async function snap(tenantId: string, sql: string) {
  const rows = await db.withTenant(tenantId, (tx) => tx.query(sql, [tenantId]));
  // Tenant-suffixed ids (global uniques in prod schema):
  // ord1-a / cancel-ord1-b / reversal-cy1-a -> -X form.
  return rows.map((r) =>
    Object.fromEntries(
      Object.entries(r).map(([k, v]) => [
        k,
        typeof v === 'string'
          ? v.replace(/-(a|b)(?=$|[^a-z0-9])/g, '-X')
          : v,
      ]),
    ),
  );
}

describeGolden('packet28-A cancel-return-stock golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet28a] mode=${golden.mode} server=${golden.serverVersion}`);
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(
        readFileSync(join(__dirname, '../../../test/golden/packet10-stock-schema.sql'), 'utf8'),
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
      applicationName: 'ecomate-golden-packet28a',
    };
    db = new DatabaseService({ config });
    repoB = new CancelReturnStockDrizzleRepository(db);
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 4,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = createThrowingPrismaFake('packet28a-cancel-return-stock');
    const costingA = new CostingLotService(prismaA as never);
    const stockA = new StockService(prismaA as never, cacheStub, costingA);
    cancelA = new CancelReturnStockService(
      prismaA as never,
      stockA,
      new StockRouterService(prismaA as never),
      costingA,
      cacheStub,
    );
    await seed(TENANT_A, '-a');
    await seed(TENANT_B, '-b');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('zero-diff restoreForOrder: settled replay + combo + Q6 + costing', async () => {
    await (prismaA as never as { $transaction: (fn: (tx: never) => Promise<void>) => Promise<void> })
      .$transaction(async (tx) => {
        await cancelA.restoreForOrder({
          orderId: 'ord1-a',
          referencePrefix: 'cancel',
          performedBy: 'reconcile',
          tx,
        });
      });
    const pending = await repoB.healCancelledReturned(TENANT_B, {
      orderId: 'ord1-b',
      referencePrefix: 'cancel',
    });
    expect(pending).toBe(true);
    for (const [name, sql] of Object.entries(SNAP)) {
      assertZeroDiff(name, await snap(TENANT_A, sql), await snap(TENANT_B, sql));
    }
    const products = await snap(TENANT_B, SNAP.products);
    expect(products).toEqual([
      { id: 'p1-X', mode: 'MANAGED_STOCK', stock: 12, reservedStock: 1 },
      { id: 'p2-X', mode: 'MANAGED_STOCK', stock: 24, reservedStock: 0 },
      { id: 'p3-X', mode: 'INVENTORY_CONTROLLED', stock: 0, reservedStock: 0 },
    ]);
    // Second heal is a no-op (exactly-once steady state).
    const again = await repoB.healCancelledReturned(TENANT_B, {
      orderId: 'ord1-b',
      referencePrefix: 'cancel',
    });
    expect(again).toBe(false);
    for (const [name, sql] of Object.entries(SNAP)) {
      assertZeroDiff(name, await snap(TENANT_A, sql), await snap(TENANT_B, sql));
    }
  });

  it('concurrency: 6 parallel dispatch cancels, one wins, stock once', async () => {
    await db.withTenant(TENANT_B, async (tx) => {
      const q = (sql: string, params: unknown[] = []) =>
        tx.query(sql, [TENANT_B, ...params]);
      await q(`INSERT INTO "Product" (tenant_id, id, name, slug, type, "basePrice",
                 "effectivePrice", stock, "availabilityMode", "manageStock",
                 "syncManagedStock", "reservedStock", "warehouseId", "isActive",
                 status, "createdAt", "updatedAt")
               VALUES ($1, 'p9', 'p9', 'p9', 'simple', 100, 100, 5,
                       'MANAGED_STOCK', true, false, 2, 'wh1', true, 'active', ${TS}, ${TS})`);
      await q(`INSERT INTO "Order" (tenant_id, id, "displayId", kind, "statusId",
                 subtotal, total, timeline, "createdAt", "updatedAt")
               VALUES ($1, 'ord2', 'ORD-2', 'SALE', 'st-shipping', 100, 100,
                       '[]'::jsonb, ${TS}, ${TS})`);
      await q(`INSERT INTO "OrderItem" (tenant_id, id, "orderId", "productId",
                 quantity, price, "isManual", "managedStockReserved",
                 "managedStockDeducted", "createdAt")
               VALUES ($1, 'item9', 'ord2', 'p9', 2, 100, false, true, true, ${TS})`);
      await q(`INSERT INTO "OrderStockCycle" (tenant_id, id, "orderId", status, "createdAt", "updatedAt")
               VALUES ($1, 'cy2', 'ord2', 'ACTIVE', ${TS}, ${TS})`);
      await q(`INSERT INTO "PhysicalInventory" (tenant_id, id, "productId", "warehouseId",
                 quantity, "reservedQuantity", "createdAt", "updatedAt")
               VALUES ($1, 'pi9', 'p9', 'wh1', 3, 2, ${TS}, ${TS})`);
      await q(`INSERT INTO "PhysicalReservation" (tenant_id, id, "orderId", "orderItemId",
                 "cycleId", "productId", "warehouseId", quantity, status, "createdAt", "updatedAt")
               VALUES ($1, 'res9', 'ord2', 'item9', 'cy2', 'p9', 'wh1', 2, 'CONSUMED', ${TS}, ${TS})`);
      await q(`INSERT INTO "PhysicalReservationAllocation" (tenant_id, id, "reservationId",
                 "physicalInventoryId", quantity)
               VALUES ($1, 'al9', 'res9', 'pi9', 2)`);
    });
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        repoB.dispatchCancelOrder(TENANT_B, {
          orderId: 'ord2',
          statusId: 'st-cancelled',
          timeline: [{ status: 'Cancelled', note: 'Sync from dispatch (CANCELLED)' }],
          recognition: {},
          performedBy: 'system',
          actorType: 'system',
          note: 'Sync from dispatch (CANCELLED)',
        }),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const check = await db.withTenant(TENANT_B, async (tx) => {
      const p = await tx.query(
        `SELECT stock, "reservedStock" FROM "Product" WHERE tenant_id = $1 AND id = 'p9'`,
        [TENANT_B],
      );
      const pi = await tx.query(
        `SELECT quantity, "reservedQuantity" FROM "PhysicalInventory" WHERE tenant_id = $1 AND id = 'pi9'`,
        [TENANT_B],
      );
      const led = await tx.query(
        `SELECT count(*)::int AS n FROM "PhysicalInventoryLedger"
         WHERE tenant_id = $1 AND "productId" = 'p9' AND type = 'RESTORATION'`,
        [TENANT_B],
      );
      const cyc = await tx.query(
        `SELECT status FROM "OrderStockCycle" WHERE tenant_id = $1 AND id = 'cy2'`,
        [TENANT_B],
      );
      return { p: p[0], pi: pi[0], led: led[0].n, cyc: cyc[0].status };
    });
    expect(check).toEqual({
      p: { stock: 7, reservedStock: 0 },
      pi: { quantity: 5, reservedQuantity: 0 },
      led: 1,
      cyc: 'TERMINATED',
    });
  });

  it('concurrency: 4 parallel trash, one wins, stock once', async () => {
    await db.withTenant(TENANT_B, async (tx) => {
      const q = (sql: string, params: unknown[] = []) =>
        tx.query(sql, [TENANT_B, ...params]);
      await q(`INSERT INTO "Product" (tenant_id, id, name, slug, type, "basePrice",
                 "effectivePrice", stock, "availabilityMode", "manageStock",
                 "syncManagedStock", "reservedStock", "warehouseId", "isActive",
                 status, "createdAt", "updatedAt")
               VALUES ($1, 'p10', 'p10', 'p10', 'simple', 100, 100, 4,
                       'MANAGED_STOCK', true, false, 1, 'wh1', true, 'active', ${TS}, ${TS})`);
      await q(`INSERT INTO "Order" (tenant_id, id, "displayId", kind, "statusId",
                 subtotal, total, timeline, "createdAt", "updatedAt")
               VALUES ($1, 'ord3', 'ORD-3', 'SALE', 'st-pending', 100, 100,
                       '[]'::jsonb, ${TS}, ${TS})`);
      await q(`INSERT INTO "OrderItem" (tenant_id, id, "orderId", "productId",
                 quantity, price, "isManual", "managedStockReserved",
                 "managedStockDeducted", "createdAt")
               VALUES ($1, 'item10', 'ord3', 'p10', 1, 100, false, true, true, ${TS})`);
    });
    const settled = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        repoB.trashOrderCancelReturn(TENANT_B, {
          orderId: 'ord3',
          timeline: [{ type: 'trash', status: 'Pending' }],
          recognition: {},
          performedBy: 'staff1',
        }),
      ),
    );
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const rejected = settled.filter(
      (s): s is PromiseRejectedResult => s.status === 'rejected',
    );
    expect(rejected).toHaveLength(3);
    for (const r of rejected) {
      expect((r.reason as Error).message).toMatch(/already trashed/);
    }
    const p = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT stock, "reservedStock" FROM "Product" WHERE tenant_id = $1 AND id = 'p10'`,
        [TENANT_B],
      ),
    );
    expect(p[0]).toEqual({ stock: 5, reservedStock: 0 });
  });

  it('isolation: cross-tenant heal/dispatch no-op; no-GUC sees 0', async () => {
    await db.withTenant(TENANT_A, async (tx) => {
      await tx.query(
        `INSERT INTO "Order" (tenant_id, id, "displayId", kind, "statusId",
           subtotal, total, timeline, "createdAt", "updatedAt")
         VALUES ($1, 'ord-a-only', 'ORD-A', 'SALE', 'st-shipping', 100, 100,
                 '[]'::jsonb, ${TS}, ${TS})`,
        [TENANT_A],
      );
      await tx.query(
        `INSERT INTO "OrderItem" (tenant_id, id, "orderId", "productId",
           quantity, price, "isManual", "managedStockReserved",
           "managedStockDeducted", "createdAt")
         VALUES ($1, 'item-a-only', 'ord-a-only', 'p1-a', 1, 100, false, true, true, ${TS})`,
        [TENANT_A],
      );
    });
    const before = await snap(TENANT_A, SNAP.products);
    expect(
      await repoB.healCancelledReturned(TENANT_B, {
        orderId: 'ord-a-only',
        referencePrefix: 'cancel',
      }),
    ).toBe(false);
    expect(
      await repoB.dispatchCancelOrder(TENANT_B, {
        orderId: 'ord-a-only',
        statusId: 'st-cancelled',
        timeline: [],
        recognition: {},
        performedBy: 'system',
        actorType: 'system',
        note: 'x',
      }),
    ).toBe(false);
    assertZeroDiff('products-a-unchanged', before, await snap(TENANT_A, SNAP.products));
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const r = await client.query(`SELECT count(*)::int AS n FROM "Order"`);
      expect(r.rows[0].n).toBe(0);
    } finally {
      await client.end().catch(() => undefined);
    }
  });
});
