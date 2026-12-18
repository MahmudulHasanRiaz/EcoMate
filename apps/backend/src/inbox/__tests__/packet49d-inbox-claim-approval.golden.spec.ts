import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet49-D stamp-approval
 * claim gate (Node + standalone Go identical semantics,
 * flag OFF, Go 0 live traffic): the sweep held
 * pending/rejected stamps but claimSend claimed and sent
 * them (attemptSend has no approval gate; Go overwrote
 * the held stamp with the job's approved). Now claim
 * refuses held stamps: outcome 'held_approval', no stamp
 * write, no attempt burn, row stays QUEUED for a human
 * approval that flips the stamp + re-enqueues.
 *
 * Run: PACKET49D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet49d-inbox-claim-approval.golden --runInBand
 */
const describeGolden =
  process.env.PACKET49D_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_D = '44444444-4444-4444-8444-444444444444';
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
         "senderUserId", status, attempts, metadata, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'hello', 'user-1', $5, $6, $7::jsonb,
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

function stampOf(stored: Record<string, unknown> | undefined) {
  return (stored?.metadata as Record<string, unknown>).send as Record<
    string,
    unknown
  >;
}


describeGolden('packet49-D inbox claim-approval golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet49d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet49d',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('held stamps refuse claim: pending/rejected/malformed/other', async () => {
    const cases: Array<[string, unknown]> = [
      ['held-pending', { actor: { kind: 'ai' }, approvalState: 'pending' }],
      ['held-rejected', { actor: { kind: 'ai' }, approvalState: 'rejected' }],
      ['held-malformed', { approvalState: {} }],
      ['held-num', { approvalState: 123 }],
      ['held-other', { approvalState: 'needs-review' }],
    ];
    for (const [id, send] of cases) {
      await seed(TENANT_A, id, { ageSeconds: 900, metadata: { send } });
      const claimed = await repo.claimSend(TENANT_A, id, `node:p49-${id}`);
      expect(claimed.outcome).toBe('held_approval');
      const stored = await row(TENANT_A, id);
      // No stamp write, no attempt burn, still QUEUED.
      expect(stored?.status).toBe('QUEUED');
      expect(stored?.attempts).toBe(0);
      expect(stampOf(stored).claimOwner).toBeUndefined();
      expect(stampOf(stored).approvalState).toEqual(
        (send as Record<string, unknown>).approvalState,
      );
    }
    // Sweep agrees: none relayed, all counted held.
    expect(await repo.stuckQueued(TENANT_A)).toEqual([]);
    expect(await repo.stuckHeldApprovalCount(TENANT_A)).toBe(5);
  });

  it('approved/absent/null/empty stamps claim; 16 claims -> 1 winner', async () => {
    await seed(TENANT_B, 'ok-approved', {
      metadata: { send: { actor: { kind: 'ai' }, approvalState: 'approved' } },
    });
    await seed(TENANT_B, 'ok-absent', { metadata: { clientMessageId: 'x' } });
    await seed(TENANT_B, 'ok-null', {
      metadata: { send: { approvalState: null } },
    });
    await seed(TENANT_B, 'ok-empty', {
      metadata: { send: { approvalState: '' } },
    });
    for (const id of ['ok-approved', 'ok-absent', 'ok-null', 'ok-empty']) {
      const claimed = await repo.claimSend(TENANT_B, id, `node:p49-${id}`);
      expect(claimed.outcome).toBe('claimed');
      expect(stampOf(await row(TENANT_B, id)).approvalState).toBe('approved');
    }
    // Approved AI actor preserved, never forged staff.
    expect(stampOf(await row(TENANT_B, 'ok-approved')).actor).toEqual({
      kind: 'ai',
    });

    await seed(TENANT_C, 'race-approved', {
      metadata: { send: { approvalState: 'approved' } },
    });
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_C, 'race-approved', `node:p49-race-${i}`),
      ),
    );
    expect(outcomes.filter((o) => o.outcome === 'claimed')).toHaveLength(1);
    expect(
      outcomes.filter((o) => o.outcome === 'already_claimed'),
    ).toHaveLength(15);
  });

  it('16 claims on held row -> 0 winners; stamp flip releases', async () => {
    await seed(TENANT_D, 'race-held', {
      metadata: { send: { actor: { kind: 'ai' }, approvalState: 'pending' } },
    });
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_D, 'race-held', `node:p49-held-${i}`),
      ),
    );
    expect(outcomes.filter((o) => o.outcome === 'claimed')).toHaveLength(0);
    expect(
      outcomes.filter((o) => o.outcome === 'held_approval'),
    ).toHaveLength(16);
    expect(stampOf(await row(TENANT_D, 'race-held')).claimOwner).toBeUndefined();

    // Human approval flips the stamp (the authority), then
    // the re-enqueued job claims normally.
    await db.withTenant(TENANT_D, (tx) =>
      tx.query(
        `UPDATE "InboxMessage" m SET metadata = jsonb_set(
           m.metadata, '{send,approvalState}', '"approved"'::jsonb)
         WHERE m.tenant_id = $1 AND m.id = $2`,
        [TENANT_D, 'race-held'],
      ),
    );
    const claimed = await repo.claimSend(TENANT_D, 'race-held', 'node:p49-after');
    expect(claimed.outcome).toBe('claimed');
    const stamp = stampOf(await row(TENANT_D, 'race-held'));
    expect(stamp.approvalState).toBe('approved');
    expect(stamp.actor).toEqual({ kind: 'ai' });
    expect(stamp.claimOwner).toBe('node:p49-after');
  });
});
