import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DiscountsService } from '../discounts.service';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden, packet26 batch A (DEC-13/DEC-22): exact-money discount
 * engine on 'discounts.evaluate'. Tenant A = Prisma float path
 * (flag OFF), tenant B = Drizzle exact path (flag ON standalone +
 * InTx leaf), identical seeds.
 * PINNED DIVERGENCE (asserted, not zero-diff): 50% of 4.27 ->
 * A 2.13 (float round2), B standalone 2.14 (number shape kept),
 * B InTx '2.14' (exact fixed-2dp string, packet25-D §4 contract
 * for orders.create). Cap scaling reconciles lines/byDiscount/
 * total to the poisha. Isolation: A-only rule never leaks into B.
 * Cap race / rollback / zero-diff shape: packet25a golden.
 *
 * Env-gated so the unit suite stays DB-free.
 * Run: PACKET26A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet26a-discounts-exact --runInBand
 */
const describeGolden =
  process.env.PACKET26A_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-01T10:00:00.000Z');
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
  'Discount', 'DiscountApplication', 'Category', 'Product',
  'ProductCategory', 'ProductVariant', 'Order',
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
CREATE TABLE "Discount" (${TENANT_COL}, id TEXT PRIMARY KEY,
  title TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'SITEWIDE',
  "categoryIds" TEXT[] NOT NULL DEFAULT '{}',
  "productIds" TEXT[] NOT NULL DEFAULT '{}',
  type TEXT NOT NULL DEFAULT 'percentage',
  value DECIMAL(10,2) NOT NULL, "minOrderAmount" DECIMAL(10,2),
  "startsAt" TIMESTAMP(3), "endsAt" TIMESTAMP(3),
  "isActive" BOOLEAN NOT NULL DEFAULT true, "minQuantity" INT,
  "excludeSaleItems" BOOLEAN NOT NULL DEFAULT false,
  "maxDiscountAmount" DECIMAL(10,2),
  "combineWithCoupon" BOOLEAN NOT NULL DEFAULT true,
  "maxUses" INT, "maxUsesPerCustomer" INT,
  "firstOrderOnly" BOOLEAN NOT NULL DEFAULT false,
  priority INT NOT NULL DEFAULT 0,
  "variantIds" TEXT[] NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Order" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "customerId" TEXT, "guestPhone" TEXT, "trashedAt" TIMESTAMP(3));
CREATE TABLE "DiscountApplication" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "discountId" TEXT NOT NULL, "orderId" TEXT NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Category" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "parentId" TEXT);
CREATE TABLE "Product" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "categoryId" TEXT, "basePrice" DECIMAL(10,2) NOT NULL,
  "salePrice" DECIMAL(10,2));
CREATE TABLE "ProductCategory" (${TENANT_COL},
  "productId" TEXT NOT NULL, "categoryId" TEXT NOT NULL,
  PRIMARY KEY ("productId", "categoryId"));
CREATE TABLE "ProductVariant" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "productId" TEXT NOT NULL, price DECIMAL(10,2),
  "salePrice" DECIMAL(10,2));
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

