import { Client, Pool } from 'pg';
import { Decimal } from '../../src/database/shared-types';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { ExchangeDrizzleRepository } from '../../src/exchange/exchange-drizzle.repository';
import { PaymentsDrizzleRepository } from '../../src/payments/payments-drizzle.repository';
import { CustomerCreditDrizzleRepository } from '../../src/customer-credit/customer-credit-drizzle.repository';
import { FinancialPeriodsDrizzleRepository } from '../../src/financial-periods/financial-periods-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet17-B (DEC-22): owed
 * real-DB proof for packet16 dual-path reads exchange.reads
 * (7 sites), payments.reads (7), customer-credit.reads (3),
 * financial-periods.reads (2) on embedded PG. New path =
 * repositories on withTenant (tenant_id=$1 + FORCE RLS,
 * read-only). Old-shape = hand-built Prisma-shape expectations
 * from the services' Prisma selects/includes/aggregates
 * (Decimal pinned toFixed(2), Dates ISO).
 *
 * Tenant B traps: same displayId (ORD-100), same gateway code,
 * same setting keys, same customerId, plus cross-tenant
 * references both ways (A rows pointing at B ids: product /
 * variant / attribute / verifier / recorder / order chip;
 * B rows pointing at A ids: exchange child, payments, refunds,
 * items, returns, dispatches, credit entries) — FKs omitted so
 * those references can exist; under RLS the joined row must
 * read as absent/null on both paths. Tenant C is empty.
 *
 * Traps: trashed exchange child excluded from readiness but
 * its exchangedCreditAmount still counts in the settlement
 * aggregate (Prisma aggregate has no trashed filter); null
 * exchangedCreditAmount excluded; VOID excluded by default /
 * auditable via status=VOID; negative PAID correction in the
 * paid sum; refund status allowlist + exchangeOrderId-not-null
 * gate; createdAt/startDate ties -> id tiebreaker; money
 * trailing zeros / zero / negative; SQL-NULL vs JSON-null
 * images; Bangla text; empty-string lastName.
 *
 * Payments credentials: PaymentGateway rows carry credentials
 * JSON + phoneNumber + logoUrl secrets; the overrides read
 * must return exactly {code,name,type,staffAutoVerifiedOverride,
 * editAllowedOverride} and never leak them (asserted by exact
 * key set + substring absence). Prisma select pins the same 5.
 *
 * Prisma-unspecified orderings (dispatches, sourceRefunds,
 * setting rows, attribute values, items) are sorted by a
 * stable key before compare where the repository does not pin
 * an order; where it does (id ASC), that order is pinned.
 */

jest.setTimeout(120_000);

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const W = (d: string) => `${d} 10:00:00`;
const D = (d: string) => `${d}T10:00:00.000Z`;
const T = 'TEXT';
const TS = 'TIMESTAMP(3)';
const DEC = 'DECIMAL(10,2)';

const TABLES: Record<string, [string, string][]> = {
  // UserProfile model is @@map("User") — the physical table name.
  User: [['firstName', T], ['lastName', T]],
  Order: [
    ['displayId', T], ['kind', '"OrderKind"'], ['total', DEC],
    ['trashedAt', TS], ['exchangeOfOrderId', T],
    ['exchangedCreditAmount', DEC], ['createdAt', TS],
  ],
  OrderItem: [
    ['orderId', T], ['productId', T], ['variantId', T],
    ['quantity', 'INTEGER'], ['price', DEC], ['createdAt', TS],
  ],
  Product: [['name', T], ['sku', T], ['images', 'JSONB']],
  ProductVariant: [['sku', T], ['image', T], ['images', 'JSONB']],
  ProductVariantAttributeValue: [['variantId', T], ['attributeValueId', T]],
  AttributeValue: [['value', T], ['hexCode', T], ['attributeId', T]],
  Attribute: [['name', T]],
  Return: [
    ['orderId', T], ['displayId', T], ['type', '"ReturnType"'],
    ['status', '"ReturnStatus"'], ['createdAt', TS],
  ],
  Dispatch: [['orderId', T], ['status', '"DispatchStatus"']],
  Payment: [
    ['orderId', T], ['gatewayCode', T], ['accountId', T],
    ['amount', DEC], ['transactionId', T], ['providerPaymentId', T],
    ['screenshot', T], ['account', T], ['recordedBy', T],
    ['submittedBy', T], ['recordedAt', TS],
    ['status', '"PaymentStatus"'], ['verifiedBy', T],
    ['verifiedAt', TS], ['verificationSource', T], ['notes', T],
    ['feeAmount', DEC], ['sourceOrderId', T],
    ['appliedCreditAmount', DEC], ['sourcePaymentId', T],
    ['journalEntryId', T], ['reversalJournalEntryId', T],
    ['createdAt', TS],
  ],
  Refund: [
    ['orderId', T], ['amount', DEC], ['status', T],
    ['exchangeOrderId', T], ['sourcePaymentId', T],
  ],
  SystemSetting: [['key', T], ['value', T]],
  PaymentGateway: [
    ['code', T], ['name', T], ['type', T], ['sortOrder', 'INTEGER'],
    ['staffAutoVerifiedOverride', 'BOOLEAN'],
    ['editAllowedOverride', 'BOOLEAN'],
    // Trap columns: must never be selected by the read path.
    ['credentials', 'JSONB'], ['phoneNumber', T], ['logoUrl', T],
  ],
  CustomerCreditEntry: [
    ['customerId', T], ['orderId', T], ['paymentId', T],
    ['amount', DEC], ['reason', T], ['createdBy', T],
    ['createdAt', TS],
  ],
  FinancialPeriod: [
    ['name', T], ['startDate', TS], ['endDate', TS],
    ['isClosed', 'BOOLEAN'], ['createdAt', TS], ['updatedAt', TS],
  ],
};

