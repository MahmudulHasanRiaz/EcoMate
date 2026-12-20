// Pin TZ before Date/pg parsing (P1 golden precedent).
process.env.TZ = 'UTC';

import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  type PlatformPurpose,
  mintOperatorContext,
  type DatabaseConfig,
} from '../../src/database';
import {
  markDomainChecked,
  removeDomainRow,
  setDomainRedirectRow,
  setMainDomainRow,
  verifyDomainRow,
} from '../../src/domains/domains.drizzle';
import {
  bulkUpdateFeatureKind,
  updateFeatureRow,
} from '../../src/features/features.drizzle';
import { upsertNonSecretSetting } from '../../src/settings/settings.drizzle';
import { upsertDomainConfigSetting } from '../../src/config/domain-config.drizzle';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence, platform P4-D safe writes (domains.writes,
 * features.writes, settings.writes non-secret keys, config.writes).
 * Real embedded PostgreSQL, no mocks: write closures run inside
 * PlatformDatabaseService.withPlatform as platform_app with the D1
 * in-tx audit descriptor; returned shapes canonical-JSON compared
 * zero-diff against hand-built Prisma-shape expectations, DB state
 * + AuditLog rows asserted, audit-failure rollback proven, and
 * secret absence proven (TenantDomain.verificationToken seeded
 * SECRET-*, secret setting keys refused before any query).
 *
 * Purpose stand-in: 'domains.write'/'features.write'/
 * 'settings.write'/'config.write' are not yet in the coordinator-
 * owned purpose table, so minting them would throw pre-checkout.
 * This harness uses the registered write purpose 'leads.write'
 * (same opclass/roles/audit mechanics) — rerun with the real
 * purposes after coordinator registration, before any flag ON.
 */

const OP = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-17T10:00:00.000Z');
const SEED_AT = new Date('2026-12-01T00:00:00.000Z');

const DDL = `
CREATE TYPE "TenantDomainType" AS ENUM ('SUBDOMAIN', 'CUSTOM');
CREATE TYPE "TenantDomainStatus" AS ENUM ('PENDING', 'VERIFIED', 'ACTIVE', 'FAILED', 'DISABLED');
CREATE TYPE "TenantDomainRole" AS ENUM ('STANDARD', 'REDIRECT');
CREATE TYPE "FeatureKind" AS ENUM ('INITIAL', 'ADD_ON');
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TABLE "TenantDomain" (
  "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "host" TEXT NOT NULL,
  "type" "TenantDomainType" NOT NULL DEFAULT 'SUBDOMAIN',
  "baseDomain" TEXT, "isPrimary" BOOLEAN NOT NULL DEFAULT false,
  "role" "TenantDomainRole" NOT NULL DEFAULT 'STANDARD',
  "isApex" BOOLEAN NOT NULL DEFAULT false,
  "makePrimaryOnVerify" BOOLEAN NOT NULL DEFAULT false,
  "verificationToken" TEXT,
  "status" "TenantDomainStatus" NOT NULL DEFAULT 'PENDING',
  "tlsStatus" TEXT, "verifiedAt" TIMESTAMP(3), "lastCheckedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "TenantDomain_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "TenantDomain_host_key" ON "TenantDomain"("host");
CREATE TABLE "AddOn" (
  "id" TEXT NOT NULL, "slug" TEXT NOT NULL, "name" TEXT NOT NULL,
  "price" DECIMAL(12,2) NOT NULL, "currency" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT "AddOn_pkey" PRIMARY KEY ("id"));
CREATE TABLE "Feature" (
  "key" TEXT NOT NULL, "name" TEXT NOT NULL, "description" TEXT,
  "category" TEXT NOT NULL, "dependencies" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "unit" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "kind" "FeatureKind" NOT NULL DEFAULT 'INITIAL',
  "scope" TEXT, "withoutAccess" TEXT, "addOnId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Feature_pkey" PRIMARY KEY ("key"));
CREATE TABLE "PlatformSetting" (
  "key" TEXT NOT NULL, "value" JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PlatformSetting_pkey" PRIMARY KEY ("key"));
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT, "tenantId" TEXT, "action" TEXT NOT NULL,
  "entity" TEXT NOT NULL, "entityId" TEXT, "before" JSONB, "after" JSONB,
  "ip" TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id"));
REVOKE ALL ON "TenantDomain", "AddOn", "Feature", "PlatformSetting", "AuditLog" FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON "TenantDomain", "Feature", "PlatformSetting" TO platform_app;
GRANT SELECT ON "AddOn" TO platform_app;
GRANT INSERT, SELECT ON "AuditLog" TO platform_app;
`;

