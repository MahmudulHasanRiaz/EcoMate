import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { ShippingDrizzleRepository } from '../../src/shipping/shipping-drizzle.repository';
import { StoreLocationsDrizzleRepository } from '../../src/store-locations/store-locations-drizzle.repository';
import { CmsPagesDrizzleRepository } from '../../src/cms-pages/cms-pages-drizzle.repository';
import { AccessPresetsDrizzleRepository } from '../../src/access-presets/access-presets-drizzle.repository';
import { JobPostingsDrizzleRepository } from '../../src/job-postings/job-postings-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet17-E (DEC-22):
 * dual-path WRITE closures shipping.writes / store-locations.writes /
 * cms-pages.writes / job-postings.writes / access-presets.writes
 * (flags OFF; repositories exercised directly, selection is unit-spec
 * territory). delivery-areas has NO write site in its module (public
 * reads only; district_charges writes live in system-settings) — no
 * closure invented, nothing to golden here.
 *
 * Old path: REAL PrismaClient per tenant (adapter-pg, tenant GUC via
 * pool options, RLS alone, exact service data/include shapes).
 * Equivalence: Prisma create in A vs repository create in B identical
 * input -> normalized zero-diff; repository writes read back through
 * Prisma zero-diff. Isolation: same slug/name both tenants,
 * cross-tenant update/delete P2025, cross-tenant guard traps
 * (Order/Employee counts invisible). Error parity: Conflict messages,
 * P2002 (templateKey/slug races), P2025. Rollback: failed writes
 * leave rows byte-identical; throw inside withTenant rolls back;
 * concurrent duplicate creates converge on one row.
 *
 * Schema mirrors prisma/schema.prisma + baseline migration for the
 * touched tables; Department/Designation/Employee/Order carry only
 * columns these closures touch (include/count/FK legs).
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'ShippingOption',
  'ShippingZoneGroup',
  'Order',
  'StoreLocation',
  'CmsPage',
  'AccessPreset',
  'Employee',
  'JobPosting',
  'Department',
  'Designation',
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

CREATE TABLE "ShippingOption" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  CONSTRAINT "ShippingOption_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ShippingZoneGroup" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "label" TEXT,
  "type" TEXT NOT NULL, "amount" DECIMAL(10,2),
  "districts" JSONB NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "ShippingZoneGroup_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Order" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "selectedShippingOptionId" TEXT,
  CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "StoreLocation" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "type" TEXT NOT NULL DEFAULT 'SHOWROOM', "address" TEXT NOT NULL,
  "city" TEXT, "district" TEXT, "phone" TEXT, "email" TEXT,
  "hours" TEXT, "mapUrl" TEXT, "socials" JSONB, "photo" TEXT,
  "comingSoon" BOOLEAN NOT NULL DEFAULT false,
  "openingDate" TIMESTAMP(3),
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  CONSTRAINT "StoreLocation_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "CmsPage" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "slug" TEXT NOT NULL,
  "title" TEXT NOT NULL, "content" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "showInFooter" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "type" TEXT NOT NULL DEFAULT 'content', "templateKey" TEXT,
  "config" JSONB, "metaDescription" TEXT, "ogImage" TEXT,
  "effectiveDate" TIMESTAMP(3),
  "version" INTEGER NOT NULL DEFAULT 1, ${STAMPS},
  CONSTRAINT "CmsPage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CmsPage_tenant_id_slug_key"
  ON "CmsPage"("tenant_id", "slug");
CREATE UNIQUE INDEX "CmsPage_tenant_id_templateKey_key"
  ON "CmsPage"("tenant_id", "templateKey");
CREATE TABLE "AccessPreset" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "description" TEXT, "permissions" TEXT[],
  "isSystem" BOOLEAN NOT NULL DEFAULT false, ${STAMPS},
  CONSTRAINT "AccessPreset_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AccessPreset_tenant_id_name_key"
  ON "AccessPreset"("tenant_id", "name");
