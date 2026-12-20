/**
 * Golden, Packet55 batch E platform residue: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet54-E deepened BillingService.updateCoupon. The
 * next unlocked read-then-write billing leaf was
 * BillingService.deleteMethod (deletePaymentMethod): counts +
 * delete ran unlocked, PrepaidDeposit references were never
 * counted (deposit-only method fell through to the Restrict FK,
 * P2003-shaped instead of the 409), and the D1 audit carried the
 * full unlocked row including accountNumber. Packet55-E deepens
 * it into a billing.writes whole-op: method row FOR UPDATE
 * (serialises vs requestDeposit's method lock, updateMethod, a
 * concurrent delete, and FK KEY SHARE from referencing inserts),
 * proof/payment/deposit counts under that lock, narrowed locked
 * snapshot (no accountName/accountNumber/instructions/qrMediaUrl
 * selected) + exact referenceCounts in the audit descriptor
 * in-tx fail-closed. Existing 'billing.writes' closure/purpose,
 * flag OFF in production (ON in golden only), no registry/env
 * change. Prisma leg byte-identical. Leads claim legs untouched
 * (leads audit-null golden re-run separately).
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

const ACTOR = { id: '11111111-1111-4111-8111-111111111155', role: 'BILLING' };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "PaymentMethodType" AS ENUM ('BKASH','NAGAD','ROCKET','BANK','MANUAL');
CREATE TYPE "PaymentMethodVisibility" AS ENUM ('PUBLIC','ADMIN_ONLY');
CREATE TABLE "PaymentMethod" (
  id TEXT PRIMARY KEY, type "PaymentMethodType" NOT NULL, name TEXT NOT NULL,
  "accountName" TEXT, "accountNumber" TEXT, instructions TEXT,
  "qrMediaUrl" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  visibility "PaymentMethodVisibility" NOT NULL DEFAULT 'PUBLIC',
  "sortOrder" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "PaymentProof" (
  id TEXT PRIMARY KEY,
  "methodId" TEXT NOT NULL REFERENCES "PaymentMethod"(id) ON DELETE RESTRICT);
CREATE TABLE "Payment" (
  id TEXT PRIMARY KEY,
  "methodId" TEXT NOT NULL REFERENCES "PaymentMethod"(id) ON DELETE RESTRICT);
CREATE TABLE "PrepaidDeposit" (
  id TEXT PRIMARY KEY,
  "methodId" TEXT REFERENCES "PaymentMethod"(id) ON DELETE RESTRICT);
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
    {} as never, {} as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, undefined,
    db as never,
    flags(closures),
  );
}
async function seedMethod(id: string) {
  await owner.query(
    `INSERT INTO "PaymentMethod" (id, type, name, "accountName",
       "accountNumber", instructions, "isActive", visibility, "sortOrder")
     VALUES ($1,'BKASH','bKash','EcoMate','01700000000','send money',true,'PUBLIC',3)`,
    [id],
  );
}
async function state(id: string) {
  const methods = await owner.query(
    `SELECT id FROM "PaymentMethod" WHERE id=$1`, [id],
  );
  const audits = await owner.query(
    `SELECT before FROM "AuditLog"
     WHERE action='billing.method.delete' AND "entityId"=$1`, [id],
  );
  return { methods: methods.rows, audits: audits.rows };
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
      applicationName: 'ecomate-platform-golden-packet55e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('deleteMethod whole-op (billing.writes, flag ON in golden only)', () => {
  it('unreferenced: row gone, one audit, narrowed before + exact counts, no secret', async () => {
    await seedMethod('m-free');
    const result = await service('billing.writes').deleteMethod(
      'm-free', ACTOR.id, ACTOR,
    );
    expect(result).toEqual({ id: 'm-free', deleted: true });
    const { methods, audits } = await state('m-free');
    expect(methods).toHaveLength(0);
    expect(audits).toHaveLength(1);
    expect(audits[0].before).toEqual({
      id: 'm-free', type: 'BKASH', name: 'bKash', isActive: true,
      visibility: 'PUBLIC', sortOrder: 3,
      referenceCounts: { proofs: 0, payments: 0, deposits: 0 },
    });
    expect(JSON.stringify(audits[0].before)).not.toContain('01700000000');
  });

  it('deposit-only reference is 409, row kept, no audit', async () => {
    await seedMethod('m-deposit');
    await owner.query(
      `INSERT INTO "PrepaidDeposit" (id, "methodId") VALUES ('d1','m-deposit')`,
    );
    await expect(
      service('billing.writes').deleteMethod('m-deposit', ACTOR.id, ACTOR),
    ).rejects.toThrow('referenced by payment proofs, payments or deposits');
    const { methods, audits } = await state('m-deposit');
    expect(methods).toHaveLength(1);
    expect(audits).toHaveLength(0);
  });

  it('proof reference is 409, row kept, no audit', async () => {
    await seedMethod('m-proof');
    await owner.query(
      `INSERT INTO "PaymentProof" (id, "methodId") VALUES ('p1','m-proof')`,
    );
    await expect(
      service('billing.writes').deleteMethod('m-proof', ACTOR.id, ACTOR),
    ).rejects.toThrow('deactivate it instead of deleting');
    const { methods, audits } = await state('m-proof');
    expect(methods).toHaveLength(1);
    expect(audits).toHaveLength(0);
  });

  it('concurrent double delete: exactly one wins, loser 404, one audit', async () => {
    await seedMethod('m-race');
    const settled = await Promise.allSettled([
      service('billing.writes').deleteMethod('m-race', ACTOR.id, ACTOR),
      service('billing.writes').deleteMethod('m-race', ACTOR.id, ACTOR),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const lost = settled.filter((s) => s.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(String((lost[0] as PromiseRejectedResult).reason)).toContain(
      'Payment method not found',
    );
    const { methods, audits } = await state('m-race');
    expect(methods).toHaveLength(0);
    expect(audits).toHaveLength(1);
  });

  it('delete vs referencing deposit insert: exactly one succeeds, state consistent', async () => {
    await seedMethod('m-fk-race');
    const settled = await Promise.allSettled([
      service('billing.writes').deleteMethod('m-fk-race', ACTOR.id, ACTOR),
      owner.query(
        `INSERT INTO "PrepaidDeposit" (id, "methodId") VALUES ('d-race','m-fk-race')`,
      ),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const { methods, audits } = await state('m-fk-race');
    const deposits = await owner.query(
      `SELECT id FROM "PrepaidDeposit" WHERE id='d-race'`,
    );
    if (methods.length === 0) {
      // Delete won: deposit insert FK-failed, audit exactly once.
      expect(deposits.rows).toHaveLength(0);
      expect(audits).toHaveLength(1);
    } else {
      // Deposit won: delete saw the count, 409, no audit.
      expect(deposits.rows).toHaveLength(1);
      expect(audits).toHaveLength(0);
    }
  });

  it('unknown method 404, no audit; flag OFF stays Prisma, state unmoved', async () => {
    await expect(
      service('billing.writes').deleteMethod('m-missing', ACTOR.id, ACTOR),
    ).rejects.toThrow('Payment method not found');
    expect((await state('m-missing')).audits).toHaveLength(0);

    await seedMethod('m-off');
    await expect(
      service('').deleteMethod('m-off', ACTOR.id, ACTOR),
    ).rejects.toThrow(/Prisma touched/);
    const { methods, audits } = await state('m-off');
    expect(methods).toHaveLength(1);
    expect(audits).toHaveLength(0);
  });
});
