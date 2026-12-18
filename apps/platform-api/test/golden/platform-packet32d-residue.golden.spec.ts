/**
 * Golden equivalence, Packet32 batch D platform residue.
 * Real embedded PostgreSQL. Legs: tenants create whole-op +
 * synthetic signup secret insert + purge deletes (tenants 5),
 * billing caller-tx primitives as PlatformTx leaves
 * (nextInvoiceNumber/applyOpenCredit/settle/trustedGrant/
 * unpaidDepositDue/applyPaidDeposit/applyDiscount/general
 * createInvoice), D1 audit in-tx + rollback, secret sentinel
 * absent from results/audit. Existing closures only
 * (tenants.lifecycle, signup.secret, billing.money), flags OFF
 * in production config, no registry/env change.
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
  createTenantAuditDescriptor,
  createTenantRow,
  purgeTenantRows,
} from '../../src/tenants/tenants.lifecycle.drizzle';
import { insertSignupRow } from '../../src/signup/signup.secret.drizzle';
import {
  applyDiscountRow,
  applyOpenCreditRow,
  applyPaidDepositRow,
  createInvoiceGeneralRow,
  nextInvoiceNumberRow,
  settleInvoiceRow,
  trustedGrantLeaf,
  unpaidDepositDueRow,
} from '../../src/billing/billing.money.drizzle';

const OP = '11111111-1111-4111-8111-111111111111';
const PV = '22222222-2222-4222-8222-222222222222';
const T_NEW = '33333333-3333-4333-8333-333333333333';
const T_PURGE = '44444444-4444-4444-8444-444444444444';
const T_BILL = '55555555-5555-4555-8555-555555555555';
const OLD = '2026-11-01T00:00:00.000';
const NOW = new Date('2026-12-17T12:00:00.000Z');
const HASH = 'HASH-SENTINEL-32D';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','DELETED');
CREATE TYPE "TenantDomainType" AS ENUM ('SUBDOMAIN','CUSTOM');
CREATE TYPE "TenantDomainRole" AS ENUM ('STANDARD','REDIRECT');
CREATE TYPE "TenantDomainStatus" AS ENUM ('PENDING','VERIFIED','FAILED','ACTIVE');
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL','ACTIVE','CANCELLED');
CREATE TYPE "SignupStatus" AS ENUM ('PENDING_EMAIL','VERIFIED');
CREATE TYPE "InvoiceStatus" AS ENUM ('OPEN','PAID','VOID');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TABLE "PlatformUser" (id TEXT PRIMARY KEY);
CREATE TABLE "PlanVersion" (
  id TEXT PRIMARY KEY, "planId" TEXT, version INT, price NUMERIC(12,2),
  currency TEXT, interval TEXT, "intervalDays" INT, "trialDays" INT,
  features TEXT[] DEFAULT '{}', limits JSONB DEFAULT '{}',
  pricing JSONB DEFAULT '{}', "graceDays" INT,
  "effectiveFrom" TIMESTAMP(3), "archivedAt" TIMESTAMP(3),
  "isDefault" BOOLEAN DEFAULT false,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3));
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  status "TenantStatus" NOT NULL, "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "ownerEmail" TEXT NOT NULL, "ownerPhone" TEXT,
  "mediaRetentionDays" INT, "planVersionId" TEXT REFERENCES "PlanVersion"(id),
  "trialEndsAt" TIMESTAMP(3), "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3), "graceEndsAt" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "TenantDomain" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id) ON DELETE CASCADE,
  host TEXT UNIQUE NOT NULL, type "TenantDomainType" NOT NULL,
  "baseDomain" TEXT, "isPrimary" BOOLEAN NOT NULL DEFAULT false,
  role "TenantDomainRole" NOT NULL DEFAULT 'STANDARD',
  "isApex" BOOLEAN NOT NULL DEFAULT false,
  "makePrimaryOnVerify" BOOLEAN NOT NULL DEFAULT false,
  "verificationToken" TEXT, status "TenantDomainStatus" NOT NULL,
  "tlsStatus" TEXT, "verifiedAt" TIMESTAMP(3), "lastCheckedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "Subscription" (
  id TEXT PRIMARY KEY, "tenantId" TEXT UNIQUE NOT NULL REFERENCES "Tenant"(id) ON DELETE CASCADE,
  "planVersionId" TEXT NOT NULL, status "SubscriptionStatus" NOT NULL,
  "startedAt" TIMESTAMP(3), "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3), "trialEndsAt" TIMESTAMP(3),
  "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
  "canceledAt" TIMESTAMP(3), "endedAt" TIMESTAMP(3),
  "pendingPlanVersionId" TEXT, "pendingPlanEffectiveAt" TIMESTAMP(3),
  "entitlementsSnapshot" JSONB DEFAULT '{}',
  "freePeriodsRemaining" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3));
CREATE TABLE "SignupRequest" (
  id TEXT PRIMARY KEY, "tenantName" TEXT, slug TEXT, "ownerEmail" TEXT,
  "ownerPhone" TEXT, "passwordHash" TEXT NOT NULL, intent TEXT DEFAULT 'trial',
  "planSlug" TEXT, "billingMonths" INT, modules JSONB DEFAULT '[]',
  "couponCode" TEXT, status "SignupStatus" NOT NULL,
  "verificationTokenHash" TEXT, "verificationExpiresAt" TIMESTAMP(3),
  "verifiedAt" TIMESTAMP(3), "ipAddress" TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3));
CREATE TABLE "TenantExternalStoreBinding" (
  "storeId" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id) ON DELETE CASCADE,
  provider TEXT, "domainNormalised" TEXT, status TEXT,
  "identityFingerprint" TEXT);
CREATE TABLE "Invoice" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "subscriptionId" TEXT,
  number TEXT UNIQUE NOT NULL, status "InvoiceStatus" NOT NULL,
  subtotal NUMERIC(12,2), discount NUMERIC(12,2), tax NUMERIC(12,2),
  total NUMERIC(12,2), currency TEXT, "dueAt" TIMESTAMP(3),
  "paidAt" TIMESTAMP(3), "periodStart" TIMESTAMP(3),
  "periodEnd" TIMESTAMP(3), notes TEXT, kind "InvoiceKind",
  metadata JSONB DEFAULT '{}', "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3));
CREATE TABLE "InvoiceLine" (
  id TEXT PRIMARY KEY, "invoiceId" TEXT NOT NULL, description TEXT,
  quantity INT, "unitPrice" NUMERIC(12,2), amount NUMERIC(12,2));
CREATE TABLE "Payment" (id TEXT PRIMARY KEY, "invoiceId" TEXT, amount NUMERIC(12,2));
CREATE TABLE "CreditNote" (
  id TEXT PRIMARY KEY, "tenantId" TEXT, amount NUMERIC(12,2),
  currency TEXT, reason TEXT, "appliedInvoiceId" TEXT,
  "createdAt" TIMESTAMP(3));
CREATE TABLE "PostpaidGrant" (
  id TEXT PRIMARY KEY, "tenantId" TEXT, metric TEXT, "grantedById" TEXT,
  reason TEXT, "revokedAt" TIMESTAMP(3), "revokedById" TEXT,
  "depositHeldAmount" NUMERIC(12,2) DEFAULT 0,
  "peakMonthlyAmount" NUMERIC(12,2) DEFAULT 0,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  UNIQUE("tenantId", metric));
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

const opCtx = (purpose: string, op = 'write') =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose: purpose as never,
    operationClass: op as never,
  });

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(`INSERT INTO "PlatformUser" VALUES ($1)`, [OP]);
  await owner.query(
    `INSERT INTO "PlanVersion" (id,"planId",version,price,currency,interval,"trialDays",features,limits,pricing,"graceDays","effectiveFrom","createdAt","updatedAt")
     VALUES ($1,'plan1',1,999,'BDT','MONTHLY',14,ARRAY['core'],'{}','{}',7,$2,$2,$2)`,
    [PV, OLD],
  );
  await owner.query(
    `INSERT INTO "Tenant" (id,slug,name,status,"ownerEmail","deletedAt","createdAt","updatedAt") VALUES
       ($1,'purge-me','Purge','DELETED','p@example.com',$3,$3,$3),
       ($2,'bill-me','Bill','ACTIVE','b@example.com',NULL,$3,$3)`,
    [T_PURGE, T_BILL, OLD],
  );
  await owner.query(
    `INSERT INTO "SignupRequest" (id,"tenantName",slug,"ownerEmail","passwordHash",status,"createdAt","updatedAt")
     VALUES ('66666666-6666-4666-8666-666666666666','Purge','purge-me','p@example.com',$1,'VERIFIED',$2,$2)`,
    [HASH, OLD],
  );
  await owner.query(
    `INSERT INTO "TenantExternalStoreBinding" VALUES ('store-1',$1,'shopify','x.example.com','ACTIVE','FP')`,
    [T_PURGE],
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
      applicationName: 'ecomate-platform-golden-packet32d',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('tenants create + signup secret + purge (tenants 5)', () => {
  it('create whole-op: tenant+domain+subscription, D1 audit, token null', async () => {
    const tenant = await db.withPlatform(
      opCtx('tenants.lifecycle.write'),
      (tx: any) =>
        createTenantRow(tx, {
          id: T_NEW,
          slug: 'new-shop',
          name: 'New Shop',
          ownerEmail: 'owner@example.com',
          ownerPhone: null,
          status: 'PROVISIONING',
          planVersionId: PV,
          trialEndsAt: new Date('2026-12-31T12:00:00.000Z'),
          currentPeriodStart: NOW,
          currentPeriodEnd: new Date('2026-12-31T12:00:00.000Z'),
          host: 'new-shop.example.com',
          baseDomain: 'example.com',
          subscription: {
            planVersionId: PV,
            currentPeriodStart: NOW,
            currentPeriodEnd: new Date('2026-12-31T12:00:00.000Z'),
            trialEndsAt: new Date('2026-12-31T12:00:00.000Z'),
            freePeriodsRemaining: 1,
            entitlementsSnapshot: { features: ['core'] },
          },
          now: NOW,
        }),
      { audit: (t: any) => createTenantAuditDescriptor(t) },
    );
    expect(tenant.slug).toBe('new-shop');
    expect(tenant.domains[0].host).toBe('new-shop.example.com');
    expect(tenant.domains[0].verificationToken).toBeNull();
    expect(tenant.subscription.status).toBe('TRIAL');
    expect(tenant.planVersion.id).toBe(PV);
    const audit = await owner.query(
      `SELECT action,"tenantId",after FROM "AuditLog" WHERE action='tenant.create'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].tenantId).toBe(T_NEW);
  });

  it('synthetic signup secret insert: hash write-only, audit presence-only', async () => {
    const signup = await db.withPlatform(
      mintSystemContext({
        job: 'signup-create',
        purpose: 'signup.secret.write' as never,
        operationClass: 'write',
      }),
      (tx: any) =>
        insertSignupRow(tx, {
          tenantName: 'New Shop',
          slug: 'new-shop',
          ownerEmail: 'owner@example.com',
          ownerPhone: null,
          intent: 'trial',
          planSlug: null,
          billingMonths: null,
          modules: [],
          couponCode: null,
          passwordHash: HASH,
          status: 'VERIFIED',
          verificationTokenHash: null,
          verificationExpiresAt: null,
          verifiedAt: NOW,
          ipAddress: null,
          userAgent: null,
          now: NOW,
        }),
      {
        audit: (r: any) => ({
          action: 'signup.create',
          entity: 'SignupRequest',
          entityId: r.id,
          tenantId: T_NEW,
          after: { slug: 'new-shop', status: 'VERIFIED', synthetic: true },
        }),
      },
    );
    expect(JSON.stringify(signup)).not.toContain(HASH);
    const audit = await owner.query(
      `SELECT after FROM "AuditLog" WHERE action='signup.create'`,
    );
    expect(JSON.stringify(audit.rows)).not.toContain(HASH);
  });

  it('purge deletes one tx + audit tenantId null; retention guard refuses fresh', async () => {
    await expect(
      db.withPlatform(
        opCtx('tenants.lifecycle.write'),
        (tx: any) =>
          purgeTenantRows(tx, {
            tenantId: T_PURGE,
            slug: 'purge-me',
            cutoff: new Date('2026-10-01T00:00:00.000Z'),
          }),
        {
          audit: {
            action: 'tenant.purge',
            entity: 'Tenant',
            entityId: T_PURGE,
            tenantId: null,
            after: { slug: 'purge-me' },
          },
        },
      ),
    ).rejects.toThrow('Retention window is still open');
    const result = await db.withPlatform(
      opCtx('tenants.lifecycle.write'),
      (tx: any) =>
        purgeTenantRows(tx, {
          tenantId: T_PURGE,
          slug: 'purge-me',
          cutoff: NOW,
        }),
      {
        audit: (r: any) => ({
          action: 'tenant.purge',
          entity: 'Tenant',
          entityId: T_PURGE,
          tenantId: null,
          after: {
            slug: r.slug,
            signupRequestsDeleted: r.signupRequestsDeleted,
            externalStoreBindingsDeleted: r.externalStoreBindingsDeleted,
          },
        }),
      },
    );
    expect(result).toMatchObject({
      signupRequestsDeleted: 1,
      externalStoreBindingsDeleted: 1,
    });
    const left = await owner.query(
      `SELECT (SELECT count(*)::int FROM "Tenant" WHERE id=$1) AS t,
              (SELECT count(*)::int FROM "SignupRequest" WHERE slug='purge-me') AS s,
              (SELECT count(*)::int FROM "TenantExternalStoreBinding" WHERE "tenantId"=$1) AS b`,
      [T_PURGE],
    );
    expect(left.rows[0]).toEqual({ t: 0, s: 0, b: 0 });
    const audit = await owner.query(
      `SELECT "tenantId",after FROM "AuditLog" WHERE action='tenant.purge'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].tenantId).toBeNull();
    expect(JSON.stringify(audit.rows)).not.toContain(HASH);
  });

  it('D1 audit failure rolls back create', async () => {
    await expect(
      db.withPlatform(
        opCtx('tenants.lifecycle.write'),
        (tx: any) =>
          createTenantRow(tx, {
            slug: 'rollback-shop',
            name: 'Rollback',
            ownerEmail: 'r@example.com',
            status: 'TRIAL',
            trialEndsAt: NOW,
            currentPeriodStart: null,
            currentPeriodEnd: null,
            host: 'rollback-shop.example.com',
            baseDomain: 'example.com',
            subscription: null,
            now: NOW,
          }),
        {
          audit: {
            action: 'tenant.create',
            entity: 'Tenant',
            entityId: 'not-a-uuid-tenant',
            tenantId: '99999999-9999-4999-8999-999999999999',
            after: {},
          },
        },
      ),
    ).rejects.toBeTruthy();
    const left = await owner.query(
      `SELECT count(*)::int AS c FROM "Tenant" WHERE slug='rollback-shop'`,
    );
    expect(left.rows[0].c).toBe(0);
  });
});

describe('billing caller-tx primitives as leaves (billing.money)', () => {
  it('general createInvoice + open credit split + settle exactly', async () => {
    await owner.query(
      `INSERT INTO "CreditNote" VALUES ('77777777-7777-4777-8777-777777777777',$1,1500,'BDT','open',NULL,$2)`,
      [T_BILL, OLD],
    );
    const invoice = await db.withPlatform(
      opCtx('billing.money', 'money'),
      (tx: any) =>
        createInvoiceGeneralRow(tx, {
          tenantId: T_BILL,
          lines: [{ description: 'Plan', quantity: 1, unitPrice: 1000 }],
          kind: 'SUBSCRIPTION',
          metadata: { trace: '32d' },
          tax: { ratePercent: 0, inclusive: false },
          now: NOW,
        }),
      {
        audit: (i: any) => ({
          action: 'billing.invoice.create',
          entity: 'Invoice',
          entityId: i.id,
          tenantId: T_BILL,
          after: { number: i.number, total: i.total, status: i.status },
        }),
      },
    );
    expect(invoice.number).toMatch(/^INV-2612-/);
    expect(invoice.status).toBe('PAID');
    expect(invoice.creditAmount).toBe(1500); // full note applied, excess split below
    expect(invoice.remaining).toBe(0);
    const excess = await owner.query(
      `SELECT amount::text AS amount FROM "CreditNote"
       WHERE "tenantId"=$1 AND "appliedInvoiceId" IS NULL`,
      [T_BILL],
    );
    expect(excess.rows).toEqual([{ amount: '500.00' }]);
  });

  it('applyDiscount leaf + guards; numbering/credit/settle leaves compose', async () => {
    const invoice = await db.withPlatform(
      opCtx('billing.money', 'money'),
      async (tx: any) => {
        const number = await nextInvoiceNumberRow(tx, NOW);
        expect(number).toMatch(/^INV-2612-/);
        return createInvoiceGeneralRow(tx, {
          tenantId: T_BILL,
          lines: [{ description: 'Manual', quantity: 2, unitPrice: 250 }],
          applyCredit: false,
          tax: { ratePercent: 10, inclusive: false },
          now: NOW,
        });
      },
      {
        audit: (i: any) => ({
          action: 'billing.invoice.create',
          entity: 'Invoice',
          entityId: i.id,
          tenantId: T_BILL,
          after: { number: i.number },
        }),
      },
    );
    expect(Number(invoice.total)).toBe(550);
    const discounted = await db.withPlatform(
      opCtx('billing.money', 'money'),
      (tx: any) =>
        applyDiscountRow(tx, {
          invoiceId: invoice.id,
          discount: 100,
          tax: { ratePercent: 10, inclusive: false },
          now: NOW,
        }),
      {
        audit: (r: any) => ({
          action: 'billing.invoice.discount',
          entity: 'Invoice',
          entityId: invoice.id,
          tenantId: r.tenantId,
          before: { discount: r.discountBefore, total: r.totalBefore },
          after: { discount: r.discountAfter, total: r.totalAfter },
        }),
      },
    );
    expect(discounted.totalAfter).toBe(440);
    const settled = await db.withPlatform(
      opCtx('billing.money', 'money'),
      async (tx: any) => {
        const applied = await applyOpenCreditRow(tx, T_BILL, invoice.id);
        expect(applied.applied).toBe(440);
        return settleInvoiceRow(tx, invoice.id, NOW);
      },
      {
        audit: {
          action: 'billing.invoice.settle-test',
          entity: 'Invoice',
          entityId: invoice.id,
          tenantId: T_BILL,
          after: {},
        },
      },
    );
    expect(settled.status).toBe('PAID');
    await expect(
      db.withPlatform(
        opCtx('billing.money', 'money'),
        (tx: any) =>
          applyDiscountRow(tx, {
            invoiceId: invoice.id,
            discount: 10,
            tax: { ratePercent: 10, inclusive: false },
          }),
        {
          audit: {
            action: 'billing.invoice.discount',
            entity: 'Invoice',
            entityId: invoice.id,
            tenantId: T_BILL,
            after: {},
          },
        },
      ),
    ).rejects.toThrow('Discounts apply only to OPEN invoices');
  });

  it('trustedGrant/unpaidDepositDue/applyPaidDeposit leaves exactly-once', async () => {
    await owner.query(
      `INSERT INTO "PostpaidGrant" (id,"tenantId",metric,"depositHeldAmount","peakMonthlyAmount","createdAt","updatedAt")
       VALUES ('88888888-8888-4888-8888-888888888888',$1,'*',100,1000,$2,$2)`,
      [T_BILL, OLD],
    );
    const deposit = await db.withPlatform(
      opCtx('billing.money', 'money'),
      (tx: any) =>
        createInvoiceGeneralRow(tx, {
          tenantId: T_BILL,
          lines: [{ description: 'Deposit', quantity: 1, unitPrice: 900 }],
          applyCredit: false,
          taxRatePercent: 0,
          metadata: { trustedDepositAmount: 900, trustedDepositKind: 'initial' },
          tax: { ratePercent: 0, inclusive: false },
          now: NOW,
        }),
      {
        audit: (i: any) => ({
          action: 'billing.invoice.create',
          entity: 'Invoice',
          entityId: i.id,
          tenantId: T_BILL,
          after: { number: i.number },
        }),
      },
    );
    const due = await db.withPlatform(
      opCtx('billing.read', 'read'),
      async (tx: any) => {
        const grant = await trustedGrantLeaf(tx, T_BILL);
        expect(Number(grant.depositHeldAmount)).toBe(100);
        return unpaidDepositDueRow(tx, T_BILL);
      },
    );
    expect(due).toBe(900);
    await owner.query(
      `UPDATE "Invoice" SET status='PAID' WHERE id=$1`,
      [deposit.id],
    );
    const apply = () =>
      db.withPlatform(
        opCtx('billing.money', 'money'),
        (tx: any) => applyPaidDepositRow(tx, deposit.id),
        {
          audit: {
            action: 'billing.deposit.apply-test',
            entity: 'Invoice',
            entityId: deposit.id,
            tenantId: T_BILL,
            after: {},
          },
        },
      );
    expect(await apply()).toBe(900);
    expect(await apply()).toBe(0);
    const grant = await owner.query(
      `SELECT "depositHeldAmount"::text AS held FROM "PostpaidGrant" WHERE "tenantId"=$1`,
      [T_BILL],
    );
    expect(grant.rows[0].held).toBe('1000.00');
  });
});
