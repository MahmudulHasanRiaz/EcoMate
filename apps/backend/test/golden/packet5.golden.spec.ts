import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { AccessPresetsDrizzleRepository } from '../../src/access-presets/access-presets-drizzle.repository';
import { CampaignsDrizzleRepository } from '../../src/campaigns/campaigns-drizzle.repository';
import { JobPostingsDrizzleRepository } from '../../src/job-postings/job-postings-drizzle.repository';
import { NotificationsDrizzleRepository } from '../../src/notifications/notifications-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet-5 batches (PLAN-v3
 * §5/§3, DEC-22): access-presets (findAll+search/findOne),
 * job-postings (listPublic/findPublicBySlug/listAdmin/findAdmin),
 * campaigns (findAllTemplates/findTemplate/findAll/findOne),
 * notifications (findAllSettings/findAllLogs).
 *
 * New path = the real Drizzle repositories on DatabaseService
 * .withTenant (explicit tenant_id predicate + RLS). Old-shape =
 * parameterized SQL on a raw pg client with the tenant GUC set
 * tx-locally by hand and NO explicit tenant predicate anywhere —
 * what Prisma effectively executes under RLS alone — mapped in JS to
 * the Prisma result shape (include nesting, _count, Date, JSONB /
 * text[] passthrough). Canonical-JSON zero-diff required every case.
 *
 * Deliberate deviations, both sides equally: list orderings add the
 * repositories' unique id tiebreaker (and notifications settings the
 * createdAt+id order Prisma leaves unspecified). Production Prisma
 * orders by the sort key only (or not at all for settings), so tie
 * order there is unspecified; seeds include such pairs.
 *
 * Seeds: two tenants with overlapping names/slugs/channel+type,
 * inactive/disabled/draft/expired rows, nulls, createdAt/sortOrder/
 * sentAt ties, JSONB (array/object/empty/SQL NULL/JSON null/
 * primitive), text[] permissions (empty, commas/braces/quotes/
 * Bangla), ILIKE metacharacters (%, _, \) in names/locations,
 * Bangla text, deadline boundary (exactly now / 1ms future), and
 * corrupt cross-tenant FK rows (posting->department/designation,
 * application->posting, campaign->template, both ways) that neither
 * path may surface.
 *
 * Schema DDL is inline (this packet creates only this file); column
 * types/defaults/uniques/FKs mirror prisma/schema.prisma models
 * AccessPreset, Department, Designation, JobPosting, JobApplication
 * (minimal: jobPostingId only — the col the _count touches),
 * EmailTemplate, EmailCampaign (+ CampaignStatus enum),
 * NotificationSetting, NotificationLog; RLS/guard posture mirrors
 * packet4-schema.sql / 0002_rls_and_tenant_guards.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-02-01T10:00:00.000Z');

const PACKET5_TABLES = [
  'AccessPreset', 'Department', 'Designation', 'JobPosting',
  'JobApplication', 'EmailTemplate', 'EmailCampaign',
  'NotificationSetting', 'NotificationLog',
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

CREATE TABLE "AccessPreset" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "description" TEXT,
    "permissions" TEXT[] NOT NULL,
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AccessPreset_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AccessPreset_tenant_id_name_key" ON "AccessPreset"("tenant_id", "name");
CREATE INDEX "AccessPreset_tenant_id_idx" ON "AccessPreset"("tenant_id");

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
CREATE INDEX "Department_tenant_id_idx" ON "Department"("tenant_id");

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
CREATE INDEX "Designation_tenant_id_idx" ON "Designation"("tenant_id");

CREATE TABLE "JobPosting" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "slug" TEXT NOT NULL, "title" TEXT NOT NULL,
    "departmentId" TEXT, "designationId" TEXT,
    "location" TEXT NOT NULL,
    "employmentType" TEXT NOT NULL DEFAULT 'Full-time',
    "salaryMin" INTEGER, "salaryMax" INTEGER, "salaryDisplay" TEXT,
    "description" TEXT NOT NULL, "requirements" TEXT,
    "responsibilities" TEXT, "benefits" JSONB, "deadline" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "sortOrder" INTEGER NOT NULL DEFAULT 0, "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "JobPosting_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "JobPosting_departmentId_fkey" FOREIGN KEY ("departmentId")
      REFERENCES "Department"("id") ON DELETE SET NULL,
    CONSTRAINT "JobPosting_designationId_fkey" FOREIGN KEY ("designationId")
      REFERENCES "Designation"("id") ON DELETE SET NULL
);
CREATE UNIQUE INDEX "JobPosting_tenant_id_slug_key" ON "JobPosting"("tenant_id", "slug");
CREATE INDEX "JobPosting_tenant_id_status_idx" ON "JobPosting"("tenant_id", "status");

-- Minimal JobApplication: only the col the _count.applications touches.
CREATE TABLE "JobApplication" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "jobPostingId" TEXT NOT NULL,
    CONSTRAINT "JobApplication_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "JobApplication_jobPostingId_fkey" FOREIGN KEY ("jobPostingId")
      REFERENCES "JobPosting"("id") ON DELETE CASCADE
);
CREATE INDEX "JobApplication_tenant_id_jobPostingId_idx"
  ON "JobApplication"("tenant_id", "jobPostingId");

CREATE TABLE "EmailTemplate" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL, "variables" JSONB DEFAULT '[]'::jsonb,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "EmailTemplate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EmailTemplate_tenant_id_name_key" ON "EmailTemplate"("tenant_id", "name");
CREATE INDEX "EmailTemplate_tenant_id_idx" ON "EmailTemplate"("tenant_id");

CREATE TYPE "CampaignStatus" AS ENUM ('draft','scheduled','sending','sent','cancelled');

CREATE TABLE "EmailCampaign" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "subject" TEXT NOT NULL,
    "templateId" TEXT, "content" TEXT,
    "recipients" JSONB DEFAULT '[]'::jsonb,
    "segmentFilter" JSONB DEFAULT '{}'::jsonb,
    "scheduledAt" TIMESTAMP(3), "sentAt" TIMESTAMP(3),
    "status" "CampaignStatus" NOT NULL DEFAULT 'draft',
    "totalSent" INTEGER NOT NULL DEFAULT 0,
    "totalFailed" INTEGER NOT NULL DEFAULT 0, "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "EmailCampaign_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmailCampaign_templateId_fkey" FOREIGN KEY ("templateId")
      REFERENCES "EmailTemplate"("id") ON DELETE SET NULL
);
CREATE INDEX "EmailCampaign_tenant_id_status_idx" ON "EmailCampaign"("tenant_id", "status");
CREATE INDEX "EmailCampaign_tenant_id_createdAt_idx" ON "EmailCampaign"("tenant_id", "createdAt");

CREATE TABLE "NotificationSetting" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "channel" TEXT NOT NULL, "type" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "config" JSONB DEFAULT '{}'::jsonb,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "NotificationSetting_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "NotificationSetting_tenant_id_channel_type_key"
  ON "NotificationSetting"("tenant_id", "channel", "type");
CREATE INDEX "NotificationSetting_tenant_id_idx" ON "NotificationSetting"("tenant_id");

CREATE TABLE "NotificationLog" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "channel" TEXT NOT NULL, "eventType" TEXT NOT NULL,
    "recipient" TEXT NOT NULL, "subject" TEXT, "content" TEXT,
    "status" TEXT NOT NULL DEFAULT 'sent', "error" TEXT,
    "metadata" JSONB DEFAULT '{}'::jsonb,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "NotificationLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "NotificationLog_tenant_id_channel_status_idx"
  ON "NotificationLog"("tenant_id", "channel", "status");
CREATE INDEX "NotificationLog_tenant_id_recipient_idx" ON "NotificationLog"("tenant_id", "recipient");
CREATE INDEX "NotificationLog_tenant_id_sentAt_idx" ON "NotificationLog"("tenant_id", "sentAt");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'AccessPreset','Department','Designation','JobPosting','JobApplication',
    'EmailTemplate','EmailCampaign','NotificationSetting','NotificationLog'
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
let presets: AccessPresetsDrizzleRepository;
let postings: JobPostingsDrizzleRepository;
let campaigns: CampaignsDrizzleRepository;
let notifications: NotificationsDrizzleRepository;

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
    applicationName: 'ecomate-golden-packet5',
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
// JSONB seed values are pre-stringified: node-pg would otherwise send a
// JS array as a Postgres array literal. The string 'null' stores a JSON
// null (distinct from SQL NULL, which the JS null below stores).
const J = (v: unknown) => JSON.stringify(v);

