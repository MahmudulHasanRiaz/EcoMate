/**
 * Golden equivalence, Packet34 batch D platform residue.
 * Real embedded PostgreSQL, no mocks. Legs: jobs renewal coupon
 * redemption (recordRedemptionRow under billing.money SYSTEM
 * 'billing-renewal-invoices', D1 audit in-tx, cap/duplicate
 * rollback), jobs metered-roll paid-deposit apply
 * (applyPaidDepositRow under 'billing.trusted-deposit-sweep',
 * exactly-once, no-op sentinel rollback = no audit, missing
 * grant flags applied), and the standalone general invoice leaf
 * the add-ons/purchases/email/sms identity threading targets
 * (exact bignumber money, open-credit split + settle).
 * Existing closures/purposes/jobs only, flags OFF in production.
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
  NoDepositApplyError,
  applyPaidDepositRow,
  createInvoiceGeneralRow,
  recordRedemptionRow,
} from '../../src/billing/billing.money.drizzle';

const OP = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222222';
const T2 = '33333333-3333-4333-8333-333333333333';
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

const sysMoney = (job: string) =>
  mintSystemContext({
    job,
    purpose: 'billing.money' as never,
    operationClass: 'money' as never,
  });

async function auditRows(action: string) {
  const r = await owner.query(
    'SELECT "actorType","actorId","tenantId","entityId",after FROM "AuditLog" WHERE action=$1 ORDER BY "createdAt", id',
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
  await owner.query(
    `INSERT INTO "Tenant" (id,slug,name,status,"ownerEmail","createdAt","updatedAt") VALUES
       ($1,'t-one','One','ACTIVE','one@example.com',$3,$3),
       ($2,'t-two','Two','ACTIVE','two@example.com',$3,$3)`,
    [T1, T2, OLD],
  );
  await owner.query(
    `INSERT INTO "Coupon" (id,code,"redeemedCount","maxRedemptions","createdAt","updatedAt") VALUES
       ('cpn-open','OPEN10',0,NULL,$1,$1),
       ('cpn-cap','CAPPED',1,1,$1,$1)`,
    [OLD],
  );
  await owner.query(
    `INSERT INTO "Invoice" (id,"tenantId",number,status,subtotal,discount,tax,total,currency,kind,metadata,"createdAt","updatedAt") VALUES
       ('inv-renewal',$1,'INV-1','OPEN',1000,100,0,900,'BDT','SUBSCRIPTION','{}',$3,$3),
       ('inv-deposit',$1,'INV-2','PAID',500,0,0,500,'BDT','METERED',$4::jsonb,$3,$3),
       ('inv-deposit-open',$1,'INV-3','OPEN',200,0,0,200,'BDT','METERED',$5::jsonb,$3,$3),
       ('inv-deposit-nogrant',$2,'INV-4','PAID',300,0,0,300,'BDT','METERED',$6::jsonb,$3,$3)`,
    [
      T1,
      T2,
      OLD,
      JSON.stringify({ trustedDepositAmount: 500.1, trustedDepositKind: 'topup' }),
      JSON.stringify({ trustedDepositAmount: 200, trustedDepositKind: 'topup' }),
      JSON.stringify({ trustedDepositAmount: 300, trustedDepositKind: 'topup' }),
    ],
  );
  await owner.query(
    `INSERT INTO "PostpaidGrant" (id,"tenantId",metric,"depositHeldAmount","peakMonthlyAmount","createdAt","updatedAt")
     VALUES ('grant-1',$1,'*',0.20,1000,$2,$2)`,
    [T1, OLD],
  );
  // Open credit larger than the general-invoice total below:
  // split must return the exact excess as a new open note.
  await owner.query(
    `INSERT INTO "CreditNote" (id,"tenantId",amount,currency,reason,"appliedInvoiceId","createdAt")
     VALUES ('cn-open',$1,2000.00,'BDT','seed',NULL,$2)`,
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
      applicationName: 'ecomate-platform-golden-packet34d',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('jobs renewal redemption (billing.money)', () => {
  it('redemption + counter + D1 audit in one tx, SYSTEM actor', async () => {
    await db.withPlatform(
      sysMoney('billing-renewal-invoices'),
      (tx: any) =>
        recordRedemptionRow(tx, {
          couponId: 'cpn-open',
          tenantId: T1,
          invoiceId: 'inv-renewal',
          now: NOW,
        }),
      {
        audit: {
          tenantId: T1,
          action: 'billing.offer.redeemed',
          entity: 'Coupon',
          entityId: 'cpn-open',
          after: { code: 'OPEN10', invoiceId: 'inv-renewal', discount: 100, invoiceStatus: 'OPEN' },
        },
      },
    );
    const coupon = await owner.query(
      'SELECT "redeemedCount" FROM "Coupon" WHERE id=$1',
      ['cpn-open'],
    );
    expect(coupon.rows[0].redeemedCount).toBe(1);
    const audits = await auditRows('billing.offer.redeemed');
    expect(audits).toHaveLength(1);
    expect(audits[0].actorType).toBe('SYSTEM');
    expect(audits[0].actorId).toBeNull();
    expect(audits[0].after).toEqual({
      code: 'OPEN10',
      invoiceId: 'inv-renewal',
      discount: 100,
      invoiceStatus: 'OPEN',
    });
  });

  it('duplicate redemption rolls back: P2002 shape, counter/audit unchanged', async () => {
    await expect(
      db.withPlatform(
        sysMoney('billing-renewal-invoices'),
        (tx: any) =>
          recordRedemptionRow(tx, {
            couponId: 'cpn-open',
            tenantId: T1,
            invoiceId: 'inv-renewal',
            now: NOW,
          }),
        {
          audit: {
            tenantId: T1,
            action: 'billing.offer.redeemed',
            entity: 'Coupon',
            entityId: 'cpn-open',
            after: {},
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
    const coupon = await owner.query(
      'SELECT "redeemedCount" FROM "Coupon" WHERE id=$1',
      ['cpn-open'],
    );
    expect(coupon.rows[0].redeemedCount).toBe(1);
    expect(await auditRows('billing.offer.redeemed')).toHaveLength(1);
  });

  it('cap reached rolls back the redemption row and audit', async () => {
    await expect(
      db.withPlatform(
        sysMoney('billing-renewal-invoices'),
        (tx: any) =>
          recordRedemptionRow(tx, {
            couponId: 'cpn-cap',
            tenantId: T2,
            invoiceId: null,
            now: NOW,
          }),
        {
          audit: {
            tenantId: T2,
            action: 'billing.offer.redeemed',
            entity: 'Coupon',
            entityId: 'cpn-cap',
            after: {},
          },
        },
      ),
    ).rejects.toThrow('redemption limit');
    const rows = await owner.query(
      'SELECT COUNT(*)::int AS n FROM "CouponRedemption" WHERE "couponId"=$1',
      ['cpn-cap'],
    );
    expect(rows.rows[0].n).toBe(0);
    expect(await auditRows('billing.offer.redeemed')).toHaveLength(1);
  });
});

describe('jobs paid-deposit apply (billing.money)', () => {
  const applyStandalone = async (invoiceId: string, tenantId: string) => {
    const missing: any[] = [];
    try {
      const result = await db.withPlatform(
        sysMoney('billing.trusted-deposit-sweep'),
        async (tx: any) => {
          const applied = await applyPaidDepositRow(tx, invoiceId, missing);
          if (applied <= 0) throw new NoDepositApplyError();
          return { applied };
        },
        {
          audit: (r: any) => ({
            tenantId,
            action: 'billing.trusted_postpaid.deposit_applied',
            entity: 'Invoice',
            entityId: invoiceId,
            after: { applied: r.applied },
          }),
        },
      );
      return { ...result, missing };
    } catch (err) {
      if (err instanceof NoDepositApplyError) return { applied: 0, missing };
      throw err;
    }
  };

  it('PAID deposit applies exactly once, exact held sum, D1 audit', async () => {
    const first = await applyStandalone('inv-deposit', T1);
    expect(first.applied).toBe(500.1);
    const grant = await owner.query(
      'SELECT "depositHeldAmount"::text AS held FROM "PostpaidGrant" WHERE id=$1',
      ['grant-1'],
    );
    // 0.20 + 500.10 exact decimal, never float.
    expect(grant.rows[0].held).toBe('500.30');
    const second = await applyStandalone('inv-deposit', T1);
    expect(second.applied).toBe(0);
    const audits = await auditRows('billing.trusted_postpaid.deposit_applied');
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toEqual({ applied: 500.1 });
  });

  it('OPEN invoice is a no-op: no flag, no audit', async () => {
    const result = await applyStandalone('inv-deposit-open', T1);
    expect(result.applied).toBe(0);
    const inv = await owner.query(
      'SELECT metadata FROM "Invoice" WHERE id=$1',
      ['inv-deposit-open'],
    );
    expect(inv.rows[0].metadata.trustedDepositAppliedAt).toBeUndefined();
    expect(
      await auditRows('billing.trusted_postpaid.deposit_applied'),
    ).toHaveLength(1);
  });

  it('missing grant flags applied + reports missing, never rolls back', async () => {
    const result = await applyStandalone('inv-deposit-nogrant', T2);
    expect(result.applied).toBe(300);
    expect(result.missing).toEqual([
      { invoiceId: 'inv-deposit-nogrant', tenantId: T2, amountText: '300.00' },
    ]);
    const inv = await owner.query(
      'SELECT metadata FROM "Invoice" WHERE id=$1',
      ['inv-deposit-nogrant'],
    );
    expect(inv.rows[0].metadata.trustedDepositAppliedAt).toBeTruthy();
  });
});

describe('standalone general invoice leaf (identity-threaded callers)', () => {
  it('exact money: discount/tax, open-credit split, settle PAID, audit', async () => {
    const invoice = await db.withPlatform(
      mintOperatorContext({
        operatorId: OP,
        role: 'SUPERADMIN',
        purpose: 'billing.money' as never,
        operationClass: 'money' as never,
      }),
      (tx: any) =>
        createInvoiceGeneralRow(tx, {
          tenantId: T1,
          lines: [
            { description: 'Add-on', quantity: 3, unitPrice: 33.335 },
            { description: 'Fee', quantity: 1, unitPrice: 0.1 },
          ],
          discount: 10.005,
          kind: 'ONE_TIME',
          metadata: { addOnId: 'addon-1' },
          tax: { ratePercent: 15, inclusive: false },
          now: NOW,
        }),
      {
        audit: (inv: any) => ({
          tenantId: T1,
          action: 'billing.invoice.create',
          entity: 'Invoice',
          entityId: inv.id,
          after: { number: inv.number, total: inv.total, status: inv.status, kind: inv.kind },
        }),
      },
    );
    // unit 33.335 -> 33.34 (HALF_UP once), line 100.02; +0.10 =
    // subtotal 100.12; discount 10.01 (10.005 HALF_UP);
    // taxable 90.11; tax 13.52 (90.11*15% = 13.5165 -> 13.52);
    // total 103.63, fully covered by the 2000.00 open note.
    // Decimal row fields travel as exact ::text strings.
    expect(String(invoice.subtotal)).toBe('100.12');
    expect(String(invoice.discount)).toBe('10.01');
    expect(String(invoice.tax)).toBe('13.52');
    expect(invoice.total).toBe(103.63);
    expect(invoice.status).toBe('PAID');
    // Prisma settle parity: creditAmount sums applied notes in
    // full (2000.00); the excess split note carries the rest.
    expect(invoice.creditAmount).toBe(2000);
    expect(invoice.remaining).toBe(0);
    const notes = await owner.query(
      'SELECT amount::text AS amount, "appliedInvoiceId" FROM "CreditNote" WHERE "tenantId"=$1 ORDER BY "createdAt", id',
      [T1],
    );
    const open = notes.rows.filter((r: any) => r.appliedInvoiceId === null);
    expect(open).toHaveLength(1);
    expect(open[0].amount).toBe('1896.37');
    const audits = await auditRows('billing.invoice.create');
    expect(audits).toHaveLength(1);
    expect(audits[0].actorType).toBe('PLATFORM');
    expect(audits[0].actorId).toBe(OP);
  });
});
