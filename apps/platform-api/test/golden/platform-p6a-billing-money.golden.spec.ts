/**
 * Golden equivalence, platform P6-A billing money (billing.money
 * closure, SAFE subset — paid-effects ops pinned Prisma, see
 * billing.money.drizzle.ts census). Real embedded PostgreSQL, no
 * mocks: closures run inside PlatformDatabaseService.withPlatform
 * as platform_app with the exact audit descriptors the services
 * pass, proving D1 audit-in-tx fail-closed, conditional-claim
 * exactly-once (incl. concurrent approve), exact Decimal binds,
 * invoice numbering/credit-spend/split/settle, trusted-deposit
 * held exactly-once and month-end peak persist.
 *
 * Lives in src/billing/ for the disjoint P6-A batch; COORDINATOR:
 * move to test/golden/platform-p6a-billing-money.golden.spec.ts
 * at registration (adjust ../../test/golden imports to ./, drop
 * @ts-nocheck). Purpose 'billing.money' is not registered yet
 * (shared context.ts/registry/env are coordinator-owned), so this
 * golden mints the only already-registered money-allowlisted
 * purpose 'leads.write' as a STAND-IN (roles SUPERADMIN/BILLING/
 * SUPPORT; billing.money must be SUPERADMIN/BILLING only).
 * Switch MONEY_PURPOSE to 'billing.money' in the integration
 * change and add the SUPPORT-denied assertion then.
 */
process.env.TZ = 'UTC';

import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
} from '../../src/database';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb } from './embedded-pg';
import {
  TrustedNotEnabledError,
  approveDepositRow,
  approveRefundRow,
  createOpenCreditNoteRow,
  enableTrustedRow,
  monthEndTopUpRow,
} from '../../src/billing/billing.money.drizzle';

const MONEY_PURPOSE = 'billing.money';
const OP = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const TENANT2 = '33333333-3333-4333-8333-333333333333';
const TENANT3 = '44444444-4444-4444-8444-444444444444';
const TENANT4 = '55555555-5555-4555-8555-555555555555';
const OLD = '2026-12-01T00:00:00.000';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL, "role" TEXT NOT NULL
);
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "ownerEmail" TEXT NOT NULL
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
CREATE TABLE "Payment" (
  "id" TEXT NOT NULL PRIMARY KEY, "invoiceId" TEXT NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL
);
CREATE TABLE "CreditNote" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "amount" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "reason" TEXT NOT NULL, "appliedInvoiceId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "PrepaidDeposit" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "amount" DECIMAL(12,2) NOT NULL, "currency" TEXT NOT NULL DEFAULT 'BDT',
  "methodId" TEXT, "transactionId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING', "reviewedById" TEXT,
  "rejectionReason" TEXT, "decidedAt" TIMESTAMP(3), "creditNoteId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "RefundRequest" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "subscriptionId" TEXT, "invoiceId" TEXT,
  "amount" DECIMAL(12,2) NOT NULL, "currency" TEXT NOT NULL DEFAULT 'BDT',
  "reason" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'PENDING',
  "reviewedById" TEXT, "rejectionReason" TEXT, "decidedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "PostpaidGrant" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "metric" TEXT NOT NULL, "grantedById" TEXT, "reason" TEXT,
  "revokedAt" TIMESTAMP(3), "revokedById" TEXT,
  "depositHeldAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "peakMonthlyAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("tenantId","metric")
);
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "Invoice","InvoiceLine","CreditNote","PrepaidDeposit",
  "RefundRequest","PostpaidGrant" TO platform_app;
GRANT SELECT ON "Tenant","Payment" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden;
let db;
let owner;

const opCtx = () =>
  mintOperatorContext({
    operatorId: OP,
    role: 'BILLING',
    purpose: MONEY_PURPOSE,
    operationClass: 'money',
  });
const sysCtx = (job) =>
  mintSystemContext({ job, purpose: MONEY_PURPOSE, operationClass: 'money' });

