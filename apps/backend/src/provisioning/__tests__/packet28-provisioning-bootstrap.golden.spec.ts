import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { TenantBootstrapService } from '../tenant-bootstrap.service';
import { TenantOwnerService } from '../tenant-owner.service';

/**
 * Golden twin-path, packet28 'provisioning.tenant-bootstrap'
 * (DEC-22, flag OFF in prod): tenant A = real Prisma service
 * (flag OFF), tenant B = same service closure-enabled
 * (whole-op advisory-locked SQL tx). Identical inputs,
 * zero-diff final state; PINNED divergences asserted
 * explicitly: one-tx atomicity, 8-parallel bootstrap
 * exactly-once (incl. StoreLocation, no unique), rollback
 * SHARE-guard, DB-clock timestamps. Secret legs: gateway
 * credentials asserted only as boolean ='{}', never selected;
 * passwordHash never reaches SQL. CMS template leg is pinned
 * Prisma in both paths (stubbed 0 here; its own closure).
 *
 * Run: PACKET28_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet28-provisioning-bootstrap.golden --runInBand
 */
const describeGolden =
  process.env.PACKET28_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_D = '44444444-4444-4444-8444-444444444444';
const TENANT_E = '55555555-5555-4555-8555-555555555555';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TYPE "UserStatus" AS ENUM ('active','inactive','invited','suspended');
CREATE TYPE "WarehouseType" AS ENUM ('main','showroom','storage');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TABLE "User" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL, "username" TEXT NOT NULL,
  "email" TEXT NOT NULL, "phoneNumber" TEXT NOT NULL,
  "emailVerified" BOOLEAN NOT NULL DEFAULT false, "betterAuthUserId" TEXT,
  "status" "UserStatus" NOT NULL DEFAULT 'active',
  "moduleAccess" TEXT[] NOT NULL DEFAULT '{}',
  "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE (tenant_id, "username"), UNIQUE (tenant_id, "email"),
  UNIQUE (tenant_id, "betterAuthUserId"));
CREATE TABLE "AccessPreset" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "description" TEXT, "permissions" TEXT[] NOT NULL,
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" ${TS}, "updatedAt" ${TS}, UNIQUE (tenant_id, "name"));
CREATE TABLE "OrderStatus" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "color" TEXT NOT NULL DEFAULT '#6B7280',
  "nextStatuses" JSONB DEFAULT '[]'::jsonb,
  "isInitial" BOOLEAN NOT NULL DEFAULT false,
  "isFinal" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder" INT NOT NULL DEFAULT 0, "createdAt" ${TS},
  UNIQUE (tenant_id, "name"));
CREATE TABLE "SystemSetting" (${TENANT_COL}, "key" TEXT NOT NULL,
  "value" TEXT NOT NULL, "updatedAt" ${TS}, PRIMARY KEY (tenant_id, "key"));
CREATE TABLE "Warehouse" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
  "type" "WarehouseType" NOT NULL DEFAULT 'main', "address" TEXT,
  "city" TEXT, "country" TEXT NOT NULL DEFAULT 'Bangladesh', "phone" TEXT,
  "email" TEXT, "logoUrl" TEXT, "hours" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" ${TS}, "updatedAt" ${TS}, UNIQUE (tenant_id, "slug"));
CREATE TABLE "StoreLocation" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "type" TEXT NOT NULL DEFAULT 'SHOWROOM',
  "address" TEXT NOT NULL, "city" TEXT, "district" TEXT, "phone" TEXT,
  "email" TEXT, "hours" TEXT, "mapUrl" TEXT, "socials" JSONB, "photo" TEXT,
  "comingSoon" BOOLEAN NOT NULL DEFAULT false, "openingDate" TIMESTAMP(3),
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INT NOT NULL DEFAULT 0, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "EmailTemplate" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "subject" TEXT NOT NULL, "body" TEXT NOT NULL,
  "variables" JSONB DEFAULT '[]'::jsonb,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" ${TS}, "updatedAt" ${TS}, UNIQUE (tenant_id, "name"));
