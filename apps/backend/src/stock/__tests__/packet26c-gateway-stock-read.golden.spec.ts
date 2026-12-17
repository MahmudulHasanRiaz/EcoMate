import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import {
  assertEligibleAssetAccount,
  assertGatewayUsableOnSurface,
  findConfiguredGateway,
  normalizeAccountId,
  requireConfiguredGateway,
  resolveConfiguredGatewayCode,
  resolveGatewayAccountId,
  resolvePaymentAccountId,
} from '../../payments/payment-account';
import {
  assertEligibleAssetAccountInTx,
  assertGatewayUsableOnSurfaceInTx,
  findConfiguredGatewayInTx,
  normalizeAccountIdInTx,
  requireConfiguredGatewayInTx,
  resolveConfiguredGatewayCodeInTx,
  resolveGatewayAccountIdInTx,
  resolvePaymentAccountIdInTx,
} from '../../payments/payment-account-drizzle';
import { StockRouterService } from '../stock-router.service';
import { StockService } from '../stock.service';
import {
  hasExistingPhysicalReservationInTx,
  isInventoryManagementEnabledInTx,
  physicalAvailabilityByWarehouseInTx,
} from '../stock-read-drizzle';

/**
 * Golden equivalence + isolation, packet26 batch C (DEC-22):
 * gateway/asset InTx leaves (payment-account-drizzle.ts) +
 * stock-read InTx leaves (stock-read-drizzle.ts), the
 * orders.create legs 19/23 prerequisite SQL (PACKET-25-D).
 * No closure key, no live caller, flag OFF. Tenant A = real
 * Prisma helpers (RLS alone, tenant A GUC pool), tenant B =
 * leaves inside DatabaseService.withTenant, identical seed,
 * zero-diff results + identical error messages.
 * physicalAvailabilityByWarehouse is private on OrdersService;
 * tenant A runs its exact Prisma groupBy query verbatim.
 * PINNED: cross-tenant ids/codes read as absent on the leaf
 * (explicit tenant_id predicate); deterministic ORDER BY id /
 * warehouseId where Prisma order was unspecified.
 *
 * Env-gated so the unit suite stays DB-free.
 * Run: PACKET26C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet26c-gateway-stock-read.golden --runInBand
 */
