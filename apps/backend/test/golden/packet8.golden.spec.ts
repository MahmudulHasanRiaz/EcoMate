import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { CustomersDrizzleRepository } from '../../src/customers/customers-drizzle.repository';
import type { CustomerSearchPlan } from '../../src/customers/customers-drizzle.repository';
import { MediaDrizzleRepository } from '../../src/media/media-drizzle.repository';
import type { MediaListQuery } from '../../src/media/media-drizzle.repository';
import { normalizeFolder } from '../../src/media/media-folders';
import { HrAttendanceDrizzleRepository } from '../../src/hr-attendance/hr-attendance-drizzle.repository';
import type { AttendanceDayFilter } from '../../src/hr-attendance/hr-attendance-drizzle.repository';
import { CheckoutLeadsDrizzleRepository } from '../../src/checkout-leads/checkout-leads-drizzle.repository';
import type { FindAllParams } from '../../src/checkout-leads/checkout-leads-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet-8 batches (PLAN-v3
 * §5/§3, DEC-22): customers (findAll list closure +
 * findOneProfile header only — money/order aggregates stay Prisma,
 * not covered here), media (findAll/findOne), hr-attendance
 * (findAll days + listAdjustments), checkout-leads
 * (findAll/findOne/getSummary).
 *
 * New path = the real Drizzle repositories on DatabaseService
 * .withTenant (explicit tenant_id predicate + RLS). Old-shape =
 * parameterized SQL on a raw pg client with the tenant GUC set
 * tx-locally by hand and NO explicit tenant predicate anywhere —
 * what Prisma effectively executes under RLS alone — mapped in JS
 * to the Prisma/service result shape (address collapse,
 * linkedPhones attach, _count, DATE -> UTC-midnight Date, JSONB
 * passthrough). Canonical-JSON zero-diff required every case.
 *
 * !!! KNOWN REPO BUG this corpus is built to catch, not mask:
 * customers + checkout-leads repositories query FROM/JOIN
 * "UserProfile", but prisma/schema.prisma maps UserProfile with
 * @@map("User") — the production table is "User" (tasks/employees
 * repositories already use "User"). This DDL mirrors production
 * ("User"), so those two repositories fail here with
 * relation "UserProfile" does not exist until their SQL is fixed
 * to "User"; media + hr-attendance are unaffected. Do NOT rename
 * the table in this file to make it pass — that would fabricate a
 * schema production does not have and hide a flag-on breakage.
 *
 * All fourteen tables are tenant tables: FORCE RLS +
 * tenant_isolation policy + guard trigger; no-GUC raw reads see
 * 0 rows. There is no global table in this packet. FK constraints
 * are deliberately omitted (packet6/7 precedent) so corrupt
 * cross-tenant references can exist; column types/defaults/
 * uniques/PKs/enums mirror prisma/schema.prisma models UserProfile
 * (@@map "User"), Address, CustomerPhone, Media, MediaAttachment,
 * Employee, Department, Designation, AttendanceDay,
 * AttendanceSession, AttendanceBreak, AttendanceAdjustment,
 * CheckoutLead; RLS/guard posture mirrors packet7 / the
 * 0002_rls_and_tenant_guards migration. "Order" is truncated to
 * the columns the leads closure reads (tenant_id/id/displayId):
 * its money columns are never read here (DEC-13) and seeding the
 * full model would prove nothing about this closure. UserProfile
 * pg_trgm GIN indexes omitted (extension indexes, no read
 * semantics).
 *
 * Deliberate deviations, both sides equally (repositories'
 * stabilisations inside previously-unspecified Prisma order):
 * id tiebreakers on every list, take-1 default address
 * (createdAt,id DESC), linkedPhones (createdAt,id ASC), media
 * attachments (createdAt,id ASC), attendance sessions
 * (checkInAt,id ASC) + breaks (startedAt,id ASC). Media
 * folder/category/mime prefixes use literal starts_with() on both
 * sides: Prisma's LIKE-based startsWith would wildcard-match a
 * sibling folder containing '_' (seeded my_folder vs myXfolder) —
 * the repository header pins literal semantics as the intended
 * deviation, so old-shape encodes the literal form, not the LIKE
 * bug. Search ILIKE/LIKE escaping is literal on both sides.
 *
 * Seeds: two tenants with overlapping usernames/emails/phones,
 * employee/department/designation codes, media filenames/folders,
 * lead displayIds/phones, order displayIds; nulls on every
 * nullable column the repositories emit (incl. SQL NULL vs JSON
 * 'null' on Media.derivativeManifest and CheckoutLead.items);
 * createdAt/lastSeenAt/adjustedAt/date/checkInAt/startedAt ties;
 * ILIKE metacharacters (%, _, \) in customer name, media
 * filename, lead name; Bangla text; org-member exclusion incl.
 * NULL betterAuthUserId; exact phone variants + partial digits
 * via primary and linked numbers; media type/attached/folder/
 * category matrix; attendance DATE bounds + department EXISTS;
 * lead unknown status (summary-excluded); corrupt cross-tenant
 * references in every module (address/linked-phone/media-
 * attachment/session/break/employee/department/designation/
 * lead assignee+convertedBy+convertedOrder) that neither path
 * may resolve or leak.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';

const TENANT_TABLES = [
  'User', 'Address', 'CustomerPhone', 'Media', 'MediaAttachment',
  'Employee', 'Department', 'Designation', 'AttendanceDay',
  'AttendanceSession', 'AttendanceBreak', 'AttendanceAdjustment',
  'CheckoutLead', 'Order',
];

