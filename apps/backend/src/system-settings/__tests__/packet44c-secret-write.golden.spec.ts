import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { SystemSettingsController } from '../system-settings.controller';

/**
 * Golden twin-path + sentinel, packet44-C (flag OFF in prod):
 * tenant A = Prisma controller, tenant B = Drizzle controller
 * ('system-settings.secret-write'), tenant C = isolation.
 * Identical seeded secrets + identical write sequence
 * (keep-stored empty/mask, supplied overwrite, mask-with-no-
 * stored quirk, updateSmtpSettings full + partial): stored
 * rows must zero-diff A vs B, and no sentinel (seeded or
 * supplied) may appear in any B/C result or log line. The
 * one pinned divergence: B's set() response value is
 * redacted where Prisma returns the secret (header).
 *
 * Run: PACKET44C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet44c-secret-write.golden --runInBand
 */
const describeGolden =
  process.env.PACKET44C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-44C-SECRET';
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
  ['storage_r2_secret_key', `${SENTINEL}-R2`],
  ['courier_hoorin_api_key', `${SENTINEL}-COURIER`],
  ['tracking_ga4_api_secret', ''],
];

const REGISTRY = {
  'system-settings.secret-write': {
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
          DRIZZLE_CLOSURES: 'system-settings.secret-write',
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
const admin = { role: 'admin' };

function controller(prisma: unknown, on: boolean) {
  return new SystemSettingsController(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    { delete: async () => undefined } as never,
    { canUse: () => true } as never,
    { revalidateStorefront: () => undefined } as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    db,
    flags(on),
  );
}
const controllerA = () => controller(prismaA, false);
function controllerB() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return controller(boom, true);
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

/** Stored rows for one tenant, owner-side (test-only read). */
async function stored(tenantId: string): Promise<Record<string, string>> {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    const res = await owner.query(
      `SELECT key, value FROM "SystemSetting" WHERE tenant_id = $1 ORDER BY key`,
      [tenantId],
    );
    return Object.fromEntries(res.rows.map((r) => [r.key, r.value]));
  } finally {
    await owner.end().catch(() => undefined);
  }
}

describeGolden('packet44-C system-settings.secret-write golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet44c] mode=${golden.mode} server=${golden.serverVersion}`,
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
        ['courier_hoorin_api_key', `${SENTINEL}-C-COURIER`],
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
      applicationName: 'ecomate-golden-packet44c',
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

  it('set() secret sequence: stored zero-diff, B responses redacted', async () => {
    const logLines: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((m) =>
      jest
        .spyOn(console, m)
        .mockImplementation((...args: unknown[]) =>
          logLines.push(args.map(String).join(' ')),
        ),
    );
    try {
      const seq: [string, string][] = [
        // keep-stored: empty submission, stored sentinel wins
        ['courier_hoorin_api_key', ''],
        // keep-stored: mask submission, stored sentinel wins
        ['smtp_pass', '********'],
        // supplied overwrite (write-only)
        ['storage_r2_secret_key', `${SENTINEL}-R2-NEW`],
        // mask with NO stored row: literal mask lands (quirk)
        ['marketing_app_secret', '********'],
        // empty with NO stored row: '' lands
        ['other_api_key', ''],
        // empty with stored '' row: stays ''
        ['tracking_ga4_api_secret', ''],
        // supplied overwrite of smtp_pass via set()
        ['smtp_pass', `${SENTINEL}-SMTP-NEW`],
      ];
      for (const [key, value] of seq) {
        await inTenant(TENANT_A, () =>
          controllerA().set(key, { value }, admin),
        );
        const b = await inTenant(TENANT_B, () =>
          controllerB().set(key, { value }, admin),
        );
        drizzleResults.push(b);
        expect(b.key).toBe(key);
        expect(b.value).toBe(
          key === 'smtp_pass' ? '********' : '',
        );
      }
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
    expect(logLines.join('\n')).not.toContain(SENTINEL);
    const [a, b] = [await stored(TENANT_A), await stored(TENANT_B)];
    expect(b).toEqual(a);
    expect(b.courier_hoorin_api_key).toBe(`${SENTINEL}-COURIER`);
    expect(b.smtp_pass).toBe(`${SENTINEL}-SMTP-NEW`);
    expect(b.storage_r2_secret_key).toBe(`${SENTINEL}-R2-NEW`);
    expect(b.marketing_app_secret).toBe('********');
    expect(b.other_api_key).toBe('');
    expect(b.tracking_ga4_api_secret).toBe('');
  });

  it('updateSmtpSettings full + partial: stored zero-diff', async () => {
    const full = {
      smtp_host: 'smtp2.example.com',
      smtp_port: '587',
      smtp_user: 'mailer2@example.com',
      smtp_pass: `${SENTINEL}-SMTP2`,
      smtp_from_email: 'from2@example.com',
      smtp_from_name: 'Demo 2',
    };
    const a1 = await inTenant(TENANT_A, () =>
      controllerA().updateSmtpSettings({ ...full }),
    );
    const b1 = await inTenant(TENANT_B, () =>
      controllerB().updateSmtpSettings({ ...full }),
    );
    drizzleResults.push(b1);
    expect(b1).toEqual(a1);
    expect(b1).toEqual({ success: true });

    const partial = { smtp_user: 'mailer3@example.com' };
    await inTenant(TENANT_A, () =>
      controllerA().updateSmtpSettings({ ...partial }),
    );
    const b2 = await inTenant(TENANT_B, () =>
      controllerB().updateSmtpSettings({ ...partial }),
    );
    drizzleResults.push(b2);
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
    const [a, b] = [await stored(TENANT_A), await stored(TENANT_B)];
    expect(b).toEqual(a);
    expect(b.smtp_pass).toBe(`${SENTINEL}-SMTP2`);
    expect(b.smtp_user).toBe('mailer3@example.com');
    expect(b.smtp_host).toBe('smtp2.example.com');
  });

  it('tenant C isolation: keep-stored + SMTP write touch C only', async () => {
    const before = await stored(TENANT_B);
    const c1 = await inTenant(TENANT_C, () =>
      controllerB().set('courier_hoorin_api_key', { value: '' }, admin),
    );
    const c2 = await inTenant(TENANT_C, () =>
      controllerB().updateSmtpSettings({
        smtp_pass: `${SENTINEL}-C-SMTP2`,
      }),
    );
    drizzleResults.push(c1, c2);
    expect(c1).toEqual({ key: 'courier_hoorin_api_key', value: '' });
    const c = await stored(TENANT_C);
    expect(c.courier_hoorin_api_key).toBe(`${SENTINEL}-C-COURIER`);
    expect(c.smtp_pass).toBe(`${SENTINEL}-C-SMTP2`);
    expect(c.shop_name).toBe('Tenant C Shop');
    expect(await stored(TENANT_B)).toEqual(before);
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });
});
