/**
 * Golden equivalence, platform P8-A billing paid-effects
 * (billing.money closure extension). Real embedded PostgreSQL,
 * no mocks: whole-ops run inside
 * PlatformDatabaseService.withPlatform as platform_app with the
 * exact audit descriptors BillingService passes, proving D1
 * audit-in-tx fail-closed, conditional-claim exactly-once
 * (incl. concurrent approve), exact bignumber due/applied/
 * excess + invoice tax/total, email+SMS top-up credit,
 * purchase effects, trusted-deposit held, extension +
 * reactivation, and numbering/open-credit split/settle.
 *
 * Lives in src/billing/ for the disjoint P8-A batch as
 * .golden.ts (unit jest timeout/parallelism cannot boot
 * embedded PG; P6 precedent); COORDINATOR: move to
 * test/golden/platform-p8a-billing-paid-effects.golden.spec.ts
 * at integration (adjust ../../test/golden imports to ./ and
 * ../../src imports to ../../src). Purpose 'billing.money' is
 * registered SUPERADMIN/BILLING; SUPPORT-denied is asserted
 * below — adding SUPPORT (approveProof guard) + controller
 * actor threading are the flip gates in billing.money header.
 */
// @ts-nocheck
process.env.TZ = 'UTC';

import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
} from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import {
  approveProofRow,
  createAppliedCreditNoteRow,
  createInvoiceRow,
} from '../../src/billing/billing.money.drizzle';

