/**
 * Golden, Packet44 batch E platform residue: billing caller-tx
 * leaf whole-op. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Scope: BillingModeService.applyPaidDeposit was a caller-tx-only
 * primitive (Packet32-D leaf applyPaidDepositRow; jobs wrapped it
 * with an inline dual-path). Packet44-E adds the standalone
 * (tx=null) whole-op dual-path under the existing 'billing.money'
 * closure/purpose (flag OFF in production, no registry/env
 * change) and jobs delegates to it: FOR UPDATE exactly-once
 * metadata flag + held increment, exact money, D1 audit
 * descriptor in-tx fail-closed ONLY when a deposit was actually
 * applied by this tx (gated audit — missing / OPEN /
 * already-applied sentinel-rolls back, no AuditLog spam, exact
 * Prisma { applied } shape). Missing grant keeps Prisma
 * semantics (flag applied + post-commit log, never roll back).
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
import { BillingModeService } from '../../src/billing/billing-mode.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const OP = '22222222-2222-4222-8222-222222222222';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACTOR = { id: OP, role: 'BILLING' };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "InvoiceStatus" AS ENUM ('OPEN','PAID','VOID');
CREATE TABLE "Invoice" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  status "InvoiceStatus" NOT NULL, metadata JSONB DEFAULT '{}',
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3));
CREATE TABLE "PostpaidGrant" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, metric TEXT NOT NULL,
  "depositHeldAmount" NUMERIC(12,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  UNIQUE ("tenantId", metric));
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
  return new BillingModeService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    undefined,
    db as never,
    flags(closures),
  );
}
async function seedInvoice(status: string, amount: number, tenant = TENANT) {
  seq += 1;
  const id = `inv-44e-${seq}`;
  await owner.query(
    `INSERT INTO "Invoice" (id,"tenantId",status,metadata,"createdAt","updatedAt")
     VALUES ($1,$2,$3,$4::jsonb,now(),now())`,
    [
      id,
      tenant,
      status,
      JSON.stringify({
        trustedDepositAmount: amount,
        trustedDepositKind: 'initial',
      }),
    ],
  );
  return id;
}
async function seedGrant(tenant = TENANT, held = '0.00') {
  seq += 1;
  await owner.query(
    `INSERT INTO "PostpaidGrant" (id,"tenantId",metric,"depositHeldAmount","createdAt","updatedAt")
     VALUES ($1,$2,'*',$3,now(),now())
     ON CONFLICT ("tenantId",metric) DO UPDATE SET "depositHeldAmount"=$3`,
    [`grant-44e-${seq}`, tenant, held],
  );
}
async function held(tenant = TENANT) {
  const { rows } = await owner.query(
    `SELECT "depositHeldAmount"::text AS held FROM "PostpaidGrant" WHERE "tenantId"=$1 AND metric='*'`,
    [tenant],
  );
  return rows[0]?.held ?? null;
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
      applicationName: 'ecomate-platform-golden-packet44e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('applyPaidDeposit standalone whole-op (billing.money, flag ON in golden only)', () => {
  it('PAID deposit lands in held exactly once, one in-tx audit row; replay no audit', async () => {
    await seedGrant(TENANT, '100.00');
    const inv = await seedInvoice('PAID', 900.1);
    const svc = service('billing.money');
    expect(await svc.applyPaidDeposit(null, inv, { actor: ACTOR })).toEqual({
      applied: 900.1,
    });
    expect(await held()).toBe('1000.10');
    const audits = await auditRows(inv);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'billing.trusted_postpaid.deposit_applied',
      actorType: 'PLATFORM',
      actorId: OP,
      tenantId: TENANT,
      after: { applied: 900.1 },
    });
    expect(await svc.applyPaidDeposit(null, inv, { actor: ACTOR })).toEqual({
      applied: 0,
    });
    expect(await held()).toBe('1000.10');
    expect(await auditRows(inv)).toHaveLength(1);
  });

  it('exact money: 0.10 held + 0.20 deposit = 0.30, system-job identity audits SYSTEM', async () => {
    const tenant = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await seedGrant(tenant, '0.10');
    const inv = await seedInvoice('PAID', 0.2, tenant);
    expect(
      await service('billing.money').applyPaidDeposit(null, inv, {
        systemJob: 'billing.trusted-deposit-sweep',
      }),
    ).toEqual({ applied: 0.2 });
    expect(await held(tenant)).toBe('0.30');
    const audits = await auditRows(inv);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: 'SYSTEM', tenantId: tenant });
  });

  it('OPEN / missing invoice -> applied 0, zero audit rows, held unchanged', async () => {
    await seedGrant(TENANT, '500.00');
    const open = await seedInvoice('OPEN', 300);
    const svc = service('billing.money');
    expect(await svc.applyPaidDeposit(null, open, { actor: ACTOR })).toEqual({
      applied: 0,
    });
    expect(
      await svc.applyPaidDeposit(null, 'inv-missing', { actor: ACTOR }),
    ).toEqual({ applied: 0 });
    expect(await held()).toBe('500.00');
    expect(await auditRows(open)).toHaveLength(0);
  });

  it('missing grant: flagged applied + audit, no held row invented', async () => {
    const tenant = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const inv = await seedInvoice('PAID', 250, tenant);
    expect(
      await service('billing.money').applyPaidDeposit(null, inv, {
        actor: ACTOR,
      }),
    ).toEqual({ applied: 250 });
    expect(await held(tenant)).toBeNull();
    expect(await auditRows(inv)).toHaveLength(1);
    const { rows } = await owner.query(
      `SELECT metadata->>'trustedDepositAppliedAt' AS flag FROM "Invoice" WHERE id=$1`,
      [inv],
    );
    expect(rows[0].flag).toBeTruthy();
  });

  it('concurrent applies, one invoice: exactly one spender, one audit row', async () => {
    await seedGrant(TENANT, '0.00');
    const inv = await seedInvoice('PAID', 700);
    const svc = service('billing.money');
    const results = await Promise.all([
      svc.applyPaidDeposit(null, inv, { actor: ACTOR }),
      svc.applyPaidDeposit(null, inv, { actor: ACTOR }),
    ]);
    expect(results.map((r) => r.applied).sort((a, b) => a - b)).toEqual([
      0, 700,
    ]);
    expect(await held()).toBe('700.00');
    expect(await auditRows(inv)).toHaveLength(1);
  });

  it('no identity / unregistered job / flag OFF stays Prisma (forbidden here)', async () => {
    await seedGrant(TENANT, '0.00');
    const inv = await seedInvoice('PAID', 100);
    await expect(service('billing.money').applyPaidDeposit(null, inv)).rejects.toThrow(
      /Prisma touched/,
    );
    await expect(
      service('billing.money').applyPaidDeposit(null, inv, {
        systemJob: 'billing-not-registered',
      } as never),
    ).rejects.toThrow(/Prisma touched/);
    await expect(
      service('').applyPaidDeposit(null, inv, { actor: ACTOR }),
    ).rejects.toThrow(/Prisma touched/);
    expect(await auditRows(inv)).toHaveLength(0);
    expect(await held()).toBe('0.00');
  });
});
