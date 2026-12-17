/**
 * Golden, Packet48 batch E platform residue: billing caller-tx
 * leaf whole-op deepening. Real embedded PostgreSQL, no mocks
 * for DB legs.
 *
 * Census: every billing caller-tx primitive was promoted to a
 * standalone whole-op in Packets 42-47E (settleInvoice,
 * applyOpenCredit, applyPaidDeposit, recordRedemption,
 * applyOneTimePurchaseEffect, applyPaidInvoiceEffects) or
 * Packet32-D (createInvoice/applyDiscount standalone). The last
 * remaining primitive is nextInvoiceNumber (pricing/provisioning/
 * tenants/offers caller txs; SQL form is an in-closure step,
 * never split-tx). Packet48-E deepens that leaf inside every SQL
 * whole-op that numbers an invoice: a per-month
 * pg_advisory_xact_lock (held to COMMIT) serialises numbering so
 * concurrent standalone createInvoice whole-ops get consecutive
 * numbers instead of one unique-constraint P2002 (Prisma raced
 * count+probe; stronger, same numbers otherwise). Existing
 * 'billing.money' closure/purpose, flag OFF in production, no
 * registry key/env change. D1 audit descriptor in-tx fail-closed
 * (create/discount failures roll back, no AuditLog row), exact
 * bignumber HALF_UP 2dp rounding-once, tenant secret column
 * never selected. Caller-tx Prisma legs byte-identical. Leads
 * claim legs untouched (packet41e audit-null re-run separately).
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
import { InvoiceService } from '../../src/billing/invoice.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const OP = '22222222-2222-4222-8222-222222222222';
const ACTOR = { id: OP, role: 'BILLING' };
const SECRET = 'packet48e-secret-sentinel';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  "secretToken" TEXT);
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
CREATE TABLE "InvoiceLine" (
  id TEXT PRIMARY KEY, "invoiceId" TEXT NOT NULL,
  description TEXT NOT NULL, quantity INTEGER NOT NULL,
  "unitPrice" DECIMAL(12,2) NOT NULL, amount DECIMAL(12,2) NOT NULL);
CREATE TABLE "Payment" (
  id TEXT PRIMARY KEY, "invoiceId" TEXT NOT NULL,
  amount DECIMAL(12,2) NOT NULL);
CREATE TABLE "CreditNote" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  amount DECIMAL(12,2) NOT NULL, currency TEXT NOT NULL DEFAULT 'BDT',
  reason TEXT NOT NULL, "appliedInvoiceId" TEXT,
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
const uid = (p: string) => `${p}-48e-${++seq}`;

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
  return new InvoiceService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    { getTax: () => ({ ratePercent: 15, label: 'VAT', inclusive: false }) } as never,
    db as never,
    flags(closures),
  );
}
async function seedTenant() {
  const id = uid('tenant');
  await owner.query(
    `INSERT INTO "Tenant" (id,name,slug,"secretToken") VALUES ($1,$2,$3,$4)`,
    [id, id, id, SECRET],
  );
  return id;
}
async function auditRows(entityId: string) {
  const { rows } = await owner.query(
    `SELECT "actorType","actorId","tenantId",action,before,after
     FROM "AuditLog" WHERE "entityId"=$1 ORDER BY "createdAt", ctid`,
    [entityId],
  );
  return rows;
}
async function invoiceCount() {
  const { rows } = await owner.query(
    `SELECT count(*)::int AS n FROM "Invoice"`,
  );
  return rows[0].n as number;
}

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
      lockTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-platform-golden-packet48e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('nextInvoiceNumber serialised whole-op (billing.money, flag ON in golden only)', () => {
  it('concurrent standalone createInvoice: consecutive numbers, exact money, one audit each, no secret', async () => {
    const tenantId = await seedTenant();
    const svc = service('billing.money');
    const input = {
      tenantId,
      lines: [{ description: 'Exact leg', quantity: 3, unitPrice: 33.335 }],
    };
    const [a, b] = await Promise.all([
      svc.createInvoice(input, OP, undefined, { actor: ACTOR }),
      svc.createInvoice(input, OP, undefined, { actor: ACTOR }),
    ]);
    const numbers = [a.number, b.number].sort();
    expect(numbers[0]).toMatch(/^INV-\d{4}-\d{4}$/);
    expect(numbers[1].slice(0, 9)).toBe(numbers[0].slice(0, 9));
    expect(Number(numbers[1].slice(9)) - Number(numbers[0].slice(9))).toBe(1);
    // Exact: unit 33.335 -> 33.34 once, amount 100.02, tax 15% of
    // 100.02 = 15.003 -> 15.00 once, total 115.02 (invalid-input
    // 3dp DTO divergence class, pinned).
    for (const inv of [a, b]) {
      expect(inv.status).toBe('OPEN');
      expect(Number(inv.subtotal)).toBe(100.02);
      expect(Number(inv.tax)).toBe(15);
      expect(inv.total).toBe(115.02);
      expect(Number(inv.lines[0].unitPrice)).toBe(33.34);
      expect(Number(inv.lines[0].amount)).toBe(100.02);
      expect(JSON.stringify(inv)).not.toContain(SECRET);
      const audits = await auditRows(inv.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: 'billing.invoice.create',
        actorType: 'PLATFORM',
        actorId: OP,
        tenantId,
        after: { number: inv.number, total: 115.02, status: 'OPEN' },
      });
      expect(JSON.stringify(audits)).not.toContain(SECRET);
    }
  });

  it('open credit settles at creation: split remainder, PAID, audit in-tx', async () => {
    const tenantId = await seedTenant();
    await owner.query(
      `INSERT INTO "CreditNote" (id,"tenantId",amount,reason)
       VALUES ($1,$2,150,'seed')`,
      [uid('note'), tenantId],
    );
    const inv = await service('billing.money').createInvoice(
      {
        tenantId,
        taxRatePercent: 0,
        lines: [{ description: 'Covered', quantity: 1, unitPrice: 100 }],
      },
      OP,
      undefined,
      { actor: ACTOR },
    );
    expect(inv.status).toBe('PAID');
    // Prisma parity: balance sums the full applied note (150),
    // remainder split back as a fresh open note below.
    expect(inv.creditAmount).toBe(150);
    expect(inv.remaining).toBe(0);
    const notes = await owner.query(
      `SELECT amount::text AS amount, "appliedInvoiceId" AS applied
       FROM "CreditNote" WHERE "tenantId"=$1 ORDER BY "createdAt", ctid`,
      [tenantId],
    );
    expect(notes.rows).toEqual([
      { amount: '150.00', applied: inv.id },
      { amount: '50.00', applied: null },
    ]);
    expect(await auditRows(inv.id)).toHaveLength(1);
  });

  it('applyDiscount standalone: exact discount/tax/total + audit; PAID refusal rolls back', async () => {
    const tenantId = await seedTenant();
    const svc = service('billing.money');
    const inv = await svc.createInvoice(
      {
        tenantId,
        lines: [{ description: 'Discount leg', quantity: 1, unitPrice: 200 }],
      },
      OP,
      undefined,
      { actor: ACTOR },
    );
    const updated = await svc.applyDiscount(inv.id, 10.005, OP, undefined, {
      actor: ACTOR,
    });
    // Exact: discount 10.005 -> 10.01 once, taxable 189.99,
    // tax 28.4985 -> 28.50 once, total 218.49.
    expect(Number(updated.discount)).toBe(10.01);
    expect(Number(updated.tax)).toBe(28.5);
    expect(Number(updated.total)).toBe(218.49);
    const audits = await auditRows(inv.id);
    expect(audits).toHaveLength(2);
    expect(audits[1]).toMatchObject({
      action: 'billing.invoice.discount',
      before: { discount: 0, total: 230 },
      after: { discount: 10.01, total: 218.49 },
    });

    await owner.query(
      `UPDATE "Invoice" SET status='PAID' WHERE id=$1`,
      [inv.id],
    );
    await expect(
      svc.applyDiscount(inv.id, 5, OP, undefined, { actor: ACTOR }),
    ).rejects.toThrow('Discounts apply only to OPEN invoices');
    expect(await auditRows(inv.id)).toHaveLength(2);
    const row = await owner.query(
      `SELECT discount::text AS discount, total::text AS total
       FROM "Invoice" WHERE id=$1`,
      [inv.id],
    );
    expect(row.rows).toEqual([{ discount: '10.01', total: '218.49' }]);
  });

  it('missing tenant create rolls back: no invoice, no audit', async () => {
    const before = await invoiceCount();
    await expect(
      service('billing.money').createInvoice(
        {
          tenantId: 'tenant-missing-48e',
          lines: [{ description: 'x', quantity: 1, unitPrice: 10 }],
        },
        OP,
        undefined,
        { actor: ACTOR },
      ),
    ).rejects.toThrow('Tenant not found');
    expect(await invoiceCount()).toBe(before);
    const audits = await owner.query(
      `SELECT count(*)::int AS n FROM "AuditLog"
       WHERE "tenantId"='tenant-missing-48e'`,
    );
    expect(audits.rows[0].n).toBe(0);
  });

  it('no identity / flag OFF stays Prisma, state unmoved', async () => {
    const tenantId = await seedTenant();
    const before = await invoiceCount();
    const input = {
      tenantId,
      lines: [{ description: 'x', quantity: 1, unitPrice: 10 }],
    };
    await expect(
      service('billing.money').createInvoice(input, OP),
    ).rejects.toThrow(/Prisma touched/);
    await expect(
      service('').createInvoice(input, OP, undefined, { actor: ACTOR }),
    ).rejects.toThrow(/Prisma touched/);
    expect(await invoiceCount()).toBe(before);
  });
});
