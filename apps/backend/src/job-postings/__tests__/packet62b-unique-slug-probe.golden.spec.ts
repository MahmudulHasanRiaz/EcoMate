import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { JobPostingsService } from '../job-postings.service';

/**
 * Golden twin-path, packet62-B (flag OFF in prod):
 * tenant A = Prisma uniqueSlug (exact pre-packet probe
 * loop, id-only select), tenant B = Drizzle
 * 'job-postings.unique-slug-probe' (Prisma
 * booby-trapped), tenant C = isolation. Slug
 * uniqueness is per tenant (@@unique([tenantId,
 * slug])), so A and B seed the SAME taken slugs and
 * must resolve identically with zero diff; C seeds
 * only the base slug, so C resolving base-2 (not
 * base-3) proves A/B rows never force a suffix across
 * tenants. Gap case (only base-2 taken) pins
 * first-free-wins loop order. uniqueSlug is private;
 * exercised directly (packet59b precedent) — its
 * create() caller stays pinned Prisma /
 * 'job-postings.writes' on both paths (posting/salary
 * legs never converted here). No pinned divergence:
 * Prisma already selects id only.
 *
 * Run: PACKET62B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet62b-unique-slug-probe.golden --runInBand
 */
const describeGolden =
  process.env.PACKET62B_GOLDEN === '1' ? describe : describe.skip;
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
CREATE TABLE "JobPosting" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "departmentId" TEXT,
  "designationId" TEXT,
  "location" TEXT NOT NULL,
  "employmentType" TEXT NOT NULL DEFAULT 'Full-time',
  "salaryMin" INTEGER,
  "salaryMax" INTEGER,
  "salaryDisplay" TEXT,
  "description" TEXT NOT NULL,
  "requirements" TEXT,
  "responsibilities" TEXT,
  "benefits" JSONB,
  "deadline" TIMESTAMP(3),
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobPosting_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "JobPosting_tenant_id_slug_key" UNIQUE ("tenant_id", "slug")
);
ALTER TABLE "JobPosting" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "JobPosting" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "JobPosting"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "JobPosting"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "JobPosting" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEY = 'job-postings.unique-slug-probe';
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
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
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

function serviceB() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return new JobPostingsService(
    boom as never,
    { canUse: () => true } as never,
    db,
    flags(true),
  );
}
const serviceA = () =>
  new JobPostingsService(
    prismaA,
    { canUse: () => true } as never,
    db,
    flags(false),
  );

const uniqueSlug = (svc: JobPostingsService, tenantId: string, base: string) =>
  inTenant(tenantId, () =>
    (
      svc as never as { uniqueSlug: (b: string) => Promise<string> }
    ).uniqueSlug(base),
  );

async function seed(tenantId: string, suffix: string, slugs: string[]) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    for (const slug of slugs) {
      await owner.query(
        `INSERT INTO "JobPosting" (id, slug, title, location, "salaryMin", description)
         VALUES ($1, $2, $3, 'Dhaka', 99999, 'secret-desc')`,
        [`posting-${suffix}-${slug}`, slug, `Title ${slug}`],
      );
    }
  } finally {
    await owner.end().catch(() => undefined);
  }
}

describeGolden('packet62-B job-postings.unique-slug-probe golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet62b] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    // A and B: identical taken sets (same slugs, per-tenant
    // unique). C: base only.
    await seed(TENANT_A, 'a', ['engineer', 'engineer-2', 'manager-2']);
    await seed(TENANT_B, 'b', ['engineer', 'engineer-2', 'manager-2']);
    await seed(TENANT_C, 'c', ['engineer']);
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet62b',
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
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('twin parity: free base, taken chain, gap case', async () => {
    // Free base resolves as-is.
    expect(await uniqueSlug(serviceB(), TENANT_B, 'designer')).toBe(
      await uniqueSlug(serviceA(), TENANT_A, 'designer'),
    );
    expect(await uniqueSlug(serviceB(), TENANT_B, 'designer')).toBe(
      'designer',
    );
    // Base + base-2 taken -> base-3, identical both paths
    // (same slugs seeded per tenant; neither sees the other).
    expect(await uniqueSlug(serviceB(), TENANT_B, 'engineer')).toBe(
      await uniqueSlug(serviceA(), TENANT_A, 'engineer'),
    );
    expect(await uniqueSlug(serviceB(), TENANT_B, 'engineer')).toBe(
      'engineer-3',
    );
    // Gap: only manager-2 taken -> manager (first free wins).
    expect(await uniqueSlug(serviceB(), TENANT_B, 'manager')).toBe(
      await uniqueSlug(serviceA(), TENANT_A, 'manager'),
    );
    expect(await uniqueSlug(serviceB(), TENANT_B, 'manager')).toBe('manager');
    // Suffixed base taken -> suffix appends again.
    expect(await uniqueSlug(serviceB(), TENANT_B, 'manager-2')).toBe(
      await uniqueSlug(serviceA(), TENANT_A, 'manager-2'),
    );
    expect(await uniqueSlug(serviceB(), TENANT_B, 'manager-2')).toBe(
      'manager-2-2',
    );
  }, 60_000);

  it('isolation: C rows do not force suffixes for B and vice versa', async () => {
    // C has only 'engineer': resolves engineer-2 even though
    // A/B also hold engineer-2 — cross-tenant rows invisible.
    expect(await uniqueSlug(serviceB(), TENANT_C, 'engineer')).toBe(
      'engineer-2',
    );
    // C has no manager-2 (A/B do): resolves manager-2 as base.
    expect(await uniqueSlug(serviceB(), TENANT_C, 'manager-2')).toBe(
      'manager-2',
    );
    // B still resolves engineer-3 (C's engineer adds nothing).
    expect(await uniqueSlug(serviceB(), TENANT_B, 'engineer')).toBe(
      'engineer-3',
    );
    // A (Prisma) likewise cannot see C/B rows beyond its own.
    expect(await uniqueSlug(serviceA(), TENANT_A, 'engineer')).toBe(
      'engineer-3',
    );
  }, 60_000);
});
