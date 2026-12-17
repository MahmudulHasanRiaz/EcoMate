/**
 * Golden, Packet50 batch E platform residue: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: every billing caller-tx primitive was promoted to a
 * standalone whole-op in Packets 42-47E, Packet48-E serialised
 * nextInvoiceNumber, Packet49-E deepened disableTrusted. The
 * remaining unlocked read-then-write money leaf was
 * BillingService.submitProof: the SQL leg read invoice status
 * unlocked, then inserted — a proof could land on an invoice
 * that flipped OPEN->PAID in between — and its D1 audit carried
 * String(dto.amount) raw while the row stored moneyText-rounded
 * (250.005 audited, 250.01 stored). Packet50-E deepens it into
 * a billing.writes whole-op: invoice row FOR UPDATE in-tx
 * (serialises vs settle/approve whole-ops locking the same row),
 * amount rounded ONCE exact bignumber HALF_UP 2dp, the same
 * amountText bound into the row and the audit descriptor in-tx
 * fail-closed. Existing 'billing.writes' closure/purpose, flag
 * OFF in production (ON in golden only), no registry/env
 * change. Prisma leg byte-identical. Method accountNumber /
 * tenant secret never selected. Leads claim legs untouched
 * (packet41e audit-null re-run separately).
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
import { BillingService } from '../../src/billing/billing.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const SECRET = 'packet50e-secret-sentinel';
const ACCOUNT = 'packet50e-account-sentinel';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "PaymentMethodType" AS ENUM ('BKASH','NAGAD','ROCKET','BANK','MANUAL');
CREATE TYPE "PaymentMethodVisibility" AS ENUM ('PUBLIC','ADMIN_ONLY');
CREATE TYPE "PaymentProofStatus" AS ENUM ('PENDING','APPROVED','REJECTED');
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  "secretToken" TEXT);
CREATE TABLE "Invoice" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, number TEXT NOT NULL,
  status "InvoiceStatus" NOT NULL DEFAULT 'OPEN');
CREATE TABLE "PaymentMethod" (
  id TEXT PRIMARY KEY, type "PaymentMethodType" NOT NULL,
  name TEXT NOT NULL, "accountNumber" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  visibility "PaymentMethodVisibility" NOT NULL DEFAULT 'PUBLIC');
CREATE TABLE "PaymentProof" (
  id TEXT PRIMARY KEY, "invoiceId" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL, "methodId" TEXT NOT NULL,
  amount DECIMAL(12,2) NOT NULL, "transactionId" TEXT NOT NULL,
  "senderNumber" TEXT, "screenshotUrl" TEXT, note TEXT,
  status "PaymentProofStatus" NOT NULL DEFAULT 'PENDING',
  "reviewedBy" TEXT, "reviewedAt" TIMESTAMP(3), "rejectionReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX "PaymentProof_method_txn_live_key"
  ON "PaymentProof" ("methodId", "transactionId")
  WHERE status IN ('PENDING','APPROVED');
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
const uid = (p: string) => `${p}-50e-${++seq}`;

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
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined,
    db as never,
    flags(closures),
  );
}
async function seed(status = 'OPEN', visibility = 'PUBLIC') {
  const tenantId = uid('tenant');
  const invoiceId = uid('inv');
  const methodId = uid('method');
  await owner.query(
    `INSERT INTO "Tenant" (id,name,slug,"secretToken") VALUES ($1,$2,$3,$4)`,
    [tenantId, tenantId, tenantId, SECRET],
  );
  await owner.query(
    `INSERT INTO "Invoice" (id,"tenantId",number,status)
     VALUES ($1,$2,$3,$4::"InvoiceStatus")`,
    [invoiceId, tenantId, `INV-${invoiceId}`, status],
  );
  await owner.query(
    `INSERT INTO "PaymentMethod" (id,type,name,"accountNumber",visibility)
     VALUES ($1,'BKASH','bKash',$2,$3::"PaymentMethodVisibility")`,
    [methodId, ACCOUNT, visibility],
  );
  return { tenantId, invoiceId, methodId };
}
const dto = (s: { invoiceId: string; methodId: string }, txn: string) => ({
  invoiceId: s.invoiceId,
  methodId: s.methodId,
  amount: 250.005,
  transactionId: txn,
});
async function counts(invoiceId: string) {
  const proofs = await owner.query(
    `SELECT amount::text AS amount FROM "PaymentProof" WHERE "invoiceId"=$1`,
    [invoiceId],
  );
  const audits = await owner.query(
    `SELECT action, after FROM "AuditLog"
     WHERE action='billing.proof.submit' AND after->>'invoiceId'=$1`,
    [invoiceId],
  );
  return { proofs: proofs.rows, audits: audits.rows };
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
      applicationName: 'ecomate-platform-golden-packet50e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('submitProof whole-op (billing.writes, flag ON in golden only)', () => {
  it('exact amount once: row = audit = 250.01, no secret/account, no Prisma', async () => {
    const s = await seed();
    const proof = await service('billing.writes').submitProof(
      s.tenantId,
      dto(s, ' TXN-50E-1 ') as never,
    );
    expect(String(proof.amount)).toBe('250.01');
    expect(proof.method).toEqual({ id: s.methodId, name: 'bKash', type: 'BKASH' });
    expect(JSON.stringify(proof)).not.toContain(SECRET);
    expect(JSON.stringify(proof)).not.toContain(ACCOUNT);
    const { proofs, audits } = await counts(s.invoiceId);
    expect(proofs).toEqual([{ amount: '250.01' }]);
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toMatchObject({
      invoiceId: s.invoiceId,
      amount: '250.01',
      transactionId: 'TXN-50E-1',
    });
    expect(JSON.stringify(audits)).not.toContain(SECRET);
    expect(JSON.stringify(audits)).not.toContain(ACCOUNT);
  });

  it('concurrent duplicate txn: one wins, one proof, exactly one audit', async () => {
    const s = await seed();
    const svc = service('billing.writes');
    const results = await Promise.allSettled([
      svc.submitProof(s.tenantId, dto(s, 'TXN-50E-DUP') as never),
      svc.submitProof(s.tenantId, dto(s, 'TXN-50E-DUP') as never),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const { proofs, audits } = await counts(s.invoiceId);
    expect(proofs).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });

  it('invoice flipping to PAID under lock: submit waits, then refuses, no audit', async () => {
    const s = await seed();
    await owner.query('BEGIN');
    await owner.query(
      `UPDATE "Invoice" SET status='PAID' WHERE id=$1`,
      [s.invoiceId],
    );
    const pending = service('billing.writes').submitProof(
      s.tenantId,
      dto(s, 'TXN-50E-LOCK') as never,
    );
    // Let the submit reach the FOR UPDATE wait, then commit PAID.
    await new Promise((r) => setTimeout(r, 300));
    await owner.query('COMMIT');
    await expect(pending).rejects.toThrow('cannot take a payment proof');
    const { proofs, audits } = await counts(s.invoiceId);
    expect(proofs).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('PAID / foreign tenant / ADMIN_ONLY roll back: no proof, no audit', async () => {
    const paid = await seed('PAID');
    await expect(
      service('billing.writes').submitProof(paid.tenantId, dto(paid, 'T1') as never),
    ).rejects.toThrow('cannot take a payment proof');
    const open = await seed();
    await expect(
      service('billing.writes').submitProof('tenant-other-50e', dto(open, 'T2') as never),
    ).rejects.toThrow('does not belong to this tenant');
    const adminOnly = await seed('OPEN', 'ADMIN_ONLY');
    await expect(
      service('billing.writes').submitProof(
        adminOnly.tenantId,
        dto(adminOnly, 'T3') as never,
      ),
    ).rejects.toThrow('not available');
    for (const s of [paid, open, adminOnly]) {
      const { proofs, audits } = await counts(s.invoiceId);
      expect(proofs).toHaveLength(0);
      expect(audits).toHaveLength(0);
    }
  });

  it('flag OFF stays Prisma, state unmoved', async () => {
    const s = await seed();
    await expect(
      service('').submitProof(s.tenantId, dto(s, 'TXN-50E-OFF') as never),
    ).rejects.toThrow(/Prisma touched/);
    const { proofs, audits } = await counts(s.invoiceId);
    expect(proofs).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });
});