const REGISTRY = Object.fromEntries(
  ['discounts.reads', 'discounts.writes', 'discounts.evaluate'].map((k) => [
    k, { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'discounts.evaluate' }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 'golden' }, fn);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = (prisma: any, on: boolean, campaigns = true) =>
  new DiscountsService(
    prisma,
    { canUse: () => campaigns } as never,
    db as never,
    makeFlags(on),
  );

async function seed(tenant: string, s: string) {
  await db.withTenant(tenant, async (tx) => {
    await tx.query(
      `INSERT INTO "Product" (id, "categoryId", "basePrice", "salePrice") VALUES ` +
        `($1, NULL, 4.27, NULL), ($2, NULL, 10.01, NULL)`,
      [`p1-${s}`, `p-cap-${s}`],
    );
    await tx.query(
      `INSERT INTO "Discount" (id, title, scope, type, value, priority, "createdAt", "updatedAt") ` +
        `VALUES ($1, 'Half', 'SITEWIDE', 'percentage', 50, 1, $3, $3), ` +
        `($2, 'Capped half', 'PRODUCT', 'percentage', 50, 9, $3, $3)`,
      [`d-half-${s}`, `d-cap-${s}`, '2026-11-01 10:01:00'],
    );
    await tx.query(
      `UPDATE "Discount" SET "productIds" = $2, "maxDiscountAmount" = 10 WHERE id = $1`,
      [`d-cap-${s}`, [`p-cap-${s}`]],
    );
  });
}

describeGolden('packet26A exact-money discounts.evaluate golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet26a] mode=${golden.mode} server=${golden.serverVersion}`);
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
      lockTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet26a',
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

  it('pinned divergence: 50% of 4.27 -> Prisma 2.13, standalone exact 2.14, InTx string 2.14', async () => {
    const cartA = { items: [{ productId: 'p1-a', quantity: 1, unitPrice: 4.27 }] };
    const cartB = { items: [{ productId: 'p1-b', quantity: 1, unitPrice: 4.27 }] };
    const a = await inTenant(TENANT_A, () =>
      svc(prismaA, false).evaluateForCart(cartA as never, prismaA, NOW),
    );
    expect(a.autoDiscount).toBe(2.13);
    const bStandalone = await inTenant(TENANT_B, () =>
      svc(prismaB, true).evaluateForCart(cartB as never, prismaB, NOW),
    );
    expect(bStandalone).toEqual({
      subtotal: 4.27,
      autoDiscount: 2.14,
      lines: [{ productId: 'p1-b', discountId: 'd-half-b', discountTitle: 'Half', amount: 2.14 }],
      byDiscount: [{ discountId: 'd-half-b', discountTitle: 'Half', amount: 2.14 }],
      skipped: [],
    });
    const bInTx = await db.withTenant(TENANT_B, (tx) =>
      svc(prismaB, true).evaluateForCartDrizzle(
        tx, TENANT_B,
        { items: [{ productId: 'p1-b', quantity: 1, unitPrice: '4.27' }] },
        NOW, { customerKey: { userId: 'u1' } },
      ),
    );
    expect(bInTx).toEqual({
      subtotal: '4.27',
      autoDiscount: '2.14',
      lines: [{ productId: 'p1-b', discountId: 'd-half-b', discountTitle: 'Half', amount: '2.14' }],
      byDiscount: [{ discountId: 'd-half-b', discountTitle: 'Half', amount: '2.14' }],
      skipped: [],
    });
  });

  it('cap scaling reconciles to the poisha: 3x 50% of 10.01 capped at 10.00', async () => {
    const res = await db.withTenant(TENANT_B, (tx) =>
      svc(prismaB, true).evaluateForCartDrizzle(
        tx, TENANT_B,
        {
          items: [1, 2, 3].map(() => ({
            productId: 'p-cap-b', quantity: 1, unitPrice: '10.01',
          })),
        },
        NOW, { customerKey: { userId: 'u1' } },
      ),
    );
    expect(res.lines.map((l) => l.amount)).toEqual(['3.34', '3.33', '3.33']);
    expect(res.byDiscount).toEqual([
      { discountId: 'd-cap-b', discountTitle: 'Capped half', amount: '10.00' },
    ]);
    expect(res.autoDiscount).toBe('10.00');
    expect(res.subtotal).toBe('30.03');
  });

  it('isolation: A-only 99% rule never leaks into B exact evaluate', async () => {
    await db.withTenant(TENANT_A, (tx) =>
      tx.query(
        `INSERT INTO "Discount" (id, title, scope, type, value, priority, "createdAt", "updatedAt") ` +
          `VALUES ('d-aonly-a', 'A only', 'SITEWIDE', 'percentage', 99, 99, $1, $1)`,
        [W],
      ),
    );
    const b = await inTenant(TENANT_B, () =>
      svc(prismaB, true).evaluateForCart(
        { items: [{ productId: 'p1-b', quantity: 1, unitPrice: 4.27 }] } as never,
        prismaB, NOW,
      ),
    );
    expect(b.autoDiscount).toBe(2.14);
  });

  it('entitlement off InTx: exact string subtotal, zero discount', async () => {
    const res = await db.withTenant(TENANT_B, (tx) =>
      svc(prismaB, true, false).evaluateForCartDrizzle(
        tx, TENANT_B,
        { items: [{ productId: 'p1-b', quantity: 2, unitPrice: '4.27' }] },
        NOW,
      ),
    );
    expect(res).toEqual({
      subtotal: '8.54', autoDiscount: '0.00', lines: [], byDiscount: [], skipped: [],
    });
  });
});
