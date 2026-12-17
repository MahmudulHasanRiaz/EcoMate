import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxResidueDrizzleRepository } from '../inbox-residue-drizzle.repository';

/**
 * Golden embedded-PG proof, packet36-B 'inbox.residue-ops' +
 * 'inbox.media-retention' (DEC-22, flags OFF in prod):
 * startConversation find-or-create/reopen, link whole-op +
 * clash, heal stamp, guards, profile precedence, quote
 * snapshot/refusals, media expire/candidate/delete/r2,
 * tenant isolation on every leg. No D1-D8 leg, no
 * provider/token column selected. MEDIA_REFERENCED_SQL is
 * passed through verbatim (unit-asserted); its holder tables
 * are outside this fixture.
 *
 * Run: PACKET36B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet36b-inbox-residue.golden --runInBand
 */
const describeGolden =
  process.env.PACKET36B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TABLES = [
  'SalesChannelEntity',
  'InboxChannelConnection',
  'InboxConversation',
  'InboxMessage',
  'CustomerProfile',
  'CustomerPhone',
  'User',
  'Media',
  'SystemSetting',
];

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
CREATE TABLE "CustomerProfile" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "phone" TEXT NOT NULL, "email" TEXT, "name" TEXT NOT NULL,
  "dateOfBirth" TIMESTAMP(3), "company" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "phone"));
CREATE TABLE "CustomerPhone" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "customerProfileId" TEXT NOT NULL, "phone" TEXT NOT NULL,
  "source" TEXT NOT NULL DEFAULT 'secondary',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "phone"));
CREATE TABLE "User" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Media" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "filename" TEXT NOT NULL, "url" TEXT NOT NULL, "mimeType" TEXT NOT NULL,
  "size" INT NOT NULL, "folder" TEXT NOT NULL DEFAULT '',
  "uploadedBy" TEXT, "derivativeManifest" JSONB, "blurUrl" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "SystemSetting" (${TENANT_COL}, "key" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, "key"));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${TABLES.map((t) => `'${t}'`).join(',')}] LOOP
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
let repo: InboxResidueDrizzleRepository;

async function q(tenantId: string, sql: string, params: unknown[] = []) {
  return db.withTenant(tenantId, (tx) => tx.query(sql, params));
}

