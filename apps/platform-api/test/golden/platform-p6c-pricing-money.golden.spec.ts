// Pin TZ before Date/pg parsing (P1/P2 golden precedent).
process.env.TZ = 'UTC';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  type DatabaseConfig,
} from '../../src/database';
import {
  activateRateCard,
  cancelPurchaseRows,
  claimSubscriptionAddOn,
  confirmSubscriptionAddOn,
  detachSubscriptionAddOn,
  purchaseWithInvoice,
  subscriptionAddOnByKey,
} from '../../src/pricing/pricing.money.drizzle';
import {
  upsertHeldLimitSnapshot,
  upsertUsageSnapshot,
} from '../../src/usage/usage.balances.drizzle';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden proof, platform P6-C money closures (pricing.money +
 * pricing-config.money + usage.balances): real embedded
 * PostgreSQL, the actual SQL functions inside
 * PlatformDatabaseService.withPlatform (operationClass
 * 'money', audit descriptor in-tx, D1 fail-closed) as
 * platform_app. Conditional guards are the point: lost races
 * return null and mutate nothing.
 *
 * PRE-REGISTRATION BYPASS (honest scope, P5-C precedent): the
 * three purposes + closure flags are coordinator-owned shared
 * files, not yet registered, so minting them throws today.
 * This spec drives the same facade + audit machinery under
 * the already-registered 'leads.write' purpose (the one
 * purpose already allowlisting operationClass 'money'). The
 * coordinator MUST rerun with the real purposes after
 * registration, before any flag ON, and move this spec to
 * test/golden/ (it lives in src/pricing only because P6-C
 * edits are scoped to src/pricing + src/usage).
 */

const OP = '11111111-1111-4111-8111-111111111111';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ADDON = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ADDON2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SEED_AT = '2026-12-01T00:00:00.000Z';
const NOW = new Date('2026-12-17T10:00:00.000Z');

let golden: GoldenDb;
let owner: Client;
let db: PlatformDatabaseService;

const ctx = () =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose: 'pricing.money',
    operationClass: 'money',
  });

