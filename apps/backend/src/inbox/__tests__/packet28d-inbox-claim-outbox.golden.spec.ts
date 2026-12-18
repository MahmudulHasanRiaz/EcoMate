import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet28-D 'inbox.claim-outbox'
 * (DEC-22, flag OFF in prod): atomic QUEUED claim concurrency
 * (16 parallel -> exactly one winner, Packet45-D Go parity), owner fencing, lease
 * expiry reclaim, release/fail/complete ledger parity vs the
 * Prisma markFailed leg, tenant isolation. Pinned divergences:
 * claim stamp, already-claimed no-op, markFailed tenant
 * predicate + no-live-claim guard.
 *
 * Run: PACKET28D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet28d-inbox-claim-outbox.golden --runInBand
 */
const describeGolden =
  process.env.PACKET28D_GOLDEN === '1' ? describe : describe.skip;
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

async function seed(tenantId: string, msgId: string, over: Record<string, unknown> = {}) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "InboxConversation" (tenant_id, id, "connectionId", channel, "externalThreadId")
       VALUES ($1, $2, 'conn-1', 'WHATSAPP', 'thread-1')
       ON CONFLICT (id) DO NOTHING`,
      [tenantId, `conv-${msgId}`],
    );
    await tx.query(
      `INSERT INTO "InboxMessage" (tenant_id, id, "conversationId", direction, body,
         "senderUserId", status, metadata)
       VALUES ($1, $2, $3, $4, 'hello', 'user-1', $5, $6::jsonb)`,
      [
        tenantId,
        msgId,
        `conv-${msgId}`,
        (over.direction as string) ?? 'OUTBOUND',
        (over.status as string) ?? 'QUEUED',
        JSON.stringify(over.metadata ?? { clientMessageId: 'cm-1' }),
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

describeGolden('packet28-D inbox claim/outbox golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet28d] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet28d',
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

  it('concurrency claim: 16 parallel -> exactly one winner, stamp Go-shaped', async () => {
    await seed(TENANT_B, 'msg-race');
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_B, 'msg-race', `node:w${i}`),
      ),
    );
    const winners = results.filter((r) => r.outcome === 'claimed');
    expect(winners).toHaveLength(1);
    expect(
      results.filter((r) => r.outcome === 'already_claimed'),
    ).toHaveLength(15);
    const stamp = (winners[0].message?.metadata as never as Record<string, unknown>)
      .send as Record<string, unknown>;
    expect(stamp).toMatchObject({
      v: 1,
      idempotencyKey: 'inbox-send-msg-race',
      actor: { kind: 'staff', userId: 'user-1' },
      approvalState: 'approved',
    });
    expect(String(stamp.claimOwner)).toMatch(/^node:w\d$/);
    expect(Date.parse(String(stamp.claimUntil))).toBeGreaterThan(Date.now());
    expect(winners[0].conversation?.channel).toBe('WHATSAPP');
    // Pre-existing metadata keys survive the stamp merge.
    const stored = await row(TENANT_B, 'msg-race');
    expect(
      (stored?.metadata as Record<string, unknown>).clientMessageId,
    ).toBe('cm-1');
  });

  it('fencing: loser ledger writes all refused; winner completes', async () => {
    await seed(TENANT_B, 'msg-fence');
    const win = await repo.claimSend(TENANT_B, 'msg-fence', 'node:win');
    expect(win.outcome).toBe('claimed');
    expect(
      await repo.recordPartProgress(TENANT_B, 'msg-fence', 'node:lose', [{ index: 0, externalId: 'ext-x' }], 'ext-x'),
    ).toBe(false);
    expect(
      await repo.completeSend(TENANT_B, 'msg-fence', 'node:lose', 'ext-x'),
    ).toBeNull();
    expect(
      await repo.failSend(TENANT_B, 'msg-fence', 'node:lose', 'nope', true),
    ).toBe(false);
    expect(
      await repo.releaseForRetry(TENANT_B, 'msg-fence', 'node:lose', 'nope'),
    ).toBe(false);
    // Ownerless markFailed cannot flip a live-claimed row.
    expect(
      await repo.failSend(TENANT_B, 'msg-fence', null, 'exhausted', false),
    ).toBe(false);

    expect(
      await repo.recordPartProgress(TENANT_B, 'msg-fence', 'node:win', [{ index: 0, externalId: 'ext-1' }], 'ext-1'),
    ).toBe(true);
    const sent = await repo.completeSend(TENANT_B, 'msg-fence', 'node:win', 'ext-1');
    expect(sent).toMatchObject({
      status: 'SENT',
      attempts: 1,
      lastError: null,
      externalMessageId: 'ext-1',
    });
    const stamp = (sent?.metadata as Record<string, unknown>).send as Record<
      string,
      unknown
    >;
    expect(stamp).toMatchObject({
      outcome: 'sent',
      claimOwner: null,
      claimUntil: null,
      parts: [{ index: 0, externalId: 'ext-1' }],
    });
    // Terminal row no longer claims.
    expect((await repo.claimSend(TENANT_B, 'msg-fence', 'node:w2')).outcome).toBe(
      'not_queued',
    );
  });

  it('lease expiry reclaim + release/fail attempts parity', async () => {
    // Packet54-D: a non-positive lease no longer stamps a
    // born-expired claim (it clamps to the D1 default), so
    // seed the expired lease directly.
    await seed(TENANT_B, 'msg-lease', {
      metadata: {
        send: {
          actor: { kind: 'staff', userId: 'user-1' },
          approvalState: 'approved',
          claimOwner: 'node:slow',
          claimUntil: new Date(Date.now() - 60_000).toISOString(),
        },
      },
    });
    const second = await repo.claimSend(TENANT_B, 'msg-lease', 'node:next');
    expect(second.outcome).toBe('claimed');
    expect(
      await repo.completeSend(TENANT_B, 'msg-lease', 'node:slow', 'ext-slow'),
    ).toBeNull();
    // Retryable release: attempts+1, QUEUED, reclaimable at once.
    expect(
      await repo.releaseForRetry(TENANT_B, 'msg-lease', 'node:next', '429'),
    ).toBe(true);
    let stored = await row(TENANT_B, 'msg-lease');
    expect(stored).toMatchObject({ status: 'QUEUED', attempts: 1, lastError: '429' });
    const third = await repo.claimSend(TENANT_B, 'msg-lease', 'node:third');
    expect(third.outcome).toBe('claimed');
    // Parts from the earlier attempt survive reclaim.
    expect(
      await repo.failSend(TENANT_B, 'msg-lease', 'node:third', 'bad number', true),
    ).toBe(true);
    stored = await row(TENANT_B, 'msg-lease');
    expect(stored).toMatchObject({
      status: 'FAILED',
      attempts: 2,
      lastError: 'bad number',
    });
  });

  it('markFailed parity: Prisma leg (A) vs SQL leg (B), stamp aside', async () => {
    await seed(TENANT_A, 'msg-fail-a');
    await seed(TENANT_B, 'msg-fail-b');
    await prismaA.inboxMessage.updateMany({
      where: { id: 'msg-fail-a', status: 'QUEUED' },
      data: { status: 'FAILED', lastError: 'window closed' },
    });
    expect(
      await repo.failSend(TENANT_B, 'msg-fail-b', null, 'window closed', false),
    ).toBe(true);
    const a = await row(TENANT_A, 'msg-fail-a');
    const b = await row(TENANT_B, 'msg-fail-b');
    for (const r of [a, b]) {
      expect(r).toMatchObject({
        status: 'FAILED',
        attempts: 0,
        lastError: 'window closed',
      });
    }
  });

  it('isolation: cross-tenant claim/fail see nothing; inbound not_queued; no-GUC 0', async () => {
    await seed(TENANT_A, 'msg-iso');
    expect((await repo.claimSend(TENANT_B, 'msg-iso', 'node:x')).outcome).toBe(
      'not_found',
    );
    expect(await repo.failSend(TENANT_B, 'msg-iso', null, 'x', false)).toBe(false);
    expect(await row(TENANT_A, 'msg-iso')).toMatchObject({ status: 'QUEUED' });
    await seed(TENANT_B, 'msg-inbound', { direction: 'INBOUND', status: 'QUEUED' });
    expect(
      (await repo.claimSend(TENANT_B, 'msg-inbound', 'node:x')).outcome,
    ).toBe('not_queued');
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
