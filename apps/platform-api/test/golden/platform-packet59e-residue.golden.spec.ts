/**
 * Golden, Packet59 batch E platform residue: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet58-E deepened RefundService.review REJECTED.
 * The next unlocked read-then-write billing.writes leaf was
 * BillingModeService.revoke (revokePostpaidRow): an unlocked
 * full-row read supplied the active check, then a conditional
 * revokedAt claim ran, and the D1 audit carried only the metric
 * (no held/peak amounts or active state). Packet59-E deepens it
 * into a billing.writes whole-op: grant row FOR UPDATE with
 * narrowed columns (never reason/grantedById/revokedById
 * selected in the locked read), revokedAt IS NULL conditional
 * claim kept, exact bignumber held/peak texts from the locked
 * row shared by row and audit before/after in-tx fail-closed.
 * Held/peak stay recorded, never released. Existing
 * 'billing.writes' closure/purpose (BILLING actor), flag OFF in
 * production (ON in golden only), no registry/env change.
 * Prisma leg byte-identical. Leads claim legs untouched (leads
 * audit-null golden re-run separately).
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
import { BillingModeService } from '../../src/billing/billing-mode.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const ACTOR = { id: '11111111-1111-4111-8111-111111111159', role: 'BILLING' };
const METRIC = 'orders_per_month';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TABLE "Tenant" (id TEXT PRIMARY KEY);
CREATE TABLE "PostpaidGrant" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  metric TEXT NOT NULL,
  "grantedById" TEXT, reason TEXT,
  "revokedAt" TIMESTAMP(3), "revokedById" TEXT,
  "depositHeldAmount" NUMERIC(12,2) NOT NULL DEFAULT 0,
  "peakMonthlyAmount" NUMERIC(12,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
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
async function seedGrant(
  id: string,
  tenantId: string,
  revoked = false,
  held = '900.01',
  peak = '1200.00',
) {
  await owner.query(
    `INSERT INTO "PostpaidGrant" (id, "tenantId", metric, "grantedById",
       reason, "revokedAt", "depositHeldAmount", "peakMonthlyAmount")
     VALUES ($1,$2,$3,'op-0','REASON-SECRET-59',
       CASE WHEN $4 THEN CURRENT_TIMESTAMP ELSE NULL END,
       $5::numeric,$6::numeric)`,
    [id, tenantId, METRIC, revoked, held, peak],
  );
}
async function state(id: string) {
  const grants = await owner.query(
    `SELECT ("revokedAt" IS NOT NULL) AS revoked, "revokedById",
            "depositHeldAmount"::text AS held,
            "peakMonthlyAmount"::text AS peak
     FROM "PostpaidGrant" WHERE id=$1`, [id],
  );
  const audits = await owner.query(
    `SELECT before, after, "tenantId" FROM "AuditLog"
     WHERE action='billing.postpaid.revoked' AND "entityId"=$1`, [id],
  );
  return { grants: grants.rows, audits: audits.rows };
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "Tenant" (id) VALUES ('t1'),('t2'),('t3'),('t4')`,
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
      applicationName: 'ecomate-platform-golden-packet59e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('postpaid revoke whole-op (billing.writes, flag ON in golden only)', () => {
  it('active: revoked + reviewer, held/peak kept, one audit, exact amounts row=audit, no secret', async () => {
    await seedGrant('g1', 't1');
    const result = await service('billing.writes').revoke(
      't1', METRIC, ACTOR.id, ACTOR,
    );
    expect(result.id).toBe('g1');
    expect(result.revokedById).toBe(ACTOR.id);
    expect(String(result.depositHeldAmount)).toBe('900.01');
    expect(String(result.peakMonthlyAmount)).toBe('1200');
    const { grants, audits } = await state('g1');
    expect(grants).toEqual([{
      revoked: true, revokedById: ACTOR.id,
      held: '900.01', peak: '1200.00',
    }]);
    expect(audits).toHaveLength(1);
    expect(audits[0].tenantId).toBe('t1');
    expect(audits[0].before).toEqual({
      metric: METRIC, active: true,
      depositHeldAmount: '900.01', peakMonthlyAmount: '1200.00',
    });
    expect(audits[0].after).toEqual({
      metric: METRIC, active: false,
      depositHeldAmount: '900.01', peakMonthlyAmount: '1200.00',
    });
    expect(JSON.stringify(audits[0])).not.toContain('REASON-SECRET-59');
  });

  it('already revoked: NotFound, row unmoved, no audit', async () => {
    await seedGrant('g2', 't2', true);
    await expect(
      service('billing.writes').revoke('t2', METRIC, ACTOR.id, ACTOR),
    ).rejects.toThrow(
      `No active postpaid grant for "${METRIC}" on this tenant`,
    );
    const { grants, audits } = await state('g2');
    expect(grants[0].revoked).toBe(true);
    expect(grants[0].revokedById).toBeNull();
    expect(audits).toHaveLength(0);
  });

  it('concurrent double revoke: exactly one wins, loser NotFound, one audit', async () => {
    await seedGrant('g3', 't3', false, '99.99', '150.00');
    const settled = await Promise.allSettled([
      service('billing.writes').revoke('t3', METRIC, ACTOR.id, ACTOR),
      service('billing.writes').revoke('t3', METRIC, ACTOR.id, ACTOR),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const lost = settled.filter((s) => s.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(String((lost[0] as PromiseRejectedResult).reason)).toContain(
      'No active postpaid grant',
    );
    const { grants, audits } = await state('g3');
    expect(grants[0].revoked).toBe(true);
    expect(audits).toHaveLength(1);
    expect(audits[0].after.depositHeldAmount).toBe('99.99');
    expect(audits[0].after.peakMonthlyAmount).toBe('150.00');
  });

  it('missing NotFound, no audit; flag OFF stays Prisma, state unmoved', async () => {
    await expect(
      service('billing.writes').revoke('t-missing', METRIC, ACTOR.id, ACTOR),
    ).rejects.toThrow(
      `No active postpaid grant for "${METRIC}" on this tenant`,
    );
    await seedGrant('g4', 't4');
    await expect(
      service('').revoke('t4', METRIC, ACTOR.id, ACTOR),
    ).rejects.toThrow(/Prisma touched/);
    const { grants, audits } = await state('g4');
    expect(grants[0].revoked).toBe(false);
    expect(audits).toHaveLength(0);
  });
});
