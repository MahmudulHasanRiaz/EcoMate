import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { assertZeroDiff } from '../../../test/golden/canonical';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { OpeningBalancesDrizzleRepository } from '../../opening-balances/opening-balances-drizzle.repository';
import { CustomerCreditDrizzleRepository } from '../../customer-credit/customer-credit-drizzle.repository';
import { PaymentsDrizzleRepository } from '../payments-drizzle.repository';

/**
 * Golden twin-path, packet22-A money closures (DEC-22):
 * 'opening-balances.set-balance', 'customer-credit.grant-spend',
 * 'payments.create-verify'. Tenant A = Prisma statement twin
 * (exact service statements + float round2 formulas, select-
 * narrowed where the full Order model would need ~80 cols;
 * order paymentStatus leg via updateMany), tenant B = Drizzle
 * repositories exact-money. Identical seeds/inputs, zero-diff
 * final state except PINNED exact-money divergences asserted
 * explicitly (1.005-class rounding: exact HALF_UP vs float).
 * Flags OFF in production; repositories exercised directly.
 *
 * Run: PACKET22A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest src/payments/__tests__/packet22a-money.golden.spec.ts --runInBand
 */
const describeGolden =
  process.env.PACKET22A_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TABLES = [
  'Account', 'FinancialPeriod', 'OpeningBalance', 'CustomerProfile',
  'Order', 'PaymentGateway', 'SystemSetting', 'Payment',
  'CustomerCreditEntry',
];
const rls = (t: string) => `
ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${t}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "${t}"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "${t}" TO ecomate_app;`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED','PAYMENT_VERIFYING','VOID');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TABLE "Account" (${TENANT_COL}, id TEXT PRIMARY KEY, code TEXT NOT NULL,
  name TEXT NOT NULL, type "AccountType" NOT NULL, "parentId" TEXT,
  description TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isGroup" BOOLEAN NOT NULL DEFAULT false,
  "isSystem" BOOLEAN NOT NULL DEFAULT false, "createdBy" TEXT, "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE UNIQUE INDEX "Account_tenant_id_code_key" ON "Account"(tenant_id, code);
