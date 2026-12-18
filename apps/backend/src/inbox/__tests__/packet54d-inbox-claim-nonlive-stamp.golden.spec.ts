import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet54-D non-live claim
 * stamp fence (Node + standalone Go identical semantics,
 * flag OFF, Go 0 live traffic): LIVE_CLAIM only
 * recognizes a non-empty string claimOwner with a future
 * claimUntil, but claimSend stamped whatever it was
 * handed — an empty/non-string owner or a
 * non-positive/non-finite leaseSeconds won a claim its
 * own fence could not see, so 16 parallel copies all won
 * and all sent to the provider. The empty owner also
 * matched the ledger fence against a seeded/corrupt
 * claimOwner='' stamp. Now: empty/non-string owner
 * throws (no stamp, no attempt burn), a
 * non-positive/non-finite lease clamps to the D1 120s
 * default (claim + part-progress extension), and the
 * ledger fence requires a non-empty stored owner. A
 * seeded claimOwner='' stamp stays claimable.
 *
 * Run: PACKET54D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet54d-inbox-claim-nonlive-stamp.golden --runInBand
 */
const describeGolden =
  process.env.PACKET54D_GOLDEN === '1' ? describe : describe.skip;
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


describeGolden('packet54-D inbox claim non-live stamp fence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet54d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet54d',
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
  const liveStamp = (claimOwner: string, claimUntil: string) => ({
    send: {
      actor: { kind: 'staff', userId: 'user-1' },
      approvalState: 'approved',
      claimOwner,
      claimUntil,
    },
  });

  it('empty/non-string owner throws; row untouched, then valid claim wins', async () => {
    await seed(TENANT_A, 'empty-owner', { attempts: 1, ageSeconds: 900 });
    await expect(repo.claimSend(TENANT_A, 'empty-owner', '')).rejects.toThrow(
      'non-empty string',
    );
    await expect(
      repo.claimSend(TENANT_A, 'empty-owner', 123 as never),
    ).rejects.toThrow('non-empty string');
    const stored = await row(TENANT_A, 'empty-owner');
    expect(stored?.status).toBe('QUEUED');
    expect(stored?.attempts).toBe(1);
    expect(
      (stored?.metadata as Record<string, unknown>).send,
    ).toBeUndefined();
    expect(
      (await repo.claimSend(TENANT_A, 'empty-owner', 'node:p54')).outcome,
    ).toBe('claimed');
  });

  it('non-positive/non-finite lease clamps to D1 120s; second claim fenced', async () => {
    for (const [id, lease] of [
      ['lease-zero', 0],
      ['lease-negative', -1],
      ['lease-nan', Number.NaN],
      ['lease-inf', Number.POSITIVE_INFINITY],
    ] as const) {
      await seed(TENANT_B, id, { attempts: 0 });
      const before = Date.now();
      expect((await repo.claimSend(TENANT_B, id, 'node:p54', lease)).outcome).toBe(
        'claimed',
      );
      const until = Date.parse(String(stampOf(await row(TENANT_B, id)).claimUntil));
      expect(until - before).toBeGreaterThan(100_000);
      expect(until - before).toBeLessThan(140_000);
      // The stamped lease is live: a duplicate is fenced
      // (pre-fix it also claimed the born-expired lease).
      expect((await repo.claimSend(TENANT_B, id, 'node:other')).outcome).toBe(
        'already_claimed',
      );
    }
    // Part-progress extension clamps identically: a 0s
    // extension must not kill the live lease mid-send.
    await seed(TENANT_B, 'lease-extend', { attempts: 0 });
    expect(
      (await repo.claimSend(TENANT_B, 'lease-extend', 'node:p54', 30)).outcome,
    ).toBe('claimed');
    const before = Date.now();
    expect(
      await repo.recordPartProgress(
        TENANT_B,
        'lease-extend',
        'node:p54',
        [{ index: 0, externalId: 'e0', key: 'text:0' }],
        'e0',
        0,
      ),
    ).toBe(true);
    const until = Date.parse(
      String(stampOf(await row(TENANT_B, 'lease-extend')).claimUntil),
    );
    expect(until - before).toBeGreaterThan(100_000);
    expect(until - before).toBeLessThan(140_000);
  });

  it("empty owner cannot finalize a seeded claimOwner='' stamp; valid claim still wins", async () => {
    await seed(TENANT_C, 'seeded-empty', {
      attempts: 1,
      ageSeconds: 900,
      metadata: liveStamp('', future()),
    });
    // Sweepable/claimable (not a live lease) but no ledger
    // leg may act under the empty owner it never claimed.
    expect(
      await repo.recordPartProgress(TENANT_C, 'seeded-empty', '', [], null),
    ).toBe(false);
    expect(await repo.completeSend(TENANT_C, 'seeded-empty', '', 'ext-x')).toBeNull();
    expect(await repo.failSend(TENANT_C, 'seeded-empty', '', 'x', true)).toBe(false);
    expect(await repo.releaseForRetry(TENANT_C, 'seeded-empty', '', 'x')).toBe(false);
    const stored = await row(TENANT_C, 'seeded-empty');
    expect(stored?.status).toBe('QUEUED');
    expect(stored?.attempts).toBe(1);
    expect(stampOf(stored).claimOwner).toBe('');
    expect(
      (await repo.claimSend(TENANT_C, 'seeded-empty', 'node:p54')).outcome,
    ).toBe('claimed');
    const sent = await repo.completeSend(TENANT_C, 'seeded-empty', 'node:p54', 'ext-1');
    expect(sent?.status).toBe('SENT');
  });

  it('16 parallel empty-owner claims -> 0 winners; 16 zero-lease -> 1 winner', async () => {
    await seed(TENANT_C, 'race-empty', { attempts: 1 });
    const empty = await Promise.allSettled(
      Array.from({ length: 16 }, () => repo.claimSend(TENANT_C, 'race-empty', '')),
    );
    expect(empty.filter((r) => r.status === 'rejected')).toHaveLength(16);
    expect((await row(TENANT_C, 'race-empty'))?.attempts).toBe(1);
    expect(
      ((await row(TENANT_C, 'race-empty'))?.metadata as Record<string, unknown>)
        .send,
    ).toBeUndefined();

    await seed(TENANT_C, 'race-zero-lease', { attempts: 1 });
    const zero = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_C, 'race-zero-lease', `node:p54-w${i}`, 0),
      ),
    );
    expect(zero.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(zero.filter((r) => r.outcome === 'already_claimed')).toHaveLength(15);
    expect((await row(TENANT_C, 'race-zero-lease'))?.attempts).toBe(1);
  });
});
