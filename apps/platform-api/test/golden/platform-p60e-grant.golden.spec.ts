process.env.TZ = 'UTC';

import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  type DatabaseConfig,
  type PlatformPurpose,
  type PlatformTx,
} from '../../src/database';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';
import { grantPostpaidWholeOpRow } from '../../src/billing/billing.writes.drizzle';

/**
 * Packet60-E golden: BillingModeService.grant whole-op
 * (grantPostpaidWholeOpRow) on real embedded PostgreSQL, inside
 * PlatformDatabaseService.withPlatform as platform_app with the
 * exact D1 audit descriptor the service passes. Proves
 * reactivation keeps held/peak + COALESCE fallbacks, first-grant
 * ON CONFLICT claim (concurrent first grants: exactly one wins,
 * loser gets the sequential Conflict, never P2002), audit
 * amounts = row amounts, and audit failure rolls the grant back
 * (D1 fail-closed). Existing billing.writes closure only, flag
 * OFF in the app; this harness mints the registered purpose.
 */
const WRITE_PURPOSE = 'billing.write' as PlatformPurpose;
const OP = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const TENANT2 = '33333333-3333-4333-8333-333333333333';
const OLD = '2026-12-01T00:00:00.000';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL, "role" TEXT NOT NULL
);
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "ownerEmail" TEXT NOT NULL
);
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"("id") ON DELETE SET NULL,
  "tenantId" TEXT REFERENCES "Tenant"("id") ON DELETE SET NULL,
  "action" TEXT NOT NULL, "entity" TEXT NOT NULL, "entityId" TEXT,
  "before" JSONB, "after" JSONB, "ip" TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "PostpaidGrant" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "metric" TEXT NOT NULL, "grantedById" TEXT, "reason" TEXT,
  "revokedAt" TIMESTAMP(3), "revokedById" TEXT,
  "depositHeldAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "peakMonthlyAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("tenantId","metric")
);
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "PostpaidGrant" TO platform_app;
GRANT SELECT ON "Tenant" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden: GoldenDb;
let db: PlatformDatabaseService;
let owner: Client;

const opCtx = () =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose: WRITE_PURPOSE,
    operationClass: 'write',
  });