function money(fn, audit) {
  return db.withPlatform(opCtx(), fn, { audit });
}
function sysMoney(job, fn, audit) {
  return db.withPlatform(sysCtx(job), fn, { audit });
}
async function auditActions() {
  const r = await owner.query(
    'SELECT action, "actorType" FROM "AuditLog" ORDER BY "createdAt" ASC, action ASC',
  );
  return r.rows.map((row) => `${row.action}:${row.actorType}`);
}
async function scalar(sql, params = []) {
  const r = await owner.query(sql, params);
  return r.rows[0];
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p6a-billing-money] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" VALUES ($1,$2,$3,$4)', [
    OP,
    'op@example.com',
    'hash-SECRET',
    'BILLING',
  ]);
  for (const [id, slug] of [
    [TENANT, 'zammam'],
    [TENANT2, 'tenant2'],
    [TENANT3, 'tenant3'],
    [TENANT4, 'tenant4'],
  ]) {
    await owner.query('INSERT INTO "Tenant" VALUES ($1,$2,$3,$4)', [
      id,
      slug.toUpperCase(),
      slug,
      'owner@example.com',
    ]);
  }
  const config = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-platform-golden-p6a-billing-money',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('billing.money deposit/refund approve + open credit', () => {
  it('deposit approve mints exactly one credit, double approve 409s', async () => {
    await owner.query(
      'INSERT INTO "PrepaidDeposit" ("id","tenantId","amount","updatedAt") VALUES ($1,$2,$3,$4)',
      ['dep-1', TENANT, '500.00', OLD],
    );
    const audit = (r) => ({
      tenantId: r.deposit.tenantId,
      action: 'billing.deposit.approved',
      entity: 'PrepaidDeposit',
      entityId: 'dep-1',
      after: { amount: Number(r.deposit.amount), creditNoteId: r.creditNote.id },
    });
    const { deposit, creditNote } = await money(
      (tx) => approveDepositRow(tx, 'dep-1', OP),
      audit,
    );
    expect(deposit.status).toBe('APPROVED');
    expect(deposit.creditNoteId).toBe(creditNote.id);
    expect(String(creditNote.amount)).toBe('500');
    expect(creditNote.appliedInvoiceId).toBeNull();
    await expect(
      money((tx) => approveDepositRow(tx, 'dep-1', OP), audit),
    ).rejects.toThrow('This deposit has already been decided');
    const notes = await scalar(
      'SELECT count(*)::text AS c FROM "CreditNote" WHERE "tenantId" = $1',
      [TENANT],
    );
    expect(notes.c).toBe('1');
  });

  it('concurrent deposit approve: one wins, one 409, one credit', async () => {
    await owner.query(
      'INSERT INTO "PrepaidDeposit" ("id","tenantId","amount","updatedAt") VALUES ($1,$2,$3,$4)',
      ['dep-2', TENANT, '700.00', OLD],
    );
    const audit = (r) => ({
      tenantId: TENANT,
      action: 'billing.deposit.approved',
      entity: 'PrepaidDeposit',
      entityId: 'dep-2',
      after: { creditNoteId: r.creditNote.id },
    });
    const results = await Promise.allSettled([
      money((tx) => approveDepositRow(tx, 'dep-2', OP), audit),
      money((tx) => approveDepositRow(tx, 'dep-2', OP), audit),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const notes = await scalar(
      'SELECT count(*)::text AS c, sum(amount)::text AS s FROM "CreditNote" WHERE "tenantId" = $1',
      [TENANT],
    );
    expect(notes).toEqual({ c: '2', s: '1200.00' });
  });

  it('refund approve + open credit note shape/exact amount', async () => {
    await owner.query(
      'INSERT INTO "RefundRequest" ("id","tenantId","amount","reason","updatedAt") VALUES ($1,$2,$3,$4,$5)',
      ['ref-1', TENANT, '250.50', 'closed', OLD],
    );
    const { request, creditNote } = await money(
      (tx) => approveRefundRow(tx, 'ref-1', OP),
      (r) => ({
        tenantId: TENANT,
        action: 'billing.refund.approved',
        entity: 'RefundRequest',
        entityId: 'ref-1',
        after: { amount: Number(r.request.amount), creditNoteId: r.creditNote.id },
      }),
    );
    expect(request.status).toBe('APPROVED');
    expect(String(creditNote.amount)).toBe('250.5');
    expect(creditNote.reason).toBe('Refund approved (request ref-1)');

    const note = await money(
      (tx) =>
        createOpenCreditNoteRow(tx, {
          tenantId: TENANT,
          amount: 100.1,
          reason: 'goodwill',
        }),
      (n) => ({
        tenantId: TENANT,
        action: 'billing.credit_note.create',
        entity: 'CreditNote',
        entityId: n.id,
        after: { amount: '100.1', appliedInvoiceId: null },
      }),
    );
    assertZeroDiff(
      'open credit note shape',
      {
        amount: String(note.amount),
        currency: note.currency,
        tenant: note.tenant,
        appliedInvoice: note.appliedInvoice,
      },
      {
        amount: '100.1',
        currency: 'BDT',
        tenant: { id: TENANT, name: 'ZAMMAM', slug: 'zammam' },
        appliedInvoice: null,
      },
    );
  });

  it('audit failure rolls the approval back (D1 fail-closed)', async () => {
    await owner.query(
      'INSERT INTO "PrepaidDeposit" ("id","tenantId","amount","updatedAt") VALUES ($1,$2,$3,$4)',
      ['dep-3', TENANT, '100.00', OLD],
    );
    const before = await scalar(
      'SELECT count(*)::text AS c FROM "CreditNote" WHERE "tenantId" = $1',
      [TENANT],
    );
    await expect(
      money((tx) => approveDepositRow(tx, 'dep-3', OP), {
        tenantId: '99999999-9999-4999-8999-999999999999',
        action: 'billing.deposit.approved',
        entity: 'PrepaidDeposit',
        entityId: 'dep-3',
      }),
    ).rejects.toThrow();
    const dep = await scalar(
      'SELECT status, "creditNoteId" FROM "PrepaidDeposit" WHERE id = $1',
      ['dep-3'],
    );
    expect(dep).toEqual({ status: 'PENDING', creditNoteId: null });
    const after = await scalar(
      'SELECT count(*)::text AS c FROM "CreditNote" WHERE "tenantId" = $1',
      [TENANT],
    );
    expect(after.c).toBe(before.c);
  });
});

