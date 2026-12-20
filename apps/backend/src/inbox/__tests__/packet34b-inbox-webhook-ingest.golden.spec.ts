import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxWebhookDrizzleRepository } from '../inbox-webhook-drizzle.repository';

/**
 * Golden embedded-PG proof, packet34-B 'inbox.webhook-ingest'
 * + 'inbox.reaction-record' (DEC-22, flags OFF in prod):
 * ingest whole-tx (ledger/heal/echo/quote/duplicate race),
 * auto-reply dedupe+cooldown concurrency, status-rank
 * conditional update, watermarks monotonic, edit jsonb-merge
 * preserving claim stamp, reaction upsert, tenant isolation
 * on every leg. No D1-D8 leg (sweep/SENDING/parts/lease).
 *
 * Run: PACKET34B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet34b-inbox-webhook-ingest.golden --runInBand
 */
const describeGolden =
  process.env.PACKET34B_GOLDEN === '1' ? describe : describe.skip;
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
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "connectionId", "externalThreadId"));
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
CREATE TABLE "InboxWebhookEvent" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "provider" TEXT NOT NULL, "eventId" TEXT NOT NULL, "payload" JSONB NOT NULL,
  "processedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "provider", "eventId"));
CREATE TABLE "InboxAutoReplyRule" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "triggerKeywords" TEXT[] NOT NULL DEFAULT '{}',
  "replyBody" TEXT NOT NULL, "channel" TEXT,
  "isEnabled" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "InboxMessageReaction" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "messageId" TEXT NOT NULL REFERENCES "InboxMessage"("id") ON DELETE CASCADE,
  "actorType" TEXT NOT NULL, "actorKey" TEXT NOT NULL, "actorUserId" TEXT,
  "emoji" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "messageId", "actorKey"));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['InboxConversation','InboxMessage','InboxWebhookEvent','InboxAutoReplyRule','InboxMessageReaction'] LOOP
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
let repo: InboxWebhookDrizzleRepository;

async function q(tenantId: string, sql: string, params: unknown[] = []) {
  return db.withTenant(tenantId, (tx) => tx.query(sql, params));
}
async function convRow(tenantId: string, id: string) {
  const rows = await q(
    tenantId,
    `SELECT * FROM "InboxConversation" WHERE tenant_id=$1 AND id=$2`,
    [tenantId, id],
  );
  return rows[0] as Record<string, unknown> | undefined;
}
async function msgCount(tenantId: string, convId: string) {
  const rows = await q(
    tenantId,
    `SELECT count(*)::int AS n FROM "InboxMessage" WHERE tenant_id=$1 AND "conversationId"=$2`,
    [tenantId, convId],
  );
  return Number((rows[0] as { n: unknown }).n);
}
function ingest(over: Record<string, unknown> = {}) {
  return {
    channel: 'WHATSAPP',
    connectionId: 'conn-1',
    externalThreadId: 'thread-1',
    externalMessageId: 'ext-1',
    body: 'hello price?',
    customerName: 'Karim',
    customerPhone: null,
    providerEventId: 'evt-1',
    metadata: {},
    replyToExternalMessageId: null,
    direction: 'INBOUND' as const,
    preview: 'hello price?',
    providerTimestamp: null,
    ...over,
  };
}

