// Pin TZ before Date/pg parsing (golden precedent).
process.env.TZ = 'UTC';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  type DatabaseConfig,
} from '../../src/database';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';
import { CommercialConfigService } from '../../src/pricing/commercial-config.service';
import { RateCardService } from '../../src/pricing/rate-card.service';

/**
 * Golden proof, platform P8-B pricing commercial cascade
 * (pricing-config.money + pricing-config.writes publish branch):
 * real embedded PostgreSQL, services driven whole-op with both
 * flags ON. Prisma and AuditService are throwing stubs — any
 * Prisma leg or post-commit audit call fails the test, proving
 * guard reads + cascade collect + run rows + conditional flips
 * + D1 audit all ride the SQL tx. External mail legs
 * (ceiling alertOperators, basket sendStaleReminders) are
 * outside this batch's file scope and stay pinned.
 */

const OP1 = '11111111-1111-4111-8111-111111111111';
const OP2 = '22222222-2222-4222-8222-222222222222';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CFG1 = 'c1111111-1111-4111-8111-111111111111';
const CFG2 = 'c2222222-2222-4222-8222-222222222222';
const CFG3 = 'c3333333-3333-4333-8333-333333333333';
const CFG4 = 'c4444444-4444-4444-8444-444444444444';
const CFG5 = 'c5555555-5555-4555-8555-555555555555';
const CARD1 = 'd1111111-1111-4111-8111-111111111111';
const CARD2 = 'd2222222-2222-4222-8222-222222222222';
const CARD3 = 'd3333333-3333-4333-8333-333333333333';
const CARD4 = 'd4444444-4444-4444-8444-444444444444';
const SEED_AT = '2026-12-01T00:00:00.000Z';
const PAST = '2026-12-10T00:00:00.000Z';
const FUTURE = '2999-01-01T00:00:00.000Z';

let golden: GoldenDb;
let owner: Client;
let db: PlatformDatabaseService;
let configs: CommercialConfigService;
let cards: RateCardService;

const actor2 = { id: OP2, role: 'SUPERADMIN' };

function flagsOn() {
  const keys = ['pricing-config.money', 'pricing-config.writes'];
  return {
    snapshot: () => keys.map((key) => ({ key })),
    isEnabled: (key: string) => keys.includes(key),
  } as never;
}

const prismaStub = new Proxy(
  {},
  {
    get: () => {
      throw new Error('Prisma leg touched on SQL path');
    },
  },
) as never;
const auditStub = {
  record: async () => {
    throw new Error('AuditService touched on SQL path');
  },
} as never;

async function rows(sql: string, params: unknown[] = []) {
  const res = await owner.query(sql, params as never[]);
  return res.rows;
}
async function configRow(id: string) {
  return (await rows('SELECT * FROM "CommercialConfig" WHERE id=$1', [id]))[0];
}
async function cardRow(id: string) {
  return (await rows('SELECT * FROM "RateCard" WHERE id=$1', [id]))[0];
}
async function runCount(configId: string, runType?: string) {
  const r = await rows(
    'SELECT count(*)::int AS c FROM "CommercialConfigCascadeRun" WHERE "commercialConfigId"=$1' +
      (runType ? ' AND "runType"=$2' : ''),
    runType ? [configId, runType] : [configId],
  );
  return r[0].c as number;
}
async function auditRows(action: string) {
  return rows(
    'SELECT "actorType","actorId",action,entity,"entityId",after FROM "AuditLog" WHERE action=$1 ORDER BY "createdAt" ASC, id ASC',
    [action],
  );
}

const CONFIG_COLS =
  '("id","version","status","effectiveFrom","changeReason","immediate","createdById",' +
  '"minimumMarginPct","safetyBufferPct","tierMarginPct","absoluteMarginFloorPct",' +
  '"defaultSoftCeilingMultiple","defaultHardCeilingMultiple","consistencyDivergencePct",' +
  '"overrideDefaultExpiryDays","paygIdleRatioAssumptionPct","paygDormancyDays",' +
  '"configChangeGraceDays","updatedAt")';
