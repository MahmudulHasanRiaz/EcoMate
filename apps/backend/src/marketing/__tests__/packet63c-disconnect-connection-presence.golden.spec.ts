import { Client, Pool } from 'pg';
import { createThrowingPrismaFake } from '../../testing/fake-prisma-client';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { MarketingConnectionsService } from '../marketing-connections.service';
import { MarketingDisconnectConnectionPresenceDrizzleRepository } from '../marketing-disconnect-connection-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet63-C (flag OFF in
 * prod): tenant A = Prisma disconnect() probe (exact
 * pre-packet findFirst + platform include, full row
 * incl. stored token ciphertext loaded), tenants B/C =
 * 'marketing.disconnect-connection-presence'
 * presence-only probe (Prisma
 * marketingConnection.findFirst counted on B: zero
 * calls when no revocation happens — OAuth apps client
 * absent in this harness), Prisma token-wipe /
 * ad-account deactivate / audit legs unchanged.
 * Disconnect + missing responses and DB state match
 * A vs B (ids normalised); no seeded sentinel may
 * appear in any presence-path result or log.
 *
 * Run: PACKET63C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet63c-disconnect-connection-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET63C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-63C-CIPHERTEXT';
const TABLES = ['MarketingConnection', 'AdAccount', 'MarketingAuditLog'];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;
const SCHEMA_SQL = `
CREATE TYPE "MarketingPlatformSlug" AS ENUM ('facebook','google_ads','tiktok','linkedin');
CREATE TYPE "MarketingConnectionStatus" AS ENUM ('connected','disconnected','expired','error');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "MarketingPlatform" (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL,
  slug "MarketingPlatformSlug" NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active',
  "createdAt" ${TS});
CREATE TABLE "MarketingConnection" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  "platformId" TEXT NOT NULL REFERENCES "MarketingPlatform"(id),
  "providerUserId" TEXT, "providerBusinessId" TEXT,
  "accessTokenEnc" TEXT NOT NULL, "refreshTokenEnc" TEXT, "tokenType" TEXT,
  "tokenExpiry" TIMESTAMP(3), status "MarketingConnectionStatus" NOT NULL DEFAULT 'connected',
  "lastSyncAt" TIMESTAMP(3), "lastError" TEXT, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "AdAccount" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  "connectionId" TEXT NOT NULL REFERENCES "MarketingConnection"(id),
  "businessId" TEXT, "providerAccountId" TEXT NOT NULL, name TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD', timezone TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE', "isActive" BOOLEAN NOT NULL DEFAULT true,
  "defaultPaymentAccountId" TEXT, "lastSyncAt" TIMESTAMP(3), "lastError" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "MarketingAuditLog" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  action TEXT NOT NULL, "entityType" TEXT NOT NULL, "entityId" TEXT NOT NULL,
  "actorId" TEXT, "actorEmail" TEXT, metadata JSONB DEFAULT '{}', "createdAt" ${TS});
INSERT INTO "MarketingPlatform" (id, name, slug) VALUES ('plat-fb', 'Facebook', 'facebook');
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${TABLES.map((t) => `'${t}'`).join(',')}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON "MarketingPlatform" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  'marketing.disconnect-connection-presence': {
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
          DRIZZLE_CLOSURES: 'marketing.disconnect-connection-presence',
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
const presenceResults: unknown[] = [];
const findFirstCalls: unknown[] = [];
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

/** B/C Prisma counting marketingConnection.findFirst calls. */
function countedPrisma(tenantId: string) {
  const real = prismas[tenantId];
  return new Proxy(real, {
    get: (target, prop) => {
      const value = target[prop];
      if (prop === 'marketingConnection') {
        return new Proxy(value, {
          get: (delegate, method) => {
            const fn = delegate[method];
            if (method === 'findFirst') {
              return (args: unknown) => {
                findFirstCalls.push(args);
                return fn.call(delegate, args);
              };
            }
            return typeof fn === 'function' ? fn.bind(delegate) : fn;
          },
        });
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const service = (tenantId: string, on: boolean) =>
  new MarketingConnectionsService(
    on ? countedPrisma(tenantId) : prismas[tenantId],
    { encrypt: (s: string) => s, decrypt: (s: string) => s } as never,
    { ensureDefaults: async () => undefined } as never,
    { hasAdapter: () => true, getAdapter: () => ({}) } as never,
    undefined,
    { canUse: () => true } as never,
    db,
    flags(on),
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

async function seedConnection(
  tenantId: string,
  suffix: string,
  withAdAccount: boolean,
) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "MarketingConnection"
       (id,"platformId","providerUserId","accessTokenEnc","refreshTokenEnc",
        status,"createdAt","updatedAt")
     VALUES ($1,'plat-fb','user-1',$2,$3,'connected',now(),now())
     ON CONFLICT (id) DO UPDATE SET
       "accessTokenEnc"=EXCLUDED."accessTokenEnc",
       "refreshTokenEnc"=EXCLUDED."refreshTokenEnc",
       status='connected'`,
    [
      `conn-${suffix}`,
      `${SENTINEL}-ACCESS-${suffix.toUpperCase()}`,
      `${SENTINEL}-REFRESH-${suffix.toUpperCase()}`,
    ],
  );
  if (withAdAccount) {
    await ownerQuery(
      tenantId,
      `INSERT INTO "AdAccount"
         (id,"connectionId","providerAccountId",name,"isActive",
          "createdAt","updatedAt")
       VALUES ($1,$2,$3,'Ad Account',true,now(),now())
       ON CONFLICT (id) DO UPDATE SET "isActive"=true`,
      [`ad-${suffix}`, `conn-${suffix}`, `act-${suffix}`],
    );
  }
}

