import { Client, Pool } from 'pg';
import { createThrowingPrismaFake } from '../../testing/fake-prisma-client';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxInternalController } from '../inbox-internal.controller';
import { InboxInternalStartConnectionPresenceDrizzleRepository } from '../inbox-internal-start-connection-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet62-C (flag OFF in
 * prod): tenant A = Prisma operator-start probe (exact
 * pre-packet findFirst legs, full row incl. token
 * ciphertext loaded), tenants B/C =
 * 'inbox.internal-start-connection-presence'
 * presence-only probe. startConversation responses match
 * A exactly (ids normalized); DB state verified
 * owner-side (tokens untouched); no sentinel may appear
 * in any B/C result or log line.
 *
 * Run: PACKET62C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet62c-internal-start-connection-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET62C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-62C-SECRET';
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
CREATE TYPE "UserStatus" AS ENUM ('active','inactive','invited','suspended');
CREATE TABLE "User" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL,
  "username" TEXT NOT NULL, "email" TEXT NOT NULL,
  "phoneNumber" TEXT NOT NULL,
  "emailVerified" BOOLEAN NOT NULL DEFAULT false,
  "betterAuthUserId" TEXT,
  "status" "UserStatus" NOT NULL DEFAULT 'active',
  "moduleAccess" TEXT[] NOT NULL DEFAULT '{}',
  ${STAMPS},
  CONSTRAINT "User_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "User_tenant_username_key" UNIQUE ("tenant_id", "username"),
  CONSTRAINT "User_tenant_email_key" UNIQUE ("tenant_id", "email"),
  CONSTRAINT "User_tenant_betterauth_key" UNIQUE ("tenant_id", "betterAuthUserId")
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
    UNIQUE ("tenant_id", "channel", "externalAccountId")
);
CREATE TABLE "InboxConversation" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "connectionId" TEXT NOT NULL, "channel" TEXT NOT NULL,
  "externalThreadId" TEXT NOT NULL, "customerId" TEXT,
  "customerName" TEXT, "customerPhone" TEXT,
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "assignedToUserId" TEXT, "unreadCount" INTEGER NOT NULL DEFAULT 0,
  "lastMessageAt" TIMESTAMP(3), "lastMessagePreview" TEXT,
  "firstResponseAt" TIMESTAMP(3), "resolvedAt" TIMESTAMP(3),
  "customerReadThroughAt" TIMESTAMP(3), "staffReadThroughAt" TIMESTAMP(3),
  ${STAMPS},
  CONSTRAINT "InboxConversation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "InboxConversation_tenant_conn_thread_key"
    UNIQUE ("tenant_id", "connectionId", "externalThreadId"),
  CONSTRAINT "InboxConversation_connection_fkey"
    FOREIGN KEY ("connectionId")
    REFERENCES "InboxChannelConnection"("id")
);
${RLS('User')}
${RLS('InboxChannelConnection')}
${RLS('InboxConversation')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  'inbox.internal-start-connection-presence': {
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
          DRIZZLE_CLOSURES: 'inbox.internal-start-connection-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const headers = (tenantId: string) => ({
  'x-system-tenant-id': tenantId,
  'x-operator-id': 'central-operator-1',
  'x-operator-name': 'Support Lead',
  'x-operator-role': 'admin',
});

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const prismas: Record<string, any> = {};
const pools: Pool[] = [];
const drizzleResults: unknown[] = [];
const W = '2026-11-30 10:00:00';
const W2 = '2026-11-30 11:00:00';
const W0 = '2026-11-30 09:00:00';
const controller = (tenantId: string, on: boolean) =>
  new InboxInternalController(
    {} as never,
    {} as never,
    prismas[tenantId],
    db,
    flags(on),
  );
const controllerA = () => controller(TENANT_A, false);
const controllerB = () => controller(TENANT_B, true);
const controllerC = () => controller(TENANT_C, true);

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

