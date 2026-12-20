import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { SystemSettingsController } from '../system-settings.controller';

/**
 * Golden twin-path + sentinel, packet43-C (flag OFF in prod):
 * tenant A = Prisma controller, tenant B = Drizzle controller
 * ('system-settings.secret-presence'), tenant C = isolation +
 * malformed-destinations safety divergence. Identical seeded
 * settings incl. SENTINEL secrets: getAll + getSmtpSettings must
 * zero-diff (destinations compared parsed — jsonb key order may
 * differ) and no sentinel may appear in any B/C result.
 *
 * Run: PACKET43C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet43c-secret-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET43C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-43C-SECRET';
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
  key TEXT NOT NULL, value TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, key));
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

const SETTINGS: [string, string][] = [
  ['shop_name', 'Demo Shop'],
  ['smtp_host', 'mail.example.com'],
  ['smtp_port', '465'],
  ['smtp_user', 'mailer@example.com'],
  ['smtp_pass', `${SENTINEL}-SMTP`],
  ['smtp_from_email', 'from@example.com'],
  ['storage_bucket', 'demo-bucket'],
  ['storage_r2_secret_key', `${SENTINEL}-R2`],
  ['courier_hoorin_api_key', `${SENTINEL}-COURIER`],
  ['tracking_meta_access_token', `${SENTINEL}-META`],
  ['tracking_tiktok_access_token', ''],
  ['tracking_ga4_api_secret', `${SENTINEL}-GA4`],
  ['marketing_app_secret_set', 'true'],
  [
    'tracking_meta_destinations',
    JSON.stringify([
      { id: 'd1', pixelId: '111', accessToken: `${SENTINEL}-DEST` },
      { id: 'd2', pixelId: '222', accessToken: '' },
      'raw-entry',
    ]),
  ],
];

const REGISTRY = {
  'system-settings.secret-presence': {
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
          DRIZZLE_CLOSURES: 'system-settings.secret-presence',
        }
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
const drizzleResults: unknown[] = [];
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

/** Destinations string -> parsed, for semantic zero-diff. */
function normalized(map: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...map };
  if (typeof out.tracking_meta_destinations === 'string') {
    out.tracking_meta_destinations = JSON.parse(
      out.tracking_meta_destinations as string,
    );
  }
  return out;
}

function controller(
  prisma: unknown,
  on: boolean,
  canUse: (f: string) => boolean = () => true,
) {
  return new SystemSettingsController(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { canUse } as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    db,
    flags(on),
  );
}
const controllerA = (canUse?: (f: string) => boolean) =>
  controller(prismaA, false, canUse);
function controllerB(canUse?: (f: string) => boolean) {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return controller(boom, true, canUse);
}

async function seed(owner: Client, tenantId: string, rows: [string, string][]) {
  await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [tenantId]);
  for (const [key, value] of rows) {
    await owner.query(
      `INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2)`,
      [key, value],
    );
  }
}

describeGolden('packet43-C system-settings.secret-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet43c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
      await seed(owner, TENANT_A, SETTINGS);
      await seed(owner, TENANT_B, SETTINGS);
      await seed(owner, TENANT_C, [
        ['shop_name', 'Tenant C Shop'],
        ['smtp_pass', `${SENTINEL}-C-SMTP`],
        [
          'tracking_meta_destinations',
          `not-json-${SENTINEL}-MALFORMED`,
        ],
      ]);
    } finally {
      await owner.end().catch(() => undefined);
    }
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet43c',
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

  it('getAll zero-diff; presence markers; sentinel absent in B', async () => {
    const a = await inTenant(TENANT_A, () => controllerA().getAll());
    const b = await inTenant(TENANT_B, () => controllerB().getAll());
    drizzleResults.push(b);
    expect(normalized(b)).toEqual(normalized(a));
    expect(b.smtp_pass).toBe('********');
    expect(b.storage_r2_secret_key).toBe('');
    expect(b.storage_r2_secret_key_set).toBe('true');
    expect(b.tracking_meta_access_token_set).toBe('true');
    expect(b.tracking_tiktok_access_token).toBe('');
    expect(b.tracking_tiktok_access_token_set).toBeUndefined();
    expect(b.marketing_app_secret_set).toBe('true');
    const dest = JSON.parse(b.tracking_meta_destinations);
    expect(dest[0]).toMatchObject({ hasAccessToken: true, accessToken: '' });
    expect(dest[1]).toMatchObject({ hasAccessToken: false, accessToken: '' });
    expect(dest[2]).toBe('raw-entry');
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
  });

  it('getAll feature-gated families zero-diff (smtp/storage hidden)', async () => {
    const canUse = (f: string) => f !== 'smtp_server' && f !== 's3_storage';
    const a = await inTenant(TENANT_A, () => controllerA(canUse).getAll());
    const b = await inTenant(TENANT_B, () => controllerB(canUse).getAll());
    drizzleResults.push(b);
    expect(normalized(b)).toEqual(normalized(a));
    expect(Object.keys(b).some((k) => k.startsWith('smtp_'))).toBe(false);
    expect(Object.keys(b).some((k) => k.startsWith('storage_'))).toBe(false);
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
  });

  it('getSmtpSettings zero-diff; sentinel absent in B', async () => {
    const a = await inTenant(TENANT_A, () => controllerA().getSmtpSettings());
    const b = await inTenant(TENANT_B, () => controllerB().getSmtpSettings());
    drizzleResults.push(b);
    expect(b).toEqual(a);
    expect(b.smtp_pass).toBe('********');
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
  });

  it('tenant C isolation + malformed destinations never selected', async () => {
    const c = await inTenant(TENANT_C, () => controllerB().getAll());
    drizzleResults.push(c);
    expect(c.shop_name).toBe('Tenant C Shop');
    expect(c.smtp_pass).toBe('********');
    expect(c.storage_r2_secret_key_set).toBeUndefined();
    // Safety divergence (header): malformed blob -> '' on Drizzle,
    // raw untouched on Prisma; sentinel must not leak either way.
    expect(c.tracking_meta_destinations).toBe('');
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });
});
