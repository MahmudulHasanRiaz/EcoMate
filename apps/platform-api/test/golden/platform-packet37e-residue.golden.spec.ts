/**
 * Golden equivalence, Packet37 batch E platform residue.
 * Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Scope: billing caller-tx leaves composed in a CALLER-owned
 * PlatformTx (createInvoiceGeneralRow + applyDiscountRow +
 * recordRedemptionRow + settleInvoiceRow; nextInvoiceNumberRow
 * collision skip; applyOpenCreditRow split via general create;
 * trustedGrantLeaf + unpaidDepositDueRow + applyPaidDepositRow
 * exactly-once), D1 audit in-tx fail-closed (audit FK failure
 * rolls back caller + leaf writes), purpose allowlist negatives
 * (unregistered system job, wrong operator role, unknown purpose,
 * audit actorId override on billing.money), flag-OFF gate, and
 * the 55P04 enum-only prep migration file guard.
 *
 * Existing closure/purpose/jobs only (billing.money, OFF in
 * production, fail-to-Prisma). No new purpose, no shared-file
 * change, leads claim-soak untouched, no live DDL.
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
} from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import {
  applyDiscountRow,
  applyPaidDepositRow,
  billingMoneyEnabled,
  createInvoiceGeneralRow,
  nextInvoiceNumberRow,
  recordRedemptionRow,
  settleInvoiceRow,
  trustedGrantLeaf,
  unpaidDepositDueRow,
} from '../../src/billing/billing.money.drizzle';

const OP = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222222';
const T2 = '33333333-3333-4333-8333-333333333333';
const GHOST_TENANT = '44444444-4444-4444-8444-444444444444';
const OLD = '2026-11-01T00:00:00.000';
const NOW = new Date('2026-12-17T12:00:00.000Z');

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('TRIAL','ACTIVE','CANCELLED','DELETED');
CREATE TYPE "InvoiceStatus" AS ENUM ('OPEN','PAID','VOID');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TABLE "PlatformUser" (id TEXT PRIMARY KEY);
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  status "TenantStatus" NOT NULL, "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "ownerEmail" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL);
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
CREATE TABLE "Coupon" (
  id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL,
  "redeemedCount" INT NOT NULL DEFAULT 0, "maxRedemptions" INT,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3));
CREATE TABLE "CouponRedemption" (
  id TEXT PRIMARY KEY, "couponId" TEXT NOT NULL, "tenantId" TEXT NOT NULL,
  "invoiceId" TEXT, "createdAt" TIMESTAMP(3),
  UNIQUE("couponId", "tenantId"));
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

const operatorMoney = () =>
  mintOperatorContext({
    operatorId: OP,
    role: 'BILLING' as never,
    purpose: 'billing.money' as never,
    operationClass: 'money' as never,
  });

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" VALUES ($1)', [OP]);
  await owner.query(
    `INSERT INTO "Tenant" (id,slug,name,status,"ownerEmail","createdAt","updatedAt") VALUES
       ($1,'t-one','One','ACTIVE','one@example.com',$3,$3),
       ($2,'t-two','Two','ACTIVE','two@example.com',$3,$3)`,
    [T1, T2, OLD],
  );
  await owner.query(
    `INSERT INTO "Coupon" (id,code,"redeemedCount","maxRedemptions","createdAt","updatedAt") VALUES
       ('cpn-37e','P37E',0,NULL,$1,$1),
       ('cpn-37e-rollback','P37ERB',0,NULL,$1,$1)`,
    [OLD],
  );
  await owner.query(
    `INSERT INTO "Invoice" (id,"tenantId",number,status,subtotal,discount,tax,total,currency,kind,metadata,"createdAt","updatedAt") VALUES
       ('inv-deposit-paid',$1,'INV-OLD-1','PAID',500.10,0,0,500.10,'BDT','METERED',$3::jsonb,$2,$2),
       ('inv-deposit-open',$1,'INV-OLD-2','OPEN',200,0,0,200,'BDT','METERED',$4::jsonb,$2,$2)`,
    [
      T1,
      OLD,
      JSON.stringify({ trustedDepositAmount: 500.1, trustedDepositKind: 'topup' }),
      JSON.stringify({ trustedDepositAmount: 200, trustedDepositKind: 'topup' }),
    ],
  );
  await owner.query(
    `INSERT INTO "PostpaidGrant" (id,"tenantId",metric,"depositHeldAmount","peakMonthlyAmount","createdAt","updatedAt")
     VALUES ('grant-37e',$1,'*',0.20,1000,$2,$2)`,
    [T1, OLD],
  );
  await owner.query(
    `INSERT INTO "CreditNote" (id,"tenantId",amount,currency,reason,"appliedInvoiceId","createdAt")
     VALUES ('cn-37e',$1,1500.00,'BDT','seed',NULL,$2)`,
    [T1, OLD],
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
      applicationName: 'ecomate-platform-golden-packet37e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('purpose allowlist + flag gate (fail-closed, pre-write)', () => {
  it('unregistered system job cannot mint billing.money', () => {
    // 'ceiling-check' is allowlisted for pricing.money only; the
    // ceiling caller-tx leg must not borrow billing.money.
    expect(() =>
      mintSystemContext({
        job: 'ceiling-check',
        purpose: 'billing.money' as never,
        operationClass: 'money' as never,
      }),
    ).toThrow(/may not mint purpose "billing\.money"/);
  });

  it('wrong operator role and unknown purpose cannot mint', () => {
    expect(() =>
      mintOperatorContext({
        operatorId: OP,
        role: 'READONLY' as never,
        purpose: 'billing.money' as never,
        operationClass: 'money' as never,
      }),
    ).toThrow(/may not mint purpose "billing\.money"/);
    expect(() =>
      mintSystemContext({
        job: 'billing-renewal-invoices',
        purpose: 'billing.caller-tx' as never,
        operationClass: 'money' as never,
      }),
    ).toThrow(/allowlisted enum/);
  });

  it('audit actorId override on billing.money is refused, no audit row', async () => {
    await expect(
      db.withPlatform(
        mintSystemContext({
          job: 'billing-renewal-invoices',
          purpose: 'billing.money' as never,
          operationClass: 'money' as never,
        }),
        async () => 'unreachable',
        {
          audit: {
            tenantId: T1,
            actorId: OP,
            action: 'billing.packet37e.forged',
            entity: 'Invoice',
            entityId: null,
          },
        },
      ),
    ).rejects.toThrow(/actorId override/);
    const rows = await owner.query(
      'SELECT id FROM "AuditLog" WHERE action=$1',
      ['billing.packet37e.forged'],
    );
    expect(rows.rows).toHaveLength(0);
  });

  it('flag OFF / unknown closure / unwired deps all fail to Prisma', () => {
    expect(billingMoneyEnabled({} as never)).toBe(false);
    expect(
      billingMoneyEnabled({
        platformDb: db,
        closureFlags: { snapshot: () => [], isEnabled: () => true },
      } as never),
    ).toBe(false);
    expect(
      billingMoneyEnabled({
        platformDb: db,
        closureFlags: {
          snapshot: () => [{ key: 'billing.money' }],
          isEnabled: () => false,
        },
      } as never),
    ).toBe(false);
  });
});

describe('billing caller-tx leaves composed in caller tx', () => {
  it('create + discount + redemption + settle + audit, one tx', async () => {
    const result = await db.withPlatform(
      operatorMoney(),
      async (tx: any) => {
        const invoice = await createInvoiceGeneralRow(tx, {
          tenantId: T1,
          lines: [{ description: 'Plan', quantity: 1, unitPrice: 1000 }],
          taxRatePercent: 0,
          applyCredit: false,
          tax: { ratePercent: 0, inclusive: false },
          now: NOW,
        });
        const discounted = await applyDiscountRow(tx, {
          invoiceId: invoice.id,
          discount: 100,
          tax: { ratePercent: 0, inclusive: false },
          now: NOW,
        });
        await recordRedemptionRow(tx, {
          couponId: 'cpn-37e',
          tenantId: T1,
          invoiceId: invoice.id,
          now: NOW,
        });
        const settled = await settleInvoiceRow(tx, invoice.id, NOW);
        return { invoice, discounted, settled };
      },
      {
        audit: (r: any) => ({
          tenantId: T1,
          action: 'billing.packet37e.compose',
          entity: 'Invoice',
          entityId: r.invoice.id,
          after: { total: r.settled.total, status: r.settled.status },
        }),
      },
    );
    expect(result.invoice.number).toBe('INV-2612-0001');
    expect(result.discounted.discountBefore).toBe(0);
    expect(result.discounted.discountAfter).toBe(100);
    expect(result.discounted.totalAfter).toBe(900);
    expect(result.settled).toEqual({
      paidAmount: 0,
      creditAmount: 0,
      remaining: 900,
      status: 'OPEN',
      total: 900,
    });
    const coupon = await owner.query(
      'SELECT "redeemedCount" FROM "Coupon" WHERE id=$1',
      ['cpn-37e'],
    );
    expect(coupon.rows[0].redeemedCount).toBe(1);
    const audits = await owner.query(
      'SELECT "actorType","actorId",after FROM "AuditLog" WHERE action=$1',
      ['billing.packet37e.compose'],
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0].actorType).toBe('PLATFORM');
    expect(audits.rows[0].actorId).toBe(OP);
    expect(audits.rows[0].after).toEqual({ total: 900, status: 'OPEN' });
  });

  it('audit failure rolls back caller + leaf writes (D1 fail-closed)', async () => {
    await expect(
      db.withPlatform(
        operatorMoney(),
        async (tx: any) => {
          const invoice = await createInvoiceGeneralRow(tx, {
            tenantId: T2,
            lines: [{ description: 'Plan', quantity: 1, unitPrice: 700 }],
            taxRatePercent: 0,
            applyCredit: false,
            tax: { ratePercent: 0, inclusive: false },
            now: NOW,
          });
          await recordRedemptionRow(tx, {
            couponId: 'cpn-37e-rollback',
            tenantId: T2,
            invoiceId: invoice.id,
            now: NOW,
          });
          return invoice;
        },
        {
          audit: {
            // FK to Tenant: audit insert fails inside the tx.
            tenantId: GHOST_TENANT,
            action: 'billing.packet37e.rollback',
            entity: 'Invoice',
            entityId: null,
          },
        },
      ),
    ).rejects.toThrow();
    const invoices = await owner.query(
      'SELECT id FROM "Invoice" WHERE "tenantId"=$1',
      [T2],
    );
    expect(invoices.rows).toHaveLength(0);
    const coupon = await owner.query(
      'SELECT "redeemedCount" FROM "Coupon" WHERE id=$1',
      ['cpn-37e-rollback'],
    );
    expect(coupon.rows[0].redeemedCount).toBe(0);
    const audits = await owner.query(
      'SELECT id FROM "AuditLog" WHERE action=$1',
      ['billing.packet37e.rollback'],
    );
    expect(audits.rows).toHaveLength(0);
  });

  it('numbering collision skip + open-credit split + settle PAID', async () => {
    // One Dec invoice exists (compose test): next candidate 0002.
    const first = await db.withPlatform(
      operatorMoney(),
      (tx: any) => nextInvoiceNumberRow(tx, NOW),
      {
        audit: {
          tenantId: T1,
          action: 'billing.packet37e.numbering-probe',
          entity: 'Invoice',
          entityId: null,
        },
      },
    );
    expect(first).toBe('INV-2612-0002');
    // Occupy 0002 + 0003 with November-dated rows (not counted in
    // December), so the count+candidate shape must skip both.
    await owner.query(
      `INSERT INTO "Invoice" (id,"tenantId",number,status,total,currency,kind,metadata,"createdAt","updatedAt") VALUES
         ('inv-num-2',$1,'INV-2612-0002','VOID',0,'BDT','MANUAL','{}',$2,$2),
         ('inv-num-3',$1,'INV-2612-0003','VOID',0,'BDT','MANUAL','{}',$2,$2)`,
      [T1, OLD],
    );
    const invoice = await db.withPlatform(
      operatorMoney(),
      (tx: any) =>
        createInvoiceGeneralRow(tx, {
          tenantId: T1,
          lines: [{ description: 'Plan', quantity: 1, unitPrice: 900 }],
          taxRatePercent: 0,
          applyCredit: true,
          tax: { ratePercent: 0, inclusive: false },
          now: NOW,
        }),
      {
        audit: (r: any) => ({
          tenantId: T1,
          action: 'billing.packet37e.credit-settle',
          entity: 'Invoice',
          entityId: r.id,
          after: { number: r.number, status: r.status },
        }),
      },
    );
    expect(invoice.number).toBe('INV-2612-0004');
    expect(invoice.status).toBe('PAID');
    // Prisma settle parity: creditAmount sums applied notes in
    // full (1500), excess split as a new open note below.
    expect(invoice.creditAmount).toBe(1500);
    expect(invoice.remaining).toBe(0);
    const notes = await owner.query(
      'SELECT amount::text AS amount, reason, "appliedInvoiceId" FROM "CreditNote" WHERE "tenantId"=$1 ORDER BY "createdAt", id',
      [T1],
    );
    expect(notes.rows).toHaveLength(2);
    expect(notes.rows[0].amount).toBe('1500.00');
    expect(notes.rows[0].appliedInvoiceId).toBe(invoice.id);
    expect(notes.rows[1].amount).toBe('600.00');
    expect(notes.rows[1].appliedInvoiceId).toBeNull();
    expect(notes.rows[1].reason).toBe(
      'Credit remainder from invoice INV-2612-0004',
    );
  });

  it('trusted leaves: grant + unpaid due + paid deposit exactly-once', async () => {
    const result = await db.withPlatform(
      operatorMoney(),
      async (tx: any) => {
        const grant = await trustedGrantLeaf(tx, T1);
        const unpaid = await unpaidDepositDueRow(tx, T1);
        const applied = await applyPaidDepositRow(tx, 'inv-deposit-paid');
        const again = await applyPaidDepositRow(tx, 'inv-deposit-paid');
        return { grant, unpaid, applied, again };
      },
      {
        audit: (r: any) => ({
          tenantId: T1,
          action: 'billing.packet37e.trusted-leaves',
          entity: 'PostpaidGrant',
          entityId: r.grant.id,
          after: { applied: r.applied, unpaidDepositDue: r.unpaid },
        }),
      },
    );
    expect(result.grant.id).toBe('grant-37e');
    expect(result.unpaid).toBe(200);
    expect(result.applied).toBe(500.1);
    expect(result.again).toBe(0);
    const grant = await owner.query(
      'SELECT "depositHeldAmount"::text AS held FROM "PostpaidGrant" WHERE id=$1',
      ['grant-37e'],
    );
    expect(grant.rows[0].held).toBe('500.30');
    const invoice = await owner.query(
      'SELECT metadata FROM "Invoice" WHERE id=$1',
      ['inv-deposit-paid'],
    );
    expect(invoice.rows[0].metadata.trustedDepositAppliedAt).toBeTruthy();
  });
});

describe('55P04 enum prep migration guard', () => {
  it('prep file is enum-only and sorts before the applied DML file', () => {
    const migrations = path.join(__dirname, '../../prisma/migrations');
    const prepName = '20261214115900_payment_pending_enum_values';
    const appliedName = '20261214120000_payment_pending_status';
    expect(prepName < appliedName).toBe(true);
    const prep = fs.readFileSync(
      path.join(migrations, prepName, 'migration.sql'),
      'utf8',
    );
    const statements = prep
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements).toEqual([
      `ALTER TYPE "TenantStatus" ADD VALUE IF NOT EXISTS 'PAYMENT_PENDING'`,
      `ALTER TYPE "SubscriptionStatus" ADD VALUE IF NOT EXISTS 'PAYMENT_PENDING'`,
    ]);
    // Applied history is not edited by this prep: it still carries
    // its UPDATEs (and its now-no-op ADD VALUE statements).
    const applied = fs.readFileSync(
      path.join(migrations, appliedName, 'migration.sql'),
      'utf8',
    );
    expect(applied).toContain('UPDATE "Subscription"');
    expect(applied).toContain('UPDATE "Tenant"');
  });
});
