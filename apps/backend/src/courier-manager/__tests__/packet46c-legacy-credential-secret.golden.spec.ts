import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { CourierManagerController } from '../courier-manager.controller';

/**
 * Golden twin-path + sentinel, packet46-C (flag OFF in
 * prod): tenant A = Prisma controller, tenant B = Drizzle
 * controller ('courier-manager.legacy-credential-secret'),
 * tenant C = isolation. Identical seeded legacy rows +
 * identical route sequence (masked list with default
 * seeding, blank=keep upsert, supplied overwrite,
 * credentials-JSON replace, brand-new courier upsert,
 * enabled toggle, missing-row toggle): stored rows must
 * zero-diff A vs B (owner-side test-only read), masked
 * responses must match, and no sentinel (seeded or
 * supplied, column or legacy JSON) may appear in any B/C
 * result or log line.
 *
 * Run: PACKET46C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet46c-legacy-credential-secret.golden --runInBand
 */
const describeGolden =
  process.env.PACKET46C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-46C-SECRET';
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
CREATE TABLE "CourierCredentials" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  courier TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT false,
  mode TEXT NOT NULL DEFAULT 'sandbox',
  "apiKey" TEXT, "secretKey" TEXT, username TEXT, password TEXT,
  "clientId" TEXT, "clientSecret" TEXT, "clientContext" TEXT,
  "storeId" TEXT, "shopId" TEXT, "webhookSecret" TEXT,
  "pathaoIntegrationSecret" TEXT,
  credentials JSONB DEFAULT '{}'::jsonb,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, courier));
ALTER TABLE "CourierCredentials" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CourierCredentials" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CourierCredentials"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "CourierCredentials"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "CourierCredentials" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  'courier-manager.legacy-credential-secret': {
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
          DRIZZLE_CLOSURES: 'courier-manager.legacy-credential-secret',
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

function controller(prisma: unknown, on: boolean) {
  return new CourierManagerController(
    {} as never,
    {} as never,
    prisma as never,
    {} as never,
    {} as never,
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

async function seed(owner: Client, tenantId: string, tag: string) {
  await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
    tenantId,
  ]);
  // pathao: column secrets + legacy-JSON-only secretKey.
  await owner.query(
    `INSERT INTO "CourierCredentials"
       (id, courier, enabled, mode, "apiKey", "clientSecret", credentials)
     VALUES ($1, 'pathao', true, 'production', $2, $3, $4::jsonb)`,
    [
      `cc-${tag}-pathao`,
      `${SENTINEL}-APIKEY`,
      `${SENTINEL}-CLIENTSECRET`,
      JSON.stringify({ secretKey: `${SENTINEL}-LEGACY` }),
    ],
  );
  // steadfast: blank/whitespace columns, non-string JSON field.
  await owner.query(
    `INSERT INTO "CourierCredentials"
       (id, courier, enabled, mode, "apiKey", "secretKey", credentials)
     VALUES ($1, 'steadfast', false, 'sandbox', '', '   ', $2::jsonb)`,
    [`cc-${tag}-steadfast`, JSON.stringify({ storeId: 42 })],
  );
  // Unknown courier: entitled by default, must list on both.
  await owner.query(
    `INSERT INTO "CourierCredentials"
       (id, courier, enabled, mode, "webhookSecret", credentials)
     VALUES ($1, 'dhl', true, 'production', $2, NULL)`,
    [`cc-${tag}-dhl`, `${SENTINEL}-WEBHOOK`],
  );
}

/** Stored rows for one tenant, owner-side (test-only read). */
async function stored(tenantId: string) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    const res = await owner.query(
      `SELECT courier, enabled, mode, "apiKey", "secretKey", username,
              password, "clientId", "clientSecret", "clientContext",
              "storeId", "shopId", "webhookSecret",
              "pathaoIntegrationSecret", credentials
       FROM "CourierCredentials" WHERE tenant_id = $1
       ORDER BY courier ASC`,
      [tenantId],
    );
    return res.rows;
  } finally {
    await owner.end().catch(() => undefined);
  }
}
async function expectZeroDiff() {
  const [a, b] = [await stored(TENANT_A), await stored(TENANT_B)];
  expect(b).toEqual(a);
  return b;
}

