/**
 * Golden equivalence, platform P11 direct-purchase catalogue +
 * ensurePurchaseInvoice (the non-secret provisioning/signup legs
 * P10 pinned). Real embedded PostgreSQL, no mocks:
 *  - catalogue/coupon SQL reader under BOTH caller identities
 *    (signup.reads public-capture read; tenants.provisioning
 *    system read): latest-usable version, purchase/trial
 *    resolution, coupon validation — exact messages/shapes.
 *  - ensurePurchaseInvoiceRow billing.money whole-op via
 *    runBillingMoney SYSTEM job: OPEN invoice exact money +
 *    redemption + audit, advisory-locked exactly-once (sequential
 *    + concurrent, gated no-audit), zero-total PAID + paid
 *    effects, open-credit settle, already-redeemed rollback,
 *    recordRedemptionRow cap-conditional counter.
 * SignupRequest is deliberately absent from the schema: any
 * secret-leg read would fail loudly here.
 */
// @ts-nocheck
process.env.TZ = 'UTC';

import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintPublicCaptureContext,
  mintSystemContext,
} from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import {
  assertCouponUsableSql,
  buildPurchaseInvoice,
  resolvePurchaseSelectionSql,
  resolveTrialPlanVersionSql,
} from '../../src/provisioning/direct-purchase';
import {
  ensurePurchaseInvoiceRow,
  recordRedemptionRow,
  runBillingMoney,
} from '../../src/billing/billing.money.drizzle';

const NOW = new Date('2026-12-17T12:00:00.000Z');
const OLD = '2026-12-01T00:00:00.000';
const SETTINGS = {
  email: {
    unit: 'PER_EMAIL', pricePerUnit: 0.5, freeAllowance: 10,
    lowBalanceThreshold: 3, expiry: { mode: 'NONE', days: 90, warnDays: 7 },
  },
  sms: {
    unit: 'PER_SMS', pricePerUnit: 0.5, freeAllowance: 10,
    lowBalanceThreshold: 3, expiry: { mode: 'NONE', days: 90, warnDays: 7 },
  },
};
const TAX = { ratePercent: 0, inclusive: false };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','DELETED');
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','EXPIRED');
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY','YEARLY','CUSTOM','ONE_TIME');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TYPE "PurchaseType" AS ENUM ('SETUP_FEE','LIMIT_INCREASE','RATE_TIER','FEATURE_UNLOCK');
CREATE TYPE "PurchaseStatus" AS ENUM ('PENDING','PAID','APPLIED','CANCELLED');
CREATE TYPE "CouponType" AS ENUM ('PERCENT','FIXED');
CREATE TYPE "CouponDuration" AS ENUM ('ONCE','FOREVER','REPEATING');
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
  "status" "TenantStatus" NOT NULL DEFAULT 'PAYMENT_PENDING',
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
CREATE TABLE "Plan" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "description" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isPublic" BOOLEAN NOT NULL DEFAULT true,
  "isFree" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, "badge" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "PlanVersion" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "planId" TEXT NOT NULL REFERENCES "Plan"("id"),
  "version" INTEGER NOT NULL, "price" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "interval" "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, "trialDays" INTEGER NOT NULL DEFAULT 14,
  "features" TEXT[] NOT NULL DEFAULT '{}',
  "limits" JSONB NOT NULL DEFAULT '{}',
  "pricing" JSONB NOT NULL DEFAULT '{}',
  "graceDays" INTEGER NOT NULL DEFAULT 7,
  "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "archivedAt" TIMESTAMP(3), "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("planId","version")
);
CREATE TABLE "AddOn" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "description" TEXT,
  "price" DECIMAL(12,2) NOT NULL, "currency" TEXT NOT NULL DEFAULT 'BDT',
  "interval" "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, "features" TEXT[] NOT NULL DEFAULT '{}',
  "limits" JSONB NOT NULL DEFAULT '{}',
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isPublic" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, "metering" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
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
  "tenantId" TEXT NOT NULL, "invoiceId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("couponId","tenantId")
);
CREATE TABLE "Subscription" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL UNIQUE REFERENCES "Tenant"("id"),
  "planVersionId" TEXT NOT NULL REFERENCES "PlanVersion"("id"),
  "status" "SubscriptionStatus" NOT NULL DEFAULT 'PAYMENT_PENDING',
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
  "subscriptionId" TEXT, "number" TEXT NOT NULL UNIQUE,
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
GRANT SELECT ON "Plan","PlanVersion","AddOn","Coupon" TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "Tenant","Subscription","Invoice","InvoiceLine","Payment",
  "CreditNote","CouponRedemption","TenantPurchase",
  "TenantLimitOverride","TenantPricingOverride","PostpaidGrant",
  "TenantEmailAccount","EmailTopUp","EmailBalanceLot",
  "EmailBalanceLedger","TenantSmsAccount","SmsTopUp",
  "SmsBalanceLot","SmsBalanceLedger" TO platform_app;
