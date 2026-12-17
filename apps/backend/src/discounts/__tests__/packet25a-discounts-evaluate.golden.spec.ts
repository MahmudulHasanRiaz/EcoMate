import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DiscountsService } from '../discounts.service';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden equivalence + isolation + concurrency, packet25 batch A
 * (DEC-22): 'discounts.evaluate' SQL InTx leaf. Tenant A = Prisma
 * (flags off), tenant B = Drizzle (flag on standalone + InTx leaf
 * inside a caller withTenant tx), identical seeds/inputs,
 * zero-diff evaluate results (subtotal/autoDiscount/lines/
 * byDiscount/skipped incl. cap + first-order + coupon-present
 * reasons, category subtree, variant narrowing, sale exclusion).
 * Packet26-A: InTx leaf amounts are exact fixed-2dp strings;
 * norm() maps them to numbers for the zero-diff compare against
 * the Prisma float shape (seed amounts are whole taka, so no
 * divergence here — the 2.14-vs-2.13 pin is packet26a golden).
 * PINNED hardenings (asserted, not zero-diff): tenant-predicated
 * ORDER BY id FOR UPDATE cap lock (Prisma lock has no tenant
 * predicate; live Prisma coupon lock untouched), rules read
 * in-tx, cross-tenant rows count/match nothing, cap race
 * serializes on the lock so exactly one racer applies.
 *
 * Env-gated so the unit suite stays DB-free.
 * Run: PACKET25A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet25a-discounts-evaluate --runInBand
 */
const describeGolden =
  process.env.PACKET25A_GOLDEN === '1' ? describe : describe.skip;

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

/** Strip tenant suffix (-a/-b) from ids for zero-diff compare. */
function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (typeof value === 'string') {
    if (/^-?\d+\.\d{2}$/.test(value)) return Number(value);
    return value.replace(/-[ab]$/, '');
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, norm(v)]),
    );
  }
  return value;
}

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
const svc = (prisma: any, on: boolean) =>
  new DiscountsService(
    prisma,
    { canUse: () => true } as never,
    db as never,
    makeFlags(on),
  );

async function seed(tenant: string, s: string) {
  await db.withTenant(tenant, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    await q(
      `INSERT INTO "Category" (id, "parentId") VALUES ($1, NULL), ($2, $1), ($3, NULL)`,
      [`cat-root-${s}`, `cat-child-${s}`, `cat-other-${s}`],
    );
    await q(
      `INSERT INTO "Product" (id, "categoryId", "basePrice", "salePrice") VALUES ` +
        `($1, $2, 1000, NULL), ($3, NULL, 500, 400), ($4, NULL, 200, NULL)`,
      [`p1-${s}`, `cat-child-${s}`, `p2-${s}`, `p3-${s}`],
    );
    await q(
      `INSERT INTO "ProductCategory" ("productId", "categoryId") VALUES ($1, $2)`,
      [`p1-${s}`, `cat-child-${s}`],
    );
    await q(
      `INSERT INTO "ProductVariant" (id, "productId", price, "salePrice") VALUES ` +
        `($1, $2, 500, 400), ($3, $4, 200, NULL)`,
      [`v1-${s}`, `p2-${s}`, `v2-${s}`, `p3-${s}`],
    );
    // Rules, createdAt ascending = engine input order.
    const disc = (
      id: string, title: string, scope: string, type: string, value: number,
      extra: string, params: unknown[], minute: number,
    ) =>
      q(
        `INSERT INTO "Discount" (id, title, scope, type, value, "createdAt", "updatedAt" ${extra}) ` +
          `VALUES ($1, $2, $3, $4, $5, $6, $6 ${params.map((_, i) => `, $${7 + i}`).join('')})`,
        [id, title, scope, type, value, `2026-11-01 10:${String(minute).padStart(2, '0')}:00`, ...params],
      );
    await disc(`d-site-${s}`, 'Sitewide', 'SITEWIDE', 'percentage', 10,
      ', "maxUses", "maxUsesPerCustomer", "firstOrderOnly", priority', [5, 2, true, 1], 1);
    await disc(`d-cat-${s}`, 'Category flat', 'CATEGORY', 'flat', 50,
      ', "categoryIds", priority', [[`cat-root-${s}`], 5], 2);
    await disc(`d-prod-${s}`, 'Product sale-excl', 'PRODUCT', 'percentage', 20,
      ', "productIds", "variantIds", "excludeSaleItems", priority',
      [[`p2-${s}`], [`v1-${s}`], true, 10], 3);
    await disc(`d-coupon-${s}`, 'No coupon combo', 'SITEWIDE', 'percentage', 5,
      ', "combineWithCoupon", priority', [false, 0], 4);
    await disc(`d-totalcap-${s}`, 'Total cap', 'SITEWIDE', 'percentage', 15,
      ', "maxUses", priority', [1, 3], 5);
    await disc(`d-percust-${s}`, 'Per customer', 'SITEWIDE', 'percentage', 12,
      ', "maxUsesPerCustomer", priority', [1, 4], 6);
    await disc(`d-capped-${s}`, 'Capped total', 'SITEWIDE', 'percentage', 50,
      ', "maxDiscountAmount", priority', [30, 2], 7);
    await disc(`d-race-${s}`, 'Race cap', 'SITEWIDE', 'percentage', 10,
      ', "maxUses", priority', [1, 6], 8);
    await disc(`d-expired-${s}`, 'Expired', 'SITEWIDE', 'percentage', 90,
      ', "endsAt", priority', ['2026-11-15 10:00:00', 99], 9);
    await disc(`d-future-${s}`, 'Future', 'SITEWIDE', 'percentage', 90,
      ', "startsAt", priority', ['2026-12-15 10:00:00', 99], 10);
    await disc(`d-inactive-${s}`, 'Inactive', 'SITEWIDE', 'percentage', 90,
      ', "isActive", priority', [false, 99], 11);
    await q(
      `INSERT INTO "Order" (id, "customerId", "guestPhone", "trashedAt") VALUES ` +
        `($1, 'u1', '+8801', NULL), ($2, 'u9', '+8809', $3)`,
      [`ord-prior-${s}`, `ord-trashed-${s}`, W],
    );
    await q(
      `INSERT INTO "DiscountApplication" (id, "discountId", "orderId", amount, "createdAt") VALUES ` +
        `($1, $2, $3, 10, $4), ($5, $6, $3, 10, $4), ($7, $8, $3, 10, $4)`,
      [
        `app-site-${s}`, `d-site-${s}`, `ord-prior-${s}`, W,
        `app-total-${s}`, `d-totalcap-${s}`,
        `app-percust-${s}`, `d-percust-${s}`,
      ],
    );
  });
}

