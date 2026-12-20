import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ReturnsService } from '../returns.service';
import { ReturnsDrizzleRepository } from '../returns-drizzle.repository';
import { RefundsService } from '../../refunds/refunds.service';
import { ReconciliationDrizzleRepository } from '../../reconciliation/reconciliation-drizzle.repository';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet20g (DEC-22):
 * 'returns.writes' / 'refunds.writes' / 'reconciliation.writes'
 * SAFE legs only. Tenant A = Prisma (flag off), tenant B =
 * Drizzle (flag on, injected registry), identical seeds/inputs,
 * zero-diff views + final rows (volatile ids/timestamps stripped,
 * bump asserted separately).
 *
 * PINNED Prisma, not exercised on Drizzle: return create/restock/
 * damage/courier-upsert (stock + exactly-once), refund create +
 * approved/completed/approved->rejected (money), reconciliation
 * advisory-lock run-create tx + per-row stock apply.
 *
 * Env-gated so the unit suite stays DB-free; coordinator should
 * move to test/golden/ and drop the gate.
 * Run: PACKET20G_GOLDEN=1 npx jest packet20g-returns-refunds-recon
 */
const describeGolden =
  process.env.PACKET20G_GOLDEN === '1' ? describe : describe.skip;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

const rls = (t: string) => `
ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${t}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "${t}"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "${t}" TO ecomate_app;`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TYPE "ReturnType" AS ENUM ('FULL','PARTIAL','EXCHANGE');
CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED');
CREATE TYPE "ReturnSource" AS ENUM ('STAFF','COURIER','EXCHANGE');
CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','ASSIGNED_TO_RIDER','PICKUP_FAILED','ASSIGNED_TO_HUB','HOLD','DELIVERED','PARTIAL','RETURN_PENDING','RETURNED','CANCELLED');
CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee');
CREATE TABLE "Order" (${TENANT_COL}, id TEXT PRIMARY KEY, "displayId" TEXT NOT NULL);
CREATE TABLE "User" (${TENANT_COL}, id TEXT PRIMARY KEY, "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL);
CREATE TABLE "Return" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, "orderId" TEXT NOT NULL REFERENCES "Order"(id),
  "displayId" TEXT NOT NULL, type "ReturnType" NOT NULL,
  status "ReturnStatus" NOT NULL DEFAULT 'REQUESTED', items JSONB NOT NULL DEFAULT '[]',
  reason TEXT, source "ReturnSource" NOT NULL, courier TEXT, "createdBy" TEXT,
  "courierReturnId" TEXT, "courierStatus" TEXT,
  "stockReconciled" BOOLEAN NOT NULL DEFAULT false,
  "stockReconciledAt" TIMESTAMP(3), "receivedAt" TIMESTAMP(3),
  "receivedById" TEXT, "refundId" TEXT, "exchangeOrderId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "Dispatch" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, "orderId" TEXT,
  courier "CourierService" NOT NULL, status "DispatchStatus" NOT NULL DEFAULT 'DISPATCHED',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "Refund" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, "orderId" TEXT NOT NULL REFERENCES "Order"(id),
  amount DECIMAL(10,2) NOT NULL, reason TEXT, status TEXT NOT NULL DEFAULT 'pending',
  "processedBy" TEXT REFERENCES "User"(id), "processedAt" TIMESTAMP(3),
  notes TEXT, method TEXT, "exchangeOrderId" TEXT, "sourcePaymentId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "ReconciliationRun" (
  ${TENANT_COL}, id TEXT PRIMARY KEY, "performedBy" TEXT NOT NULL, "backupId" TEXT,
  "appliedCount" INT NOT NULL DEFAULT 0, "skippedCount" INT NOT NULL DEFAULT 0,
  result JSONB, status TEXT NOT NULL DEFAULT 'RUNNING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3));
${['Order', 'User', 'Return', 'Dispatch', 'Refund', 'ReconciliationRun'].map(rls).join('\n')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];

const STRIP = new Set([
  'tenantId', 'id', 'orderId', 'refundId', 'processedBy',
  'createdAt', 'updatedAt', 'processedAt', 'finishedAt',
]);
function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return value.toISOString();
  if (
    value !== null &&
    typeof value === 'object' &&
    (value as object).constructor?.name === 'Decimal'
  )
    return String(value);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!STRIP.has(k)) out[k] = norm(v);
    }
    return out;
  }
  return value;
}

const REGISTRY = Object.fromEntries(
  [
    'returns.reads', 'returns.writes', 'refunds.reads', 'refunds.writes',
    'reconciliation.reads', 'reconciliation.writes',
  ].map((k) => [k, { owner: 'drizzle-migration', description: 't', expiry: 't' }]),
);
function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'returns.writes,refunds.writes,reconciliation.writes',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 'golden' }, fn);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const returnsSvc = (prisma: any, on: boolean) =>
  new ReturnsService(prisma, {} as never, undefined, db as never, makeFlags(on));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const refundsSvc = (prisma: any, on: boolean) =>
  new RefundsService(
    prisma, {} as never, undefined, undefined, undefined, undefined,
    db as never, makeFlags(on),
  );

