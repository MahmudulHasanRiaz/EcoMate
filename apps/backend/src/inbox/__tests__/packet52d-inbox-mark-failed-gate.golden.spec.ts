import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet52-D ownerless-markFailed
 * gate (Node + standalone Go identical semantics, flag OFF,
 * Go 0 live traffic): claim/sweep refuse held-approval and
 * backoff-deferred rows (Packet46/49/51-D) but
 * failSend(owner=null) flipped them FAILED for a stale
 * exhausted BullMQ job, killing the human-approval /
 * delayed-retry path. Now OUTBOUND + APPROVAL_ELIGIBLE +
 * NOT_DEFERRED (identical predicates); exhausted still
 * flips, owner-fenced fail unchanged, 16-way markFailed
 * on held/deferred -> 0 applied, on exhausted -> 1.
 *
 * Run: PACKET52D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet52d-inbox-mark-failed-gate.golden --runInBand
 */
const describeGolden =
  process.env.PACKET52D_GOLDEN === '1' ? describe : describe.skip;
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


describeGolden('packet52-D inbox mark-failed gate golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet52d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet52d',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  const future = () => new Date(Date.now() + 60_000).toISOString();
  const past = () => new Date(Date.now() - 60_000).toISOString();

  it('held/deferred/malformed-approval/inbound refuse ownerless flip; stamp untouched', async () => {
    const nextAttemptAt = future();
    const cases: Array<[string, Record<string, unknown>, string?]> = [
      ['mf-held', { send: { actor: { kind: 'ai' }, approvalState: 'pending' } }],
      ['mf-rejected', { send: { approvalState: 'rejected' } }],
      [
        'mf-deferred',
        {
          send: {
            approvalState: 'approved',
            reason: 'provider 500',
            nextAttemptAt,
          },
        },
      ],
      // Present-but-malformed approval is held (Packet48-D).
      ['mf-malformed-approval', { send: { approvalState: {} } }],
      ['mf-inbound', { clientMessageId: 'cm-in' }, 'INBOUND'],
    ];
    for (const [id, metadata, direction] of cases) {
      await seed(TENANT_A, id, {
        attempts: 2,
        ageSeconds: 900,
        direction,
        metadata,
      });
      expect(
        await repo.failSend(TENANT_A, id, null, 'stale job', false),
      ).toBe(false);
      const stored = await row(TENANT_A, id);
      expect(stored?.status).toBe('QUEUED');
      expect(stored?.attempts).toBe(2);
      expect(stored?.lastError).toBeNull();
    }
    expect(stampOf(await row(TENANT_A, 'mf-deferred')).nextAttemptAt).toBe(
      nextAttemptAt,
    );
    // Sweep/claim agree the held+deferred rows are protected.
    expect(await repo.stuckHeldApprovalCount(TENANT_A)).toBe(3);
  });

  it('exhausted/eligible/past-deferred/malformed-deferral still flip; owner fence unchanged', async () => {
    await seed(TENANT_B, 'mf-exhausted', {
      attempts: 5,
      metadata: { send: { approvalState: 'approved', nextAttemptAt: past() } },
    });
    expect(
      await repo.failSend(TENANT_B, 'mf-exhausted', null, 'budget', false),
    ).toBe(true);
    expect((await row(TENANT_B, 'mf-exhausted'))?.status).toBe('FAILED');

    await seed(TENANT_B, 'mf-eligible', { attempts: 1 });
    expect(
      await repo.failSend(TENANT_B, 'mf-eligible', null, 'window', false),
    ).toBe(true);

    // Non-string nextAttemptAt is not a deferral (Packet48-D).
    await seed(TENANT_B, 'mf-bad-deferral', {
      attempts: 1,
      metadata: { send: { approvalState: 'approved', nextAttemptAt: 12345 } },
    });
    expect(
      await repo.failSend(TENANT_B, 'mf-bad-deferral', null, 'x', false),
    ).toBe(true);

    // Owner-fenced terminal fail: claiming worker already
    // passed every gate; unchanged by Packet52-D.
    await seed(TENANT_B, 'mf-owned', { attempts: 0 });
    const claimed = await repo.claimSend(TENANT_B, 'mf-owned', 'node:p52-owner');
    expect(claimed.outcome).toBe('claimed');
    expect(
      await repo.failSend(TENANT_B, 'mf-owned', null, 'stale', false),
    ).toBe(false); // live claim fence
    expect(
      await repo.failSend(TENANT_B, 'mf-owned', 'node:p52-owner', 'bad', true),
    ).toBe(true);
    expect((await row(TENANT_B, 'mf-owned'))?.attempts).toBe(1);
  });

  it('16 markFailed on held/deferred -> 0; 16 on exhausted -> 1', async () => {
    await seed(TENANT_C, 'race-held', {
      attempts: 1,
      metadata: { send: { approvalState: 'pending' } },
    });
    await seed(TENANT_C, 'race-deferred', {
      attempts: 2,
      metadata: {
        send: { approvalState: 'approved', nextAttemptAt: future() },
      },
    });
    await seed(TENANT_C, 'race-exhausted', { attempts: 5 });
    for (const id of ['race-held', 'race-deferred']) {
      const results = await Promise.all(
        Array.from({ length: 16 }, () =>
          repo.failSend(TENANT_C, id, null, 'stale job', false),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(0);
      expect((await row(TENANT_C, id))?.status).toBe('QUEUED');
    }
    const results = await Promise.all(
      Array.from({ length: 16 }, () =>
        repo.failSend(TENANT_C, 'race-exhausted', null, 'budget', false),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await row(TENANT_C, 'race-exhausted'))?.status).toBe('FAILED');
  });
});