async function seed(tenantId: string, suffix: string) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "User" (id,"firstName","lastName",username,email,"phoneNumber","betterAuthUserId",status,"createdAt","updatedAt")
     VALUES ($1,'Support','Lead',$2,$3,'','central-operator-1','active',$4,$4)`,
    [
      `profile-${suffix}`,
      `console-operator-${suffix}`,
      `op-${suffix}@ecomate-support.invalid`,
      W,
    ],
  );
  // Disconnected WhatsApp is earliest (must be skipped), then
  // the earliest CONNECTED WhatsApp (sentinel tokens), a later
  // CONNECTED WhatsApp (empty/null tokens), a Messenger row.
  await ownerQuery(
    tenantId,
    `INSERT INTO "InboxChannelConnection" (id,channel,status,"externalAccountId","accessTokenEnc","refreshTokenEnc","createdAt","updatedAt")
     VALUES ($1,'WHATSAPP','DISCONNECTED','111',$2,$3,$4,$4),
            ($5,'WHATSAPP','CONNECTED','222',$2,$3,$6,$6),
            ($7,'WHATSAPP','CONNECTED','333','',NULL,$8,$8),
            ($9,'MESSENGER','CONNECTED','444',$2,$3,$6,$6)`,
    [
      `conn-disc-${suffix}`,
      `enc:${SENTINEL}`,
      `enc:${SENTINEL}-R`,
      W0,
      `conn-${suffix}`,
      W,
      `conn2-${suffix}`,
      W2,
      `connmsg-${suffix}`,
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

/** Normalize per-tenant suffixes + generated uuids for twin comparison. */
function normalize(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replace(/-(a|b|c)\b/g, '-X')
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        'UUID',
      ),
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
    const a = await runA();
    const b = await runB();
    drizzleResults.push(b);
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
    return { a, b };
  } finally {
    spies.forEach((s) => s.mockRestore());
    expect(logLines.join('\n')).not.toContain(SENTINEL);
  }
}

describeGolden('packet62-C internal-start-connection-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet62c] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet62c',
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
      prismas[tenantId] = createThrowingPrismaFake('packet62c-internal-start-connection-presence');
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

  it('direct probe: earliest CONNECTED WhatsApp, booleans only', async () => {
    const repo = new InboxInternalStartConnectionPresenceDrizzleRepository(db);
    const row = await repo.findConnectedWhatsAppConnection(TENANT_B);
    drizzleResults.push(row);
    expect(row).toEqual({
      id: 'conn-b',
      channel: 'WHATSAPP',
      status: 'CONNECTED',
      hasAccessToken: true,
      hasRefreshToken: true,
    });
    // Later account: empty/null tokens = presence false.
    const later = await repo.findConnectedWhatsAppConnection(
      TENANT_B,
      'conn2-b',
    );
    drizzleResults.push(later);
    expect(later?.hasAccessToken).toBe(false);
    expect(later?.hasRefreshToken).toBe(false);
    // Disconnected / non-WhatsApp ids read null (same 409 leg).
    await expect(
      repo.findConnectedWhatsAppConnection(TENANT_B, 'conn-disc-b'),
    ).resolves.toBeNull();
    await expect(
      repo.findConnectedWhatsAppConnection(TENANT_B, 'connmsg-b'),
    ).resolves.toBeNull();
    // Probe read is read-only: stored ciphertext untouched.
    expect(await tokenState(TENANT_B, 'conn-b')).toEqual({
      access: `enc:${SENTINEL}`,
      refresh: `enc:${SENTINEL}-R`,
    });
  }, 60_000);

  it('startConversation earliest: twin result, conversation created', async () => {
    const { a, b } = await twin(
      () =>
        controllerA().startConversation(headers(TENANT_A), {
          phone: '01712345678',
        }),
      () =>
        controllerB().startConversation(headers(TENANT_B), {
          phone: '01712345678',
        }),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect((b as any).connectionId).toBe('conn-b');
    expect((b as any).created).toBe(true);
    expect(JSON.stringify(b)).not.toContain('hasAccessToken');
    expect(await tokenState(TENANT_B, 'conn-b')).toEqual({
      access: `enc:${SENTINEL}`,
      refresh: `enc:${SENTINEL}-R`,
    });
  }, 60_000);

  it('startConversation by-id later account: twin result', async () => {
    const { a, b } = await twin(
      () =>
        controllerA().startConversation(headers(TENANT_A), {
          phone: '01712345678',
          connectionId: 'conn2-a',
        }),
      () =>
        controllerB().startConversation(headers(TENANT_B), {
          phone: '01712345678',
          connectionId: 'conn2-b',
        }),
    );
    expect(normalize(b)).toEqual(normalize(a));
    expect((b as any).connectionId).toBe('conn2-b');
    expect((b as any).created).toBe(true);
  }, 60_000);

  it('startConversation disconnected id: twin 409', async () => {
    const attempt = async (run: () => Promise<unknown>) => {
      try {
        await run();
        return 'no-throw';
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };
    const { a, b } = await twin(
      () =>
        attempt(() =>
          controllerA().startConversation(headers(TENANT_A), {
            phone: '01799999999',
            connectionId: 'conn-disc-a',
          }),
        ),
      () =>
        attempt(() =>
          controllerB().startConversation(headers(TENANT_B), {
            phone: '01799999999',
            connectionId: 'conn-disc-b',
          }),
        ),
    );
    expect(b).toEqual(a);
    expect(b).toMatch(/WhatsApp is not connected for EcoMate Support/);
  }, 60_000);

  it('isolation: B sees only B rows; cross-tenant id null; C own clean', async () => {
    const repo = new InboxInternalStartConnectionPresenceDrizzleRepository(db);
    const rowB = await repo.findConnectedWhatsAppConnection(TENANT_B);
    drizzleResults.push(rowB);
    expect(rowB?.id).toBe('conn-b');
    await expect(
      repo.findConnectedWhatsAppConnection(TENANT_B, 'conn-a'),
    ).resolves.toBeNull();
    await expect(
      repo.findConnectedWhatsAppConnection(TENANT_B, 'conn-c'),
    ).resolves.toBeNull();
    const own: any = await controllerC().startConversation(
      headers(TENANT_C),
      { phone: '01712345678' },
    );
    drizzleResults.push(own);
    expect(own.connectionId).toBe('conn-c');
    expect(own.created).toBe(true);
    expect(JSON.stringify(own)).not.toContain(SENTINEL);
  }, 60_000);
});
