import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxThreadMutateDrizzleRepository } from '../inbox-thread-mutate-drizzle.repository';

/**
 * Golden embedded-PG proof, packet35-C 'inbox.thread-mutate'
 * (DEC-22, flag OFF in prod): staff/visitor edit+delete
 * atomic with preview, guard races, visitorMarkRead bounded
 * + monotonic, scalar reads, assign/markSeen/profile-name
 * stamps, website ensure/start, profile-picture jsonb
 * merge + entity logo mirror, tenant isolation on every
 * leg. No D1-D8 leg (sweep/SENDING/parts/lease), no
 * provider/token column selected.
 *
 * Run: PACKET35C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet35c-inbox-thread-mutate.golden --runInBand
 */
const describeGolden =
  process.env.PACKET35C_GOLDEN === '1' ? describe : describe.skip;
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
CREATE TABLE "SalesChannelEntity" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "channel" TEXT NOT NULL, "platform" TEXT, "name" TEXT NOT NULL,
  "username" TEXT, "link" TEXT, "phone" TEXT, "address" TEXT,
  "note" TEXT, "logoUrl" TEXT, "icon" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "sortOrder" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "InboxChannelConnection" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "channel" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'NOT_CONFIGURED',
  "externalAccountId" TEXT, "displayName" TEXT, "salesChannelEntityId" TEXT,
  "credentialRef" TEXT, "accessTokenEnc" TEXT, "refreshTokenEnc" TEXT,
  "tokenExpiresAt" TIMESTAMP(3), "scopes" TEXT[] NOT NULL DEFAULT '{}',
  "metadata" JSONB, "lastError" TEXT, "connectedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "channel", "externalAccountId"));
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
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['SalesChannelEntity','InboxChannelConnection','InboxConversation','InboxMessage'] LOOP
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
let repo: InboxThreadMutateDrizzleRepository;

async function q(tenantId: string, sql: string, params: unknown[] = []) {
  return db.withTenant(tenantId, (tx) => tx.query(sql, params));
}
async function seedConv(
  tenantId: string,
  id: string,
  over: Record<string, unknown> = {},
) {
  await q(
    tenantId,
    `INSERT INTO "InboxConversation" AS c (tenant_id, id, "connectionId", channel,
       "externalThreadId", "customerName", status, "unreadCount",
       "lastMessagePreview", "customerReadThroughAt", "createdAt", "updatedAt")
     VALUES ($1,$2,'conn-1',$3,$4,$5,'OPEN',$6,$7,$8,
       '2026-12-17T00:00:00Z'::timestamptz AT TIME ZONE 'UTC',
       '2026-12-17T00:00:00Z'::timestamptz AT TIME ZONE 'UTC')
     RETURNING c.id`,
    [
      tenantId,
      id,
      over.channel ?? 'WEBSITE',
      over.externalThreadId ?? `thread-${id}`,
      over.customerName ?? 'Karim',
      over.unreadCount ?? 0,
      over.lastMessagePreview ?? 'old preview',
      over.customerReadThroughAt ?? null,
    ],
  );
}
async function seedMsg(
  tenantId: string,
  id: string,
  convId: string,
  over: Record<string, unknown> = {},
) {
  await q(
    tenantId,
    `INSERT INTO "InboxMessage" AS m (tenant_id, id, "conversationId", direction,
       body, "senderUserId", status, metadata, "deletedAt", "createdAt", "updatedAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,
       ($10::timestamptz AT TIME ZONE 'UTC'),
       ($10::timestamptz AT TIME ZONE 'UTC'))
     RETURNING m.id`,
    [
      tenantId,
      id,
      convId,
      over.direction ?? 'OUTBOUND',
      over.body ?? 'hello',
      over.senderUserId ?? 'user-1',
      over.status ?? 'SENT',
      over.metadata ? JSON.stringify(over.metadata) : null,
      over.deletedAt ?? null,
      over.createdAt ?? '2026-12-17T01:00:00Z',
    ],
  );
}
async function convField(tenantId: string, id: string, field: string) {
  const rows = await q(
    tenantId,
    `SELECT c."${field}" AS v FROM "InboxConversation" c WHERE c.tenant_id=$1 AND c.id=$2`,
    [tenantId, id],
  );
  return rows[0]?.v;
}
async function msgField(tenantId: string, id: string, field: string) {
  const rows = await q(
    tenantId,
    `SELECT m."${field}" AS v FROM "InboxMessage" m WHERE m.tenant_id=$1 AND m.id=$2`,
    [tenantId, id],
  );
  return rows[0]?.v;
}

