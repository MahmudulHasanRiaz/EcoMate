/**
 * Golden, Packet58 batch E platform residue: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet57-E deepened DepositService.review REJECTED.
 * The next unlocked read-then-write billing leaf was the mirror
 * RefundService.review REJECTED branch (rejectRefundRow): an
 * unlocked full-row read supplied the status check, then a
 * conditional PENDING claim ran, and the D1 audit carried only
 * the rejection reason (no amount/status/currency). Packet58-E
 * deepens it into a billing.writes whole-op: refund row
 * FOR UPDATE with narrowed columns (never
 * reason/subscriptionId/invoiceId selected in the locked read),
 * PENDING conditional claim kept, exact bignumber amountText
 * from the locked row shared by row and audit before/after
 * in-tx fail-closed. Existing 'billing.writes' closure/purpose
 * (BILLING actor, the review guard role), flag OFF in
 * production (ON in golden only), no registry/env change.
 * Prisma leg byte-identical. Leads claim legs untouched (leads
 * audit-null golden re-run separately).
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
} from '../../src/database';
import { RefundService } from '../../src/billing/refunds.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const ACTOR = { id: '11111111-1111-4111-8111-111111111158', role: 'BILLING' };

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
    { getBillingSettings: () => ({ refundPolicy: { enabled: true } }) } as never,
    db as never,
    flags(closures),
  );
}
async function seedRefund(id: string, status = 'PENDING', amount = '250.01') {
  await owner.query(
    `INSERT INTO "RefundRequest" (id, "tenantId", "subscriptionId",
       "invoiceId", amount, reason, status)
     VALUES ($1,'t1','sub-1','inv-1',$2::numeric,'REASON-SECRET-58',$3)`,
    [id, amount, status],
  );
}
async function state(id: string) {
  const refunds = await owner.query(
    `SELECT status, "reviewedById", "rejectionReason",
            amount::text AS amount
     FROM "RefundRequest" WHERE id=$1`, [id],
  );
  const audits = await owner.query(
    `SELECT before, after, "tenantId" FROM "AuditLog"
     WHERE action='billing.refund.rejected' AND "entityId"=$1`, [id],
  );
  return { refunds: refunds.rows, audits: audits.rows };
}

beforeAll(async () => {
  golden = await bootGoldenDb();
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
      applicationName: 'ecomate-platform-golden-packet58e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('refund review REJECTED whole-op (billing.writes, flag ON in golden only)', () => {
  it('pending: REJECTED + reason/reviewer, one audit, exact amount row=audit, no secret', async () => {
    await seedRefund('ref-1');
    const result = await service('billing.writes').review(
      'ref-1', 'REJECTED', ACTOR.id, ' policy ', ACTOR,
    );
    expect(result.creditNote).toBeNull();
    expect(result.request.status).toBe('REJECTED');
    expect(String(result.request.amount)).toBe('250.01');
    const { refunds, audits } = await state('ref-1');
    expect(refunds).toEqual([{
      status: 'REJECTED', reviewedById: ACTOR.id,
      rejectionReason: 'policy', amount: '250.01',
    }]);
    expect(audits).toHaveLength(1);
    expect(audits[0].tenantId).toBe('t1');
    expect(audits[0].before).toEqual({
      status: 'PENDING', amount: '250.01', currency: 'BDT',
    });
    expect(audits[0].after).toEqual({
      status: 'REJECTED', rejectionReason: 'policy',
      amount: '250.01', currency: 'BDT',
    });
    expect(JSON.stringify(audits[0])).not.toContain('REASON-SECRET-58');
  });

  it('already approved: 409 before reason check, row unmoved, no audit', async () => {
    await seedRefund('ref-approved', 'APPROVED');
    await expect(
      service('billing.writes').review(
        'ref-approved', 'REJECTED', ACTOR.id, '', ACTOR,
      ),
    ).rejects.toThrow('This refund request has already been decided');
    const { refunds, audits } = await state('ref-approved');
    expect(refunds[0].status).toBe('APPROVED');
    expect(refunds[0].rejectionReason).toBeNull();
    expect(audits).toHaveLength(0);
  });

  it('concurrent double reject: exactly one wins, loser 409, one audit', async () => {
    await seedRefund('ref-race', 'PENDING', '99.99');
    const settled = await Promise.allSettled([
      service('billing.writes').review('ref-race', 'REJECTED', ACTOR.id, 'first reason', ACTOR),
      service('billing.writes').review('ref-race', 'REJECTED', ACTOR.id, 'second reason', ACTOR),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const lost = settled.filter((s) => s.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(String((lost[0] as PromiseRejectedResult).reason)).toContain(
      'already been decided',
    );
    const { refunds, audits } = await state('ref-race');
    expect(refunds[0].status).toBe('REJECTED');
    expect(audits).toHaveLength(1);
    expect(audits[0].after.amount).toBe('99.99');
    expect(audits[0].after.rejectionReason).toBe(refunds[0].rejectionReason);
  });

  it('missing 404 / blank reason 400, no audit; flag OFF stays Prisma, state unmoved', async () => {
    await expect(
      service('billing.writes').review('ref-missing', 'REJECTED', ACTOR.id, 'nope reason', ACTOR),
    ).rejects.toThrow('Refund request not found');
    expect((await state('ref-missing')).audits).toHaveLength(0);

    await seedRefund('ref-off');
    await expect(
      service('billing.writes').review('ref-off', 'REJECTED', ACTOR.id, '  ', ACTOR),
    ).rejects.toThrow('A rejection reason is required');
    await expect(
      service('').review('ref-off', 'REJECTED', ACTOR.id, 'valid reason', ACTOR),
    ).rejects.toThrow(/Prisma touched/);
    const { refunds, audits } = await state('ref-off');
    expect(refunds[0].status).toBe('PENDING');
    expect(audits).toHaveLength(0);
  });
});
