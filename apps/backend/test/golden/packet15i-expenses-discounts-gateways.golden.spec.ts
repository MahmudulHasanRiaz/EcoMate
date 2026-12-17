import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { ExpensesDrizzleRepository } from '../../src/expenses/expenses-drizzle.repository';
import { DiscountsDrizzleRepository } from '../../src/discounts/discounts-drizzle.repository';
import { GatewaysDrizzleRepository } from '../../src/gateways/gateways-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet15-I (DEC-22):
 * expenses.reads / discounts.reads / gateways.reads on embedded
 * PG. New path = repositories on withTenant (tenant_id=$1 +
 * FORCE RLS, read-only). Old-shape = hand-built Prisma-shape
 * expectations. Tenant B traps: same gateway code, expense
 * pointing at A's category, discount application pointing at
 * A's order. Gateway credentials carry secret values that must
 * never appear in any result (keys only, computed in SQL).
 * Money traps: trailing-zero Decimals, summary sum, partial
 * override amounts. FKs omitted so cross-tenant refs can exist.
 */
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const W = '2026-12-01 10:00:00';
const D = new Date('2026-12-01T10:00:00.000Z');
const T = 'TEXT', TS = 'TIMESTAMP(3)', DEC = 'DECIMAL(14,2)';

const TABLES: Record<string, [string, string][]> = {
  Expense: [['description',T],['categoryId',T],['amount',DEC],['taxAmount',DEC],['expenseDate',TS],['paymentMethod',T],['paymentAccountId',T],['journalEntryId',T],['referenceNo',T],['notes',T],['receiptUrl',T],['sourceType',T],['sourceId',T],['createdBy',T],['updatedBy',T],['createdAt',TS],['updatedAt',TS]],
  expense_categories: [['name',T],['slug',T],['description',T],['icon',T],['color',T],['expenseKind',T],['isActive','BOOLEAN'],['sortOrder','INTEGER'],['createdAt',TS],['updatedAt',TS],['accountId',T]],
  Account: [['code',T],['name',T],['type',T]],
  JournalEntry: [['entryNo',T],['periodId',T],['entryDate',TS],['description',T],['totalDebit',DEC],['totalCredit',DEC],['isOpening','BOOLEAN'],['referenceNo',T],['createdBy',T],['updatedBy',T],['createdAt',TS],['updatedAt',TS]],
  JournalEntryLine: [['entryId',T],['accountId',T],['debit',DEC],['credit',DEC],['description',T],['createdAt',TS],['updatedAt',TS]],
  FinancialPeriod: [['name',T],['startDate',TS],['endDate',TS]],
  Discount: [['title',T],['scope',T],['categoryIds','TEXT[]'],['productIds','TEXT[]'],['type',T],['value',DEC],['minOrderAmount',DEC],['startsAt',TS],['endsAt',TS],['isActive','BOOLEAN'],['minQuantity','INTEGER'],['excludeSaleItems','BOOLEAN'],['maxDiscountAmount',DEC],['combineWithCoupon','BOOLEAN'],['maxUses','INTEGER'],['maxUsesPerCustomer','INTEGER'],['firstOrderOnly','BOOLEAN'],['priority','INTEGER'],['variantIds','TEXT[]'],['createdAt',TS],['updatedAt',TS]],
  DiscountApplication: [['discountId',T],['orderId',T],['amount',DEC],['createdAt',TS]],
  Category: [['name',T]],
  Product: [['name',T]],
  Order: [['displayId',T],['total',DEC]],
  PaymentOption: [['type','"PaymentOptionType"'],['name',T],['description',T],['enabled','BOOLEAN'],['sortOrder','INTEGER'],['createdAt',TS],['updatedAt',TS]],
  PaymentGateway: [['code',T],['name',T],['type',T],['paymentOptionType','"PaymentOptionType"'],['enabled','BOOLEAN'],['mode',T],['phoneNumber',T],['accountId',T],['credentials','JSONB'],['sortOrder','INTEGER'],['staffAutoVerifiedOverride','BOOLEAN'],['editAllowedOverride','BOOLEAN'],['showOnStorefront','BOOLEAN'],['showOnAdmin','BOOLEAN'],['showOnPos','BOOLEAN'],['logoUrl',T],['createdAt',TS],['updatedAt',TS]],
  BankAccount: [['gatewayId',T],['bankName',T],['accountHolderName',T],['accountNumber',T],['branchName',T],['routingNumber',T],['accountType',T],['isActive','BOOLEAN'],['sortOrder','INTEGER'],['createdAt',TS],['updatedAt',TS]],
  ProductPaymentOption: [['productId',T],['comboId',T],['paymentOptionType','"PaymentOptionType"'],['enabled','BOOLEAN'],['partialFixedAmount',DEC],['partialPercentage',DEC],['createdAt',TS],['updatedAt',TS]],
};

