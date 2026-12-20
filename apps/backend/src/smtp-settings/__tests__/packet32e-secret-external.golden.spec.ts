import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { EncryptionService } from '../../common/utils/encryption';
import { SmtpSettingsService } from '../smtp-settings.service';
import { AuthSettingsService } from '../../auth-settings/auth-settings.service';
import { StorageService } from '../../storage/storage.service';

/**
 * Golden twin-path, packet32-E (flags OFF in prod): tenant A =
 * Prisma, tenant B = Drizzle ('smtp-settings.secret',
 * 'storage.external-config', 'auth-settings.secret'). Pinned:
 * legacy plaintext migrated to ciphertext + key deleted on both
 * paths, public view never carries the password, concurrent
 * first-resolve creates exactly one row, cross-tenant isolation.
 *
 * Run: PACKET32E_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet32e-secret-external.golden --runInBand
 */
const describeGolden =
  process.env.PACKET32E_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const LEGACY_PASS = 'LEGACY-PLAINTEXT-SENTINEL';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;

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
CREATE TYPE "SmtpMode" AS ENUM ('BYO','SAAS');
CREATE TYPE "SmtpEncryption" AS ENUM ('NONE','STARTTLS','SSL');
CREATE TABLE "SmtpConfig" (${TENANT_COL} UNIQUE, "id" TEXT NOT NULL PRIMARY KEY,
  "mode" "SmtpMode" NOT NULL DEFAULT 'SAAS', "host" TEXT, "port" INT,
  "username" TEXT, "passwordEncrypted" TEXT,
  "encryption" "SmtpEncryption" NOT NULL DEFAULT 'STARTTLS',
  "fromEmail" TEXT, "fromName" TEXT, "enabled" BOOLEAN NOT NULL DEFAULT true,
  "updatedAt" ${TS});
CREATE TABLE "SystemSetting" (${TENANT_COL}, "key" TEXT NOT NULL,
  "value" TEXT NOT NULL, "updatedAt" ${TS},
  PRIMARY KEY ("tenant_id", "key"));
CREATE TABLE "auth_settings" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "providerName" TEXT NOT NULL, "isEnabled" BOOLEAN NOT NULL DEFAULT false,
  "clientId" TEXT NOT NULL, "clientSecret" TEXT NOT NULL,
  "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("tenant_id", "providerName"));
CREATE TABLE "Media" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "filename" TEXT NOT NULL, "url" TEXT NOT NULL, "blurUrl" TEXT,
  "derivativeManifest" JSONB);
CREATE TABLE "CourierSettlementInvoice" (${TENANT_COL},
  "id" TEXT NOT NULL PRIMARY KEY, "fileStorageId" TEXT);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['SmtpConfig','SystemSetting','auth_settings',
    'Media','CourierSettlementInvoice'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEYS = [
  'smtp-settings.secret',
  'storage.external-config',
  'auth-settings.secret',
];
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
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    const settings: [string, string][] = [
      ['smtp_host', 'mail.example.com'],
      ['smtp_port', '465'],
      ['smtp_user', 'sender@example.com'],
      ['smtp_pass', LEGACY_PASS],
      ['smtp_from_email', 'from@example.com'],
      ['smtp_from_name', 'Shop'],
      ['storage_provider', 'r2'],
      ['storage_r2_endpoint', 'https://r2.example.com'],
      ['storage_r2_access_key', 'AKIA-EXAMPLE'],
      ['storage_r2_secret_key', 'R2-SECRET-SENTINEL'],
      ['storage_r2_bucket', 'bucket-1'],
    ];
    for (const [key, value] of settings) {
      await tx.query(
        `INSERT INTO "SystemSetting" (tenant_id, key, value) VALUES ($1,$2,$3)`,
        [tenantId, key, value],
      );
    }
    await tx.query(
      `INSERT INTO "Media" (tenant_id,id,filename,url,"blurUrl","derivativeManifest") VALUES ` +
        `($1,$2,'photo.jpg','/uploads/photo.jpg',NULL,$4::jsonb),` +
        `($1,$3,'other.jpg','/uploads/other.jpg',NULL,NULL)`,
      [tenantId, `media-1-${sfx}`, `media-2-${sfx}`, JSON.stringify({ thumb: '/uploads/thumb.jpg' })],
    );
    await tx.query(
      `INSERT INTO "CourierSettlementInvoice" (tenant_id,id,"fileStorageId") VALUES ($1,$2,'/uploads/invoice.csv')`,
      [tenantId, `inv-${sfx}`],
    );
  });
}

