import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { FeedService } from '../feed.service';
import { FeedUpdateConfigPresenceDrizzleRepository } from '../feed-update-config-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet55-C (flag OFF in
 * prod): tenant A = Prisma updateConfig activation gate
 * (exact pre-packet findFirst, full row incl. the stored
 * secureToken secret loaded), tenants B/C =
 * 'feed.update-config-presence' presence-only gate, the
 * Prisma update leg after the gate unchanged on both
 * paths. Activation responses match A exactly (ids /
 * tenant / sentinel suffix / stamps normalized); DB
 * state verified owner-side (isActive flips only on
 * allowed activation; denied/missing/cross-tenant
 * attempts leave row + stored token untouched). No
 * seeded sentinel may appear in any gate result or log
 * line; the update leg's full-row return (secureToken
 * to admin, as listConfigs today) is pinned identical
 * on both paths, not widened.
 *
 * Run: PACKET55C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet55c-update-config-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET55C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-55C-SECRET';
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
  // updateConfig consults feed.writes first (precedence).
  'feed.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'feed.update-config-presence': {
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
          DRIZZLE_CLOSURES: 'feed.update-config-presence',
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
  isActive = false,
) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "ProductFeedConfig" (id,platform,"secureToken","isActive","createdAt","updatedAt")
     VALUES ($1,$2,$3,$5,$4,$4)
     ON CONFLICT (id) DO UPDATE SET platform=EXCLUDED.platform,
       "secureToken"=EXCLUDED."secureToken", "isActive"=EXCLUDED."isActive"`,
    [id, platform, secureToken, W, isActive],
  );
}

async function storedState(tenantId: string, id: string) {
  const res = await ownerQuery(
    tenantId,
    `SELECT "secureToken" AS token, "isActive" AS active FROM "ProductFeedConfig" WHERE id = $1`,
    [id],
  );
  return res.rows[0] as { token: string; active: boolean } | undefined;
}

/** Normalize per-tenant ids, tenant uuids, generated tokens, stamps. */
function normalize(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replace(/-(a|b|c)\b/g, '-X')
      .replace(/[123]{8}-[123]{4}-4[123]{3}-8[123]{3}-[123]{12}/g, 'TENANT')
      .replace(/SENTINEL-55C-SECRET-[A-Z]+/g, 'SENTINEL')
      .replace(/"updatedAt":"[^"]+"/g, '"updatedAt":"STAMP"'),
  ) as unknown;
}

/** Twin run: sentinel absent from all logs (gate results asserted separately). */
async function twin<T>(
  runA: () => Promise<T>,
  runB: () => Promise<T>,
): Promise<{ a: T; b: T }> {
  const logLines: string[] = [];
  const spies = (['log', 'warn', 'error'] as const).map((m) =>
    jest
      .spyOn(console, m)
      .mockImplementation((...args: unknown[]) =>
        logLines.push(args.map(String).join(' ')),
      ),
  );
  try {
    const a = await inTenant(TENANT_A, runA);
    const b = await inTenant(TENANT_B, runB);
    return { a, b };
  } finally {
    spies.forEach((s) => s.mockRestore());
    expect(logLines.join('\n')).not.toContain(SENTINEL);
  }
}

describeGolden('packet55-C update-config-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet55c] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet55c',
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
    // Gate results only: sentinel never selected on presence path.
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });

  it('direct gate read: boolean only; empty token = false', async () => {
    const repo = new FeedUpdateConfigPresenceDrizzleRepository(db);
    const row = await repo.findConfigExistence(TENANT_B, 'cfg-b');
    drizzleResults.push(row);
    expect(row).toEqual({
      id: 'cfg-b',
      platform: 'meta',
      hasSecureToken: true,
    });
    await seedConfig(TENANT_B, 'cfg-empty', 'google', '');
    const empty = await repo.findConfigExistence(TENANT_B, 'cfg-empty');
    drizzleResults.push(empty);
    expect(empty?.hasSecureToken).toBe(false);
    expect(await storedState(TENANT_B, 'cfg-b')).toEqual({
      token: `${SENTINEL}-B`,
      active: false,
    });
  }, 60_000);

  it('activation: twin result, isActive flips, token untouched', async () => {
    const { a, b } = await twin(
      () => serviceA().updateConfig('cfg-a', { isActive: true }),
      () => serviceB().updateConfig('cfg-b', { isActive: true }),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect((b as any).isActive).toBe(true);
    expect(await storedState(TENANT_A, 'cfg-a')).toEqual({
      token: `${SENTINEL}-A`,
      active: true,
    });
    expect(await storedState(TENANT_B, 'cfg-b')).toEqual({
      token: `${SENTINEL}-B`,
      active: true,
    });
  }, 60_000);

  it('denied platform: twin Forbidden, row untouched', async () => {
    await seedConfig(TENANT_A, 'denied-a', 'google', `${SENTINEL}-DA`);
    await seedConfig(TENANT_B, 'denied-b', 'google', `${SENTINEL}-DB`);
    const onlyMeta = (feature: string) => feature === 'feed_meta';
    await expect(
      inTenant(TENANT_A, () =>
        service(TENANT_A, false, onlyMeta).updateConfig('denied-a', {
          isActive: true,
        }),
      ),
    ).rejects.toThrow(/feed_google/);
    await expect(
      inTenant(TENANT_B, () =>
        service(TENANT_B, true, onlyMeta).updateConfig('denied-b', {
          isActive: true,
        }),
      ),
    ).rejects.toThrow(/feed_google/);
    expect(await storedState(TENANT_A, 'denied-a')).toEqual({
      token: `${SENTINEL}-DA`,
      active: false,
    });
    expect(await storedState(TENANT_B, 'denied-b')).toEqual({
      token: `${SENTINEL}-DB`,
      active: false,
    });
  }, 60_000);

  it('missing config: twin fall-through update failure (P2025)', async () => {
    const errA: any = await inTenant(TENANT_A, () =>
      serviceA().updateConfig('cfg-nope', { isActive: true }),
    ).catch((e) => e);
    const errB: any = await inTenant(TENANT_B, () =>
      serviceB().updateConfig('cfg-nope', { isActive: true }),
    ).catch((e) => e);
    expect(errA?.code).toBe('P2025');
    expect(errB?.code).toBe('P2025');
    expect(JSON.stringify(errB?.message ?? '')).not.toContain(SENTINEL);
  }, 60_000);

  it('isolation: tenant B cannot activate tenant C; C own gate clean', async () => {
    const repo = new FeedUpdateConfigPresenceDrizzleRepository(db);
    const cross = await repo.findConfigExistence(TENANT_B, 'cfg-c');
    drizzleResults.push(cross);
    expect(cross).toBeNull();
    const errB: any = await inTenant(TENANT_B, () =>
      serviceB().updateConfig('cfg-c', { isActive: true }),
    ).catch((e) => e);
    expect(errB?.code).toBe('P2025');
    expect(await storedState(TENANT_C, 'cfg-c')).toEqual({
      token: `${SENTINEL}-C`,
      active: false,
    });
    const own: any = await inTenant(TENANT_C, () =>
      serviceC().updateConfig('cfg-c', { isActive: true }),
    );
    expect(own.isActive).toBe(true);
    expect(await storedState(TENANT_C, 'cfg-c')).toEqual({
      token: `${SENTINEL}-C`,
      active: true,
    });
  }, 60_000);
});
