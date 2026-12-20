import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { BrandsService } from '../brands.service';
import { BrandsSlugExistenceDrizzleRepository } from '../brands-slug-existence-drizzle.repository';

/**
 * Golden twin-path, packet66-B (flag OFF in prod):
 * tenant A = Prisma create/update slug existence
 * gates (exact pre-packet probes), tenant B =
 * Drizzle 'brands.slug-existence' (Prisma slug
 * probes booby-trapped; findOne + create/update
 * legs stay Prisma on both paths), tenant C =
 * isolation. A and B seed the same brands and run
 * the same create/update sequence; every outcome
 * (409 / 404 / created/updated payload) must match
 * zero-diff, including findOne-404-before-slug-probe
 * ordering and self-slug passing. C-only slug
 * proves another tenant's slug is invisible to both
 * gates (create succeeds in A and B).
 * Pinned divergence is read-width only: probes
 * narrow the Prisma full row to id (existence /
 * self-id only consumed).
 *
 * Run: PACKET66B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet66b-slug-existence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET66B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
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
CREATE TABLE "Brand" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "logo" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Brand_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Brand_tenant_id_slug_key" UNIQUE ("tenant_id", "slug")
);
CREATE TABLE "Product" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "brandId" TEXT,
  CONSTRAINT "Product_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Product_brandId_fkey"
    FOREIGN KEY ("brandId") REFERENCES "Brand"("id")
    ON DELETE SET NULL
);
ALTER TABLE "Brand" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Brand" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Brand"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "Brand"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
ALTER TABLE "Product" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Product" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Product"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "Product"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "Brand", "Product" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEY = 'brands.slug-existence';
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'brands.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'brands.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

function serviceB() {
  // Create/update + findOne legs stay Prisma (pinned);
  // only slug probes trapped.
  const prisma = {
    brand: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      findFirst: (args: any) => {
        if (args?.where?.slug !== undefined) {
          throw new Error(
            'Prisma slug probe must not be touched on the Drizzle path',
          );
        }
        return prismaB.brand.findFirst(args);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      create: (args: any) => prismaB.brand.create(args),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      update: (args: any) => prismaB.brand.update(args),
    },
  };
  return new BrandsService(prisma as never, db, flags(true));
}
const serviceA = () => new BrandsService(prismaA, db, flags(false));

async function seed(tenantId: string, suffix: string, extra = false) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    await owner.query(
      `INSERT INTO "Brand" (id, name, slug, logo, "isActive")
       VALUES ($1, 'Acme', 'acme', 'acme.png', true),
              ($2, 'Globex', 'globex', NULL, true)`,
      [`brand-acme-${suffix}`, `brand-globex-${suffix}`],
    );
    if (extra) {
      await owner.query(
        `INSERT INTO "Brand" (id, name, slug) VALUES ($1, 'Umbrella', 'umbrella')`,
        [`brand-umbrella-${suffix}`],
      );
    }
  } finally {
    await owner.end().catch(() => undefined);
  }
}

/** Normalised outcome: error message or brand payload. */
async function outcome(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return { ok: await fn() };
  } catch (err) {
    return { error: (err as Error).message };
  }
}
const brandShape = (r: {
  name: string;
  slug: string;
  logo: string | null;
  isActive: boolean;
  _count?: { products: number };
}) => ({
  name: r.name,
  slug: r.slug,
  logo: r.logo,
  isActive: r.isActive,
  ...(r._count ? { products: r._count.products } : {}),
});

