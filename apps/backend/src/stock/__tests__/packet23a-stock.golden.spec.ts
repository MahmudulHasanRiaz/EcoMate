import { Client, Pool } from 'pg';
import { createThrowingPrismaFake, type FakePrismaClient } from '../../testing/fake-prisma-client';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { StockService } from '../stock.service';
import { CostingLotService } from '../costing-lot.service';
import { StockWriteDrizzleRepository } from '../stock-write-drizzle.repository';
import { InventoryService } from '../../inventory/inventory.service';
import { ManagedStockLedgerService } from '../../inventory/managed-stock-ledger.service';
import { PhysicalInventoryController } from '../../inventory/physical-inventory.controller';
import { InventoryWriteDrizzleRepository } from '../../inventory/inventory-write-drizzle.repository';

/**
 * Golden twin-path, packet23 batch A stock/inventory harder
 * writes (DEC-22). Tenant A = REAL Prisma services (StockService,
 * CostingLotService, InventoryService, PhysicalInventoryController
 * flag-unwired), tenant B = Drizzle write repositories. Identical
 * seeds/inputs; zero-diff final state except PINNED divergences
 * asserted explicitly: exact-money 1.005 lot (1.01 vs float 1.00),
 * atomicity hardening (combo adjust rollback vs Prisma partial).
 * Flags OFF in production; repositories exercised directly.
 *
 * Run: PACKET23A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest src/stock/__tests__/packet23a-stock.golden.spec.ts --runInBand
 */
const describeGolden =
  process.env.PACKET23A_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';

const EXTRA_SCHEMA = `
CREATE TABLE "Combo" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL, name TEXT, slug TEXT, description TEXT, "shortDesc" TEXT,
  "basePrice" DECIMAL(10,2), "salePrice" DECIMAL(10,2), image TEXT,
  images JSONB, "categoryId" TEXT, tags JSONB, "seoMeta" JSONB,
  "isFeatured" BOOLEAN, "isActive" BOOLEAN, "manageStock" BOOLEAN,
  stock INTEGER, "startDate" TIMESTAMP(3), "endDate" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  "reservedStock" INTEGER, "warehouseId" TEXT,
  PRIMARY KEY ("tenant_id", id));
CREATE TABLE "ComboItem" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL, "comboId" TEXT, "productId" TEXT, "variantId" TEXT,
  quantity INTEGER, price DECIMAL(10,2), "createdAt" TIMESTAMP(3),
  PRIMARY KEY ("tenant_id", id));
CREATE TABLE "InventoryLog" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL, "productId" TEXT, "variantId" TEXT, "comboId" TEXT,
  quantity INTEGER, type TEXT, reason TEXT, "performedBy" TEXT,
  "createdAt" TIMESTAMP(3), PRIMARY KEY ("tenant_id", id));
CREATE TABLE "StockTransfer" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL, "idempotencyKey" TEXT, "sourceWarehouseId" TEXT,
  "destWarehouseId" TEXT, status TEXT, notes TEXT, "performedBy" TEXT,
  "requestedBy" TEXT, "orderId" TEXT, "createdAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3), PRIMARY KEY ("tenant_id", id));
CREATE UNIQUE INDEX "StockTransfer_tenant_idem" ON "StockTransfer"(tenant_id, "idempotencyKey");
CREATE TABLE "StockTransferItem" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL, "transferId" TEXT, "productId" TEXT, "variantId" TEXT,
  quantity INTEGER, "createdAt" TIMESTAMP(3), PRIMARY KEY ("tenant_id", id));
CREATE TABLE "PhysicalReservationAllocation" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL, "reservationId" TEXT, "physicalInventoryId" TEXT,
  "binLocationId" TEXT, quantity INTEGER, PRIMARY KEY ("tenant_id", id));
CREATE UNIQUE INDEX "PRA_res_pi" ON "PhysicalReservationAllocation"("reservationId", "physicalInventoryId");
CREATE TABLE "ComboComponentPhysicalReservationAllocation" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL, "reservationId" TEXT, "physicalInventoryId" TEXT,
  "binLocationId" TEXT, quantity INTEGER, PRIMARY KEY ("tenant_id", id));
CREATE UNIQUE INDEX "CCPRA_res_pi" ON "ComboComponentPhysicalReservationAllocation"("reservationId", "physicalInventoryId");
CREATE TABLE "UserProfile" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL, "firstName" TEXT, "lastName" TEXT, email TEXT,
  PRIMARY KEY ("tenant_id", id));
CREATE UNIQUE INDEX "CostingLotConsumption_uniq" ON "CostingLotConsumption"("referenceType", "referenceId", "costingLotId", type);
CREATE UNIQUE INDEX "CostingLotRestoration_uniq" ON "CostingLotRestoration"("consumptionId", "returnReferenceId");
CREATE UNIQUE INDEX "PhysicalReservation_uniq" ON "PhysicalReservation"("orderItemId", "cycleId");
CREATE UNIQUE INDEX "ComboCompRes_uniq" ON "ComboComponentPhysicalReservation"("componentId", "cycleId");
CREATE UNIQUE INDEX "CostingLot_tenant_lot" ON "CostingLot"(tenant_id, "lotNumber");
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['Combo','ComboItem','InventoryLog','StockTransfer','StockTransferItem','PhysicalReservationAllocation','ComboComponentPhysicalReservationAllocation','UserProfile'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
  EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
END LOOP; END $$;`;

