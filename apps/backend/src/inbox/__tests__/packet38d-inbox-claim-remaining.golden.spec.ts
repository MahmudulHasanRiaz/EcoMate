import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet38-D remaining inbox
 * send-claim legs (Boss D1-D8 all A; 'inbox.claim-outbox'
 * flag OFF in prod): postMessage outbox creation whole-op
 * (message + conversation preview/first-response/assign in
 * one tx, rollback on cross-tenant conversation), client-
 * MessageId heal lookup oldest-match, sender-name attach,
 * and concurrency on the created QUEUED row (16 parallel
 * claims -> 1 winner; 8 parallel completes -> 1 SENT,
 * DB-clock stamp). No SENDING status (D5).
 *
 * Run: PACKET38D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet38d-inbox-claim-remaining.golden --runInBand
 */
const describeGolden =
  process.env.PACKET38D_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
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
CREATE TABLE "User" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['InboxConversation','InboxMessage','User'] LOOP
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

async function seedConv(tenantId: string, convId: string) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "InboxConversation" (tenant_id, id, "connectionId", channel,
         "externalThreadId", "customerName")
       VALUES ($1, $2, 'conn-1', 'WHATSAPP', 'thread-1', 'Customer One')
       ON CONFLICT (id) DO NOTHING`,
      [tenantId, convId],
    );
    await tx.query(
      `INSERT INTO "User" (tenant_id, id, "firstName", "lastName")
       VALUES ($1, 'user-1', 'Aya', 'Rahman') ON CONFLICT (id) DO NOTHING`,
      [tenantId],
    );
  });
}

async function convRow(tenantId: string, convId: string) {
  const rows = await db.withTenant(tenantId, (tx) =>
    tx.query(
      `SELECT * FROM "InboxConversation" WHERE tenant_id = $1 AND id = $2`,
      [tenantId, convId],
    ));
  return rows[0] as Record<string, unknown> | undefined;
}

async function msgCount(tenantId: string, convId: string) {
  const rows = await db.withTenant(tenantId, (tx) =>
    tx.query(
      `SELECT count(*)::int AS n FROM "InboxMessage"
       WHERE tenant_id = $1 AND "conversationId" = $2`,
      [tenantId, convId],
    ));
  return Number((rows[0] as { n: unknown }).n);
}

describeGolden('packet38-D inbox claim remaining golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    console.log(`[golden-packet38d] mode=${golden.mode} server=${golden.serverVersion}`);
    const owner = new Client({ connectionString: golden.ownerUrl });
    try { await owner.connect(); await owner.query(SCHEMA_SQL); }
    finally { await owner.end().catch(() => undefined); }
    const config: DatabaseConfig = {
      enabled: true, connectionString: golden.appUrl, poolMax: 16,
      idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000, lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet38d',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('outbox create: QUEUED row + preview/first-response/assign atomic; second keeps first/assign', async () => {
    await seedConv(TENANT_A, 'conv-create');
    const first = await repo.createPostMessage(TENANT_A, {
      conversationId: 'conv-create', direction: 'OUTBOUND', body: 'Hello',
      senderUserId: 'user-1', status: 'QUEUED',
      metadata: { clientMessageId: 'client-123' }, preview: 'Hello',
    });
    expect(first).toMatchObject({ status: 'QUEUED', direction: 'OUTBOUND' });
    const conv1 = await convRow(TENANT_A, 'conv-create');
    expect(conv1).toMatchObject({
      lastMessagePreview: 'Hello', assignedToUserId: 'user-1',
    });
    expect(conv1?.firstResponseAt).toBeTruthy();
    expect(conv1?.lastMessageAt).toBeTruthy();

    await repo.createPostMessage(TENANT_A, {
      conversationId: 'conv-create', direction: 'OUTBOUND', body: 'Again',
      senderUserId: 'user-2', status: 'QUEUED',
      metadata: { clientMessageId: 'client-124' }, preview: 'Again',
    });
    const conv2 = await convRow(TENANT_A, 'conv-create');
    expect(conv2).toMatchObject({
      lastMessagePreview: 'Again', assignedToUserId: 'user-1',
    });
    expect(String(conv2?.firstResponseAt)).toBe(String(conv1?.firstResponseAt));
    expect(await msgCount(TENANT_A, 'conv-create')).toBe(2);
  });

  it('note create: RECORDED, conversation preview untouched', async () => {
    await seedConv(TENANT_A, 'conv-note');
    const note = await repo.createPostMessage(TENANT_A, {
      conversationId: 'conv-note', direction: 'INTERNAL_NOTE', body: 'note',
      senderUserId: 'user-1', status: 'RECORDED', preview: 'note',
    });
    expect(note.status).toBe('RECORDED');
    expect((await convRow(TENANT_A, 'conv-note'))?.lastMessagePreview).toBeNull();
  });

  it('cross-tenant conversation: create rolls back, no orphan message', async () => {
    await seedConv(TENANT_B, 'conv-foreign');
    await expect(
      repo.createPostMessage(TENANT_A, {
        conversationId: 'conv-foreign', direction: 'OUTBOUND', body: 'x',
        senderUserId: 'user-1', status: 'QUEUED', preview: 'x',
      }),
    ).rejects.toThrow();
    expect(await msgCount(TENANT_A, 'conv-foreign')).toBe(0);
    expect(await msgCount(TENANT_B, 'conv-foreign')).toBe(0);
  });

  it('heal lookup: oldest clientMessageId match; cross-tenant null', async () => {
    await seedConv(TENANT_A, 'conv-heal');
    const a = await repo.createPostMessage(TENANT_A, {
      conversationId: 'conv-heal', direction: 'OUTBOUND', body: 'one',
      senderUserId: 'user-1', status: 'QUEUED',
      metadata: { clientMessageId: 'dup-12345' }, preview: 'one',
    });
    // Concurrent duplicate creates both land (no unique index
    // today — pinned); heal deterministically returns oldest.
    const dups = await Promise.all(
      Array.from({ length: 4 }, () =>
        repo.createPostMessage(TENANT_A, {
          conversationId: 'conv-heal', direction: 'OUTBOUND', body: 'dup',
          senderUserId: 'user-1', status: 'QUEUED',
          metadata: { clientMessageId: 'dup-12345' }, preview: 'dup',
        })),
    );
    expect(new Set(dups.map((d) => d.id)).size).toBe(4);
    const found = await repo.findByClientMessageId(TENANT_A, 'conv-heal', 'dup-12345');
    expect(found?.id).toBe(a.id);
    expect(await repo.findByClientMessageId(TENANT_B, 'conv-heal', 'dup-12345')).toBeNull();
    expect(await repo.findByClientMessageId(TENANT_A, 'conv-heal', 'nope-1234')).toBeNull();
  });

  it('sender names: staff, customer, fallback', async () => {
    await seedConv(TENANT_A, 'conv-names');
    const named = await repo.attachSenderNames(TENANT_A, [
      { conversationId: 'conv-names', direction: 'OUTBOUND', senderUserId: 'user-1' },
      { conversationId: 'conv-names', direction: 'INBOUND', senderUserId: null },
      { conversationId: 'conv-names', direction: 'OUTBOUND', senderUserId: 'ghost' },
    ]);
    expect(named.map((r) => [r.senderName, r.senderRole])).toEqual([
      ['Aya Rahman', null],
      ['Customer One', 'customer'],
      ['Staff', null],
    ]);
  });

  it('concurrency on created QUEUED row: 16 claims -> 1 winner; 8 completes -> 1 SENT, DB-clock stamp', async () => {
    await seedConv(TENANT_A, 'conv-race');
    const created = await repo.createPostMessage(TENANT_A, {
      conversationId: 'conv-race', direction: 'OUTBOUND', body: 'race',
      senderUserId: 'user-1', status: 'QUEUED',
      metadata: { clientMessageId: 'race-1234' }, preview: 'race',
    });
    const claims = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_A, created.id, `node:w${i}`)),
    );
    const winners = claims.filter((c) => c.outcome === 'claimed');
    expect(winners).toHaveLength(1);
    expect(claims.filter((c) => c.outcome === 'already_claimed')).toHaveLength(15);
    const owner = String(
      ((winners[0].message?.metadata as Record<string, unknown>)?.send as
        Record<string, unknown>)?.claimOwner,
    );
    const before = Date.now();
    const completes = await Promise.all(
      Array.from({ length: 8 }, () =>
        repo.completeSend(TENANT_A, created.id, owner, 'ext-race')),
    );
    expect(completes.filter(Boolean)).toHaveLength(1);
    const sent = completes.find(Boolean);
    expect(sent).toMatchObject({ status: 'SENT', attempts: 1, externalMessageId: 'ext-race' });
    const stamp = (sent?.metadata as Record<string, unknown>)?.send as Record<string, unknown>;
    expect(stamp.claimOwner).toBeNull();
    expect(stamp.outcome).toBe('sent');
    const updatedMs = Date.parse(String(stamp.updatedAt));
    expect(updatedMs).toBeGreaterThanOrEqual(before - 5_000);
    expect(updatedMs).toBeLessThanOrEqual(Date.now() + 5_000);
  });
});
