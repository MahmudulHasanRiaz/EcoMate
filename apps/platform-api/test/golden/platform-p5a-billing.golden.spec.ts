// (jest globals + imports adjusted there); remove this line on move.
// Pin TZ before Date/pg parsing (P1/P2 golden precedent).
process.env.TZ = 'UTC';

import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type DatabaseConfig,
  type PlatformPurpose,
  type PlatformTx,
} from '../../src/database';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';
import {
  createCouponRow,
  createPaymentMethod,
  createQuoteRow,
  declineQuoteRow,
  deletePaymentMethod,
  disableTrustedRow,
  expireQuoteRow,
  grantPostpaidRow,
  listDueQuoteIds,
  rejectDepositRow,
  rejectProofRow,
  rejectRefundRow,
  requestDepositRow,
  requestRefundRow,
  revokePostpaidRow,
  sendQuoteRow,
  submitProofRow,
  updateCouponRow,
  updatePaymentMethod,
} from '../../src/billing/billing.writes.drizzle';

/**
 * Golden equivalence, platform P5-A billing writes (billing.writes
 * closure, SAFE subset only — money-posting pinned Prisma). Real
 * embedded PostgreSQL, no mocks: closures run inside
 * PlatformDatabaseService.withPlatform as platform_app with the
 * exact audit descriptors the services pass, proving D1 audit-in-tx
 * fail-closed, Prisma-shape zero-diff, conditional-claim semantics,
 * exact Decimal binds and secret isolation.
 *
 * Lives in src/billing/ for the disjoint P5-A batch; COORDINATOR:
 * move to test/golden/platform-p5a-billing.golden.spec.ts at
 * registration (adjust ../../test/golden imports to ./, drop
 * @ts-nocheck). Purpose 'billing.write' is not registered yet
 * (shared context.ts/registry/env are coordinator-owned), so this
 * golden mints the already-registered write purpose 'blog.write'
 * as a STAND-IN (roles SUPERADMIN/BILLING; billing.write also
 * needs SUPPORT for rejectProof). Switch WRITE_PURPOSE to
 * 'billing.write' in the integration change and add the
 * SUPPORT-allowed / READONLY-denied assertions then.
 */
const WRITE_PURPOSE = 'billing.write' as PlatformPurpose;
const OP = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const OLD = '2026-12-01T00:00:00.000';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "PaymentMethodType" AS ENUM ('BKASH','NAGAD','ROCKET','BANK','MANUAL');
CREATE TYPE "PaymentMethodVisibility" AS ENUM ('PUBLIC','ADMIN_ONLY');
CREATE TYPE "PaymentProofStatus" AS ENUM ('PENDING','APPROVED','REJECTED');
CREATE TYPE "CouponType" AS ENUM ('PERCENT','FIXED');
CREATE TYPE "CouponDuration" AS ENUM ('ONCE','FOREVER','MONTHS');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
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
CREATE TABLE "PaymentMethod" (
  "id" TEXT NOT NULL PRIMARY KEY, "type" "PaymentMethodType" NOT NULL,
  "name" TEXT NOT NULL, "accountName" TEXT, "accountNumber" TEXT,
  "instructions" TEXT, "qrMediaUrl" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "visibility" "PaymentMethodVisibility" NOT NULL DEFAULT 'PUBLIC',
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Invoice" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "number" TEXT NOT NULL UNIQUE, "status" "InvoiceStatus" NOT NULL,
  "total" DECIMAL(12,2) NOT NULL
);
CREATE TABLE "PaymentProof" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "invoiceId" TEXT NOT NULL REFERENCES "Invoice"("id"),
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "methodId" TEXT NOT NULL REFERENCES "PaymentMethod"("id"),
  "amount" DECIMAL(12,2) NOT NULL, "transactionId" TEXT NOT NULL,
  "senderNumber" TEXT, "screenshotUrl" TEXT, "note" TEXT,
  "status" "PaymentProofStatus" NOT NULL DEFAULT 'PENDING',
  "reviewedBy" TEXT, "reviewedAt" TIMESTAMP(3), "rejectionReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "PaymentProof_live_txn_key"
  ON "PaymentProof"("methodId","transactionId")
  WHERE status IN ('PENDING','APPROVED');
