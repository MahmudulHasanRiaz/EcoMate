/**
 * Golden, Packet62 batch E platform billing: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet61-E deepened DepositService.review APPROVED.
 * The next unlocked read-then-write billing leaf was its mirror
 * RefundService.review APPROVED branch (approveRefundRow): an
 * unlocked pre-read supplied the status/amount, then a
 * conditional PENDING claim + open-credit mint ran, and the D1
 * audit carried Number(request.amount) float with no
 * before/status/currency. Packet62-E deepens it into a
 * billing.money whole-op (mirror of Packet61-E approveDeposit /
 * Packet58-E rejectRefund): refund row FOR UPDATE with narrowed
 * columns (never reason/subscriptionId/invoiceId/
 * rejectionReason in the locked read), PENDING conditional
 * claim kept, exact bignumber amountText from the locked row
 * shared by refund row, minted credit note and audit
 * before/after in-tx fail-closed. Existing 'billing.money'
 * closure/purpose (BILLING actor, the review guard role), flag
 * OFF in production (ON in golden only), no registry/env
 * change. Prisma leg byte-identical. Money never dual-executes
 * in shadow (single SQL leg here, Prisma forbidden). Leads
 * claim legs untouched (leads audit-null golden re-run
 * separately).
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
import { RefundService } from '../../src/billing/refunds.service';
import { approveRefundWholeOpRow } from '../../src/billing/billing.money.drizzle';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const ACTOR = { id: '11111111-1111-4111-8111-111111111162', role: 'BILLING' };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TABLE "Tenant" (id TEXT PRIMARY KEY);
CREATE TABLE "RefundRequest" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  "subscriptionId" TEXT, "invoiceId" TEXT,
  amount NUMERIC(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  "reviewedById" TEXT, "rejectionReason" TEXT,
  "decidedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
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
  return new RefundService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    { getBillingSettings: () => ({}) } as never,
    db as never,
    flags(closures),
  );
}
async function seedRefund(id: string, status = 'PENDING', amount = '2500.01') {
  await owner.query(
    `INSERT INTO "RefundRequest" (id, "tenantId", "subscriptionId",
       "invoiceId", amount, reason, status)
     VALUES ($1,'t1','sub-1','inv-1',$2::numeric,'REASON-SECRET-62',$3)`,
    [id, amount, status],
  );
}
async function state(id: string) {
  const requests = await owner.query(
    `SELECT status, "reviewedById", amount::text AS amount
     FROM "RefundRequest" WHERE id=$1`, [id],
  );
  const notes = await owner.query(
    `SELECT id, amount::text AS amount, currency, reason,
            "appliedInvoiceId"
     FROM "CreditNote" WHERE reason=$1`,
    [`Refund approved (request ${id})`],
  );
  const audits = await owner.query(
    `SELECT before, after, "tenantId" FROM "AuditLog"
     WHERE action='billing.refund.approved' AND "entityId"=$1`, [id],
  );
  return { requests: requests.rows, notes: notes.rows, audits: audits.rows };
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p62e-approve-refund] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(`INSERT INTO "Tenant" (id) VALUES ('t1')`);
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
      applicationName: 'ecomate-platform-golden-packet62e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('refund review APPROVED whole-op (billing.money, flag ON in golden only)', () => {
  it('pending: APPROVED + open credit minted, one audit, exact amount row=note=audit, no secret', async () => {
    await seedRefund('ref-1');
    const result = await service('billing.money').review(
      'ref-1', 'APPROVED', ACTOR.id, undefined, ACTOR,
    );
    expect(result.request.status).toBe('APPROVED');
    expect(String(result.request.amount)).toBe('2500.01');
    expect(result.creditNote).not.toBeNull();
    expect(String(result.creditNote.amount)).toBe('2500.01');
    const { requests, notes, audits } = await state('ref-1');
    expect(requests).toEqual([{
      status: 'APPROVED', reviewedById: ACTOR.id, amount: '2500.01',
    }]);
    expect(notes).toEqual([{
      id: result.creditNote.id, amount: '2500.01', currency: 'BDT',
      reason: 'Refund approved (request ref-1)', appliedInvoiceId: null,
    }]);
    expect(audits).toHaveLength(1);
    expect(audits[0].tenantId).toBe('t1');
    expect(audits[0].before).toEqual({
      status: 'PENDING', amount: '2500.01', currency: 'BDT',
    });
    expect(audits[0].after).toEqual({
      status: 'APPROVED', amount: '2500.01', currency: 'BDT',
      creditNoteId: result.creditNote.id,
    });
    expect(JSON.stringify(audits[0])).not.toContain('REASON-SECRET-62');
  });

  it('already rejected: 409, row unmoved, no mint, no audit; missing 404', async () => {
    await seedRefund('ref-rejected', 'REJECTED');
    await expect(
      service('billing.money').review(
        'ref-rejected', 'APPROVED', ACTOR.id, undefined, ACTOR,
      ),
    ).rejects.toThrow('This refund request has already been decided');
    await expect(
      service('billing.money').review(
        'ref-missing', 'APPROVED', ACTOR.id, undefined, ACTOR,
      ),
    ).rejects.toThrow('Refund request not found');
    const { requests, notes, audits } = await state('ref-rejected');
    expect(requests[0].status).toBe('REJECTED');
    expect(notes).toHaveLength(0);
    expect(audits).toHaveLength(0);
    expect((await state('ref-missing')).audits).toHaveLength(0);
  });

  it('concurrent double approve: exactly one wins, loser 409, one note, one audit', async () => {
    await seedRefund('ref-race', 'PENDING', '99.99');
    const settled = await Promise.allSettled([
      service('billing.money').review('ref-race', 'APPROVED', ACTOR.id, undefined, ACTOR),
      service('billing.money').review('ref-race', 'APPROVED', ACTOR.id, undefined, ACTOR),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const lost = settled.filter((s) => s.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(String((lost[0] as PromiseRejectedResult).reason)).toContain(
      'already been decided',
    );
    const { requests, notes, audits } = await state('ref-race');
    expect(requests[0].status).toBe('APPROVED');
    expect(notes).toHaveLength(1);
    expect(notes[0].amount).toBe('99.99');
    expect(audits).toHaveLength(1);
    expect(audits[0].after.amount).toBe('99.99');
    expect(audits[0].after.creditNoteId).toBe(notes[0].id);
  });

  it('audit failure rolls approve + mint back (D1 fail-closed); flag OFF stays Prisma', async () => {
    await seedRefund('ref-audit-fail', 'PENDING', '10.00');
    await expect(
      db.withPlatform(
        mintOperatorContext({
          operatorId: ACTOR.id,
          role: 'BILLING',
          purpose: 'billing.money',
          operationClass: 'money',
        }),
        (tx) => approveRefundWholeOpRow(tx, 'ref-audit-fail', ACTOR.id),
        {
          audit: {
            tenantId: 'tenant-missing',
            action: 'billing.refund.approved',
            entity: 'RefundRequest',
            entityId: 'ref-audit-fail',
          },
        },
      ),
    ).rejects.toThrow();
    const failed = await state('ref-audit-fail');
    expect(failed.requests[0].status).toBe('PENDING');
    expect(failed.notes).toHaveLength(0);
    expect(failed.audits).toHaveLength(0);

    await expect(
      service('').review('ref-audit-fail', 'APPROVED', ACTOR.id, undefined, ACTOR),
    ).rejects.toThrow(/Prisma touched/);
    expect((await state('ref-audit-fail')).requests[0].status).toBe('PENDING');
  });
});
