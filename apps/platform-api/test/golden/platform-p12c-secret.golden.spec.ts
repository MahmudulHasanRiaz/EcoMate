/**
 * Golden equivalence, platform P12-C: secret legs — signup
 * create/verify-claim/resend, provisioning signup reads +
 * repair legs, settings secret keys, domains token
 * rows/verify-guard/addDomain, console-inbox ensure,
 * own-tracking apiSecret. Real embedded PostgreSQL.
 *
 * Closures are UNREGISTERED (coordinator lines in the P12-C
 * report; registry guard keeps Prisma in prod). Purposes are
 * the registered P12-D secret purposes with their exact
 * system jobs, except console-inbox.write (unregistered —
 * stand-in internal.write / job internal-service).
 * Audit descriptors mirror the service wiring exactly.
 * Secret sentinels are asserted absent from results/audit
 * except where today's wire shape requires them (domain
 * verificationToken row, provisioning passwordHash).
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
} from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import {
  claimSignupVerification,
  deleteSignupRow,
  insertSignupRow,
  restoreSignupVerification,
  rotateSignupVerification,
} from '../../src/signup/signup.secret.drizzle';
import {
  provisioningSignupById,
  provisioningSignupHashForRepair,
} from '../../src/provisioning/provisioning.secret.drizzle';
import { provisioningTenantById } from '../../src/provisioning/provisioning.drizzle';
import {
  secretSettingValue,
  upsertSecretSetting,
} from '../../src/settings/settings.drizzle';
import {
  domainTokenGuardRow,
  domainTokenPage,
  domainTokenRowsForTenant,
  insertDomainRow,
} from '../../src/domains/domains.secret.drizzle';
import { ensureSystemTenantRow } from '../../src/console-inbox/console-inbox.drizzle';
import {
  ownTrackingSettingValue,
  upsertOwnTrackingSetting,
} from '../../src/own-tracking/own-tracking.drizzle';

const OP = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222222';
const T2 = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-17T12:00:00.000Z');
const OLD = '2026-12-01T00:00:00.000';
const PW_HASH = 'SENTINEL-PASSWORD-HASH';
const TOK_HASH = 'a'.repeat(64);
const TOK_HASH_2 = 'b'.repeat(64);
const DOM_TOKEN = 'SENTINEL-DOMAIN-TOKEN';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','DELETED');
CREATE TYPE "SignupStatus" AS ENUM ('PENDING_EMAIL','VERIFIED','EXPIRED','CANCELLED');
CREATE TYPE "TenantDomainType" AS ENUM ('SUBDOMAIN','CUSTOM');
CREATE TYPE "TenantDomainRole" AS ENUM ('STANDARD','REDIRECT');
CREATE TYPE "TenantDomainStatus" AS ENUM ('PENDING','VERIFIED','ACTIVE','FAILED','DISABLED');
CREATE TABLE "PlatformUser" (id TEXT PRIMARY KEY, email TEXT NOT NULL);
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  status "TenantStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "ownerEmail" TEXT NOT NULL, "ownerPhone" TEXT,
  "deletedAt" TIMESTAMP(3), "suspendedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "TenantDomain" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  host TEXT NOT NULL UNIQUE, type "TenantDomainType" NOT NULL DEFAULT 'SUBDOMAIN',
  "baseDomain" TEXT, "isPrimary" BOOLEAN NOT NULL DEFAULT false,
  role "TenantDomainRole" NOT NULL DEFAULT 'STANDARD',
  "isApex" BOOLEAN NOT NULL DEFAULT false,
  "makePrimaryOnVerify" BOOLEAN NOT NULL DEFAULT false,
  "verificationToken" TEXT,
  status "TenantDomainStatus" NOT NULL DEFAULT 'PENDING',
  "tlsStatus" TEXT, "verifiedAt" TIMESTAMP(3), "lastCheckedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "SignupRequest" (
  id TEXT PRIMARY KEY, "tenantName" TEXT NOT NULL, slug TEXT NOT NULL,
  "ownerEmail" TEXT NOT NULL, "ownerPhone" TEXT,
  "passwordHash" TEXT NOT NULL, intent TEXT NOT NULL DEFAULT 'trial',
  "planSlug" TEXT, "billingMonths" INTEGER,
  modules JSONB NOT NULL DEFAULT '[]', "couponCode" TEXT,
  status "SignupStatus" NOT NULL DEFAULT 'PENDING_EMAIL',
  "verificationTokenHash" TEXT UNIQUE,
  "verificationExpiresAt" TIMESTAMP(3), "verifiedAt" TIMESTAMP(3),
  "ipAddress" TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "SignupRequest_slug_active_key"
  ON "SignupRequest" (slug) WHERE status IN ('PENDING_EMAIL','VERIFIED');
CREATE TABLE "PlatformSetting" (
  key TEXT PRIMARY KEY, value JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AuditLog" (
  id TEXT PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"(id),
  "tenantId" TEXT REFERENCES "Tenant"(id),
  action TEXT NOT NULL, entity TEXT NOT NULL, "entityId" TEXT,
  before JSONB, after JSONB, ip TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: any;
let owner: Client;
let db: any;

const sys = (job: string, purpose: string, op = 'write') =>
  mintSystemContext({ job, purpose: purpose as never, operationClass: op as never });
const op = (purpose: string) =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose: purpose as never,
    operationClass: 'write',
  });

async function auditRows(action: string) {
  const r = await owner.query(
    'SELECT action, entity, "entityId", before, after FROM "AuditLog" WHERE action=$1 ORDER BY "createdAt", id',
    [action],
  );
  return r.rows;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(`INSERT INTO "PlatformUser" VALUES ($1,'ops@example.com')`, [OP]);
  await owner.query(
    `INSERT INTO "Tenant" (id,slug,name,status,"ownerEmail","createdAt","updatedAt")
     VALUES ($1,'shop-one','Shop One','ACTIVE','owner@example.com',$3,$3),
            ($2,'shop-two','Shop Two','TRIAL','two@example.com',$3,$3)`,
    [T1, T2, OLD],
  );
  await owner.query(
    `INSERT INTO "TenantDomain" (id,"tenantId",host,type,"isPrimary",role,"verificationToken",status,"createdAt","updatedAt")
     VALUES ('d1',$1,'shop-one.example.com','SUBDOMAIN',true,'STANDARD',NULL,'ACTIVE',$3,$3),
            ('d2',$1,'www.shop-one.com','CUSTOM',false,'REDIRECT',$4,'VERIFIED',$3,$3),
            ('d3',$2,'shop-two.com','CUSTOM',true,'STANDARD',$4,'PENDING',$3,$3)`,
    [T1, T2, OLD, DOM_TOKEN],
  );
  db = new PlatformDatabaseService({
    config: {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 6,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-platform-golden-p12c',
    },
  } as never);
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('signup secret legs', () => {
  let signupId: string;
  it('create insert: shape, secret-absence, audit in-tx', async () => {
    const row = await db.withPlatform(
      sys('signup-create', 'signup.secret.write'),
      (tx: any) =>
        insertSignupRow(tx, {
          tenantName: 'New Shop', slug: 'new-shop',
          ownerEmail: 'new@example.com', ownerPhone: null,
          intent: 'trial', planSlug: 'trial', billingMonths: null,
          modules: [], couponCode: null, passwordHash: PW_HASH,
          status: 'PENDING_EMAIL', verificationTokenHash: TOK_HASH,
          verificationExpiresAt: new Date(NOW.getTime() + 86_400_000),
          verifiedAt: null, ipAddress: '1.2.3.4', userAgent: 'ua', now: NOW,
        }),
      {
        audit: (r: any) => ({
          action: 'signup.create', entity: 'SignupRequest',
          entityId: r.id, after: { status: r.status, intent: 'trial' },
        }),
      },
    );
    signupId = row.id;
    expect(row).toEqual({ id: signupId, tenantName: 'New Shop', status: 'PENDING_EMAIL' });
    expect(JSON.stringify(row)).not.toContain(PW_HASH);
    expect(JSON.stringify(row)).not.toContain(TOK_HASH);
    const audits = await auditRows('signup.create');
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(PW_HASH);
    expect(JSON.stringify(audits)).not.toContain(TOK_HASH);
  });

  it('duplicate active slug -> P2002 shape', async () => {
    await expect(
      db.withPlatform(sys('signup-create', 'signup.secret.write'), (tx: any) =>
        insertSignupRow(tx, {
          tenantName: 'Dup', slug: 'new-shop', ownerEmail: 'd@example.com',
          ownerPhone: null, intent: 'trial', planSlug: 'trial',
          billingMonths: null, modules: [], couponCode: null,
          passwordHash: PW_HASH, status: 'PENDING_EMAIL',
          verificationTokenHash: TOK_HASH_2, verificationExpiresAt: null,
          verifiedAt: null, ipAddress: null, userAgent: null, now: NOW,
        }),
        { audit: { action: 'signup.create', entity: 'SignupRequest', entityId: null } },
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('verify claim exactly-once under concurrency', async () => {
    const claim = () =>
      db.withPlatform(sys('signup-verify', 'signup.secret.write'), async (tx: any) => {
        const result = await claimSignupVerification(tx, { tokenHash: TOK_HASH, now: NOW });
        if (result.kind !== 'verified') {
          throw Object.assign(new Error('no write'), { value: result });
        }
        return result;
      }, {
        audit: (r: any) => ({
          action: 'signup.verify', entity: 'SignupRequest',
          entityId: r.signup.id, after: { status: 'VERIFIED' },
        }),
      }).catch((err: any) => err.value ?? Promise.reject(err));
    const results = await Promise.all([claim(), claim(), claim()]);
    expect(results.filter((r: any) => r.kind === 'verified')).toHaveLength(1);
    expect(results.filter((r: any) => r.kind === 'already-verified')).toHaveLength(2);
    expect(JSON.stringify(results)).not.toContain(TOK_HASH);
    expect(JSON.stringify(results)).not.toContain(PW_HASH);
    expect(await auditRows('signup.verify')).toHaveLength(1);
    const row = await owner.query('SELECT status,"verifiedAt" FROM "SignupRequest" WHERE id=$1', [signupId]);
    expect(row.rows[0].status).toBe('VERIFIED');
    expect(row.rows[0].verifiedAt).not.toBeNull();
  });

  it('verify not-found / cancelled / expired flip once', async () => {
    const run = (hash: string) =>
      db.withPlatform(sys('signup-verify', 'signup.secret.write'), (tx: any) =>
        claimSignupVerification(tx, { tokenHash: hash, now: NOW }),
        { audit: { action: 'signup.verify', entity: 'SignupRequest', entityId: null } });
    expect((await run('c'.repeat(64))).kind).toBe('not-found');
    await owner.query(
      `INSERT INTO "SignupRequest" (id,"tenantName",slug,"ownerEmail","passwordHash",status,"verificationTokenHash","verificationExpiresAt","createdAt","updatedAt")
       VALUES ('s-cancel','C','cancel-shop','c@example.com',$1,'CANCELLED',$2,$3,$3,$3),
              ('s-expire','E','expire-shop','e@example.com',$1,'PENDING_EMAIL',$4,'2026-12-16T00:00:00',$3,$3)`,
      [PW_HASH, 'd'.repeat(64), OLD, 'e'.repeat(64)],
    );
    expect((await run('d'.repeat(64))).kind).toBe('cancelled');
    const first = await run('e'.repeat(64));
    expect(first).toMatchObject({ kind: 'expired', flipped: true });
    const second = await run('e'.repeat(64));
    expect(second).toMatchObject({ kind: 'expired', flipped: false });
  });

  it('resend rotate + conditional restore (stale restore no-op)', async () => {
    await owner.query(
      `INSERT INTO "SignupRequest" (id,"tenantName",slug,"ownerEmail","passwordHash",status,"verificationTokenHash","verificationExpiresAt","createdAt","updatedAt")
       VALUES ('s-resend','R','resend-shop','r@example.com',$1,'PENDING_EMAIL',$2,'2026-12-18T00:00:00',$3,$3)`,
      [PW_HASH, TOK_HASH_2, OLD],
    );
    const rotation = await db.withPlatform(
      sys('signup-resend', 'signup.secret.write'),
      (tx: any) => rotateSignupVerification(tx, {
        ownerEmail: 'r@example.com', newTokenHash: 'f'.repeat(64),
        expiresAt: new Date(NOW.getTime() + 86_400_000), now: NOW,
      }),
      { audit: (r: any) => ({ action: 'signup.resend.rotate', entity: 'SignupRequest', entityId: r.id, after: { status: 'PENDING_EMAIL' } }) },
    );
    expect(rotation.previous.verificationTokenHash).toBe(TOK_HASH_2);
    // Stale restore (wrong rotated hash) must not clobber.
    const stale = await db.withPlatform(sys('signup-resend', 'signup.secret.write'),
      (tx: any) => restoreSignupVerification(tx, {
        id: 's-resend', rotatedTokenHash: TOK_HASH_2,
        previous: rotation.previous, now: NOW,
      }),
      { audit: { action: 'signup.resend.restore', entity: 'SignupRequest', entityId: 's-resend' } });
    expect(stale).toBe(false);
    const restored = await db.withPlatform(sys('signup-resend', 'signup.secret.write'),
      (tx: any) => restoreSignupVerification(tx, {
        id: 's-resend', rotatedTokenHash: 'f'.repeat(64),
        previous: rotation.previous, now: NOW,
      }),
      { audit: { action: 'signup.resend.restore', entity: 'SignupRequest', entityId: 's-resend', after: { restored: true } } });
    expect(restored).toBe(true);
    const row = await owner.query('SELECT "verificationTokenHash" FROM "SignupRequest" WHERE id=$1', ['s-resend']);
    expect(row.rows[0].verificationTokenHash).toBe(TOK_HASH_2);
    const audits = await auditRows('signup.resend.rotate');
    expect(JSON.stringify(audits)).not.toContain(TOK_HASH_2);
    // No pending signup -> null (enumeration-safe).
    const none = await db.withPlatform(sys('signup-resend', 'signup.secret.write'),
      (tx: any) => rotateSignupVerification(tx, {
        ownerEmail: 'nobody@example.com', newTokenHash: 'f'.repeat(64),
        expiresAt: NOW, now: NOW,
      }),
      { audit: { action: 'signup.resend.rotate', entity: 'SignupRequest', entityId: null } });
    expect(none).toBeNull();
  });

  it('compensating delete gated', async () => {
    const deleted = await db.withPlatform(sys('signup-create', 'signup.secret.write'),
      (tx: any) => deleteSignupRow(tx, 's-cancel'),
      { audit: { action: 'signup.create.compensate_delete', entity: 'SignupRequest', entityId: 's-cancel', after: { deleted: true } } });
    expect(deleted).toBe(true);
    const again = await db.withPlatform(sys('signup-create', 'signup.secret.write'),
      (tx: any) => deleteSignupRow(tx, 's-cancel'),
      { audit: { action: 'signup.create.compensate_delete', entity: 'SignupRequest', entityId: 's-cancel' } });
    expect(again).toBe(false);
  });
});

describe('provisioning secret reads + repair legs', () => {
  it('signup by id carries passwordHash, never verificationTokenHash', async () => {
    const row = await db.withPlatform(
      sys('provisioning-bootstrap', 'provisioning.secret.read', 'read'),
      (tx: any) => provisioningSignupById(tx, 's-resend'),
    );
    expect(row.passwordHash).toBe(PW_HASH);
    expect(row).not.toHaveProperty('verificationTokenHash');
    expect(row.slug).toBe('resend-shop');
  });
  it('repair hash latest + tenant safe read', async () => {
    const hash = await db.withPlatform(
      sys('provisioning-repair-owner', 'provisioning.secret.read', 'read'),
      (tx: any) => provisioningSignupHashForRepair(tx, 'resend-shop', 'r@example.com'),
    );
    expect(hash).toEqual({ id: 's-resend', passwordHash: PW_HASH });
    const tenant = await db.withPlatform(
      sys('provisioning-bootstrap', 'provisioning.secret.read', 'read'),
      (tx: any) => provisioningTenantById(tx, T1),
    );
    expect(tenant).toMatchObject({ slug: 'shop-one', ownerEmail: 'owner@example.com', status: 'ACTIVE' });
    expect(JSON.stringify(tenant)).not.toContain(PW_HASH);
  });
});

describe('settings secret keys', () => {
  it('roundtrip + audit presence-only + allowlist both ways', async () => {
    const value = { meta: { appId: '123', appSecret: 'enc:SENTINEL-SECRET' } };
    await db.withPlatform(op('settings.secret.write'),
      (tx: any) => upsertSecretSetting(tx, 'inbox_channel_apps', value, NOW),
      { audit: { action: 'settings.inbox-channel-apps.update', entity: 'PlatformSetting', entityId: 'inbox_channel_apps', before: { meta: { hasAppSecret: false } }, after: { key: 'inbox_channel_apps', updated: true } } });
    const read = await db.withPlatform(
      sys('internal-settings-secret', 'settings.secret.read', 'read'),
      (tx: any) => secretSettingValue(tx, 'inbox_channel_apps'),
    );
    expect(read).toEqual(value);
    const audits = await auditRows('settings.inbox-channel-apps.update');
    expect(JSON.stringify(audits)).not.toContain('SENTINEL-SECRET');
    await expect(db.withPlatform(sys('internal-settings-secret', 'settings.secret.read', 'read'),
      (tx: any) => secretSettingValue(tx, 'landing'))).rejects.toThrow(/not allowlisted/);
    await expect(db.withPlatform(op('settings.secret.write'),
      (tx: any) => upsertSecretSetting(tx, 'landing', {}, NOW),
      { audit: { action: 'x', entity: 'PlatformSetting', entityId: 'landing' } })).rejects.toThrow(/not allowlisted/);
    expect(await db.withPlatform(sys('internal-settings-secret', 'settings.secret.read', 'read'),
      (tx: any) => secretSettingValue(tx, 'smtp'))).toBeNull();
  });

  it('D1 audit failure rolls back the secret upsert', async () => {
    await expect(db.withPlatform(op('settings.secret.write'),
      (tx: any) => upsertSecretSetting(tx, 'smtp', { host: 'x', pass: 'enc:S' }, NOW),
      { audit: { action: 'settings.smtp.update', entity: 'PlatformSetting', entityId: 'smtp', tenantId: '99999999-9999-4999-8999-999999999999' } },
    )).rejects.toThrow();
    expect(await db.withPlatform(sys('internal-settings-secret', 'settings.secret.read', 'read'),
      (tx: any) => secretSettingValue(tx, 'smtp'))).toBeNull();
  });
});

describe('domains token legs', () => {
  it('list rows incl token (wire parity), system read purpose', async () => {
    const rows = await db.withPlatform(
      sys('internal-domains', 'domains.secret.read', 'read'),
      (tx: any) => domainTokenRowsForTenant(tx, T1));
    expect(rows.map((r: any) => r.host)).toEqual(['shop-one.example.com', 'www.shop-one.com']);
    expect(rows[1].verificationToken).toBe(DOM_TOKEN);
    expect(rows[0].verificationToken).toBeNull();
  });

  it('listAll page + search escape + primaries one tx', async () => {
    const page = await db.withPlatform(
      sys('internal-domains', 'domains.secret.read', 'read'),
      (tx: any) => domainTokenPage(tx, { search: 'shop%', skip: 0, take: 10 }));
    // '%' escaped: literal search matches nothing.
    expect(page.total).toBe(0);
    const all = await db.withPlatform(
      sys('internal-domains', 'domains.secret.read', 'read'),
      (tx: any) => domainTokenPage(tx, { status: 'PENDING', skip: 0, take: 10 }));
    expect(all.total).toBe(1);
    expect(all.data[0].tenant).toEqual({ id: T2, name: 'Shop Two', slug: 'shop-two' });
    expect(all.data[0].verificationToken).toBe(DOM_TOKEN);
    expect(all.primaries).toEqual([{ tenantId: T2, host: 'shop-two.com' }]);
  });

  it('verify guard row + addDomain insert + duplicate P2002', async () => {
    const guard = await db.withPlatform(
      sys('domain-verification', 'domains.secret.read', 'read'),
      (tx: any) => domainTokenGuardRow(tx, T2, 'd3'));
    expect(guard.verificationToken).toBe(DOM_TOKEN);
    const created = await db.withPlatform(op('domains.secret.write'),
      (tx: any) => insertDomainRow(tx, {
        tenantId: T1, host: 'alias.shop-one.com', type: 'CUSTOM',
        verificationToken: 'fresh-token', role: 'REDIRECT',
        isApex: false, makePrimaryOnVerify: false, now: NOW,
      }),
      { audit: (r: any) => ({ action: 'tenant.domain.add', entity: 'TenantDomain', entityId: r.id, tenantId: T1, after: { host: r.host, type: 'CUSTOM' } }) });
    expect(created.verificationToken).toBe('fresh-token');
    expect(created.status).toBe('PENDING');
    expect(created.redirectToHost).toBe('shop-one.example.com');
    const audits = await auditRows('tenant.domain.add');
    expect(JSON.stringify(audits)).not.toContain('fresh-token');
    await expect(db.withPlatform(op('domains.secret.write'),
      (tx: any) => insertDomainRow(tx, {
        tenantId: T1, host: 'alias.shop-one.com', type: 'CUSTOM',
        verificationToken: 'x', role: 'STANDARD', isApex: false,
        makePrimaryOnVerify: false, now: NOW,
      }),
      { audit: { action: 'tenant.domain.add', entity: 'TenantDomain', entityId: null } },
    )).rejects.toMatchObject({ code: 'P2002' });
  });
});

describe('console-inbox ensure + own-tracking', () => {
  it('ensure exactly-once create under concurrency, then no-op', async () => {
    const ensure = () =>
      db.withPlatform(sys('console-inbox-ensure', 'console-inbox.write'), async (tx: any) => {
        const r = await ensureSystemTenantRow(tx, {
          slug: 'ecomate-support', name: 'EcoMate Support',
          ownerEmail: 'support@ecomate.bd', now: NOW,
        });
        if (!r.wrote) throw Object.assign(new Error('no write'), { value: r });
        return r;
      }, {
        audit: (r: any) => ({
          action: 'console-inbox.system-tenant.create', entity: 'Tenant',
          entityId: r.id, tenantId: r.id, after: { slug: r.slug, status: 'ACTIVE' },
        }),
      }).catch((err: any) => err.value ?? Promise.reject(err));
    const results = await Promise.all([ensure(), ensure(), ensure()]);
    expect(results.filter((r: any) => r.wrote === 'created')).toHaveLength(1);
    expect(new Set(results.map((r: any) => r.id)).size).toBe(1);
    expect(await auditRows('console-inbox.system-tenant.create')).toHaveLength(1);
  });

  it('ensure reactivate + non-system conflict', async () => {
    await owner.query(`UPDATE "Tenant" SET status='SUSPENDED' WHERE slug='ecomate-support'`);
    const r = await db.withPlatform(sys('console-inbox-ensure', 'console-inbox.write'),
      (tx: any) => ensureSystemTenantRow(tx, {
        slug: 'ecomate-support', name: 'EcoMate Support',
        ownerEmail: 'support@ecomate.bd', now: NOW,
      }),
      { audit: (x: any) => ({ action: 'console-inbox.system-tenant.reactivate', entity: 'Tenant', entityId: x.id, tenantId: x.id, after: { slug: x.slug, status: 'ACTIVE' } }) });
    expect(r.wrote).toBe('reactivated');
    expect(r.previousStatus).toBe('SUSPENDED');
    const conflict = await db.withPlatform(sys('console-inbox-ensure', 'console-inbox.write'),
      (tx: any) => ensureSystemTenantRow(tx, {
        slug: 'shop-one', name: 'EcoMate Support',
        ownerEmail: 'support@ecomate.bd', now: NOW,
      }),
      { audit: { action: 'console-inbox.system-tenant.create', entity: 'Tenant', entityId: null } });
    expect(conflict.conflict).toBe(true);
    expect(conflict.wrote).toBeNull();
  });

  it('own-tracking secret roundtrip, audit public-only', async () => {
    const value = { ga4: { measurementId: 'G-ABC', apiSecret: 'enc:SENTINEL-GA4', enabled: true } };
    await db.withPlatform(op('settings.secret.write'),
      (tx: any) => upsertOwnTrackingSetting(tx, value, NOW),
      { audit: { action: 'settings.own-tracking.update', entity: 'PlatformSetting', entityId: 'own_tracking', before: { ga4: { hasApiSecret: false } }, after: { ga4: { hasApiSecret: true } } } });
    const read = await db.withPlatform(
      sys('own-tracking', 'settings.secret.read', 'read'),
      (tx: any) => ownTrackingSettingValue(tx),
    );
    expect(read).toEqual(value);
    const audits = await auditRows('settings.own-tracking.update');
    expect(JSON.stringify(audits)).not.toContain('SENTINEL-GA4');
  });
});
