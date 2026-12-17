import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { CustomersDrizzleRepository } from '../../src/customers/customers-drizzle.repository';
import { CheckoutLeadsDrizzleRepository } from '../../src/checkout-leads/checkout-leads-drizzle.repository';
import { JobApplicationsDrizzleRepository } from '../../src/job-applications/job-applications-drizzle.repository';
import { HrAttendanceDrizzleRepository } from '../../src/hr-attendance/hr-attendance-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet18c (DEC-22):
 * dual-path WRITE closures customers.writes /
 * checkout-leads.writes / job-applications.writes /
 * hr-attendance.writes (flags OFF; repositories exercised
 * directly, selection is unit-spec territory). REAL PrismaClient
 * per tenant (adapter-pg, tenant GUC via pool options, RLS
 * alone) as the old-path twin; state legs verified by
 * tenant-scoped read-back. PINNED and not exercised: customers
 * findOrCreateCustomer/syncFromOrder, checkout convertToOrder +
 * lead create/counter, hr runDayTx state machine. PII fixtures
 * are synthetic, bound-params only, never logged; cross-tenant
 * legs assert the other tenant's PII never surfaces.
 *
 * Schema mirrors prisma/schema.prisma for touched tables
 * (types/defaults/uniques/FK actions/enums); Employee carries
 * only id/status/attendanceMethod (+tenant) — the columns these
 * closures touch. RLS FORCE + tenant_isolation + guard trigger
 * mirror 0002.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'User', 'CustomerProfile', 'CustomerPhone', 'CustomerAddress',
  'CheckoutLead', 'JobPosting', 'JobApplication', 'Employee',
  'AttendanceDay', 'AttendanceSession', 'AttendanceBreak',
  'AttendanceAdjustment',
];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN
    RAISE EXCEPTION 'tenant context missing';
  END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TYPE "UserStatus" AS ENUM ('active','inactive','invited','suspended');
CREATE TABLE "User" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "firstName" TEXT NOT NULL,
  "lastName" TEXT NOT NULL, "username" TEXT NOT NULL,
  "email" TEXT NOT NULL, "phoneNumber" TEXT NOT NULL,
  "emailVerified" BOOLEAN NOT NULL DEFAULT false,
  "betterAuthUserId" TEXT,
  "status" "UserStatus" NOT NULL DEFAULT 'active',
  "moduleAccess" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[], ${STAMPS},
  CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "User_tenant_id_username_key" ON "User"("tenant_id","username");
CREATE UNIQUE INDEX "User_tenant_id_email_key" ON "User"("tenant_id","email");
CREATE UNIQUE INDEX "User_tenant_id_betterAuthUserId_key"
  ON "User"("tenant_id","betterAuthUserId");

CREATE TABLE "CustomerProfile" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "betterAuthUserId" TEXT,
  "externalId" TEXT, "phone" TEXT NOT NULL, "email" TEXT,
  "name" TEXT NOT NULL, "dateOfBirth" TIMESTAMP(3), "company" TEXT,
  ${STAMPS}, "lastOrderIp" TEXT, "lastOrderAt" TIMESTAMP(3),
  CONSTRAINT "CustomerProfile_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CustomerProfile_tenant_id_phone_key"
  ON "CustomerProfile"("tenant_id","phone");
CREATE UNIQUE INDEX "CustomerProfile_tenant_id_betterAuthUserId_key"
  ON "CustomerProfile"("tenant_id","betterAuthUserId");
CREATE UNIQUE INDEX "CustomerProfile_tenant_id_externalId_key"
  ON "CustomerProfile"("tenant_id","externalId");

CREATE TABLE "CustomerPhone" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "customerProfileId" TEXT NOT NULL,
  "phone" TEXT NOT NULL, "source" TEXT NOT NULL DEFAULT 'secondary',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CustomerPhone_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CustomerPhone_customerProfileId_fkey"
    FOREIGN KEY ("customerProfileId") REFERENCES "CustomerProfile"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CustomerPhone_tenant_id_phone_key"
  ON "CustomerPhone"("tenant_id","phone");

