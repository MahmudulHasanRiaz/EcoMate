import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { MarketingConnectionsService } from '../marketing-connections.service';
import { MarketingRemoveConnectionPresenceDrizzleRepository } from '../marketing-remove-connection-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet58-C (flag OFF in
 * prod): tenant A = Prisma remove() probe (exact
 * pre-packet findFirst + _count, full row incl. the
 * stored token ciphertext loaded), tenants B/C =
 * 'marketing.remove-connection-presence' presence-only
 * probe (Prisma marketingConnection.findFirst counted
 * on B: zero calls on the delete path, exactly the
 * disconnect leg's call on the has-activity path), the
 * Prisma delete/audit legs and the disconnect
 * delegation after the probe unchanged on both paths.
 * No-activity delete, has-activity disconnect and
 * missing-connection responses match A vs B (ids
 * normalised), DB state verified owner-side. No seeded
 * sentinel may appear in any presence-path result.
 *
 * Run: PACKET58C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet58c-remove-connection-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET58C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-58C-CIPHERTEXT';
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
  // Precedence key checked before the probe on remove.
  'marketing.connection-secret': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'marketing.remove-connection-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // Packet63-C disconnect probe key (OFF in this harness;
  // disconnect delegation keeps its Prisma leg here).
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
          DRIZZLE_CLOSURES: 'marketing.remove-connection-presence',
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

describeGolden('packet58-C remove-connection-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet58c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seedConnection(TENANT_A, 'a', false);
    await seedConnection(TENANT_B, 'b', false);
    // Tenant C starts empty (missing-connection twin).
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet58c',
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
      prismas[tenantId] = new PrismaClient({ adapter: new PrismaPg(pool) });
    }
  }, 120_000);

  afterAll(async () => {
    for (const prisma of Object.values(prismas))
      await prisma?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
    // Presence-path results only: sentinel never selected.
    expect(JSON.stringify(presenceResults)).not.toContain(SENTINEL);
  });

  it('direct probe: booleans + count only; token shapes pin presence', async () => {
    const repo = new MarketingRemoveConnectionPresenceDrizzleRepository(db);
    const row = await repo.findConnectionExistence(TENANT_B, 'conn-b');
    presenceResults.push(row);
    expect(row).toEqual({
      id: 'conn-b',
      hasAccessToken: true,
      hasRefreshToken: true,
      adAccountCount: 0,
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
    await seedConnection(TENANT_B, 'b', false);
    expect((await storedState(TENANT_B)).conns).toEqual([
      {
        id: 'conn-b',
        status: 'connected',
        accessTokenEnc: `${SENTINEL}-ACCESS-B`,
        refreshTokenEnc: `${SENTINEL}-REFRESH-B`,
      },
    ]);
  }, 60_000);

  it('twin no-activity remove: responses + state match, probe replaces Prisma read', async () => {
    findFirstCalls.length = 0;
    const outA = await inTenant(TENANT_A, () =>
      serviceA().remove('conn-a', 'actor-1'),
    );
    const outB = await inTenant(TENANT_B, () =>
      serviceB().remove('conn-b', 'actor-1'),
    );
    presenceResults.push(outB);
    expect(outB).toEqual(outA);
    expect(outB).toEqual({ success: true, deleted: true, disconnected: false });
    // Presence path: zero Prisma connection reads.
    expect(findFirstCalls).toEqual([]);

    const stateA = await storedState(TENANT_A);
    const stateB = await storedState(TENANT_B);
    expect(normalize(stateB, 'b')).toEqual(normalize(stateA, 'a'));
    expect(stateB.conns).toEqual([]);
    expect(stateB.audits).toEqual([
      {
        action: 'connection.delete',
        entityType: 'connection',
        entityId: 'conn-b',
        actorId: 'actor-1',
        metadata: {},
      },
    ]);
  }, 60_000);

  it('twin has-activity remove: disconnect delegation + token wipe match', async () => {
    await seedConnection(TENANT_A, 'a2', true);
    await seedConnection(TENANT_B, 'b2', true);
    findFirstCalls.length = 0;
    const outA: any = await inTenant(TENANT_A, () =>
      serviceA().remove('conn-a2', 'actor-1'),
    );
    const outB: any = await inTenant(TENANT_B, () =>
      serviceB().remove('conn-b2', 'actor-1'),
    );
    presenceResults.push(outB);
    expect(outB.success).toBe(true);
    expect(outB.deleted).toBe(false);
    expect(outB.disconnected).toBe(true);
    expect(normalize(outB.connection, 'b2')).toEqual(
      normalize(outA.connection, 'a2'),
    );
    expect(outB.connection.status).toBe('disconnected');
    expect(outB.connection).not.toHaveProperty('accessTokenEnc');
    // Presence path: exactly the disconnect leg's Prisma read.
    expect(findFirstCalls).toEqual([
      { where: { id: 'conn-b2' }, include: { platform: true } },
    ]);

    const stateA = await storedState(TENANT_A);
    const stateB = await storedState(TENANT_B);
    expect(normalize(stateB, 'b2')).toEqual(normalize(stateA, 'a2'));
    expect(stateB.conns).toEqual([
      {
        id: 'conn-b2',
        status: 'disconnected',
        accessTokenEnc: '',
        refreshTokenEnc: null,
      },
    ]);
    expect(stateB.ads).toEqual([
      { id: 'ad-b2', connectionId: 'conn-b2', isActive: false },
    ]);
  }, 60_000);

  it('missing connection: twin NotFound (Prisma vs presence), nothing written', async () => {
    const errPrisma: any = await inTenant(TENANT_C, () =>
      service(TENANT_C, false).remove('conn-x'),
    ).catch((e) => e);
    findFirstCalls.length = 0;
    const errPresence: any = await inTenant(TENANT_C, () =>
      serviceC().remove('conn-x'),
    ).catch((e) => e);
    expect(errPrisma?.message).toBe('Connection not found');
    expect(errPresence?.message).toBe(errPrisma?.message);
    expect(findFirstCalls).toEqual([]);
    expect(await storedState(TENANT_C)).toEqual({
      conns: [],
      ads: [],
      audits: [],
    });
  }, 60_000);

  it('isolation: tenant C connection never leaks into B probe or remove', async () => {
    await seedConnection(TENANT_C, 'c', true);
    const repo = new MarketingRemoveConnectionPresenceDrizzleRepository(db);
    const probeB = await repo.findConnectionExistence(TENANT_B, 'conn-c');
    const probeC = await repo.findConnectionExistence(TENANT_C, 'conn-c');
    presenceResults.push(probeB, probeC);
    expect(probeB).toBeNull();
    expect(probeC).toEqual({
      id: 'conn-c',
      hasAccessToken: true,
      hasRefreshToken: true,
      adAccountCount: 1,
    });

    // B removing C's connection id: 404, C untouched.
    findFirstCalls.length = 0;
    await expect(
      inTenant(TENANT_B, () => serviceB().remove('conn-c')),
    ).rejects.toThrow('Connection not found');
    expect(findFirstCalls).toEqual([]);
    const stateC = await storedState(TENANT_C);
    expect(stateC.conns).toEqual([
      {
        id: 'conn-c',
        status: 'connected',
        accessTokenEnc: `${SENTINEL}-ACCESS-C`,
        refreshTokenEnc: `${SENTINEL}-REFRESH-C`,
      },
    ]);
    expect(stateC.ads).toHaveLength(1);
    expect(stateC.audits).toEqual([]);
  }, 60_000);
});
