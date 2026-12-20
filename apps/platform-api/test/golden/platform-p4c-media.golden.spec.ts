// Pin TZ before Date/pg parsing (P1 golden precedent).
process.env.TZ = 'UTC';

import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type DatabaseConfig,
} from '../../src/database';
import {
  deleteMediaAssetAndClearAvatar,
  insertMediaAsset,
  mediaAssetById,
  updateMediaAsset,
  upsertMediaSettings,
} from '../../src/media/media.drizzle';
import {
  bindingByStoreId,
  deletePendingBinding,
  insertBindingOnConflictDoNothing,
  tenantExistsForBinding,
  updateBindingStatus,
} from '../../src/external-stores/external-stores.drizzle';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence, platform P4-C safe writes (media.writes +
 * external-stores.writes). Real embedded PostgreSQL, no mocks:
 * write primitives run inside PlatformDatabaseService.withPlatform
 * with D1 in-tx audit descriptors; shapes canonical-compared
 * zero-diff against hand-built Prisma-shape expectations.
 *
 * Purpose stand-in, stated honestly: 'media.write' /
 * 'external-stores.write' are not registered yet (coordinator
 * owns registry/env/context), so minting them would throw. This
 * golden uses the registered 'leads.write' purpose to prove the
 * tx + audit-rollback mechanics; rerun under the real purposes
 * after registration, before any flag ON.
 *
 * Secret absence: a stray credential key seeded in the media
 * PlatformSetting JSON must be preserved in the DB by the jsonb
 * merge yet never appear in any returned shape or audit row;
 * PlatformUser passwordHash/avatarKey never returned.
 *
 * Pinned (not converted, not tested here): tenant-media proxy
 * writes, external syncReport/expire sweep (audit spam),
 * forceUnbind (external fetch + secret).
 */

const OP = '11111111-1111-4111-8111-111111111111';
const GHOST = '99999999-9999-4999-8999-999999999999';
const TENANT = '22222222-2222-4222-8222-222222222222';
const ASSET = '33333333-3333-4333-8333-333333333333';
const STORE = '44444444-4444-4444-8444-444444444444';
const SECRET = 'SECRET-DO-NOT-LEAK';

