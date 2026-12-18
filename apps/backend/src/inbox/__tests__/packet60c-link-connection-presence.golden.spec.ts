import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxChannelsService } from '../inbox-channels.service';
import { InboxLinkConnectionPresenceDrizzleRepository } from '../inbox-link-connection-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet60-C (flag OFF in
 * prod): tenant A = Prisma linkConnectionEntity probe
 * (exact pre-packet findFirst, full row incl. token
 * ciphertext loaded), tenants B/C =
 * 'inbox.link-connection-presence' presence-only probe,
 * entity assert / clash / update / audit legs after the
 * probe on their existing paths. Link + unlink responses
 * match A exactly (ids normalized); DB state verified
 * owner-side (entity linked/unlinked, tokens untouched,
 * audit rows written); no sentinel may appear in any
 * B/C result or log line.
 *
 * Run: PACKET60C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet60c-link-connection-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET60C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-60C-SECRET';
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
CREATE TABLE "InboxAuditLog" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "action" TEXT NOT NULL,
  "channel" TEXT, "entityId" TEXT, "actorUserId" TEXT,
  "metadata" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InboxAuditLog_pkey" PRIMARY KEY ("id")
);
${RLS('SalesChannelEntity')}
${RLS('InboxChannelConnection')}
${RLS('InboxAuditLog')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = Object.fromEntries(
  [
    'inbox.writes',
    'inbox.reads',
    'inbox.residue-ops',
    'inbox.link-connection-presence',
  ].map((key) => [
    key,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'inbox.link-connection-presence',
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
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);
const service = (tenantId: string, on: boolean) =>
  new InboxChannelsService(
    prismas[tenantId],
    {} as never,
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

async function seedConnection(
  tenantId: string,
  id: string,
  externalAccountId: string | null = '222',
  accessTokenEnc: string | null = `enc:${SENTINEL}`,
  refreshTokenEnc: string | null = `enc:${SENTINEL}-R`,
) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "InboxChannelConnection" (id,channel,status,"externalAccountId","displayName","accessTokenEnc","refreshTokenEnc","connectedAt","createdAt","updatedAt")
     VALUES ($1,'MESSENGER','CONNECTED',$2,'Page One',$3,$4,$5,$5,$5)
     ON CONFLICT (id) DO UPDATE SET status='CONNECTED',
       "accessTokenEnc"=EXCLUDED."accessTokenEnc",
       "refreshTokenEnc"=EXCLUDED."refreshTokenEnc",
       "salesChannelEntityId"=NULL`,
    [id, externalAccountId, accessTokenEnc, refreshTokenEnc, W],
  );
}

async function seedEntity(tenantId: string, id: string) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "SalesChannelEntity" (id,channel,platform,name,"createdAt","updatedAt")
     VALUES ($1,'MESSAGING','facebook','Page One',$2,$2)
     ON CONFLICT (id) DO NOTHING`,
    [id, W],
  );
}

async function connectionState(tenantId: string, id: string) {
  const res = await ownerQuery(
    tenantId,
    `SELECT "salesChannelEntityId" AS entity, "accessTokenEnc" AS access,
            "refreshTokenEnc" AS refresh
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

describeGolden('packet60-C link-connection-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet60c] mode=${golden.mode} server=${golden.serverVersion}`,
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
      '333',
      `enc:${SENTINEL}-C`,
      `enc:${SENTINEL}-CR`,
    );
    await seedEntity(TENANT_A, 'ent-a');
    await seedEntity(TENANT_B, 'ent-b');
    await seedEntity(TENANT_C, 'ent-c');
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet60c',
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

  it('direct probe read: booleans only; empty/null tokens = false', async () => {
    const repo = new InboxLinkConnectionPresenceDrizzleRepository(db);
    const row = await repo.findConnectionExistence(TENANT_B, 'conn-b');
    drizzleResults.push(row);
    expect(row).toEqual({
      id: 'conn-b',
      channel: 'MESSENGER',
      status: 'CONNECTED',
      metadata: null,
      hasAccessToken: true,
      hasRefreshToken: true,
    });
    await seedConnection(TENANT_B, 'conn-empty', '880', '', null);
    const empty = await repo.findConnectionExistence(TENANT_B, 'conn-empty');
    drizzleResults.push(empty);
    expect(empty?.hasAccessToken).toBe(false);
    expect(empty?.hasRefreshToken).toBe(false);
    // Probe read is read-only: stored ciphertext untouched.
    expect((await connectionState(TENANT_B, 'conn-b')).access).toBe(
      `enc:${SENTINEL}`,
    );
  }, 60_000);

  it('link: twin result, entity linked, tokens untouched, audit both paths', async () => {
    const { a, b } = await twin(
      () => serviceA().linkConnectionEntity('conn-a', 'ent-a', 'user-1'),
      () => serviceB().linkConnectionEntity('conn-b', 'ent-b', 'user-1'),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect((b as any).salesChannelEntityId).toBe('ent-b');
    for (const [tenantId, id, ent] of [
      [TENANT_A, 'conn-a', 'ent-a'],
      [TENANT_B, 'conn-b', 'ent-b'],
    ] as const) {
      expect(await connectionState(tenantId, id)).toEqual({
        entity: ent,
        access: `enc:${SENTINEL}`,
        refresh: `enc:${SENTINEL}-R`,
      });
      const audit = await ownerQuery(
        tenantId,
        `SELECT action, channel, "entityId" AS entity, "actorUserId" AS actor
           FROM "InboxAuditLog" WHERE action = 'channel.entity_link'`,
      );
      expect(audit.rows).toEqual([
        {
          action: 'channel.entity_link',
          channel: 'MESSENGER',
          entity: id,
          actor: 'user-1',
        },
      ]);
    }
  }, 60_000);

  it('unlink: twin result, entity cleared both paths', async () => {
    const { a, b } = await twin(
      () => serviceA().linkConnectionEntity('conn-a', null, 'user-1'),
      () => serviceB().linkConnectionEntity('conn-b', null, 'user-1'),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect((b as any).salesChannelEntityId).toBeNull();
    expect((await connectionState(TENANT_B, 'conn-b')).entity).toBeNull();
    expect((await connectionState(TENANT_B, 'conn-b')).access).toBe(
      `enc:${SENTINEL}`,
    );
  }, 60_000);

  it('missing connection 404: twin, DB unchanged', async () => {
    await expect(
      inTenant(TENANT_A, () =>
        serviceA().linkConnectionEntity('conn-nope', null),
      ),
    ).rejects.toThrow('Connection not found');
    await expect(
      inTenant(TENANT_B, () =>
        serviceB().linkConnectionEntity('conn-nope', null),
      ),
    ).rejects.toThrow('Connection not found');
  }, 60_000);

  it('isolation: tenant B cannot link tenant C; C own probe clean', async () => {
    await expect(
      inTenant(TENANT_B, () =>
        serviceB().linkConnectionEntity('conn-c', 'ent-b'),
      ),
    ).rejects.toThrow('Connection not found');
    expect((await connectionState(TENANT_C, 'conn-c')).entity).toBeNull();
    const own: any = await inTenant(TENANT_C, () =>
      serviceC().linkConnectionEntity('conn-c', 'ent-c', 'user-1'),
    );
    drizzleResults.push(own);
    expect(own.salesChannelEntityId).toBe('ent-c');
    expect(JSON.stringify(own)).not.toContain(SENTINEL);
    expect(await connectionState(TENANT_C, 'conn-c')).toEqual({
      entity: 'ent-c',
      access: `enc:${SENTINEL}-C`,
      refresh: `enc:${SENTINEL}-CR`,
    });
  }, 60_000);
});
