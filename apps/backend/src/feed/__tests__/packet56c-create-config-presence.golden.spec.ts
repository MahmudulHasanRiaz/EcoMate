import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { FeedService } from '../feed.service';
import { FeedCreateConfigPresenceDrizzleRepository } from '../feed-create-config-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet56-C (flag OFF in
 * prod): tenant A = Prisma createConfig duplicate probe
 * (exact pre-packet findFirst, full row incl. the stored
 * secureToken secret loaded), tenants B/C =
 * 'feed.create-config-presence' presence-only probe, the
 * token-generation + Prisma create leg after the probe
 * unchanged on both paths. Duplicate/denied errors match
 * A exactly; DB state verified owner-side (duplicate /
 * denied attempts create nothing and leave the stored
 * token untouched). PINNED pre-existing create-leg
 * defect, identical on both paths and NOT fixed here
 * (packet54/55 pinned the tenantId 'default' create leg
 * untouched): a missing platform falls through the probe
 * to the Prisma create, which rejects with invalid uuid
 * "default" against the UUID tenant_id column and
 * creates nothing — twin-asserted below so the probe
 * conversion neither hides nor widens it. No seeded
 * sentinel may appear in any probe result or log line.
 *
 * Run: PACKET56C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet56c-create-config-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET56C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-56C-SECRET';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;
const RLS = (table: string) => `
DO $$
BEGIN
  EXECUTE 'ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY';
  EXECUTE 'CREATE POLICY tenant_isolation ON "${table}" USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)';
  EXECUTE 'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()';
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO ecomate_app';
END $$;`;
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
CREATE TABLE "ProductFeedConfig" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "platform" TEXT NOT NULL,
  "secureToken" TEXT NOT NULL, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "excludeOutOfStock" BOOLEAN NOT NULL DEFAULT false,
  "minPriceFilter" DECIMAL(10,2), "googleProductCategory" TEXT,
  "lastFetchedAt" TIMESTAMP(3),
  ${STAMPS},
  CONSTRAINT "ProductFeedConfig_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProductFeedConfig_secureToken_key" UNIQUE ("secureToken")
);
${RLS('ProductFeedConfig')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  'feed.create-config-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'feed.create-config-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const prismas: Record<string, any> = {};
const pools: Pool[] = [];
const drizzleResults: unknown[] = [];
const W = '2026-11-30 10:00:00';
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);
const service = (
  tenantId: string,
  on: boolean,
  canUse: (feature: string) => boolean = () => true,
) =>
  new FeedService(
    prismas[tenantId],
    { canUse } as never,
    db,
    flags(on),
    undefined,
  );
const serviceA = () => service(TENANT_A, false);
const serviceB = () => service(TENANT_B, true);
const serviceC = () => service(TENANT_C, true);

async function ownerQuery(
  tenantId: string,
  sql: string,
  params: unknown[] = [],
) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    return await owner.query(sql, params as never[]);
  } finally {
    await owner.end().catch(() => undefined);
  }
}

