import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { FeedService } from '../feed.service';
import { FeedRegenerateTokenPresenceDrizzleRepository } from '../feed-regenerate-token-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet54-C (flag OFF in
 * prod): tenant A = Prisma regenerateToken existence
 * gate (exact pre-packet findFirst, full row incl. the
 * stored secureToken secret loaded), tenants B/C =
 * 'feed.regenerate-token-presence' presence-only gate,
 * token generation + update leg after the gate on its
 * existing Prisma write-only path. regenerateToken
 * responses match A exactly (ids / tenant / generated
 * token normalized); DB state verified owner-side
 * (stored token replaced by the returned new token,
 * denied/missing/cross-tenant attempts leave it
 * untouched); no seeded sentinel may appear in any
 * B/C result or log line.
 *
 * Run: PACKET54C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet54c-regenerate-token-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET54C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-54C-SECRET';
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
  'feed.regenerate-token-presence': {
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
          DRIZZLE_CLOSURES: 'feed.regenerate-token-presence',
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

async function storedToken(tenantId: string, id: string) {
  const res = await ownerQuery(
    tenantId,
    `SELECT "secureToken" AS token FROM "ProductFeedConfig" WHERE id = $1`,
    [id],
  );
  return res.rows[0]?.token as string | undefined;
}

/** Normalize per-tenant ids, tenant uuids, generated tokens, stamps. */
function normalize(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replace(/-(a|b|c)\b/g, '-X')
      .replace(/[123]{8}-[123]{4}-4[123]{3}-8[123]{3}-[123]{12}/g, 'TENANT')
      .replace(/"[a-f0-9]{64}"/g, '"NEW-TOKEN"')
      .replace(/"updatedAt":"[^"]+"/g, '"updatedAt":"STAMP"'),
  ) as unknown;
}

/** Twin run: sentinel absent from B result + all logs. */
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
    drizzleResults.push(b);
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
    return { a, b };
  } finally {
    spies.forEach((s) => s.mockRestore());
    expect(logLines.join('\n')).not.toContain(SENTINEL);
  }
}

describeGolden('packet54-C regenerate-token-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet54c] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet54c',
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
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });

  it('direct gate read: boolean only; empty token = false', async () => {
    const repo = new FeedRegenerateTokenPresenceDrizzleRepository(db);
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
    // Gate read is read-only: stored secret untouched.
    expect(await storedToken(TENANT_B, 'cfg-b')).toBe(`${SENTINEL}-B`);
  }, 60_000);

  it('regenerate: twin result, stored token replaced both paths', async () => {
    const { a, b } = await twin(
      () => serviceA().regenerateToken('cfg-a'),
      () => serviceB().regenerateToken('cfg-b'),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect((b as any).secureToken).toMatch(/^[a-f0-9]{64}$/);
    expect(await storedToken(TENANT_A, 'cfg-a')).toBe((a as any).secureToken);
    expect(await storedToken(TENANT_B, 'cfg-b')).toBe((b as any).secureToken);
  }, 60_000);

  it('denied platform: twin Forbidden, stored token untouched', async () => {
    await seedConfig(TENANT_A, 'denied-a', 'google', `${SENTINEL}-DA`);
    await seedConfig(TENANT_B, 'denied-b', 'google', `${SENTINEL}-DB`);
    const onlyMeta = (feature: string) => feature === 'feed_meta';
    await expect(
      inTenant(TENANT_A, () =>
        service(TENANT_A, false, onlyMeta).regenerateToken('denied-a'),
      ),
    ).rejects.toThrow(/feed_google/);
    await expect(
      inTenant(TENANT_B, () =>
        service(TENANT_B, true, onlyMeta).regenerateToken('denied-b'),
      ),
    ).rejects.toThrow(/feed_google/);
    expect(await storedToken(TENANT_A, 'denied-a')).toBe(`${SENTINEL}-DA`);
    expect(await storedToken(TENANT_B, 'denied-b')).toBe(`${SENTINEL}-DB`);
  }, 60_000);

  it('missing config: twin fall-through update failure (P2025)', async () => {
    const errA: any = await inTenant(TENANT_A, () =>
      serviceA().regenerateToken('cfg-nope'),
    ).catch((e) => e);
    const errB: any = await inTenant(TENANT_B, () =>
      serviceB().regenerateToken('cfg-nope'),
    ).catch((e) => e);
    expect(errA?.code).toBe('P2025');
    expect(errB?.code).toBe('P2025');
    expect(JSON.stringify(errB?.message ?? '')).not.toContain(SENTINEL);
  }, 60_000);

  it('isolation: tenant B cannot regenerate tenant C; C own gate clean', async () => {
    const errB: any = await inTenant(TENANT_B, () =>
      serviceB().regenerateToken('cfg-c'),
    ).catch((e) => e);
    expect(errB?.code).toBe('P2025');
    expect(await storedToken(TENANT_C, 'cfg-c')).toBe(`${SENTINEL}-C`);
    const own: any = await inTenant(TENANT_C, () =>
      serviceC().regenerateToken('cfg-c'),
    );
    drizzleResults.push(own);
    expect(own.secureToken).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(own)).not.toContain(SENTINEL);
    expect(await storedToken(TENANT_C, 'cfg-c')).toBe(own.secureToken);
  }, 60_000);
});
