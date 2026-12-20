import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { CustomersOrderMoneySummaryDrizzleRepository } from '../customers-order-money-summary-drizzle.repository';

/**
 * Golden twin-path, packet49-B (flag OFF in prod):
 * tenant A = Prisma aggregate + recent findMany (exact
 * pre-packet selects, both detail/summary shapes),
 * tenant B = Drizzle repository, tenant C = isolation.
 * Identical seeds incl. trashed/RETURN/other-customer
 * exclusions, exact-money totals (250.005-class stored
 * DECIMAL(10,2) values), cross-tenant statusId, empty
 * customer: B must equal A field-for-field incl.
 * Decimal JSON.
 *
 * Run: PACKET49B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet49b-order-money-summary.golden --runInBand
 */
const describeGolden =
  process.env.PACKET49B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_COL = `tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const RLS = (t: string) => `
ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${t}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "${t}" TO ecomate_app;`;
const SCHEMA_SQL = `
CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE');
CREATE TABLE "OrderStatus" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '#6B7280');
CREATE TABLE "Order" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  "displayId" TEXT NOT NULL, kind "OrderKind" NOT NULL DEFAULT 'SALE',
  "customerId" TEXT, "statusId" TEXT NOT NULL,
  total DECIMAL(10,2) NOT NULL, "secondaryPhone" TEXT,
  "trashedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "OrderItem" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL);
${RLS('OrderStatus')}${RLS('Order')}${RLS('OrderItem')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
let repo: CustomersOrderMoneySummaryDrizzleRepository;

async function seed(tenantId: string, prefix: string) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    await owner.query(
      `INSERT INTO "OrderStatus" (id, name, color) VALUES
       ($1,'Delivered','#22C55E'), ($2,'Pending','#F59E0B')`,
      [`${prefix}-s-del`, `${prefix}-s-pen`],
    );
    const orders: unknown[][] = [
      // id, displayId, kind, customer, status, total, secondary, trashed, created
      [`${prefix}-o1`, 'ORD-1', 'SALE', 'cust-1', `${prefix}-s-del`, '250.00', '+8801000000001', null, '2026-12-01 10:00:00'],
      [`${prefix}-o2`, 'ORD-2', 'SALE', 'cust-1', `${prefix}-s-pen`, '0.01', null, null, '2026-12-02 10:00:00'],
      [`${prefix}-o3`, 'ORD-3', 'SALE', 'cust-1', 'other-tenant-status', '999.99', null, null, '2026-12-03 10:00:00'],
      [`${prefix}-o4`, 'ORD-4', 'SALE', 'cust-1', `${prefix}-s-del`, '500.00', null, '2026-12-04 10:00:00', '2026-12-04 10:00:00'],
      [`${prefix}-o5`, 'ORD-5', 'RETURN', 'cust-1', `${prefix}-s-del`, '700.00', null, null, '2026-12-05 10:00:00'],
      [`${prefix}-o6`, 'ORD-6', 'SALE', 'cust-2', `${prefix}-s-del`, '800.00', null, null, '2026-12-06 10:00:00'],
    ];
    for (const o of orders) {
      await owner.query(
        `INSERT INTO "Order" (id,"displayId",kind,"customerId","statusId",total,"secondaryPhone","trashedAt","createdAt")
         VALUES ($1,$2,$3::"OrderKind",$4,$5,$6,$7,$8,$9)`,
        o,
      );
    }
    await owner.query(
      `INSERT INTO "OrderItem" (id,"orderId") VALUES
       ($1,$2),($3,$2),($4,$5)`,
      [`${prefix}-i1`, `${prefix}-o2`, `${prefix}-i2`, `${prefix}-i3`, `${prefix}-o1`],
    );
  } finally {
    await owner.end().catch(() => undefined);
  }
}

/** Normalise tenant-prefixed ids so A/B twins compare equal. */
function norm(v: unknown): unknown {
  return JSON.parse(
    JSON.stringify(v).replaceAll('a-', 'x-').replaceAll('b-', 'x-'),
  );
}

async function prismaTwin(customerId: string, detail: boolean) {
  const [aggregation, recentOrders] = await Promise.all([
    prismaA.order.aggregate({
      where: { customerId, trashedAt: null, kind: 'SALE' },
      _count: true,
      _sum: { total: true },
    }),
    prismaA.order.findMany({
      where: { customerId, trashedAt: null, kind: 'SALE' },
      orderBy: { createdAt: 'desc' },
      take: detail ? 15 : 5,
      select: {
        id: true,
        displayId: true,
        total: true,
        statusId: true,
        createdAt: true,
        ...(detail ? { secondaryPhone: true } : {}),
        status: { select: { name: true, color: true } },
        ...(detail ? { _count: { select: { items: true } } } : {}),
      },
    }),
  ]);
  return { aggregation, recentOrders };
}

describeGolden('packet49-B order-money-summary golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet49b] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
    await seed(TENANT_C, 'c');
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet49b',
    };
    db = new DatabaseService({ config });
    repo = new CustomersOrderMoneySummaryDrizzleRepository(db);
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('detail twin: aggregate + recent-15 exact, exclusions hold', async () => {
    const a = await prismaTwin('cust-1', true);
    const b = await repo.orderMoneySummary(TENANT_B, 'cust-1', true);
    expect(norm(b)).toEqual(norm(a));
    expect(b.aggregation._count).toBe(3);
    expect(b.aggregation._sum.total?.toString()).toBe('1250');
    expect(b.recentOrders.map((o) => o.displayId)).toEqual([
      'ORD-3',
      'ORD-2',
      'ORD-1',
    ]);
    expect(b.recentOrders[0].status).toBeNull();
    expect(b.recentOrders[1]._count).toEqual({ items: 2 });
  });

  it('summary twin: aggregate + recent-5 exact, no detail fields', async () => {
    const a = await prismaTwin('cust-1', false);
    const b = await repo.orderMoneySummary(TENANT_B, 'cust-1', false);
    expect(norm(b)).toEqual(norm(a));
    expect(b.recentOrders[0]).not.toHaveProperty('secondaryPhone');
    expect(b.recentOrders[0]).not.toHaveProperty('_count');
  });

  it('empty customer twin: count 0, _sum.total null', async () => {
    const a = await prismaTwin('nobody', true);
    const b = await repo.orderMoneySummary(TENANT_B, 'nobody', true);
    expect(norm(b)).toEqual(norm(a));
    expect(b.aggregation).toEqual({ _count: 0, _sum: { total: null } });
  });

  it('isolation: tenant C sees only its own rows', async () => {
    const c = await repo.orderMoneySummary(TENANT_C, 'cust-1', true);
    expect(c.recentOrders.every((o) => o.id.startsWith('c-'))).toBe(true);
    expect(c.aggregation._sum.total?.toString()).toBe('1250');
  });
});
