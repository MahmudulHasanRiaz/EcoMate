import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { AccountsDrizzleRepository } from '../../accounts/accounts-drizzle.repository';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { GatewaysDrizzleRepository } from '../gateways-drizzle.repository';

/**
 * Golden equivalence + isolation + rollback, packet20b
 * (DEC-22): 'gateways.writes' + 'accounts.writes' safe
 * config writes. Flags OFF; repositories exercised directly.
 * Old path: REAL PrismaClient per tenant (RLS GUC via pool
 * options) replicating the exact controller/service
 * statements. PINNED (not exercised): gateway create/upsert
 * credential merge, BkashPgw/PipraPay payment writes (money
 * movement / exactly-once), bootstrap seed. Credential
 * values are seeded but must never appear in any Drizzle
 * result. Schema mirrors prisma/schema.prisma for touched
 * tables (Product/Combo/JournalEntryLine carry only
 * consumed columns).
 *
 * Lives in-scope under gateways/__tests__ (packet scope);
 * env-gated so the unit suite stays fast. Run:
 *   PACKET20B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *     npx jest src/gateways/__tests__/packet20b-gateways-accounts-writes.golden.spec.ts --runInBand
 * Parent integration may relocate it to test/golden/.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'Account',
  'PaymentOption',
  'PaymentGateway',
  'BankAccount',
  'ProductPaymentOption',
  'JournalEntryLine',
  'Product',
  'Combo',
];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;

const SCHEMA_SQL = `
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "BankAccountType" AS ENUM ('SAVINGS','CURRENT','OTHERS');
CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "Account" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "code" TEXT NOT NULL,
  "name" TEXT NOT NULL, "type" "AccountType" NOT NULL,
  "parentId" TEXT, "description" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isGroup" BOOLEAN NOT NULL DEFAULT false,
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "createdBy" TEXT, "updatedBy" TEXT, ${STAMPS},
  CONSTRAINT "Account_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Account_parentId_fkey" FOREIGN KEY ("parentId")
    REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "Account_tenant_id_code_key" ON "Account"("tenant_id","code");
CREATE TABLE "PaymentOption" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "type" "PaymentOptionType" NOT NULL, "name" TEXT NOT NULL,
  "description" TEXT, "enabled" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  CONSTRAINT "PaymentOption_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PaymentOption_tenant_id_type_key"
  ON "PaymentOption"("tenant_id","type");
CREATE TABLE "PaymentGateway" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "code" TEXT NOT NULL,
  "name" TEXT NOT NULL, "type" TEXT NOT NULL,
  "paymentOptionType" "PaymentOptionType" NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "mode" TEXT NOT NULL DEFAULT 'personal', "phoneNumber" TEXT,
  "accountId" TEXT, "credentials" JSONB DEFAULT '{}',
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "staffAutoVerifiedOverride" BOOLEAN, "editAllowedOverride" BOOLEAN,
  "showOnStorefront" BOOLEAN NOT NULL DEFAULT true,
  "showOnAdmin" BOOLEAN NOT NULL DEFAULT true,
  "showOnPos" BOOLEAN NOT NULL DEFAULT true, "logoUrl" TEXT, ${STAMPS},
  CONSTRAINT "PaymentGateway_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PaymentGateway_option_fkey"
    FOREIGN KEY ("tenant_id","paymentOptionType")
    REFERENCES "PaymentOption"("tenant_id","type")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PaymentGateway_accountId_fkey" FOREIGN KEY ("accountId")
    REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PaymentGateway_tenant_id_code_key"
  ON "PaymentGateway"("tenant_id","code");
CREATE TABLE "BankAccount" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "gatewayId" TEXT NOT NULL,
  "bankName" TEXT NOT NULL, "accountHolderName" TEXT NOT NULL,
  "accountNumber" TEXT NOT NULL, "branchName" TEXT NOT NULL,
  "routingNumber" TEXT NOT NULL,
  "accountType" "BankAccountType" NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  CONSTRAINT "BankAccount_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BankAccount_gatewayId_fkey" FOREIGN KEY ("gatewayId")
    REFERENCES "PaymentGateway"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "Product" (
  ${TENANT_COL}, "id" TEXT NOT NULL, ${STAMPS},
  CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Combo" (
  ${TENANT_COL}, "id" TEXT NOT NULL, ${STAMPS},
  CONSTRAINT "Combo_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ProductPaymentOption" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "productId" TEXT, "comboId" TEXT,
  "paymentOptionType" "PaymentOptionType" NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "partialFixedAmount" DECIMAL(10,2), "partialPercentage" DECIMAL(5,2),
  ${STAMPS},
  CONSTRAINT "ProductPaymentOption_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProductPaymentOption_option_fkey"
    FOREIGN KEY ("tenant_id","paymentOptionType")
    REFERENCES "PaymentOption"("tenant_id","type")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ProductPaymentOption_productId_fkey" FOREIGN KEY ("productId")
    REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ProductPaymentOption_comboId_fkey" FOREIGN KEY ("comboId")
    REFERENCES "Combo"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ProductPaymentOption_productId_comboId_paymentOptionType_key"
  ON "ProductPaymentOption"("productId","comboId","paymentOptionType");
CREATE TABLE "JournalEntryLine" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "entryId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "debit" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "credit" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "description" TEXT, ${STAMPS},
  CONSTRAINT "JournalEntryLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "JournalEntryLine_accountId_fkey" FOREIGN KEY ("accountId")
    REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE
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
let gateways: GatewaysDrizzleRepository;
let accounts: AccountsDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const W = '2026-11-30 10:00:00';
const VOLATILE = new Set(['tenantId', 'id', 'createdAt', 'updatedAt']);

function normalized(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalized);
  if (value !== null && typeof value === 'object') {
    if ((value as object).constructor?.name === 'Decimal') {
      return `dec:${(value as { toString(): string }).toString()}`;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (VOLATILE.has(k)) continue;
      out[k] = normalized(v);
    }
    return out;
  }
  if (typeof value === 'string') return value.replace(/-[ab]\b/g, '-X');
  return value;
}

async function seed(
  tenantId: string,
  table: string,
  rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) => row[c]),
      );
    }
  });
}

const describeGolden =
  process.env.PACKET20B_GOLDEN === '1' ? describe : describe.skip;

describeGolden('packet20b gateways+accounts writes golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet20b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet20b',
    };
    db = new DatabaseService({ config });
    gateways = new GatewaysDrizzleRepository(db);
    accounts = new AccountsDrizzleRepository(db);

    for (const [tenant, s] of [
      [TENANT_A, 'a'],
      [TENANT_B, 'b'],
    ] as const) {
      await seed(tenant, 'PaymentOption', [
        {
          id: `opt-full-${s}`,
          type: 'FULL_PAYMENT',
          name: 'Full Payment',
          description: 'Pay the full order amount online',
          enabled: true,
          sortOrder: 1,
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'Account', [
        {
          id: `acc-group-${s}`,
          code: '1000',
          name: 'Assets',
          type: 'asset',
          parentId: null,
          description: null,
          isActive: true,
          isGroup: true,
          isSystem: false,
          createdBy: null,
          updatedBy: null,
          createdAt: W,
          updatedAt: W,
        },
        {
          id: `acc-leaf-${s}`,
          code: '1100',
          name: 'Cash',
          type: 'asset',
          parentId: `acc-group-${s}`,
          description: null,
          isActive: true,
          isGroup: false,
          isSystem: false,
          createdBy: null,
          updatedBy: null,
          createdAt: W,
          updatedAt: W,
        },
        {
          id: `acc-sys-${s}`,
          code: '9000',
          name: 'System',
          type: 'equity',
          parentId: null,
          description: null,
          isActive: true,
          isGroup: false,
          isSystem: true,
          createdBy: null,
          updatedBy: null,
          createdAt: W,
          updatedAt: W,
        },
        {
          id: `acc-journal-${s}`,
          code: '1200',
          name: 'Journaled',
          type: 'asset',
          parentId: null,
          description: null,
          isActive: true,
          isGroup: false,
          isSystem: false,
          createdBy: null,
          updatedBy: null,
          createdAt: W,
          updatedAt: W,
        },
        {
          id: `acc-mapped-${s}`,
          code: '1300',
          name: 'Bank settlement',
          type: 'asset',
          parentId: null,
          description: null,
          isActive: true,
          isGroup: false,
          isSystem: false,
          createdBy: null,
          updatedBy: null,
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'JournalEntryLine', [
        {
          id: `jl-${s}`,
          entryId: `je-${s}`,
          accountId: `acc-journal-${s}`,
          debit: '10.00',
          credit: '0.00',
          description: null,
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'PaymentGateway', [
        {
          id: `gw-bank-${s}`,
          code: 'bank',
          name: 'Bank (Manual)',
          type: 'manual',
          paymentOptionType: 'FULL_PAYMENT',
          enabled: true,
          mode: 'personal',
          phoneNumber: null,
          accountId: `acc-mapped-${s}`,
          credentials: JSON.stringify({ appSecret: `seed-secret-${s}` }),
          sortOrder: 8,
          createdAt: W,
          updatedAt: W,
        },
      ]);
      await seed(tenant, 'Product', [
        { id: `prod-${s}`, createdAt: W, updatedAt: W },
      ]);
      await seed(tenant, 'Combo', [
        { id: `combo-${s}`, createdAt: W, updatedAt: W },
      ]);
    }
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('RLS forced + policy all tables; no-GUC sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const policies = await client.query(
        `SELECT tablename FROM pg_policies WHERE policyname='tenant_isolation'
         AND tablename = ANY($1::text[])`,
        [TABLES],
      );
      expect(policies.rows).toHaveLength(TABLES.length);
      const forced = await client.query(
        `SELECT relname FROM pg_class WHERE relforcerowsecurity
         AND relname = ANY($1::text[])`,
        [TABLES],
      );
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "Account"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('upsertOption create + update + empty-update zero-diff', async () => {
    const oldCreated = await prismaA.paymentOption.upsert({
      where: {
        tenantId_type: { tenantId: TENANT_A, type: 'CASH_ON_DELIVERY' },
      },
      create: {
        type: 'CASH_ON_DELIVERY',
        name: 'Cash on Delivery',
        enabled: false,
      },
      update: { enabled: false },
    });
    const newCreated = await gateways.upsertOption(
      TENANT_B,
      'CASH_ON_DELIVERY',
      { enabled: false },
      'Cash on Delivery',
    );
    assertZeroDiff(
      'option-create',
      normalized(oldCreated),
      normalized(newCreated),
    );

    const oldUpdated = await prismaA.paymentOption.upsert({
      where: {
        tenantId_type: { tenantId: TENANT_A, type: 'CASH_ON_DELIVERY' },
      },
      create: { type: 'CASH_ON_DELIVERY', name: 'Cash on Delivery' },
      update: { name: 'COD', sortOrder: 9 },
    });
    const newUpdated = await gateways.upsertOption(
      TENANT_B,
      'CASH_ON_DELIVERY',
      { name: 'COD', sortOrder: 9 },
      'Cash on Delivery',
    );
    assertZeroDiff(
      'option-update',
      normalized(oldUpdated),
      normalized(newUpdated),
    );

    const oldEmpty = await prismaA.paymentOption.upsert({
      where: {
        tenantId_type: { tenantId: TENANT_A, type: 'CASH_ON_DELIVERY' },
      },
      create: { type: 'CASH_ON_DELIVERY', name: 'Cash on Delivery' },
      update: {},
    });
    const newEmpty = await gateways.upsertOption(
      TENANT_B,
      'CASH_ON_DELIVERY',
      {},
      'Cash on Delivery',
    );
    assertZeroDiff('option-empty', normalized(oldEmpty), normalized(newEmpty));
  });

  it('override upsert: Prisma compound-null broken; intended row zero-diff', async () => {
    // Old path exact statement: generated client rejects the
    // NULL compound leg (endpoint broken on Prisma today).
    await expect(
      prismaA.productPaymentOption.upsert({
        where: {
          productId_comboId_paymentOptionType: {
            productId: 'prod-a',
            comboId: null,
            paymentOptionType: 'PARTIAL_PAYMENT',
          },
        },
        create: {
          productId: 'prod-a',
          comboId: null,
          paymentOptionType: 'PARTIAL_PAYMENT',
          enabled: true,
          partialFixedAmount: 250.5,
        },
        update: { enabled: true, partialFixedAmount: 250.5 },
      }),
    ).rejects.toThrow('must not be null');
    // Intended-row equivalence: Prisma ensure + create by
    // plain fields (A) vs repository upsert with folded
    // ensure (B).
    await prismaA.paymentOption.upsert({
      where: { tenantId_type: { tenantId: TENANT_A, type: 'PARTIAL_PAYMENT' } },
      create: {
        type: 'PARTIAL_PAYMENT',
        name: 'Partial Payment',
        description: 'Pay a partial amount online, rest on delivery',
        enabled: true,
        sortOrder: 2,
      },
      update: {},
    });
    const oldCreated = await prismaA.productPaymentOption.create({
      data: {
        productId: 'prod-a',
        comboId: null,
        paymentOptionType: 'PARTIAL_PAYMENT',
        enabled: true,
        partialFixedAmount: 250.5,
      },
    });
    const newCreated = await gateways.upsertOverride(
      TENANT_B,
      'product',
      'prod-b',
      'PARTIAL_PAYMENT',
      { enabled: true, partialFixedAmount: 250.5 },
    );
    assertZeroDiff(
      'override-create',
      normalized(oldCreated),
      normalized(newCreated),
    );
    const ensured = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT name, description, enabled, "sortOrder" FROM "PaymentOption"
         WHERE tenant_id=$1 AND type='PARTIAL_PAYMENT'`,
        [TENANT_B],
      ),
    );
    expect(ensured).toEqual([
      {
        name: 'Partial Payment',
        description: 'Pay a partial amount online, rest on delivery',
        enabled: true,
        sortOrder: 2,
      },
    ]);

    const oldUpdated = await prismaA.productPaymentOption.update({
      where: { id: oldCreated.id },
      data: { enabled: false, partialPercentage: 30 },
    });
    const newUpdated = await gateways.upsertOverride(
      TENANT_B,
      'product',
      'prod-b',
      'PARTIAL_PAYMENT',
      { enabled: false, partialPercentage: 30 },
    );
    assertZeroDiff(
      'override-update',
      normalized(oldUpdated),
      normalized(newUpdated),
    );
    // Upsert did not duplicate on B.
    const countB = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT count(*)::int AS count FROM "ProductPaymentOption"
         WHERE tenant_id=$1 AND "productId"='prod-b'`,
        [TENANT_B],
      ),
    );
    expect(countB[0].count).toBe(1);
  });

  it('combo override create + delete zero-diff; Prisma compound delete broken, B re-delete P2025', async () => {
    await expect(
      prismaA.productPaymentOption.delete({
        where: {
          productId_comboId_paymentOptionType: {
            productId: null,
            comboId: 'combo-a',
            paymentOptionType: 'PARTIAL_PAYMENT',
          },
        },
      }),
    ).rejects.toThrow('must not be null');
    const oldCreated = await prismaA.productPaymentOption.create({
      data: {
        productId: null,
        comboId: 'combo-a',
        paymentOptionType: 'PARTIAL_PAYMENT',
        enabled: true,
      },
    });
    const newCreated = await gateways.upsertOverride(
      TENANT_B,
      'combo',
      'combo-b',
      'PARTIAL_PAYMENT',
      { enabled: true },
    );
    assertZeroDiff(
      'combo-create',
      normalized(oldCreated),
      normalized(newCreated),
    );

    const oldDeleted = await prismaA.productPaymentOption.delete({
      where: { id: oldCreated.id },
    });
    const newDeleted = await gateways.deleteOverride(
      TENANT_B,
      'combo',
      'combo-b',
      'PARTIAL_PAYMENT',
    );
    assertZeroDiff(
      'combo-delete',
      normalized(oldDeleted),
      normalized(newDeleted),
    );
    await expect(
      gateways.deleteOverride(TENANT_B, 'combo', 'combo-b', 'PARTIAL_PAYMENT'),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('bank account create + update + delete zero-diff; secret never surfaces', async () => {
    const dto = {
      bankName: 'BRAC',
      accountHolderName: 'Shop',
      accountNumber: '00123',
      branchName: 'Dhaka',
      routingNumber: '060000001',
      accountType: 'CURRENT',
      isActive: true,
      sortOrder: 0,
    };
    const oldCreated = await prismaA.bankAccount.create({
      data: { gatewayId: 'gw-bank-a', ...dto },
    });
    const newCreated = await gateways.createBankAccount(TENANT_B, dto);
    assertZeroDiff(
      'bank-create',
      normalized(oldCreated),
      normalized(newCreated),
    );
    expect(JSON.stringify(newCreated)).not.toContain('seed-secret');

    const oldUpdated = await prismaA.bankAccount.update({
      where: { id: oldCreated.id },
      data: { sortOrder: 3, isActive: false },
    });
    const newUpdated = await gateways.updateBankAccount(
      TENANT_B,
      newCreated.id,
      { sortOrder: 3, isActive: false },
    );
    assertZeroDiff(
      'bank-update',
      normalized(oldUpdated),
      normalized(newUpdated),
    );

    // Cross-tenant: B cannot touch A's bank account.
    await expect(
      gateways.updateBankAccount(TENANT_B, oldCreated.id, { sortOrder: 9 }),
    ).rejects.toThrow(`Bank account "${oldCreated.id}" not found`);

    const oldDeleted = await prismaA.bankAccount.delete({
      where: { id: oldCreated.id },
    });
    const newDeleted = await gateways.deleteBankAccount(
      TENANT_B,
      newCreated.id,
    );
    assertZeroDiff(
      'bank-delete',
      normalized(oldDeleted),
      normalized(newDeleted),
    );
  });

  it('account create + update + remove zero-diff incl children shape', async () => {
    const oldCreated = await prismaA.account.create({
      data: {
        code: '1400',
        name: 'Receivable',
        type: 'asset',
        parentId: 'acc-group-a',
        createdBy: 'user-1',
      },
      include: { children: true },
    });
    const newCreated = await accounts.createAccount(
      TENANT_B,
      {
        code: '1400',
        name: 'Receivable',
        type: 'asset',
        parentId: 'acc-group-b',
      },
      'user-1',
    );
    assertZeroDiff(
      'account-create',
      normalized(oldCreated),
      normalized(newCreated),
    );

    const oldUpdated = await prismaA.account.update({
      where: { id: oldCreated.id },
      data: { name: 'Receivables', parentId: null },
      include: { children: true },
    });
    const newUpdated = await accounts.updateAccount(
      TENANT_B,
      newCreated.id as string,
      { name: 'Receivables', parentId: null },
    );
    assertZeroDiff(
      'account-update',
      normalized(oldUpdated),
      normalized(newUpdated),
    );

    const oldRemoved = await prismaA.account.delete({
      where: { id: oldCreated.id },
    });
    const newRemoved = await accounts.removeAccount(
      TENANT_B,
      newCreated.id as string,
    );
    assertZeroDiff(
      'account-remove',
      normalized(oldRemoved),
      normalized(newRemoved),
    );
  });

  it('account guards: duplicate/parent/cycle/system/children/journal/gateway exact', async () => {
    await expect(
      accounts.createAccount(TENANT_B, {
        code: '1100',
        name: 'Dup',
        type: 'asset',
      }),
    ).rejects.toThrow('Account with code 1100 already exists');
    await expect(
      accounts.createAccount(TENANT_B, {
        code: '1500',
        name: 'X',
        type: 'asset',
        parentId: 'acc-leaf-b',
      }),
    ).rejects.toThrow('Parent account must be a group account');
    await expect(
      accounts.createAccount(TENANT_B, {
        code: '1500',
        name: 'X',
        type: 'asset',
        parentId: 'missing',
      }),
    ).rejects.toThrow('Parent account with ID missing not found');
    const childGroup = await accounts.createAccount(TENANT_B, {
      code: '1600',
      name: 'Subgroup',
      type: 'asset',
      parentId: 'acc-group-b',
      isGroup: true,
    });
    await expect(
      accounts.updateAccount(TENANT_B, 'acc-group-b', {
        parentId: childGroup.id as string,
      }),
    ).rejects.toThrow(
      'Cannot set parent to a descendant account (cycle detected)',
    );
    await expect(accounts.removeAccount(TENANT_B, 'acc-sys-b')).rejects.toThrow(
      'System accounts cannot be deleted. Deactivate the account instead.',
    );
    await expect(
      accounts.removeAccount(TENANT_B, 'acc-group-b'),
    ).rejects.toThrow('Cannot delete account with children');
    await expect(
      accounts.removeAccount(TENANT_B, 'acc-journal-b'),
    ).rejects.toThrow(
      'Account has journal entries and cannot be deleted. Deactivate it instead.',
    );
    await expect(
      accounts.removeAccount(TENANT_B, 'acc-mapped-b'),
    ).rejects.toThrow(
      'Account is a gateway settlement account. Change the gateway mapping first.',
    );
  });

  it('cross-tenant isolation: B cannot update/remove A rows or delete A override', async () => {
    await expect(
      accounts.updateAccount(TENANT_B, 'acc-leaf-a', { name: 'Hijack' }),
    ).rejects.toThrow('Account with ID acc-leaf-a not found');
    await expect(
      accounts.removeAccount(TENANT_B, 'acc-leaf-a'),
    ).rejects.toThrow('Account with ID acc-leaf-a not found');
    await expect(
      gateways.deleteOverride(TENANT_B, 'product', 'prod-a', 'PARTIAL_PAYMENT'),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('rollback: override FK failure rolls back folded ensure insert (P2003)', async () => {
    await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `DELETE FROM "PaymentOption" WHERE tenant_id=$1 AND type='CASH_ON_DELIVERY'`,
        [TENANT_B],
      ),
    );
    await expect(
      gateways.upsertOverride(
        TENANT_B,
        'product',
        'missing-product',
        'CASH_ON_DELIVERY',
        { enabled: true },
      ),
    ).rejects.toMatchObject({ code: 'P2003' });
    const kept = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT id FROM "PaymentOption"
         WHERE tenant_id=$1 AND type='CASH_ON_DELIVERY'`,
        [TENANT_B],
      ),
    );
    expect(kept).toHaveLength(0);
  });
});
