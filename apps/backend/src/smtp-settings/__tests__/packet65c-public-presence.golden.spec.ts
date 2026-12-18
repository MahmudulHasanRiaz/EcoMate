import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { EncryptionService } from '../../common/utils/encryption';
import { SmtpSettingsService } from '../smtp-settings.service';
import { SmtpPublicPresenceDrizzleRepository } from '../smtp-public-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet65-C (flag OFF in
 * prod): tenant A = Prisma getSettings (exact
 * pre-packet resolve leg, ciphertext loaded + decrypt
 * attempted), tenant B = 'smtp-settings.public-
 * presence' presence-only (Prisma booby-trapped),
 * tenant C = isolation with its own sentinel.
 * Identical seeded BYO rows: public views must match
 * A vs B and no sentinel may appear in any B/C result
 * or log line. Fallback legs (absent password,
 * missing row) prove resolve() create/migration
 * semantics survive flag ON.
 *
 * Run: PACKET65C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet65c-public-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET65C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_D = '44444444-4444-4444-8444-444444444444';
const SENTINEL = 'SENTINEL-65C-CIPHERTEXT';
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
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['SmtpConfig','SystemSetting'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  // resolve() fallback checks this key; never enabled here.
  'smtp-settings.secret': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'smtp-settings.public-presence': {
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
          DRIZZLE_CLOSURES: 'smtp-settings.public-presence',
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
const presenceResults: unknown[] = [];
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

function servicePresence() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the presence path');
      },
    },
  );
  return new SmtpSettingsService(
    boom as never,
    new EncryptionService(),
    db,
    flags(true),
  );
}
const serviceA = () =>
  new SmtpSettingsService(prismaA, new EncryptionService(), db, flags(false));
const serviceBFallback = () =>
  new SmtpSettingsService(prismaB, new EncryptionService(), db, flags(true));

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

