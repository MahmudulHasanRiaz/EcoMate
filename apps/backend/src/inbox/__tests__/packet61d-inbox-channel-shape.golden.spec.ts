import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet61-D malformed-channel
 * conversation fence (Node + standalone Go identical
 * semantics, flag OFF, Go 0 live traffic): claim/sweep/
 * markFailed keyed only on the message row, never the
 * conversation channel shape — channel is TEXT with no
 * CHECK, so '', lowercase 'whatsapp', trailing-space or
 * garbage values (corrupt/import/manual edit) claimed
 * normally: Node attemptSend skipped the plan-feature
 * gate (unknown channel not in INBOX_CHANNELS) and
 * buildSendParts fell through to the TikTok text send
 * with whatever connection the row pointed at, while Go
 * failed 'unsupported channel' only after claiming. The
 * sweep relayed such rows every tick (bounded-batch
 * starvation) and both alert counts included them.
 * Canonical: conversation must exist in the message
 * tenant with a canonical channel (MESSENGER/INSTAGRAM/
 * WHATSAPP/TIKTOK/WEBSITE) — the same EXISTS predicate
 * fences a cross-tenant conversationId (FK is id-only).
 * Claim refuses 'not_queued' (cross-tenant: 'not_found'),
 * no stamp/attempt burn; sweep relay + exhausted/held
 * counts exclude; ownerless markFailed flips FAILED
 * even when held/deferred, still refused under a live
 * claim; owner-fenced complete unchanged.
 *
 * Run: PACKET61D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet61d-inbox-channel-shape.golden --runInBand
 */
const describeGolden =
  process.env.PACKET61D_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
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

