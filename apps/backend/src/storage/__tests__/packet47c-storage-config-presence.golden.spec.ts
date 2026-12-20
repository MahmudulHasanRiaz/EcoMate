import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { StorageService } from '../storage.service';

/**
 * Golden twin-path + sentinel, packet47-C (flag OFF in
 * prod): tenant A = Prisma StorageService.getConfigPresence
 * (getConfig masked, exact pre-packet leg), tenant B =
 * Drizzle presence-only ('storage.config-presence',
 * Prisma booby-trapped), tenant C = isolation with its
 * own sentinel. Identical seeded storage_* settings +
 * identical scenario sequence (complete r2, empty secret,
 * incomplete r2 throw, unknown provider, local, no rows):
 * responses must match A vs B and no sentinel may appear
 * in any B/C result or log line.
 *
 * Run: PACKET47C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet47c-storage-config-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET47C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-47C-SECRET';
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

const REGISTRY = {
  'storage.config-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // getConfig() (flag-OFF leg) checks this existing key.
  'storage.external-config': {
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
          DRIZZLE_CLOSURES: 'storage.config-presence',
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
const entitled = { canUse: () => true } as never;
const unentitled = { canUse: () => false } as never;

const serviceA = (ff: never = entitled) =>
  new StorageService(prismaA, ff, undefined, flags(false));
function serviceB(ff: never = entitled) {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return new StorageService(boom as never, ff, db, flags(true));
}

async function setSettings(
  tenantId: string,
  entries: Record<string, string> | null,
) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    await owner.query(`DELETE FROM "SystemSetting" WHERE tenant_id = $1`, [
      tenantId,
    ]);
    for (const [key, value] of Object.entries(entries ?? {})) {
      await owner.query(
        `INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2)`,
        [key, value],
      );
    }
  } finally {
    await owner.end().catch(() => undefined);
  }
}
async function setBoth(entries: Record<string, string> | null) {
  await setSettings(TENANT_A, entries);
  await setSettings(TENANT_B, entries);
}

/** Twin run: B must equal A; sentinel absent from B. */
async function twin(ff: never = entitled) {
  const logLines: string[] = [];
  const spies = (['log', 'warn', 'error'] as const).map((m) =>
    jest
      .spyOn(console, m)
      .mockImplementation((...args: unknown[]) =>
        logLines.push(args.map(String).join(' ')),
      ),
  );
  try {
    const a = await inTenant(TENANT_A, () =>
      serviceA(ff).getConfigPresence(),
    );
    const b = await inTenant(TENANT_B, () =>
      serviceB(ff).getConfigPresence(),
    );
    drizzleResults.push(b);
    expect(b).toEqual(a);
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
    return b;
  } finally {
    spies.forEach((s) => s.mockRestore());
    expect(logLines.join('\n')).not.toContain(SENTINEL);
  }
}

const COMPLETE_R2 = {
  storage_provider: 'r2',
  storage_r2_endpoint: 'https://example.r2.dev',
  storage_r2_access_key: 'access-key-id',
  storage_r2_secret_key: SENTINEL,
  storage_r2_bucket: 'bucket',
  storage_r2_public_url: 'https://cdn.example.dev',
};

describeGolden('packet47-C storage.config-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet47c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await setBoth(COMPLETE_R2);
    await setSettings(TENANT_C, {
      ...COMPLETE_R2,
      storage_r2_secret_key: `${SENTINEL}-C`,
      storage_r2_bucket: 'c-bucket',
    });
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet47c',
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

  it('complete r2: presence view matches, sentinel absent', async () => {
    const b = await twin();
    expect(b).toEqual({
      provider: 'r2',
      r2Endpoint: 'https://example.r2.dev',
      r2AccessKey: 'access-key-id',
      r2SecretKey: undefined,
      r2Bucket: 'bucket',
      r2PublicUrl: 'https://cdn.example.dev',
      r2SecretKeySet: true,
    });
  });

  it('unentitled: provider local on both, secretSet true', async () => {
    const b = await twin(unentitled);
    expect(b.provider).toBe('local');
    expect(b.r2SecretKeySet).toBe(true);
  });

  it('isolation: tenant C sees only its own bucket, no sentinel', async () => {
    const c = await inTenant(TENANT_C, () =>
      serviceB().getConfigPresence(),
    );
    drizzleResults.push(c);
    expect(c.r2Bucket).toBe('c-bucket');
    expect(JSON.stringify(c)).not.toContain(SENTINEL);
  });

  it('empty secret + local provider: secretSet false', async () => {
    await setBoth({ ...COMPLETE_R2, storage_provider: 'local', storage_r2_secret_key: '' });
    const b = await twin();
    expect(b.provider).toBe('local');
    expect(b.r2SecretKeySet).toBe(false);
  });

  it('incomplete r2 (empty secret): both throw exact message', async () => {
    await setBoth({ ...COMPLETE_R2, storage_r2_secret_key: '' });
    await expect(
      inTenant(TENANT_A, () => serviceA().getConfigPresence()),
    ).rejects.toThrow(
      'S3-compatible storage provider selected but endpoint, credentials, or bucket is missing',
    );
    await expect(
      inTenant(TENANT_B, () => serviceB().getConfigPresence()),
    ).rejects.toThrow(
      'S3-compatible storage provider selected but endpoint, credentials, or bucket is missing',
    );
  });

  it('unknown provider + no rows: local, all undefined', async () => {
    await setBoth({ storage_provider: 'gcs' });
    const b = await twin();
    expect(b.provider).toBe('local');
    await setBoth(null);
    const empty = await twin();
    expect(empty).toEqual({
      provider: 'local',
      r2Endpoint: undefined,
      r2AccessKey: undefined,
      r2SecretKey: undefined,
      r2Bucket: undefined,
      r2PublicUrl: undefined,
      r2SecretKeySet: false,
    });
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });
});
