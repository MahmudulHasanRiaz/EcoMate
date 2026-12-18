/**
 * Golden, Packet63 batch E platform billing: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet62-E deepened RefundService.review APPROVED.
 * The next unlocked read-then-write billing money leaf was
 * BillingService.createCreditNote OPEN branch
 * (createOpenCreditNoteRow): an unlocked tenant existence read
 * then open-credit mint, and the D1 audit carried
 * String(dto.amount) ('10.5' for a '10.50' row) with no
 * currency. Packet63-E deepens it into a billing.money
 * whole-op (mirror of Packet61-E approveDeposit / Packet62-E
 * approveRefund, the other open-credit mints): tenant row
 * FOR UPDATE with narrowed columns (id/name/slug only, never
 * status), exact bignumber amountText rounded ONCE HALF_UP
 * 2dp shared by minted note row and audit after in-tx
 * fail-closed, currency normalised once. No idempotency
 * invented: concurrent open mints both land, serialised by
 * the tenant lock, as Prisma minted both. Existing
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
import { BillingService } from '../../src/billing/billing.service';
import { createOpenCreditNoteWholeOpRow } from '../../src/billing/billing.money.drizzle';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const ACTOR = { id: '11111111-1111-4111-8111-111111111163', role: 'BILLING' };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE');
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
    {} as never, {} as never, {} as never, {} as never, {} as never,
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

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p63e-open-credit-note] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "Tenant" (id, name, slug) VALUES ('t1','TenantSecret63','t-one')`,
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
      applicationName: 'ecomate-platform-golden-packet63e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('createCreditNote OPEN whole-op (billing.money, flag ON in golden only)', () => {
  it('open mint: exact amount row=audit, currency normalised, one audit, tenant shape', async () => {
    const note = await service('billing.money').createCreditNote(
      { tenantId: 't1', amount: 10.5, currency: 'bdt', reason: '  goodwill 63  ' },
      ACTOR.id,
      ACTOR,
    );
    expect(String(note.amount)).toBe('10.5');
    expect(note.currency).toBe('BDT');
    expect(note.tenant).toEqual({ id: 't1', name: 'TenantSecret63', slug: 't-one' });
    expect(note.appliedInvoice).toBeNull();
    const notes = await notesFor('goodwill 63');
    expect(notes).toEqual([{
      id: note.id, tenantId: 't1', amount: '10.50', currency: 'BDT',
      reason: 'goodwill 63', appliedInvoiceId: null,
    }]);
    const audits = await auditsFor(note.id);
    expect(audits).toHaveLength(1);
    expect(audits[0].tenantId).toBe('t1');
    expect(audits[0].after).toEqual({
      amount: '10.50', currency: 'BDT', appliedInvoiceId: null,
      purchaseApplied: null, zeroTotalActivated: false, reactivated: false,
    });
    expect(JSON.stringify(audits[0])).not.toContain('TenantSecret63');
  });

  it('missing tenant: 404, no mint, no audit', async () => {
    const before = await owner.query('SELECT count(*)::int AS c FROM "CreditNote"');
    await expect(
      service('billing.money').createCreditNote(
        { tenantId: 't-missing', amount: 5, reason: 'missing tenant 63' },
        ACTOR.id,
        ACTOR,
      ),
    ).rejects.toThrow('Tenant not found');
    expect(await notesFor('missing tenant 63')).toHaveLength(0);
    const after = await owner.query('SELECT count(*)::int AS c FROM "CreditNote"');
    expect(after.rows[0].c).toBe(before.rows[0].c);
  });

  it('concurrent open mints: both land serialised, distinct notes, exact audits', async () => {
    const dto = { tenantId: 't1', amount: 99.99, reason: 'race mint 63' };
    const [a, b] = await Promise.all([
      service('billing.money').createCreditNote(dto, ACTOR.id, ACTOR),
      service('billing.money').createCreditNote(dto, ACTOR.id, ACTOR),
    ]);
    expect(a.id).not.toBe(b.id);
    const notes = await notesFor('race mint 63');
    expect(notes).toHaveLength(2);
    expect(notes.map((n) => n.amount)).toEqual(['99.99', '99.99']);
    for (const note of [a, b]) {
      const audits = await auditsFor(note.id);
      expect(audits).toHaveLength(1);
      expect(audits[0].after.amount).toBe('99.99');
      expect(audits[0].after.currency).toBe('BDT');
    }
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
        (tx) => createOpenCreditNoteWholeOpRow(tx, {
          tenantId: 't1', amount: 7.25, reason: 'audit fail 63',
        }),
        {
          audit: {
            tenantId: 'tenant-missing',
            action: 'billing.credit_note.create',
            entity: 'CreditNote',
            entityId: 'note-audit-fail-63',
          },
        },
      ),
    ).rejects.toThrow();
    expect(await notesFor('audit fail 63')).toHaveLength(0);
    expect(await auditsFor('note-audit-fail-63')).toHaveLength(0);

    await expect(
      service('').createCreditNote(
        { tenantId: 't1', amount: 1, reason: 'flag off 63' },
        ACTOR.id,
        ACTOR,
      ),
    ).rejects.toThrow(/Prisma touched/);
    expect(await notesFor('flag off 63')).toHaveLength(0);
  });
});
