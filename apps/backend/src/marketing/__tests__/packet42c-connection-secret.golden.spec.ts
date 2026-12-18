import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { MarketingConnectionsService } from '../marketing-connections.service';

/**
 * Golden twin-path + sentinel, packet42-C (flag OFF in prod):
 * tenant A = Prisma service, tenant B = Drizzle service
 * ('marketing.connection-secret'), tenant C = isolation.
 * Manual-token create -> token-rotate update -> remove, plus
 * missing-row errors. SENTINEL plaintext tokens (deterministic
 * stub encryption, so stored ciphertext carries the sentinel)
 * must appear in no B result; stored ciphertext + audit rows
 * must match A exactly. Disconnect/refresh stay Prisma pinned
 * (decrypt-for-provider) and are not exercised here.
 *
 * Run: PACKET42C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet42c-connection-secret.golden --runInBand
 */
const describeGolden =
  process.env.PACKET42C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-42C-TOKEN';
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
  "providerAccountId" TEXT NOT NULL, name TEXT NOT NULL,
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
  'marketing.connection-secret': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // Packet63-C disconnect probe key (OFF in this harness).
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
          DRIZZLE_CLOSURES: 'marketing.connection-secret',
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
const bResults: unknown[] = [];

function normalized(value: unknown): unknown {
  if (value instanceof Date) return 'DATE';
  if (Array.isArray(value)) return value.map(normalized);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (['tenantId', 'id', 'createdAt', 'updatedAt'].includes(k)) continue;
      out[k] = normalized(v);
    }
    return out;
  }
  return value;
}
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

function service(prisma: unknown, on: boolean) {
  return new MarketingConnectionsService(
    prisma as never,
    { encrypt: (s: string) => `enc:${s}`, decrypt: (s: string) => s.slice(4) } as never,
    { ensureDefaults: async () => undefined } as never,
    {
      hasAdapter: () => true,
      getAdapter: () => ({
        validateConnection: async () => ({ valid: true, providerUserId: 'user-1' }),
      }),
    } as never,
    undefined,
    { canUse: () => true } as never,
    db,
    flags(on),
  );
}
const serviceA = () => service(prismaA, false);
function serviceB() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return service(boom, true);
}

async function stored(tenantId: string) {
  return db.withTenant(tenantId, async (tx) => {
    const conns = await tx.query(
      `SELECT "platformId", "providerUserId", "accessTokenEnc", ` +
        `"refreshTokenEnc", status::text AS status FROM "MarketingConnection" ` +
        `WHERE tenant_id = $1 ORDER BY "createdAt"`,
      [tenantId],
    );
    const audits = await tx.query(
      `SELECT action, "entityType", "actorId", metadata FROM "MarketingAuditLog" ` +
        `WHERE tenant_id = $1 ORDER BY "createdAt", action`,
      [tenantId],
    );
    return { conns, audits };
  });
}

describeGolden('packet42-C marketing.connection-secret golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet42c] mode=${golden.mode} server=${golden.serverVersion}`,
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
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet42c',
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

  it('create + token-rotate update zero-diff; sentinel stored, absent in B results', async () => {
    const dto = {
      provider: 'facebook',
      accessToken: `${SENTINEL}-ACCESS`,
      refreshToken: `${SENTINEL}-REFRESH`,
    };
    const a = await inTenant(TENANT_A, () => serviceA().create(dto as never, 'actor-1'));
    const b = await inTenant(TENANT_B, () => serviceB().create(dto as never, 'actor-1'));
    bResults.push(b);
    (globalThis as Record<string, unknown>).__p42c = { aId: a.id, bId: b.id };
    expect(normalized(b)).toEqual(normalized(a));

    const upd = { accessToken: `${SENTINEL}-ROTATED` };
    const a2 = await inTenant(TENANT_A, () =>
      serviceA().update(a.id, upd as never, 'actor-1'),
    );
    const b2 = await inTenant(TENANT_B, () =>
      serviceB().update(b.id, upd as never, 'actor-1'),
    );
    bResults.push(b2);
    expect(normalized(b2)).toEqual(normalized(a2));

    const storedA = await stored(TENANT_A);
    const storedB = await stored(TENANT_B);
    expect(storedB).toEqual(storedA);
    expect(storedB.conns[0].accessTokenEnc).toBe(`enc:${SENTINEL}-ROTATED`);
    expect(JSON.stringify(bResults)).not.toContain(SENTINEL);
  });

  it('missing-row update/remove error parity', async () => {
    await expect(
      inTenant(TENANT_A, () => serviceA().update('missing', {} as never)),
    ).rejects.toThrow('Connection not found');
    await expect(
      inTenant(TENANT_B, () => serviceB().update('missing', {} as never)),
    ).rejects.toThrow('Connection not found');
    await expect(
      inTenant(TENANT_A, () => serviceA().remove('missing')),
    ).rejects.toThrow('Connection not found');
    await expect(
      inTenant(TENANT_B, () => serviceB().remove('missing')),
    ).rejects.toThrow('Connection not found');
  });

  it('tenant C isolation: cannot update/remove B connection', async () => {
    const { bId } = (globalThis as Record<string, { bId: string }>).__p42c;
    await expect(
      inTenant(TENANT_C, () => serviceB().update(bId, {} as never)),
    ).rejects.toThrow('Connection not found');
    await expect(inTenant(TENANT_C, () => serviceB().remove(bId))).rejects.toThrow(
      'Connection not found',
    );
    expect((await stored(TENANT_B)).conns).toHaveLength(1);
    expect((await stored(TENANT_C)).conns).toHaveLength(0);
  });

  it('remove zero-diff; audit trail matches; sentinel absent everywhere in B', async () => {
    const { aId, bId } = (globalThis as Record<string, { aId: string; bId: string }>).__p42c;
    const a = await inTenant(TENANT_A, () => serviceA().remove(aId, 'actor-1'));
    const b = await inTenant(TENANT_B, () => serviceB().remove(bId, 'actor-1'));
    bResults.push(b);
    expect(b).toEqual(a);
    const storedA = await stored(TENANT_A);
    const storedB = await stored(TENANT_B);
    expect(storedB.conns).toHaveLength(0);
    expect(storedB.audits).toEqual(storedA.audits);
    expect(storedB.audits.map((r) => r.action)).toEqual([
      'connection.create',
      'connection.update',
      'connection.delete',
    ]);
    expect(JSON.stringify(bResults)).not.toContain(SENTINEL);
  });
});
