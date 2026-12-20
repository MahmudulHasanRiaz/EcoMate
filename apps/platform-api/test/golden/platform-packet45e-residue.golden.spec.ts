/**
 * Golden, Packet45 batch E platform residue: billing caller-tx
 * leaf whole-op. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Scope: OffersService.recordRedemption was a caller-tx-only
 * primitive (Packet32-D leaf recordRedemptionRow; jobs wrapped
 * the standalone renewal leg with an inline Packet34-D
 * dual-path). Packet45-E adds the standalone (tx=null) whole-op
 * dual-path under the existing 'billing.money' closure/purpose
 * (flag OFF in production, no registry key/env change) and jobs
 * delegates to it: coupon FOR UPDATE + redemption row +
 * cap-conditional counter, exact bignumber audit discount
 * (HALF_UP 2dp once), D1 audit descriptor in-tx fail-closed —
 * duplicate (couponId, tenantId) and cap refusal roll back
 * with no AuditLog row and no counter move (exactly-once).
 * Missing coupon 404s pre-insert (Prisma FK/P2025; stronger).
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
import { OffersService } from '../../src/billing/offers.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const OP = '22222222-2222-4222-8222-222222222222';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TENANT2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACTOR = { id: OP, role: 'BILLING' };

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TABLE "Coupon" (
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE,
  "maxRedemptions" INT, "redeemedCount" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3));
CREATE TABLE "CouponRedemption" (
  id TEXT PRIMARY KEY, "couponId" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL, "invoiceId" TEXT,
  "createdAt" TIMESTAMP(3),
  UNIQUE ("couponId", "tenantId"));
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
  return new OffersService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    {} as never,
    undefined,
    db as never,
    flags(closures),
  );
}
async function seedCoupon(maxRedemptions: number | null = null, redeemedCount = 0) {
  seq += 1;
  const id = `cp-45e-${seq}`;
  const code = `CODE45E${seq}`;
  await owner.query(
    `INSERT INTO "Coupon" (id,code,"maxRedemptions","redeemedCount","createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,now(),now())`,
    [id, code, maxRedemptions, redeemedCount],
  );
  return { id, code };
}
async function couponState(id: string) {
  const { rows } = await owner.query(
    `SELECT "redeemedCount" AS count,
       (SELECT COUNT(*)::int FROM "CouponRedemption" WHERE "couponId"=$1) AS redemptions
     FROM "Coupon" WHERE id=$1`,
    [id],
  );
  return rows[0];
}
async function auditRows(entityId: string) {
  const { rows } = await owner.query(
    `SELECT "actorType","actorId","tenantId",action,after FROM "AuditLog"
     WHERE "entityId"=$1 ORDER BY "createdAt", ctid`,
    [entityId],
  );
  return rows;
}
const renewal = (discount = 100, code?: string) => ({
  identity: { systemJob: 'billing-renewal-invoices' },
  audit: { code, discount, invoiceStatus: 'OPEN' },
});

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
      applicationName: 'ecomate-platform-golden-packet45e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('recordRedemption standalone whole-op (billing.money, flag ON in golden only)', () => {
  it('renewal redemption lands once, one in-tx SYSTEM audit, exact discount, code read in-tx', async () => {
    const cp = await seedCoupon();
    await service('billing.money').recordRedemption(
      null, cp.id, TENANT, 'inv-45e-1', renewal(900.105),
    );
    expect(await couponState(cp.id)).toEqual({ count: 1, redemptions: 1 });
    const audits = await auditRows(cp.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'billing.offer.redeemed',
      actorType: 'SYSTEM',
      tenantId: TENANT,
      after: {
        code: cp.code,
        invoiceId: 'inv-45e-1',
        discount: 900.11,
        invoiceStatus: 'OPEN',
      },
    });
  });

  it('operator actor audits PLATFORM with actorId', async () => {
    const cp = await seedCoupon();
    await service('billing.money').recordRedemption(null, cp.id, TENANT, null, {
      identity: { actor: ACTOR },
      audit: { discount: 0.1 + 0.2, invoiceStatus: 'PAID' },
    });
    expect(await couponState(cp.id)).toEqual({ count: 1, redemptions: 1 });
    const audits = await auditRows(cp.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'PLATFORM',
      actorId: OP,
      after: { code: cp.code, invoiceId: null, discount: 0.3 },
    });
  });

  it('duplicate tenant redemption rolls back: P2002 shape, counter+audit unmoved', async () => {
    const cp = await seedCoupon();
    const svc = service('billing.money');
    await svc.recordRedemption(null, cp.id, TENANT, 'inv-1', renewal());
    await expect(
      svc.recordRedemption(null, cp.id, TENANT, 'inv-2', renewal()),
    ).rejects.toMatchObject({ code: 'P2002' });
    expect(await couponState(cp.id)).toEqual({ count: 1, redemptions: 1 });
    expect(await auditRows(cp.id)).toHaveLength(1);
  });

  it('cap reached: refusal rolls back redemption row, no audit', async () => {
    const cp = await seedCoupon(1, 1);
    await expect(
      service('billing.money').recordRedemption(
        null, cp.id, TENANT, 'inv-1', renewal(),
      ),
    ).rejects.toThrow('reached its redemption limit');
    expect(await couponState(cp.id)).toEqual({ count: 1, redemptions: 0 });
    expect(await auditRows(cp.id)).toHaveLength(0);
  });

  it('concurrent redemptions, cap 1, two tenants: exactly one spender, one audit', async () => {
    const cp = await seedCoupon(1, 0);
    const svc = service('billing.money');
    const results = await Promise.allSettled([
      svc.recordRedemption(null, cp.id, TENANT, 'inv-1', renewal()),
      svc.recordRedemption(null, cp.id, TENANT2, 'inv-2', renewal()),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await couponState(cp.id)).toEqual({ count: 1, redemptions: 1 });
    expect(await auditRows(cp.id)).toHaveLength(1);
  });

  it('missing coupon 404 no audit; no identity / unregistered job / flag OFF stays Prisma', async () => {
    const cp = await seedCoupon();
    await expect(
      service('billing.money').recordRedemption(
        null, 'cp-missing', TENANT, 'inv-1', renewal(),
      ),
    ).rejects.toThrow('Coupon not found');
    await expect(
      service('billing.money').recordRedemption(null, cp.id, TENANT, 'inv-1'),
    ).rejects.toThrow(/Prisma touched/);
    await expect(
      service('billing.money').recordRedemption(null, cp.id, TENANT, 'inv-1', {
        identity: { systemJob: 'billing-not-registered' },
      } as never),
    ).rejects.toThrow(/Prisma touched/);
    await expect(
      service('').recordRedemption(null, cp.id, TENANT, 'inv-1', renewal()),
    ).rejects.toThrow(/Prisma touched/);
    expect(await couponState(cp.id)).toEqual({ count: 0, redemptions: 0 });
    expect(await auditRows(cp.id)).toHaveLength(0);
  });
});
