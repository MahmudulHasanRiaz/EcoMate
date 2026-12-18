/**
 * Golden, Packet53 batch E platform residue: billing whole-op
 * leaf deepening. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Census: Packet52-E deepened DepositService.requestDeposit. The
 * next unlocked read-then-write money leaf was the shared
 * coupon/offer create (BillingService.createCoupon +
 * OffersService.createOffer on createCouponRow): the offer
 * pre-check raced a concurrent same-code insert into a raw
 * unmapped P2002, and both D1 audits carried the raw input value
 * while the row stored moneyText-rounded (10.005 audited, 10.01
 * stored); a raw 0.004 also minted a 0.00 coupon. Packet53-E
 * deepens it into a billing.writes whole-op: per-code advisory
 * xact lock serialising same-code creates across both entry
 * points, value rounded ONCE exact bignumber HALF_UP 2dp, the
 * same valueText bound into the row and the audit descriptor
 * in-tx fail-closed, rounded-to-zero fail-closed. Existing
 * 'billing.writes' closure/purpose, flag OFF in production (ON
 * in golden only), no registry/env change. Prisma legs
 * byte-identical. No secret columns selected (code probe id
 * only). Leads claim legs untouched (claim-soak gate respected;
 * leads audit-null golden re-run separately).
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
import { OffersService } from '../../src/billing/offers.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const ACTOR = { id: '11111111-1111-4111-8111-111111111153', role: 'BILLING' };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "CouponType" AS ENUM ('PERCENT','FIXED');
CREATE TYPE "CouponDuration" AS ENUM ('ONCE','FOREVER','MONTHS');
CREATE TABLE "Coupon" (
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE,
  type "CouponType" NOT NULL, value DECIMAL(12,2) NOT NULL,
  duration "CouponDuration" NOT NULL, "durationMonths" INT,
  "planIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "maxRedemptions" INT, "redeemedCount" INT NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3), "isActive" BOOLEAN NOT NULL DEFAULT true,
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
  return new OffersService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    {} as never,
    undefined,
    db as never,
    flags(closures),
  );
}
async function counts(code: string) {
  const coupons = await owner.query(
    `SELECT value::text AS value FROM "Coupon" WHERE code=$1`,
    [code],
  );
  const audits = await owner.query(
    `SELECT action, after FROM "AuditLog"
     WHERE action='billing.offer.create' AND after->>'code'=$1`,
    [code],
  );
  return { coupons: coupons.rows, audits: audits.rows };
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
      applicationName: 'ecomate-platform-golden-packet53e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('createOffer whole-op (billing.writes, flag ON in golden only)', () => {
  it('exact value once: row = audit = 10.01, no Prisma', async () => {
    const coupon = await service('billing.writes').createOffer(
      { kind: 'coupon', code: 'save10', type: 'PERCENT', value: 10.005 },
      ACTOR.id,
      ACTOR,
    );
    expect(String(coupon.value)).toBe('10.01');
    const { coupons, audits } = await counts('SAVE10');
    expect(coupons).toEqual([{ value: '10.01' }]);
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toEqual({
      code: 'SAVE10',
      kind: 'coupon',
      type: 'PERCENT',
      value: '10.01',
    });
  });

  it('concurrent same code: exactly one wins, loser 409, one row/audit', async () => {
    const input = {
      kind: 'coupon' as const,
      code: 'RACE10',
      type: 'PERCENT' as const,
      value: 10,
    };
    const settled = await Promise.allSettled([
      service('billing.writes').createOffer(input, ACTOR.id, ACTOR),
      service('billing.writes').createOffer(input, ACTOR.id, ACTOR),
    ]);
    const won = settled.filter((s) => s.status === 'fulfilled');
    const lost = settled.filter((s) => s.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(String((lost[0] as PromiseRejectedResult).reason)).toContain(
      'An offer with this code already exists',
    );
    const { coupons, audits } = await counts('RACE10');
    expect(coupons).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });

  it('duplicate code is the offer 409, no second row/audit', async () => {
    await expect(
      service('billing.writes').createOffer(
        { kind: 'coupon', code: 'SAVE10', type: 'FIXED', value: 100 },
        ACTOR.id,
        ACTOR,
      ),
    ).rejects.toThrow('An offer with this code already exists');
    const { coupons, audits } = await counts('SAVE10');
    expect(coupons).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });

  it('value rounding to 0.00 rolls back: no row, no audit', async () => {
    await expect(
      service('billing.writes').createOffer(
        { kind: 'coupon', code: 'TINY', type: 'PERCENT', value: 0.004 },
        ACTOR.id,
        ACTOR,
      ),
    ).rejects.toThrow('Coupon value must be at least 0.01');
    const { coupons, audits } = await counts('TINY');
    expect(coupons).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('flag OFF stays Prisma, state unmoved', async () => {
    await expect(
      service('').createOffer(
        { kind: 'coupon', code: 'OFF10', type: 'PERCENT', value: 10 },
        ACTOR.id,
        ACTOR,
      ),
    ).rejects.toThrow(/Prisma touched/);
    const { coupons, audits } = await counts('OFF10');
    expect(coupons).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });
});