const describeGolden =
  process.env.PACKET26C_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN
    RAISE EXCEPTION 'tenant context missing';
  END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TABLE "SystemSetting" (
  ${TENANT_COL}, "key" TEXT NOT NULL, "value" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("tenant_id","key")
);
CREATE TABLE "Account" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "code" TEXT NOT NULL,
  "name" TEXT NOT NULL, "type" "AccountType" NOT NULL,
  "isGroup" BOOLEAN NOT NULL DEFAULT false,
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PaymentGateway" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "code" TEXT NOT NULL,
  "name" TEXT NOT NULL, "type" TEXT NOT NULL,
  "paymentOptionType" "PaymentOptionType" NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false, "accountId" TEXT,
  "showOnStorefront" BOOLEAN NOT NULL DEFAULT true,
  "showOnAdmin" BOOLEAN NOT NULL DEFAULT true,
  "showOnPos" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "PaymentGateway_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PhysicalInventory" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "productId" TEXT NOT NULL,
  "variantId" TEXT, "warehouseId" TEXT NOT NULL,
  "binLocationId" TEXT, "quantity" INTEGER NOT NULL DEFAULT 0,
  "reservedQuantity" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  CONSTRAINT "PhysicalInventory_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PhysicalReservation" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "orderId" TEXT NOT NULL,
  "orderItemId" TEXT NOT NULL, "cycleId" TEXT NOT NULL,
  "productId" TEXT NOT NULL, "variantId" TEXT,
  "warehouseId" TEXT NOT NULL, "quantity" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE', ${STAMPS},
  CONSTRAINT "PhysicalReservation_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ComboComponentPhysicalReservation" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "componentId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL, "cycleId" TEXT NOT NULL,
  "productId" TEXT NOT NULL, "variantId" TEXT,
  "warehouseId" TEXT NOT NULL, "quantity" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE', ${STAMPS},
  CONSTRAINT "ComboComponentPhysicalReservation_pkey" PRIMARY KEY ("id")
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['SystemSetting','Account','PaymentGateway',
    'PhysicalInventory','PhysicalReservation',
    'ComboComponentPhysicalReservation'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "SystemSetting" ("key","value","updatedAt") VALUES ('inventory_enabled','true',$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "Account" (id,code,name,type,"isGroup","isActive","createdAt","updatedAt") VALUES
       ($1,'cash-in-hand','Cash in Hand','asset',false,true,$3,$3),
       ($2,'bank-group','Bank Group','asset',true,true,$3,$3)`,
      [`acc-${sfx}`, `grp-${sfx}`, W],
    );
    await tx.query(
      `INSERT INTO "PaymentGateway" (id,code,name,type,"paymentOptionType",enabled,"accountId","showOnPos","createdAt","updatedAt") VALUES
       ($1,'bkash','bKash','manual','PARTIAL_PAYMENT',true,$3,false,$4,$4),
       ($2,'cod','Cash on Delivery','cash','CASH_ON_DELIVERY',true,NULL,true,$4,$4)`,
      [`gw-bkash-${sfx}`, `gw-cod-${sfx}`, `acc-${sfx}`, W],
    );
    // Split bins: w1 = (6-1)+(4-2)=7 over 2 rows, w2 = 5-5=0;
    // variant row + other-product row must not leak in.
    await tx.query(
      `INSERT INTO "PhysicalInventory" (id,"productId","variantId","warehouseId","binLocationId",quantity,"reservedQuantity","createdAt","updatedAt") VALUES
       ('pi1-${sfx}','p1',NULL,'w1','bin1',6,1,$1,$1),
       ('pi2-${sfx}','p1',NULL,'w1','bin2',4,2,$1,$1),
       ('pi3-${sfx}','p1',NULL,'w2',NULL,5,5,$1,$1),
       ('pi4-${sfx}','p1','v1','w1',NULL,99,0,$1,$1),
       ('pi5-${sfx}','p2',NULL,'w1',NULL,50,0,$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "PhysicalReservation" (id,"orderId","orderItemId","cycleId","productId","warehouseId",quantity,status,"createdAt","updatedAt") VALUES
       ('pr1-${sfx}','o1','i1','c1','p1','w1',2,'ACTIVE',$1,$1),
       ('pr2-${sfx}','o2','i2','c1','p1','w1',1,'RELEASED',$1,$1),
       ('pr3-${sfx}','o3','i3','c2','p1','w1',1,'CONSUMED',$1,$1)`,
      [W],
    );
    await tx.query(
      `INSERT INTO "ComboComponentPhysicalReservation" (id,"componentId","orderId","cycleId","productId","warehouseId",quantity,status,"createdAt","updatedAt") VALUES
       ('cr1-${sfx}','comp1','o1','c1','p1','w1',2,'ACTIVE',$1,$1),
       ('cr2-${sfx}','comp2','o1','c1','p1','w1',1,'RESTORED',$1,$1)`,
      [W],
    );
  });
}

/** Strip tenant-suffix ids so A/B shapes compare zero-diff. */
const norm = (v: unknown) =>
  JSON.parse(
    JSON.stringify(v ?? null).replace(/-(a|b)"/g, '-X"'),
  ) as unknown;

const leaf = <T>(fn: (tx: never) => Promise<T>) =>
  db.withTenant(TENANT_B, fn as never, {
    accessMode: 'read-only',
    operationClass: 'read',
  });

describeGolden('packet26c gateway + stock-read InTx leaves golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet26c] mode=${golden.mode} server=${golden.serverVersion}`);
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
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet26c',
    };
    db = new DatabaseService({ config });
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('gateway find/require zero-diff + unknown/blank errors identical', async () => {
    for (const code of ['bkash', 'cod', 'nope', 'BKASH']) {
      const a = await findConfiguredGateway(prismaA, code);
      const b = await leaf((tx) => findConfiguredGatewayInTx(tx, TENANT_B, code));
      assertZeroDiff(`find ${code}`, norm(a), norm(b));
    }
    const a = await requireConfiguredGateway(prismaA, 'bkash');
    const b = await leaf((tx) => requireConfiguredGatewayInTx(tx, TENANT_B, 'bkash'));
    assertZeroDiff('require bkash', norm(a), norm(b));
    await expect(requireConfiguredGateway(prismaA, 'xyz')).rejects.toThrow(
      'Unknown payment gateway "xyz"',
    );
    await expect(
      leaf((tx) => requireConfiguredGatewayInTx(tx, TENANT_B, 'xyz')),
    ).rejects.toThrow('Unknown payment gateway "xyz"');
    await expect(
      leaf((tx) => requireConfiguredGatewayInTx(tx, TENANT_B, ' ')),
    ).rejects.toThrow('Payment gateway is required');
  });

  it('asset eligibility + resolve/normalize account zero-diff + errors', async () => {
    const a = await assertEligibleAssetAccount(prismaA, 'acc-a');
    const b = await leaf((tx) => assertEligibleAssetAccountInTx(tx, TENANT_B, 'acc-b'));
    assertZeroDiff('eligible', norm(a), norm(b));
    await expect(assertEligibleAssetAccount(prismaA, 'grp-a')).rejects.toThrow(
      'is not an active, non-group Asset account',
    );
    await expect(
      leaf((tx) => assertEligibleAssetAccountInTx(tx, TENANT_B, 'grp-b')),
    ).rejects.toThrow('is not an active, non-group Asset account');
    // Cross-tenant account id reads as not-found on the leaf.
    await expect(
      leaf((tx) => assertEligibleAssetAccountInTx(tx, TENANT_B, 'acc-a')),
    ).rejects.toThrow('Account acc-a not found');

    expect(
      await resolvePaymentAccountId(prismaA, { accountId: 'acc-a', gatewayAccountId: 'x' }),
    ).toBe('acc-a');
    expect(
      await leaf((tx) =>
        resolvePaymentAccountIdInTx(tx, TENANT_B, { accountId: 'acc-b', gatewayAccountId: 'x' }),
      ),
    ).toBe('acc-b');
    expect(await resolvePaymentAccountId(prismaA, { gatewayAccountId: 'g' })).toBe('g');
    expect(
      await leaf((tx) => resolvePaymentAccountIdInTx(tx, TENANT_B, { gatewayAccountId: 'g' })),
    ).toBe('g');
    expect(await normalizeAccountId(prismaA, '')).toBeNull();
    expect(await leaf((tx) => normalizeAccountIdInTx(tx, TENANT_B, ''))).toBeNull();
    expect(await leaf((tx) => normalizeAccountIdInTx(tx, TENANT_B, undefined))).toBeUndefined();
  });

  it('resolveCode / resolveGatewayAccountId / surface zero-diff', async () => {
    for (const raw of ['bkash', 'BKASH', 'b-kash!', 'CASH_ON_DELIVERY', 'cash', 'cod', 'unknown', '  ']) {
      const a = await resolveConfiguredGatewayCode(prismaA, raw);
      const b = await leaf((tx) => resolveConfiguredGatewayCodeInTx(tx, TENANT_B, raw));
      expect(b).toBe(a);
    }
    for (const code of ['bkash', 'BKASH', 'cod', 'nope', '']) {
      const a = await resolveGatewayAccountId(prismaA, code);
      const b = await leaf((tx) => resolveGatewayAccountIdInTx(tx, TENANT_B, code));
      expect(norm(b)).toEqual(norm(a));
    }
    await expect(assertGatewayUsableOnSurface(prismaA, 'bkash', 'pos')).rejects.toThrow(
      'not available on POS',
    );
    await expect(
      leaf((tx) => assertGatewayUsableOnSurfaceInTx(tx, TENANT_B, 'bkash', 'pos')),
    ).rejects.toThrow('not available on POS');
    await expect(assertGatewayUsableOnSurface(prismaA, 'legacy', 'pos')).resolves.toBeUndefined();
    await expect(
      leaf((tx) => assertGatewayUsableOnSurfaceInTx(tx, TENANT_B, 'legacy', 'pos')),
    ).resolves.toBeUndefined();
  });

  it('stock reads zero-diff: flag, reservation existence, availability', async () => {
    const router = new StockRouterService(prismaA);
    expect(await router.isInventoryManagementEnabled()).toBe(true);
    expect(await leaf((tx) => isInventoryManagementEnabledInTx(tx, TENANT_B))).toBe(true);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stock = new StockService(prismaA, {} as any, {} as any);
    const cases: [string, string?, string?, string?][] = [
      ['o1', 'i1', undefined, 'c1'],
      ['o1', 'i1', undefined, 'cX'],
      ['o1'],
      ['o2', 'i2'],
      ['o3', 'i3', undefined, 'c2'],
      ['oX', 'i1'],
      ['o1', undefined, 'comp1', 'c1'],
      ['o1', undefined, 'comp2'],
      ['o1', undefined, 'compX'],
    ];
    for (const [oid, iid, comp, cyc] of cases) {
      const a = await stock.hasExistingPhysicalReservation(oid, iid, comp, cyc);
      const b = await leaf((tx) =>
        hasExistingPhysicalReservationInTx(tx, TENANT_B, oid, iid, comp, cyc),
      );
      expect(b).toBe(a);
    }

    // Tenant A: OrdersService.physicalAvailabilityByWarehouse's
    // exact Prisma groupBy, verbatim.
    const prismaAvailability = async (productId: string, variantId?: string | null) => {
      const groups = await prismaA.physicalInventory.groupBy({
        by: ['warehouseId'],
        where: { productId, variantId: variantId || null },
        _sum: { quantity: true, reservedQuantity: true },
        _count: { _all: true },
      });
      const byWarehouse = new Map<string, number>();
      let rowCount = 0;
      for (const g of groups) {
        byWarehouse.set(g.warehouseId, (g._sum.quantity ?? 0) - (g._sum.reservedQuantity ?? 0));
        rowCount += g._count._all;
      }
      return {
        rowCount,
        totalAvailable: [...byWarehouse.values()].reduce((s, n) => s + n, 0),
        byWarehouse: [...byWarehouse.entries()].sort(),
      };
    };
    for (const [pid, vid] of [['p1', undefined], ['p1', ''], ['p1', 'v1'], ['pX', undefined]] as const) {
      const a = await prismaAvailability(pid, vid);
      const b = await leaf((tx) => physicalAvailabilityByWarehouseInTx(tx, TENANT_B, pid, vid));
      assertZeroDiff(`availability ${pid}/${vid}`, a, {
        rowCount: b.rowCount,
        totalAvailable: b.totalAvailable,
        byWarehouse: [...b.byWarehouse.entries()].sort(),
      });
    }
    const main = await leaf((tx) => physicalAvailabilityByWarehouseInTx(tx, TENANT_B, 'p1'));
    expect(main).toEqual({
      rowCount: 3,
      totalAvailable: 7,
      byWarehouse: new Map([['w1', 7], ['w2', 0]]),
    });
  });

  it('isolation: flag off tenant + no-GUC sees nothing', async () => {
    // Flip B's flag in its own tx scope via a fresh tenant C
    // with no setting row: missing = false on the leaf.
    const TENANT_C = '33333333-3333-4333-8333-333333333333';
    const c = await db.withTenant(
      TENANT_C,
      (tx) => isInventoryManagementEnabledInTx(tx, TENANT_C),
      { accessMode: 'read-only', operationClass: 'read' },
    );
    expect(c).toBe(false);
    const gw = await db.withTenant(
      TENANT_C,
      (tx) => findConfiguredGatewayInTx(tx, TENANT_C, 'bkash'),
      { accessMode: 'read-only', operationClass: 'read' },
    );
    expect(gw).toBeNull();
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const r = await client.query(`SELECT count(*)::int AS n FROM "PaymentGateway"`);
      expect(r.rows[0].n).toBe(0);
    } finally {
      await client.end().catch(() => undefined);
    }
  });
});
