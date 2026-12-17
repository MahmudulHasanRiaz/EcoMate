import { Client } from 'pg';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DatabaseService, type DatabaseConfig } from '../database';
import { bootGoldenDb, type GoldenDb } from '../../test/golden/embedded-pg';
import { RtnFinalizePartialDrizzleRepository } from './rtn-finalize-partial-drizzle.repository';

/**
 * Golden embedded-PG, packet30-A
 * 'rtn.finalize-partial-damage' (DEC-22, flag OFF in prod):
 * repository whole-tx proof on real PostgreSQL + FORCE RLS.
 *  - partial+damage: 6 parallel, exactly 1 returned, good
 *    units restored once (managed+physical+costing exact),
 *    damaged unit never restocked, Return row RESTOCKED.
 *  - full+damage: 6 parallel, exactly 1 returned, claim
 *    disarmed, cycle terminated, counters settled once.
 *  - partial no-damage: exact restore, no Return row.
 *  - honest failure: required physical leg impossible ->
 *    throw, whole tx rolled back (dispatch/RTN untouched).
 *  - cross-tenant finalize mutates nothing.
 * Run: PACKET30A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet30a-rtn-finalize-partial.golden --runInBand
 */
const describeGolden =
  process.env.PACKET30A_GOLDEN === '1' ? describe : describe.skip;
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
CREATE TABLE "ReturnCounter" (${TC}, date TEXT NOT NULL, seq INTEGER,
  PRIMARY KEY (tenant_id, date));
