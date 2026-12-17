/**
 * Golden, Packet43 batch E platform residue: billing caller-tx
 * leaf whole-op. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Scope: InvoiceService.applyOpenCredit was a caller-tx-only
 * primitive (Packet32-D leaf applyOpenCreditRow). Packet43-E adds
 * the standalone (tx=null) whole-op dual-path under the existing
 * 'billing.money' closure/purpose (flag OFF in production, no
 * registry/env change): oldest-first conditional claim +
 * split-excess, D1 audit descriptor in-tx fail-closed ONLY when
 * credit was actually applied by this tx (gated audit —
 * already-covered / no open notes / claim lost sentinel-rolls
 * back, no AuditLog spam, exact Prisma { applied } shape).
 * Caller-tx legs keep the Prisma primitive byte-identical.
 * Leads claim legs untouched (claim-soak/D6 gate respected;
 * packet41e audit-null golden re-run separately).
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
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3));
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
async function seedInvoice(total: string, paid = '0') {
  seq += 1;
  const id = `inv-43e-${seq}`;
  await owner.query(
    `INSERT INTO "Invoice" (id,"tenantId",number,status,subtotal,discount,tax,total,currency,kind,"createdAt","updatedAt")
     VALUES ($1,$2,$3,'OPEN',$4,0,0,$4,'BDT','MANUAL',now(),now())`,
    [id, TENANT, `INV-2612-${String(seq).padStart(4, '0')}`, total],
  );
  if (paid !== '0') {
    await owner.query(`INSERT INTO "Payment" VALUES ($1,$2,$3)`, [
      `pay-43e-${seq}`,
      id,
      paid,
    ]);
  }
  return id;
}
async function seedNote(amount: string, ageSeconds: number) {
  seq += 1;
  const id = `note-43e-${seq}`;
  await owner.query(
    `INSERT INTO "CreditNote" (id,"tenantId",amount,currency,reason,"appliedInvoiceId","createdAt","updatedAt")
     VALUES ($1,$2,$3,'BDT','seed',NULL,now() - ($4 || ' seconds')::interval,now())`,
    [id, TENANT, amount, String(ageSeconds)],
  );
  return id;
}
async function auditRows(entityId: string) {
  const { rows } = await owner.query(
    `SELECT "actorType","actorId","tenantId",action,before,after FROM "AuditLog" WHERE "entityId"=$1 ORDER BY "createdAt", ctid`,
    [entityId],
  );
  return rows;
}
async function clearNotes() {
  await owner.query(`DELETE FROM "CreditNote" WHERE "tenantId"=$1`, [TENANT]);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(`INSERT INTO "Tenant" VALUES ($1,'bill-co','Bill Co')`, [
    TENANT,
  ]);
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
      applicationName: 'ecomate-platform-golden-packet43e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('applyOpenCredit standalone whole-op (billing.money, flag ON in golden only)', () => {
  it('oldest-first whole + split excess, exact applied, one in-tx audit row', async () => {
    await clearNotes();
    const inv = await seedInvoice('1000.00');
    const n1 = await seedNote('300.00', 120);
    const n2 = await seedNote('900.00', 60);
    const result = await service('billing.money').applyOpenCredit(
      null,
      TENANT,
      inv,
      { actor: ACTOR },
    );
    expect(result).toEqual({ applied: 1000 });
    const { rows } = await owner.query(
      `SELECT id, amount::text AS amount, reason, "appliedInvoiceId" FROM "CreditNote" WHERE "tenantId"=$1 ORDER BY "createdAt", id`,
      [TENANT],
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ id: n1, appliedInvoiceId: inv });
    expect(rows[1]).toMatchObject({ id: n2, appliedInvoiceId: inv });
    expect(rows[2]).toMatchObject({
      amount: '200.00',
      appliedInvoiceId: null,
    });
    expect(rows[2].reason).toMatch(/^Credit remainder from invoice INV-2612-/);
    const audits = await auditRows(inv);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'billing.invoice.credit-applied',
      actorType: 'PLATFORM',
      actorId: OP,
      tenantId: TENANT,
      after: { applied: 1000 },
    });
  });

  it('exact money: 0.10 + 0.20 covers 0.30, no split note', async () => {
    await clearNotes();
    const inv = await seedInvoice('0.30');
    await seedNote('0.10', 120);
    await seedNote('0.20', 60);
    const result = await service('billing.money').applyOpenCredit(
      null,
      TENANT,
      inv,
      { actor: ACTOR },
    );
    expect(result).toEqual({ applied: 0.3 });
    const { rows } = await owner.query(
      `SELECT count(*)::text AS c FROM "CreditNote" WHERE "tenantId"=$1 AND "appliedInvoiceId" IS NULL`,
      [TENANT],
    );
    expect(rows[0].c).toBe('0');
    expect(await auditRows(inv)).toHaveLength(1);
  });

  it('already covered / no open notes -> applied 0, zero audit rows', async () => {
    await clearNotes();
    const covered = await seedInvoice('100.00', '100.00');
    await seedNote('50.00', 60);
    expect(
      await service('billing.money').applyOpenCredit(null, TENANT, covered, {
        actor: ACTOR,
      }),
    ).toEqual({ applied: 0 });
    expect(await auditRows(covered)).toHaveLength(0);
    await clearNotes();
    const owing = await seedInvoice('100.00');
    expect(
      await service('billing.money').applyOpenCredit(null, TENANT, owing, {
        actor: ACTOR,
      }),
    ).toEqual({ applied: 0 });
    expect(await auditRows(owing)).toHaveLength(0);
  });

  it('concurrent invoices, one note: exactly one spender, one audit row total', async () => {
    await clearNotes();
    const a = await seedInvoice('500.00');
    const b = await seedInvoice('500.00');
    await seedNote('500.00', 60);
    const svc = service('billing.money');
    const results = await Promise.all([
      svc.applyOpenCredit(null, TENANT, a, { actor: ACTOR }),
      svc.applyOpenCredit(null, TENANT, b, { actor: ACTOR }),
    ]);
    expect(results.map((r) => r.applied).sort()).toEqual([0, 500]);
    const audits = [...(await auditRows(a)), ...(await auditRows(b))];
    expect(audits).toHaveLength(1);
    const { rows } = await owner.query(
      `SELECT count(*)::text AS c FROM "CreditNote" WHERE "tenantId"=$1 AND "appliedInvoiceId" IS NOT NULL`,
      [TENANT],
    );
    expect(rows[0].c).toBe('1');
  });

  it('missing invoice 404s; no identity / flag OFF stays Prisma (forbidden here)', async () => {
    await clearNotes();
    await expect(
      service('billing.money').applyOpenCredit(null, TENANT, 'inv-missing', {
        actor: ACTOR,
      }),
    ).rejects.toThrow('Invoice not found');
    const inv = await seedInvoice('100.00');
    await seedNote('100.00', 60);
    await expect(
      service('billing.money').applyOpenCredit(null, TENANT, inv),
    ).rejects.toThrow(/Prisma touched/);
    await expect(
      service('').applyOpenCredit(null, TENANT, inv, { actor: ACTOR }),
    ).rejects.toThrow(/Prisma touched/);
    expect(await auditRows(inv)).toHaveLength(0);
  });
});
