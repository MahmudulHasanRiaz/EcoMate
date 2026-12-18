import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet48-D malformed-stamp-SHAPE parity
 * (Node + standalone Go identical semantics, flag OFF,
 * Go 0 live traffic): non-object metadata.send/actor,
 * garbage parts, non-string claimOwner/approvalState/
 * nextAttemptAt. Malformed field = absent, except
 * present-but-malformed approvalState = held (never
 * forge approval). Pre-fix: Go stamp decode wedged the
 * claim forever, claimOwner=123 fenced as a live lease
 * in SQL, approvalState={} bypassed the held seam.
 *
 * Run: PACKET48D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet48d-inbox-stamp-shape.golden --runInBand
 */
const describeGolden =
  process.env.PACKET48D_GOLDEN === '1' ? describe : describe.skip;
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

describeGolden('packet48-D inbox stamp-shape golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet48d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet48d',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('sweep: malformed shape = absent, malformed approval = held', async () => {
    await seed(TENANT_A, 'send-garbage', {
      ageSeconds: 900,
      metadata: { send: 'garbage' },
    });
    // claimOwner=123 + valid future claimUntil: not a live
    // lease (pre-fix SQL ->> '123' fenced it until 2999).
    await seed(TENANT_A, 'owner-num', {
      ageSeconds: 850,
      metadata: {
        send: {
          approvalState: 'approved',
          claimOwner: 123,
          claimUntil: '2999-01-01T00:00:00.000Z',
        },
      },
    });
    // Present-but-malformed approval: held, never relayed
    // (pre-fix {} read as NULL = unstamped-eligible).
    await seed(TENANT_A, 'approval-obj', {
      ageSeconds: 800,
      metadata: { send: { approvalState: {} } },
    });
    await seed(TENANT_A, 'approval-num', {
      ageSeconds: 750,
      metadata: { send: { approvalState: 123 } },
    });
    await seed(TENANT_A, 'approval-null', {
      ageSeconds: 700,
      metadata: { send: { approvalState: null } },
    });
    // nextAttemptAt=12345: malformed, not a deferral
    // (pre-fix ->> '12345' is a far-future timestamptz).
    await seed(TENANT_A, 'defer-num', {
      ageSeconds: 650,
      metadata: {
        send: { approvalState: 'approved', nextAttemptAt: 12345 },
      },
    });
    await seed(TENANT_A, 'actor-junk', {
      ageSeconds: 600,
      metadata: {
        send: {
          approvalState: 'approved',
          actor: { kind: 7, userId: 9 },
        },
      },
    });
    await seed(TENANT_A, 'live-valid', {
      ageSeconds: 3600,
      metadata: {
        send: {
          approvalState: 'approved',
          claimOwner: 'node:live',
          // In-horizon live lease (Packet57-D horizon).
          claimUntil: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    });

    const stuck = await repo.stuckQueued(TENANT_A);
    expect(stuck.map((r) => r.id)).toEqual([
      'send-garbage',
      'owner-num',
      'approval-null',
      'defer-num',
      'actor-junk',
    ]);
    // Non-string actor fields project as absent.
    expect(stuck[4]).toMatchObject({ actorKind: '', actorUserId: null });
    expect(await repo.stuckHeldApprovalCount(TENANT_A)).toBe(2);
    expect(await repo.stuckExhaustedCount(TENANT_A)).toBe(0);

    // markFailed leg flips the numeric-owner row, still
    // fences the valid live lease.
    expect(
      await repo.failSend(TENANT_A, 'owner-num', null, 'dead stamp', false),
    ).toBe(true);
    expect(
      await repo.failSend(TENANT_A, 'live-valid', null, 'stale', false),
    ).toBe(false);
  });

  it('claim heals malformed stamp; 16 claims -> 1 winner', async () => {
    await seed(TENANT_B, 'send-array', {
      ageSeconds: 900,
      metadata: { send: [1, 2] },
    });
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_B, 'send-array', `node:p48-${i}`),
      ),
    );
    expect(outcomes.filter((o) => o.outcome === 'claimed')).toHaveLength(1);
    expect(
      outcomes.filter((o) => o.outcome === 'already_claimed'),
    ).toHaveLength(15);
    const stamp = stampOf(await row(TENANT_B, 'send-array'));
    expect(stamp.actor).toEqual({ kind: 'staff', userId: 'user-1' });
    expect(stamp.approvalState).toBe('approved');
    expect(stamp.parts).toBeUndefined();
    expect(
      Number.isFinite(Date.parse(stamp.claimUntil as string)),
    ).toBe(true);
  });

  it('claim sanitizes actor/approval/parts, keeps unknown keys', async () => {
    await seed(TENANT_B, 'parts-garbage', {
      metadata: {
        send: {
          actor: 'staff',
          // Packet49-D: malformed approval is held at claim
          // (see packet49d golden); shape sanitization here
          // uses an approved stamp.
          approvalState: 'approved',
          parts: [
            123,
            null,
            'text:0',
            { index: '1' },
            { index: 1, externalId: 5, key: 7 },
            { index: 2, externalId: 'e2', key: 'text:2' },
          ],
          futureField: { x: 1 },
        },
      },
    });
    const claimed = await repo.claimSend(
      TENANT_B,
      'parts-garbage',
      'node:p48-solo',
    );
    expect(claimed.outcome).toBe('claimed');
    const stamp = stampOf(await row(TENANT_B, 'parts-garbage'));
    expect(stamp.actor).toEqual({ kind: 'staff', userId: 'user-1' });
    expect(stamp.approvalState).toBe('approved');
    expect(stamp.parts).toEqual([
      'text:0',
      { index: 1, externalId: '' },
      { index: 2, externalId: 'e2', key: 'text:2' },
    ]);
    expect(stamp.futureField).toEqual({ x: 1 });

    const done = await repo.completeSend(
      TENANT_B,
      'parts-garbage',
      'node:p48-solo',
      'ext-final',
    );
    expect(done?.status).toBe('SENT');
    expect(stampOf(await row(TENANT_B, 'parts-garbage')).outcome).toBe(
      'sent',
    );
  });

  it('claim on array metadata stamps an object, completes', async () => {
    await seed(TENANT_B, 'metadata-array', { metadata: [1, 2] });
    const claimed = await repo.claimSend(
      TENANT_B,
      'metadata-array',
      'node:p48-meta',
    );
    expect(claimed.outcome).toBe('claimed');
    const stored = await row(TENANT_B, 'metadata-array');
    expect(Array.isArray(stored?.metadata)).toBe(false);
    expect(stampOf(stored).claimOwner).toBe('node:p48-meta');
    const done = await repo.completeSend(
      TENANT_B,
      'metadata-array',
      'node:p48-meta',
      'ext-meta',
    );
    expect(done?.status).toBe('SENT');
  });
});
