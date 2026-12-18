/**
 * Golden, Packet52 batch E platform residue: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet51-E deepened RefundService.requestRefund. The
 * next unlocked read-then-write money leaf was
 * DepositService.requestDeposit: the SQL leg checked the
 * payment method unlocked, then inserted — a method deactivated
 * or made ADMIN_ONLY concurrently was still accepted — the
 * configured minimum was only float-checked in the service (a
 * raw amount can round below a non-integer minimum), and its
 * D1 audit carried input.amount raw while the row stored
 * moneyText-rounded (2500.005 audited, 2500.01 stored).
 * Packet52-E deepens it into a billing.writes whole-op: method
 * row FOR UPDATE in-tx, amount rounded ONCE exact bignumber
 * HALF_UP 2dp, the same amountText exact-compared to the
 * minimum, bound into the row and the audit descriptor in-tx
 * fail-closed. Existing 'billing.writes' closure/purpose, flag
 * OFF in production (ON in golden only), no registry/env
 * change. Prisma leg byte-identical. Method accountNumber /
 * tenant secret never selected. Leads claim legs untouched
 * (claim-soak gate respected; leads golden re-run separately).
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
import { DepositService } from '../../src/billing/deposits.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const SECRET = 'packet52e-secret-sentinel';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "PaymentMethodVisibility" AS ENUM ('PUBLIC','ADMIN_ONLY');
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  "secretToken" TEXT);
CREATE TABLE "PaymentMethod" (
  id TEXT PRIMARY KEY, type TEXT NOT NULL DEFAULT 'BKASH',
  name TEXT NOT NULL DEFAULT 'bKash', "accountName" TEXT,
  "accountNumber" TEXT, instructions TEXT, "qrMediaUrl" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  visibility "PaymentMethodVisibility" NOT NULL DEFAULT 'PUBLIC',
  "sortOrder" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "PrepaidDeposit" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  amount DECIMAL(12,2) NOT NULL, currency TEXT NOT NULL DEFAULT 'BDT',
  "methodId" TEXT REFERENCES "PaymentMethod"(id),
  "transactionId" TEXT, status TEXT NOT NULL DEFAULT 'PENDING',
  "reviewedById" TEXT, "rejectionReason" TEXT, "decidedAt" TIMESTAMP(3),
  "creditNoteId" TEXT,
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
const uid = (p: string) => `${p}-52e-${++seq}`;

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
function service(closures: string, minDepositBdt = 2000) {
  return new DepositService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    { getBillingSettings: () => ({ minDepositBdt }) } as never,
    db as never,
    flags(closures),
  );
}
async function seed(method: Record<string, unknown> = {}) {
  const tenantId = uid('tenant');
  const methodId = uid('method');
  await owner.query(
    `INSERT INTO "Tenant" (id,name,slug,"secretToken") VALUES ($1,$2,$3,$4)`,
    [tenantId, tenantId, tenantId, SECRET],
  );
  await owner.query(
    `INSERT INTO "PaymentMethod"
       (id,"accountNumber","isActive",visibility)
     VALUES ($1,$2,$3,$4)`,
    [
      methodId,
      SECRET,
      method.isActive ?? true,
      method.visibility ?? 'PUBLIC',
    ],
  );
  return { tenantId, methodId };
}
async function counts(tenantId: string) {
  const deposits = await owner.query(
    `SELECT amount::text AS amount, status FROM "PrepaidDeposit"
     WHERE "tenantId"=$1 ORDER BY "createdAt", id`,
    [tenantId],
  );
  const audits = await owner.query(
    `SELECT action, after FROM "AuditLog"
     WHERE action='billing.deposit.requested' AND "tenantId"=$1`,
    [tenantId],
  );
  return { deposits: deposits.rows, audits: audits.rows };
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
      applicationName: 'ecomate-platform-golden-packet52e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('requestDeposit whole-op (billing.writes, flag ON in golden only)', () => {
  it('exact amount once: row = audit = 2500.01, no secret, no Prisma', async () => {
    const s = await seed();
    const deposit = await service('billing.writes').requestDeposit(
      s.tenantId,
      { amount: 2500.005, methodId: s.methodId, transactionId: 'txn-1' },
    );
    expect(String(deposit.amount)).toBe('2500.01');
    expect(deposit.status).toBe('PENDING');
    expect(JSON.stringify(deposit)).not.toContain(SECRET);
    const { deposits, audits } = await counts(s.tenantId);
    expect(deposits).toEqual([{ amount: '2500.01', status: 'PENDING' }]);
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toEqual({ amount: '2500.01' });
    expect(JSON.stringify(audits)).not.toContain(SECRET);
  });

  it('method deactivated under lock: request waits, then 400, no row/audit', async () => {
    const s = await seed();
    await owner.query('BEGIN');
    await owner.query(
      `UPDATE "PaymentMethod" SET "isActive"=false WHERE id=$1`,
      [s.methodId],
    );
    const pending = service('billing.writes').requestDeposit(s.tenantId, {
      amount: 2500,
      methodId: s.methodId,
    });
    // Let the request reach the FOR UPDATE wait, then commit.
    await new Promise((r) => setTimeout(r, 300));
    await owner.query('COMMIT');
    await expect(pending).rejects.toThrow(
      'Payment method not found or inactive',
    );
    const { deposits, audits } = await counts(s.tenantId);
    expect(deposits).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('rounded below exact minimum rolls back: no row, no audit', async () => {
    const s = await seed();
    // Raw 500.004 passes the service float check vs a 500.003
    // minimum; rounded 500.00 is below it exact.
    await expect(
      service('billing.writes', 500.003).requestDeposit(s.tenantId, {
        amount: 500.004,
        methodId: s.methodId,
      }),
    ).rejects.toThrow('Deposit amount must be at least');
    const { deposits, audits } = await counts(s.tenantId);
    expect(deposits).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('inactive / ADMIN_ONLY / missing method + unknown tenant: no row/audit', async () => {
    for (const method of [
      { isActive: false },
      { visibility: 'ADMIN_ONLY' },
    ]) {
      const s = await seed(method);
      await expect(
        service('billing.writes').requestDeposit(s.tenantId, {
          amount: 2500,
          methodId: s.methodId,
        }),
      ).rejects.toThrow('Payment method not found or inactive');
      const { deposits, audits } = await counts(s.tenantId);
      expect(deposits).toHaveLength(0);
      expect(audits).toHaveLength(0);
    }
    const s = await seed();
    await expect(
      service('billing.writes').requestDeposit(s.tenantId, {
        amount: 2500,
        methodId: 'missing-method',
      }),
    ).rejects.toThrow('Payment method not found or inactive');
    await expect(
      service('billing.writes').requestDeposit('missing-tenant', {
        amount: 2500,
      }),
    ).rejects.toThrow('Tenant not found');
    const { deposits, audits } = await counts(s.tenantId);
    expect(deposits).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('flag OFF stays Prisma, state unmoved', async () => {
    const s = await seed();
    await expect(
      service('').requestDeposit(s.tenantId, {
        amount: 2500,
        methodId: s.methodId,
      }),
    ).rejects.toThrow(/Prisma touched/);
    const { deposits, audits } = await counts(s.tenantId);
    expect(deposits).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });
});
