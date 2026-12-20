import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '../../database/shared-types';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PurchasesService } from '../purchases.service';
import { StockService } from '../../stock/stock.service';
import { StockRouterService } from '../../stock/stock-router.service';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden equivalence + isolation + concurrency + rollback,
 * packet24 batch B (DEC-22): granular 'purchases.grn' whole
 * Serializable owning closure. Tenant A = Prisma (flag off,
 * real StockService/StockRouterService), tenant B = Drizzle
 * (flag on, injected registry), identical seeds/inputs.
 * Covers MANAGED_STOCK (ms+pi), INVENTORY_CONTROLLED (pi only),
 * ALWAYS_IN_STOCK (skip/skip, lot still born), variant line,
 * company/supplier damage, partial->complete, clientKey replay,
 * guards, cross-tenant isolation, mid-tx rollback (ghost
 * product stock leg), parallel GRN same PO (one wins, loser
 * over-remaining after Serializable retry), concurrent same
 * clientKey (Drizzle: one posting, both return winner;
 * Prisma pinned bug: loser conflicts on remaining).
 * PINNED exact divergence: totalBill 10 qty64 accepted11
 * rejected1 company -> totalCost/lot/supplier/event 1.88 exact
 * vs 1.87 Prisma float (asserted explicitly, normalised in
 * zero-diff views). Cache invalidation count: Prisma per stock
 * leg, Drizzle once post-commit (notify targets identical).
 *
 * Env-gated so the unit suite stays DB-free.
 * Run: PACKET24B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet24b-grn
 */
const describeGolden =
  process.env.PACKET24B_GOLDEN === '1' ? describe : describe.skip;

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
  'Supplier', 'Product', 'ProductVariant', 'Purchase', 'PurchaseItem',
  'PurchaseEvent', 'GoodsReceiptNote', 'GoodsReceiptNoteItem',
  'CostingLot', 'Warehouse', 'PurchaseCounter', 'SystemSetting',
  'InventoryLog', 'ManagedStockLedger', 'PhysicalInventory',
  'PhysicalInventoryLedger',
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
CREATE TYPE "PurchaseStatus" AS ENUM ('draft','ordered','partially_received','received','cancelled');
CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK','MANAGED_STOCK','INVENTORY_CONTROLLED');
CREATE TYPE "MovementDirection" AS ENUM ('IN','OUT');
CREATE TYPE "ManagedStockMovementType" AS ENUM ('INITIAL','ORDER_DEDUCTION','MANUAL_ADD','MANUAL_REMOVE','ADJUSTMENT','RETURN','CANCEL_RELEASE','RESERVE','RELEASE','RETURN_HOLD','PURCHASE_RECEIVE');
CREATE TYPE "ReferenceEntity" AS ENUM ('ORDER','ORDER_ITEM','RETURN','MANUAL','ADJUSTMENT','IMPORT','PURCHASE');
CREATE TABLE "Supplier" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  "contactPerson" TEXT, email TEXT, phone TEXT, address TEXT, city TEXT,
  country TEXT NOT NULL DEFAULT 'Bangladesh', "taxId" TEXT,
  "paymentTerms" TEXT, notes TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "totalPurchases" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "totalPaid" DECIMAL(14,2) NOT NULL DEFAULT 0,
  balance DECIMAL(14,2) NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, slug));
CREATE TABLE "Warehouse" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'main', address TEXT, city TEXT,
  country TEXT NOT NULL DEFAULT 'Bangladesh', phone TEXT, email TEXT,
  "logoUrl" TEXT, hours TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL, UNIQUE (tenant_id, slug));