describeGolden('packet66-B brands.slug-existence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet66b] mode=${golden.mode} server=${golden.serverVersion}`,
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
    await seed(TENANT_C, 'c', true);
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet66b',
    };
    db = new DatabaseService({ config });
    for (const [tenantId, assign] of [
      [TENANT_A, (c: unknown) => (prismaA = c)],
      [TENANT_B, (c: unknown) => (prismaB = c)],
    ] as const) {
      const pool = new Pool({
        connectionString: golden.appUrl,
        options: `-c app.tenant_id=${tenantId}`,
        max: 2,
      });
      pool.on('error', () => undefined);
      pools.push(pool);
      assign(new PrismaClient({ adapter: new PrismaPg(pool) }));
    }
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    await prismaB?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('twin parity: 409/404 ordering, self-slug, create/update', async () => {
    type Step = (
      svc: BrandsService,
      tenantId: string,
      suffix: string,
    ) => Promise<unknown>;
    const steps: Step[] = [
      // Taken slug create -> 409 both paths.
      (svc, t) =>
        outcome(() =>
          inTenant(t, () => svc.create({ name: 'Acme 2', slug: 'acme' })),
        ),
      // Free slug create -> ok both paths.
      (svc, t) =>
        outcome(async () =>
          brandShape(
            await inTenant(t, () =>
              svc.create({ name: 'Initech', slug: 'initech' }),
            ),
          ),
        ),
      // Update globex onto acme slug -> 409 both paths.
      (svc, t, s) =>
        outcome(() =>
          inTenant(t, () => svc.update(`brand-globex-${s}`, { slug: 'acme' })),
        ),
      // Self-slug update passes both paths.
      (svc, t, s) =>
        outcome(async () =>
          brandShape(
            await inTenant(t, () =>
              svc.update(`brand-acme-${s}`, { slug: 'acme' }),
            ),
          ),
        ),
      // Missing brand + taken slug -> findOne 404 first.
      (svc, t) =>
        outcome(() =>
          inTenant(t, () => svc.update('brand-missing', { slug: 'acme' })),
        ),
      // Free-slug rename + no-slug update.
      (svc, t, s) =>
        outcome(async () =>
          brandShape(
            await inTenant(t, () =>
              svc.update(`brand-acme-${s}`, { slug: 'acme-2' }),
            ),
          ),
        ),
      (svc, t, s) =>
        outcome(async () =>
          brandShape(
            await inTenant(t, () =>
              svc.update(`brand-globex-${s}`, { name: 'Globex 2' }),
            ),
          ),
        ),
    ];
    for (const step of steps) {
      const a = await step(serviceA(), TENANT_A, 'a');
      const b = await step(serviceB(), TENANT_B, 'b');
      expect(b).toEqual(a);
    }
  }, 60_000);

  it('isolation: C-only slug invisible to A/B gates, visible to C', async () => {
    const repo = new BrandsSlugExistenceDrizzleRepository(db);
    await expect(
      repo.findBrandIdBySlug(TENANT_B, 'umbrella'),
    ).resolves.toBeNull();
    await expect(repo.findBrandIdBySlug(TENANT_C, 'umbrella')).resolves.toEqual(
      {
        id: 'brand-umbrella-c',
      },
    );
    await expect(repo.findBrandIdBySlug(TENANT_C, 'acme')).resolves.toEqual({
      id: 'brand-acme-c',
    });
    // Both gates let A (Prisma) and B (Drizzle) create
    // the C-only slug in their own tenant.
    const a = await outcome(async () =>
      brandShape(
        await inTenant(TENANT_A, () =>
          serviceA().create({ name: 'Umbrella', slug: 'umbrella' }),
        ),
      ),
    );
    const b = await outcome(async () =>
      brandShape(
        await inTenant(TENANT_B, () =>
          serviceB().create({ name: 'Umbrella', slug: 'umbrella' }),
        ),
      ),
    );
    expect(b).toEqual(a);
    expect(b).toEqual({
      ok: { name: 'Umbrella', slug: 'umbrella', logo: null, isActive: true },
    });
    // Now taken in B: B's gate 409s on create + update.
    expect(
      await outcome(() =>
        inTenant(TENANT_B, () =>
          serviceB().create({ name: 'Umbrella 2', slug: 'umbrella' }),
        ),
      ),
    ).toEqual({ error: 'Brand with this slug already exists' });
    expect(
      await outcome(() =>
        inTenant(TENANT_B, () =>
          serviceB().update('brand-globex-b', { slug: 'umbrella' }),
        ),
      ),
    ).toEqual({ error: 'Brand with this slug already exists' });
    // C's rows untouched.
    const repoC = await repo.findBrandIdBySlug(TENANT_C, 'umbrella');
    expect(repoC).toEqual({ id: 'brand-umbrella-c' });
  }, 60_000);
});