CREATE TABLE "Employee" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "accessPresetId" TEXT,
  CONSTRAINT "Employee_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Employee_accessPresetId_fkey"
    FOREIGN KEY ("accessPresetId") REFERENCES "AccessPreset"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE TABLE "Department" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, ${STAMPS},
  CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Designation" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, ${STAMPS},
  CONSTRAINT "Designation_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "JobPosting" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "slug" TEXT NOT NULL,
  "title" TEXT NOT NULL, "departmentId" TEXT, "designationId" TEXT,
  "location" TEXT NOT NULL,
  "employmentType" TEXT NOT NULL DEFAULT 'Full-time',
  "salaryMin" INTEGER, "salaryMax" INTEGER, "salaryDisplay" TEXT,
  "description" TEXT NOT NULL, "requirements" TEXT,
  "responsibilities" TEXT, "benefits" JSONB, "deadline" TIMESTAMP(3),
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "sortOrder" INTEGER NOT NULL DEFAULT 0, "createdById" TEXT, ${STAMPS},
  CONSTRAINT "JobPosting_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "JobPosting_departmentId_fkey"
    FOREIGN KEY ("departmentId") REFERENCES "Department"("id")
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "JobPosting_designationId_fkey"
    FOREIGN KEY ("designationId") REFERENCES "Designation"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "JobPosting_tenant_id_slug_key"
  ON "JobPosting"("tenant_id", "slug");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ShippingOption','ShippingZoneGroup','Order',
    'StoreLocation','CmsPage','AccessPreset','Employee','JobPosting',
    'Department','Designation'] LOOP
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
let shipping: ShippingDrizzleRepository;
let locations: StoreLocationsDrizzleRepository;
let cms: CmsPagesDrizzleRepository;
let presets: AccessPresetsDrizzleRepository;
let jobs: JobPostingsDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];

const W = '2026-02-01 10:00:00';

async function seed(
  tenantId: string,
  table: string,
  rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) ` +
          `RETURNING tenant_id`,
        cols.map((c) => {
          const v = row[c];
          // permissions is text[] (bind JS array); other objects are JSONB.
          return c !== 'permissions' &&
            v !== null &&
            typeof v === 'object' &&
            !(v instanceof Date)
            ? JSON.stringify(v)
            : v;
        }),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

function normalized(row: Record<string, unknown>): Record<string, unknown> {
  const {
    tenantId: _t,
    id: _i,
    createdAt,
    updatedAt,
    departmentId: _d,
    designationId: _des,
    department: _dept,
    designation: _desig,
    ...rest
  } = row;
  expect((createdAt as Date).getTime()).toBe((updatedAt as Date).getTime());
  return rest;
}

const codeOf = (err: unknown) => (err as { code?: string })?.code;

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet17e] mode=${golden.mode} server=${golden.serverVersion}`,
  );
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
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet17e',
  };
  db = new DatabaseService({ config });
  shipping = new ShippingDrizzleRepository(db);
  locations = new StoreLocationsDrizzleRepository(db);
  cms = new CmsPagesDrizzleRepository(db);
  presets = new AccessPresetsDrizzleRepository(db);
  jobs = new JobPostingsDrizzleRepository(db);

  await seed(TENANT_A, 'Department', [
    { id: 'dept-a', name: 'IT', slug: 'it', createdAt: W, updatedAt: W },
  ]);
  await seed(TENANT_B, 'Department', [
    { id: 'dept-b', name: 'IT', slug: 'it', createdAt: W, updatedAt: W },
  ]);
  await seed(TENANT_A, 'Designation', [
    {
      id: 'des-a',
      name: 'Developer',
      slug: 'developer',
      createdAt: W,
      updatedAt: W,
    },
  ]);
  await seed(TENANT_B, 'Designation', [
    {
      id: 'des-b',
      name: 'Developer',
      slug: 'developer',
      createdAt: W,
      updatedAt: W,
    },
  ]);

  const mkPrisma = (tenantId: string) => {
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${tenantId}`,
      max: 2,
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

describe('packet17e golden posture', () => {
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
        `SELECT count(*)::text AS n FROM "CmsPage"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });
});