const TENANT_COL =
  `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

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

CREATE TYPE "UserStatus" AS ENUM ('active', 'inactive', 'invited', 'suspended');
CREATE TYPE "EmploymentType" AS ENUM ('full_time', 'part_time', 'contract', 'internship');
CREATE TYPE "EmployeeStatus" AS ENUM ('active', 'inactive', 'terminated', 'resigned', 'on_leave', 'suspended');
CREATE TYPE "EmployeeGender" AS ENUM ('MALE', 'FEMALE', 'OTHER');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP', 'MACHINE', 'NONE');
CREATE TYPE "MediaProcessingStatus" AS ENUM ('UPLOADED', 'PROCESSING', 'READY', 'FAILED');
CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT', 'ABSENT', 'LATE', 'HALF_DAY', 'ON_LEAVE', 'WEEKLY_OFF');
CREATE TYPE "AttendanceSessionSource" AS ENUM ('APP', 'MACHINE', 'ADMIN');

CREATE TABLE "User" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL,
    "username" TEXT NOT NULL, "email" TEXT NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "betterAuthUserId" TEXT,
    "status" "UserStatus" NOT NULL DEFAULT 'active',
    "moduleAccess" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "User_tenant_id_username_key" ON "User"("tenant_id", "username");
CREATE UNIQUE INDEX "User_tenant_id_email_key" ON "User"("tenant_id", "email");
CREATE UNIQUE INDEX "User_tenant_id_betterAuthUserId_key" ON "User"("tenant_id", "betterAuthUserId");

CREATE TABLE "Address" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "userId" TEXT, "label" TEXT NOT NULL,
    "fullName" TEXT NOT NULL, "phoneNumber" TEXT NOT NULL,
    "street" TEXT NOT NULL, "city" TEXT NOT NULL, "state" TEXT,
    "zipCode" TEXT, "country" TEXT NOT NULL DEFAULT 'Bangladesh',
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL, "customerProfileId" TEXT,
    CONSTRAINT "Address_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Address_tenant_id_userId_idx" ON "Address"("tenant_id", "userId");

CREATE TABLE "CustomerPhone" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "customerProfileId" TEXT NOT NULL,
    "phone" TEXT NOT NULL, "source" TEXT NOT NULL DEFAULT 'secondary',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CustomerPhone_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CustomerPhone_tenant_id_phone_key" ON "CustomerPhone"("tenant_id", "phone");

CREATE TABLE "Media" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "filename" TEXT NOT NULL, "url" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL, "size" INTEGER NOT NULL,
    "hash" TEXT, "alt" TEXT, "width" INTEGER, "height" INTEGER,
    "sourceUrl" TEXT, "uploadedBy" TEXT,
    "processingStatus" "MediaProcessingStatus" NOT NULL DEFAULT 'UPLOADED',
    "processingError" TEXT, "derivativeManifest" JSONB,
    "blurUrl" TEXT, "folder" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Media_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MediaAttachment" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "mediaId" TEXT NOT NULL,
    "entityType" TEXT NOT NULL, "entityId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MediaAttachment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MediaAttachment_mediaId_entityType_entityId_key"
  ON "MediaAttachment"("mediaId", "entityType", "entityId");

CREATE TABLE "Department" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
    "description" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Department_tenant_id_name_key" ON "Department"("tenant_id", "name");
CREATE UNIQUE INDEX "Department_tenant_id_slug_key" ON "Department"("tenant_id", "slug");

CREATE TABLE "Designation" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
    "level" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Designation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Designation_tenant_id_name_key" ON "Designation"("tenant_id", "name");
CREATE UNIQUE INDEX "Designation_tenant_id_slug_key" ON "Designation"("tenant_id", "slug");

CREATE TABLE "Employee" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "betterAuthUserId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL, "departmentId" TEXT,
    "designationId" TEXT, "accessPresetId" TEXT, "reportingToId" TEXT,
    "employmentType" "EmploymentType" NOT NULL DEFAULT 'full_time',
    "status" "EmployeeStatus" NOT NULL DEFAULT 'active',
    "joiningDate" TIMESTAMP(3) NOT NULL, "exitDate" TIMESTAMP(3),
    "salary" DECIMAL(10,2), "bankAccountNo" TEXT, "bankName" TEXT,
    "profilePictureUrl" TEXT, "notes" TEXT,
    "dateOfBirth" TIMESTAMP(3), "gender" "EmployeeGender",
    "nationality" TEXT, "nidNumber" TEXT, "presentAddress" TEXT,
    "permanentAddress" TEXT, "emergencyContactName" TEXT,
    "emergencyContactPhone" TEXT, "emergencyContactRelation" TEXT,
    "confirmationDate" TIMESTAMP(3), "exitReason" TEXT,
    "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Employee_tenant_id_employeeId_key" ON "Employee"("tenant_id", "employeeId");
CREATE UNIQUE INDEX "Employee_tenant_id_betterAuthUserId_key" ON "Employee"("tenant_id", "betterAuthUserId");

CREATE TABLE "AttendanceDay" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
    "date" DATE NOT NULL, "status" "AttendanceStatus" NOT NULL,
    "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
    "workedMinutes" INTEGER, "breakMinutes" INTEGER,
    "scheduledMinutes" INTEGER, "overtimeMinutes" INTEGER,
    "lateMinutes" INTEGER, "earlyLeaveMinutes" INTEGER,
    "outsideShift" BOOLEAN NOT NULL DEFAULT false, "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AttendanceDay_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AttendanceDay_employeeId_date_key"
  ON "AttendanceDay"("employeeId", "date");

CREATE TABLE "AttendanceSession" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "dayId" TEXT NOT NULL,
    "source" "AttendanceSessionSource" NOT NULL DEFAULT 'APP',
    "deviceId" TEXT, "checkInAt" TIMESTAMP(3) NOT NULL,
    "checkOutAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AttendanceSession_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AttendanceBreak" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "sessionId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL, "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AttendanceBreak_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AttendanceAdjustment" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL, "dayId" TEXT,
    "field" TEXT NOT NULL, "originalValue" TEXT, "correctedValue" TEXT,
    "reason" TEXT NOT NULL, "adjustedById" TEXT,
    "adjustedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AttendanceAdjustment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CheckoutLead" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "displayId" TEXT, "phone" TEXT, "name" TEXT,
    "email" TEXT, "address" JSONB, "items" JSONB, "payload" JSONB,
    "paymentMethod" TEXT, "status" TEXT NOT NULL DEFAULT 'PENDING',
    "fingerprint" TEXT, "ctxId" TEXT,
    "occurrences" INTEGER NOT NULL DEFAULT 1,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "assignedToId" TEXT, "assignedById" TEXT,
    "assignedAt" TIMESTAMP(3), "convertedAt" TIMESTAMP(3),
    "convertedById" TEXT, "convertedOrderId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CheckoutLead_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CheckoutLead_tenant_id_displayId_key"
  ON "CheckoutLead"("tenant_id", "displayId");

-- Truncated to the leads closure's read columns (see header).
CREATE TABLE "Order" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "displayId" TEXT NOT NULL,
    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Order_tenant_id_displayId_key" ON "Order"("tenant_id", "displayId");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'User','Address','CustomerPhone','Media','MediaAttachment',
    'Employee','Department','Designation','AttendanceDay',
    'AttendanceSession','AttendanceBreak','AttendanceAdjustment',
    'CheckoutLead','Order'
  ] LOOP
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
let oldPool: Pool;
let customers: CustomersDrizzleRepository;
let media: MediaDrizzleRepository;
let attendance: HrAttendanceDrizzleRepository;
let leads: CheckoutLeadsDrizzleRepository;

function serviceConfig(connectionString: string, poolMax = 4): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet8',
  };
}

type SeedRow = Record<string, unknown>;

/** Insert seed rows through withTenant, omitting tenant_id (GUC default + guard stamp it). */
async function seed(tenantId: string, table: string, rows: SeedRow[]): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

const T = (d: string) => `${d}T10:00:00.000Z`;
/** JSONB seed value: stringified so pg/PG parse it as JSON, not a PG array. */
const J = (v: unknown) => JSON.stringify(v);

async function seedAll(): Promise<void> {
  // --- users/customers (a-003 org member, a-002 NULL bau legacy,
  // a-004 ILIKE metachars, createdAt tie a-002/a-004; same
  // username/email/phone in B, B-002 carries the member bau) ---
  const userBase = { emailVerified: false, moduleAccess: [] as string[] };
  await seed(TENANT_A, 'User', [
    { ...userBase, id: 'cust-a-001', firstName: 'রহিম', lastName: 'উদ্দিন', username: 'rahim', email: 'rahim@example.test', phoneNumber: '+8801711111111', emailVerified: true, betterAuthUserId: 'bau-cust-1', status: 'active', createdAt: T('2026-02-01'), updatedAt: T('2026-02-02') },
    { ...userBase, id: 'cust-a-002', firstName: 'Karim', lastName: 'Hasan', username: 'karim', email: 'karim@example.test', phoneNumber: '+8801722222222', betterAuthUserId: null, status: 'invited', createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    { ...userBase, id: 'cust-a-003', firstName: 'Member', lastName: 'Mia', username: 'membermia', email: 'mia@example.test', phoneNumber: '+8801733333333', betterAuthUserId: 'bau-member-1', status: 'active', moduleAccess: ['orders'], createdAt: T('2026-02-04'), updatedAt: T('2026-02-04') },
    { ...userBase, id: 'cust-a-004', firstName: 'Fix 100%_x', lastName: 'Back\\Slash', username: 'fixer', email: 'fix@example.test', phoneNumber: '01744444444', betterAuthUserId: 'bau-cust-4', status: 'active', createdAt: T('2026-02-03'), updatedAt: T('2026-02-05') },
    { ...userBase, id: 'cust-a-005', firstName: 'Suspended', lastName: 'Sue', username: 'sue', email: 'sue@example.test', phoneNumber: '+8801755555555', betterAuthUserId: 'bau-cust-5', status: 'suspended', createdAt: T('2026-02-05'), updatedAt: T('2026-02-05') },
  ]);
  await seed(TENANT_B, 'User', [
    { ...userBase, id: 'user-b-001', firstName: 'B Rahim', lastName: 'উদ্দিন', username: 'rahim', email: 'rahim@example.test', phoneNumber: '+8801711111111', emailVerified: true, betterAuthUserId: 'bau-b-1', status: 'active', createdAt: T('2026-02-01'), updatedAt: T('2026-02-02') },
    { ...userBase, id: 'user-b-002', firstName: 'B Member', lastName: 'Mia', username: 'membermia', email: 'mia@example.test', phoneNumber: '+8801733333333', betterAuthUserId: 'bau-member-1', status: 'active', createdAt: T('2026-02-04'), updatedAt: T('2026-02-04') },
  ]);

  // --- addresses (two defaults tie for cust-a-001 -> id DESC pick
  // addr-a-002 street/city only; newer non-default ignored;
  // cust-a-005 empty-string state dropped by collapse; corrupt
  // A row for B's user, corrupt B row for A's customer) ---
  const addrNulls = { state: null, zipCode: null, customerProfileId: null };
  await seed(TENANT_A, 'Address', [
    { ...addrNulls, id: 'addr-a-001', userId: 'cust-a-001', label: 'Home', fullName: 'রহিম উদ্দিন', phoneNumber: '+8801711111111', street: 'বাসা ১', city: 'ঢাকা', state: 'Dhaka Division', zipCode: '1212', country: 'Bangladesh', isDefault: true, createdAt: T('2026-01-20'), updatedAt: T('2026-01-20') },
    { ...addrNulls, id: 'addr-a-002', userId: 'cust-a-001', label: 'Office', fullName: 'রহিম উদ্দিন', phoneNumber: '+8801711111111', street: 'House 9', city: 'Chattogram', country: 'Bangladesh', isDefault: true, createdAt: T('2026-01-20'), updatedAt: T('2026-01-21') },
    { ...addrNulls, id: 'addr-a-003', userId: 'cust-a-001', label: 'Village', fullName: 'রহিম উদ্দিন', phoneNumber: '+8801711111111', street: 'গ্রাম পোস্ট', city: 'কুমিল্লা', zipCode: '3500', country: 'Bangladesh', isDefault: false, createdAt: T('2026-01-25'), updatedAt: T('2026-01-25') },
    { ...addrNulls, id: 'addr-a-004', userId: 'cust-a-002', label: 'Home', fullName: 'Karim Hasan', phoneNumber: '+8801722222222', street: 'Road 2', city: 'Khulna', state: 'Khulna Division', zipCode: '9100', country: 'Bangladesh', isDefault: true, customerProfileId: 'cp-a-9', createdAt: T('2026-01-22'), updatedAt: T('2026-01-22') },
    { ...addrNulls, id: 'addr-a-005', userId: 'cust-a-005', label: 'Home', fullName: 'Suspended Sue', phoneNumber: '+8801755555555', street: 'Lane 5', city: 'Sylhet', state: '', country: 'Bangladesh', isDefault: true, createdAt: T('2026-01-23'), updatedAt: T('2026-01-23') },
    // Corrupt: tenant A row carrying tenant B's userId.
    { ...addrNulls, id: 'addr-a-006', userId: 'user-b-001', label: 'Corrupt', fullName: 'Corrupt Row', phoneNumber: '+8801700000000', street: 'Corrupt Street', city: 'Corrupt City', country: 'Bangladesh', isDefault: true, createdAt: T('2026-01-28'), updatedAt: T('2026-01-28') },
  ]);
  await seed(TENANT_B, 'Address', [
    { ...addrNulls, id: 'addr-b-001', userId: 'user-b-001', label: 'Home', fullName: 'B Rahim', phoneNumber: '+8801711111111', street: 'বাসা ১', city: 'ঢাকা', country: 'Bangladesh', isDefault: true, createdAt: T('2026-01-20'), updatedAt: T('2026-01-20') },
    // Corrupt: tenant B default for tenant A's customer, newest of all.
    { ...addrNulls, id: 'addr-b-002', userId: 'cust-a-001', label: 'Corrupt', fullName: 'Corrupt Row', phoneNumber: '+8801700000000', street: 'B Street', city: 'B City', country: 'Bangladesh', isDefault: true, createdAt: T('2026-01-29'), updatedAt: T('2026-01-29') },
  ]);

  // --- linked phones (createdAt tie cp-a-001/002, earlier cp-a-003
  // first; corrupt B link for A's customer) ---
  await seed(TENANT_A, 'CustomerPhone', [
    { id: 'cp-a-001', customerProfileId: 'cust-a-001', phone: '+8801799999999', source: 'secondary', createdAt: T('2026-01-10') },
    { id: 'cp-a-002', customerProfileId: 'cust-a-001', phone: '01888888888', source: 'secondary', createdAt: T('2026-01-10') },
    { id: 'cp-a-003', customerProfileId: 'cust-a-001', phone: '01977777777', source: 'primary', createdAt: T('2026-01-09') },
    { id: 'cp-a-004', customerProfileId: 'cust-a-004', phone: '+8801766666666', source: 'secondary', createdAt: T('2026-01-11') },
  ]);
  await seed(TENANT_B, 'CustomerPhone', [
    { id: 'cp-b-001', customerProfileId: 'user-b-001', phone: '+8801799999999', source: 'secondary', createdAt: T('2026-01-10') },
    // Corrupt: tenant B link pointing at tenant A's customer.
    { id: 'cp-b-002', customerProfileId: 'cust-a-001', phone: '+8801700000001', source: 'secondary', createdAt: T('2026-01-12') },
  ]);

  // --- media (createdAt tie m-a-002/003; SQL NULL vs JSON 'null'
  // manifest; underscore folder + wildcard sibling; root folder;
  // same filename/folder in B) ---
  const mediaNulls = {
    hash: null, alt: null, width: null, height: null, sourceUrl: null,
    uploadedBy: null, processingError: null, derivativeManifest: null,
    blurUrl: null,
  };
  await seed(TENANT_A, 'Media', [
    { ...mediaNulls, id: 'm-a-001', filename: 'ঈদ banner.png', url: 'https://cdn.example.test/a1.png', mimeType: 'image/png', size: 12345, hash: 'hash-a1', alt: 'ঈদ ব্যানার', width: 800, height: 600, sourceUrl: 'https://src.example.test/a1.png', uploadedBy: 'cust-a-001', processingStatus: 'READY', derivativeManifest: J({ derivatives: [{ w: 400 }, { w: 800 }] }), blurUrl: 'https://cdn.example.test/a1-blur.png', folder: 'products/summer-sale', createdAt: T('2026-02-05'), updatedAt: T('2026-02-06') },
    { ...mediaNulls, id: 'm-a-002', filename: 'photo_100%.jpg', url: 'https://cdn.example.test/a2.jpg', mimeType: 'image/jpeg', size: 2222, processingStatus: 'UPLOADED', folder: 'products', createdAt: T('2026-02-04'), updatedAt: T('2026-02-04') },
    { ...mediaNulls, id: 'm-a-003', filename: 'clip.mp4', url: 'https://cdn.example.test/a3.mp4', mimeType: 'video/mp4', size: 99999, uploadedBy: 'cust-a-002', processingStatus: 'PROCESSING', processingError: 'transcoding', derivativeManifest: 'null', folder: 'inbox/voice', createdAt: T('2026-02-04'), updatedAt: T('2026-02-04') },
    { ...mediaNulls, id: 'm-a-004', filename: 'voice.ogg', url: 'https://cdn.example.test/a4.ogg', mimeType: 'audio/ogg', size: 3333, processingStatus: 'FAILED', processingError: 'decode failed', derivativeManifest: J({ attempts: 2 }), folder: 'inbox', createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    { ...mediaNulls, id: 'm-a-005', filename: 'doc\\final.pdf', url: 'https://cdn.example.test/a5.pdf', mimeType: 'application/pdf', size: 4444, processingStatus: 'READY', folder: '', createdAt: T('2026-02-02'), updatedAt: T('2026-02-02') },
    { ...mediaNulls, id: 'm-a-006', filename: 'logo.svg', url: 'https://cdn.example.test/a6.svg', mimeType: 'image/svg+xml', size: 1111, alt: 'Logo', width: 200, height: 80, processingStatus: 'READY', folder: 'branding', createdAt: T('2026-02-01'), updatedAt: T('2026-02-01') },
    { ...mediaNulls, id: 'm-a-007', filename: 'custom.png', url: 'https://cdn.example.test/a7.png', mimeType: 'image/png', size: 7777, processingStatus: 'READY', folder: 'my_folder', createdAt: T('2026-01-31'), updatedAt: T('2026-01-31') },
    { ...mediaNulls, id: 'm-a-008', filename: 'sibling.png', url: 'https://cdn.example.test/a8.png', mimeType: 'image/png', size: 8888, processingStatus: 'READY', folder: 'myXfolder', createdAt: T('2026-01-30'), updatedAt: T('2026-01-30') },
    { ...mediaNulls, id: 'm-a-009', filename: 'nested.png', url: 'https://cdn.example.test/a9.png', mimeType: 'image/png', size: 9999, processingStatus: 'READY', folder: 'my_folder/sub', createdAt: T('2026-01-29'), updatedAt: T('2026-01-29') },
    // LIKE 'my_folder/%' would wildcard-match this sibling subtree.
    { ...mediaNulls, id: 'm-a-010', filename: 'nested-sibling.png', url: 'https://cdn.example.test/a10.png', mimeType: 'image/png', size: 1010, processingStatus: 'READY', folder: 'myXfolder/sub', createdAt: T('2026-01-28'), updatedAt: T('2026-01-28') },
  ]);
  await seed(TENANT_B, 'Media', [
    { ...mediaNulls, id: 'm-b-001', filename: 'ঈদ banner.png', url: 'https://cdn.example.test/b1.png', mimeType: 'image/png', size: 12345, processingStatus: 'READY', folder: 'products/summer-sale', createdAt: T('2026-02-05'), updatedAt: T('2026-02-05') },
  ]);
  await seed(TENANT_A, 'MediaAttachment', [
    { id: 'att-a-001', mediaId: 'm-a-001', entityType: 'product', entityId: 'prod-1', createdAt: T('2026-02-05') },
    { id: 'att-a-002', mediaId: 'm-a-001', entityType: 'category', entityId: 'cat-1', createdAt: T('2026-02-05') },
    { id: 'att-a-003', mediaId: 'm-a-002', entityType: 'product', entityId: 'prod-2', createdAt: T('2026-02-04') },
    // Corrupt: tenant A attachment on tenant B's media.
    { id: 'att-a-004', mediaId: 'm-b-001', entityType: 'product', entityId: 'prod-corrupt', createdAt: T('2026-02-05') },
  ]);
  await seed(TENANT_B, 'MediaAttachment', [
    { id: 'att-b-001', mediaId: 'm-b-001', entityType: 'product', entityId: 'prod-1', createdAt: T('2026-02-05') },
    // Corrupt: tenant B attachment on tenant A's media.
    { id: 'att-b-002', mediaId: 'm-a-001', entityType: 'product', entityId: 'prod-b-corrupt', createdAt: T('2026-02-05') },
  ]);

  // --- departments/designations/employees (same name/slug/code in
  // B; emp-a-004 corrupt department/designation -> B) ---
  await seed(TENANT_A, 'Department', [
    { id: 'dep-a-001', name: 'Sales', slug: 'sales', description: 'বিক্রয় দল', isActive: true, createdAt: T('2026-01-05'), updatedAt: T('2026-01-05') },
    { id: 'dep-a-002', name: 'ঢাকা Ops', slug: 'dhaka-ops', description: null, isActive: true, createdAt: T('2026-01-05'), updatedAt: T('2026-01-05') },
  ]);
  await seed(TENANT_B, 'Department', [
    { id: 'dep-b-001', name: 'Sales', slug: 'sales', description: 'B sales', isActive: true, createdAt: T('2026-01-05'), updatedAt: T('2026-01-05') },
  ]);
  await seed(TENANT_A, 'Designation', [
    { id: 'des-a-001', name: 'Manager', slug: 'manager', level: 5, isActive: true, createdAt: T('2026-01-05'), updatedAt: T('2026-01-05') },
  ]);
  await seed(TENANT_B, 'Designation', [
    { id: 'des-b-001', name: 'Manager', slug: 'manager', level: 5, isActive: true, createdAt: T('2026-01-05'), updatedAt: T('2026-01-05') },
  ]);
  const empBase = {
    departmentId: null, designationId: null, accessPresetId: null,
    reportingToId: null, exitDate: null, salary: null,
    bankAccountNo: null, bankName: null, profilePictureUrl: null,
    notes: null, dateOfBirth: null, gender: null, nationality: null,
    nidNumber: null, presentAddress: null, permanentAddress: null,
    emergencyContactName: null, emergencyContactPhone: null,
    emergencyContactRelation: null, confirmationDate: null,
    exitReason: null,
  };
  await seed(TENANT_A, 'Employee', [
    { ...empBase, id: 'emp-a-001', betterAuthUserId: 'bau-emp-1', employeeId: 'EMP-001', departmentId: 'dep-a-001', designationId: 'des-a-001', employmentType: 'full_time', status: 'active', joiningDate: T('2025-06-01'), salary: '50000.50', gender: 'MALE', attendanceMethod: 'APP', createdAt: T('2026-01-05'), updatedAt: T('2026-01-06') },
    { ...empBase, id: 'emp-a-002', betterAuthUserId: 'bau-emp-2', employeeId: 'EMP-002', employmentType: 'part_time', status: 'on_leave', joiningDate: T('2025-07-01'), attendanceMethod: 'MACHINE', createdAt: T('2026-01-05'), updatedAt: T('2026-01-06') },
    { ...empBase, id: 'emp-a-003', betterAuthUserId: 'bau-emp-3', employeeId: 'EMP-003', departmentId: 'dep-a-002', employmentType: 'contract', status: 'inactive', joiningDate: T('2025-08-01'), attendanceMethod: 'APP', createdAt: T('2026-01-05'), updatedAt: T('2026-01-06') },
    // Corrupt: tenant A employee pointing at B's department/designation.
    { ...empBase, id: 'emp-a-004', betterAuthUserId: 'bau-emp-4', employeeId: 'EMP-004', departmentId: 'dep-b-001', designationId: 'des-b-001', employmentType: 'full_time', status: 'active', joiningDate: T('2025-09-01'), attendanceMethod: 'NONE', createdAt: T('2026-01-05'), updatedAt: T('2026-01-06') },
  ]);
  await seed(TENANT_B, 'Employee', [
    { ...empBase, id: 'emp-b-001', betterAuthUserId: 'bau-emp-b1', employeeId: 'EMP-001', departmentId: 'dep-b-001', designationId: 'des-b-001', employmentType: 'full_time', status: 'active', joiningDate: T('2025-06-01'), attendanceMethod: 'APP', createdAt: T('2026-01-05'), updatedAt: T('2026-01-06') },
  ]);

  // --- attendance days (date tie day-a-001/002; null minutes;
  // corrupt day-a-005 employee -> B; same date/employee code in B) ---
  const dayNulls = {
    workedMinutes: null, breakMinutes: null, scheduledMinutes: null,
    overtimeMinutes: null, lateMinutes: null, earlyLeaveMinutes: null,
    note: null,
  };
  await seed(TENANT_A, 'AttendanceDay', [
    { ...dayNulls, id: 'day-a-001', employeeId: 'emp-a-001', date: '2026-02-03', status: 'PRESENT', attendanceMethod: 'APP', workedMinutes: 480, breakMinutes: 60, scheduledMinutes: 420, overtimeMinutes: 60, lateMinutes: 0, earlyLeaveMinutes: 0, outsideShift: false, note: 'ঈদ শিফট', createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    { ...dayNulls, id: 'day-a-002', employeeId: 'emp-a-002', date: '2026-02-03', status: 'LATE', attendanceMethod: 'MACHINE', workedMinutes: 400, breakMinutes: 30, scheduledMinutes: 420, lateMinutes: 25, outsideShift: false, createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    { ...dayNulls, id: 'day-a-003', employeeId: 'emp-a-001', date: '2026-02-02', status: 'ABSENT', attendanceMethod: 'NONE', outsideShift: false, createdAt: T('2026-02-02'), updatedAt: T('2026-02-02') },
    { ...dayNulls, id: 'day-a-004', employeeId: 'emp-a-003', date: '2026-02-04', status: 'HALF_DAY', attendanceMethod: 'APP', workedMinutes: 210, scheduledMinutes: 420, earlyLeaveMinutes: 180, outsideShift: true, note: 'Outside shift', createdAt: T('2026-02-04'), updatedAt: T('2026-02-04') },
    // Corrupt: tenant A day for tenant B's employee.
    { ...dayNulls, id: 'day-a-005', employeeId: 'emp-b-001', date: '2026-02-05', status: 'PRESENT', attendanceMethod: 'APP', workedMinutes: 480, outsideShift: false, createdAt: T('2026-02-05'), updatedAt: T('2026-02-05') },
    { ...dayNulls, id: 'day-a-006', employeeId: 'emp-a-004', date: '2026-02-01', status: 'WEEKLY_OFF', attendanceMethod: 'NONE', outsideShift: false, createdAt: T('2026-02-01'), updatedAt: T('2026-02-01') },
    { ...dayNulls, id: 'day-a-007', employeeId: 'emp-a-002', date: '2026-01-31', status: 'ON_LEAVE', attendanceMethod: 'NONE', outsideShift: false, note: 'Approved leave', createdAt: T('2026-01-31'), updatedAt: T('2026-01-31') },
  ]);
  await seed(TENANT_B, 'AttendanceDay', [
    { ...dayNulls, id: 'day-b-001', employeeId: 'emp-b-001', date: '2026-02-03', status: 'PRESENT', attendanceMethod: 'APP', workedMinutes: 470, breakMinutes: 60, scheduledMinutes: 420, overtimeMinutes: 50, lateMinutes: 0, earlyLeaveMinutes: 0, outsideShift: false, createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
  ]);

  // --- sessions/breaks (checkInAt tie ses-a-001/002, startedAt
  // tie brk-a-001/002, open session/break nulls, corrupt
  // cross-tenant session + break both directions) ---
  await seed(TENANT_A, 'AttendanceSession', [
    { id: 'ses-a-001', dayId: 'day-a-001', source: 'APP', deviceId: null, checkInAt: '2026-02-03T03:00:00.000Z', checkOutAt: '2026-02-03T11:00:00.000Z', createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    { id: 'ses-a-002', dayId: 'day-a-001', source: 'MACHINE', deviceId: 'dev-1', checkInAt: '2026-02-03T03:00:00.000Z', checkOutAt: null, createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    { id: 'ses-a-003', dayId: 'day-a-002', source: 'ADMIN', deviceId: null, checkInAt: '2026-02-03T03:25:00.000Z', checkOutAt: null, createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    // Corrupt: tenant A session on tenant B's day.
    { id: 'ses-a-004', dayId: 'day-b-001', source: 'APP', deviceId: null, checkInAt: '2026-02-03T02:00:00.000Z', checkOutAt: null, createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
  ]);
  await seed(TENANT_B, 'AttendanceSession', [
    { id: 'ses-b-001', dayId: 'day-b-001', source: 'APP', deviceId: null, checkInAt: '2026-02-03T03:00:00.000Z', checkOutAt: '2026-02-03T11:00:00.000Z', createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    // Corrupt: tenant B session on tenant A's day.
    { id: 'ses-b-002', dayId: 'day-a-001', source: 'APP', deviceId: null, checkInAt: '2026-02-03T01:00:00.000Z', checkOutAt: null, createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
  ]);
  await seed(TENANT_A, 'AttendanceBreak', [
    { id: 'brk-a-001', sessionId: 'ses-a-001', startedAt: '2026-02-03T07:00:00.000Z', endedAt: '2026-02-03T07:30:00.000Z', createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    { id: 'brk-a-002', sessionId: 'ses-a-001', startedAt: '2026-02-03T07:00:00.000Z', endedAt: null, createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
    { id: 'brk-a-003', sessionId: 'ses-a-003', startedAt: '2026-02-03T08:00:00.000Z', endedAt: '2026-02-03T08:15:00.000Z', createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
  ]);
  await seed(TENANT_B, 'AttendanceBreak', [
    // Corrupt: tenant B break on tenant A's session.
    { id: 'brk-b-001', sessionId: 'ses-a-001', startedAt: '2026-02-03T06:00:00.000Z', endedAt: null, createdAt: T('2026-02-03'), updatedAt: T('2026-02-03') },
  ]);

  // --- adjustments (adjustedAt tie adj-a-001/002, nulls, corrupt
  // adj-a-003 employee -> B) ---
  await seed(TENANT_A, 'AttendanceAdjustment', [
    { id: 'adj-a-001', employeeId: 'emp-a-001', dayId: 'day-a-001', field: 'workedMinutes', originalValue: '450', correctedValue: '480', reason: 'ঈদ overtime fix', adjustedById: 'cust-a-001', adjustedAt: T('2026-02-06'), createdAt: T('2026-02-06') },
    { id: 'adj-a-002', employeeId: 'emp-a-002', dayId: null, field: 'status', originalValue: null, correctedValue: 'LATE', reason: 'Machine sync', adjustedById: null, adjustedAt: T('2026-02-06'), createdAt: T('2026-02-06') },
    // Corrupt: tenant A adjustment for tenant B's employee.
    { id: 'adj-a-003', employeeId: 'emp-b-001', dayId: null, field: 'workedMinutes', originalValue: '0', correctedValue: null, reason: 'Corrupt refs', adjustedById: null, adjustedAt: T('2026-02-05'), createdAt: T('2026-02-05') },
    { id: 'adj-a-004', employeeId: 'emp-a-001', dayId: 'day-a-003', field: 'status', originalValue: 'ABSENT', correctedValue: 'ON_LEAVE', reason: 'Leave approved', adjustedById: 'cust-a-002', adjustedAt: T('2026-02-04'), createdAt: T('2026-02-04') },
  ]);
  await seed(TENANT_B, 'AttendanceAdjustment', [
    { id: 'adj-b-001', employeeId: 'emp-b-001', dayId: 'day-b-001', field: 'workedMinutes', originalValue: '450', correctedValue: '470', reason: 'ঈদ overtime fix', adjustedById: 'user-b-001', adjustedAt: T('2026-02-06'), createdAt: T('2026-02-06') },
  ]);

  // --- orders (same displayId in B) + leads (lastSeenAt tie
  // lead-a-001/002, unknown status, JSON null vs SQL NULL,
  // corrupt assignee/convertedBy/convertedOrder -> B) ---
  await seed(TENANT_A, 'Order', [
    { id: 'ord-a-001', displayId: 'ORD-1' },
    { id: 'ord-a-002', displayId: 'ORD-2' },
  ]);
  await seed(TENANT_B, 'Order', [
    { id: 'ord-b-001', displayId: 'ORD-1' },
  ]);
  const leadNulls = {
    displayId: null, phone: null, name: null, email: null,
    address: null, items: null, payload: null, paymentMethod: null,
    fingerprint: null, ctxId: null, assignedToId: null,
    assignedById: null, assignedAt: null, convertedAt: null,
    convertedById: null, convertedOrderId: null,
  };
  await seed(TENANT_A, 'CheckoutLead', [
    { ...leadNulls, id: 'lead-a-001', displayId: 'LEAD-1', phone: '+8801711111111', name: 'রহিম উদ্দিন', email: 'rahim@example.test', address: J({ city: 'ঢাকা', street: 'বাসা ১' }), items: J([{ productId: 'p1', qty: 2 }]), payload: J({ utm: 'eid' }), paymentMethod: 'cod', status: 'PENDING', fingerprint: 'fp-1', ctxId: 'ctx-1', occurrences: 3, firstSeenAt: T('2026-02-01'), lastSeenAt: T('2026-02-05'), assignedToId: 'cust-a-001', assignedById: 'cust-a-002', assignedAt: T('2026-02-02'), createdAt: T('2026-02-01'), updatedAt: T('2026-02-05') },
    { ...leadNulls, id: 'lead-a-002', displayId: 'LEAD-2', phone: '01722222222', name: 'Fix 100%_x', email: 'fix@example.test', items: 'null', paymentMethod: 'bkash', status: 'CONVERTED', fingerprint: 'fp-2', occurrences: 1, firstSeenAt: T('2026-02-02'), lastSeenAt: T('2026-02-05'), convertedAt: T('2026-02-04'), convertedById: 'cust-a-001', convertedOrderId: 'ord-a-001', createdAt: T('2026-02-02'), updatedAt: T('2026-02-04') },
    { ...leadNulls, id: 'lead-a-003', displayId: 'LEAD-3', address: J({ note: 'call first' }), payload: J({ attempts: 1 }), status: 'NOT_CONVERTED', occurrences: 2, firstSeenAt: T('2026-02-01'), lastSeenAt: T('2026-02-03'), assignedToId: 'cust-a-002', assignedById: 'cust-a-001', assignedAt: T('2026-02-02'), createdAt: T('2026-02-01'), updatedAt: T('2026-02-03') },
    // Corrupt: assignee/convertedBy/convertedOrder all tenant B rows.
    { ...leadNulls, id: 'lead-a-004', displayId: 'LEAD-4', phone: '+8801733333333', name: 'Corrupt Refs', email: 'corrupt@example.test', status: 'SUPERSEDED', occurrences: 1, firstSeenAt: T('2026-02-02'), lastSeenAt: T('2026-02-04'), assignedToId: 'user-b-001', assignedById: 'user-b-002', assignedAt: T('2026-02-03'), convertedAt: T('2026-02-04'), convertedById: 'user-b-001', convertedOrderId: 'ord-b-001', createdAt: T('2026-02-02'), updatedAt: T('2026-02-04') },
    { ...leadNulls, id: 'lead-a-005', phone: '+8801744444444', name: 'Deleted Lead', status: 'DELETED', occurrences: 1, firstSeenAt: T('2026-01-30'), lastSeenAt: T('2026-01-31'), createdAt: T('2026-01-30'), updatedAt: T('2026-01-31') },
    { ...leadNulls, id: 'lead-a-006', displayId: 'LEAD-6', phone: '+8801755555555', name: 'Unknown Status', status: 'UNKNOWN_X', occurrences: 5, firstSeenAt: T('2026-02-01'), lastSeenAt: T('2026-02-02'), createdAt: T('2026-02-01'), updatedAt: T('2026-02-02') },
    { ...leadNulls, id: 'lead-a-007', displayId: 'LEAD-7', phone: '+8801799999999', name: 'Back\\Slash Khan', email: 'back@example.test', status: 'PENDING', occurrences: 1, firstSeenAt: T('2026-02-06'), lastSeenAt: T('2026-02-06'), createdAt: T('2026-02-06'), updatedAt: T('2026-02-06') },
    { ...leadNulls, id: 'lead-a-008', displayId: 'LEAD-8', phone: '+8801766666666', name: 'Missing Order', status: 'CONVERTED', occurrences: 1, firstSeenAt: T('2026-02-01'), lastSeenAt: T('2026-02-01'), convertedAt: T('2026-02-01'), convertedById: 'cust-a-002', convertedOrderId: 'ord-missing', createdAt: T('2026-02-01'), updatedAt: T('2026-02-01') },
  ]);
  await seed(TENANT_B, 'CheckoutLead', [
    { ...leadNulls, id: 'lead-b-001', displayId: 'LEAD-1', phone: '+8801711111111', name: 'রহিম উদ্দিন', email: 'rahim@example.test', status: 'PENDING', occurrences: 3, firstSeenAt: T('2026-02-01'), lastSeenAt: T('2026-02-05'), assignedToId: 'user-b-001', assignedById: 'user-b-002', assignedAt: T('2026-02-02'), createdAt: T('2026-02-01'), updatedAt: T('2026-02-05') },
    { ...leadNulls, id: 'lead-b-002', displayId: 'LEAD-2', phone: '01722222222', name: 'B Converted', status: 'CONVERTED', occurrences: 1, firstSeenAt: T('2026-02-02'), lastSeenAt: T('2026-02-05'), convertedAt: T('2026-02-04'), convertedById: 'user-b-001', convertedOrderId: 'ord-b-001', createdAt: T('2026-02-02'), updatedAt: T('2026-02-04') },
  ]);
}

/* ---------------- old-shape (Prisma semantics, RLS only) ----------------
 * Raw pg client, tx-local GUC set by hand, NO tenant_id predicate in
 * any query or join below (member/status/folder/date filters are
 * Prisma's own where clauses and stay). Timestamps read AT TIME
 * ZONE 'UTC' (Prisma reads TIMESTAMP(3) wall time as UTC); DATE
 * rebuilt as UTC-midnight Date; JSONB passthrough. */

type Q = (text: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;

async function oldTx<T>(tenantId: string, fn: (q: Q) => Promise<T>): Promise<T> {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const q: Q = async (text, params) =>
      (await client.query(text, params as never[])).rows as Array<Record<string, unknown>>;
    const result = await fn(q);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const escapeLike = (v: string) => v.replace(/[\\%_]/g, '\\$&');

/* customers */
async function oldCustomerFindAll(
  tenantId: string, page: number, perPage: number,
  memberIds: string[], plan: CustomerSearchPlan | null,
) {
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [memberIds];
    const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const where = [
      `(u."betterAuthUserId" IS NULL OR NOT (u."betterAuthUserId" = ANY($1::text[])))`,
    ];
    if (plan) {
      const needle = bind(`%${escapeLike(plan.search)}%`);
      const searchOr = [
        `u."firstName" ILIKE ${needle} ESCAPE '\\'`,
        `u."lastName" ILIKE ${needle} ESCAPE '\\'`,
        `u.email ILIKE ${needle} ESCAPE '\\'`,
      ];
      if (plan.variants) {
        const variants = bind(plan.variants);
        searchOr.push(`u."phoneNumber" = ANY(${variants}::text[])`);
        searchOr.push(
          `EXISTS (SELECT 1 FROM "CustomerPhone" cp ` +
            `WHERE cp."customerProfileId" = u.id ` +
            `AND cp.phone = ANY(${variants}::text[]))`,
        );
      } else if (plan.partialDigits) {
        const fragment = bind(`%${escapeLike(plan.partialDigits)}%`);
        searchOr.push(`u."phoneNumber" LIKE ${fragment} ESCAPE '\\'`);
        searchOr.push(
          `EXISTS (SELECT 1 FROM "CustomerPhone" cp ` +
            `WHERE cp."customerProfileId" = u.id ` +
            `AND cp.phone LIKE ${fragment} ESCAPE '\\')`,
        );
      }
      where.push(`(${searchOr.join(' OR ')})`);
    }
    const whereSql = where.join(' AND ');
    const rows = await q(
      `SELECT u.id, u."firstName", u."lastName", u.email, u."phoneNumber",
              (u."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              addr.street AS "addr__street", addr.city AS "addr__city",
              addr.state AS "addr__state", addr."zipCode" AS "addr__zipCode"
       FROM "User" u
       LEFT JOIN LATERAL (
         SELECT a.street, a.city, a.state, a."zipCode" FROM "Address" a
         WHERE a."userId" = u.id AND a."isDefault" = true
         ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1
       ) addr ON true
       WHERE ${whereSql}
       ORDER BY u."createdAt" DESC, u.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, perPage, (page - 1) * perPage],
    );
    const countRows = await q(
      `SELECT count(*)::int AS total FROM "User" u WHERE ${whereSql}`, params,
    );
    const total = countRows[0].total as number;
    const linksById = new Map<string, string[]>();
    if (rows.length > 0) {
      const linkRows = await q(
        `SELECT cp."customerProfileId", cp.phone FROM "CustomerPhone" cp
         WHERE cp."customerProfileId" = ANY($1::text[])
         ORDER BY cp."createdAt" ASC, cp.id ASC`,
        [rows.map((r) => r.id as string)],
      );
      for (const l of linkRows) {
        const list = linksById.get(l.customerProfileId as string) || [];
        list.push(l.phone as string);
        linksById.set(l.customerProfileId as string, list);
      }
    }
    return {
      data: rows.map((row) => ({
        id: row.id, firstName: row.firstName, lastName: row.lastName,
        email: row.email, phoneNumber: row.phoneNumber,
        createdAt: row.createdAt,
        address: [row.addr__street, row.addr__city, row.addr__state, row.addr__zipCode]
          .filter(Boolean).join(', '),
        linkedPhones: linksById.get(row.id as string) || [],
      })),
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  });
}