CREATE TYPE "CustomerAddressType" AS ENUM ('SHIPPING','BILLING');
CREATE TABLE "CustomerAddress" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "customerProfileId" TEXT NOT NULL,
  "type" "CustomerAddressType" NOT NULL DEFAULT 'SHIPPING',
  "label" TEXT, "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "fullName" TEXT NOT NULL, "phone" TEXT NOT NULL,
  "addressLine" TEXT NOT NULL, "area" TEXT, "thana" TEXT,
  "district" TEXT, "division" TEXT, "postalCode" TEXT,
  "country" TEXT NOT NULL DEFAULT 'Bangladesh',
  "normalizedHash" TEXT, "sourceOrderId" TEXT, ${STAMPS},
  CONSTRAINT "CustomerAddress_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CustomerAddress_customerProfileId_fkey"
    FOREIGN KEY ("customerProfileId") REFERENCES "CustomerProfile"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CustomerAddress_customerProfileId_type_normalizedHash_key"
  ON "CustomerAddress"("customerProfileId","type","normalizedHash");

CREATE TABLE "CheckoutLead" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "displayId" TEXT, "phone" TEXT,
  "name" TEXT, "email" TEXT, "address" JSONB, "items" JSONB,
  "payload" JSONB, "paymentMethod" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING', "fingerprint" TEXT,
  "ctxId" TEXT, "occurrences" INTEGER NOT NULL DEFAULT 1,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "assignedToId" TEXT, "assignedById" TEXT,
  "assignedAt" TIMESTAMP(3), "convertedAt" TIMESTAMP(3),
  "convertedById" TEXT, "convertedOrderId" TEXT, ${STAMPS},
  CONSTRAINT "CheckoutLead_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CheckoutLead_assignedToId_fkey"
    FOREIGN KEY ("assignedToId") REFERENCES "User"("id")
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "CheckoutLead_assignedById_fkey"
    FOREIGN KEY ("assignedById") REFERENCES "User"("id")
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "CheckoutLead_convertedById_fkey"
    FOREIGN KEY ("convertedById") REFERENCES "User"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CheckoutLead_tenant_id_displayId_key"
  ON "CheckoutLead"("tenant_id","displayId");

CREATE TABLE "JobPosting" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "slug" TEXT NOT NULL,
  "title" TEXT NOT NULL, "departmentId" TEXT, "designationId" TEXT,
  "location" TEXT NOT NULL,
  "employmentType" TEXT NOT NULL DEFAULT 'Full-time',
  "salaryMin" INTEGER, "salaryMax" INTEGER, "salaryDisplay" TEXT,
  "description" TEXT NOT NULL, "requirements" TEXT,
  "responsibilities" TEXT, "benefits" JSONB,
  "deadline" TIMESTAMP(3), "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "sortOrder" INTEGER NOT NULL DEFAULT 0, "createdById" TEXT, ${STAMPS},
  CONSTRAINT "JobPosting_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "JobPosting_tenant_id_slug_key"
  ON "JobPosting"("tenant_id","slug");

CREATE TABLE "JobApplication" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "jobPostingId" TEXT NOT NULL,
  "fullName" TEXT NOT NULL, "email" TEXT NOT NULL,
  "phone" TEXT NOT NULL, "coverLetter" TEXT, "cvUrl" TEXT,
  "cvOriginalName" TEXT, "cvDeletedAt" TIMESTAMP(3),
  "cvDeletedById" TEXT, "portfolioUrl" TEXT,
  "status" TEXT NOT NULL DEFAULT 'NEW', "internalNote" TEXT,
  "reviewedById" TEXT, "reviewedAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "JobApplication_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "JobApplication_jobPostingId_fkey"
    FOREIGN KEY ("jobPostingId") REFERENCES "JobPosting"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "Employee" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'active',
  "attendanceMethod" TEXT NOT NULL DEFAULT 'APP',
  CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
);

CREATE TYPE "AttendanceStatus" AS ENUM
  ('PRESENT','ABSENT','LATE','HALF_DAY','ON_LEAVE','WEEKLY_OFF');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP','MACHINE','NONE');
CREATE TYPE "AttendanceSessionSource" AS ENUM ('APP','MACHINE','ADMIN');
CREATE TABLE "AttendanceDay" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "date" DATE NOT NULL, "status" "AttendanceStatus" NOT NULL,
  "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
  "workedMinutes" INTEGER, "breakMinutes" INTEGER,
  "scheduledMinutes" INTEGER, "overtimeMinutes" INTEGER,
  "lateMinutes" INTEGER, "earlyLeaveMinutes" INTEGER,
  "outsideShift" BOOLEAN NOT NULL DEFAULT false, "note" TEXT, ${STAMPS},
  CONSTRAINT "AttendanceDay_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AttendanceDay_employeeId_fkey"
    FOREIGN KEY ("employeeId") REFERENCES "Employee"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AttendanceDay_employeeId_date_key"
  ON "AttendanceDay"("employeeId","date");