describe('packet17e shipping.writes golden', () => {
  it('option create equivalence (Decimal 60.50) + read-back zero-diff', async () => {
    const oldRow = await prismaA.shippingOption.create({
      data: { name: 'Inside Dhaka', amount: 60.5, sortOrder: 1 },
    });
    const newRow = await shipping.createOption(TENANT_B, {
      name: 'Inside Dhaka',
      amount: 60.5,
      sortOrder: 1,
    });
    assertZeroDiff(
      'shipping option create',
      normalized(oldRow),
      normalized(newRow),
    );
    expect(JSON.stringify(newRow.amount)).toBe(JSON.stringify(oldRow.amount));
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));

    const created = await shipping.createOption(TENANT_A, {
      name: 'Outside Dhaka',
      amount: 120,
    });
    assertZeroDiff(
      'shipping option read-back',
      await prismaA.shippingOption.findFirst({ where: { id: created.id } }),
      created,
    );
    const updated = await shipping.updateOption(TENANT_A, created.id, {
      amount: 130.25,
      isActive: false,
    });
    assertZeroDiff(
      'shipping option update read-back',
      await prismaA.shippingOption.findFirst({ where: { id: created.id } }),
      updated,
    );
    // Cross-tenant + missing update/delete -> P2025.
    for (const [tenant, id] of [
      [TENANT_B, created.id],
      [TENANT_A, 'missing'],
    ] as const) {
      expect(
        codeOf(
          await shipping
            .updateOption(tenant, id, { amount: 1 })
            .catch((e: unknown) => e),
        ),
      ).toBe('P2025');
      expect(
        codeOf(
          await shipping.deleteOption(tenant, id).catch((e: unknown) => e),
        ),
      ).toBe('P2025');
    }
  });

  it('zone create/update/delete; overlap conflict; in-use option guard + cross-tenant trap', async () => {
    const oldRow = await prismaA.shippingZoneGroup.create({
      data: {
        label: 'Dhaka',
        type: 'custom_amount',
        amount: 60,
        districts: ['Dhaka'],
      },
    });
    const newRow = await shipping.createZoneGroup(TENANT_B, {
      label: 'Dhaka',
      type: 'custom_amount',
      amount: 60,
      districts: ['Dhaka'],
    });
    assertZeroDiff('zone create', normalized(oldRow), normalized(newRow));

    await expect(
      shipping.createZoneGroup(TENANT_A, {
        label: 'Dup',
        type: 'no_delivery',
        amount: null,
        districts: ['Dhaka'],
      }),
    ).rejects.toThrow('already assigned to zone "Dhaka"');
    // Failed create left no row (rollback).
    expect(await prismaA.shippingZoneGroup.count()).toBe(1);

    const updated = await shipping.updateZoneGroup(
      TENANT_A,
      oldRow.id,
      { type: 'no_delivery' },
      (existing) => ({
        type: 'no_delivery',
        amount: null,
        label: existing.label,
      }),
    );
    expect(updated.amount).toBeNull();
    assertZeroDiff(
      'zone update read-back',
      await prismaA.shippingZoneGroup.findFirst({ where: { id: oldRow.id } }),
      updated,
    );
    const deleted = await shipping.deleteZoneGroup(TENANT_A, oldRow.id);
    expect(deleted.id).toBe(oldRow.id);
    expect(await prismaA.shippingZoneGroup.count()).toBe(0);

    // In-use guard: order in A blocks; order only in B does not.
    const opt = await shipping.createOption(TENANT_A, {
      name: 'Guarded',
      amount: 10,
    });
    await seed(TENANT_B, 'Order', [
      { id: 'ord-b-1', selectedShippingOptionId: opt.id },
    ]);
    await expect(
      shipping.deleteOption(TENANT_A, opt.id),
    ).resolves.toMatchObject({ id: opt.id });
    const opt2 = await shipping.createOption(TENANT_A, {
      name: 'Guarded2',
      amount: 10,
    });
    await seed(TENANT_A, 'Order', [
      { id: 'ord-a-1', selectedShippingOptionId: opt2.id },
    ]);
    await expect(shipping.deleteOption(TENANT_A, opt2.id)).rejects.toThrow(
      'in use by active orders',
    );
  });
});

