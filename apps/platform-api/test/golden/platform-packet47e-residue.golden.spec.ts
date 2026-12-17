/**
 * Golden, Packet47 batch E platform residue: billing caller-tx
 * leaf whole-op. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Scope: BillingService.applyPaidInvoiceEffects was a caller-tx
 * -only primitive (Packet32-D leaf applyPaidInvoiceEffectsRow).
 * Packet47-E adds the standalone (tx=null) whole-op dual-path
 * under the existing 'billing.money' closure/purpose (flag OFF
 * in production, no registry key/env change): invoice re-read
 * FOR UPDATE in-tx must be PAID, purchase claim + email/SMS
 * top-up claims + trusted-deposit apply on transition (exact
 * bignumber HALF_UP 2dp once; RATE_TIER 4dp once) + subscription
 * extension (METERED anchor) + tenant reactivation, D1 audit
 * descriptor in-tx fail-closed — missing/not-PAID invoice and
 * no-mutation replays roll back with no AuditLog row and no
 * double credit/hold (exactly-once). Caller-tx legs keep the
 * Prisma primitive byte-identical. Leads claim legs untouched
 * (claim-soak/D6 gate respected; packet41e audit-null golden
 * re-run separately).
 */
// @ts-nocheck
process.env.TZ = 'UTC';
jest.mock('nodemailer', () => ({ __esModule: true, default: {} }), {
  virtual: true,
});
import { Client } from 'pg';
import {
  ClosureFlagsService,
  PlatformDatabaseService,
} from '../../src/database';
import { BillingService } from '../../src/billing/billing.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const OP = '22222222-2222-4222-8222-222222222222';
const ACTOR = { id: OP, role: 'BILLING' };
const NOW = new Date('2026-12-18T00:00:00.000Z');
const SETTINGS = {
  getSaasSmtp: () => ({
    unit: 'PER_EMAIL',
    pricePerUnit: 0.5,
    freeAllowance: 10,
    lowBalanceThreshold: 3,
    expiry: { mode: 'NONE', days: 90, warnDays: 7 },
  }),
  getSaasSms: () => ({
    unit: 'PER_SMS',
    pricePerUnit: 0.5,
    freeAllowance: 10,
    lowBalanceThreshold: 3,
    expiry: { mode: 'NONE', days: 90, warnDays: 7 },
  }),
};

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','DELETED');
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','EXPIRED');
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY','YEARLY','CUSTOM','ONE_TIME');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TYPE "PurchaseType" AS ENUM ('SETUP_FEE','LIMIT_INCREASE','RATE_TIER','FEATURE_UNLOCK');
CREATE TYPE "PurchaseStatus" AS ENUM ('PENDING','PAID','APPLIED','CANCELLED');
CREATE TYPE "EmailLotSource" AS ENUM ('FREE_GRANT','TOPUP','ADJUSTMENT');
CREATE TYPE "EmailLedgerKind" AS ENUM ('GRANT','SEND','EXPIRE','ADJUSTMENT');
CREATE TYPE "EmailTopUpStatus" AS ENUM ('PENDING','PAID','VOID');
CREATE TYPE "SmsLotSource" AS ENUM ('FREE_GRANT','TOPUP','ADJUSTMENT');
CREATE TYPE "SmsLedgerKind" AS ENUM ('GRANT','SEND','EXPIRE','ADJUSTMENT');
CREATE TYPE "SmsTopUpStatus" AS ENUM ('PENDING','PAID','VOID');
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  "ownerEmail" TEXT NOT NULL,
  status "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
  "trialEndsAt" TIMESTAMP(3), "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3), "graceEndsAt" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "PlanVersion" (
  id TEXT PRIMARY KEY, "planId" TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  interval "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, features TEXT[] NOT NULL DEFAULT '{}',
  limits JSONB NOT NULL DEFAULT '{}');