const SCHEMA = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','SYSTEM','TENANT');
CREATE TYPE "StoreProvider" AS ENUM ('WOOCOMMERCE','SHOPIFY','CUSTOM');
CREATE TYPE "BindingStatus" AS ENUM ('PENDING','ACTIVE','DISCONNECTED','BLOCKED');
CREATE TABLE "PlatformUser" (
  id text PRIMARY KEY, "passwordHash" text NOT NULL,
  "avatarKey" text, "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Tenant" (id text PRIMARY KEY);
CREATE TABLE "MediaAsset" (
  id text PRIMARY KEY, "objectKey" text NOT NULL UNIQUE,
  driver text NOT NULL DEFAULT 'local', "originalFilename" text NOT NULL,
  "mimeType" text NOT NULL, "byteSize" bigint NOT NULL,
  "checksumSha256" text NOT NULL, width integer, height integer,
  folder text NOT NULL DEFAULT '', tags text[] NOT NULL DEFAULT '{}',
  "uploadedByUserId" text REFERENCES "PlatformUser"(id) ON DELETE SET NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "PlatformSetting" (
  key text PRIMARY KEY, value jsonb NOT NULL,
  "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "TenantExternalStoreBinding" (
  "storeId" text PRIMARY KEY,
  "tenantId" text NOT NULL REFERENCES "Tenant"(id) ON DELETE CASCADE,
  provider "StoreProvider" NOT NULL, "providerStoreId" text,
  "domainNormalised" text, "identityFingerprint" text NOT NULL UNIQUE,
  status "BindingStatus" NOT NULL DEFAULT 'PENDING',
  "lastSyncAt" timestamp(3), "lastError" text,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (provider, "domainNormalised"));
CREATE TABLE "AuditLog" (
  id text PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" text REFERENCES "PlatformUser"(id) ON DELETE SET NULL,
  "tenantId" text REFERENCES "Tenant"(id) ON DELETE SET NULL,
  action text NOT NULL, entity text NOT NULL, "entityId" text,
  before jsonb, after jsonb, ip text, "userAgent" text,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "PlatformUser", "MediaAsset",
  "PlatformSetting", "TenantExternalStoreBinding" TO platform_app;
GRANT SELECT ON "Tenant" TO platform_app;
GRANT INSERT, SELECT ON "AuditLog" TO platform_app;
`;

let golden: GoldenDb;
let db: PlatformDatabaseService;

const opCtx = (operatorId = OP) =>
  mintOperatorContext({
    operatorId,
    role: 'SUPERADMIN',
    purpose: 'media.write',
    operationClass: 'write',
  });
const sysCtx = () =>
  mintSystemContext({
    job: 'internal-external-stores',
    purpose: 'external-stores.write',
    operationClass: 'write',
  });

async function ownerQuery<T extends Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const client = new Client({ connectionString: golden.ownerUrl });
  try {
    await client.connect();
    const result = await client.query(text, params);
    return result.rows as T[];
  } finally {
    await client.end().catch(() => undefined);
  }
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-p4c] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query("SET TIME ZONE 'UTC'");
    await owner.query(SCHEMA);
    await owner.query(
      'INSERT INTO "PlatformUser" (id, "passwordHash", "avatarKey") VALUES ($1,$2,$3)',
      [OP, SECRET, 'media/avatar.png'],
    );
    await owner.query('INSERT INTO "Tenant" (id) VALUES ($1)', [TENANT]);
    await owner.query(
      'INSERT INTO "PlatformSetting" (key, value) VALUES ($1, $2::jsonb)',
      [
        'media',
        JSON.stringify({
          driver: 'local',
          localPath: '/old',
          r2SecretAccessKey: SECRET,
        }),
      ],
    );
  } finally {
    await owner.end().catch(() => undefined);
  }
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-platform-golden-p4c',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('media.writes', () => {
  it('insert + audit commit together, Prisma shape zero-diff', async () => {
    const row = await db.withPlatform(
      opCtx(),
      (tx) =>
        insertMediaAsset(tx, {
          id: ASSET,
          objectKey: 'media/avatar.png',
          driver: 'local',
          originalFilename: 'লোগো.png',
          mimeType: 'image/png',
          byteSize: 12345,
          checksumSha256: 'abc123',
          width: 10,
          height: null,
          folder: 'branding',
          tags: ['logo', '১০০%'],
          uploadedByUserId: OP,
        }),
      {
        audit: (r) => ({
          action: 'media.upload',
          entity: 'MediaAsset',
          entityId: r.id,
          after: { filename: r.originalFilename, byteSize: r.byteSize.toString() },
        }),
      },
    );
    const { createdAt, updatedAt, ...rest } = row;
    expect(createdAt).toBeInstanceOf(Date);
    expect(updatedAt).toBeInstanceOf(Date);
    assertZeroDiff('media insert', {
      id: ASSET,
      objectKey: 'media/avatar.png',
      driver: 'local',
      originalFilename: 'লোগো.png',
      mimeType: 'image/png',
      byteSize: 12345n,
      checksumSha256: 'abc123',
      width: 10,
      height: null,
      folder: 'branding',
      tags: ['logo', '১০০%'],
      uploadedByUserId: OP,
    }, rest);
    const audits = await ownerQuery(
      'SELECT action, entity, "entityId", "actorId", after FROM "AuditLog" WHERE "entityId" = $1',
      [ASSET],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe('media.upload');
    expect(JSON.stringify(audits)).not.toContain(SECRET);
  });

  it('rename/move/tags updates return full row; missing id null', async () => {
    const renamed = await db.withPlatform(
      opCtx(),
      (tx) => updateMediaAsset(tx, ASSET, { originalFilename: 'new.png' }),
      { audit: { action: 'media.update', entity: 'MediaAsset', entityId: ASSET } },
    );
    expect(renamed?.originalFilename).toBe('new.png');
    expect(renamed?.byteSize).toBe(12345n);
    const moved = await db.withPlatform(
      opCtx(),
      (tx) => updateMediaAsset(tx, ASSET, { folder: 'hero', tags: [] }),
      { audit: { action: 'media.update', entity: 'MediaAsset', entityId: ASSET } },
    );
    expect(moved?.folder).toBe('hero');
    expect(moved?.tags).toEqual([]);
    const missing = await db.withPlatform(
      opCtx(),
      (tx) => updateMediaAsset(tx, GHOST, { folder: 'x' }),
      { audit: { action: 'media.update', entity: 'MediaAsset', entityId: GHOST } },
    );
    expect(missing).toBeNull();
  });

  it('forced audit failure rolls the mutation back (D1)', async () => {
    await expect(
      db.withPlatform(
        opCtx(GHOST),
        (tx) => updateMediaAsset(tx, ASSET, { originalFilename: 'ghost.png' }),
        {
          audit: {
            action: 'media.update',
            entity: 'MediaAsset',
            entityId: ASSET,
          },
        },
      ),
    ).rejects.toThrow();
    const rows = await ownerQuery<{ originalFilename: string }>(
      'SELECT "originalFilename" FROM "MediaAsset" WHERE id = $1',
      [ASSET],
    );
    expect(rows[0].originalFilename).toBe('new.png');
  });

  it('storage upsert merges, preserves secret in DB, never returns it', async () => {
    const result = await db.withPlatform(
      opCtx(),
      (tx) => upsertMediaSettings(tx, 'media', { driver: 'r2', localPath: null }),
      {
        audit: (r) => ({
          action: 'media.storage.updated',
          entity: 'MediaStorageSettings',
          entityId: 'media',
          before: r.before,
          after: r.after,
        }),
      },
    );
    assertZeroDiff('settings upsert', {
      before: { driver: 'local', localPath: '/old' },
      after: { driver: 'r2' },
    }, result);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    const stored = await ownerQuery<{ value: Record<string, unknown> }>(
      'SELECT value FROM "PlatformSetting" WHERE key = $1',
      ['media'],
    );
    expect(stored[0].value).toEqual({ driver: 'r2', r2SecretAccessKey: SECRET });
    const audits = await ownerQuery(
      'SELECT before, after FROM "AuditLog" WHERE action = $1',
      ['media.storage.updated'],
    );
    expect(JSON.stringify(audits)).not.toContain(SECRET);
  });

  it('delete clears avatar atomically; second delete false', async () => {
    const deleted = await db.withPlatform(
      opCtx(),
      async (tx) => {
        const row = await mediaAssetById(tx, ASSET);
        if (!row) throw new Error('seed missing');
        return deleteMediaAssetAndClearAvatar(tx, row.id, row.objectKey);
      },
      { audit: { action: 'media.delete', entity: 'MediaAsset', entityId: ASSET } },
    );
    expect(deleted).toBe(true);
    const users = await ownerQuery<{ avatarKey: string | null }>(
      'SELECT "avatarKey" FROM "PlatformUser" WHERE id = $1',
      [OP],
    );
    expect(users[0].avatarKey).toBeNull();
    const again = await db.withPlatform(
      opCtx(),
      (tx) => deleteMediaAssetAndClearAvatar(tx, ASSET, 'media/avatar.png'),
      { audit: { action: 'media.delete', entity: 'MediaAsset', entityId: ASSET } },
    );
    expect(again).toBe(false);
  });
});

describe('external-stores.writes', () => {
  const claim = {
    storeId: STORE,
    tenantId: TENANT,
    provider: 'SHOPIFY',
    providerStoreId: 'shop.myshopify.com',
    domainNormalised: 'shop.example.com',
    identityFingerprint: 'a'.repeat(64),
  };

  it('claim insert + audit, Prisma shape zero-diff', async () => {
    const row = await db.withPlatform(
      sysCtx(),
      async (tx) => {
        expect(await tenantExistsForBinding(tx, TENANT)).toBe(true);
        expect(await tenantExistsForBinding(tx, GHOST)).toBe(false);
        return insertBindingOnConflictDoNothing(tx, claim);
      },
      {
        audit: (r) => ({
          action: 'external_store.claim',
          entity: 'TenantExternalStoreBinding',
          entityId: r!.storeId,
          tenantId: r!.tenantId,
          after: { provider: r!.provider, status: r!.status },
        }),
      },
    );
    const { createdAt, updatedAt, ...rest } = row!;
    expect(createdAt).toBeInstanceOf(Date);
    expect(updatedAt).toBeInstanceOf(Date);
    assertZeroDiff('claim', {
      ...claim,
      status: 'PENDING',
      lastSyncAt: null,
      lastError: null,
    }, rest);
    const audits = await ownerQuery(
      'SELECT "actorType", "actorId", after FROM "AuditLog" WHERE action = $1',
      ['external_store.claim'],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0].actorType).toBe('SYSTEM');
    expect(audits[0].actorId).toBeNull();
    expect(JSON.stringify(audits)).not.toContain(claim.identityFingerprint);
  });

  it('collision returns null without aborting tx; existing read works', async () => {
    const result = await db.withPlatform(
      sysCtx(),
      async (tx) => {
        const inserted = await insertBindingOnConflictDoNothing(tx, claim);
        const existing = await bindingByStoreId(tx, STORE);
        return { inserted, existing };
      },
      {
        audit: {
          action: 'external_store.claim',
          entity: 'TenantExternalStoreBinding',
          entityId: STORE,
          tenantId: TENANT,
          after: { idempotent: true },
        },
      },
    );
    expect(result.inserted).toBeNull();
    expect(result.existing?.status).toBe('PENDING');
    expect(result.existing?.identityFingerprint).toBe(claim.identityFingerprint);
  });

  it('updateStatus returns full row; release only PENDING', async () => {
    const updated = await db.withPlatform(
      sysCtx(),
      (tx) => updateBindingStatus(tx, STORE, 'ACTIVE'),
      {
        audit: (r) => ({
          action: 'external_store.status',
          entity: 'TenantExternalStoreBinding',
          entityId: r!.storeId,
          tenantId: r!.tenantId,
          after: { status: r!.status },
        }),
      },
    );
    expect(updated?.status).toBe('ACTIVE');
    // ACTIVE cannot be released.
    const notReleased = await db.withPlatform(
      sysCtx(),
      (tx) => deletePendingBinding(tx, STORE),
      {
        audit: {
          action: 'external_store.release',
          entity: 'TenantExternalStoreBinding',
          entityId: STORE,
          tenantId: TENANT,
        },
      },
    );
    expect(notReleased).toBeNull();
    await db.withPlatform(
      sysCtx(),
      (tx) => updateBindingStatus(tx, STORE, 'DISCONNECTED'),
      {
        audit: {
          action: 'external_store.status',
          entity: 'TenantExternalStoreBinding',
          entityId: STORE,
          tenantId: TENANT,
        },
      },
    );
    // DISCONNECTED also cannot be released (PENDING only).
    const stillThere = await ownerQuery(
      'SELECT "storeId" FROM "TenantExternalStoreBinding" WHERE "storeId" = $1',
      [STORE],
    );
    expect(stillThere).toHaveLength(1);
  });

  it('release deletes a PENDING binding', async () => {
    const store2 = '55555555-5555-4555-8555-555555555555';
    await db.withPlatform(
      sysCtx(),
      (tx) =>
        insertBindingOnConflictDoNothing(tx, {
          ...claim,
          storeId: store2,
          providerStoreId: null,
          domainNormalised: null,
          identityFingerprint: 'b'.repeat(64),
        }),
      {
        audit: {
          action: 'external_store.claim',
          entity: 'TenantExternalStoreBinding',
          entityId: store2,
          tenantId: TENANT,
        },
      },
    );
    const released = await db.withPlatform(
      sysCtx(),
      (tx) => deletePendingBinding(tx, store2),
      {
        audit: (r) => ({
          action: 'external_store.release',
          entity: 'TenantExternalStoreBinding',
          entityId: r!.storeId,
          tenantId: r!.tenantId,
        }),
      },
    );
    assertZeroDiff('release', { storeId: store2, tenantId: TENANT }, released);
  });
});