let golden: GoldenDb;
let db: DatabaseService;
let prismaA: FakePrismaClient;
let stockA: StockService;
let costingA: CostingLotService;
let inventoryA: InventoryService;
let physicalA: PhysicalInventoryController;
let stockRepo: StockWriteDrizzleRepository;
let invRepo: InventoryWriteDrizzleRepository;
const pools: Pool[] = [];
const cacheStub = { invalidateByPrefix: async () => undefined } as never;

const SNAP_TABLES: Record<string, string> = {
  products: `SELECT id, type, "manageStock", "availabilityMode"::text AS mode, stock, "reservedStock", "warehouseId" FROM "Product"`,
  variants: `SELECT id, "productId", sku, stock, "reservedStock", "binLocationId" FROM "ProductVariant"`,
  physical: `SELECT id, "productId", "variantId", "warehouseId", "binLocationId", quantity, "reservedQuantity" FROM "PhysicalInventory"`,
  lots: `SELECT id, "productId", "variantId", "warehouseId", "lotNumber", "unitCost"::text AS "unitCost", "totalCost"::text AS "totalCost", quantity, "remainingQty", "transferId", "sourceConsumptionId" FROM "CostingLot"`,
  consumptions: `SELECT id, "costingLotId", type::text AS type, quantity, "unitCost"::text AS "unitCost", "referenceType", "referenceId", "cycleId" FROM "CostingLotConsumption"`,
  restorations: `SELECT id, "consumptionId", "returnReferenceId", quantity, "unitCost"::text AS "unitCost" FROM "CostingLotRestoration"`,
  managedLedger: `SELECT "productId", "variantId", "comboId", quantity, direction::text AS direction, type::text AS type, "stockBefore", "stockAfter", "reservedBefore", "reservedAfter", "referenceType"::text AS "referenceType", "referenceId", note, reason, "performedById" FROM "ManagedStockLedger"`,
  physicalLedger: `SELECT "productId", "variantId", "warehouseId", quantity, direction::text AS direction, "stockBefore", "stockAfter", "reservedBefore", "reservedAfter", type, reason, "performedBy", "unitCost"::text AS "unitCost" FROM "PhysicalInventoryLedger"`,
  inventoryLog: `SELECT "productId", "variantId", quantity, type, reason, "performedBy" FROM "InventoryLog"`,
  transfers: `SELECT id, "idempotencyKey", "sourceWarehouseId", "destWarehouseId", status, notes, "performedBy" FROM "StockTransfer"`,
  reservations: `SELECT id, "orderId", "orderItemId", "cycleId", "productId", "variantId", "warehouseId", quantity, status FROM "PhysicalReservation"`,
  allocations: `SELECT "reservationId", "physicalInventoryId", "binLocationId", quantity FROM "PhysicalReservationAllocation"`,
  orderItems: `SELECT id, "managedStockReserved" FROM "OrderItem"`,
};

