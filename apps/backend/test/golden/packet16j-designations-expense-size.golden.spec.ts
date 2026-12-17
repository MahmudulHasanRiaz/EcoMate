import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { DesignationsDrizzleRepository } from '../../src/designations/designations-drizzle.repository';
import { ExpenseCategoriesDrizzleRepository } from '../../src/expense-categories/expense-categories-drizzle.repository';
import { SizeChartsDrizzleRepository } from '../../src/size-charts/size-charts-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet16-J (DEC-22):
 * dual-path WRITE closures designations.writes /
 * expense-categories.writes / size-charts.writes (flags OFF; this
 * spec exercises the repositories directly, selection is unit-spec
 * territory). Blocked-entries CRUD precedent, upgraded old path:
 * REAL PrismaClient per tenant (adapter-pg, tenant GUC via pool
 * options, RLS alone, exact service data/include shapes).
 *
 * Equivalence: Prisma create in tenant A vs repository create in
 * tenant B with identical input -> normalized zero-diff (tenantId/
 * id/timestamps stripped, createdAt = updatedAt asserted both
 * sides); repository writes read back through Prisma zero-diff.
 * Isolation: same name/slug in both tenants, cross-tenant
 * update/delete/accountId, cross-tenant Employee/Expense traps
 * (count invisible under tenant predicate, FK still binds).
 * Rollback: failed writes leave rows byte-identical; a throw
 * inside withTenant rolls the insert back; concurrent duplicate
 * creates converge on one row + one P2002/Conflict.
 *
 * Schema mirrors prisma/schema.prisma + baseline migration for the
 * touched tables (types/defaults/uniques/FK actions/enum), RLS
 * FORCE + tenant_isolation + guard trigger mirror migration 0002.
 * Employee/Expense/Product carry only the columns these closures
 * touch (count/FK legs); Expense.amount exists to prove it is
 * never read or written by the category closure.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'Designation',
  'Employee',
  'expense_categories',
  'Account',
  'Expense',
  'SizeChart',
  'Product',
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

CREATE TABLE "Designation" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "level" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "Designation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Designation_tenant_id_name_key"
  ON "Designation"("tenant_id", "name");
CREATE UNIQUE INDEX "Designation_tenant_id_slug_key"
  ON "Designation"("tenant_id", "slug");

CREATE TABLE "Employee" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "designationId" TEXT,
  CONSTRAINT "Employee_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Employee_designationId_fkey" FOREIGN KEY ("designationId")
    REFERENCES "Designation"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TYPE "AccountType" AS ENUM
  ('asset','liability','equity','income','expense');
CREATE TABLE "Account" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "code" TEXT NOT NULL,
  "name" TEXT NOT NULL, "type" "AccountType" NOT NULL, ${STAMPS},
  CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Account_tenant_id_code_key"
  ON "Account"("tenant_id", "code");

CREATE TABLE "expense_categories" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "description" TEXT, "icon" TEXT,
  "color" TEXT, "expenseKind" TEXT NOT NULL DEFAULT 'unclassified',
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  "accountId" TEXT,
  CONSTRAINT "expense_categories_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expense_categories_accountId_fkey"
    FOREIGN KEY ("accountId") REFERENCES "Account"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "expense_categories_tenant_id_slug_key"
  ON "expense_categories"("tenant_id", "slug");

CREATE TABLE "Expense" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "categoryId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL, ${STAMPS},
  CONSTRAINT "Expense_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Expense_categoryId_fkey" FOREIGN KEY ("categoryId")
    REFERENCES "expense_categories"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "SizeChart" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "description" TEXT, "image" TEXT, "tableData" JSONB DEFAULT '[]',
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "SizeChart_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Product" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "sizeChartId" TEXT,
  CONSTRAINT "Product_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Product_sizeChartId_fkey" FOREIGN KEY ("sizeChartId")
    REFERENCES "SizeChart"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Designation','Employee','expense_categories',
    'Account','Expense','SizeChart','Product'] LOOP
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
let designations: DesignationsDrizzleRepository;
let categories: ExpenseCategoriesDrizzleRepository;
let charts: SizeChartsDrizzleRepository;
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
          return v !== null && typeof v === 'object' && !(v instanceof Date)
            ? JSON.stringify(v)
            : v;
        }),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

