import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet29-D 'inbox.claim-outbox'
 * safe expansion (DEC-22, flag OFF in prod): messaging-window
 * reads + quoted lookup parity vs Prisma (tie order, strict-gt
 * boundary, status filter, wall-as-UTC), quoteDelivered merge
 * preserving the live claim stamp under concurrency, tenant
 * isolation on every new leg.
 *
 * Run: PACKET29D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet29d-inbox-claim-outbox.golden --runInBand
 */
const describeGolden =
  process.env.PACKET29D_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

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
CREATE TABLE "InboxConversation" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "connectionId" TEXT NOT NULL, "channel" TEXT NOT NULL,
  "externalThreadId" TEXT NOT NULL, "customerId" TEXT,
  "customerName" TEXT, "customerPhone" TEXT,
  "status" TEXT NOT NULL DEFAULT 'OPEN', "assignedToUserId" TEXT,
  "unreadCount" INT NOT NULL DEFAULT 0, "lastMessageAt" TIMESTAMP(3),
  "lastMessagePreview" TEXT, "firstResponseAt" TIMESTAMP(3),
  "resolvedAt" TIMESTAMP(3), "customerReadThroughAt" TIMESTAMP(3),
  "staffReadThroughAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "InboxMessage" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "conversationId" TEXT NOT NULL REFERENCES "InboxConversation"("id") ON DELETE CASCADE,
  "direction" TEXT NOT NULL, "body" TEXT NOT NULL, "senderUserId" TEXT,
  "replyToMessageId" TEXT, "quotedBody" TEXT, "quotedDirection" TEXT,
  "quotedSenderLabel" TEXT, "externalMessageId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'RECORDED',
  "attempts" INT NOT NULL DEFAULT 0, "lastError" TEXT, "metadata" JSONB,
  "mediaStatus" TEXT NOT NULL DEFAULT 'ACTIVE', "mediaExpiredAt" TIMESTAMP(3),
  "editedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "externalMessageId"));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['InboxConversation','InboxMessage'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let repo: InboxClaimOutboxDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];

interface SeedOver {
  direction?: string;
  status?: string;
  createdAt?: string;
  externalMessageId?: string | null;
  metadata?: Record<string, unknown>;
  body?: string;
}

