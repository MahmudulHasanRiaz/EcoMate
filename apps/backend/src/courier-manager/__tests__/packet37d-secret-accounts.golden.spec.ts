import { Logger } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { EncryptionService } from '../../common/utils/encryption';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { CourierAccountsService } from '../courier-accounts.service';
import { SteadfastCredentialSetsService } from '../steadfast-credential-sets.service';

/**
 * Golden twin-path, packet37-D secret/external (flag OFF in
 * prod): tenant A = Prisma, tenant B = Drizzle
 * ('courier-manager.secret-accounts'), tenant C = isolation.
 * Masked courier account + Steadfast set CRUD (29 sites):
 * create/default-switch/list/update-merge(blank=keep,
 * null=clear)/setDefault/delete guards (default, dispatch
 * ref)/isMultiSet. SENTINEL: plaintext secrets and stored
 * ciphertext must never appear in any result or log.
 *
 * Run: PACKET37D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet37d-secret-accounts.golden --runInBand
 */
const describeGolden =
  process.env.PACKET37D_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-SECRET-37d-do-not-leak';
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
CREATE TABLE "CourierCredentialSet" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "courier" TEXT NOT NULL DEFAULT 'steadfast', "label" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true, "mode" TEXT NOT NULL DEFAULT 'production',
  "credentialsEnc" TEXT, "apiKeyEnc" TEXT, "secretKeyEnc" TEXT,
  "webhookSecretEnc" TEXT, "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("tenant_id", "courier", "label"));
