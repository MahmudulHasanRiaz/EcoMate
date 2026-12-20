/**
 * Golden, Packet66 batch E platform billing: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet65-E deepened enableTrusted.
 * BillingModeService.monthEndTopUp (P6-A whole-op, its pair)
 * still read the '*' grant unlocked full-width twice
 * (grantedById/reason/revokedById selected, never used) and
 * the D1 audit carried raw monthBill + JS-number amounts.
 * Packet66-E deepens it into a billing.money whole-op
 * (mirror of Packet65-E): narrowed probe (sentinel before
 * sweep side effects), paid-deposit sweep (invoice FOR
 * UPDATE -> grant, lock order kept), grant FOR UPDATE
 * narrowed with revoked re-checked under the lock, exact
 * bignumber monthBill/required/top-up/held/unpaid texts
 * rounded ONCE HALF_UP 2dp shared by peak row and audit
 * after in-tx fail-closed. No idempotency invented: repeat
 * month-end returns the same top-up (caller invoice guard
 * owns exactly-once, as Prisma). Existing 'billing.money'
 * closure/purpose, flag OFF in production (ON in golden
 * only), no registry/env change. Prisma leg byte-identical.
 * Money never dual-executes in shadow. Leads claim legs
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
  mintSystemContext,
} from '../../src/database';
import { BillingModeService } from '../../src/billing/billing-mode.service';
import { monthEndTopUpWholeOpRow } from '../../src/billing/billing.money.drizzle';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL);
CREATE TABLE "PostpaidGrant" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  metric TEXT NOT NULL, "grantedById" TEXT, reason TEXT,
  "revokedAt" TIMESTAMP(3), "revokedById" TEXT,
  "depositHeldAmount" NUMERIC(12,2) NOT NULL DEFAULT 0,
  "peakMonthlyAmount" NUMERIC(12,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("tenantId", metric));
CREATE TABLE "Invoice" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  "subscriptionId" TEXT, number TEXT NOT NULL UNIQUE,
  status "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
  subtotal NUMERIC(12,2) NOT NULL, discount NUMERIC(12,2) NOT NULL DEFAULT 0,
  tax NUMERIC(12,2) NOT NULL DEFAULT 0, total NUMERIC(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  "dueAt" TIMESTAMP(3), "paidAt" TIMESTAMP(3),
  "periodStart" TIMESTAMP(3), "periodEnd" TIMESTAMP(3),
  notes TEXT, kind "InvoiceKind" NOT NULL DEFAULT 'MANUAL',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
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
  return new BillingModeService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    undefined,
    db as never,
    flags(closures),
  );
}
async function grantFor(tenantId: string) {
  const rows = await owner.query(
    `SELECT id, "revokedAt",
            "depositHeldAmount"::text AS held,
            "peakMonthlyAmount"::text AS peak
     FROM "PostpaidGrant" WHERE "tenantId"=$1 AND metric='*'`, [tenantId],
  );
  return rows.rows[0];
}
async function auditsFor(tenantId: string) {
  const rows = await owner.query(
    `SELECT "entityId", after FROM "AuditLog"
     WHERE action='billing.trusted_postpaid.month_end' AND "tenantId"=$1
     ORDER BY "createdAt", id`, [tenantId],
  );
  return rows.rows;
}
async function invoiceMeta(id: string) {
  const rows = await owner.query(
    'SELECT metadata FROM "Invoice" WHERE id=$1', [id],
  );
  return rows.rows[0]?.metadata;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p66e-month-end-top-up] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "Tenant" (id, name, slug) VALUES
       ('t1','TenantSecret66','t-one'), ('t2','TenantTwo66','t-two'),
       ('t3','TenantThree66','t-three'), ('t4','TenantFour66','t-four'),
       ('t5','TenantFive66','t-five'), ('t6','TenantSix66','t-six')`,
  );
  await owner.query(
    `INSERT INTO "PostpaidGrant"
       (id, "tenantId", metric, "grantedById", reason, "revokedAt",
        "revokedById", "depositHeldAmount", "peakMonthlyAmount")
     VALUES
       ('grant-t1','t1','*','op-66','trusted 66',NULL,NULL,900.00,900.00),
       ('grant-t2','t2','*','op-66','trusted 66',NULL,NULL,900.00,900.00),
       ('grant-t3','t3','*','op-66','trusted 66',NULL,NULL,600.00,900.00),
       ('grant-t4','t4','*','op-66','revoked 66',CURRENT_TIMESTAMP,'op-revoker-66',900.00,900.00),
       ('grant-t5','t5','*','op-66','trusted 66',NULL,NULL,900.00,900.00),
       ('grant-t6','t6','*','op-66','trusted 66',NULL,NULL,900.00,900.00)`,
  );
  // t2: OPEN top-up already invoiced 200 (never charged twice).
  // t3: PAID-but-unapplied initial deposit 300 (sweep self-heal).
  // t4: PAID-but-unapplied on revoked grant (sentinel, no sweep).
  await owner.query(
    `INSERT INTO "Invoice"
       (id, "tenantId", number, status, subtotal, total, metadata)
     VALUES
       ('inv-t2-open','t2','INV-66-T2','OPEN',200.00,200.00,
        '{"trustedDepositAmount":200,"trustedDepositKind":"topup"}'::jsonb),
       ('inv-t3-paid','t3','INV-66-T3','PAID',300.00,300.00,
        '{"trustedDepositAmount":300,"trustedDepositKind":"initial"}'::jsonb),
       ('inv-t4-paid','t4','INV-66-T4','PAID',300.00,300.00,
        '{"trustedDepositAmount":300,"trustedDepositKind":"initial"}'::jsonb)`,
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
      applicationName: 'ecomate-platform-golden-packet66e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('monthEndTopUp whole-op (billing.money, flag ON in golden only)', () => {
  it('bill above peak: exact amount row=audit, peak raised, shape kept', async () => {
    const result = await service('billing.money').monthEndTopUp('t1', 1200.5);
    expect(result).toEqual({
      requiredDeposit: 1200.5,
      depositTopUpDue: 300.5,
      totalDue: 1501,
      newPeak: 1200.5,
      depositHeld: 900,
      unpaidDepositDue: 0,
    });
    expect(await grantFor('t1')).toMatchObject({
      id: 'grant-t1', held: '900.00', peak: '1200.50',
    });
    const audits = await auditsFor('t1');
    expect(audits).toHaveLength(1);
    expect(audits[0].entityId).toBe('grant-t1');
    expect(audits[0].after).toEqual({
      monthBill: '1200.50', requiredDeposit: '1200.50',
      depositTopUpDue: '300.50', newPeak: '1200.50',
      depositHeld: '900.00', unpaidDepositDue: '0.00',
    });
    expect(JSON.stringify(audits[0])).not.toContain('TenantSecret66');
  });

  it('bill below peak: no top-up, peak row unchanged, exact audit', async () => {
    const result = await service('billing.money').monthEndTopUp('t1', 800);
    expect(result).toMatchObject({
      requiredDeposit: 1200.5, depositTopUpDue: 300.5, totalDue: 1100.5,
    });
    expect((await grantFor('t1')).peak).toBe('1200.50');
    const audits = await auditsFor('t1');
    expect(audits).toHaveLength(2);
    expect(audits[1].after).toEqual({
      monthBill: '800.00', requiredDeposit: '1200.50',
      depositTopUpDue: '300.50', newPeak: '1200.50',
      depositHeld: '900.00', unpaidDepositDue: '0.00',
    });
  });

  it('unpaid OPEN top-up counts toward cover (never charged twice)', async () => {
    const result = await service('billing.money').monthEndTopUp('t2', 1200);
    // 1200 required - 900 held - 200 already invoiced = 100.
    expect(result).toMatchObject({
      requiredDeposit: 1200, depositTopUpDue: 100, totalDue: 1300,
      depositHeld: 900, unpaidDepositDue: 200,
    });
    expect((await grantFor('t2')).peak).toBe('1200.00');
    const audits = await auditsFor('t2');
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toEqual({
      monthBill: '1200.00', requiredDeposit: '1200.00',
      depositTopUpDue: '100.00', newPeak: '1200.00',
      depositHeld: '900.00', unpaidDepositDue: '200.00',
    });
  });

  it('paid-unapplied deposit sweeps into held before calc', async () => {
    const result = await service('billing.money').monthEndTopUp('t3', 1000);
    // Sweep: held 600+300=900; top-up 1000-900=100.
    expect(result).toMatchObject({
      requiredDeposit: 1000, depositTopUpDue: 100, totalDue: 1100,
      depositHeld: 900, unpaidDepositDue: 0,
    });
    expect(await grantFor('t3')).toMatchObject({ held: '900.00', peak: '1000.00' });
    expect((await invoiceMeta('inv-t3-paid')).trustedDepositAppliedAt).toBeTruthy();
    const audits = await auditsFor('t3');
    expect(audits).toHaveLength(1);
    expect(audits[0].after.depositHeld).toBe('900.00');
  });

  it('no/revoked grant: null, no audit, no sweep side effect', async () => {
    expect(await service('billing.money').monthEndTopUp('t-missing', 5000)).toBeNull();
    expect(await service('billing.money').monthEndTopUp('t4', 5000)).toBeNull();
    expect(await auditsFor('t4')).toHaveLength(0);
    expect(await grantFor('t4')).toMatchObject({ held: '900.00', peak: '900.00' });
    expect((await invoiceMeta('inv-t4-paid')).trustedDepositAppliedAt).toBeUndefined();
  });

  it('concurrent month-ends serialise; peak exact, audits exact', async () => {
    const [a, b] = await Promise.all([
      service('billing.money').monthEndTopUp('t5', 1200),
      service('billing.money').monthEndTopUp('t5', 1200),
    ]);
    // Repeat returns same top-up (caller invoice guard owns
    // exactly-once invoicing, Prisma parity).
    expect(a.depositTopUpDue).toBe(300);
    expect(b.depositTopUpDue).toBe(300);
    expect((await grantFor('t5')).peak).toBe('1200.00');
    const audits = await auditsFor('t5');
    expect(audits).toHaveLength(2);
    for (const audit of audits) {
      expect(audit.after).toEqual({
        monthBill: '1200.00', requiredDeposit: '1200.00',
        depositTopUpDue: '300.00', newPeak: '1200.00',
        depositHeld: '900.00', unpaidDepositDue: '0.00',
      });
    }
  });

  it('audit-failure rollback (D1 fail-closed), flag OFF stays Prisma', async () => {
    await expect(
      db.withPlatform(
        mintSystemContext({
          job: 'billing-trusted-month-end',
          purpose: 'billing.money',
          operationClass: 'money',
        }),
        (tx) => monthEndTopUpWholeOpRow(tx, 't6', 1500),
        {
          audit: {
            tenantId: 'tenant-missing',
            action: 'billing.trusted_postpaid.month_end',
            entity: 'PostpaidGrant',
            entityId: 'grant-t6',
          },
        },
      ),
    ).rejects.toThrow();
    expect((await grantFor('t6')).peak).toBe('900.00');
    expect(await auditsFor('t6')).toHaveLength(0);

    await expect(
      service('').monthEndTopUp('t6', 1500),
    ).rejects.toThrow(/Prisma touched/);
    expect((await grantFor('t6')).peak).toBe('900.00');
  });
});
