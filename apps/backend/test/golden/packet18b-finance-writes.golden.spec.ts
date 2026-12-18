import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { CodMismatchDrizzleRepository } from '../../src/cod-mismatch/cod-mismatch-drizzle.repository';
import { ExpensesDrizzleRepository } from '../../src/expenses/expenses-drizzle.repository';
import { FinancialPeriodsDrizzleRepository } from '../../src/financial-periods/financial-periods-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet18-B
 * (DEC-22): dual-path WRITE closures financial-periods.writes /
 * cod-mismatch.writes (resolve only) / expenses.writes
 * (non-journal branches + remove). Flags OFF; repositories
 * exercised directly. Old path: REAL PrismaClient per tenant
 * (adapter-pg, tenant GUC via pool options, RLS alone, exact
 * service shapes). Journal money legs, cod recompute and
 * exchange settlement/stock are Prisma-pinned (unit-spec
 * territory); here only the journal marker's no-write
 * guarantee is proven on real DB.
 *
 * Schema mirrors prisma/schema.prisma + baseline for touched
 * tables; Account/Order carry only FK/select columns. RLS
 * FORCE + policy + guard mirror 0002.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'FinancialPeriod',
  'JournalEntry',
  'JournalEntryLine',
  'Account',
  'expense_categories',
  'Expense',
  'SystemSetting',
  'Order',
  'CodMismatchAlert',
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

CREATE TABLE "FinancialPeriod" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "startDate" TIMESTAMP(3) NOT NULL, "endDate" TIMESTAMP(3) NOT NULL,
  "isClosed" BOOLEAN NOT NULL DEFAULT false, ${STAMPS},
  CONSTRAINT "FinancialPeriod_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FinancialPeriod_tenant_id_startDate_endDate_key"
  ON "FinancialPeriod"("tenant_id", "startDate", "endDate");
CREATE TABLE "Account" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "code" TEXT NOT NULL,
  "name" TEXT NOT NULL, "type" TEXT NOT NULL, ${STAMPS},
  CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "JournalEntry" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "entryNo" TEXT NOT NULL,
  "periodId" TEXT NOT NULL, "entryDate" TIMESTAMP(3) NOT NULL,
  "description" TEXT NOT NULL,
  "totalDebit" DECIMAL(14,2) NOT NULL, "totalCredit" DECIMAL(14,2) NOT NULL,
  "isOpening" BOOLEAN NOT NULL DEFAULT false, "referenceNo" TEXT,
  "createdBy" TEXT, "updatedBy" TEXT, ${STAMPS},
  CONSTRAINT "JournalEntry_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "JournalEntry_periodId_fkey" FOREIGN KEY ("periodId")
    REFERENCES "FinancialPeriod"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "JournalEntry_tenant_id_entryNo_key"
  ON "JournalEntry"("tenant_id", "entryNo");
CREATE TABLE "JournalEntryLine" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "entryId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "debit" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "credit" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "description" TEXT, ${STAMPS},
  CONSTRAINT "JournalEntryLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "JournalEntryLine_entryId_fkey" FOREIGN KEY ("entryId")
    REFERENCES "JournalEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "JournalEntryLine_accountId_fkey" FOREIGN KEY ("accountId")
    REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE TABLE "expense_categories" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "description" TEXT, "icon" TEXT, "color" TEXT,
  "expenseKind" TEXT NOT NULL DEFAULT 'unclassified',
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, ${STAMPS}, "accountId" TEXT,
  CONSTRAINT "expense_categories_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expense_categories_accountId_fkey" FOREIGN KEY ("accountId")
    REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "expense_categories_tenant_id_slug_key"
  ON "expense_categories"("tenant_id", "slug");
CREATE TABLE "Expense" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "description" TEXT NOT NULL,
  "categoryId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL, "taxAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "expenseDate" TIMESTAMP(3) NOT NULL, "paymentMethod" TEXT,
  "paymentAccountId" TEXT, "journalEntryId" TEXT,
  "referenceNo" TEXT, "notes" TEXT, "receiptUrl" TEXT,
  "sourceType" TEXT, "sourceId" TEXT, "createdBy" TEXT, "updatedBy" TEXT,
  ${STAMPS},
  CONSTRAINT "Expense_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Expense_categoryId_fkey" FOREIGN KEY ("categoryId")
    REFERENCES "expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "Expense_paymentAccountId_fkey" FOREIGN KEY ("paymentAccountId")
    REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Expense_journalEntryId_fkey" FOREIGN KEY ("journalEntryId")
    REFERENCES "JournalEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "Expense_journalEntryId_key" ON "Expense"("journalEntryId");