async function seedAll(): Promise<void> {
  // --- access presets (createdAt tie a-002/a-003; overlapping names
  // in B; ILIKE metachars in name/description; permissions empty /
  // comma-brace-quote-Bangla elements; null description; isSystem) ---
  await seed(TENANT_A, 'AccessPreset', [
    { id: 'ap-a-001', name: 'অর্ডার টিম', description: 'অর্ডার দেখা ও আপডেট', permissions: ['orders:read', 'orders:update'], isSystem: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-05') },
    { id: 'ap-a-002', name: 'Manager_100%', description: null, permissions: [], isSystem: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'ap-a-003', name: 'manager backup', description: 'Contains 100%_x \\ path ঢাকা', permissions: ['a,b', '{brace}', 'quote"x', 'বাংলা:পড়ুন'], isSystem: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-04') },
    { id: 'ap-a-004', name: 'Support', description: 'SUPPORT desk', permissions: ['support:read'], isSystem: false, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
  ]);
  await seed(TENANT_B, 'AccessPreset', [
    { id: 'ap-b-001', name: 'অর্ডার টিম', description: null, permissions: ['orders:read'], isSystem: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'ap-b-002', name: 'Manager_100%', description: 'B manager', permissions: ['*'], isSystem: false, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);

  // --- departments / designations (overlapping name+slug in B) ---
  await seed(TENANT_A, 'Department', [
    { id: 'dept-a-001', name: 'বিক্রয়', slug: 'sales', description: 'বিক্রয় বিভাগ', isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'dept-a-002', name: 'Operations', slug: 'ops', description: null, isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);
  await seed(TENANT_B, 'Department', [
    { id: 'dept-b-001', name: 'বিক্রয়', slug: 'sales', description: null, isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'dept-b-002', name: 'B Only', slug: 'b-only', description: null, isActive: false, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);
  await seed(TENANT_A, 'Designation', [
    { id: 'des-a-001', name: 'ম্যানেজার', slug: 'manager', level: 5, isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'des-a-002', name: 'Executive', slug: 'exec', level: 2, isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);
  await seed(TENANT_B, 'Designation', [
    { id: 'des-b-001', name: 'ম্যানেজার', slug: 'manager', level: 9, isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);

  // --- job postings. NOW = 2026-02-01T10:00Z. Public A =
  // a-006 (deadline NOW+1ms), a-002 (null deadline), a-001 (future);
  // a-005 deadline exactly NOW (excluded, gt), a-004 expired,
  // a-003 DRAFT, a-007 CLOSED. sortOrder+createdAt tie a-001/a-002.
  // benefits array/object/SQL NULL/JSON null/primitive/empty/{}. ---
  const jpNulls = {
    departmentId: null, designationId: null, salaryMin: null,
    salaryMax: null, salaryDisplay: null, requirements: null,
    responsibilities: null, benefits: null, deadline: null,
    createdById: null,
  };
  await seed(TENANT_A, 'JobPosting', [
    { ...jpNulls, id: 'jp-a-001', slug: 'sales-manager', title: 'বিক্রয় ম্যানেজার', departmentId: 'dept-a-001', designationId: 'des-a-001', location: 'ঢাকা, বাংলাদেশ', employmentType: 'Full-time', salaryMin: 50000, salaryMax: 80000, salaryDisplay: '৳৫০,০০০–৮০,০০০', description: 'বিক্রয় দল পরিচালনা', requirements: '৩ বছরের অভিজ্ঞতা', responsibilities: 'টার্গেট পূরণ', benefits: J(['ঈদ বোনাস', 'মেডিকেল', null]), deadline: T('2026-03-01'), status: 'PUBLISHED', sortOrder: 1, createdById: 'user-1', createdAt: T('2026-01-03'), updatedAt: T('2026-01-05') },
    { ...jpNulls, id: 'jp-a-002', slug: 'ops-exec', title: 'Operations Executive', departmentId: 'dept-a-002', designationId: 'des-a-002', location: 'Dhaka (100%_Remote)', employmentType: 'Part-time', description: 'Ops work', benefits: J({ remote: true, allowance: 5000, note: null }), status: 'PUBLISHED', sortOrder: 1, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { ...jpNulls, id: 'jp-a-003', slug: 'draft-role', title: 'Draft Role', location: 'Chattogram', employmentType: 'Full-time', salaryMin: 0, salaryMax: 0, description: 'Not yet', deadline: T('2026-03-01'), status: 'DRAFT', sortOrder: 0, createdAt: T('2026-01-05'), updatedAt: T('2026-01-05') },
    { ...jpNulls, id: 'jp-a-004', slug: 'expired-role', title: 'Expired Role', departmentId: 'dept-a-001', location: 'Dhaka', employmentType: 'Full-time', description: 'Old', benefits: 'null', deadline: T('2026-01-15'), status: 'PUBLISHED', sortOrder: 0, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
    // Corrupt: tenant A posting pointing at tenant B dept+designation.
    { ...jpNulls, id: 'jp-a-005', slug: 'boundary-role', title: 'Boundary Role', departmentId: 'dept-b-001', designationId: 'des-b-001', location: 'Khulna_100%', employmentType: 'Contract', description: 'Boundary', benefits: J('legacy-benefits'), deadline: NOW.toISOString(), status: 'PUBLISHED', sortOrder: 0, createdAt: T('2026-01-06'), updatedAt: T('2026-01-06') },
    // Corrupt designation only; deadline 1ms after NOW (still public).
    { ...jpNulls, id: 'jp-a-006', slug: 'future-role', title: 'ভবিষ্যৎ পদ', departmentId: 'dept-a-002', designationId: 'des-b-001', location: 'ঢাকা', employmentType: 'Full-time', description: 'শীঘ্রই', benefits: J([]), deadline: '2026-02-01T10:00:00.001Z', status: 'PUBLISHED', sortOrder: 0, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { ...jpNulls, id: 'jp-a-007', slug: 'closed-role', title: 'Closed Role', location: 'Sylhet', employmentType: 'Full-time', description: 'Done', benefits: J({}), deadline: T('2026-03-01'), status: 'CLOSED', sortOrder: 2, createdAt: T('2026-01-07'), updatedAt: T('2026-01-07') },
  ]);
  await seed(TENANT_B, 'JobPosting', [
    { ...jpNulls, id: 'jp-b-001', slug: 'sales-manager', title: 'বিক্রয় ম্যানেজার', departmentId: 'dept-b-001', designationId: 'des-b-001', location: 'ঢাকা, বাংলাদেশ', employmentType: 'Full-time', description: 'B posting', benefits: J(['B bonus']), status: 'PUBLISHED', sortOrder: 1, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { ...jpNulls, id: 'jp-b-002', slug: 'b-draft', title: 'B Draft', location: 'Dhaka', employmentType: 'Full-time', description: 'B draft', status: 'DRAFT', sortOrder: 0, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
    // Corrupt: tenant B posting pointing at tenant A dept+designation.
    { ...jpNulls, id: 'jp-b-003', slug: 'corrupt-b', title: 'Corrupt B', departmentId: 'dept-a-001', designationId: 'des-a-001', location: 'Dhaka', employmentType: 'Full-time', description: 'Corrupt', status: 'PUBLISHED', sortOrder: 0, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
  ]);
  await seed(TENANT_A, 'JobApplication', [
    { id: 'ja-a-001', jobPostingId: 'jp-a-001' },
    { id: 'ja-a-002', jobPostingId: 'jp-a-001' },
    { id: 'ja-a-003', jobPostingId: 'jp-a-005' },
    // Corrupt: tenant A application pointing at tenant B posting.
    { id: 'ja-a-corrupt', jobPostingId: 'jp-b-001' },
  ]);
  await seed(TENANT_B, 'JobApplication', [
    { id: 'ja-b-001', jobPostingId: 'jp-b-001' },
    // Corrupt: tenant B application pointing at tenant A posting.
    { id: 'ja-b-corrupt', jobPostingId: 'jp-a-001' },
  ]);

  // --- email templates (createdAt tie a-002/a-003; overlapping name
  // in B; inactive a-002; variables array/empty/object/SQL NULL/
  // JSON null/primitive) ---
  await seed(TENANT_A, 'EmailTemplate', [
    { id: 'tpl-a-001', name: 'ঈদ অফার', subject: 'ঈদের শুভেচ্ছা, {{name}}', body: '<p>আসসালামু আলাইকুম {{name}}</p>', variables: J(['name', 'ঈদ']), isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-05') },
    { id: 'tpl-a-002', name: 'Welcome', subject: 'Welcome', body: '<p>Hi</p>', variables: J([]), isActive: false, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'tpl-a-003', name: 'Welcome 2', subject: 'Welcome again', body: '<p>Hi {{x}}</p>', variables: J({ x: 'string', nested: { y: [1, null] } }), isActive: true, createdAt: T('2026-01-02'), updatedAt: T('2026-01-04') },
    { id: 'tpl-a-004', name: 'Null Vars', subject: 'Null', body: '<p>n</p>', variables: null, isActive: true, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
    { id: 'tpl-a-005', name: 'Json Null Vars', subject: 'JN', body: '<p>jn</p>', variables: 'null', isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'tpl-a-006', name: 'Primitive Vars', subject: 'Prim', body: '<p>p</p>', variables: J('legacy-vars'), isActive: false, createdAt: T('2026-01-06'), updatedAt: T('2026-01-06') },
  ]);
  await seed(TENANT_B, 'EmailTemplate', [
    { id: 'tpl-b-001', name: 'ঈদ অফার', subject: 'B ঈদ', body: '<p>B</p>', variables: J(['name']), isActive: true, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'tpl-b-002', name: 'Welcome', subject: 'B Welcome', body: '<p>B hi</p>', variables: J([]), isActive: true, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);

  // --- email campaigns (createdAt tie a-002/a-003; every enum
  // status; null template/content/dates/createdBy; recipients +
  // segmentFilter JSONB variants; corrupt template both ways) ---
  const cmpNulls = {
    templateId: null, content: null, scheduledAt: null, sentAt: null,
    createdBy: null,
  };
  await seed(TENANT_A, 'EmailCampaign', [
    { ...cmpNulls, id: 'cmp-a-001', name: 'ঈদ ক্যাম্পেইন', subject: 'ঈদ অফার চলছে', templateId: 'tpl-a-001', content: '<p>অফার</p>', recipients: J(['a@example.test', 'বাংলা@example.test']), segmentFilter: J({ tag: 'vip', minOrders: 3 }), scheduledAt: T('2026-03-01'), sentAt: T('2026-03-01'), status: 'sent', totalSent: 100, totalFailed: 2, createdBy: 'user-1', createdAt: T('2026-01-03'), updatedAt: T('2026-01-05') },
    { ...cmpNulls, id: 'cmp-a-002', name: 'Draft Campaign', subject: 'Draft', recipients: J([]), segmentFilter: J({}), status: 'draft', totalSent: 0, totalFailed: 0, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    // Corrupt: tenant A campaign pointing at tenant B template.
    { ...cmpNulls, id: 'cmp-a-003', name: 'Scheduled Campaign', subject: 'Later', templateId: 'tpl-b-001', content: '<p>later</p>', recipients: null, segmentFilter: 'null', scheduledAt: T('2026-04-01'), status: 'scheduled', totalSent: 0, totalFailed: 0, createdAt: T('2026-01-02'), updatedAt: T('2026-01-04') },
    { ...cmpNulls, id: 'cmp-a-004', name: 'Cancelled Campaign', subject: 'Stop', templateId: 'tpl-a-002', recipients: J('legacy-recipients'), segmentFilter: J([{ field: 'city', value: 'ঢাকা' }]), scheduledAt: T('2026-01-10'), status: 'cancelled', totalSent: 0, totalFailed: 0, createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
    { ...cmpNulls, id: 'cmp-a-005', name: 'Sending Campaign', subject: 'Now', templateId: 'tpl-a-001', content: '<p>now</p>', recipients: J(['x@example.test']), segmentFilter: J({}), sentAt: T('2026-01-06'), status: 'sending', totalSent: 5, totalFailed: 1, createdBy: 'user-2', createdAt: T('2026-01-06'), updatedAt: T('2026-01-06') },
  ]);
  await seed(TENANT_B, 'EmailCampaign', [
    { ...cmpNulls, id: 'cmp-b-001', name: 'ঈদ ক্যাম্পেইন', subject: 'B ঈদ', templateId: 'tpl-b-001', content: '<p>B</p>', recipients: J(['b@example.test']), segmentFilter: J({}), sentAt: T('2026-03-01'), status: 'sent', totalSent: 7, totalFailed: 0, createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    // Corrupt: tenant B campaign pointing at tenant A template.
    { ...cmpNulls, id: 'cmp-b-002', name: 'B Draft', subject: 'B draft', templateId: 'tpl-a-001', recipients: J([]), segmentFilter: J({}), status: 'draft', totalSent: 0, totalFailed: 0, createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);

  // --- notification settings (createdAt tie a-001/a-003; same
  // channel+type in B; disabled a-002; config object/{}/SQL NULL/
  // JSON null/array/primitive) ---
  await seed(TENANT_A, 'NotificationSetting', [
    { id: 'ns-a-001', channel: 'email', type: 'order_confirmation', enabled: true, config: J({ from: 'shop@example.test', locale: 'বাংলা', retries: 3 }), createdAt: T('2026-01-02'), updatedAt: T('2026-01-05') },
    { id: 'ns-a-002', channel: 'sms', type: 'otp', enabled: false, config: J({}), createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
    { id: 'ns-a-003', channel: 'email', type: 'promotion', enabled: true, config: null, createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'ns-a-004', channel: 'push', type: 'system', enabled: true, config: 'null', createdAt: T('2026-01-03'), updatedAt: T('2026-01-03') },
    { id: 'ns-a-005', channel: 'whatsapp', type: 'order_update', enabled: false, config: J(['template-1', null]), createdAt: T('2026-01-04'), updatedAt: T('2026-01-04') },
    { id: 'ns-a-006', channel: 'telegram', type: 'alert', enabled: true, config: J('legacy-config'), createdAt: T('2026-01-05'), updatedAt: T('2026-01-05') },
  ]);
  await seed(TENANT_B, 'NotificationSetting', [
    { id: 'ns-b-001', channel: 'email', type: 'order_confirmation', enabled: false, config: J({ from: 'b@example.test' }), createdAt: T('2026-01-02'), updatedAt: T('2026-01-02') },
    { id: 'ns-b-002', channel: 'sms', type: 'otp', enabled: true, config: J({ sender: 'B' }), createdAt: T('2026-01-01'), updatedAt: T('2026-01-01') },
  ]);

  // --- notification logs (sentAt tie a-001/a-002; same
  // channel/status/recipient in B; null subject/content/error;
  // metadata object/{}/SQL NULL/JSON null/array/primitive) ---
  const nlNulls = { subject: null, content: null, error: null };
  await seed(TENANT_A, 'NotificationLog', [
    { ...nlNulls, id: 'nl-a-001', channel: 'email', eventType: 'order_confirmation', recipient: 'customer@example.test', subject: 'অর্ডার নিশ্চিত হয়েছে', content: 'ধন্যবাদ! আপনার অর্ডার পেয়েছি।', status: 'sent', metadata: J({ performedBy: 'user-1', orderId: 'ord-1' }), sentAt: T('2026-02-03') },
    { ...nlNulls, id: 'nl-a-002', channel: 'sms', eventType: 'otp', recipient: '+8801000000000', content: 'আপনার কোড ১২৩৪৫৬', status: 'failed', error: 'gateway timeout', metadata: J({}), sentAt: T('2026-02-03') },
    { ...nlNulls, id: 'nl-a-003', channel: 'email', eventType: 'promotion', recipient: 'customer@example.test', subject: 'অফার', status: 'sent', metadata: null, sentAt: T('2026-02-01') },
    { ...nlNulls, id: 'nl-a-004', channel: 'push', eventType: 'system', recipient: 'device-1', status: 'queued', metadata: 'null', sentAt: T('2026-02-04') },
    { ...nlNulls, id: 'nl-a-005', channel: 'email', eventType: 'order_confirmation', recipient: 'other@example.test', subject: 'অর্ডার', content: 'ব্যর্থ', status: 'failed', error: 'মেইলবক্স পূর্ণ', metadata: J(['retry', 2]), sentAt: T('2026-02-02') },
    { ...nlNulls, id: 'nl-a-006', channel: 'whatsapp', eventType: 'order_update', recipient: '+8801000000000', content: 'আপডেট', status: 'sent', metadata: J('legacy-meta'), sentAt: T('2026-02-05') },
  ]);
  await seed(TENANT_B, 'NotificationLog', [
    { ...nlNulls, id: 'nl-b-001', channel: 'email', eventType: 'order_confirmation', recipient: 'customer@example.test', subject: 'B অর্ডার', status: 'sent', metadata: J({ performedBy: 'user-9' }), sentAt: T('2026-02-03') },
    { ...nlNulls, id: 'nl-b-002', channel: 'sms', eventType: 'otp', recipient: '+8801000000000', status: 'failed', error: 'B error', metadata: J({}), sentAt: T('2026-02-06') },
  ]);
}

/* ---------------- old-shape (Prisma semantics, RLS only) ----------------
 * Raw pg client, tx-local GUC set by hand, NO tenant_id predicate in
 * any query below (joins/counts/department lookup included).
 * Timestamps read AT TIME ZONE 'UTC' (Prisma reads TIMESTAMP(3) wall
 * time as UTC), JSONB/text[] passed through as pg parses them,
 * _count/include nesting assembled in JS. */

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

/** Paginated old-shape page: data SQL + count SQL share where/params. */
async function oldPage<T>(
  q: Q,
  selectFrom: string,
  where: string,
  params: unknown[],
  orderBy: string,
  page: number,
  perPage: number,
  map: (row: Record<string, unknown>) => T,
  countFrom = selectFrom,
) {
  const rows = await q(
    `SELECT ${selectFrom} ${where} ORDER BY ${orderBy} ` +
      `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, perPage, (page - 1) * perPage],
  );
  const countRows = await q(
    `SELECT count(*)::int AS total FROM ${countFrom} ${where}`,
    params,
  );
  const total = countRows[0].total as number;
  return {
    data: rows.map(map),
    meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
  };
}

/* access presets */
const AP_COLS =
  `ap.tenant_id AS "tenantId", ap.id, ap.name, ap.description,
   ap.permissions, ap."isSystem",
   (ap."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (ap."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

async function oldPresetsFindAll(
  tenantId: string, page: number, perPage: number, search?: string,
) {
  return oldTx(tenantId, (q) => {
    const params: unknown[] = [];
    let where = '';
    if (search) {
      params.push(`%${escapeLike(search)}%`);
      where =
        `WHERE (ap.name ILIKE $1 ESCAPE '\\' ` +
        `OR ap.description ILIKE $1 ESCAPE '\\')`;
    }
    return oldPage(
      q, `${AP_COLS} FROM "AccessPreset" ap`, where, params,
      'ap."createdAt" DESC, ap.id DESC', page, perPage, (r) => r,
      '"AccessPreset" ap',
    );
  });
}

async function oldPresetsFindOne(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${AP_COLS} FROM "AccessPreset" ap WHERE ap.id = $1 LIMIT 1`, [id]),
  );
  return rows.length > 0 ? rows[0] : null;
}

/* job postings */
const JP_COLS =
  `jp.tenant_id AS "tenantId", jp.id, jp.slug, jp.title,
   jp."departmentId", jp."designationId", jp.location,
   jp."employmentType", jp."salaryMin", jp."salaryMax",
   jp."salaryDisplay", jp.description, jp.requirements,
   jp.responsibilities, jp.benefits,
   (jp.deadline AT TIME ZONE 'UTC') AS deadline, jp.status,
   jp."sortOrder", jp."createdById",
   (jp."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (jp."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt",
   d.id AS "deptId", d.name AS "deptName", d.slug AS "deptSlug",
   des.id AS "desigId", des.name AS "desigName", des.slug AS "desigSlug"`;
const JP_JOINS =
  `LEFT JOIN "Department" d ON d.id = jp."departmentId" ` +
  `LEFT JOIN "Designation" des ON des.id = jp."designationId"`;
const JP_ORDER = 'jp."sortOrder" ASC, jp."createdAt" DESC, jp.id DESC';

function mapOldPosting(row: Record<string, unknown>, withCount: boolean) {
  const { deptId, deptName, deptSlug, desigId, desigName, desigSlug,
    applicationsCount, ...r } = row;
  const rel = (id: unknown, name: unknown, slug: unknown) =>
    id == null ? null : { id, name, slug };
  return {
    ...r,
    department: rel(deptId, deptName, deptSlug),
    designation: rel(desigId, desigName, desigSlug),
    ...(withCount ? { _count: { applications: applicationsCount } } : {}),
  };
}

async function oldPostingsListPublic(
  tenantId: string,
  query: { department?: string; type?: string; location?: string; page: number; perPage: number; now: Date },
) {
  return oldTx(tenantId, async (q) => {
    const params: unknown[] = [query.now.toISOString()];
    const conditions = [
      `jp.status = 'PUBLISHED'`,
      `(jp.deadline IS NULL OR jp.deadline > ($1::timestamptz AT TIME ZONE 'UTC'))`,
    ];
    if (query.type) {
      params.push(query.type);
      conditions.push(`jp."employmentType" = $${params.length}`);
    }
    if (query.location) {
      params.push(`%${escapeLike(query.location)}%`);
      conditions.push(`jp.location ILIKE $${params.length} ESCAPE '\\'`);
    }
    if (query.department) {
      const dept = await q(
        `SELECT id FROM "Department" WHERE id = $1 OR slug = $1 LIMIT 1`,
        [query.department],
      );
      if (dept.length === 0) {
        return { data: [], meta: { total: 0, page: query.page, perPage: query.perPage, totalPages: 0 } };
      }
      params.push(dept[0].id);
      conditions.push(`jp."departmentId" = $${params.length}`);
    }
    return oldPage(
      q, `${JP_COLS} FROM "JobPosting" jp ${JP_JOINS}`,
      `WHERE ${conditions.join(' AND ')}`, params, JP_ORDER,
      query.page, query.perPage, (r) => mapOldPosting(r, false),
      '"JobPosting" jp',
    );
  });
}

async function oldPostingsFindPublicBySlug(tenantId: string, slug: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(
      `SELECT ${JP_COLS} FROM "JobPosting" jp ${JP_JOINS} WHERE jp.slug = $1 LIMIT 1`,
      [slug],
    ),
  );
  return rows.length > 0 ? mapOldPosting(rows[0], false) : null;
}

const JP_ADMIN_COLS =
  `${JP_COLS},
   (SELECT count(*)::int FROM "JobApplication" ja
     WHERE ja."jobPostingId" = jp.id) AS "applicationsCount"`;

async function oldPostingsListAdmin(
  tenantId: string, query: { status?: string; page: number; perPage: number },
) {
  return oldTx(tenantId, (q) => {
    const params: unknown[] = [];
    let where = '';
    if (query.status) {
      params.push(query.status);
      where = 'WHERE jp.status = $1';
    }
    return oldPage(
      q, `${JP_ADMIN_COLS} FROM "JobPosting" jp ${JP_JOINS}`, where, params,
      JP_ORDER, query.page, query.perPage, (r) => mapOldPosting(r, true),
      '"JobPosting" jp',
    );
  });
}

async function oldPostingsFindAdmin(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(
      `SELECT ${JP_ADMIN_COLS} FROM "JobPosting" jp ${JP_JOINS} WHERE jp.id = $1 LIMIT 1`,
      [id],
    ),
  );
  return rows.length > 0 ? mapOldPosting(rows[0], true) : null;
}

/* campaigns */
const TPL_COLS =
  `t.tenant_id AS "tenantId", t.id, t.name, t.subject, t.body,
   t.variables, t."isActive",
   (t."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (t."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

async function oldTemplatesFindAll(tenantId: string) {
  return oldTx(tenantId, (q) =>
    q(`SELECT ${TPL_COLS} FROM "EmailTemplate" t
       ORDER BY t."createdAt" DESC, t.id DESC`),
  );
}

async function oldTemplatesFindOne(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(`SELECT ${TPL_COLS} FROM "EmailTemplate" t WHERE t.id = $1 LIMIT 1`, [id]),
  );
  return rows.length > 0 ? rows[0] : null;
}

const CMP_COLS =
  `c.tenant_id AS "tenantId", c.id, c.name, c.subject, c."templateId",
   c.content, c.recipients, c."segmentFilter",
   (c."scheduledAt" AT TIME ZONE 'UTC') AS "scheduledAt",
   (c."sentAt" AT TIME ZONE 'UTC') AS "sentAt", c.status,
   c."totalSent", c."totalFailed", c."createdBy",
   (c."createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   (c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

async function oldCampaignsFindAll(
  tenantId: string, page: number, perPage: number, status?: string,
) {
  return oldTx(tenantId, (q) => {
    const params: unknown[] = [];
    let where = '';
    if (status) {
      params.push(status);
      where = 'WHERE c.status = $1::"CampaignStatus"';
    }
    return oldPage(
      q,
      `${CMP_COLS}, t.id AS "templateRowId", t.name AS "templateName" ` +
        `FROM "EmailCampaign" c ` +
        `LEFT JOIN "EmailTemplate" t ON t.id = c."templateId"`,
      where, params, 'c."createdAt" DESC, c.id DESC', page, perPage,
      (row) => {
        const { templateRowId, templateName, ...r } = row;
        return {
          ...r,
          template: templateRowId == null
            ? null
            : { id: templateRowId, name: templateName },
        };
      },
      '"EmailCampaign" c',
    );
  });
}

async function oldCampaignsFindOne(tenantId: string, id: string) {
  const rows = await oldTx(tenantId, (q) =>
    q(
      `SELECT ${CMP_COLS},
              t.tenant_id AS "tplTenantId", t.id AS "tplId",
              t.name AS "tplName", t.subject AS "tplSubject",
              t.body AS "tplBody", t.variables AS "tplVariables",
              t."isActive" AS "tplIsActive",
              (t."createdAt" AT TIME ZONE 'UTC') AS "tplCreatedAt",
              (t."updatedAt" AT TIME ZONE 'UTC') AS "tplUpdatedAt"
       FROM "EmailCampaign" c
       LEFT JOIN "EmailTemplate" t ON t.id = c."templateId"
       WHERE c.id = $1 LIMIT 1`,
      [id],
    ),
  );
  if (rows.length === 0) return null;
  const { tplTenantId, tplId, tplName, tplSubject, tplBody, tplVariables,
    tplIsActive, tplCreatedAt, tplUpdatedAt, ...r } = rows[0];
  return {
    ...r,
    template: tplId == null
      ? null
      : {
          tenantId: tplTenantId, id: tplId, name: tplName,
          subject: tplSubject, body: tplBody, variables: tplVariables,
          isActive: tplIsActive, createdAt: tplCreatedAt,
          updatedAt: tplUpdatedAt,
        },
  };
}

/* notifications */
const NS_COLS =
  `tenant_id AS "tenantId", id, channel, type, enabled, config,
   ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
   ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

async function oldSettingsFindAll(tenantId: string) {
  return oldTx(tenantId, (q) =>
    q(`SELECT ${NS_COLS} FROM "NotificationSetting"
       ORDER BY "createdAt" ASC, id ASC`),
  );
}

const NL_COLS =
  `tenant_id AS "tenantId", id, channel, "eventType", recipient,
   subject, content, status, error, metadata,
   ("sentAt" AT TIME ZONE 'UTC') AS "sentAt"`;

async function oldLogsFindAll(
  tenantId: string, page: number, perPage: number,
  channel?: string, status?: string,
) {
  return oldTx(tenantId, (q) => {
    const params: unknown[] = [];
    const conditions: string[] = [];
    if (channel) {
      params.push(channel);
      conditions.push(`channel = $${params.length}`);
    }
    if (status) {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return oldPage(
      q, `${NL_COLS} FROM "NotificationLog"`, where, params,
      '"sentAt" DESC, id DESC', page, perPage, (r) => r,
      '"NotificationLog"',
    );
  });
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet5] mode=${golden.mode} server=${golden.serverVersion}`);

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
  presets = new AccessPresetsDrizzleRepository(db);
  postings = new JobPostingsDrizzleRepository(db);
  campaigns = new CampaignsDrizzleRepository(db);
  notifications = new NotificationsDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

describe('access-presets golden equivalence', () => {
  it('findAll A page1 (createdAt tie id DESC) + page2 + beyond', async () => {
    const page1 = await presets.findAll(TENANT_A, 1, 3);
    expect(page1.data.map((r) => r.id)).toEqual(['ap-a-004', 'ap-a-001', 'ap-a-003']);
    expect(page1.meta).toEqual({ total: 4, page: 1, perPage: 3, totalPages: 2 });
    assertZeroDiff('presets findAll A p1', await oldPresetsFindAll(TENANT_A, 1, 3), page1);
    const page2 = await presets.findAll(TENANT_A, 2, 3);
    expect(page2.data.map((r) => r.id)).toEqual(['ap-a-002']);
    assertZeroDiff('presets findAll A p2', await oldPresetsFindAll(TENANT_A, 2, 3), page2);
    assertZeroDiff('presets findAll A beyond', await oldPresetsFindAll(TENANT_A, 99, 3), await presets.findAll(TENANT_A, 99, 3));
  });

  it('findAll B (same names as A)', async () => {
    assertZeroDiff('presets findAll B', await oldPresetsFindAll(TENANT_B, 1, 20), await presets.findAll(TENANT_B, 1, 20));
  });

  const searchCases: Array<[string, string, string | undefined, string[]]> = [
    ['search Bangla name', TENANT_A, 'অর্ডার', ['ap-a-001']],
    ['search manager case-insensitive', TENANT_A, 'MANAGER', ['ap-a-003', 'ap-a-002']],
    ['search support name+description', TENANT_A, 'support', ['ap-a-004']],
    ['search literal 100% (name+description)', TENANT_A, '100%', ['ap-a-003', 'ap-a-002']],
    ['search literal 100%_x underscore', TENANT_A, '100%_x', ['ap-a-003']],
    ['search literal backslash', TENANT_A, '\\', ['ap-a-003']],
    ['search empty = no filter', TENANT_A, '', ['ap-a-004', 'ap-a-001', 'ap-a-003', 'ap-a-002']],
    ['search no match', TENANT_A, 'nope-xyz', []],
    ['search B Bangla own only', TENANT_B, 'অর্ডার', ['ap-b-001']],
  ];
  it.each(searchCases)('%s', async (label, tenantId, search, ids) => {
    const rows = await presets.findAll(tenantId, 1, 20, search);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(label, await oldPresetsFindAll(tenantId, 1, 20, search), rows);
  });

  it('permissions text[]: empty / comma-brace-quote-Bangla / system, null description', async () => {
    const byId = new Map((await presets.findAll(TENANT_A, 1, 20)).data.map((r) => [r.id, r]));
    expect(byId.get('ap-a-002')?.permissions).toEqual([]);
    expect(byId.get('ap-a-002')?.description).toBeNull();
    expect(byId.get('ap-a-003')?.permissions).toEqual(['a,b', '{brace}', 'quote"x', 'বাংলা:পড়ুন']);
    expect(byId.get('ap-a-001')?.isSystem).toBe(true);
    expect(byId.get('ap-a-001')?.createdAt).toBeInstanceOf(Date);
  });

  it('findOne hit / miss / cross-tenant', async () => {
    assertZeroDiff('preset findOne A', await oldPresetsFindOne(TENANT_A, 'ap-a-001'), await presets.findOne(TENANT_A, 'ap-a-001'));
    expect(await presets.findOne(TENANT_A, 'ap-nope')).toBeNull();
    assertZeroDiff('preset findOne miss', await oldPresetsFindOne(TENANT_A, 'ap-nope'), null);
    expect(await presets.findOne(TENANT_A, 'ap-b-001')).toBeNull();
    assertZeroDiff('preset findOne cross', await oldPresetsFindOne(TENANT_A, 'ap-b-001'), null);
    expect(await presets.findOne(TENANT_B, 'ap-a-001')).toBeNull();
    assertZeroDiff('preset findOne cross B->A', await oldPresetsFindOne(TENANT_B, 'ap-a-001'), null);
  });
});

describe('job-postings golden equivalence', () => {
  const pub = (tenantId: string, q: Record<string, unknown> = {}) =>
    postings.listPublic(tenantId, { page: 1, perPage: 20, now: NOW, ...q });
  const oldPub = (tenantId: string, q: Record<string, unknown> = {}) =>
    oldPostingsListPublic(tenantId, { page: 1, perPage: 20, now: NOW, ...q } as never);

  it('listPublic A (PUBLISHED + deadline rule, sortOrder/createdAt/id order)', async () => {
    const rows = await pub(TENANT_A);
    expect(rows.data.map((r) => r.id)).toEqual(['jp-a-006', 'jp-a-002', 'jp-a-001']);
    expect(rows.meta).toEqual({ total: 3, page: 1, perPage: 20, totalPages: 1 });
    assertZeroDiff('postings public A', await oldPub(TENANT_A), rows);
  });

  it('listPublic B (same slug/title, corrupt dept/desig -> null includes)', async () => {
    const rows = await pub(TENANT_B);
    expect(rows.data.map((r) => r.id)).toEqual(['jp-b-003', 'jp-b-001']);
    expect(rows.data[0].department).toBeNull();
    expect(rows.data[0].designation).toBeNull();
    assertZeroDiff('postings public B', await oldPub(TENANT_B), rows);
  });

  const pubCases: Array<[string, Record<string, unknown>, string[]]> = [
    ['public type Full-time', { type: 'Full-time' }, ['jp-a-006', 'jp-a-001']],
    ['public type Part-time', { type: 'Part-time' }, ['jp-a-002']],
    ['public type unknown', { type: 'Nope' }, []],
    ['public location Bangla', { location: 'ঢাকা' }, ['jp-a-006', 'jp-a-001']],
    ['public location dhaka case-insensitive', { location: 'dhaka' }, ['jp-a-002']],
    ['public location literal 100%_remote', { location: '100%_remote' }, ['jp-a-002']],
    ['public department by slug sales', { department: 'sales' }, ['jp-a-001']],
    ['public department by id ops', { department: 'dept-a-002' }, ['jp-a-006', 'jp-a-002']],
    ['public department B id invisible -> empty', { department: 'dept-b-001' }, []],
    ['public department B-only slug -> empty', { department: 'b-only' }, []],
    ['public department unknown -> empty', { department: 'nope' }, []],
    ['public combined type+location+dept', { type: 'Full-time', location: 'ঢাকা', department: 'sales' }, ['jp-a-001']],
    ['public page1 size2', { page: 1, perPage: 2 }, ['jp-a-006', 'jp-a-002']],
    ['public page2 size2', { page: 2, perPage: 2 }, ['jp-a-001']],
    ['public page beyond', { page: 99, perPage: 2 }, []],
  ];
  it.each(pubCases)('%s', async (label, q, ids) => {
    const rows = await pub(TENANT_A, q);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    assertZeroDiff(label, await oldPub(TENANT_A, q), rows);
  });

  it('deadline boundary: exactly NOW excluded, NOW+1ms included, expired/draft/closed excluded', async () => {
    const ids = (await pub(TENANT_A)).data.map((r) => r.id);
    expect(ids).not.toContain('jp-a-005'); // deadline == NOW
    expect(ids).toContain('jp-a-006'); // deadline == NOW + 1ms
    expect(ids).not.toContain('jp-a-004'); // expired
    expect(ids).not.toContain('jp-a-003'); // DRAFT
    expect(ids).not.toContain('jp-a-007'); // CLOSED
    const boundary = await postings.findAdmin(TENANT_A, 'jp-a-005');
    expect(boundary?.deadline?.toISOString()).toBe(NOW.toISOString());
  });

  it('includes: own dept/desig objects, null FK, corrupt cross-tenant -> null', async () => {
    const a001 = await postings.findPublicBySlug(TENANT_A, 'sales-manager');
    expect(a001?.department).toEqual({ id: 'dept-a-001', name: 'বিক্রয়', slug: 'sales' });
    expect(a001?.designation).toEqual({ id: 'des-a-001', name: 'ম্যানেজার', slug: 'manager' });
    const draft = await postings.findPublicBySlug(TENANT_A, 'draft-role');
    expect(draft?.department).toBeNull();
    expect(draft?.designation).toBeNull();
    const corrupt = await postings.findAdmin(TENANT_A, 'jp-a-005');
    expect(corrupt?.departmentId).toBe('dept-b-001');
    expect(corrupt?.department).toBeNull();
    expect(corrupt?.designation).toBeNull();
    const halfCorrupt = await postings.findAdmin(TENANT_A, 'jp-a-006');
    expect(halfCorrupt?.department?.id).toBe('dept-a-002');
    expect(halfCorrupt?.designation).toBeNull();
  });

  it('benefits JSONB + salary/null shapes identical', async () => {
    const byId = new Map(
      (await postings.listAdmin(TENANT_A, { page: 1, perPage: 20 })).data.map((r) => [r.id, r]),
    );
    expect(byId.get('jp-a-001')?.benefits).toEqual(['ঈদ বোনাস', 'মেডিকেল', null]);
    expect(byId.get('jp-a-001')?.salaryMin).toBe(50000);
    expect(byId.get('jp-a-002')?.benefits).toEqual({ remote: true, allowance: 5000, note: null });
    expect(byId.get('jp-a-002')?.salaryMin).toBeNull();
    expect(byId.get('jp-a-002')?.deadline).toBeNull();
    expect(byId.get('jp-a-003')?.benefits).toBeNull(); // SQL NULL
    expect(byId.get('jp-a-003')?.salaryMin).toBe(0);
    expect(byId.get('jp-a-004')?.benefits).toBeNull(); // JSON null
    expect(byId.get('jp-a-005')?.benefits).toBe('legacy-benefits');
    expect(byId.get('jp-a-006')?.benefits).toEqual([]);
    expect(byId.get('jp-a-007')?.benefits).toEqual({});
    expect(byId.get('jp-a-001')?.createdAt).toBeInstanceOf(Date);
  });

  it('findPublicBySlug hit / draft+expired returned (service filters) / miss / cross', async () => {
    for (const slug of ['sales-manager', 'draft-role', 'expired-role', 'boundary-role']) {
      assertZeroDiff(
        `posting slug ${slug}`,
        await oldPostingsFindPublicBySlug(TENANT_A, slug),
        await postings.findPublicBySlug(TENANT_A, slug),
      );
    }
    expect((await postings.findPublicBySlug(TENANT_A, 'draft-role'))?.status).toBe('DRAFT');
    expect(await postings.findPublicBySlug(TENANT_A, 'nope')).toBeNull();
    assertZeroDiff('posting slug miss', await oldPostingsFindPublicBySlug(TENANT_A, 'nope'), null);
    expect(await postings.findPublicBySlug(TENANT_A, 'b-draft')).toBeNull();
    assertZeroDiff('posting slug cross', await oldPostingsFindPublicBySlug(TENANT_A, 'b-draft'), null);
    assertZeroDiff(
      'posting slug B own sales-manager',
      await oldPostingsFindPublicBySlug(TENANT_B, 'sales-manager'),
      await postings.findPublicBySlug(TENANT_B, 'sales-manager'),
    );
  });

  it('listAdmin A (all statuses, _count.applications) + pagination', async () => {
    const rows = await postings.listAdmin(TENANT_A, { page: 1, perPage: 20 });
    expect(rows.data.map((r) => r.id)).toEqual([
      'jp-a-005', 'jp-a-003', 'jp-a-004', 'jp-a-006',
      'jp-a-002', 'jp-a-001', 'jp-a-007',
    ]);
    assertZeroDiff('postings admin A', await oldPostingsListAdmin(TENANT_A, { page: 1, perPage: 20 }), rows);
    assertZeroDiff(
      'postings admin A p2',
      await oldPostingsListAdmin(TENANT_A, { page: 2, perPage: 3 }),
      await postings.listAdmin(TENANT_A, { page: 2, perPage: 3 }),
    );
    assertZeroDiff(
      'postings admin A beyond',
      await oldPostingsListAdmin(TENANT_A, { page: 99, perPage: 3 }),
      await postings.listAdmin(TENANT_A, { page: 99, perPage: 3 }),
    );
  });

  it('listAdmin B + status filters', async () => {
    assertZeroDiff(
      'postings admin B',
      await oldPostingsListAdmin(TENANT_B, { page: 1, perPage: 20 }),
      await postings.listAdmin(TENANT_B, { page: 1, perPage: 20 }),
    );
    for (const status of ['PUBLISHED', 'DRAFT', 'CLOSED', 'NOPE']) {
      const rows = await postings.listAdmin(TENANT_A, { status, page: 1, perPage: 20 });
      expect(rows.data.every((r) => r.status === status)).toBe(true);
      assertZeroDiff(
        `postings admin status ${status}`,
        await oldPostingsListAdmin(TENANT_A, { status, page: 1, perPage: 20 }),
        rows,
      );
    }
  });

  it('_count.applications excludes corrupt cross-tenant applications (A sales=2, B sales=1)', async () => {
    const a = new Map(
      (await postings.listAdmin(TENANT_A, { page: 1, perPage: 20 })).data.map((r) => [r.id, r]),
    );
    expect(a.get('jp-a-001')?._count.applications).toBe(2);
    expect(a.get('jp-a-005')?._count.applications).toBe(1);
    expect(a.get('jp-a-002')?._count.applications).toBe(0);
    const b = new Map(
      (await postings.listAdmin(TENANT_B, { page: 1, perPage: 20 })).data.map((r) => [r.id, r]),
    );
    expect(b.get('jp-b-001')?._count.applications).toBe(1);
    expect(b.get('jp-b-003')?._count.applications).toBe(0);
  });

  it('findAdmin hit / corrupt / miss / cross-tenant', async () => {
    assertZeroDiff('posting admin one A', await oldPostingsFindAdmin(TENANT_A, 'jp-a-001'), await postings.findAdmin(TENANT_A, 'jp-a-001'));
    assertZeroDiff('posting admin one corrupt', await oldPostingsFindAdmin(TENANT_A, 'jp-a-005'), await postings.findAdmin(TENANT_A, 'jp-a-005'));
    expect(await postings.findAdmin(TENANT_A, 'jp-nope')).toBeNull();
    assertZeroDiff('posting admin one miss', await oldPostingsFindAdmin(TENANT_A, 'jp-nope'), null);
    expect(await postings.findAdmin(TENANT_A, 'jp-b-001')).toBeNull();
    assertZeroDiff('posting admin one cross', await oldPostingsFindAdmin(TENANT_A, 'jp-b-001'), null);
  });
});

describe('campaigns golden equivalence', () => {
  it('findAllTemplates A (inactive included, createdAt tie id DESC) + B', async () => {
    const rows = await campaigns.findAllTemplates(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual([
      'tpl-a-006', 'tpl-a-004', 'tpl-a-001', 'tpl-a-003', 'tpl-a-002', 'tpl-a-005',
    ]);
    assertZeroDiff('templates findAll A', await oldTemplatesFindAll(TENANT_A), rows);
    assertZeroDiff('templates findAll B', await oldTemplatesFindAll(TENANT_B), await campaigns.findAllTemplates(TENANT_B));
  });

  it('variables JSONB: array/object/empty/SQL NULL/JSON null/primitive identical', async () => {
    const byId = new Map((await campaigns.findAllTemplates(TENANT_A)).map((r) => [r.id, r]));
    expect(byId.get('tpl-a-001')?.variables).toEqual(['name', 'ঈদ']);
    expect(byId.get('tpl-a-003')?.variables).toEqual({ x: 'string', nested: { y: [1, null] } });
    expect(byId.get('tpl-a-002')?.variables).toEqual([]);
    expect(byId.get('tpl-a-002')?.isActive).toBe(false);
    expect(byId.get('tpl-a-004')?.variables).toBeNull(); // SQL NULL
    expect(byId.get('tpl-a-005')?.variables).toBeNull(); // JSON null
    expect(byId.get('tpl-a-006')?.variables).toBe('legacy-vars');
    expect(byId.get('tpl-a-001')?.createdAt).toBeInstanceOf(Date);
  });

  it('findTemplate hit / inactive / miss / cross-tenant', async () => {
    assertZeroDiff('template findOne A', await oldTemplatesFindOne(TENANT_A, 'tpl-a-001'), await campaigns.findTemplate(TENANT_A, 'tpl-a-001'));
    const inactive = await campaigns.findTemplate(TENANT_A, 'tpl-a-002');
    expect(inactive?.isActive).toBe(false);
    assertZeroDiff('template findOne inactive', await oldTemplatesFindOne(TENANT_A, 'tpl-a-002'), inactive);
    expect(await campaigns.findTemplate(TENANT_A, 'tpl-nope')).toBeNull();
    assertZeroDiff('template findOne miss', await oldTemplatesFindOne(TENANT_A, 'tpl-nope'), null);
    expect(await campaigns.findTemplate(TENANT_A, 'tpl-b-001')).toBeNull();
    assertZeroDiff('template findOne cross', await oldTemplatesFindOne(TENANT_A, 'tpl-b-001'), null);
  });

  it('findAll A (template {id,name}, createdAt tie id DESC) + pagination + B', async () => {
    const rows = await campaigns.findAll(TENANT_A, 1, 20);
    expect(rows.data.map((r) => r.id)).toEqual([
      'cmp-a-005', 'cmp-a-004', 'cmp-a-001', 'cmp-a-003', 'cmp-a-002',
    ]);
    expect(rows.meta).toEqual({ total: 5, page: 1, perPage: 20, totalPages: 1 });
    assertZeroDiff('campaigns findAll A', await oldCampaignsFindAll(TENANT_A, 1, 20), rows);
    assertZeroDiff('campaigns findAll A p2', await oldCampaignsFindAll(TENANT_A, 2, 2), await campaigns.findAll(TENANT_A, 2, 2));
    assertZeroDiff('campaigns findAll A beyond', await oldCampaignsFindAll(TENANT_A, 99, 2), await campaigns.findAll(TENANT_A, 99, 2));
    assertZeroDiff('campaigns findAll B', await oldCampaignsFindAll(TENANT_B, 1, 20), await campaigns.findAll(TENANT_B, 1, 20));
  });

  it('findAll status filter: every enum value + empty-string = no filter', async () => {
    for (const status of ['draft', 'scheduled', 'sending', 'sent', 'cancelled']) {
      const rows = await campaigns.findAll(TENANT_A, 1, 20, status);
      expect(rows.data).toHaveLength(1);
      expect(rows.data[0].status).toBe(status);
      assertZeroDiff(`campaigns status ${status}`, await oldCampaignsFindAll(TENANT_A, 1, 20, status), rows);
    }
    assertZeroDiff(
      'campaigns status empty',
      await oldCampaignsFindAll(TENANT_A, 1, 20, ''),
      await campaigns.findAll(TENANT_A, 1, 20, ''),
    );
  });

  it('invalid status enum errors on both paths (never empty page)', async () => {
    await expect(campaigns.findAll(TENANT_A, 1, 20, 'bogus')).rejects.toThrow(
      /invalid input value for enum/,
    );
    await expect(oldCampaignsFindAll(TENANT_A, 1, 20, 'bogus')).rejects.toThrow(
      /invalid input value for enum/,
    );
  });

  it('template include: own {id,name}, null templateId, corrupt cross-tenant -> null', async () => {
    const byId = new Map((await campaigns.findAll(TENANT_A, 1, 20)).data.map((r) => [r.id, r]));
    expect(byId.get('cmp-a-001')?.template).toEqual({ id: 'tpl-a-001', name: 'ঈদ অফার' });
    expect(byId.get('cmp-a-002')?.template).toBeNull();
    expect(byId.get('cmp-a-002')?.templateId).toBeNull();
    expect(byId.get('cmp-a-003')?.templateId).toBe('tpl-b-001');
    expect(byId.get('cmp-a-003')?.template).toBeNull();
    const b = new Map((await campaigns.findAll(TENANT_B, 1, 20)).data.map((r) => [r.id, r]));
    expect(b.get('cmp-b-001')?.template?.id).toBe('tpl-b-001');
    expect(b.get('cmp-b-002')?.template).toBeNull();
  });

  it('recipients/segmentFilter JSONB + null dates/content/createdBy identical', async () => {
    const byId = new Map((await campaigns.findAll(TENANT_A, 1, 20)).data.map((r) => [r.id, r]));
    expect(byId.get('cmp-a-001')?.recipients).toEqual(['a@example.test', 'বাংলা@example.test']);
    expect(byId.get('cmp-a-001')?.segmentFilter).toEqual({ tag: 'vip', minOrders: 3 });
    expect(byId.get('cmp-a-001')?.sentAt).toBeInstanceOf(Date);
    expect(byId.get('cmp-a-002')?.recipients).toEqual([]);
    expect(byId.get('cmp-a-002')?.segmentFilter).toEqual({});
    expect(byId.get('cmp-a-002')?.content).toBeNull();
    expect(byId.get('cmp-a-002')?.scheduledAt).toBeNull();
    expect(byId.get('cmp-a-002')?.sentAt).toBeNull();
    expect(byId.get('cmp-a-002')?.createdBy).toBeNull();
    expect(byId.get('cmp-a-003')?.recipients).toBeNull(); // SQL NULL
    expect(byId.get('cmp-a-003')?.segmentFilter).toBeNull(); // JSON null
    expect(byId.get('cmp-a-004')?.recipients).toBe('legacy-recipients');
    expect(byId.get('cmp-a-004')?.segmentFilter).toEqual([{ field: 'city', value: 'ঢাকা' }]);
  });

  it('findOne full template include / corrupt -> null / null template / miss / cross', async () => {
    const hit = await campaigns.findOne(TENANT_A, 'cmp-a-001');
    expect(hit?.template?.id).toBe('tpl-a-001');
    expect(hit?.template?.variables).toEqual(['name', 'ঈদ']);
    expect(hit?.template?.createdAt).toBeInstanceOf(Date);
    assertZeroDiff('campaign findOne A', await oldCampaignsFindOne(TENANT_A, 'cmp-a-001'), hit);
    const corrupt = await campaigns.findOne(TENANT_A, 'cmp-a-003');
    expect(corrupt?.template).toBeNull();
    assertZeroDiff('campaign findOne corrupt template', await oldCampaignsFindOne(TENANT_A, 'cmp-a-003'), corrupt);
    assertZeroDiff('campaign findOne null template', await oldCampaignsFindOne(TENANT_A, 'cmp-a-002'), await campaigns.findOne(TENANT_A, 'cmp-a-002'));
    expect(await campaigns.findOne(TENANT_A, 'cmp-nope')).toBeNull();
    assertZeroDiff('campaign findOne miss', await oldCampaignsFindOne(TENANT_A, 'cmp-nope'), null);
    expect(await campaigns.findOne(TENANT_A, 'cmp-b-001')).toBeNull();
    assertZeroDiff('campaign findOne cross', await oldCampaignsFindOne(TENANT_A, 'cmp-b-001'), null);
  });
});

describe('notifications golden equivalence', () => {
  it('findAllSettings A (disabled included, createdAt+id asc) + B (same channel+type)', async () => {
    const rows = await notifications.findAllSettings(TENANT_A);
    expect(rows.map((r) => r.id)).toEqual([
      'ns-a-002', 'ns-a-001', 'ns-a-003', 'ns-a-004', 'ns-a-005', 'ns-a-006',
    ]);
    assertZeroDiff('settings findAll A', await oldSettingsFindAll(TENANT_A), rows);
    const b = await notifications.findAllSettings(TENANT_B);
    expect(b.map((r) => r.id)).toEqual(['ns-b-002', 'ns-b-001']);
    assertZeroDiff('settings findAll B', await oldSettingsFindAll(TENANT_B), b);
  });

  it('config JSONB: object/{}/SQL NULL/JSON null/array/primitive, enabled flags', async () => {
    const byId = new Map((await notifications.findAllSettings(TENANT_A)).map((r) => [r.id, r]));
    expect(byId.get('ns-a-001')?.config).toEqual({ from: 'shop@example.test', locale: 'বাংলা', retries: 3 });
    expect(byId.get('ns-a-002')?.config).toEqual({});
    expect(byId.get('ns-a-002')?.enabled).toBe(false);
    expect(byId.get('ns-a-003')?.config).toBeNull(); // SQL NULL
    expect(byId.get('ns-a-004')?.config).toBeNull(); // JSON null
    expect(byId.get('ns-a-005')?.config).toEqual(['template-1', null]);
    expect(byId.get('ns-a-006')?.config).toBe('legacy-config');
    expect(byId.get('ns-a-001')?.createdAt).toBeInstanceOf(Date);
  });

  it('findAllLogs A (sentAt tie id DESC) + pagination + B', async () => {
    const rows = await notifications.findAllLogs(TENANT_A, 1, 20);
    expect(rows.data.map((r) => r.id)).toEqual([
      'nl-a-006', 'nl-a-004', 'nl-a-002', 'nl-a-001', 'nl-a-005', 'nl-a-003',
    ]);
    expect(rows.meta).toEqual({ total: 6, page: 1, perPage: 20, totalPages: 1 });
    assertZeroDiff('logs findAll A', await oldLogsFindAll(TENANT_A, 1, 20), rows);
    assertZeroDiff('logs findAll A p2', await oldLogsFindAll(TENANT_A, 2, 2), await notifications.findAllLogs(TENANT_A, 2, 2));
    assertZeroDiff('logs findAll A beyond', await oldLogsFindAll(TENANT_A, 99, 2), await notifications.findAllLogs(TENANT_A, 99, 2));
    const b = await notifications.findAllLogs(TENANT_B, 1, 20);
    expect(b.data.map((r) => r.id)).toEqual(['nl-b-002', 'nl-b-001']);
    assertZeroDiff('logs findAll B', await oldLogsFindAll(TENANT_B, 1, 20), b);
  });

  const logCases: Array<[string, string | undefined, string | undefined, string[]]> = [
    ['logs channel email', 'email', undefined, ['nl-a-001', 'nl-a-005', 'nl-a-003']],
    ['logs channel sms', 'sms', undefined, ['nl-a-002']],
    ['logs status sent', undefined, 'sent', ['nl-a-006', 'nl-a-001', 'nl-a-003']],
    ['logs status failed', undefined, 'failed', ['nl-a-002', 'nl-a-005']],
    ['logs channel+status email/failed', 'email', 'failed', ['nl-a-005']],
    ['logs channel+status no match', 'sms', 'sent', []],
    ['logs unknown channel', 'nope', undefined, []],
    ['logs empty filters = no filter', '', '', ['nl-a-006', 'nl-a-004', 'nl-a-002', 'nl-a-001', 'nl-a-005', 'nl-a-003']],
  ];
  it.each(logCases)('%s', async (label, channel, status, ids) => {
    const rows = await notifications.findAllLogs(TENANT_A, 1, 20, channel, status);
    expect(rows.data.map((r) => r.id)).toEqual(ids);
    expect(rows.meta.total).toBe(ids.length);
    assertZeroDiff(label, await oldLogsFindAll(TENANT_A, 1, 20, channel, status), rows);
  });

  it('metadata JSONB + null subject/content/error identical', async () => {
    const byId = new Map(
      (await notifications.findAllLogs(TENANT_A, 1, 20)).data.map((r) => [r.id, r]),
    );
    expect(byId.get('nl-a-001')?.metadata).toEqual({ performedBy: 'user-1', orderId: 'ord-1' });
    expect(byId.get('nl-a-001')?.error).toBeNull();
    expect(byId.get('nl-a-001')?.sentAt).toBeInstanceOf(Date);
    expect(byId.get('nl-a-002')?.metadata).toEqual({});
    expect(byId.get('nl-a-002')?.subject).toBeNull();
    expect(byId.get('nl-a-003')?.metadata).toBeNull(); // SQL NULL
    expect(byId.get('nl-a-003')?.content).toBeNull();
    expect(byId.get('nl-a-004')?.metadata).toBeNull(); // JSON null
    expect(byId.get('nl-a-004')?.subject).toBeNull();
    expect(byId.get('nl-a-005')?.metadata).toEqual(['retry', 2]);
    expect(byId.get('nl-a-006')?.metadata).toBe('legacy-meta');
  });
});

describe('packet-5 tenant isolation (real RLS, ecomate_app NOBYPASSRLS)', () => {
  it('lists contain no tenant B rows (all four modules, as A)', async () => {
    const lists = [
      (await presets.findAll(TENANT_A, 1, 20)).data,
      (await postings.listPublic(TENANT_A, { page: 1, perPage: 20, now: NOW })).data,
      (await postings.listAdmin(TENANT_A, { page: 1, perPage: 20 })).data,
      await campaigns.findAllTemplates(TENANT_A),
      (await campaigns.findAll(TENANT_A, 1, 20)).data,
      await notifications.findAllSettings(TENANT_A),
      (await notifications.findAllLogs(TENANT_A, 1, 20)).data,
    ];
    for (const rows of lists) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenantId === TENANT_A)).toBe(true);
      expect(rows.some((r) => r.id.includes('-b-'))).toBe(false);
    }
    // Nested includes never leak B either.
    const admin = await postings.listAdmin(TENANT_A, { page: 1, perPage: 20 });
    for (const r of admin.data) {
      expect(r.department?.id ?? '').not.toContain('-b-');
      expect(r.designation?.id ?? '').not.toContain('-b-');
    }
    const detail = await campaigns.findOne(TENANT_A, 'cmp-a-003');
    expect(detail?.template).toBeNull();
  });

  it('no GUC: raw ecomate_app sees 0 rows in every packet-5 table', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      for (const t of PACKET5_TABLES) {
        const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
        expect({ table: t, count: r.rows[0].c }).toEqual({ table: t, count: 0 });
      }
    } finally {
      await client.end();
    }
  });

  it('catalog: RLS enabled+forced + tenant_isolation policy on every packet-5 table', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      const r = await client.query(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [PACKET5_TABLES],
      );
      expect(r.rows).toHaveLength(PACKET5_TABLES.length);
      for (const row of r.rows) {
        expect(row).toMatchObject({
          relrowsecurity: true, relforcerowsecurity: true, owner: 'ecomate_owner',
        });
      }
      const pol = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [PACKET5_TABLES],
      );
      expect(pol.rowCount).toBe(PACKET5_TABLES.length);
    } finally {
      await client.end();
    }
  });

  it('FORCE RLS: owner without GUC sees 0 rows, with GUC A sees A only', async () => {
    const client = new Client({ connectionString: golden.ownerUrl });
    await client.connect();
    try {
      expect((await client.query('SELECT id FROM "AccessPreset"')).rowCount).toBe(0);
      expect((await client.query('SELECT id FROM "JobPosting"')).rowCount).toBe(0);
      expect((await client.query('SELECT id FROM "NotificationLog"')).rowCount).toBe(0);
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      expect((await client.query('SELECT id FROM "AccessPreset"')).rowCount).toBe(4);
      expect((await client.query('SELECT id FROM "JobPosting"')).rowCount).toBe(7);
      expect((await client.query('SELECT id FROM "EmailCampaign"')).rowCount).toBe(5);
      expect((await client.query('SELECT id FROM "NotificationLog"')).rowCount).toBe(6);
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
  });

  it('cross-tenant insert: explicit tenant_id=B under GUC A overwritten to A by guard', async () => {
    const inserted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ tenant_id: string }>(
        `INSERT INTO "AccessPreset" (tenant_id, id, name, permissions, "updatedAt")
         VALUES ($1, 'ap-cross-001', 'Cross', '{}', now()) RETURNING tenant_id`,
        [TENANT_B],
      ),
    );
    expect(inserted[0].tenant_id).toBe(TENANT_A);
    expect(await presets.findOne(TENANT_B, 'ap-cross-001')).toBeNull();
    await db.withTenant(TENANT_A, (tx) =>
      tx.query(`DELETE FROM "AccessPreset" WHERE id = 'ap-cross-001'`),
    );
  });

  it('insert with no GUC rejected by guard trigger', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      await expect(
        client.query(
          `INSERT INTO "NotificationLog" (id, channel, "eventType", recipient)
           VALUES ('nl-noguc-001', 'email', 'otp', 'x@example.test')`,
        ),
      ).rejects.toThrow(/tenant context missing/);
    } finally {
      await client.end();
    }
  });

  it('cross-tenant UPDATE/DELETE affect 0 rows (posting + campaign + setting)', async () => {
    const updated = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(
        `UPDATE "JobPosting" SET status = 'CLOSED' WHERE id = 'jp-b-001' RETURNING id`,
      ),
    );
    expect(updated).toHaveLength(0);
    const deleted = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(`DELETE FROM "EmailCampaign" WHERE id = 'cmp-b-001' RETURNING id`),
    );
    expect(deleted).toHaveLength(0);
    const deletedSetting = await db.withTenant(TENANT_A, (tx) =>
      tx.query<{ id: string }>(`DELETE FROM "NotificationSetting" WHERE id = 'ns-b-001' RETURNING id`),
    );
    expect(deletedSetting).toHaveLength(0);
    expect((await postings.findAdmin(TENANT_B, 'jp-b-001'))?.status).toBe('PUBLISHED');
    expect((await campaigns.findOne(TENANT_B, 'cmp-b-001'))?.name).toBe('ঈদ ক্যাম্পেইন');
    expect((await notifications.findAllSettings(TENANT_B)).map((r) => r.id))
      .toContain('ns-b-001');
  });
});
