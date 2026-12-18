/**
 * Golden, Packet64 batch E platform billing: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet63-E deepened createCreditNote OPEN branch.
 * The sibling APPLIED branch (createAppliedCreditNoteRow) still
 * read the invoice unlocked, then minted + settled (conditional
 * claim only), and the D1 audit carried String(dto.amount)
 * ('10.5' for a '10.50' row) with no currency. Packet64-E
 * deepens it into a billing.money whole-op (mirror of
 * Packet63-E): invoice row FOR UPDATE with narrowed columns
 * (invoiceEffectRow only, never total/metadata/notes) so
 * concurrent applied mints and approveProof serialise on the
 * same row and wasOpen/paid-effects transitioned is truthful;
 * tenant read stays unlocked narrowed (locking tenant first
 * would invert approveProof invoice->tenant lock order).
 * Exact bignumber amountText rounded ONCE HALF_UP 2dp shared
 * by minted note row and audit after in-tx fail-closed,
 * currency normalised once. No idempotency invented:
 * concurrent applied mints both land, serialised by the
 * invoice lock, as Prisma minted both. Existing
 * 'billing.money' closure/purpose, flag OFF in production
 * (ON in golden only), no registry/env change. Prisma leg
 * byte-identical. Money never dual-executes in shadow
 * (single SQL leg here, Prisma forbidden). Partial-cover
 * legs only here (invoice stays OPEN, no paid effects);
 * PAID settle/effects proof stays platform-p8a. Leads claim
 * legs untouched (leads audit-null golden re-run separately).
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
import { BillingService } from '../../src/billing/billing.service';
import { createAppliedCreditNoteWholeOpRow } from '../../src/billing/billing.money.drizzle';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const ACTOR = { id: '11111111-1111-4111-8111-111111111164', role: 'BILLING' };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE');
CREATE TABLE "Invoice" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  "subscriptionId" TEXT, number TEXT NOT NULL,
  status "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
  kind "InvoiceKind" NOT NULL DEFAULT 'MANUAL',
  total NUMERIC(12,2) NOT NULL, currency TEXT NOT NULL DEFAULT 'BDT',
  "paidAt" TIMESTAMP(3), "periodStart" TIMESTAMP(3), "periodEnd" TIMESTAMP(3),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb, notes TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Payment" (
  id TEXT PRIMARY KEY, "invoiceId" TEXT NOT NULL, amount NUMERIC(12,2) NOT NULL);
CREATE TABLE "CreditNote" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  amount NUMERIC(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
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
  return new BillingService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    {} as never, {} as never, {} as never, {} as never,
    { getSaasSmtp: () => ({}), getSaasSms: () => ({}) } as never,
    {} as never, {} as never, undefined,
    db as never,
    flags(closures),
  );
}
async function notesFor(reason: string) {
  const notes = await owner.query(
    `SELECT id, "tenantId", amount::text AS amount, currency, reason,
            "appliedInvoiceId"
     FROM "CreditNote" WHERE reason=$1 ORDER BY id`, [reason],
  );
  return notes.rows;
}
async function auditsFor(entityId: string) {
  const audits = await owner.query(
    `SELECT before, after, "tenantId" FROM "AuditLog"
     WHERE action='billing.credit_note.create' AND "entityId"=$1`,
    [entityId],
  );
  return audits.rows;
}
async function invoiceStatus(id: string) {
  const rows = await owner.query(
    'SELECT status::text AS status FROM "Invoice" WHERE id=$1', [id],
  );
  return rows.rows[0]?.status;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p64e-applied-credit-note] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "Tenant" (id, name, slug) VALUES
       ('t1','TenantSecret64','t-one'), ('t2','Other64','t-two')`,
  );
  await owner.query(
    `INSERT INTO "Invoice" (id, "tenantId", number, total, notes) VALUES
       ('inv1','t1','INV-64-1',100.00,'InvoiceSecret64'),
       ('inv2','t2','INV-64-2',100.00,NULL)`,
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
      applicationName: 'ecomate-platform-golden-packet64e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('createCreditNote APPLIED whole-op (billing.money, flag ON in golden only)', () => {
  it('partial applied mint: exact amount row=audit, currency normalised, invoice stays OPEN', async () => {
    const note = await service('billing.money').createCreditNote(
      { tenantId: 't1', amount: 10.5, currency: 'bdt', reason: '  applied 64  ', appliedInvoiceId: 'inv1' },
      ACTOR.id,
      ACTOR,
    );
    expect(String(note.amount)).toBe('10.5');
    expect(note.currency).toBe('BDT');
    expect(note.tenant).toEqual({ id: 't1', name: 'TenantSecret64', slug: 't-one' });
    expect(note.appliedInvoice).toEqual({ id: 'inv1', number: 'INV-64-1' });
    expect(await notesFor('applied 64')).toEqual([{
      id: note.id, tenantId: 't1', amount: '10.50', currency: 'BDT',
      reason: 'applied 64', appliedInvoiceId: 'inv1',
    }]);
    const audits = await auditsFor(note.id);
    expect(audits).toHaveLength(1);
    expect(audits[0].tenantId).toBe('t1');
    expect(audits[0].after).toEqual({
      amount: '10.50', currency: 'BDT', appliedInvoiceId: 'inv1',
      purchaseApplied: null, zeroTotalActivated: false, reactivated: false,
    });
    expect(JSON.stringify(audits[0])).not.toContain('TenantSecret64');
    expect(JSON.stringify(audits[0])).not.toContain('InvoiceSecret64');
    expect(await invoiceStatus('inv1')).toBe('OPEN');
  });

  it('validation order: tenant 404, invoice 404, mismatch 400 — no mint, no audit', async () => {
    const before = await owner.query('SELECT count(*)::int AS c FROM "CreditNote"');
    await expect(
      service('billing.money').createCreditNote(
        { tenantId: 't-missing', amount: 5, reason: 'bad tenant 64', appliedInvoiceId: 'inv1' },
        ACTOR.id, ACTOR,
      ),
    ).rejects.toThrow('Tenant not found');
    await expect(
      service('billing.money').createCreditNote(
        { tenantId: 't1', amount: 5, reason: 'bad invoice 64', appliedInvoiceId: 'inv-missing' },
        ACTOR.id, ACTOR,
      ),
    ).rejects.toThrow('Invoice not found');
    await expect(
      service('billing.money').createCreditNote(
        { tenantId: 't1', amount: 5, reason: 'mismatch 64', appliedInvoiceId: 'inv2' },
        ACTOR.id, ACTOR,
      ),
    ).rejects.toThrow('The invoice does not belong to this tenant');
    for (const reason of ['bad tenant 64', 'bad invoice 64', 'mismatch 64']) {
      expect(await notesFor(reason)).toHaveLength(0);
    }
    const after = await owner.query('SELECT count(*)::int AS c FROM "CreditNote"');
    expect(after.rows[0].c).toBe(before.rows[0].c);
  });

  it('concurrent applied mints: both land serialised on invoice lock, exact audits', async () => {
    const dto = { tenantId: 't1', amount: 20.25, reason: 'race applied 64', appliedInvoiceId: 'inv1' };
    const [a, b] = await Promise.all([
      service('billing.money').createCreditNote(dto, ACTOR.id, ACTOR),
      service('billing.money').createCreditNote(dto, ACTOR.id, ACTOR),
    ]);
    expect(a.id).not.toBe(b.id);
    const notes = await notesFor('race applied 64');
    expect(notes).toHaveLength(2);
    expect(notes.map((n) => n.amount)).toEqual(['20.25', '20.25']);
    for (const note of [a, b]) {
      const audits = await auditsFor(note.id);
      expect(audits).toHaveLength(1);
      expect(audits[0].after.amount).toBe('20.25');
      expect(audits[0].after.currency).toBe('BDT');
      expect(audits[0].after.appliedInvoiceId).toBe('inv1');
    }
    // 10.50 + 20.25 + 20.25 = 51.00 < 100.00 total: still OPEN.
    expect(await invoiceStatus('inv1')).toBe('OPEN');
  });

  it('audit failure rolls mint back (D1 fail-closed); flag OFF stays Prisma', async () => {
    await expect(
      db.withPlatform(
        mintOperatorContext({
          operatorId: ACTOR.id,
          role: 'BILLING',
          purpose: 'billing.money',
          operationClass: 'money',
        }),
        (tx) => createAppliedCreditNoteWholeOpRow(tx, {
          tenantId: 't1', amount: 7.25, reason: 'audit fail 64', appliedInvoiceId: 'inv1',
        }, { email: {}, sms: {} } as never),
        {
          audit: {
            tenantId: 'tenant-missing',
            action: 'billing.credit_note.create',
            entity: 'CreditNote',
            entityId: 'note-audit-fail-64',
          },
        },
      ),
    ).rejects.toThrow();
    expect(await notesFor('audit fail 64')).toHaveLength(0);
    expect(await auditsFor('note-audit-fail-64')).toHaveLength(0);

    await expect(
      service('').createCreditNote(
        { tenantId: 't1', amount: 1, reason: 'flag off 64', appliedInvoiceId: 'inv1' },
        ACTOR.id,
        ACTOR,
      ),
    ).rejects.toThrow(/Prisma touched/);
    expect(await notesFor('flag off 64')).toHaveLength(0);
  });
});