CREATE UNIQUE INDEX "Expense_tenant_id_sourceType_sourceId_key"
  ON "Expense"("tenant_id", "sourceType", "sourceId");
CREATE TABLE "SystemSetting" (
  ${TENANT_COL}, "key" TEXT NOT NULL, "value" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("tenant_id", "key")
);
CREATE TABLE "Order" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "timeline" JSONB DEFAULT '[]', ${STAMPS},
  CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "CodMismatchAlert" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "orderId" TEXT NOT NULL,
  "courier" TEXT NOT NULL, "consignmentId" TEXT NOT NULL,
  "courierAmount" DECIMAL(10,2) NOT NULL, "systemDue" DECIMAL(10,2) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'open', "resolvedBy" TEXT,
  "resolvedAt" TIMESTAMP(3), ${STAMPS},
  CONSTRAINT "CodMismatchAlert_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CodMismatchAlert_orderId_fkey" FOREIGN KEY ("orderId")
    REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['FinancialPeriod','JournalEntry',
    'JournalEntryLine','Account','expense_categories','Expense',
    'SystemSetting','Order','CodMismatchAlert'] LOOP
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
let periods: FinancialPeriodsDrizzleRepository;
let cod: CodMismatchDrizzleRepository;
let expenses: ExpensesDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
const W = '2026-11-30 10:00:00';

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
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

