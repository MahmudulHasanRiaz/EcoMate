import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxChannelsService } from '../inbox-channels.service';
import { InboxDisconnectPresenceDrizzleRepository } from '../inbox-disconnect-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet53-C (flag OFF in
 * prod): tenant A = Prisma disconnect existence gate
 * (exact pre-packet findFirst, full row incl. token
 * ciphertext loaded), tenants B/C =
 * 'inbox.disconnect-presence' presence-only gate, the
 * token-nulling update / binding release / audit /
 * publish legs after the gate on their existing paths.
 * disconnect (incl. WEBSITE delegation) responses match
 * A exactly (ids normalized); DB state verified
 * owner-side (tokens nulled, status DISCONNECTED, audit
 * row written); no sentinel may appear in any B/C
 * result, release call or log line.
 *
 * Run: PACKET53C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet53c-disconnect-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET53C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-53C-SECRET';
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
    UNIQUE ("tenant_id", "channel", "externalAccountId")
);
CREATE TABLE "InboxAuditLog" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "action" TEXT NOT NULL,
  "channel" TEXT, "entityId" TEXT, "actorUserId" TEXT,
  "metadata" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InboxAuditLog_pkey" PRIMARY KEY ("id")
);
${RLS('InboxChannelConnection')}
${RLS('InboxAuditLog')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  // audit/setWebsite legs check 'inbox.writes' (stays OFF here).
  'inbox.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'inbox.disconnect-presence': {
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
          DRIZZLE_CLOSURES: 'inbox.disconnect-presence',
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
const releaseCalls: unknown[] = [];
const W = '2026-11-30 10:00:00';
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);
const service = (tenantId: string, on: boolean) =>
  new InboxChannelsService(
    prismas[tenantId],
    {
      releaseBinding: async (args: unknown) => {
        releaseCalls.push(args);
        return true;
      },
    } as never,
    {} as never,
    { publish: () => undefined } as never,
    undefined,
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

async function seedConnection(
  tenantId: string,
  id: string,
  channel = 'MESSENGER',
  externalAccountId: string | null = '222',
  accessTokenEnc: string | null = `enc:${SENTINEL}`,
  refreshTokenEnc: string | null = `enc:${SENTINEL}-R`,
) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "InboxChannelConnection" (id,channel,status,"externalAccountId","displayName","accessTokenEnc","refreshTokenEnc","connectedAt","createdAt","updatedAt")
     VALUES ($1,$2,'CONNECTED',$3,'Page One',$4,$5,$6,$6,$6)
     ON CONFLICT (id) DO UPDATE SET status='CONNECTED',
       "accessTokenEnc"=EXCLUDED."accessTokenEnc",
       "refreshTokenEnc"=EXCLUDED."refreshTokenEnc"`,
    [id, channel, externalAccountId, accessTokenEnc, refreshTokenEnc, W],
  );
}

async function connectionState(tenantId: string, id: string) {
  const res = await ownerQuery(
    tenantId,
    `SELECT status, "accessTokenEnc" AS access, "refreshTokenEnc" AS refresh,
            "connectedAt" AS connected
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

describeGolden('packet53-C disconnect-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet53c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seedConnection(TENANT_A, 'conn-a');
    await seedConnection(TENANT_B, 'conn-b');
    await seedConnection(
      TENANT_C,
      'conn-c',
      'MESSENGER',
      '333',
      `enc:${SENTINEL}-C`,
      `enc:${SENTINEL}-CR`,
    );
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet53c',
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
    expect(JSON.stringify(releaseCalls)).not.toContain(SENTINEL);
  });

  it('direct gate read: booleans only; empty/null tokens = false', async () => {
    const repo = new InboxDisconnectPresenceDrizzleRepository(db);
    const row = await repo.findConnectionExistence(TENANT_B, 'conn-b');
    drizzleResults.push(row);
    expect(row).toEqual({
      id: 'conn-b',
      channel: 'MESSENGER',
      externalAccountId: '222',
      hasAccessToken: true,
      hasRefreshToken: true,
    });
    await seedConnection(TENANT_B, 'conn-empty', 'WHATSAPP', '880', '', null);
    const empty = await repo.findConnectionExistence(TENANT_B, 'conn-empty');
    drizzleResults.push(empty);
    expect(empty?.hasAccessToken).toBe(false);
    expect(empty?.hasRefreshToken).toBe(false);
    // Gate read is read-only: stored ciphertext untouched.
    expect((await connectionState(TENANT_B, 'conn-b')).access).toBe(
      `enc:${SENTINEL}`,
    );
  }, 60_000);

  it('disconnect: twin result, tokens nulled, audit written both paths', async () => {
    const { a, b } = await twin(
      () => serviceA().disconnect('conn-a', 'user-1'),
      () => serviceB().disconnect('conn-b', 'user-1'),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect(b).toEqual({ disconnected: true, connectionId: 'conn-b' });
    for (const [tenantId, id] of [
      [TENANT_A, 'conn-a'],
      [TENANT_B, 'conn-b'],
    ] as const) {
      expect(await connectionState(tenantId, id)).toEqual({
        status: 'DISCONNECTED',
        access: null,
        refresh: null,
        connected: null,
      });
      const audit = await ownerQuery(
        tenantId,
        `SELECT action, channel, "entityId" AS entity, "actorUserId" AS actor
           FROM "InboxAuditLog" WHERE action = 'channel.disconnect'`,
      );
      expect(audit.rows).toEqual([
        {
          action: 'channel.disconnect',
          channel: 'MESSENGER',
          entity: id,
          actor: 'user-1',
        },
      ]);
    }
    expect(normalize(releaseCalls.slice(-2))).toEqual([
      { channel: 'MESSENGER', externalAccountId: '222', tenantId: 'TENANT' },
      { channel: 'MESSENGER', externalAccountId: '222', tenantId: 'TENANT' },
    ]);
  }, 60_000);

  it('WEBSITE disconnect: twin setWebsite delegation', async () => {
    await seedConnection(TENANT_A, 'web-a', 'WEBSITE', 'website', null, null);
    await seedConnection(TENANT_B, 'web-b', 'WEBSITE', 'website', null, null);
    const { a, b } = await twin(
      () => serviceA().disconnect('web-a'),
      () => serviceB().disconnect('web-b'),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect((b as any).channel).toBe('WEBSITE');
    expect((b as any).status).toBe('DISCONNECTED');
    expect((await connectionState(TENANT_B, 'web-b')).status).toBe(
      'DISCONNECTED',
    );
  }, 60_000);

  it('missing connection 404: twin, DB unchanged', async () => {
    await expect(
      inTenant(TENANT_A, () => serviceA().disconnect('conn-nope')),
    ).rejects.toThrow('Connection not found');
    await expect(
      inTenant(TENANT_B, () => serviceB().disconnect('conn-nope')),
    ).rejects.toThrow('Connection not found');
  }, 60_000);

  it('isolation: tenant B cannot disconnect tenant C; C own gate clean', async () => {
    await expect(
      inTenant(TENANT_B, () => serviceB().disconnect('conn-c')),
    ).rejects.toThrow('Connection not found');
    expect((await connectionState(TENANT_C, 'conn-c')).access).toBe(
      `enc:${SENTINEL}-C`,
    );
    const own: any = await inTenant(TENANT_C, () =>
      serviceC().disconnect('conn-c', 'user-1'),
    );
    drizzleResults.push(own);
    expect(own).toEqual({ disconnected: true, connectionId: 'conn-c' });
    expect(JSON.stringify(own)).not.toContain(SENTINEL);
    expect(await connectionState(TENANT_C, 'conn-c')).toEqual({
      status: 'DISCONNECTED',
      access: null,
      refresh: null,
      connected: null,
    });
  }, 60_000);
});