CREATE TABLE "Product" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'simple', description TEXT, "shortDesc" TEXT,
  "basePrice" DECIMAL(10,2) NOT NULL, "salePrice" DECIMAL(10,2),
  "effectivePrice" DECIMAL(10,2) NOT NULL DEFAULT 0, sku TEXT,
  stock INT NOT NULL DEFAULT 0, "lowStockQty" INT, "weightGram" INT,
  customizations JSONB,
  "availabilityMode" "AvailabilityMode" NOT NULL DEFAULT 'MANAGED_STOCK',
  "standardCost" DECIMAL(10,2), "categoryId" TEXT,
  tags JSONB DEFAULT '[]'::jsonb, images JSONB DEFAULT '[]'::jsonb,
  "seoMeta" JSONB DEFAULT '{}'::jsonb,
  "isFeatured" BOOLEAN NOT NULL DEFAULT false,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  status TEXT NOT NULL DEFAULT 'active',
  "manageStock" BOOLEAN NOT NULL DEFAULT false,
  "syncManagedStock" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "brandId" TEXT, "reservedStock" INT NOT NULL DEFAULT 0,
  "warehouseId" TEXT, "defaultBinLocationId" TEXT, "sizeChartId" TEXT,
  "videoUrl" TEXT, "detailRows" JSONB, "descriptionSections" JSONB,
  UNIQUE (tenant_id, slug));
CREATE TABLE "ProductVariant" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, "productId" TEXT NOT NULL,
  sku TEXT NOT NULL, "sortOrder" INT NOT NULL DEFAULT 0,
  price DECIMAL(10,2), "salePrice" DECIMAL(10,2),
  stock INT NOT NULL DEFAULT 0, "standardCost" DECIMAL(10,2),
  image TEXT, images JSONB, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "reservedStock" INT NOT NULL DEFAULT 0,
  "warehouseId" TEXT, "binLocationId" TEXT,
  UNIQUE (tenant_id, sku));
CREATE TABLE "Purchase" (
  ${TENANT_COL}, id TEXT PRIMARY KEY,
  "supplierId" TEXT NOT NULL REFERENCES "Supplier"(id),
  "referenceNo" TEXT NOT NULL,
  "orderDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expectedDate" TIMESTAMP(3),
  status "PurchaseStatus" NOT NULL DEFAULT 'draft',
  subtotal DECIMAL(12,2) NOT NULL, "taxAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  discount DECIMAL(12,2) NOT NULL DEFAULT 0, total DECIMAL(12,2) NOT NULL,
  "paidAmount" DECIMAL(12,2) NOT NULL DEFAULT 0, notes TEXT, "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE (tenant_id, "referenceNo"));
CREATE TABLE "PurchaseItem" (
  ${TENANT_COL}, id TEXT PRIMARY KEY,
  "purchaseId" TEXT NOT NULL REFERENCES "Purchase"(id) ON DELETE CASCADE,
  "productId" TEXT REFERENCES "Product"(id) ON DELETE SET NULL,
  "variantId" TEXT REFERENCES "ProductVariant"(id) ON DELETE SET NULL,
  description TEXT, quantity INT NOT NULL,
  "unitPrice" DECIMAL(10,2) NOT NULL, "totalPrice" DECIMAL(12,2) NOT NULL,
  "totalBill" DECIMAL(14,2) NOT NULL, "receivedQty" INT NOT NULL DEFAULT 0,
  "shortClosedQty" INT NOT NULL DEFAULT 0, "shortCloseReason" TEXT);
CREATE TABLE "PurchaseEvent" (
  ${TENANT_COL}, id TEXT PRIMARY KEY,
  "purchaseId" TEXT NOT NULL REFERENCES "Purchase"(id) ON DELETE CASCADE,
  type TEXT NOT NULL, message TEXT NOT NULL, data JSONB, "performedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "GoodsReceiptNote" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, "grnNumber" TEXT NOT NULL,
  "purchaseId" TEXT NOT NULL REFERENCES "Purchase"(id),
  "warehouseId" TEXT NOT NULL REFERENCES "Warehouse"(id),
  "receivedBy" TEXT,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status TEXT NOT NULL DEFAULT 'draft', notes TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "clientKey" TEXT,
  UNIQUE (tenant_id, "grnNumber"), UNIQUE (tenant_id, "clientKey"));
CREATE TABLE "GoodsReceiptNoteItem" (
  ${TENANT_COL}, id TEXT PRIMARY KEY,
  "grnId" TEXT NOT NULL REFERENCES "GoodsReceiptNote"(id) ON DELETE CASCADE,
  "purchaseItemId" TEXT REFERENCES "PurchaseItem"(id),
  "productId" TEXT NOT NULL, "variantId" TEXT,
  "expectedQty" INT NOT NULL, "receivedQty" INT NOT NULL,
  "acceptedQty" INT NOT NULL, "rejectedQty" INT NOT NULL DEFAULT 0,
  "unitCost" DECIMAL(12,2) NOT NULL, "totalCost" DECIMAL(14,2) NOT NULL,
  "damageResponsibility" TEXT NOT NULL DEFAULT 'supplier',
  "freeOfCharge" BOOLEAN NOT NULL DEFAULT false, "lineWarehouseId" TEXT);
CREATE TABLE "CostingLot" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, "purchaseId" TEXT, "grnId" TEXT,
  "productId" TEXT NOT NULL, "variantId" TEXT,
  "warehouseId" TEXT NOT NULL REFERENCES "Warehouse"(id),
  "lotNumber" TEXT NOT NULL,
  "unitCost" DECIMAL(12,2) NOT NULL, "totalCost" DECIMAL(14,2) NOT NULL,
  quantity INT NOT NULL, "remainingQty" INT NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "transferId" TEXT, "sourceConsumptionId" TEXT UNIQUE,
  UNIQUE (tenant_id, "lotNumber"));
