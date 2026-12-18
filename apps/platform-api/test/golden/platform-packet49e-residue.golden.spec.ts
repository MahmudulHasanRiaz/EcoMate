/**
 * Golden, Packet49 batch E platform residue: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: every billing caller-tx primitive was promoted to a
 * standalone whole-op in Packets 42-47E, Packet48-E serialised
 * nextInvoiceNumber inside SQL whole-ops. The last pinned
 * helpers were trustedGrant/unpaidDepositDue (2 singles).
 * Packet49-E deepens BillingModeService.disableTrusted into a
 * billing.writes whole-op: conditional revoke + exact
 * post-disable status snapshot (held/peak/unpaid-due) commit in
 * ONE tx with the D1 audit descriptor in-tx fail-closed —
 * previously the SQL leg wrote, then re-read status via
 * getTrustedStatus (Prisma when billing.reads OFF: split pools,
 * racy snapshot, float audit amounts). Exact bignumber HALF_UP
 * 2dp rounding-once per deposit invoice, held money never
 * released by disabling, tenant secret never selected.
 * Existing 'billing.writes' closure/purpose, flag OFF in
 * production (ON in golden only), no registry/env change.
 * Prisma leg byte-identical. Leads claim legs untouched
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
import { BillingModeService } from '../../src/billing/billing-mode.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const OP = '22222222-2222-4222-8222-222222222222';
const ACTOR = { id: OP, role: 'BILLING' };
const SECRET = 'packet49e-secret-sentinel';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  "secretToken" TEXT);
CREATE TABLE "PostpaidGrant" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, metric TEXT NOT NULL,
  "grantedById" TEXT, reason TEXT, "revokedAt" TIMESTAMP(3),
  "revokedById" TEXT,
  "depositHeldAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "peakMonthlyAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("tenantId", metric));
CREATE TABLE "Invoice" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  status "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
  metadata JSONB NOT NULL DEFAULT '{}');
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
const uid = (p: string) => `${p}-49e-${++seq}`;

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
async function seedTrusted() {
  const tenantId = uid('tenant');
  const grantId = uid('grant');
  await owner.query(
    `INSERT INTO "Tenant" (id,name,slug,"secretToken") VALUES ($1,$2,$3,$4)`,
    [tenantId, tenantId, tenantId, SECRET],
  );
  await owner.query(
    `INSERT INTO "PostpaidGrant"
       (id,"tenantId",metric,"grantedById",reason,
        "depositHeldAmount","peakMonthlyAmount")
     VALUES ($1,$2,'*',$3,'trusted',900,1200)`,
    [grantId, tenantId, OP],
  );
  const invoices: Array<[string, string, unknown]> = [
    [uid('inv'), 'OPEN', { trustedDepositKind: 'initial', trustedDepositAmount: 250.005 }],
    [uid('inv'), 'OPEN', { trustedDepositKind: 'topup', trustedDepositAmount: 0.005 }],
    [uid('inv'), 'OPEN', { trustedDepositKind: 'topup', trustedDepositAmount: 500, trustedDepositAppliedAt: '2026-12-01T00:00:00.000Z' }],
    [uid('inv'), 'PAID', { trustedDepositKind: 'topup', trustedDepositAmount: 700 }],
    [uid('inv'), 'OPEN', { trustedDepositKind: 'other', trustedDepositAmount: 800 }],
  ];
  for (const [id, status, metadata] of invoices) {
    await owner.query(
      `INSERT INTO "Invoice" (id,"tenantId",status,metadata)
       VALUES ($1,$2,$3::"InvoiceStatus",$4::jsonb)`,
      [id, tenantId, status, JSON.stringify(metadata)],
    );
  }
  return { tenantId, grantId };
}
async function auditRows(entityId: string) {
  const { rows } = await owner.query(
    `SELECT "actorType","actorId","tenantId",action,before,after
     FROM "AuditLog" WHERE "entityId"=$1 ORDER BY "createdAt", ctid`,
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
      applicationName: 'ecomate-platform-golden-packet49e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('disableTrusted whole-op (billing.writes, flag ON in golden only)', () => {
  it('revoke + exact status + audit in one tx, held kept, no secret, no Prisma', async () => {
    const { tenantId, grantId } = await seedTrusted();
    // billing.reads deliberately OFF: status must come from the
    // write tx itself, never a Prisma/read re-read.
    const status = await service('billing.writes').disableTrusted(
      tenantId,
      OP,
      ACTOR,
    );
    // Exact per-invoice HALF_UP once: 250.005->250.01, 0.005->0.01;
    // applied/PAID/other-kind excluded.
    expect(status).toMatchObject({
      enabled: false,
      depositHeld: 900,
      peakMonthly: 1200,
      requiredDeposit: 1200,
      unpaidDepositDue: 250.02,
      currency: 'BDT',
      reason: 'trusted',
    });
    expect(JSON.stringify(status)).not.toContain(SECRET);
    const grant = await owner.query(
      `SELECT "revokedAt" IS NOT NULL AS revoked, "revokedById",
              "depositHeldAmount"::text AS held,
              "peakMonthlyAmount"::text AS peak
       FROM "PostpaidGrant" WHERE id=$1`,
      [grantId],
    );
    expect(grant.rows).toEqual([
      { revoked: true, revokedById: OP, held: '900.00', peak: '1200.00' },
    ]);
    const audits = await auditRows(grantId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'billing.trusted_postpaid.disabled',
      actorType: 'PLATFORM',
      actorId: OP,
      tenantId,
      after: { depositHeld: 900, peakMonthly: 1200 },
    });
    expect(JSON.stringify(audits)).not.toContain(SECRET);
  });

  it('concurrent disables: one wins, loser NotFound, exactly one audit', async () => {
    const { tenantId, grantId } = await seedTrusted();
    const svc = service('billing.writes');
    const results = await Promise.allSettled([
      svc.disableTrusted(tenantId, OP, ACTOR),
      svc.disableTrusted(tenantId, OP, ACTOR),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason)).toContain(
      'Tenant does not have trusted postpaid enabled',
    );
    expect(await auditRows(grantId)).toHaveLength(1);
  });

  it('repeat disable rolls back: no second audit, held/peak unmoved', async () => {
    const { tenantId, grantId } = await seedTrusted();
    const svc = service('billing.writes');
    await svc.disableTrusted(tenantId, OP, ACTOR);
    await expect(svc.disableTrusted(tenantId, OP, ACTOR)).rejects.toThrow(
      'Tenant does not have trusted postpaid enabled',
    );
    expect(await auditRows(grantId)).toHaveLength(1);
    const grant = await owner.query(
      `SELECT "depositHeldAmount"::text AS held FROM "PostpaidGrant" WHERE id=$1`,
      [grantId],
    );
    expect(grant.rows).toEqual([{ held: '900.00' }]);
  });

  it('no grant / flag OFF stays Prisma, state unmoved', async () => {
    const { tenantId, grantId } = await seedTrusted();
    await expect(
      service('billing.writes').disableTrusted('tenant-missing-49e', OP, ACTOR),
    ).rejects.toThrow('Tenant does not have trusted postpaid enabled');
    await expect(
      service('').disableTrusted(tenantId, OP, ACTOR),
    ).rejects.toThrow(/Prisma touched/);
    const grant = await owner.query(
      `SELECT "revokedAt" FROM "PostpaidGrant" WHERE id=$1`,
      [grantId],
    );
    expect(grant.rows[0].revokedAt).toBeNull();
    expect(await auditRows(grantId)).toHaveLength(0);
  });
});