async function seedConfig(
  id: string,
  version: number,
  status: string,
  effectiveFrom: string,
) {
  await owner.query(
    `INSERT INTO "CommercialConfig" ${CONFIG_COLS} VALUES ($1,$2,$3,$4,'seed change',false,$5,30,10,20,5,2,3,5,30,50,30,7,$6)`,
    [id, version, status, effectiveFrom, OP1, SEED_AT],
  );
}
async function seedCard(
  id: string,
  version: number,
  status: string,
  effectiveFrom: string,
) {
  await owner.query(
    'INSERT INTO "RateCard" ("id","version","status","effectiveFrom","source","createdById","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$7)',
    [id, version, status, effectiveFrom, 'ASSUMPTION', OP1, SEED_AT],
  );
  await owner.query(
    'INSERT INTO "RateCardEntry" ("id","rateCardId","meterKey","unitCost","createdAt","updatedAt") VALUES ($1,$2,$3,0.5,$4,$4)',
    [`e${version}111111-1111-4111-8111-111111111111`, id, 'orders_per_month', SEED_AT],
  );
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-p8b] mode=${golden.mode} server=${golden.serverVersion}`);
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(
    fs.readFileSync(
      path.join(__dirname, '../../test/golden/platform-p2-schema.sql'),
      'utf8',
    ),
  );
  await owner.query(`
    CREATE TABLE "CommercialConfigCascadeRun" (
      "id" TEXT NOT NULL, "commercialConfigId" TEXT NOT NULL,
      "commercialConfigVersion" INTEGER NOT NULL,
      "runType" "CascadeRunType" NOT NULL DEFAULT 'PREVIEW',
      "status" "CascadeRunStatus" NOT NULL DEFAULT 'COMPLETED',
      "report" JSONB NOT NULL,
      "frozenPlanVersionIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
      "error" TEXT, "triggeredById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "CommercialConfigCascadeRun_pkey" PRIMARY KEY ("id")
    );
    CREATE TABLE "TenantPricingOverride" (
      "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "key" TEXT NOT NULL,
      "value" DECIMAL(12,4) NOT NULL, "note" TEXT,
      "createdBy" TEXT, "updatedBy" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "TenantPricingOverride_pkey" PRIMARY KEY ("id")
    );
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      "PlatformUser", "Tenant", "Plan", "PlanVersion", "Subscription",
      "CommercialConfig", "CommercialConfigCascadeRun", "RateCard",
      "RateCardEntry", "TenantPricingOverride"
      TO platform_app;
  `);
  await owner.query(
    `INSERT INTO "PlatformUser" ("id","email","passwordHash","name","role","status","updatedAt")
     VALUES ($1,'op1@example.com','x','Op1','SUPERADMIN','ACTIVE',$3),
            ($2,'op2@example.com','x','Op2','SUPERADMIN','ACTIVE',$3)`,
    [OP1, OP2, SEED_AT],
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
  const pricing = JSON.stringify({
    pricingVersion: 1,
    baseFee: { amount: 100, currency: 'BDT' },
    metering: {
      metric: 'orders_per_month',
      included: 100,
      ratePerUnit: 2.3,
      minimumMonthly: null,
    },
  });
  await owner.query(
    `INSERT INTO "PlanVersion" ("id","planId","version","price","features","pricing","createdAt","updatedAt")
     VALUES ('pv-1','plan-1',1,100,'{}',$1::jsonb,$2,$2)`,
    [pricing, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "Subscription" ("id","tenantId","planVersionId","status","currentPeriodStart","currentPeriodEnd","createdAt","updatedAt")
     VALUES ('sub-1',$1,'pv-1','ACTIVE','2026-12-01T00:00:00.000Z','2027-01-01T00:00:00.000Z',$2,$2)`,
    [TENANT, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "TenantPricingOverride" ("id","tenantId","key","value","note","createdAt","updatedAt")
     VALUES ('ovr-1',$1,'per_order_rate',2.3456,'seed override',$2,$2)`,
    [TENANT, SEED_AT],
  );
  await seedConfig(CFG1, 1, 'ACTIVE', SEED_AT);
  await seedConfig(CFG2, 2, 'DRAFT', PAST);
  await seedCard(CARD1, 1, 'ACTIVE', SEED_AT);

  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-platform-golden-p8b',
  };
  db = new PlatformDatabaseService({ config });
  configs = new CommercialConfigService(
    prismaStub,
    auditStub,
    db as never,
    flagsOn(),
  );
  cards = new RateCardService(prismaStub, auditStub, db as never, flagsOn());
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('commercial-config cascade SQL (pricing-config.money)', () => {
  it('preview: collect + report + run row + audit in one tx', async () => {
    const report = await configs.previewCascade(CFG2, OP2, actor2);
    expect(report.header.itemsChecked).toBe(3);
    expect(report.header.failed).toBe(0);
    const override = report.items.find((i) => i.type === 'OVERRIDE');
    // Exact decimal text (2.3456) crosses via bignumber.
    expect(override?.priceOrRateBdt).toBe(2.3456);
    expect(override?.subscriberCount).toBe(1);
    expect(await runCount(CFG2, 'PREVIEW')).toBe(1);
    const audits = await auditRows('pricing.commercial_config_previewed');
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(OP2);
  });

  it('approve by maker is refused (two-person), nothing written', async () => {
    await expect(
      configs.approve(CFG2, OP1, {}, { id: OP1, role: 'SUPERADMIN' }),
    ).rejects.toThrow('cannot be approved by its own author');
    expect((await configRow(CFG2)).status).toBe('DRAFT');
    expect(await runCount(CFG2, 'PREVIEW')).toBe(1);
  });

  it('approve failure-count mismatch rolls back run row too', async () => {
    await expect(
      configs.approve(CFG2, OP2, { confirmFailureCount: 9 }, actor2),
    ).rejects.toThrow('Failure count mismatch');
    expect((await configRow(CFG2)).status).toBe('DRAFT');
    // Atomicity divergence vs Prisma (which stored the preview).
    expect(await runCount(CFG2, 'PREVIEW')).toBe(1);
  });

  it('approve: SCHEDULED + preview run + audit atomically', async () => {
    const { config, report } = await configs.approve(
      CFG2,
      OP2,
      { confirmFailureCount: 0 },
      actor2,
    );
    expect(config.status).toBe('SCHEDULED');
    expect(config.approvedById).toBe(OP2);
    expect(config.selfApproved).toBe(false);
    expect(report.header.runType).toBe('PREVIEW');
    expect(await runCount(CFG2, 'PREVIEW')).toBe(2);
    expect(
      await auditRows('pricing.commercial_config_approved'),
    ).toHaveLength(1);
  });

  it('activate: supersede + flip + ACTIVATION run + audit', async () => {
    const { config, report } = await configs.activate(CFG2, OP2, actor2);
    expect(config.status).toBe('ACTIVE');
    expect(config.supersedesVersion).toBe(1);
    expect(report.header.runType).toBe('ACTIVATION');
    expect(report.footer.activationDeltas).not.toBeNull();
    const old = await configRow(CFG1);
    expect(old.status).toBe('SUPERSEDED');
    expect(new Date(old.effectiveTo).toISOString()).toBe(
      new Date(PAST).toISOString(),
    );
    expect(await runCount(CFG2, 'ACTIVATION')).toBe(1);
    expect(
      await auditRows('pricing.commercial_config_activated'),
    ).toHaveLength(1);
  });

  it('re-activate is a Conflict, state unchanged', async () => {
    await expect(configs.activate(CFG2, OP2, actor2)).rejects.toThrow(
      'Only a SCHEDULED config can be activated (current: ACTIVE)',
    );
    expect((await configRow(CFG2)).status).toBe('ACTIVE');
  });

  it('concurrent approve: exactly one wins', async () => {
    await seedConfig(CFG5, 5, 'DRAFT', FUTURE);
    const results = await Promise.allSettled([
      configs.approve(CFG5, OP2, {}, actor2),
      configs.approve(CFG5, OP2, {}, actor2),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((await configRow(CFG5)).status).toBe('SCHEDULED');
  });

  it('activateDue (system): due flips, future held, SYSTEM audit', async () => {
    await seedConfig(CFG3, 3, 'SCHEDULED', PAST);
    await seedConfig(CFG4, 4, 'SCHEDULED', FUTURE);
    const results = await configs.activateDue();
    const byId = new Map(results.map((r) => [r.id, r]));
    expect(byId.get(CFG3)?.activated).toBe(true);
    expect(byId.has(CFG4)).toBe(false);
    expect((await configRow(CFG3)).status).toBe('ACTIVE');
    expect((await configRow(CFG2)).status).toBe('SUPERSEDED');
    expect((await configRow(CFG4)).status).toBe('SCHEDULED');
    const run = (
      await rows(
        'SELECT "triggeredById" FROM "CommercialConfigCascadeRun" WHERE "commercialConfigId"=$1 AND "runType"=$2',
        [CFG3, 'ACTIVATION'],
      )
    )[0];
    expect(run.triggeredById).toBeNull();
    const audits = await auditRows('pricing.commercial_config_activated');
    expect(audits[audits.length - 1].actorType).toBe('SYSTEM');
    expect(audits[audits.length - 1].actorId).toBeNull();
    // Scan sentinel wrote no audit row.
    expect(
      await auditRows('pricing.commercial_config_activate_due_scan'),
    ).toHaveLength(0);
  });
});

describe('rate-card publish/activateDue peeks (P8-B)', () => {
  it('publish future DRAFT: SCHEDULED via writes branch', async () => {
    await seedCard(CARD2, 2, 'DRAFT', FUTURE);
    const card = await cards.publish(CARD2, OP2, actor2);
    expect(card.status).toBe('SCHEDULED');
    expect((await cardRow(CARD1)).status).toBe('ACTIVE');
  });

  it('publish due DRAFT: sentinel miss then money ACTIVE + supersede', async () => {
    await seedCard(CARD3, 3, 'DRAFT', PAST);
    const card = await cards.publish(CARD3, OP2, actor2);
    expect(card.status).toBe('ACTIVE');
    expect(card.entries).toHaveLength(1);
    expect((await cardRow(CARD1)).status).toBe('SUPERSEDED');
    const audits = await auditRows('pricing.rate_card_published');
    // One SCHEDULED + one ACTIVE; sentinel miss wrote none.
    expect(audits).toHaveLength(2);
  });

  it('publish own card refused by maker rule', async () => {
    await seedCard(CARD4, 4, 'DRAFT', FUTURE);
    await expect(
      cards.publish(CARD4, OP1, { id: OP1, role: 'SUPERADMIN' }),
    ).rejects.toThrow('maker cannot publish their own rate card');
    expect((await cardRow(CARD4)).status).toBe('DRAFT');
  });

  it('activateDue (system): due SCHEDULED flips, SYSTEM audit', async () => {
    await owner.query(
      'UPDATE "RateCard" SET status=$1, "effectiveFrom"=$2 WHERE id=$3',
      ['SCHEDULED', PAST, CARD2],
    );
    const results = await cards.activateDue();
    expect(results).toEqual([
      { id: CARD2, version: 2, activated: true },
    ]);
    expect((await cardRow(CARD2)).status).toBe('ACTIVE');
    expect((await cardRow(CARD3)).status).toBe('SUPERSEDED');
    const audits = await auditRows('pricing.rate_card_activated');
    expect(audits).toHaveLength(1);
    expect(audits[0].actorType).toBe('SYSTEM');
    expect(await auditRows('pricing.rate_card_activate_due_scan')).toHaveLength(0);
  });
});