async function storedState(tenantId: string) {
  const conns = await ownerQuery(
    tenantId,
    `SELECT id, status::text AS status, "accessTokenEnc",
            "refreshTokenEnc" FROM "MarketingConnection" ORDER BY id`,
  );
  const ads = await ownerQuery(
    tenantId,
    `SELECT id, "connectionId", "isActive" FROM "AdAccount" ORDER BY id`,
  );
  const audits = await ownerQuery(
    tenantId,
    `SELECT action, "entityType", "entityId", "actorId", metadata
     FROM "MarketingAuditLog" ORDER BY "createdAt", action, "entityId"`,
  );
  return { conns: conns.rows, ads: ads.rows, audits: audits.rows };
}

const normalize = (value: unknown, _suffix: string) =>
  JSON.parse(
    JSON.stringify(value)
      .replace(/conn-[a-z0-9]+/g, 'conn-X')
      .replace(/ad-[a-z0-9]+/g, 'ad-X')
      .replace(/act-[a-z0-9]+/g, 'act-X')
      .replace(/-(ACCESS|REFRESH)-[A-Z0-9]+/g, '-$1-X')
      .split(TENANT_A)
      .join('tenant-X')
      .split(TENANT_B)
      .join('tenant-X')
      .split(TENANT_C)
      .join('tenant-X')
      .replace(/"\d{4}-\d{2}-\d{2}T[^"]*"/g, '"DATE"'),
  );