describeGolden('packet35-C inbox thread-mutate golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet35c] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet35c',
    };
    db = new DatabaseService({ config });
    repo = new InboxThreadMutateDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('staff edit: body+editedAt+preview atomic; non-latest edit keeps preview', async () => {
    await seedConv(TENANT_A, 'conv-edit');
    await seedMsg(TENANT_A, 'msg-old', 'conv-edit', {
      body: 'first',
      createdAt: '2026-12-17T01:00:00Z',
    });
    await seedMsg(TENANT_A, 'msg-new', 'conv-edit', {
      body: 'second',
      createdAt: '2026-12-17T02:00:00Z',
    });
    const edited = await repo.mutateMessage(TENANT_A, {
      conversationId: 'conv-edit',
      messageId: 'msg-new',
      kind: 'edit',
      body: 'second edited',
      preview: 'second edited',
      authorGuard: { kind: 'staff', userId: 'user-1' },
    });
    expect(edited.body).toBe('second edited');
    expect(edited.editedAt).toBeInstanceOf(Date);
    expect(await convField(TENANT_A, 'conv-edit', 'lastMessagePreview')).toBe(
      'second edited',
    );
    await repo.mutateMessage(TENANT_A, {
      conversationId: 'conv-edit',
      messageId: 'msg-old',
      kind: 'edit',
      body: 'first edited',
      preview: 'first edited',
      authorGuard: { kind: 'staff', userId: 'user-1' },
    });
    expect(await convField(TENANT_A, 'conv-edit', 'lastMessagePreview')).toBe(
      'second edited',
    );
  });

  it('staff delete: tombstone + preview; wrong author / inbound / deleted race P2025', async () => {
    await seedConv(TENANT_A, 'conv-del');
    await seedMsg(TENANT_A, 'msg-del', 'conv-del', { body: 'bye' });
    await seedMsg(TENANT_A, 'msg-in', 'conv-del', {
      direction: 'INBOUND',
      senderUserId: null,
      body: 'customer',
      createdAt: '2026-12-17T03:00:00Z',
    });
    await expect(
      repo.mutateMessage(TENANT_A, {
        conversationId: 'conv-del',
        messageId: 'msg-del',
        kind: 'delete',
        body: '',
        preview: 'Message deleted',
        authorGuard: { kind: 'staff', userId: 'other-user' },
      }),
    ).rejects.toMatchObject({ code: 'P2025' });
    await expect(
      repo.mutateMessage(TENANT_A, {
        conversationId: 'conv-del',
        messageId: 'msg-in',
        kind: 'delete',
        body: '',
        preview: 'Message deleted',
        authorGuard: { kind: 'staff', userId: 'user-1' },
      }),
    ).rejects.toMatchObject({ code: 'P2025' });
    const deleted = await repo.mutateMessage(TENANT_A, {
      conversationId: 'conv-del',
      messageId: 'msg-del',
      kind: 'delete',
      body: '',
      preview: 'Message deleted',
      authorGuard: { kind: 'staff', userId: 'user-1' },
    });
    expect(deleted.body).toBe('');
    expect(deleted.deletedAt).toBeInstanceOf(Date);
    // msg-in is latest, so preview is untouched.
    expect(await convField(TENANT_A, 'conv-del', 'lastMessagePreview')).toBe(
      'old preview',
    );
    await expect(
      repo.mutateMessage(TENANT_A, {
        conversationId: 'conv-del',
        messageId: 'msg-del',
        kind: 'edit',
        body: 'zombie',
        preview: 'zombie',
        authorGuard: { kind: 'staff', userId: 'user-1' },
      }),
    ).rejects.toMatchObject({ code: 'P2025' });
    expect(await msgField(TENANT_A, 'msg-del', 'body')).toBe('');
  });

  it('visitor edit/delete: INBOUND only, preview follows latest', async () => {
    await seedConv(TENANT_A, 'conv-vis');
    await seedMsg(TENANT_A, 'msg-vis', 'conv-vis', {
      direction: 'INBOUND',
      senderUserId: null,
      body: 'price?',
      status: 'RECEIVED',
    });
    await seedMsg(TENANT_A, 'msg-staff', 'conv-vis', {
      body: 'staff reply',
      createdAt: '2026-12-17T00:30:00Z',
    });
    await expect(
      repo.mutateMessage(TENANT_A, {
        conversationId: 'conv-vis',
        messageId: 'msg-staff',
        kind: 'edit',
        body: 'hacked',
        preview: 'hacked',
        authorGuard: { kind: 'visitor' },
      }),
    ).rejects.toMatchObject({ code: 'P2025' });
    const edited = await repo.mutateMessage(TENANT_A, {
      conversationId: 'conv-vis',
      messageId: 'msg-vis',
      kind: 'edit',
      body: 'price please?',
      preview: 'price please?',
      authorGuard: { kind: 'visitor' },
    });
    expect(edited.body).toBe('price please?');
    expect(await convField(TENANT_A, 'conv-vis', 'lastMessagePreview')).toBe(
      'price please?',
    );
    await repo.mutateMessage(TENANT_A, {
      conversationId: 'conv-vis',
      messageId: 'msg-vis',
      kind: 'delete',
      body: '',
      preview: 'Message deleted',
      authorGuard: { kind: 'visitor' },
    });
    expect(await convField(TENANT_A, 'conv-vis', 'lastMessagePreview')).toBe(
      'Message deleted',
    );
  });

  it('cross-tenant mutate/read/mark-read are invisible (P2025/null/404)', async () => {
    await expect(
      repo.mutateMessage(TENANT_B, {
        conversationId: 'conv-vis',
        messageId: 'msg-vis',
        kind: 'edit',
        body: 'x',
        preview: 'x',
        authorGuard: { kind: 'visitor' },
      }),
    ).rejects.toMatchObject({ code: 'P2025' });
    expect(await repo.conversationScalar(TENANT_B, 'conv-vis')).toBeNull();
    expect(
      await repo.visitorReactTarget(TENANT_B, 'conv-vis', 'msg-vis'),
    ).toBeNull();
    await expect(repo.visitorMarkRead(TENANT_B, 'conv-vis')).rejects.toThrow(
      'Conversation not found',
    );
    expect(await msgField(TENANT_A, 'msg-vis', 'body')).toBe('');
  });

  it('visitorMarkRead: bounded flip, monotonic watermark, cursor returned', async () => {
    await seedConv(TENANT_A, 'conv-read', {
      customerReadThroughAt: '2026-12-17T05:00:00Z',
    });
    await seedMsg(TENANT_A, 'msg-r1', 'conv-read', {
      status: 'SENT',
      createdAt: '2026-12-17T01:00:00Z',
    });
    await seedMsg(TENANT_A, 'msg-r2', 'conv-read', {
      status: 'DELIVERED',
      createdAt: '2026-12-17T02:00:00Z',
    });
    await seedMsg(TENANT_A, 'msg-r3', 'conv-read', {
      direction: 'INBOUND',
      senderUserId: null,
      status: 'RECEIVED',
      createdAt: '2026-12-17T03:00:00Z',
    });
    const latest = await repo.visitorMarkRead(TENANT_A, 'conv-read');
    expect(latest?.id).toBe('msg-r2');
    expect(await msgField(TENANT_A, 'msg-r1', 'status')).toBe('READ');
    expect(await msgField(TENANT_A, 'msg-r2', 'status')).toBe('READ');
    expect(await msgField(TENANT_A, 'msg-r3', 'status')).toBe('RECEIVED');
    const watermark = await convField(
      TENANT_A,
      'conv-read',
      'customerReadThroughAt',
    );
    // Monotonic: existing 05:00 wins over latest outbound 02:00.
    expect(new Date(watermark as string).toISOString()).toBe(
      '2026-12-17T05:00:00.000Z',
    );
    // No outbound at all: cursor null, watermark stamped now-ish.
    await seedConv(TENANT_A, 'conv-read-empty');
    expect(await repo.visitorMarkRead(TENANT_A, 'conv-read-empty')).toBeNull();
    expect(
      await convField(TENANT_A, 'conv-read-empty', 'customerReadThroughAt'),
    ).not.toBeNull();
  });

  it('scalar reads + assign/markSeen/name stamps tenant-scoped', async () => {
    const conv = await repo.conversationScalar(TENANT_A, 'conv-read', 'WEBSITE');
    expect(conv?.customerName).toBe('Karim');
    expect(
      await repo.conversationScalar(TENANT_A, 'conv-read', 'WHATSAPP'),
    ).toBeNull();
    const target = await repo.visitorReactTarget(TENANT_A, 'conv-read', 'msg-r1');
    expect(target?.direction).toBe('OUTBOUND');
    await repo.assignConversation(TENANT_A, 'conv-read', 'user-9');
    expect(await convField(TENANT_A, 'conv-read', 'assignedToUserId')).toBe(
      'user-9',
    );
    await repo.assignConversation(TENANT_A, 'conv-read', null);
    expect(
      await convField(TENANT_A, 'conv-read', 'assignedToUserId'),
    ).toBeNull();
    await q(
      TENANT_A,
      `UPDATE "InboxConversation" AS c SET "unreadCount"=7 WHERE c.tenant_id=$1 AND c.id=$2 RETURNING c.id`,
      [TENANT_A, 'conv-read'],
    );
    await repo.markSeenWrite(
      TENANT_A,
      'conv-read',
      new Date('2026-12-17T06:00:00Z'),
    );
    expect(await convField(TENANT_A, 'conv-read', 'unreadCount')).toBe(0);
    expect(
      new Date(
        (await convField(TENANT_A, 'conv-read', 'staffReadThroughAt')) as string,
      ).toISOString(),
    ).toBe('2026-12-17T06:00:00.000Z');
    expect(
      await repo.updateCustomerName(TENANT_A, 'conv-read', 'Karim Uddin'),
    ).toBe('Karim Uddin');
    await expect(
      repo.assignConversation(TENANT_B, 'conv-read', 'user-x'),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('ensureWebsiteConnection: create once, existing DISCONNECTED never flipped', async () => {
    const first = await repo.ensureWebsiteConnection(TENANT_A);
    expect(first.status).toBe('CONNECTED');
    expect(first.externalAccountId).toBe('website');
    await q(
      TENANT_A,
      `UPDATE "InboxChannelConnection" AS conn SET status='DISCONNECTED',
         "updatedAt"='2026-12-17T00:00:00Z'::timestamptz AT TIME ZONE 'UTC'
       WHERE conn.tenant_id=$1 AND conn.id=$2 RETURNING conn.id`,
      [TENANT_A, first.id],
    );
    const again = await repo.ensureWebsiteConnection(TENANT_A);
    expect(again.id).toBe(first.id);
    expect(again.status).toBe('DISCONNECTED');
    expect(again.updatedAt.toISOString()).toBe('2026-12-17T00:00:00.000Z');
    const other = await repo.ensureWebsiteConnection(TENANT_B);
    expect(other.id).not.toBe(first.id);
    expect(other.status).toBe('CONNECTED');
  });

  it('createVisitorConversation: OPEN row with identity fields', async () => {
    const conn = await repo.ensureWebsiteConnection(TENANT_A);
    const conv = await repo.createVisitorConversation(TENANT_A, {
      connectionId: conn.id,
      externalThreadId: 'visitor-uuid-1',
      customerId: null,
      customerName: 'Rahim',
      customerPhone: '+8801700000000',
    });
    expect(conv.channel).toBe('WEBSITE');
    expect(conv.status).toBe('OPEN');
    expect(conv.unreadCount).toBe(0);
    expect(conv.customerName).toBe('Rahim');
    expect(await repo.conversationScalar(TENANT_B, conv.id)).toBeNull();
  });

  it('profile picture: jsonb merge preserves other keys; logo mirror conditional', async () => {
    await q(
      TENANT_A,
      `INSERT INTO "InboxChannelConnection" AS conn (tenant_id, id, channel, status,
         "externalAccountId", metadata, "accessTokenEnc", "createdAt", "updatedAt")
       VALUES ($1,'conn-fb','MESSENGER','CONNECTED','page-1',
         '{"pageId":"page-1","profilePictureUrl":"https://cdn/old.png"}'::jsonb,
         'secret-sentinel', ${`'2026-12-17T00:00:00Z'::timestamptz AT TIME ZONE 'UTC'`},
         ${`'2026-12-17T00:00:00Z'::timestamptz AT TIME ZONE 'UTC'`})
       RETURNING conn.id`,
      [TENANT_A],
    );
    await repo.stampProfilePicture(
      TENANT_A,
      'conn-fb',
      'https://cdn/new.png',
      '2026-12-17T07:00:00.000Z',
    );
    const metaRows = await q(
      TENANT_A,
      `SELECT conn.metadata AS v FROM "InboxChannelConnection" conn WHERE conn.tenant_id=$1 AND conn.id=$2`,
      [TENANT_A, 'conn-fb'],
    );
    expect(metaRows[0].v).toEqual({
      pageId: 'page-1',
      profilePictureUrl: 'https://cdn/new.png',
      profilePictureFetchedAt: '2026-12-17T07:00:00.000Z',
    });
    await expect(
      repo.stampProfilePicture(TENANT_B, 'conn-fb', 'https://x', 't'),
    ).rejects.toMatchObject({ code: 'P2025' });

    await q(
      TENANT_A,
      `INSERT INTO "SalesChannelEntity" AS e (tenant_id, id, channel, name, "logoUrl", "createdAt", "updatedAt")
       VALUES ($1,'ent-1','MESSAGING','Page','https://cdn/old.png',
         '2026-12-17T00:00:00Z'::timestamptz AT TIME ZONE 'UTC',
         '2026-12-17T00:00:00Z'::timestamptz AT TIME ZONE 'UTC'),
              ($1,'ent-2','MESSAGING','Manual','https://cdn/manual.png',
         '2026-12-17T00:00:00Z'::timestamptz AT TIME ZONE 'UTC',
         '2026-12-17T00:00:00Z'::timestamptz AT TIME ZONE 'UTC')
       RETURNING e.id`,
      [TENANT_A],
    );
    expect(
      await repo.applyEntityLogo(
        TENANT_A,
        'ent-1',
        'https://cdn/new.png',
        'https://cdn/old.png',
      ),
    ).toBe(1);
    expect(
      await repo.applyEntityLogo(
        TENANT_A,
        'ent-2',
        'https://cdn/new.png',
        'https://cdn/old.png',
      ),
    ).toBe(0);
    const logoRows = await q(
      TENANT_A,
      `SELECT e.id, e."logoUrl" AS v FROM "SalesChannelEntity" e WHERE e.tenant_id=$1 ORDER BY e.id`,
      [TENANT_A],
    );
    expect(logoRows.map((r) => r.v)).toEqual([
      'https://cdn/new.png',
      'https://cdn/manual.png',
    ]);
    expect(
      await repo.applyEntityLogo(TENANT_B, 'ent-1', 'https://evil', null),
    ).toBe(0);
  });
});
