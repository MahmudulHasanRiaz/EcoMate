import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { TrackingSettingsService } from '../tracking-settings.service';

/**
 * Golden twin-path, packet42-B (flag OFF in prod): tenant A =
 * Prisma, tenant B = Drizzle ('tracking.settings-read'),
 * tenant C = isolation (same key, different value — must never
 * leak into B), tenant D = empty. Pinned: present value, absent
 * key env fallback, empty-string value env fallback, isEnabled
 * true/false/absent, cross-tenant invisibility (the Prisma
 * findFirst predicated key only — RLS only).
 *
 * Run: PACKET42B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet42b-settings-read.golden --runInBand
 */
const describeGolden =
  process.env.PACKET42B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_D = '44444444-4444-4444-8444-444444444444';
const KEYS = ['tracking.settings-read'];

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
CREATE TABLE "SystemSetting" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);
ALTER TABLE "SystemSetting" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SystemSetting" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "SystemSetting"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "SystemSetting"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "SystemSetting" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [k, { owner: 'drizzle-migration', description: 't', expiry: 't' }]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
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

function service(on: boolean) {
  const config = new ConfigService();
  config.set('ENV_FALLBACK', 'ENVVAL');
  return new TrackingSettingsService(
    prismaA,
    config,
    undefined,
    db,
    flags(on),
  );
}

const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

async function seed(tenantId: string, pixel: string) {
  await db.withTenant(tenantId, async (tx) => {
    const ins = `INSERT INTO "SystemSetting" (tenant_id, key, value) VALUES ($1, $2, $3)`;
    await tx.query(ins, [tenantId, 'tracking_meta_pixel_id', pixel]);
    await tx.query(ins, [tenantId, 'tracking_ga4_enabled', 'true']);
    await tx.query(ins, [tenantId, 'tracking_clarity_enabled', 'false']);
    await tx.query(ins, [tenantId, 'tracking_empty_key', '']);
  });
}

describeGolden('packet42-B settings-read golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet42b] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet42b',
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
    await seed(TENANT_A, 'PIX-SAME');
    await seed(TENANT_B, 'PIX-SAME');
    // C: same key, different value — must never leak into B.
    await seed(TENANT_C, 'PIX-OTHER-TENANT');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('present / absent / empty parity', async () => {
    for (const [key, envKey] of [
      ['tracking_meta_pixel_id', null],
      ['tracking_absent_key', 'ENV_FALLBACK'],
      ['tracking_absent_key', null],
      ['tracking_empty_key', 'ENV_FALLBACK'],
    ] as const) {
      const a = await inTenant(TENANT_A, () =>
        service(false).get(key, envKey),
      );
      const b = await inTenant(TENANT_B, () =>
        service(true).get(key, envKey),
      );
      expect(b).toEqual(a);
    }
    const present = await inTenant(TENANT_B, () =>
      service(true).get('tracking_meta_pixel_id', null),
    );
    expect(present).toBe('PIX-SAME');
  });

  it('isEnabled parity', async () => {
    for (const key of [
      'tracking_ga4_enabled',
      'tracking_clarity_enabled',
      'tracking_absent_key',
    ]) {
      const a = await inTenant(TENANT_A, () =>
        service(false).isEnabled(key),
      );
      const b = await inTenant(TENANT_B, () =>
        service(true).isEnabled(key),
      );
      expect(b).toEqual(a);
    }
    expect(
      await inTenant(TENANT_B, () =>
        service(true).isEnabled('tracking_ga4_enabled'),
      ),
    ).toBe(true);
  });

  it('isolation + empty tenant', async () => {
    const c = await inTenant(TENANT_C, () =>
      service(true).get('tracking_meta_pixel_id', null),
    );
    expect(c).toBe('PIX-OTHER-TENANT');
    const bAgain = await inTenant(TENANT_B, () =>
      service(true).get('tracking_meta_pixel_id', null),
    );
    expect(bAgain).toBe('PIX-SAME');
    const d = await inTenant(TENANT_D, () =>
      service(true).get('tracking_meta_pixel_id', 'ENV_FALLBACK'),
    );
    expect(d).toBe('ENVVAL');
    const dNull = await inTenant(TENANT_D, () =>
      service(true).get('tracking_meta_pixel_id', null),
    );
    expect(dNull).toBeNull();
  });
});