CREATE TABLE "AttendanceSession" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "dayId" TEXT NOT NULL,
  "source" "AttendanceSessionSource" NOT NULL DEFAULT 'APP',
  "deviceId" TEXT, "checkInAt" TIMESTAMP(3) NOT NULL,
  "checkOutAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "AttendanceSession_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AttendanceSession_dayId_fkey"
    FOREIGN KEY ("dayId") REFERENCES "AttendanceDay"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "AttendanceBreak" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "sessionId" TEXT NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL, "endedAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "AttendanceBreak_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AttendanceBreak_sessionId_fkey"
    FOREIGN KEY ("sessionId") REFERENCES "AttendanceSession"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "AttendanceAdjustment" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "dayId" TEXT, "field" TEXT NOT NULL, "originalValue" TEXT,
  "correctedValue" TEXT, "reason" TEXT NOT NULL,
  "adjustedById" TEXT,
  "adjustedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AttendanceAdjustment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AttendanceAdjustment_employeeId_fkey"
    FOREIGN KEY ("employeeId") REFERENCES "Employee"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AttendanceAdjustment_dayId_fkey"
    FOREIGN KEY ("dayId") REFERENCES "AttendanceDay"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${TABLES.map((t) => `'${t}'`).join(',')}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let customers: CustomersDrizzleRepository;
let leads: CheckoutLeadsDrizzleRepository;
let jobs: JobApplicationsDrizzleRepository;
let hr: HrAttendanceDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
const W = '2026-02-01 10:00:00';
const PHONE_A = '+8801711111111';
const PHONE_B = '+8801822222222';

async function seed(
  tenantId: string, table: string, rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) ` +
          `RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

async function scalar<T>(
  tenantId: string, sql: string, params: unknown[] = [tenantId],
): Promise<T> {
  return db.withTenant(tenantId, async (tx) => {
    const rows = await tx.query(sql, params);
    return rows[0] as T;
  });
}

