import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '../../database/shared-types';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PurchasesService } from '../purchases.service';
import { PurchasesDrizzleRepository } from '../purchases-drizzle.repository';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet22 batch E
 * (DEC-22): granular 'purchases.create' money closure — create +
 * items-bearing update totals, counter mint, recomputeStatus leaf.
 * Tenant A = Prisma (flag off), tenant B = Drizzle (flag on,
 * injected registry), identical seeds/inputs, zero-diff views +
 * final rows EXCEPT pinned exact-money divergences:
 *  - unitPrice 1.005/3: exact 0.34 vs float 0.33
 *  - 'created' event subtotal 0.1+0.2: exact 0.3 vs
 *    float 0.30000000000000004
 * REFUSED/PINNED, not exercised on Drizzle: createGrn stock/FIFO
 * legs (StockService joins Prisma tx; Serializable closure split
 * would break exactly-once), shortClose/cancel.
 *
 * Env-gated so the unit suite stays DB-free; coordinator should
 * move to test/golden/ and drop the gate.
 * Run: PACKET22E_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet22e-purchases-create
 */
const describeGolden =
  process.env.PACKET22E_GOLDEN === '1' ? describe : describe.skip;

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
  'PurchaseCounter', 'PurchaseEvent', 'GoodsReceiptNote',
  'GoodsReceiptNoteItem',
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
CREATE TABLE "Product" (${TENANT_COL}, id TEXT PRIMARY KEY, type TEXT NOT NULL DEFAULT 'simple');
CREATE TABLE "ProductVariant" (${TENANT_COL}, id TEXT PRIMARY KEY, "productId" TEXT NOT NULL);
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
CREATE TABLE "PurchaseCounter" (
  ${TENANT_COL}, date TEXT NOT NULL, seq INT NOT NULL,
  PRIMARY KEY (tenant_id, date));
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
  "receivedQty" INT NOT NULL, "acceptedQty" INT NOT NULL,
  "rejectedQty" INT NOT NULL DEFAULT 0);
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
const createdIds: Record<string, string> = {};

