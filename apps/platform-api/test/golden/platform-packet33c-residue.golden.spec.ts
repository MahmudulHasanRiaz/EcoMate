/**
 * Golden equivalence, Packet33 batch C platform residue.
 * Real embedded PostgreSQL, no mocks. Legs: tenants
 * extendTrial + cancel whole-ops (tenants.lifecycle, D1 audit
 * in-tx), sms getBalance ensure-account (sms-balance.money,
 * audit only on creation — production system job
 * 'sms-balance-ensure-account', registered packet33), media storage
 * jsonb merge (unknown stored keys preserved in DB, never
 * selected), and the AuditService descriptor shape via the
 * registered audit.write/'audit-record' actor-override purpose
 * (packet33). Flags OFF in production.
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
} from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import {
  cancelTenantAuditDescriptor,
  cancelTenantRow,
  extendTenantTrialRow,
  extendTrialAuditDescriptor,
} from '../../src/tenants/tenants.lifecycle.drizzle';
import {
  SmsMoneyNoOpError,
  ensureSmsAccountForViewRow,
} from '../../src/sms-balance/sms-balance.money.drizzle';
import { upsertMediaSettings } from '../../src/media/media.drizzle';

const OP = '11111111-1111-4111-8111-111111111111';
const T_EXT = '22222222-2222-4222-8222-222222222222';
const T_PAST = '33333333-3333-4333-8333-333333333333';
const T_CANCEL = '44444444-4444-4444-8444-444444444444';
const T_IMM = '55555555-5555-4555-8555-555555555555';
const T_NOSUB = '66666666-6666-4666-8666-666666666666';
const T_SMS = '77777777-7777-4777-8777-777777777777';
const T_SMS2 = '88888888-8888-4888-8888-888888888888';
const OLD = '2026-11-01T00:00:00.000';
const NOW = new Date('2026-12-17T12:00:00.000Z');
const STRAY = 'STRAY-SECRET-SENTINEL-33C';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','DELETED');
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL','ACTIVE','PAST_DUE','SUSPENDED','CANCELLED');
CREATE TABLE "PlatformUser" (id TEXT PRIMARY KEY);
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  status "TenantStatus" NOT NULL, "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "ownerEmail" TEXT NOT NULL, "ownerPhone" TEXT,
  "mediaRetentionDays" INT, "planVersionId" TEXT,
  "trialEndsAt" TIMESTAMP(3), "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3), "graceEndsAt" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "Subscription" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  "planVersionId" TEXT, status "SubscriptionStatus" NOT NULL,
  "startedAt" TIMESTAMP(3), "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3), "trialEndsAt" TIMESTAMP(3),
  "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
  "canceledAt" TIMESTAMP(3), "endedAt" TIMESTAMP(3),
  "pendingPlanVersionId" TEXT, "pendingPlanEffectiveAt" TIMESTAMP(3),
  "entitlementsSnapshot" JSONB, "freePeriodsRemaining" INT DEFAULT 0,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3));
CREATE TABLE "TenantSmsAccount" (
  "tenantId" TEXT PRIMARY KEY REFERENCES "Tenant"(id),
  "balanceCached" INT NOT NULL DEFAULT 0,
  "freeGrantClaimed" BOOLEAN NOT NULL DEFAULT false,
  "lowBalanceNotifiedAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3));
CREATE TABLE "PlatformSetting" (
  key TEXT PRIMARY KEY, value JSONB, "updatedAt" TIMESTAMP(3));
CREATE TABLE "AuditLog" (
  id TEXT PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT, "tenantId" TEXT REFERENCES "Tenant"(id) ON DELETE SET NULL,
  action TEXT NOT NULL, entity TEXT NOT NULL, "entityId" TEXT,
  before JSONB, after JSONB, ip TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: any;
let owner: Client;
let db: any;

const opCtx = (purpose: string) =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose: purpose as never,
    operationClass: 'write' as never,
  });

async function auditRows(action: string) {
  const r = await owner.query(
    'SELECT "actorType","actorId","tenantId",before,after FROM "AuditLog" WHERE action=$1 ORDER BY "createdAt"',
    [action],
  );
  return r.rows;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" VALUES ($1)', [OP]);
  const tenants: Array<[string, string, string | null]> = [
    [T_EXT, 'ext', '2026-12-31T12:00:00.000'],
    [T_PAST, 'past', '2026-12-01T12:00:00.000'],
    [T_CANCEL, 'cancel', null],
    [T_IMM, 'imm', null],
    [T_NOSUB, 'nosub', null],
    [T_SMS, 'sms', null],
    [T_SMS2, 'sms2', null],
  ];
  for (const [id, slug, trial] of tenants) {
    await owner.query(
      `INSERT INTO "Tenant" (id,slug,name,status,"ownerEmail","trialEndsAt","createdAt","updatedAt")
       VALUES ($1,$2,$2,'TRIAL',$3,$4,$5,$5)`,
      [id, slug, `${slug}@example.com`, trial, OLD],
    );
  }
  for (const [subId, tenantId] of [
    ['sub-ext', T_EXT],
    ['sub-past', T_PAST],
    ['sub-cancel', T_CANCEL],
    ['sub-imm', T_IMM],
  ]) {
    await owner.query(
      `INSERT INTO "Subscription" (id,"tenantId",status,"trialEndsAt","currentPeriodEnd","createdAt","updatedAt")
       VALUES ($1,$2,'TRIAL','2026-12-31T12:00:00.000','2026-12-31T12:00:00.000',$3,$3)`,
      [subId, tenantId, OLD],
    );
  }
  await owner.query(
    `INSERT INTO "PlatformSetting" (key,value,"updatedAt") VALUES ('media',$1::jsonb,$2)`,
    [
      JSON.stringify({
        driver: 'local',
        localPath: '/old',
        strayCredential: STRAY,
      }),
      OLD,
    ],
  );
  db = new PlatformDatabaseService({
    config: {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-platform-golden-packet33c',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('tenants extendTrial + cancel (tenants.lifecycle)', () => {
  it('extendTrial: future base, tenant+subscription move together, D1 audit', async () => {
    const result = await db.withPlatform(
      opCtx('tenants.lifecycle.write'),
      (tx: any) => extendTenantTrialRow(tx, T_EXT, 10, NOW),
      { audit: (r: any) => extendTrialAuditDescriptor(r) },
    );
    expect(result.trialEndsAt.toISOString()).toBe('2027-01-10T12:00:00.000Z');
    expect(result.tenant.trialEndsAt.toISOString()).toBe(
      '2027-01-10T12:00:00.000Z',
    );
    const sub = await owner.query(
      'SELECT "trialEndsAt","currentPeriodEnd" FROM "Subscription" WHERE id=$1',
      ['sub-ext'],
    );
    expect(sub.rows[0].trialEndsAt.toISOString()).toBe(
      '2027-01-10T12:00:00.000Z',
    );
    expect(sub.rows[0].currentPeriodEnd.toISOString()).toBe(
      '2027-01-10T12:00:00.000Z',
    );
    const audit = await auditRows('tenant.trial.extend');
    expect(audit).toHaveLength(1);
    expect(audit[0].actorType).toBe('PLATFORM');
    expect(audit[0].actorId).toBe(OP);
    expect(audit[0].after.days).toBe(10);
  });

  it('extendTrial: past trial bases on now; missing tenant 404, no audit', async () => {
    const result = await db.withPlatform(
      opCtx('tenants.lifecycle.write'),
      (tx: any) => extendTenantTrialRow(tx, T_PAST, 7, NOW),
      { audit: (r: any) => extendTrialAuditDescriptor(r) },
    );
    expect(result.trialEndsAt.toISOString()).toBe('2026-12-24T12:00:00.000Z');
    await expect(
      db.withPlatform(
        opCtx('tenants.lifecycle.write'),
        (tx: any) =>
          extendTenantTrialRow(
            tx,
            '99999999-9999-4999-8999-999999999999',
            7,
            NOW,
          ),
        { audit: (r: any) => extendTrialAuditDescriptor(r) },
      ),
    ).rejects.toThrow('Tenant not found');
    expect(await auditRows('tenant.trial.extend')).toHaveLength(2);
  });

  it('cancel: at-period-end flag only; immediate cancels both; guards hold', async () => {
    const r1 = await db.withPlatform(
      opCtx('tenants.lifecycle.write'),
      (tx: any) => cancelTenantRow(tx, T_CANCEL, true, NOW),
      { audit: (r: any) => cancelTenantAuditDescriptor(r) },
    );
    expect(r1).toEqual({ tenantId: T_CANCEL, atPeriodEnd: true });
    let rows = await owner.query(
      `SELECT t.status AS ts, s.status AS ss, s."cancelAtPeriodEnd" AS flag
       FROM "Tenant" t JOIN "Subscription" s ON s."tenantId"=t.id WHERE t.id=$1`,
      [T_CANCEL],
    );
    expect(rows.rows[0]).toEqual({ ts: 'TRIAL', ss: 'TRIAL', flag: true });

    await db.withPlatform(
      opCtx('tenants.lifecycle.write'),
      (tx: any) => cancelTenantRow(tx, T_IMM, false, NOW),
      { audit: (r: any) => cancelTenantAuditDescriptor(r) },
    );
    rows = await owner.query(
      `SELECT t.status AS ts, s.status AS ss, s."canceledAt" AS ca
       FROM "Tenant" t JOIN "Subscription" s ON s."tenantId"=t.id WHERE t.id=$1`,
      [T_IMM],
    );
    expect(rows.rows[0].ts).toBe('CANCELLED');
    expect(rows.rows[0].ss).toBe('CANCELLED');
    expect(rows.rows[0].ca.toISOString()).toBe(NOW.toISOString());

    await expect(
      db.withPlatform(
        opCtx('tenants.lifecycle.write'),
        (tx: any) => cancelTenantRow(tx, T_IMM, false, NOW),
        { audit: (r: any) => cancelTenantAuditDescriptor(r) },
      ),
    ).rejects.toThrow('already cancelled');
    await expect(
      db.withPlatform(
        opCtx('tenants.lifecycle.write'),
        (tx: any) => cancelTenantRow(tx, T_NOSUB, true, NOW),
        { audit: (r: any) => cancelTenantAuditDescriptor(r) },
      ),
    ).rejects.toThrow('no subscription');
    expect(await auditRows('tenant.cancel')).toHaveLength(2);
  });

  it('D1 audit failure rolls back extendTrial', async () => {
    await expect(
      db.withPlatform(
        opCtx('tenants.lifecycle.write'),
        (tx: any) => extendTenantTrialRow(tx, T_EXT, 5, NOW),
        {
          audit: (r: any) => ({
            ...extendTrialAuditDescriptor(r),
            tenantId: '99999999-9999-4999-8999-999999999999',
          }),
        },
      ),
    ).rejects.toThrow();
    const t = await owner.query(
      'SELECT "trialEndsAt" FROM "Tenant" WHERE id=$1',
      [T_EXT],
    );
    expect(t.rows[0].trialEndsAt.toISOString()).toBe(
      '2027-01-10T12:00:00.000Z',
    );
  });
});

describe('sms ensure-account for view (sms-balance.money)', () => {
  const ensure = (tenantId: string) =>
    db.withPlatform(
      mintSystemContext({
        // Stand-in for proposed 'sms-balance-ensure-account'.
        job: 'sms-balance-ensure-account',
        purpose: 'sms-balance.money' as never,
        operationClass: 'money' as never,
      }),
      (tx: any) => ensureSmsAccountForViewRow(tx, tenantId, NOW),
      {
        audit: {
          tenantId,
          action: 'sms.account.ensure',
          entity: 'TenantSmsAccount',
          entityId: tenantId,
          after: {},
        },
      },
    );

  it('creates once with audit; existing account no-ops without audit', async () => {
    const created = await ensure(T_SMS);
    expect(created.balanceCached).toBe(0);
    expect(created.freeGrantClaimed).toBe(false);
    await expect(ensure(T_SMS)).rejects.toBeInstanceOf(SmsMoneyNoOpError);
    expect(await auditRows('sms.account.ensure')).toHaveLength(1);
  });

  it('concurrent ensures: exactly one account, one audit row', async () => {
    const results = await Promise.allSettled([ensure(T_SMS2), ensure(T_SMS2)]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const noops = results.filter(
      (r) =>
        r.status === 'rejected' && r.reason instanceof SmsMoneyNoOpError,
    );
    expect(fulfilled).toHaveLength(1);
    expect(noops).toHaveLength(1);
    const accounts = await owner.query(
      'SELECT COUNT(*)::int AS n FROM "TenantSmsAccount" WHERE "tenantId"=$1',
      [T_SMS2],
    );
    expect(accounts.rows[0].n).toBe(1);
    expect(await auditRows('sms.account.ensure')).toHaveLength(2);
  });
});

describe('media storage jsonb merge (media.writes)', () => {
  it('preserves unknown stored keys in DB, never selects them; null clears localPath only', async () => {
    const result = await db.withPlatform(
      opCtx('media.write'),
      (tx: any) =>
        upsertMediaSettings(tx, 'media', { driver: 'r2', localPath: null }),
      {
        audit: {
          action: 'media.storage.updated',
          entity: 'MediaStorageSettings',
          entityId: 'media',
          after: { driver: 'r2' },
        },
      },
    );
    expect(result.before).toEqual({ driver: 'local', localPath: '/old' });
    expect(result.after).toEqual({ driver: 'r2' });
    expect(JSON.stringify(result)).not.toContain(STRAY);
    const stored = await owner.query(
      `SELECT value FROM "PlatformSetting" WHERE key='media'`,
    );
    expect(stored.rows[0].value).toEqual({
      driver: 'r2',
      strayCredential: STRAY,
    });
    const audit = await auditRows('media.storage.updated');
    expect(JSON.stringify(audit)).not.toContain(STRAY);
  });
});

describe('audit descriptor actor override shape (audit.write)', () => {
  it('system identity + actorId override records PLATFORM + actor', async () => {
    await db.withPlatform(
      mintSystemContext({
        job: 'audit-record',
        purpose: 'audit.write' as never,
        operationClass: 'write' as never,
      }),
      async () => undefined,
      {
        audit: {
          actorId: OP,
          action: 'tenant.impersonate.create',
          entity: 'Tenant',
          entityId: T_EXT,
          tenantId: T_EXT,
          after: { expiresAt: NOW.toISOString() },
        },
      },
    );
    const audit = await auditRows('tenant.impersonate.create');
    expect(audit).toHaveLength(1);
    expect(audit[0].actorType).toBe('PLATFORM');
    expect(audit[0].actorId).toBe(OP);
  });
});