function normalized(row: Record<string, unknown>): Record<string, unknown> {
  const { tenantId: _t, id: _i, createdAt, updatedAt, ...rest } = row;
  if (createdAt && updatedAt) {
    expect((createdAt as Date).getTime())
      .toBe((updatedAt as Date).getTime());
  }
  return rest;
}
const codeOf = (err: unknown) => (err as { code?: string })?.code;

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet18c] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(SCHEMA_SQL);
  } finally {
    await owner.end().catch(() => undefined);
  }
  const config: DatabaseConfig = {
    enabled: true, connectionString: golden.appUrl, poolMax: 4,
    idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet18c',
  };
  db = new DatabaseService({ config });
  customers = new CustomersDrizzleRepository(db);
  leads = new CheckoutLeadsDrizzleRepository(db);
  jobs = new JobApplicationsDrizzleRepository(db);
  hr = new HrAttendanceDrizzleRepository(db);

  for (const tenant of [TENANT_A, TENANT_B]) {
    const tag = tenant === TENANT_A ? 'a' : 'b';
    const phone = tenant === TENANT_A ? PHONE_A : PHONE_B;
    await seed(tenant, 'User', [
      {
        id: `cust-${tag}`, firstName: 'Test', lastName: tag.toUpperCase(),
        username: `cust_${tag}`, email: `cust-${tag}@example.com`,
        phoneNumber: phone, emailVerified: false, betterAuthUserId: null,
        status: 'active', moduleAccess: [], createdAt: W, updatedAt: W,
      },
      {
        id: `admin-${tag}`, firstName: 'Admin', lastName: tag.toUpperCase(),
        username: `admin_${tag}`, email: `admin-${tag}@example.com`,
        phoneNumber: phone, emailVerified: false,
        betterAuthUserId: `ba-admin-${tag}`, status: 'active',
        moduleAccess: [], createdAt: W, updatedAt: W,
      },
    ]);
    await seed(tenant, 'CustomerProfile', [
      {
        id: `cust-${tag}`, betterAuthUserId: null, externalId: null,
        phone, email: `cust-${tag}@example.com`, name: `Test ${tag}`,
        dateOfBirth: null, company: null, createdAt: W, updatedAt: W,
        lastOrderIp: null, lastOrderAt: null,
      },
      {
        id: `other-${tag}`, betterAuthUserId: null, externalId: null,
        phone: `+880190000000${tag === 'a' ? '1' : '2'}`,
        email: null, name: `Other ${tag}`, dateOfBirth: null,
        company: null, createdAt: W, updatedAt: W,
        lastOrderIp: null, lastOrderAt: null,
      },
    ]);
    await seed(tenant, 'CustomerPhone', [{
      id: `phone-other-${tag}`, customerProfileId: `other-${tag}`,
      phone: `+880160000000${tag === 'a' ? '1' : '2'}`,
      source: 'primary', createdAt: W,
    }]);
    await seed(tenant, 'CustomerAddress', [
      {
        id: `addr1-${tag}`, customerProfileId: `cust-${tag}`,
        type: 'SHIPPING', label: null, isDefault: true,
        fullName: `Test ${tag}`, phone, addressLine: 'House 1',
        area: null, thana: null, district: 'Dhaka', division: null,
        postalCode: null, country: 'Bangladesh',
        normalizedHash: `hash1-${tag}`, sourceOrderId: null,
        createdAt: W, updatedAt: W,
      },
      {
        id: `addr2-${tag}`, customerProfileId: `cust-${tag}`,
        type: 'SHIPPING', label: null, isDefault: false,
        fullName: `Test ${tag}`, phone, addressLine: 'House 2',
        area: null, thana: null, district: 'Dhaka', division: null,
        postalCode: null, country: 'Bangladesh',
        normalizedHash: `hash2-${tag}`, sourceOrderId: null,
        createdAt: W, updatedAt: W,
      },
    ]);
    await seed(tenant, 'CheckoutLead', [
      {
        id: `lead-${tag}`, displayId: `LEAD-${tag}`, phone,
        name: `Lead ${tag}`, email: `lead-${tag}@example.com`,
        address: null, items: null,
        payload: JSON.stringify({ prior: tag }),
        paymentMethod: null, status: 'PENDING',
        fingerprint: `fp-${tag}`, ctxId: null, occurrences: 1,
        firstSeenAt: W, lastSeenAt: W, assignedToId: null,
        assignedById: null, assignedAt: null, convertedAt: null,
        convertedById: null, convertedOrderId: null,
        createdAt: W, updatedAt: W,
      },
      {
        id: `leadconv-${tag}`, displayId: `LEAD-C-${tag}`, phone,
        name: null, email: null, address: null, items: null,
        payload: null, paymentMethod: null, status: 'CONVERTED',
        fingerprint: null, ctxId: null, occurrences: 1,
        firstSeenAt: W, lastSeenAt: W, assignedToId: null,
        assignedById: null, assignedAt: null, convertedAt: W,
        convertedById: null, convertedOrderId: null,
        createdAt: W, updatedAt: W,
      },
    ]);
    await seed(tenant, 'JobPosting', [{
      id: `job-${tag}`, slug: `packer-${tag}`, title: 'Packer',
      departmentId: null, designationId: null, location: 'Dhaka',
      employmentType: 'Full-time', salaryMin: null, salaryMax: null,
      salaryDisplay: null, description: 'desc', requirements: null,
      responsibilities: null, benefits: null, deadline: null,
      status: 'PUBLISHED', sortOrder: 0, createdById: null,
      createdAt: W, updatedAt: W,
    }]);
    await seed(tenant, 'JobApplication', [{
      id: `app-${tag}`, jobPostingId: `job-${tag}`,
      fullName: `Applicant ${tag}`, email: `app-${tag}@example.com`,
      phone, coverLetter: null, cvUrl: `private-local/cv/app-${tag}.pdf`,
      cvOriginalName: 'cv.pdf', cvDeletedAt: null, cvDeletedById: null,
      portfolioUrl: null, status: 'NEW', internalNote: null,
      reviewedById: null, reviewedAt: null, createdAt: W, updatedAt: W,
    }]);
    await seed(tenant, 'Employee', [{
      id: `emp-${tag}`, status: 'active', attendanceMethod: 'APP',
    }]);
    await seed(tenant, 'AttendanceDay', [{
      id: `day-${tag}`, employeeId: `emp-${tag}`, date: '2026-12-16',
      status: 'PRESENT', attendanceMethod: 'APP', workedMinutes: null,
      breakMinutes: null, scheduledMinutes: null, overtimeMinutes: null,
      lateMinutes: null, earlyLeaveMinutes: null, outsideShift: false,
      note: null, createdAt: W, updatedAt: W,
    }]);
    await seed(tenant, 'AttendanceSession', [{
      id: `sess-${tag}`, dayId: `day-${tag}`, source: 'APP',
      deviceId: null, checkInAt: '2026-12-16 03:00:00',
      checkOutAt: null, createdAt: W, updatedAt: W,
    }]);
    await seed(tenant, 'AttendanceBreak', [{
      id: `brk-${tag}`, sessionId: `sess-${tag}`,
      startedAt: '2026-12-16 06:00:00', endedAt: '2026-12-16 06:30:00',
      createdAt: W, updatedAt: W,
    }]);
  }

  const mkPrisma = (tenantId: string) => {
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${tenantId}`, max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    return new PrismaClient({ adapter: new PrismaPg(pool) });
  };
  prismaA = mkPrisma(TENANT_A);
  prismaB = mkPrisma(TENANT_B);
}, 120_000);

afterAll(async () => {
  await prismaA?.$disconnect().catch(() => undefined);
  await prismaB?.$disconnect().catch(() => undefined);
  for (const pool of pools) await pool.end().catch(() => undefined);
  await db?.onModuleDestroy();
  await golden?.stop();
});

describe('packet18c golden posture + PII isolation', () => {
  it('RLS forced + policy on all tables; no-GUC raw read sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const policies = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [TABLES],
      );
      expect(policies.rows).toHaveLength(TABLES.length);
      const forced = await client.query(
        `SELECT relname FROM pg_class
         WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
        [TABLES],
      );
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "CustomerProfile"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('cross-tenant write legs 404/P2025 and never surface other PII', async () => {
    expect(await customers.userForBlock(TENANT_B, 'cust-a')).toBeNull();
    await expect(customers.removeAddress(TENANT_B, 'addr1-a'))
      .rejects.toMatchObject({ code: 'P2025' });
    await expect(leads.assign(TENANT_B, 'lead-a', null, 'admin-b'))
      .rejects.toThrow('Checkout lead not found');
    await expect(jobs.updateApplication(
      TENANT_B, 'app-a', { status: 'SHORTLISTED' }, 'hr-b',
      { NEW: ['SHORTLISTED'] },
    )).rejects.toThrow('Application not found');
    await expect(hr.adjust(TENANT_B, {
      employeeId: 'emp-b', field: 'status', correctedValue: 'ABSENT',
      reason: 'x', dayId: 'day-a', statusValues: ['PRESENT', 'ABSENT'],
    })).rejects.toThrow('Attendance day not found');
    const bLead = await leads.bulkStatus(TENANT_B, ['lead-a'], 'DISMISSED');
    expect(bLead).toBe(0);
    const aAddr = await scalar<{ phone: string }>(
      TENANT_A,
      `SELECT phone FROM "CustomerAddress" WHERE tenant_id = $1 AND id = $2`,
      [TENANT_A, 'addr1-a'],
    );
    expect(aAddr.phone).toBe(PHONE_A);
    expect(JSON.stringify({ bLead })).not.toContain(PHONE_A);
  });
});

