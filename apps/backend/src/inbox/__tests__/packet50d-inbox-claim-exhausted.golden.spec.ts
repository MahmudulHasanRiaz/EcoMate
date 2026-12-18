import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet50-D exhausted-budget
 * claim gate (Node + standalone Go identical semantics,
 * flag OFF, Go 0 live traffic): the sweep treated
 * attempts >= 5 QUEUED as exhausted alert-only (never a
 * second provider budget) but claimSend claimed it for a
 * stray/duplicate job (fresh BullMQ attemptsMade) and
 * burned a 6th+ attempt. Now claim refuses 'exhausted',
 * no stamp write, no attempt burn; attempts=4 (the 5th
 * send) still claims, 16-way race -> 1 winner.
 *
 * Run: PACKET50D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet50d-inbox-claim-exhausted.golden --runInBand
 */
const describeGolden =
  process.env.PACKET50D_GOLDEN === '1' ? describe : describe.skip;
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


describeGolden('packet50-D inbox claim-exhausted golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet50d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet50d',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('exhausted rows refuse claim: attempts 5 and 9, stamp untouched', async () => {
    for (const [id, attempts] of [
      ['exhausted-5', 5],
      ['exhausted-9', 9],
    ] as Array<[string, number]>) {
      await seed(TENANT_A, id, {
        attempts,
        ageSeconds: 900,
        metadata: {
          send: {
            actor: { kind: 'staff', userId: 'user-1' },
            approvalState: 'approved',
            reason: 'provider 500',
          },
        },
      });
      const claimed = await repo.claimSend(TENANT_A, id, `node:p50-${id}`);
      expect(claimed.outcome).toBe('exhausted');
      const stored = await row(TENANT_A, id);
      // No stamp write, no attempt burn, still QUEUED.
      expect(stored?.status).toBe('QUEUED');
      expect(stored?.attempts).toBe(attempts);
      expect(stampOf(stored).claimOwner).toBeUndefined();
      expect(stampOf(stored).reason).toBe('provider 500');
    }
    // Sweep agrees: none relayed, both counted exhausted.
    expect(await repo.stuckQueued(TENANT_A)).toEqual([]);
    expect(await repo.stuckExhaustedCount(TENANT_A)).toBe(2);
    // Terminal leg still flips an exhausted row (processor
    // markFailed parity), attempts not double-counted.
    expect(
      await repo.failSend(TENANT_A, 'exhausted-5', null, 'provider 500', false),
    ).toBe(true);
    const failed = await row(TENANT_A, 'exhausted-5');
    expect(failed?.status).toBe('FAILED');
    expect(failed?.attempts).toBe(5);
  });

  it('boundary attempts=4 claims; 16 claims -> 1 winner', async () => {
    await seed(TENANT_B, 'boundary-4', { attempts: 4, ageSeconds: 900 });
    // Sweep relays the boundary row (budget remaining).
    const stuck = await repo.stuckQueued(TENANT_B);
    expect(stuck.map((r) => r.id)).toEqual(['boundary-4']);
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_B, 'boundary-4', `node:p50-race-${i}`),
      ),
    );
    expect(outcomes.filter((o) => o.outcome === 'claimed')).toHaveLength(1);
    expect(
      outcomes.filter((o) => o.outcome === 'already_claimed'),
    ).toHaveLength(15);
    // Claim itself burns no attempt (5th send runs at 4).
    expect((await row(TENANT_B, 'boundary-4'))?.attempts).toBe(4);
  });

  it('16 claims on exhausted row -> 0 winners, all exhausted', async () => {
    await seed(TENANT_C, 'race-exhausted', {
      attempts: 5,
      metadata: { send: { approvalState: 'approved' } },
    });
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_C, 'race-exhausted', `node:p50-exhausted-${i}`),
      ),
    );
    expect(outcomes.filter((o) => o.outcome === 'claimed')).toHaveLength(0);
    expect(
      outcomes.filter((o) => o.outcome === 'exhausted'),
    ).toHaveLength(16);
    const stored = await row(TENANT_C, 'race-exhausted');
    expect(stored?.attempts).toBe(5);
    expect(stampOf(stored).claimOwner).toBeUndefined();
  });
});