const STRIP = new Set([
  'tenantId', 'id', 'supplierId', 'productId', 'variantId', 'purchaseId',
  'createdAt', 'updatedAt', 'referenceNo',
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
const sortItems = (view: any) => ({
  ...view,
  items: [...(view.items ?? [])].sort((a, b) =>
    String(a.totalBill).localeCompare(String(b.totalBill)),
  ),
});

const REGISTRY = Object.fromEntries(
  ['purchases.reads', 'purchases.writes', 'purchases.create'].map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'purchases.create' }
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
const dhakaYYMMDD = () => {
  const now = new Date(Date.now() + 6 * 60 * 60 * 1000);
  return `${String(now.getUTCFullYear()).slice(2)}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
};

describeGolden('packet22E purchases.create money golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet22e] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet22e',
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
    for (const [tenant, s] of [[TENANT_A, 'a'], [TENANT_B, 'b']] as const) {
      await db.withTenant(tenant, async (tx) => {
        await tx.query(
          `INSERT INTO "Supplier" (id, name, slug, "createdAt", "updatedAt") VALUES ($1, 'Sup', 's1', $2, $2)`,
          [`sup-${s}`, W],
        );
        await tx.query(
          `INSERT INTO "Product" (id, type) VALUES ($1, 'simple'), ($2, 'variable')`,
          [`prod-simple-${s}`, `prod-var-${s}`],
        );
        await tx.query(
          `INSERT INTO "ProductVariant" (id, "productId") VALUES ($1, $2)`,
          [`var-1-${s}`, `prod-var-${s}`],
        );
      });
    }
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

  it('create: zero-diff view+rows+event+counter', async () => {
    const dto = (s: string) => ({
      supplierId: `sup-${s}`,
      referenceNo: 'VENDOR-9',
      notes: 'hello',
      orderDate: '2026-12-01T00:00:00.000Z',
      expectedDate: '2026-12-10T00:00:00.000Z',
      items: [
        { productId: `prod-simple-${s}`, quantity: 2, totalBill: 250.5 },
        { productId: `prod-var-${s}`, variantId: `var-1-${s}`, quantity: 3, totalBill: 100 },
      ],
    });
    const viewB = await inTenant(TENANT_B, () => svc(prismaB, true).create(dto('b') as never));
    const viewA = await inTenant(TENANT_A, () => svc(prismaA, false).create(dto('a') as never));
    createdIds.a = viewA.id;
    createdIds.b = viewB.id;
    expect(viewA.referenceNo).toMatch(/^PO-\d{6}-0001$/);
    expect(viewB.referenceNo).toMatch(/^PO-\d{6}-0001$/);
    assertZeroDiff('create view', norm(sortItems(viewA)), norm(sortItems(viewB)));
    const rowsA = await prismaA.purchase.findMany({ include: { items: true } });
    const rowsB = await prismaB.purchase.findMany({ include: { items: true } });
    assertZeroDiff('create rows', norm(rowsA.map(sortItems)), norm(rowsB.map(sortItems)));
    const evA = await prismaA.purchaseEvent.findMany();
    const evB = await prismaB.purchaseEvent.findMany();
    assertZeroDiff('created event', norm(evA), norm(evB));
    expect(evB[0].message).toContain('৳350.5');
    const counterB = await prismaB.purchaseCounter.findMany();
    expect(counterB).toHaveLength(1);
    expect(counterB[0].seq).toBe(1);
  });

  it('pinned divergence: unitPrice 1.005/3 exact 0.34 vs float 0.33', async () => {
    const dto = (s: string) => ({
      supplierId: `sup-${s}`,
      orderDate: '2026-12-01T00:00:00.000Z',
      items: [{ productId: `prod-simple-${s}`, quantity: 3, totalBill: 1.005 }],
    });
    const viewB = await inTenant(TENANT_B, () => svc(prismaB, true).create(dto('b') as never));
    const viewA = await inTenant(TENANT_A, () => svc(prismaA, false).create(dto('a') as never));
    expect(String(viewA.items[0].unitPrice)).toBe('0.33');
    expect(String(viewB.items[0].unitPrice)).toBe('0.34');
    // Everything else zero-diff once the pinned field is removed.
    const stripUnit = (v: never) => {
      const n = norm(v) as { items: Array<Record<string, unknown>> };
      delete n.items[0].unitPrice;
      return n;
    };
    assertZeroDiff('divergence rest', stripUnit(viewA as never), stripUnit(viewB as never));
    expect(String(viewB.subtotal)).toBe('1.01');
    expect(String(viewA.subtotal)).toBe('1.01');
  });

  it('pinned divergence: event subtotal 0.1+0.2 exact vs float string', async () => {
    const dto = (s: string) => ({
      supplierId: `sup-${s}`,
      items: [
        { productId: `prod-simple-${s}`, quantity: 1, totalBill: 0.1 },
        { productId: `prod-simple-${s}`, quantity: 1, totalBill: 0.2 },
      ],
    });
    const viewB = await inTenant(TENANT_B, () => svc(prismaB, true).create(dto('b') as never));
    const viewA = await inTenant(TENANT_A, () => svc(prismaA, false).create(dto('a') as never));
    expect(String(viewA.subtotal)).toBe('0.3');
    expect(String(viewB.subtotal)).toBe('0.3');
    const evA = await prismaA.purchaseEvent.findFirst({
      where: { purchaseId: viewA.id },
    });
    const evB = await prismaB.purchaseEvent.findFirst({
      where: { purchaseId: viewB.id },
    });
    expect(evA.message).toContain('0.30000000000000004');
    expect(evB.message).toContain('৳0.3');
    expect(evB.data).toEqual({ items: 2, subtotal: 0.3 });
  });

  it('items update: zero-diff view+rows; GRN-locked 409 both, unchanged', async () => {
    const dto = (s: string) => ({
      notes: 'edited',
      items: [{ productId: `prod-simple-${s}`, quantity: 4, totalBill: 99.99 }],
    });
    const viewB = await inTenant(TENANT_B, () =>
      svc(prismaB, true).update(createdIds.b, dto('b') as never));
    const viewA = await inTenant(TENANT_A, () =>
      svc(prismaA, false).update(createdIds.a, dto('a') as never));
    assertZeroDiff('update view', norm(sortItems(viewA)), norm(sortItems(viewB)));
    expect(String(viewB.total)).toBe('99.99');
    expect(viewB.status).toBe('ordered');
    expect(viewB.grns).toEqual([]);

    for (const [tenant, s, id] of [
      [TENANT_A, 'a', createdIds.a],
      [TENANT_B, 'b', createdIds.b],
    ] as const) {
      await db.withTenant(tenant, async (tx) => {
        await tx.query(
          `INSERT INTO "GoodsReceiptNote" (id, "grnNumber", "purchaseId", "warehouseId", "createdAt") VALUES ($1, $2, $3, 'wh-1', $4)`,
          [`grn-lock-${s}`, `GRN-LOCK-${s}`, id, W],
        );
      });
    }
    await expect(
      inTenant(TENANT_B, () => svc(prismaB, true).update(createdIds.b, dto('b') as never)),
    ).rejects.toThrow('Only notes can be updated after goods have been received');
    await expect(
      inTenant(TENANT_A, () => svc(prismaA, false).update(createdIds.a, dto('a') as never)),
    ).rejects.toThrow('Only notes can be updated after goods have been received');
    const afterB = await prismaB.purchase.findFirst({
      where: { id: createdIds.b }, include: { items: true },
    });
    expect(String(afterB.total)).toBe('99.99');
    expect(afterB.items).toHaveLength(1);
  });

  it('isolation: cross-tenant update/supplier 404, A untouched', async () => {
    const beforeA = norm(await prismaA.purchase.findMany());
    await expect(
      inTenant(TENANT_B, () =>
        svc(prismaB, true).update(createdIds.a, {
          items: [{ productId: 'prod-simple-b', quantity: 1, totalBill: 5 }],
        } as never)),
    ).rejects.toThrow(`Purchase with ID ${createdIds.a} not found`);
    await expect(
      inTenant(TENANT_B, () =>
        svc(prismaB, true).create({
          supplierId: 'sup-a',
          items: [{ productId: 'prod-simple-b', quantity: 1, totalBill: 5 }],
        } as never)),
    ).rejects.toThrow('Supplier with ID sup-a not found');
    assertZeroDiff('isolation A untouched', beforeA, norm(await prismaA.purchase.findMany()));
  });

  it('rollback: bad second item leaves no rows and counter unmoved', async () => {
    const before = await prismaB.purchase.count();
    const counterBefore = (await prismaB.purchaseCounter.findMany())[0].seq;
    await expect(
      inTenant(TENANT_B, () =>
        svc(prismaB, true).create({
          supplierId: 'sup-b',
          items: [
            { productId: 'prod-simple-b', quantity: 1, totalBill: 5 },
            { productId: 'ghost', quantity: 1, totalBill: 5 },
          ],
        } as never)),
    ).rejects.toThrow('Product ghost not found');
    expect(await prismaB.purchase.count()).toBe(before);
    expect((await prismaB.purchaseCounter.findMany())[0].seq).toBe(counterBefore);
  });

  it('exactly-once: referenceNo unique collision -> P2002 both, tx rolled back', async () => {
    const date = dhakaYYMMDD();
    for (const [tenant, s] of [[TENANT_A, 'a'], [TENANT_B, 'b']] as const) {
      await db.withTenant(tenant, async (tx) => {
        await tx.query(
          `INSERT INTO "Purchase" (id, "supplierId", "referenceNo", status, subtotal, total, "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, 'ordered', 1, 1, $4, $4)`,
          [`po-collide-${s}`, `sup-${s}`, `PO-${date}-9999`, W],
        );
        await tx.query(
          `INSERT INTO "PurchaseCounter" (date, seq) VALUES ($1, 9998) ` +
            `ON CONFLICT (tenant_id, date) DO UPDATE SET seq = 9998`,
          [date],
        );
      });
    }
    const dto = (s: string) => ({
      supplierId: `sup-${s}`,
      items: [{ productId: `prod-simple-${s}`, quantity: 1, totalBill: 5 }],
    });
    const errB = await inTenant(TENANT_B, () =>
      svc(prismaB, true).create(dto('b') as never)).catch((e) => e);
    expect(errB.code).toBe('P2002');
    const errA = await inTenant(TENANT_A, () =>
      svc(prismaA, false).create(dto('a') as never)).catch((e) => e);
    expect(errA.code).toBe('P2002');
    // Counter increment rolled back with the failed tx on both paths.
    expect((await prismaB.purchaseCounter.findMany())[0].seq).toBe(9998);
    expect((await prismaA.purchaseCounter.findMany())[0].seq).toBe(9998);
    // Restore counters below collision for later tests.
    for (const tenant of [TENANT_A, TENANT_B]) {
      await db.withTenant(tenant, async (tx) => {
        await tx.query(`UPDATE "PurchaseCounter" SET seq = 100 WHERE date = $1`, [date]);
      });
    }
  });

  it('leaves: recomputeStatusInTx scenarios + GRN/LOT shared counter', async () => {
    const repo = new PurchasesDrizzleRepository(db);
    await db.withTenant(TENANT_B, async (tx) => {
      await tx.query(
        `INSERT INTO "Purchase" (id, "supplierId", "referenceNo", status, subtotal, total, "createdAt", "updatedAt") ` +
          `VALUES ('po-status-b', 'sup-b', 'PO-STATUS-B', 'ordered', 10, 10, $1, $1)`,
        [W],
      );
      await tx.query(
        `INSERT INTO "PurchaseItem" (id, "purchaseId", "productId", quantity, "unitPrice", "totalPrice", "totalBill", "shortClosedQty") ` +
          `VALUES ('pi-1-b', 'po-status-b', 'prod-simple-b', 5, 1, 5, 5, 1), ('pi-2-b', 'po-status-b', 'prod-simple-b', 2, 1, 2, 2, 0)`,
      );
      await tx.query(
        `INSERT INTO "GoodsReceiptNote" (id, "grnNumber", "purchaseId", "warehouseId", "createdAt") ` +
          `VALUES ('grn-status-b', 'GRN-STATUS-B', 'po-status-b', 'wh-1', $1)`,
        [W],
      );
      // pi-1: accepted 3 + rejected 1 + shortClosed 1 = 5 done; pi-2 untouched.
      await tx.query(
        `INSERT INTO "GoodsReceiptNoteItem" (id, "grnId", "purchaseItemId", "receivedQty", "acceptedQty", "rejectedQty") ` +
          `VALUES ('gri-1-b', 'grn-status-b', 'pi-1-b', 4, 3, 1)`,
      );
      expect(
        await repo.recomputeStatusInTx(tx as never, TENANT_B, 'po-status-b', 'ordered'),
      ).toBe('partially_received');
      await tx.query(
        `INSERT INTO "GoodsReceiptNoteItem" (id, "grnId", "purchaseItemId", "receivedQty", "acceptedQty", "rejectedQty") ` +
          `VALUES ('gri-2-b', 'grn-status-b', 'pi-2-b', 2, 2, 0)`,
      );
      expect(
        await repo.recomputeStatusInTx(tx as never, TENANT_B, 'po-status-b', 'ordered'),
      ).toBe('received');
      // Cross-tenant / unknown purchase: no items -> fallback.
      expect(
        await repo.recomputeStatusInTx(tx as never, TENANT_A, 'po-status-b', 'ordered'),
      ).toBe('ordered');
      const grnNo = await repo.mintNumberInTx(tx as never, TENANT_B, 'GRN');
      const lotNo = await repo.mintNumberInTx(tx as never, TENANT_B, 'LOT');
      expect(grnNo).toMatch(/^GRN-\d{6}-0101$/);
      expect(lotNo).toMatch(/^LOT-\d{6}-0102$/);
    });
  });

  it('concurrency: 5 parallel creates mint unique consecutive PO numbers', async () => {
    const views = await Promise.all(
      Array.from({ length: 5 }, () =>
        inTenant(TENANT_B, () =>
          svc(prismaB, true).create({
            supplierId: 'sup-b',
            items: [{ productId: 'prod-simple-b', quantity: 1, totalBill: 10 }],
          } as never),
        ),
      ),
    );
    const refs = views.map((v) => v.referenceNo);
    expect(new Set(refs).size).toBe(5);
    const seqs = refs.map((r) => Number(r.split('-').pop())).sort((x, y) => x - y);
    expect(seqs).toEqual([103, 104, 105, 106, 107]);
  });
});