GRANT UPDATE ON "Coupon" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden;
let db;
let owner;
let seq = 0;
const uid = () =>
  `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

const publicRead = (fn) =>
  db.withPlatform(
    mintPublicCaptureContext({
      source: 'public-signup',
      purpose: 'signup.public-capture',
      operationClass: 'read',
    }),
    fn,
  );
const systemRead = (fn) =>
  db.withPlatform(
    mintSystemContext({
      job: 'provisioning',
      purpose: 'provisioning.write',
      operationClass: 'read',
    }),
    fn,
  );

class NoWrite extends Error {
  constructor(row) {
    super('no write');
    this.row = row;
  }
}
const ensure = (input) =>
  runBillingMoney(
    { platformDb: db },
    { systemJob: 'provisioning.purchase-invoice' },
    (r) => ({
      action: 'provisioning.purchase_invoice',
      entity: 'Invoice',
      entityId: r.invoiceId,
      tenantId: input.tenantId,
      after: { number: r.number, status: r.status, total: r.total },
    }),
    async (tx) => {
      const result = await ensurePurchaseInvoiceRow(tx, {
        ...input,
        tax: TAX,
        settings: SETTINGS,
        now: NOW,
      });
      if (!result.created) throw new NoWrite(result);
      return result;
    },
  ).catch((err) => {
    if (err instanceof NoWrite) return err.row;
    throw err;
  });

async function scalar(sql, params = []) {
  const r = await owner.query(sql, params);
  return r.rows[0];
}

let planId;
let versionId;
let addonId;
async function seedCatalogue() {
  planId = uid();
  await owner.query(
    'INSERT INTO "Plan" (id,slug,name,"isFree","updatedAt") VALUES ($1,$2,$3,false,$4)',
    [planId, 'growth', 'Growth', OLD],
  );
  const mkVersion = async (version, price, extra = {}) => {
    const id = uid();
    await owner.query(
      'INSERT INTO "PlanVersion" (id,"planId",version,price,features,limits,pricing,"trialDays","effectiveFrom","archivedAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,14,$8,$9,$10)',
      [
        id, planId, version, price, ['orders'],
        JSON.stringify({ orders: 1000 }), JSON.stringify({}),
        extra.effectiveFrom ?? OLD, extra.archivedAt ?? null, OLD,
      ],
    );
    return id;
  };
  await mkVersion(1, '999.00');
  versionId = await mkVersion(2, '2499.00');
  await mkVersion(3, '2999.00', { archivedAt: OLD });
  await mkVersion(4, '3499.00', { effectiveFrom: '2027-01-01T00:00:00.000' });
  const trialPlan = uid();
  await owner.query(
    'INSERT INTO "Plan" (id,slug,name,"isFree","updatedAt") VALUES ($1,$2,$3,true,$4)',
    [trialPlan, 'trial', 'Trial', OLD],
  );
  await owner.query(
    'INSERT INTO "PlanVersion" (id,"planId",version,price,features,limits,pricing,"trialDays","effectiveFrom","updatedAt") VALUES ($1,$2,1,0,$3,$4::jsonb,$5::jsonb,14,$6,$6)',
    [uid(), trialPlan, ['orders'], JSON.stringify({}), JSON.stringify({}), OLD],
  );
  addonId = uid();
  await owner.query(
    'INSERT INTO "AddOn" (id,slug,name,price,features,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6),($7,$8,$9,$10,$11,$6)',
    [
      addonId, 'pos-system', 'POS', '500.00', ['pos_system'], OLD,
      uid(), 'private-mod', 'Private', '100.00', [],
    ],
  );
  await owner.query(
    'UPDATE "AddOn" SET "isPublic" = false WHERE slug = $1',
    ['private-mod'],
  );
  await owner.query(
    'INSERT INTO "Coupon" (id,code,type,value,"planIds","updatedAt") VALUES ($1,$2,$3,$4,$5,$6),($7,$8,$9,$10,$11,$6),($12,$13,$14,$15,$16,$6)',
    [
      uid(), 'SAVE10', 'PERCENT', '10.00', [], OLD,
      uid(), 'FREE100', 'PERCENT', '100.00', [],
      uid(), 'OTHERPLAN', 'FIXED', '100.00', [uid()],
    ],
  );
}

async function seedTenant() {
  const tenantId = uid();
  await owner.query(
    'INSERT INTO "Tenant" (id,name,slug,"ownerEmail",status,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6)',
    [tenantId, 'Shop', `shop-${seq}`, 'o@example.com', 'PAYMENT_PENDING', OLD],
  );
  await owner.query(
    'INSERT INTO "Subscription" (id,"tenantId","planVersionId",status,"currentPeriodStart","currentPeriodEnd","updatedAt") VALUES ($1,$2,$3,$4,$5,$5,$6)',
    [uid(), tenantId, versionId, 'PAYMENT_PENDING', '2026-12-17T12:00:00.000', OLD],
  );
  return tenantId;
}

const purchaseInput = (tenantId, signupId, couponCode = 'SAVE10') => {
  const lines = [
    { description: 'Growth plan — 12 months (1 month free with advance payment)', quantity: 1, unitPrice: 29988 },
    { description: 'POS — 12 months', quantity: 1, unitPrice: 6000 },
  ];
  return {
    tenantId,
    signupId,
    planId,
    couponCode,
    lines,
    advanceDiscount: 2999,
    subtotal: 35988,
    billingMonths: 12,
    modules: [{ id: addonId, slug: 'pos-system', quantity: 1 }],
    planName: 'Growth',
  };
};

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-p11-direct-purchase] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await seedCatalogue();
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
      applicationName: 'ecomate-platform-golden-p11-direct-purchase',
    },
  });
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop?.().catch(() => undefined);
});

describe('P11 catalogue reads (both identities)', () => {
  it('purchase resolution: latest usable version, modules by slug, coupon', async () => {
    const resolved = await publicRead((tx) =>
      resolvePurchaseSelectionSql(
        tx,
        {
          planSlug: 'growth',
          billingMonths: 12,
          modules: [{ id: 'pos-system', quantity: 2 }],
          couponCode: 'save10',
        },
        NOW,
      ),
    );
    expect(resolved.planVersion.id).toBe(versionId);
    expect(resolved.planVersion.version).toBe(2);
    expect(resolved.planVersion.price).toBe('2499');
    expect(resolved.planVersion.plan).toEqual({
      id: planId, slug: 'growth', name: 'Growth',
      isActive: true, isPublic: true, isFree: false,
    });
    expect(resolved.modules).toHaveLength(1);
    expect(resolved.modules[0].addOn.id).toBe(addonId);
    expect(resolved.modules[0].quantity).toBe(2);
    expect(resolved.couponCode).toBe('SAVE10');
    const plan = buildPurchaseInvoice(resolved);
    expect(plan.subtotal).toBeGreaterThan(0);
    // Same read under the provisioning system identity.
    const again = await systemRead((tx) =>
      resolvePurchaseSelectionSql(
        tx,
        { planSlug: 'growth', billingMonths: 1, modules: [], couponCode: null },
        NOW,
      ),
    );
    expect(again.planVersion.id).toBe(versionId);
  });

  it('trial resolution + paid-as-trial + missing package errors', async () => {
    const trial = await publicRead((tx) =>
      resolveTrialPlanVersionSql(tx, null, NOW),
    );
    expect(trial.plan.slug).toBe('trial');
    expect(trial.trialDays).toBe(14);
    await expect(
      publicRead((tx) => resolveTrialPlanVersionSql(tx, 'growth', NOW)),
    ).rejects.toThrow('paid package');
    await expect(
      publicRead((tx) => resolveTrialPlanVersionSql(tx, 'nope', NOW)),
    ).rejects.toThrow('not available');
  });

  it('purchase validation errors: free/unknown/private/quantity/coupon scope', async () => {
    await expect(
      publicRead((tx) =>
        resolvePurchaseSelectionSql(tx, { planSlug: 'trial' }, NOW),
      ),
    ).rejects.toThrow('free package');
    await expect(
      publicRead((tx) =>
        resolvePurchaseSelectionSql(
          tx,
          { planSlug: 'growth', modules: [{ id: 'private-mod', quantity: 1 }] },
          NOW,
        ),
      ),
    ).rejects.toThrow('not available for purchase');
    await expect(
      publicRead((tx) =>
        resolvePurchaseSelectionSql(
          tx,
          { planSlug: 'growth', couponCode: 'OTHERPLAN' },
          NOW,
        ),
      ),
    ).rejects.toThrow('does not apply to this plan');
    await expect(
      publicRead((tx) => assertCouponUsableSql(tx, 'missing', planId, NOW)),
    ).rejects.toThrow('Coupon code not found');
  });
});

describe('P11 ensurePurchaseInvoice whole-op', () => {
  it('OPEN invoice: exact money, redemption, audit; repeat is gated no-write', async () => {
    const tenantId = await seedTenant();
    const signupId = uid();
    const result = await ensure(purchaseInput(tenantId, signupId));
    expect(result.created).toBe(true);
    expect(result.status).toBe('OPEN');
    // subtotal 35988, advance 2999, coupon 10% of 32989 = 3298.90
    expect(result.couponDiscount).toBe(3298.9);
    expect(result.discount).toBe(6297.9);
    expect(result.total).toBe(29690.1);
    const invoice = await scalar(
      'SELECT kind::text AS kind, metadata, total::text AS total, discount::text AS discount FROM "Invoice" WHERE id = $1',
      [result.invoiceId],
    );
    expect(invoice.kind).toBe('SUBSCRIPTION');
    expect(invoice.total).toBe('29690.10');
    expect(invoice.discount).toBe('6297.90');
    expect(invoice.metadata.directPurchaseSignupId).toBe(signupId);
    expect(invoice.metadata.couponDiscount).toBe(3298.9);
    const coupon = await scalar(
      'SELECT "redeemedCount" AS c FROM "Coupon" WHERE code = $1',
      ['SAVE10'],
    );
    expect(coupon.c).toBe(1);
    const audits = await scalar(
      'SELECT count(*)::text AS c FROM "AuditLog" WHERE action = $1 AND "tenantId" = $2',
      ['provisioning.purchase_invoice', tenantId],
    );
    expect(Number(audits.c)).toBe(1);

    const repeat = await ensure(purchaseInput(tenantId, signupId));
    expect(repeat.created).toBe(false);
    expect(repeat.invoiceId).toBe(result.invoiceId);
    const invoices = await scalar(
      'SELECT count(*)::text AS c FROM "Invoice" WHERE "tenantId" = $1',
      [tenantId],
    );
    expect(Number(invoices.c)).toBe(1);
    const audits2 = await scalar(
      'SELECT count(*)::text AS c FROM "AuditLog" WHERE action = $1 AND "tenantId" = $2',
      ['provisioning.purchase_invoice', tenantId],
    );
    expect(Number(audits2.c)).toBe(1);
  });

  it('concurrent ensures mint exactly one invoice', async () => {
    const tenantId = await seedTenant();
    const signupId = uid();
    const [a, b] = await Promise.all([
      ensure(purchaseInput(tenantId, signupId, null)),
      ensure(purchaseInput(tenantId, signupId, null)),
    ]);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(a.invoiceId).toBe(b.invoiceId);
    const invoices = await scalar(
      'SELECT count(*)::text AS c FROM "Invoice" WHERE "tenantId" = $1',
      [tenantId],
    );
    expect(Number(invoices.c)).toBe(1);
  });

  it('zero-total 100% coupon: PAID + subscription/tenant activated', async () => {
    const tenantId = await seedTenant();
    const input = purchaseInput(tenantId, uid(), 'FREE100');
    input.advanceDiscount = 0;
    const result = await ensure(input);
    expect(result.created).toBe(true);
    expect(result.status).toBe('PAID');
    expect(result.total).toBe(0);
    expect(result.effects.extended).not.toBeNull();
    const sub = await scalar(
      'SELECT status::text AS status FROM "Subscription" WHERE "tenantId" = $1',
      [tenantId],
    );
    expect(sub.status).toBe('ACTIVE');
    const tenant = await scalar(
      'SELECT status::text AS status FROM "Tenant" WHERE id = $1',
      [tenantId],
    );
    expect(tenant.status).toBe('ACTIVE');
  });

  it('already-redeemed coupon conflicts and rolls back (no invoice)', async () => {
    const tenantId = await seedTenant();
    const first = await ensure(purchaseInput(tenantId, uid(), 'SAVE10'));
    expect(first.created).toBe(true);
    await expect(
      ensure(purchaseInput(tenantId, uid(), 'SAVE10')),
    ).rejects.toThrow('already redeemed');
    const invoices = await scalar(
      'SELECT count(*)::text AS c FROM "Invoice" WHERE "tenantId" = $1',
      [tenantId],
    );
    expect(Number(invoices.c)).toBe(1);
  });

  it('open credit settles the invoice PAID', async () => {
    const tenantId = await seedTenant();
    await owner.query(
      'INSERT INTO "CreditNote" (id,"tenantId",amount,reason,"createdAt") VALUES ($1,$2,$3,$4,$5)',
      [uid(), tenantId, '40000.00', 'goodwill', OLD],
    );
    const result = await ensure(purchaseInput(tenantId, uid(), null));
    expect(result.status).toBe('PAID');
    const credit = await scalar(
      'SELECT "appliedInvoiceId" AS applied FROM "CreditNote" WHERE "tenantId" = $1',
      [tenantId],
    );
    expect(credit.applied).toBe(result.invoiceId);
  });

  it('recordRedemptionRow: cap-conditional counter rolls back', async () => {
    const tenantId = await seedTenant();
    const couponId = uid();
    await owner.query(
      'INSERT INTO "Coupon" (id,code,type,value,"maxRedemptions","redeemedCount","updatedAt") VALUES ($1,$2,$3,$4,1,1,$5)',
      [couponId, 'CAPPED', 'FIXED', '10.00', OLD],
    );
    await expect(
      db.withPlatform(
        mintSystemContext({
          job: 'provisioning.purchase-invoice',
          purpose: 'billing.money',
          operationClass: 'money',
        }),
        (tx) =>
          recordRedemptionRow(tx, {
            couponId,
            tenantId,
            invoiceId: null,
            now: NOW,
          }),
        {
          audit: {
            action: 'provisioning.purchase_invoice',
            entity: 'Coupon',
            entityId: couponId,
            tenantId,
          },
        },
      ),
    ).rejects.toThrow('redemption limit');
    const redemptions = await scalar(
      'SELECT count(*)::text AS c FROM "CouponRedemption" WHERE "couponId" = $1',
      [couponId],
    );
    expect(Number(redemptions.c)).toBe(0);
  });
});