async function auditRows(action: string) {
  const { rows } = await owner.query(
    `SELECT "actorType","actorId","tenantId",action,entity,"entityId",before,after
     FROM "AuditLog" WHERE action = $1 ORDER BY "createdAt" ASC, id ASC`,
    [action],
  );
  return rows;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-p6c] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(
    fs.readFileSync(
      path.join(__dirname, './platform-p2-schema.sql'),
      'utf8',
    ),
  );
  await owner.query(`
    CREATE TABLE "TenantPurchase" (
      "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL,
      "subscriptionId" TEXT, "type" "PurchaseType" NOT NULL,
      "feeKey" TEXT NOT NULL, "label" TEXT NOT NULL,
      "amount" DECIMAL(12,2) NOT NULL,
      "currency" TEXT NOT NULL DEFAULT 'BDT',
      "effect" JSONB NOT NULL,
      "status" "PurchaseStatus" NOT NULL DEFAULT 'PENDING',
      "invoiceId" TEXT, "createdBy" TEXT, "appliedAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "TenantPurchase_pkey" PRIMARY KEY ("id")
    );
    CREATE TABLE "UsageDaily" (
      "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL,
      "date" DATE NOT NULL, "metric" TEXT NOT NULL,
      "value" DECIMAL(18,4) NOT NULL DEFAULT 0,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "UsageDaily_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "UsageDaily_tenantId_date_metric_key"
      ON "UsageDaily" ("tenantId", "date", "metric");
    CREATE TABLE "HeldLimitSnapshot" (
      "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL,
      "date" DATE NOT NULL, "limitKey" TEXT NOT NULL,
      "held" INTEGER NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "HeldLimitSnapshot_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "HeldLimitSnapshot_tenantId_date_limitKey_key"
      ON "HeldLimitSnapshot" ("tenantId", "date", "limitKey");
    CREATE UNIQUE INDEX IF NOT EXISTS "SubscriptionAddOn_subscriptionId_addOnId_key"
      ON "SubscriptionAddOn" ("subscriptionId", "addOnId");
    CREATE UNIQUE INDEX IF NOT EXISTS "RateCard_version_key" ON "RateCard" ("version");
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      "Tenant", "PlanVersion", "Subscription", "AddOn",
      "SubscriptionAddOn", "Invoice", "TenantPurchase", "RateCard",
      "RateCardEntry", "UsageDaily", "HeldLimitSnapshot"
      TO platform_app;
  `);
  await owner.query(
    `INSERT INTO "PlatformUser" ("id","email","passwordHash","name","role","updatedAt")
     VALUES ($1,'op@example.com','x','Op','SUPERADMIN',$2)`,
    [OP, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "Tenant" ("id","slug","name","status","ownerEmail","createdAt","updatedAt")
     VALUES ($1,'zammam','ZAMMAM','ACTIVE','o@example.com',$2,$2)`,
    [TENANT, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "Plan" ("id","slug","name","createdAt","updatedAt")
     VALUES ('plan-1','growth','Growth',$1,$1)`,
    [SEED_AT],
  );
  await owner.query(
    `INSERT INTO "PlanVersion" ("id","planId","version","price","features","createdAt","updatedAt")
     VALUES ('pv-1','plan-1',1,2499,'{inbox}',$1,$1)`,
    [SEED_AT],
  );
  await owner.query(
    `INSERT INTO "Subscription" ("id","tenantId","planVersionId","status",
       "currentPeriodStart","currentPeriodEnd","createdAt","updatedAt")
     VALUES ($1,$2,'pv-1','ACTIVE','2026-12-01T00:00:00.000Z',
       '2027-01-01T00:00:00.000Z',$3,$3)`,
    [SUB, TENANT, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "AddOn" ("id","slug","name","price","features","createdAt","updatedAt")
     VALUES ($1,'inbox','Inbox',499,'{}',$3,$3),
            ($2,'pos','POS',299,'{}',$3,$3)`,
    [ADDON, ADDON2, SEED_AT],
  );
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-platform-golden-p6c',
  };
  db = new PlatformDatabaseService({ config });
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('pricing.money subscription add-on claim/confirm/detach', () => {
  it('claim insert (scheduled) + audit in-tx', async () => {
    const startedAt = new Date('2027-01-01T00:00:00.000Z');
    const row = await db.withPlatform(
      ctx(),
      (tx) =>
        claimSubscriptionAddOn(tx, null, SUB, ADDON, startedAt, NOW),
      {
        audit: (claimed) => ({
          tenantId: TENANT,
          action: 'tenant.addon.attach.scheduled',
          entity: 'SubscriptionAddOn',
          entityId: claimed!.id,
          after: { addOnId: ADDON },
        }),
      },
    );
    expect(row).toMatchObject({
      subscriptionId: SUB,
      addOnId: ADDON,
      endedAt: null,
      trialGranted: false,
      quantity: 1,
      confirmedAt: null,
    });
    expect(row!.startedAt.toISOString()).toBe(startedAt.toISOString());
    const audits = await auditRows('tenant.addon.attach.scheduled');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: OP, tenantId: TENANT });
  });

  it('claim insert race (unique) returns null, mutates nothing', async () => {
    const row = await db.withPlatform(
      ctx(),
      (tx) =>
        claimSubscriptionAddOn(
          tx,
          null,
          SUB,
          ADDON,
          new Date('2027-02-01T00:00:00.000Z'),
          NOW,
        ),
      {
        audit: {
          tenantId: TENANT,
          action: 'tenant.addon.attach.scheduled',
          entity: 'SubscriptionAddOn',
          entityId: 'race',
        },
      },
    );
    expect(row).toBeNull();
    const { rows } = await owner.query(
      'SELECT count(*)::int AS n FROM "SubscriptionAddOn" WHERE "addOnId" = $1',
      [ADDON],
    );
    expect(rows[0].n).toBe(1);
  });

  it('detach scheduled (zero-length) via CAS; stale CAS returns null', async () => {
    const existing = await db.withPlatform(
      ctx(),
      (tx) => subscriptionAddOnByKey(tx, SUB, ADDON),
      {
        audit: {
          action: 'test.read',
          entity: 'SubscriptionAddOn',
          entityId: ADDON,
        },
      },
    );
    const detached = await db.withPlatform(
      ctx(),
      (tx) => detachSubscriptionAddOn(tx, existing!, existing!.startedAt),
      {
        audit: (row) => ({
          tenantId: TENANT,
          action: 'tenant.addon.detach.scheduled',
          entity: 'SubscriptionAddOn',
          entityId: row!.id,
        }),
      },
    );
    expect(detached!.endedAt!.toISOString()).toBe(
      detached!.startedAt.toISOString(),
    );
    const stale = await db.withPlatform(
      ctx(),
      (tx) => detachSubscriptionAddOn(tx, existing!, NOW),
      {
        audit: {
          action: 'tenant.addon.detach.scheduled',
          entity: 'SubscriptionAddOn',
          entityId: existing!.id,
        },
      },
    );
    expect(stale).toBeNull();
  });

  it('re-attach ended trial row confirms in the same CAS', async () => {
    await owner.query(
      `INSERT INTO "SubscriptionAddOn"
         ("id","subscriptionId","addOnId","startedAt","endedAt","trialGranted","quantity","confirmedAt")
       VALUES ('sa-trial',$1,$2,'2026-11-01T00:00:00.000Z',
         '2026-12-01T00:00:00.000Z',true,2,NULL)`,
      [SUB, ADDON2],
    );
    const existing = await db.withPlatform(
      ctx(),
      (tx) => subscriptionAddOnByKey(tx, SUB, ADDON2),
      {
        audit: {
          action: 'test.read',
          entity: 'SubscriptionAddOn',
          entityId: ADDON2,
        },
      },
    );
    const claimed = await db.withPlatform(
      ctx(),
      (tx) =>
        claimSubscriptionAddOn(
          tx,
          existing,
          SUB,
          ADDON2,
          new Date('2027-01-01T00:00:00.000Z'),
          NOW,
        ),
      {
        audit: (row) => ({
          tenantId: TENANT,
          action: 'tenant.addon.attach.scheduled',
          entity: 'SubscriptionAddOn',
          entityId: row!.id,
        }),
      },
    );
    expect(claimed!.endedAt).toBeNull();
    expect(claimed!.quantity).toBe(2);
    expect(claimed!.confirmedAt!.toISOString()).toBe(NOW.toISOString());
  });

  it('confirm is conditional: second confirm returns null', async () => {
    await owner.query(
      `UPDATE "SubscriptionAddOn"
       SET "startedAt"='2026-12-10T00:00:00.000Z', "endedAt"=NULL,
           "confirmedAt"=NULL
       WHERE id='sa-trial'`,
    );
    const confirmed = await db.withPlatform(
      ctx(),
      (tx) => confirmSubscriptionAddOn(tx, 'sa-trial', NOW),
      {
        audit: (row) => ({
          tenantId: TENANT,
          action: 'tenant.addon.confirm',
          entity: 'SubscriptionAddOn',
          entityId: row!.id,
        }),
      },
    );
    expect(confirmed!.confirmedAt!.toISOString()).toBe(NOW.toISOString());
    const again = await db.withPlatform(
      ctx(),
      (tx) => confirmSubscriptionAddOn(tx, 'sa-trial', NOW),
      {
        audit: {
          action: 'tenant.addon.confirm',
          entity: 'SubscriptionAddOn',
          entityId: 'sa-trial',
        },
      },
    );
    expect(again).toBeNull();
  });
});

describe('pricing.money purchase cancel', () => {
  beforeAll(async () => {
    await owner.query(
      `INSERT INTO "Invoice" ("id","tenantId","number","status","subtotal",
         "total","dueAt","kind","createdAt","updatedAt")
       VALUES ('inv-1',$1,'INV-1','OPEN',1500.10,1500.10,$2,'ONE_TIME',$2,$2),
              ('inv-2',$1,'INV-2','PAID',700,700,$2,'ONE_TIME',$2,$2)`,
      [TENANT, SEED_AT],
    );
    await owner.query(
      `INSERT INTO "TenantPurchase" ("id","tenantId","type","feeKey","label",
         "amount","effect","status","invoiceId","createdAt","updatedAt")
       VALUES ('pur-1',$1,'SETUP_FEE','setup','Setup',1500.10,'{}','PENDING','inv-1',$2,$2),
              ('pur-2',$1,'SETUP_FEE','setup','Setup',700,'{}','PENDING','inv-2',$2,$2)`,
      [TENANT, SEED_AT],
    );
  });

  it('voids OPEN invoice + cancels PENDING purchase, exact amount', async () => {
    const result = await db.withPlatform(
      ctx(),
      async (tx) => {
        const found = await purchaseWithInvoice(tx, 'pur-1');
        expect(found!.invoice).toMatchObject({ status: 'OPEN' });
        expect(String(found!.purchase.amount)).toBe('1500.1');
        return cancelPurchaseRows(tx, 'pur-1', 'inv-1', NOW);
      },
      {
        audit: (row) => ({
          tenantId: TENANT,
          action: 'tenant.purchase.cancel',
          entity: 'TenantPurchase',
          entityId: row!.id,
          after: { status: 'CANCELLED' },
        }),
      },
    );
    expect(result!.status).toBe('CANCELLED');
    const { rows } = await owner.query(
      'SELECT status FROM "Invoice" WHERE id = $1',
      ['inv-1'],
    );
    expect(rows[0].status).toBe('VOID');
    expect(await auditRows('tenant.purchase.cancel')).toHaveLength(1);
  });

  it('repeat cancel returns null (no double void/cancel)', async () => {
    const again = await db.withPlatform(
      ctx(),
      (tx) => cancelPurchaseRows(tx, 'pur-1', 'inv-1', NOW),
      {
        audit: {
          action: 'tenant.purchase.cancel',
          entity: 'TenantPurchase',
          entityId: 'pur-1',
        },
      },
    );
    expect(again).toBeNull();
  });

  it('PAID invoice guard loses: purchase stays PENDING (rollback shape)', async () => {
    const result = await db.withPlatform(
      ctx(),
      (tx) => cancelPurchaseRows(tx, 'pur-2', 'inv-2', NOW),
      {
        audit: {
          action: 'tenant.purchase.cancel',
          entity: 'TenantPurchase',
          entityId: 'pur-2',
        },
      },
    );
    expect(result).toBeNull();
    const { rows } = await owner.query(
      'SELECT status FROM "TenantPurchase" WHERE id = $1',
      ['pur-2'],
    );
    expect(rows[0].status).toBe('PENDING');
  });
});

describe('pricing-config.money rate-card activation', () => {
  beforeAll(async () => {
    await owner.query(
      `INSERT INTO "RateCard" ("id","version","status","effectiveFrom","createdAt","updatedAt")
       VALUES ('card-old',1,'ACTIVE','2026-11-01T00:00:00.000Z',$1,$1),
              ('card-new',2,'SCHEDULED','2026-12-15T00:00:00.000Z',$1,$1)`,
      [SEED_AT],
    );
  });

  it('activates from SCHEDULED and supersedes the old ACTIVE', async () => {
    const activated = await db.withPlatform(
      ctx(),
      (tx) =>
        activateRateCard(
          tx,
          'card-new',
          'SCHEDULED',
          new Date('2026-12-15T00:00:00.000Z'),
          NOW,
        ),
      {
        audit: (row) => ({
          action: 'pricing.rate_card_activated',
          entity: 'RateCard',
          entityId: row!.id,
          after: { version: row!.version, status: 'ACTIVE' },
        }),
      },
    );
    expect(activated!.status).toBe('ACTIVE');
    const { rows } = await owner.query(
      `SELECT id, status, ("effectiveTo" AT TIME ZONE 'UTC') AS "effectiveTo"
       FROM "RateCard" ORDER BY version ASC`,
    );
    expect(rows[0].status).toBe('SUPERSEDED');
    expect(new Date(rows[0].effectiveTo).toISOString()).toBe(
      '2026-12-15T00:00:00.000Z',
    );
    expect(rows[1].status).toBe('ACTIVE');
  });

  it('wrong from-status returns null and supersedes nothing', async () => {
    const again = await db.withPlatform(
      ctx(),
      (tx) =>
        activateRateCard(
          tx,
          'card-new',
          'SCHEDULED',
          new Date('2026-12-15T00:00:00.000Z'),
          NOW,
        ),
      {
        audit: {
          action: 'pricing.rate_card_activated',
          entity: 'RateCard',
          entityId: 'card-new',
        },
      },
    );
    expect(again).toBeNull();
    const { rows } = await owner.query(
      `SELECT count(*)::int AS n FROM "RateCard" WHERE status='ACTIVE'`,
    );
    expect(rows[0].n).toBe(1);
  });
});

describe('usage.balances metering snapshots', () => {
  it('UsageDaily upsert: exact 4dp, dedupe last-wins, overwrite', async () => {
    const date = new Date('2026-12-17T00:00:00.000Z');
    const count = await db.withPlatform(
      ctx(),
      (tx) =>
        upsertUsageSnapshot(
          tx,
          TENANT,
          date,
          [
            ['orders', 10],
            ['storage_gb_months', 2.75005],
            ['orders', 12],
          ],
          NOW,
        ),
      {
        audit: {
          tenantId: TENANT,
          action: 'usage.metering.snapshot',
          entity: 'Tenant',
          entityId: TENANT,
        },
      },
    );
    expect(count).toBe(2);
    await db.withPlatform(
      ctx(),
      (tx) =>
        upsertUsageSnapshot(tx, TENANT, date, [['orders', 15]], NOW),
      {
        audit: {
          tenantId: TENANT,
          action: 'usage.metering.snapshot',
          entity: 'Tenant',
          entityId: TENANT,
        },
      },
    );
    const { rows } = await owner.query(
      `SELECT metric, value::text AS value FROM "UsageDaily"
       WHERE "tenantId" = $1 ORDER BY metric ASC`,
      [TENANT],
    );
    expect(rows).toEqual([
      { metric: 'orders', value: '15.0000' },
      { metric: 'storage_gb_months', value: '2.7501' },
    ]);
    expect(await auditRows('usage.metering.snapshot')).toHaveLength(2);
  });

  it('negative usage value rejects and writes nothing', async () => {
    await expect(
      db.withPlatform(
        ctx(),
        (tx) =>
          upsertUsageSnapshot(
            tx,
            TENANT,
            new Date('2026-12-17T00:00:00.000Z'),
            [['orders', -5]],
            NOW,
          ),
        {
          audit: {
            action: 'usage.metering.snapshot',
            entity: 'Tenant',
            entityId: TENANT,
          },
        },
      ),
    ).rejects.toThrow('non-negative');
    const { rows } = await owner.query(
      `SELECT value::text AS value FROM "UsageDaily"
       WHERE "tenantId" = $1 AND metric = 'orders'`,
      [TENANT],
    );
    expect(rows[0].value).toBe('15.0000');
  });

  it('HeldLimitSnapshot upsert overwrites the day gauge', async () => {
    const date = new Date('2026-12-17T00:00:00.000Z');
    const first = await db.withPlatform(
      ctx(),
      (tx) => upsertHeldLimitSnapshot(tx, TENANT, date, 'staff', 6, NOW),
      {
        audit: {
          tenantId: TENANT,
          action: 'usage.max_held.snapshot',
          entity: 'HeldLimitSnapshot',
          entityId: TENANT,
        },
      },
    );
    expect(first).toMatchObject({ limitKey: 'staff', held: 6 });
    expect(first.date.toISOString()).toBe(date.toISOString());
    const second = await db.withPlatform(
      ctx(),
      (tx) => upsertHeldLimitSnapshot(tx, TENANT, date, 'staff', 9, NOW),
      {
        audit: {
          tenantId: TENANT,
          action: 'usage.max_held.snapshot',
          entity: 'HeldLimitSnapshot',
          entityId: TENANT,
        },
      },
    );
    expect(second.id).toBe(first.id);
    expect(second.held).toBe(9);
  });

  it('tx failure rolls back mutation and audit together', async () => {
    await expect(
      db.withPlatform(
        ctx(),
        async (tx) => {
          await upsertUsageSnapshot(
            tx,
            TENANT,
            new Date('2026-12-18T00:00:00.000Z'),
            [['orders', 99]],
            NOW,
          );
          throw new Error('boom');
        },
        {
          audit: {
            action: 'usage.metering.snapshot.rollback',
            entity: 'Tenant',
            entityId: TENANT,
          },
        },
      ),
    ).rejects.toThrow('boom');
    const { rows } = await owner.query(
      `SELECT count(*)::int AS n FROM "UsageDaily"
       WHERE "tenantId" = $1 AND date = '2026-12-18'`,
      [TENANT],
    );
    expect(rows[0].n).toBe(0);
    expect(
      await auditRows('usage.metering.snapshot.rollback'),
    ).toHaveLength(0);
  });
});
