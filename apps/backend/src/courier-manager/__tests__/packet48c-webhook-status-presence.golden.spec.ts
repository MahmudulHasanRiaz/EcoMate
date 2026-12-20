import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { CourierManagerController } from '../courier-manager.controller';

/**
 * Golden twin-path + sentinel, packet48-C (flag OFF in
 * prod): tenant A = Prisma getWebhookStatus (exact
 * pre-packet leg), tenant B = Drizzle presence-only
 * ('courier-manager.webhook-status-presence', Prisma
 * booby-trapped), tenant C = isolation with its own
 * sentinel. Identical seeded legacy rows + identical
 * scenario sequence (mixed set/whitespace/empty/null/
 * unknown-courier, steadfast set leg, all configured, no
 * rows): responses must match A vs B and no sentinel may
 * appear in any B/C result or log line.
 *
 * Run: PACKET48C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet48c-webhook-status-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET48C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-48C-SECRET';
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
  'courier-manager.webhook-status-presence': {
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
          DRIZZLE_CLOSURES: 'courier-manager.webhook-status-presence',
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
let setsHaveWebhook = false;
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

function controller(prisma: unknown, on: boolean) {
  return new CourierManagerController(
    {} as never,
    {} as never,
    prisma as never,
    {} as never,
    {} as never,
    { listSets: async () => [{ hasWebhook: setsHaveWebhook }] } as never,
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

async function seed(
  tenantId: string,
  rows: [courier: string, webhookSecret: string | null][],
) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    await owner.query(
      `DELETE FROM "CourierCredentials" WHERE tenant_id = $1`,
      [tenantId],
    );
    for (const [courier, webhookSecret] of rows) {
      await owner.query(
        `INSERT INTO "CourierCredentials" (id, courier, "webhookSecret")
         VALUES ($1, $2, $3)`,
        [`cc-${tenantId.slice(0, 4)}-${courier}`, courier, webhookSecret],
      );
    }
  } finally {
    await owner.end().catch(() => undefined);
  }
}
async function seedBoth(
  rows: [courier: string, webhookSecret: string | null][],
) {
  await seed(TENANT_A, rows);
  await seed(TENANT_B, rows);
}

/** Twin run: B must equal A; sentinel absent from B + logs. */
async function twin() {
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
      controllerA().getWebhookStatus(),
    );
    const b = await inTenant(TENANT_B, () =>
      controllerB().getWebhookStatus(),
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

describeGolden('packet48-C webhook-status-presence golden', () => {
  const savedEnv = process.env['REDX_WEBHOOK_SECRET'];
  beforeAll(async () => {
    delete process.env['REDX_WEBHOOK_SECRET'];
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet48c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seed(TENANT_C, [['carrybee', `${SENTINEL}-C`]]);
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet48c',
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
    if (savedEnv === undefined) delete process.env['REDX_WEBHOOK_SECRET'];
    else process.env['REDX_WEBHOOK_SECRET'] = savedEnv;
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('mixed set/whitespace/empty/null/unknown: presence matches', async () => {
    setsHaveWebhook = false;
    await seedBoth([
      ['steadfast', SENTINEL],
      ['pathao', ' \t\n '],
      ['redx', ''],
      ['carrybee', null],
      ['unknownco', SENTINEL],
    ]);
    const b = await twin();
    expect(b).toEqual({
      steadfast: { configured: true },
      pathao: { configured: false },
      redx: { configured: false },
      carrybee: { configured: false },
    });
  });

  it('steadfast set leg shared: configured without legacy secret', async () => {
    setsHaveWebhook = true;
    await seedBoth([['steadfast', null]]);
    const b = await twin();
    expect(b.steadfast.configured).toBe(true);
    setsHaveWebhook = false;
  });

  it('isolation: tenant C sees only its own carrybee, no sentinel', async () => {
    const c = await inTenant(TENANT_C, () =>
      controllerB().getWebhookStatus(),
    );
    drizzleResults.push(c);
    expect(c).toEqual({
      steadfast: { configured: false },
      pathao: { configured: false },
      redx: { configured: false },
      carrybee: { configured: true },
    });
    expect(JSON.stringify(c)).not.toContain(SENTINEL);
  });

  it('all configured, then no rows: both match, sentinel absent', async () => {
    await seedBoth([
      ['steadfast', ` ${SENTINEL} `],
      ['pathao', SENTINEL],
      ['redx', SENTINEL],
      ['carrybee', SENTINEL],
    ]);
    const all = await twin();
    expect(Object.values(all).every((s) => s.configured)).toBe(true);
    await seedBoth([]);
    const none = await twin();
    expect(Object.values(none).every((s) => !s.configured)).toBe(true);
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });
});
