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
  process.env.PACKET59D_GOLDEN === '1' ? describe : describe.skip;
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



describeGolden('packet59-D inbox malformed-createdAt golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet59d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet59d',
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
  // ~1899: epoch age > 2^31s, the ::int overflow poison.
  const ANCIENT_AGE = 4_000_000_000;

  it('ancient + far-future createdAt sweepable, age saturated; skew/fresh excluded', async () => {
    await seed(TENANT_A, 'ancient', { ageSeconds: ANCIENT_AGE, metadata: approved });
    await seed(TENANT_A, 'future', { ageSeconds: -86_400, metadata: approved });
    await seed(TENANT_A, 'normal', { ageSeconds: 600, metadata: approved });
    await seed(TENANT_A, 'skew', { ageSeconds: -120, metadata: approved });
    await seed(TENANT_A, 'fresh', { ageSeconds: 60, metadata: approved });
    await seed(TENANT_A, 'future-exhausted', { ageSeconds: -86_400, attempts: 5, metadata: approved });
    await seed(TENANT_A, 'future-held', { ageSeconds: -86_400, metadata: held });
    await seed(TENANT_A, 'skew-exhausted', { ageSeconds: -120, attempts: 5, metadata: approved });
    await seed(TENANT_A, 'ancient-exhausted', { ageSeconds: ANCIENT_AGE, attempts: 5, metadata: approved });
    const rows = await repo.stuckQueued(TENANT_A);
    // Far-future malformed first (never starved behind the
    // bounded batch), then oldest-first as before.
    expect(rows.map((r) => r.id)).toEqual(['future', 'ancient', 'normal']);
    expect(rows[0].ageSeconds).toBe(0);
    expect(rows[1].ageSeconds).toBe(2_147_483_647);
    expect(rows[2].ageSeconds).toBeGreaterThanOrEqual(600);
    expect(rows[2].ageSeconds).toBeLessThan(660);
    // future-exhausted + ancient-exhausted; skew-exhausted
    // is in-horizon clock skew, not yet stuck/counted.
    expect(await repo.stuckExhaustedCount(TENANT_A)).toBe(2);
    expect(await repo.stuckHeldApprovalCount(TENANT_A)).toBe(1);
  });

  it('16 parallel claims on future and ancient rows -> 1 winner each', async () => {
    for (const id of ['future', 'ancient']) {
      const outcomes = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          repo.claimSend(TENANT_A, id, `node:p59-w${i}`),
        ),
      );
      expect(outcomes.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
      expect(outcomes.filter((r) => r.outcome === 'already_claimed')).toHaveLength(15);
      // Live lease still fences ownerless markFailed.
      expect(await repo.failSend(TENANT_A, id, null, 'exhausted', false)).toBe(false);
    }
    // Sweep after claim: both leased rows leave the batch,
    // normal remains — no overflow, no wedge.
    expect((await repo.stuckQueued(TENANT_A)).map((r) => r.id)).toEqual(['normal']);
  });
});