CREATE TABLE "FinancialPeriod" (${TENANT_COL}, id TEXT PRIMARY KEY,
  name TEXT NOT NULL, "startDate" TIMESTAMP(3) NOT NULL,
  "endDate" TIMESTAMP(3) NOT NULL, "isClosed" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "OpeningBalance" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "accountId" TEXT NOT NULL REFERENCES "Account"(id),
  "periodId" TEXT NOT NULL REFERENCES "FinancialPeriod"(id),
  debit DECIMAL(14,2) NOT NULL DEFAULT 0, credit DECIMAL(14,2) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE UNIQUE INDEX "OpeningBalance_accountId_periodId_key"
  ON "OpeningBalance"("accountId", "periodId");
CREATE TABLE "CustomerProfile" (${TENANT_COL}, id TEXT PRIMARY KEY,
  phone TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "Order" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "displayId" TEXT NOT NULL, "customerId" TEXT REFERENCES "CustomerProfile"(id),
  total DECIMAL(10,2) NOT NULL,
  "paymentOptionType" "PaymentOptionType",
  "partialAmount" DECIMAL(10,2), "viewToken" TEXT,
  "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PAYMENT_PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "PaymentGateway" (${TENANT_COL}, id TEXT PRIMARY KEY,
  code TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
  "accountId" TEXT REFERENCES "Account"(id),
  "staffAutoVerifiedOverride" BOOLEAN, "editAllowedOverride" BOOLEAN,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE UNIQUE INDEX "PaymentGateway_tenant_id_code_key"
  ON "PaymentGateway"(tenant_id, code);
CREATE TABLE "SystemSetting" (${TENANT_COL}, key TEXT NOT NULL,
  value TEXT NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (tenant_id, key));
CREATE TABLE "Payment" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"(id) ON DELETE CASCADE,
  "gatewayCode" TEXT NOT NULL, "accountId" TEXT REFERENCES "Account"(id),
  amount DECIMAL(10,2) NOT NULL, "transactionId" TEXT,
  "providerPaymentId" TEXT, screenshot TEXT, account TEXT,
  "recordedBy" TEXT, "submittedBy" TEXT,
  "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status "PaymentStatus" NOT NULL DEFAULT 'PENDING',
  "verifiedBy" TEXT, "verifiedAt" TIMESTAMP(3),
  "verificationSource" TEXT, notes TEXT, "feeAmount" DECIMAL(10,2),
  "sourceOrderId" TEXT, "appliedCreditAmount" DECIMAL(10,2),
  "sourcePaymentId" TEXT, "journalEntryId" TEXT UNIQUE,
  "reversalJournalEntryId" TEXT UNIQUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX "Payment_tenant_id_transactionId_gatewayCode_key"
  ON "Payment"(tenant_id, "transactionId", "gatewayCode");
CREATE UNIQUE INDEX "Payment_tenant_id_providerPaymentId_key"
  ON "Payment"(tenant_id, "providerPaymentId");
CREATE TABLE "CustomerCreditEntry" (${TENANT_COL}, id TEXT PRIMARY KEY,
  "customerId" TEXT NOT NULL REFERENCES "CustomerProfile"(id) ON DELETE CASCADE,
  "orderId" TEXT REFERENCES "Order"(id) ON DELETE CASCADE,
  "paymentId" TEXT REFERENCES "Payment"(id) ON DELETE SET NULL,
  amount DECIMAL(10,2) NOT NULL, reason TEXT NOT NULL, "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
${TABLES.map(rls).join('\n')}
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
let openingRepo: OpeningBalancesDrizzleRepository;
let creditRepo: CustomerCreditDrizzleRepository;
let paymentsRepo: PaymentsDrizzleRepository;
const round2 = (n: number) => Math.round(n * 100) / 100;

const STRIP = new Set([
  'tenantId', 'tenant_id', 'id', 'createdAt', 'updatedAt', 'recordedAt',
  'verifiedAt', 'paymentId',
]);
function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return '<date>';
  if (
    value !== null &&
    typeof value === 'object' &&
    (value as object).constructor?.name === 'Decimal'
  )
    return String(value);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!STRIP.has(k)) out[k] = norm(v);
    }
    return out;
  }
  if (typeof value === 'string') return value.replace(/-[ab]\b/g, '-X');
  return value;
}

async function snapshot(tenantId: string) {
  return db.withTenant(tenantId, async (tx) => {
    const q = async (sql: string) => norm(await tx.query(sql, [tenantId]));
    return {
      opening: await q(
        `SELECT "accountId", "periodId", debit::text AS debit, credit::text AS credit
         FROM "OpeningBalance" WHERE tenant_id = $1 ORDER BY "accountId"`,
      ),
      orders: await q(
        `SELECT id, total::text AS total, "paymentStatus"::text AS "paymentStatus"
         FROM "Order" WHERE tenant_id = $1 ORDER BY id`,
      ),
      payments: await q(
        `SELECT "orderId", "gatewayCode", "accountId", amount::text AS amount,
         "transactionId", account, "recordedBy", "submittedBy",
         status::text AS status, "verifiedBy", "verificationSource", notes,
         "feeAmount"::text AS "feeAmount",
         "appliedCreditAmount"::text AS "appliedCreditAmount"
         FROM "Payment" WHERE tenant_id = $1
         ORDER BY "orderId", "gatewayCode", amount, "transactionId" NULLS LAST`,
      ),
      entries: await q(
        `SELECT "customerId", "orderId", amount::text AS amount, reason, "createdBy"
         FROM "CustomerCreditEntry" WHERE tenant_id = $1
         ORDER BY reason, amount`,
      ),
    };
  });
}