async function seed(
  tenantId: string,
  convId: string,
  msgId: string,
  over: SeedOver = {},
) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "InboxConversation" (tenant_id, id, "connectionId", channel, "externalThreadId")
       VALUES ($1, $2, 'conn-1', 'TIKTOK', 'thread-1')
       ON CONFLICT (id) DO NOTHING`,
      [tenantId, convId],
    );
    await tx.query(
      `INSERT INTO "InboxMessage" (tenant_id, id, "conversationId", direction, body,
         "senderUserId", status, metadata, "externalMessageId", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, 'user-1', $6, $7::jsonb, $8,
         COALESCE($9::timestamp, CURRENT_TIMESTAMP),
         COALESCE($9::timestamp, CURRENT_TIMESTAMP))`,
      [
        tenantId,
        msgId,
        convId,
        over.direction ?? 'OUTBOUND',
        over.body ?? 'hello',
        over.status ?? 'QUEUED',
        JSON.stringify(over.metadata ?? { clientMessageId: 'cm-1' }),
        over.externalMessageId ?? null,
        over.createdAt ?? null,
      ],
    );
  });
}

async function row(tenantId: string, msgId: string) {
  const rows = await db.withTenant(tenantId, (tx) =>
    tx.query(`SELECT * FROM "InboxMessage" WHERE tenant_id = $1 AND id = $2`, [
      tenantId,
      msgId,
    ]),
  );
  return rows[0] as Record<string, unknown> | undefined;
}

describeGolden('packet29-D inbox claim/outbox safe expansion golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet29d] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet29d',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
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

  it('window parity vs Prisma: tie order, strict-gt, status filter', async () => {
    const conv = 'conv-window';
    // Two inbounds share the latest createdAt (tie -> id desc,
    // same instant either way); an older inbound must not win.
    await seed(TENANT_A, conv, 'in-old', {
      direction: 'INBOUND',
      status: 'RECEIVED',
      createdAt: '2026-12-17 10:00:00.000',
    });
    await seed(TENANT_A, conv, 'in-a', {
      direction: 'INBOUND',
      status: 'RECEIVED',
      createdAt: '2026-12-17 12:00:00.000',
    });
    await seed(TENANT_A, conv, 'in-b', {
      direction: 'INBOUND',
      status: 'RECEIVED',
      createdAt: '2026-12-17 12:00:00.000',
    });
    // Outbound: exactly-at-boundary excluded (gt), after counted
    // only for SENT/DELIVERED/READ, before excluded.
    await seed(TENANT_A, conv, 'out-at', {
      status: 'SENT',
      createdAt: '2026-12-17 12:00:00.000',
    });
    await seed(TENANT_A, conv, 'out-sent', {
      status: 'SENT',
      createdAt: '2026-12-17 12:00:00.001',
    });
    await seed(TENANT_A, conv, 'out-read', {
      status: 'READ',
      createdAt: '2026-12-17 13:00:00.000',
    });
    await seed(TENANT_A, conv, 'out-queued', {
      status: 'QUEUED',
      createdAt: '2026-12-17 13:00:00.000',
    });
    await seed(TENANT_A, conv, 'out-before', {
      status: 'DELIVERED',
      createdAt: '2026-12-17 11:00:00.000',
    });

    const prismaInbound = await prismaA.inboxMessage.findFirst({
      where: { tenantId: TENANT_A, conversationId: conv, direction: 'INBOUND' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { createdAt: true },
    });
    const sqlInbound = await repo.lastInboundAt(TENANT_A, conv);
    expect(sqlInbound?.toISOString()).toBe(
      prismaInbound.createdAt.toISOString(),
    );
    expect(sqlInbound?.toISOString()).toBe('2026-12-17T12:00:00.000Z');

    const prismaCount = await prismaA.inboxMessage.count({
      where: {
        tenantId: TENANT_A,
        conversationId: conv,
        direction: 'OUTBOUND',
        status: { in: ['SENT', 'DELIVERED', 'READ'] },
        createdAt: { gt: prismaInbound.createdAt },
      },
    });
    const sqlCount = await repo.outboundRepliesSince(
      TENANT_A,
      conv,
      sqlInbound as Date,
    );
    expect(sqlCount).toBe(prismaCount);
    expect(sqlCount).toBe(2);
    // Empty conversation: null / 0, not an error.
    expect(await repo.lastInboundAt(TENANT_A, 'conv-none')).toBeNull();
    expect(
      await repo.outboundRepliesSince(TENANT_A, 'conv-none', new Date()),
    ).toBe(0);
  });

  it('quoted lookup parity + null external id', async () => {
    await seed(TENANT_A, 'conv-quote', 'quoted-1', {
      direction: 'INBOUND',
      status: 'RECEIVED',
      externalMessageId: 'ext-quoted-1',
      body: 'original text',
    });
    await seed(TENANT_A, 'conv-quote', 'quoted-2', {
      direction: 'INBOUND',
      status: 'RECEIVED',
      body: 'no provider id',
    });
    const prismaQuoted = await prismaA.inboxMessage.findFirst({
      where: { tenantId: TENANT_A, id: 'quoted-1' },
      select: { externalMessageId: true, body: true },
    });
    expect(await repo.quotedMessageRef(TENANT_A, 'quoted-1')).toEqual(
      prismaQuoted,
    );
    expect(await repo.quotedMessageRef(TENANT_A, 'quoted-2')).toEqual({
      externalMessageId: null,
      body: 'no provider id',
    });
    expect(await repo.quotedMessageRef(TENANT_A, 'missing')).toBeNull();
  });

  it('concurrency: claim race + quoteDelivered merges keep stamp, winner completes', async () => {
    await seed(TENANT_B, 'conv-race', 'msg-race29');
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        repo.claimSend(TENANT_B, 'msg-race29', `node:w${i}`),
      ),
    );
    const winners = claims.filter((r) => r.outcome === 'claimed');
    expect(winners).toHaveLength(1);
    const winnerOwner = (
      (winners[0].message?.metadata as Record<string, unknown>)
        .send as Record<string, unknown>
    ).claimOwner as string;

    // 8 parallel quoteDelivered merges (plain-retry fallback
    // shape) must not wipe the stamp or other metadata keys.
    const marks = await Promise.all(
      Array.from({ length: 8 }, () =>
        repo.markQuoteUndelivered(TENANT_B, 'msg-race29'),
      ),
    );
    expect(marks).toEqual(Array(8).fill(true));
    const stored = await row(TENANT_B, 'msg-race29');
    const metadata = stored?.metadata as Record<string, unknown>;
    expect(metadata.quoteDelivered).toBe(false);
    expect(metadata.clientMessageId).toBe('cm-1');
    expect(
      (metadata.send as Record<string, unknown>).claimOwner,
    ).toBe(winnerOwner);
    // Owner is still fenced IN: part progress + complete apply.
    expect(
      await repo.recordPartProgress(
        TENANT_B,
        'msg-race29',
        winnerOwner,
        [{ index: 0, externalId: 'ext-29' }],
        'ext-29',
      ),
    ).toBe(true);
    const sent = await repo.completeSend(
      TENANT_B,
      'msg-race29',
      winnerOwner,
      'ext-29',
    );
    expect(sent).toMatchObject({ status: 'SENT', attempts: 1 });
    expect(
      (sent?.metadata as Record<string, unknown>).quoteDelivered,
    ).toBe(false);
  });

  it('isolation: cross-tenant legs see/write nothing; no-GUC 0', async () => {
    // TENANT_A rows from earlier tests, probed as TENANT_B.
    expect(await repo.lastInboundAt(TENANT_B, 'conv-window')).toBeNull();
    expect(
      await repo.outboundRepliesSince(
        TENANT_B,
        'conv-window',
        new Date('2026-12-17T12:00:00.000Z'),
      ),
    ).toBe(0);
    expect(await repo.quotedMessageRef(TENANT_B, 'quoted-1')).toBeNull();
    expect(await repo.markQuoteUndelivered(TENANT_B, 'quoted-1')).toBe(false);
    const untouched = await row(TENANT_A, 'quoted-1');
    expect(
      (untouched?.metadata as Record<string, unknown>).quoteDelivered,
    ).toBeUndefined();
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const r = await client.query(`SELECT count(*)::int AS n FROM "InboxMessage"`);
      expect(r.rows[0].n).toBe(0);
    } finally {
      await client.end().catch(() => undefined);
    }
  });
});