CREATE TABLE "PurchaseCounter" (
  ${TENANT_COL}, date TEXT NOT NULL, seq INT NOT NULL,
  PRIMARY KEY (tenant_id, date));
CREATE TABLE "SystemSetting" (
  ${TENANT_COL}, key TEXT NOT NULL, value TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL, PRIMARY KEY (tenant_id, key));
CREATE TABLE "InventoryLog" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, "productId" TEXT, "variantId" TEXT,
  "comboId" TEXT, quantity INT NOT NULL, type TEXT NOT NULL, reason TEXT,
  "performedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "ManagedStockLedger" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, "productId" TEXT, "variantId" TEXT,
  "comboId" TEXT, quantity INT NOT NULL,
  direction "MovementDirection" NOT NULL,
  type "ManagedStockMovementType" NOT NULL,
  "stockBefore" INT, "stockAfter" INT, "reservedBefore" INT,
  "reservedAfter" INT, "referenceType" "ReferenceEntity",
  "referenceId" TEXT, note TEXT, reason TEXT, "performedById" TEXT,
  "performedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "PhysicalInventory" (
  ${TENANT_COL}, id TEXT PRIMARY KEY,
  "productId" TEXT NOT NULL REFERENCES "Product"(id) ON DELETE CASCADE,
  "variantId" TEXT REFERENCES "ProductVariant"(id) ON DELETE CASCADE,
  "warehouseId" TEXT NOT NULL REFERENCES "Warehouse"(id),
  "binLocationId" TEXT, quantity INT NOT NULL DEFAULT 0,
  "reservedQuantity" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "PhysicalInventoryLedger" (
  ${TENANT_COL}, id TEXT PRIMARY KEY,
  "productId" TEXT NOT NULL REFERENCES "Product"(id) ON DELETE CASCADE,
  "variantId" TEXT REFERENCES "ProductVariant"(id) ON DELETE CASCADE,
  "warehouseId" TEXT NOT NULL REFERENCES "Warehouse"(id),
  quantity INT NOT NULL, direction "MovementDirection" NOT NULL,
  "stockBefore" INT NOT NULL, "stockAfter" INT NOT NULL,
  "reservedBefore" INT, "reservedAfter" INT, type TEXT NOT NULL,
  reason TEXT, "performedBy" TEXT, "unitCost" DECIMAL(12,2),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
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
const cacheA = { invalidateByPrefix: jest.fn(async () => undefined) };
const cacheB = { invalidateByPrefix: jest.fn(async () => undefined) };
const notifyA = { notifyStockChanged: jest.fn(async () => undefined) };
const notifyB = { notifyStockChanged: jest.fn(async () => undefined) };

const STRIP = new Set([
  'tenantId', 'id', 'supplierId', 'productId', 'variantId', 'purchaseId',
  'purchaseItemId', 'grnId', 'warehouseId', 'lineWarehouseId', 'createdAt',
  'updatedAt', 'receivedAt', 'performedAt', 'slug', 'sku', 'grnNumber',
  'lotNumber', 'referenceNo', 'orderDate', 'expectedDate',
  'physicalInventoryId', 'referenceId',
]);
function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return value.toISOString();
  if (Decimal.isDecimal(value)) {
    const s = String(value);
    // Pinned exact-vs-float 1.005-class (asserted raw separately).
    if (s === '1.87' || s === '1.88') return 'PINNED-TOTALCOST';
    if (s === '1091.87' || s === '1091.88') return 'PINNED-SUPPLIER';
    if (s === '1991.87' || s === '1991.88') return 'PINNED-SUPPLIER';
    return s;
  }
  if (typeof value === 'string')
    return value
      .replace(/GRN-\d{6}-\d{4}/g, 'GRN-X')
      .replace(/LOT-\d{6}-\d{4}/g, 'LOT-X')
      .replace(/991\.8[78]/g, 'PINNED');
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!STRIP.has(k)) out[k] = norm(v);
    }
    return out;
  }
  return value;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sortBy = (rows: any[], key: string) =>
  [...rows].sort((a, b) => Number(a[key]) - Number(b[key]));