CREATE TABLE "PaymentOption" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "type" "PaymentOptionType" NOT NULL, "name" TEXT NOT NULL,
  "description" TEXT, "enabled" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INT NOT NULL DEFAULT 0, "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE (tenant_id, "type"));
CREATE TABLE "PaymentGateway" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "code" TEXT NOT NULL, "name" TEXT NOT NULL, "type" TEXT NOT NULL,
  "paymentOptionType" "PaymentOptionType" NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "mode" TEXT NOT NULL DEFAULT 'personal', "phoneNumber" TEXT,
  "accountId" TEXT, "credentials" JSONB DEFAULT '{}'::jsonb,
  "sortOrder" INT NOT NULL DEFAULT 0,
  "staffAutoVerifiedOverride" BOOLEAN, "editAllowedOverride" BOOLEAN,
  "showOnStorefront" BOOLEAN NOT NULL DEFAULT true,
  "showOnAdmin" BOOLEAN NOT NULL DEFAULT true,
  "showOnPos" BOOLEAN NOT NULL DEFAULT true, "logoUrl" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS}, UNIQUE (tenant_id, "code"),
  FOREIGN KEY (tenant_id, "paymentOptionType")
    REFERENCES "PaymentOption" (tenant_id, "type"));
CREATE TABLE "CmsPage" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "slug" TEXT NOT NULL, "title" TEXT NOT NULL, "content" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "showInFooter" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder" INT NOT NULL DEFAULT 0, "type" TEXT NOT NULL DEFAULT 'content',
  "templateKey" TEXT, "config" JSONB, "metaDescription" TEXT,
  "ogImage" TEXT, "effectiveDate" TIMESTAMP(3),
  "version" INT NOT NULL DEFAULT 1, "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE (tenant_id, "slug"), UNIQUE (tenant_id, "templateKey"));
CREATE TABLE "OrderStatusTransition" (${TENANT_COL},
  "id" TEXT NOT NULL PRIMARY KEY, "orderId" TEXT NOT NULL,
  "fromStatus" TEXT, "toStatus" TEXT NOT NULL, "actorUserId" TEXT,
  "actorEmployeeId" TEXT, "actorType" TEXT NOT NULL DEFAULT 'staff',
  "isFirstForStatus" BOOLEAN NOT NULL DEFAULT false,
  "idempotencyKey" TEXT, "note" TEXT,
  "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "occurredAt" ${TS}, "createdAt" ${TS});
CREATE TABLE "UserSettings" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES "User"("id") ON DELETE CASCADE,
  "theme" TEXT NOT NULL DEFAULT 'light', "font" TEXT NOT NULL DEFAULT 'inter',
  "username" TEXT, "email" TEXT, "bio" TEXT, "urls" TEXT,
  "accountName" TEXT, "accountDob" TEXT, "accountLanguage" TEXT,
  "notificationType" TEXT NOT NULL DEFAULT 'all',
  "notificationMobile" BOOLEAN NOT NULL DEFAULT false,
  "notificationCommunicationEmail" BOOLEAN NOT NULL DEFAULT false,
  "notificationSocialEmail" BOOLEAN NOT NULL DEFAULT false,
  "notificationMarketingEmail" BOOLEAN NOT NULL DEFAULT false,
  "notificationSecurityEmail" BOOLEAN NOT NULL DEFAULT true,
  "displayItems" TEXT, "autoVariantSelect" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Order" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY);
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY);
CREATE TABLE "Employee" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['User','AccessPreset','OrderStatus','SystemSetting','Warehouse','StoreLocation','EmailTemplate','PaymentOption','PaymentGateway','CmsPage','OrderStatusTransition','UserSettings','Order','Product','Employee'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  'provisioning.tenant-bootstrap': {
    owner: 'drizzle-migration', description: 't', expiry: 't',
  },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'provisioning.tenant-bootstrap',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

const dtoFor = (tenantId: string) => ({
  tenantId,
  slug: 'acme',
  name: 'Acme Store',
  ownerEmail: 'owner@example.com',
  ownerPhone: '+8801700000000',
  ownerName: 'Acme Owner',
  passwordHash: '$2b$12$goldensecretneverstored',
  canonicalDomain: 'https://acme.ecomate.bd',
});

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
let bootA: TenantBootstrapService, bootB: TenantBootstrapService;
let ownerB: TenantOwnerService;
const resetCalls: string[] = [];
const inTenant = <T>(tenantId: string, slug: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug }, fn);