let golden: GoldenDb;
let db: PlatformDatabaseService;
let owner: Client;

const writeCtx = (purpose: PlatformPurpose = 'domains.write') =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose,
    operationClass: 'write',
    tenantIds: [TENANT],
  });

async function auditRows(action: string) {
  const r = await owner.query(
    'SELECT "actorType", "actorId", "tenantId", action, entity, ' +
      '"entityId", before, after FROM "AuditLog" WHERE action = $1 ' +
      'ORDER BY "createdAt" ASC, "entityId" ASC',
    [action],
  );
  return r.rows;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-p4d] mode=${golden.mode} server=${golden.serverVersion}`);
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(DDL);
  const domain = (
    id: string, host: string, type: string, isPrimary: boolean,
    role: string, status: string, token: string | null,
  ) =>
    owner.query(
      'INSERT INTO "TenantDomain" (id, "tenantId", host, type, ' +
        '"isPrimary", role, "verificationToken", status, "createdAt", ' +
        '"updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)',
      [id, TENANT, host, type, isPrimary, role, token, status, SEED_AT],
    );
  await domain('dom-sub', 'acme.ecomate.bd', 'SUBDOMAIN', false, 'STANDARD', 'ACTIVE', null);
  await domain('dom-main', 'shop.example.com', 'CUSTOM', true, 'STANDARD', 'VERIFIED', 'SECRET-TOKEN-MAIN');
  await domain('dom-new', 'www.example.com', 'CUSTOM', false, 'STANDARD', 'PENDING', 'SECRET-TOKEN-NEW');
  await domain('dom-old', 'old.example.com', 'CUSTOM', false, 'REDIRECT', 'VERIFIED', 'SECRET-TOKEN-OLD');
  await owner.query(
    'INSERT INTO "AddOn" (id, slug, name, price, currency) VALUES ($1,$2,$3,$4,$5)',
    ['addon-1', 'inbox', 'Unified Inbox', '499.00', 'BDT'],
  );
  for (const [key, kind, addOnId] of [
    ['storefront', 'INITIAL', null],
    ['inbox', 'INITIAL', 'addon-1'],
    ['pos', 'INITIAL', null],
  ] as const) {
    await owner.query(
      'INSERT INTO "Feature" (key, name, category, kind, "addOnId", ' +
        '"createdAt", "updatedAt") VALUES ($1,$1,$2,$3,$4,$5,$5)',
      [key, 'core', kind, addOnId, SEED_AT],
    );
  }
  await owner.query(
    'INSERT INTO "PlatformSetting" (key, value, "updatedAt") VALUES ($1,$2::jsonb,$3)',
    ['smtp', JSON.stringify({ pass: 'SECRET-SMTP' }), SEED_AT],
  );
  const config: DatabaseConfig = {
    enabled: true, connectionString: golden.appUrl, poolMax: 4,
    idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-platform-golden-p4d',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('domains.writes', () => {
  it('verify promote: exact shape, sibling demoted, audit in-tx, secret absent', async () => {
    const row = await db.withPlatform(
      writeCtx(),
      (tx) => verifyDomainRow(tx, {
        tenantId: TENANT, id: 'dom-new', now: NOW, isApex: false, promote: true,
      }),
      {
        audit: {
          action: 'tenant.domain.verify', entity: 'TenantDomain',
          entityId: 'dom-new', tenantId: TENANT,
          before: { status: 'PENDING' },
          after: { status: 'VERIFIED', host: 'www.example.com', role: 'STANDARD', isPrimary: true, via: 'cname' },
        },
      },
    );
    assertZeroDiff('verify row', {
      id: 'dom-new', tenantId: TENANT, host: 'www.example.com',
      type: 'CUSTOM', baseDomain: null, isPrimary: true, role: 'STANDARD',
      isApex: false, makePrimaryOnVerify: false, status: 'VERIFIED',
      tlsStatus: 'PENDING', verifiedAt: NOW, lastCheckedAt: NOW,
      createdAt: SEED_AT, updatedAt: NOW,
    }, row);
    expect(JSON.stringify(row)).not.toContain('SECRET');
    const sibling = await owner.query(
      'SELECT "isPrimary", "updatedAt" FROM "TenantDomain" WHERE id = $1',
      ['dom-main'],
    );
    expect(sibling.rows[0].isPrimary).toBe(false);
    const audits = await auditRows('tenant.domain.verify');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'PLATFORM', actorId: OP, tenantId: TENANT,
      entity: 'TenantDomain', entityId: 'dom-new',
    });
    expect(JSON.stringify(audits)).not.toContain('SECRET');
  });

  it('markChecked + setRedirect + setMain shapes; P2025 on missing', async () => {
    const checked = await db.withPlatform(
      writeCtx(),
      (tx) => markDomainChecked(tx, 'dom-old', NOW, true),
      { audit: { action: 'tenant.domain.verify.failed', entity: 'TenantDomain', entityId: 'dom-old', tenantId: TENANT, after: { verified: false } } },
    );
    expect(checked).toMatchObject({ id: 'dom-old', isApex: true, lastCheckedAt: NOW, role: 'REDIRECT' });
    const redirected = await db.withPlatform(
      writeCtx(),
      (tx) => setDomainRedirectRow(tx, 'dom-old', false, NOW),
      { audit: { action: 'tenant.domain.redirect.disable', entity: 'TenantDomain', entityId: 'dom-old', tenantId: TENANT, after: { host: 'old.example.com', enabled: false } } },
    );
    expect(redirected.role).toBe('STANDARD');
    const main = await db.withPlatform(
      writeCtx(),
      (tx) => setMainDomainRow(tx, TENANT, 'dom-main', NOW),
      { audit: { action: 'tenant.domain.set-main', entity: 'TenantDomain', entityId: 'dom-main', tenantId: TENANT, after: { host: 'shop.example.com' } } },
    );
    expect(main).toMatchObject({ id: 'dom-main', isPrimary: true, role: 'STANDARD' });
    await expect(db.withPlatform(
      writeCtx(),
      (tx) => setDomainRedirectRow(tx, 'gone', true, NOW),
      { audit: { action: 'x', entity: 'TenantDomain', entityId: 'gone' } },
    )).rejects.toMatchObject({ code: 'P2025' });
    expect(JSON.stringify([checked, redirected, main])).not.toContain('SECRET');
  });

  it('audit failure rolls the remove back (D1 fail-closed)', async () => {
    await owner.query(`
      CREATE OR REPLACE FUNCTION fail_p4d_audit() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'audit boom'; END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_p4d_audit_trg BEFORE INSERT ON "AuditLog"
        FOR EACH ROW WHEN (NEW.action = 'tenant.domain.remove')
        EXECUTE FUNCTION fail_p4d_audit();`);
    try {
      await expect(db.withPlatform(
        writeCtx(),
        (tx) => removeDomainRow(tx, { tenantId: TENANT, id: 'dom-main', wasPrimary: true, now: NOW }),
        { audit: { action: 'tenant.domain.remove', entity: 'TenantDomain', entityId: 'dom-main', tenantId: TENANT, before: { host: 'shop.example.com', type: 'CUSTOM' } } },
      )).rejects.toThrow(/fail-closed/);
    } finally {
      await owner.query(
        'DROP TRIGGER IF EXISTS fail_p4d_audit_trg ON "AuditLog"; ' +
          'DROP FUNCTION IF EXISTS fail_p4d_audit();',
      );
    }
    const still = await owner.query(
      'SELECT "isPrimary" FROM "TenantDomain" WHERE id = $1', ['dom-main'],
    );
    expect(still.rows).toHaveLength(1);
    expect(still.rows[0].isPrimary).toBe(true);
    expect(await auditRows('tenant.domain.remove')).toHaveLength(0);
  });

  it('remove primary: delete + subdomain promoted + audit', async () => {
    const result = await db.withPlatform(
      writeCtx(),
      (tx) => removeDomainRow(tx, { tenantId: TENANT, id: 'dom-main', wasPrimary: true, now: NOW }),
      { audit: { action: 'tenant.domain.remove', entity: 'TenantDomain', entityId: 'dom-main', tenantId: TENANT, before: { host: 'shop.example.com', type: 'CUSTOM' } } },
    );
    assertZeroDiff('remove result', { deleted: true, domainId: 'dom-main' }, result);
    const sub = await owner.query(
      'SELECT "isPrimary" FROM "TenantDomain" WHERE id = $1', ['dom-sub'],
    );
    expect(sub.rows[0].isPrimary).toBe(true);
    expect(await auditRows('tenant.domain.remove')).toHaveLength(1);
  });
});

describe('features.writes', () => {
  it('update: exact row incl. addOn Decimal, audit in-tx', async () => {
    const row = await db.withPlatform(
      writeCtx('features.write'),
      (tx) => updateFeatureRow(tx, 'inbox', { kind: 'ADD_ON', scope: 'Channels' }, NOW),
      { audit: { action: 'feature.kind.change', entity: 'Feature', entityId: 'inbox', before: { kind: 'initial', scope: null, withoutAccess: null }, after: { kind: 'ADD_ON', scope: 'Channels' } } },
    );
    expect(row).toMatchObject({ key: 'inbox', kind: 'ADD_ON', scope: 'Channels', updatedAt: NOW });
    expect(row.addOn?.price.toString()).toBe('499');
    expect(await auditRows('feature.kind.change')).toHaveLength(1);
  });

  it('bulkKind: updateMany + per-key audit rows in order, no duplicate', async () => {
    await db.withPlatform(
      writeCtx('features.write'),
      (tx) => bulkUpdateFeatureKind(tx, {
        keys: ['storefront', 'pos'], kind: 'ADD_ON', now: NOW,
        auditRows: [{
          id: randomUUID(), actorId: OP, entityId: 'storefront',
          before: { kind: 'initial' }, after: { kind: 'add-on', bulk: true },
        }],
      }),
      { audit: { action: 'feature.kind.change', entity: 'Feature', entityId: 'pos', before: { kind: 'initial' }, after: { kind: 'add-on', bulk: true } } },
    );
    const kinds = await owner.query(
      'SELECT key, kind FROM "Feature" ORDER BY key ASC',
    );
    expect(kinds.rows).toEqual([
      { key: 'inbox', kind: 'ADD_ON' },
      { key: 'pos', kind: 'ADD_ON' },
      { key: 'storefront', kind: 'ADD_ON' },
    ]);
    const audits = await auditRows('feature.kind.change');
    expect(audits.map((a) => a.entityId)).toEqual(['inbox', 'pos', 'storefront']);
  });
});

describe('settings.writes + config.writes', () => {
  it('non-secret upsert insert+update with audit; secret key refused, row untouched', async () => {
    await db.withPlatform(
      writeCtx('features.write'),
      (tx) => upsertNonSecretSetting(tx, 'maintenance', { enabled: true, message: 'hi' }, NOW),
      { audit: { action: 'settings.maintenance.update', entity: 'PlatformSetting', entityId: 'maintenance', before: { enabled: false, message: '' }, after: { enabled: true, message: 'hi' } } },
    );
    await db.withPlatform(
      writeCtx('settings.write'),
      (tx) => upsertNonSecretSetting(tx, 'maintenance', { enabled: false, message: '' }, NOW),
      { audit: { action: 'settings.maintenance.update', entity: 'PlatformSetting', entityId: 'maintenance', after: { enabled: false, message: '' } } },
    );
    const row = await owner.query(
      'SELECT value, "updatedAt" FROM "PlatformSetting" WHERE key = $1',
      ['maintenance'],
    );
    assertZeroDiff('maintenance value', { enabled: false, message: '' }, row.rows[0].value);
    expect(await auditRows('settings.maintenance.update')).toHaveLength(2);

    await expect(db.withPlatform(
      writeCtx('settings.write'),
      (tx) => upsertNonSecretSetting(tx, 'smtp', { pass: 'pwned' }, NOW),
      { audit: { action: 'settings.smtp.update', entity: 'PlatformSetting', entityId: 'smtp' } },
    )).rejects.toThrow('not allowlisted');
    const smtp = await owner.query(
      'SELECT value FROM "PlatformSetting" WHERE key = $1', ['smtp'],
    );
    expect(smtp.rows[0].value).toEqual({ pass: 'SECRET-SMTP' });
    expect(await auditRows('settings.smtp.update')).toHaveLength(0);
  });

  it('config upsert writes only domains key with audit', async () => {
    const value = { primaryDomain: 'ecomate.bd', baseDomains: ['ecomate.bd'] };
    await db.withPlatform(
      writeCtx('config.write'),
      (tx) => upsertDomainConfigSetting(tx, value, NOW),
      { audit: { action: 'domains.config.update', entity: 'PlatformSetting', entityId: 'domains', before: null, after: value } },
    );
    const rows = await owner.query(
      'SELECT key, value FROM "PlatformSetting" ORDER BY key ASC',
    );
    expect(rows.rows.map((r) => r.key)).toEqual(['domains', 'maintenance', 'smtp']);
    assertZeroDiff('domains value', value, rows.rows[0].value);
    expect(await auditRows('domains.config.update')).toHaveLength(1);
  });
});
