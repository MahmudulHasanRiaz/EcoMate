/**
 * Golden equivalence, platform P10-B signup public reads
 * (signup.reads closure): subdomain-availability existence,
 * assertAvailable conflicts, status row + latest invoice, retry
 * decision row. Real embedded PostgreSQL.
 *
 * Identity: the real production mint — public-capture identity,
 * source 'public-signup', purpose 'signup.public-capture' (D2,
 * registered at P10 integration), operationClass 'read' so the
 * SQL legs run under a READ ONLY tx.
 * Secret columns exist in the fixture schema and are seeded; every
 * result is asserted free of them.
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import { Client } from 'pg';
import { PlatformDatabaseService, mintPublicCaptureContext } from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import {
  signupAvailabilityConflicts,
  signupLatestInvoice,
  signupRetryRow,
  signupSlugTaken,
  signupStatusRow,
} from '../../src/signup/signup.reads.drizzle';

const T1 = '22222222-2222-4222-8222-222222222222';
const T2 = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-17T12:00:00.000Z');
const FUTURE = '2026-12-18T12:00:00.000';
const PAST = '2026-12-16T12:00:00.000';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

const SCHEMA_SQL = `
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','DELETED');
CREATE TYPE "SignupStatus" AS ENUM ('PENDING_EMAIL','VERIFIED','EXPIRED','CANCELLED');
CREATE TYPE "ProvisioningStatus" AS ENUM ('PENDING','RUNNING','SUCCEEDED','FAILED');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "status" "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
  "ownerEmail" TEXT NOT NULL, "ownerPhone" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "SignupRequest" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantName" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "ownerEmail" TEXT NOT NULL, "ownerPhone" TEXT,
  "passwordHash" TEXT NOT NULL,
  "intent" TEXT NOT NULL DEFAULT 'trial', "planSlug" TEXT,
  "billingMonths" INTEGER, "modules" JSONB NOT NULL DEFAULT '[]',
  "couponCode" TEXT,
  "status" "SignupStatus" NOT NULL DEFAULT 'PENDING_EMAIL',
  "verificationTokenHash" TEXT UNIQUE,
  "verificationExpiresAt" TIMESTAMP(3), "verifiedAt" TIMESTAMP(3),
  "ipAddress" TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "ProvisioningJob" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id") ON DELETE CASCADE,
  "signupId" TEXT UNIQUE,
  "status" "ProvisioningStatus" NOT NULL DEFAULT 'PENDING',
  "step" TEXT NOT NULL DEFAULT 'queued', "error" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Invoice" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id") ON DELETE CASCADE,
  "number" TEXT NOT NULL UNIQUE,
  "status" "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
  "total" DECIMAL(12,2) NOT NULL, "currency" TEXT NOT NULL DEFAULT 'BDT',
  "dueAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: Awaited<ReturnType<typeof bootGoldenDb>>;
let owner: Client;
let db: PlatformDatabaseService;

const readCtx = () =>
  mintPublicCaptureContext({
    source: 'public-signup',
    purpose: 'signup.public-capture',
    operationClass: 'read',
  });
const read = (fn) => db.withPlatform(readCtx(), fn);

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p10b-signup-reads] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "Tenant" (id,slug,name,status,"ownerEmail","ownerPhone","updatedAt") VALUES
     ($1,'acme','Acme','ACTIVE','owner@acme.example','+8801700000001',$3),
     ($2,'gone','Gone','DELETED','gone@example.com',NULL,$3)`,
    [T1, T2, PAST],
  );
  await owner.query(
    `INSERT INTO "SignupRequest"
       (id,"tenantName",slug,"ownerEmail","ownerPhone","passwordHash",intent,
        "planSlug","billingMonths",modules,"couponCode",status,
        "verificationTokenHash","verificationExpiresAt","updatedAt") VALUES
     ('s-verified','Acme','acme','owner@acme.example','+8801700000001','SECRET-PW-HASH',
      'purchase','advanced',12,'[{"id":"mod-1","quantity":2}]'::jsonb,'OWN100',
      'VERIFIED',$1,$3,$4),
     ('s-pending','Beta','beta','beta@example.com',NULL,'SECRET-PW-HASH',
      'trial','trial',NULL,'[]'::jsonb,NULL,'PENDING_EMAIL',$2,$3,$4),
     ('s-expired','Old','oldslug','old@example.com',NULL,'SECRET-PW-HASH',
      'trial','trial',NULL,'[]'::jsonb,NULL,'PENDING_EMAIL',NULL,$4,$4),
     ('s-cancelled','Can','canslug','can@example.com',NULL,'SECRET-PW-HASH',
      'trial','trial',NULL,'[]'::jsonb,NULL,'CANCELLED',NULL,$3,$4)`,
    [HASH_A, HASH_B, FUTURE, PAST],
  );
  await owner.query(
    `INSERT INTO "ProvisioningJob" (id,"tenantId","signupId",status,step,attempts,"updatedAt")
     VALUES ('job-1',$1,'s-verified','SUCCEEDED','done',2,$2)`,
    [T1, PAST],
  );
  await owner.query(
    `INSERT INTO "Invoice" (id,"tenantId",number,status,total,currency,"dueAt","createdAt","updatedAt") VALUES
     ('inv-old',$1,'INV-1','PAID',100.00,'BDT',$2,'2026-12-01T00:00:00.000',$2),
     ('inv-new',$1,'INV-2','OPEN',18925.00,'BDT','2026-12-24T00:00:00.000','2026-12-10T00:00:00.000',$2)`,
    [T1, PAST],
  );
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
      applicationName: 'ecomate-platform-golden-p10b-signup-reads',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('signupSlugTaken (checkSubdomainAvailability leg)', () => {
  it('tenant slug, verified signup and live pending signup block', async () => {
    await expect(read((tx) => signupSlugTaken(tx, 'acme', NOW))).resolves.toBe(true);
    await expect(read((tx) => signupSlugTaken(tx, 'beta', NOW))).resolves.toBe(true);
    // Deleted tenant still owns its slug (no status filter, as Prisma).
    await expect(read((tx) => signupSlugTaken(tx, 'gone', NOW))).resolves.toBe(true);
  });

  it('expired pending, cancelled and unknown slugs are available', async () => {
    await expect(read((tx) => signupSlugTaken(tx, 'oldslug', NOW))).resolves.toBe(false);
    await expect(read((tx) => signupSlugTaken(tx, 'canslug', NOW))).resolves.toBe(false);
    await expect(read((tx) => signupSlugTaken(tx, 'fresh', NOW))).resolves.toBe(false);
  });
});

describe('signupAvailabilityConflicts (assertAvailable legs)', () => {
  it('reports each leg independently in one snapshot', async () => {
    const conflicts = await read((tx) =>
      signupAvailabilityConflicts(tx, {
        slug: 'acme',
        ownerEmail: 'beta@example.com',
        phones: ['+8801700000001', '01700000001'],
      }),
    );
    expect(conflicts).toEqual({
      tenantSlug: true,
      pendingSlug: true,
      tenantEmail: false,
      pendingEmail: true,
      tenantPhone: true,
      pendingPhone: true,
    });
  });

  it('cancelled signup and empty phones do not block; unswept pending still does', async () => {
    // assertAvailable has no expiry predicate (create runs
    // expireStale first, flipping stale PENDING_EMAIL to EXPIRED);
    // an unswept stale row therefore still blocks here, as Prisma.
    const conflicts = await read((tx) =>
      signupAvailabilityConflicts(tx, {
        slug: 'oldslug',
        ownerEmail: 'can@example.com',
        phones: [],
      }),
    );
    expect(conflicts).toEqual({
      tenantSlug: false,
      pendingSlug: true,
      tenantEmail: false,
      pendingEmail: false,
      tenantPhone: false,
      pendingPhone: false,
    });
  });
});

describe('signupStatusRow + signupLatestInvoice (status leg)', () => {
  it('returns signup/job/tenant with no secret material', async () => {
    const row = await read((tx) => signupStatusRow(tx, HASH_A));
    expect(row.signup).toEqual({
      id: 's-verified',
      status: 'VERIFIED',
      slug: 'acme',
      tenantName: 'Acme',
      intent: 'purchase',
      planSlug: 'advanced',
      billingMonths: 12,
      modules: [{ id: 'mod-1', quantity: 2 }],
      couponCode: 'OWN100',
    });
    expect(row.job).toEqual({ status: 'SUCCEEDED', step: 'done', attempts: 2 });
    expect(row.tenant).toEqual({ id: T1, status: 'ACTIVE' });
    const serialised = JSON.stringify(row);
    expect(serialised).not.toContain('SECRET-PW-HASH');
    expect(serialised).not.toContain(HASH_A);
    expect(serialised).not.toContain('passwordHash');
    expect(serialised).not.toContain('verificationTokenHash');
  });

  it('pending signup has null job/tenant; unknown hash is null', async () => {
    const row = await read((tx) => signupStatusRow(tx, HASH_B));
    expect(row.signup.status).toBe('PENDING_EMAIL');
    expect(row.job).toBeNull();
    expect(row.tenant).toBeNull();
    await expect(read((tx) => signupStatusRow(tx, 'c'.repeat(64)))).resolves.toBeNull();
  });

  it('latest invoice wins with exact numeric text and UTC due date', async () => {
    const invoice = await read((tx) => signupLatestInvoice(tx, T1));
    expect(invoice).toEqual({
      id: 'inv-new',
      number: 'INV-2',
      status: 'OPEN',
      total: '18925.00',
      currency: 'BDT',
      dueAt: new Date('2026-12-24T00:00:00.000Z'),
    });
    await expect(read((tx) => signupLatestInvoice(tx, T2))).resolves.toBeNull();
  });
});

describe('signupRetryRow (retryProvisioning decision read)', () => {
  it('verified signup carries its job; pending carries none', async () => {
    await expect(read((tx) => signupRetryRow(tx, HASH_A))).resolves.toEqual({
      signup: { id: 's-verified', status: 'VERIFIED' },
      job: { id: 'job-1', status: 'SUCCEEDED', step: 'done', attempts: 2 },
    });
    await expect(read((tx) => signupRetryRow(tx, HASH_B))).resolves.toEqual({
      signup: { id: 's-pending', status: 'PENDING_EMAIL' },
      job: null,
    });
    await expect(read((tx) => signupRetryRow(tx, 'd'.repeat(64)))).resolves.toBeNull();
  });

  it('read tx is physically read-only', async () => {
    await expect(
      read((tx) =>
        tx.query('UPDATE "SignupRequest" SET status = $1 WHERE id = $2', [
          'CANCELLED',
          's-pending',
        ]),
      ),
    ).rejects.toThrow();
    const row = await read((tx) => signupRetryRow(tx, HASH_B));
    expect(row.signup.status).toBe('PENDING_EMAIL');
  });
});