async function rows(tenantId: string, sql: string) {
  return db.withTenant(tenantId, (tx) => tx.query(sql, [tenantId]));
}
function norm(input: Record<string, unknown>[]) {
  return input.map((r) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      if (k === 'tenant_id' || k === 'id') continue;
      out[k] = v instanceof Date ? 'DATE' : v;
    }
    return out;
  });
}
async function snapshot(tenantId: string) {
  const statuses = await rows(
    tenantId,
    `SELECT id, name, color, "nextStatuses", "isInitial", "isFinal", "sortOrder", "createdAt" FROM "OrderStatus" WHERE tenant_id = $1 ORDER BY "sortOrder"`,
  );
  const nameById = new Map(statuses.map((s) => [s.id, s.name]));
  return {
    user: norm(await rows(tenantId,
      `SELECT "firstName","lastName",username,email,"phoneNumber","emailVerified","betterAuthUserId",status::text AS status,"moduleAccess","createdAt","updatedAt" FROM "User" WHERE tenant_id = $1 ORDER BY email`)),
    presets: norm(await rows(tenantId,
      `SELECT name,description,permissions,"isSystem","createdAt","updatedAt" FROM "AccessPreset" WHERE tenant_id = $1 ORDER BY name`)),
    statuses: norm(statuses).map((s) => ({
      ...s,
      nextStatuses: ((s.nextStatuses as string[]) ?? []).map(
        (id) => nameById.get(id) ?? 'MISSING',
      ),
    })),
    settings: norm(await rows(tenantId,
      `SELECT key, value, "updatedAt" FROM "SystemSetting" WHERE tenant_id = $1 ORDER BY key`)),
    warehouse: norm(await rows(tenantId,
      `SELECT name,slug,type::text AS type,address,city,country,phone,email,"logoUrl",hours,"isActive","createdAt","updatedAt" FROM "Warehouse" WHERE tenant_id = $1`)),
    location: norm(await rows(tenantId,
      `SELECT name,type,address,city,district,phone,email,hours,"mapUrl",socials,photo,"comingSoon","openingDate","isActive","sortOrder","createdAt","updatedAt" FROM "StoreLocation" WHERE tenant_id = $1`)),
    templates: norm(await rows(tenantId,
      `SELECT name,subject,body,variables,"isActive","createdAt","updatedAt" FROM "EmailTemplate" WHERE tenant_id = $1 ORDER BY name`)),
    options: norm(await rows(tenantId,
      `SELECT type::text AS type,name,description,enabled,"sortOrder","createdAt","updatedAt" FROM "PaymentOption" WHERE tenant_id = $1 ORDER BY "sortOrder"`)),
    // credentials never selected; boolean-only secret check.
    gateway: norm(await rows(tenantId,
      `SELECT code,name,type,"paymentOptionType"::text AS "paymentOptionType",enabled,mode,"phoneNumber","accountId","sortOrder","staffAutoVerifiedOverride","editAllowedOverride","showOnStorefront","showOnAdmin","showOnPos","logoUrl","createdAt","updatedAt", (credentials = '{}'::jsonb) AS "credentialsEmpty" FROM "PaymentGateway" WHERE tenant_id = $1`)),
  };
}