/** Strip identity/timestamps for cross-tenant create equivalence. */
function normalized(row: Record<string, unknown>): Record<string, unknown> {
  const {
    tenantId: _t,
    id: _i,
    createdAt,
    updatedAt,
    accountId: _a,
    account: _ac,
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
    `[golden-packet16j] mode=${golden.mode} server=${golden.serverVersion}`,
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
    applicationName: 'ecomate-golden-packet16j',
  };
  db = new DatabaseService({ config });
  designations = new DesignationsDrizzleRepository(db);
  categories = new ExpenseCategoriesDrizzleRepository(db);
  charts = new SizeChartsDrizzleRepository(db);

  // Seeds: same designation name + category slug + chart name in
  // both tenants (isolation traps), accounts, guard-leg rows.
  await seed(TENANT_A, 'Designation', [
    {
      id: 'des-a-1',
      name: 'Developer',
      slug: 'developer',
      level: 1,
      isActive: true,
      createdAt: W,
      updatedAt: W,
    },
    {
      id: 'des-a-2',
      name: 'Intern',
      slug: 'intern',
      level: 0,
      isActive: true,
      createdAt: W,
      updatedAt: W,
    },
  ]);
  await seed(TENANT_B, 'Designation', [
    {
      id: 'des-b-1',
      name: 'Developer',
      slug: 'developer',
      level: 5,
      isActive: true,
      createdAt: W,
      updatedAt: W,
    },
  ]);
  await seed(TENANT_A, 'Employee', [
    { id: 'emp-a-1', designationId: 'des-a-1' },
  ]);
  await seed(TENANT_A, 'Account', [
    {
      id: 'acc-a-exp',
      code: '6100',
      name: 'Rent Expense',
      type: 'expense',
      createdAt: W,
      updatedAt: W,
    },
    {
      id: 'acc-a-asset',
      code: '1000',
      name: 'Cash',
      type: 'asset',
      createdAt: W,
      updatedAt: W,
    },
  ]);
  await seed(TENANT_B, 'Account', [
    {
      id: 'acc-b-exp',
      code: '6100',
      name: 'Rent Expense',
      type: 'expense',
      createdAt: W,
      updatedAt: W,
    },
  ]);
  await seed(TENANT_A, 'expense_categories', [
    {
      id: 'cat-a-1',
      name: 'Rent',
      slug: 'rent',
      description: null,
      icon: null,
      color: null,
      expenseKind: 'fixed',
      isActive: true,
      sortOrder: 1,
      createdAt: W,
      updatedAt: W,
      accountId: 'acc-a-exp',
    },
    {
      id: 'cat-a-2',
      name: 'Travel',
      slug: 'travel',
      description: 'ভ্রমণ',
      icon: null,
      color: '#ff0000',
      expenseKind: 'variable',
      isActive: true,
      sortOrder: 2,
      createdAt: W,
      updatedAt: W,
      accountId: null,
    },
  ]);
  await seed(TENANT_B, 'expense_categories', [
    {
      id: 'cat-b-1',
      name: 'Rent',
      slug: 'rent',
      description: null,
      icon: null,
      color: null,
      expenseKind: 'fixed',
      isActive: true,
      sortOrder: 1,
      createdAt: W,
      updatedAt: W,
      accountId: 'acc-b-exp',
    },
  ]);
  await seed(TENANT_A, 'Expense', [
    {
      id: 'exp-a-1',
      categoryId: 'cat-a-1',
      amount: '15000.00',
      createdAt: W,
      updatedAt: W,
    },
  ]);
  await seed(TENANT_A, 'SizeChart', [
    {
      id: 'chart-a-1',
      name: 'Panjabi',
      description: null,
      image: null,
      tableData: [{ size: 'M', chest: 40 }],
      isActive: true,
      createdAt: W,
      updatedAt: W,
    },
  ]);
  await seed(TENANT_B, 'SizeChart', [
    {
      id: 'chart-b-1',
      name: 'Panjabi',
      description: null,
      image: null,
      tableData: [],
      isActive: true,
      createdAt: W,
      updatedAt: W,
    },
  ]);
  await seed(TENANT_A, 'Product', [
    { id: 'prod-a-1', sizeChartId: 'chart-a-1' },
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

describe('packet16j golden posture', () => {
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
        `SELECT count(*)::text AS n FROM "Designation"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });
});

describe('packet16j designations.writes golden', () => {
  it('create equivalence: Prisma A vs repository B, normalized zero-diff', async () => {
    const oldRow = await prismaA.designation.create({
      data: { name: 'Manager', slug: 'manager', level: 4 },
    });
    const newRow = await designations.create(TENANT_B, {
      name: 'Manager',
      slug: 'manager',
      level: 4,
    });
    assertZeroDiff(
      'designation create',
      normalized(oldRow),
      normalized(newRow),
    );
    expect(newRow.tenantId).toBe(TENANT_B);
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));
  });

  it('create read-back via Prisma zero-diff; duplicate name Conflict; slug collision P2002', async () => {
    const created = await designations.create(TENANT_A, {
      name: 'Designer',
      slug: 'designer',
      level: 2,
    });
    const readBack = await prismaA.designation.findFirst({
      where: { id: created.id },
    });
    assertZeroDiff('designation create read-back', readBack, created);

    await expect(
      designations.create(TENANT_A, {
        name: 'Designer',
        slug: 'designer-2',
        level: 0,
      }),
    ).rejects.toThrow('Designation name already exists');
    // Case-variant name passes the name check, dies on slug unique.
    const err = await designations
      .create(TENANT_A, { name: 'DESIGNER', slug: 'designer', level: 0 })
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2002');
    // Same name in B is fine (isolation).
    await expect(
      designations.create(TENANT_B, {
        name: 'Designer',
        slug: 'designer',
        level: 9,
      }),
    ).resolves.toMatchObject({ tenantId: TENANT_B, level: 9 });
  });

  it('update rename/re-slug read-back; missing + cross-tenant P2025; name conflict', async () => {
    const updated = await designations.update(TENANT_A, 'des-a-2', {
      name: 'Junior Developer',
      slug: 'junior-developer',
      level: 1,
    });
    assertZeroDiff(
      'designation update read-back',
      await prismaA.designation.findFirst({ where: { id: 'des-a-2' } }),
      updated,
    );
    expect(updated.updatedAt.getTime()).toBeGreaterThan(
      new Date('2026-02-01T10:00:00Z').getTime(),
    );

    for (const [tenant, id] of [
      [TENANT_A, 'missing'],
      [TENANT_A, 'des-b-1'],
    ] as const) {
      const err = await designations
        .update(tenant, id, { level: 1 })
        .catch((e: unknown) => e);
      expect(codeOf(err)).toBe('P2025');
    }
    await expect(
      designations.update(TENANT_A, 'des-a-2', {
        name: 'Developer',
        slug: 'developer',
      }),
    ).rejects.toThrow('Designation name already exists');
    // Failed update left the row byte-identical (rollback).
    assertZeroDiff(
      'designation failed update unchanged',
      await prismaA.designation.findFirst({ where: { id: 'des-a-2' } }),
      updated,
    );
  });

  it('remove: employee guard Conflict + intact; clean delete; cross-tenant P2025', async () => {
    await expect(designations.remove(TENANT_A, 'des-a-1')).rejects.toThrow(
      'Cannot delete designation assigned to employees',
    );
    expect(
      await prismaA.designation.findFirst({ where: { id: 'des-a-1' } }),
    ).not.toBeNull();

    const err = await designations
      .remove(TENANT_A, 'des-b-1')
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2025');
    expect(
      await prismaB.designation.findFirst({ where: { id: 'des-b-1' } }),
    ).not.toBeNull();

    await designations.remove(TENANT_A, 'des-a-2');
    expect(
      await prismaA.designation.findFirst({ where: { id: 'des-a-2' } }),
    ).toBeNull();
  });

  it('concurrent duplicate creates: one row, one Conflict/P2002', async () => {
    const input = { name: 'Analyst', slug: 'analyst', level: 1 };
    const results = await Promise.allSettled([
      designations.create(TENANT_A, input),
      designations.create(TENANT_A, input),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    const reason = (rejected as PromiseRejectedResult).reason;
    expect(
      codeOf(reason) === 'P2002' ||
        String(reason?.message).includes('already exists'),
    ).toBe(true);
    const rows = await prismaA.designation.findMany({
      where: { name: 'Analyst' },
    });
    expect(rows).toHaveLength(1);
  });

  it('withTenant throw rolls the insert back', async () => {
    await expect(
      db.withTenant(TENANT_A, async (tx) => {
        await tx.query(
          `INSERT INTO "Designation" (tenant_id, id, name, slug, level, ` +
            `"isActive", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ` +
            `0, true, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`,
          [TENANT_A, 'des-rollback', 'Rollback', 'rollback'],
        );
        throw new Error('rollback please');
      }),
    ).rejects.toThrow('rollback please');
    expect(
      await prismaA.designation.findFirst({ where: { id: 'des-rollback' } }),
    ).toBeNull();
  });
});

describe('packet16j expense-categories.writes golden', () => {
  const include = {
    _count: { select: { expenses: true } },
    account: { select: { id: true, code: true, name: true } },
  };

  it('create equivalence: Prisma A vs repository B, normalized zero-diff', async () => {
    const data = {
      name: 'Utilities',
      slug: 'utilities',
      description: 'বিদ্যুৎ বিল',
      expenseKind: 'variable',
      sortOrder: 3,
    };
    const oldRow = await prismaA.expenseCategory.create({
      data: { ...data, accountId: 'acc-a-exp' },
      include,
    });
    const newRow = await categories.create(TENANT_B, {
      ...data,
      accountId: 'acc-b-exp',
    });
    assertZeroDiff('category create', normalized(oldRow), normalized(newRow));
    expect(newRow.account).toEqual({
      id: 'acc-b-exp',
      code: '6100',
      name: 'Rent Expense',
    });
    expect(newRow._count).toEqual({ expenses: 0 });
  });

  it('create defaults + include read-back via Prisma zero-diff', async () => {
    const created = await categories.create(TENANT_A, {
      name: 'Marketing',
      slug: 'marketing',
    });
    expect(created).toMatchObject({
      description: null,
      icon: null,
      color: null,
      expenseKind: 'unclassified',
      isActive: true,
      sortOrder: 0,
      accountId: null,
      account: null,
      _count: { expenses: 0 },
    });
    assertZeroDiff(
      'category create read-back',
      await prismaA.expenseCategory.findFirst({
        where: { id: created.id },
        include,
      }),
      created,
    );
  });

  it('create guards: slug Conflict, cross-tenant account 404, asset account 400', async () => {
    await expect(
      categories.create(TENANT_A, { name: 'Rent 2', slug: 'rent' }),
    ).rejects.toThrow('Category with slug "rent" already exists');
    await expect(
      categories.create(TENANT_A, {
        name: 'X',
        slug: 'x-cat',
        accountId: 'acc-b-exp',
      }),
    ).rejects.toThrow('Account acc-b-exp not found');
    await expect(
      categories.create(TENANT_A, {
        name: 'X',
        slug: 'x-cat',
        accountId: 'acc-a-asset',
      }),
    ).rejects.toThrow('Account "1000" is of type asset, not expense');
    expect(
      await prismaA.expenseCategory.findFirst({ where: { slug: 'x-cat' } }),
    ).toBeNull();
  });

  it('update slug/kind/account-clear read-back; missing/cross-tenant P2025; failed update unchanged', async () => {
    const before = await prismaA.expenseCategory.findFirst({
      where: { id: 'cat-a-2' },
      include,
    });
    const updated = await categories.update(TENANT_A, 'cat-a-2', {
      slug: 'travel-2',
      expenseKind: 'fixed',
      accountId: 'acc-a-exp',
    });
    assertZeroDiff(
      'category update read-back',
      await prismaA.expenseCategory.findFirst({
        where: { id: 'cat-a-2' },
        include,
      }),
      updated,
    );
    expect(updated._count).toEqual({ expenses: 0 });

    const cleared = await categories.update(TENANT_A, 'cat-a-2', {
      accountId: null,
    });
    expect(cleared.accountId).toBeNull();
    expect(cleared.account).toBeNull();

    for (const [tenant, id] of [
      [TENANT_A, 'missing'],
      [TENANT_A, 'cat-b-1'],
    ] as const) {
      const err = await categories
        .update(tenant, id, { name: 'Nope' })
        .catch((e: unknown) => e);
      expect(codeOf(err)).toBe('P2025');
    }

    await expect(
      categories.update(TENANT_A, 'cat-a-2', { slug: 'rent' }),
    ).rejects.toThrow('Category with slug "rent" already exists');
    const after = await prismaA.expenseCategory.findFirst({
      where: { id: 'cat-a-2' },
      include,
    });
    expect(after.slug).toBe('travel-2');
    expect(after.updatedAt.getTime()).toBe(cleared.updatedAt.getTime());
    expect(before.slug).toBe('travel');
  });

  it('remove: expense guard Conflict + intact; cross-tenant expense FK-restricts P2003; clean delete plain row', async () => {
    await expect(categories.remove(TENANT_A, 'cat-a-1')).rejects.toThrow(
      'Cannot delete: 1 expense(s) use this category',
    );
    expect(
      await prismaA.expenseCategory.findFirst({ where: { id: 'cat-a-1' } }),
    ).not.toBeNull();

    // Corrupt cross-tenant reference: B expense -> A category.
    // Count leg cannot see it (tenant predicate), FK RESTRICT can.
    await seed(TENANT_B, 'Expense', [
      {
        id: 'exp-b-trap',
        categoryId: 'cat-a-2',
        amount: '10.00',
        createdAt: W,
        updatedAt: W,
      },
    ]);
    const err = await categories
      .remove(TENANT_A, 'cat-a-2')
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2003');
    expect(
      await prismaA.expenseCategory.findFirst({ where: { id: 'cat-a-2' } }),
    ).not.toBeNull();

    const marketing = await prismaA.expenseCategory.findFirst({
      where: { slug: 'marketing' },
    });
    const deleted = await categories.remove(TENANT_A, marketing.id);
    expect(Object.keys(deleted)).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'description',
      'icon',
      'color',
      'expenseKind',
      'isActive',
      'sortOrder',
      'createdAt',
      'updatedAt',
      'accountId',
    ]);
    assertZeroDiff('category deleted row', marketing, deleted);
    expect(
      await prismaA.expenseCategory.findFirst({
        where: { id: marketing.id },
      }),
    ).toBeNull();
  });
});

describe('packet16j size-charts.writes golden', () => {
  it('create equivalence: Prisma A vs repository B incl. JSONB tableData', async () => {
    const tableData = [
      { size: 'S', chest: 38, nested: { unit: 'inch' } },
      { size: 'M', chest: 40 },
    ];
    const oldRow = await prismaA.sizeChart.create({
      data: { name: 'Kurta', description: 'কুর্তা', tableData },
    });
    const newRow = await charts.create(TENANT_B, {
      name: 'Kurta',
      description: 'কুর্তা',
      tableData,
    });
    assertZeroDiff('chart create', normalized(oldRow), normalized(newRow));
    expect(newRow.tableData).toEqual(tableData);
  });

  it('create defaults: absent tableData -> [], explicit null -> SQL NULL', async () => {
    const absent = await charts.create(TENANT_A, { name: 'Defaulted' });
    expect(absent.tableData).toEqual([]);
    expect(absent.isActive).toBe(true);
    assertZeroDiff(
      'chart defaulted read-back',
      await prismaA.sizeChart.findFirst({ where: { id: absent.id } }),
      absent,
    );
    const nulled = await charts.create(TENANT_A, {
      name: 'Nulled',
      tableData: null,
    });
    expect(nulled.tableData).toBeNull();
    assertZeroDiff(
      'chart nulled read-back',
      await prismaA.sizeChart.findFirst({ where: { id: nulled.id } }),
      nulled,
    );
  });

  it('update tableData/isActive read-back; missing + cross-tenant P2025', async () => {
    const updated = await charts.update(TENANT_A, 'chart-a-1', {
      tableData: [{ size: 'L', chest: 42 }],
      isActive: false,
    });
    assertZeroDiff(
      'chart update read-back',
      await prismaA.sizeChart.findFirst({ where: { id: 'chart-a-1' } }),
      updated,
    );
    expect(updated.isActive).toBe(false);

    for (const [tenant, id] of [
      [TENANT_A, 'missing'],
      [TENANT_A, 'chart-b-1'],
    ] as const) {
      const err = await charts
        .update(tenant, id, { name: 'Nope' })
        .catch((e: unknown) => e);
      expect(codeOf(err)).toBe('P2025');
    }
    // B row untouched by A's attempts.
    const bRow = await prismaB.sizeChart.findFirst({
      where: { id: 'chart-b-1' },
    });
    expect(bRow.name).toBe('Panjabi');
  });

  it('remove: product FK SET NULL; cross-tenant P2025 + intact', async () => {
    const err = await charts
      .remove(TENANT_A, 'chart-b-1')
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2025');
    expect(
      await prismaB.sizeChart.findFirst({ where: { id: 'chart-b-1' } }),
    ).not.toBeNull();

    await charts.remove(TENANT_A, 'chart-a-1');
    expect(
      await prismaA.sizeChart.findFirst({ where: { id: 'chart-a-1' } }),
    ).toBeNull();
    const product = await db.withTenant(TENANT_A, (tx) =>
      tx.query(`SELECT "sizeChartId" FROM "Product" WHERE id = $1`, [
        'prod-a-1',
      ]),
    );
    expect(product[0].sizeChartId).toBeNull();
  });
});
