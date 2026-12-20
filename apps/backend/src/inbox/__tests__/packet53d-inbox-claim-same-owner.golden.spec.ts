import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet53-D same-owner
 * live-lease claim fence (Node + standalone Go identical
 * semantics, flag OFF, Go 0 live traffic): the live-lease
 * check exempted the SAME owner, so 16 parallel claims
 * under one owner string all won. Node mints a
 * per-attempt owner (node:<uuid>) so its duplicates read
 * as foreign, but the Go worker owner is process-wide —
 * a duplicate job copy on the same Go process re-claimed
 * its own live lease and both copies sent to the
 * provider. Now a live lease refuses every claim, same
 * owner included: 'already_claimed', no stamp write
 * (lease not extended), no attempt burn. Expiry/release
 * reclaim as before; lease renewal is recordPartProgress.
 *
 * Run: PACKET53D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet53d-inbox-claim-same-owner.golden --runInBand
 */
const describeGolden =
  process.env.PACKET53D_GOLDEN === '1' ? describe : describe.skip;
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


describeGolden('packet53-D inbox claim same-owner lease fence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet53d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet53d',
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

  it('live lease refuses same and foreign owner; stamp/attempts untouched', async () => {
    const claimUntil = future();
    await seed(TENANT_A, 'live-same', {
      attempts: 1,
      ageSeconds: 900,
      metadata: liveStamp('node:p53', claimUntil),
    });
    expect(
      (await repo.claimSend(TENANT_A, 'live-same', 'node:p53')).outcome,
    ).toBe('already_claimed');
    expect(
      (await repo.claimSend(TENANT_A, 'live-same', 'node:other')).outcome,
    ).toBe('already_claimed');
    const stored = await row(TENANT_A, 'live-same');
    expect(stored?.status).toBe('QUEUED');
    expect(stored?.attempts).toBe(1);
    // Lease not extended, stamp not rewritten.
    expect(stampOf(stored).claimOwner).toBe('node:p53');
    expect(stampOf(stored).claimUntil).toBe(claimUntil);
  });

  it('expired/malformed lease same-owner claims; release + part-progress renewal unchanged', async () => {
    await seed(TENANT_B, 'expired-same', {
      attempts: 1,
      metadata: liveStamp('node:p53', past()),
    });
    expect(
      (await repo.claimSend(TENANT_B, 'expired-same', 'node:p53')).outcome,
    ).toBe('claimed');

    // Malformed claimUntil is not a live lease (Packet47/48-D).
    await seed(TENANT_B, 'malformed-same', {
      attempts: 1,
      metadata: liveStamp('node:p53', 'not-a-time'),
    });
    expect(
      (await repo.claimSend(TENANT_B, 'malformed-same', 'node:p53')).outcome,
    ).toBe('claimed');

    // Release frees the row for the same owner's next
    // attempt; lease renewal is recordPartProgress (D1),
    // never re-claim.
    await seed(TENANT_B, 'renew', { attempts: 0 });
    expect((await repo.claimSend(TENANT_B, 'renew', 'node:p53', 30)).outcome).toBe(
      'claimed',
    );
    const until0 = Date.parse(
      String(stampOf(await row(TENANT_B, 'renew')).claimUntil),
    );
    expect(
      await repo.recordPartProgress(
        TENANT_B,
        'renew',
        'node:p53',
        [{ index: 0, externalId: 'e0', key: 'text:0' }],
        'e0',
      ),
    ).toBe(true);
    expect(
      Date.parse(String(stampOf(await row(TENANT_B, 'renew')).claimUntil)),
    ).toBeGreaterThan(until0 + 60_000);
    expect(await repo.releaseForRetry(TENANT_B, 'renew', 'node:p53', '429')).toBe(
      true,
    );
    expect((await repo.claimSend(TENANT_B, 'renew', 'node:p53')).outcome).toBe(
      'claimed',
    );
    const sent = await repo.completeSend(TENANT_B, 'renew', 'node:p53', 'ext-1');
    expect(sent?.status).toBe('SENT');
  });

  it('16 parallel same-owner claims -> 1 winner; 16 distinct -> 1 winner', async () => {
    await seed(TENANT_C, 'race-same', { attempts: 1 });
    const same = await Promise.all(
      Array.from({ length: 16 }, () =>
        repo.claimSend(TENANT_C, 'race-same', 'node:p53-race'),
      ),
    );
    expect(same.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(same.filter((r) => r.outcome === 'already_claimed')).toHaveLength(15);
    expect((await row(TENANT_C, 'race-same'))?.attempts).toBe(1);
    expect(stampOf(await row(TENANT_C, 'race-same')).claimOwner).toBe(
      'node:p53-race',
    );

    await seed(TENANT_C, 'race-distinct', { attempts: 1 });
    const distinct = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_C, 'race-distinct', `node:p53-w${i}`),
      ),
    );
    expect(distinct.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(
      distinct.filter((r) => r.outcome === 'already_claimed'),
    ).toHaveLength(15);
  });
});