function normalized(row: Record<string, unknown>): Record<string, unknown> {
  const { tenantId: _t, id: _i, createdAt: _c, updatedAt: _u, ...rest } = row;
  return rest;
}
const codeOf = (err: unknown) => (err as { code?: string })?.code;

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet18b] mode=${golden.mode} server=${golden.serverVersion}`,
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
    applicationName: 'ecomate-golden-packet18b',
  };
  db = new DatabaseService({ config });
  periods = new FinancialPeriodsDrizzleRepository(db);
  cod = new CodMismatchDrizzleRepository(db);
  expenses = new ExpensesDrizzleRepository(db);

  for (const [tenant, s] of [
    [TENANT_A, 'a'],
    [TENANT_B, 'b'],
  ] as const) {
    await seed(tenant, 'Account', [
      {
        id: `cash-${s}`,
        code: '1001',
        name: 'Cash',
        type: 'asset',
        createdAt: W,
        updatedAt: W,
      },
      {
        id: `rent-${s}`,
        code: '5001',
        name: 'Rent Expense',
        type: 'expense',
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await seed(tenant, 'expense_categories', [
      {
        id: `cat-${s}`,
        name: 'Rent',
        slug: 'rent',
        description: null,
        icon: null,
        color: null,
        expenseKind: 'fixed',
        isActive: true,
        sortOrder: 0,
        createdAt: W,
        updatedAt: W,
        accountId: `rent-${s}`,
      },
    ]);
    await seed(tenant, 'SystemSetting', [
      { key: 'accounting_enabled', value: 'false', updatedAt: W },
    ]);
    await seed(tenant, 'FinancialPeriod', [
      {
        id: `per-close-${s}`,
        name: 'November 2026',
        startDate: '2026-11-01 00:00:00',
        endDate: '2026-11-30 23:59:59.999',
        isClosed: false,
        createdAt: W,
        updatedAt: W,
      },
      {
        id: `per-empty-${s}`,
        name: 'October 2026',
        startDate: '2026-10-01 00:00:00',
        endDate: '2026-10-31 23:59:59.999',
        isClosed: false,
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await seed(tenant, 'JournalEntry', [
      {
        id: `je-close-${s}`,
        entryNo: `JE-${s}-1`,
        periodId: `per-close-${s}`,
        entryDate: W,
        description: 'seed',
        totalDebit: '100.00',
        totalCredit: '100.00',
        isOpening: false,
        referenceNo: null,
        createdBy: null,
        updatedBy: null,
        createdAt: W,
        updatedAt: W,
      },
      {
        id: `je-exp-${s}`,
        entryNo: `EXP-JE-${s}-1`,
        periodId: `per-close-${s}`,
        entryDate: W,
        description: 'Expense: ভাড়া',
        totalDebit: '1575.75',
        totalCredit: '1575.75',
        isOpening: false,
        referenceNo: `exp-del-${s}`,
        createdBy: null,
        updatedBy: null,
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await seed(tenant, 'JournalEntryLine', [
      {
        id: `jel-${s}-1`,
        entryId: `je-exp-${s}`,
        accountId: `rent-${s}`,
        debit: '1575.75',
        credit: '0',
        description: 'ভাড়া',
        createdAt: W,
        updatedAt: W,
      },
      {
        id: `jel-${s}-2`,
        entryId: `je-exp-${s}`,
        accountId: `cash-${s}`,
        debit: '0',
        credit: '1575.75',
        description: 'Payment via account',
        createdAt: W,
        updatedAt: W,
      },
    ]);
    const expense = (id: string, journalEntryId: string | null) => ({
      id,
      description: 'ভাড়া',
      categoryId: `cat-${s}`,
      amount: '1500.50',
      taxAmount: '75.25',
      expenseDate: '2026-12-01 10:00:00',
      paymentMethod: 'cash',
      paymentAccountId: `cash-${s}`,
      journalEntryId,
      referenceNo: null,
      notes: null,
      receiptUrl: null,
      sourceType: null,
      sourceId: null,
      createdBy: 'user-1',
      updatedBy: null,
      createdAt: W,
      updatedAt: W,
    });
    await seed(tenant, 'Expense', [
      expense(`exp-del-${s}`, `je-exp-${s}`),
      expense(`exp-upd-${s}`, null),
      expense(`exp-keep-${s}`, null),
    ]);
    await seed(tenant, 'Order', [
      {
        id: `ord-${s}`,
        timeline: JSON.stringify([
          { event: 'created', at: '2026-12-01T10:00:00.000Z' },
        ]),
        createdAt: W,
        updatedAt: W,
      },
    ]);
    await seed(tenant, 'CodMismatchAlert', [
      {
        id: `alert-${s}`,
        orderId: `ord-${s}`,
        courier: 'pathao',
        consignmentId: 'CN-1',
        courierAmount: '1200.50',
        systemDue: '1000.00',
        status: 'open',
        resolvedBy: null,
        resolvedAt: null,
        createdAt: W,
        updatedAt: W,
      },
      {
        id: `alert2-${s}`,
        orderId: `ord-${s}`,
        courier: 'pathao',
        consignmentId: 'CN-2',
        courierAmount: '500.00',
        systemDue: '450.00',
        status: 'open',
        resolvedBy: null,
        resolvedAt: null,
        createdAt: W,
        updatedAt: W,
      },
    ]);
  }
  // Corrupt cross-tenant legs for rollback proofs: alert in A
  // pointing at B's order; expense in A linked to B's journal.
  await seed(TENANT_A, 'CodMismatchAlert', [
    {
      id: 'alert-orphan-a',
      orderId: 'ord-b',
      courier: 'pathao',
      consignmentId: 'CN-X',
      courierAmount: '10.00',
      systemDue: '9.00',
      status: 'open',
      resolvedBy: null,
      resolvedAt: null,
      createdAt: W,
      updatedAt: W,
    },
  ]);
  await seed(TENANT_A, 'Expense', [
    {
      id: 'exp-orphan-a',
      description: 'orphan',
      categoryId: 'cat-a',
      amount: '10.00',
      taxAmount: '0',
      expenseDate: '2026-12-01 10:00:00',
      paymentMethod: null,
      paymentAccountId: null,
      journalEntryId: 'je-close-b',
      referenceNo: null,
      notes: null,
      receiptUrl: null,
      sourceType: null,
      sourceId: null,
      createdBy: null,
      updatedBy: null,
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

describe('packet18b golden posture', () => {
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
        `SELECT count(*)::text AS n FROM "Expense"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });
});

