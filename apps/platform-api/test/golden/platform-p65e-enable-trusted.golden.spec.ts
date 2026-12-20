/**
 * Golden, Packet65 batch E platform billing: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet64-E deepened createCreditNote APPLIED.
 * BillingModeService.enableTrusted (P6-A whole-op) still read
 * the '*' grant unlocked full-width (grantedById/reason/
 * revokedById selected only for JS fallbacks) after the
 * per-tenant advisory lock, and the D1 audit recomputed
 * Number(moneyText(initialDeposit)) in the service with
 * depositDue as a JS number. Packet65-E deepens it into a
 * billing.money whole-op (mirror of Packet63/64-E): grant row
 * FOR UPDATE with narrowed columns (id/held/peak ::text;
 * grantedById/reason fallbacks are COALESCE in the UPDATE),
 * tenant existence read stays unlocked id-only (locking
 * tenant first would invert approveProof invoice->tenant
 * lock order). Exact bignumber initialDeposit/depositDue
 * texts rounded ONCE HALF_UP 2dp shared by grant peak /
 * deposit invoice row and audit after in-tx fail-closed.
 * No idempotency invented: concurrent enables serialise on
 * the advisory + grant locks and the second invoices nothing
 * (unpaid covers the estimate), as before. Existing
 * 'billing.money' closure/purpose, flag OFF in production
 * (ON in golden only), no registry/env change. Prisma leg
 * byte-identical. Money never dual-executes in shadow
 * (single SQL leg here, Prisma forbidden). Leads claim legs
 * untouched (leads audit-null golden re-run separately).
 */
// @ts-nocheck
process.env.TZ = 'UTC';
jest.mock('nodemailer', () => ({ __esModule: true, default: {} }), {
  virtual: true,
});
jest.mock('pdfkit', () => ({ __esModule: true, default: class {} }), {
  virtual: true,
});
import { Client } from 'pg';
import {
  ClosureFlagsService,
  PlatformDatabaseService,
  mintOperatorContext,
} from '../../src/database';
import { BillingModeService } from '../../src/billing/billing-mode.service';
import { enableTrustedWholeOpRow } from '../../src/billing/billing.money.drizzle';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const ACTOR = { id: '11111111-1111-4111-8111-111111111165', role: 'BILLING' };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL);
CREATE TABLE "PostpaidGrant" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  metric TEXT NOT NULL, "grantedById" TEXT, reason TEXT,
  "revokedAt" TIMESTAMP(3), "revokedById" TEXT,
  "depositHeldAmount" NUMERIC(12,2) NOT NULL DEFAULT 0,
  "peakMonthlyAmount" NUMERIC(12,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("tenantId", metric));