CREATE TABLE "Subscription" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL UNIQUE,
  "planVersionId" TEXT NOT NULL,
  status "SubscriptionStatus" NOT NULL DEFAULT 'TRIAL',
  "currentPeriodStart" TIMESTAMP(3) NOT NULL,
  "currentPeriodEnd" TIMESTAMP(3) NOT NULL,
  "trialEndsAt" TIMESTAMP(3),
  "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
  "canceledAt" TIMESTAMP(3), "endedAt" TIMESTAMP(3),
  "entitlementsSnapshot" JSONB NOT NULL DEFAULT '{}',
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "Invoice" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "subscriptionId" TEXT, number TEXT NOT NULL UNIQUE,
  status "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
  subtotal DECIMAL(12,2) NOT NULL, discount DECIMAL(12,2) NOT NULL DEFAULT 0,
  tax DECIMAL(12,2) NOT NULL DEFAULT 0, total DECIMAL(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT', "dueAt" TIMESTAMP(3) NOT NULL,
  "paidAt" TIMESTAMP(3), "periodStart" TIMESTAMP(3),
  "periodEnd" TIMESTAMP(3), notes TEXT,
  kind "InvoiceKind" NOT NULL DEFAULT 'MANUAL',
  metadata JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "TenantPurchase" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "subscriptionId" TEXT, type "PurchaseType" NOT NULL,
  "feeKey" TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
  amount DECIMAL(12,2) NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'BDT', effect JSONB NOT NULL DEFAULT '{}',
  status "PurchaseStatus" NOT NULL DEFAULT 'PENDING',
  "invoiceId" TEXT UNIQUE, "appliedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "TenantLimitOverride" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, key TEXT NOT NULL,
  value INTEGER NOT NULL, note TEXT, "createdBy" TEXT, "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("tenantId", key));
CREATE TABLE "TenantPricingOverride" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, key TEXT NOT NULL,
  value DECIMAL(12,4) NOT NULL, note TEXT,
  "createdBy" TEXT, "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("tenantId", key));
CREATE TABLE "PostpaidGrant" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, metric TEXT NOT NULL,
  "grantedById" TEXT, reason TEXT, "revokedAt" TIMESTAMP(3),
  "revokedById" TEXT, "depositHeldAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "peakMonthlyAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL, UNIQUE ("tenantId", metric));
CREATE TABLE "TenantEmailAccount" (
  "tenantId" TEXT PRIMARY KEY, "balanceCached" INTEGER NOT NULL DEFAULT 0,
  "freeGrantClaimed" BOOLEAN NOT NULL DEFAULT false,
  "lowBalanceNotifiedAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "EmailTopUp" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL UNIQUE, "amountBDT" DECIMAL(12,2) NOT NULL,
  "emailsGranted" INTEGER NOT NULL, "rateSnapshot" JSONB NOT NULL DEFAULT '{}',
  status "EmailTopUpStatus" NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "paidAt" TIMESTAMP(3));
CREATE TABLE "EmailBalanceLot" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  source "EmailLotSource" NOT NULL, "emailsTotal" INTEGER NOT NULL,
  "emailsRemaining" INTEGER NOT NULL, "expiresAt" TIMESTAMP(3),
  "topUpId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "EmailBalanceLedger" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "lotId" TEXT,
  kind "EmailLedgerKind" NOT NULL, delta INTEGER NOT NULL,
  "balanceAfter" INTEGER NOT NULL, reference TEXT, note TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "TenantSmsAccount" (
  "tenantId" TEXT PRIMARY KEY, "balanceCached" INTEGER NOT NULL DEFAULT 0,
  "freeGrantClaimed" BOOLEAN NOT NULL DEFAULT false,
  "lowBalanceNotifiedAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "SmsTopUp" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL UNIQUE, "amountBDT" DECIMAL(12,2) NOT NULL,
  "smsGranted" INTEGER NOT NULL, "rateSnapshot" JSONB NOT NULL DEFAULT '{}',
  status "SmsTopUpStatus" NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "paidAt" TIMESTAMP(3));