/** Exact descriptor shape BillingModeService.grant passes. */
function grant(
  tenantId: string,
  metric: string,
  grantedById: string | undefined,
  reason: string | undefined,
) {
  return db.withPlatform(
    opCtx(),
    (tx: PlatformTx) =>
      grantPostpaidWholeOpRow(tx, tenantId, metric, grantedById, reason),
    {
      audit: (result) => ({
        tenantId,
        action: 'billing.postpaid.granted',
        entity: 'PostpaidGrant',
        entityId: result.grant.id,
        before: {
          metric,
          active: false,
          reactivated: result.reactivated,
          depositHeldAmount: result.depositHeldText,
          peakMonthlyAmount: result.peakMonthlyText,
        },
        after: {
          metric,
          reason: reason ?? null,
          active: true,
          reactivated: result.reactivated,
          depositHeldAmount: result.depositHeldText,
          peakMonthlyAmount: result.peakMonthlyText,
        },
      }),
    },
  );
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p60e-grant] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" VALUES ($1,$2,$3,$4)', [
    OP,
    'op@example.com',
    'hash-SECRET',
    'SUPERADMIN',
  ]);
  await owner.query('INSERT INTO "Tenant" VALUES ($1,$2,$3,$4)', [
    TENANT,
    'ZAMMAM',
    'zammam',
    'owner@example.com',
  ]);
  await owner.query('INSERT INTO "Tenant" VALUES ($1,$2,$3,$4)', [
    TENANT2,
    'Panjabi Club',
    'panjabi-club',
    'owner2@example.com',
  ]);
  // Revoked trusted grant with held money + fallbacks to preserve.
  await owner.query(
    'INSERT INTO "PostpaidGrant" VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)',
    [
      'grant-star',
      TENANT,
      '*',
      'op-original',
      'trusted',
      OLD,
      'op-revoker',
      '900.00',
      '1200.00',
      OLD,
    ],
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
    applicationName: 'ecomate-platform-golden-p60e-grant',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('grantPostpaidWholeOpRow (Packet60-E)', () => {
  it('reactivates revoked grant keeping held/peak + fallbacks; audit = row', async () => {
    const result = await grant(TENANT, '*', undefined, undefined);
    expect(result.reactivated).toBe(true);
    expect(result.grant.id).toBe('grant-star');
    expect(result.grant.revokedAt).toBeNull();
    expect(result.grant.revokedById).toBeNull();
    // COALESCE fallbacks: original granter/reason survive.
    expect(result.grant.grantedById).toBe('op-original');
    expect(result.grant.reason).toBe('trusted');
    expect(result.depositHeldText).toBe('900.00');
    expect(result.peakMonthlyText).toBe('1200.00');
    expect(String(result.grant.depositHeldAmount)).toBe('900');
    const audit = await owner.query(
      'SELECT before, after FROM "AuditLog" WHERE action = $1',
      ['billing.postpaid.granted'],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].before).toEqual({
      metric: '*',
      active: false,
      reactivated: true,
      depositHeldAmount: '900.00',
      peakMonthlyAmount: '1200.00',
    });
    expect(audit.rows[0].after).toEqual({
      metric: '*',
      reason: null,
      active: true,
      reactivated: true,
      depositHeldAmount: '900.00',
      peakMonthlyAmount: '1200.00',
    });
  });

  it('already-active is Conflict, missing tenant is NotFound, no audit rows', async () => {
    await expect(grant(TENANT, '*', OP, 'again')).rejects.toThrow(
      'already has an active postpaid grant',
    );
    await expect(
      grant('99999999-9999-4999-8999-999999999999', '*', OP, undefined),
    ).rejects.toThrow('Tenant not found');
    const audit = await owner.query(
      'SELECT count(*)::int AS n FROM "AuditLog"',
    );
    expect(audit.rows[0].n).toBe(1);
  });

  it('concurrent first grants: exactly one wins, loser gets Conflict', async () => {
    const settled = await Promise.allSettled([
      grant(TENANT2, 'orders_per_month', OP, 'race-a'),
      grant(TENANT2, 'orders_per_month', OP, 'race-b'),
    ]);
    const won = settled.filter((s) => s.status === 'fulfilled');
    const lost = settled.filter((s) => s.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(String((lost[0] as PromiseRejectedResult).reason)).toContain(
      'already has an active postpaid grant',
    );
    const winner = (won[0] as PromiseFulfilledResult<any>).value;
    expect(winner.reactivated).toBe(false);
    expect(winner.depositHeldText).toBe('0.00');
    expect(winner.peakMonthlyText).toBe('0.00');
    const rows = await owner.query(
      'SELECT count(*)::int AS n FROM "PostpaidGrant" WHERE "tenantId" = $1',
      [TENANT2],
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it('audit failure rolls the grant back (D1 fail-closed)', async () => {
    await expect(
      db.withPlatform(
        opCtx(),
        (tx: PlatformTx) =>
          grantPostpaidWholeOpRow(tx, TENANT, 'orders_per_month', OP, 'vip'),
        {
          audit: {
            tenantId: '99999999-9999-4999-8999-999999999999',
            action: 'billing.postpaid.granted',
            entity: 'PostpaidGrant',
            entityId: null,
          },
        },
      ),
    ).rejects.toThrow();
    const rows = await owner.query(
      'SELECT count(*)::int AS n FROM "PostpaidGrant" ' +
        'WHERE "tenantId" = $1 AND metric = $2',
      [TENANT, 'orders_per_month'],
    );
    expect(rows.rows[0].n).toBe(0);
  });
});