describeGolden('packet28 provisioning tenant-bootstrap golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet28] mode=${golden.mode} server=${golden.serverVersion}`);
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet28',
    };
    db = new DatabaseService({ config });
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
    const cms = { ensureTemplatePages: async () => 0 };
    const central = {
      getCentralUserByEmail: async () => ({ id: 'central-1' }),
      requestCentralPasswordReset: async (email: string) => {
        resetCalls.push(email);
      },
    };
    bootA = new TenantBootstrapService(
      prismaA, cms as never, central as never, db as never, flags(false),
    );
    bootB = new TenantBootstrapService(
      prismaA, cms as never, central as never, db as never, flags(true),
    );
    ownerB = new TenantOwnerService(
      prismaA, central as never, undefined, db as never, flags(true),
    );
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('zero-diff bootstrap Prisma vs Drizzle + idempotent retry', async () => {
    const a = await inTenant(TENANT_A, 'a', () =>
      bootA.bootstrap(dtoFor(TENANT_A) as never),
    );
    const b = await inTenant(TENANT_B, 'b', () =>
      bootB.bootstrap(dtoFor(TENANT_B) as never),
    );
    const { ownerUserId: _a, tenantId: _ta, ...countsA } = a;
    const { ownerUserId: _b, tenantId: _tb, ...countsB } = b;
    expect(countsB).toEqual(countsA);
    expect(countsB).toMatchObject({
      presetsCreated: 5,
      orderStatusesCreated: 16,
      settingsCreated: 11,
      warehousesCreated: 1,
      storeLocationsCreated: 1,
      emailTemplatesCreated: 2,
      pagesCreated: 0,
    });
    const snapA = await snapshot(TENANT_A);
    const snapB = await snapshot(TENANT_B);
    for (const key of Object.keys(snapA) as Array<keyof typeof snapA>) {
      assertZeroDiff(key, snapA[key], snapB[key]);
    }
    expect(snapB.gateway[0].credentialsEmpty).toBe(true);

    const retry = await inTenant(TENANT_B, 'b', () =>
      bootB.bootstrap(dtoFor(TENANT_B) as never),
    );
    expect(retry.ownerUserId).toBe(b.ownerUserId);
    expect(retry).toMatchObject({
      presetsCreated: 0,
      orderStatusesCreated: 0,
      settingsCreated: 0,
      warehousesCreated: 0,
      storeLocationsCreated: 0,
      emailTemplatesCreated: 0,
    });
  });

  it('concurrency exactly-once: 8 parallel bootstraps, one seed', async () => {
    const results = await inTenant(TENANT_C, 'c', () =>
      Promise.all(
        Array.from({ length: 8 }, () =>
          bootB.bootstrap(dtoFor(TENANT_C) as never),
        ),
      ),
    );
    expect(new Set(results.map((r) => r.ownerUserId)).size).toBe(1);
    const sum = (k: keyof (typeof results)[number]) =>
      results.reduce((s, r) => s + (r[k] as number), 0);
    expect(sum('presetsCreated')).toBe(5);
    expect(sum('orderStatusesCreated')).toBe(16);
    expect(sum('settingsCreated')).toBe(11);
    expect(sum('warehousesCreated')).toBe(1);
    expect(sum('storeLocationsCreated')).toBe(1);
    expect(sum('emailTemplatesCreated')).toBe(2);
    const snap = await snapshot(TENANT_C);
    expect(snap.user).toHaveLength(1);
    expect(snap.presets).toHaveLength(5);
    expect(snap.statuses).toHaveLength(16);
    expect(snap.location).toHaveLength(1);
    expect(snap.gateway).toHaveLength(1);
    expect(snap.options).toHaveLength(3);
  });

  it('username collision suffix + unlinked-owner repair link', async () => {
    await db.withTenant(TENANT_D, (tx) =>
      tx.query(
        `INSERT INTO "User" (tenant_id, id, "firstName", "lastName", username, email, "phoneNumber") VALUES ($1, 'taken-1', 'Taken', 'User', 'owner', 'other@example.com', '')`,
        [TENANT_D],
      ),
    );
    await inTenant(TENANT_D, 'd', () =>
      bootB.bootstrap(dtoFor(TENANT_D) as never),
    );
    const dUsers = await rows(
      TENANT_D,
      `SELECT username, email FROM "User" WHERE tenant_id = $1 ORDER BY email`,
    );
    expect(dUsers).toEqual([
      { username: 'owner', email: 'other@example.com' },
      { username: 'owner-1', email: 'owner@example.com' },
    ]);

    await db.withTenant(TENANT_E, (tx) =>
      tx.query(
        `INSERT INTO "User" (tenant_id, id, "firstName", "lastName", username, email, "phoneNumber", "betterAuthUserId") VALUES ($1, 'unlinked-1', 'Acme', 'Owner', 'owner', 'owner@example.com', '', NULL)`,
        [TENANT_E],
      ),
    );
    const e = await inTenant(TENANT_E, 'e', () =>
      bootB.bootstrap(dtoFor(TENANT_E) as never),
    );
    expect(e.ownerUserId).toBe('unlinked-1');
    const eUser = await rows(
      TENANT_E,
      `SELECT "betterAuthUserId", "emailVerified" FROM "User" WHERE tenant_id = $1`,
    );
    expect(eUser).toEqual([
      { betterAuthUserId: 'central-1', emailVerified: true },
    ]);
  });

  it('owner-reset read + rollback guard, delete counts, isolation', async () => {
    await inTenant(TENANT_B, 'b', async () => {
      await expect(
        ownerB.sendPasswordReset({
          tenantId: TENANT_B, slug: 'b', email: 'owner@example.com',
        } as never),
      ).resolves.toEqual({ sent: true });
      await expect(
        ownerB.sendPasswordReset({
          tenantId: TENANT_B, slug: 'b', email: 'ghost@example.com',
        } as never),
      ).resolves.toEqual({ sent: true });
    });
    expect(resetCalls).toEqual(['owner@example.com']);

    // Business data blocks rollback; seed intact.
    await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `INSERT INTO "Order" (tenant_id, id) VALUES ($1, 'order-1')`,
        [TENANT_B],
      ),
    );
    await inTenant(TENANT_B, 'b', async () => {
      await expect(
        bootB.rollback({ tenantId: TENANT_B, slug: 'b' }),
      ).rejects.toThrow('already contains business data');
    });
    expect((await snapshot(TENANT_B)).user).toHaveLength(1);

    await db.withTenant(TENANT_B, (tx) =>
      tx.query(`DELETE FROM "Order" WHERE tenant_id = $1`, [TENANT_B]),
    );
    const rolled = await inTenant(TENANT_B, 'b', () =>
      bootB.rollback({ tenantId: TENANT_B, slug: 'b' }),
    );
    expect(rolled.deleted).toEqual({
      cmsPages: 0,
      emailTemplates: 2,
      accessPresets: 5,
      paymentGateways: 1,
      orderStatusTransitions: 0,
      orderStatuses: 16,
      systemSettings: 11,
      storeLocations: 1,
      warehouses: 1,
      userSettings: 0,
      users: 1,
    });
    const empty = await snapshot(TENANT_B);
    for (const [key, rowsOf] of Object.entries(empty)) {
      // Prisma rollback never deletes PaymentOption rows;
      // the Drizzle path keeps that exact residue (pinned).
      expect(rowsOf).toHaveLength(key === 'options' ? 3 : 0);
    }
    // Tenant A untouched; second rollback is a zero no-op.
    expect((await snapshot(TENANT_A)).user).toHaveLength(1);
    const again = await inTenant(TENANT_B, 'b', () =>
      bootB.rollback({ tenantId: TENANT_B, slug: 'b' }),
    );
    expect(Object.values(again.deleted).every((n) => n === 0)).toBe(true);

    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const r = await client.query(`SELECT count(*)::int AS n FROM "User"`);
      expect(r.rows[0].n).toBe(0);
    } finally {
      await client.end().catch(() => undefined);
    }
  });
});
