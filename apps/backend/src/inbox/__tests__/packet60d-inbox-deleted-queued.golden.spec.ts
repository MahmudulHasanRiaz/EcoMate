import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet59-D malformed-createdAt
 * sweep fence (Node + standalone Go identical semantics,
 * flag OFF, Go 0 live traffic): the D4 sweep keyed only on
 * createdAt < now-300s and cast extract(epoch ...)::int.
 * An ancient createdAt (corrupt/import/manual edit, e.g.
 * 1900) overflowed that cast and poisoned stuckQueued for
 * the whole tenant every tick (Packet47-D cast-poison
 * class) — no recoverable row relayed. A far-future
 * createdAt (app-clock skew/manual edit) never aged past
 * the stuck threshold and was counted nowhere — silent
 * QUEUED forever if its enqueue was lost (Packet57-D
 * horizon class). Canonical: createdAt beyond the 300s
 * horizon in the future is malformed in effect and
 * stuck-eligible (relay batch first, never starved
 * behind it), ageSeconds saturates to [0, 2^31-1], and
 * the exhausted/held counts use the identical predicate.
 * In-horizon future (clock skew) and normal rows behave
 * exactly as before; claim/markFailed are unchanged.
 *
 * Run: PACKET59D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet59d-inbox-created-at.golden --runInBand
 */
const describeGolden =
  process.env.PACKET60D_GOLDEN === '1' ? describe : describe.skip;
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
    deleted?: boolean;
  } = {},
) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "InboxConversation" (tenant_id, id, "connectionId", channel, "externalThreadId")
       VALUES ($1, $2, 'conn-1', 'WHATSAPP', 'thread-1')
       ON CONFLICT (id) DO NOTHING`,
      [tenantId, `conv-${msgId}`],
    );
    await tx.query(
      `INSERT INTO "InboxMessage" (tenant_id, id, "conversationId", direction, body,
         "senderUserId", status, attempts, metadata, "deletedAt", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $9, 'user-1', $5, $6, $7::jsonb,
         CASE WHEN $10 THEN (now() AT TIME ZONE 'UTC') END,
         (now() AT TIME ZONE 'UTC') - make_interval(secs => $8),
         (now() AT TIME ZONE 'UTC') - make_interval(secs => $8))`,
      [
        tenantId,
        msgId,
        `conv-${msgId}`,
        over.direction ?? 'OUTBOUND',
        over.status ?? 'QUEUED',
        over.attempts ?? 0,
        JSON.stringify(over.metadata ?? { clientMessageId: 'cm-1' }),
        over.ageSeconds ?? 0,
        over.deleted ? '' : 'hello',
        over.deleted ?? false,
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



describeGolden('packet60-D inbox soft-deleted QUEUED golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet60d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet60d',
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

  it('deleted rows excluded from sweep relay + exhausted/held counts', async () => {
    await seed(TENANT_A, 'deleted', { ageSeconds: 600, metadata: approved, deleted: true });
    await seed(TENANT_A, 'deleted-exhausted', { ageSeconds: 600, attempts: 5, metadata: approved, deleted: true });
    await seed(TENANT_A, 'deleted-held', { ageSeconds: 600, metadata: held, deleted: true });
    await seed(TENANT_A, 'normal', { ageSeconds: 600, metadata: approved });
    await seed(TENANT_A, 'normal-exhausted', { ageSeconds: 600, attempts: 5, metadata: approved });
    await seed(TENANT_A, 'normal-held', { ageSeconds: 600, metadata: held });
    expect((await repo.stuckQueued(TENANT_A)).map((r) => r.id)).toEqual(['normal']);
    expect(await repo.stuckExhaustedCount(TENANT_A)).toBe(1);
    expect(await repo.stuckHeldApprovalCount(TENANT_A)).toBe(1);
  });

  it('16 parallel claims on deleted row -> 0 winners; normal row -> 1 winner', async () => {
    const deletedOutcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_A, 'deleted', `node:p60-w${i}`),
      ),
    );
    expect(deletedOutcomes.filter((r) => r.outcome === 'claimed')).toHaveLength(0);
    expect(deletedOutcomes.filter((r) => r.outcome === 'not_queued')).toHaveLength(16);
    // No stamp write, no attempt burn on the tombstone.
    const deletedRow = await row(TENANT_A, 'deleted');
    expect(deletedRow?.status).toBe('QUEUED');
    expect(deletedRow?.attempts).toBe(0);
    expect(
      (deletedRow?.metadata as { send?: { claimOwner?: string } })?.send
        ?.claimOwner,
    ).toBeUndefined();

    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_A, 'normal', `node:p60-n${i}`),
      ),
    );
    expect(outcomes.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(outcomes.filter((r) => r.outcome === 'already_claimed')).toHaveLength(15);
  });

  it('ownerless markFailed flips deleted held/deferred/exhausted, refused under live claim', async () => {
    await seed(TENANT_B, 'deleted-deferred', { ageSeconds: 600, metadata: deferred(), deleted: true });
    await seed(TENANT_B, 'deleted-live', { ageSeconds: 600, metadata: liveClaim(), deleted: true });
    await seed(TENANT_B, 'held-live-check', { ageSeconds: 600, metadata: held });
    // Deleted trumps held/deferred/exhausted: terminal cleanup.
    expect(await repo.failSend(TENANT_A, 'deleted-held', null, 'deleted', false)).toBe(true);
    expect(await repo.failSend(TENANT_B, 'deleted-deferred', null, 'deleted', false)).toBe(true);
    expect(await repo.failSend(TENANT_A, 'deleted-exhausted', null, 'deleted', false)).toBe(true);
    expect(await repo.failSend(TENANT_A, 'deleted', null, 'deleted', false)).toBe(true);
    expect((await row(TENANT_A, 'deleted'))?.status).toBe('FAILED');
    // Live claim still fences: the mid-send owner finalizes.
    expect(await repo.failSend(TENANT_B, 'deleted-live', null, 'deleted', false)).toBe(false);
    // Owner-fenced complete unchanged (parts may be delivered).
    const completed = await repo.completeSend(
      TENANT_B, 'deleted-live', 'node:live-owner', 'ext-1',
    );
    expect(completed?.status).toBe('SENT');
    // Non-deleted held row still refused (Packet52-D unchanged).
    expect(await repo.failSend(TENANT_B, 'held-live-check', null, 'x', false)).toBe(false);
  });
});
