// Pin TZ before Date/pg parsing (P1/P2 golden precedent).
process.env.TZ = 'UTC';

import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintPublicCaptureContext,
  type DatabaseConfig,
  type PlatformPurpose,
  type PlatformTx,
} from '../../src/database';
import { retryDispatch } from '../../src/ad-dispatch/ad-dispatch.writes.drizzle';
import {
  insertPublicLead,
  type PublicLeadInsertInput,
} from '../../src/leads/leads.writes.drizzle';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence, platform P5-E misc writes: ad-dispatch retry
 * (ad-dispatch.writes) + public lead capture (leads.public-capture).
 * Real embedded PostgreSQL, no mocks: closures run inside
 * PlatformDatabaseService.withPlatform as platform_app with the exact
 * audit descriptors the services pass, proving D1 audit-in-tx
 * fail-closed (audit FK failure rolls the mutation back), Prisma
 * shape zero-diff, retry 404/409/conditional-transition semantics,
 * and the §3 public grant shape (platform_public INSERT-only on
 * Lead/AuditLog, no RETURNING, SELECT denied).
 *
 * COORDINATOR INTEGRATION: purpose 'ad-dispatch.write' is not
 * registered yet (shared database/registry/env are coordinator
 * owned), so retry mints the registered write purpose 'leads.write'
 * (same SUPERADMIN/BILLING/SUPPORT roles) as a STAND-IN. Switch
 * RETRY_PURPOSE when registering. 'leads.public-capture' IS
 * registered and is minted for real.
 */
const RETRY_PURPOSE = 'ad-dispatch.write' as PlatformPurpose;
const OP = '11111111-1111-4111-8111-111111111111';
const LEAD_ID = '22222222-2222-4222-8222-222222222222';
const DISPATCH_ID = '33333333-3333-4333-8333-333333333333';
const GHOST_TENANT = '99999999-9999-4999-8999-999999999999';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "LeadContactType" AS ENUM ('email', 'phone');
CREATE TYPE "LeadStatus" AS ENUM ('NEW','CONTACTED','QUALIFIED','DEMO_SCHEDULED','WON','LOST','CLOSED');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL, "name" TEXT NOT NULL, "role" TEXT NOT NULL
);
CREATE TABLE "Tenant" ("id" TEXT NOT NULL PRIMARY KEY);
CREATE TABLE "Lead" (
  "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL,
  "contact" TEXT NOT NULL, "contactType" "LeadContactType" NOT NULL,
  "message" TEXT, "monthlyOrders" TEXT,
  "source" TEXT NOT NULL DEFAULT 'landing_page_lead_form',
  "status" "LeadStatus" NOT NULL DEFAULT 'NEW',
  "consentGiven" BOOLEAN NOT NULL DEFAULT false, "consentText" TEXT,
  "utmSource" TEXT, "utmCampaign" TEXT,
  "assignedToId" TEXT REFERENCES "PlatformUser"("id") ON DELETE SET NULL,
  "claimedById" TEXT REFERENCES "PlatformUser"("id") ON DELETE SET NULL,
  "claimedAt" TIMESTAMP(3), "claimExpiresAt" TIMESTAMP(3),
  "followUpAt" TIMESTAMP(3), "internalNotes" TEXT,
  "convertedTenantId" TEXT REFERENCES "Tenant"("id") ON DELETE SET NULL,
  "ip" TEXT, "userAgent" TEXT, "fbp" TEXT, "fbc" TEXT, "eventId" TEXT,
  "ttclid" TEXT, "tiktokEventId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AdDispatch" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "leadId" TEXT NOT NULL REFERENCES "Lead"("id") ON DELETE CASCADE,
  "platform" TEXT NOT NULL, "eventName" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0, "lastError" TEXT,
  "nextRetryAt" TIMESTAMP(3), "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AdDispatch_leadId_platform_eventName_key"
    UNIQUE ("leadId", "platform", "eventName")
);
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"("id") ON DELETE SET NULL,
  "tenantId" TEXT REFERENCES "Tenant"("id") ON DELETE SET NULL,
  "action" TEXT NOT NULL, "entity" TEXT NOT NULL, "entityId" TEXT,
  "before" JSONB, "after" JSONB, "ip" TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