async function seed(
  tenantId: string,
  msgId: string,
  over: {
    direction?: string;
    status?: string;
    attempts?: number;
    ageSeconds?: number;
    metadata?: unknown;
    channel?: string;
    conversationId?: string;
  } = {},
) {
  await db.withTenant(tenantId, async (tx) => {
    if (!over.conversationId) {
      await tx.query(
        `INSERT INTO "InboxConversation" (tenant_id, id, "connectionId", channel, "externalThreadId")
         VALUES ($1, $2, 'conn-1', $3, 'thread-1')
         ON CONFLICT (id) DO NOTHING`,
        [tenantId, `conv-${msgId}`, over.channel ?? 'WHATSAPP'],
      );
    }
    await tx.query(
      `INSERT INTO "InboxMessage" (tenant_id, id, "conversationId", direction, body,
         "senderUserId", status, attempts, metadata, "deletedAt", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'hello', 'user-1', $5, $6, $7::jsonb,
         NULL,
         (now() AT TIME ZONE 'UTC') - make_interval(secs => $8),
         (now() AT TIME ZONE 'UTC') - make_interval(secs => $8))`,
      [
        tenantId,
        msgId,
        over.conversationId ?? `conv-${msgId}`,
        over.direction ?? 'OUTBOUND',
        over.status ?? 'QUEUED',
        over.attempts ?? 0,
        JSON.stringify(over.metadata ?? { clientMessageId: 'cm-1' }),
        over.ageSeconds ?? 0,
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



describeGolden('packet61-D inbox malformed-channel golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet61d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      poolMax: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet61d',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  const approved = {
    send: { actor: { kind: 'staff', userId: 'user-1' }, approvalState: 'approved' },
  };
  const held = {
    send: { actor: { kind: 'ai' }, approvalState: 'pending' },
  };
  const deferred = () => ({
    send: {
      actor: { kind: 'staff', userId: 'user-1' },
      approvalState: 'approved',
      nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
    },
  });
  const liveClaim = () => ({
    send: {
      actor: { kind: 'staff', userId: 'user-1' },
      approvalState: 'approved',
      claimOwner: 'node:live-owner',
      claimUntil: new Date(Date.now() + 60_000).toISOString(),
    },
  });

  it('malformed-channel + cross-tenant rows excluded from sweep relay + counts', async () => {
    await seed(TENANT_A, 'bad', { ageSeconds: 600, metadata: approved, channel: 'whatsapp' });
    await seed(TENANT_A, 'bad-exhausted', { ageSeconds: 600, attempts: 5, metadata: approved, channel: '' });
    await seed(TENANT_A, 'bad-held', { ageSeconds: 600, metadata: held, channel: 'SMS' });
    await seed(TENANT_A, 'normal', { ageSeconds: 600, metadata: approved });
    await seed(TENANT_A, 'normal-exhausted', { ageSeconds: 600, attempts: 5, metadata: approved });
    await seed(TENANT_A, 'normal-held', { ageSeconds: 600, metadata: held });
    // Cross-tenant conversationId (FK is id-only): the
    // conversation lives in TENANT_B, the QUEUED message
    // in TENANT_A — same NOT EXISTS fence.
    await seed(TENANT_B, 'xtenant-anchor', { ageSeconds: 600, metadata: approved });
    await seed(TENANT_A, 'xtenant', {
      ageSeconds: 600,
      metadata: approved,
      conversationId: 'conv-xtenant-anchor',
    });
    expect((await repo.stuckQueued(TENANT_A)).map((r) => r.id)).toEqual(['normal']);
    expect(await repo.stuckExhaustedCount(TENANT_A)).toBe(1);
    expect(await repo.stuckHeldApprovalCount(TENANT_A)).toBe(1);
    // Cross-tenant conversation is invisible to the claim.
    expect(
      (await repo.claimSend(TENANT_A, 'xtenant', 'node:p61-x')).outcome,
    ).toBe('not_found');
  });

  it('16 parallel claims on malformed-channel row -> 0 winners; normal -> 1', async () => {
    const badOutcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_A, 'bad', `node:p61-w${i}`),
      ),
    );
    expect(badOutcomes.filter((r) => r.outcome === 'claimed')).toHaveLength(0);
    expect(badOutcomes.filter((r) => r.outcome === 'not_queued')).toHaveLength(16);
    // No stamp write, no attempt burn.
    const badRow = await row(TENANT_A, 'bad');
    expect(badRow?.status).toBe('QUEUED');
    expect(badRow?.attempts).toBe(0);
    expect(
      (badRow?.metadata as { send?: { claimOwner?: string } })?.send
        ?.claimOwner,
    ).toBeUndefined();

    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_A, 'normal', `node:p61-n${i}`),
      ),
    );
    expect(outcomes.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(outcomes.filter((r) => r.outcome === 'already_claimed')).toHaveLength(15);
  });

  it('ownerless markFailed flips malformed held/deferred/exhausted + cross-tenant, refused under live claim', async () => {
    await seed(TENANT_B, 'bad-deferred', { ageSeconds: 600, metadata: deferred(), channel: 'garbage' });
    await seed(TENANT_B, 'bad-live', { ageSeconds: 600, metadata: liveClaim(), channel: 'WHATSAPP ' });
    await seed(TENANT_B, 'held-live-check', { ageSeconds: 600, metadata: held });
    // Malformed channel trumps held/deferred/exhausted.
    expect(await repo.failSend(TENANT_A, 'bad-held', null, 'bad channel', false)).toBe(true);
    expect(await repo.failSend(TENANT_B, 'bad-deferred', null, 'bad channel', false)).toBe(true);
    expect(await repo.failSend(TENANT_A, 'bad-exhausted', null, 'bad channel', false)).toBe(true);
    expect(await repo.failSend(TENANT_A, 'bad', null, 'bad channel', false)).toBe(true);
    expect(await repo.failSend(TENANT_A, 'xtenant', null, 'bad channel', false)).toBe(true);
    expect((await row(TENANT_A, 'bad'))?.status).toBe('FAILED');
    // Live claim still fences: the mid-send owner finalizes.
    expect(await repo.failSend(TENANT_B, 'bad-live', null, 'bad channel', false)).toBe(false);
    const completed = await repo.completeSend(
      TENANT_B, 'bad-live', 'node:live-owner', 'ext-1',
    );
    expect(completed?.status).toBe('SENT');
    // Canonical-channel held row still refused (Packet52-D).
    expect(await repo.failSend(TENANT_B, 'held-live-check', null, 'x', false)).toBe(false);
  });
});