describeGolden('packet32-E secret/external golden', () => {
  beforeAll(async () => {
    process.env.APP_ENCRYPTION_KEY = 'ab'.repeat(32);
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet32e] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet32e',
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

  it('smtp resolve: Prisma (A) vs Drizzle (B) legacy migration parity', async () => {
    const encryption = new EncryptionService();
    const off = new SmtpSettingsService(prismaA, encryption, db, flags(false));
    const on = new SmtpSettingsService(prismaA, encryption, db, flags(true));
    const a = await inTenant(TENANT_A, () => off.resolve(TENANT_A));
    const b = await inTenant(TENANT_B, () => on.resolve(TENANT_B));
    expect(b).toEqual(a);
    expect(b.mode).toBe('BYO');
    expect(b.encryption).toBe('SSL');
    expect(b.password).toBe(LEGACY_PASS);
    expect(JSON.stringify(on.toPublic(b))).not.toContain(LEGACY_PASS);
    // Legacy plaintext key deleted + ciphertext stored, both tenants.
    for (const tenantId of [TENANT_A, TENANT_B]) {
      await db.withTenant(tenantId, async (tx) => {
        const legacy = await tx.query(
          `SELECT key FROM "SystemSetting" WHERE tenant_id=$1 AND key='smtp_pass'`,
          [tenantId],
        );
        expect(legacy).toHaveLength(0);
        const rows = (await tx.query(
          `SELECT "passwordEncrypted" FROM "SmtpConfig" WHERE tenant_id=$1`,
          [tenantId],
        )) as { passwordEncrypted: string }[];
        expect(rows).toHaveLength(1);
        expect(rows[0].passwordEncrypted).not.toContain(LEGACY_PASS);
      });
    }
  });

  it('smtp concurrent first-resolve (C, Drizzle): exactly one row', async () => {
    const on = new SmtpSettingsService(
      prismaA,
      new EncryptionService(),
      db,
      flags(true),
    );
    const results = await inTenant(TENANT_C, () =>
      Promise.all([
        on.resolve(TENANT_C),
        on.resolve(TENANT_C),
        on.resolve(TENANT_C),
        on.resolve(TENANT_C),
      ]),
    );
    for (const r of results) expect(r.password).toBe(LEGACY_PASS);
    await db.withTenant(TENANT_C, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "SmtpConfig" WHERE tenant_id=$1`,
        [TENANT_C],
      );
      expect(rows).toHaveLength(1);
    });
  });

  it('smtp updateSettings upsert (B): password keep + clear', async () => {
    const on = new SmtpSettingsService(
      prismaA,
      new EncryptionService(),
      db,
      flags(true),
    );
    const kept = await inTenant(TENANT_B, () =>
      on.updateSettings(TENANT_B, { fromName: 'Renamed' }),
    );
    expect(kept.fromName).toBe('Renamed');
    expect(kept.hasPassword).toBe(true);
    const cleared = await inTenant(TENANT_B, () =>
      on.updateSettings(TENANT_B, { mode: 'SAAS', password: '' }),
    );
    expect(cleared.hasPassword).toBe(false);
  });

  it('auth-settings upsert/list: ciphertext at rest, partial update', async () => {
    const on = new AuthSettingsService(prismaA, db, flags(true));
    await inTenant(TENANT_B, () =>
      on.upsert('google', {
        isEnabled: true,
        clientId: 'client-id-plain',
        clientSecret: 'client-secret-plain',
      }),
    );
    const toggled = await inTenant(TENANT_B, () =>
      on.upsert('google', { isEnabled: false }),
    );
    expect(toggled.isEnabled).toBe(false);
    const listed = await inTenant(TENANT_B, () => on.findAll());
    expect(listed).toHaveLength(1);
    expect(listed[0].clientId).toBe('client-id-plain');
    expect(listed[0].clientSecret).toBe('client-secret-plain');
    await db.withTenant(TENANT_B, async (tx) => {
      const rows = (await tx.query(
        `SELECT "clientId","clientSecret" FROM "auth_settings" WHERE tenant_id=$1`,
        [TENANT_B],
      )) as { clientId: string; clientSecret: string }[];
      expect(rows[0].clientId).not.toContain('client-id-plain');
      expect(rows[0].clientSecret).not.toContain('client-secret-plain');
    });
    // Cross-tenant: A sees none of B's rows.
    const listedA = await inTenant(TENANT_A, () => on.findAll());
    expect(listedA).toHaveLength(0);
  });

  it('storage config/backup-providers/filename (B, Drizzle)', async () => {
    const storage = new StorageService(prismaA, undefined, db, flags(true));
    const cfg = await inTenant(TENANT_B, () => storage.getConfig());
    expect(cfg.provider).toBe('r2');
    expect(cfg.r2Bucket).toBe('bucket-1');
    const providers = await inTenant(TENANT_B, () =>
      storage.legacyBackupProviders(),
    );
    expect(providers).toEqual(['r2', 'local']);
    const name = await inTenant(TENANT_B, () =>
      storage.resolveFilename('photo.jpg'),
    );
    expect(name).toBe('photo-1.jpg');
  });

  it('storage purge enumeration (B): tenant-scoped media + invoices', async () => {
    const { StorageDrizzleRepository } = await import(
      '../../storage/storage-drizzle.repository'
    );
    const repo = new StorageDrizzleRepository(db);
    const enumeration = await repo.purgeEnumeration(TENANT_B, 1);
    expect(enumeration.media.map((m) => m.id).sort()).toEqual([
      'media-1-b',
      'media-2-b',
    ]);
    expect(enumeration.invoiceFileIds).toEqual(['/uploads/invoice.csv']);
    // Service purge with R2 config removed: local ENOENT tolerated,
    // no fake-endpoint S3 call, tenant A rows untouched.
    await db.withTenant(TENANT_B, async (tx) => {
      await tx.query(
        `DELETE FROM "SystemSetting" WHERE tenant_id=$1 AND key LIKE 'storage_%'`,
        [TENANT_B],
      );
    });
    const storage = new StorageService(prismaA, undefined, db, flags(true));
    const result = await inTenant(TENANT_B, () =>
      storage.deleteTenantMedia(TENANT_B),
    );
    expect(result.failedFiles).toEqual([]);
    await db.withTenant(TENANT_A, async (tx) => {
      const rows = await tx.query(
        `SELECT id FROM "Media" WHERE tenant_id=$1`,
        [TENANT_A],
      );
      expect(rows).toHaveLength(2);
    });
  });
});