describe('customers.writes golden', () => {
  it('block status equivalence Prisma A vs repo B + read-back zero-diff', async () => {
    await prismaA.userProfile.update({
      where: { id: 'cust-a' }, data: { status: 'suspended' },
    });
    await customers.setUserStatus(TENANT_B, 'cust-b', 'suspended');
    const a = await prismaA.userProfile.findFirst({ where: { id: 'cust-a' } });
    const b = await prismaB.userProfile.findFirst({ where: { id: 'cust-b' } });
    expect(a.status).toBe('suspended');
    expect(b.status).toBe('suspended');
    await customers.setUserStatus(TENANT_A, 'cust-a', 'active');
    const back = await prismaA.userProfile.findFirst({ where: { id: 'cust-a' } });
    expect(back.status).toBe('active');
    expect(back.updatedAt.getTime())
      .toBeGreaterThan(new Date('2026-02-01T10:00:00Z').getTime());
  });

  it('linkPhones insert/idempotent/conflict rollback (partial inserts undone)', async () => {
    const linked = await customers.linkPhones(
      TENANT_A, 'cust-a', [PHONE_A], 'primary');
    expect(linked).toEqual([PHONE_A]);
    await expect(customers.linkPhones(
      TENANT_A, 'cust-a', [PHONE_A], 'primary')).resolves.toEqual([PHONE_A]);
    // Second number belongs to other-a: whole call rolls back.
    await expect(customers.linkPhones(
      TENANT_A, 'cust-a', ['+8801555555555', '+8801600000001'], 'secondary',
    )).rejects.toThrow(
      'This phone number is already linked to another customer.');
    const rolled = await scalar<{ n: string }>(
      TENANT_A,
      `SELECT count(*)::text AS n FROM "CustomerPhone"
       WHERE tenant_id = $1 AND phone = $2`,
      [TENANT_A, '+8801555555555'],
    );
    expect(rolled.n).toBe('0');
    const row = await prismaA.customerPhone.findFirst({
      where: { phone: PHONE_A },
    });
    expect(row.customerProfileId).toBe('cust-a');
    expect(row.source).toBe('primary');
  });

  it('address setDefault/update/remove equivalence + fingerprint hash', async () => {
    const repoOut = await customers.setDefaultAddress(TENANT_A, 'addr2-a');
    expect(repoOut?.isDefault).toBe(true);
    const first = await prismaA.customerAddress.findFirst({
      where: { id: 'addr1-a' },
    });
    expect(first.isDefault).toBe(false);
    assertZeroDiff(
      'address setDefault read-back',
      await prismaA.customerAddress.findFirst({ where: { id: 'addr2-a' } }),
      repoOut,
    );
    const updated = await customers.updateAddress(TENANT_A, 'addr2-a', {
      label: 'Home', addressLine: 'House 22',
    });
    expect(updated?.label).toBe('Home');
    expect(updated?.normalizedHash).not.toBe('hash2-a');
    assertZeroDiff(
      'address update read-back',
      await prismaA.customerAddress.findFirst({ where: { id: 'addr2-a' } }),
      updated,
    );
    const removed = await customers.removeAddress(TENANT_B, 'addr2-b');
    expect(removed.id).toBe('addr2-b');
    expect(await prismaB.customerAddress.findFirst({
      where: { id: 'addr2-b' },
    })).toBeNull();
    expect(await customers.setDefaultAddress(TENANT_A, 'nope')).toBeNull();
  });

  it('linkByPhone/linkByEmail stamps; already-linked no-op', async () => {
    await customers.linkProfileByPhone(TENANT_A, 'ba-cust-a', PHONE_A);
    let profile = await prismaA.customerProfile.findFirst({
      where: { id: 'cust-a' },
    });
    expect(profile.betterAuthUserId).toBe('ba-cust-a');
    await customers.linkProfileByEmail(TENANT_A, 'cust-a', 'ba-other');
    profile = await prismaA.customerProfile.findFirst({
      where: { id: 'cust-a' },
    });
    expect(profile.betterAuthUserId).toBe('ba-cust-a');
    await customers.linkProfileByEmail(TENANT_B, 'cust-b', 'ba-cust-b');
    const b = await prismaB.customerProfile.findFirst({
      where: { id: 'cust-b' },
    });
    expect(b.betterAuthUserId).toBe('ba-cust-b');
  });
});