/** Masked response minus per-tenant id/timestamps. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const strip = (r: any) => ({
  courier: r.courier,
  enabled: r.enabled,
  mode: r.mode,
  fieldsPresent: r.fieldsPresent,
});

describeGolden(
  'packet46-C courier-manager.legacy-credential-secret golden',
  () => {
    beforeAll(async () => {
      golden = await bootGoldenDb();
      // eslint-disable-next-line no-console
      console.log(
        `[golden-packet46c] mode=${golden.mode} server=${golden.serverVersion}`,
      );
      const owner = new Client({ connectionString: golden.ownerUrl });
      try {
        await owner.connect();
        await owner.query(SCHEMA_SQL);
        await seed(owner, TENANT_A, 'a');
        await seed(owner, TENANT_B, 'b');
        await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
          TENANT_C,
        ]);
        await owner.query(
          `INSERT INTO "CourierCredentials"
             (id, courier, enabled, mode, "apiKey", credentials)
           VALUES ('cc-c-pathao', 'pathao', true, 'production', $1, '{}'::jsonb)`,
          [`${SENTINEL}-C`],
        );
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
        applicationName: 'ecomate-golden-packet46c',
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

    it('masked list seeds missing defaults, presence matches, no sentinel', async () => {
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
          controllerA().listCredentials(),
        );
        const b = await inTenant(TENANT_B, () =>
          controllerB().listCredentials(),
        );
        drizzleResults.push(b);
        expect(b.map(strip)).toEqual(a.map(strip));
        // redx + carrybee seeded; order by courier.
        expect(b.map((r) => r.courier)).toEqual([
          'carrybee',
          'dhl',
          'pathao',
          'redx',
          'steadfast',
        ]);
        const byCourier = new Map(b.map((r) => [r.courier, r]));
        expect(byCourier.get('pathao')?.fieldsPresent).toEqual([
          'apiKey',
          'secretKey',
          'clientSecret',
        ]);
        expect(byCourier.get('steadfast')?.fieldsPresent).toEqual([]);
        expect(byCourier.get('dhl')?.fieldsPresent).toEqual(['webhookSecret']);
        expect(byCourier.get('redx')).toMatchObject({
          enabled: false,
          mode: 'sandbox',
          fieldsPresent: [],
        });
      } finally {
        spies.forEach((s) => s.mockRestore());
      }
      expect(logLines.join('\n')).not.toContain(SENTINEL);
      await expectZeroDiff();
    });

    it('blank=keep + supplied overwrite + JSON replace: stored zero-diff', async () => {
      const dto = {
        enabled: false,
        mode: 'sandbox',
        apiKey: '',
        secretKey: '   ',
        clientSecret: `${SENTINEL}-CLIENTSECRET-NEW`,
      };
      const a = await inTenant(TENANT_A, () =>
        controllerA().upsertCredentials('pathao', { ...dto }),
      );
      const b = await inTenant(TENANT_B, () =>
        controllerB().upsertCredentials('pathao', { ...dto }),
      );
      drizzleResults.push(b);
      expect(strip(b)).toEqual(strip(a));
      let rows = await expectZeroDiff();
      let pathao = rows.find((r) => r.courier === 'pathao');
      expect(pathao.apiKey).toBe(`${SENTINEL}-APIKEY`);
      expect(pathao.clientSecret).toBe(`${SENTINEL}-CLIENTSECRET-NEW`);
      expect(pathao.credentials).toEqual({
        secretKey: `${SENTINEL}-LEGACY`,
      });

      // Non-empty credentials JSON replaces wholesale.
      const dto2 = {
        credentials: { secretKey: `${SENTINEL}-LEGACY-NEW` },
      };
      const a2 = await inTenant(TENANT_A, () =>
        controllerA().upsertCredentials('pathao', { ...dto2 }),
      );
      const b2 = await inTenant(TENANT_B, () =>
        controllerB().upsertCredentials('pathao', { ...dto2 }),
      );
      drizzleResults.push(b2);
      expect(strip(b2)).toEqual(strip(a2));
      rows = await expectZeroDiff();
      pathao = rows.find((r) => r.courier === 'pathao');
      expect(pathao.credentials).toEqual({
        secretKey: `${SENTINEL}-LEGACY-NEW`,
      });
      expect(pathao.apiKey).toBe(`${SENTINEL}-APIKEY`);
    });

    it('brand-new courier upsert + enabled toggle: stored zero-diff', async () => {
      const dto = {
        enabled: true,
        mode: 'production',
        apiKey: `${SENTINEL}-NINJA`,
        credentials: { storeId: `${SENTINEL}-STORE` },
      };
      const a = await inTenant(TENANT_A, () =>
        controllerA().upsertCredentials('ninja', { ...dto }),
      );
      const b = await inTenant(TENANT_B, () =>
        controllerB().upsertCredentials('ninja', { ...dto }),
      );
      drizzleResults.push(b);
      expect(strip(b)).toEqual(strip(a));
      expect(b.fieldsPresent).toEqual(['apiKey', 'storeId']);
      await expectZeroDiff();

      const ta = await inTenant(TENANT_A, () =>
        controllerA().setCourierEnabled('steadfast', { enabled: true }),
      );
      const tb = await inTenant(TENANT_B, () =>
        controllerB().setCourierEnabled('steadfast', { enabled: true }),
      );
      drizzleResults.push(tb);
      expect(tb).toEqual(ta);
      await expectZeroDiff();

      // Missing row: both coded P2025.
      const errA = await inTenant(TENANT_A, () =>
        controllerA().setCourierEnabled('ghost', { enabled: true }),
      ).catch((e: Error & { code?: string }) => e);
      const errB = await inTenant(TENANT_B, () =>
        controllerB().setCourierEnabled('ghost', { enabled: true }),
      ).catch((e: Error & { code?: string }) => e);
      expect((errA as { code?: string }).code).toBe('P2025');
      expect((errB as { code?: string }).code).toBe('P2025');
      expect((errB as Error).message).not.toContain(SENTINEL);
      await expectZeroDiff();
    });

    it('tenant C isolation: blank=keep touches C only, sentinel absent', async () => {
      const beforeB = await stored(TENANT_B);
      const c = await inTenant(TENANT_C, () =>
        controllerB().upsertCredentials('pathao', { apiKey: '' }),
      );
      drizzleResults.push(c);
      expect(c.fieldsPresent).toEqual(['apiKey']);
      const rowsC = await stored(TENANT_C);
      expect(rowsC).toHaveLength(1);
      expect(rowsC[0].apiKey).toBe(`${SENTINEL}-C`);
      expect(await stored(TENANT_B)).toEqual(beforeB);
      expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
    });
  },
);
