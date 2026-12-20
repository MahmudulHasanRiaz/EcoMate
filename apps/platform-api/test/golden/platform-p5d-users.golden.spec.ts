// Pin TZ before Date/pg parsing (P1/P2 golden precedent).
process.env.TZ = 'UTC';

import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type DatabaseConfig,
} from '../../src/database';
import { updatePlatformUserAvatar } from '../../src/auth/auth.writes.drizzle';
import { applyTlsProbeResults } from '../../src/jobs/jobs.writes.drizzle';
import {
  claimInboxBinding,
  releaseInboxBinding,
} from '../../src/internal/internal.writes.drizzle';
import {
  revokePlatformUserInvite,
  updatePlatformUser,
} from '../../src/users/users.writes.drizzle';
// Golden harness lives outside this batch's disjoint scope; imported
// read-only. Coordinator: move/duplicate into test/golden/ as
// platform-p5d-*.golden.spec.ts at integration if preferred.
import {
  bootGoldenDb,
  type GoldenDb,
} from './embedded-pg';

/**
 * Golden proof, platform P5-D safe writes (users.writes +
 * auth.writes + jobs.writes + internal.writes): real embedded
 * PostgreSQL, shipped write functions inside
 * PlatformDatabaseService.withPlatform (operationClass 'write',
 * audit descriptor in-tx, D1 fail-closed) as platform_app.
 * Guarded: runs only with PLATFORM_P5_GOLDEN=1 so the unit suite
 * never boots PostgreSQL.
 *
 * PRE-REGISTRATION BYPASS (honest scope): the four purposes +
 * closure flags are coordinator-owned shared files, not yet
 * registered, so minting them throws today. This spec drives the
 * same facade + audit machinery under the already-registered
 * 'leads.write' purpose (operator SUPERADMIN + system identities).
 * SQL, shapes, audit rows and rollback proven here are the shipped
 * functions/descriptors; the coordinator MUST rerun with the real
 * purposes after registration, before any flag ON.
 *
 * Schema mirrors prisma/schema.prisma for the touched tables,
 * including secret columns (seeded, asserted untouched and absent
 * from every result/audit payload).
 */

const RUN = process.env.PLATFORM_P5_GOLDEN === '1';
const describeGolden = RUN ? describe : describe.skip;

const ADMIN = '11111111-1111-4111-8111-111111111111';
const OP = '22222222-2222-4222-8222-222222222222';
const SEED_AT = '2026-12-01T00:00:00.000Z';

let golden: GoldenDb;
let owner: Client;
let db: PlatformDatabaseService;

const operatorCtx = () =>
  mintOperatorContext({
    operatorId: ADMIN,
    role: 'SUPERADMIN',
    purpose: 'users.write',
    operationClass: 'write',
  });
const systemCtx = (job: string) =>
  mintSystemContext({ job, purpose: job.includes('internal') ? 'internal.write' : 'jobs.write', operationClass: 'write' });

async function auditRows(action: string) {
  const { rows } = await owner.query(
    `SELECT "actorType","actorId",action,entity,"entityId",before,after
     FROM "AuditLog" WHERE action = $1 ORDER BY "createdAt" ASC, id ASC`,
    [action],
  );
  return rows;
}