CREATE TABLE "SmsBalanceLot" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  source "SmsLotSource" NOT NULL, "smsTotal" INTEGER NOT NULL,
  "smsRemaining" INTEGER NOT NULL, "expiresAt" TIMESTAMP(3),
  "topUpId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "SmsBalanceLedger" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "lotId" TEXT,
  kind "SmsLedgerKind" NOT NULL, delta INTEGER NOT NULL,
  "balanceAfter" INTEGER NOT NULL, reference TEXT, note TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "AuditLog" (
  id TEXT PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT, "tenantId" TEXT, action TEXT NOT NULL,
  entity TEXT NOT NULL, "entityId" TEXT, before JSONB, after JSONB,
  ip TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: GoldenDb;
let owner: Client;
let db: PlatformDatabaseService;
let seq = 0;
const uid = (p: string) => `${p}-47e-${++seq}`;

function flags(closures: string) {
  return new ClosureFlagsService({
    env: {
      PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
      PLATFORM_DRIZZLE_CLOSURES: closures,
    } as NodeJS.ProcessEnv,
    auditLog: () => undefined,
    warnLog: () => undefined,
  });
}
function prismaForbidden() {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        throw new Error(`Prisma touched on SQL path: ${String(prop)}`);
      },
    },
  );
}
function service(closures: string) {
  return new BillingService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    {} as never, {} as never, {} as never, {} as never,
    SETTINGS as never, {} as never, {} as never,
    undefined,
    db as never,
    flags(closures),
  );
}
async function seedTenant(status = 'PAST_DUE') {
  const id = uid('tenant');
  await owner.query(
    `INSERT INTO "Tenant" (id,name,slug,"ownerEmail",status,"updatedAt")
     VALUES ($1,$2,$3,'owner@example.com',$4::"TenantStatus",now())`,
    [id, id, id, status],
  );
  return { id, slug: id, status };
}
async function seedSubscription(tenantId: string, periodEnd = '2026-12-10T00:00:00.000') {
  const pvId = uid('pv');
  const subId = uid('sub');
  await owner.query(
    `INSERT INTO "PlanVersion" (id,"planId",interval,features,limits)
     VALUES ($1,$2,'MONTHLY',$3,$4::jsonb)`,
    [pvId, uid('plan'), ['orders'], JSON.stringify({ orders: 100 })],
  );
  await owner.query(
    `INSERT INTO "Subscription"
       (id,"tenantId","planVersionId",status,"currentPeriodStart",
        "currentPeriodEnd","entitlementsSnapshot","updatedAt")
     VALUES ($1,$2,$3,'PAST_DUE','2026-11-10T00:00:00.000',$4,$5::jsonb,now())`,
    [subId, tenantId, pvId, periodEnd,
     JSON.stringify({ features: ['orders'], limits: { orders: 100 } })],
  );
  return subId;
}
async function seedInvoice(tenantId: string, opts: any = {}) {
  const id = uid('inv');
  const number = `INV-47E-${seq}`;
  await owner.query(
    `INSERT INTO "Invoice"
       (id,"tenantId","subscriptionId",number,status,subtotal,total,"dueAt",
        "periodStart","periodEnd",kind,metadata,"createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,$5::"InvoiceStatus",1000,1000,now(),$6,$7,
             $8::"InvoiceKind",$9::jsonb,now(),now())`,
    [
      id, tenantId, opts.subscriptionId ?? null, number,
      opts.status ?? 'PAID', opts.periodStart ?? null,
      opts.periodEnd ?? null, opts.kind ?? 'SUBSCRIPTION',
      JSON.stringify(opts.metadata ?? {}),
    ],
  );
  return {
    id, number, kind: opts.kind ?? 'SUBSCRIPTION',
    subscriptionId: opts.subscriptionId ?? null,
    periodStart: opts.periodStart ? new Date(opts.periodStart) : null,
    periodEnd: opts.periodEnd ? new Date(opts.periodEnd) : null,
  };
}
async function auditRows(entityId: string) {
  const { rows } = await owner.query(
    `SELECT "actorType","actorId","tenantId",action,after FROM "AuditLog"
     WHERE "entityId"=$1 ORDER BY "createdAt", ctid`,
    [entityId],
  );
  return rows;
}
const NONE = { purchaseApplied: null, extended: null, reactivated: false };

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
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
      applicationName: 'ecomate-platform-golden-packet47e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('applyPaidInvoiceEffects standalone whole-op (billing.money, flag ON in golden only)', () => {
  it('all legs: purchase RATE_TIER + top-ups + exact deposit + extension + reactivation, one audit', async () => {
    const tenant = await seedTenant('PAST_DUE');
    const subId = await seedSubscription(tenant.id);
    const invoice = await seedInvoice(tenant.id, {
      subscriptionId: subId,
      periodStart: '2026-12-10T00:00:00.000Z',
      periodEnd: '2027-01-10T00:00:00.000Z',
      metadata: { trustedDepositAmount: 250.005, trustedDepositKind: 'initial' },
    });
    const purId = uid('pur');
    await owner.query(
      `INSERT INTO "TenantPurchase"
         (id,"tenantId","subscriptionId",type,"feeKey",effect,status,"invoiceId","updatedAt")
       VALUES ($1,$2,$3,'RATE_TIER','rate-tier',$4::jsonb,'PAID',$5,now())`,
      [purId, tenant.id, subId, JSON.stringify({ perOrderRate: 1.23455 }), invoice.id],
    );
    const emailTopUpId = uid('etop');
    const smsTopUpId = uid('stop');
    await owner.query(
      `INSERT INTO "EmailTopUp" (id,"tenantId","invoiceId","amountBDT","emailsGranted")
       VALUES ($1,$2,$3,50,100)`,
      [emailTopUpId, tenant.id, invoice.id],
    );
    await owner.query(
      `INSERT INTO "SmsTopUp" (id,"tenantId","invoiceId","amountBDT","smsGranted")
       VALUES ($1,$2,$3,25,50)`,
      [smsTopUpId, tenant.id, invoice.id],
    );
    await owner.query(
      `INSERT INTO "PostpaidGrant" (id,"tenantId",metric,"updatedAt")
       VALUES ($1,$2,'*',now())`,
      [uid('grant'), tenant.id],
    );

    const result = await service('billing.money').applyPaidInvoiceEffects(
      null, invoice, tenant, NOW, true, { actor: ACTOR },
    );
    expect(result.purchaseApplied).toEqual({ id: purId, type: 'RATE_TIER' });
    expect(result.extended).toEqual({
      currentPeriodStart: new Date('2026-12-10T00:00:00.000Z'),
      currentPeriodEnd: new Date('2027-01-10T00:00:00.000Z'),
    });
    expect(result.reactivated).toBe(true);

    const rate = await owner.query(
      `SELECT value::text AS value FROM "TenantPricingOverride"
       WHERE "tenantId"=$1 AND key='per_order_rate'`,
      [tenant.id],
    );
    expect(rate.rows).toEqual([{ value: '1.2346' }]);
    const held = await owner.query(
      `SELECT "depositHeldAmount"::text AS held FROM "PostpaidGrant"
       WHERE "tenantId"=$1 AND metric='*'`,
      [tenant.id],
    );
    expect(held.rows).toEqual([{ held: '250.01' }]);
    const balances = await owner.query(
      `SELECT (SELECT "balanceCached" FROM "TenantEmailAccount" WHERE "tenantId"=$1) AS email,
              (SELECT "balanceCached" FROM "TenantSmsAccount" WHERE "tenantId"=$1) AS sms,
              (SELECT status::text FROM "Tenant" WHERE id=$1) AS tenant_status,
              (SELECT status::text FROM "Subscription" WHERE id=$2) AS sub_status`,
      [tenant.id, subId],
    );
    expect(balances.rows[0]).toEqual({
      email: 100, sms: 50, tenant_status: 'ACTIVE', sub_status: 'ACTIVE',
    });
    const audits = await auditRows(invoice.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'billing.invoice.paid_effects',
      actorType: 'PLATFORM',
      actorId: OP,
      tenantId: tenant.id,
      after: {
        invoiceNumber: invoice.number,
        kind: 'SUBSCRIPTION',
        transitioned: true,
        purchaseApplied: { id: purId, type: 'RATE_TIER' },
        extended: {
          currentPeriodStart: '2026-12-10T00:00:00.000Z',
          currentPeriodEnd: '2027-01-10T00:00:00.000Z',
        },
        reactivated: true,
        emailTopUp: { topUpId: emailTopUpId, emailsGranted: 100 },
        smsTopUp: { topUpId: smsTopUpId, smsGranted: 50 },
        depositApplied: 250.01,
      },
    });

    // Replay (transitioned=false): every claim already won -> none,
    // no second audit, balances/held unmoved.
    const replay = await service('billing.money').applyPaidInvoiceEffects(
      null, invoice, tenant, NOW, false, { actor: ACTOR },
    );
    expect(replay).toEqual(NONE);
    expect(await auditRows(invoice.id)).toHaveLength(1);
    const held2 = await owner.query(
      `SELECT "depositHeldAmount"::text AS held FROM "PostpaidGrant"
       WHERE "tenantId"=$1 AND metric='*'`,
      [tenant.id],
    );
    expect(held2.rows).toEqual([{ held: '250.01' }]);
  });

  it('METERED anchor extension only, audit depositApplied 0', async () => {
    const tenant = await seedTenant('ACTIVE');
    const subId = await seedSubscription(tenant.id, '2026-12-10T00:00:00.000');
    const invoice = await seedInvoice(tenant.id, {
      subscriptionId: subId, kind: 'METERED',
      periodStart: '2026-11-10T00:00:00.000Z',
      periodEnd: '2026-12-10T00:00:00.000Z',
    });
    const result = await service('billing.money').applyPaidInvoiceEffects(
      null, invoice, tenant, NOW, true, { actor: ACTOR },
    );
    expect(result).toEqual({
      purchaseApplied: null,
      extended: {
        currentPeriodStart: new Date('2026-12-10T00:00:00.000Z'),
        currentPeriodEnd: new Date('2027-01-10T00:00:00.000Z'),
      },
      reactivated: false,
    });
    const audits = await auditRows(invoice.id);
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toMatchObject({
      kind: 'METERED', depositApplied: 0, emailTopUp: null, smsTopUp: null,
    });
  });

  it('missing / OPEN invoice: none, no audit, purchase unmoved', async () => {
    const tenant = await seedTenant('ACTIVE');
    const svc = service('billing.money');
    await expect(
      svc.applyPaidInvoiceEffects(
        null,
        { id: 'inv-missing', number: 'X', kind: 'MANUAL', subscriptionId: null, periodStart: null, periodEnd: null },
        tenant, NOW, true, { actor: ACTOR },
      ),
    ).resolves.toEqual(NONE);
    const invoice = await seedInvoice(tenant.id, { status: 'OPEN', kind: 'ONE_TIME' });
    const purId = uid('pur');
    await owner.query(
      `INSERT INTO "TenantPurchase"
         (id,"tenantId",type,"feeKey",effect,status,"invoiceId","updatedAt")
       VALUES ($1,$2,'SETUP_FEE','setup','{}'::jsonb,'PENDING',$3,now())`,
      [purId, tenant.id, invoice.id],
    );
    await expect(
      svc.applyPaidInvoiceEffects(null, invoice, tenant, NOW, true, { actor: ACTOR }),
    ).resolves.toEqual(NONE);
    const pur = await owner.query(
      `SELECT status::text AS status FROM "TenantPurchase" WHERE id=$1`,
      [purId],
    );
    expect(pur.rows[0].status).toBe('PENDING');
    expect(await auditRows(invoice.id)).toHaveLength(0);
  });

  it('concurrent standalone applies: exactly one winner, one audit, credited once', async () => {
    const tenant = await seedTenant('ACTIVE');
    const invoice = await seedInvoice(tenant.id, { kind: 'TOPUP' });
    const purId = uid('pur');
    await owner.query(
      `INSERT INTO "TenantPurchase"
         (id,"tenantId",type,"feeKey",effect,status,"invoiceId","updatedAt")
       VALUES ($1,$2,'SETUP_FEE','setup','{}'::jsonb,'PAID',$3,now())`,
      [purId, tenant.id, invoice.id],
    );
    await owner.query(
      `INSERT INTO "EmailTopUp" (id,"tenantId","invoiceId","amountBDT","emailsGranted")
       VALUES ($1,$2,$3,50,100)`,
      [uid('etop'), tenant.id, invoice.id],
    );
    const svc = service('billing.money');
    const results = await Promise.all([
      svc.applyPaidInvoiceEffects(null, invoice, tenant, NOW, false, { actor: ACTOR }),
      svc.applyPaidInvoiceEffects(null, invoice, tenant, NOW, false, { actor: ACTOR }),
    ]);
    expect(results.filter((r) => r.purchaseApplied !== null)).toHaveLength(1);
    expect(results.filter((r) => r.purchaseApplied === null)).toEqual([NONE]);
    expect(await auditRows(invoice.id)).toHaveLength(1);
    const bal = await owner.query(
      `SELECT "balanceCached" AS bal FROM "TenantEmailAccount" WHERE "tenantId"=$1`,
      [tenant.id],
    );
    expect(bal.rows).toEqual([{ bal: 100 }]);
  });

  it('no identity / unregistered job / flag OFF stays Prisma, state unmoved', async () => {
    const tenant = await seedTenant('ACTIVE');
    const invoice = await seedInvoice(tenant.id, { kind: 'ONE_TIME' });
    const purId = uid('pur');
    await owner.query(
      `INSERT INTO "TenantPurchase"
         (id,"tenantId",type,"feeKey",effect,status,"invoiceId","updatedAt")
       VALUES ($1,$2,'SETUP_FEE','setup','{}'::jsonb,'PAID',$3,now())`,
      [purId, tenant.id, invoice.id],
    );
    await expect(
      service('billing.money').applyPaidInvoiceEffects(null, invoice, tenant, NOW, false),
    ).rejects.toThrow(/Prisma touched/);
    await expect(
      service('billing.money').applyPaidInvoiceEffects(
        null, invoice, tenant, NOW, false,
        { systemJob: 'billing-not-registered' } as never,
      ),
    ).rejects.toThrow(/Prisma touched/);
    await expect(
      service('').applyPaidInvoiceEffects(
        null, invoice, tenant, NOW, false, { actor: ACTOR },
      ),
    ).rejects.toThrow(/Prisma touched/);
    const pur = await owner.query(
      `SELECT status::text AS status FROM "TenantPurchase" WHERE id=$1`,
      [purId],
    );
    expect(pur.rows[0].status).toBe('PAID');
    expect(await auditRows(invoice.id)).toHaveLength(0);
  });
});
