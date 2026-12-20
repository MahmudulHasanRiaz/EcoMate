import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '../../database/shared-types';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PurchasesService } from '../purchases.service';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet23 batch E
 * (DEC-22): granular 'purchases.short-close' + 'purchases.cancel'
 * whole closures. Tenant A = Prisma (flags off), tenant B =
 * Drizzle (flags on, injected registry), identical seeds/inputs,
 * zero-diff views (incl. buildSummary) + final rows + events.
 * No money/stock leg in either closure, so NO pinned divergence
 * is expected; summary float display math is identical code on
 * identical Decimal inputs.
 * PINNED, not exercised on Drizzle: createGrn (Serializable
 * stock closure; StockService private Prisma-tx legs, no SQL
 * leaf, in-tx cache/notify side effects) and refunds
 * cancelToo/targetStatusId stock release.
 *
 * Env-gated so the unit suite stays DB-free.
 * Run: PACKET23E_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet23e-short-close-cancel
 */
const describeGolden =
  process.env.PACKET23E_GOLDEN === '1' ? describe : describe.skip;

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
  'CostingLot',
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
  "warehouseId" TEXT NOT NULL, "receivedBy" TEXT,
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
  "warehouseId" TEXT NOT NULL, "lotNumber" TEXT NOT NULL,
  "unitCost" DECIMAL(12,2) NOT NULL, "totalCost" DECIMAL(14,2) NOT NULL,
  quantity INT NOT NULL, "remainingQty" INT NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "transferId" TEXT, "sourceConsumptionId" TEXT UNIQUE,
  UNIQUE (tenant_id, "lotNumber"));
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
  'tenantId', 'id', 'supplierId', 'productId', 'variantId', 'purchaseId',
  'purchaseItemId', 'grnId', 'warehouseId', 'createdAt', 'updatedAt',
  'receivedAt', 'slug', 'sku', 'grnNumber', 'lotNumber', 'referenceNo',
  'orderDate', 'expectedDate',
]);
function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return value.toISOString();
  if (Decimal.isDecimal(value)) return String(value);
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
const byQty = (view: any) => ({
  ...view,
  items: [...(view.items ?? [])].sort(
    (a, b) => Number(a.quantity) - Number(b.quantity),
  ),
  summary: view.summary
    ? {
        ...view.summary,
        items: [...view.summary.items].sort(
          (a, b) => Number(a.ordered) - Number(b.ordered),
        ),
      }
    : view.summary,
});

const REGISTRY = Object.fromEntries(
  ['purchases.short-close', 'purchases.cancel'].map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'purchases.short-close,purchases.cancel',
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
  new PurchasesService(prisma, {} as never, {} as never, db as never, makeFlags(on));

async function seed(tenant: string, s: string) {
  await db.withTenant(tenant, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    await q(
      `INSERT INTO "Supplier" (id, name, slug, "createdAt", "updatedAt") VALUES ($1, 'Sup', $2, $3, $3)`,
      [`sup-${s}`, `s1-${s}`, W],
    );
    await q(
      `INSERT INTO "Product" (id, name, slug, "basePrice", "createdAt", "updatedAt") VALUES ($1, 'P1', $2, 100, $3, $3), ($4, 'P2', $5, 50, $3, $3)`,
      [`prod-1-${s}`, `p1-${s}`, W, `prod-2-${s}`, `p2-${s}`],
    );
    // PO1: partially received; item1 qty10 received4 accepted3
    // rejected1 shortClosed1; item2 qty5 untouched.
    await q(
      `INSERT INTO "Purchase" (id, "supplierId", "referenceNo", status, subtotal, total, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'partially_received', 1250, 1250, $4, $4)`,
      [`po1-${s}`, `sup-${s}`, `PO-1-${s}`, W],
    );
    await q(
      `INSERT INTO "PurchaseItem" (id, "purchaseId", "productId", quantity, "unitPrice", "totalPrice", "totalBill", "receivedQty", "shortClosedQty") VALUES ($1, $2, $3, 10, 100, 1000, 1000, 4, 1), ($4, $2, $5, 5, 50, 250, 250, 0, 0)`,
      [`pi1-${s}`, `po1-${s}`, `prod-1-${s}`, `pi2-${s}`, `prod-2-${s}`],
    );
    await q(
      `INSERT INTO "GoodsReceiptNote" (id, "grnNumber", "purchaseId", "warehouseId", "receivedBy", "receivedAt", status, "createdAt") VALUES ($1, $2, $3, 'wh-1', 'user-0', $4, 'received', $4)`,
      [`grn1-${s}`, `GRN-1-${s}`, `po1-${s}`, W],
    );
    await q(
      `INSERT INTO "GoodsReceiptNoteItem" (id, "grnId", "purchaseItemId", "productId", "expectedQty", "receivedQty", "acceptedQty", "rejectedQty", "unitCost", "totalCost") VALUES ($1, $2, $3, $4, 10, 4, 3, 1, 100, 300)`,
      [`gi1-${s}`, `grn1-${s}`, `pi1-${s}`, `prod-1-${s}`],
    );
    await q(
      `INSERT INTO "CostingLot" (id, "purchaseId", "grnId", "productId", "warehouseId", "lotNumber", "unitCost", "totalCost", quantity, "remainingQty", "receivedAt", "createdAt") VALUES ($1, $2, $3, $4, 'wh-1', $5, 100, 300, 3, 3, $6, $6)`,
      [`lot1-${s}`, `po1-${s}`, `grn1-${s}`, `prod-1-${s}`, `LOT-1-${s}`, W],
    );
    // PO2: ordered, for cancel.
    await q(
      `INSERT INTO "Purchase" (id, "supplierId", "referenceNo", status, subtotal, total, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'ordered', 300, 300, $4, $4)`,
      [`po2-${s}`, `sup-${s}`, `PO-2-${s}`, W],
    );
    await q(
      `INSERT INTO "PurchaseItem" (id, "purchaseId", "productId", quantity, "unitPrice", "totalPrice", "totalBill", "receivedQty", "shortClosedQty") VALUES ($1, $2, $3, 3, 100, 300, 300, 0, 1)`,
      [`pi3-${s}`, `po2-${s}`, `prod-1-${s}`],
    );
    // PO3: cancelled + PO4: received, for guards.
    await q(
      `INSERT INTO "Purchase" (id, "supplierId", "referenceNo", status, subtotal, total, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'cancelled', 0, 0, $4, $4), ($5, $2, $6, 'received', 0, 0, $4, $4)`,
      [`po3-${s}`, `sup-${s}`, `PO-3-${s}`, W, `po4-${s}`, `PO-4-${s}`],
    );
    await q(
      `INSERT INTO "Purchase" (id, "supplierId", "referenceNo", status, subtotal, total, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'ordered', 0, 0, $4, $4)`,
      [`po5-${s}`, `sup-${s}`, `PO-5-${s}`, W],
    );
  });
}

