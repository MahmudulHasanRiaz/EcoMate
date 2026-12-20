import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { parseInboxChannelApps } from '../channel-apps.client';
import { InboxChannelsService } from '../inbox-channels.service';
import { InboxConnectIntentPresenceDrizzleRepository } from '../inbox-connect-intent-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet61-C (flag OFF in
 * prod): tenant A = Prisma connectIntent probe (exact
 * pre-packet findMany, full rows incl. token ciphertext
 * loaded), tenants B/C =
 * 'inbox.connect-intent-presence' presence-only probe.
 * Unconfigured-app intent responses match A exactly (ids
 * normalized); DB state verified owner-side (tokens
 * untouched); no sentinel may appear in any B/C result
 * or log line.
 *
 * Run: PACKET61C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet61c-connect-intent-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET61C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-61C-SECRET';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;
const RLS = (table: string) => `
DO $$
BEGIN
  EXECUTE 'ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY';
  EXECUTE 'CREATE POLICY tenant_isolation ON "${table}" USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)';
  EXECUTE 'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()';
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO ecomate_app';
END $$;`;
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
CREATE TABLE "SalesChannelEntity" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "channel" TEXT NOT NULL,
  "platform" TEXT, "name" TEXT NOT NULL, "username" TEXT,
  "link" TEXT, "phone" TEXT, "address" TEXT, "note" TEXT,
  "logoUrl" TEXT, "icon" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  ${STAMPS},
  CONSTRAINT "SalesChannelEntity_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "InboxChannelConnection" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "channel" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'NOT_CONFIGURED',
  "externalAccountId" TEXT, "displayName" TEXT,
  "salesChannelEntityId" TEXT, "credentialRef" TEXT,
  "accessTokenEnc" TEXT, "refreshTokenEnc" TEXT,
  "tokenExpiresAt" TIMESTAMP(3), "scopes" TEXT[] NOT NULL DEFAULT '{}',
  "metadata" JSONB, "lastError" TEXT, "connectedAt" TIMESTAMP(3),
  ${STAMPS},
  CONSTRAINT "InboxChannelConnection_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "InboxChannelConnection_tenant_channel_ext_key"
    UNIQUE ("tenant_id", "channel", "externalAccountId"),
  CONSTRAINT "InboxChannelConnection_entity_fkey"
    FOREIGN KEY ("salesChannelEntityId")
    REFERENCES "SalesChannelEntity"("id") ON DELETE SET NULL
);
${RLS('SalesChannelEntity')}
${RLS('InboxChannelConnection')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = Object.fromEntries(
  ['inbox.reads', 'inbox.connect-intent-presence'].map((key) => [
    key,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'inbox.connect-intent-presence',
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
const drizzleResults: unknown[] = [];
const W = '2026-11-30 10:00:00';
const W2 = '2026-11-30 11:00:00';
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);
const service = (tenantId: string, on: boolean) =>
  new InboxChannelsService(
    prismas[tenantId],
    { getApps: async () => parseInboxChannelApps(null) } as never,
    {} as never,
    { publish: () => undefined } as never,
    { canUse: () => true } as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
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

async function seedEntity(tenantId: string, id: string) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "SalesChannelEntity" (id,channel,platform,name,"logoUrl","createdAt","updatedAt")
     VALUES ($1,'MESSAGING','facebook','Page One','https://x/logo.png',$2,$2)
     ON CONFLICT (id) DO NOTHING`,
    [id, W],
  );
}

async function seedConnections(tenantId: string, suffix: string) {
  await seedEntity(tenantId, `ent-${suffix}`);
  await ownerQuery(
    tenantId,
    `INSERT INTO "InboxChannelConnection" (id,channel,status,"externalAccountId","displayName","salesChannelEntityId","accessTokenEnc","refreshTokenEnc",metadata,"connectedAt","createdAt","updatedAt")
     VALUES ($1,'MESSENGER','CONNECTED','222','Page One',$2,$3,$4,'{"profilePictureUrl":"https://x/y.png"}'::jsonb,$5,$5,$5),
            ($6,'MESSENGER','DISCONNECTED','333','Page Two',NULL,'',NULL,NULL,NULL,$7,$7),
            ($8,'WHATSAPP','CONNECTED','444','WA One',NULL,$3,$4,NULL,$5,$5,$5)`,
    [
      `conn-${suffix}`,
      `ent-${suffix}`,
      `enc:${SENTINEL}`,
      `enc:${SENTINEL}-R`,
      W,
      `conn2-${suffix}`,
      W2,
      `connwa-${suffix}`,
    ],
  );
}

async function tokenState(tenantId: string, id: string) {
  const res = await ownerQuery(
    tenantId,
    `SELECT "accessTokenEnc" AS access, "refreshTokenEnc" AS refresh
       FROM "InboxChannelConnection" WHERE id = $1`,
    [id],
  );
  return res.rows[0];
}

/** Normalize per-tenant id suffixes for twin comparison. */
function normalize(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replace(/-(a|b|c)\b/g, '-X')
      .replace(/[123]{8}-[123]{4}-4[123]{3}-8[123]{3}-[123]{12}/g, 'TENANT'),
  ) as unknown;
}

/** Twin run: sentinel absent from B result + all logs. */
async function twin<T>(
  runA: () => Promise<T>,
  runB: () => Promise<T>,
): Promise<{ a: T; b: T }> {
  const logLines: string[] = [];
  const spies = (['log', 'warn', 'error'] as const).map((m) =>
    jest
      .spyOn(console, m)
      .mockImplementation((...args: unknown[]) =>
        logLines.push(args.map(String).join(' ')),
      ),
  );
  try {
    const a = await inTenant(TENANT_A, runA);
    const b = await inTenant(TENANT_B, runB);
    drizzleResults.push(b);
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
    return { a, b };
  } finally {
    spies.forEach((s) => s.mockRestore());
    expect(logLines.join('\n')).not.toContain(SENTINEL);
  }
}

describeGolden('packet61-C connect-intent-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet61c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seedConnections(TENANT_A, 'a');
    await seedConnections(TENANT_B, 'b');
    await seedConnections(TENANT_C, 'c');
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet61c',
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
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });

  it('direct probe: booleans only, entity join, channel filter, order', async () => {
    const repo = new InboxConnectIntentPresenceDrizzleRepository(db);
    const rows = await repo.findChannelConnections(TENANT_B, 'MESSENGER');
    drizzleResults.push(rows);
    expect(rows.map((r) => r.id)).toEqual(['conn-b', 'conn2-b']);
    expect(rows[0].hasAccessToken).toBe(true);
    expect(rows[0].hasRefreshToken).toBe(true);
    expect(rows[0].salesChannelEntity?.id).toBe('ent-b');
    expect(rows[0].connectedAt).toEqual(new Date('2026-11-30T10:00:00.000Z'));
    // Empty/null tokens = presence false; no entity = null.
    expect(rows[1].hasAccessToken).toBe(false);
    expect(rows[1].hasRefreshToken).toBe(false);
    expect(rows[1].salesChannelEntity).toBeNull();
    // Probe read is read-only: stored ciphertext untouched.
    expect(await tokenState(TENANT_B, 'conn-b')).toEqual({
      access: `enc:${SENTINEL}`,
      refresh: `enc:${SENTINEL}-R`,
    });
  }, 60_000);

  it('connectIntent unconfigured: twin result, accounts + count match', async () => {
    const { a, b } = await twin(
      () => serviceA().connectIntent('MESSENGER'),
      () => serviceB().connectIntent('MESSENGER'),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect((b as any).oauthConfigured).toBe(false);
    expect((b as any).connectUrl).toBeNull();
    expect((b as any).connectedCount).toBe(1);
    expect((b as any).accounts).toHaveLength(2);
    expect((b as any).accounts[0].connectionId).toBe('conn-b');
    expect((b as any).accounts[0].salesChannelEntity.id).toBe('ent-b');
    expect(JSON.stringify(b)).not.toContain('hasAccessToken');
    expect(await tokenState(TENANT_B, 'conn-b')).toEqual({
      access: `enc:${SENTINEL}`,
      refresh: `enc:${SENTINEL}-R`,
    });
  }, 60_000);

  it('connectIntent no accounts: twin NOT_CONFIGURED view', async () => {
    const { a, b } = await twin(
      () => serviceA().connectIntent('INSTAGRAM'),
      () => serviceB().connectIntent('INSTAGRAM'),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect((b as any).status).toBe('NOT_CONFIGURED');
    expect((b as any).accounts).toEqual([]);
    expect((b as any).connectedCount).toBe(0);
  }, 60_000);

  it('isolation: B sees only B rows; cross-tenant entity reads null; C own clean', async () => {
    const repo = new InboxConnectIntentPresenceDrizzleRepository(db);
    const rowsB = await repo.findChannelConnections(TENANT_B, 'MESSENGER');
    drizzleResults.push(rowsB);
    expect(rowsB.map((r) => r.id)).toEqual(['conn-b', 'conn2-b']);
    // Corrupt cross-tenant entity link: join tenant predicate
    // reads it as null (Prisma + RLS parity), link id kept.
    await ownerQuery(
      TENANT_B,
      `UPDATE "InboxChannelConnection" SET "salesChannelEntityId" = 'ent-c' WHERE id = 'conn2-b'`,
    );
    try {
      const crossed = await repo.findChannelConnections(
        TENANT_B,
        'MESSENGER',
      );
      drizzleResults.push(crossed);
      expect(crossed[1].salesChannelEntityId).toBe('ent-c');
      expect(crossed[1].salesChannelEntity).toBeNull();
    } finally {
      await ownerQuery(
        TENANT_B,
        `UPDATE "InboxChannelConnection" SET "salesChannelEntityId" = NULL WHERE id = 'conn2-b'`,
      );
    }
    const own: any = await inTenant(TENANT_C, () =>
      serviceC().connectIntent('MESSENGER'),
    );
    drizzleResults.push(own);
    expect(own.accounts.map((x: any) => x.connectionId)).toEqual([
      'conn-c',
      'conn2-c',
    ]);
    expect(JSON.stringify(own)).not.toContain(SENTINEL);
  }, 60_000);
});
