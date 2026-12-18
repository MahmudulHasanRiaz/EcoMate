import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { MediaIngestSyncDrizzleRepository } from '../../media/media-ingest-sync-drizzle.repository';
import { CampaignsSendDrizzleRepository } from '../../campaigns/campaigns-send-drizzle.repository';
import {
  OrderSmsExactlyOnceDrizzleRepository,
  formatDecimal2,
} from '../order-sms-exactly-once-drizzle.repository';

/**
 * Golden packet29-E exactly-once residue (DEC-22, flags OFF):
 * media.ingest-sync + campaigns.send-claim + order-sms.exactly-once
 * repositories on embedded PG, FORCE RLS, concurrency + isolation.
 * Run: PACKET29E_GOLDEN=1 npx jest packet29e-exactly-once.golden --runInBand
 */
const describeGolden =
  process.env.PACKET29E_GOLDEN === '1' ? describe : describe.skip;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const TC = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TABLES = ['Media', 'MediaAttachment', 'EmailTemplate', 'EmailCampaign',
  'NotificationSetting', 'Order', 'SystemSetting', 'OrderStatusTransition', 'OrderSmsLog'];
const SCHEMA = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid; RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TYPE "MediaProcessingStatus" AS ENUM ('UPLOADED','PROCESSING','READY','FAILED');
CREATE TYPE "CampaignStatus" AS ENUM ('draft','scheduled','sending','sent','cancelled');
CREATE TABLE "Media" (${TC}, id TEXT PRIMARY KEY, filename TEXT NOT NULL, url TEXT NOT NULL,
  "mimeType" TEXT NOT NULL, size INT NOT NULL, hash TEXT, alt TEXT, width INT, height INT,
  "sourceUrl" TEXT, "uploadedBy" TEXT, "processingStatus" "MediaProcessingStatus" NOT NULL DEFAULT 'UPLOADED',
  "processingError" TEXT, "derivativeManifest" JSONB, "blurUrl" TEXT, folder TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "MediaAttachment" (${TC}, id TEXT PRIMARY KEY, "mediaId" TEXT NOT NULL REFERENCES "Media"(id) ON DELETE CASCADE,
  "entityType" TEXT NOT NULL, "entityId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("mediaId","entityType","entityId"));
CREATE TABLE "EmailTemplate" (${TC}, id TEXT PRIMARY KEY, name TEXT NOT NULL, subject TEXT NOT NULL,
  body TEXT NOT NULL, variables JSONB DEFAULT '[]', "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "EmailCampaign" (${TC}, id TEXT PRIMARY KEY, name TEXT NOT NULL, subject TEXT NOT NULL,
  "templateId" TEXT REFERENCES "EmailTemplate"(id), content TEXT, recipients JSONB DEFAULT '[]',
  "segmentFilter" JSONB DEFAULT '{}', "scheduledAt" TIMESTAMP(3), "sentAt" TIMESTAMP(3),
  status "CampaignStatus" NOT NULL DEFAULT 'draft', "totalSent" INT NOT NULL DEFAULT 0,
  "totalFailed" INT NOT NULL DEFAULT 0, "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "NotificationSetting" (${TC}, id TEXT PRIMARY KEY, channel TEXT NOT NULL, type TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true, config JSONB DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, channel, type));
CREATE TABLE "Order" (${TC}, id TEXT PRIMARY KEY, "displayId" TEXT NOT NULL, total NUMERIC(10,2) NOT NULL,
  "guestName" TEXT, "guestPhone" TEXT, "customerPhone" TEXT, "customerFirstName" TEXT,
  "customerLastName" TEXT, "courierTrackingCode" TEXT, "trashedAt" TIMESTAMP(3));
CREATE TABLE "SystemSetting" (${TC}, key TEXT NOT NULL, value TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (tenant_id, key));
CREATE TABLE "OrderStatusTransition" (${TC}, id TEXT PRIMARY KEY, "orderId" TEXT NOT NULL,
  "fromStatus" TEXT, "toStatus" TEXT NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "OrderSmsLog" (${TC}, id TEXT PRIMARY KEY, "orderId" TEXT NOT NULL, "displayId" TEXT,
  "eventType" TEXT NOT NULL, "fromStatus" TEXT, "toStatus" TEXT NOT NULL, "transitionId" TEXT,
  recipient TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
  segments INT NOT NULL DEFAULT 0, "costUnits" INT NOT NULL DEFAULT 0, attempts INT NOT NULL DEFAULT 0,
  "providerMessageId" TEXT, "providerResponse" JSONB, "remainingBalanceAfter" INT, error TEXT,
  "dedupeKey" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sentAt" TIMESTAMP(3), "failedAt" TIMESTAMP(3),
  UNIQUE (tenant_id, "dedupeKey"));
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY[${TABLES.map((t) => `'${t}'`).join(',')}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;`;

let golden: GoldenDb;
let db: DatabaseService;
let media: MediaIngestSyncDrizzleRepository;
let campaigns: CampaignsSendDrizzleRepository;
let sms: OrderSmsExactlyOnceDrizzleRepository;
const q = (t: string, sql: string, params: unknown[] = [t]) =>
  db.withTenant(t, (tx) => tx.query(sql, params));

describeGolden('packet29-E exactly-once golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    const owner = new Client({ connectionString: golden.ownerUrl });
    try { await owner.connect(); await owner.query(SCHEMA); }
    finally { await owner.end().catch(() => undefined); }
    const config: DatabaseConfig = {
      enabled: true, connectionString: golden.appUrl, poolMax: 16,
      idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000, lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000, applicationName: 'ecomate-golden-packet29e',
    };
    db = new DatabaseService({ config });
    media = new MediaIngestSyncDrizzleRepository(db);
    campaigns = new CampaignsSendDrizzleRepository(db);
    sms = new OrderSmsExactlyOnceDrizzleRepository(db);
  }, 120_000);
  afterAll(async () => { await db?.onModuleDestroy(); await golden?.stop(); });

  it('media: 8 parallel same-hash creates -> 1 row, 1 created', async () => {
    const input = { filename: 'a.jpg', url: '/uploads/a.jpg', mimeType: 'image/jpeg',
      size: 10, hash: 'hash-1', folder: '' };
    const results = await Promise.all(
      Array.from({ length: 8 }, () => media.createIngested(A, input)));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.media.id)).size).toBe(1);
    const rows = await q(A, `SELECT count(*)::text n FROM "Media" WHERE tenant_id=$1 AND hash='hash-1'`);
    expect(rows[0].n).toBe('1');
    // cross-tenant: same hash is a different row, invisible to A lookup
    const other = await media.createIngested(B, input);
    expect(other.created).toBe(true);
    expect(other.media.id).not.toBe(results[0].media.id);
  });

  it('media: clone-by-hash exactly once per sourceUrl under concurrency', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      media.reuseOrCloneByHash(A, 'hash-1', 'https://cdn.example/a.jpg')));
    expect(results.every(Boolean)).toBe(true);
    expect(new Set(results.map((r) => r!.id)).size).toBe(1);
    const rows = await q(A, `SELECT count(*)::text n FROM "Media" WHERE tenant_id=$1 AND "sourceUrl"='https://cdn.example/a.jpg'`);
    expect(rows[0].n).toBe('1');
  });

  it('media: syncAttachments concurrent replaces settle to exact set; cross-tenant media refused', async () => {
    const m1 = (await media.createIngested(A, { filename: '1.jpg', url: '/1', mimeType: 'image/jpeg', size: 1, hash: 'h-m1', folder: '' })).media;
    const m2 = (await media.createIngested(A, { filename: '2.jpg', url: '/2', mimeType: 'image/jpeg', size: 1, hash: 'h-m2', folder: '' })).media;
    await Promise.all(Array.from({ length: 8 }, () =>
      media.syncAttachments(A, 'combo', 'combo-1', [m1.id, m2.id, m1.id])));
    const rows = await q(A, `SELECT "mediaId" FROM "MediaAttachment" WHERE tenant_id=$1 AND "entityId"='combo-1' ORDER BY "mediaId"`);
    expect(rows.map((r) => r.mediaId).sort()).toEqual([m1.id, m2.id].sort());
    await media.syncAttachments(A, 'combo', 'combo-1', [m2.id]);
    const after = await q(A, `SELECT "mediaId" FROM "MediaAttachment" WHERE tenant_id=$1 AND "entityId"='combo-1'`);
    expect(after.map((r) => r.mediaId)).toEqual([m2.id]);
    // B cannot attach A's media; B sees none of A's attachments
    await expect(media.syncAttachments(B, 'combo', 'combo-1', [m1.id]))
      .rejects.toMatchObject({ code: 'P2003' });
    const bRows = await q(B, `SELECT count(*)::text n FROM "MediaAttachment" WHERE tenant_id=$1`);
    expect(bRows[0].n).toBe('0');
  });

  it('campaigns: 8 parallel claims -> 1 sender; finalize only from sending', async () => {
    await q(A, `INSERT INTO "EmailCampaign" (tenant_id,id,name,subject,content,recipients,status)
      VALUES ($1,'camp-1','C','S','<p>hi</p>','[{"email":"x@y.z"}]'::jsonb,'draft')`);
    const prepare = (c: { status: string }) => {
      if (c.status !== 'draft' && c.status !== 'scheduled') throw new Error('bad status');
      return c.status;
    };
    const results = await Promise.allSettled(Array.from({ length: 8 }, () =>
      campaigns.claimForSend(A, 'camp-1', prepare as never)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const done = await campaigns.finalizeSend(A, 'camp-1', { status: 'sent', totalSent: 1, totalFailed: 0 });
    expect(done?.status).toBe('sent');
    expect(done?.sentAt).toBeInstanceOf(Date);
    // second finalize cannot overwrite settled row
    expect(await campaigns.finalizeSend(A, 'camp-1', { status: 'draft', totalSent: 9, totalFailed: 9 })).toBeNull();
    // cross-tenant claim = not found
    await expect(campaigns.claimForSend(B, 'camp-1', prepare as never))
      .rejects.toThrow('Campaign not found');
  });

  it('order-sms: 8 parallel dedupe creates -> 1 log; settle race -> 1 winner', async () => {
    const input = { orderId: 'ord-1', displayId: '1001', eventType: 'order_status',
      fromStatus: 'Pending', toStatus: 'Confirmed', transitionId: 'tr-1',
      recipient: '01700000000', message: 'hi', status: 'queued', segments: 1,
      costUnits: 1, dedupeKey: 'transition:tr-1:order_status', error: null, failed: false };
    const ids = await Promise.all(Array.from({ length: 8 }, () => sms.createLog(A, input)));
    expect(ids.filter(Boolean)).toHaveLength(1);
    const logId = ids.find(Boolean)!;
    const settles = await Promise.all([
      sms.settleSent(A, logId, { attempts: 1, segments: 1, providerMessageId: 'p1',
        providerResponse: { sent: true }, remainingBalanceAfter: 42 }),
      sms.settleFailed(A, logId, { attempts: 1, error: 'boom' }),
      sms.recordAttempt(A, logId, { attempts: 1, error: 'retry' }),
    ]);
    expect(settles.filter(Boolean)).toHaveLength(1);
    const rows = await q(A, `SELECT status FROM "OrderSmsLog" WHERE tenant_id=$1 AND id=$2`, [A, logId]);
    expect(['sent', 'failed']).toContain(rows[0].status);
    // same dedupeKey under B is independent; A log invisible to B
    expect(await sms.createLog(B, input)).toBeTruthy();
    expect((await sms.loadForSend(B, logId)).log).toBeNull();
  });

  it('order-sms precompute: exact money text + isolation', async () => {
    await q(A, `INSERT INTO "Order" (tenant_id,id,"displayId",total,"guestPhone")
      VALUES ($1,'ord-9','1009',1234567.89,'01700000000')`);
    await q(A, `INSERT INTO "SystemSetting" (tenant_id,key,value) VALUES ($1,'store_name','Shop A')`);
    const pre = await sms.enqueuePrecompute(A, 'sms', 'ord-9', 'Confirmed');
    expect(pre.order?.totalText).toBe('1234567.89');
    expect(formatDecimal2(pre.order!.totalText)).toBe('1234567.89');
    expect(pre.storeName).toBe('Shop A');
    const preB = await sms.enqueuePrecompute(B, 'sms', 'ord-9', 'Confirmed');
    expect(preB.order).toBeNull();
    expect(preB.storeName).toBe('EcoMate');
  });

  it('formatDecimal2 exact string arithmetic', () => {
    expect(formatDecimal2('0.1')).toBe('0.10');
    expect(formatDecimal2('99999999.99')).toBe('99999999.99');
    expect(formatDecimal2('1.005')).toBe('1.01');
    expect(formatDecimal2('1.999')).toBe('2.00');
    expect(formatDecimal2('-0.001')).toBe('0.00');
    expect(formatDecimal2('123456789012345678.90')).toBe('123456789012345678.90');
  });
});