CREATE TABLE "Invoice" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  "subscriptionId" TEXT, number TEXT NOT NULL UNIQUE,
  status "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
  subtotal NUMERIC(12,2) NOT NULL, discount NUMERIC(12,2) NOT NULL DEFAULT 0,
  tax NUMERIC(12,2) NOT NULL DEFAULT 0, total NUMERIC(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  "dueAt" TIMESTAMP(3), "paidAt" TIMESTAMP(3),
  "periodStart" TIMESTAMP(3), "periodEnd" TIMESTAMP(3),
  notes TEXT, kind "InvoiceKind" NOT NULL DEFAULT 'MANUAL',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "InvoiceLine" (
  id TEXT PRIMARY KEY, "invoiceId" TEXT NOT NULL REFERENCES "Invoice"(id),
  description TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 1,
  "unitPrice" NUMERIC(12,2) NOT NULL, amount NUMERIC(12,2) NOT NULL);
CREATE TABLE "Payment" (
  id TEXT PRIMARY KEY, "invoiceId" TEXT NOT NULL, amount NUMERIC(12,2) NOT NULL);
CREATE TABLE "CreditNote" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  amount NUMERIC(12,2) NOT NULL, currency TEXT NOT NULL DEFAULT 'BDT',
  reason TEXT NOT NULL, "appliedInvoiceId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "AuditLog" (
  id TEXT PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT, "tenantId" TEXT REFERENCES "Tenant"(id),
  action TEXT NOT NULL,
  entity TEXT NOT NULL, "entityId" TEXT, before JSONB, after JSONB,
  ip TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: GoldenDb;
let owner: Client;
let db: PlatformDatabaseService;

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
  return new BillingModeService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    undefined,
    db as never,
    flags(closures),
  );
}
async function grantFor(tenantId: string) {
  const rows = await owner.query(
    `SELECT id, "grantedById", reason, "revokedAt", "revokedById",
            "depositHeldAmount"::text AS held,
            "peakMonthlyAmount"::text AS peak
     FROM "PostpaidGrant" WHERE "tenantId"=$1 AND metric='*'`, [tenantId],
  );
  return rows.rows[0];
}
async function invoicesFor(tenantId: string) {
  const rows = await owner.query(
    `SELECT id, number, status::text AS status, total::text AS total, metadata
     FROM "Invoice" WHERE "tenantId"=$1 ORDER BY "createdAt", id`, [tenantId],
  );
  return rows.rows;
}
async function auditsFor(tenantId: string) {
  const rows = await owner.query(
    `SELECT "entityId", after FROM "AuditLog"
     WHERE action='billing.trusted_postpaid.enabled' AND "tenantId"=$1
     ORDER BY "createdAt", id`, [tenantId],
  );
  return rows.rows;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p65e-enable-trusted] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "Tenant" (id, name, slug) VALUES
       ('t1','TenantSecret65','t-one'), ('t2','TenantTwo65','t-two'),
       ('t3','TenantThree65','t-three'), ('t4','TenantFour65','t-four')`,
  );
  await owner.query(
    `INSERT INTO "PostpaidGrant"
       (id, "tenantId", metric, "grantedById", reason, "revokedAt",
        "revokedById", "depositHeldAmount", "peakMonthlyAmount")
     VALUES ('grant-t2','t2','*','op-old-65','old reason 65',
             CURRENT_TIMESTAMP,'op-revoker-65',100.00,500.00)`,
  );
  db = new PlatformDatabaseService({
    config: {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-platform-golden-packet65e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('enableTrusted whole-op (billing.money, flag ON in golden only)', () => {
  it('first enable: exact amount row=audit, grant peak + deposit invoice', async () => {
    const result = await service('billing.money').enableTrusted(
      't1', 900.5, ACTOR.id, 'trusted 65', ACTOR,
    );
    expect(result.depositDue).toBe(900.5);
    expect(result.invoice.total).toBe(900.5);
    expect(result.invoice.status).toBe('OPEN');
    expect(result.status).toMatchObject({
      enabled: true, depositHeld: 0, peakMonthly: 900.5,
      requiredDeposit: 900.5, unpaidDepositDue: 900.5, reason: 'trusted 65',
    });
    const grant = await grantFor('t1');
    expect(grant).toMatchObject({
      grantedById: ACTOR.id, reason: 'trusted 65',
      revokedAt: null, held: '0.00', peak: '900.50',
    });
    const invoices = await invoicesFor('t1');
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({ id: result.invoice.id, total: '900.50', status: 'OPEN' });
    expect(invoices[0].metadata.trustedDepositAmount).toBe(900.5);
    const audits = await auditsFor('t1');
    expect(audits).toHaveLength(1);
    expect(audits[0].entityId).toBe(grant.id);
    expect(audits[0].after).toEqual({
      initialDeposit: '900.50', depositDue: '900.50',
      invoiceId: result.invoice.id, reason: 'trusted 65',
    });
    expect(JSON.stringify(audits[0])).not.toContain('TenantSecret65');
  });

  it('re-enable same invoices nothing; higher invoices only the difference', async () => {
    const again = await service('billing.money').enableTrusted(
      't1', 900.5, ACTOR.id, undefined, ACTOR,
    );
    expect(again.depositDue).toBe(0);
    expect(again.invoice).toBeNull();
    expect(await invoicesFor('t1')).toHaveLength(1);

    const higher = await service('billing.money').enableTrusted(
      't1', 1200, ACTOR.id, undefined, ACTOR,
    );
    // 1200 - 0 held - 900.50 already invoiced-unpaid = 299.50.
    expect(higher.depositDue).toBe(299.5);
    expect(higher.status).toMatchObject({ peakMonthly: 1200, unpaidDepositDue: 1200 });
    expect(await invoicesFor('t1')).toHaveLength(2);
    expect((await grantFor('t1')).peak).toBe('1200.00');
    const audits = await auditsFor('t1');
    expect(audits).toHaveLength(3);
    expect(audits[1].after).toMatchObject({
      initialDeposit: '900.50', depositDue: '0.00', invoiceId: null,
    });
    expect(audits[2].after).toMatchObject({
      initialDeposit: '1200.00', depositDue: '299.50',
      invoiceId: higher.invoice.id,
    });
  });

  it('revoked grant reactivates: COALESCE keeps grantedBy/reason, peak floor holds', async () => {
    const result = await service('billing.money').enableTrusted(
      't2', 400, undefined, undefined, ACTOR,
    );
    // 400 estimate - 100 held - 0 unpaid = 300 due; peak stays 500.
    expect(result.depositDue).toBe(300);
    expect(result.status).toMatchObject({
      enabled: true, depositHeld: 100, peakMonthly: 500, unpaidDepositDue: 300,
    });
    expect(await grantFor('t2')).toMatchObject({
      id: 'grant-t2', grantedById: 'op-old-65', reason: 'old reason 65',
      revokedAt: null, revokedById: null, held: '100.00', peak: '500.00',
    });
    const audits = await auditsFor('t2');
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toEqual({
      initialDeposit: '400.00', depositDue: '300.00',
      invoiceId: result.invoice.id, reason: null,
    });
  });

  it('concurrent enables: serialised, one deposit invoice, exact audits', async () => {
    const [a, b] = await Promise.all([
      service('billing.money').enableTrusted('t3', 600, ACTOR.id, 'race 65', ACTOR),
      service('billing.money').enableTrusted('t3', 600, ACTOR.id, 'race 65', ACTOR),
    ]);
    expect([a.depositDue, b.depositDue].sort((x, y) => x - y)).toEqual([0, 600]);
    const invoices = await invoicesFor('t3');
    expect(invoices).toHaveLength(1);
    expect(invoices[0].total).toBe('600.00');
    expect((await grantFor('t3')).peak).toBe('600.00');
    const audits = await auditsFor('t3');
    expect(audits).toHaveLength(2);
    expect(audits.map((r) => r.after.depositDue).sort()).toEqual(['0.00', '600.00']);
    for (const audit of audits) {
      expect(audit.after.initialDeposit).toBe('600.00');
    }
  });

  it('validation, audit-failure rollback (D1 fail-closed), flag OFF stays Prisma', async () => {
    await expect(
      service('billing.money').enableTrusted('t-missing', 100, ACTOR.id, undefined, ACTOR),
    ).rejects.toThrow('Tenant not found');
    await expect(
      service('billing.money').enableTrusted('t4', -1, ACTOR.id, undefined, ACTOR),
    ).rejects.toThrow('Initial deposit must be a number of 0 or more');
    expect(await grantFor('t4')).toBeUndefined();
    expect(await auditsFor('t4')).toHaveLength(0);

    await expect(
      db.withPlatform(
        mintOperatorContext({
          operatorId: ACTOR.id,
          role: 'BILLING',
          purpose: 'billing.money',
          operationClass: 'money',
        }),
        (tx) => enableTrustedWholeOpRow(tx, {
          tenantId: 't4', initialDeposit: 250, actorId: ACTOR.id,
        }),
        {
          audit: {
            tenantId: 'tenant-missing',
            action: 'billing.trusted_postpaid.enabled',
            entity: 'PostpaidGrant',
            entityId: 'grant-audit-fail-65',
          },
        },
      ),
    ).rejects.toThrow();
    expect(await grantFor('t4')).toBeUndefined();
    expect(await invoicesFor('t4')).toHaveLength(0);
    expect(await auditsFor('t4')).toHaveLength(0);

    await expect(
      service('').enableTrusted('t4', 100, ACTOR.id, undefined, ACTOR),
    ).rejects.toThrow(/Prisma touched/);
    expect(await grantFor('t4')).toBeUndefined();
  });
});