async function seedConfig(
  tenantId: string,
  id: string,
  platform = 'meta',
  secureToken: string = SENTINEL,
) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "ProductFeedConfig" (id,platform,"secureToken","createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,$4)
     ON CONFLICT (id) DO UPDATE SET platform=EXCLUDED.platform,
       "secureToken"=EXCLUDED."secureToken"`,
    [id, platform, secureToken, W],
  );
}

async function storedByPlatform(tenantId: string, platform: string) {
  const res = await ownerQuery(
    tenantId,
    `SELECT id, "secureToken" AS token FROM "ProductFeedConfig"
     WHERE platform = $1 ORDER BY id`,
    [platform],
  );
  return res.rows as { id: string; token: string }[];
}

describeGolden('packet56-C create-config-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet56c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seedConfig(TENANT_A, 'cfg-a', 'meta', `${SENTINEL}-A`);
    await seedConfig(TENANT_B, 'cfg-b', 'meta', `${SENTINEL}-B`);
    await seedConfig(TENANT_C, 'cfg-c', 'meta', `${SENTINEL}-C`);
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet56c',
    };
    db = new DatabaseService({ config });
    for (const tenantId of [TENANT_A, TENANT_B, TENANT_C]) {
      const pool = new Pool({
        connectionString: golden.appUrl,
        options: `-c app.tenant_id=${tenantId}`,
        max: 2,
      });
      pool.on('error', () => undefined);
      pools.push(pool);
      prismas[tenantId] = new PrismaClient({ adapter: new PrismaPg(pool) });
    }
  }, 120_000);

  afterAll(async () => {
    for (const prisma of Object.values(prismas))
      await prisma?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
    // Probe results only: sentinel never selected on presence path.
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });

  it('direct probe read: boolean only; empty token = false', async () => {
    const repo = new FeedCreateConfigPresenceDrizzleRepository(db);
    const row = await repo.findConfigExistenceByPlatform(TENANT_B, 'meta');
    drizzleResults.push(row);
    expect(row).toEqual({
      id: 'cfg-b',
      platform: 'meta',
      hasSecureToken: true,
    });
    await seedConfig(TENANT_B, 'cfg-empty', 'google', '');
    const empty = await repo.findConfigExistenceByPlatform(TENANT_B, 'google');
    drizzleResults.push(empty);
    expect(empty?.hasSecureToken).toBe(false);
    // Remove the empty-token fixture so the twin create below
    // exercises the missing-platform fall-through for google.
    await ownerQuery(
      TENANT_B,
      `DELETE FROM "ProductFeedConfig" WHERE id = 'cfg-empty'`,
    );
    expect(await storedByPlatform(TENANT_B, 'meta')).toEqual([
      { id: 'cfg-b', token: `${SENTINEL}-B` },
    ]);
  }, 60_000);

  it('duplicate platform: twin BadRequest, nothing created, token untouched', async () => {
    const errA: any = await inTenant(TENANT_A, () =>
      serviceA().createConfig({ platform: 'meta' }),
    ).catch((e) => e);
    const errB: any = await inTenant(TENANT_B, () =>
      serviceB().createConfig({ platform: 'meta' }),
    ).catch((e) => e);
    expect(errA?.message).toBe('Feed config for meta already exists');
    expect(errB?.message).toBe(errA?.message);
    expect(JSON.stringify(errB?.message ?? '')).not.toContain(SENTINEL);
    expect(await storedByPlatform(TENANT_A, 'meta')).toEqual([
      { id: 'cfg-a', token: `${SENTINEL}-A` },
    ]);
    expect(await storedByPlatform(TENANT_B, 'meta')).toEqual([
      { id: 'cfg-b', token: `${SENTINEL}-B` },
    ]);
  }, 60_000);

  it('missing platform: twin fall-through to pinned create leg (invalid uuid "default"), nothing created', async () => {
    const errA: any = await inTenant(TENANT_A, () =>
      serviceA().createConfig({ platform: 'google' }),
    ).catch((e) => e);
    const errB: any = await inTenant(TENANT_B, () =>
      serviceB().createConfig({ platform: 'google' }),
    ).catch((e) => e);
    // Probe passed on both paths (no BadRequest); the pinned
    // Prisma create leg then fails identically. If a future
    // packet fixes tenantId 'default', this assertion is the
    // tripwire to convert to twin-create success.
    expect(errA?.message).toContain('invalid input syntax for type uuid');
    expect(errA?.message).toContain('"default"');
    expect(errB?.message).toContain('invalid input syntax for type uuid');
    expect(errB?.message).toContain('"default"');
    expect(JSON.stringify(errB?.message ?? '')).not.toContain(SENTINEL);
    expect(await storedByPlatform(TENANT_A, 'google')).toEqual([]);
    expect(await storedByPlatform(TENANT_B, 'google')).toEqual([]);
    expect(await storedByPlatform(TENANT_A, 'meta')).toEqual([
      { id: 'cfg-a', token: `${SENTINEL}-A` },
    ]);
    expect(await storedByPlatform(TENANT_B, 'meta')).toEqual([
      { id: 'cfg-b', token: `${SENTINEL}-B` },
    ]);
  }, 60_000);

  it('denied platform: twin Forbidden before probe, nothing created', async () => {
    const onlyMeta = (feature: string) => feature === 'feed_meta';
    await expect(
      inTenant(TENANT_A, () =>
        service(TENANT_A, false, onlyMeta).createConfig({
          platform: 'tiktok',
        }),
      ),
    ).rejects.toThrow(/feed_tiktok/);
    await expect(
      inTenant(TENANT_B, () =>
        service(TENANT_B, true, onlyMeta).createConfig({
          platform: 'tiktok',
        }),
      ),
    ).rejects.toThrow(/feed_tiktok/);
    expect(await storedByPlatform(TENANT_A, 'tiktok')).toEqual([]);
    expect(await storedByPlatform(TENANT_B, 'tiktok')).toEqual([]);
  }, 60_000);

  it('isolation: tenant B probe misses tenant C platform; C own probe clean', async () => {
    await seedConfig(TENANT_C, 'cfg-c-tiktok', 'tiktok', `${SENTINEL}-CT`);
    const repo = new FeedCreateConfigPresenceDrizzleRepository(db);
    const cross = await repo.findConfigExistenceByPlatform(TENANT_B, 'tiktok');
    drizzleResults.push(cross);
    expect(cross).toBeNull();
    const own = await repo.findConfigExistenceByPlatform(TENANT_C, 'tiktok');
    drizzleResults.push(own);
    expect(own).toEqual({
      id: 'cfg-c-tiktok',
      platform: 'tiktok',
      hasSecureToken: true,
    });
    // B creating tiktok is not blocked by C's config: it
    // falls through the probe to the pinned create leg
    // (invalid uuid "default", see missing-platform test),
    // creating nothing; C untouched.
    const errB: any = await inTenant(TENANT_B, () =>
      serviceB().createConfig({ platform: 'tiktok' }),
    ).catch((e) => e);
    expect(errB?.message).toContain('invalid input syntax for type uuid');
    expect(errB?.message).not.toContain('already exists');
    expect(await storedByPlatform(TENANT_B, 'tiktok')).toEqual([]);
    expect(await storedByPlatform(TENANT_C, 'tiktok')).toEqual([
      { id: 'cfg-c-tiktok', token: `${SENTINEL}-CT` },
    ]);
    // C duplicate tiktok still blocked on the presence path.
    await expect(
      inTenant(TENANT_C, () => serviceC().createConfig({ platform: 'tiktok' })),
    ).rejects.toThrow('Feed config for tiktok already exists');
  }, 60_000);
});
