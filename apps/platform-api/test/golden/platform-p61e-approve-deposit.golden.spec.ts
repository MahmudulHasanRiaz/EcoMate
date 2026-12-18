/**
 * Golden, Packet61 batch E platform billing: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet60-E deepened BillingModeService.grant. The
 * next unlocked read-then-write billing leaf was
 * DepositService.review APPROVED branch (approveDepositRow):
 * an unlocked pre-read supplied the status/amount, then a
 * conditional PENDING claim + open-credit mint ran, and the D1
 * audit carried Number(deposit.amount) float with no
 * before/status/currency. Packet61-E deepens it into a
 * billing.money whole-op (mirror of Packet57-E rejectDeposit):
 * deposit row FOR UPDATE with narrowed columns (never
 * transactionId/methodId/creditNoteId/rejectionReason in the
 * locked read), PENDING conditional claim kept, exact
 * bignumber amountText from the locked row shared by deposit
 * row, minted credit note and audit before/after in-tx
 * fail-closed. Existing 'billing.money' closure/purpose
 * (BILLING actor, the review guard role), flag OFF in
 * production (ON in golden only), no registry/env change.
 * Prisma leg byte-identical. Leads claim legs untouched
 * (leads audit-null golden re-run separately).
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
import { DepositService } from '../../src/billing/deposits.service';
import { approveDepositWholeOpRow } from '../../src/billing/billing.money.drizzle';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const ACTOR = { id: '11111111-1111-4111-8111-111111111161', role: 'BILLING' };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TABLE "Tenant" (id TEXT PRIMARY KEY);
CREATE TABLE "PrepaidDeposit" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  amount NUMERIC(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  "methodId" TEXT, "transactionId" TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  "reviewedById" TEXT, "rejectionReason" TEXT,
  "decidedAt" TIMESTAMP(3), "creditNoteId" TEXT,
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
  return new DepositService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    { getBillingSettings: () => ({ minDepositBdt: 1 }) } as never,
    db as never,
    flags(closures),
  );
}
async function seedDeposit(id: string, status = 'PENDING', amount = '2500.01') {
  await owner.query(
    `INSERT INTO "PrepaidDeposit" (id, "tenantId", amount, "methodId",
       "transactionId", status)
     VALUES ($1,'t1',$2::numeric,'m1','TXN-SECRET-61',$3)`,
    [id, amount, status],
  );
}
async function state(id: string) {
  const deposits = await owner.query(
    `SELECT status, "reviewedById", amount::text AS amount, "creditNoteId"
     FROM "PrepaidDeposit" WHERE id=$1`, [id],
  );
  const notes = await owner.query(
    `SELECT id, amount::text AS amount, currency, reason,
            "appliedInvoiceId"
     FROM "CreditNote" WHERE reason=$1`,
    [`Flexible deposit approved (${id})`],
  );
  const audits = await owner.query(
    `SELECT before, after, "tenantId" FROM "AuditLog"
     WHERE action='billing.deposit.approved' AND "entityId"=$1`, [id],
  );
  return { deposits: deposits.rows, notes: notes.rows, audits: audits.rows };
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p61e-approve-deposit] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-platform-golden-packet61e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('deposit review APPROVED whole-op (billing.money, flag ON in golden only)', () => {
  it('pending: APPROVED + open credit minted/linked, one audit, exact amount row=note=audit, no secret', async () => {
    await seedDeposit('dep-1');
    const result = await service('billing.money').review(
      'dep-1', 'APPROVED', ACTOR.id, undefined, ACTOR,
    );
    expect(result.deposit.status).toBe('APPROVED');
    expect(String(result.deposit.amount)).toBe('2500.01');
    expect(result.creditNote).not.toBeNull();
    expect(String(result.creditNote.amount)).toBe('2500.01');
    expect(result.deposit.creditNoteId).toBe(result.creditNote.id);
    const { deposits, notes, audits } = await state('dep-1');
    expect(deposits).toEqual([{
      status: 'APPROVED', reviewedById: ACTOR.id,
      amount: '2500.01', creditNoteId: result.creditNote.id,
    }]);
    expect(notes).toEqual([{
      id: result.creditNote.id, amount: '2500.01', currency: 'BDT',
      reason: 'Flexible deposit approved (dep-1)', appliedInvoiceId: null,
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
    expect(JSON.stringify(audits[0])).not.toContain('TXN-SECRET-61');
  });

  it('already rejected: 409, row unmoved, no mint, no audit; missing 404', async () => {
    await seedDeposit('dep-rejected', 'REJECTED');
    await expect(
      service('billing.money').review(
        'dep-rejected', 'APPROVED', ACTOR.id, undefined, ACTOR,
      ),
    ).rejects.toThrow('This deposit has already been decided');
    await expect(
      service('billing.money').review(
        'dep-missing', 'APPROVED', ACTOR.id, undefined, ACTOR,
      ),
    ).rejects.toThrow('Deposit not found');
    const { deposits, notes, audits } = await state('dep-rejected');
    expect(deposits[0].status).toBe('REJECTED');
    expect(deposits[0].creditNoteId).toBeNull();
    expect(notes).toHaveLength(0);
    expect(audits).toHaveLength(0);
    expect((await state('dep-missing')).audits).toHaveLength(0);
  });

  it('concurrent double approve: exactly one wins, loser 409, one note, one audit', async () => {
    await seedDeposit('dep-race', 'PENDING', '99.99');
    const settled = await Promise.allSettled([
      service('billing.money').review('dep-race', 'APPROVED', ACTOR.id, undefined, ACTOR),
      service('billing.money').review('dep-race', 'APPROVED', ACTOR.id, undefined, ACTOR),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const lost = settled.filter((s) => s.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(String((lost[0] as PromiseRejectedResult).reason)).toContain(
      'already been decided',
    );
    const { deposits, notes, audits } = await state('dep-race');
    expect(deposits[0].status).toBe('APPROVED');
    expect(notes).toHaveLength(1);
    expect(notes[0].amount).toBe('99.99');
    expect(deposits[0].creditNoteId).toBe(notes[0].id);
    expect(audits).toHaveLength(1);
    expect(audits[0].after.amount).toBe('99.99');
    expect(audits[0].after.creditNoteId).toBe(notes[0].id);
  });

  it('audit failure rolls approve + mint back (D1 fail-closed); flag OFF stays Prisma', async () => {
    await seedDeposit('dep-audit-fail', 'PENDING', '10.00');
    await expect(
      db.withPlatform(
        mintOperatorContext({
          operatorId: ACTOR.id,
          role: 'BILLING',
          purpose: 'billing.money',
          operationClass: 'money',
        }),
        (tx) => approveDepositWholeOpRow(tx, 'dep-audit-fail', ACTOR.id),
        {
          audit: {
            tenantId: 'tenant-missing',
            action: 'billing.deposit.approved',
            entity: 'PrepaidDeposit',
            entityId: 'dep-audit-fail',
          },
        },
      ),
    ).rejects.toThrow();
    const failed = await state('dep-audit-fail');
    expect(failed.deposits[0].status).toBe('PENDING');
    expect(failed.deposits[0].creditNoteId).toBeNull();
    expect(failed.notes).toHaveLength(0);
    expect(failed.audits).toHaveLength(0);

    await expect(
      service('').review('dep-audit-fail', 'APPROVED', ACTOR.id, undefined, ACTOR),
    ).rejects.toThrow(/Prisma touched/);
    expect((await state('dep-audit-fail')).deposits[0].status).toBe('PENDING');
  });
});