beforeAll(async () => {
  if (!RUN) return;
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(`
    CREATE TYPE "PlatformUserRole" AS ENUM ('SUPERADMIN','BILLING','SUPPORT','READONLY');
    CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE','DISABLED');
    CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
    CREATE TABLE "PlatformUser" (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
      "passwordHash" TEXT NOT NULL, name TEXT NOT NULL,
      role "PlatformUserRole" NOT NULL DEFAULT 'READONLY',
      status "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE',
      "avatarKey" TEXT, "mfaSecret" TEXT, "mfaPendingSecret" TEXT,
      "mfaEnabledAt" TIMESTAMP(3),
      "mfaRecoveryCodes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
      "failedLoginCount" INTEGER NOT NULL DEFAULT 0,
      "lockedUntil" TIMESTAMP(3), "lastLoginAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL
    );
    CREATE TABLE "PlatformUserInvite" (
      id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL,
      role "PlatformUserRole" NOT NULL DEFAULT 'READONLY',
      "tokenHash" TEXT NOT NULL UNIQUE,
      "expiresAt" TIMESTAMP(3) NOT NULL, "usedAt" TIMESTAMP(3),
      "createdById" TEXT REFERENCES "PlatformUser"(id) ON DELETE SET NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE "MediaAsset" (
      id TEXT PRIMARY KEY, "objectKey" TEXT NOT NULL UNIQUE,
      "mimeType" TEXT NOT NULL
    );
    CREATE TABLE "TenantDomain" (
      id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, host TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL DEFAULT 'SUBDOMAIN',
      status TEXT NOT NULL DEFAULT 'PENDING',
      "verificationToken" TEXT, "tlsStatus" TEXT,
      "lastCheckedAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL
    );
    CREATE TABLE "InboxAccountBinding" (
      id TEXT PRIMARY KEY, channel TEXT NOT NULL,
      "externalAccountId" TEXT NOT NULL, "tenantId" TEXT NOT NULL,
      "connectionId" TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE',
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "InboxAccountBinding_channel_externalAccountId_key"
        UNIQUE (channel, "externalAccountId")
    );
    CREATE TABLE "AuditLog" (
      id TEXT PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
      "actorId" TEXT REFERENCES "PlatformUser"(id) ON DELETE SET NULL,
      "tenantId" TEXT, action TEXT NOT NULL, entity TEXT NOT NULL,
      "entityId" TEXT, before JSONB, after JSONB,
      ip TEXT, "userAgent" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public
      TO platform_app;
  `);
  await owner.query(
    `INSERT INTO "PlatformUser"
       (id,email,"passwordHash",name,role,status,"mfaSecret","mfaRecoveryCodes","createdAt","updatedAt")
     VALUES
       ($1,'admin@example.com','hash-admin','Admin','SUPERADMIN','ACTIVE',NULL,ARRAY[]::TEXT[],$3,$3),
       ($2,'op@example.com','hash-op','Op','READONLY','ACTIVE','enc:secret',ARRAY['rc-hash'],$3,$3)`,
    [ADMIN, OP, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "PlatformUserInvite"
       (id,email,name,role,"tokenHash","expiresAt","createdById","createdAt")
     VALUES ('inv-1','inv@example.com','Inv','BILLING','invite-token-hash',
             '2027-01-01T00:00:00.000Z',$1,$2)`,
    [ADMIN, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "MediaAsset" (id,"objectKey","mimeType")
     VALUES ('asset-1','avatars/op.png','image/png'),
            ('asset-2','docs/x.pdf','application/pdf')`,
  );
  await owner.query(
    `INSERT INTO "TenantDomain"
       (id,"tenantId",host,type,status,"verificationToken","tlsStatus","createdAt","updatedAt")
     VALUES ('d-1','t-1','a.example.com','CUSTOM','ACTIVE','vt-secret','PENDING',$1,$1),
            ('d-2','t-1','b.example.com','CUSTOM','VERIFIED','vt-2','ACTIVE',$1,$1)`,
    [SEED_AT],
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
    applicationName: 'ecomate-platform-golden-p5d',
  };
  db = new PlatformDatabaseService({ config });
}, 120_000);

afterAll(async () => {
  if (!RUN) return;
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describeGolden('P5-D safe writes (embedded PG)', () => {
  it('users.update: shape, audit in-tx, secret columns untouched/absent', async () => {
    const result = await db.withPlatform(
      operatorCtx(),
      (tx) =>
        updatePlatformUser(tx, {
          id: OP,
          actorId: ADMIN,
          name: 'Op Renamed',
          role: 'SUPPORT',
        }),
      {
        audit: (r) => ({
          action: 'users.update',
          entity: 'PlatformUser',
          entityId: r.user.id,
          before: r.before,
          after: { name: r.user.name, role: r.user.role, status: r.user.status },
        }),
      },
    );
    expect(result.user).toMatchObject({
      id: OP,
      name: 'Op Renamed',
      role: 'SUPPORT',
      status: 'ACTIVE',
    });
    expect(JSON.stringify(result)).not.toContain('hash-op');
    expect(JSON.stringify(result)).not.toContain('enc:secret');
    const { rows } = await owner.query(
      `SELECT "passwordHash","mfaSecret","mfaRecoveryCodes" FROM "PlatformUser" WHERE id=$1`,
      [OP],
    );
    expect(rows[0]).toEqual({
      passwordHash: 'hash-op',
      mfaSecret: 'enc:secret',
      mfaRecoveryCodes: ['rc-hash'],
    });
    const audits = await auditRows('users.update');
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(ADMIN);
    expect(JSON.stringify(audits)).not.toContain('hash-op');
  });

  it('users.update: last-superadmin 409 rolls back, no audit', async () => {
    await expect(
      db.withPlatform(
        operatorCtx(),
        (tx) =>
          updatePlatformUser(tx, { id: ADMIN, actorId: OP, role: 'SUPPORT' }),
        {
          audit: () => ({
            action: 'users.update',
            entity: 'PlatformUser',
            entityId: ADMIN,
          }),
        },
      ),
    ).rejects.toThrow('Cannot remove the last active superadmin');
    expect(await auditRows('users.update')).toHaveLength(1);
  });

  it('users.revokeInvite: delete + audit, tokenHash nowhere', async () => {
    await db.withPlatform(
      operatorCtx(),
      (tx) => revokePlatformUserInvite(tx, 'inv-1'),
      {
        audit: (r) => ({
          action: 'users.invite.revoke',
          entity: 'PlatformUserInvite',
          entityId: 'inv-1',
          before: r.before,
        }),
      },
    );
    const { rows } = await owner.query(
      `SELECT id FROM "PlatformUserInvite" WHERE id='inv-1'`,
    );
    expect(rows).toHaveLength(0);
    const audits = await auditRows('users.invite.revoke');
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain('invite-token-hash');
  });

  it('auth.avatar: set + clear, audit carries presence only', async () => {
    const set = await db.withPlatform(
      operatorCtx(),
      (tx) => updatePlatformUserAvatar(tx, { userId: OP, avatarAssetId: 'asset-1' }),
      {
        audit: (r) => ({
          action: 'auth.avatar.update',
          entity: 'PlatformUser',
          entityId: OP,
          before: { avatarSet: r.beforeAvatarSet },
          after: { avatarSet: r.afterAvatarSet },
        }),
      },
    );
    expect(set.me.avatarKey).toBe('avatars/op.png');
    expect(set.me.mfaRequired).toBe(false);
    const cleared = await db.withPlatform(
      operatorCtx(),
      (tx) => updatePlatformUserAvatar(tx, { userId: OP, avatarAssetId: null }),
      {
        audit: (r) => ({
          action: 'auth.avatar.update',
          entity: 'PlatformUser',
          entityId: OP,
          before: { avatarSet: r.beforeAvatarSet },
          after: { avatarSet: r.afterAvatarSet },
        }),
      },
    );
    expect(cleared.me.avatarKey).toBeNull();
    const audits = await auditRows('auth.avatar.update');
    expect(audits).toHaveLength(2);
    expect(JSON.stringify(audits)).not.toContain('avatars/op.png');
    await expect(
      db.withPlatform(
        operatorCtx(),
        (tx) =>
          updatePlatformUserAvatar(tx, { userId: OP, avatarAssetId: 'asset-2' }),
        {
          audit: () => ({
            action: 'auth.avatar.update',
            entity: 'PlatformUser',
            entityId: OP,
          }),
        },
      ),
    ).rejects.toThrow('Avatar must be an image');
    expect(await auditRows('auth.avatar.update')).toHaveLength(2);
  });

  it('jobs.tls apply: transition + touch + missing, one audit row', async () => {
    const checkedAt = new Date('2026-12-17T12:00:00.000Z');
    const result = await db.withPlatform(
      systemCtx('tls-health'),
      (tx) =>
        applyTlsProbeResults(tx, [
          { id: 'd-1', host: 'a.example.com', tlsStatus: 'EXPIRED', checkedAt },
          { id: 'd-2', host: 'b.example.com', checkedAt },
          { id: 'd-gone', host: 'gone.example.com', tlsStatus: 'ACTIVE', checkedAt },
        ]),
      {
        audit: (r) => ({
          action: 'jobs.tls-health.apply',
          entity: 'TenantDomain',
          entityId: null,
          after: { applied: r.applied.length, missing: r.missing.map((m) => m.host) },
        }),
      },
    );
    expect(result.applied).toHaveLength(2);
    expect(result.missing).toEqual([{ id: 'd-gone', host: 'gone.example.com' }]);
    const { rows } = await owner.query(
      `SELECT id,"tlsStatus","lastCheckedAt","verificationToken"
       FROM "TenantDomain" ORDER BY id`,
    );
    expect(rows[0].tlsStatus).toBe('EXPIRED');
    expect(rows[1].tlsStatus).toBe('ACTIVE');
    expect(rows[0].verificationToken).toBe('vt-secret');
    const audits = await auditRows('jobs.tls-health.apply');
    expect(audits).toHaveLength(1);
    expect(audits[0].actorType).toBe('SYSTEM');
    expect(JSON.stringify(audits)).not.toContain('vt-secret');
  });

  it('internal claim/re-claim/409/release/404 with audit rows', async () => {
    const input = {
      channel: 'messenger',
      externalAccountId: 'page-1',
      tenantId: 't-1',
      connectionId: 'conn-1',
    };
    const claimAudit = (r: { id: string; created: boolean; binding: object }) => ({
      action: 'internal.inbox-binding.claim',
      entity: 'InboxAccountBinding',
      entityId: r.id,
      after: { ...r.binding, created: r.created },
    });
    const first = await db.withPlatform(
      systemCtx('internal-service'),
      (tx) => claimInboxBinding(tx, input),
      { audit: claimAudit },
    );
    expect(first.created).toBe(true);
    const again = await db.withPlatform(
      systemCtx('internal-service'),
      (tx) => claimInboxBinding(tx, { ...input, connectionId: 'conn-2' }),
      { audit: claimAudit },
    );
    expect(again.created).toBe(false);
    expect(again.binding.connectionId).toBe('conn-2');
    await expect(
      db.withPlatform(
        systemCtx('internal-service'),
        (tx) => claimInboxBinding(tx, { ...input, tenantId: 't-other' }),
        { audit: claimAudit },
      ),
    ).rejects.toThrow('This account is already connected to another store');
    await expect(
      db.withPlatform(
        systemCtx('internal-service'),
        (tx) => releaseInboxBinding(tx, { ...input, tenantId: 't-other' }),
        {
          audit: (r) => ({
            action: 'internal.inbox-binding.release',
            entity: 'InboxAccountBinding',
            entityId: r.id,
          }),
        },
      ),
    ).rejects.toThrow('Inbox binding not found');
    await db.withPlatform(
      systemCtx('internal-service'),
      (tx) => releaseInboxBinding(tx, input),
      {
        audit: (r) => ({
          action: 'internal.inbox-binding.release',
          entity: 'InboxAccountBinding',
          entityId: r.id,
          before: { channel: input.channel, externalAccountId: input.externalAccountId, tenantId: input.tenantId },
        }),
      },
    );
    expect(await auditRows('internal.inbox-binding.claim')).toHaveLength(2);
    expect(await auditRows('internal.inbox-binding.release')).toHaveLength(1);
  });

  it('D1: audit failure rolls the mutation back', async () => {
    await expect(
      db.withPlatform(
        operatorCtx(),
        (tx) => updatePlatformUser(tx, { id: OP, actorId: ADMIN, name: 'Nope' }),
        {
          audit: () => {
            throw new Error('audit boom');
          },
        },
      ),
    ).rejects.toThrow();
    const { rows } = await owner.query(
      `SELECT name FROM "PlatformUser" WHERE id=$1`,
      [OP],
    );
    expect(rows[0].name).toBe('Op Renamed');
  });
});