describeGolden('packet36-B inbox residue golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet36b] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet36b',
    };
    db = new DatabaseService({ config });
    repo = new InboxResidueDrizzleRepository(db);
    // Seeds: WhatsApp connection (A only), entity, profiles, user.
    await q(
      TENANT_A,
      `INSERT INTO "InboxChannelConnection" AS conn
         (tenant_id,id,channel,status,"externalAccountId","displayName","accessTokenEnc")
       VALUES ($1,'conn-wa','WHATSAPP','CONNECTED','wa-1','Shop WA','enc-secret')
       RETURNING conn.id`,
      [TENANT_A],
    );
    await q(
      TENANT_A,
      `INSERT INTO "SalesChannelEntity" AS e
         (tenant_id,id,channel,platform,name,"isActive")
       VALUES ($1,'ent-1','MESSAGING','WHATSAPP','Shop WA',true)
       RETURNING e.id`,
      [TENANT_A],
    );
    await q(
      TENANT_A,
      `INSERT INTO "User" AS u (tenant_id,id,"firstName","lastName")
       VALUES ($1,'user-1','Ayesha','Rahman') RETURNING u.id`,
      [TENANT_A],
    );
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('start: create, reopen+rename, no-connection and cross-tenant null', async () => {
    const created = await repo.startWhatsAppConversation(TENANT_A, {
      digits: '8801712345678',
      customerName: 'Karim',
      userId: 'user-1',
    });
    expect(created?.channel).toBe('WHATSAPP');
    expect(created?.customerPhone).toBe('+8801712345678');
    expect(created?.assignedToUserId).toBe('user-1');
    await q(
      TENANT_A,
      `UPDATE "InboxConversation" AS c SET status='RESOLVED'
       WHERE c.tenant_id=$1 AND c.id=$2 RETURNING c.id`,
      [TENANT_A, created!.id],
    );
    const reopened = await repo.startWhatsAppConversation(TENANT_A, {
      digits: '8801712345678',
      customerName: 'Karim Uddin',
      userId: 'user-1',
    });
    expect(reopened?.id).toBe(created!.id);
    expect(reopened?.status).toBe('OPEN');
    expect(reopened?.customerName).toBe('Karim Uddin');
    await expect(
      repo.startWhatsAppConversation(TENANT_A, {
        digits: '8801812345678',
        customerName: null,
        userId: null,
        connectionId: 'conn-missing',
      }),
    ).resolves.toBeNull();
    await expect(
      repo.startWhatsAppConversation(TENANT_B, {
        digits: '8801712345678',
        customerName: null,
        userId: null,
      }),
    ).resolves.toBeNull();
  });

  it('link: whole-op link, clash, platform mismatch, unlink', async () => {
    const hooks = {
      assertChannel: (c: string) => c,
      assertFeature: () => undefined,
      platformFor: () => 'WHATSAPP',
    };
    const linked = await repo.linkConnectionEntityWhole(
      TENANT_A,
      'conn-wa',
      'ent-1',
      hooks,
    );
    expect(linked.updated.salesChannelEntityId).toBe('ent-1');
    expect(
      (linked.updated.salesChannelEntity as { name: string }).name,
    ).toBe('Shop WA');
    expect(linked.updated).not.toHaveProperty('accessTokenEnc');
    await q(
      TENANT_A,
      `INSERT INTO "InboxChannelConnection" AS conn
         (tenant_id,id,channel,status,"externalAccountId")
       VALUES ($1,'conn-wa2','WHATSAPP','CONNECTED','wa-2')
       RETURNING conn.id`,
      [TENANT_A],
    );
    await expect(
      repo.linkConnectionEntityWhole(TENANT_A, 'conn-wa2', 'ent-1', hooks),
    ).rejects.toThrow(/already linked/);
    await expect(
      repo.linkConnectionEntityWhole(TENANT_A, 'conn-wa2', 'ent-1', {
        ...hooks,
        platformFor: () => 'FACEBOOK',
      }),
    ).rejects.toThrow(/not a FACEBOOK messaging entity/);
    await expect(
      repo.linkConnectionEntityWhole(TENANT_B, 'conn-wa', null, hooks),
    ).rejects.toThrow('Connection not found');
    const unlinked = await repo.linkConnectionEntityWhole(
      TENANT_A,
      'conn-wa',
      null,
      hooks,
    );
    expect(unlinked.updated.salesChannelEntityId).toBeNull();
  });

  it('heal stamp + guards + latestInbound, tenant-scoped', async () => {
    await repo.stampConnectionLastError(TENANT_A, 'conn-wa', 'boom');
    expect(await repo.connectionStatus(TENANT_A, 'conn-wa')).toEqual({
      status: 'CONNECTED',
    });
    expect(await repo.connectionStatus(TENANT_B, 'conn-wa')).toBeNull();
    await repo.stampConnectionLastError(TENANT_A, 'conn-wa', null);
    await expect(
      repo.stampConnectionLastError(TENANT_B, 'conn-wa', 'x'),
    ).rejects.toMatchObject({ code: 'P2025' });

    const conv = await repo.conversationGuard(
      TENANT_A,
      (await q(
        TENANT_A,
        `SELECT c.id FROM "InboxConversation" c WHERE c.tenant_id=$1 LIMIT 1`,
        [TENANT_A],
      ))[0].id as string,
    );
    expect(conv?.channel).toBe('WHATSAPP');
    expect(await repo.conversationGuard(TENANT_B, conv!.id)).toBeNull();
    await q(
      TENANT_A,
      `INSERT INTO "InboxMessage" AS m
         (tenant_id,id,"conversationId",direction,body,"externalMessageId","createdAt","updatedAt")
       VALUES ($1,'msg-in-1',$2,'INBOUND','hi','ext-1',
         '2026-12-17T01:00:00Z'::timestamptz AT TIME ZONE 'UTC',
         '2026-12-17T01:00:00Z'::timestamptz AT TIME ZONE 'UTC'),
              ($1,'msg-in-2',$2,'INBOUND','yo','ext-2',
         '2026-12-17T02:00:00Z'::timestamptz AT TIME ZONE 'UTC',
         '2026-12-17T02:00:00Z'::timestamptz AT TIME ZONE 'UTC')
       RETURNING m.id`,
      [TENANT_A, conv!.id],
    );
    expect(await repo.latestInboundExternalId(TENANT_A, conv!.id)).toBe(
      'ext-2',
    );
    expect(await repo.latestInboundExternalId(TENANT_B, conv!.id)).toBeNull();
  });

  it('profile precedence: id > linked phone > primary phone', async () => {
    await q(
      TENANT_A,
      `INSERT INTO "CustomerProfile" AS p (tenant_id,id,phone,name,email)
       VALUES ($1,'prof-primary','+8801712345678','Primary','p@example.com'),
              ($1,'prof-linked','+8801912345678','Linked',NULL)
       RETURNING p.id`,
      [TENANT_A],
    );
    await q(
      TENANT_A,
      `INSERT INTO "CustomerPhone" AS cp
         (tenant_id,id,"customerProfileId",phone)
       VALUES ($1,'cp-1','prof-linked','01712345678') RETURNING cp.id`,
      [TENANT_A],
    );
    const variants = ['+8801712345678', '01712345678'];
    expect(
      (await repo.resolveCustomerProfile(TENANT_A, 'prof-primary', variants))
        ?.name,
    ).toBe('Primary');
    expect(
      (await repo.resolveCustomerProfile(TENANT_A, null, variants))?.name,
    ).toBe('Linked');
    expect(
      (
        await repo.resolveCustomerProfile(TENANT_A, null, [
          '+8801712345678',
        ])
      )?.name,
    ).toBe('Primary');
    expect(
      await repo.resolveCustomerProfile(TENANT_B, 'prof-primary', variants),
    ).toBeNull();
  });

  it('quote: staff/inbound labels, note + deleted refusals', async () => {
    const convId = (
      await q(
        TENANT_A,
        `SELECT c.id FROM "InboxConversation" c WHERE c.tenant_id=$1 LIMIT 1`,
        [TENANT_A],
      )
    )[0].id as string;
    await q(
      TENANT_A,
      `INSERT INTO "InboxMessage" AS m
         (tenant_id,id,"conversationId",direction,body,"senderUserId")
       VALUES ($1,'msg-staff',$2,'OUTBOUND','staff words','user-1'),
              ($1,'msg-note',$2,'INTERNAL_NOTE','secret note','user-1'),
              ($1,'msg-del',$2,'OUTBOUND','gone','user-1')
       RETURNING m.id`,
      [TENANT_A, convId],
    );
    await q(
      TENANT_A,
      `UPDATE "InboxMessage" AS m
       SET "deletedAt"='2026-12-17T03:00:00Z'::timestamptz AT TIME ZONE 'UTC'
       WHERE m.tenant_id=$1 AND m.id='msg-del' RETURNING m.id`,
      [TENANT_A],
    );
    expect(
      await repo.resolveQuote(TENANT_A, {
        conversationId: convId,
        replyToMessageId: 'msg-staff',
        publicMessage: true,
      }),
    ).toMatchObject({
      replyToMessageId: 'msg-staff',
      quotedBody: 'staff words',
      quotedSenderLabel: 'Ayesha Rahman',
    });
    expect(
      (
        await repo.resolveQuote(TENANT_A, {
          conversationId: convId,
          replyToMessageId: 'msg-in-1',
          publicMessage: true,
        })
      ).quotedSenderLabel,
    ).toBe('Karim Uddin');
    await expect(
      repo.resolveQuote(TENANT_A, {
        conversationId: convId,
        replyToMessageId: 'msg-note',
        publicMessage: true,
      }),
    ).rejects.toThrow('Internal notes cannot be quoted');
    await expect(
      repo.resolveQuote(TENANT_A, {
        conversationId: convId,
        replyToMessageId: 'msg-del',
        publicMessage: true,
      }),
    ).rejects.toThrow('Deleted messages cannot be quoted');
    await expect(
      repo.resolveQuote(TENANT_B, {
        conversationId: convId,
        replyToMessageId: 'msg-staff',
        publicMessage: true,
      }),
    ).rejects.toThrow('Quoted message not found');
  });

  it('media retention: expire, candidate, delete, r2 tenant-scoped', async () => {
    const convId = (
      await q(
        TENANT_A,
        `SELECT c.id FROM "InboxConversation" c WHERE c.tenant_id=$1 LIMIT 1`,
        [TENANT_A],
      )
    )[0].id as string;
    await q(
      TENANT_A,
      `INSERT INTO "InboxMessage" AS m
         (tenant_id,id,"conversationId",direction,body,metadata,"createdAt","updatedAt")
       VALUES ($1,'msg-media',$2,'INBOUND','photo',
         '{"attachment":{"kind":"image","url":"https://cdn.example.com/a.jpg","mediaId":"media-1"},"keep":1}'::jsonb,
         '2026-10-01T00:00:00Z'::timestamptz AT TIME ZONE 'UTC',
         '2026-10-01T00:00:00Z'::timestamptz AT TIME ZONE 'UTC')
       RETURNING m.id`,
      [TENANT_A, convId],
    );
    const expired = await repo.expireMediaBatch(
      TENANT_A,
      '2026-11-17T00:00:00.000Z',
      '2026-12-17T00:00:00.000Z',
      '',
      50,
    );
    expect(expired.map((r) => r.id)).toContain('msg-media');
    const after = await q(
      TENANT_A,
      `SELECT m.metadata, m."mediaStatus" FROM "InboxMessage" m
       WHERE m.tenant_id=$1 AND m.id='msg-media'`,
      [TENANT_A],
    );
    expect(after[0].mediaStatus).toBe('EXPIRED');
    expect(after[0].metadata).toEqual({ keep: 1 });
    // Idempotent + cross-tenant no-op.
    expect(
      await repo.expireMediaBatch(
        TENANT_B,
        '2026-11-17T00:00:00.000Z',
        '2026-12-17T00:00:00.000Z',
        '',
        50,
      ),
    ).toEqual([]);

    await q(
      TENANT_A,
      `INSERT INTO "Media" AS md
         (tenant_id,id,filename,url,"mimeType",size,folder,"uploadedBy","createdAt","updatedAt")
       VALUES ($1,'media-1',$2,'https://cdn.example.com/a.jpg','image/jpeg',10,
         'inbox','staff:user-1',
         '2026-10-01T00:00:00Z'::timestamptz AT TIME ZONE 'UTC',
         '2026-10-01T00:00:00Z'::timestamptz AT TIME ZONE 'UTC')
       RETURNING md.id`,
      [TENANT_A, `t/${TENANT_A}/inbox/a.jpg`],
    );
    const page = await repo.mediaCandidatePage(
      TENANT_A,
      '2026-11-17T00:00:00.000Z',
      '1970-01-01T00:00:00.000Z',
      '',
      50,
    );
    expect(page.map((r) => r.id)).toEqual(['media-1']);
    expect(
      await repo.mediaCandidatePage(
        TENANT_B,
        '2026-11-17T00:00:00.000Z',
        '1970-01-01T00:00:00.000Z',
        '',
        50,
      ),
    ).toEqual([]);
    await repo.deleteMediaRow(TENANT_B, 'media-1');
    expect(
      await q(TENANT_A, `SELECT md.id FROM "Media" md WHERE md.tenant_id=$1`, [
        TENANT_A,
      ]),
    ).toHaveLength(1);
    await repo.deleteMediaRow(TENANT_A, 'media-1');
    expect(
      await q(TENANT_A, `SELECT md.id FROM "Media" md WHERE md.tenant_id=$1`, [
        TENANT_A,
      ]),
    ).toHaveLength(0);

    await q(
      TENANT_A,
      `INSERT INTO "SystemSetting" AS s (tenant_id,key,value)
       VALUES ($1,'storage_r2_public_url','https://r2.example.com')
       RETURNING s.key`,
      [TENANT_A],
    );
    expect(await repo.r2PublicBaseValue(TENANT_A)).toBe(
      'https://r2.example.com',
    );
    expect(await repo.r2PublicBaseValue(TENANT_B)).toBeNull();
  });
});
