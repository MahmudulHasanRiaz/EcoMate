/**
 * Golden, Packet51 batch E platform residue: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet50-E deepened BillingService.submitProof. The
 * next unlocked read-then-write money leaf was
 * RefundService.requestRefund: the SQL leg probed for a PENDING
 * request per subscription unlocked, then inserted — with no
 * partial-unique backstop on RefundRequest, two concurrent
 * requests both landed PENDING, breaking the documented
 * one-pending-per-subscription 409 — the invoice total cap was
 * read unlocked, and its D1 audit carried input.amount raw
 * while the row stored moneyText-rounded (250.005 audited,
 * 250.01 stored). Packet51-E deepens it into a billing.writes
 * whole-op: subscription + invoice rows FOR UPDATE in-tx
 * (serialising concurrent requests and vs settle/approve
 * whole-ops locking the invoice), amount rounded ONCE exact
 * bignumber HALF_UP 2dp, the same amountText driving the cap
 * compare, bound into the row and the audit descriptor in-tx
 * fail-closed. Existing 'billing.writes' closure/purpose, flag
 * OFF in production (ON in golden only), no registry/env
 * change. Prisma leg byte-identical. Tenant/subscription
 * secret never selected. Leads claim legs untouched (claim-soak
 * gate respected; leads golden re-run separately).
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
import { RefundService } from '../../src/billing/refunds.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const SECRET = 'packet51e-secret-sentinel';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  "secretToken" TEXT);
CREATE TABLE "Subscription" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "secretToken" TEXT);
CREATE TABLE "Invoice" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, number TEXT NOT NULL,
  total DECIMAL(12,2) NOT NULL DEFAULT 1000.00, "secretToken" TEXT);
CREATE TABLE "RefundRequest" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "subscriptionId" TEXT REFERENCES "Subscription"(id),
  "invoiceId" TEXT REFERENCES "Invoice"(id),
  amount DECIMAL(12,2) NOT NULL, currency TEXT NOT NULL DEFAULT 'BDT',
  reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING',
  "reviewedById" TEXT, "rejectionReason" TEXT, "decidedAt" TIMESTAMP(3),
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
let seq = 0;
const uid = (p: string) => `${p}-51e-${++seq}`;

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
    {
      getBillingSettings: () => ({
        refundPolicy: { enabled: true, periodDays: 30 },
      }),
    } as never,
    db as never,
    flags(closures),
  );
}
async function seed(total = '1000.00') {
  const tenantId = uid('tenant');
  const subscriptionId = uid('sub');
  const invoiceId = uid('inv');
  await owner.query(
    `INSERT INTO "Tenant" (id,name,slug,"secretToken") VALUES ($1,$2,$3,$4)`,
    [tenantId, tenantId, tenantId, SECRET],
  );
  await owner.query(
    `INSERT INTO "Subscription" (id,"tenantId","secretToken") VALUES ($1,$2,$3)`,
    [subscriptionId, tenantId, SECRET],
  );
  await owner.query(
    `INSERT INTO "Invoice" (id,"tenantId",number,total,"secretToken")
     VALUES ($1,$2,$3,$4::numeric,$5)`,
    [invoiceId, tenantId, `INV-${invoiceId}`, total, SECRET],
  );
  return { tenantId, subscriptionId, invoiceId };
}
const input = (
  s: { subscriptionId: string; invoiceId: string },
  amount = 250.005,
) => ({
  subscriptionId: s.subscriptionId,
  invoiceId: s.invoiceId,
  amount,
  reason: ' closing ',
});
async function counts(tenantId: string) {
  const requests = await owner.query(
    `SELECT amount::text AS amount, status FROM "RefundRequest"
     WHERE "tenantId"=$1 ORDER BY "createdAt", id`,
    [tenantId],
  );
  const audits = await owner.query(
    `SELECT action, after FROM "AuditLog"
     WHERE action='billing.refund.requested' AND "tenantId"=$1`,
    [tenantId],
  );
  return { requests: requests.rows, audits: audits.rows };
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
      applicationName: 'ecomate-platform-golden-packet51e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('requestRefund whole-op (billing.writes, flag ON in golden only)', () => {
  it('exact amount once: row = audit = 250.01, no secret, no Prisma', async () => {
    const s = await seed();
    const request = await service('billing.writes').requestRefund(
      s.tenantId,
      input(s),
    );
    expect(String(request.amount)).toBe('250.01');
    expect(request.status).toBe('PENDING');
    expect(JSON.stringify(request)).not.toContain(SECRET);
    const { requests, audits } = await counts(s.tenantId);
    expect(requests).toEqual([{ amount: '250.01', status: 'PENDING' }]);
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toEqual({ amount: '250.01', reason: 'closing' });
    expect(JSON.stringify(audits)).not.toContain(SECRET);
  });

  it('concurrent same subscription: one PENDING wins, one 409, one audit', async () => {
    const s = await seed();
    const svc = service('billing.writes');
    const results = await Promise.allSettled([
      svc.requestRefund(s.tenantId, input(s, 100)),
      svc.requestRefund(s.tenantId, input(s, 100)),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain(
      'already has a pending refund request',
    );
    const { requests, audits } = await counts(s.tenantId);
    expect(requests).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });

  it('pending landing under subscription lock: request waits, then 409, no audit', async () => {
    const s = await seed();
    await owner.query('BEGIN');
    await owner.query(`UPDATE "Subscription" SET "tenantId"=$1 WHERE id=$2`, [
      s.tenantId,
      s.subscriptionId,
    ]);
    await owner.query(
      `INSERT INTO "RefundRequest"
         (id,"tenantId","subscriptionId","invoiceId",amount,reason,status)
       VALUES ($1,$2,$3,$4,10.00,'first','PENDING')`,
      [uid('ref'), s.tenantId, s.subscriptionId, s.invoiceId],
    );
    const pending = service('billing.writes').requestRefund(
      s.tenantId,
      input(s, 100),
    );
    // Let the request reach the FOR UPDATE wait, then commit.
    await new Promise((r) => setTimeout(r, 300));
    await owner.query('COMMIT');
    await expect(pending).rejects.toThrow(
      'already has a pending refund request',
    );
    const { requests, audits } = await counts(s.tenantId);
    expect(requests).toHaveLength(1);
    expect(audits).toHaveLength(0);
  });

  it('over-cap after rounding / foreign invoice roll back: no row, no audit', async () => {
    const capped = await seed('1000.00');
    // 1000.005 rounds once to 1000.01, above the 1000.00 total.
    await expect(
      service('billing.writes').requestRefund(
        capped.tenantId,
        input(capped, 1000.005),
      ),
    ).rejects.toThrow('cannot exceed the invoice total');
    const open = await seed();
    const other = await seed();
    await expect(
      service('billing.writes').requestRefund(open.tenantId, {
        subscriptionId: open.subscriptionId,
        invoiceId: other.invoiceId,
        amount: 10,
        reason: 'foreign',
      }),
    ).rejects.toThrow('Invoice not found for this tenant');
    for (const s of [capped, open]) {
      const { requests, audits } = await counts(s.tenantId);
      expect(requests).toHaveLength(0);
      expect(audits).toHaveLength(0);
    }
  });

  it('flag OFF stays Prisma, state unmoved', async () => {
    const s = await seed();
    await expect(
      service('').requestRefund(s.tenantId, input(s, 100)),
    ).rejects.toThrow(/Prisma touched/);
    const { requests, audits } = await counts(s.tenantId);
    expect(requests).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });
});