CREATE TABLE "UserProfile" (${TC}, id TEXT NOT NULL, email TEXT,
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
CREATE UNIQUE INDEX "CostingLotRestoration_uniq" ON "CostingLotRestoration"("consumptionId", "returnReferenceId");
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['OrderStatus','Dispatch','OrderStockCycle','Return','ReturnCounter','UserProfile','SystemSetting','InventoryLog','PhysicalReservationAllocation','ComboComponentPhysicalReservationAllocation','Combo','ComboItem'] LOOP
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
let repo: RtnFinalizePartialDrizzleRepository;

async function seed(tenantId: string) {
  await db.withTenant(tenantId, async (tx) => {
    const q = (sql: string, params: unknown[] = []) =>
      tx.query(sql, [tenantId, ...params]);
    await q(`INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt")
             VALUES ($1, 'inventory_enabled', 'true', ${TS})`);
    for (const [id, name] of [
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
    await q(`INSERT INTO "UserProfile" (tenant_id, id, email)
             VALUES ($1, 'user1', 'a@b.c')`);
    // p1 partial+damage, p2 partial clean, p3 full+damage,
    // p4 inventory-controlled honest-failure.
    for (const [id, stock, reserved, mode, manage] of [
      ['p1', 10, 2, 'MANAGED_STOCK', true],
      ['p2', 5, 0, 'MANAGED_STOCK', true],
      ['p3', 8, 2, 'MANAGED_STOCK', true],
      ['p4', 0, 0, 'INVENTORY_CONTROLLED', false],
    ] as const) {
      await q(
        `INSERT INTO "Product" (tenant_id, id, name, slug, type, "basePrice",
                 "effectivePrice", stock, "availabilityMode", "manageStock",
                 "syncManagedStock", "reservedStock", "warehouseId", "isActive",
                 status, "createdAt", "updatedAt")
               VALUES ($1, $2, $2, $2, 'simple', 100, 100, $3,
                       $5::"AvailabilityMode", $6, false, $4, 'wh1', true,
                       'active', ${TS}, ${TS})`,
        [id, stock, reserved, mode, manage],
      );
    }
    const order = (
      id: string,
      displayId: string,
      kind: string,
      statusId: string,
      returnOf: string | null,
    ) =>
      q(
        `INSERT INTO "Order" (tenant_id, id, "displayId", kind, "statusId",
                 "returnOfOrderId", "stockRestored", subtotal,
                 "shippingCharge", discount, "discountType", total,
                 timeline, "createdAt", "updatedAt")
               VALUES ($1, $2, $3, $4::"OrderKind", $5, $6, false,
                       200, 0, 0, 'flat', 200, '[]'::jsonb, ${TS}, ${TS})`,
        [id, displayId, kind, statusId, returnOf],
      );
    const item = (
      id: string,
      orderId: string,
      productId: string,
      qty: number,
      reserved: boolean,
      deducted: boolean,
      sourceItem: string | null,
    ) =>
      q(
        `INSERT INTO "OrderItem" (tenant_id, id, "orderId", "productId",
                 quantity, price, "isManual", "managedStockReserved",
                 "managedStockDeducted", "sourceOrderItemId", "createdAt")
               VALUES ($1, $2, $3, $4, $5, 100, false, $6, $7, $8, ${TS})`,
        [id, orderId, productId, qty, reserved, deducted, sourceItem],
      );
    const dispatch = (id: string, orderId: string, status: string) =>
      q(
        `INSERT INTO "Dispatch" (tenant_id, id, "orderId", courier,
                 "consignmentId", status, "createdAt", "updatedAt")
               VALUES ($1, $2, $3, 'steadfast', $4, $5::"DispatchStatus", ${TS}, ${TS})`,
        [id, orderId, `C-${id}`, status],
      );
    const cycle = (id: string, orderId: string) =>
      q(
        `INSERT INTO "OrderStockCycle" (tenant_id, id, "orderId", status, "createdAt", "updatedAt")
               VALUES ($1, $2, $3, 'ACTIVE', ${TS}, ${TS})`,
        [id, orderId],
      );
    const physical = async (
      piId: string,
      productId: string,
      qty: number,
      reservedQty: number,
      resId: string,
      orderId: string,
      itemId: string,
      cycleId: string,
      allocQty: number,
    ) => {
      await q(
        `INSERT INTO "PhysicalInventory" (tenant_id, id, "productId", "warehouseId",
                 quantity, "reservedQuantity", "createdAt", "updatedAt")
               VALUES ($1, $2, $3, 'wh1', $4, $5, ${TS}, ${TS})`,
        [piId, productId, qty, reservedQty],
      );
      await q(
        `INSERT INTO "PhysicalReservation" (tenant_id, id, "orderId", "orderItemId",
                 "cycleId", "productId", "warehouseId", quantity, status, "createdAt", "updatedAt")
               VALUES ($1, $2, $3, $4, $5, $6, 'wh1', $7, 'CONSUMED', ${TS}, ${TS})`,
        [resId, orderId, itemId, cycleId, productId, allocQty],
      );
      await q(
        `INSERT INTO "PhysicalReservationAllocation" (tenant_id, id, "reservationId",
                 "physicalInventoryId", quantity)
               VALUES ($1, $2, $3, $4, $5)`,
        [`al-${resId}`, resId, piId, allocQty],
      );
    };
    const costing = async (
      lotId: string,
      consId: string,
      productId: string,
      cycleId: string,
      refItem: string,
      unitCost: string,
    ) => {
      await q(
        `INSERT INTO "CostingLot" (tenant_id, id, "productId", "warehouseId",
                 "unitCost", quantity, "remainingQty", "createdAt")
               VALUES ($1, $2, $3, 'wh1', $4::numeric, 2, 0, ${TS})`,
        [lotId, productId, unitCost],
      );
      await q(
        `INSERT INTO "CostingLotConsumption" (tenant_id, id, "costingLotId",
                 type, quantity, "unitCost", "referenceType", "referenceId",
                 "cycleId", "createdAt")
               VALUES ($1, $2, $3, 'FULFILLMENT', 2, $4::numeric,
                       'ORDER_ITEM', $5, $6, ${TS})`,
        [consId, lotId, unitCost, refItem, cycleId],
      );
    };

    // Partial+damage: Delivered original + RTN qty2, damage 1.
    await order('ordP', 'ORD-P', 'SALE', 'st-delivered', null);
    await item('origP', 'ordP', 'p1', 2, true, true, null);
    await order('rtnP', 'RTN-P', 'RETURN', 'st-rp', 'ordP');
    await item('rtnItemP', 'rtnP', 'p1', 2, false, false, 'origP');
    await dispatch('dP', 'ordP', 'PARTIAL');
    await cycle('cyP', 'ordP');
    await physical('piP', 'p1', 6, 2, 'resP', 'ordP', 'origP', 'cyP', 2);
    await costing('lotP', 'consP', 'p1', 'cyP', 'origP', '33.33');

    // Partial clean: RTN qty1, no damage.
    await order('ordQ', 'ORD-Q', 'SALE', 'st-delivered', null);
    await item('origQ', 'ordQ', 'p2', 1, true, true, null);
    await order('rtnQ', 'RTN-Q', 'RETURN', 'st-rp', 'ordQ');
    await item('rtnItemQ', 'rtnQ', 'p2', 1, false, false, 'origQ');
    await dispatch('dQ', 'ordQ', 'PARTIAL');
    await cycle('cyQ', 'ordQ');
    await physical('piQ', 'p2', 4, 0, 'resQ', 'ordQ', 'origQ', 'cyQ', 1);

    // Full+damage: Return Pending qty2, damage 1.
    await order('ordF', 'ORD-F', 'SALE', 'st-rp', null);
    await item('itemF', 'ordF', 'p3', 2, true, true, null);
    await dispatch('dF', 'ordF', 'RETURN_PENDING');
    await cycle('cyF', 'ordF');
    await physical('piF', 'p3', 6, 2, 'resF', 'ordF', 'itemF', 'cyF', 2);
    await costing('lotF', 'consF', 'p3', 'cyF', 'itemF', '10.50');

    // Honest failure: consumption proves deduction, no reservation.
    await order('ordBad', 'ORD-BAD', 'SALE', 'st-delivered', null);
    await item('origBad', 'ordBad', 'p4', 1, false, false, null);
    await order('rtnBad', 'RTN-BAD', 'RETURN', 'st-rp', 'ordBad');
    await item('rtnItemBad', 'rtnBad', 'p4', 1, false, false, 'origBad');
    await dispatch('dBad', 'ordBad', 'PARTIAL');
    await cycle('cyBad', 'ordBad');
    await costing('lotBad', 'consBad', 'p4', 'cyBad', 'origBad', '5.00');
  });
}

const rows = (tenantId: string, sql: string) =>
  db.withTenant(tenantId, (tx) => tx.query(sql, [tenantId]));

describeGolden('packet30-A rtn finalize partial/damage golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet30a] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet30a',
    };
    db = new DatabaseService({ config });
    repo = new RtnFinalizePartialDrizzleRepository(db);
    await seed(TENANT_A);
    await seed(TENANT_B);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('partial+damage: 6 parallel, one returned, good restored once', async () => {
    const ctx = {
      mode: 'PARTIAL' as const,
      dispatchId: 'dP',
      expectedDispatchStatus: 'PARTIAL',
      orderId: 'ordP',
      orderStatusName: 'Delivered',
      rtnId: 'rtnP',
      consignmentId: 'C-dP',
      courier: 'steadfast',
      actorEmail: 'a@b.c',
      damageItems: [{ productId: 'p1', damagedQuantity: 1 }],
    };
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.finalizePartialDamage(TENANT_A, ctx),
      ),
    );
    expect(results.filter((r) => !r.raced)).toHaveLength(1);
    expect(results.filter((r) => r.raced)).toHaveLength(5);
    const winner = results.find((r) => !r.raced);
    expect(winner).toMatchObject({
      rtnDisplayId: 'RTN-P',
      rtnStatus: 'Returned',
      orderStatus: 'Delivered',
      restoredItems: [
        { productId: 'p1', variantId: null, quantity: 1, damagedQuantity: 1 },
      ],
    });
    // Managed add good-only once; RTN path releases no hold.
    expect(
      await rows(
        TENANT_A,
        `SELECT stock, "reservedStock" FROM "Product" WHERE tenant_id = $1 AND id = 'p1'`,
      ),
    ).toEqual([{ stock: 11, reservedStock: 2 }]);
    // Physical add good-only once into allocation warehouse.
    expect(
      await rows(
        TENANT_A,
        `SELECT quantity, "reservedQuantity" FROM "PhysicalInventory" WHERE tenant_id = $1 AND id = 'piP'`,
      ),
    ).toEqual([{ quantity: 7, reservedQuantity: 2 }]);
    const rtn = await rows(
      TENANT_A,
      `SELECT "statusId", "stockRestored", ("returnedAt" IS NOT NULL) AS "hasReturnedAt"
       FROM "Order" WHERE tenant_id = $1 AND id = 'rtnP'`,
    );
    expect(rtn).toEqual([
      { statusId: 'st-returned', stockRestored: true, hasReturnedAt: true },
    ]);
    // Damage Return row: PARTIAL/RESTOCKED/reconciled, exact split.
    const ret = await rows(
      TENANT_A,
      `SELECT type::text AS type, status::text AS status,
              "stockReconciled", "receivedById", items,
              ("displayId" LIKE 'RTN-%') AS "displayOk"
       FROM "Return" WHERE tenant_id = $1 AND "orderId" = 'ordP'`,
    );
    expect(ret).toHaveLength(1);
    expect(ret[0]).toMatchObject({
      type: 'PARTIAL',
      status: 'RESTOCKED',
      stockReconciled: true,
      receivedById: 'user1',
      displayOk: true,
    });
    expect(ret[0].items).toEqual([
      expect.objectContaining({
        productId: 'p1',
        quantity: 2,
        damagedQuantity: 1,
        damageLog: [expect.objectContaining({ qty: 1, phase: 'receive' })],
      }),
    ]);
    // Costing: good unit only, exact unitCost.
    expect(
      await rows(
        TENANT_A,
        `SELECT quantity, "unitCost"::text AS "unitCost", "returnReferenceId"
         FROM "CostingLotRestoration" WHERE tenant_id = $1 AND "consumptionId" = 'consP'`,
      ),
    ).toEqual([
      { quantity: 1, unitCost: '33.33', returnReferenceId: 'rtn-rtnP' },
    ]);
    expect(
      await rows(
        TENANT_A,
        `SELECT "remainingQty" FROM "CostingLot" WHERE tenant_id = $1 AND id = 'lotP'`,
      ),
    ).toEqual([{ remainingQty: 1 }]);
  });

  it('full+damage: 6 parallel, one returned, claim disarmed once', async () => {
    const ctx = {
      mode: 'FULL' as const,
      dispatchId: 'dF',
      expectedDispatchStatus: 'RETURN_PENDING',
      orderId: 'ordF',
      orderStatusName: 'Return Pending',
      rtnId: null,
      consignmentId: 'C-dF',
      courier: 'steadfast',
      actorEmail: 'a@b.c',
      damageItems: [{ productId: 'p3', damagedQuantity: 1 }],
    };
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        repo.finalizePartialDamage(TENANT_A, ctx),
      ),
    );
    expect(results.filter((r) => !r.raced)).toHaveLength(1);
    expect(results.filter((r) => r.raced)).toHaveLength(5);
    expect(results.find((r) => !r.raced)).toMatchObject({
      rtnDisplayId: null,
      orderStatus: 'Returned',
      restoredItems: [
        { productId: 'p3', variantId: null, quantity: 1, damagedQuantity: 1 },
      ],
    });
    // Managed: +1 good, held counters fully settled 2 -> 0.
    expect(
      await rows(
        TENANT_A,
        `SELECT stock, "reservedStock" FROM "Product" WHERE tenant_id = $1 AND id = 'p3'`,
      ),
    ).toEqual([{ stock: 9, reservedStock: 0 }]);
    // Physical: +1 good, held counter settled 2 -> 0.
    expect(
      await rows(
        TENANT_A,
        `SELECT quantity, "reservedQuantity" FROM "PhysicalInventory" WHERE tenant_id = $1 AND id = 'piF'`,
      ),
    ).toEqual([{ quantity: 7, reservedQuantity: 0 }]);
    expect(
      await rows(
        TENANT_A,
        `SELECT "managedStockDeducted", "managedStockReserved"
         FROM "OrderItem" WHERE tenant_id = $1 AND id = 'itemF'`,
      ),
    ).toEqual([{ managedStockDeducted: false, managedStockReserved: false }]);
    expect(
      await rows(
        TENANT_A,
        `SELECT status FROM "PhysicalReservation" WHERE tenant_id = $1 AND id = 'resF'`,
      ),
    ).toEqual([{ status: 'RESTORED' }]);
    expect(
      await rows(
        TENANT_A,
        `SELECT status FROM "OrderStockCycle" WHERE tenant_id = $1 AND id = 'cyF'`,
      ),
    ).toEqual([{ status: 'TERMINATED' }]);
    expect(
      await rows(
        TENANT_A,
        `SELECT "statusId" FROM "Order" WHERE tenant_id = $1 AND id = 'ordF'`,
      ),
    ).toEqual([{ statusId: 'st-returned' }]);
    const ret = await rows(
      TENANT_A,
      `SELECT type::text AS type, status::text AS status, items
       FROM "Return" WHERE tenant_id = $1 AND "orderId" = 'ordF'`,
    );
    expect(ret).toHaveLength(1);
    expect(ret[0]).toMatchObject({ type: 'FULL', status: 'RESTOCKED' });
    expect(
      await rows(
        TENANT_A,
        `SELECT quantity, "unitCost"::text AS "unitCost"
         FROM "CostingLotRestoration" WHERE tenant_id = $1 AND "consumptionId" = 'consF'`,
      ),
    ).toEqual([{ quantity: 1, unitCost: '10.50' }]);
  });

  it('partial no-damage: exact restore, no Return row', async () => {
    const out = await repo.finalizePartialDamage(TENANT_A, {
      mode: 'PARTIAL',
      dispatchId: 'dQ',
      expectedDispatchStatus: 'PARTIAL',
      orderId: 'ordQ',
      orderStatusName: 'Delivered',
      rtnId: 'rtnQ',
      consignmentId: 'C-dQ',
      courier: 'steadfast',
      actorEmail: 'a@b.c',
    });
    expect(out).toMatchObject({
      raced: false,
      rtnDisplayId: 'RTN-Q',
      restoredItems: [{ productId: 'p2', variantId: null, quantity: 1 }],
    });
    expect(
      await rows(
        TENANT_A,
        `SELECT stock FROM "Product" WHERE tenant_id = $1 AND id = 'p2'`,
      ),
    ).toEqual([{ stock: 6 }]);
    expect(
      await rows(
        TENANT_A,
        `SELECT quantity FROM "PhysicalInventory" WHERE tenant_id = $1 AND id = 'piQ'`,
      ),
    ).toEqual([{ quantity: 5 }]);
    expect(
      await rows(
        TENANT_A,
        `SELECT count(*)::text AS n FROM "Return" WHERE tenant_id = $1 AND "orderId" = 'ordQ'`,
      ),
    ).toEqual([{ n: '0' }]);
  });

  it('honest failure: impossible physical leg rolls back whole tx', async () => {
    await expect(
      repo.finalizePartialDamage(TENANT_A, {
        mode: 'PARTIAL',
        dispatchId: 'dBad',
        expectedDispatchStatus: 'PARTIAL',
        orderId: 'ordBad',
        orderStatusName: 'Delivered',
        rtnId: 'rtnBad',
        consignmentId: 'C-dBad',
        courier: 'steadfast',
        actorEmail: 'a@b.c',
      }),
    ).rejects.toThrow(/could not be fully restored to stock/);
    expect(
      await rows(
        TENANT_A,
        `SELECT status::text AS status FROM "Dispatch" WHERE tenant_id = $1 AND id = 'dBad'`,
      ),
    ).toEqual([{ status: 'PARTIAL' }]);
    expect(
      await rows(
        TENANT_A,
        `SELECT "statusId", "stockRestored" FROM "Order" WHERE tenant_id = $1 AND id = 'rtnBad'`,
      ),
    ).toEqual([{ statusId: 'st-rp', stockRestored: false }]);
  });

  it('isolation: A finalizes never touched B rows', async () => {
    expect(
      await rows(
        TENANT_B,
        `SELECT stock FROM "Product" WHERE tenant_id = $1 AND id = 'p1'`,
      ),
    ).toEqual([{ stock: 10 }]);
    expect(
      await rows(
        TENANT_B,
        `SELECT status::text AS status FROM "Dispatch" WHERE tenant_id = $1 AND id = 'dP'`,
      ),
    ).toEqual([{ status: 'PARTIAL' }]);
    expect(
      await rows(
        TENANT_B,
        `SELECT count(*)::text AS n FROM "Return" WHERE tenant_id = $1`,
      ),
    ).toEqual([{ n: '0' }]);
    const out = await repo.finalizePartialDamage(TENANT_B, {
      mode: 'PARTIAL',
      dispatchId: 'd-missing',
      expectedDispatchStatus: 'PARTIAL',
      orderId: 'ordP',
      orderStatusName: 'Delivered',
      rtnId: 'rtnP',
      consignmentId: 'C-dP',
      courier: 'steadfast',
      actorEmail: 'x@y.z',
      damageItems: [{ productId: 'p1', damagedQuantity: 1 }],
    });
    expect(out.raced).toBe(true);
  });
});
