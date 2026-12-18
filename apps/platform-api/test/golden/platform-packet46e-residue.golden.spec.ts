/**
 * Golden, Packet46 batch E platform residue: billing caller-tx
 * leaf whole-op. Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Scope: BillingService.applyOneTimePurchaseEffect was a
 * caller-tx-only primitive (Packet32-D leaf
 * applyOneTimePurchaseEffectRow). Packet46-E adds the standalone
 * (tx=null) whole-op dual-path under the existing 'billing.money'
 * closure/purpose (flag OFF in production, no registry key/env
 * change): conditional PENDING/PAID claim + LIMIT_INCREASE /
 * RATE_TIER / FEATURE_UNLOCK effects, exact bignumber per-order
 * rate (HALF_UP 4dp once, Decimal(12,4)), D1 audit descriptor
 * in-tx fail-closed — no purchase / already-applied / concurrent
 * claim loser rolls back with no AuditLog row and no override
 * move (exactly-once). Caller-tx legs keep the Prisma primitive
 * byte-identical. Leads claim legs untouched (claim-soak/D6 gate
 * respected; packet41e audit-null golden re-run separately).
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
import { BillingService } from '../../src/billing/billing.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const OP = '22222222-2222-4222-8222-222222222222';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACTOR = { id: OP, role: 'BILLING' };
const NOW = new Date('2026-12-18T00:00:00.000Z');

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "PurchaseType" AS ENUM ('SETUP_FEE','LIMIT_INCREASE','RATE_TIER','FEATURE_UNLOCK');
CREATE TYPE "PurchaseStatus" AS ENUM ('PENDING','PAID','APPLIED','CANCELLED');
CREATE TABLE "TenantPurchase" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "subscriptionId" TEXT, type "PurchaseType" NOT NULL,
  "feeKey" TEXT NOT NULL, effect JSONB,
  status "PurchaseStatus" NOT NULL DEFAULT 'PENDING',
  "invoiceId" TEXT UNIQUE, "appliedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3));
CREATE TABLE "TenantPricingOverride" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, key TEXT NOT NULL,
  value DECIMAL(12,4) NOT NULL, note TEXT,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  UNIQUE ("tenantId", key));
CREATE TABLE "TenantLimitOverride" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, key TEXT NOT NULL,
  value INT NOT NULL, note TEXT,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  UNIQUE ("tenantId", key));
CREATE TABLE "PlanVersion" (
  id TEXT PRIMARY KEY, limits JSONB NOT NULL DEFAULT '{}');
CREATE TABLE "Subscription" (
  id TEXT PRIMARY KEY, "tenantId" TEXT, "planVersionId" TEXT,
  "entitlementsSnapshot" JSONB NOT NULL DEFAULT '{}',
  "updatedAt" TIMESTAMP(3));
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
  return new BillingService(
    prismaForbidden() as never,
    { record: async () => { throw new Error('audit.record on SQL path'); } } as never,
    {} as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, {} as never,
    undefined,
    db as never,
    flags(closures),
  );
}
async function seedPurchase(
  type: string,
  effect: unknown,
  opts: { status?: string; subscriptionId?: string | null } = {},
) {
  seq += 1;
  const id = `pur-46e-${seq}`;
  const invoiceId = `inv-46e-${seq}`;
  await owner.query(
    `INSERT INTO "TenantPurchase"
       (id,"tenantId","subscriptionId",type,"feeKey",effect,status,"invoiceId","createdAt","updatedAt")
     VALUES ($1,$2,$3,$4::"PurchaseType",$5,$6::jsonb,$7::"PurchaseStatus",$8,now(),now())`,
    [
      id, TENANT, opts.subscriptionId ?? null, type, `fee-${seq}`,
      JSON.stringify(effect), opts.status ?? 'PAID', invoiceId,
    ],
  );
  return { id, invoiceId, feeKey: `fee-${seq}` };
}
async function purchaseState(id: string) {
  const { rows } = await owner.query(
    `SELECT status::text AS status, "appliedAt" FROM "TenantPurchase" WHERE id=$1`,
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
      applicationName: 'ecomate-platform-golden-packet46e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('applyOneTimePurchaseEffect standalone whole-op (billing.money, flag ON in golden only)', () => {
  it('RATE_TIER: exact 4dp HALF_UP once, claim + override + one in-tx audit', async () => {
    const pur = await seedPurchase('RATE_TIER', { perOrderRate: 1.23455 });
    const applied = await service('billing.money').applyOneTimePurchaseEffect(
      null, pur.invoiceId, NOW, { actor: ACTOR },
    );
    expect(applied).toEqual({ id: pur.id, type: 'RATE_TIER' });
    expect((await purchaseState(pur.id)).status).toBe('APPLIED');
    const { rows } = await owner.query(
      `SELECT value::text AS value, note FROM "TenantPricingOverride"
       WHERE "tenantId"=$1 AND key='per_order_rate'`,
      [TENANT],
    );
    expect(rows).toEqual([
      { value: '1.2346', note: `one-time purchase ${pur.feeKey}` },
    ]);
    const audits = await auditRows(pur.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'billing.purchase.applied',
      actorType: 'PLATFORM',
      actorId: OP,
      tenantId: TENANT,
      after: {
        invoiceId: pur.invoiceId,
        type: 'RATE_TIER',
        feeKey: pur.feeKey,
        perOrderRate: 1.2346,
      },
    });
  });

  it('LIMIT_INCREASE: additive on existing override, plan-unlimited key skipped', async () => {
    await owner.query(
      `INSERT INTO "PlanVersion" (id,limits) VALUES ('pv-46e','{"orders":100}'::jsonb)
       ON CONFLICT (id) DO NOTHING`,
    );
    await owner.query(
      `INSERT INTO "Subscription" (id,"tenantId","planVersionId","entitlementsSnapshot","updatedAt")
       VALUES ('sub-46e',$1,'pv-46e','{}'::jsonb,now())
       ON CONFLICT (id) DO NOTHING`,
      [TENANT],
    );
    await owner.query(
      `INSERT INTO "TenantLimitOverride" (id,"tenantId",key,value,note,"createdAt","updatedAt")
       VALUES ('lim-46e',$1,'orders',120,'seed',now(),now())
       ON CONFLICT ("tenantId",key) DO UPDATE SET value=120`,
      [TENANT],
    );
    const pur = await seedPurchase(
      'LIMIT_INCREASE',
      { limits: { orders: 50, staff: 10 } },
      { subscriptionId: 'sub-46e' },
    );
    const applied = await service('billing.money').applyOneTimePurchaseEffect(
      null, pur.invoiceId, NOW, { actor: ACTOR },
    );
    expect(applied).toEqual({ id: pur.id, type: 'LIMIT_INCREASE' });
    const { rows } = await owner.query(
      `SELECT key,value FROM "TenantLimitOverride" WHERE "tenantId"=$1 ORDER BY key`,
      [TENANT],
    );
    expect(rows).toEqual([{ key: 'orders', value: 170 }]);
    const audits = await auditRows(pur.id);
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toEqual({
      invoiceId: pur.invoiceId,
      type: 'LIMIT_INCREASE',
      feeKey: pur.feeKey,
    });
  });

  it('FEATURE_UNLOCK: snapshot union deduped, one audit', async () => {
    await owner.query(
      `INSERT INTO "Subscription" (id,"tenantId","planVersionId","entitlementsSnapshot","updatedAt")
       VALUES ('sub-46e-f',$1,NULL,'{"features":["a"],"limits":{}}'::jsonb,now())
       ON CONFLICT (id) DO UPDATE SET "entitlementsSnapshot"='{"features":["a"],"limits":{}}'::jsonb`,
      [TENANT],
    );
    const pur = await seedPurchase(
      'FEATURE_UNLOCK',
      { features: ['a', 'b'] },
      { status: 'PENDING', subscriptionId: 'sub-46e-f' },
    );
    const applied = await service('billing.money').applyOneTimePurchaseEffect(
      null, pur.invoiceId, NOW, { actor: ACTOR },
    );
    expect(applied).toEqual({ id: pur.id, type: 'FEATURE_UNLOCK' });
    const { rows } = await owner.query(
      `SELECT "entitlementsSnapshot" AS snap FROM "Subscription" WHERE id='sub-46e-f'`,
    );
    expect(rows[0].snap.features).toEqual(['a', 'b']);
    expect(rows[0].snap.changedAt).toBe(NOW.toISOString());
    expect(await auditRows(pur.id)).toHaveLength(1);
  });

  it('no purchase / APPLIED / CANCELLED: null, no audit, override unmoved', async () => {
    const svc = service('billing.money');
    await expect(
      svc.applyOneTimePurchaseEffect(null, 'inv-missing', NOW, { actor: ACTOR }),
    ).resolves.toBeNull();
    for (const status of ['APPLIED', 'CANCELLED']) {
      const pur = await seedPurchase(
        'RATE_TIER', { perOrderRate: 9.9999 }, { status },
      );
      await expect(
        svc.applyOneTimePurchaseEffect(null, pur.invoiceId, NOW, { actor: ACTOR }),
      ).resolves.toBeNull();
      expect((await purchaseState(pur.id)).status).toBe(status);
      expect(await auditRows(pur.id)).toHaveLength(0);
    }
    const { rows } = await owner.query(
      `SELECT value::text AS value FROM "TenantPricingOverride"
       WHERE "tenantId"=$1 AND key='per_order_rate'`,
      [TENANT],
    );
    expect(rows).toEqual([{ value: '1.2346' }]);
  });

  it('concurrent standalone applies: exactly one winner, one audit', async () => {
    const pur = await seedPurchase('SETUP_FEE', {});
    const svc = service('billing.money');
    const results = await Promise.all([
      svc.applyOneTimePurchaseEffect(null, pur.invoiceId, NOW, { actor: ACTOR }),
      svc.applyOneTimePurchaseEffect(null, pur.invoiceId, NOW, { actor: ACTOR }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(1);
    expect((await purchaseState(pur.id)).status).toBe('APPLIED');
    expect(await auditRows(pur.id)).toHaveLength(1);
  });

  it('no identity / unregistered job / flag OFF stays Prisma, state unmoved', async () => {
    const pur = await seedPurchase('SETUP_FEE', {});
    await expect(
      service('billing.money').applyOneTimePurchaseEffect(null, pur.invoiceId, NOW),
    ).rejects.toThrow(/Prisma touched/);
    await expect(
      service('billing.money').applyOneTimePurchaseEffect(
        null, pur.invoiceId, NOW,
        { systemJob: 'billing-not-registered' } as never,
      ),
    ).rejects.toThrow(/Prisma touched/);
    await expect(
      service('').applyOneTimePurchaseEffect(
        null, pur.invoiceId, NOW, { actor: ACTOR },
      ),
    ).rejects.toThrow(/Prisma touched/);
    expect((await purchaseState(pur.id)).status).toBe('PAID');
    expect(await auditRows(pur.id)).toHaveLength(0);
  });
});
