/**
 * Golden, Packet42 batch E platform residue: billing caller-tx
 * leaf whole-op. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Scope: InvoiceService.settleInvoice was a caller-tx-only
 * primitive (Packet32-D leaf settleInvoiceRow). Packet42-E adds
 * the standalone (tx=null) whole-op dual-path under the existing
 * 'billing.money' closure/purpose (flag OFF in production, no
 * registry/env change): conditional OPEN->PAID claim, D1 audit
 * descriptor in-tx fail-closed ONLY on an actual transition by
 * this tx (gated audit — already-PAID / still-owing sentinel-
 * rolls back, no AuditLog spam, exact Prisma balance shape).
 * Caller-tx legs keep the Prisma primitive byte-identical.
 * Leads audit-null legs were already fully wired Packet41-E
 * (golden platform-packet41e); claim-soak/D6 gate untouched.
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
import { InvoiceService } from '../../src/billing/invoice.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const OP = '22222222-2222-4222-8222-222222222222';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOW = new Date('2026-12-18T12:00:00.000Z');
const ACTOR = { id: OP, role: 'BILLING' };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "InvoiceStatus" AS ENUM ('OPEN','PAID','VOID');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TABLE "Tenant" (id TEXT PRIMARY KEY, slug TEXT, name TEXT);
CREATE TABLE "Invoice" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "subscriptionId" TEXT,
  number TEXT UNIQUE NOT NULL, status "InvoiceStatus" NOT NULL,
  subtotal NUMERIC(12,2), discount NUMERIC(12,2), tax NUMERIC(12,2),
  total NUMERIC(12,2), currency TEXT, "dueAt" TIMESTAMP(3),
  "paidAt" TIMESTAMP(3), "periodStart" TIMESTAMP(3),
  "periodEnd" TIMESTAMP(3), notes TEXT, kind "InvoiceKind",
  metadata JSONB DEFAULT '{}', "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3));
CREATE TABLE "Payment" (id TEXT PRIMARY KEY, "invoiceId" TEXT, amount NUMERIC(12,2));
CREATE TABLE "CreditNote" (
  id TEXT PRIMARY KEY, "tenantId" TEXT, amount NUMERIC(12,2),
  currency TEXT, reason TEXT, "appliedInvoiceId" TEXT,
  "createdAt" TIMESTAMP(3));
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
  return new InvoiceService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    { getTax: () => ({ ratePercent: 0, inclusive: false }) } as never,
    db as never,
    flags(closures),
  );
}
async function seedInvoice(total: string, paid: string, credit: string) {
  seq += 1;
  const id = `inv-42e-${seq}`;
  await owner.query(
    `INSERT INTO "Invoice" (id,"tenantId",number,status,subtotal,discount,tax,total,currency,kind,"createdAt","updatedAt")
     VALUES ($1,$2,$3,'OPEN',$4,0,0,$4,'BDT','MANUAL',now(),now())`,
    [id, TENANT, `INV-2612-${String(seq).padStart(4, '0')}`, total],
  );
  if (paid !== '0') {
    await owner.query(
      `INSERT INTO "Payment" VALUES ($1,$2,$3)`,
      [`pay-42e-${seq}`, id, paid],
    );
  }
  if (credit !== '0') {
    await owner.query(
      `INSERT INTO "CreditNote" (id,"tenantId",amount,currency,reason,"appliedInvoiceId","createdAt")
       VALUES ($1,$2,$3,'BDT','seed',$4,now())`,
      [`note-42e-${seq}`, TENANT, credit, id],
    );
  }
  return id;
}
async function auditRows(entityId: string) {
  const { rows } = await owner.query(
    `SELECT "actorType","actorId","tenantId",action,before,after FROM "AuditLog" WHERE "entityId"=$1 ORDER BY "createdAt", ctid`,
    [entityId],
  );
  return rows;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "Tenant" VALUES ($1,'bill-co','Bill Co')`,
    [TENANT],
  );
  db = new PlatformDatabaseService({
    config: {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-platform-golden-packet42e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('settleInvoice standalone whole-op (billing.money, flag ON in golden only)', () => {
  it('OPEN fully covered -> PAID, exact balance, one in-tx audit row', async () => {
    const id = await seedInvoice('1000.00', '600.00', '400.00');
    const svc = service('billing.money');
    const result = await svc.settleInvoice(null, id, NOW, { actor: ACTOR });
    expect(result).toEqual({
      paidAmount: 600,
      creditAmount: 400,
      remaining: 0,
      status: 'PAID',
      total: 1000,
    });
    const { rows } = await owner.query(
      `SELECT status::text AS status, ("paidAt" AT TIME ZONE 'UTC') AS "paidAt" FROM "Invoice" WHERE id=$1`,
      [id],
    );
    expect(rows[0].status).toBe('PAID');
    expect(new Date(rows[0].paidAt).toISOString()).toBe(NOW.toISOString());
    const audits = await auditRows(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'billing.invoice.settled',
      actorType: 'PLATFORM',
      actorId: OP,
      tenantId: TENANT,
      before: { status: 'OPEN' },
      after: { status: 'PAID', total: 1000, paidAmount: 600, creditAmount: 400 },
    });
    // Re-settle: no transition, no second audit row (gated audit).
    const again = await svc.settleInvoice(null, id, NOW, { actor: ACTOR });
    expect(again).toEqual(result);
    expect(await auditRows(id)).toHaveLength(1);
  });

  it('still owing -> stays OPEN, zero audit rows, exact remaining', async () => {
    const id = await seedInvoice('1000.00', '400.00', '100.00');
    const result = await service('billing.money').settleInvoice(
      null,
      id,
      NOW,
      { actor: ACTOR },
    );
    expect(result).toEqual({
      paidAmount: 400,
      creditAmount: 100,
      remaining: 500,
      status: 'OPEN',
      total: 1000,
    });
    expect(await auditRows(id)).toHaveLength(0);
    const { rows } = await owner.query(
      `SELECT status::text AS status, "paidAt" FROM "Invoice" WHERE id=$1`,
      [id],
    );
    expect(rows[0]).toEqual({ status: 'OPEN', paidAt: null });
  });

  it('concurrent settles: exactly one transition, exactly one audit row', async () => {
    const id = await seedInvoice('500.00', '500.00', '0');
    const svc = service('billing.money');
    const settled = await Promise.all([
      svc.settleInvoice(null, id, NOW, { actor: ACTOR }),
      svc.settleInvoice(null, id, NOW, { actor: ACTOR }),
    ]);
    for (const r of settled) expect(r.status).toBe('PAID');
    expect(await auditRows(id)).toHaveLength(1);
  });

  it('missing invoice 404s; flag ON without identity stays Prisma (forbidden here)', async () => {
    await expect(
      service('billing.money').settleInvoice(null, 'inv-missing', NOW, {
        actor: ACTOR,
      }),
    ).rejects.toThrow('Invoice not found');
    const id = await seedInvoice('100.00', '100.00', '0');
    await expect(
      service('billing.money').settleInvoice(null, id, NOW),
    ).rejects.toThrow(/Prisma touched/);
    expect(await auditRows(id)).toHaveLength(0);
  });
});