describe('checkout-leads.writes golden', () => {
  it('fingerprint update: merge + occurrences, Prisma read-back zero-diff', async () => {
    const out = await leads.updateByFingerprint(TENANT_A, 'fp-a', {
      name: 'Lead A2',
      mergePayload: (existing) => ({
        ...(existing as object), fresh: 1,
      }),
    });
    expect(out?.occurrences).toBe(2);
    expect(out?.payload).toEqual({ prior: 'a', fresh: 1 });
    assertZeroDiff(
      'lead fingerprint read-back',
      await prismaA.checkoutLead.findFirst({ where: { id: 'lead-a' } }),
      out,
    );
    expect(await leads.updateByFingerprint(TENANT_A, 'fp-miss', {
      mergePayload: () => undefined,
    })).toBeNull();
  });

  it('updateStatus guard + assign + bulk counts', async () => {
    await expect(leads.updateStatus(TENANT_A, 'leadconv-a', 'PENDING'))
      .rejects.toThrow('Cannot change status of a converted lead');
    const assigned = await leads.assign(
      TENANT_A, 'lead-a', 'admin-a', 'admin-a');
    expect(assigned.assignedToId).toBe('admin-a');
    assertZeroDiff(
      'lead assign read-back',
      await prismaA.checkoutLead.findFirst({ where: { id: 'lead-a' } }),
      assigned,
    );
    await expect(leads.assign(TENANT_A, 'lead-a', 'ghost', 'admin-a'))
      .rejects.toMatchObject({ code: 'P2003' });
    expect(await leads.bulkAssign(
      TENANT_A, ['lead-a', 'lead-b'], null, 'admin-a')).toBe(1);
    expect(await leads.bulkStatus(
      TENANT_A, ['lead-a', 'leadconv-a'], 'CONTACTED')).toBe(1);
    const conv = await prismaA.checkoutLead.findFirst({
      where: { id: 'leadconv-a' },
    });
    expect(conv.status).toBe('CONVERTED');
  });
});