async function oldCustomerProfile(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(
      `SELECT id, "firstName", "lastName", username, email, "phoneNumber",
              "betterAuthUserId", status,
              ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
       FROM "User" WHERE id = $1 LIMIT 1`,
      [id],
    ),
  );
  return rows.length > 0 ? rows[0] : null;
}

/* media */
const MEDIA_COLS =
  `m.tenant_id AS "tenantId", m.id, m.filename, m.url, m."mimeType",
   m.size, m.hash, m.alt, m.width, m.height, m."sourceUrl",
   m."uploadedBy", m."processingStatus", m."processingError",
   m."derivativeManifest", m."blurUrl", m.folder,
   (m."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (m."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

function mapOldMedia(row: Record<string, unknown>) {
  return { ...row, derivativeManifest: row.derivativeManifest ?? null };
}

async function oldMediaFindAll(
  tenantId: string, page: number, perPage: number, query: MediaListQuery,
) {
  // Folder normalisation is the service's own helper on both paths;
  // category validation replicated with the identical message.
  const folder = query.folder !== undefined
    ? normalizeFolder(query.folder) : undefined;
  let category: string | undefined;
  if (query.category !== undefined && query.category !== '') {
    if (!['products', 'branding', 'inbox', 'general'].includes(query.category)) {
      throw new Error('category must be products, branding, inbox or general');
    }
    category = query.category;
  }
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [];
    const where: string[] = [];
    const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    if (query.search) {
      where.push(`m.filename ILIKE ${bind(`%${escapeLike(query.search)}%`)} ESCAPE '\\'`);
    }
    if (query.type === 'image' || query.type === 'video' || query.type === 'audio') {
      where.push(`starts_with(m."mimeType", ${bind(`${query.type}/`)})`);
    }
    if (query.type === 'other') {
      where.push(
        `NOT (starts_with(m."mimeType", ${bind('image/')}) ` +
          `OR starts_with(m."mimeType", ${bind('video/')}) ` +
          `OR starts_with(m."mimeType", ${bind('audio/')}))`,
      );
    }
    if (query.attached === 'yes' || query.attached === 'no') {
      const exists =
        `EXISTS (SELECT 1 FROM "MediaAttachment" a WHERE a."mediaId" = m.id)`;
      where.push(query.attached === 'yes' ? exists : `NOT ${exists}`);
    }
    if (folder !== undefined) {
      if (query.search && folder !== '') {
        where.push(`(m.folder = ${bind(folder)} OR starts_with(m.folder, ${bind(`${folder}/`)}))`);
      } else if (!query.search) {
        where.push(`m.folder = ${bind(folder)}`);
      }
    }
    if (category !== undefined) {
      if (category === 'general') {
        const builtin = ['products', 'branding', 'inbox'];
        const exact = builtin.map((c) => `m.folder = ${bind(c)}`);
        const subtree = builtin.map((c) => `starts_with(m.folder, ${bind(`${c}/`)})`);
        where.push(`NOT ((${exact.join(' OR ')}) OR (${subtree.join(' OR ')}))`);
      } else {
        where.push(`(m.folder = ${bind(category)} OR starts_with(m.folder, ${bind(`${category}/`)}))`);
      }
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await q(
      `SELECT ${MEDIA_COLS} FROM "Media" m ${whereSql}
       ORDER BY m."createdAt" DESC, m.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, perPage, (page - 1) * perPage],
    );
    const countRows = await q(
      `SELECT count(*)::int AS total FROM "Media" m ${whereSql}`, params,
    );
    const total = countRows[0].total as number;
    const byMedia = new Map<string, Array<{ entityType: unknown; entityId: unknown }>>();
    if (rows.length > 0) {
      const attRows = await q(
        `SELECT a."mediaId", a."entityType", a."entityId"
         FROM "MediaAttachment" a WHERE a."mediaId" = ANY($1::text[])
         ORDER BY a."createdAt" ASC, a.id ASC`,
        [rows.map((r) => r.id as string)],
      );
      for (const a of attRows) {
        const list = byMedia.get(a.mediaId as string) ?? [];
        list.push({ entityType: a.entityType, entityId: a.entityId });
        byMedia.set(a.mediaId as string, list);
      }
    }
    return {
      data: rows.map((row) => {
        const attachments = byMedia.get(row.id as string) ?? [];
        return {
          ...mapOldMedia(row), attachments,
          _count: { attachments: attachments.length },
        };
      }),
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  });
}