describe('packet18b financial-periods.writes golden', () => {
  const dto = {
    name: 'January 2027',
    startDate: new Date('2027-01-01T00:00:00.000Z'),
    endDate: new Date('2027-01-31T23:59:59.999Z'),
  };

  it('create equivalence Prisma A vs repo B + read-back zero-diff', async () => {
    const oldRow = await prismaA.$transaction(async (tx: any) => {
      const overlapping = await tx.financialPeriod.findFirst({
        where: {
          startDate: { lte: dto.endDate },
          endDate: { gte: dto.startDate },
        },
      });
      expect(overlapping).toBeNull();
      return tx.financialPeriod.create({ data: dto });
    });
    const newRow = await periods.createPeriod(TENANT_B, dto);
    assertZeroDiff('period create', normalized(oldRow), normalized(newRow));
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));
    assertZeroDiff(
      'period create read-back',
      await prismaB.financialPeriod.findFirst({ where: { id: newRow.id } }),
      newRow,
    );
  });

  it('overlap Conflict; cross-tenant close NotFound; covering equivalence', async () => {
    await expect(periods.createPeriod(TENANT_B, dto)).rejects.toThrow(
      'already exists for this date range',
    );
    await expect(periods.closePeriod(TENANT_B, 'per-close-a')).rejects.toThrow(
      'not found',
    );
    const coveringPrisma = await prismaA.financialPeriod.findFirst({
      where: {
        startDate: { lte: new Date('2026-11-15T00:00:00.000Z') },
        endDate: { gte: new Date('2026-11-15T00:00:00.000Z') },
      },
      orderBy: { startDate: 'desc' },
    });
    const coveringRepo = await periods.findCoveringPeriod(
      TENANT_B,
      new Date('2026-11-15T00:00:00.000Z'),
    );
    expect(coveringRepo.name).toBe(coveringPrisma.name);
    expect(coveringRepo.startDate).toEqual(coveringPrisma.startDate);
  });

  it('close/open equivalence; already-closed/open + empty-period guards', async () => {
    await expect(periods.closePeriod(TENANT_B, 'per-empty-b')).rejects.toThrow(
      'no journal entries',
    );
    const oldClosed = await prismaA.$transaction(async (tx: any) => {
      const period = await tx.financialPeriod.findFirst({
        where: { id: 'per-close-a' },
      });
      expect(period.isClosed).toBe(false);
      const entryCount = await tx.journalEntry.count({
        where: { periodId: 'per-close-a' },
      });
      expect(entryCount).toBeGreaterThan(0);
      return tx.financialPeriod.update({
        where: { id: 'per-close-a' },
        data: { isClosed: true },
      });
    });
    const newClosed = await periods.closePeriod(TENANT_B, 'per-close-b');
    assertZeroDiff(
      'period close',
      normalized(oldClosed),
      normalized(newClosed),
    );
    await expect(periods.closePeriod(TENANT_B, 'per-close-b')).rejects.toThrow(
      'already closed',
    );
    const reopened = await periods.openPeriod(TENANT_B, 'per-close-b');
    expect(reopened.isClosed).toBe(false);
    await expect(periods.openPeriod(TENANT_B, 'per-close-b')).rejects.toThrow(
      'already open',
    );
  });

  it('concurrent duplicate creates converge on one row (Conflict or P2002)', async () => {
    const race = {
      name: 'February 2027',
      startDate: new Date('2027-02-01T00:00:00.000Z'),
      endDate: new Date('2027-02-28T23:59:59.999Z'),
    };
    const results = await Promise.allSettled([
      periods.createPeriod(TENANT_B, race),
      periods.createPeriod(TENANT_B, race),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const bad = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    const reason = (bad[0] as PromiseRejectedResult).reason;
    expect(
      codeOf(reason) === 'P2002' ||
        String(reason?.message).includes('already exists'),
    ).toBe(true);
    const rows = await prismaB.financialPeriod.findMany({
      where: { name: 'February 2027' },
    });
    expect(rows).toHaveLength(1);
  });

  it('withTenant throw rolls back the insert', async () => {
    await expect(
      db.withTenant(
        TENANT_B,
        async (tx) => {
          await tx.query(
            `INSERT INTO "FinancialPeriod" (tenant_id, id, name, "startDate", "endDate", "isClosed", "createdAt", "updatedAt") ` +
              `VALUES ($1, 'per-rollback', 'Rollback', '2027-03-01', '2027-03-31', false, now(), now())`,
            [TENANT_B],
          );
          throw new Error('boom');
        },
        { accessMode: 'read-write', operationClass: 'write' } as const,
      ),
    ).rejects.toThrow('boom');
    expect(
      await prismaB.financialPeriod.findFirst({
        where: { id: 'per-rollback' },
      }),
    ).toBeNull();
  });
});