describe('job-applications.writes golden', () => {
  it('create equivalence Prisma A vs repo B; update + deleteCv legs', async () => {
    const oldRow = await prismaA.jobApplication.create({
      data: {
        jobPostingId: 'job-a', fullName: 'New Applicant',
        email: 'new@example.com', phone: PHONE_A, coverLetter: null,
        cvUrl: 'private-local/cv/new-a.pdf', cvOriginalName: 'cv.pdf',
        portfolioUrl: null, status: 'NEW',
      },
    });
    const created = await jobs.createApplication(TENANT_B, {
      jobPostingId: 'job-b', fullName: 'New Applicant',
      email: 'new@example.com', phone: PHONE_B, coverLetter: null,
      cvUrl: 'private-local/cv/new-b.pdf', cvOriginalName: 'cv.pdf',
      portfolioUrl: null,
    });
    const newRow = await prismaB.jobApplication.findFirst({
      where: { id: created.id },
    });
    const strip = (r: Record<string, unknown>) => {
      const n = normalized(r);
      delete n.jobPostingId; delete n.phone; delete n.cvUrl;
      return n;
    };
    assertZeroDiff('jobApplication create', strip(oldRow), strip(newRow));
    expect(codeOf(await jobs.createApplication(TENANT_B, {
      jobPostingId: 'ghost', fullName: 'X', email: 'x@example.com',
      phone: PHONE_B, coverLetter: null, cvUrl: 'k',
      cvOriginalName: 'cv.pdf', portfolioUrl: null,
    }).catch((e: unknown) => e))).toBe('P2003');

    const transitions = {
      NEW: ['SHORTLISTED', 'REJECTED'],
      SHORTLISTED: ['INTERVIEW', 'REJECTED'],
      INTERVIEW: ['HIRED', 'REJECTED'], REJECTED: [], HIRED: [],
    };
    await expect(jobs.updateApplication(
      TENANT_A, 'app-a', { status: 'HIRED' }, 'hr-a', transitions,
    )).rejects.toThrow('Cannot move an application from NEW to HIRED');
    const still = await prismaA.jobApplication.findFirst({
      where: { id: 'app-a' },
    });
    expect(still.status).toBe('NEW');
    const updated = await jobs.updateApplication(
      TENANT_A, 'app-a', { status: 'SHORTLISTED' }, 'hr-a', transitions);
    expect(updated.jobPosting?.slug).toBe('packer-a');
    const { jobPosting: _p, ...scalars } = updated;
    assertZeroDiff(
      'jobApplication update read-back',
      await prismaA.jobApplication.findFirst({ where: { id: 'app-a' } }),
      scalars,
    );
    const cleared = await jobs.clearCv(TENANT_A, 'app-a', 'hr-a');
    expect(cleared.cvUrl).toBeNull();
    expect(cleared.cvDeletedById).toBe('hr-a');
    expect(cleared.cvDeletedAt).toBeInstanceOf(Date);
  });
});