describeGolden('packet63-C disconnect-connection-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet63c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seedConnection(TENANT_A, 'a', true);
    await seedConnection(TENANT_B, 'b', true);
    await seedConnection(TENANT_C, 'c', false);
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet63c',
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
      prismas[tenantId] = createThrowingPrismaFake('packet63c-disconnect-connection-presence');
    }
  }, 120_000);

  afterAll(async () => {
    for (const prisma of Object.values(prismas))
      await prisma?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
    expect(JSON.stringify(presenceResults)).not.toContain(SENTINEL);
  });

  it('direct probe: id/status/slug + booleans only; token shapes pin presence', async () => {
    const repo = new MarketingDisconnectConnectionPresenceDrizzleRepository(db);
    const row = await repo.findConnectionExistence(TENANT_B, 'conn-b');
    presenceResults.push(row);
    expect(row).toEqual({
      id: 'conn-b',
      status: 'connected',
      platformSlug: 'facebook',
      hasAccessToken: true,
      hasRefreshToken: true,
    });
    const shapes: Array<[string, boolean, boolean]> = [
      [`"accessTokenEnc"='', "refreshTokenEnc"=NULL`, false, false],
      [`"accessTokenEnc"='x', "refreshTokenEnc"=''`, true, false],
    ];
    for (const [set, hasAccess, hasRefresh] of shapes) {
      await ownerQuery(
        TENANT_B,
        `UPDATE "MarketingConnection" SET ${set} WHERE id='conn-b'`,
      );
      const probe = await repo.findConnectionExistence(TENANT_B, 'conn-b');
      presenceResults.push(probe);
      expect(probe?.hasAccessToken).toBe(hasAccess);
      expect(probe?.hasRefreshToken).toBe(hasRefresh);
    }
    await seedConnection(TENANT_B, 'b', true);
    // Probe is read-only: stored ciphertext untouched.
    expect((await storedState(TENANT_B)).conns).toEqual([
      {
        id: 'conn-b',
        status: 'connected',
        accessTokenEnc: `${SENTINEL}-ACCESS-B`,
        refreshTokenEnc: `${SENTINEL}-REFRESH-B`,
      },
    ]);
  }, 60_000);

  it('twin disconnect: responses + state match, zero Prisma connection reads on B', async () => {
    const logLines: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((m) =>
      jest
        .spyOn(console, m)
        .mockImplementation((...args: unknown[]) =>
          logLines.push(args.map(String).join(' ')),
        ),
    );
    let outA: any;
    let outB: any;
    try {
      outA = await inTenant(TENANT_A, () =>
        serviceA().disconnect('conn-a', 'actor-1'),
      );
      findFirstCalls.length = 0;
      outB = await inTenant(TENANT_B, () =>
        serviceB().disconnect('conn-b', 'actor-1'),
      );
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    presenceResults.push(outB);
    expect(logLines.join('\n')).not.toContain(SENTINEL);
    expect(normalize(outB, 'b')).toEqual(normalize(outA, 'a'));
    expect(outB.status).toBe('disconnected');
    expect(outB).not.toHaveProperty('accessTokenEnc');
    expect(outB).not.toHaveProperty('hasAccessToken');
    // No OAuth apps client: presence probe replaces the
    // Prisma read entirely, secret leg never reached.
    expect(findFirstCalls).toEqual([]);
    const stateA = await storedState(TENANT_A);
    const stateB = await storedState(TENANT_B);
    expect(normalize(stateB, 'b')).toEqual(normalize(stateA, 'a'));
    expect(stateB.conns).toEqual([
      {
        id: 'conn-b',
        status: 'disconnected',
        accessTokenEnc: '',
        refreshTokenEnc: null,
      },
    ]);
    expect(stateB.ads).toEqual([
      { id: 'ad-b', connectionId: 'conn-b', isActive: false },
    ]);
    expect(stateB.audits).toEqual([
      {
        action: 'connection.disconnect',
        entityType: 'connection',
        entityId: 'conn-b',
        actorId: 'actor-1',
        metadata: { providerRevoked: false },
      },
    ]);
  }, 60_000);

  it('missing + cross-tenant: twin NotFound, nothing written', async () => {
    const repo = new MarketingDisconnectConnectionPresenceDrizzleRepository(db);
    await expect(
      repo.findConnectionExistence(TENANT_B, 'conn-a'),
    ).resolves.toBeNull();
    await expect(
      repo.findConnectionExistence(TENANT_B, 'conn-c'),
    ).resolves.toBeNull();
    const errPrisma: any = await inTenant(TENANT_C, () =>
      service(TENANT_C, false).disconnect('conn-x'),
    ).catch((e) => e);
    findFirstCalls.length = 0;
    const errPresence: any = await inTenant(TENANT_C, () =>
      serviceC().disconnect('conn-a'),
    ).catch((e) => e);
    expect(errPrisma?.message).toBe('Connection not found');
    expect(errPresence?.message).toBe(errPrisma?.message);
    expect(findFirstCalls).toEqual([]);
    // C's own connection untouched by the failed attempts.
    const stateC = await storedState(TENANT_C);
    expect(stateC.conns).toEqual([
      {
        id: 'conn-c',
        status: 'connected',
        accessTokenEnc: `${SENTINEL}-ACCESS-C`,
        refreshTokenEnc: `${SENTINEL}-REFRESH-C`,
      },
    ]);
    expect(stateC.audits).toEqual([]);
  }, 60_000);

  it('isolation: C disconnects only its own row', async () => {
    findFirstCalls.length = 0;
    const out: any = await inTenant(TENANT_C, () =>
      serviceC().disconnect('conn-c', 'actor-1'),
    );
    presenceResults.push(out);
    expect(out.id).toBe('conn-c');
    expect(out.status).toBe('disconnected');
    expect(findFirstCalls).toEqual([]);
    expect((await storedState(TENANT_C)).conns).toEqual([
      {
        id: 'conn-c',
        status: 'disconnected',
        accessTokenEnc: '',
        refreshTokenEnc: null,
      },
    ]);
  }, 60_000);
});
