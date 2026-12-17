/**
 * Golden equivalence, platform P9-D residue converts: offers
 * apply/redemption whole-op (billing.money; operator + SYSTEM
 * tenant identity), standalone trusted-deposit sweep (gated
 * audit), basket pricing.reads rows. Real embedded PostgreSQL.
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import { Client } from 'pg';
import { PlatformDatabaseService, mintOperatorContext, mintSystemContext } from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import { applyOfferToInvoiceRow, applyUnappliedPaidDepositsRow, NoDepositApplyError } from '../../src/billing/billing.money.drizzle';
import { providerPriceRows, activeSuperadminEmails } from '../../src/pricing/pricing.drizzle';
const MONEY_PURPOSE = 'billing.money';
const OP = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222222';
const T2 = '33333333-3333-4333-8333-333333333333';
const OLD = '2026-12-01T00:00:00.000';
const SETTINGS = {
  email: { unit: 'PER_EMAIL', pricePerUnit: 0.5, freeAllowance: 10, lowBalanceThreshold: 3, expiry: { mode: 'NONE', days: 90, warnDays: 7 } },
  sms: { unit: 'PER_SMS', pricePerUnit: 0.5, freeAllowance: 10, lowBalanceThreshold: 3, expiry: { mode: 'NONE', days: 90, warnDays: 7 } },
};
const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','DELETED');
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','EXPIRED');
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY','YEARLY','CUSTOM','ONE_TIME');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TYPE "PaymentProofStatus" AS ENUM ('PENDING','APPROVED','REJECTED');
CREATE TYPE "PurchaseType" AS ENUM ('SETUP_FEE','LIMIT_INCREASE','RATE_TIER','FEATURE_UNLOCK');
CREATE TYPE "PurchaseStatus" AS ENUM ('PENDING','PAID','APPLIED','CANCELLED');
CREATE TYPE "EmailLotSource" AS ENUM ('FREE_GRANT','TOPUP','ADJUSTMENT');
CREATE TYPE "EmailLedgerKind" AS ENUM ('GRANT','SEND','EXPIRE','ADJUSTMENT');
CREATE TYPE "EmailTopUpStatus" AS ENUM ('PENDING','PAID','VOID');
CREATE TYPE "SmsLotSource" AS ENUM ('FREE_GRANT','TOPUP','ADJUSTMENT');
CREATE TYPE "SmsLedgerKind" AS ENUM ('GRANT','SEND','EXPIRE','ADJUSTMENT');
CREATE TYPE "SmsTopUpStatus" AS ENUM ('PENDING','PAID','VOID');
CREATE TYPE "PlatformUserRole" AS ENUM ('SUPERADMIN','BILLING','SUPPORT','READONLY');
CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE','DISABLED');
CREATE TYPE "CouponType" AS ENUM ('PERCENT','FIXED');
CREATE TYPE "CouponDuration" AS ENUM ('ONCE','FOREVER','MONTHS');
CREATE TYPE "ProviderPriceSource" AS ENUM ('API','MANUAL','QUOTE');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL, "role" "PlatformUserRole" NOT NULL,
  "status" "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE'
);
CREATE TABLE "Coupon" (
  "id" TEXT NOT NULL PRIMARY KEY, "code" TEXT NOT NULL UNIQUE,
  "type" "CouponType" NOT NULL, "value" DECIMAL(12,2) NOT NULL,
  "duration" "CouponDuration" NOT NULL DEFAULT 'ONCE',
  "durationMonths" INTEGER, "planIds" TEXT[] NOT NULL DEFAULT '{}',
  "maxRedemptions" INTEGER, "redeemedCount" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3), "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "CouponRedemption" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "couponId" TEXT NOT NULL REFERENCES "Coupon"("id"),
  "tenantId" TEXT NOT NULL,
  "invoiceId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("couponId","tenantId")
);
CREATE TABLE "ProviderPrice" (
  "id" TEXT NOT NULL PRIMARY KEY, "provider" TEXT NOT NULL,
  "specKey" TEXT NOT NULL, "amountBdt" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "source" "ProviderPriceSource" NOT NULL, "fetchedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "ownerEmail" TEXT NOT NULL,
  "status" "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
  "trialEndsAt" TIMESTAMP(3), "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3), "graceEndsAt" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"("id") ON DELETE SET NULL,
  "tenantId" TEXT REFERENCES "Tenant"("id") ON DELETE SET NULL,
  "action" TEXT NOT NULL, "entity" TEXT NOT NULL, "entityId" TEXT,
  "before" JSONB, "after" JSONB, "ip" TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "PlanVersion" (
  "id" TEXT NOT NULL PRIMARY KEY, "planId" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "interval" "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, "features" TEXT[] NOT NULL DEFAULT '{}',
  "limits" JSONB NOT NULL DEFAULT '{}'
);
CREATE TABLE "Subscription" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL UNIQUE REFERENCES "Tenant"("id"),
  "planVersionId" TEXT NOT NULL REFERENCES "PlanVersion"("id"),
  "status" "SubscriptionStatus" NOT NULL DEFAULT 'TRIAL',
  "currentPeriodStart" TIMESTAMP(3) NOT NULL,
  "currentPeriodEnd" TIMESTAMP(3) NOT NULL,
  "trialEndsAt" TIMESTAMP(3),
  "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
  "canceledAt" TIMESTAMP(3), "endedAt" TIMESTAMP(3),
  "entitlementsSnapshot" JSONB NOT NULL DEFAULT '{}',
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Invoice" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "subscriptionId" TEXT,
  "number" TEXT NOT NULL UNIQUE,
  "status" "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
  "subtotal" DECIMAL(12,2) NOT NULL,
  "discount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "tax" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "total" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "dueAt" TIMESTAMP(3) NOT NULL, "paidAt" TIMESTAMP(3),
  "periodStart" TIMESTAMP(3), "periodEnd" TIMESTAMP(3),
  "notes" TEXT, "kind" "InvoiceKind" NOT NULL DEFAULT 'MANUAL',
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "InvoiceLine" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "invoiceId" TEXT NOT NULL REFERENCES "Invoice"("id"),
  "description" TEXT NOT NULL, "quantity" INTEGER NOT NULL DEFAULT 1,
  "unitPrice" DECIMAL(12,2) NOT NULL, "amount" DECIMAL(12,2) NOT NULL
);
CREATE TABLE "PaymentProof" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "invoiceId" TEXT NOT NULL REFERENCES "Invoice"("id"),
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "methodId" TEXT NOT NULL, "amount" DECIMAL(12,2) NOT NULL,
  "transactionId" TEXT NOT NULL,
  "status" "PaymentProofStatus" NOT NULL DEFAULT 'PENDING',
  "reviewedBy" TEXT, "reviewedAt" TIMESTAMP(3), "rejectionReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Payment" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "invoiceId" TEXT NOT NULL REFERENCES "Invoice"("id"),
  "tenantId" TEXT NOT NULL, "methodId" TEXT NOT NULL, "proofId" TEXT,
  "amount" DECIMAL(12,2) NOT NULL, "currency" TEXT NOT NULL DEFAULT 'BDT',
  "reference" TEXT, "receivedAt" TIMESTAMP(3) NOT NULL,
  "recordedBy" TEXT, "createdAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "CreditNote" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "amount" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "reason" TEXT NOT NULL, "appliedInvoiceId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "TenantPurchase" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "subscriptionId" TEXT, "type" "PurchaseType" NOT NULL,
  "feeKey" TEXT NOT NULL, "label" TEXT NOT NULL DEFAULT '',
  "amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "effect" JSONB NOT NULL DEFAULT '{}',
  "status" "PurchaseStatus" NOT NULL DEFAULT 'PENDING',
  "invoiceId" TEXT UNIQUE, "appliedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "TenantLimitOverride" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "key" TEXT NOT NULL, "value" INTEGER NOT NULL, "note" TEXT,
  "createdBy" TEXT, "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("tenantId","key")
);
CREATE TABLE "TenantPricingOverride" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "key" TEXT NOT NULL, "value" DECIMAL(12,4) NOT NULL, "note" TEXT,
  "createdBy" TEXT, "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("tenantId","key")
);
CREATE TABLE "PostpaidGrant" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "metric" TEXT NOT NULL, "grantedById" TEXT, "reason" TEXT,
  "revokedAt" TIMESTAMP(3), "revokedById" TEXT,
  "depositHeldAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "peakMonthlyAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("tenantId","metric")
);
CREATE TABLE "TenantEmailAccount" (
  "tenantId" TEXT NOT NULL PRIMARY KEY REFERENCES "Tenant"("id"),
  "balanceCached" INTEGER NOT NULL DEFAULT 0,
  "freeGrantClaimed" BOOLEAN NOT NULL DEFAULT false,
  "lowBalanceNotifiedAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "EmailTopUp" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL UNIQUE REFERENCES "Invoice"("id"),
  "amountBDT" DECIMAL(12,2) NOT NULL, "emailsGranted" INTEGER NOT NULL,
  "rateSnapshot" JSONB NOT NULL DEFAULT '{}',
  "status" "EmailTopUpStatus" NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "paidAt" TIMESTAMP(3)
);
CREATE TABLE "EmailBalanceLot" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "source" "EmailLotSource" NOT NULL, "emailsTotal" INTEGER NOT NULL,
  "emailsRemaining" INTEGER NOT NULL, "expiresAt" TIMESTAMP(3),
  "topUpId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "EmailBalanceLedger" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "lotId" TEXT, "kind" "EmailLedgerKind" NOT NULL,
  "delta" INTEGER NOT NULL, "balanceAfter" INTEGER NOT NULL,
  "reference" TEXT, "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "TenantSmsAccount" (
  "tenantId" TEXT NOT NULL PRIMARY KEY REFERENCES "Tenant"("id"),
  "balanceCached" INTEGER NOT NULL DEFAULT 0,
  "freeGrantClaimed" BOOLEAN NOT NULL DEFAULT false,
  "lowBalanceNotifiedAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "SmsTopUp" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL UNIQUE REFERENCES "Invoice"("id"),
  "amountBDT" DECIMAL(12,2) NOT NULL, "smsGranted" INTEGER NOT NULL,
  "rateSnapshot" JSONB NOT NULL DEFAULT '{}',
  "status" "SmsTopUpStatus" NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "paidAt" TIMESTAMP(3)
);
CREATE TABLE "SmsBalanceLot" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "source" "SmsLotSource" NOT NULL, "smsTotal" INTEGER NOT NULL,
  "smsRemaining" INTEGER NOT NULL, "expiresAt" TIMESTAMP(3),
  "topUpId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "SmsBalanceLedger" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "lotId" TEXT, "kind" "SmsLedgerKind" NOT NULL,
  "delta" INTEGER NOT NULL, "balanceAfter" INTEGER NOT NULL,
  "reference" TEXT, "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "Tenant","Subscription","Invoice","InvoiceLine","PaymentProof",
  "Payment","CreditNote","TenantPurchase","TenantLimitOverride",
  "TenantPricingOverride","PostpaidGrant","TenantEmailAccount",
  "EmailTopUp","EmailBalanceLot","EmailBalanceLedger",
  "TenantSmsAccount","SmsTopUp","SmsBalanceLot","SmsBalanceLedger",
  "Coupon","CouponRedemption"
  TO platform_app;
GRANT SELECT ON "PlanVersion","PlatformUser","ProviderPrice" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden; let db; let owner; let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const opCtx = (role = 'BILLING') => mintOperatorContext({ operatorId: OP, role, purpose: MONEY_PURPOSE, operationClass: 'money' });
const money = (fn, audit) => db.withPlatform(opCtx(), fn, { audit });
const sysMoney = (job, fn, audit) => db.withPlatform(mintSystemContext({ job, purpose: MONEY_PURPOSE, operationClass: 'money' }), fn, { audit });
async function scalar(sql, params = []) { const r = await owner.query(sql, params); return r.rows[0]; }
async function auditCount(action, tenantId) {
  const r = await scalar('SELECT count(*)::text AS c FROM "AuditLog" WHERE action = $1 AND "tenantId" = $2', [action, tenantId]);
  return Number(r.c);
}
async function seedTenant(id, slug, status = 'ACTIVE') {
  await owner.query('INSERT INTO "Tenant" (id,name,slug,"ownerEmail",status,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6)',
    [id, slug.toUpperCase(), slug, 'owner@example.com', status, OLD]);
}
async function seedInvoice(tenantId, subtotal, opts = {}) {
  const id = uid();
  await owner.query(
    'INSERT INTO "Invoice" (id,"tenantId","subscriptionId",number,status,subtotal,discount,tax,total,currency,"dueAt","periodStart","periodEnd",kind,metadata,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$15)',
    [id, tenantId, opts.subscriptionId ?? null, `INV-P9D-${seq}`, opts.status ?? 'OPEN',
     subtotal, opts.tax ?? '0.00', opts.total ?? subtotal, 'BDT', '2027-01-01T00:00:00.000',
     opts.periodStart ?? null, opts.periodEnd ?? null, opts.kind ?? 'MANUAL',
     JSON.stringify(opts.metadata ?? {}), OLD]);
  return id;
}
async function seedCoupon(code, type, value, opts = {}) {
  const id = uid();
  await owner.query(
    'INSERT INTO "Coupon" (id,code,type,value,duration,"planIds","maxRedemptions","redeemedCount","expiresAt","isActive","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [id, code, type, value, 'ONCE', opts.planIds ?? [], opts.maxRedemptions ?? null,
     opts.redeemedCount ?? 0, opts.expiresAt ?? null, opts.isActive ?? true, OLD]);
  return id;
}
const offerAudit = (invoiceId) => (r) => ({
  tenantId: r.tenantId, action: 'billing.offer.redeemed', entity: 'Coupon',
  entityId: r.coupon.id,
  after: { code: 'X', invoiceId, discount: r.discount, invoiceStatus: r.invoiceStatus },
});

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(`[golden-p9d] mode=${golden.mode} server=${golden.serverVersion}`);
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" (id,email,"passwordHash",role,status) VALUES ($1,$2,$3,$4,$5)',
    [OP, 'op@example.com', 'hash-SECRET', 'BILLING', 'ACTIVE']);
  await seedTenant(T1, 'tenant1', 'PAST_DUE');
  await seedTenant(T2, 'tenant2', 'ACTIVE');
  db = new PlatformDatabaseService({ config: {
    enabled: true, connectionString: golden.appUrl, poolMax: 4,
    idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000,
    statementTimeoutMs: 30000, lockTimeoutMs: 5000,
    idleInTransactionTimeoutMs: 60000,
    applicationName: 'ecomate-platform-golden-p9d',
  } });
}, 120000);
afterAll(async () => { await db?.onModuleDestroy?.(); await owner?.end(); await golden?.stop(); });

describe('P9-D offers apply whole-op', () => {
  it('percent discount exact + tax recompute + redemption + audit in-tx', async () => {
    const inv = await seedInvoice(T2, '4.27', { tax: '0.43', total: '4.70' });
    await seedCoupon('HALF', 'PERCENT', '50.00');
    const r = await money((tx) => applyOfferToInvoiceRow(tx, {
      invoiceId: inv, code: 'HALF', tax: { ratePercent: 10, inclusive: false }, settings: SETTINGS,
    }), offerAudit(inv));
    // exact: 50% of 4.27 = 2.135 -> 2.14 HALF_UP (float round2: 2.13)
    expect(r.discount).toBe(2.14);
    expect(Number(r.invoice.tax)).toBe(0.21); // (4.27-2.14)*10% = 0.213 -> 0.21
    expect(Number(r.invoice.total)).toBe(2.34);
    expect(r.invoiceStatus).toBe('OPEN');
    const c = await scalar('SELECT "redeemedCount" FROM "Coupon" WHERE code=$1', ['HALF']);
    expect(c.redeemedCount).toBe(1);
    expect(await auditCount('billing.offer.redeemed', T2)).toBe(1);
  });

  it('zero-total settles PAID + extends + reactivates (SYSTEM tenant path)', async () => {
    const pvId = uid(); const subId = uid(); const planId = uid();
    await owner.query('INSERT INTO "PlanVersion" (id,"planId",interval,features,limits) VALUES ($1,$2,$3,$4,$5::jsonb)',
      [pvId, planId, 'MONTHLY', ['orders'], JSON.stringify({ orders: 100 })]);
    await owner.query('INSERT INTO "Subscription" (id,"tenantId","planVersionId",status,"currentPeriodStart","currentPeriodEnd","entitlementsSnapshot","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)',
      [subId, T1, pvId, 'PAST_DUE', '2026-11-10T00:00:00.000', '2026-12-10T00:00:00.000',
       JSON.stringify({ features: ['orders'], limits: { orders: 100 } }), OLD]);
    const inv = await seedInvoice(T1, '999.00', { subscriptionId: subId, kind: 'SUBSCRIPTION',
      periodStart: '2026-12-10T00:00:00.000', periodEnd: '2027-01-10T00:00:00.000' });
    await seedCoupon('FREE100', 'PERCENT', '100.00', { planIds: [planId] });
    const r = await sysMoney('billing.offer-tenant-redeem', (tx) => applyOfferToInvoiceRow(tx, {
      invoiceId: inv, code: 'FREE100', expectedTenantId: T1,
      tax: { ratePercent: 0, inclusive: false }, settings: SETTINGS,
    }), offerAudit(inv));
    expect(r.invoiceStatus).toBe('PAID');
    expect(r.activated).toBe(true);
    expect(r.reactivated).toBe(true);
    const t = await scalar('SELECT status::text AS s FROM "Tenant" WHERE id=$1', [T1]);
    expect(t.s).toBe('ACTIVE');
    const a = await scalar('SELECT "actorType"::text AS t, "actorId" FROM "AuditLog" WHERE action=$1 AND "tenantId"=$2',
      ['billing.offer.redeemed', T1]);
    expect(a.t).toBe('SYSTEM'); expect(a.actorId).toBeNull();
  });

  it('expected-tenant mismatch = NotFound, no redemption, no audit', async () => {
    const inv = await seedInvoice(T2, '100.00');
    await seedCoupon('FIXED10', 'FIXED', '10.00');
    await expect(sysMoney('billing.offer-tenant-redeem', (tx) => applyOfferToInvoiceRow(tx, {
      invoiceId: inv, code: 'FIXED10', expectedTenantId: T1,
      tax: { ratePercent: 0, inclusive: false }, settings: SETTINGS,
    }), offerAudit(inv))).rejects.toThrow('Invoice not found');
    const c = await scalar('SELECT "redeemedCount" FROM "Coupon" WHERE code=$1', ['FIXED10']);
    expect(c.redeemedCount).toBe(0);
  });

  it('already-redeemed + expired + cap + plan-scope errors, order before OPEN', async () => {
    const inv = await seedInvoice(T2, '100.00', { status: 'PAID' });
    await expect(money((tx) => applyOfferToInvoiceRow(tx, {
      invoiceId: inv, code: 'HALF', tax: { ratePercent: 0, inclusive: false }, settings: SETTINGS,
    }), offerAudit(inv))).rejects.toThrow('already redeemed');
    await seedCoupon('OLD1', 'FIXED', '5.00', { expiresAt: '2026-01-01T00:00:00.000' });
    const inv2 = await seedInvoice(T2, '100.00');
    await expect(money((tx) => applyOfferToInvoiceRow(tx, {
      invoiceId: inv2, code: 'OLD1', tax: { ratePercent: 0, inclusive: false }, settings: SETTINGS,
    }), offerAudit(inv2))).rejects.toThrow('expired');
    await seedCoupon('CAPPED', 'FIXED', '5.00', { maxRedemptions: 1, redeemedCount: 1 });
    await expect(money((tx) => applyOfferToInvoiceRow(tx, {
      invoiceId: inv2, code: 'CAPPED', tax: { ratePercent: 0, inclusive: false }, settings: SETTINGS,
    }), offerAudit(inv2))).rejects.toThrow('redemption limit');
    await seedCoupon('SCOPED', 'FIXED', '5.00', { planIds: [uid()] });
    await expect(money((tx) => applyOfferToInvoiceRow(tx, {
      invoiceId: inv2, code: 'SCOPED', tax: { ratePercent: 0, inclusive: false }, settings: SETTINGS,
    }), offerAudit(inv2))).rejects.toThrow('does not apply to this plan');
  });

  it('payments present refuses discount change; D1 audit failure rolls back', async () => {
    const inv = await seedInvoice(T2, '100.00');
    await owner.query('INSERT INTO "Payment" (id,"invoiceId","tenantId","methodId",amount,"receivedAt","createdAt") VALUES ($1,$2,$3,$4,$5,$6,$6)',
      [uid(), inv, T2, uid(), '10.00', OLD]);
    await expect(money((tx) => applyOfferToInvoiceRow(tx, {
      invoiceId: inv, code: 'FIXED10', tax: { ratePercent: 0, inclusive: false }, settings: SETTINGS,
    }), offerAudit(inv))).rejects.toThrow('already has payments');
    const inv2 = await seedInvoice(T2, '100.00');
    await expect(money((tx) => applyOfferToInvoiceRow(tx, {
      invoiceId: inv2, code: 'FIXED10', tax: { ratePercent: 0, inclusive: false }, settings: SETTINGS,
    }), () => { throw new Error('audit boom'); })).rejects.toThrow();
    const row = await scalar('SELECT discount::text AS d FROM "Invoice" WHERE id=$1', [inv2]);
    expect(row.d).toBe('0.00');
    const red = await scalar('SELECT count(*)::text AS c FROM "CouponRedemption" WHERE "invoiceId"=$1', [inv2]);
    expect(red.c).toBe('0');
  });

  it('concurrent apply same coupon+tenant: exactly one wins', async () => {
    const t3 = uid(); await seedTenant(t3, 'tenant3', 'ACTIVE');
    const invA = await seedInvoice(t3, '100.00');
    const invB = await seedInvoice(t3, '100.00');
    await seedCoupon('RACE', 'FIXED', '10.00');
    const attempt = (inv) => money((tx) => applyOfferToInvoiceRow(tx, {
      invoiceId: inv, code: 'RACE', tax: { ratePercent: 0, inclusive: false }, settings: SETTINGS,
    }), offerAudit(inv));
    const results = await Promise.allSettled([attempt(invA), attempt(invB)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const c = await scalar('SELECT "redeemedCount" FROM "Coupon" WHERE code=$1', ['RACE']);
    expect(c.redeemedCount).toBe(1);
  });
});

describe('P9-D standalone deposit sweep + basket reads', () => {
  it('sweep applies once, gated audit; empty sweep sentinel no audit', async () => {
    const t4 = uid(); await seedTenant(t4, 'tenant4', 'ACTIVE');
    await owner.query('INSERT INTO "PostpaidGrant" (id,"tenantId",metric,"depositHeldAmount","peakMonthlyAmount","updatedAt") VALUES ($1,$2,$3,$4,$5,$6)',
      [uid(), t4, '*', '0.00', '500.00', OLD]);
    await seedInvoice(t4, '500.00', { status: 'PAID',
      metadata: { trustedDepositKind: 'initial', trustedDepositAmount: 500 } });
    const audit = (r) => ({ tenantId: t4, action: 'billing.trusted_postpaid.deposit_applied',
      entity: 'Tenant', entityId: t4, after: { applied: r.applied } });
    const r = await sysMoney('billing.trusted-deposit-sweep',
      (tx) => applyUnappliedPaidDepositsRow(tx, t4), audit);
    expect(r.applied).toBe(500);
    const g = await scalar('SELECT "depositHeldAmount"::text AS h FROM "PostpaidGrant" WHERE "tenantId"=$1', [t4]);
    expect(g.h).toBe('500.00');
    await expect(sysMoney('billing.trusted-deposit-sweep',
      (tx) => applyUnappliedPaidDepositsRow(tx, t4), audit)).rejects.toBeInstanceOf(NoDepositApplyError);
    expect(await auditCount('billing.trusted_postpaid.deposit_applied', t4)).toBe(1);
  });

  it('basket provider rows + superadmin emails (pricing.read)', async () => {
    await owner.query('INSERT INTO "PlatformUser" (id,email,"passwordHash",role,status) VALUES ($1,$2,$3,$4,$5),($6,$7,$3,$4,$8)',
      [uid(), 'admin@example.com', 'hash', 'SUPERADMIN', 'ACTIVE', uid(), 'off@example.com', 'DISABLED']);
    await owner.query('INSERT INTO "ProviderPrice" (id,provider,"specKey","amountBdt",source,"fetchedAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$6),($7,$2,$3,$8,$5,$9,$9)',
      [uid(), 'hetzner', 'vps', '650.00', 'MANUAL', '2026-12-01T00:00:00.000',
       uid(), '700.00', '2026-11-01T00:00:00.000']);
    const ctx = mintOperatorContext({ operatorId: OP, role: 'SUPERADMIN', purpose: 'pricing.read', operationClass: 'read' });
    const rows = await db.withPlatform(ctx, (tx) => providerPriceRows(tx));
    expect(rows).toHaveLength(2);
    expect(String(rows[0].amountBdt)).toBe('650');
    const admins = await db.withPlatform(ctx, (tx) => activeSuperadminEmails(tx));
    expect(admins).toEqual([{ email: 'admin@example.com' }]);
  });
});