const ENUMS = `
CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE');
CREATE TYPE "ReturnType" AS ENUM ('FULL','PARTIAL','EXCHANGE');
CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED');
CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','DELIVERED','RETURNED','CANCELLED');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED','PAYMENT_VERIFYING','VOID');
`;

function schemaSql(): string {
  const tables = Object.entries(TABLES)
    .map(([name, cols]) => {
      const defs = cols.map(([c, ty]) => `"${c}" ${ty}`).join(', ');
      return (
        `CREATE TABLE "${name}" ("tenant_id" UUID NOT NULL DEFAULT ` +
        `(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, ` +
        `"id" TEXT NOT NULL, ${defs}, CONSTRAINT "${name}_pkey" PRIMARY KEY ("id"));`
      );
    })
    .join('\n');
  const names = Object.keys(TABLES).map((n) => `'${n}'`).join(',');
  return `
${ENUMS}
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
let rawPool: Pool;
let exchange: ExchangeDrizzleRepository;
let payments: PaymentsDrizzleRepository;
let credit: CustomerCreditDrizzleRepository;
let periods: FinancialPeriodsDrizzleRepository;

const config = (connectionString: string): DatabaseConfig => ({
  enabled: true, connectionString, poolMax: 4,
  idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
  statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 60_000,
  applicationName: 'ecomate-golden-packet17b',
});
// Decimal -> toFixed(2): proves exact 2dp money value (Prisma.Decimal
// JSON would normalise '15.00' to '15', hiding scale); Date -> ISO.
const json = (v: unknown): any => {
  if (Decimal.isDecimal(v)) return v.toFixed(2);
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(json);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined)
        .map(([k, x]) => [k, json(x)]),
    );
  }
  return v;
};
const dec = (s: string) => new Decimal(s);
const sortBy = <T,>(rows: T[], key: (r: T) => string): T[] =>
  [...rows].sort((x, y) => key(x).localeCompare(key(y)));

const JSON_COLS = new Set(['images', 'credentials']);
async function seed(
  tenantId: string, table: string, rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) =>
          JSON_COLS.has(c) && row[c] !== null
            ? JSON.stringify(row[c])
            : row[c]),
      );
    }
  });
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet17b] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(schemaSql());
  } finally {
    await owner.end().catch(() => undefined);
  }
  db = new DatabaseService({ config: config(golden.appUrl) });
  rawPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  rawPool.on('error', () => undefined);
  exchange = new ExchangeDrizzleRepository(db);
  payments = new PaymentsDrizzleRepository(db);
  credit = new CustomerCreditDrizzleRepository(db);
  periods = new FinancialPeriodsDrizzleRepository(db);

  await seed(A, 'User', [
    { id: 'user-a1', firstName: 'আরিফ', lastName: 'হোসেন' },
    { id: 'user-a2', firstName: 'Sara', lastName: '' },
  ]);
  await seed(B, 'User', [
    { id: 'user-b1', firstName: 'B-SECRET', lastName: 'Trap' },
  ]);

  // ── orders ────────────────────────────────────────────────────
  const order = (id: string, over: Record<string, unknown> = {}) => ({
    id, displayId: `ORD-${id}`, kind: 'SALE', total: '0.00',
    trashedAt: null, exchangeOfOrderId: null,
    exchangedCreditAmount: null, createdAt: W('2026-12-01'), ...over,
  });
  await seed(A, 'Order', [
    order('ord-a1', { displayId: 'ORD-100', total: '1000.00' }),
    order('ord-a2', {
      displayId: 'Ex-1', kind: 'EXCHANGE', total: '600.00',
      exchangeOfOrderId: 'ord-a1', exchangedCreditAmount: '250.00',
      createdAt: W('2026-12-03'),
    }),
    // createdAt tie with ord-a2 -> id ASC in readiness children.
    order('ord-a3', {
      displayId: 'Ex-2', kind: 'EXCHANGE', total: '400.00',
      exchangeOfOrderId: 'ord-a1', exchangedCreditAmount: null,
      createdAt: W('2026-12-03'),
    }),
    // Trashed child: excluded from readiness, but its credit
    // still counts in the settlement aggregate (no trashed
    // filter in Prisma's availableCredit aggregate).
    order('ord-a4', {
      displayId: 'Ex-3', kind: 'EXCHANGE', total: '100.00',
      exchangeOfOrderId: 'ord-a1', exchangedCreditAmount: '50.50',
      trashedAt: W('2026-12-06'), createdAt: W('2026-12-02'),
    }),
    order('ord-a5', { displayId: 'ORD-200', total: '0.00', createdAt: W('2026-12-02') }),
    order('ord-a6', {
      displayId: 'ORD-300', total: '10.00', trashedAt: W('2026-12-06'),
    }),
  ]);
  await seed(B, 'Order', [
    // Same displayId as A's ord-a1; B child pointing at A's order.
    order('ord-b1', {
      displayId: 'ORD-100', kind: 'EXCHANGE', total: '9999.00',
      exchangeOfOrderId: 'ord-a1', exchangedCreditAmount: '7777.00',
    }),
  ]);

  // ── catalogue for readiness items ─────────────────────────────
  await seed(A, 'Product', [
    { id: 'prod-a1', name: 'পাঞ্জাবি', sku: 'PAN-1', images: ['a.jpg', 'b.jpg'] },
    { id: 'prod-a2', name: 'Manual item', sku: null, images: null },
  ]);
  // prod-a2 images = JSON-null (not SQL NULL): Prisma Json? reads
  // both as null; the repository must too.
  await db.withTenant(A, async (tx) => {
    await tx.query(
      `UPDATE "Product" SET images = 'null'::jsonb WHERE id = $1`,
      ['prod-a2'],
    );
  });
  await seed(B, 'Product', [
    { id: 'prod-b1', name: 'B-SECRET', sku: 'B-1', images: ['b-secret.jpg'] },
  ]);
  await seed(A, 'ProductVariant', [
    { id: 'var-a1', sku: 'PAN-1-L', image: 'v.jpg', images: ['v.jpg', 'v2.jpg'] },
    { id: 'var-a2', sku: 'PAN-2', image: null, images: null },
  ]);
  await seed(B, 'ProductVariant', [
    { id: 'var-b1', sku: 'B-SECRET', image: 'b.jpg', images: ['b.jpg'] },
  ]);
  await seed(A, 'Attribute', [
    { id: 'attr-a1', name: 'রঙ' },
    { id: 'attr-a2', name: 'Size' },
  ]);
  await seed(B, 'Attribute', [{ id: 'attr-b1', name: 'B-SECRET' }]);
  await seed(A, 'AttributeValue', [
    { id: 'av-a1', value: 'সাদা', hexCode: '#FFFFFF', attributeId: 'attr-a1' },
    { id: 'av-a2', value: 'L', hexCode: null, attributeId: 'attr-a2' },
    // attributeId points at tenant B: attribute must read null.
    { id: 'av-a3', value: 'নীল', hexCode: '#0000FF', attributeId: 'attr-b1' },
  ]);
  await seed(B, 'AttributeValue', [
    { id: 'av-b1', value: 'B-SECRET', hexCode: '#000000', attributeId: 'attr-b1' },
  ]);
  await seed(A, 'ProductVariantAttributeValue', [
    { id: 'pv-a2', variantId: 'var-a1', attributeValueId: 'av-a2' },
    { id: 'pv-a1', variantId: 'var-a1', attributeValueId: 'av-a1' },
    // Cross-tenant attribute value: attributeValue must read null.
    { id: 'pv-a3', variantId: 'var-a2', attributeValueId: 'av-b1' },
    { id: 'pv-a4', variantId: 'var-a2', attributeValueId: 'av-a3' },
  ]);
  const item = (id: string, over: Record<string, unknown> = {}) => ({
    id, orderId: 'ord-a2', productId: null, variantId: null,
    quantity: 1, price: '0.00', createdAt: W('2026-12-03'), ...over,
  });
  await seed(A, 'OrderItem', [
    item('item-a1', { productId: 'prod-a1', variantId: 'var-a1', quantity: 2, price: '250.00' }),
    // createdAt tie with item-a1 -> id ASC; null product/variant.
    item('item-a2'),
    // Earlier createdAt: first item of ord-a3.
    item('item-a4', {
      orderId: 'ord-a3', productId: 'prod-a2', variantId: 'var-a2',
      price: '10.00', createdAt: W('2026-12-02'),
    }),
    // Cross-tenant product/variant: ids retained, relations null.
    item('item-a3', {
      orderId: 'ord-a3', productId: 'prod-b1', variantId: 'var-b1',
      quantity: 3, price: '99.90',
    }),
  ]);
  await seed(B, 'OrderItem', [
    item('item-b1', { quantity: 99, price: '7777.00' }),
  ]);
  await seed(A, 'Return', [
    { id: 'ret-a1', orderId: 'ord-a1', displayId: 'EX-RET-1', type: 'EXCHANGE', status: 'RECEIVED', createdAt: W('2026-12-04') },
    // createdAt tie -> id ASC.
    { id: 'ret-a2', orderId: 'ord-a1', displayId: 'EX-RET-2', type: 'EXCHANGE', status: 'REQUESTED', createdAt: W('2026-12-04') },
    { id: 'ret-a3', orderId: 'ord-a1', displayId: 'RET-3', type: 'FULL', status: 'RECEIVED', createdAt: W('2026-12-01') },
  ]);
  await seed(B, 'Return', [
    { id: 'ret-b1', orderId: 'ord-a1', displayId: 'B-SECRET', type: 'EXCHANGE', status: 'RESTOCKED', createdAt: W('2026-12-01') },
  ]);
  await seed(A, 'Dispatch', [
    { id: 'disp-a1', orderId: 'ord-a2', status: 'DELIVERED' },
    { id: 'disp-a2', orderId: 'ord-a3', status: 'IN_TRANSIT' },
    { id: 'disp-a3', orderId: 'ord-a2', status: 'DISPATCHED' },
  ]);
  await seed(B, 'Dispatch', [
    { id: 'disp-b1', orderId: 'ord-a3', status: 'DELIVERED' },
  ]);

  // ── payments / refunds ────────────────────────────────────────
  const payment = (id: string, over: Record<string, unknown> = {}) => ({
    id, orderId: 'ord-a1', gatewayCode: 'bkash', accountId: null,
    amount: '0.00', transactionId: null, providerPaymentId: null,
    screenshot: null, account: null, recordedBy: null,
    submittedBy: null, recordedAt: W('2026-12-05'), status: 'PAID',
    verifiedBy: null, verifiedAt: null, verificationSource: null,
    notes: null, feeAmount: null, sourceOrderId: null,
    appliedCreditAmount: null, sourcePaymentId: null,
    journalEntryId: null, reversalJournalEntryId: null,
    createdAt: W('2026-12-05'), ...over,
  });
  await seed(A, 'Payment', [
    payment('pay-a1', {
      amount: '700.00', transactionId: 'TXN-1', account: '01711111111',
      recordedBy: 'staff:user-a1', submittedBy: 'staff:user-a1',
      verifiedBy: 'user-a2', verifiedAt: W('2026-12-05'),
      verificationSource: 'manual', notes: 'বিকাশ পেমেন্ট',
      feeAmount: '7.00', journalEntryId: 'je-a1',
    }),
    // createdAt tie with pay-a1/pay-a3 -> id DESC in the list.
    // Recorder + verifier point at tenant B: both must read null.
    payment('pay-a2', {
      gatewayCode: 'cash', amount: '300.50',
      recordedBy: 'staff:user-b1', verifiedBy: 'user-b1',
    }),
    payment('pay-a3', {
      orderId: 'ord-a2', amount: '100.00', status: 'PENDING',
      recordedBy: 'customer:cust-a1', appliedCreditAmount: '0.00',
    }),
    // VOID: excluded by default, auditable via status=VOID, and
    // never in the PAID settlement sum.
    payment('pay-a4', {
      amount: '999.00', status: 'VOID',
      recordedAt: W('2026-12-06'), createdAt: W('2026-12-06'),
    }),
    // Order points at tenant B: order chip must read null.
    payment('pay-a5', {
      orderId: 'ord-b1', gatewayCode: 'nagad', amount: '55.00',
      recordedAt: W('2026-12-04'), createdAt: W('2026-12-04'),
    }),
    // Negative PAID correction counts in the paid sum; recorder
    // id does not exist: recorder null, raw tag retained.
    payment('pay-a6', {
      amount: '-50.00', recordedBy: 'staff:missing-user',
      notes: 'correction',
      recordedAt: W('2026-12-03'), createdAt: W('2026-12-03'),
    }),
  ]);
  await seed(B, 'Payment', [
    payment('pay-b1', { amount: '555.00' }),
    payment('pay-b2', { orderId: 'ord-b1', amount: '111.00' }),
  ]);
  const refund = (id: string, over: Record<string, unknown> = {}) => ({
    id, orderId: 'ord-a1', amount: '0.00', status: 'completed',
    exchangeOrderId: null, sourcePaymentId: null, ...over,
  });
  await seed(A, 'Refund', [
    refund('ref-a1', { amount: '100.00', exchangeOrderId: 'ord-a2', sourcePaymentId: 'pay-a1' }),
    refund('ref-a2', { amount: '25.50', status: 'pending', exchangeOrderId: 'ord-a3', sourcePaymentId: 'pay-a1' }),
    // Rejected: out of the settlement sum, still a sourceRefund.
    refund('ref-a3', { amount: '999.00', status: 'rejected', exchangeOrderId: 'ord-a2', sourcePaymentId: 'pay-a2' }),
    // No exchange link: out of the settlement sum.
    refund('ref-a4', { amount: '888.00' }),
    refund('ref-a5', {
      orderId: 'ord-a2', amount: '10.00', status: 'approved',
      exchangeOrderId: 'ord-a1', sourcePaymentId: 'pay-a3',
    }),
  ]);
  await seed(B, 'Refund', [
    refund('ref-b1', { amount: '777.00', exchangeOrderId: 'ord-a2', sourcePaymentId: 'pay-a1' }),
  ]);

  // ── settings / gateways ───────────────────────────────────────
  await seed(A, 'SystemSetting', [
    { id: 'set-a1', key: 'payments.staffAutoVerified', value: 'false' },
    { id: 'set-a2', key: 'payments.editAllowed', value: 'true' },
    { id: 'set-a3', key: 'other.key', value: 'do-not-return' },
  ]);
  await seed(B, 'SystemSetting', [
    { id: 'set-b1', key: 'payments.staffAutoVerified', value: 'true' },
    { id: 'set-b2', key: 'payments.editAllowed', value: 'false' },
    { id: 'set-b3', key: 'payments.staffRefundsAllowed', value: 'false' },
  ]);
  const gateway = (id: string, over: Record<string, unknown> = {}) => ({
    id, code: id, name: id, type: 'manual', sortOrder: 0,
    staffAutoVerifiedOverride: null, editAllowedOverride: null,
    credentials: null, phoneNumber: null, logoUrl: null, ...over,
  });
  await seed(A, 'PaymentGateway', [
    gateway('gw-a3', {
      code: 'cash', name: 'Cash', type: 'cash', sortOrder: 0,
      staffAutoVerifiedOverride: false, editAllowedOverride: true,
    }),
    // sortOrder tie with gw-a2 -> id ASC.
    gateway('gw-a1', {
      code: 'bkash', name: 'বিকাশ', type: 'api', sortOrder: 1,
      credentials: { appKey: 'CRED-SECRET-A', appSecret: 'CRED-SECRET-A2' },
      phoneNumber: '01799999999', logoUrl: 'https://x/bkash.png',
    }),
    gateway('gw-a2', {
      code: 'nagad', name: 'নগদ', type: 'manual', sortOrder: 1,
      staffAutoVerifiedOverride: true, editAllowedOverride: false,
      credentials: { merchantId: 'CRED-SECRET-A3' },
      phoneNumber: '01899999999',
    }),
  ]);
  await seed(B, 'PaymentGateway', [
    gateway('gw-b1', {
      code: 'bkash', name: 'B-SECRET', type: 'api', sortOrder: 0,
      credentials: { appKey: 'CRED-SECRET-B' },
      phoneNumber: '01999999999',
    }),
  ]);

  // ── customer credit ───────────────────────────────────────────
  const entry = (id: string, over: Record<string, unknown> = {}) => ({
    id, customerId: 'cust-a1', orderId: null, paymentId: null,
    amount: '0.00', reason: 'seed', createdBy: null,
    createdAt: W('2026-12-05'), ...over,
  });
  await seed(A, 'CustomerCreditEntry', [
    entry('ce-a1', {
      orderId: 'ord-a1', paymentId: 'pay-a1', amount: '500.00',
      reason: 'overpayment:ord-a1', createdBy: 'user-a1',
    }),
    // createdAt tie with ce-a1 -> id DESC in the profile.
    entry('ce-a2', {
      orderId: 'ord-a2', amount: '-125.50', reason: 'applied:ord-a2',
    }),
    entry('ce-a3', { reason: 'zero', createdAt: W('2026-12-04') }),
    entry('ce-a4', {
      amount: '25.50', reason: 'উপহার', createdAt: W('2026-12-06'),
    }),
    entry('ce-a5', { customerId: 'cust-a2', amount: '-10.00', reason: 'applied:x' }),
    entry('ce-a6', { customerId: 'cust-a2', amount: '3.00', reason: 'grant' }),
  ]);
  await seed(B, 'CustomerCreditEntry', [
    entry('ce-b1', { amount: '9999.00', reason: 'B-SECRET' }),
  ]);

  // ── financial periods ─────────────────────────────────────────
  const period = (id: string, over: Record<string, unknown> = {}) => ({
    id, name: id, startDate: W('2026-12-01'), endDate: W('2026-12-31'),
    isClosed: false, createdAt: W('2026-12-01'),
    updatedAt: W('2026-12-02'), ...over,
  });
  await seed(A, 'FinancialPeriod', [
    period('fp-a1', {
      name: '2026-11', startDate: W('2026-11-01'),
      endDate: W('2026-11-30'), isClosed: true,
    }),
    period('fp-a2', { name: '2026-12' }),
    // startDate tie with fp-a2 -> id ASC.
    period('fp-a3', { name: 'ডিসেম্বর ২০২৬' }),
  ]);
  await seed(B, 'FinancialPeriod', [
    period('fp-b1', {
      name: 'B-SECRET', startDate: W('2027-01-01'),
      endDate: W('2027-01-31'),
    }),
  ]);
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await rawPool?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

// Prisma findMany scalar set + order/verifier/sourceRefunds
// includes + service-added recorder, for one seeded payment.
const paymentExpected = (over: Record<string, unknown>) => ({
  tenantId: A, id: 'pay-x', orderId: 'ord-a1', gatewayCode: 'bkash',
  accountId: null, amount: dec('0.00'), transactionId: null,
  providerPaymentId: null, screenshot: null, account: null,
  recordedBy: null, submittedBy: null, recordedAt: D('2026-12-05'),
  status: 'PAID', verifiedBy: null, verifiedAt: null,
  verificationSource: null, notes: null, feeAmount: null,
  sourceOrderId: null, appliedCreditAmount: null,
  sourcePaymentId: null, journalEntryId: null,
  reversalJournalEntryId: null, createdAt: D('2026-12-05'),
  order: { displayId: 'ORD-100' }, verifier: null,
  sourceRefunds: [], recorder: null, ...over,
});

describe('packet17b exchange.reads golden', () => {
  it('settlementPreview zero-diff: PAID sum incl. negative correction, prior credit incl. trashed child, refund allowlist', async () => {
    const res = await exchange.settlementPreview(A, 'ord-a1');
    assertZeroDiff('settlement ord-a1', json({
      order: {
        id: 'ord-a1', displayId: 'ORD-100', kind: 'SALE',
        total: dec('1000.00'), trashedAt: null,
      },
      // 700.00 + 300.50 - 50.00 (VOID/PENDING/B excluded)
      paidSum: dec('950.50'),
      // 250.00 + 50.50 trashed child (null-credit + B excluded)
      priorCreditSum: dec('300.50'),
      // 100.00 completed + 25.50 pending (rejected/no-link/B out)
      refundedSum: dec('125.50'),
    }), json(res));
    expect(res.paidSum?.toFixed(2)).toBe('950.50');
  });

  it('settlementPreview: no rows = null sums (Prisma aggregate), trashed order returned, missing = null order', async () => {
    assertZeroDiff('settlement ord-a5', json({
      order: {
        id: 'ord-a5', displayId: 'ORD-200', kind: 'SALE',
        total: dec('0.00'), trashedAt: null,
      },
      paidSum: null, priorCreditSum: null, refundedSum: null,
    }), json(await exchange.settlementPreview(A, 'ord-a5')));
    const trashed = await exchange.settlementPreview(A, 'ord-a6');
    expect(trashed.order?.trashedAt?.toISOString()).toBe(D('2026-12-06'));
    const missing = await exchange.settlementPreview(A, 'missing');
    expect(missing).toEqual({
      order: null, paidSum: null, priorCreditSum: null,
      refundedSum: null,
    });
  });

  it('settlementPreview isolation: B sees only B sums for A order id, C sees nothing', async () => {
    const b = await exchange.settlementPreview(B, 'ord-a1');
    assertZeroDiff('settlement B ord-a1', json({
      order: null, paidSum: dec('555.00'),
      priorCreditSum: dec('7777.00'), refundedSum: dec('777.00'),
    }), json(b));
    const c = await exchange.settlementPreview(C, 'ord-a1');
    expect(c).toEqual({
      order: null, paidSum: null, priorCreditSum: null,
      refundedSum: null,
    });
    expect(JSON.stringify(json(await exchange.settlementPreview(A, 'ord-a1'))))
      .not.toContain('7777');
  });

  it('exchangeReadiness zero-diff: children/items/product/variant/attributes, EXCHANGE returns, dispatches, cross-tenant nulls', async () => {
    const res = await exchange.exchangeReadiness(A, 'ord-a1');
    // Dispatch order is Prisma-unspecified: sort before compare.
    const sorted = {
      ...res,
      dispatches: sortBy(res.dispatches, (d) => `${d.orderId}:${d.status}`),
    };
    assertZeroDiff('readiness ord-a1', json({
      children: [
        {
          id: 'ord-a2', displayId: 'Ex-1',
          items: [
            {
              productId: 'prod-a1', variantId: 'var-a1', quantity: 2,
              price: dec('250.00'),
              product: {
                id: 'prod-a1', name: 'পাঞ্জাবি', sku: 'PAN-1',
                images: ['a.jpg', 'b.jpg'],
              },
              variant: {
                id: 'var-a1', sku: 'PAN-1-L', image: 'v.jpg',
                images: ['v.jpg', 'v2.jpg'],
                attributeValues: [
                  { attributeValue: { value: 'সাদা', hexCode: '#FFFFFF', attribute: { name: 'রঙ' } } },
                  { attributeValue: { value: 'L', hexCode: null, attribute: { name: 'Size' } } },
                ],
              },
            },
            {
              productId: null, variantId: null, quantity: 1,
              price: dec('0.00'), product: null, variant: null,
            },
          ],
        },
        {
          id: 'ord-a3', displayId: 'Ex-2',
          items: [
            {
              productId: 'prod-a2', variantId: 'var-a2', quantity: 1,
              price: dec('10.00'),
              // JSON-null images read as null, same as Prisma.
              product: { id: 'prod-a2', name: 'Manual item', sku: null, images: null },
              variant: {
                id: 'var-a2', sku: 'PAN-2', image: null, images: null,
                attributeValues: [
                  // av-b1 is tenant B: whole attributeValue null.
                  { attributeValue: null },
                  // attr-b1 is tenant B: attribute null, value kept.
                  { attributeValue: { value: 'নীল', hexCode: '#0000FF', attribute: null } },
                ],
              },
            },
            {
              // prod-b1/var-b1 are tenant B: relations null, ids kept.
              productId: 'prod-b1', variantId: 'var-b1', quantity: 3,
              price: dec('99.90'), product: null, variant: null,
            },
          ],
        },
      ],
      exReturns: [
        { id: 'ret-a1', displayId: 'EX-RET-1', status: 'RECEIVED' },
        { id: 'ret-a2', displayId: 'EX-RET-2', status: 'REQUESTED' },
      ],
      dispatches: [
        { orderId: 'ord-a2', status: 'DELIVERED' },
        { orderId: 'ord-a2', status: 'DISPATCHED' },
        { orderId: 'ord-a3', status: 'IN_TRANSIT' },
      ],
    }), json(sorted));
    expect(JSON.stringify(json(res))).not.toContain('B-SECRET');
  });

  it('exchangeReadiness isolation/empty: B child+return only, C and unlinked = empty', async () => {
    assertZeroDiff('readiness B ord-a1', json({
      children: [{ id: 'ord-b1', displayId: 'ORD-100', items: [] }],
      exReturns: [{ id: 'ret-b1', displayId: 'B-SECRET', status: 'RESTOCKED' }],
      dispatches: [],
    }), json(await exchange.exchangeReadiness(B, 'ord-a1')));
    for (const [tenant, id] of [[C, 'ord-a1'], [A, 'ord-a5'], [A, 'missing']] as const) {
      expect(await exchange.exchangeReadiness(tenant, id)).toEqual({
        children: [], exReturns: [], dispatches: [],
      });
    }
  });
});

describe('packet17b payments.reads golden', () => {
  it('listPayments page1 zero-diff: full scalars, order/verifier/sourceRefunds/recorder, cross-tenant nulls, VOID excluded, tie id DESC', async () => {
    const res = await payments.listPayments(A, { page: 1, perPage: 2 });
    expect(res?.total).toBe(5);
    assertZeroDiff('payments page1', json([
      paymentExpected({
        id: 'pay-a3', orderId: 'ord-a2', amount: dec('100.00'),
        status: 'PENDING', recordedBy: 'customer:cust-a1',
        appliedCreditAmount: dec('0.00'),
        order: { displayId: 'Ex-1' },
        sourceRefunds: [{ id: 'ref-a5', amount: dec('10.00'), status: 'approved' }],
      }),
      paymentExpected({
        id: 'pay-a2', gatewayCode: 'cash', amount: dec('300.50'),
        recordedBy: 'staff:user-b1', verifiedBy: 'user-b1',
        // verifier/recorder are tenant B: null. Rejected refund
        // is still a sourceRefund (no status filter in include).
        sourceRefunds: [{ id: 'ref-a3', amount: dec('999.00'), status: 'rejected' }],
      }),
    ]), json(res?.data));
    expect(JSON.stringify(json(res))).not.toContain('B-SECRET');
  });

  it('listPayments page2/3 zero-diff: verifier+recorder chips, sourceRefunds id ASC, cross-tenant order chip null', async () => {
    const page2 = await payments.listPayments(A, { page: 2, perPage: 2 });
    assertZeroDiff('payments page2', json([
      paymentExpected({
        id: 'pay-a1', amount: dec('700.00'), transactionId: 'TXN-1',
        account: '01711111111', recordedBy: 'staff:user-a1',
        submittedBy: 'staff:user-a1', verifiedBy: 'user-a2',
        verifiedAt: D('2026-12-05'), verificationSource: 'manual',
        notes: 'বিকাশ পেমেন্ট', feeAmount: dec('7.00'),
        journalEntryId: 'je-a1',
        verifier: { id: 'user-a2', firstName: 'Sara', lastName: '' },
        sourceRefunds: [
          { id: 'ref-a1', amount: dec('100.00'), status: 'completed' },
          { id: 'ref-a2', amount: dec('25.50'), status: 'pending' },
        ],
        recorder: { id: 'user-a1', firstName: 'আরিফ', lastName: 'হোসেন' },
      }),
      paymentExpected({
        id: 'pay-a5', orderId: 'ord-b1', gatewayCode: 'nagad',
        amount: dec('55.00'), recordedAt: D('2026-12-04'),
        createdAt: D('2026-12-04'), order: null,
      }),
    ]), json(page2?.data));
    const page3 = await payments.listPayments(A, { page: 3, perPage: 2 });
    expect(page3?.total).toBe(5);
    expect(page3?.data.map((p) => p.id)).toEqual(['pay-a6']);
    expect(page3?.data[0].amount.toFixed(2)).toBe('-50.00');
    expect(page3?.data[0].recorder).toBeNull();
    const page4 = await payments.listPayments(A, { page: 4, perPage: 2 });
    expect(page4).toEqual({ data: [], total: 5 });
  });

  it('listPayments filters: gatewayCode, status PAID/VOID, orderId, orderNumber wins over orderId, unknown number = null', async () => {
    const ids = async (q: Parameters<PaymentsDrizzleRepository['listPayments']>[1]) => {
      const r = await payments.listPayments(A, { page: 1, perPage: 100, ...q });
      return r === null ? null : { ids: r.data.map((p) => p.id), total: r.total };
    };
    expect(await ids({ gatewayCode: 'bkash' }))
      .toEqual({ ids: ['pay-a3', 'pay-a1', 'pay-a6'], total: 3 });
    expect(await ids({ status: 'PAID' }))
      .toEqual({ ids: ['pay-a2', 'pay-a1', 'pay-a5', 'pay-a6'], total: 4 });
    expect(await ids({ status: 'VOID' }))
      .toEqual({ ids: ['pay-a4'], total: 1 });
    expect(await ids({ orderId: 'ord-a1' }))
      .toEqual({ ids: ['pay-a2', 'pay-a1', 'pay-a6'], total: 3 });
    // orderNumber (ORD-100 = ord-a1) beats a conflicting orderId,
    // exactly as the Prisma path resolves it first.
    expect(await ids({ orderNumber: 'ORD-100', orderId: 'ord-a2' }))
      .toEqual({ ids: ['pay-a2', 'pay-a1', 'pay-a6'], total: 3 });
    expect(await ids({ orderNumber: 'ORD-UNKNOWN' })).toBeNull();
    // Invalid status errors (22P02) instead of an empty page;
    // Prisma likewise throws on an invalid enum value.
    await expect(payments.listPayments(A, {
      page: 1, perPage: 10, status: 'NOPE',
    })).rejects.toThrow();
  });

  it('listPayments isolation: B orderNumber resolves B order, C empty, concurrent tenants do not bleed', async () => {
    const b = await payments.listPayments(B, {
      page: 1, perPage: 100, orderNumber: 'ORD-100',
    });
    expect(b?.data.map((p) => p.id)).toEqual(['pay-b2']);
    expect(b?.data[0].tenantId).toBe(B);
    expect(await payments.listPayments(C, { page: 1, perPage: 10 }))
      .toEqual({ data: [], total: 0 });
    expect(await payments.listPayments(C, {
      page: 1, perPage: 10, orderNumber: 'ORD-100',
    })).toBeNull();
    const [ra, rb, rc] = await Promise.all([
      payments.listPayments(A, { page: 1, perPage: 100 }),
      payments.listPayments(B, { page: 1, perPage: 100 }),
      exchange.settlementPreview(C, 'ord-a1'),
    ]);
    expect(ra?.data.every((p) => p.tenantId === A)).toBe(true);
    expect(rb?.data.every((p) => p.tenantId === B)).toBe(true);
    expect(JSON.stringify(json(ra))).not.toContain('B-SECRET');
    expect(rc.order).toBeNull();
  });

  it('paymentSettingRows zero-diff + isolation; empty keys = no rows', async () => {
    const keys = ['payments.staffAutoVerified', 'payments.editAllowed'];
    // Row order is Prisma-unspecified: sort by key.
    assertZeroDiff('setting rows A', [
      { key: 'payments.editAllowed', value: 'true' },
      { key: 'payments.staffAutoVerified', value: 'false' },
    ], sortBy(await payments.paymentSettingRows(A, keys), (r) => r.key));
    assertZeroDiff('setting rows B', [
      { key: 'payments.editAllowed', value: 'false' },
      { key: 'payments.staffAutoVerified', value: 'true' },
    ], sortBy(await payments.paymentSettingRows(B, keys), (r) => r.key));
    expect(await payments.paymentSettingRows(C, keys)).toEqual([]);
    expect(await payments.paymentSettingRows(A, [])).toEqual([]);
    expect(await payments.paymentSettingRows(A, ['other.key']))
      .toEqual([{ key: 'other.key', value: 'do-not-return' }]);
  });

  it('effectiveSettingsInputs zero-diff; credentials/phone/logo NEVER selected (exact key set + secret absence)', async () => {
    const keys = [
      'payments.staffAutoVerified', 'payments.editAllowed',
      'payments.staffRefundsAllowed',
    ];
    const res = await payments.effectiveSettingsInputs(A, keys);
    assertZeroDiff('effective inputs A', {
      settingRows: [
        { key: 'payments.editAllowed', value: 'true' },
        { key: 'payments.staffAutoVerified', value: 'false' },
      ],
      gateways: [
        {
          code: 'cash', name: 'Cash', type: 'cash',
          staffAutoVerifiedOverride: false, editAllowedOverride: true,
        },
        {
          code: 'bkash', name: 'বিকাশ', type: 'api',
          staffAutoVerifiedOverride: null, editAllowedOverride: null,
        },
        {
          code: 'nagad', name: 'নগদ', type: 'manual',
          staffAutoVerifiedOverride: true, editAllowedOverride: false,
        },
      ],
    }, {
      settingRows: sortBy(res.settingRows, (r) => r.key),
      gateways: res.gateways,
    });
    for (const g of res.gateways) {
      expect(Object.keys(g).sort()).toEqual([
        'code', 'editAllowedOverride', 'name',
        'staffAutoVerifiedOverride', 'type',
      ]);
    }
    const blob = JSON.stringify(res);
    for (const secret of [
      'credentials', 'CRED-SECRET', 'phoneNumber', '01799999999',
      '01899999999', 'logoUrl', 'B-SECRET',
    ]) {
      expect(blob).not.toContain(secret);
    }
    const b = await payments.effectiveSettingsInputs(B, keys);
    expect(b.gateways).toEqual([{
      code: 'bkash', name: 'B-SECRET', type: 'api',
      staffAutoVerifiedOverride: null, editAllowedOverride: null,
    }]);
    expect(JSON.stringify(b)).not.toContain('CRED-SECRET');
    expect(await payments.effectiveSettingsInputs(C, keys))
      .toEqual({ settingRows: [], gateways: [] });
  });
});

describe('packet17b customer-credit.reads golden', () => {
  it('balanceSumText exact decimal text: positive, negative, empty = 0; isolation', async () => {
    // 500.00 - 125.50 + 0.00 + 25.50 (B 9999.00 excluded)
    expect(await credit.balanceSumText(A, 'cust-a1')).toBe('400.00');
    expect(await credit.balanceSumText(A, 'cust-a2')).toBe('-7.00');
    // Prisma aggregate _sum is null here; service maps to 0 and
    // the repository COALESCEs to '0' — same observable balance.
    expect(await credit.balanceSumText(A, 'cust-empty')).toBe('0');
    expect(await credit.balanceSumText(B, 'cust-a1')).toBe('9999.00');
    expect(await credit.balanceSumText(C, 'cust-a1')).toBe('0');
  });

  it('profile zero-diff: sum + entries newest-first, tie id DESC, full scalars', async () => {
    const res = await credit.profile(A, 'cust-a1');
    expect(res.sumText).toBe('400.00');
    const entryExpected = (over: Record<string, unknown>) => ({
      tenantId: A, id: 'ce-x', customerId: 'cust-a1', orderId: null,
      paymentId: null, amount: dec('0.00'), reason: 'seed',
      createdBy: null, createdAt: D('2026-12-05'), ...over,
    });
    assertZeroDiff('credit profile cust-a1', json([
      entryExpected({
        id: 'ce-a4', amount: dec('25.50'), reason: 'উপহার',
        createdAt: D('2026-12-06'),
      }),
      entryExpected({
        id: 'ce-a2', orderId: 'ord-a2', amount: dec('-125.50'),
        reason: 'applied:ord-a2',
      }),
      entryExpected({
        id: 'ce-a1', orderId: 'ord-a1', paymentId: 'pay-a1',
        amount: dec('500.00'), reason: 'overpayment:ord-a1',
        createdBy: 'user-a1',
      }),
      entryExpected({
        id: 'ce-a3', reason: 'zero', createdAt: D('2026-12-04'),
      }),
    ]), json(res.entries));
    expect(JSON.stringify(json(res))).not.toContain('B-SECRET');
  });

  it('profile isolation/empty: B entry only under B, empty customer = 0 + []', async () => {
    const b = await credit.profile(B, 'cust-a1');
    expect(b.sumText).toBe('9999.00');
    expect(b.entries.map((e) => e.id)).toEqual(['ce-b1']);
    expect(b.entries[0].tenantId).toBe(B);
    expect(await credit.profile(A, 'cust-empty'))
      .toEqual({ sumText: '0', entries: [] });
    expect(await credit.profile(C, 'cust-a1'))
      .toEqual({ sumText: '0', entries: [] });
  });
});

describe('packet17b financial-periods.reads golden', () => {
  const periodExpected = (over: Record<string, unknown>) => ({
    tenantId: A, id: 'fp-x', name: 'x', startDate: D('2026-12-01'),
    endDate: D('2026-12-31'), isClosed: false,
    createdAt: D('2026-12-01'), updatedAt: D('2026-12-02'), ...over,
  });

  it('listPeriods zero-diff: startDate DESC, tie id ASC, Bangla name, closed flag', async () => {
    assertZeroDiff('periods list A', json([
      periodExpected({ id: 'fp-a2', name: '2026-12' }),
      periodExpected({ id: 'fp-a3', name: 'ডিসেম্বর ২০২৬' }),
      periodExpected({
        id: 'fp-a1', name: '2026-11', startDate: D('2026-11-01'),
        endDate: D('2026-11-30'), isClosed: true,
      }),
    ]), json(await periods.listPeriods(A)));
  });

  it('findPeriod zero-diff + isolation: cross-tenant/missing = null, C list empty', async () => {
    assertZeroDiff('period fp-a1',
      json(periodExpected({
        id: 'fp-a1', name: '2026-11', startDate: D('2026-11-01'),
        endDate: D('2026-11-30'), isClosed: true,
      })),
      json(await periods.findPeriod(A, 'fp-a1')));
    expect(await periods.findPeriod(A, 'fp-b1')).toBeNull();
    expect(await periods.findPeriod(A, 'missing')).toBeNull();
    expect((await periods.findPeriod(B, 'fp-b1'))?.name).toBe('B-SECRET');
    expect(await periods.listPeriods(C)).toEqual([]);
    expect(JSON.stringify(json(await periods.listPeriods(A))))
      .not.toContain('B-SECRET');
  });

  it('RLS: no tenant GUC = 0 rows on raw pool, all tables', async () => {
    const client = await rawPool.connect();
    try {
      for (const table of Object.keys(TABLES)) {
        const res = await client.query(
          `SELECT count(*)::int AS n FROM "${table}"`,
        );
        expect(res.rows[0].n).toBe(0);
      }
    } finally {
      client.release();
    }
  });
});