async function seed(tenantId: string, s: string) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "SmtpConfig" (id,mode,host,port,username,"passwordEncrypted",encryption,"fromEmail","fromName",enabled)
     VALUES ($1,'BYO','mail.example.com',465,'sender@example.com',$2,'SSL','from@example.com','Shop',true)`,
    [`smtp-${s}`, `${SENTINEL}-${s.toUpperCase()}`],
  );
}

describeGolden('packet65-C public-presence golden', () => {
  const savedEnv = { ...process.env };
  beforeAll(async () => {
    delete process.env.PLATFORM_API_URL;
    delete process.env.INTERNAL_SERVICE_SECRET;
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet65c] mode=${golden.mode} server=${golden.serverVersion}`,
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
    await seed(TENANT_C, 'c');
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet65c',
    };
    db = new DatabaseService({ config });
    for (const [tenantId, assign] of [
      [TENANT_A, (p: unknown) => (prismaA = p)],
      [TENANT_B, (p: unknown) => (prismaB = p)],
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
    process.env = savedEnv;
    await prismaA?.$disconnect().catch(() => undefined);
    await prismaB?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
    expect(JSON.stringify(presenceResults)).not.toContain(SENTINEL);
  });

  it('twin getSettings: B presence == A Prisma public view, no sentinel', async () => {
    const logLines: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((m) =>
      jest
        .spyOn(console, m)
        .mockImplementation((...args: unknown[]) =>
          logLines.push(args.map(String).join(' ')),
        ),
    );
    try {
      const a = await inTenant(TENANT_A, () => serviceA().getSettings(TENANT_A));
      const b = await inTenant(TENANT_B, () =>
        servicePresence().getSettings(TENANT_B),
      );
      presenceResults.push(b);
      expect(b).toEqual(a);
      expect(b).toMatchObject({
        mode: 'BYO',
        enabled: true,
        host: 'mail.example.com',
        port: 465,
        username: 'sender@example.com',
        hasPassword: true,
        encryption: 'SSL',
        fromEmail: 'from@example.com',
        fromName: 'Shop',
        balance: null,
      });
      expect('password' in b).toBe(false);
      expect(JSON.stringify(b)).not.toContain(SENTINEL);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
      expect(logLines.join('\n')).not.toContain(SENTINEL);
    }
  }, 60_000);

  it('direct probe: ciphertext shapes pin hasPassword boolean', async () => {
    const repo = new SmtpPublicPresenceDrizzleRepository(db);
    const shapes: Array<[string | null, boolean]> = [
      [null, false],
      ['', false],
      ['   ', true],
      [`${SENTINEL}-B`, true],
    ];
    for (const [value, hasPassword] of shapes) {
      await ownerQuery(
        TENANT_B,
        `UPDATE "SmtpConfig" SET "passwordEncrypted" = $1 WHERE id = 'smtp-b'`,
        [value],
      );
      const row = await repo.findPublicPresence(TENANT_B);
      presenceResults.push(row);
      expect(row?.hasPassword).toBe(hasPassword);
      expect(JSON.stringify(row)).not.toContain(SENTINEL);
    }
    // Stored ciphertext untouched by reads.
    const stored = await ownerQuery(
      TENANT_B,
      `SELECT "passwordEncrypted" FROM "SmtpConfig" WHERE id = 'smtp-b'`,
    );
    expect(stored.rows[0].passwordEncrypted).toBe(`${SENTINEL}-B`);
  }, 60_000);

  it('fallback: absent password + missing row keep resolve semantics flag ON', async () => {
    // B password cleared: probe hasPassword=false, so
    // getSettings falls through to Prisma resolve
    // (legacy migration attempted, nothing to migrate).
    await ownerQuery(
      TENANT_B,
      `UPDATE "SmtpConfig" SET "passwordEncrypted" = NULL WHERE id = 'smtp-b'`,
    );
    const b = await inTenant(TENANT_B, () =>
      serviceBFallback().getSettings(TENANT_B),
    );
    presenceResults.push(b);
    expect(b).toMatchObject({ mode: 'BYO', hasPassword: false });
    // D has no row: resolve creates the SAAS default.
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_D}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    const prismaD = new PrismaClient({ adapter: new PrismaPg(pool) });
    try {
      const svcD = new SmtpSettingsService(
        prismaD as never,
        new EncryptionService(),
        db,
        flags(true),
      );
      const d = await inTenant(TENANT_D, () => svcD.getSettings(TENANT_D));
      presenceResults.push(d);
      expect(d).toMatchObject({ mode: 'SAAS', hasPassword: false });
      const rows = await ownerQuery(
        TENANT_D,
        `SELECT mode FROM "SmtpConfig" WHERE tenant_id = $1`,
        [TENANT_D],
      );
      expect(rows.rows).toHaveLength(1);
    } finally {
      await prismaD.$disconnect().catch(() => undefined);
    }
    // Restore B steady state for isolation check.
    await ownerQuery(
      TENANT_B,
      `UPDATE "SmtpConfig" SET "passwordEncrypted" = $1 WHERE id = 'smtp-b'`,
      [`${SENTINEL}-B`],
    );
  }, 60_000);

  it('isolation: C reads only its own row, B unaffected', async () => {
    const c = await inTenant(TENANT_C, () =>
      servicePresence().getSettings(TENANT_C),
    );
    presenceResults.push(c);
    expect(c).toMatchObject({ mode: 'BYO', hasPassword: true });
    expect(JSON.stringify(c)).not.toContain(SENTINEL);
    const repo = new SmtpPublicPresenceDrizzleRepository(db);
    const bRow = await repo.findPublicPresence(TENANT_B);
    presenceResults.push(bRow);
    expect(bRow?.hasPassword).toBe(true);
    const dRow = await repo.findPublicPresence(TENANT_D);
    expect(dRow).toMatchObject({ mode: 'SAAS', hasPassword: false });
  }, 60_000);
});