CREATE TABLE "Dispatch" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "credentialSetId" TEXT);
CREATE TABLE "CourierChannelAssignment" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "courier" TEXT NOT NULL, "accountId" TEXT NOT NULL,
  "channelKind" TEXT NOT NULL, "channelRefId" TEXT NOT NULL,
  "channelName" TEXT, "separateStoreShopId" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS});
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['CourierCredentialSet','Dispatch','CourierChannelAssignment'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEY = 'courier-manager.secret-accounts';
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEY }
      : {}) as NodeJS.ProcessEnv,
    registry: {
      [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
    } as never,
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
const strip = (v: unknown): unknown =>
  JSON.parse(
    JSON.stringify(v, (k, val) =>
      k === 'id' ? 'ID' : k === 'createdAt' || k === 'updatedAt' ? 'DATE' : val,
    ),
  );

describeGolden('packet37-D secret-accounts golden', () => {
  const logLines: string[] = [];
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeAll(async () => {
    process.env.APP_ENCRYPTION_KEY = 'a'.repeat(64);
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation((...a: unknown[]) => logLines.push(a.join(' ')));
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((...a: unknown[]) => logLines.push(a.join(' ')));
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet37d] mode=${golden.mode} server=${golden.serverVersion}`,
    );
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
      applicationName: 'ecomate-golden-packet37d',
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
    warnSpy?.mockRestore();
    errorSpy?.mockRestore();
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  async function runOps(
    accounts: CourierAccountsService,
    sets: SteadfastCredentialSetsService,
    tenant: string,
    sfx: string,
  ) {
    const out: unknown[] = [];
    const opts = { featureEnabled: true, limit: 5 };
    const main = await inTenant(tenant, () =>
      accounts.createAccount(
        'pathao',
        {
          label: 'Main',
          credentials: { clientSecret: SENTINEL, storeId: 'store-1' },
        },
        opts,
      ),
    );
    out.push(strip(main));
    const second = await inTenant(tenant, () =>
      accounts.createAccount(
        'pathao',
        {
          label: 'Second',
          isDefault: true,
          credentials: { clientSecret: SENTINEL },
        },
        opts,
      ),
    );
    out.push(strip(second));
    out.push(
      strip(await inTenant(tenant, () => accounts.listAccounts('pathao'))),
    );
    // Blank = keep stored secret, username added; then null clears username.
    out.push(
      strip(
        await inTenant(tenant, () =>
          accounts.updateAccount(main.id, {
            label: 'Main2',
            credentials: { clientSecret: '', username: 'u1' },
          }),
        ),
      ),
    );
    out.push(
      strip(
        await inTenant(tenant, () =>
          accounts.updateAccount(main.id, {
            credentials: { username: null },
          }),
        ),
      ),
    );
    out.push(strip(await inTenant(tenant, () => accounts.setDefault(main.id))));
    // Default cannot be disabled or deleted while others exist.
    await expect(
      inTenant(tenant, () =>
        accounts.updateAccount(main.id, { enabled: false }),
      ),
    ).rejects.toThrow('Cannot disable the default pathao account');
    await expect(
      inTenant(tenant, () => accounts.deleteAccount(main.id)),
    ).rejects.toThrow('Cannot delete the default pathao account');
    // Dispatch-referenced account cannot be deleted.
    await db.withTenant(tenant, async (tx) => {
      await tx.query(
        `INSERT INTO "Dispatch" (tenant_id,id,"credentialSetId") VALUES ($1,$2,$3)`,
        [tenant, `disp-${sfx}`, second.id],
      );
    });
    await expect(
      inTenant(tenant, () => accounts.deleteAccount(second.id)),
    ).rejects.toThrow('dispatch(es) were booked with it');
    await db.withTenant(tenant, async (tx) => {
      await tx.query(`DELETE FROM "Dispatch" WHERE tenant_id=$1 AND id=$2`, [
        tenant,
        `disp-${sfx}`,
      ]);
    });
    out.push(await inTenant(tenant, () => accounts.deleteAccount(second.id)));
    out.push(strip(await inTenant(tenant, () => accounts.listAccounts())));

    const sfMain = await inTenant(tenant, () =>
      sets.createSet({
        label: 'SF Main',
        apiKey: SENTINEL,
        secretKey: SENTINEL,
        webhookSecret: SENTINEL,
      }),
    );
    out.push(strip(sfMain));
    const sfSecond = await inTenant(tenant, () =>
      sets.createSet({
        label: 'SF Second',
        apiKey: SENTINEL,
        secretKey: SENTINEL,
      }),
    );
    out.push(strip(sfSecond));
    out.push(strip(await inTenant(tenant, () => sets.listSets())));
    out.push(await inTenant(tenant, () => sets.isMultiSet()));
    out.push(
      strip(
        await inTenant(tenant, () =>
          sets.updateSet(sfSecond.id, { label: 'SF Second2', apiKey: '' }),
        ),
      ),
    );
    out.push(strip(await inTenant(tenant, () => sets.setDefault(sfSecond.id))));
    await expect(
      inTenant(tenant, () => sets.deleteSet(sfSecond.id)),
    ).rejects.toThrow('Cannot delete the default Steadfast account');
    out.push(await inTenant(tenant, () => sets.deleteSet(sfMain.id)));
    out.push(await inTenant(tenant, () => sets.isMultiSet()));
    out.push(strip(await inTenant(tenant, () => sets.listSets())));
    return { out, mainId: main.id, sfSecondId: sfSecond.id };
  }

  it('twin-path parity + sentinel never in results/logs + isolation', async () => {
    const encryption = new EncryptionService();
    const accountsOff = new CourierAccountsService(
      prismaA,
      encryption,
      undefined,
      db,
      flags(false),
    );
    const setsOff = new SteadfastCredentialSetsService(
      prismaA,
      encryption,
      db,
      flags(false),
    );
    const accountsOn = new CourierAccountsService(
      prismaA,
      encryption,
      undefined,
      db,
      flags(true),
    );
    const setsOn = new SteadfastCredentialSetsService(
      prismaA,
      encryption,
      db,
      flags(true),
    );
    const a = await runOps(accountsOff, setsOff, TENANT_A, 'a');
    const b = await runOps(accountsOn, setsOn, TENANT_B, 'b');
    expect(b.out).toEqual(a.out);

    // Sentinel: no plaintext in results/logs; no ciphertext in results.
    const resultsJson = JSON.stringify([a.out, b.out]);
    expect(resultsJson).not.toContain(SENTINEL);
    expect(logLines.join('\n')).not.toContain(SENTINEL);
    for (const tenant of [TENANT_A, TENANT_B]) {
      const ciphers = await db.withTenant(tenant, async (tx) =>
        tx.query(
          `SELECT "credentialsEnc","apiKeyEnc","secretKeyEnc","webhookSecretEnc" ` +
            `FROM "CourierCredentialSet" WHERE tenant_id=$1`,
          [tenant],
        ),
      );
      for (const row of ciphers)
        for (const v of Object.values(row))
          if (typeof v === 'string' && v.length > 8) {
            expect(resultsJson).not.toContain(v);
            expect(v).not.toContain(SENTINEL); // encrypted at rest
          }
    }

    // Isolation: tenant C sees nothing, cannot touch B rows.
    await expect(
      inTenant(TENANT_C, () => accountsOn.listAccounts()),
    ).resolves.toEqual([]);
    await expect(inTenant(TENANT_C, () => setsOn.listSets())).resolves.toEqual(
      [],
    );
    await expect(
      inTenant(TENANT_C, () =>
        accountsOn.updateAccount(b.mainId, { label: 'Hijack' }),
      ),
    ).rejects.toThrow('Courier account not found');
    await expect(
      inTenant(TENANT_C, () => setsOn.deleteSet(b.sfSecondId)),
    ).rejects.toThrow('Credential set not found');

    // Context-less flag ON stays Prisma (tenant A pool).
    const contextLess = await accountsOn.listAccounts('pathao');
    expect(contextLess.map((r) => r.label)).toEqual(['Main2']);
    expect(JSON.stringify(contextLess)).not.toContain(SENTINEL);
  });
});
