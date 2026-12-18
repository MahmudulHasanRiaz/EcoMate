/**
 * Golden, Packet56 batch E platform residue: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet55-E deepened BillingService.deleteMethod. The
 * next unlocked read-then-write billing leaf was
 * BillingService.rejectProof (rejectProofRow): an unlocked join
 * read supplied the tenant/invoice mail snapshot, then a
 * conditional PENDING claim ran, and the D1 audit carried only
 * the reason (no amount/status/invoice). Packet56-E deepens it
 * into a billing.writes whole-op: proof row FOR UPDATE with
 * narrowed columns (never transactionId/senderNumber/
 * screenshotUrl/note selected), tenant/invoice snapshot under
 * that lock, PENDING conditional claim kept, exact bignumber
 * amountText from the locked row shared by row and audit
 * before/after in-tx fail-closed. Existing 'billing.writes'
 * closure/purpose (SUPPORT actor, the reject guard role), flag
 * OFF in production (ON in golden only), no registry/env change.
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
import { BillingService } from '../../src/billing/billing.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const ACTOR = { id: '11111111-1111-4111-8111-111111111156', role: 'SUPPORT' };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "PaymentProofStatus" AS ENUM ('PENDING','APPROVED','REJECTED');
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, "ownerEmail" TEXT NOT NULL);
CREATE TABLE "Invoice" (id TEXT PRIMARY KEY, number TEXT NOT NULL);
CREATE TABLE "PaymentProof" (
  id TEXT PRIMARY KEY,
  "invoiceId" TEXT NOT NULL REFERENCES "Invoice"(id),
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  "methodId" TEXT NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  "transactionId" TEXT NOT NULL, "senderNumber" TEXT,
  "screenshotUrl" TEXT, note TEXT,
  status "PaymentProofStatus" NOT NULL DEFAULT 'PENDING',
  "reviewedBy" TEXT, "reviewedAt" TIMESTAMP(3),
  "rejectionReason" TEXT,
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
const mailSent: unknown[] = [];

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
    {} as never, {} as never,
    { sendPaymentRejected: async (m: unknown) => { mailSent.push(m); } } as never,
    {} as never, {} as never, {} as never, {} as never, undefined,
    db as never,
    flags(closures),
  );
}
async function seedProof(id: string, status = 'PENDING', amount = '250.01') {
  await owner.query(
    `INSERT INTO "PaymentProof" (id, "invoiceId", "tenantId", "methodId",
       amount, "transactionId", "senderNumber", status)
     VALUES ($1,'inv-1','t1','m1',$2::numeric,'TXN-SECRET-56','01700000056',$3::"PaymentProofStatus")`,
    [id, amount, status],
  );
}
async function state(id: string) {
  const proofs = await owner.query(
    `SELECT status::text AS status, "reviewedBy", "rejectionReason",
            amount::text AS amount FROM "PaymentProof" WHERE id=$1`, [id],
  );
  const audits = await owner.query(
    `SELECT before, after, "tenantId" FROM "AuditLog"
     WHERE action='billing.proof.reject' AND "entityId"=$1`, [id],
  );
  return { proofs: proofs.rows, audits: audits.rows };
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "Tenant" (id, name, "ownerEmail") VALUES ('t1','Tenant One','o@example.com')`,
  );
  await owner.query(`INSERT INTO "Invoice" (id, number) VALUES ('inv-1','INV-56')`);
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
      applicationName: 'ecomate-platform-golden-packet56e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('rejectProof whole-op (billing.writes, flag ON in golden only)', () => {
  it('pending: REJECTED + reason/reviewer, one audit, exact amount row=audit, no secret, mail post-commit', async () => {
    await seedProof('proof-1');
    const result = await service('billing.writes').rejectProof(
      'proof-1', ' blurry slip ', ACTOR.id, ACTOR,
    );
    expect(result).toEqual({ proofId: 'proof-1', status: 'REJECTED' });
    const { proofs, audits } = await state('proof-1');
    expect(proofs).toEqual([{
      status: 'REJECTED', reviewedBy: ACTOR.id,
      rejectionReason: 'blurry slip', amount: '250.01',
    }]);
    expect(audits).toHaveLength(1);
    expect(audits[0].tenantId).toBe('t1');
    expect(audits[0].before).toEqual({
      status: 'PENDING', amount: '250.01',
      invoiceId: 'inv-1', invoiceNumber: 'INV-56',
    });
    expect(audits[0].after).toEqual({
      status: 'REJECTED', reason: 'blurry slip', amount: '250.01',
      invoiceId: 'inv-1', invoiceNumber: 'INV-56',
    });
    const auditJson = JSON.stringify(audits[0]);
    expect(auditJson).not.toContain('TXN-SECRET-56');
    expect(auditJson).not.toContain('01700000056');
    expect(mailSent).toContainEqual({
      to: 'o@example.com', tenantName: 'Tenant One',
      invoiceNumber: 'INV-56', reason: 'blurry slip',
    });
  });

  it('already approved: 409, row unmoved, no audit', async () => {
    await seedProof('proof-approved', 'APPROVED');
    await expect(
      service('billing.writes').rejectProof(
        'proof-approved', 'too late', ACTOR.id, ACTOR,
      ),
    ).rejects.toThrow('This payment proof was already reviewed');
    const { proofs, audits } = await state('proof-approved');
    expect(proofs[0].status).toBe('APPROVED');
    expect(proofs[0].rejectionReason).toBeNull();
    expect(audits).toHaveLength(0);
  });

  it('concurrent double reject: exactly one wins, loser 409, one audit', async () => {
    await seedProof('proof-race', 'PENDING', '99.99');
    const settled = await Promise.allSettled([
      service('billing.writes').rejectProof('proof-race', 'first reason', ACTOR.id, ACTOR),
      service('billing.writes').rejectProof('proof-race', 'second reason', ACTOR.id, ACTOR),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const lost = settled.filter((s) => s.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(String((lost[0] as PromiseRejectedResult).reason)).toContain(
      'already reviewed',
    );
    const { proofs, audits } = await state('proof-race');
    expect(proofs[0].status).toBe('REJECTED');
    expect(audits).toHaveLength(1);
    expect(audits[0].after.amount).toBe('99.99');
    expect(audits[0].after.reason).toBe(proofs[0].rejectionReason);
  });

  it('missing 404 / short reason 400, no audit; flag OFF stays Prisma, state unmoved', async () => {
    await expect(
      service('billing.writes').rejectProof('proof-missing', 'nope reason', ACTOR.id, ACTOR),
    ).rejects.toThrow('Payment proof not found');
    expect((await state('proof-missing')).audits).toHaveLength(0);

    await seedProof('proof-off');
    await expect(
      service('billing.writes').rejectProof('proof-off', ' x ', ACTOR.id, ACTOR),
    ).rejects.toThrow('A rejection reason is required');
    await expect(
      service('').rejectProof('proof-off', 'valid reason', ACTOR.id, ACTOR),
    ).rejects.toThrow(/Prisma touched/);
    const { proofs, audits } = await state('proof-off');
    expect(proofs[0].status).toBe('PENDING');
    expect(audits).toHaveLength(0);
  });
});
