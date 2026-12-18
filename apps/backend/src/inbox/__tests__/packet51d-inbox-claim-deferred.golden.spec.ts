import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet51-D deferred-backoff
 * claim gate (Node + standalone Go identical semantics,
 * flag OFF, Go 0 live traffic): the sweep excluded rows
 * deferred by a future metadata.send.nextAttemptAt
 * (Packet46-D Go backoff stamp, D8) but claimSend claimed
 * it for a stray/duplicate/early job, deleted the stamp
 * and burned a provider attempt before backoff expiry.
 * Now claim refuses 'deferred' (DB clock), no stamp write,
 * no attempt burn; past/malformed/non-string stamps claim
 * as before, 16-way race on an eligible row -> 1 winner,
 * 16 on a deferred row -> 0 winners.
 *
 * Run: PACKET51D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet51d-inbox-claim-deferred.golden --runInBand
 */
const describeGolden =
  process.env.PACKET51D_GOLDEN === '1' ? describe : describe.skip;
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


describeGolden('packet51-D inbox claim-deferred golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet51d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet51d',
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
  const deferredStamp = (nextAttemptAt: unknown) => ({
    send: {
      actor: { kind: 'staff', userId: 'user-1' },
      approvalState: 'approved',
      reason: 'provider 500',
      nextAttemptAt,
    },
  });

  it('future nextAttemptAt refuses claim: stamp/attempts untouched, sweep agrees', async () => {
    const nextAttemptAt = future();
    await seed(TENANT_A, 'deferred-1', {
      attempts: 2,
      ageSeconds: 900,
      metadata: deferredStamp(nextAttemptAt),
    });
    const claimed = await repo.claimSend(TENANT_A, 'deferred-1', 'node:p51-early');
    expect(claimed.outcome).toBe('deferred');
    const stored = await row(TENANT_A, 'deferred-1');
    expect(stored?.status).toBe('QUEUED');
    expect(stored?.attempts).toBe(2);
    expect(stampOf(stored).claimOwner).toBeUndefined();
    expect(stampOf(stored).nextAttemptAt).toBe(nextAttemptAt);
    expect(stampOf(stored).reason).toBe('provider 500');
    // Sweep agrees: not relayed early, not held/exhausted.
    expect(await repo.stuckQueued(TENANT_A)).toEqual([]);
    expect(await repo.stuckHeldApprovalCount(TENANT_A)).toBe(0);
    expect(await repo.stuckExhaustedCount(TENANT_A)).toBe(0);
  });

  it('past/malformed/non-string nextAttemptAt claims; stamp clears it', async () => {
    const cases: Array<[string, unknown]> = [
      ['deferred-past', past()],
      ['deferred-garbage', 'not-a-time'],
      // 12345 ->> '12345' is a valid far-future timestamptz;
      // non-string is malformed, never a deferral (P48-D).
      ['deferred-number', 12345],
      ['deferred-empty', ''],
    ];
    for (const [id, nextAttemptAt] of cases) {
      await seed(TENANT_B, id, {
        attempts: 1,
        ageSeconds: 900,
        metadata: deferredStamp(nextAttemptAt),
      });
      const claimed = await repo.claimSend(TENANT_B, id, `node:p51-${id}`);
      expect(claimed.outcome).toBe('claimed');
      const stored = await row(TENANT_B, id);
      expect(stored?.attempts).toBe(1);
      expect(stampOf(stored).claimOwner).toBe(`node:p51-${id}`);
      expect(stampOf(stored).nextAttemptAt).toBeUndefined();
    }
  });

  it('gate precedence: held/exhausted/live-lease beat deferred', async () => {
    await seed(TENANT_C, 'deferred-held', {
      attempts: 1,
      metadata: {
        send: { approvalState: 'pending', nextAttemptAt: future() },
      },
    });
    expect(
      (await repo.claimSend(TENANT_C, 'deferred-held', 'node:p51-held'))
        .outcome,
    ).toBe('held_approval');
    await seed(TENANT_C, 'deferred-exhausted', {
      attempts: 5,
      metadata: deferredStamp(future()),
    });
    expect(
      (await repo.claimSend(TENANT_C, 'deferred-exhausted', 'node:p51-exh'))
        .outcome,
    ).toBe('exhausted');
    await seed(TENANT_C, 'deferred-live', {
      attempts: 1,
      metadata: {
        send: {
          approvalState: 'approved',
          claimOwner: 'node:live-owner',
          claimUntil: future(),
          nextAttemptAt: future(),
        },
      },
    });
    expect(
      (await repo.claimSend(TENANT_C, 'deferred-live', 'node:p51-other'))
        .outcome,
    ).toBe('already_claimed');
  });

  it('16 claims on past-deferred row -> 1 winner; 16 on deferred -> 0', async () => {
    await seed(TENANT_B, 'race-past', {
      attempts: 2,
      metadata: deferredStamp(past()),
    });
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_B, 'race-past', `node:p51-race-${i}`),
      ),
    );
    expect(outcomes.filter((o) => o.outcome === 'claimed')).toHaveLength(1);
    expect(
      outcomes.filter((o) => o.outcome === 'already_claimed'),
    ).toHaveLength(15);
    expect((await row(TENANT_B, 'race-past'))?.attempts).toBe(2);

    await seed(TENANT_A, 'race-deferred', {
      attempts: 2,
      metadata: deferredStamp(future()),
    });
    const early = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_A, 'race-deferred', `node:p51-early-${i}`),
      ),
    );
    expect(early.filter((o) => o.outcome === 'claimed')).toHaveLength(0);
    expect(early.filter((o) => o.outcome === 'deferred')).toHaveLength(16);
    const stored = await row(TENANT_A, 'race-deferred');
    expect(stored?.attempts).toBe(2);
    expect(stampOf(stored).claimOwner).toBeUndefined();
  });
});