REVOKE ALL ON "PlatformUser", "Tenant", "Lead", "AdDispatch", "AuditLog" FROM PUBLIC;
REVOKE ALL ON "PlatformUser", "Tenant", "Lead", "AdDispatch", "AuditLog" FROM platform_app;
REVOKE ALL ON "PlatformUser", "Tenant", "Lead", "AdDispatch", "AuditLog" FROM platform_public;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT USAGE ON SCHEMA public TO platform_public;
GRANT SELECT, INSERT, UPDATE, DELETE ON "Lead", "AdDispatch" TO platform_app;
GRANT INSERT, SELECT ON "AuditLog" TO platform_app;
GRANT INSERT ON "Lead", "AuditLog" TO platform_public;
`;

const CAPTURE: PublicLeadInsertInput = {
  name: 'আয়েশা খান',
  contact: 'ayesha@example.com',
  contactType: 'email',
  message: 'মাসে ৫০০ অর্ডার',
  monthlyOrders: '500',
  consentGiven: true,
  consentText: 'I agree',
  utmSource: 'facebook',
  utmCampaign: null,
  fbp: 'fbp-1',
  fbc: null,
  eventId: 'evt-1',
  ttclid: null,
  tiktokEventId: null,
  ip: '1.2.3.4',
  userAgent: 'golden-agent',
};

let golden: GoldenDb;
let owner: Client;
let db: PlatformDatabaseService;

function retryCtx() {
  return mintOperatorContext({
    operatorId: OP,
    role: 'SUPPORT',
    purpose: RETRY_PURPOSE,
    operationClass: 'write',
  });
}

async function auditRows(action: string) {
  const r = await owner.query(
    'SELECT "actorType", "actorId", "tenantId", action, entity, ' +
      '"entityId", before, after, ip, "userAgent" FROM "AuditLog" ' +
      'WHERE action = $1 ORDER BY "createdAt" ASC',
    [action],
  );
  return r.rows;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-platform-p5e-misc-writes] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    'INSERT INTO "PlatformUser" VALUES ($1,$2,$3,$4,$5)',
    [OP, 'op@example.com', 'hash-SECRET', 'Ops One', 'SUPPORT'],
  );
  const old = '2026-12-01T00:00:00.000';
  await owner.query(
    `INSERT INTO "Lead" (id,name,contact,"contactType","createdAt","updatedAt") ` +
      `VALUES ($1,'Seed','seed@example.com','email',$2,$2)`,
    [LEAD_ID, old],
  );
  await owner.query(
    `INSERT INTO "AdDispatch" (id,"leadId",platform,"eventName",status,attempts,"lastError","createdAt","updatedAt") ` +
      `VALUES ($1,$2,'meta','Lead','failed',6,'boom',$3,$3)`,
    [DISPATCH_ID, LEAD_ID, old],
  );
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-platform-golden-p5e-misc-writes',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('leads.public-capture insert', () => {
  it('exact Prisma create shape, persisted row matches, one SYSTEM audit row, no PII in audit', async () => {
    const lead = await db.withPlatform(
      mintPublicCaptureContext({ ip: CAPTURE.ip ?? undefined, userAgent: 'golden-agent' }),
      (tx) => insertPublicLead(tx, CAPTURE),
      {
        audit: (created) => ({
          action: 'lead.created',
          entity: 'Lead',
          entityId: created.id,
          after: {
            contactType: created.contactType,
            source: created.source,
            utmSource: created.utmSource,
            utmCampaign: created.utmCampaign,
          },
        }),
      },
    );
    expect(lead.createdAt).toBe(lead.updatedAt);
    const persisted = await owner.query(
      'SELECT * FROM "Lead" WHERE id = $1',
      [lead.id],
    );
    expect(persisted.rows).toHaveLength(1);
    const row = persisted.rows[0];
    assertZeroDiff('public lead persisted row',
      {
        name: row.name,
        contact: row.contact,
        contactType: row.contactType,
        message: row.message,
        monthlyOrders: row.monthlyOrders,
        source: row.source,
        status: row.status,
        consentGiven: row.consentGiven,
        consentText: row.consentText,
        utmSource: row.utmSource,
        utmCampaign: row.utmCampaign,
        assignedToId: row.assignedToId,
        claimedById: row.claimedById,
        claimedAt: row.claimedAt,
        claimExpiresAt: row.claimExpiresAt,
        followUpAt: row.followUpAt,
        internalNotes: row.internalNotes,
        convertedTenantId: row.convertedTenantId,
        ip: row.ip,
        userAgent: row.userAgent,
        fbp: row.fbp,
        fbc: row.fbc,
        eventId: row.eventId,
        ttclid: row.ttclid,
        tiktokEventId: row.tiktokEventId,
      },
      {
        ...CAPTURE,
        source: 'landing_page_lead_form',
        status: 'NEW',
        assignedToId: null,
        claimedById: null,
        claimedAt: null,
        claimExpiresAt: null,
        followUpAt: null,
        internalNotes: null,
        convertedTenantId: null,
      },
    );
    // Wall-time round trip: stored naive timestamp == JS now (UTC).
    expect(row.createdAt.toISOString()).toBe(lead.createdAt.toISOString());
    expect(row.updatedAt.toISOString()).toBe(lead.updatedAt.toISOString());

    const audits = await auditRows('lead.created');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'SYSTEM',
      actorId: null,
      entity: 'Lead',
      entityId: lead.id,
      ip: '1.2.3.4',
    });
    expect(JSON.stringify(audits[0].after)).not.toContain('ayesha');
  });

  it('audit failure rolls the lead insert back (D1 fail-closed)', async () => {
    const before = await owner.query('SELECT count(*)::int AS n FROM "Lead"');
    await expect(
      db.withPlatform(
        mintPublicCaptureContext({}),
        (tx) => insertPublicLead(tx, { ...CAPTURE, contact: 'x@y.z' }),
        {
          audit: (created) => ({
            action: 'lead.created.rollback',
            entity: 'Lead',
            entityId: created.id,
            tenantId: GHOST_TENANT, // FK violation in audit insert
          }),
        },
      ),
    ).rejects.toThrow();
    const after = await owner.query('SELECT count(*)::int AS n FROM "Lead"');
    expect(after.rows[0].n).toBe(before.rows[0].n);
    expect(await auditRows('lead.created.rollback')).toHaveLength(0);
  });

  it('platform_public can INSERT (no RETURNING) but cannot SELECT', async () => {
    const pub = new Client({ connectionString: golden.publicUrl });
    await pub.connect();
    try {
      const tx = {
        query: async (text: string, params: readonly unknown[] = []) =>
          (await pub.query(text, [...params] as any[])).rows,
      } as unknown as PlatformTx;
      const lead = await insertPublicLead(tx, {
        ...CAPTURE,
        contact: 'public@example.com',
      });
      const check = await owner.query(
        'SELECT contact FROM "Lead" WHERE id = $1',
        [lead.id],
      );
      expect(check.rows[0].contact).toBe('public@example.com');
      await expect(pub.query('SELECT id FROM "Lead" LIMIT 1')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        pub.query('UPDATE "Lead" SET status = $1 WHERE id = $2', ['WON', lead.id]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await pub.end().catch(() => undefined);
    }
  });
});

describe('ad-dispatch.writes retry', () => {
  it('failed -> pending fresh ladder, exact shape, one PLATFORM audit row', async () => {
    const result = await db.withPlatform(
      retryCtx(),
      (tx) => retryDispatch(tx, DISPATCH_ID),
      {
        audit: (r) => ({
          action: 'ad-dispatch.retry',
          entity: 'AdDispatch',
          entityId: DISPATCH_ID,
          after: {
            leadId: r.leadId,
            platform: r.platform,
            eventName: r.eventName,
          },
        }),
      },
    );
    assertZeroDiff('retry dispatch row',
      {
        ...result.dispatch,
        createdAt: result.dispatch.createdAt.toISOString(),
        updatedAt: 'NORMALISED',
      },
      {
        id: DISPATCH_ID,
        leadId: LEAD_ID,
        platform: 'meta',
        eventName: 'Lead',
        status: 'pending',
        attempts: 0,
        lastError: null,
        nextRetryAt: null,
        sentAt: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: 'NORMALISED',
      },
    );
    expect(result.dispatch.updatedAt.getTime()).toBeGreaterThan(
      new Date('2026-12-01T00:00:00.000Z').getTime(),
    );
    const audits = await auditRows('ad-dispatch.retry');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'PLATFORM',
      actorId: OP,
      entity: 'AdDispatch',
      entityId: DISPATCH_ID,
      after: { leadId: LEAD_ID, platform: 'meta', eventName: 'Lead' },
    });
  });

  it('second retry 409s (now pending); missing row 404s; no extra audit', async () => {
    await expect(
      db.withPlatform(retryCtx(), (tx) => retryDispatch(tx, DISPATCH_ID), {
        audit: () => ({
          action: 'ad-dispatch.retry',
          entity: 'AdDispatch',
          entityId: DISPATCH_ID,
        }),
      }),
    ).rejects.toThrow(
      'Only a failed dispatch can be retried (current status: pending)',
    );
    await expect(
      db.withPlatform(
        retryCtx(),
        (tx) => retryDispatch(tx, '44444444-4444-4444-8444-444444444444'),
        {
          audit: () => ({
            action: 'ad-dispatch.retry',
            entity: 'AdDispatch',
            entityId: '44444444-4444-4444-8444-444444444444',
          }),
        },
      ),
    ).rejects.toThrow('Dispatch not found');
    expect(await auditRows('ad-dispatch.retry')).toHaveLength(1);
  });

  it('audit failure rolls the retry back (row stays failed)', async () => {
    await owner.query(
      `UPDATE "AdDispatch" SET status='failed', attempts=6, "lastError"='boom2' WHERE id=$1`,
      [DISPATCH_ID],
    );
    await expect(
      db.withPlatform(retryCtx(), (tx) => retryDispatch(tx, DISPATCH_ID), {
        audit: () => ({
          action: 'ad-dispatch.retry.rollback',
          entity: 'AdDispatch',
          entityId: DISPATCH_ID,
          tenantId: GHOST_TENANT,
        }),
      }),
    ).rejects.toThrow();
    const row = await owner.query(
      'SELECT status, attempts, "lastError" FROM "AdDispatch" WHERE id=$1',
      [DISPATCH_ID],
    );
    expect(row.rows[0]).toEqual({
      status: 'failed',
      attempts: 6,
      lastError: 'boom2',
    });
  });
});