describeGolden('packet23E purchases.short-close/cancel golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet23e] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet23e',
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
        `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'Purchase'`,
      );
      expect(forced.rows[0].relforcerowsecurity).toBe(true);
      const none = await client.query(`SELECT count(*)::text AS n FROM "Purchase"`);
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('shortClose partial: zero-diff view+summary+rows+event', async () => {
    const dto = (s: string) => ({
      items: [
        { purchaseItemId: `pi1-${s}`, qty: 5, reason: ' supplier short ' },
        { purchaseItemId: `pi2-${s}`, qty: 2, reason: 'damaged in transit' },
      ],
    });
    const viewB = await inTenant(TENANT_B, () =>
      svc(prismaB, true).shortClose('po1-b', dto('b') as never, 'user-1'));
    const viewA = await inTenant(TENANT_A, () =>
      svc(prismaA, false).shortClose('po1-a', dto('a') as never, 'user-1'));
    // item1 done (3+1+6>=10), item2 not (0+0+2<5) -> partially_received
    expect(viewB.status).toBe('partially_received');
    assertZeroDiff('shortClose view', norm(byQty(viewA)), norm(byQty(viewB)));
    const evA = await prismaA.purchaseEvent.findMany({ where: { purchaseId: 'po1-a' } });
    const evB = await prismaB.purchaseEvent.findMany({ where: { purchaseId: 'po1-b' } });
    // Event data embeds tenant-suffixed item ids; compare shape fields.
    const evShape = (evs: never[]) =>
      (evs as Array<Record<string, unknown>>).map((e) => ({
        type: e.type, message: e.message, performedBy: e.performedBy,
        status: (e.data as Record<string, unknown>).status,
        lines: ((e.data as Record<string, unknown>).lines as Array<Record<string, unknown>>)
          .map((l) => ({ qty: l.qty, reason: l.reason })),
      }));
    assertZeroDiff('shortClose event', evShape(evA), evShape(evB));
    expect(evB[0].message).toBe('Short-closed 7 unit(s) across 2 line(s)');
  });

  it('shortClose to completion: status received, zero-diff', async () => {
    const dto = (s: string) => ({
      items: [{ purchaseItemId: `pi2-${s}`, qty: 3, reason: 'rest short' }],
    });
    const viewB = await inTenant(TENANT_B, () =>
      svc(prismaB, true).shortClose('po1-b', dto('b') as never, 'user-1'));
    const viewA = await inTenant(TENANT_A, () =>
      svc(prismaA, false).shortClose('po1-a', dto('a') as never, 'user-1'));
    expect(viewB.status).toBe('received');
    assertZeroDiff('shortClose complete view', norm(byQty(viewA)), norm(byQty(viewB)));
  });

  it('cancel: zero-diff view+summary+rows+event, remainder closed', async () => {
    const viewB = await inTenant(TENANT_B, () =>
      svc(prismaB, true).cancel('po2-b', { reason: ' vendor gone ' } as never, 'user-2'));
    const viewA = await inTenant(TENANT_A, () =>
      svc(prismaA, false).cancel('po2-a', { reason: ' vendor gone ' } as never, 'user-2'));
    expect(viewB.status).toBe('cancelled');
    expect(viewB.items[0].shortClosedQty).toBe(3);
    expect(viewB.items[0].shortCloseReason).toBe('PO cancelled: vendor gone');
    assertZeroDiff('cancel view', norm(byQty(viewA)), norm(byQty(viewB)));
    const evA = await prismaA.purchaseEvent.findMany({ where: { purchaseId: 'po2-a' } });
    const evB = await prismaB.purchaseEvent.findMany({ where: { purchaseId: 'po2-b' } });
    assertZeroDiff('cancel event', norm(evA), norm(evB));
    expect(evB[0].data).toEqual({ closedQty: 2, reason: 'vendor gone' });
  });

  it('guards identical both paths, rows unchanged (rollback)', async () => {
    const cases: Array<[string, string, () => Promise<unknown>, () => Promise<unknown>]> = [
      ['shortClose cancelled', 'Purchase is cancelled',
        () => svc(prismaA, false).shortClose('po3-a', { items: [] } as never),
        () => svc(prismaB, true).shortClose('po3-b', { items: [] } as never)],
      ['shortClose received', 'Purchase is already fully received',
        () => svc(prismaA, false).shortClose('po4-a', { items: [] } as never),
        () => svc(prismaB, true).shortClose('po4-b', { items: [] } as never)],
      ['cancel cancelled', 'Purchase is already cancelled',
        () => svc(prismaA, false).cancel('po3-a', { reason: 'x' } as never),
        () => svc(prismaB, true).cancel('po3-b', { reason: 'x' } as never)],
      ['cancel received', 'Purchase is fully received — cancel is no longer possible',
        () => svc(prismaA, false).cancel('po4-a', { reason: 'x' } as never),
        () => svc(prismaB, true).cancel('po4-b', { reason: 'x' } as never)],
      ['cancel no reason', 'A reason is required to cancel a purchase',
        () => svc(prismaA, false).cancel('po5-a', { reason: ' ' } as never),
        () => svc(prismaB, true).cancel('po5-b', { reason: ' ' } as never)],
    ];
    for (const [, message, runA, runB] of cases) {
      await expect(inTenant(TENANT_B, runB)).rejects.toThrow(message);
      await expect(inTenant(TENANT_A, runA)).rejects.toThrow(message);
    }
    // Over-remaining second line rolls back the first line's write.
    await expect(inTenant(TENANT_B, () =>
      svc(prismaB, true).shortClose('po2-b', {
        items: [{ purchaseItemId: 'pi3-b', qty: 1, reason: 'x' }],
      } as never),
    )).rejects.toThrow('Purchase is cancelled');
    const itemsB = await prismaB.purchaseItem.findMany({ orderBy: { id: 'asc' } });
    const itemsA = await prismaA.purchaseItem.findMany({ orderBy: { id: 'asc' } });
    assertZeroDiff('final items', norm(itemsA), norm(itemsB));
    const purchasesB = await prismaB.purchase.findMany({ orderBy: { referenceNo: 'asc' } });
    const purchasesA = await prismaA.purchase.findMany({ orderBy: { referenceNo: 'asc' } });
    assertZeroDiff('final purchases', norm(purchasesA), norm(purchasesB));
  });

  it('isolation: cross-tenant shortClose/cancel 404, A untouched', async () => {
    const beforeA = norm(await prismaA.purchase.findMany({ orderBy: { id: 'asc' } }));
    await expect(inTenant(TENANT_B, () =>
      svc(prismaB, true).shortClose('po1-a', {
        items: [{ purchaseItemId: 'pi1-a', qty: 1, reason: 'x' }],
      } as never),
    )).rejects.toThrow('Purchase with ID po1-a not found');
    await expect(inTenant(TENANT_B, () =>
      svc(prismaB, true).cancel('po1-a', { reason: 'x' } as never),
    )).rejects.toThrow('Purchase with ID po1-a not found');
    assertZeroDiff('isolation A untouched', beforeA,
      norm(await prismaA.purchase.findMany({ orderBy: { id: 'asc' } })));
  });
});