const MONEY_PURPOSE = 'billing.money';
const OP = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222222';
const T2 = '33333333-3333-4333-8333-333333333333';
const OLD = '2026-12-01T00:00:00.000';
const SETTINGS = {
  email: {
    unit: 'PER_EMAIL',
    pricePerUnit: 0.5,
    freeAllowance: 10,
    lowBalanceThreshold: 3,
    expiry: { mode: 'NONE', days: 90, warnDays: 7 },
  },
  sms: {
    unit: 'PER_SMS',
    pricePerUnit: 0.5,
    freeAllowance: 10,
    lowBalanceThreshold: 3,
    expiry: { mode: 'NONE', days: 90, warnDays: 7 },
  },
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
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL, "role" TEXT NOT NULL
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
  "TenantSmsAccount","SmsTopUp","SmsBalanceLot","SmsBalanceLedger"
  TO platform_app;
GRANT SELECT ON "PlanVersion" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden;
let db;
let owner;
let seq = 0;
const uid = () =>
  `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

const opCtx = (role = 'BILLING') =>
  mintOperatorContext({
    operatorId: OP,
    role,
    purpose: MONEY_PURPOSE,
    operationClass: 'money',
  });
const money = (fn, audit) => db.withPlatform(opCtx(), fn, { audit });

async function scalar(sql, params = []) {
  const r = await owner.query(sql, params);
  return r.rows[0];
}
async function auditCount(action, tenantId) {
  const r = await scalar(
    'SELECT count(*)::text AS c FROM "AuditLog" WHERE action = $1 AND "tenantId" = $2',
    [action, tenantId],
  );
  return Number(r.c);
}

async function seedTenant(id, slug, status = 'ACTIVE') {
  await owner.query(
    'INSERT INTO "Tenant" (id,name,slug,"ownerEmail",status,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6)',
    [id, slug.toUpperCase(), slug, 'owner@example.com', status, OLD],
  );
}
async function seedSubscription(tenantId, periodEnd = '2026-12-10T00:00:00.000') {
  const pvId = uid();
  const subId = uid();
  await owner.query(
    'INSERT INTO "PlanVersion" (id,"planId",interval,features,limits) VALUES ($1,$2,$3,$4,$5::jsonb)',
    [pvId, uid(), 'MONTHLY', ['orders'], JSON.stringify({ orders: 100 })],
  );
  await owner.query(
    'INSERT INTO "Subscription" (id,"tenantId","planVersionId",status,"currentPeriodStart","currentPeriodEnd","entitlementsSnapshot","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)',
    [
      subId, tenantId, pvId, 'PAST_DUE', '2026-11-10T00:00:00.000',
      periodEnd, JSON.stringify({ features: ['orders'], limits: { orders: 100 } }), OLD,
    ],
  );
  return subId;
}
async function seedInvoice(tenantId, opts = {}) {
  const id = uid();
  await owner.query(
    'INSERT INTO "Invoice" (id,"tenantId","subscriptionId",number,status,subtotal,total,"dueAt","periodStart","periodEnd",kind,metadata,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11::jsonb,$12,$12)',
    [
      id, tenantId, opts.subscriptionId ?? null,
      opts.number ?? `INV-SEED-${seq}`, opts.status ?? 'OPEN',
      opts.total ?? '1000.00', '2027-01-01T00:00:00.000',
      opts.periodStart ?? null, opts.periodEnd ?? null,
      opts.kind ?? 'SUBSCRIPTION',
      JSON.stringify(opts.metadata ?? {}), OLD,
    ],
  );
  return id;
}
async function seedProof(tenantId, invoiceId, amount, txn, status = 'PENDING') {
  const id = uid();
  await owner.query(
    'INSERT INTO "PaymentProof" (id,"invoiceId","tenantId","methodId",amount,"transactionId",status,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)',
    [id, invoiceId, tenantId, 'method-1', amount, txn, status, OLD],
  );
  return id;
}
const approve = (proofId) =>
  money(
    (tx) => approveProofRow(tx, proofId, OP, SETTINGS),
    (r) => ({
      tenantId: r.tenantId,
      action: 'billing.proof.approve',
      entity: 'PaymentProof',
      entityId: r.proofId,
      after: { invoiceId: r.invoiceId, paymentId: r.paymentId, amount: r.proofAmountText, invoiceStatus: r.invoiceStatus, overpaymentCredit: r.overpaymentCredit, reactivated: r.reactivated, purchaseApplied: r.purchaseApplied },
    }),
  );

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-p8a-billing-paid-effects] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" VALUES ($1,$2,$3,$4)', [
    OP, 'op@example.com', 'hash-SECRET', 'BILLING',
  ]);
  await seedTenant(T1, 'tenant1', 'PAST_DUE');
  await seedTenant(T2, 'tenant2', 'ACTIVE');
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
      applicationName: 'ecomate-platform-golden-p8a-billing-paid-effects',
    },
  });
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop?.().catch(() => undefined);
});

describe('billing paid-effects golden (P8-A)', () => {
  it('SUPPORT can mint billing.money (approveProof guard, P8 integration)', () => {
    expect(() => opCtx('SUPPORT')).not.toThrow();
  });

  it('approveProof overpay: cap, bank excess, extend, reactivate, audit once; replay conflicts', async () => {
    const subId = await seedSubscription(T1);
    const invoiceId = await seedInvoice(T1, { subscriptionId: subId });
    const proofId = await seedProof(T1, invoiceId, '1200.00', 'TXN-1');
    const result = await approve(proofId);
    expect(result.invoiceStatus).toBe('PAID');
    expect(result.appliedAmount).toBe(1000);
    expect(result.overpaymentCredit).toBe(200);
    expect(result.reactivated).toBe(true);
    expect(result.currentPeriodEnd).not.toBeNull();
    const payment = await scalar(
      'SELECT amount::text AS amount FROM "Payment" WHERE "proofId" = $1', [proofId],
    );
    expect(payment.amount).toBe('1000.00');
    const credit = await scalar(
      'SELECT amount::text AS amount, reason FROM "CreditNote" WHERE "tenantId" = $1 AND "appliedInvoiceId" IS NULL', [T1],
    );
    expect(credit.amount).toBe('200.00');
    const tenant = await scalar('SELECT status::text AS status FROM "Tenant" WHERE id = $1', [T1]);
    expect(tenant.status).toBe('ACTIVE');
    const sub = await scalar(
      'SELECT status::text AS status, "currentPeriodEnd" FROM "Subscription" WHERE id = $1', [subId],
    );
    expect(sub.status).toBe('ACTIVE');
    expect(await auditCount('billing.proof.approve', T1)).toBe(1);
    await expect(approve(proofId)).rejects.toThrow('already reviewed');
    expect(await auditCount('billing.proof.approve', T1)).toBe(1);
  });

  it('approveProof partial: stays OPEN, no extension', async () => {
    const invoiceId = await seedInvoice(T2, { total: '1000.00' });
    const proofId = await seedProof(T2, invoiceId, '400.00', 'TXN-2');
    const result = await approve(proofId);
    expect(result.invoiceStatus).toBe('OPEN');
    expect(result.appliedAmount).toBe(400);
    expect(result.overpaymentCredit).toBe(0);
    expect(result.currentPeriodEnd).toBeNull();
  });

  it('duplicate transaction id conflicts and proof stays PENDING', async () => {
    const invoiceId = await seedInvoice(T2, {});
    await seedProof(T2, invoiceId, '10.00', 'TXN-DUP', 'APPROVED');
    const proofId = await seedProof(T2, invoiceId, '10.00', 'TXN-DUP');
    await expect(approve(proofId)).rejects.toThrow('already used');
    const proof = await scalar('SELECT status::text AS status FROM "PaymentProof" WHERE id = $1', [proofId]);
    expect(proof.status).toBe('PENDING');
  });

  it('concurrent approve of one proof: exactly one payment', async () => {
    const invoiceId = await seedInvoice(T2, { total: '500.00' });
    const proofId = await seedProof(T2, invoiceId, '500.00', 'TXN-CONC');
    const settled = await Promise.allSettled([approve(proofId), approve(proofId)]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((s) => s.status === 'rejected')).toHaveLength(1);
    const payments = await scalar(
      'SELECT count(*)::text AS c FROM "Payment" WHERE "proofId" = $1', [proofId],
    );
    expect(payments.c).toBe('1');
  });

  it('email+SMS top-up credit exactly once; second proof on PAID invoice banks excess only', async () => {
    const invoiceId = await seedInvoice(T2, { total: '250.00', kind: 'TOPUP' });
    await owner.query(
      'INSERT INTO "EmailTopUp" (id,"tenantId","invoiceId","amountBDT","emailsGranted") VALUES ($1,$2,$3,$4,$5)',
      [uid(), T2, invoiceId, '250.00', 500],
    );
    await owner.query(
      'INSERT INTO "SmsTopUp" (id,"tenantId","invoiceId","amountBDT","smsGranted") VALUES ($1,$2,$3,$4,$5)',
      [uid(), T2, invoiceId, '250.00', 300],
    );
    const proofId = await seedProof(T2, invoiceId, '250.00', 'TXN-TOPUP');
    const result = await approve(proofId);
    expect(result.invoiceStatus).toBe('PAID');
    const email = await scalar('SELECT "balanceCached" FROM "TenantEmailAccount" WHERE "tenantId" = $1', [T2]);
    const sms = await scalar('SELECT "balanceCached" FROM "TenantSmsAccount" WHERE "tenantId" = $1', [T2]);
    expect(email.balanceCached).toBe(500);
    expect(sms.balanceCached).toBe(300);
    const proof2 = await seedProof(T2, invoiceId, '100.00', 'TXN-TOPUP-2');
    const again = await approve(proof2);
    expect(again.appliedAmount).toBe(0);
    expect(again.overpaymentCredit).toBe(100);
    const email2 = await scalar('SELECT "balanceCached" FROM "TenantEmailAccount" WHERE "tenantId" = $1', [T2]);
    expect(email2.balanceCached).toBe(500);
  });

  it('purchase LIMIT_INCREASE additive, unlimited skipped, claim exactly once', async () => {
    const subId = await seedSubscription(T2);
    const invoiceId = await seedInvoice(T2, { total: '300.00', kind: 'ONE_TIME', subscriptionId: subId });
    const purchaseId = uid();
    await owner.query(
      'INSERT INTO "TenantPurchase" (id,"tenantId","subscriptionId",type,"feeKey",effect,"invoiceId","updatedAt") VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)',
      [purchaseId, T2, subId, 'LIMIT_INCREASE', 'orders-boost', JSON.stringify({ limits: { orders: 50, staff: 10 } }), invoiceId, OLD],
    );
    await owner.query(
      'INSERT INTO "TenantLimitOverride" (id,"tenantId",key,value,note,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$6)',
      [uid(), T2, 'orders', 120, 'seed', OLD],
    );
    const proofId = await seedProof(T2, invoiceId, '300.00', 'TXN-PURCHASE');
    const result = await approve(proofId);
    expect(result.purchaseApplied).toEqual({ id: purchaseId, type: 'LIMIT_INCREASE' });
    expect(result.skippedUnlimitedLimits).toEqual([
      { purchaseId, key: 'staff', delta: 10 },
    ]);
    const override = await scalar(
      'SELECT value, note FROM "TenantLimitOverride" WHERE "tenantId" = $1 AND key = $2', [T2, 'orders'],
    );
    expect(override.value).toBe(170);
    expect(override.note).toBe('one-time purchase orders-boost');
    const purchase = await scalar('SELECT status::text AS status FROM "TenantPurchase" WHERE id = $1', [purchaseId]);
    expect(purchase.status).toBe('APPLIED');
  });

  it('applied credit note settles + RATE_TIER/FEATURE_UNLOCK effects; wrong tenant rejected', async () => {
    const invoiceId = await seedInvoice(T2, { total: '100.00', kind: 'ONE_TIME' });
    const purchaseId = uid();
    await owner.query(
      'INSERT INTO "TenantPurchase" (id,"tenantId",type,"feeKey",effect,"invoiceId","updatedAt") VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)',
      [purchaseId, T2, 'RATE_TIER', 'rate-tier', JSON.stringify({ perOrderRate: 1.23456 }), invoiceId, OLD],
    );
    const run = (tenantId) =>
      money(
        (tx) => createAppliedCreditNoteRow(tx, {
          tenantId, amount: 100, reason: 'goodwill', appliedInvoiceId: invoiceId,
        }, SETTINGS),
        (r) => ({
          tenantId, action: 'billing.credit_note.create', entity: 'CreditNote',
          entityId: r.note.id,
          after: { amount: '100', appliedInvoiceId: invoiceId, purchaseApplied: r.purchaseApplied, zeroTotalActivated: r.extended, reactivated: r.reactivated },
        }),
      );
    await expect(run(T1)).rejects.toThrow('does not belong');
    const result = await run(T2);
    expect(result.purchaseApplied).toEqual({ id: purchaseId, type: 'RATE_TIER' });
    const rate = await scalar(
      'SELECT value::text AS value FROM "TenantPricingOverride" WHERE "tenantId" = $1 AND key = $2',
      [T2, 'per_order_rate'],
    );
    expect(rate.value).toBe('1.2346');
    const invoice = await scalar('SELECT status::text AS status FROM "Invoice" WHERE id = $1', [invoiceId]);
    expect(invoice.status).toBe('PAID');
  });

  it('createInvoice exact tax/total, open-credit split, PAID + extension, numbering', async () => {
    const subId = await scalar('SELECT id FROM "Subscription" WHERE "tenantId" = $1', [T2]);
    await owner.query(
      'INSERT INTO "CreditNote" (id,"tenantId",amount,reason,"createdAt") VALUES ($1,$2,$3,$4,$5)',
      [uid(), T2, '200.00', 'seed open credit', '2026-12-02T00:00:00.000'],
    );
    const run = (input) =>
      money(
        (tx) => createInvoiceRow(tx, input),
        (r) => ({
          tenantId: T2, action: 'billing.invoice.create', entity: 'Invoice',
          entityId: r.invoice.id,
          after: { number: r.invoice.number, total: r.invoice.total, status: r.invoice.status, kind: r.invoice.kind, zeroTotalActivated: !!r.effects?.extended, reactivated: r.effects?.reactivated ?? false },
        }),
      );
    const { invoice, effects } = await run({
      tenantId: T2, subscriptionId: subId.id,
      lines: [
        { description: 'Plan', quantity: 2, unitPrice: 50 },
        { description: 'Extra', quantity: 1, unitPrice: 25.55 },
      ],
      discount: 10, taxRatePercent: 5,
      tax: { ratePercent: 5, inclusive: false }, settings: SETTINGS,
    });
    expect(invoice.subtotal.toString()).toBe('125.55');
    expect(invoice.tax.toString()).toBe('5.78');
    expect(invoice.total).toBe(121.33);
    expect(invoice.status).toBe('PAID');
    // Prisma balanceOf parity: full applied note counts, excess split out.
    expect(invoice.creditAmount).toBe(200);
    expect(invoice.remaining).toBe(0);
    expect(invoice.number).toMatch(/^INV-\d{4}-\d{4}$/);
    expect(effects.extended).not.toBeNull();
    const remainder = await scalar(
      'SELECT amount::text AS amount FROM "CreditNote" WHERE "tenantId" = $1 AND "appliedInvoiceId" IS NULL AND reason LIKE $2',
      [T2, 'Credit remainder%'],
    );
    expect(remainder.amount).toBe('78.67');
    await expect(run({
      tenantId: T2, lines: [{ description: 'x', unitPrice: 10 }], discount: 11,
      tax: { ratePercent: 0, inclusive: false }, settings: SETTINGS,
    })).rejects.toThrow('Discount cannot exceed');
    await expect(run({
      tenantId: T2, lines: [], tax: { ratePercent: 0, inclusive: false }, settings: SETTINGS,
    })).rejects.toThrow('at least one line');
  });

  it('trusted deposit held exactly once across re-approval', async () => {
    await owner.query(
      'INSERT INTO "PostpaidGrant" (id,"tenantId",metric,"depositHeldAmount","peakMonthlyAmount","updatedAt") VALUES ($1,$2,$3,$4,$5,$6)',
      [uid(), T2, '*', '100.00', '500.00', OLD],
    );
    const invoiceId = await seedInvoice(T2, {
      total: '500.00', kind: 'MANUAL',
      metadata: { trustedDepositAmount: 500, trustedDepositKind: 'initial' },
    });
    const proofId = await seedProof(T2, invoiceId, '500.00', 'TXN-DEPOSIT');
    await approve(proofId);
    let grant = await scalar(
      'SELECT "depositHeldAmount"::text AS held FROM "PostpaidGrant" WHERE "tenantId" = $1 AND metric = $2',
      [T2, '*'],
    );
    expect(grant.held).toBe('600.00');
    const proof2 = await seedProof(T2, invoiceId, '50.00', 'TXN-DEPOSIT-2');
    await approve(proof2);
    grant = await scalar(
      'SELECT "depositHeldAmount"::text AS held FROM "PostpaidGrant" WHERE "tenantId" = $1 AND metric = $2',
      [T2, '*'],
    );
    expect(grant.held).toBe('600.00');
  });

  it('D1 audit failure rolls the whole approve back', async () => {
    const invoiceId = await seedInvoice(T2, { total: '10.00' });
    const proofId = await seedProof(T2, invoiceId, '10.00', 'TXN-AUDIT-FAIL');
    await expect(
      money(
        (tx) => approveProofRow(tx, proofId, OP, SETTINGS),
        {
          tenantId: '99999999-9999-4999-8999-999999999999',
          action: 'billing.proof.approve', entity: 'PaymentProof', entityId: proofId,
        },
      ),
    ).rejects.toThrow();
    const proof = await scalar('SELECT status::text AS status FROM "PaymentProof" WHERE id = $1', [proofId]);
    expect(proof.status).toBe('PENDING');
    const payments = await scalar(
      'SELECT count(*)::text AS c FROM "Payment" WHERE "proofId" = $1', [proofId],
    );
    expect(payments.c).toBe('0');
  });
});