describeGolden('packet34-B inbox webhook-ingest golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet34b] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet34b',
    };
    db = new DatabaseService({ config });
    repo = new InboxWebhookDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('ingest: ledger+conversation+message atomic, unread/preview, metadata null when empty', async () => {
    const msg = await repo.ingestInboundTx(TENANT_A, ingest());
    expect(msg?.status).toBe('RECEIVED');
    expect(msg?.metadata).toBeNull();
    const conv = await convRow(TENANT_A, msg!.conversationId);
    expect(conv?.unreadCount).toBe(1);
    expect(conv?.customerName).toBe('Karim');
    expect(conv?.lastMessagePreview).toBe('hello price?');
    const ledger = await q(
      TENANT_A,
      `SELECT * FROM "InboxWebhookEvent" WHERE tenant_id=$1 AND "eventId"='evt-1'`,
      [TENANT_A],
    );
    expect(ledger).toHaveLength(1);
  });

  it('ingest duplicate: same event returns null, unread/messages unchanged', async () => {
    const dup = await repo.ingestInboundTx(TENANT_A, ingest());
    expect(dup).toBeNull();
    const convs = await q(
      TENANT_A,
      `SELECT id, "unreadCount" FROM "InboxConversation" WHERE tenant_id=$1 AND "externalThreadId"='thread-1'`,
      [TENANT_A],
    );
    expect((convs[0] as { unreadCount: number }).unreadCount).toBe(1);
    expect(await msgCount(TENANT_A, (convs[0] as { id: string }).id)).toBe(1);
  });

  it('ingest heal: ledger without message stores message, no second ledger', async () => {
    await q(
      TENANT_A,
      `INSERT INTO "InboxWebhookEvent" (tenant_id,id,provider,"eventId",payload)
       VALUES ($1,'ledger-heal','WHATSAPP','evt-heal','{}'::jsonb)`,
      [TENANT_A],
    );
    const msg = await repo.ingestInboundTx(
      TENANT_A,
      ingest({ externalMessageId: 'ext-heal', providerEventId: 'evt-heal', body: 'healed', preview: 'healed' }),
    );
    expect(msg?.body).toBe('healed');
    const ledger = await q(
      TENANT_A,
      `SELECT id FROM "InboxWebhookEvent" WHERE tenant_id=$1 AND "eventId"='evt-heal'`,
      [TENANT_A],
    );
    expect(ledger).toHaveLength(1);
  });

  it('ingest concurrent duplicate: exactly one stored, unread +1 once', async () => {
    const input = ingest({
      externalThreadId: 'thread-race',
      externalMessageId: 'ext-race',
      providerEventId: 'evt-race',
      body: 'race',
      preview: 'race',
    });
    const results = await Promise.allSettled([
      repo.ingestInboundTx(TENANT_A, input),
      repo.ingestInboundTx(TENANT_A, input),
    ]);
    const stored = results.filter(
      (r) => r.status === 'fulfilled' && r.value !== null,
    );
    expect(stored).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect((r.reason as { code?: string }).code).toBe('P2002');
      }
    }
    const convs = await q(
      TENANT_A,
      `SELECT id, "unreadCount" FROM "InboxConversation" WHERE tenant_id=$1 AND "externalThreadId"='thread-race'`,
      [TENANT_A],
    );
    expect((convs[0] as { unreadCount: number }).unreadCount).toBe(1);
    expect(await msgCount(TENANT_A, (convs[0] as { id: string }).id)).toBe(1);
  });

  it('ingest unique external under new event: P2002, ledger+unread rolled back', async () => {
    await expect(
      repo.ingestInboundTx(
        TENANT_A,
        ingest({ providerEventId: 'evt-other', body: 'again', preview: 'again' }),
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
    const ledger = await q(
      TENANT_A,
      `SELECT id FROM "InboxWebhookEvent" WHERE tenant_id=$1 AND "eventId"='evt-other'`,
      [TENANT_A],
    );
    expect(ledger).toHaveLength(0);
  });

  it('ingest echo claim: QUEUED staff row claimed, no new row, stamp merged', async () => {
    const convs = await q(
      TENANT_A,
      `SELECT id FROM "InboxConversation" WHERE tenant_id=$1 AND "externalThreadId"='thread-1'`,
      [TENANT_A],
    );
    const convId = (convs[0] as { id: string }).id;
    await q(
      TENANT_A,
      `INSERT INTO "InboxMessage" (tenant_id,id,"conversationId",direction,body,"senderUserId",status,metadata)
       VALUES ($1,'staff-1',$2,'OUTBOUND','Photo','user-1','QUEUED',$3::jsonb)`,
      [TENANT_A, convId, JSON.stringify({ clientMessageId: 'cm-1', attachment: { kind: 'photo' } })],
    );
    const before = await msgCount(TENANT_A, convId);
    const claimed = await repo.ingestInboundTx(
      TENANT_A,
      ingest({
        externalMessageId: 'ext-echo',
        providerEventId: 'evt-echo',
        body: '[image]',
        preview: '[image]',
        direction: 'OUTBOUND',
        metadata: { echo: true, attachment: { kind: 'photo' } },
      }),
    );
    expect(claimed?.id).toBe('staff-1');
    expect(claimed?.status).toBe('SENT');
    expect(claimed?.externalMessageId).toBe('ext-echo');
    expect(
      (claimed?.metadata as Record<string, unknown>).echoExternalMessageId,
    ).toBe('ext-echo');
    expect(
      (claimed?.metadata as Record<string, unknown>).clientMessageId,
    ).toBe('cm-1');
    expect(await msgCount(TENANT_A, convId)).toBe(before);
  });

  it('ingest quote resolve: snapshot from target, label Store for outbound target', async () => {
    const msg = await repo.ingestInboundTx(
      TENANT_A,
      ingest({
        externalMessageId: 'ext-quote',
        providerEventId: 'evt-quote',
        body: 'yes that one',
        preview: 'yes that one',
        replyToExternalMessageId: 'ext-echo',
      }),
    );
    expect(msg?.replyToMessageId).toBe('staff-1');
    expect(msg?.quotedBody).toBe('Photo');
    expect(msg?.quotedDirection).toBe('OUTBOUND');
    expect(msg?.quotedSenderLabel).toBe('Store');
  });

  it('status rank: forward only, FAILED supersede parity, lastError, cross-tenant no-op', async () => {
    const rank: Record<string, number> = {
      QUEUED: 0, SENT: 1, DELIVERED: 2, READ: 3, FAILED: 4, RECEIVED: 0, RECORDED: 0,
    };
    const allowed = (mapped: string) =>
      Object.keys(rank).filter((s) => rank[s] <= rank[mapped] || s === 'FAILED');
    // staff-1 is SENT/ext-echo
    const read = await repo.applyStatusRank(TENANT_A, 'ext-echo', 'READ', allowed('READ'));
    expect(read?.status).toBe('READ');
    const stale = await repo.applyStatusRank(TENANT_A, 'ext-echo', 'DELIVERED', allowed('DELIVERED'));
    expect(stale).toBeNull();
    const cross = await repo.applyStatusRank(TENANT_B, 'ext-echo', 'FAILED', allowed('FAILED'), 'x');
    expect(cross).toBeNull();
    const failed = await repo.applyStatusRank(TENANT_A, 'ext-echo', 'FAILED', allowed('FAILED'), 'boom');
    expect(failed?.status).toBe('FAILED');
    expect(failed?.lastError).toBe('boom');
    const resurrect = await repo.applyStatusRank(TENANT_A, 'ext-echo', 'SENT', allowed('SENT'));
    expect(resurrect?.status).toBe('SENT');
    expect(resurrect?.lastError).toBe('boom'); // no error arg = untouched
  });

  it('watermarks: read monotonic + bulk flip bounds, delivery SENT only, cross-tenant null', async () => {
    const convs = await q(
      TENANT_A,
      `SELECT id FROM "InboxConversation" WHERE tenant_id=$1 AND "externalThreadId"='thread-1'`,
      [TENANT_A],
    );
    const convId = (convs[0] as { id: string }).id;
    await q(
      TENANT_A,
      `INSERT INTO "InboxMessage" (tenant_id,id,"conversationId",direction,body,status,"createdAt","updatedAt")
       VALUES ($1,'wm-sent',$2,'OUTBOUND','a','SENT','2026-12-17 10:00:00','2026-12-17 10:00:00'),
              ($1,'wm-queued',$2,'OUTBOUND','b','QUEUED','2026-12-17 10:00:00','2026-12-17 10:00:00'),
              ($1,'wm-late',$2,'OUTBOUND','c','SENT','2026-12-17 12:00:00','2026-12-17 12:00:00')`,
      [TENANT_A, convId],
    );
    const through = new Date('2026-12-17T11:00:00.000Z');
    const res = await repo.readWatermark(TENANT_A, {
      connectionId: 'conn-1',
      externalThreadId: 'thread-1',
      watermark: through,
    });
    expect(res?.conversationId).toBe(convId);
    const rows = await q(
      TENANT_A,
      `SELECT id,status FROM "InboxMessage" WHERE tenant_id=$1 AND id LIKE 'wm-%' ORDER BY id`,
      [TENANT_A],
    ) as Array<{ id: string; status: string }>;
    expect(rows).toEqual([
      { id: 'wm-late', status: 'SENT' },
      { id: 'wm-queued', status: 'QUEUED' },
      { id: 'wm-sent', status: 'READ' },
    ]);
    // Older watermark must not regress customerReadThroughAt.
    await repo.readWatermark(TENANT_A, {
      connectionId: 'conn-1',
      externalThreadId: 'thread-1',
      watermark: new Date('2026-12-17T09:00:00.000Z'),
    });
    const conv = await convRow(TENANT_A, convId);
    expect(
      new Date(conv!.customerReadThroughAt as string).toISOString(),
    ).toBe('2026-12-17T11:00:00.000Z');
    const cross = await repo.readWatermark(TENANT_B, {
      connectionId: 'conn-1',
      externalThreadId: 'thread-1',
      watermark: through,
    });
    expect(cross).toBeNull();
    const del = await repo.deliveryWatermark(TENANT_A, {
      connectionId: 'conn-1',
      externalThreadId: 'thread-1',
      watermark: new Date('2026-12-17T13:00:00.000Z'),
    });
    expect(del?.conversationId).toBe(convId);
    const late = await q(
      TENANT_A,
      `SELECT status FROM "InboxMessage" WHERE tenant_id=$1 AND id='wm-late'`,
      [TENANT_A],
    );
    expect((late[0] as { status: string }).status).toBe('DELIVERED');
  });

  it('edit merge preserves claim stamp; delete clears body; cross-tenant null', async () => {
    await q(
      TENANT_A,
      `UPDATE "InboxMessage" SET metadata=$3::jsonb WHERE tenant_id=$1 AND id=$2`,
      [
        TENANT_A,
        'wm-late',
        JSON.stringify({ send: { claimOwner: 'node:x' }, clientMessageId: 'cm-9' }),
      ],
    );
    await q(
      TENANT_A,
      `UPDATE "InboxMessage" SET "externalMessageId"='ext-edit' WHERE tenant_id=$1 AND id='wm-late'`,
      [TENANT_A],
    );
    const edited = await repo.messageEdit(TENANT_A, 'ext-edit', { body: 'edited body' });
    expect(edited?.body).toBe('edited body');
    expect(edited?.editedAt).toBeInstanceOf(Date);
    const meta = edited?.metadata as Record<string, unknown>;
    expect((meta.send as Record<string, unknown>).claimOwner).toBe('node:x');
    expect(meta.edited).toBe(true);
    const cross = await repo.messageEdit(TENANT_B, 'ext-edit', { deleted: true });
    expect(cross).toBeNull();
    const deleted = await repo.messageEdit(TENANT_A, 'ext-edit', { deleted: true });
    expect(deleted?.body).toBe('');
    expect(deleted?.deletedAt).toBeInstanceOf(Date);
  });

  it('auto-reply: match creates QUEUED + preview, dedupe, cooldown, concurrent one', async () => {
    await q(
      TENANT_A,
      `INSERT INTO "InboxAutoReplyRule" (tenant_id,id,name,"triggerKeywords","replyBody",channel,"isEnabled")
       VALUES ($1,'rule-1','price',ARRAY['price'],'Price is 500',NULL,true)`,
      [TENANT_A],
    );
    const convs = await q(
      TENANT_A,
      `SELECT id FROM "InboxConversation" WHERE tenant_id=$1 AND "externalThreadId"='thread-1'`,
      [TENANT_A],
    );
    const convId = (convs[0] as { id: string }).id;
    const input = {
      conversationId: convId,
      channel: 'WHATSAPP',
      body: 'what is the PRICE?',
      inboundMessageId: 'in-1',
    };
    const [r1, r2] = await Promise.all([
      repo.autoReplyTx(TENANT_A, input),
      repo.autoReplyTx(TENANT_A, input),
    ]);
    const created = [r1, r2].filter(Boolean);
    expect(created).toHaveLength(1);
    expect(created[0]?.status).toBe('QUEUED');
    expect(created[0]?.message.body).toBe('Price is 500');
    const conv = await convRow(TENANT_A, convId);
    expect(conv?.lastMessagePreview).toBe('Price is 500');
    // Same inbound again: dedupe. Different inbound <1h: cooldown.
    expect(await repo.autoReplyTx(TENANT_A, input)).toBeNull();
    expect(
      await repo.autoReplyTx(TENANT_A, { ...input, inboundMessageId: 'in-2' }),
    ).toBeNull();
    // No keyword: null. Cross-tenant conversation: P2025, no leak.
    expect(
      await repo.autoReplyTx(TENANT_A, { ...input, body: 'hello', inboundMessageId: 'in-3' }),
    ).toBeNull();
    await expect(repo.autoReplyTx(TENANT_B, input)).rejects.toMatchObject({
      code: 'P2025',
    });
  });

  it('reaction: upsert, actorType-mismatch pinned, delete, cross-tenant isolation', async () => {
    const target = await repo.reactionTarget(TENANT_A, 'ext-1');
    expect(target?.id).toBeTruthy();
    expect(await repo.reactionTarget(TENANT_B, 'ext-1')).toBeNull();
    await repo.recordReaction(TENANT_A, {
      messageId: target!.id,
      actorType: 'CUSTOMER',
      actorKey: 'cust-1',
      emoji: '❤️',
    });
    await repo.recordReaction(TENANT_A, {
      messageId: target!.id,
      actorType: 'CUSTOMER',
      actorKey: 'cust-1',
      emoji: '👍',
    });
    let rows = await q(
      TENANT_A,
      `SELECT emoji,"actorType" FROM "InboxMessageReaction" WHERE tenant_id=$1 AND "messageId"=$2`,
      [TENANT_A, target!.id],
    ) as Array<{ emoji: string; actorType: string }>;
    expect(rows).toEqual([{ emoji: '👍', actorType: 'CUSTOMER' }]);
    // Same actorKey, different actorType: upsert updates (Prisma P2002s).
    await repo.recordReaction(TENANT_A, {
      messageId: target!.id,
      actorType: 'STAFF',
      actorKey: 'cust-1',
      actorUserId: 'user-1',
      emoji: '🙏',
    });
    rows = await q(
      TENANT_A,
      `SELECT emoji,"actorType" FROM "InboxMessageReaction" WHERE tenant_id=$1 AND "messageId"=$2`,
      [TENANT_A, target!.id],
    ) as Array<{ emoji: string; actorType: string }>;
    expect(rows).toEqual([{ emoji: '🙏', actorType: 'STAFF' }]);
    await repo.recordReaction(TENANT_A, {
      messageId: target!.id,
      actorType: 'STAFF',
      actorKey: 'cust-1',
      emoji: '',
    });
    rows = await q(
      TENANT_A,
      `SELECT emoji,"actorType" FROM "InboxMessageReaction" WHERE tenant_id=$1 AND "messageId"=$2`,
      [TENANT_A, target!.id],
    ) as Array<{ emoji: string; actorType: string }>;
    expect(rows).toHaveLength(0);
  });

  it('tenant isolation: same external/event ids independent in tenant B', async () => {
    const msg = await repo.ingestInboundTx(TENANT_B, ingest());
    expect(msg?.status).toBe('RECEIVED');
    const a = await q(
      TENANT_A,
      `SELECT count(*)::int AS n FROM "InboxMessage" WHERE tenant_id=$1 AND "externalMessageId"='ext-1'`,
      [TENANT_A],
    );
    expect(Number((a[0] as { n: unknown }).n)).toBe(1);
  });
});