describe('packet18b cod-mismatch.writes golden', () => {
  it('resolve equivalence Prisma A vs repo B + timeline append', async () => {
    const oldRow = await prismaA.codMismatchAlert.update({
      where: { id: 'alert-a' },
      data: {
        status: 'resolved',
        resolvedBy: 'user-1',
        resolvedAt: new Date(),
      },
    });
    const orderA = await prismaA.order.findFirst({
      where: { id: 'ord-a' },
      select: { timeline: true },
    });
    const arrA = [...(orderA.timeline as unknown[])];
    arrA.push({
      event: 'COD mismatch resolved by user-1 (CN-1)',
      at: new Date().toISOString(),
    });
    await prismaA.order.update({
      where: { id: 'ord-a' },
      data: { timeline: arrA as never },
      select: { id: true },
    });

    const newRow = await cod.resolve(TENANT_B, 'alert-b', 'user-1', 'ord-b');
    const strip = (r: any) => {
      const { resolvedAt: _r, ...rest } = normalized(r);
      return { ...rest, orderId: 'ord' };
    };
    assertZeroDiff('cod resolve', strip(oldRow), strip(newRow));
    expect(newRow.courierAmount.toString()).toBe('1200.5');
    const orderB = await prismaB.order.findFirst({
      where: { id: 'ord-b' },
      select: { timeline: true },
    });
    const timelineB = orderB.timeline as Array<{ event: string }>;
    expect(timelineB).toHaveLength(2);
    expect(timelineB[1].event).toBe('COD mismatch resolved by user-1 (CN-1)');
    assertZeroDiff(
      'cod resolve read-back',
      await prismaB.codMismatchAlert.findFirst({ where: { id: 'alert-b' } }),
      newRow,
    );
  });

  it('wrong order NotFound; cross-tenant P2025; orphan order rolls back', async () => {
    await expect(
      cod.resolve(TENANT_B, 'alert2-b', 'user-1', 'ord-a'),
    ).rejects.toThrow('not found for order');
    await expect(
      cod.resolve(TENANT_B, 'alert2-a', 'user-1'),
    ).rejects.toMatchObject({ code: 'P2025' });
    // Alert in A, order in B: timeline leg misses under RLS ->
    // P2025 and the resolve itself rolls back (still open).
    await expect(
      cod.resolve(TENANT_A, 'alert-orphan-a', 'user-1'),
    ).rejects.toMatchObject({ code: 'P2025' });
    const orphan = await prismaA.codMismatchAlert.findFirst({
      where: { id: 'alert-orphan-a' },
    });
    expect(orphan.status).toBe('open');
    expect(orphan.resolvedBy).toBeNull();
  });
});