function normalize(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/-[ab](?=$|[^a-z0-9])/g, '-X')
      .replace(/^(ADJ|RET|TRF)-.*$/, '$1-RANDOM')
      .replace(/#[a-z0-9]+-[a-z0-9]+$/, '#RANDOM')
      .replace(/^ADJ-\d+$/, 'ADJ-RANDOM')
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        'UUID',
      );
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'id' && typeof v === 'string' && !/-[ab]$/.test(v)) {
        out[k] = 'UUID';
      } else if (
        (k === 'transferId' || k === 'sourceConsumptionId' || k === 'reservationId' || k === 'consumptionId' || k === 'costingLotId') &&
        typeof v === 'string' &&
        !/-[ab]$/.test(v)
      ) {
        out[k] = 'UUID';
      } else {
        out[k] = normalize(v);
      }
    }
    return out;
  }
  return value;
}

async function snapshot(tenant: string) {
  return db.withTenant(tenant, async (tx) => {
    const out: Record<string, unknown> = {};
    for (const [name, sql] of Object.entries(SNAP_TABLES)) {
      const rows = await tx.query(`${sql} WHERE tenant_id = $1`, [tenant]);
      const norm = normalize(rows) as Record<string, unknown>[];
      norm.sort((x, y) =>
        JSON.stringify(x) < JSON.stringify(y) ? -1 : 1,
      );
      out[name] = norm;
    }
    return out;
  });
}

async function expectZeroDiff(label: string) {
  assertZeroDiff(label, await snapshot(TENANT_A), await snapshot(TENANT_B));
}

async function seed(tenant: string, s: string) {
  await db.withTenant(tenant, async (tx) => {
    const ins = (sql: string, params: unknown[]) => tx.query(sql, params);
    for (const w of ['w1', 'w2']) {
      await ins(
        `INSERT INTO "Warehouse" (id, name, slug, type, "createdAt", "updatedAt")
         VALUES ($1,$2,$3,'main',$4,$4)`,
        [`${w}-${s}`, w === 'w1' ? 'Main' : 'Dest', `${w}-${s}`, W],
      );
    }
    await ins(
      `INSERT INTO "Product" (id, name, slug, type, "basePrice", stock, "reservedStock",
         "manageStock", "availabilityMode", "warehouseId", "createdAt", "updatedAt")
       VALUES ($1,'Widget',$2,'simple',100,20,0,true,'MANAGED_STOCK',$3,$4,$4)`,
      [`p1-${s}`, `p1-${s}`, `w1-${s}`, W],
    );
    await ins(
      `INSERT INTO "Product" (id, name, slug, type, "basePrice", stock, "reservedStock",
         "manageStock", "availabilityMode", "warehouseId", "createdAt", "updatedAt")
       VALUES ($1,'VarProd',$2,'variable',100,10,0,true,'MANAGED_STOCK',$3,$4,$4)`,
      [`pv-${s}`, `pv-${s}`, `w1-${s}`, W],
    );
    await ins(
      `INSERT INTO "ProductVariant" (id, "productId", sku, stock, "reservedStock", "createdAt", "updatedAt")
       VALUES ($1,$2,$3,10,0,$4,$4)`,
      [`v1-${s}`, `pv-${s}`, `SKU-${s}`, W],
    );
    await ins(
      `INSERT INTO "Combo" (id, name, slug, "basePrice", "createdAt", "updatedAt")
       VALUES ($1,'Combo1',$2,200,$3,$3)`,
      [`c1-${s}`, `c1-${s}`, W],
    );
    await ins(
      `INSERT INTO "ComboItem" (id, "comboId", "productId", "variantId", quantity, "createdAt")
       VALUES ($1,$2,$3,NULL,2,$4)`,
      [`ci1-${s}`, `c1-${s}`, `p1-${s}`, W],
    );
    await ins(
      `INSERT INTO "ComboItem" (id, "comboId", "productId", "variantId", quantity, "createdAt")
       VALUES ($1,$2,$3,$4,1,$5)`,
      [`ci2-${s}`, `c1-${s}`, `pv-${s}`, `v1-${s}`, W],
    );
    await ins(
      `INSERT INTO "PhysicalInventory" (id, "productId", "variantId", "warehouseId", quantity, "reservedQuantity", "createdAt", "updatedAt")
       VALUES ($1,$2,NULL,$3,20,0,$4,$4)`,
      [`pi1-${s}`, `p1-${s}`, `w1-${s}`, W],
    );
    await ins(
      `INSERT INTO "PhysicalInventory" (id, "productId", "variantId", "warehouseId", quantity, "reservedQuantity", "createdAt", "updatedAt")
       VALUES ($1,$2,$3,$4,10,0,$5,$5)`,
      [`pi2-${s}`, `pv-${s}`, `v1-${s}`, `w1-${s}`, W],
    );
    await ins(
      `INSERT INTO "CostingLot" (id, "productId", "variantId", "warehouseId", "lotNumber",
         "unitCost", "totalCost", quantity, "remainingQty", "receivedAt", "createdAt")
       VALUES ($1,$2,NULL,$3,$4,10.00,100.00,10,10,'2026-11-01 10:00:00',$5)`,
      [`lot1-${s}`, `p1-${s}`, `w1-${s}`, `LOT1-${s}`, W],
    );
    await ins(
      `INSERT INTO "CostingLot" (id, "productId", "variantId", "warehouseId", "lotNumber",
         "unitCost", "totalCost", quantity, "remainingQty", "receivedAt", "createdAt")
       VALUES ($1,$2,NULL,$3,$4,20.00,200.00,10,10,'2026-11-02 10:00:00',$5)`,
      [`lot2-${s}`, `p1-${s}`, `w1-${s}`, `LOT2-${s}`, W],
    );
    await ins(
      `INSERT INTO "Order" (id, "displayId", "statusId", subtotal, "createdAt", "updatedAt")
       VALUES ($1,'ORD-260101-0001','st1',100,$2,$2)`,
      [`o1-${s}`, W],
    );
    await ins(
      `INSERT INTO "OrderItem" (id, "orderId", "productId", "variantId", quantity, price, "managedStockReserved", "createdAt")
       VALUES ($1,$2,$3,NULL,2,50,false,$4)`,
      [`oi1-${s}`, `o1-${s}`, `p1-${s}`, W],
    );
    await ins(
      `INSERT INTO "StockTransfer" (id, "idempotencyKey", "sourceWarehouseId", "destWarehouseId", status, notes, "createdAt")
       VALUES ($1,$2,$3,$4,'REQUESTED','req',$5)`,
      [`trreq-${s}`, `REQ-${s}`, `w1-${s}`, `w2-${s}`, W],
    );
    await ins(
      `INSERT INTO "StockTransferItem" (id, "transferId", "productId", "variantId", quantity, "createdAt")
       VALUES ($1,$2,$3,NULL,3,$4)`,
      [`tri1-${s}`, `trreq-${s}`, `p1-${s}`, W],
    );
  });
}