describe('billing.money trusted enable / month-end', () => {
  const enableAudit = (tenantId, estimate) => (r) => ({
    tenantId,
    action: 'billing.trusted_postpaid.enabled',
    entity: 'PostpaidGrant',
    entityId: r.grantId,
    after: {
      initialDeposit: estimate,
      depositDue: r.depositDue,
      invoiceId: r.invoice?.id ?? null,
      reason: null,
    },
  });

  it('enable invoices estimate once; re-enable same/higher never double-charges unpaid', async () => {
    const first = await money(
      (tx) =>
        enableTrustedRow(tx, { tenantId: TENANT2, initialDeposit: 900, actorId: OP }),
      enableAudit(TENANT2, 900),
    );
    expect(first.depositDue).toBe(900);
    expect(first.invoice.status).toBe('OPEN');
    expect(first.invoice.number).toMatch(/^INV-\d{4}-\d{4}$/);
    expect(first.invoice.total).toBe(900);
    expect(first.status).toMatchObject({
      enabled: true,
      depositHeld: 0,
      peakMonthly: 900,
      requiredDeposit: 900,
      unpaidDepositDue: 900,
    });
    const again = await money(
      (tx) =>
        enableTrustedRow(tx, { tenantId: TENANT2, initialDeposit: 900, actorId: OP }),
      enableAudit(TENANT2, 900),
    );
    expect(again.depositDue).toBe(0);
    expect(again.invoice).toBeNull();
    const higher = await money(
      (tx) =>
        enableTrustedRow(tx, { tenantId: TENANT2, initialDeposit: 1200, actorId: OP }),
      enableAudit(TENANT2, 1200),
    );
    // 1200 estimate - 0 held - 900 already invoiced-unpaid = 300.
    expect(higher.depositDue).toBe(300);
    expect(higher.status.peakMonthly).toBe(1200);
    expect(higher.status.unpaidDepositDue).toBe(1200);
    const invoices = await scalar(
      'SELECT count(*)::text AS c FROM "Invoice" WHERE "tenantId" = $1',
      [TENANT2],
    );
    expect(invoices.c).toBe('2');
  });

  it('open credit settles deposit invoice PAID, split excess survives, held rises once', async () => {
    await owner.query(
      'INSERT INTO "CreditNote" ("id","tenantId","amount","reason") VALUES ($1,$2,$3,$4)',
      ['cn-seed-3', TENANT3, '1000.00', 'prepaid'],
    );
    const result = await money(
      (tx) =>
        enableTrustedRow(tx, { tenantId: TENANT3, initialDeposit: 900, actorId: OP }),
      enableAudit(TENANT3, 900),
    );
    expect(result.invoice.status).toBe('PAID');
    expect(result.status).toMatchObject({
      enabled: true,
      depositHeld: 900,
      peakMonthly: 900,
      unpaidDepositDue: 0,
    });
    const open = await scalar(
      'SELECT amount::text AS amount, reason FROM "CreditNote" WHERE "tenantId" = $1 AND "appliedInvoiceId" IS NULL',
      [TENANT3],
    );
    expect(open.amount).toBe('100.00');
    expect(open.reason).toContain('Credit remainder from invoice');
    const again = await money(
      (tx) =>
        enableTrustedRow(tx, { tenantId: TENANT3, initialDeposit: 900, actorId: OP }),
      enableAudit(TENANT3, 900),
    );
    expect(again.depositDue).toBe(0);
    expect(again.status.depositHeld).toBe(900);
  });

  it('month-end calc + peak persist; below-peak no top-up; no grant sentinel + no audit', async () => {
    const audit = (r) => ({
      tenantId: TENANT3,
      action: 'billing.trusted_postpaid.month_end',
      entity: 'PostpaidGrant',
      entityId: r.grantId,
      after: { depositTopUpDue: r.depositTopUpDue, newPeak: r.newPeak },
    });
    const month1 = await sysMoney(
      'billing-trusted-month-end',
      (tx) => monthEndTopUpRow(tx, TENANT3, 1200),
      audit,
    );
    expect(month1).toMatchObject({
      requiredDeposit: 1200,
      depositTopUpDue: 300,
      totalDue: 1500,
      newPeak: 1200,
      depositHeld: 900,
      unpaidDepositDue: 0,
    });
    const grant = await scalar(
      'SELECT "peakMonthlyAmount"::text AS peak FROM "PostpaidGrant" WHERE "tenantId" = $1',
      [TENANT3],
    );
    expect(grant.peak).toBe('1200.00');
    const month2 = await sysMoney(
      'billing-trusted-month-end',
      (tx) => monthEndTopUpRow(tx, TENANT3, 800),
      audit,
    );
    expect(month2.depositTopUpDue).toBe(300); // peak 1200 - held 900
    expect(month2.totalDue).toBe(1100);

    const auditsBefore = (await auditActions()).length;
    await expect(
      sysMoney(
        'billing-trusted-month-end',
        (tx) => monthEndTopUpRow(tx, TENANT4, 5000),
        audit,
      ),
    ).rejects.toBeInstanceOf(TrustedNotEnabledError);
    expect((await auditActions()).length).toBe(auditsBefore);
  });

  it('sweep applies PAID-unapplied deposit exactly once', async () => {
    await owner.query(
      'INSERT INTO "PostpaidGrant" VALUES ($1,$2,$3,NULL,$4,NULL,NULL,$5,$6,$7,$7)',
      ['grant-4', TENANT4, '*', 'trusted', '0.00', '500.00', OLD],
    );
    await owner.query(
      `INSERT INTO "Invoice" ("id","tenantId","number","status","subtotal","total","dueAt","paidAt","kind","metadata","updatedAt")
       VALUES ($1,$2,$3,'PAID',500,500,$4,$4,'MANUAL',$5::jsonb,$4)`,
      [
        'inv-dep-4',
        TENANT4,
        'INV-0000-9001',
        OLD,
        JSON.stringify({ trustedDepositAmount: 500, trustedDepositKind: 'initial' }),
      ],
    );
    const audit = (r) => ({
      tenantId: TENANT4,
      action: 'billing.trusted_postpaid.month_end',
      entity: 'PostpaidGrant',
      entityId: r.grantId,
      after: { depositHeld: r.depositHeld },
    });
    const first = await sysMoney(
      'billing-trusted-month-end',
      (tx) => monthEndTopUpRow(tx, TENANT4, 500),
      audit,
    );
    expect(first.depositHeld).toBe(500);
    expect(first.depositTopUpDue).toBe(0);
    const second = await sysMoney(
      'billing-trusted-month-end',
      (tx) => monthEndTopUpRow(tx, TENANT4, 500),
      audit,
    );
    expect(second.depositHeld).toBe(500);
    const grant = await scalar(
      'SELECT "depositHeldAmount"::text AS held FROM "PostpaidGrant" WHERE "tenantId" = $1',
      [TENANT4],
    );
    expect(grant.held).toBe('500.00');
  });

  it('audit trail: operator PLATFORM, month-end SYSTEM', async () => {
    const actions = await auditActions();
    expect(actions).toContain('billing.deposit.approved:PLATFORM');
    expect(actions).toContain('billing.refund.approved:PLATFORM');
    expect(actions).toContain('billing.credit_note.create:PLATFORM');
    expect(actions).toContain('billing.trusted_postpaid.enabled:PLATFORM');
    expect(actions).toContain('billing.trusted_postpaid.month_end:SYSTEM');
  });
});
