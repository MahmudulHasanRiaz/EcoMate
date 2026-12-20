import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { SizeChartsService } from '../size-charts.service';

/**
 * Golden twin-path, packet43-B (flag OFF in prod): tenant A =
 * Prisma, tenant B = Drizzle ('size-charts.product-resolution'),
 * tenant C = isolation (same slug, different chart — must never
 * leak into B). Identical seed in A/B; pinned: product chart
 * wins, inactive product -> legacy category, inactive legacy ->
 * multi-category, all inactive -> null, no chart -> null,
 * missing product -> 404 both paths, full chart row parity.
 *
 * Run: PACKET43B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet43b-product-resolution.golden --runInBand
 */
const describeGolden =
  process.env.PACKET43B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const KEY = 'size-charts.product-resolution';

const RLS = (table: string) => `
ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${table}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO ecomate_app;
`;

const SCHEMA_SQL = `
CREATE TABLE "SizeChart" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  image TEXT,
  "tableData" JSONB DEFAULT '[]'::jsonb,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE "Category" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL,
  "sizeChartId" TEXT,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE "Product" (
  tenant_id UUID NOT NULL,
  id TEXT NOT NULL,
  slug TEXT NOT NULL,
  "categoryId" TEXT,
  "sizeChartId" TEXT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, slug)
);
CREATE TABLE "ProductCategory" (
  tenant_id UUID NOT NULL,
  "productId" TEXT NOT NULL,
  "categoryId" TEXT NOT NULL,
  PRIMARY KEY (tenant_id, "productId", "categoryId")
);
${RLS('SizeChart')}
${RLS('Category')}
${RLS('Product')}
${RLS('ProductCategory')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
  // Prisma-path findOne probes 'size-charts.reads' (off here).
  'size-charts.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEY }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];

const service = (on: boolean) =>
  new SizeChartsService(prismaA, db, flags(on));

const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

// Same logical seed per tenant; ids prefixed per tenant so a
// cross-tenant leak is visible in the returned row.
async function seed(tenantId: string, prefix: string) {
  await db.withTenant(tenantId, async (tx) => {
    const chart = `INSERT INTO "SizeChart" (tenant_id, id, name, "tableData", "isActive", "createdAt", "updatedAt")
      VALUES ($1, $2, $3, $4::jsonb, $5, '2026-01-01 10:00:00', '2026-01-02 10:00:00')`;
    await tx.query(chart, [tenantId, `${prefix}-prod`, 'Product chart', '[{"size":"M"}]', true]);
    await tx.query(chart, [tenantId, `${prefix}-prod-off`, 'Inactive product chart', '[]', false]);
    await tx.query(chart, [tenantId, `${prefix}-legacy`, 'Legacy chart', '[]', true]);
    await tx.query(chart, [tenantId, `${prefix}-legacy-off`, 'Inactive legacy chart', '[]', false]);
    await tx.query(chart, [tenantId, `${prefix}-multi`, 'Multi chart', '[]', true]);
    const cat = `INSERT INTO "Category" (tenant_id, id, "sizeChartId") VALUES ($1, $2, $3)`;
    await tx.query(cat, [tenantId, `${prefix}-cat-legacy`, `${prefix}-legacy`]);
    await tx.query(cat, [tenantId, `${prefix}-cat-legacy-off`, `${prefix}-legacy-off`]);
    await tx.query(cat, [tenantId, `${prefix}-cat-multi`, `${prefix}-multi`]);
    await tx.query(cat, [tenantId, `${prefix}-cat-none`, null]);
    const prod = `INSERT INTO "Product" (tenant_id, id, slug, "categoryId", "sizeChartId") VALUES ($1, $2, $3, $4, $5)`;
    await tx.query(prod, [tenantId, `${prefix}-p1`, 'wins', `${prefix}-cat-legacy`, `${prefix}-prod`]);
    await tx.query(prod, [tenantId, `${prefix}-p2`, 'legacy-fallback', `${prefix}-cat-legacy`, `${prefix}-prod-off`]);
    await tx.query(prod, [tenantId, `${prefix}-p3`, 'multi-fallback', `${prefix}-cat-legacy-off`, `${prefix}-prod-off`]);
    await tx.query(prod, [tenantId, `${prefix}-p4`, 'all-inactive', `${prefix}-cat-legacy-off`, `${prefix}-prod-off`]);
    await tx.query(prod, [tenantId, `${prefix}-p5`, 'no-chart', `${prefix}-cat-none`, null]);
    const pc = `INSERT INTO "ProductCategory" (tenant_id, "productId", "categoryId") VALUES ($1, $2, $3)`;
    await tx.query(pc, [tenantId, `${prefix}-p3`, `${prefix}-cat-multi`]);
  });
}

describeGolden('packet43-B product-resolution golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet43b] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet43b',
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
    await seed(TENANT_C, 'c');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  // Strip tenant-scoped identity; compare the rest byte-for-byte.
  const shape = (row: Record<string, unknown> | null) =>
    row === null
      ? null
      : { ...row, tenantId: 'T', id: String(row.id).replace(/^[abc]-/, '') };

  it.each([
    ['wins', 'prod'],
    ['legacy-fallback', 'legacy'],
    ['multi-fallback', 'multi'],
    ['all-inactive', null],
    ['no-chart', null],
  ])('parity %s -> %s', async (slug, expected) => {
    const a = await inTenant(TENANT_A, () =>
      service(false).findByProductSlug(slug),
    );
    const b = await inTenant(TENANT_B, () =>
      service(true).findByProductSlug(slug),
    );
    expect(shape(b as never)).toEqual(shape(a as never));
    if (expected === null) expect(b).toBeNull();
    else expect(b?.id).toBe(`b-${expected}`);
  });

  it('missing product 404 parity', async () => {
    await expect(
      inTenant(TENANT_A, () => service(false).findByProductSlug('nope')),
    ).rejects.toThrow('Product not found');
    await expect(
      inTenant(TENANT_B, () => service(true).findByProductSlug('nope')),
    ).rejects.toThrow('Product not found');
  });

  it('isolation: tenant C chart never leaks into B', async () => {
    const b = await inTenant(TENANT_B, () =>
      service(true).findByProductSlug('wins'),
    );
    expect(b?.id).toBe('b-prod');
    expect(b?.tenantId).toBe(TENANT_B);
    const c = await inTenant(TENANT_C, () =>
      service(true).findByProductSlug('wins'),
    );
    expect(c?.id).toBe('c-prod');
  });
});