function schemaSql(): string {
  const tables = Object.entries(TABLES).map(([name, cols]) => {
    const defs = cols.map(([c, ty]) => `"${c}" ${ty}`).join(', ');
    return `CREATE TABLE "${name}" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL, ${defs}, CONSTRAINT "${name}_pkey" PRIMARY KEY ("id"));`;
  }).join('\n');
  const names = Object.keys(TABLES).map((n) => `'${n}'`).join(',');
  return `
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
${tables}
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${names}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;
}

let golden: GoldenDb;
let db: DatabaseService;
let expenses: ExpensesDrizzleRepository;
let discounts: DiscountsDrizzleRepository;
let gateways: GatewaysDrizzleRepository;

const config = (connectionString: string): DatabaseConfig => ({
  enabled: true, connectionString, poolMax: 4,
  idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
  statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 60_000,
  applicationName: 'ecomate-golden-packet15i',
});
const json = (v: unknown) => JSON.parse(JSON.stringify(v));

async function seed(tenantId: string, table: string, rows: Record<string, unknown>[]) {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) => (c === 'credentials' && row[c] !== null ? JSON.stringify(row[c]) : row[c])),
      );
    }
  });
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet15i] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  try { await owner.connect(); await owner.query(schemaSql()); }
  finally { await owner.end().catch(() => undefined); }
  db = new DatabaseService({ config: config(golden.appUrl) });
  expenses = new ExpensesDrizzleRepository(db);
  discounts = new DiscountsDrizzleRepository(db);
  gateways = new GatewaysDrizzleRepository(db);

  await seed(A, 'Account', [
    { id: 'a1', code: '1001', name: 'Cash', type: 'asset' },
    { id: 'a2', code: '5001', name: 'Rent Expense', type: 'expense' },
  ]);
  await seed(A, 'expense_categories', [{
    id: 'c1', name: 'ভাড়া', slug: 'rent', description: null, icon: null,
    color: null, expenseKind: 'fixed', isActive: true, sortOrder: 0,
    createdAt: W, updatedAt: W, accountId: 'a2',
  }]);
  await seed(A, 'FinancialPeriod', [{ id: 'p1', name: 'Dec 2026', startDate: W, endDate: W }]);
  await seed(A, 'JournalEntry', [{
    id: 'j1', entryNo: 'EXP-JE-1', periodId: 'p1', entryDate: W,
    description: 'Expense: rent', totalDebit: '1500.50', totalCredit: '1500.50',
    isOpening: false, referenceNo: 'e1', createdBy: null, updatedBy: null,
    createdAt: W, updatedAt: W,
  }]);
  await seed(A, 'JournalEntryLine', [
    { id: 'l1', entryId: 'j1', accountId: 'a2', debit: '1500.50', credit: '0.00', description: 'rent', createdAt: W, updatedAt: W },
    { id: 'l2', entryId: 'j1', accountId: 'a1', debit: '0.00', credit: '1500.50', description: null, createdAt: W, updatedAt: W },
  ]);
  await seed(A, 'Expense', [{
    id: 'e1', description: 'Office rent', categoryId: 'c1', amount: '1500.50',
    taxAmount: '0.00', expenseDate: W, paymentMethod: 'cash',
    paymentAccountId: 'a1', journalEntryId: 'j1', referenceNo: null,
    notes: null, receiptUrl: null, sourceType: null, sourceId: null,
    createdBy: null, updatedBy: null, createdAt: W, updatedAt: W,
  }]);
  // B trap: expense pointing at A's category/account/journal ids.
  await seed(B, 'Expense', [{
    id: 'e-b1', description: 'B rent', categoryId: 'c1', amount: '999.00',
    taxAmount: '0.00', expenseDate: W, paymentMethod: null,
    paymentAccountId: 'a1', journalEntryId: 'j1', referenceNo: null,
    notes: null, receiptUrl: null, sourceType: null, sourceId: null,
    createdBy: null, updatedBy: null, createdAt: W, updatedAt: W,
  }]);

  await seed(A, 'Category', [{ id: 'cat1', name: 'Panjabi' }]);
  await seed(A, 'Order', [{ id: 'o1', displayId: 'ORD-1', total: '1000.00' }]);
  await seed(A, 'Discount', [{
    id: 'd1', title: 'Eid', scope: 'CATEGORY', categoryIds: ['cat1'],
    productIds: [], type: 'percentage', value: '10.50', minOrderAmount: null,
    startsAt: null, endsAt: null, isActive: true, minQuantity: null,
    excludeSaleItems: false, maxDiscountAmount: '500.00',
    combineWithCoupon: true, maxUses: null, maxUsesPerCustomer: null,
    firstOrderOnly: false, priority: 0, variantIds: [],
    createdAt: W, updatedAt: W,
  }]);
  await seed(A, 'DiscountApplication', [
    { id: 'da1', discountId: 'd1', orderId: 'o1', amount: '105.25', createdAt: W },
  ]);
  await seed(B, 'DiscountApplication', [
    { id: 'da-b1', discountId: 'd1', orderId: 'o1', amount: '1.00', createdAt: W },
  ]);

  await seed(A, 'PaymentOption', [{
    id: 'po1', type: 'FULL_PAYMENT', name: 'Full Payment', description: null,
    enabled: true, sortOrder: 1, createdAt: W, updatedAt: W,
  }]);
  await seed(A, 'PaymentGateway', [
    {
      id: 'g1', code: 'bkash_pgw', name: 'bKash PGW', type: 'api',
      paymentOptionType: 'FULL_PAYMENT', enabled: true, mode: 'production',
      phoneNumber: null, accountId: 'a1',
      credentials: { appKey: 'SECRET-KEY-VALUE', appSecret: 'SECRET-SECRET', username: '', retries: 3, note: null },
      sortOrder: 7, staffAutoVerifiedOverride: null, editAllowedOverride: null,
      showOnStorefront: true, showOnAdmin: true, showOnPos: true,
      logoUrl: null, createdAt: W, updatedAt: W,
    },
    {
      id: 'g2', code: 'bank', name: 'Bank (Manual)', type: 'manual',
      paymentOptionType: 'FULL_PAYMENT', enabled: true, mode: 'personal',
      phoneNumber: null, accountId: null, credentials: {},
      sortOrder: 8, staffAutoVerifiedOverride: null, editAllowedOverride: null,
      showOnStorefront: true, showOnAdmin: true, showOnPos: true,
      logoUrl: null, createdAt: W, updatedAt: W,
    },
  ]);
  await seed(B, 'PaymentGateway', [{
    id: 'g-b1', code: 'bkash_pgw', name: 'B bKash', type: 'api',
    paymentOptionType: 'FULL_PAYMENT', enabled: true, mode: 'sandbox',
    phoneNumber: null, accountId: null,
    credentials: { appKey: 'B-SECRET' },
    sortOrder: 7, staffAutoVerifiedOverride: null, editAllowedOverride: null,
    showOnStorefront: true, showOnAdmin: true, showOnPos: true,
    logoUrl: null, createdAt: W, updatedAt: W,
  }]);
  await seed(A, 'BankAccount', [{
    id: 'ba1', gatewayId: 'g2', bankName: 'BRAC', accountHolderName: 'Shop',
    accountNumber: '0123', branchName: 'Dhaka', routingNumber: '060000000',
    accountType: 'CURRENT', isActive: true, sortOrder: 0,
    createdAt: W, updatedAt: W,
  }]);
  await seed(A, 'ProductPaymentOption', [{
    id: 'ppo1', productId: 'prod1', comboId: null,
    paymentOptionType: 'FULL_PAYMENT', enabled: true,
    partialFixedAmount: '250.50', partialPercentage: null,
    createdAt: W, updatedAt: W,
  }]);
});

afterAll(async () => {
  await (db as any)?.onModuleDestroy?.().catch?.(() => undefined);
  await golden?.stop?.().catch?.(() => undefined);
});

describe('packet15i golden', () => {
  it('expenses findOne nested shape + Decimal JSON', async () => {
    const res: any = await expenses.findOne(A, 'e1');
    assertZeroDiff('expense', json(res), json({
      tenantId: A, id: 'e1', description: 'Office rent', categoryId: 'c1',
      amount: '1500.5', taxAmount: '0', expenseDate: D, paymentMethod: 'cash',
      paymentAccountId: 'a1', journalEntryId: 'j1', referenceNo: null,
      notes: null, receiptUrl: null, sourceType: null, sourceId: null,
      createdBy: null, updatedBy: null, createdAt: D, updatedAt: D,
      category: {
        tenantId: A, id: 'c1', name: 'ভাড়া', slug: 'rent', description: null,
        icon: null, color: null, expenseKind: 'fixed', isActive: true,
        sortOrder: 0, createdAt: D, updatedAt: D, accountId: 'a2',
        account: { id: 'a2', code: '5001', name: 'Rent Expense' },
      },
      paymentAccount: { id: 'a1', code: '1001', name: 'Cash' },
      journalEntry: {
        tenantId: A, id: 'j1', entryNo: 'EXP-JE-1', periodId: 'p1',
        entryDate: D, description: 'Expense: rent', totalDebit: '1500.5',
        totalCredit: '1500.5', isOpening: false, referenceNo: 'e1',
        createdBy: null, updatedBy: null, createdAt: D, updatedAt: D,
        lines: [
          { tenantId: A, id: 'l1', entryId: 'j1', accountId: 'a2', debit: '1500.5', credit: '0', description: 'rent', createdAt: D, updatedAt: D, account: { id: 'a2', code: '5001', name: 'Rent Expense' } },
          { tenantId: A, id: 'l2', entryId: 'j1', accountId: 'a1', debit: '0', credit: '1500.5', description: null, createdAt: D, updatedAt: D, account: { id: 'a1', code: '1001', name: 'Cash' } },
        ],
        period: { id: 'p1', name: 'Dec 2026' },
      },
    }));
  });

  it('expenses isolation: B sees only B row, cross-tenant relations null; summary', async () => {
    const listB: any = await expenses.findAll(B, 1, 10);
    expect(listB.meta.total).toBe(1);
    expect(listB.data[0].id).toBe('e-b1');
    expect(listB.data[0].category).toBeNull();
    expect(listB.data[0].paymentAccount).toBeNull();
    expect(listB.data[0].journalEntry).toBeNull();
    const summary: any = await expenses.getSummary(A);
    assertZeroDiff('summary', summary, [{
      category: { id: 'c1', name: 'ভাড়া', slug: 'rent', account: { id: 'a2', code: '5001', name: 'Rent Expense' } },
      total: 1500.5, count: 1,
    }]);
  });

  it('discounts findAll/applications + B application invisible', async () => {
    const { discounts: rows, categoryNames } = await discounts.findAll(A);
    expect(rows).toHaveLength(1);
    expect(rows[0]._count.applications).toBe(1);
    expect(categoryNames.get('cat1')).toBe('Panjabi');
    expect(json(rows[0].value)).toBe('10.5');
    const apps: any = await discounts.findApplications(A, 'd1');
    assertZeroDiff('applications', json(apps), json([{
      tenantId: A, id: 'da1', discountId: 'd1', orderId: 'o1',
      amount: '105.25', createdAt: D,
      order: { displayId: 'ORD-1', total: '1000' },
    }]));
  });

  it('gateways admin/options/bank/overrides: keys only, secrets absent, B isolated', async () => {
    const admin: any = await gateways.findAllAdmin(A);
    expect(admin.map((g: any) => g.code)).toEqual(['bkash_pgw', 'bank']);
    expect([...admin[0].credentialKeys].sort()).toEqual(['appKey', 'appSecret', 'retries']);
    expect(admin[0].account).toEqual({ id: 'a1', code: '1001', name: 'Cash', type: 'asset' });
    expect(admin[1].bankAccounts).toHaveLength(1);
    const options: any = await gateways.findAllOptions(A);
    expect(options[0].gateways).toHaveLength(2);
    const bank: any = await gateways.findAllBankAccounts(A);
    expect(bank[0].accountNumber).toBe('0123');
    const overrides: any = await gateways.findProductOverrides(A, 'prod1');
    expect(json(overrides[0].partialFixedAmount)).toBe('250.5');
    expect(overrides[0].partialPercentage).toBeNull();
    const one: any = await gateways.findOneByCode(A, 'bkash_pgw');
    expect(one.name).toBe('bKash PGW');
    const blob = JSON.stringify({ admin, options, bank, overrides, one });
    expect(blob).not.toContain('SECRET-KEY-VALUE');
    expect(blob).not.toContain('SECRET-SECRET');
    expect(blob).not.toContain('B-SECRET');
    expect(blob).not.toContain('credentials');
  });
});