CREATE TABLE "Payment" (
  "id" TEXT NOT NULL PRIMARY KEY, "methodId" TEXT
);
CREATE TABLE "Coupon" (
  "id" TEXT NOT NULL PRIMARY KEY, "code" TEXT NOT NULL UNIQUE,
  "type" "CouponType" NOT NULL, "value" DECIMAL(12,2) NOT NULL,
  "duration" "CouponDuration" NOT NULL, "durationMonths" INTEGER,
  "planIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "maxRedemptions" INTEGER, "redeemedCount" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3), "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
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
CREATE TABLE "Plan" (
  "id" TEXT NOT NULL PRIMARY KEY, "isActive" BOOLEAN NOT NULL DEFAULT true
);
CREATE TABLE "PlanVersion" (
  "id" TEXT NOT NULL PRIMARY KEY, "planId" TEXT NOT NULL,
  "version" INTEGER NOT NULL, "archivedAt" TIMESTAMP(3)
);
CREATE TABLE "Quote" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "planId" TEXT NOT NULL, "planVersionId" TEXT,
  "pricing" JSONB NOT NULL DEFAULT '{}',
  "status" TEXT NOT NULL DEFAULT 'DRAFT', "validUntil" TIMESTAMP(3),
  "note" TEXT, "createdById" TEXT, "sentAt" TIMESTAMP(3),
  "decidedAt" TIMESTAMP(3), "declineReason" TEXT,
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
  "PaymentMethod","PaymentProof","Coupon","PrepaidDeposit",
  "RefundRequest","Quote","PostpaidGrant" TO platform_app;
GRANT SELECT ON "Tenant","Payment","Plan","PlanVersion"
  TO platform_app;
-- Packet50-E/51-E whole-ops read Invoice FOR UPDATE; locking
-- requires UPDATE privilege (harness grant was SELECT-only).
GRANT SELECT, UPDATE ON "Invoice" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden: GoldenDb;
let db: PlatformDatabaseService;
let owner: Client;
let methodId = '';
let invoiceId = 'inv-1';

const opCtx = () =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose: WRITE_PURPOSE,
    operationClass: 'write',
  });
const sysCtx = (job: string) =>
  mintSystemContext({ job, purpose: WRITE_PURPOSE, operationClass: 'write' });