describe('packet17e store-locations.writes golden', () => {
  it('create equivalence (socials/openingDate) + update/remove + isolation', async () => {
    const data = {
      name: 'Main Showroom',
      type: 'SHOWROOM',
      address: 'Mirpur, Dhaka',
      city: null,
      socials: [{ platform: 'facebook', url: 'https://fb.example/main' }],
      openingDate: new Date('2027-01-15T00:00:00.000Z'),
      sortOrder: 2,
    };
    const oldRow = await prismaA.storeLocation.create({ data });
    const newRow = await locations.create(TENANT_B, { ...data });
    assertZeroDiff(
      'store location create',
      normalized(oldRow),
      normalized(newRow),
    );
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));

    const updated = await locations.update(TENANT_B, newRow.id, {
      name: 'Renamed',
      openingDate: null,
      socials: [],
    });
    assertZeroDiff(
      'store location update read-back',
      await prismaB.storeLocation.findFirst({ where: { id: newRow.id } }),
      updated,
    );
    expect(
      codeOf(
        await locations
          .update(TENANT_A, newRow.id, { name: 'x' })
          .catch((e: unknown) => e),
      ),
    ).toBe('P2025');
    expect(
      codeOf(
        await locations.remove(TENANT_A, newRow.id).catch((e: unknown) => e),
      ),
    ).toBe('P2025');
    await locations.remove(TENANT_B, newRow.id);
    expect(await prismaB.storeLocation.count()).toBe(0);
  });
});