// Tie-safe ordering for final-row views (unspecified DB order).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sortJson = (rows: any[]) =>
  [...rows].sort((a, b) =>
    JSON.stringify(norm(a)).localeCompare(JSON.stringify(norm(b))),
  );

const REGISTRY = {
  'purchases.grn': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'purchases.grn' }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 'golden' }, fn);

function svcA() {
  const stock = new StockService(
    prismaA, cacheA as never, {} as never, notifyA as never,
  );
  return new PurchasesService(
    prismaA, stock, new StockRouterService(prismaA),
    db as never, makeFlags(false), cacheA as never, notifyA as never,
  );
}
function svcB() {
  return new PurchasesService(
    prismaB, {} as never, new StockRouterService(prismaB),
    db as never, makeFlags(true), cacheB as never, notifyB as never,
  );
}

async function seed(tenant: string, s: string) {
  await db.withTenant(tenant, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    await q(
      `INSERT INTO "Supplier" (id, name, slug, "createdAt", "updatedAt", "totalPurchases", balance) VALUES ($1, 'Sup', $2, $3, $3, 1000, 100)`,
      [`sup-${s}`, `s1-${s}`, W],
    );
    await q(
      `INSERT INTO "Warehouse" (id, name, slug, "createdAt", "updatedAt") VALUES ($1, 'Main', $2, $3, $3)`,
      [`wh-${s}`, `wh-${s}`, W],
    );
    await q(
      `INSERT INTO "SystemSetting" (key, value, "updatedAt") VALUES ('inventory_enabled', 'true', $1)`,
      [W],
    );
    await q(
      `INSERT INTO "Product" (id, name, slug, type, "basePrice", stock, "availabilityMode", "manageStock", "createdAt", "updatedAt") VALUES
       ($1, 'P1', $2, 'simple', 100, 5, 'MANAGED_STOCK', true, $9, $9),
       ($3, 'P2', $4, 'simple', 50, 0, 'INVENTORY_CONTROLLED', true, $9, $9),
       ($5, 'P3', $6, 'simple', 10, 0, 'ALWAYS_IN_STOCK', false, $9, $9),
       ($7, 'P4', $8, 'variable', 100, 0, 'MANAGED_STOCK', true, $9, $9)`,
      [`prod-1-${s}`, `p1-${s}`, `prod-2-${s}`, `p2-${s}`,
       `prod-3-${s}`, `p3-${s}`, `prod-4-${s}`, `p4-${s}`, W],
    );
    await q(
      `INSERT INTO "ProductVariant" (id, "productId", sku, stock, "createdAt", "updatedAt") VALUES ($1, $2, $3, 2, $4, $4)`,
      [`var-4-${s}`, `prod-4-${s}`, `v4-${s}`, W],
    );
    await q(
      `INSERT INTO "PhysicalInventory" (id, "productId", "warehouseId", quantity, "createdAt", "updatedAt") VALUES ($1, $2, $3, 7, $6, $6), ($4, $5, $3, 3, $6, $6)`,
      [`phys-1-${s}`, `prod-1-${s}`, `wh-${s}`, `phys-2-${s}`, `prod-2-${s}`, W],
    );
    const po = async (
      id: string, status: string, total: number,
      items: Array<[string, string | null, string | null, number, number]>,
    ) => {
      await q(
        `INSERT INTO "Purchase" (id, "supplierId", "referenceNo", status, subtotal, total, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $5, $6, $6)`,
        [id, `sup-${s}`, `PO-${id}`, status, total, W],
      );
      for (const [pi, prod, variant, qty, bill] of items)
        await q(
          `INSERT INTO "PurchaseItem" (id, "purchaseId", "productId", "variantId", quantity, "unitPrice", "totalPrice", "totalBill") VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
          [pi, id, prod, variant, qty, bill / qty, bill],
        );
    };
    await po(`po1-${s}`, 'ordered', 1150, [
      [`pi1-${s}`, `prod-1-${s}`, null, 64, 10],
      [`pi2-${s}`, `prod-2-${s}`, null, 10, 500],
      [`pi3-${s}`, `prod-3-${s}`, null, 4, 40],
      [`pi4-${s}`, `prod-4-${s}`, `var-4-${s}`, 6, 600],
    ]);
    await po(`po2-${s}`, 'ordered', 1000, [[`pi5-${s}`, `prod-1-${s}`, null, 10, 1000]]);
    await po(`po3-${s}`, 'ordered', 1000, [[`pi6-${s}`, `prod-1-${s}`, null, 10, 1000]]);
    await po(`po4-${s}`, 'cancelled', 100, [[`pi7-${s}`, `prod-1-${s}`, null, 1, 100]]);
    await po(`po5-${s}`, 'ordered', 400, [[`pi8-${s}`, `prod-1-${s}`, null, 4, 400]]);
    await po(`po6-${s}`, 'ordered', 200, [[`pi9-${s}`, null, null, 2, 200]]);
  });
}

describeGolden('packet24B purchases.grn golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet24b] mode=${golden.mode} server=${golden.serverVersion}`);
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
      poolMax: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet24b',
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
        `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'GoodsReceiptNote'`,
      );
      expect(forced.rows[0].relforcerowsecurity).toBe(true);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "GoodsReceiptNote"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  const dtoPo1 = (s: string) => ({
    warehouseId: `wh-${s}`,
    notes: 'first receipt',
    items: [
      { purchaseItemId: `pi1-${s}`, receivedQty: 12, acceptedQty: 11, rejectedQty: 1, damageResponsibility: 'company' },
      { purchaseItemId: `pi2-${s}`, receivedQty: 10, acceptedQty: 9, rejectedQty: 1, damageResponsibility: 'supplier' },
      { purchaseItemId: `pi3-${s}`, receivedQty: 4, acceptedQty: 4, rejectedQty: 0 },
      { purchaseItemId: `pi4-${s}`, receivedQty: 6, acceptedQty: 5, rejectedQty: 1, damageResponsibility: 'supplier' },
    ],
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let grnA1: any; // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let grnB1: any;

  it('GRN PO1 mixed modes: zero-diff + pinned exact 1.88 vs 1.87', async () => {
    grnB1 = await inTenant(TENANT_B, () =>
      svcB().createGrn('po1-b', dtoPo1('b') as never, 'user-1', 'key-po1'));
    grnA1 = await inTenant(TENANT_A, () =>
      svcA().createGrn('po1-a', dtoPo1('a') as never, 'user-1', 'key-po1'));
    expect(grnB1.status).toBe('received');
    const line1B = grnB1.items.find((i: never) => (i as { expectedQty: number }).expectedQty === 64);
    const line1A = grnA1.items.find((i: never) => (i as { expectedQty: number }).expectedQty === 64);
    expect(String(line1B.totalCost)).toBe('1.88');
    expect(String(line1A.totalCost)).toBe('1.87');
    assertZeroDiff('grn return',
      norm({ ...grnA1, items: sortBy(grnA1.items, 'expectedQty') }),
      norm({ ...grnB1, items: sortBy(grnB1.items, 'expectedQty') }));

    const rows = async (prisma: never, s: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const p = prisma as any;
      return {
        purchase: await p.purchase.findFirst({ where: { id: `po1-${s}` } }),
        items: sortBy(await p.purchaseItem.findMany({ where: { purchaseId: `po1-${s}` } }), 'quantity'),
        supplier: await p.supplier.findFirst({ where: { id: `sup-${s}` } }),
        products: sortJson(await p.product.findMany({})),
        variant: await p.productVariant.findFirst({ where: { id: `var-4-${s}` } }),
        physical: sortJson(await p.physicalInventory.findMany({})),
        lots: sortJson(await p.costingLot.findMany({})),
        managedLedger: sortJson(await p.managedStockLedger.findMany({})),
        physicalLedger: sortJson(await p.physicalInventoryLedger.findMany({})),
        inventoryLog: sortJson(await p.inventoryLog.findMany({})),
        events: await p.purchaseEvent.findMany({ where: { purchaseId: `po1-${s}` } }),
      };
    };
    const a = await rows(prismaA, 'a');
    const b = await rows(prismaB, 'b');
    expect(b.purchase.status).toBe('partially_received');
    expect(String(b.supplier.balance)).toBe('1091.88');
    expect(String(a.supplier.balance)).toBe('1091.87');
    assertZeroDiff('final rows PO1', norm(a), norm(b));
    // Stock truth spot checks (B): managed 5+11, IC physical 3+9,
    // ALWAYS untouched, variant 2+5.
    const prod = (name: string) => b.products.find((x: { name: string }) => x.name === name);
    expect(prod('P1').managedStockQuantity).toBe(16);
    expect(prod('P2').managedStockQuantity).toBe(0);
    expect(prod('P3').managedStockQuantity).toBe(0);
    expect(b.variant.managedStockQuantity).toBe(7);
    expect(b.lots).toHaveLength(4);
    // Notify targets identical count; cache count pinned divergence.
    expect(notifyB.notifyStockChanged).toHaveBeenCalledTimes(5);
    expect(notifyA.notifyStockChanged).toHaveBeenCalledTimes(5);
    expect(cacheB.invalidateByPrefix).toHaveBeenCalledTimes(1);
    expect(cacheA.invalidateByPrefix).toHaveBeenCalledTimes(5);
  });

  it('clientKey replay: same GRN, no re-post', async () => {
    const replayB = await inTenant(TENANT_B, () =>
      svcB().createGrn('po1-b', dtoPo1('b') as never, 'user-1', 'key-po1'));
    const replayA = await inTenant(TENANT_A, () =>
      svcA().createGrn('po1-a', dtoPo1('a') as never, 'user-1', 'key-po1'));
    expect(replayB.id).toBe(grnB1.id);
    expect(replayA.id).toBe(grnA1.id);
    expect(await prismaB.goodsReceiptNote.count()).toBe(1);
    expect(String((await prismaB.supplier.findFirst({})).balance)).toBe('1091.88');
    expect(notifyB.notifyStockChanged).toHaveBeenCalledTimes(5);
  });

  it('partial -> complete PO2: status transitions zero-diff', async () => {
    const dto = (s: string, recv: number, acc: number, rej: number) => ({
      warehouseId: `wh-${s}`,
      items: [{ purchaseItemId: `pi5-${s}`, receivedQty: recv, acceptedQty: acc, rejectedQty: rej }],
    });
    await inTenant(TENANT_B, () => svcB().createGrn('po2-b', dto('b', 4, 4, 0) as never, 'user-1', 'k2a'));
    await inTenant(TENANT_A, () => svcA().createGrn('po2-a', dto('a', 4, 4, 0) as never, 'user-1', 'k2a'));
    expect((await prismaB.purchase.findFirst({ where: { id: 'po2-b' } })).status)
      .toBe('partially_received');
    const doneB = await inTenant(TENANT_B, () =>
      svcB().createGrn('po2-b', dto('b', 6, 5, 1) as never, 'user-1', 'k2b'));
    const doneA = await inTenant(TENANT_A, () =>
      svcA().createGrn('po2-a', dto('a', 6, 5, 1) as never, 'user-1', 'k2b'));
    assertZeroDiff('complete grn', norm(doneA), norm(doneB));
    expect((await prismaB.purchase.findFirst({ where: { id: 'po2-b' } })).status)
      .toBe('received');
    expect((await prismaA.purchase.findFirst({ where: { id: 'po2-a' } })).status)
      .toBe('received');
  });

  it('guards + isolation + rollback: identical failures, rows unchanged', async () => {
    const over = (s: string) => ({
      warehouseId: `wh-${s}`,
      items: [{ purchaseItemId: `pi5-${s}`, receivedQty: 1, acceptedQty: 1, rejectedQty: 0 }],
    });
    await expect(inTenant(TENANT_B, () =>
      svcB().createGrn('po2-b', over('b') as never, 'user-1', 'k-over'),
    )).rejects.toThrow(/exceeds remaining qty/);
    await expect(inTenant(TENANT_A, () =>
      svcA().createGrn('po2-a', over('a') as never, 'user-1', 'k-over'),
    )).rejects.toThrow(/exceeds remaining qty/);

    await expect(inTenant(TENANT_B, () =>
      svcB().createGrn('po4-b', {
        warehouseId: 'wh-b',
        items: [{ purchaseItemId: 'pi7-b', receivedQty: 1, acceptedQty: 1, rejectedQty: 0 }],
      } as never),
    )).rejects.toThrow('Cannot create GRN for a cancelled purchase');
    await expect(inTenant(TENANT_B, () =>
      svcB().createGrn('po3-b', {
        warehouseId: 'wh-nope',
        items: [{ purchaseItemId: 'pi6-b', receivedQty: 1, acceptedQty: 1, rejectedQty: 0 }],
      } as never),
    )).rejects.toThrow('Warehouse wh-nope not found');

    // Cross-tenant: B cannot see A's purchase or warehouse.
    await expect(inTenant(TENANT_B, () =>
      svcB().createGrn('po1-a', dtoPo1('a') as never, 'user-1', 'k-x'),
    )).rejects.toThrow('Purchase with ID po1-a not found');
    await expect(inTenant(TENANT_B, () =>
      svcB().createGrn('po3-b', {
        warehouseId: 'wh-a',
        items: [{ purchaseItemId: 'pi6-b', receivedQty: 1, acceptedQty: 1, rejectedQty: 0 }],
      } as never),
    )).rejects.toThrow('Warehouse wh-a not found');

    // Mid-tx rollback: ghost product fails in managed stock leg
    // after GRN/lot/counter writes; everything rolls back.
    const ghost = (s: string) => ({
      warehouseId: `wh-${s}`,
      items: [{
        purchaseItemId: `pi9-${s}`, productId: `ghost-${s}`,
        receivedQty: 2, acceptedQty: 2, rejectedQty: 0,
      }],
    });
    const beforeB = {
      grns: await prismaB.goodsReceiptNote.count(),
      lots: await prismaB.costingLot.count(),
      balance: String((await prismaB.supplier.findFirst({})).balance),
    };
    await expect(inTenant(TENANT_B, () =>
      svcB().createGrn('po6-b', ghost('b') as never, 'user-1', 'k-ghost'),
    )).rejects.toThrow('Product ghost-b not found');
    await expect(inTenant(TENANT_A, () =>
      svcA().createGrn('po6-a', ghost('a') as never, 'user-1', 'k-ghost'),
    )).rejects.toThrow('Product ghost-a not found');
    expect(await prismaB.goodsReceiptNote.count()).toBe(beforeB.grns);
    expect(await prismaB.costingLot.count()).toBe(beforeB.lots);
    expect(String((await prismaB.supplier.findFirst({})).balance))
      .toBe(beforeB.balance);
    expect((await prismaB.purchaseItem.findFirst({ where: { id: 'pi9-b' } })).receivedQty)
      .toBe(0);
  });

  it('parallel GRN same PO: one wins, loser over-remaining, single posting', async () => {
    const run = async (tenant: string, s: string, svc: () => PurchasesService) => {
      const dto = (key: string) => ({
        warehouseId: `wh-${s}`,
        items: [{ purchaseItemId: `pi6-${s}`, receivedQty: 6, acceptedQty: 6, rejectedQty: 0 }],
      });
      const results = await Promise.allSettled([
        inTenant(tenant, () => svc().createGrn(`po3-${s}`, dto('x') as never, 'user-1', `k-par-1-${s}`)),
        inTenant(tenant, () => svc().createGrn(`po3-${s}`, dto('y') as never, 'user-1', `k-par-2-${s}`)),
      ]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      const bad = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(ok).toHaveLength(1);
      expect(bad).toHaveLength(1);
      expect(String(bad[0].reason?.message ?? bad[0].reason))
        .toMatch(/exceeds remaining qty/);
    };
    await run(TENANT_B, 'b', svcB);
    await run(TENANT_A, 'a', svcA);
    for (const [prisma, s] of [[prismaA, 'a'], [prismaB, 'b']] as const) {
      expect((await prisma.purchaseItem.findFirst({ where: { id: `pi6-${s}` } })).receivedQty)
        .toBe(6);
      expect(await prisma.goodsReceiptNote.count({ where: { purchaseId: `po3-${s}` } }))
        .toBe(1);
    }
  });

  it('concurrent same clientKey: one posting, both return winner', async () => {
    const run = async (tenant: string, s: string, svc: () => PurchasesService) => {
      const dto = () => ({
        warehouseId: `wh-${s}`,
        items: [{ purchaseItemId: `pi8-${s}`, receivedQty: 4, acceptedQty: 4, rejectedQty: 0 }],
      });
      const [r1, r2] = await Promise.all([
        inTenant(tenant, () => svc().createGrn(`po5-${s}`, dto() as never, 'user-1', `k-same-${s}`)),
        inTenant(tenant, () => svc().createGrn(`po5-${s}`, dto() as never, 'user-1', `k-same-${s}`)),
      ]);
      expect(r1.id).toBe(r2.id);
    };
    await run(TENANT_B, 'b', svcB);
    // PINNED Prisma bug (flag OFF preserved): replay is checked
    // only pre-tx; the Serializable retry revalidates remaining
    // and conflicts before ever hitting the clientKey unique.
    // Drizzle checks replay inside the tx, so the retry returns
    // the winner (hardening divergence, exactly-once kept both).
    const dtoA = () => ({
      warehouseId: 'wh-a',
      items: [{ purchaseItemId: 'pi8-a', receivedQty: 4, acceptedQty: 4, rejectedQty: 0 }],
    });
    const resultsA = await Promise.allSettled([
      inTenant(TENANT_A, () => svcA().createGrn('po5-a', dtoA() as never, 'user-1', 'k-same-a')),
      inTenant(TENANT_A, () => svcA().createGrn('po5-a', dtoA() as never, 'user-1', 'k-same-a')),
    ]);
    expect(resultsA.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const badA = resultsA.filter(
      (r) => r.status === 'rejected',
    ) as PromiseRejectedResult[];
    expect(badA).toHaveLength(1);
    expect(String(badA[0].reason?.message ?? badA[0].reason))
      .toMatch(/exceeds remaining qty/);
    for (const [prisma, s] of [[prismaA, 'a'], [prismaB, 'b']] as const) {
      expect(await prisma.goodsReceiptNote.count({ where: { purchaseId: `po5-${s}` } }))
        .toBe(1);
      expect((await prisma.purchaseItem.findFirst({ where: { id: `pi8-${s}` } })).receivedQty)
        .toBe(4);
      expect((await prisma.purchase.findFirst({ where: { id: `po5-${s}` } })).status)
        .toBe('received');
    }
  });
});
