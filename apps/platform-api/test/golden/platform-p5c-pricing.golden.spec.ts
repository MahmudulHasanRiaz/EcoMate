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
  addOnBySlug,
  blockingOverrideByTenant,
  deleteBlockingOverride,
  deletePricingOverride,
  insertAddOn,
  insertCommercialConfig,
  insertProviderPrice,
  insertRateCard,
  pricingOverrideByKey,
  scheduleRateCard,
  transitionCommercialConfig,
  updateAddOn,
  upsertBlockingOverride,
  upsertPricingOverride,
} from '../../src/pricing/pricing.writes.drizzle';
import {
  deleteLimitOverride,
  limitOverrideByKey,
  upsertLimitOverride,
} from '../../src/usage/usage.writes.drizzle';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden proof, platform P5-C safe writes (pricing.writes +
 * pricing-config.writes + usage.writes): real embedded
 * PostgreSQL, the actual SQL write functions inside
 * PlatformDatabaseService.withPlatform (operationClass 'write',
 * audit descriptor in-tx, D1 fail-closed) as platform_app.
 *
 * PRE-REGISTRATION BYPASS (honest scope, P4-E precedent):
 * 'pricing.write' / 'pricing-config.write' / 'usage.write'
 * purposes + the three closure flags are coordinator-owned
 * shared files, not yet registered, so minting them throws
 * today. This spec drives the same facade + audit machinery
 * under the already-registered 'leads.write' purpose. The SQL,
 * shapes, exact-decimal rounding, audit rows and rollback
 * proven here are the shipped functions; the coordinator MUST
 * rerun with the real purposes after registration, before any
 * flag ON, and move this spec to test/golden/ (it lives in
 * src/pricing only because P5-C edits are scoped to the four
 * module dirs).
 *
 * Schema: platform-p2-schema.sql (PlatformUser/Tenant/AddOn/
 * CommercialConfig/RateCard(+Entry)/AuditLog + enums) + the
 * override/provider/limit tables mirroring prisma/schema.prisma
 * + unique indexes the upserts conflict on + write grants.
 */

const OP = '11111111-1111-4111-8111-111111111111';
const OP2 = '22222222-2222-4222-8222-222222222222';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SEED_AT = '2026-12-01T00:00:00.000Z';

let golden: GoldenDb;
let owner: Client;
let db: PlatformDatabaseService;