async function oldMediaFindOne(tenantId: string, id: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT ${MEDIA_COLS} FROM "Media" m WHERE m.id = $1 LIMIT 1`, [id],
    );
    if (rows.length === 0) return null;
    const attachments = await q(
      `SELECT a.tenant_id AS "tenantId", a.id, a."mediaId",
              a."entityType", a."entityId",
              (a."createdAt" AT TIME ZONE 'UTC') AS "createdAt"
       FROM "MediaAttachment" a WHERE a."mediaId" = $1
       ORDER BY a."createdAt" ASC, a.id ASC`,
      [id],
    );
    return {
      ...mapOldMedia(rows[0]), attachments,
      _count: { attachments: attachments.length },
    };
  });
}

/* hr-attendance */
async function oldAttendanceFindAll(
  tenantId: string, page: number, perPage: number,
  filter: AttendanceDayFilter = {},
) {
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [];
    const where: string[] = [];
    const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    if (filter.employeeId) where.push(`d."employeeId" = ${bind(filter.employeeId)}`);
    if (filter.status) {
      where.push(`d.status = ${bind(filter.status)}::"AttendanceStatus"`);
    }
    if (filter.dateGte) {
      where.push(`d.date >= ${bind(filter.dateGte.toISOString().slice(0, 10))}::date`);
    }
    if (filter.dateLte) {
      where.push(`d.date <= ${bind(filter.dateLte.toISOString().slice(0, 10))}::date`);
    }
    if (filter.dateLt) {
      where.push(`d.date < ${bind(filter.dateLt.toISOString().slice(0, 10))}::date`);
    }
    if (filter.departmentId) {
      where.push(
        `EXISTS (SELECT 1 FROM "Employee" e2 WHERE e2.id = d."employeeId" ` +
          `AND e2."departmentId" = ${bind(filter.departmentId)})`,
      );
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await q(
      `SELECT d.tenant_id AS "tenantId", d.id, d."employeeId",
              d.date::text AS date, d.status, d."attendanceMethod",
              d."workedMinutes", d."breakMinutes", d."scheduledMinutes",
              d."overtimeMinutes", d."lateMinutes", d."earlyLeaveMinutes",
              d."outsideShift", d.note,
              (d."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              (d."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt",
              e."employeeId" AS "employee__employeeId",
              e.status AS "employee__status",
              dep.name AS "department__name",
              des.name AS "designation__name",
              e."betterAuthUserId" AS "employee__betterAuthUserId"
       FROM "AttendanceDay" d
       LEFT JOIN "Employee" e ON e.id = d."employeeId"
       LEFT JOIN "Department" dep ON dep.id = e."departmentId"
       LEFT JOIN "Designation" des ON des.id = e."designationId"
       ${whereSql}
       ORDER BY d.date DESC, d.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, perPage, (page - 1) * perPage],
    );
    const data = rows.map((row) => ({
      tenantId: row.tenantId, id: row.id, employeeId: row.employeeId,
      date: new Date(`${row.date as string}T00:00:00.000Z`),
      status: row.status, attendanceMethod: row.attendanceMethod,
      workedMinutes: row.workedMinutes, breakMinutes: row.breakMinutes,
      scheduledMinutes: row.scheduledMinutes,
      overtimeMinutes: row.overtimeMinutes, lateMinutes: row.lateMinutes,
      earlyLeaveMinutes: row.earlyLeaveMinutes,
      outsideShift: row.outsideShift, note: row.note,
      createdAt: row.createdAt, updatedAt: row.updatedAt,
      employee: row.employee__employeeId == null ? null : {
        employeeId: row.employee__employeeId, status: row.employee__status,
        department: row.department__name == null
          ? null : { name: row.department__name },
        designation: row.designation__name == null
          ? null : { name: row.designation__name },
        betterAuthUserId: row.employee__betterAuthUserId,
      },
      sessions: [] as Array<Record<string, unknown>>,
      _count: { sessions: 0 },
    }));
    if (data.length > 0) {
      const sessionRows = await q(
        `SELECT s.tenant_id AS "tenantId", s.id, s."dayId", s.source,
                s."deviceId",
                (s."checkInAt" AT TIME ZONE 'UTC') AS "checkInAt",
                (s."checkOutAt" AT TIME ZONE 'UTC') AS "checkOutAt",
                (s."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
                (s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
         FROM "AttendanceSession" s WHERE s."dayId" = ANY($1::text[])
         ORDER BY s."checkInAt" ASC, s.id ASC`,
        [data.map((d) => d.id as string)],
      );
      const sessions = sessionRows.map((s) => ({
        ...s, breaks: [] as Array<Record<string, unknown>>,
      }));
      if (sessions.length > 0) {
        const breakRows = await q(
          `SELECT b.tenant_id AS "tenantId", b.id, b."sessionId",
                  (b."startedAt" AT TIME ZONE 'UTC') AS "startedAt",
                  (b."endedAt" AT TIME ZONE 'UTC') AS "endedAt",
                  (b."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
                  (b."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
           FROM "AttendanceBreak" b WHERE b."sessionId" = ANY($1::text[])
           ORDER BY b."startedAt" ASC, b.id ASC`,
          [sessions.map((s) => s.id as string)],
        );
        const bySession = new Map<string, Array<Record<string, unknown>>>();
        for (const b of breakRows) {
          const list = bySession.get(b.sessionId as string) ?? [];
          list.push(b);
          bySession.set(b.sessionId as string, list);
        }
        for (const s of sessions) {
          s.breaks = bySession.get(s.id as string) ?? [];
        }
      }
      const byDay = new Map<string, Array<Record<string, unknown>>>();
      for (const s of sessions) {
        const list = byDay.get(s.dayId as string) ?? [];
        list.push(s);
        byDay.set(s.dayId as string, list);
      }
      for (const day of data) {
        day.sessions = byDay.get(day.id as string) ?? [];
        day._count = { sessions: day.sessions.length };
      }
    }
    const countRows = await q(
      `SELECT count(*)::int AS total FROM "AttendanceDay" d ${whereSql}`,
      params,
    );
    const total = countRows[0].total as number;
    return {
      data,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  });
}