function write<T>(fn: (tx: PlatformTx) => Promise<T>, audit: unknown) {
  return db.withPlatform(opCtx(), fn, { audit });
}
function sysWrite<T>(
  job: string,
  fn: (tx: PlatformTx) => Promise<T>,
  audit: unknown,
) {
  return db.withPlatform(sysCtx(job), fn, { audit });
}
async function auditActions(): Promise<string[]> {
  const r = await owner.query(
    'SELECT action, "actorType" FROM "AuditLog" ORDER BY "createdAt" ASC, action ASC',
  );
  return r.rows.map((row) => `${row.action}:${row.actorType}`);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p5a-billing] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" VALUES ($1,$2,$3,$4)', [
    OP,
    'op@example.com',
    'hash-SECRET',
    'SUPERADMIN',
  ]);
  await owner.query('INSERT INTO "Tenant" VALUES ($1,$2,$3,$4)', [
    TENANT,
    'ZAMMAM',
    'zammam',
    'owner@example.com',
  ]);
  await owner.query(
    'INSERT INTO "Invoice" VALUES ($1,$2,$3,$4,$5)',
    [invoiceId, TENANT, 'INV-2612-0001', 'OPEN', '1000.00'],
  );
  await owner.query('INSERT INTO "Plan" VALUES ($1,true)', ['plan-1']);
  await owner.query('INSERT INTO "PlanVersion" VALUES ($1,$2,1,NULL)', [
    'pv-1',
    'plan-1',
  ]);
  await owner.query('INSERT INTO "PlanVersion" VALUES ($1,$2,2,NULL)', [
    'pv-2',
    'plan-1',
  ]);
  // Revoked trusted grant with held money: reactivation must keep it.
  await owner.query(
    'INSERT INTO "PostpaidGrant" VALUES ($1,$2,$3,NULL,$4,$5,NULL,$6,$7,$8,$8)',
    ['grant-star', TENANT, '*', 'trusted', OLD, '900.00', '900.00', OLD],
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
    applicationName: 'ecomate-platform-golden-p5a-billing',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('billing.writes methods + coupons', () => {
  it('method create/update shape + audit; delete blocked by proof later', async () => {
    const method = await write(
      (tx) =>
        createPaymentMethod(tx, {
          type: 'BKASH',
          name: 'bKash',
          accountName: 'EcoMate',
          accountNumber: '01XXXXXXXXX',
          instructions: null,
          qrMediaUrl: null,
          isActive: true,
          visibility: 'PUBLIC',
          sortOrder: 1,
        }),
      (m) => ({
        action: 'billing.method.create',
        entity: 'PaymentMethod',
        entityId: m.id,
        after: m,
      }),
    );
    methodId = method.id;
    expect(method.type).toBe('BKASH');
    expect(method.createdAt).toBeInstanceOf(Date);
    expect(method.createdAt.getTime()).toBe(method.updatedAt.getTime());
    const { row, before } = await write(
      (tx) => updatePaymentMethod(tx, methodId, { sortOrder: 2 }),
      (r) => ({
        action: 'billing.method.update',
        entity: 'PaymentMethod',
        entityId: r.row.id,
        before: r.before,
        after: r.row,
      }),
    );
    expect(before.sortOrder).toBe(1);
    expect(row.sortOrder).toBe(2);
  });

  it('coupon exact decimal bind (10.005 -> 10.01), duplicate P2002, update guard', async () => {
    const coupon = await write(
      (tx) =>
        createCouponRow(tx, {
          code: 'SAVE10',
          type: 'PERCENT',
          value: 10.005,
          duration: 'ONCE',
          durationMonths: null,
          planIds: ['plan-1'],
          maxRedemptions: 5,
          expiresAt: null,
          isActive: true,
        }),
      (c) => ({
        action: 'billing.coupon.create',
        entity: 'Coupon',
        entityId: c.id,
        after: { code: 'SAVE10' },
      }),
    );
    expect(String(coupon.value)).toBe('10.01');
    assertZeroDiff(
      'coupon create shape',
      { code: coupon.code, planIds: coupon.planIds, redeemedCount: 0 },
      { code: 'SAVE10', planIds: ['plan-1'], redeemedCount: 0 },
    );
    await expect(
      write(
        (tx) =>
          createCouponRow(tx, {
            code: 'SAVE10',
            type: 'FIXED',
            value: 100,
            duration: 'ONCE',
            durationMonths: null,
            planIds: [],
            maxRedemptions: null,
            expiresAt: null,
            isActive: true,
          }),
        { action: 'billing.coupon.create', entity: 'Coupon', entityId: null },
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      write(
        (tx) =>
          createCouponRow(
            tx,
            {
              code: 'SAVE10',
              type: 'FIXED',
              value: 100,
              duration: 'ONCE',
              durationMonths: null,
              planIds: [],
              maxRedemptions: null,
              expiresAt: null,
              isActive: true,
            },
            {
              preCheckExisting: true,
              conflictMessage: 'An offer with this code already exists',
            },
          ),
        { action: 'billing.offer.create', entity: 'Coupon', entityId: null },
      ),
    ).rejects.toThrow('An offer with this code already exists');
    const { row } = await write(
      (tx) => updateCouponRow(tx, coupon.id, { isActive: false }),
      {
        action: 'billing.coupon.update',
        entity: 'Coupon',
        entityId: coupon.id,
      },
    );
    expect(row.isActive).toBe(false);
  });

  it('audit failure rolls the mutation back (D1 fail-closed)', async () => {
    await expect(
      write(
        (tx) =>
          createCouponRow(tx, {
            code: 'ROLLBACK1',
            type: 'FIXED',
            value: 50,
            duration: 'ONCE',
            durationMonths: null,
            planIds: [],
            maxRedemptions: null,
            expiresAt: null,
            isActive: true,
          }),
        {
          tenantId: '99999999-9999-4999-8999-999999999999',
          action: 'billing.coupon.create',
          entity: 'Coupon',
          entityId: null,
        },
      ),
    ).rejects.toThrow();
    const r = await owner.query(
      'SELECT count(*)::int AS n FROM "Coupon" WHERE code = $1',
      ['ROLLBACK1'],
    );
    expect(r.rows[0].n).toBe(0);
  });
});

describe('billing.writes proofs / deposits / refunds', () => {
  let proofId = '';
  it('tenant submit (SYSTEM audit) + duplicate txn conflict', async () => {
    const { proof, invoiceNumber } = await sysWrite(
      'billing.proof-submit',
      (tx) =>
        submitProofRow(tx, TENANT, {
          invoiceId,
          methodId,
          amount: 1000,
          transactionId: 'TXN123',
        }),
      (r) => ({
        tenantId: TENANT,
        action: 'billing.proof.submit',
        entity: 'PaymentProof',
        entityId: r.proof.id,
        after: { invoiceNumber: r.invoiceNumber },
      }),
    );
    proofId = proof.id;
    expect(invoiceNumber).toBe('INV-2612-0001');
    expect(String(proof.amount)).toBe('1000');
    expect(proof.method).toEqual({ id: methodId, name: 'bKash', type: 'BKASH' });
    await expect(
      sysWrite(
        'billing.proof-submit',
        (tx) =>
          submitProofRow(tx, TENANT, {
            invoiceId,
            methodId,
            amount: 1000,
            transactionId: 'TXN123',
          }),
        {
          tenantId: TENANT,
          action: 'billing.proof.submit',
          entity: 'PaymentProof',
          entityId: null,
        },
      ),
    ).rejects.toThrow('already submitted');
  });

  it('reject claim once; second reject 409; method delete now blocked', async () => {
    const rejected = await write(
      (tx) => rejectProofRow(tx, proofId, 'blurry slip', OP),
      {
        tenantId: TENANT,
        action: 'billing.proof.reject',
        entity: 'PaymentProof',
        entityId: proofId,
        after: { reason: 'blurry slip' },
      },
    );
    expect(rejected.tenantName).toBe('ZAMMAM');
    await expect(
      write(
        (tx) => rejectProofRow(tx, proofId, 'again', OP),
        {
          tenantId: TENANT,
          action: 'billing.proof.reject',
          entity: 'PaymentProof',
          entityId: proofId,
        },
      ),
    ).rejects.toThrow('already reviewed');
    await expect(
      write(
        (tx) => deletePaymentMethod(tx, methodId),
        {
          action: 'billing.method.delete',
          entity: 'PaymentMethod',
          entityId: methodId,
        },
      ),
    ).rejects.toThrow('deactivate it instead');
  });

  it('deposit request + reject; refund exact compare + reject', async () => {
    const deposit = await sysWrite(
      'billing.deposit-request',
      (tx) => requestDepositRow(tx, TENANT, { amount: 2000.005, methodId }),
      (d) => ({
        tenantId: TENANT,
        action: 'billing.deposit.requested',
        entity: 'PrepaidDeposit',
        entityId: d.id,
      }),
    );
    expect(String(deposit.amount)).toBe('2000.01');
    const decided = await write(
      (tx) => rejectDepositRow(tx, deposit.id, OP, 'no proof'),
      {
        tenantId: TENANT,
        action: 'billing.deposit.rejected',
        entity: 'PrepaidDeposit',
        entityId: deposit.id,
      },
    );
    expect(decided.status).toBe('REJECTED');
    expect(decided.creditNoteId).toBeNull();

    await expect(
      sysWrite(
        'billing.refund-request',
        (tx) =>
          requestRefundRow(tx, TENANT, {
            invoiceId,
            amount: 1000.01,
            reason: 'too much',
          }),
        {
          tenantId: TENANT,
          action: 'billing.refund.requested',
          entity: 'RefundRequest',
          entityId: null,
        },
      ),
    ).rejects.toThrow('cannot exceed the invoice total');
    const refund = await sysWrite(
      'billing.refund-request',
      (tx) =>
        requestRefundRow(tx, TENANT, {
          invoiceId,
          amount: 1000,
          reason: 'changed mind',
        }),
      (r) => ({
        tenantId: TENANT,
        action: 'billing.refund.requested',
        entity: 'RefundRequest',
        entityId: r.id,
      }),
    );
    const refundDecided = await write(
      (tx) => rejectRefundRow(tx, refund.id, OP, 'policy'),
      {
        tenantId: TENANT,
        action: 'billing.refund.rejected',
        entity: 'RefundRequest',
        entityId: refund.id,
      },
    );
    expect(refundDecided.status).toBe('REJECTED');
  });
});

describe('billing.writes quotes + grants', () => {
  it('quote create picks latest version, send, decline; expire claim', async () => {
    const quote = await write(
      (tx) => createQuoteRow(tx, TENANT, { planId: 'plan-1' }, OP),
      (q) => ({
        tenantId: TENANT,
        action: 'billing.quote.created',
        entity: 'Quote',
        entityId: q.id,
      }),
    );
    expect(quote.planVersionId).toBe('pv-2');
    expect(quote.status).toBe('DRAFT');
    const sent = await write(
      (tx) => sendQuoteRow(tx, quote.id),
      {
        tenantId: TENANT,
        action: 'billing.quote.sent',
        entity: 'Quote',
        entityId: quote.id,
      },
    );
    expect(sent.status).toBe('SENT');
    const declined = await write(
      (tx) => declineQuoteRow(tx, quote.id, 'too dear'),
      {
        tenantId: TENANT,
        action: 'billing.quote.declined',
        entity: 'Quote',
        entityId: quote.id,
      },
    );
    expect(declined.status).toBe('DECLINED');

    const stale = await write(
      (tx) =>
        createQuoteRow(tx, TENANT, { planId: 'plan-1', validDays: 1 }, OP),
      (q) => ({
        tenantId: TENANT,
        action: 'billing.quote.created',
        entity: 'Quote',
        entityId: q.id,
      }),
    );
    await write(
      (tx) => sendQuoteRow(tx, stale.id),
      {
        tenantId: TENANT,
        action: 'billing.quote.sent',
        entity: 'Quote',
        entityId: stale.id,
      },
    );
    const future = new Date(Date.now() + 2 * 86_400_000);
    const due = await db.withPlatform(
      mintSystemContext({
        job: 'billing.quote-expire-list',
        purpose: 'billing.read' as PlatformPurpose,
        operationClass: 'read',
      }),
      (tx) => listDueQuoteIds(tx, future),
    );
    expect(due.map((d) => d.id)).toContain(stale.id);
    const expired = await sysWrite(
      'billing.quote-expire',
      (tx) => expireQuoteRow(tx, stale.id, future),
      {
        tenantId: TENANT,
        action: 'billing.quote.expired',
        entity: 'Quote',
        entityId: stale.id,
      },
    );
    expect(expired.status).toBe('EXPIRED');
  });

  it('grant reactivates revoked * keeping held money; revoke; disable', async () => {
    const grant = await write(
      (tx) => grantPostpaidRow(tx, TENANT, '*', OP, 'trusted again'),
      {
        tenantId: TENANT,
        action: 'billing.postpaid.granted',
        entity: 'PostpaidGrant',
        entityId: 'grant-star',
      },
    );
    expect(grant.revokedAt).toBeNull();
    expect(String(grant.depositHeldAmount)).toBe('900');
    await expect(
      write(
        (tx) => grantPostpaidRow(tx, TENANT, '*', OP, undefined),
        {
          tenantId: TENANT,
          action: 'billing.postpaid.granted',
          entity: 'PostpaidGrant',
          entityId: 'grant-star',
        },
      ),
    ).rejects.toThrow('already has an active postpaid grant');
    const disabled = await write(
      (tx) => disableTrustedRow(tx, TENANT, OP),
      {
        tenantId: TENANT,
        action: 'billing.trusted_postpaid.disabled',
        entity: 'PostpaidGrant',
        entityId: 'grant-star',
      },
    );
    expect(disabled.revokedAt).toBeInstanceOf(Date);
    expect(String(disabled.depositHeldAmount)).toBe('900');
    await expect(
      write(
        (tx) => revokePostpaidRow(tx, TENANT, '*', OP),
        {
          tenantId: TENANT,
          action: 'billing.postpaid.revoked',
          entity: 'PostpaidGrant',
          entityId: 'grant-star',
        },
      ),
    ).rejects.toThrow('No active postpaid grant');
  });

  it('audit trail: one row per successful write, SYSTEM for tenant surfaces', async () => {
    const actions = await auditActions();
    expect(actions).toContain('billing.proof.submit:SYSTEM');
    expect(actions).toContain('billing.proof.reject:PLATFORM');
    expect(actions).toContain('billing.deposit.requested:SYSTEM');
    expect(actions.filter((a) => a.startsWith('billing.coupon.create'))).toHaveLength(1);
  });

  it('secret isolation: platform_app cannot read PlatformUser', async () => {
    const app = new Client({ connectionString: golden.appUrl });
    await app.connect();
    await expect(
      app.query('SELECT "passwordHash" FROM "PlatformUser"'),
    ).rejects.toThrow(/permission denied/);
    await app.end();
  });
});