const cart = (s: string, coupon = false) => ({
  items: [
    { productId: `p1-${s}`, quantity: 2, unitPrice: 1000 },
    { productId: `p2-${s}`, variantId: `v1-${s}`, quantity: 1, unitPrice: 400, addonAmount: 20 },
    { productId: `p3-${s}`, variantId: `v2-${s}`, quantity: 3, unitPrice: 200 },
  ],
  ...(coupon ? { couponCode: 'SAVE10' } : {}),
});

describeGolden('packet25A discounts.evaluate golden', () => {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet25a] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet25a',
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
        `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'Discount'`,
      );
      expect(forced.rows[0].relforcerowsecurity).toBe(true);
      const none = await client.query(`SELECT count(*)::text AS n FROM "Discount"`);
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('public cart + coupon: zero-diff (subtree, variant, sale-excl, coupon-present, caps)', async () => {
    const a = await inTenant(TENANT_A, () =>
      svc(prismaA, false).evaluateForCart(cart('a', true) as never, prismaA, NOW),
    );
    const b = await inTenant(TENANT_B, () =>
      svc(prismaB, true).evaluateForCart(cart('b', true) as never, prismaB, NOW),
    );
    assertZeroDiff('public coupon evaluate', norm(a), norm(b));
    expect(b.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'coupon-present' }),
        expect.objectContaining({ reason: 'usage-cap-reached' }),
      ]),
    );
    expect(b.autoDiscount).toBeGreaterThan(0);
  });

  it('order path returning customer: zero-diff InTx leaf vs Prisma tx (first-order + per-customer drops)', async () => {
    const opts = { customerKey: { userId: 'u1', phone: '+8801' } };
    const a = await inTenant(TENANT_A, () =>
      svc(prismaA, false).evaluateForCart(cart('a') as never, prismaA, NOW, opts),
    );
    const b = await db.withTenant(TENANT_B, (tx) =>
      svc(prismaB, true).evaluateForCartDrizzle(tx, TENANT_B, cart('b') as never, NOW, opts),
    );
    assertZeroDiff('order returning evaluate', norm(a), norm(b));
    expect(b.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'not-first-order' }),
        expect.objectContaining({ reason: 'per-customer-cap-reached' }),
      ]),
    );
  });

  it('order path new customer (phone only): zero-diff, gated rules kept', async () => {
    const opts = { customerKey: { phone: '+8802' } };
    const a = await inTenant(TENANT_A, () =>
      svc(prismaA, false).evaluateForCart(cart('a') as never, prismaA, NOW, opts),
    );
    const b = await db.withTenant(TENANT_B, (tx) =>
      svc(prismaB, true).evaluateForCartDrizzle(tx, TENANT_B, cart('b') as never, NOW, opts),
    );
    assertZeroDiff('order new evaluate', norm(a), norm(b));
  });

  it('empty cart: zero-diff', async () => {
    const a = await inTenant(TENANT_A, () =>
      svc(prismaA, false).evaluateForCart({ items: [] } as never, prismaA, NOW),
    );
    const b = await inTenant(TENANT_B, () =>
      svc(prismaB, true).evaluateForCart({ items: [] } as never, prismaB, NOW),
    );
    assertZeroDiff('empty evaluate', norm(a), norm(b));
    expect(b).toEqual({ subtotal: 0, autoDiscount: 0, lines: [], byDiscount: [], skipped: [] });
  });

  it('isolation: A-only rule + applications never leak into B evaluate', async () => {
    const before = await inTenant(TENANT_B, () =>
      svc(prismaB, true).evaluateForCart(cart('b') as never, prismaB, NOW, {
        customerKey: { userId: 'u1', phone: '+8801' },
      }),
    );
    await db.withTenant(TENANT_A, async (tx) => {
      await tx.query(
        `INSERT INTO "Discount" (id, title, scope, type, value, priority, "createdAt", "updatedAt") ` +
          `VALUES ('d-aonly-a', 'A only', 'SITEWIDE', 'percentage', 99, 99, $1, $1)`,
        [W],
      );
      await tx.query(
        `INSERT INTO "DiscountApplication" (id, "discountId", "orderId", amount, "createdAt") ` +
          `VALUES ('app-aonly-a', 'd-site-b', 'ord-prior-a', 10, $1)`,
        [W],
      );
    });
    const after = await inTenant(TENANT_B, () =>
      svc(prismaB, true).evaluateForCart(cart('b') as never, prismaB, NOW, {
        customerKey: { userId: 'u1', phone: '+8801' },
      }),
    );
    assertZeroDiff('B unchanged by A rows', norm(before), norm(after));
  });

  it('concurrency: cap race on d-race (maxUses=1) — exactly one racer applies', async () => {
    const attempt = (n: number) =>
      db.withTenant(
        TENANT_B,
        async (tx) => {
          const res = await svc(prismaB, true).evaluateForCartDrizzle(
            tx, TENANT_B, cart('b') as never, NOW,
            { customerKey: { userId: `racer-${n}` } },
          );
          const won = res.byDiscount.some((d) => d.discountId === 'd-race-b');
          if (won) {
            await tx.query(
              `INSERT INTO "Order" (id, "customerId") VALUES ($1, $2)`,
              [`ord-race-${n}-b`, `racer-${n}`],
            );
            await tx.query(
              `INSERT INTO "DiscountApplication" (id, "discountId", "orderId", amount, "createdAt") ` +
                `VALUES ($1, 'd-race-b', $2, 10, $3)`,
              [`app-race-${n}-b`, `ord-race-${n}-b`, W],
            );
          }
          return won;
        },
        { accessMode: 'read-write', operationClass: 'money' },
      );
    const results = await Promise.all([attempt(1), attempt(2)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const count = await db.withTenant(TENANT_B, async (tx) => {
      const rows = await tx.query(
        `SELECT count(*)::text AS n FROM "DiscountApplication" da ` +
          `WHERE da.tenant_id = $1 AND da."discountId" = 'd-race-b'`,
        [TENANT_B],
      );
      return Number(rows[0].n);
    });
    expect(count).toBe(1);
  });

  it('rollback: evaluate + insert then throw leaves no application, lock released', async () => {
    await expect(
      db.withTenant(
        TENANT_B,
        async (tx) => {
          await svc(prismaB, true).evaluateForCartDrizzle(
            tx, TENANT_B, cart('b') as never, NOW,
            { customerKey: { userId: 'rollback-user' } },
          );
          await tx.query(
            `INSERT INTO "DiscountApplication" (id, "discountId", "orderId", amount, "createdAt") ` +
              `VALUES ('app-rollback-b', 'd-site-b', 'ord-prior-b', 10, $1)`,
            [W],
          );
          throw new Error('rollback probe');
        },
        { accessMode: 'read-write', operationClass: 'money' },
      ),
    ).rejects.toThrow('rollback probe');
    const rows = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT count(*)::text AS n FROM "DiscountApplication" da ` +
          `WHERE da.tenant_id = $1 AND da.id = 'app-rollback-b'`,
        [TENANT_B],
      ),
    );
    expect(rows[0].n).toBe('0');
    // Lock released: a fresh evaluate completes.
    const res = await inTenant(TENANT_B, () =>
      svc(prismaB, true).evaluateForCart(cart('b') as never, prismaB, NOW),
    );
    expect(res.autoDiscount).toBeGreaterThan(0);
  });
});