async function oldAdjustments(
  tenantId: string, page: number, perPage: number, employeeId?: string,
) {
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [];
    let where = '';
    if (employeeId) {
      params.push(employeeId);
      where = `WHERE a."employeeId" = $${params.length}`;
    }
    const rows = await q(
      `SELECT a.tenant_id AS "tenantId", a.id, a."employeeId", a."dayId",
              a.field, a."originalValue", a."correctedValue", a.reason,
              a."adjustedById",
              (a."adjustedAt" AT TIME ZONE 'UTC') AS "adjustedAt",
              (a."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              e."employeeId" AS "employee__employeeId",
              e."betterAuthUserId" AS "employee__betterAuthUserId"
       FROM "AttendanceAdjustment" a
       LEFT JOIN "Employee" e ON e.id = a."employeeId"
       ${where}
       ORDER BY a."adjustedAt" DESC, a.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, perPage, (page - 1) * perPage],
    );
    const countRows = await q(
      `SELECT count(*)::int AS total FROM "AttendanceAdjustment" a ${where}`,
      params,
    );
    const total = countRows[0].total as number;
    return {
      data: rows.map((row) => ({
        tenantId: row.tenantId, id: row.id, employeeId: row.employeeId,
        dayId: row.dayId, field: row.field,
        originalValue: row.originalValue,
        correctedValue: row.correctedValue, reason: row.reason,
        adjustedById: row.adjustedById, adjustedAt: row.adjustedAt,
        createdAt: row.createdAt,
        employee: row.employee__employeeId == null ? null : {
          employeeId: row.employee__employeeId,
          betterAuthUserId: row.employee__betterAuthUserId,
        },
      })),
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  });
}

/* checkout-leads */
const LEAD_COLS =
  `l.tenant_id AS "tenantId", l.id, l."displayId", l.phone, l.name,
   l.email, l.address, l.items, l.payload, l."paymentMethod", l.status,
   l.fingerprint, l."ctxId", l.occurrences,
   (l."firstSeenAt" AT TIME ZONE 'UTC') AS "firstSeenAt",
   (l."lastSeenAt" AT TIME ZONE 'UTC') AS "lastSeenAt",
   l."assignedToId", l."assignedById",
   (l."assignedAt" AT TIME ZONE 'UTC') AS "assignedAt",
   (l."convertedAt" AT TIME ZONE 'UTC') AS "convertedAt",
   l."convertedById", l."convertedOrderId",
   (l."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (l."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;
const OLD_LEAD_SORT: Record<string, string> = {
  tenantId: 'l.tenant_id', id: 'l.id', displayId: 'l."displayId"',
  phone: 'l.phone', name: 'l.name', email: 'l.email',
  address: 'l.address', items: 'l.items', payload: 'l.payload',
  paymentMethod: 'l."paymentMethod"', status: 'l.status',
  fingerprint: 'l.fingerprint', ctxId: 'l."ctxId"',
  occurrences: 'l.occurrences', firstSeenAt: 'l."firstSeenAt"',
  lastSeenAt: 'l."lastSeenAt"', assignedToId: 'l."assignedToId"',
  assignedById: 'l."assignedById"', assignedAt: 'l."assignedAt"',
  convertedAt: 'l."convertedAt"', convertedById: 'l."convertedById"',
  convertedOrderId: 'l."convertedOrderId"', createdAt: 'l."createdAt"',
  updatedAt: 'l."updatedAt"',
};
const oldUserCols = (alias: string, prefix: string) =>
  `${alias}.id AS "${prefix}__id", ${alias}."firstName" AS "${prefix}__firstName", ` +
  `${alias}."lastName" AS "${prefix}__lastName"`;
const oldUserJoin = (alias: string, fk: string) =>
  `LEFT JOIN "User" ${alias} ON ${alias}.id = l."${fk}"`;

function mapOldLead(row: Record<string, unknown>) {
  return {
    tenantId: row.tenantId, id: row.id, displayId: row.displayId,
    phone: row.phone, name: row.name, email: row.email,
    address: row.address ?? null, items: row.items ?? null,
    payload: row.payload ?? null, paymentMethod: row.paymentMethod,
    status: row.status, fingerprint: row.fingerprint, ctxId: row.ctxId,
    occurrences: row.occurrences, firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt, assignedToId: row.assignedToId,
    assignedById: row.assignedById, assignedAt: row.assignedAt,
    convertedAt: row.convertedAt, convertedById: row.convertedById,
    convertedOrderId: row.convertedOrderId, createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
function mapOldLeadUser(row: Record<string, unknown>, prefix: string) {
  return row[`${prefix}__id`] == null ? null : {
    id: row[`${prefix}__id`], firstName: row[`${prefix}__firstName`],
    lastName: row[`${prefix}__lastName`],
  };
}

async function oldLeadFindAll(tenantId: string, query: FindAllParams) {
  const sortColumn = OLD_LEAD_SORT[query.sort];
  if (!sortColumn) {
    throw new Error(`Unknown checkout-lead sort field: ${query.sort}`);
  }
  if (query.order !== 'asc' && query.order !== 'desc') {
    throw new Error(`Unknown checkout-lead sort order: ${query.order}`);
  }
  const direction = query.order === 'asc' ? 'ASC' : 'DESC';
  const nulls = query.order === 'asc' ? 'NULLS LAST' : 'NULLS FIRST';
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [];
    const where: string[] = [];
    const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
    if (query.search) {
      const namePat = bind(`%${escapeLike(query.search)}%`);
      const phonePat = bind(`%${escapeLike(query.phoneSearch ?? query.search)}%`);
      const emailPat = bind(`%${escapeLike(query.search)}%`);
      where.push(
        `(l.name ILIKE ${namePat} ESCAPE '\\' OR ` +
          `l.phone LIKE ${phonePat} ESCAPE '\\' OR ` +
          `l.email ILIKE ${emailPat} ESCAPE '\\')`,
      );
    }
    if (query.status) where.push(`l.status = ${bind(query.status)}`);
    if (query.assignedToId === null) {
      where.push('l."assignedToId" IS NULL');
    } else if (query.assignedToId !== undefined) {
      where.push(`l."assignedToId" = ${bind(query.assignedToId)}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await q(
      `SELECT ${LEAD_COLS}, ${oldUserCols('at', 'assignedTo')},
              ${oldUserCols('cb', 'convertedBy')}
       FROM "CheckoutLead" l
       ${oldUserJoin('at', 'assignedToId')}
       ${oldUserJoin('cb', 'convertedById')}
       ${whereSql}
       ORDER BY ${sortColumn} ${direction} ${nulls}, l.id ${direction}
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, query.perPage, (query.page - 1) * query.perPage],
    );
    const countRows = await q(
      `SELECT count(*)::int AS total FROM "CheckoutLead" l ${whereSql}`, params,
    );
    const total = countRows[0].total as number;
    const orderIds = rows
      .map((r) => r.convertedOrderId as string | null)
      .filter(Boolean) as string[];
    const orderMap = new Map<string, { id: unknown; displayId: unknown }>();
    if (orderIds.length > 0) {
      const orders = await q(
        `SELECT o.id, o."displayId" FROM "Order" o WHERE o.id = ANY($1::text[])`,
        [orderIds],
      );
      for (const o of orders) {
        orderMap.set(o.id as string, { id: o.id, displayId: o.displayId });
      }
    }
    return {
      data: rows.map((row) => ({
        ...mapOldLead(row),
        assignedTo: mapOldLeadUser(row, 'assignedTo'),
        convertedBy: mapOldLeadUser(row, 'convertedBy'),
        convertedOrder: row.convertedOrderId
          ? orderMap.get(row.convertedOrderId as string) || null : null,
      })),
      meta: {
        total, page: query.page, perPage: query.perPage,
        totalPages: Math.ceil(total / query.perPage),
      },
    };
  });
}

async function oldLeadFindOne(tenantId: string, id: string) {
  return oldTx(tenantId, async (q) => {
    const rows = await q(
      `SELECT ${LEAD_COLS}, ${oldUserCols('at', 'assignedTo')},
              ${oldUserCols('ab', 'assignedBy')},
              ${oldUserCols('cb', 'convertedBy')}
       FROM "CheckoutLead" l
       ${oldUserJoin('at', 'assignedToId')}
       ${oldUserJoin('ab', 'assignedById')}
       ${oldUserJoin('cb', 'convertedById')}
       WHERE l.id = $1`,
      [id],
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    let convertedOrder: { id: unknown; displayId: unknown } | null = null;
    if (row.convertedOrderId) {
      const orders = await q(
        `SELECT o.id, o."displayId" FROM "Order" o WHERE o.id = $1`,
        [row.convertedOrderId],
      );
      if (orders.length > 0) {
        convertedOrder = { id: orders[0].id, displayId: orders[0].displayId };
      }
    }
    return {
      ...mapOldLead(row),
      assignedTo: mapOldLeadUser(row, 'assignedTo'),
      assignedBy: mapOldLeadUser(row, 'assignedBy'),
      convertedBy: mapOldLeadUser(row, 'convertedBy'),
      convertedOrder,
    };
  });
}

async function oldLeadSummary(tenantId: string) {
  const statuses = ['PENDING', 'CONVERTED', 'SUPERSEDED', 'NOT_CONVERTED', 'DELETED'];
  const rows = await oldTx(tenantId, (q) =>
    q(
      `SELECT l.status, count(*)::int AS total FROM "CheckoutLead" l
       WHERE l.status = ANY($1::text[]) GROUP BY l.status`,
      [statuses],
    ),
  );
  const byStatus = new Map(rows.map((r) => [r.status as string, r.total as number]));
  const pending = byStatus.get('PENDING') ?? 0;
  const converted = byStatus.get('CONVERTED') ?? 0;
  const superseded = byStatus.get('SUPERSEDED') ?? 0;
  const dismissed = byStatus.get('NOT_CONVERTED') ?? 0;
  const deleted = byStatus.get('DELETED') ?? 0;
  return {
    pending, converted, superseded, dismissed,
    notConverted: dismissed, deleted,
    total: pending + converted + superseded + dismissed + deleted,
  };
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet8] mode=${golden.mode} server=${golden.serverVersion}`);

  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(SCHEMA_SQL);
  } finally {
    await owner.end();
  }

  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  customers = new CustomersDrizzleRepository(db);
  media = new MediaDrizzleRepository(db);
  attendance = new HrAttendanceDrizzleRepository(db);
  leads = new CheckoutLeadsDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

const MEMBERS = ['bau-member-1'];
const plan = (
  search: string,
  variants: string[] | null = null,
  partialDigits: string | null = null,
): CustomerSearchPlan => ({ search, variants, partialDigits });

describe('customers golden equivalence', () => {
  it('findAll A member excluded (createdAt tie id DESC) + pagination', async () => {
    const page1 = await customers.findAll(TENANT_A, 1, 2, MEMBERS, null);
    expect(page1.data.map((r) => r.id)).toEqual(['cust-a-005', 'cust-a-004']);
    expect(page1.meta).toEqual({ total: 4, page: 1, perPage: 2, totalPages: 2 });
    assertZeroDiff('customers A p1', await oldCustomerFindAll(TENANT_A, 1, 2, MEMBERS, null), page1);
    const page2 = await customers.findAll(TENANT_A, 2, 2, MEMBERS, null);
    expect(page2.data.map((r) => r.id)).toEqual(['cust-a-002', 'cust-a-001']);
    assertZeroDiff('customers A p2', await oldCustomerFindAll(TENANT_A, 2, 2, MEMBERS, null), page2);
    assertZeroDiff(
      'customers A beyond',
      await oldCustomerFindAll(TENANT_A, 99, 2, MEMBERS, null),
      await customers.findAll(TENANT_A, 99, 2, MEMBERS, null),
    );
  });

  it('findAll empty memberIds excludes nobody; member+nonmember excluded; NULL bau never', async () => {
    const all = await customers.findAll(TENANT_A, 1, 20, [], null);
    expect(all.data.map((r) => r.id)).toEqual([
      'cust-a-005', 'cust-a-003', 'cust-a-004', 'cust-a-002', 'cust-a-001',
    ]);
    assertZeroDiff('customers A no members', await oldCustomerFindAll(TENANT_A, 1, 20, [], null), all);
    const both = await customers.findAll(
      TENANT_A, 1, 20, ['bau-member-1', 'bau-cust-1', 'bau-cust-5'], null,
    );
    // cust-a-002 (NULL bau) and cust-a-004 survive any member list.
    expect(both.data.map((r) => r.id)).toEqual(['cust-a-004', 'cust-a-002']);
    assertZeroDiff(
      'customers A members both',
      await oldCustomerFindAll(TENANT_A, 1, 20, ['bau-member-1', 'bau-cust-1', 'bau-cust-5'], null),
      both,
    );
  });

  it('findAll B own rows (same email/phone, member bau excluded there too) + C empty', async () => {
    const b = await customers.findAll(TENANT_B, 1, 20, MEMBERS, null);
    expect(b.data.map((r) => r.id)).toEqual(['user-b-001']);
    expect(b.data[0].address).toBe('বাসা ১, ঢাকা');
    expect(b.data[0].linkedPhones).toEqual(['+8801799999999']);
    assertZeroDiff('customers B', await oldCustomerFindAll(TENANT_B, 1, 20, MEMBERS, null), b);
    const c = await customers.findAll(TENANT_C, 1, 20, MEMBERS, null);
    expect(c).toEqual({
      data: [], meta: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    });
    assertZeroDiff('customers C empty', await oldCustomerFindAll(TENANT_C, 1, 20, MEMBERS, null), c);
  });

  it('address collapse + linkedPhones shapes (tie pick, empty state, corrupt hidden)', async () => {
    const byId = new Map(
      (await customers.findAll(TENANT_A, 1, 20, [], null)).data.map((r) => [r.id, r]),
    );
    // Default tie -> addr-a-002 (id DESC); B's newer corrupt default hidden.
    expect(byId.get('cust-a-001')?.address).toBe('House 9, Chattogram');
    expect(byId.get('cust-a-001')?.linkedPhones).toEqual([
      '01977777777', '+8801799999999', '01888888888',
    ]);
    expect(byId.get('cust-a-002')?.address)
      .toBe('Road 2, Khulna, Khulna Division, 9100');
    expect(byId.get('cust-a-002')?.linkedPhones).toEqual([]);
    // No default address -> '' (never null); empty-string state dropped.
    expect(byId.get('cust-a-004')?.address).toBe('');
    expect(byId.get('cust-a-004')?.linkedPhones).toEqual(['+8801766666666']);
    expect(byId.get('cust-a-005')?.address).toBe('Lane 5, Sylhet');
    expect(byId.get('cust-a-001')?.createdAt).toBeInstanceOf(Date);
    // List shape is exactly the pinned PII select — no widening.
    expect(Object.keys(byId.get('cust-a-001')!).sort()).toEqual([
      'address', 'createdAt', 'email', 'firstName', 'id',
      'lastName', 'linkedPhones', 'phoneNumber',
    ]);
  });

  const searchCases: Array<[string, CustomerSearchPlan, string[]]> = [
    ['search Bangla firstName', plan('রহিম'), ['cust-a-001']],
    ['search email case-insensitive', plan('RAHIM@EXAMPLE'), ['cust-a-001']],
    ['search lastName fragment', plan('hasan'), ['cust-a-002']],
    ['search literal 100%_x', plan('100%_x'), ['cust-a-004']],
    ['search literal % only', plan('%'), ['cust-a-004']],
    ['search literal _ only', plan('_'), ['cust-a-004']],
    ['search literal backslash', plan('\\'), ['cust-a-004']],
    ['search no match', plan('nope-xyz'), []],
    // Exact variants: linked number in 01 form matches stored +880 form.
    ['variants linked phone', plan('01799999999', ['+8801799999999', '8801799999999', '01799999999']), ['cust-a-001']],
    ['variants primary phone', plan('01755555555', ['+8801755555555', '8801755555555', '01755555555']), ['cust-a-005']],
    ['variants 01-form primary', plan('01744444444', ['+8801744444444', '8801744444444', '01744444444']), ['cust-a-004']],
    // Corrupt B linked phone must not match anyone in A.
    ['variants corrupt B linked', plan('01700000001', ['+8801700000001', '8801700000001', '01700000001']), []],
    ['variants unknown phone', plan('01700000000', ['+8801700000000']), []],
    ['partial linked digits', plan('999999', null, '999999'), ['cust-a-001']],
    ['partial primary digits', plan('171111', null, '171111'), ['cust-a-001']],
    ['partial linked cust-a-004', plan('666666', null, '666666'), ['cust-a-004']],
    ['partial no match', plan('000000', null, '000000'), []],
  ];
  it.each(searchCases)('%s', async (label, p, ids) => {
    const rows = await customers.findAll(TENANT_A, 1, 20, MEMBERS, p);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(label, await oldCustomerFindAll(TENANT_A, 1, 20, MEMBERS, p), rows);
  });

  it('search + member exclusion combined; B search sees only B', async () => {
    const memberSearch = await customers.findAll(TENANT_A, 1, 20, MEMBERS, plan('mia'));
    expect(memberSearch.data).toEqual([]);
    assertZeroDiff(
      'customers member search',
      await oldCustomerFindAll(TENANT_A, 1, 20, MEMBERS, plan('mia')),
      memberSearch,
    );
    const bSearch = await customers.findAll(TENANT_B, 1, 20, [], plan('উদ্দিন'));
    expect(bSearch.data.map((r) => r.id)).toEqual(['user-b-001']);
    assertZeroDiff(
      'customers B search',
      await oldCustomerFindAll(TENANT_B, 1, 20, [], plan('উদ্দিন')),
      bSearch,
    );
  });

  it('findOneProfile hit / NULL bau / member still returned / miss / cross', async () => {
    const hit = await customers.findOneProfile(TENANT_A, 'cust-a-001');
    expect(hit).toMatchObject({
      id: 'cust-a-001', username: 'rahim', betterAuthUserId: 'bau-cust-1',
      status: 'active',
    });
    expect(hit?.createdAt).toBeInstanceOf(Date);
    assertZeroDiff('profile A', await oldCustomerProfile(TENANT_A, 'cust-a-001'), hit);
    const legacy = await customers.findOneProfile(TENANT_A, 'cust-a-002');
    expect(legacy?.betterAuthUserId).toBeNull();
    expect(legacy?.status).toBe('invited');
    assertZeroDiff('profile legacy', await oldCustomerProfile(TENANT_A, 'cust-a-002'), legacy);
    // Org-member null is the service's decision, not this closure's.
    const member = await customers.findOneProfile(TENANT_A, 'cust-a-003');
    expect(member?.betterAuthUserId).toBe('bau-member-1');
    assertZeroDiff('profile member', await oldCustomerProfile(TENANT_A, 'cust-a-003'), member);
    expect(await customers.findOneProfile(TENANT_A, 'cust-nope')).toBeNull();
    assertZeroDiff('profile miss', await oldCustomerProfile(TENANT_A, 'cust-nope'), null);
    expect(await customers.findOneProfile(TENANT_A, 'user-b-001')).toBeNull();
    assertZeroDiff('profile cross', await oldCustomerProfile(TENANT_A, 'user-b-001'), null);
    expect(await customers.findOneProfile(TENANT_B, 'cust-a-001')).toBeNull();
    assertZeroDiff('profile cross B->A', await oldCustomerProfile(TENANT_B, 'cust-a-001'), null);
    const bOwn = await customers.findOneProfile(TENANT_B, 'user-b-001');
    expect(bOwn?.firstName).toBe('B Rahim');
    assertZeroDiff('profile B own', await oldCustomerProfile(TENANT_B, 'user-b-001'), bOwn);
  });
});

describe('media golden equivalence', () => {
  const ALL_A = [
    'm-a-001', 'm-a-003', 'm-a-002', 'm-a-004', 'm-a-005',
    'm-a-006', 'm-a-007', 'm-a-008', 'm-a-009', 'm-a-010',
  ];

  it('findAll A page1 (createdAt tie id DESC) + page2 + beyond', async () => {
    const page1 = await media.findAll(TENANT_A, 1, 4, {});
    expect(page1.data.map((r) => r.id)).toEqual(ALL_A.slice(0, 4));
    expect(page1.meta).toEqual({ total: 10, page: 1, perPage: 4, totalPages: 3 });
    assertZeroDiff('media A p1', await oldMediaFindAll(TENANT_A, 1, 4, {}), page1);
    const page3 = await media.findAll(TENANT_A, 3, 4, {});
    expect(page3.data.map((r) => r.id)).toEqual(ALL_A.slice(8));
    assertZeroDiff('media A p3', await oldMediaFindAll(TENANT_A, 3, 4, {}), page3);
    assertZeroDiff(
      'media A beyond',
      await oldMediaFindAll(TENANT_A, 99, 4, {}),
      await media.findAll(TENANT_A, 99, 4, {}),
    );
  });

  it('findAll B own row only + C empty', async () => {
    const b = await media.findAll(TENANT_B, 1, 20, {});
    expect(b.data.map((r) => r.id)).toEqual(['m-b-001']);
    // Only B's own attachment; A's corrupt att-a-004 hidden.
    expect(b.data[0].attachments).toEqual([
      { entityType: 'product', entityId: 'prod-1' },
    ]);
    assertZeroDiff('media B', await oldMediaFindAll(TENANT_B, 1, 20, {}), b);
    const c = await media.findAll(TENANT_C, 1, 20, {});
    expect(c).toEqual({
      data: [], meta: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    });
    assertZeroDiff('media C empty', await oldMediaFindAll(TENANT_C, 1, 20, {}), c);
  });

  const filterCases: Array<[string, MediaListQuery, string[]]> = [
    ['type image', { type: 'image' },
      ['m-a-001', 'm-a-002', 'm-a-006', 'm-a-007', 'm-a-008', 'm-a-009', 'm-a-010']],
    ['type video', { type: 'video' }, ['m-a-003']],
    ['type audio', { type: 'audio' }, ['m-a-004']],
    ['type other', { type: 'other' }, ['m-a-005']],
    ['type unknown = no-op', { type: 'bogus' }, ALL_A],
    ['type empty = no-op', { type: '' }, ALL_A],
    ['attached yes', { attached: 'yes' }, ['m-a-001', 'm-a-002']],
    ['attached no', { attached: 'no' },
      ['m-a-003', 'm-a-004', 'm-a-005', 'm-a-006', 'm-a-007', 'm-a-008', 'm-a-009', 'm-a-010']],
    ['attached unknown = no-op', { attached: 'maybe' }, ALL_A],
    ['folder products exact only', { folder: 'products' }, ['m-a-002']],
    ['folder products/summer-sale', { folder: 'products/summer-sale' }, ['m-a-001']],
    ['folder root empty', { folder: '' }, ['m-a-005']],
    ['folder normalised slashes', { folder: '/products/' }, ['m-a-002']],
    ['folder my_folder exact', { folder: 'my_folder' }, ['m-a-007']],
    ['folder unknown', { folder: 'nope' }, []],
    ['category products subtree', { category: 'products' }, ['m-a-001', 'm-a-002']],
    ['category branding', { category: 'branding' }, ['m-a-006']],
    ['category inbox subtree', { category: 'inbox' }, ['m-a-003', 'm-a-004']],
    ['category general', { category: 'general' },
      ['m-a-005', 'm-a-007', 'm-a-008', 'm-a-009', 'm-a-010']],
    ['category empty = no-op', { category: '' }, ALL_A],
    ['search Bangla filename', { search: 'ঈদ' }, ['m-a-001']],
    ['search case-insensitive', { search: 'BANNER' }, ['m-a-001']],
    ['search literal 100%', { search: '100%' }, ['m-a-002']],
    ['search literal % only', { search: '%' }, ['m-a-002']],
    ['search literal _ only', { search: '_' }, ['m-a-002']],
    ['search literal backslash', { search: '\\' }, ['m-a-005']],
    ['search no match', { search: 'nope-xyz' }, []],
    // Search scopes to folder subtree (browse above is exact only).
    ['search+folder products subtree', { search: 'png', folder: 'products' }, ['m-a-001']],
    ['search+folder root = all', { search: 'png', folder: '' },
      ['m-a-001', 'm-a-007', 'm-a-008', 'm-a-009', 'm-a-010']],
    // Literal prefix: myXfolder/sub must NOT wildcard-match.
    ['search+folder underscore literal', { search: 'png', folder: 'my_folder' },
      ['m-a-007', 'm-a-009']],
    ['combined type+attached+category',
      { type: 'image', attached: 'yes', category: 'products' },
      ['m-a-001', 'm-a-002']],
    ['combined no match', { type: 'video', category: 'branding' }, []],
  ];
  it.each(filterCases)('%s', async (label, query, ids) => {
    const rows = await media.findAll(TENANT_A, 1, 20, query);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(label, await oldMediaFindAll(TENANT_A, 1, 20, query), rows);
  });

  it('invalid category/folder throw on both paths (folder checked first)', async () => {
    await expect(media.findAll(TENANT_A, 1, 20, { category: 'bogus' }))
      .rejects.toThrow('category must be products, branding, inbox or general');
    await expect(oldMediaFindAll(TENANT_A, 1, 20, { category: 'bogus' }))
      .rejects.toThrow('category must be products, branding, inbox or general');
    await expect(media.findAll(TENANT_A, 1, 20, { folder: '..' }))
      .rejects.toThrow();
    await expect(media.findAll(TENANT_A, 1, 20, { folder: 'tenants/x' }))
      .rejects.toThrow();
    await expect(
      media.findAll(TENANT_A, 1, 20, { folder: '..', category: 'bogus' }),
    ).rejects.not.toThrow('category must be products, branding, inbox or general');
  });

  it('null + JSONB + attachment shapes identical (SQL NULL vs JSON null)', async () => {
    const byId = new Map(
      (await media.findAll(TENANT_A, 1, 20, {})).data.map((r) => [r.id, r]),
    );
    expect(byId.get('m-a-001')).toMatchObject({
      tenantId: TENANT_A, hash: 'hash-a1', alt: 'ঈদ ব্যানার',
      width: 800, height: 600, processingStatus: 'READY',
      derivativeManifest: { derivatives: [{ w: 400 }, { w: 800 }] },
      _count: { attachments: 2 },
    });
    expect(byId.get('m-a-001')?.attachments).toEqual([
      { entityType: 'product', entityId: 'prod-1' },
      { entityType: 'category', entityId: 'cat-1' },
    ]);
    expect(byId.get('m-a-001')?.createdAt).toBeInstanceOf(Date);
    expect(byId.get('m-a-002')).toMatchObject({
      hash: null, alt: null, width: null, height: null,
      sourceUrl: null, uploadedBy: null, processingError: null,
      derivativeManifest: null, blurUrl: null,
      _count: { attachments: 1 },
    });
    // JSON 'null' manifest surfaces as JS null, same as SQL NULL.
    expect(byId.get('m-a-003')?.derivativeManifest).toBeNull();
    expect(byId.get('m-a-003')?.processingError).toBe('transcoding');
    expect(byId.get('m-a-004')?.derivativeManifest).toEqual({ attempts: 2 });
    expect(byId.get('m-a-005')?.folder).toBe('');
    expect(byId.get('m-a-005')?.attachments).toEqual([]);
    expect(byId.get('m-a-005')?._count).toEqual({ attachments: 0 });
  });

  it('findOne full attachments / miss / cross-tenant', async () => {
    const hit = await media.findOne(TENANT_A, 'm-a-001');
    expect(hit?.attachments.map((a) => a.id)).toEqual(['att-a-001', 'att-a-002']);
    expect(hit?._count).toEqual({ attachments: 2 });
    expect(hit?.attachments[0]).toMatchObject({
      tenantId: TENANT_A, mediaId: 'm-a-001', entityType: 'product',
    });
    expect(hit?.attachments[0].createdAt).toBeInstanceOf(Date);
    assertZeroDiff('media findOne A', await oldMediaFindOne(TENANT_A, 'm-a-001'), hit);
    const noAtt = await media.findOne(TENANT_A, 'm-a-005');
    expect(noAtt?.attachments).toEqual([]);
    assertZeroDiff('media findOne no att', await oldMediaFindOne(TENANT_A, 'm-a-005'), noAtt);
    expect(await media.findOne(TENANT_A, 'm-nope')).toBeNull();
    assertZeroDiff('media findOne miss', await oldMediaFindOne(TENANT_A, 'm-nope'), null);
    expect(await media.findOne(TENANT_A, 'm-b-001')).toBeNull();
    assertZeroDiff('media findOne cross', await oldMediaFindOne(TENANT_A, 'm-b-001'), null);
    expect(await media.findOne(TENANT_B, 'm-a-001')).toBeNull();
    assertZeroDiff('media findOne cross B->A', await oldMediaFindOne(TENANT_B, 'm-a-001'), null);
    const bOwn = await media.findOne(TENANT_B, 'm-b-001');
    expect(bOwn?.attachments.map((a) => a.id)).toEqual(['att-b-001']);
    assertZeroDiff('media findOne B own', await oldMediaFindOne(TENANT_B, 'm-b-001'), bOwn);
  });
});

describe('hr-attendance golden equivalence', () => {
  const ALL_DAYS = [
    'day-a-005', 'day-a-004', 'day-a-002', 'day-a-001',
    'day-a-003', 'day-a-006', 'day-a-007',
  ];
  const D = (d: string) => new Date(`${d}T00:00:00.000Z`);

  it('findAll A page1 (date tie id DESC) + page2 + beyond', async () => {
    const page1 = await attendance.findAll(TENANT_A, 1, 3);
    expect(page1.data.map((r) => r.id)).toEqual(ALL_DAYS.slice(0, 3));
    expect(page1.meta).toEqual({ total: 7, page: 1, perPage: 3, totalPages: 3 });
    assertZeroDiff('attendance A p1', await oldAttendanceFindAll(TENANT_A, 1, 3), page1);
    const page3 = await attendance.findAll(TENANT_A, 3, 3);
    expect(page3.data.map((r) => r.id)).toEqual(['day-a-007']);
    assertZeroDiff('attendance A p3', await oldAttendanceFindAll(TENANT_A, 3, 3), page3);
    assertZeroDiff(
      'attendance A beyond',
      await oldAttendanceFindAll(TENANT_A, 99, 3),
      await attendance.findAll(TENANT_A, 99, 3),
    );
  });

  it('findAll B own day only + C empty', async () => {
    const b = await attendance.findAll(TENANT_B, 1, 20);
    expect(b.data.map((r) => r.id)).toEqual(['day-b-001']);
    expect(b.data[0].sessions.map((s) => s.id)).toEqual(['ses-b-001']);
    assertZeroDiff('attendance B', await oldAttendanceFindAll(TENANT_B, 1, 20), b);
    const c = await attendance.findAll(TENANT_C, 1, 20);
    expect(c).toEqual({
      data: [], meta: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    });
    assertZeroDiff('attendance C empty', await oldAttendanceFindAll(TENANT_C, 1, 20), c);
  });

  const filterCases: Array<[string, AttendanceDayFilter, string[]]> = [
    ['filter employeeId emp-a-001', { employeeId: 'emp-a-001' }, ['day-a-001', 'day-a-003']],
    // Scalar filter matches the corrupt day; employee include stays null.
    ['filter employeeId corrupt emp-b-001 in A', { employeeId: 'emp-b-001' }, ['day-a-005']],
    ['filter employeeId unknown', { employeeId: 'nope' }, []],
    ['filter status PRESENT', { status: 'PRESENT' }, ['day-a-005', 'day-a-001']],
    ['filter status ABSENT', { status: 'ABSENT' }, ['day-a-003']],
    ['filter status ON_LEAVE', { status: 'ON_LEAVE' }, ['day-a-007']],
    ['filter status WEEKLY_OFF', { status: 'WEEKLY_OFF' }, ['day-a-006']],
    ['filter departmentId dep-a-001', { departmentId: 'dep-a-001' }, ['day-a-001', 'day-a-003']],
    ['filter departmentId dep-a-002', { departmentId: 'dep-a-002' }, ['day-a-004']],
    // Scalar departmentId on tenant-A emp-a-004 matches its day;
    // the department name include stays null (asserted below).
    ['filter departmentId corrupt dep-b-001 in A', { departmentId: 'dep-b-001' }, ['day-a-006']],
    ['filter departmentId unknown', { departmentId: 'nope' }, []],
    ['filter dateGte 2026-02-03 inclusive', { dateGte: D('2026-02-03') },
      ['day-a-005', 'day-a-004', 'day-a-002', 'day-a-001']],
    ['filter dateLte 2026-02-02 inclusive', { dateLte: D('2026-02-02') },
      ['day-a-003', 'day-a-006', 'day-a-007']],
    ['filter date range gte+lte', { dateGte: D('2026-02-02'), dateLte: D('2026-02-03') },
      ['day-a-002', 'day-a-001', 'day-a-003']],
    ['filter single date gte+lt', { dateGte: D('2026-02-03'), dateLt: D('2026-02-04') },
      ['day-a-002', 'day-a-001']],
    ['filter dateLt exclusive boundary', { dateLt: D('2026-01-31') }, []],
    ['filter combined employee+status+date',
      { employeeId: 'emp-a-001', status: 'PRESENT', dateGte: D('2026-02-01') },
      ['day-a-001']],
    ['filter combined no match', { employeeId: 'emp-a-001', status: 'LATE' }, []],
    ['filter empty strings = no filter',
      { employeeId: '', status: '', departmentId: '' }, ALL_DAYS],
  ];
  it.each(filterCases)('%s', async (label, filter, ids) => {
    const rows = await attendance.findAll(TENANT_A, 1, 20, filter);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(label, await oldAttendanceFindAll(TENANT_A, 1, 20, filter), rows);
  });

  it('invalid status errors on both paths (enum cast, never match-all)', async () => {
    await expect(attendance.findAll(TENANT_A, 1, 20, { status: 'bogus' }))
      .rejects.toThrow();
    await expect(oldAttendanceFindAll(TENANT_A, 1, 20, { status: 'bogus' }))
      .rejects.toThrow();
    await expect(attendance.findAll(TENANT_A, 1, 20, { status: 'present' }))
      .rejects.toThrow();
  });

  it('DATE + null minutes + employee/department/designation shapes', async () => {
    const byId = new Map(
      (await attendance.findAll(TENANT_A, 1, 20)).data.map((r) => [r.id, r]),
    );
    expect(byId.get('day-a-001')?.date.toISOString())
      .toBe('2026-02-03T00:00:00.000Z');
    expect(byId.get('day-a-001')?.employee).toEqual({
      employeeId: 'EMP-001', status: 'active',
      department: { name: 'Sales' }, designation: { name: 'Manager' },
      betterAuthUserId: 'bau-emp-1',
    });
    expect(byId.get('day-a-001')).toMatchObject({
      tenantId: TENANT_A, workedMinutes: 480, overtimeMinutes: 60,
      outsideShift: false, note: 'ঈদ শিফট',
    });
    expect(byId.get('day-a-002')?.employee).toEqual({
      employeeId: 'EMP-002', status: 'on_leave',
      department: null, designation: null, betterAuthUserId: 'bau-emp-2',
    });
    expect(byId.get('day-a-002')?.overtimeMinutes).toBeNull();
    expect(byId.get('day-a-002')?.note).toBeNull();
    expect(byId.get('day-a-003')).toMatchObject({
      workedMinutes: null, breakMinutes: null, scheduledMinutes: null,
      overtimeMinutes: null, lateMinutes: null, earlyLeaveMinutes: null,
    });
    expect(byId.get('day-a-004')?.outsideShift).toBe(true);
    expect(byId.get('day-a-004')?.employee?.department).toEqual({ name: 'ঢাকা Ops' });
    expect(byId.get('day-a-004')?.employee?.designation).toBeNull();
    // Corrupt references: scalar ids pass, includes null, never B rows.
    expect(byId.get('day-a-005')?.employeeId).toBe('emp-b-001');
    expect(byId.get('day-a-005')?.employee).toBeNull();
    expect(byId.get('day-a-006')?.employee?.employeeId).toBe('EMP-004');
    expect(byId.get('day-a-006')?.employee?.department).toBeNull();
    expect(byId.get('day-a-006')?.employee?.designation).toBeNull();
    expect(byId.get('day-a-001')?.createdAt).toBeInstanceOf(Date);
  });

  it('nested sessions/breaks order, open nulls, corrupt hidden, _count', async () => {
    const byId = new Map(
      (await attendance.findAll(TENANT_A, 1, 20)).data.map((r) => [r.id, r]),
    );
    const day1 = byId.get('day-a-001')!;
    // checkInAt tie -> id ASC; B's corrupt ses-b-002 absent.
    expect(day1.sessions.map((s) => s.id)).toEqual(['ses-a-001', 'ses-a-002']);
    expect(day1._count).toEqual({ sessions: 2 });
    expect(day1.sessions[0].breaks.map((b) => b.id))
      .toEqual(['brk-a-001', 'brk-a-002']);
    expect(day1.sessions[0]).toMatchObject({
      tenantId: TENANT_A, source: 'APP', deviceId: null,
    });
    expect(day1.sessions[0].checkInAt).toBeInstanceOf(Date);
    expect(day1.sessions[1]).toMatchObject({
      source: 'MACHINE', deviceId: 'dev-1', checkOutAt: null,
    });
    expect(day1.sessions[1].breaks).toEqual([]);
    expect(day1.sessions[0].breaks[1].endedAt).toBeNull();
    const day2 = byId.get('day-a-002')!;
    expect(day2.sessions.map((s) => s.id)).toEqual(['ses-a-003']);
    expect(day2.sessions[0].breaks.map((b) => b.id)).toEqual(['brk-a-003']);
    expect(byId.get('day-a-003')?.sessions).toEqual([]);
    expect(byId.get('day-a-003')?._count).toEqual({ sessions: 0 });
  });

  it('listAdjustments A page1 (adjustedAt tie id DESC) + page2 + beyond', async () => {
    const page1 = await attendance.listAdjustments(TENANT_A, 1, 2);
    expect(page1.data.map((r) => r.id)).toEqual(['adj-a-002', 'adj-a-001']);
    expect(page1.meta).toEqual({ total: 4, page: 1, perPage: 2, totalPages: 2 });
    assertZeroDiff('adjustments A p1', await oldAdjustments(TENANT_A, 1, 2), page1);
    const page2 = await attendance.listAdjustments(TENANT_A, 2, 2);
    expect(page2.data.map((r) => r.id)).toEqual(['adj-a-003', 'adj-a-004']);
    assertZeroDiff('adjustments A p2', await oldAdjustments(TENANT_A, 2, 2), page2);
    assertZeroDiff(
      'adjustments A beyond',
      await oldAdjustments(TENANT_A, 99, 2),
      await attendance.listAdjustments(TENANT_A, 99, 2),
    );
  });

  const adjCases: Array<[string, string | undefined, string[]]> = [
    ['filter employeeId emp-a-001', 'emp-a-001', ['adj-a-001', 'adj-a-004']],
    ['filter employeeId corrupt emp-b-001 in A', 'emp-b-001', ['adj-a-003']],
    ['filter employeeId unknown', 'nope', []],
    ['filter empty string = no filter', '',
      ['adj-a-002', 'adj-a-001', 'adj-a-003', 'adj-a-004']],
  ];
  it.each(adjCases)('%s', async (label, employeeId, ids) => {
    const rows = await attendance.listAdjustments(TENANT_A, 1, 20, employeeId);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(label, await oldAdjustments(TENANT_A, 1, 20, employeeId), rows);
  });

  it('adjustments B own + C empty + null/include shapes', async () => {
    const b = await attendance.listAdjustments(TENANT_B, 1, 20);
    expect(b.data.map((r) => r.id)).toEqual(['adj-b-001']);
    assertZeroDiff('adjustments B', await oldAdjustments(TENANT_B, 1, 20), b);
    const c = await attendance.listAdjustments(TENANT_C, 1, 20);
    expect(c).toEqual({
      data: [], meta: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    });
    assertZeroDiff('adjustments C empty', await oldAdjustments(TENANT_C, 1, 20), c);
    const byId = new Map(
      (await attendance.listAdjustments(TENANT_A, 1, 20)).data.map((r) => [r.id, r]),
    );
    expect(byId.get('adj-a-001')?.employee).toEqual({
      employeeId: 'EMP-001', betterAuthUserId: 'bau-emp-1',
    });
    expect(byId.get('adj-a-001')?.adjustedAt).toBeInstanceOf(Date);
    expect(byId.get('adj-a-002')).toMatchObject({
      dayId: null, originalValue: null, adjustedById: null,
    });
    expect(byId.get('adj-a-003')?.employeeId).toBe('emp-b-001');
    expect(byId.get('adj-a-003')?.employee).toBeNull();
    expect(byId.get('adj-a-003')?.correctedValue).toBeNull();
    expect(byId.get('adj-a-001')?.tenantId).toBe(TENANT_A);
  });
});

describe('checkout-leads golden equivalence', () => {
  const base: FindAllParams = {
    page: 1, perPage: 20, sort: 'lastSeenAt', order: 'desc',
  };
  const ALL_LEADS = [
    'lead-a-007', 'lead-a-002', 'lead-a-001', 'lead-a-004',
    'lead-a-003', 'lead-a-006', 'lead-a-008', 'lead-a-005',
  ];

  it('findAll A lastSeenAt desc (tie id DESC) + pagination', async () => {
    const page1 = await leads.findAll(TENANT_A, { ...base, perPage: 3 });
    expect(page1.data.map((r) => r.id)).toEqual(ALL_LEADS.slice(0, 3));
    expect(page1.meta).toEqual({ total: 8, page: 1, perPage: 3, totalPages: 3 });
    assertZeroDiff(
      'leads A p1',
      await oldLeadFindAll(TENANT_A, { ...base, perPage: 3 }), page1,
    );
    const page3 = await leads.findAll(TENANT_A, { ...base, page: 3, perPage: 3 });
    expect(page3.data.map((r) => r.id)).toEqual(ALL_LEADS.slice(6));
    assertZeroDiff(
      'leads A p3',
      await oldLeadFindAll(TENANT_A, { ...base, page: 3, perPage: 3 }), page3,
    );
    assertZeroDiff(
      'leads A beyond',
      await oldLeadFindAll(TENANT_A, { ...base, page: 99 }),
      await leads.findAll(TENANT_A, { ...base, page: 99 }),
    );
  });

  it('findAll B own rows (same displayId/phone) + C empty', async () => {
    const b = await leads.findAll(TENANT_B, base);
    expect(b.data.map((r) => r.id)).toEqual(['lead-b-002', 'lead-b-001']);
    expect(b.data[0].convertedOrder).toEqual({ id: 'ord-b-001', displayId: 'ORD-1' });
    assertZeroDiff('leads B', await oldLeadFindAll(TENANT_B, base), b);
    const c = await leads.findAll(TENANT_C, base);
    expect(c).toEqual({
      data: [], meta: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    });
    assertZeroDiff('leads C empty', await oldLeadFindAll(TENANT_C, base), c);
  });

  const filterCases: Array<[string, Partial<FindAllParams>, string[]]> = [
    ['filter status PENDING', { status: 'PENDING' }, ['lead-a-007', 'lead-a-001']],
    ['filter status CONVERTED', { status: 'CONVERTED' }, ['lead-a-002', 'lead-a-008']],
    ['filter status NOT_CONVERTED', { status: 'NOT_CONVERTED' }, ['lead-a-003']],
    ['filter status SUPERSEDED', { status: 'SUPERSEDED' }, ['lead-a-004']],
    ['filter status DELETED', { status: 'DELETED' }, ['lead-a-005']],
    ['filter status unknown value', { status: 'UNKNOWN_X' }, ['lead-a-006']],
    ['filter status no match', { status: 'NOPE' }, []],
    ['filter assignedToId cust-a-001', { assignedToId: 'cust-a-001' }, ['lead-a-001']],
    ['filter assignedToId unassigned null', { assignedToId: null },
      ['lead-a-007', 'lead-a-002', 'lead-a-006', 'lead-a-008', 'lead-a-005']],
    // Scalar filter matches the corrupt lead; include stays null.
    ['filter assignedToId corrupt user-b-001 in A', { assignedToId: 'user-b-001' },
      ['lead-a-004']],
    ['filter assignedToId unknown', { assignedToId: 'nope' }, []],
    ['filter status+assigned combined',
      { status: 'PENDING', assignedToId: null }, ['lead-a-007']],
    ['search Bangla name', { search: 'রহিম' }, ['lead-a-001']],
    ['search email case-insensitive', { search: 'RAHIM@EXAMPLE' }, ['lead-a-001']],
    ['search phone via normalised term',
      { search: '01711111111', phoneSearch: '+8801711111111' }, ['lead-a-001']],
    ['search phone fragment LIKE', { search: '9999999', phoneSearch: '9999999' },
      ['lead-a-007']],
    ['search literal 100%_x', { search: '100%_x' }, ['lead-a-002']],
    ['search literal % only', { search: '%' }, ['lead-a-002']],
    ['search literal _ only', { search: '_' }, ['lead-a-002']],
    ['search literal backslash', { search: '\\' }, ['lead-a-007']],
    ['search no match', { search: 'nope-xyz' }, []],
  ];
  it.each(filterCases)('%s', async (label, patch, ids) => {
    const query = { ...base, ...patch };
    const rows = await leads.findAll(TENANT_A, query);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(label, await oldLeadFindAll(TENANT_A, query), rows);
  });

  const sortCases: Array<[string, Partial<FindAllParams>, string[]]> = [
    ['sort lastSeenAt asc (tie id ASC)', { sort: 'lastSeenAt', order: 'asc' },
      ['lead-a-005', 'lead-a-008', 'lead-a-006', 'lead-a-003',
       'lead-a-004', 'lead-a-001', 'lead-a-002', 'lead-a-007']],
    ['sort occurrences desc', { sort: 'occurrences', order: 'desc' },
      ['lead-a-006', 'lead-a-001', 'lead-a-003', 'lead-a-008',
       'lead-a-007', 'lead-a-005', 'lead-a-004', 'lead-a-002']],
    // (name sort omitted from exact-order cases: Bangla name position
    // is DB-collation dependent; phone/occurrences pin NULLS + ties.)
    ['sort occurrences asc (tie id ASC)', { sort: 'occurrences', order: 'asc' },
      ['lead-a-002', 'lead-a-004', 'lead-a-005', 'lead-a-007',
       'lead-a-008', 'lead-a-003', 'lead-a-001', 'lead-a-006']],
    ['sort phone asc NULLS LAST', { sort: 'phone', order: 'asc' },
      ['lead-a-001', 'lead-a-004', 'lead-a-005', 'lead-a-006',
       'lead-a-008', 'lead-a-007', 'lead-a-002', 'lead-a-003']],
    ['sort phone desc NULLS FIRST', { sort: 'phone', order: 'desc' },
      ['lead-a-003', 'lead-a-002', 'lead-a-007', 'lead-a-008',
       'lead-a-006', 'lead-a-005', 'lead-a-004', 'lead-a-001']],
    ['sort displayId asc NULLS LAST', { sort: 'displayId', order: 'asc' },
      ['lead-a-001', 'lead-a-002', 'lead-a-003', 'lead-a-004',
       'lead-a-006', 'lead-a-007', 'lead-a-008', 'lead-a-005']],
    ['sort status asc (tie id ASC)', { sort: 'status', order: 'asc' },
      ['lead-a-002', 'lead-a-008', 'lead-a-005', 'lead-a-003',
       'lead-a-001', 'lead-a-007', 'lead-a-004', 'lead-a-006']],
  ];
  it.each(sortCases)('%s', async (label, patch, ids) => {
    const query = { ...base, ...patch };
    const rows = await leads.findAll(TENANT_A, query);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    assertZeroDiff(label, await oldLeadFindAll(TENANT_A, query), rows);
  });

  it('invalid sort/order throw on both paths', async () => {
    for (const patch of [
      { sort: 'assignedTo' }, { sort: 'bogus' }, { order: 'sideways' },
    ]) {
      const query = { ...base, ...patch };
      await expect(leads.findAll(TENANT_A, query)).rejects.toThrow(/Unknown checkout-lead/);
      await expect(oldLeadFindAll(TENANT_A, query)).rejects.toThrow(/Unknown checkout-lead/);
    }
  });

  it('JSONB + null + include shapes identical (list has no assignedBy)', async () => {
    const byId = new Map(
      (await leads.findAll(TENANT_A, base)).data.map((r) => [r.id, r]),
    );
    expect(byId.get('lead-a-001')).toMatchObject({
      tenantId: TENANT_A, displayId: 'LEAD-1',
      address: { city: 'ঢাকা', street: 'বাসা ১' },
      items: [{ productId: 'p1', qty: 2 }], payload: { utm: 'eid' },
      occurrences: 3, convertedOrder: null,
    });
    expect(byId.get('lead-a-001')?.assignedTo).toEqual({
      id: 'cust-a-001', firstName: 'রহিম', lastName: 'উদ্দিন',
    });
    expect(byId.get('lead-a-001')?.convertedBy).toBeNull();
    expect(byId.get('lead-a-001')?.firstSeenAt).toBeInstanceOf(Date);
    expect('assignedBy' in byId.get('lead-a-001')!).toBe(false);
    // JSON 'null' items and SQL NULL address/payload both -> JS null.
    expect(byId.get('lead-a-002')?.items).toBeNull();
    expect(byId.get('lead-a-002')?.address).toBeNull();
    expect(byId.get('lead-a-002')?.payload).toBeNull();
    expect(byId.get('lead-a-002')?.convertedOrder)
      .toEqual({ id: 'ord-a-001', displayId: 'ORD-1' });
    expect(byId.get('lead-a-003')).toMatchObject({
      phone: null, name: null, email: null, paymentMethod: null,
      fingerprint: null, ctxId: null,
    });
    // Corrupt refs: scalars pass, includes + order null, never B rows.
    expect(byId.get('lead-a-004')?.assignedToId).toBe('user-b-001');
    expect(byId.get('lead-a-004')?.assignedTo).toBeNull();
    expect(byId.get('lead-a-004')?.convertedBy).toBeNull();
    expect(byId.get('lead-a-004')?.convertedOrderId).toBe('ord-b-001');
    expect(byId.get('lead-a-004')?.convertedOrder).toBeNull();
    expect(byId.get('lead-a-005')?.displayId).toBeNull();
    expect(byId.get('lead-a-008')?.convertedOrder).toBeNull();
  });

  it('findOne detail assignedBy / corrupt nulls / miss / cross', async () => {
    const hit = await leads.findOne(TENANT_A, 'lead-a-001');
    expect(hit?.assignedBy).toEqual({
      id: 'cust-a-002', firstName: 'Karim', lastName: 'Hasan',
    });
    assertZeroDiff('lead findOne A', await oldLeadFindOne(TENANT_A, 'lead-a-001'), hit);
    const corrupt = await leads.findOne(TENANT_A, 'lead-a-004');
    expect(corrupt?.assignedTo).toBeNull();
    expect(corrupt?.assignedBy).toBeNull();
    expect(corrupt?.convertedBy).toBeNull();
    expect(corrupt?.convertedOrder).toBeNull();
    assertZeroDiff('lead findOne corrupt', await oldLeadFindOne(TENANT_A, 'lead-a-004'), corrupt);
    const converted = await leads.findOne(TENANT_A, 'lead-a-002');
    expect(converted?.convertedOrder).toEqual({ id: 'ord-a-001', displayId: 'ORD-1' });
    assertZeroDiff('lead findOne converted', await oldLeadFindOne(TENANT_A, 'lead-a-002'), converted);
    expect(await leads.findOne(TENANT_A, 'lead-nope')).toBeNull();
    assertZeroDiff('lead findOne miss', await oldLeadFindOne(TENANT_A, 'lead-nope'), null);
    expect(await leads.findOne(TENANT_A, 'lead-b-001')).toBeNull();
    assertZeroDiff('lead findOne cross', await oldLeadFindOne(TENANT_A, 'lead-b-001'), null);
    expect(await leads.findOne(TENANT_B, 'lead-a-001')).toBeNull();
    assertZeroDiff('lead findOne cross B->A', await oldLeadFindOne(TENANT_B, 'lead-a-001'), null);
    const bOwn = await leads.findOne(TENANT_B, 'lead-b-001');
    expect(bOwn?.assignedTo?.firstName).toBe('B Rahim');
    assertZeroDiff('lead findOne B own', await oldLeadFindOne(TENANT_B, 'lead-b-001'), bOwn);
  });

  it('getSummary A (unknown status excluded) / B / C zeros', async () => {
    const a = await leads.getSummary(TENANT_A);
    expect(a).toEqual({
      pending: 2, converted: 2, superseded: 1, dismissed: 1,
      notConverted: 1, deleted: 1, total: 7,
    });
    assertZeroDiff('lead summary A', await oldLeadSummary(TENANT_A), a);
    const b = await leads.getSummary(TENANT_B);
    expect(b).toEqual({
      pending: 1, converted: 1, superseded: 0, dismissed: 0,
      notConverted: 0, deleted: 0, total: 2,
    });
    assertZeroDiff('lead summary B', await oldLeadSummary(TENANT_B), b);
    const c = await leads.getSummary(TENANT_C);
    expect(c).toEqual({
      pending: 0, converted: 0, superseded: 0, dismissed: 0,
      notConverted: 0, deleted: 0, total: 0,
    });
    assertZeroDiff('lead summary C', await oldLeadSummary(TENANT_C), c);
  });
});

describe('packet-8 tenant isolation (real RLS, ecomate_app NOBYPASSRLS)', () => {
  it('tenant lists contain no tenant B rows (all four modules, as A)', async () => {
    const customerRows = (await customers.findAll(TENANT_A, 1, 20, [], null)).data;
    const mediaRows = (await media.findAll(TENANT_A, 1, 20, {})).data;
    const dayRows = (await attendance.findAll(TENANT_A, 1, 20)).data;
    const adjRows = (await attendance.listAdjustments(TENANT_A, 1, 20)).data;
    const leadRows = (await leads.findAll(TENANT_A, {
      page: 1, perPage: 20, sort: 'lastSeenAt', order: 'desc',
    })).data;
    for (const rows of [mediaRows, dayRows, adjRows, leadRows]) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenantId === TENANT_A)).toBe(true);
      expect(rows.some((r) => r.id.includes('-b-'))).toBe(false);
    }
    // Customer list rows carry no tenantId (pinned PII select).
    expect(customerRows.length).toBeGreaterThan(0);
    expect(customerRows.some((r) => r.id.includes('-b-'))).toBe(false);
    const nested = [
      ...(await media.findOne(TENANT_A, 'm-a-001'))!.attachments,
      ...dayRows.flatMap((d) => d.sessions),
      ...dayRows.flatMap((d) => d.sessions.flatMap((s) => s.breaks)),
    ];
    expect(nested.length).toBeGreaterThan(0);
    expect(nested.every((r) => r.tenantId === TENANT_A)).toBe(true);
  });

  it('no GUC: raw ecomate_app sees 0 rows in all fourteen tenant tables', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      for (const t of TENANT_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c }).toEqual({ table: t, count: 0 });
      }
    } finally {
      await client.end();
    }
  });

  it('catalog: RLS enabled+forced, tenant_isolation policy, guard trigger on all fourteen', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      const r = await client.query(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [TENANT_TABLES],
      );
      expect(r.rows).toHaveLength(TENANT_TABLES.length);
      for (const row of r.rows) {
        expect(row).toMatchObject({
          relrowsecurity: true, relforcerowsecurity: true,
          owner: 'ecomate_owner',
        });
      }
      const pol = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [TENANT_TABLES],
      );
      expect(pol.rowCount).toBe(TENANT_TABLES.length);
      const trg = await client.query(
        `SELECT c.relname FROM pg_trigger tr
         JOIN pg_class c ON c.oid = tr.tgrelid
         WHERE tr.tgname = 'tenant_id_guard' AND NOT tr.tgisinternal
           AND c.relname = ANY($1::text[])`,
        [TENANT_TABLES],
      );
      expect(trg.rowCount).toBe(TENANT_TABLES.length);
    } finally {
      await client.end();
    }
  });

  it('FORCE RLS: owner without GUC sees 0 rows, with GUC A sees A counts only', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      for (const t of TENANT_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c }).toEqual({ table: t, count: 0 });
      }
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      const expected: Record<string, number> = {
        User: 5, Address: 6, CustomerPhone: 4, Media: 10,
        MediaAttachment: 4, Employee: 4, Department: 2, Designation: 1,
        AttendanceDay: 7, AttendanceSession: 4, AttendanceBreak: 3,
        AttendanceAdjustment: 4, CheckoutLead: 8, Order: 2,
      };
      for (const t of TENANT_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c })
          .toEqual({ table: t, count: expected[t] });
      }
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
  });

  it('cross-tenant insert: explicit tenant_id=B under GUC A overwritten to A by guard', async () => {
    const inserted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ tenant_id: string }>(
        `INSERT INTO "Media"
           (tenant_id, id, filename, url, "mimeType", size, "updatedAt")
         VALUES ($1, 'm-cross-001', 'cross.png', 'https://cdn.example.test/x.png',
                 'image/png', 1, now())
         RETURNING tenant_id`,
        [TENANT_B],
      ),
    );
    expect(inserted[0].tenant_id).toBe(TENANT_A);
    expect(await media.findOne(TENANT_B, 'm-cross-001')).toBeNull();
    await db.withTenant(TENANT_A, (tx) =>
      tx.query(`DELETE FROM "Media" WHERE id = 'm-cross-001'`),
    );
  });

  it('insert with no GUC rejected by guard trigger (tenant tables)', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      await expect(
        client.query(
          `INSERT INTO "CheckoutLead" (id, status, "updatedAt")
           VALUES ('lead-noguc-001', 'PENDING', now())`,
        ),
      ).rejects.toThrow(/tenant context missing/);
      await expect(
        client.query(
          `INSERT INTO "AttendanceDay"
             (id, "employeeId", date, status, "updatedAt")
           VALUES ('day-noguc-001', 'emp-a-001', '2026-02-06', 'PRESENT', now())`,
        ),
      ).rejects.toThrow(/tenant context missing/);
    } finally {
      await client.end();
    }
  });

  it('cross-tenant UPDATE/DELETE affect 0 rows (all four modules)', async () => {
    const attempts: Array<[string, unknown[]?]> = [
      [`UPDATE "User" SET "firstName" = 'Hijacked' WHERE id = 'user-b-001' RETURNING id`],
      [`DELETE FROM "Media" WHERE id = 'm-b-001' RETURNING id`],
      [`UPDATE "AttendanceDay" SET note = 'Hijacked' WHERE id = 'day-b-001' RETURNING id`],
      [`DELETE FROM "AttendanceAdjustment" WHERE id = 'adj-b-001' RETURNING id`],
      [`UPDATE "CheckoutLead" SET status = 'DELETED' WHERE id = 'lead-b-001' RETURNING id`],
      [`DELETE FROM "Order" WHERE id = 'ord-b-001' RETURNING id`],
      // Explicit foreign tenant_id in the predicate changes nothing.
      [`DELETE FROM "CustomerPhone" WHERE tenant_id = $1 RETURNING id`, [TENANT_B]],
    ];
    for (const [sql, params] of attempts) {
      const rows = await db.withTenant(TENANT_A, (tx) =>
        tx.query<{ id: string }>(sql, params),
      );
      expect(rows).toHaveLength(0);
    }
    expect((await customers.findOneProfile(TENANT_B, 'user-b-001'))?.firstName)
      .toBe('B Rahim');
    expect((await media.findOne(TENANT_B, 'm-b-001'))?.filename)
      .toBe('ঈদ banner.png');
    expect((await attendance.findAll(TENANT_B, 1, 20)).meta.total).toBe(1);
    expect((await leads.getSummary(TENANT_B)).pending).toBe(1);
  });
});