describe('packet17e cms-pages.writes golden', () => {
  it('create equivalence (config/effectiveDate) + slug conflict + P2002 templateKey', async () => {
    const data = {
      slug: 'about',
      title: 'About Us',
      content: '<p>আমাদের সম্পর্কে</p>',
      config: { hero: { title: 'Hi' } },
      effectiveDate: '2027-02-01T00:00:00.000Z',
      version: 2,
    };
    const oldRow = await prismaA.cmsPage.create({
      data: { ...data, effectiveDate: new Date(data.effectiveDate) },
    });
    const newRow = await cms.create(TENANT_B, { ...data });
    assertZeroDiff('cms create', normalized(oldRow), normalized(newRow));
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));

    // Same slug in B already exists -> Conflict; in A duplicate too.
    await expect(
      cms.create(TENANT_B, { slug: 'about', title: 'x', content: 'y' }),
    ).rejects.toThrow('Slug already exists');
    // templateKey unique race shape -> P2002.
    await cms.create(TENANT_A, {
      slug: 'careers',
      title: 'Careers',
      content: '',
      type: 'template',
      templateKey: 'careers',
    });
    const err = await cms
      .create(TENANT_A, {
        slug: 'jobs',
        title: 'Jobs',
        content: '',
        type: 'template',
        templateKey: 'careers',
      })
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2002');

    const updated = await cms.update(TENANT_B, newRow.id, {
      title: 'About v2',
      config: null,
    });
    assertZeroDiff(
      'cms update read-back',
      await prismaB.cmsPage.findFirst({ where: { id: newRow.id } }),
      updated,
    );
    expect(
      codeOf(
        await cms
          .update(TENANT_A, newRow.id, { title: 'x' })
          .catch((e: unknown) => e),
      ),
    ).toBe('P2025');
    // Slug-change conflict leaves row unchanged (rollback).
    const before = await prismaB.cmsPage.findFirst({
      where: { id: newRow.id },
    });
    await cms.create(TENANT_B, {
      slug: 'contact',
      title: 'Contact',
      content: '',
    });
    await expect(
      cms.update(TENANT_B, newRow.id, { slug: 'contact' }),
    ).rejects.toThrow('Slug already exists');
    assertZeroDiff(
      'cms failed update unchanged',
      before,
      await prismaB.cmsPage.findFirst({ where: { id: newRow.id } }),
    );
    await cms.remove(TENANT_B, newRow.id);
    expect(
      codeOf(await cms.remove(TENANT_B, newRow.id).catch((e: unknown) => e)),
    ).toBe('P2025');
  });

  it('concurrent duplicate slug creates converge on one row', async () => {
    const results = await Promise.allSettled([
      cms.create(TENANT_A, { slug: 'race-page', title: 'Race', content: '' }),
      cms.create(TENANT_A, { slug: 'race-page', title: 'Race', content: '' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(
      (r) => r.status === 'rejected',
    ) as PromiseRejectedResult;
    expect(
      rejected.reason?.message?.includes('Slug already exists') ||
        codeOf(rejected.reason) === 'P2002',
    ).toBe(true);
    expect(await prismaA.cmsPage.count({ where: { slug: 'race-page' } })).toBe(
      1,
    );
  });
});

describe('packet17e access-presets.writes golden', () => {
  it('create equivalence + update/remove + system/assigned guards + isolation', async () => {
    const data = {
      name: 'Manager',
      description: 'Mgr',
      permissions: ['orders.view', 'orders.edit'],
    };
    const oldRow = await prismaA.accessPreset.create({ data });
    const newRow = await presets.create(TENANT_B, { ...data }, () => undefined);
    assertZeroDiff('preset create', normalized(oldRow), normalized(newRow));
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));

    await expect(
      presets.create(
        TENANT_B,
        { name: 'Manager', permissions: ['x'] },
        () => undefined,
      ),
    ).rejects.toThrow('Access preset name already exists');

    const updated = await presets.update(
      TENANT_B,
      newRow.id,
      { description: null },
      () => undefined,
    );
    assertZeroDiff(
      'preset update read-back',
      await prismaB.accessPreset.findFirst({ where: { id: newRow.id } }),
      updated,
    );
    expect(
      codeOf(
        await presets
          .update(TENANT_A, newRow.id, { description: 'x' }, () => undefined)
          .catch((e: unknown) => e),
      ),
    ).toBe('P2025');

    // Assigned guard: employee in B blocks; cross-tenant employee does not.
    await seed(TENANT_A, 'Employee', [
      { id: 'emp-a-1', accessPresetId: newRow.id },
    ]);
    await presets.remove(TENANT_B, newRow.id);
    const guarded = await presets.create(
      TENANT_B,
      { name: 'Guarded', permissions: ['orders.view'] },
      () => undefined,
    );
    await seed(TENANT_B, 'Employee', [
      { id: 'emp-b-1', accessPresetId: guarded.id },
    ]);
    await expect(presets.remove(TENANT_B, guarded.id)).rejects.toThrow(
      'Cannot delete preset assigned to employees',
    );

    // System preset: seeded directly, edit/delete forbidden.
    await seed(TENANT_A, 'AccessPreset', [
      {
        id: 'preset-sys',
        name: 'Owner',
        description: null,
        permissions: ['*'],
        isSystem: true,
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await expect(
      presets.update(TENANT_A, 'preset-sys', { name: 'X' }, () => undefined),
    ).rejects.toThrow('built-in preset and cannot be edited');
    await expect(presets.remove(TENANT_A, 'preset-sys')).rejects.toThrow(
      'built-in preset and cannot be deleted',
    );
    // Description-only edit of system preset is allowed (Prisma parity).
    const descOnly = await presets.update(
      TENANT_A,
      'preset-sys',
      { description: 'd' },
      () => undefined,
    );
    expect(descOnly.description).toBe('d');
  });
});

describe('packet17e job-postings.writes golden', () => {
  const include = {
    department: { select: { id: true, name: true, slug: true } },
    designation: { select: { id: true, name: true, slug: true } },
  } as const;

  it('create equivalence with includes + slug suffix + update', async () => {
    const base = {
      title: 'Developer',
      location: 'Dhaka',
      employmentType: 'Full-time',
      salaryMin: 50000,
      salaryMax: 80000,
      description: 'Build things',
      benefits: ['bonus', 'lunch'],
      deadline: new Date('2027-03-01T00:00:00.000Z'),
      status: 'PUBLISHED',
      sortOrder: 0,
      createdById: 'user-1',
    };
    const oldRow = await prismaA.jobPosting.create({
      data: {
        slug: 'developer',
        departmentId: 'dept-a',
        designationId: 'des-a',
        ...base,
      },
      include,
    });
    const newRow = await jobs.create(
      TENANT_B,
      { departmentId: 'dept-b', designationId: 'des-b', ...base },
      'developer',
      () => undefined,
    );
    assertZeroDiff('job create', normalized(oldRow), normalized(newRow));
    expect(newRow.department).toEqual({ id: 'dept-b', name: 'IT', slug: 'it' });
    expect(newRow.designation).toEqual({
      id: 'des-b',
      name: 'Developer',
      slug: 'developer',
    });
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));
    assertZeroDiff(
      'job create read-back',
      await prismaB.jobPosting.findFirst({ where: { id: newRow.id }, include }),
      newRow,
    );

    // Slug probe suffixes within tenant; same base slug in A independent.
    const second = await jobs.create(
      TENANT_B,
      {
        title: 'Developer',
        location: 'Dhaka',
        description: 'x',
        departmentId: null,
        designationId: null,
      },
      'developer',
      () => undefined,
    );
    expect(second.slug).toBe('developer-2');
    expect(second.department).toBeNull();

    const updated = await jobs.update(
      TENANT_B,
      newRow.id,
      {
        title: 'Senior Developer',
        departmentId: null,
        benefits: null,
        deadline: null,
      },
      () => undefined,
    );
    expect(updated.slug).toBe('developer');
    expect(updated.department).toBeNull();
    assertZeroDiff(
      'job update read-back',
      await prismaB.jobPosting.findFirst({ where: { id: newRow.id }, include }),
      updated,
    );
    expect(
      codeOf(
        await jobs
          .update(TENANT_A, newRow.id, { title: 'x' }, () => undefined)
          .catch((e: unknown) => e),
      ),
    ).toBe('P2025');
  });

  it('unknown/cross-tenant department + designation 404s; validate throw rolls back', async () => {
    await expect(
      jobs.create(
        TENANT_A,
        {
          title: 'X',
          location: 'Dhaka',
          description: 'd',
          departmentId: 'dept-b',
        },
        'x-job',
        () => undefined,
      ),
    ).rejects.toThrow('Department not found');
    await expect(
      jobs.create(
        TENANT_A,
        {
          title: 'X',
          location: 'Dhaka',
          description: 'd',
          designationId: 'nope',
        },
        'x-job',
        () => undefined,
      ),
    ).rejects.toThrow('Designation not found');
    await expect(
      jobs.create(
        TENANT_A,
        { title: 'X', location: 'Dhaka', description: 'd' },
        'x-job',
        () => {
          throw new Error('salaryMax must not be less than salaryMin');
        },
      ),
    ).rejects.toThrow('salaryMax');
    expect(await prismaA.jobPosting.count({ where: { slug: 'x-job' } })).toBe(
      0,
    );
  });
});

describe('packet17e rollback', () => {
  it('throw inside withTenant rolls the insert back', async () => {
    await expect(
      db.withTenant(
        TENANT_A,
        async (tx) => {
          await tx.query(
            `INSERT INTO "StoreLocation" AS s (tenant_id, id, name, address, "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) RETURNING s.id`,
            [TENANT_A, 'loc-rollback', 'Rollback', 'Dhaka'],
          );
          throw new Error('boom');
        },
        { accessMode: 'read-write', operationClass: 'write' },
      ),
    ).rejects.toThrow('boom');
    expect(
      await prismaA.storeLocation.count({ where: { id: 'loc-rollback' } }),
    ).toBe(0);
  });
});