describe('packet18b expenses.writes golden', () => {
  const include = {
    category: {
      include: { account: { select: { id: true, code: true, name: true } } },
    },
    paymentAccount: { select: { id: true, code: true, name: true } },
    journalEntry: {
      include: {
        lines: {
          include: {
            account: { select: { id: true, code: true, name: true } },
          },
        },
        period: { select: { id: true, name: true } },
      },
    },
  };
  const input = (s: string) => ({
    description: 'ভাড়া',
    categoryId: `cat-${s}`,
    amount: 1500.5,
    taxAmount: 75.25,
    expenseDate: new Date('2026-12-01T10:00:00.000Z'),
    paymentMethod: 'cash',
    paymentAccountId: `cash-${s}`,
  });
  const stripExpense = (r: any) => {
    const rest = normalized(r);
    return {
      ...rest,
      categoryId: 'cat',
      paymentAccountId: 'cash',
      category: r.category
        ? {
            ...normalized(r.category),
            accountId: 'rent',
            account: r.category.account
              ? { ...r.category.account, id: 'rent' }
              : null,
          }
        : null,
      paymentAccount: r.paymentAccount
        ? { ...r.paymentAccount, id: 'cash' }
        : null,
    };
  };

  it('non-journal create equivalence Prisma A vs repo B, Decimal exact', async () => {
    const created = await prismaA.expense.create({
      data: { ...input('a'), createdBy: 'user-1' },
    });
    const oldRow = await prismaA.expense.findFirst({
      where: { id: created.id },
      include,
    });
    const result = await expenses.createExpense(TENANT_B, input('b'), 'user-1');
    expect(result.kind).toBe('created');
    const newRow = (result as { expense: any }).expense;
    assertZeroDiff(
      'expense create',
      stripExpense(oldRow),
      stripExpense(newRow),
    );
    expect(newRow.amount.toString()).toBe('1500.5');
    expect(newRow.taxAmount.toString()).toBe('75.25');
    const readBack = await prismaB.expense.findFirst({
      where: { id: newRow.id },
      include,
    });
    assertZeroDiff('expense create read-back', readBack, newRow);
  });

  it('journal branch marker: no Drizzle write when accounting on', async () => {
    await db.withTenant(
      TENANT_B,
      async (tx) => {
        await tx.query(
          `UPDATE "SystemSetting" SET value = 'true' WHERE tenant_id = $1 AND key = 'accounting_enabled'`,
          [TENANT_B],
        );
      },
      { accessMode: 'read-write', operationClass: 'write' } as const,
    );
    const before = await prismaB.expense.count();
    const result = await expenses.createExpense(TENANT_B, input('b'), 'u');
    expect(result).toEqual({ kind: 'journal-pinned' });
    expect(await prismaB.expense.count()).toBe(before);
    await db.withTenant(
      TENANT_B,
      async (tx) => {
        await tx.query(
          `UPDATE "SystemSetting" SET value = 'false' WHERE tenant_id = $1 AND key = 'accounting_enabled'`,
          [TENANT_B],
        );
      },
      { accessMode: 'read-write', operationClass: 'write' } as const,
    );
  });

  it('missing category / non-asset payment account guards', async () => {
    await expect(
      expenses.createExpense(TENANT_B, { ...input('b'), categoryId: 'nope' }),
    ).rejects.toThrow('Expense category nope not found');
    await expect(
      expenses.createExpense(TENANT_B, {
        ...input('b'),
        paymentAccountId: 'rent-b',
      }),
    ).rejects.toThrow('Asset-type');
  });

  it('non-journal update equivalence; journal update marker leaves row intact', async () => {
    await prismaA.expense.update({
      where: { id: 'exp-upd-a' },
      data: { amount: 1600.75, notes: 'x', updatedBy: 'user-2' },
    });
    const result = await expenses.updateExpense(
      TENANT_B,
      'exp-upd-b',
      { amount: 1600.75, notes: 'x' },
      'user-2',
    );
    expect(result).toBe('updated');
    const oldRow = await prismaA.expense.findFirst({
      where: { id: 'exp-upd-a' },
    });
    const newRow = await prismaB.expense.findFirst({
      where: { id: 'exp-upd-b' },
    });
    assertZeroDiff(
      'expense update',
      { ...normalized(oldRow), categoryId: 'cat', paymentAccountId: 'cash' },
      { ...normalized(newRow), categoryId: 'cat', paymentAccountId: 'cash' },
    );
    expect(newRow.amount.toString()).toBe('1600.75');

    const marker = await expenses.updateExpense(TENANT_B, 'exp-del-b', {
      amount: 2000,
    });
    expect(marker).toBe('journal-pinned');
    const intact = await prismaB.expense.findFirst({
      where: { id: 'exp-del-b' },
    });
    expect(intact.amount.toString()).toBe('1500.5');
    await expect(
      expenses.updateExpense(TENANT_B, 'exp-upd-a', { notes: 'y' }),
    ).rejects.toThrow('not found');
  });

  it('remove equivalence incl. journal + lines cascade; isolation; rollback', async () => {
    await prismaA.$transaction(async (tx: any) => {
      await tx.expense.update({
        where: { id: 'exp-del-a' },
        data: { journalEntryId: null },
      });
      await tx.journalEntry.delete({ where: { id: 'je-exp-a' } });
      await tx.expense.delete({ where: { id: 'exp-del-a' } });
    });
    await expenses.removeExpense(TENANT_B, 'exp-del-b');
    for (const [prisma, s] of [
      [prismaA, 'a'],
      [prismaB, 'b'],
    ] as const) {
      expect(
        await prisma.expense.findFirst({ where: { id: `exp-del-${s}` } }),
      ).toBeNull();
      expect(
        await prisma.journalEntry.findFirst({
          where: { id: `je-exp-${s}` },
          select: { id: true },
        }),
      ).toBeNull();
      expect(
        await prisma.journalEntryLine.count({
          where: { entryId: `je-exp-${s}` },
        }),
      ).toBe(0);
    }
    await expect(
      expenses.removeExpense(TENANT_B, 'exp-keep-a'),
    ).rejects.toThrow('not found');
    expect(
      await prismaA.expense.findFirst({ where: { id: 'exp-keep-a' } }),
    ).not.toBeNull();
    // Journal in other tenant: delete leg P2025, whole remove
    // rolls back (expense + link intact).
    await expect(
      expenses.removeExpense(TENANT_A, 'exp-orphan-a'),
    ).rejects.toMatchObject({ code: 'P2025' });
    const orphan = await prismaA.expense.findFirst({
      where: { id: 'exp-orphan-a' },
    });
    expect(orphan.journalEntryId).toBe('je-close-b');
  });
});