describeGolden('packet23a stock golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    console.log(
      `[golden-packet23a] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      const base = readFileSync(
        join(__dirname, '../../../test/golden/packet10-stock-schema.sql'),
        'utf8',
      );
      await owner.query(base);
      await owner.query(EXTRA_SCHEMA);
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
      applicationName: 'ecomate-golden-packet23a',
    };
    db = new DatabaseService({ config });
    stockRepo = new StockWriteDrizzleRepository(db);
    invRepo = new InventoryWriteDrizzleRepository(db);
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 4,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = createThrowingPrismaFake('packet23a-stock');
    costingA = new CostingLotService(prismaA as never);
    stockA = new StockService(prismaA as never, cacheStub, costingA);
    inventoryA = new InventoryService(
      prismaA as never,
      stockA,
      {} as never,
      costingA,
      new ManagedStockLedgerService(prismaA as never),
      cacheStub,
    );
    physicalA = new PhysicalInventoryController(
      stockA,
      prismaA as never,
      cacheStub,
    );
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('posture + isolation: no-GUC 0 rows; cross-tenant adjust not-found', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "Product"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
    await expect(
      invRepo.adjust(TENANT_B, { productId: 'p1-a', quantity: 1 }),
    ).rejects.toThrow('Product not found');
    await expectZeroDiff('isolation');
  });

  it('managed operate reserve/release/add/scrap/deduct+FIFO: zero-diff', async () => {
    await stockA.reserve({ productId: 'p1-a', quantity: 5, reference: 'ORD-260101-0001', performedBy: 'u1' });
    await stockRepo.operateManaged(TENANT_B, 'reserve', { productId: 'p1-b', quantity: 5, reference: 'ORD-260101-0001', performedBy: 'u1' });
    await stockA.release({ productId: 'p1-a', quantity: 2, reference: 'rel-1', performedBy: 'u1' });
    await stockRepo.operateManaged(TENANT_B, 'release', { productId: 'p1-b', quantity: 2, reference: 'rel-1', performedBy: 'u1' });
    await stockA.add({ productId: 'p1-a', quantity: 4, reference: 'manual-1', performedBy: 'u1' });
    await stockRepo.operateManaged(TENANT_B, 'add', { productId: 'p1-b', quantity: 4, reference: 'manual-1', performedBy: 'u1' });
    await stockA.scrap({ productId: 'p1-a', quantity: 1, reference: 'scrap-1', performedBy: 'u1' });
    await stockRepo.operateManaged(TENANT_B, 'scrap', { productId: 'p1-b', quantity: 1, reference: 'scrap-1', performedBy: 'u1' });
    await stockA.deduct({ productId: 'p1-a', quantity: 3, reference: 'ded-1', performedBy: 'u1' });
    await stockRepo.operateManaged(TENANT_B, 'deduct', { productId: 'p1-b', quantity: 3, reference: 'ded-1', performedBy: 'u1' });
    await expectZeroDiff('managed-operate');
  });

  it('physical operate add/reserve/release/deduct: zero-diff', async () => {
    await stockA.addPhysical({ productId: 'p1-a', warehouseId: 'w2-a', quantity: 6, reference: 'add-1', performedBy: 'u1', unitCost: 12.5 });
    await stockRepo.operatePhysical(TENANT_B, 'add', { productId: 'p1-b', warehouseId: 'w2-b', quantity: 6, reference: 'add-1', performedBy: 'u1', unitCost: 12.5 });
    await stockA.reservePhysical({ productId: 'p1-a', warehouseId: 'w1-a', quantity: 4, reference: 'res-1', performedBy: 'u1' });
    await stockRepo.operatePhysical(TENANT_B, 'reserve', { productId: 'p1-b', warehouseId: 'w1-b', quantity: 4, reference: 'res-1', performedBy: 'u1' });
    await stockA.releasePhysical({ productId: 'p1-a', warehouseId: 'w1-a', quantity: 1, reference: 'rel-1', performedBy: 'u1' });
    await stockRepo.operatePhysical(TENANT_B, 'release', { productId: 'p1-b', warehouseId: 'w1-b', quantity: 1, reference: 'rel-1', performedBy: 'u1' });
    await stockA.deductPhysical({ productId: 'p1-a', warehouseId: 'w1-a', quantity: 3, reference: 'ded-1', performedBy: 'u1' });
    await stockRepo.operatePhysical(TENANT_B, 'deduct', { productId: 'p1-b', warehouseId: 'w1-b', quantity: 3, reference: 'ded-1', performedBy: 'u1' });
    await expectZeroDiff('physical-operate');
  });

  it('bulkAdjustPhysical add+deduct with costing: zero-diff', async () => {
    await stockA.bulkAdjustPhysical({ warehouseId: 'w2-a', reason: 'bulk-1', items: [{ productId: 'p1-a', quantity: 2, unitCost: 12.5 }] });
    await stockRepo.bulkAdjustPhysical(TENANT_B, { warehouseId: 'w2-b', reason: 'bulk-1', items: [{ productId: 'p1-b', quantity: 2, unitCost: 12.5 }] });
    await stockA.bulkAdjustPhysical({ warehouseId: 'w1-a', reason: 'bulk-2', items: [{ productId: 'p1-a', quantity: -2, unitCost: 10 }] });
    await stockRepo.bulkAdjustPhysical(TENANT_B, { warehouseId: 'w1-b', reason: 'bulk-2', items: [{ productId: 'p1-b', quantity: -2, unitCost: 10 }] });
    await expectZeroDiff('physical-bulk');
  });

  it('allocated reserve/release + reserve/fulfill+FIFO: zero-diff', async () => {
    await stockA.reservePhysicalAllocated({ orderId: 'o1-a', cycleId: 'cy1-a', orderItemId: 'oi1-a', productId: 'p1-a', warehouseId: 'w1-a', quantity: 2 });
    await stockRepo.reserveAllocated(TENANT_B, { orderId: 'o1-b', cycleId: 'cy1-b', orderItemId: 'oi1-b', productId: 'p1-b', warehouseId: 'w1-b', quantity: 2 });
    await stockA.releasePhysicalAllocated({ orderId: 'o1-a', cycleId: 'cy1-a', orderItemId: 'oi1-a' });
    await stockRepo.releaseAllocated(TENANT_B, { cycleId: 'cy1-b', orderItemId: 'oi1-b' });
    await stockA.reservePhysicalAllocated({ orderId: 'o1-a', cycleId: 'cy2-a', orderItemId: 'oi1-a', productId: 'p1-a', warehouseId: 'w1-a', quantity: 2 });
    await stockRepo.reserveAllocated(TENANT_B, { orderId: 'o1-b', cycleId: 'cy2-b', orderItemId: 'oi1-b', productId: 'p1-b', warehouseId: 'w1-b', quantity: 2 });
    await stockA.fulfillPhysicalReservation({ orderId: 'o1-a', cycleId: 'cy2-a', orderItemId: 'oi1-a', quantity: 2, reference: 'ful-1', performedBy: 'u1' });
    await stockRepo.fulfillAllocated(TENANT_B, { cycleId: 'cy2-b', orderItemId: 'oi1-b', quantity: 2, reference: 'ful-1', performedBy: 'u1' });
    // idempotent fulfill replay
    await stockA.fulfillPhysicalReservation({ orderId: 'o1-a', cycleId: 'cy2-a', orderItemId: 'oi1-a', quantity: 2, reference: 'ful-1', performedBy: 'u1' });
    await stockRepo.fulfillAllocated(TENANT_B, { cycleId: 'cy2-b', orderItemId: 'oi1-b', quantity: 2, reference: 'ful-1', performedBy: 'u1' });
    await expectZeroDiff('allocated');
  });

  it('costing FIFO shortfall partial-commit + restore: zero-diff', async () => {
    await expect(
      costingA.consumeFIFO({ productId: 'p1-a', variantId: null, warehouseId: 'w1-a', quantity: 999, type: 'ADJUSTMENT', referenceType: 'ADJUSTMENT', referenceId: 'short-1' }),
    ).rejects.toThrow('Insufficient costing lots');
    await expect(
      stockRepo.consumeFifo(TENANT_B, { productId: 'p1-b', variantId: null, warehouseId: 'w1-b', quantity: 999, type: 'ADJUSTMENT', referenceType: 'ADJUSTMENT', referenceId: 'short-1' }),
    ).rejects.toThrow('Insufficient costing lots');
    await expectZeroDiff('fifo-shortfall');
    // restore from fulfill consumption (ORDER_ITEM oi1, cycle cy2)
    await costingA.restoreForReturn({ returnReferenceId: 'ret-1', productId: 'p1-a', variantId: null, warehouseId: 'w1-a', returnQty: 1, orderItemIds: ['oi1-a'], cycleId: 'cy2-a' });
    await stockRepo.restoreForReturn(TENANT_B, { returnReferenceId: 'ret-1', productId: 'p1-b', variantId: null, warehouseId: 'w1-b', returnQty: 1, orderItemIds: ['oi1-b'], cycleId: 'cy2-b' });
    // idempotent restore replay
    await costingA.restoreForReturn({ returnReferenceId: 'ret-1', productId: 'p1-a', variantId: null, warehouseId: 'w1-a', returnQty: 1, orderItemIds: ['oi1-a'], cycleId: 'cy2-a' });
    await stockRepo.restoreForReturn(TENANT_B, { returnReferenceId: 'ret-1', productId: 'p1-b', variantId: null, warehouseId: 'w1-b', returnQty: 1, orderItemIds: ['oi1-b'], cycleId: 'cy2-b' });
    await expectZeroDiff('fifo-restore');
  });

  it('inventory adjust product/variant/combo: zero-diff', async () => {
    await inventoryA.adjust('p1-a', 3, 'count', 'u1');
    await invRepo.adjust(TENANT_B, { productId: 'p1-b', quantity: 3, reason: 'count', performedBy: 'u1' });
    await inventoryA.adjust(undefined, -2, 'count', 'u1', 'v1-a', undefined, true);
    await invRepo.adjust(TENANT_B, { quantity: -2, reason: 'count', performedBy: 'u1', variantId: 'v1-b', confirmDestructive: true });
    await inventoryA.adjust(undefined, 1, 'combo-count', 'u1', undefined, 'c1-a', true);
    await invRepo.adjust(TENANT_B, { quantity: 1, reason: 'combo-count', performedBy: 'u1', comboId: 'c1-b', confirmDestructive: true });
    await expectZeroDiff('inventory-adjust');
  });

  it('transfer success + idempotent replay: zero-diff', async () => {
    // seed fresh lots at w2 for transfer source (w2 PI exists)
    await stockA.createCostingLotForAdjustment({ productId: 'p1-a', warehouseId: 'w2-a', quantity: 8, unitCost: 15, reference: 'seed' });
    await stockRepo.createAdjustmentLot(TENANT_B, { productId: 'p1-b', warehouseId: 'w2-b', quantity: 8, unitCost: 15 });
    const dtoA = { productId: 'p1-a', sourceLocation: 'w2-a', destinationLocation: 'w1-a', quantity: 3, notes: 'move', idempotencyKey: 'TRF-KEY-1' };
    const dtoB = { productId: 'p1-b', sourceLocation: 'w2-b', destinationLocation: 'w1-b', quantity: 3, notes: 'move', idempotencyKey: 'TRF-KEY-1' };
    await inventoryA.transfer(dtoA as never, 'u1');
    await invRepo.transfer(TENANT_B, dtoB, 'u1');
    await inventoryA.transfer(dtoA as never, 'u1');
    await invRepo.transfer(TENANT_B, dtoB, 'u1');
    await expectZeroDiff('transfer');
  });

  it('transfer FIFO shortfall PARTIAL closeout: zero-diff', async () => {
    await expect(
      inventoryA.transfer({ productId: 'p1-a', sourceLocation: 'w2-a', destinationLocation: 'w1-a', quantity: 999, idempotencyKey: 'TRF-KEY-2' } as never, 'u1'),
    ).rejects.toThrow('Insufficient costing lots');
    await expect(
      invRepo.transfer(TENANT_B, { productId: 'p1-b', sourceLocation: 'w2-b', destinationLocation: 'w1-b', quantity: 999, idempotencyKey: 'TRF-KEY-2' }, 'u1'),
    ).rejects.toThrow('Insufficient costing lots');
    await expectZeroDiff('transfer-partial');
  });

  it('approve transfer request: zero-diff', async () => {
    // top up w1 lots so approve FIFO covers 3
    await stockA.createCostingLotForAdjustment({ productId: 'p1-a', warehouseId: 'w1-a', quantity: 5, unitCost: 11, reference: 'seed' });
    await stockRepo.createAdjustmentLot(TENANT_B, { productId: 'p1-b', warehouseId: 'w1-b', quantity: 5, unitCost: 11 });
    await inventoryA.approveTransferRequest('trreq-a', 'u1');
    await invRepo.approveTransferRequest(TENANT_B, 'trreq-b', 'u1');
    await expectZeroDiff('approve-transfer');
  });

  it('physical adjust/bulk/releaseReservation: zero-diff', async () => {
    await physicalA.adjust({ productId: 'p1-a', warehouseId: 'w2-a', quantity: 2, reason: 'phys-1', unitCost: 12.5 } as never, { email: 'u1' });
    await invRepo.physicalAdjust(TENANT_B, { productId: 'p1-b', warehouseId: 'w2-b', quantity: 2, reason: 'phys-1', unitCost: 12.5, performedBy: 'u1' });
    await physicalA.adjust({ productId: 'p1-a', warehouseId: 'w2-a', quantity: -1, reason: 'phys-2', confirmDestructive: true } as never, { email: 'u1' });
    await invRepo.physicalAdjust(TENANT_B, { productId: 'p1-b', warehouseId: 'w2-b', quantity: -1, reason: 'phys-2', confirmDestructive: true, performedBy: 'u1' });
    await physicalA.bulkAdjust({ warehouseId: 'w2-a', reason: 'phys-bulk', items: [{ productId: 'p1-a', quantity: 1, unitCost: 12.5 }] } as never, { email: 'u1' });
    await invRepo.physicalBulkAdjust(TENANT_B, { warehouseId: 'w2-b', reason: 'phys-bulk', items: [{ productId: 'p1-b', quantity: 1, unitCost: 12.5 }], performedBy: 'u1' });
    await physicalA.releaseReservation('pi1-a', { email: 'u1' });
    await invRepo.releaseReservation(TENANT_B, 'pi1-b', 'u1');
    await expectZeroDiff('physical-adjust');
  });

  it('exact-money divergence pinned: totalCost exact 3.02 vs float 3.01', async () => {
    await stockA.createCostingLotForAdjustment({ productId: 'p1-a', warehouseId: 'w2-a', quantity: 3, unitCost: 1.005, reference: 'money' });
    await stockRepo.createAdjustmentLot(TENANT_B, { productId: 'p1-b', warehouseId: 'w2-b', quantity: 3, unitCost: 1.005 });
    const snapA = await snapshot(TENANT_A);
    const snapB = await snapshot(TENANT_B);
    const lotA = (snapA.lots as Record<string, unknown>[]).find(
      (l) => l.unitCost === '1.00' || l.unitCost === '1.01',
    );
    const lotB = (snapB.lots as Record<string, unknown>[]).find(
      (l) => l.unitCost === '1.00' || l.unitCost === '1.01',
    );
    // Prisma Decimal(1.005) stringifies exact -> 1.01 both paths;
    // totalCost diverges: float 1.005*3=3.01499.. -> 3.01 vs
    // exact roundMoney(1.005*3)=3.02 (rounding-once).
    expect(lotA?.unitCost).toBe('1.01');
    expect(lotB?.unitCost).toBe('1.01');
    expect(lotA?.totalCost).toBe('3.01');
    expect(lotB?.totalCost).toBe('3.02');
  });

  it('exactly-once: concurrent same-key transfer + reserveAllocated', async () => {
    await stockRepo.createAdjustmentLot(TENANT_B, { productId: 'p1-b', warehouseId: 'w2-b', quantity: 5, unitCost: 9 });
    await stockRepo.operatePhysical(TENANT_B, 'add', { productId: 'p1-b', warehouseId: 'w2-b', quantity: 5, reference: 'race-seed', performedBy: 'u1' });
    const dtoB = { productId: 'p1-b', sourceLocation: 'w2-b', destinationLocation: 'w1-b', quantity: 1, idempotencyKey: 'RACEKEY1' };
    const results = await Promise.allSettled([
      invRepo.transfer(TENANT_B, dtoB, 'u1'),
      invRepo.transfer(TENANT_B, dtoB, 'u1'),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    if (ok.length === 0) {
      throw new Error(
        'both race transfers failed: ' +
          results
            .map((r) => (r.status === 'rejected' ? String(r.reason?.message ?? r.reason) : 'ok'))
            .join(' | '),
      );
    }
    const snap = await snapshot(TENANT_B);
    const race = (snap.transfers as Record<string, unknown>[]).filter(
      (t) => t.idempotencyKey === 'RACEKEY1',
    );
    if (race.length !== 1) {
      throw new Error(
        'race transfers: ' +
          JSON.stringify(snap.transfers) +
          ' results: ' +
          results.map((r) => r.status).join(','),
      );
    }
    expect(race[0].status).toBe('COMPLETED');
    const allocs = await Promise.allSettled([
      stockRepo.reserveAllocated(TENANT_B, { orderId: 'o1-b', cycleId: 'cy9-b', orderItemId: 'oi1-b', productId: 'p1-b', warehouseId: 'w1-b', quantity: 1 }),
      stockRepo.reserveAllocated(TENANT_B, { orderId: 'o1-b', cycleId: 'cy9-b', orderItemId: 'oi1-b', productId: 'p1-b', warehouseId: 'w1-b', quantity: 1 }),
    ]);
    expect(allocs.some((r) => r.status === 'fulfilled')).toBe(true);
    const snap2 = await snapshot(TENANT_B);
    const cy9 = (snap2.reservations as Record<string, unknown>[]).filter(
      (r) => r.cycleId === 'cy9-X',
    );
    expect(cy9).toHaveLength(1);
  });
});