describeGolden('packet20g returns/refunds/reconciliation writes golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet20g] mode=${golden.mode} server=${golden.serverVersion}`);
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet20g',
    };
    db = new DatabaseService({ config });
    const mkPrisma = (tenantId: string) => {
      const pool = new Pool({
        connectionString: golden.appUrl,
        options: `-c app.tenant_id=${tenantId}`,
        max: 2,
      });
      pool.on('error', () => undefined);
      pools.push(pool);
      return new PrismaClient({ adapter: new PrismaPg(pool) });
    };
    prismaA = mkPrisma(TENANT_A);
    prismaB = mkPrisma(TENANT_B);
    for (const [tenant, s] of [[TENANT_A, 'a'], [TENANT_B, 'b']] as const) {
      await db.withTenant(tenant, async (tx) => {
        await tx.query(`INSERT INTO "Order" (id, "displayId") VALUES ($1, 'ORD-1')`, [`ord-${s}`]);
        await tx.query(
          `INSERT INTO "User" (id, "firstName", "lastName") VALUES ($1, 'A', 'B')`,
          [`user-${s}`],
        );
        await tx.query(
          `INSERT INTO "Return" (id, "orderId", "displayId", type, status, items, source, courier, "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, 'RTN-261130-0001', 'FULL', 'REQUESTED', '[]'::jsonb, 'COURIER', 'pathao', $3, $3)`,
          [`ret-${s}`, `ord-${s}`, W],
        );
        await tx.query(
          `INSERT INTO "Dispatch" (id, "orderId", courier, status, "createdAt", "updatedAt") VALUES ` +
            `($1, $3, 'pathao', 'DELIVERED', $4, $4), ($2, $3, 'steadfast', 'DELIVERED', $4, $4)`,
          [`dsp-${s}-1`, `dsp-${s}-2`, `ord-${s}`, W],
        );
        await tx.query(
          `INSERT INTO "Refund" (id, "orderId", amount, reason, status, notes, "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, 500.00, 'damaged', 'pending', 'old', $3, $3)`,
          [`ref-${s}`, `ord-${s}`, W],
        );
        await tx.query(
          `INSERT INTO "ReconciliationRun" (id, "performedBy", "backupId", status, "createdAt") VALUES ` +
            `($1, 'boss', 'bk-1', 'RUNNING', $3), ($2, 'boss', 'bk-1', 'RUNNING', $3)`,
          [`run-${s}-1`, `run-${s}-2`, W],
        );
      });
    }
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    await prismaB?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('posture: FORCE RLS; no-GUC raw read sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const forced = await client.query(
        `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'Return'`,
      );
      expect(forced.rows[0].relforcerowsecurity).toBe(true);
      const none = await client.query(`SELECT count(*)::text AS n FROM "Return"`);
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('returns transitions transit->parcelBack->linkRefund->close: zero-diff, isolation', async () => {
    const beforeA = norm(await prismaA.return.findMany());
    const svcB = returnsSvc(prismaB, true);
    const viewsB = [
      await inTenant(TENANT_B, () => svcB.setReturnTransit('ret-b', 'in-transit')),
      await inTenant(TENANT_B, () => svcB.recordCourierParcelBack('ret-b', 'returned')),
      await inTenant(TENANT_B, () => svcB.linkRefund('ret-b', { refundId: 'ref-b' })),
      await inTenant(TENANT_B, () => svcB.close('ret-b')),
    ];
    assertZeroDiff('isolation A untouched', beforeA, norm(await prismaA.return.findMany()));
    const svcA = returnsSvc(prismaA, false);
    const viewsA = [
      await inTenant(TENANT_A, () => svcA.setReturnTransit('ret-a', 'in-transit')),
      await inTenant(TENANT_A, () => svcA.recordCourierParcelBack('ret-a', 'returned')),
      await inTenant(TENANT_A, () => svcA.linkRefund('ret-a', { refundId: 'ref-a' })),
      await inTenant(TENANT_A, () => svcA.close('ret-a')),
    ];
    assertZeroDiff('return views', norm(viewsA), norm(viewsB));
    const rowsA = await prismaA.return.findMany();
    const rowsB = await prismaB.return.findMany();
    assertZeroDiff('return rows', norm(rowsA), norm(rowsB));
    expect(rowsB[0].status).toBe('CLOSED');
    expect(rowsB[0].courierStatus).toBe('returned');
    expect(rowsB[0].createdAt.toISOString()).toBe('2026-11-30T10:00:00.000Z');
    expect(rowsB[0].updatedAt.getTime()).toBeGreaterThan(
      new Date('2026-11-30T10:00:00.000Z').getTime(),
    );
  });

  it('dispatch status updateMany (courier-filtered): zero-diff rows+count', async () => {
    const repo = new ReturnsDrizzleRepository(db);
    const countB = await repo.updateDispatchStatusForReturn(
      TENANT_B, 'ord-b', 'pathao', 'RETURNED',
    );
    const resA = await prismaA.dispatch.updateMany({
      where: { orderId: 'ord-a', courier: 'pathao' },
      data: { status: 'RETURNED' },
    });
    expect(countB).toBe(resA.count);
    const rowsA = await prismaA.dispatch.findMany({ orderBy: { courier: 'asc' }, select: { courier: true, status: true } });
    const rowsB = await prismaB.dispatch.findMany({ orderBy: { courier: 'asc' }, select: { courier: true, status: true } });
    assertZeroDiff('dispatch rows', norm(rowsA), norm(rowsB));
    expect(rowsB.find((r: { courier: string }) => r.courier === 'pathao').status).toBe('RETURNED');
    expect(rowsB.find((r: { courier: string }) => r.courier === 'steadfast').status).toBe('DELIVERED');
  });

  it('refunds pending->rejected: zero-diff view+rows', async () => {
    const viewB = await inTenant(TENANT_B, () =>
      refundsSvc(prismaB, true).updateStatus(
        'ref-b', { status: 'rejected', notes: 'no' }, 'user-b',
      ),
    );
    const viewA = await inTenant(TENANT_A, () =>
      refundsSvc(prismaA, false).updateStatus(
        'ref-a', { status: 'rejected', notes: 'no' }, 'user-a',
      ),
    );
    assertZeroDiff('refund view', norm(viewA), norm(viewB));
    const rowsA = await prismaA.refund.findMany();
    const rowsB = await prismaB.refund.findMany();
    assertZeroDiff('refund rows', norm(rowsA), norm(rowsB));
    expect(rowsB[0].status).toBe('rejected');
    expect(rowsB[0].processedAt).toBeInstanceOf(Date);
  });

  it('reconciliation finishRun COMPLETED+FAILED: zero-diff', async () => {
    const repo = new ReconciliationDrizzleRepository(db);
    const result = { applied: ['r1'], skipped: [], checks: [], idempotency: { ok: true } };
    const viewB = await repo.finishRun(TENANT_B, 'run-b-1', {
      status: 'COMPLETED', appliedCount: 1, skippedCount: 0, result,
    });
    const viewA = await prismaA.reconciliationRun.update({
      where: { id: 'run-a-1' },
      data: { status: 'COMPLETED', appliedCount: 1, skippedCount: 0, finishedAt: new Date(), result },
    });
    assertZeroDiff('run completed view', norm(viewA), norm(viewB));
    await repo.finishRun(TENANT_B, 'run-b-2', {
      status: 'FAILED', appliedCount: 0, skippedCount: 2,
      result: { applied: [], skipped: [], error: 'boom' },
    });
    await prismaA.reconciliationRun.update({
      where: { id: 'run-a-2' },
      data: {
        status: 'FAILED', appliedCount: 0, skippedCount: 2, finishedAt: new Date(),
        result: { applied: [], skipped: [], error: 'boom' },
      },
    });
    const rowsA = await prismaA.reconciliationRun.findMany({ orderBy: { status: 'asc' } });
    const rowsB = await prismaB.reconciliationRun.findMany({ orderBy: { status: 'asc' } });
    assertZeroDiff('run rows', norm(rowsA), norm(rowsB));
  });

  it('isolation: cross-tenant return update -> P2025, A unchanged', async () => {
    const repo = new ReturnsDrizzleRepository(db);
    const beforeA = norm(await prismaA.return.findMany());
    await expect(
      repo.updateReturnFields(TENANT_B, 'ret-a', { status: 'CLOSED' }),
    ).rejects.toMatchObject({ code: 'P2025' });
    assertZeroDiff('A unchanged', beforeA, norm(await prismaA.return.findMany()));
  });

  it('rollback: withTenant throw inserts nothing; re-reject -> P2025 unchanged', async () => {
    await expect(
      db.withTenant(TENANT_B, async (tx) => {
        await tx.query(
          `INSERT INTO "ReconciliationRun" (id, "performedBy", status) VALUES ('run-rollback', 'boss', 'RUNNING')`,
        );
        throw new Error('rollback probe');
      }),
    ).rejects.toThrow('rollback probe');
    expect(
      await prismaB.reconciliationRun.findFirst({ where: { id: 'run-rollback' } }),
    ).toBeNull();

    const before = norm(await prismaB.refund.findMany());
    await expect(
      inTenant(TENANT_B, () =>
        refundsSvc(prismaB, true).updateStatus(
          'ref-b', { status: 'rejected' }, 'user-b',
        ),
      ),
    ).rejects.toThrow(/Cannot transition/);
    assertZeroDiff('refund unchanged', before, norm(await prismaB.refund.findMany()));
  });
});