// ── Prisma statement twins (float formulas verbatim) ────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function twinGrant(tx: any, args: any) {
  if (!args.isPaid) return null;
  const excessBefore = Math.max(0, args.paidBefore - args.orderTotal);
  const excessAfter = Math.max(0, args.paidBefore + args.newAmount - args.orderTotal);
  const marginal = round2(excessAfter - excessBefore);
  if (marginal <= 0) return null;
  return tx.customerCreditEntry.create({
    data: {
      customerId: args.customerId,
      orderId: args.orderId,
      paymentId: args.paymentId,
      amount: marginal,
      reason: `overpayment:${args.orderId}`,
    },
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function twinOpening(dto: any) {
  const [account, period] = await Promise.all([
    prismaA.account.findFirst({ where: { id: dto.accountId }, select: { id: true } }),
    prismaA.financialPeriod.findFirst({
      where: { id: dto.periodId },
      select: { id: true, isClosed: true },
    }),
  ]);
  if (!account) throw new Error(`Account with ID ${dto.accountId} not found`);
  if (!period) throw new Error(`Financial period with ID ${dto.periodId} not found`);
  if (period.isClosed) throw new Error('closed');
  return prismaA.openingBalance.upsert({
    where: { accountId_periodId: { accountId: dto.accountId, periodId: dto.periodId } },
    update: { debit: dto.debit, credit: dto.credit },
    create: { accountId: dto.accountId, periodId: dto.periodId, debit: dto.debit, credit: dto.credit },
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function twinCreate(orderId: string, dto: any, opts: any) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return prismaA.$transaction(async (tx: any) => {
    await tx.$queryRawUnsafe('SELECT id FROM "Order" WHERE id = $1 FOR UPDATE', orderId);
    const order = await tx.order.findFirst({
      where: { id: orderId },
      select: {
        id: true, customerId: true, total: true, paymentOptionType: true,
        partialAmount: true, viewToken: true,
      },
    });
    const existing = await tx.payment.findMany({
      where: { orderId },
      select: { amount: true, status: true },
    });
    const isStaff = !!opts?.isStaff;
    const settingsRows = await tx.systemSetting.findMany({
      where: { key: { in: ['payments.staffAutoVerified', 'payments.editAllowed', 'payments.staffRefundsAllowed'] } },
      select: { key: true, value: true },
    });
    const staffAutoVerifiedRaw = settingsRows.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (r: any) => r.key === 'payments.staffAutoVerified',
    )?.value;
    const gateway = await tx.paymentGateway.findFirst({
      where: { code: dto.gatewayCode },
      select: { code: true, type: true, accountId: true, staffAutoVerifiedOverride: true },
    });
    if (isStaff && !gateway) throw new Error(`Unknown payment gateway "${dto.gatewayCode}"`);
    const staffAutoVerified =
      gateway?.staffAutoVerifiedOverride ??
      (staffAutoVerifiedRaw === undefined ? true : staffAutoVerifiedRaw === 'true');
    const isManual = !gateway || gateway.type === 'manual';
    const autoVerified = isStaff && staffAutoVerified;
    const status = isManual ? (autoVerified ? 'PAID' : 'PENDING') : 'PAID';
    const created = await tx.payment.create({
      data: {
        orderId,
        gatewayCode: dto.gatewayCode,
        amount: dto.amount,
        accountId: dto.accountId ?? gateway?.accountId ?? null,
        account: dto.account,
        transactionId: dto.transactionId,
        screenshot: dto.screenshot,
        notes: dto.notes,
        status,
        ...(autoVerified && opts?.userId
          ? { verifiedBy: opts.userId, verifiedAt: new Date() }
          : {}),
        verificationSource: status === 'PAID' ? 'auto' : null,
        recordedBy: isStaff && opts?.userId ? `staff:${opts.userId}` : null,
        submittedBy:
          isStaff && opts?.userId
            ? `staff:${opts.userId}`
            : order.customerId
              ? `customer:${order.customerId}`
              : null,
        recordedAt: new Date(),
      },
    });
    if (order.customerId) {
      const paidBefore = existing
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((p: any) => p.status === 'PAID')
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .reduce((s: number, p: any) => s + Number(p.amount), 0);
      await twinGrant(tx, {
        customerId: order.customerId,
        orderId,
        paymentId: created.id,
        orderTotal: Number(order.total),
        paidBefore,
        newAmount: Number(dto.amount),
        isPaid: created.status === 'PAID',
      });
    }
    return created;
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function twinVerify(id: string, dto: any, userId: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return prismaA.$transaction(async (tx: any) => {
    const payment = await tx.payment.findFirst({ where: { id } });
    if (!payment) throw new Error('Payment not found');
    await tx.$queryRawUnsafe('SELECT id FROM "Order" WHERE id = $1 FOR UPDATE', payment.orderId);
    const updated = await tx.payment.update({
      where: { id },
      data: {
        status: dto.status,
        verifiedBy: userId,
        verifiedAt: new Date(),
        verificationSource: 'manual',
        notes: dto.notes ?? payment.notes,
        ...(dto.feeAmount !== undefined ? { feeAmount: dto.feeAmount } : {}),
      },
    });
    const paidAgg = await tx.payment.aggregate({
      where: { orderId: payment.orderId, status: 'PAID' },
      _sum: { amount: true },
    });
    const totalPaid = Number(paidAgg._sum.amount || 0);
    const orderData = await tx.order.findFirst({
      where: { id: payment.orderId },
      select: { total: true, customerId: true },
    });
    const orderTotal = Number(orderData?.total || 0);
    if (dto.status === 'PAID' && payment.status !== 'PAID' && orderData?.customerId) {
      await twinGrant(tx, {
        customerId: orderData.customerId,
        orderId: payment.orderId,
        paymentId: payment.id,
        orderTotal,
        paidBefore: totalPaid - Number(payment.amount),
        newAmount: Number(payment.amount),
        isPaid: true,
      });
    }
    await tx.order.updateMany({
      where: { id: payment.orderId },
      data: {
        paymentStatus:
          totalPaid === 0 ? 'PAYMENT_PENDING' : totalPaid >= orderTotal ? 'PAID' : 'PARTIAL_PAID',
      },
    });
    return updated;
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function twinApply(orderId: string, amount: number, userId: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return prismaA.$transaction(async (tx: any) => {
    await tx.$queryRawUnsafe('SELECT id FROM "Order" WHERE id = $1 FOR UPDATE', orderId);
    const order = await tx.order.findFirst({
      where: { id: orderId },
      select: { id: true, customerId: true, total: true, paymentStatus: true },
    });
    const payments = await tx.payment.findMany({
      where: { orderId },
      select: { amount: true, status: true, gatewayCode: true, appliedCreditAmount: true },
    });
    const customerId = order.customerId;
    await tx.$queryRawUnsafe('SELECT id FROM "CustomerProfile" WHERE id = $1 FOR UPDATE', customerId);
    const agg = await tx.customerCreditEntry.aggregate({
      where: { customerId },
      _sum: { amount: true },
    });
    const bal = Number(agg._sum.amount ?? 0);
    let paid = 0;
    let credit = 0;
    let hasQualifying = false;
    for (const p of payments) {
      if (p.status !== 'PAID' || p.gatewayCode === 'courier_settlement') continue;
      hasQualifying = true;
      paid += Number(p.amount);
      credit += Number(p.appliedCreditAmount ?? 0);
    }
    const due =
      order.paymentStatus === 'PAID' && !hasQualifying
        ? 0
        : Math.max(0, Number(order.total) - paid - credit);
    if (due <= 0) throw new Error('Order has no outstanding due — credit cannot be applied');
    const use = round2(Math.min(amount, bal, due));
    if (use <= 0) throw new Error('No credit available');
    const now = new Date();
    const payment = await tx.payment.create({
      data: {
        orderId,
        gatewayCode: 'customer_credit',
        account: 'customer_credit',
        amount: use,
        appliedCreditAmount: null,
        status: 'PAID',
        recordedBy: `staff:${userId}`,
        submittedBy: `staff:${userId}`,
        verifiedBy: userId,
        verifiedAt: now,
        recordedAt: now,
      },
    });
    const entry = await tx.customerCreditEntry.create({
      data: {
        customerId,
        orderId,
        paymentId: payment.id,
        amount: -use,
        reason: `applied:${orderId}`,
        createdBy: userId,
      },
    });
    return { payment, entry, applied: use, balance: round2(bal - use) };
  });
}

const grantHook = (tx: never, args: never) =>
  creditRepo.grantInTx(tx, TENANT_B, args);

describeGolden('packet22a money golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet22a] mode=${golden.mode} server=${golden.serverVersion}`);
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
      poolMax: 6,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet22a',
    };
    db = new DatabaseService({ config });
    openingRepo = new OpeningBalancesDrizzleRepository(db);
    creditRepo = new CustomerCreditDrizzleRepository(db);
    paymentsRepo = new PaymentsDrizzleRepository(db);
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 4,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });

    for (const [tenant, s] of [[TENANT_A, 'a'], [TENANT_B, 'b']] as const) {
      await db.withTenant(tenant, async (tx) => {
        const ins = (sql: string, params: unknown[]) => tx.query(sql, params);
        await ins(
          `INSERT INTO "Account" (id, code, name, type, "updatedAt") VALUES ($1,'1100','Cash','asset',$2)`,
          [`acc-${s}`, W],
        );
        await ins(
          `INSERT INTO "FinancialPeriod" (id, name, "startDate", "endDate", "updatedAt")
           VALUES ($1,'FY', $2, $2, $2)`,
          [`fp-${s}`, W],
        );
        await ins(
          `INSERT INTO "CustomerProfile" (id, "updatedAt") VALUES ($1,$2)`,
          [`cust-${s}`, W],
        );
        await ins(
          `INSERT INTO "PaymentGateway" (id, code, name, type, "accountId", "updatedAt")
           VALUES ($1,'bkash','bKash','manual',$2,$3)`,
          [`gw-${s}`, `acc-${s}`, W],
        );
        for (const kind of ['create', 'verify', 'apply', 'dup', 'race', 'div', 'div2', 'rb']) {
          await ins(
            `INSERT INTO "Order" (id, "displayId", "customerId", total, "viewToken", "updatedAt")
             VALUES ($1,$2,$3,100.00,$4,$5)`,
            [`ord-${kind}-${s}`, `ORD-${kind}`, `cust-${s}`, `tok-${s}`, W],
          );
        }
        // apply order: 60 already PAID; balance seed 30.
        await ins(
          `INSERT INTO "Payment" (id, "orderId", "gatewayCode", amount, status)
           VALUES ($1,$2,'bkash',60.00,'PAID')`,
          [`pay-seed-${s}`, `ord-apply-${s}`],
        );
        await ins(
          `INSERT INTO "CustomerCreditEntry" (id, "customerId", amount, reason)
           VALUES ($1,$2,30.00,'seed')`,
          [`entry-seed-${s}`, `cust-${s}`],
        );
        // verify order: pending 120 overpay.
        await ins(
          `INSERT INTO "Payment" (id, "orderId", "gatewayCode", amount, status, notes)
           VALUES ($1,$2,'bkash',120.00,'PENDING','orig')`,
          [`pay-pend-${s}`, `ord-verify-${s}`],
        );
        // race order: 60 paid (due 40).
        await ins(
          `INSERT INTO "Payment" (id, "orderId", "gatewayCode", amount, status)
           VALUES ($1,$2,'bkash',60.00,'PAID')`,
          [`pay-race-${s}`, `ord-race-${s}`],
        );
      });
    }
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('posture: FORCE RLS all tables; no-GUC sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const forced = await client.query(
        `SELECT relname FROM pg_class WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
        [TABLES],
      );
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(`SELECT count(*)::text AS n FROM "Payment"`);
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('opening setBalance create+update: zero-diff', async () => {
    await twinOpening({ accountId: 'acc-a', periodId: 'fp-a', debit: 500.25, credit: 0 });
    await openingRepo.setBalance(TENANT_B, {
      accountId: 'acc-b', periodId: 'fp-b', debit: 500.25, credit: 0,
    });
    await twinOpening({ accountId: 'acc-a', periodId: 'fp-a', debit: 0, credit: 42.5 });
    await openingRepo.setBalance(TENANT_B, {
      accountId: 'acc-b', periodId: 'fp-b', debit: 0, credit: 42.5,
    });
    assertZeroDiff('opening', (await snapshot(TENANT_A)).opening, (await snapshot(TENANT_B)).opening);
  });

  it('payments create staff overpay + grant: zero-diff', async () => {
    await twinCreate('ord-create-a', { gatewayCode: 'bkash', amount: 120 }, { userId: 'u1', isStaff: true });
    await paymentsRepo.createPayment(
      TENANT_B,
      { orderId: 'ord-create-b', gatewayCode: 'bkash', amount: 120, userId: 'u1', isStaff: true },
      { grant: grantHook as never },
    );
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    assertZeroDiff('create payments', a.payments, b.payments);
    assertZeroDiff('create entries', a.entries, b.entries);
  });

  it('payments verify PENDING->PAID overpay + grant + status: zero-diff (fee normal)', async () => {
    await twinVerify('pay-pend-a', { status: 'PAID', feeAmount: 2.5 }, 'u2');
    await paymentsRepo.verifyPayment(
      TENANT_B,
      { id: 'pay-pend-b', status: 'PAID', feeAmount: 2.5, userId: 'u2' },
      { grant: grantHook as never },
    );
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    assertZeroDiff('verify payments', a.payments, b.payments);
    assertZeroDiff('verify entries', a.entries, b.entries);
    assertZeroDiff('verify orders', a.orders, b.orders);
  });

  it('customer-credit applyCredit clamp: zero-diff', async () => {
    const ra = await twinApply('ord-apply-a', 50, 'u1');
    const rb = await creditRepo.applyCredit(TENANT_B, 'ord-apply-b', '50', 'u1');
    expect(rb.applied).toBe(ra.applied);
    expect(rb.balance).toBe(ra.balance);
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    assertZeroDiff('apply payments', a.payments, b.payments);
    assertZeroDiff('apply entries', a.entries, b.entries);
  });

  it('duplicate transactionId exactly-once: P2002 both paths', async () => {
    const dto = { gatewayCode: 'bkash', amount: 10, transactionId: 'TXN1', account: '017' };
    await twinCreate('ord-dup-a', dto, { userId: 'cust-a' });
    await paymentsRepo.createPayment(
      TENANT_B,
      { orderId: 'ord-dup-b', ...dto, userId: 'cust-b' },
      { grant: grantHook as never },
    );
    await expect(twinCreate('ord-dup-a', dto, { userId: 'cust-a' })).rejects.toMatchObject({
      code: 'P2002',
    });
    await expect(
      paymentsRepo.createPayment(
        TENANT_B,
        { orderId: 'ord-dup-b', ...dto, userId: 'cust-b' },
        { grant: grantHook as never },
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    assertZeroDiff('dup payments', a.payments, b.payments);
  });

  it('isolation: cross-tenant ids not found, A untouched', async () => {
    const before = await snapshot(TENANT_A);
    await expect(
      openingRepo.setBalance(TENANT_B, {
        accountId: 'acc-a', periodId: 'fp-b', debit: 1, credit: 0,
      }),
    ).rejects.toThrow('Account with ID acc-a not found');
    await expect(
      creditRepo.applyCredit(TENANT_B, 'ord-create-a', 1, 'u1'),
    ).rejects.toThrow('Order not found');
    await expect(
      paymentsRepo.verifyPayment(
        TENANT_B,
        { id: 'pay-pend-a', status: 'PAID', userId: 'u2' },
        { grant: grantHook as never },
      ),
    ).rejects.toThrow('Payment not found');
    assertZeroDiff('isolation A', before, await snapshot(TENANT_A));
  });

  it('rollback: grant failure leaves no payment (both paths)', async () => {
    await expect(
      paymentsRepo.createPayment(
        TENANT_B,
        { orderId: 'ord-rb-b', gatewayCode: 'bkash', amount: 120, userId: 'u1', isStaff: true },
        {
          grant: async () => {
            throw new Error('grant-boom');
          },
        },
      ),
    ).rejects.toThrow('grant-boom');
    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      prismaA.$transaction(async (tx: any) => {
        await tx.payment.create({
          data: { orderId: 'ord-rb-a', gatewayCode: 'bkash', amount: 120, status: 'PAID' },
        });
        throw new Error('grant-boom');
      }),
    ).rejects.toThrow('grant-boom');
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    assertZeroDiff('rollback payments', a.payments, b.payments);
  });

  it('race: concurrent applyCredit spends balance once (Drizzle)', async () => {
    const balBefore = Number(await creditRepo.balanceSumText(TENANT_B, 'cust-b'));
    expect(balBefore).toBeGreaterThan(0);
    const results = await Promise.allSettled([
      creditRepo.applyCredit(TENANT_B, 'ord-race-b', balBefore, 'u1'),
      creditRepo.applyCredit(TENANT_B, 'ord-race-b', balBefore, 'u2'),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const appliedSum = ok.reduce(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (s, r) => s + (r as any).value.applied,
      0,
    );
    expect(appliedSum).toBeLessThanOrEqual(Math.min(balBefore, 40));
    expect(ok.length).toBeGreaterThanOrEqual(1);
  });

  it('race: concurrent verify grants once (Drizzle)', async () => {
    await db.withTenant(TENANT_B, async (tx) => {
      await tx.query(
        `INSERT INTO "Payment" (id, "orderId", "gatewayCode", amount, status)
         VALUES ('pay-race-pend-b','ord-div-b','bkash',120.00,'PENDING')`,
      );
    });
    const results = await Promise.allSettled([
      paymentsRepo.verifyPayment(
        TENANT_B,
        { id: 'pay-race-pend-b', status: 'PAID', userId: 'u2' },
        { grant: grantHook as never },
      ),
      paymentsRepo.verifyPayment(
        TENANT_B,
        { id: 'pay-race-pend-b', status: 'PAID', userId: 'u3' },
        { grant: grantHook as never },
      ),
    ]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const b = await snapshot(TENANT_B);
    const grants = (b.entries as Array<Record<string, unknown>>).filter(
      (e) => e.reason === 'overpayment:ord-div-X',
    );
    expect(grants).toHaveLength(1);
    expect(grants[0].amount).toBe('20.00');
  });

  it('PINNED divergence: 1.005-class exact HALF_UP vs float/DB', async () => {
    // Opening debit 1.005.
    const pa = await twinOpening({ accountId: 'acc-a', periodId: 'fp-a', debit: 1.005, credit: 0 });
    const pb = await openingRepo.setBalance(TENANT_B, {
      accountId: 'acc-b', periodId: 'fp-b', debit: 1.005, credit: 0,
    });
    // eslint-disable-next-line no-console
    console.log(
      `[packet22a-divergence] opening 1.005 prisma=${pa.debit} drizzle=${pb.debit}`,
    );
    expect(pb.debit.toString()).toBe('1.01');
    // Create 101.005 on total-100 order: stored + grant.
    await twinCreate('ord-div2-a', { gatewayCode: 'bkash', amount: 101.005 }, { userId: 'u1', isStaff: true });
    await paymentsRepo.createPayment(
      TENANT_B,
      { orderId: 'ord-div2-b', gatewayCode: 'bkash', amount: 101.005, userId: 'u1', isStaff: true },
      { grant: grantHook as never },
    );
    const a = await snapshot(TENANT_A);
    const b = await snapshot(TENANT_B);
    const pick = (s: typeof a) => ({
      payments: (s.payments as Array<Record<string, unknown>>).filter(
        (p) => p.orderId === 'ord-div2-X' && p.gatewayCode === 'bkash',
      ),
      entries: (s.entries as Array<Record<string, unknown>>).filter(
        (e) => e.reason === 'overpayment:ord-div2-X',
      ),
    });
    // eslint-disable-next-line no-console
    console.log(
      `[packet22a-divergence] create101.005 prisma=${JSON.stringify(pick(a))} drizzle=${JSON.stringify(pick(b))}`,
    );
    const bPick = pick(b);
    // Drizzle exact: stored 101.01, marginal grant 1.01.
    // Prisma twin: stored 101.01 (DB numeric rounding) but float
    // grant round2(1.005) = 1.00 — the pinned divergence.
    expect(
      bPick.payments.some((p) => p.amount === '101.01'),
    ).toBe(true);
    expect(bPick.entries.some((e) => e.amount === '1.01')).toBe(true);
    expect(pick(a).entries.some((e) => e.amount === '1.00')).toBe(true);
    expect(pa.debit.toString()).toBe('1.01'); // opening: no divergence
  });
});