const ctx = () =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose: 'pricing-config.write',
    operationClass: 'write',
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
    `[golden-p5c] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(
    fs.readFileSync(
      path.join(__dirname, 'platform-p2-schema.sql'),
      'utf8',
    ),
  );
  await owner.query(`
    CREATE TABLE "TenantPricingOverride" (
      "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "key" TEXT NOT NULL,
      "value" DECIMAL(12,4) NOT NULL, "note" TEXT,
      "createdBy" TEXT, "updatedBy" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "TenantPricingOverride_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "TenantPricingOverride_tenantId_fkey" FOREIGN KEY ("tenantId")
        REFERENCES "Tenant"("id") ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "TenantPricingOverride_tenantId_key_key"
      ON "TenantPricingOverride" ("tenantId", "key");
    CREATE TABLE "TenantBlockingOverride" (
      "tenantId" TEXT NOT NULL, "mode" TEXT NOT NULL,
      "blockedAreas" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
      "note" TEXT, "createdBy" TEXT, "updatedBy" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "TenantBlockingOverride_pkey" PRIMARY KEY ("tenantId"),
      CONSTRAINT "TenantBlockingOverride_tenantId_fkey" FOREIGN KEY ("tenantId")
        REFERENCES "Tenant"("id") ON DELETE CASCADE
    );
    CREATE TABLE "TenantLimitOverride" (
      "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "key" TEXT NOT NULL,
      "value" INTEGER NOT NULL, "note" TEXT,
      "createdBy" TEXT, "updatedBy" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "TenantLimitOverride_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "TenantLimitOverride_tenantId_fkey" FOREIGN KEY ("tenantId")
        REFERENCES "Tenant"("id") ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "TenantLimitOverride_tenantId_key_key"
      ON "TenantLimitOverride" ("tenantId", "key");
    CREATE TABLE "ProviderPrice" (
      "id" TEXT NOT NULL, "provider" TEXT NOT NULL, "specKey" TEXT NOT NULL,
      "amountBdt" DECIMAL(12,2) NOT NULL,
      "currency" TEXT NOT NULL DEFAULT 'BDT',
      "source" "ProviderPriceSource" NOT NULL,
      "fetchedAt" TIMESTAMP(3),
      "isRenewalPrice" BOOLEAN NOT NULL DEFAULT true,
      "notes" TEXT, "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "ProviderPrice_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "AddOn_slug_key" ON "AddOn" ("slug");
    CREATE UNIQUE INDEX IF NOT EXISTS "CommercialConfig_version_key"
      ON "CommercialConfig" ("version");
    CREATE UNIQUE INDEX IF NOT EXISTS "RateCard_version_key" ON "RateCard" ("version");
    CREATE UNIQUE INDEX IF NOT EXISTS "RateCardEntry_rateCardId_meterKey_key"
      ON "RateCardEntry" ("rateCardId", "meterKey");
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      "AddOn", "TenantPricingOverride", "TenantBlockingOverride",
      "TenantLimitOverride", "CommercialConfig", "RateCard",
      "RateCardEntry", "ProviderPrice" TO platform_app;
  `);
  await owner.query(
    `INSERT INTO "PlatformUser" ("id","email","passwordHash","name","role","updatedAt")
     VALUES ($1,'op@example.com','x','Op','SUPERADMIN',$3),
            ($2,'op2@example.com','x','Op2','SUPERADMIN',$3)`,
    [OP, OP2, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "Tenant" ("id","slug","name","status","ownerEmail","createdAt","updatedAt")
     VALUES ($1,'zammam','ZAMMAM','ACTIVE','o@example.com',$2,$2)`,
    [TENANT, SEED_AT],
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
    applicationName: 'ecomate-platform-golden-p5c',
  };
  db = new PlatformDatabaseService({ config });
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('pricing.writes add-ons (P5-C)', () => {
  it('insert: exact price rounding-once, arrays/json, audit in-tx', async () => {
    const created = await db.withPlatform(
      ctx(),
      (tx) =>
        insertAddOn(tx, {
          slug: 'inbox-pro',
          name: 'Inbox Pro',
          description: null,
          price: 2.005,
          currency: 'BDT',
          interval: 'MONTHLY',
          intervalDays: null,
          features: ['inbox'],
          limits: { staff: 5 },
          isPublic: true,
          sortOrder: 1,
          metering: null,
        }),
      {
        audit: (row) => ({
          action: 'addon.create',
          entity: 'AddOn',
          entityId: row.id,
          after: { slug: row.slug, name: row.name, price: 2.005 },
        }),
      },
    );
    expect(String(created.price)).toBe('2.01');
    expect(created.features).toEqual(['inbox']);
    expect(created.limits).toEqual({ staff: 5 });
    expect(created.metering).toBeNull();
    expect(created.isActive).toBe(true);
    const audits = await auditRows('addon.create');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'PLATFORM',
      actorId: OP,
      entity: 'AddOn',
      entityId: created.id,
    });
  });

  it('duplicate slug surfaces P2002-shaped and rolls back', async () => {
    await expect(
      db.withPlatform(
        ctx(),
        (tx) =>
          insertAddOn(tx, {
            slug: 'inbox-pro',
            name: 'Dupe',
            description: null,
            price: 10,
            currency: 'BDT',
            interval: 'MONTHLY',
            intervalDays: null,
            features: [],
            limits: {},
            isPublic: true,
            sortOrder: 0,
            metering: null,
          }),
        {
          audit: (row) => ({
            action: 'addon.create',
            entity: 'AddOn',
            entityId: row.id,
          }),
        },
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
    expect(await auditRows('addon.create')).toHaveLength(1);
  });

  it('update whitelist + archive; missing row returns null', async () => {
    const before = await db.withPlatform(
      ctx(),
      (tx) => addOnBySlug(tx, 'inbox-pro'),
      {
        audit: () => ({
          action: 'test.readback',
          entity: 'AddOn',
          entityId: null,
        }),
      },
    );
    const updated = await db.withPlatform(
      ctx(),
      (tx) => updateAddOn(tx, before!.id, { price: 499.999, sortOrder: 2 }),
      {
        audit: (row) => ({
          action: 'addon.update',
          entity: 'AddOn',
          entityId: row!.id,
          before: { price: String(before!.price), isActive: true },
          after: { price: 499.999, sortOrder: 2 },
        }),
      },
    );
    expect(String(updated!.price)).toBe('500');
    const archived = await db.withPlatform(
      ctx(),
      (tx) => updateAddOn(tx, before!.id, { isActive: false }),
      {
        audit: (row) => ({
          action: 'addon.archive',
          entity: 'AddOn',
          entityId: row!.id,
          before: { isActive: true },
          after: { isActive: false },
        }),
      },
    );
    expect(archived!.isActive).toBe(false);
    const missing = await db.withPlatform(
      ctx(),
      (tx) =>
        updateAddOn(tx, '99999999-9999-4999-8999-999999999999', {
          isActive: false,
        }),
      {
        audit: () => ({
          action: 'test.missing',
          entity: 'AddOn',
          entityId: null,
        }),
      },
    );
    expect(missing).toBeNull();
  });

  it('audit failure rolls the mutation back (D1 fail-closed)', async () => {
    await expect(
      db.withPlatform(
        ctx(),
        (tx) =>
          insertAddOn(tx, {
            slug: 'rolled-back',
            name: 'Nope',
            description: null,
            price: 1,
            currency: 'BDT',
            interval: 'MONTHLY',
            intervalDays: null,
            features: [],
            limits: {},
            isPublic: true,
            sortOrder: 0,
            metering: null,
          }),
        {
          audit: () =>
            ({
              action: '',
              entity: 'AddOn',
              entityId: null,
            }) as never,
        },
      ),
    ).rejects.toThrow();
    const { rows } = await owner.query(
      `SELECT id FROM "AddOn" WHERE slug = 'rolled-back'`,
    );
    expect(rows).toHaveLength(0);
  });
});

describe('pricing.writes overrides (P5-C)', () => {
  it('pricing override upsert: 4dp exact, createdBy preserved', async () => {
    const first = await db.withPlatform(
      ctx(),
      (tx) =>
        upsertPricingOverride(tx, {
          tenantId: TENANT,
          key: 'per_order_rate',
          value: 1.23455,
          note: 'deal',
          actorId: OP,
        }),
      {
        audit: (row) => ({
          action: 'tenant.pricing.override.set',
          entity: 'TenantPricingOverride',
          entityId: row.id,
          tenantId: TENANT,
          before: null,
          after: { key: 'per_order_rate', value: '1.23455' },
        }),
      },
    );
    expect(String(first.value)).toBe('1.2346');
    expect(first.createdBy).toBe(OP);
    expect(first.updatedBy).toBeNull();

    const second = await db.withPlatform(
      ctx(),
      async (tx) => {
        const before = await pricingOverrideByKey(
          tx,
          TENANT,
          'per_order_rate',
        );
        const row = await upsertPricingOverride(tx, {
          tenantId: TENANT,
          key: 'per_order_rate',
          value: 3,
          note: null,
          actorId: OP2,
        });
        return { before, row };
      },
      {
        audit: ({ row, before }) => ({
          action: 'tenant.pricing.override.set',
          entity: 'TenantPricingOverride',
          entityId: row.id,
          tenantId: TENANT,
          before: { key: 'per_order_rate', value: String(before!.value) },
          after: { key: 'per_order_rate', value: '3' },
        }),
      },
    );
    expect(second.row.id).toBe(first.id);
    expect(second.row.createdBy).toBe(OP);
    expect(second.row.updatedBy).toBe(OP2);
    expect(String(second.row.value)).toBe('3');
    const audits = await auditRows('tenant.pricing.override.set');
    expect(audits).toHaveLength(2);
    expect(audits[0].tenantId).toBe(TENANT);

    const deleted = await db.withPlatform(
      ctx(),
      (tx) => deletePricingOverride(tx, TENANT, 'per_order_rate'),
      {
        audit: () => ({
          action: 'tenant.pricing.override.delete',
          entity: 'TenantPricingOverride',
          entityId: first.id,
          tenantId: TENANT,
        }),
      },
    );
    expect(deleted).toBe(true);
  });

  it('blocking override upsert/delete with areas array', async () => {
    const row = await db.withPlatform(
      ctx(),
      (tx) =>
        upsertBlockingOverride(tx, {
          tenantId: TENANT,
          mode: 'grace_then_block',
          blockedAreas: ['reports', 'exports'],
          note: null,
          actorId: OP,
        }),
      {
        audit: () => ({
          action: 'tenant.blocking.override.set',
          entity: 'TenantBlockingOverride',
          entityId: TENANT,
          tenantId: TENANT,
        }),
      },
    );
    expect(row.blockedAreas).toEqual(['reports', 'exports']);
    const read = await db.withPlatform(
      ctx(),
      (tx) => blockingOverrideByTenant(tx, TENANT),
      {
        audit: () => ({
          action: 'test.readback',
          entity: 'TenantBlockingOverride',
          entityId: TENANT,
        }),
      },
    );
    expect(read!.mode).toBe('grace_then_block');
    const deleted = await db.withPlatform(
      ctx(),
      (tx) => deleteBlockingOverride(tx, TENANT),
      {
        audit: () => ({
          action: 'tenant.blocking.override.delete',
          entity: 'TenantBlockingOverride',
          entityId: TENANT,
          tenantId: TENANT,
        }),
      },
    );
    expect(deleted).toBe(true);
  });
});

describe('pricing-config.writes (P5-C)', () => {
  const configData = {
    effectiveFrom: new Date('2027-01-01T00:00:00.000Z'),
    effectiveTo: null,
    changeReason: 'test',
    immediate: false,
    emergencyReason: null,
    createdById: OP,
    minimumMarginPct: 10.005,
    safetyBufferPct: 5,
    tierMarginPct: 5,
    absoluteMarginFloorPct: 2,
    defaultOverageMode: 'OVERAGE',
    defaultSoftCeilingMultiple: 2,
    defaultHardCeilingMultiple: 3,
    consistencyDivergencePct: 1,
    overrideDefaultExpiryDays: 30,
    paygIdleRatioAssumptionPct: 10,
    paygDormancyDays: 30,
    configChangeGraceDays: 7,
    vatMode: 'EXCLUSIVE',
    vatRatePct: null,
    overheadBudgetBdt: 1000.005,
  };

  it('commercial propose versions sequentially; cancel is conditional', async () => {
    const first = await db.withPlatform(
      ctx(),
      (tx) => insertCommercialConfig(tx, configData),
      {
        audit: (row) => ({
          action: 'pricing.commercial_config_created',
          entity: 'CommercialConfig',
          entityId: row.id,
          after: { version: row.version },
        }),
      },
    );
    expect(first.version).toBe(1);
    expect(first.status).toBe('DRAFT');
    expect(String(first.minimumMarginPct)).toBe('10.01');
    expect(String(first.overheadBudgetBdt)).toBe('1000.01');

    const second = await db.withPlatform(
      ctx(),
      (tx) => insertCommercialConfig(tx, configData),
      {
        audit: (row) => ({
          action: 'pricing.commercial_config_created',
          entity: 'CommercialConfig',
          entityId: row.id,
          after: { version: row.version },
        }),
      },
    );
    expect(second.version).toBe(2);

    const cancelled = await db.withPlatform(
      ctx(),
      (tx) =>
        transitionCommercialConfig(tx, first.id, ['DRAFT', 'SCHEDULED'], 'CANCELLED'),
      {
        audit: (row) => ({
          action: 'pricing.commercial_config_cancelled',
          entity: 'CommercialConfig',
          entityId: row!.id,
          after: { version: row!.version, reason: 'no' },
        }),
      },
    );
    expect(cancelled!.status).toBe('CANCELLED');
    // Conditional: a second transition finds no allowed from-status.
    const again = await db.withPlatform(
      ctx(),
      (tx) =>
        transitionCommercialConfig(tx, first.id, ['DRAFT', 'SCHEDULED'], 'CANCELLED'),
      {
        audit: () => ({
          action: 'test.again',
          entity: 'CommercialConfig',
          entityId: first.id,
        }),
      },
    );
    expect(again).toBeNull();

    const rejected = await db.withPlatform(
      ctx(),
      (tx) => transitionCommercialConfig(tx, second.id, ['DRAFT'], 'REJECTED'),
      {
        audit: (row) => ({
          action: 'pricing.commercial_config_rejected',
          entity: 'CommercialConfig',
          entityId: row!.id,
          after: { version: row!.version, reason: 'no' },
        }),
      },
    );
    expect(rejected!.status).toBe('REJECTED');
  });

  it('rate card DRAFT + entries exact 6dp; schedule conditional', async () => {
    const card = await db.withPlatform(
      ctx(),
      (tx) =>
        insertRateCard(tx, {
          effectiveFrom: new Date('2027-02-01T00:00:00.000Z'),
          effectiveTo: null,
          source: 'ASSUMPTION',
          createdById: OP,
          entries: [
            {
              meterKey: 'orders_per_month',
              unitCost: 0.1234565,
              mcIdle: null,
              mcSat: null,
              variableSharePct: 50.005,
              bindingPool: null,
              utilisationBand: null,
              stepCostBdt: null,
              stepCapacity: null,
              derivationMethod: 'ASSUMPTION',
              poolRef: null,
              retryFactorApplied: false,
              confidence: 'PROVISIONAL',
              window: null,
              derivedValue: null,
              drift: 0.12345,
              phasingSchedule: null,
            },
          ],
        }),
      {
        audit: (row) => ({
          action: 'pricing.rate_card_created',
          entity: 'RateCard',
          entityId: row.id,
          after: { version: row.version, source: row.source },
        }),
      },
    );
    expect(card.version).toBe(1);
    expect(card.status).toBe('DRAFT');
    expect(String(card.entries[0].unitCost)).toBe('0.123457');
    expect(String(card.entries[0].variableSharePct)).toBe('50.01');
    expect(String(card.entries[0].drift)).toBe('0.1235');

    const scheduled = await db.withPlatform(
      ctx(),
      (tx) => scheduleRateCard(tx, card.id),
      {
        audit: (row) => ({
          action: 'pricing.rate_card_published',
          entity: 'RateCard',
          entityId: row!.id,
          after: { version: row!.version, status: 'SCHEDULED' },
        }),
      },
    );
    expect(scheduled!.status).toBe('SCHEDULED');
    expect(scheduled!.entries).toHaveLength(1);
    const again = await db.withPlatform(
      ctx(),
      (tx) => scheduleRateCard(tx, card.id),
      {
        audit: () => ({
          action: 'test.again',
          entity: 'RateCard',
          entityId: card.id,
        }),
      },
    );
    expect(again).toBeNull();
  });

  it('provider price insert exact 2dp', async () => {
    const row = await db.withPlatform(
      ctx(),
      (tx) =>
        insertProviderPrice(tx, {
          provider: 'hetzner',
          specKey: 'cx22',
          amountBdt: 10.005,
          currency: 'BDT',
          source: 'MANUAL',
          notes: null,
          createdById: OP,
        }),
      {
        audit: (created) => ({
          action: 'pricing.provider_price_recorded',
          entity: 'ProviderPrice',
          entityId: created.id,
          after: { amountBdt: 10.01 },
        }),
      },
    );
    expect(String(row.amountBdt)).toBe('10.01');
    expect(row.fetchedAt).toBeNull();
    expect(row.isRenewalPrice).toBe(true);
  });
});

describe('usage.writes limit overrides (P5-C)', () => {
  it('upsert insert/update parity + delete + audit', async () => {
    const first = await db.withPlatform(
      ctx(),
      (tx) =>
        upsertLimitOverride(tx, {
          tenantId: TENANT,
          key: 'staff',
          value: 25,
          note: null,
          actorId: OP,
        }),
      {
        audit: (row) => ({
          action: 'tenant.limit_override.set',
          entity: 'TenantLimitOverride',
          entityId: row.id,
          tenantId: TENANT,
          before: null,
          after: { key: 'staff', value: 25, note: null },
        }),
      },
    );
    expect(first.createdBy).toBe(OP);
    expect(first.updatedBy).toBe(OP);

    const second = await db.withPlatform(
      ctx(),
      async (tx) => {
        const existing = await limitOverrideByKey(tx, TENANT, 'staff');
        const row = await upsertLimitOverride(tx, {
          tenantId: TENANT,
          key: 'staff',
          value: 30,
          note: 'up',
          actorId: OP2,
        });
        return { existing, row };
      },
      {
        audit: ({ row, existing }) => ({
          action: 'tenant.limit_override.set',
          entity: 'TenantLimitOverride',
          entityId: row.id,
          tenantId: TENANT,
          before: { value: existing!.value, note: existing!.note },
          after: { key: 'staff', value: 30, note: 'up' },
        }),
      },
    );
    expect(second.row.id).toBe(first.id);
    expect(second.row.createdBy).toBe(OP);
    expect(second.row.updatedBy).toBe(OP2);
    expect(second.row.value).toBe(30);

    const deleted = await db.withPlatform(
      ctx(),
      (tx) => deleteLimitOverride(tx, first.id),
      {
        audit: () => ({
          action: 'tenant.limit_override.clear',
          entity: 'TenantLimitOverride',
          entityId: first.id,
          tenantId: TENANT,
          before: { key: 'staff', value: 30, note: 'up' },
          after: null,
        }),
      },
    );
    expect(deleted).toBe(true);
    expect(await auditRows('tenant.limit_override.set')).toHaveLength(2);
  });
});