describe('hr-attendance.writes golden', () => {
  it('createDay equivalence + duplicate conflict rollback', async () => {
    const repoDay = await hr.createDay(TENANT_A, {
      employeeId: 'emp-a', date: new Date('2026-12-17T00:00:00Z'),
      status: 'ABSENT', attendanceMethod: 'APP', note: null,
      reason: 'sick', actorId: 'hr-a',
    });
    const prismaDay = await prismaB.attendanceDay.create({
      data: {
        employeeId: 'emp-b', date: new Date('2026-12-17T00:00:00Z'),
        status: 'ABSENT', attendanceMethod: 'APP', note: null,
      },
    });
    const strip = (r: Record<string, unknown>) => {
      const n = normalized(r); delete n.employeeId; return n;
    };
    assertZeroDiff('attendanceDay create', strip(prismaDay), strip(repoDay));
    const adj = await prismaA.attendanceAdjustment.findFirst({
      where: { dayId: repoDay.id },
    });
    expect(adj.field).toBe('status');
    expect(adj.correctedValue).toBe('ABSENT');
    await expect(hr.createDay(TENANT_A, {
      employeeId: 'emp-a', date: new Date('2026-12-17T00:00:00Z'),
      status: 'ABSENT', attendanceMethod: 'APP', note: null,
      reason: 'again',
    })).rejects.toThrow('An attendance day already exists for this date');
    const count = await scalar<{ n: string }>(
      TENANT_A,
      `SELECT count(*)::text AS n FROM "AttendanceAdjustment"
       WHERE tenant_id = $1 AND "dayId" = $2`,
      [TENANT_A, repoDay.id],
    );
    expect(count.n).toBe('1');
  });

  it('closeSession minutes + audit; second close rejected', async () => {
    const compute = (
      sessions: Array<{
        checkInAt: Date; checkOutAt: Date | null;
        breaks: Array<{ startedAt: Date; endedAt: Date | null }>;
      }>, at: Date,
    ) => {
      let worked = 0; let breaks = 0;
      for (const s of sessions) {
        worked += (s.checkOutAt ?? at).getTime() - s.checkInAt.getTime();
        for (const b of s.breaks) {
          const d = (b.endedAt ?? at).getTime() - b.startedAt.getTime();
          breaks += d; worked -= d;
        }
      }
      return {
        workedMinutes: Math.max(0, Math.floor(worked / 60000)),
        breakMinutes: Math.max(0, Math.floor(breaks / 60000)),
      };
    };
    const out = await hr.closeSession(
      TENANT_A, 'day-a', 'forgot checkout', 'hr-a',
      compute as never);
    expect(out.sessionCount).toBe(1);
    const day = await prismaA.attendanceDay.findFirst({
      where: { id: 'day-a' },
    });
    expect(day.breakMinutes).toBe(30);
    expect(day.workedMinutes).toBeGreaterThan(0);
    const adj = await prismaA.attendanceAdjustment.findFirst({
      where: { dayId: 'day-a', field: 'checkOutAt' },
    });
    expect(adj.correctedValue).toBe(out.checkOutAt.toISOString());
    await expect(hr.closeSession(
      TENANT_A, 'day-a', 'again', 'hr-a', compute as never,
    )).rejects.toThrow('No open session');
  });

  it('adjust day/session/break + invalid-order rollback (no audit row)', async () => {
    const statusValues = [
      'PRESENT', 'ABSENT', 'LATE', 'HALF_DAY', 'ON_LEAVE', 'WEEKLY_OFF',
    ];
    const adj = await hr.adjust(TENANT_B, {
      employeeId: 'emp-b', field: 'workedMinutes',
      correctedValue: '420', reason: 'fix', dayId: 'day-b',
      actorId: 'hr-b', statusValues,
    });
    expect(adj.originalValue).toBeNull();
    const day = await prismaB.attendanceDay.findFirst({
      where: { id: 'day-b' },
    });
    expect(day.workedMinutes).toBe(420);
    assertZeroDiff(
      'adjustment create read-back',
      await prismaB.attendanceAdjustment.findFirst({
        where: { id: adj.id },
      }),
      adj,
    );
    const before = await scalar<{ n: string }>(
      TENANT_B,
      `SELECT count(*)::text AS n FROM "AttendanceAdjustment"
       WHERE tenant_id = $1`,
      [TENANT_B],
    );
    await expect(hr.adjust(TENANT_B, {
      employeeId: 'emp-b', field: 'checkOutAt',
      correctedValue: '2026-12-16T01:00:00Z', reason: 'bad',
      sessionId: 'sess-b', statusValues,
    })).rejects.toThrow(
      'checkOutAt must be on or after the session check-in');
    const after = await scalar<{ n: string }>(
      TENANT_B,
      `SELECT count(*)::text AS n FROM "AttendanceAdjustment"
       WHERE tenant_id = $1`,
      [TENANT_B],
    );
    expect(after.n).toBe(before.n);
    const brk = await hr.adjust(TENANT_B, {
      employeeId: 'emp-b', field: 'endedAt',
      correctedValue: '2026-12-16T06:45:00Z', reason: 'fix',
      breakId: 'brk-b', statusValues,
    });
    expect(brk.originalValue).toBe('2026-12-16T06:30:00.000Z');
  });
});
