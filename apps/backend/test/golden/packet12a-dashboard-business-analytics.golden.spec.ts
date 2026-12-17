import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { DashboardDrizzleRepository } from '../../src/dashboard/dashboard-drizzle.repository';
import { BusinessAnalyticsDrizzleRepository } from '../../src/business-analytics/business-analytics-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet12-A (DEC-22):
 * dashboard.reads + business-analytics.reads. Real embedded PG,
 * FORCE RLS, app role. Dashboard raw sites compared zero-diff
 * against the LIVE predicate-less raw SQL run under the tenant
 * GUC (RLS-only old shape); BA cohort/aggregate shapes asserted
 * against seed-derived expectations. Tenant B rows are sized to
 * visibly pollute every aggregate if a tenant predicate is
 * missing. FKs omitted (precedent); enum columns TEXT (repo casts
 * ::text either way); money DECIMAL(10,2).
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = (d: string) => `${d} 10:00:00`;

const T = 'TEXT';
const TS = 'TIMESTAMP(3)';
const D = 'DECIMAL(10,2)';
const B = 'BOOLEAN';
const I = 'INTEGER';
const J = 'JSONB';

const TABLES: Record<string, [string, string][]> = {
  OrderStatus: [
    ['name', T], ['color', T], ['nextStatuses', J], ['isInitial', B],
    ['isFinal', B], ['sortOrder', I], ['createdAt', TS],
  ],
  Order: [
    ['displayId', T], ['kind', T], ['total', D], ['subtotal', D],
    ['shippingCharge', D], ['discount', D], ['discountType', T],
    ['statusId', T], ['customerId', T], ['customerFirstName', T],
    ['customerLastName', T], ['guestName', T], ['customerPhone', T],
    ['guestPhone', T], ['timeline', J], ['createdAt', TS],
    ['updatedAt', TS], ['trashedAt', TS], ['revenueDate', TS],
    ['paymentOptionType', T], ['paymentStatus', T], ['shippingCost', D],
    ['shippingCostSource', T], ['source', T], ['salesChannel', T],
    ['salesChannelType', T], ['marketingChannel', T], ['channel', T],
    ['channelEntity', T], ['sourceSlug', T], ['acquisitionType', T],
    ['trackingSessionId', T], ['customerCity', T], ['customerState', T],
    ['customerZip', T],
  ],
  CustomerProfile: [['name', T], ['phone', T], ['email', T], ['createdAt', TS]],
  Product: [
    ['name', T], ['slug', T], ['sku', T], ['stock', I], ['lowStockQty', I],
    ['manageStock', B], ['images', J], ['isActive', B], ['categoryId', T],
  ],
  Category: [['name', T]],
  ProductCategory: [['productId', T], ['categoryId', T]],
  ProductVariant: [['productId', T], ['sku', T], ['stock', I]],
  OrderItem: [
    ['orderId', T], ['productId', T], ['variantId', T], ['price', D],
    ['quantity', I], ['costSnapshot', D], ['costType', T], ['isManual', B],
    ['manualName', T], ['addonAmount', D], ['addonCostAmount', D],
    ['sourceWarehouseId', T],
  ],
  OrderItemComboComponent: [
    ['orderItemId', T], ['productId', T], ['variantId', T],
    ['totalQuantity', I],
  ],
  ProductMarketingCost: [
    ['orderItemId', T], ['allocationId', T], ['marketingCost', D],
  ],
  Payment: [
    ['orderId', T], ['gatewayCode', T], ['accountId', T], ['amount', D],
    ['transactionId', T], ['providerPaymentId', T], ['screenshot', T],
    ['account', T], ['recordedBy', T], ['submittedBy', T],
    ['recordedAt', TS], ['status', T], ['verifiedBy', T],
    ['verifiedAt', TS], ['verificationSource', T], ['notes', T],
    ['feeAmount', D], ['appliedCreditAmount', D], ['sourceOrderId', T],
    ['sourcePaymentId', T], ['journalEntryId', T],
    ['reversalJournalEntryId', T], ['createdAt', TS],
  ],
  Refund: [
    ['orderId', T], ['amount', D], ['reason', T], ['status', T],
    ['processedBy', T], ['processedAt', TS], ['notes', T], ['method', T],
    ['exchangeOrderId', T], ['sourcePaymentId', T], ['createdAt', TS],
    ['updatedAt', TS],
  ],
  Dispatch: [['orderId', T], ['pickedUpAt', TS], ['deliveredAt', TS]],
  PageView: [['timestamp', TS]],
  Return: [
    ['orderId', T], ['status', T], ['receivedAt', TS],
    ['stockReconciledAt', TS], ['items', J],
  ],
  Expense: [
    ['description', T], ['categoryId', T], ['amount', D], ['taxAmount', D],
    ['expenseDate', TS], ['referenceNo', T], ['sourceType', T],
  ],
  expense_categories: [['name', T], ['slug', T], ['expenseKind', T]],
  MarketingConsumption: [
    ['campaignId', T], ['calculatedCost', D], ['spendDate', TS],
    ['source', T], ['allocatedAt', TS],
  ],
  MarketingCostAllocation: [
    ['orderId', T], ['campaignId', T], ['allocatedCost', D],
    ['calculatedAt', TS],
  ],
  MarketingCampaign: [['adAccountId', T], ['name', T], ['status', T]],
  MarketingAdSet: [['campaignId', T], ['name', T], ['status', T]],
  MarketingAd: [['adSetId', T], ['name', T], ['status', T]],
  AdAccount: [['connectionId', T], ['name', T], ['currency', T]],
  MarketingConnection: [['platformId', T]],
  OrderAttribution: [['orderId', T], ['campaignId', T]],
  MarketingSession: [['sessionToken', T], ['utmSource', T]],
  MarketingCampaignInsight: [
    ['campaignId', T], ['date', TS], ['spend', D], ['impressions', I],
    ['clicks', I], ['purchases', I], ['purchaseValue', D],
  ],
  CostingLot: [
    ['quantity', I], ['unitCost', D], ['receivedAt', TS], ['productId', T],
    ['variantId', T], ['warehouseId', T],
  ],
  CostingLotConsumption: [['costingLotId', T], ['quantity', I], ['createdAt', TS]],
  CostingLotRestoration: [['consumptionId', T], ['quantity', I], ['createdAt', TS]],
  PhysicalInventoryLedger: [
    ['productId', T], ['variantId', T], ['warehouseId', T], ['quantity', I],
    ['direction', T], ['stockBefore', I], ['stockAfter', I], ['type', T],
    ['reason', T], ['createdAt', TS],
  ],
  ManagedStockLedger: [
    ['productId', T], ['variantId', T], ['quantity', I], ['direction', T],
    ['stockBefore', I], ['stockAfter', I], ['type', T], ['reason', T],
    ['performedAt', TS],
  ],
  CourierSettlementRow: [
    ['invoiceId', T], ['orderId', T], ['rowClass', T],
    ['supersededByRowId', T], ['effectiveCollected', D],
    ['effectiveCharges', D], ['effectiveNet', D],
  ],
  CourierSettlementInvoice: [['state', T]],
  AnalyticsDailyRollup: [
    ['date', TS], ['status', T], ['channel', T],
    ...[
      'recognisedOrders', 'partialOrders', 'costNotSetUnits',
      'costNotSetLines', 'cogsActualUnits', 'cogsEstimatedUnits',
      'cogsUnavailableUnits', 'cogsUnavailableItems', 'shipActualOrders',
      'shipEstimatedOrders', 'shipUnavailableOrders', 'paidPayments',
      'paymentsWithFee', 'paymentsWithoutFee', 'onlineRecognisedOrders',
      'codRecognisedOrders', 'codSettledOrders', 'codUnsettledOrders',
      'deliveryChargeInferences', 'returnEvents', 'receivedReturnEvents',
      'cashPayments', 'bookedOrders',
    ].map((c) => [c, I] as [string, string]),
    ...[
      'grossSales', 'discounts', 'cogs', 'fulfillmentCost', 'paymentFees',
      'deliveryChargeRetained', 'partialGrossSales', 'partialNetSales',
      'partialReturnedAmount', 'costNotSetAmount',
      'excludedCodShippingCharge', 'returnsAmount', 'returnedCogs',
      'damagedCogs', 'refundsReversal', 'informationalRefunds',
      'cashCollected', 'bookedAmount', 'netSales', 'cogsNet',
    ].map((c) => [c, D] as [string, string]),
    ['createdAt', TS], ['updatedAt', TS],
  ],
};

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
CREATE TABLE "MarketingPlatform" ("id" TEXT PRIMARY KEY, "name" TEXT, "slug" TEXT);
GRANT SELECT ON "MarketingPlatform" TO ecomate_app;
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
let oldPool: Pool;
let dash: DashboardDrizzleRepository;
let ba: BusinessAnalyticsDrizzleRepository;

function serviceConfig(connectionString: string): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet12a',
  };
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
        cols.map((c) => {
          const v = row[c];
          return v !== null && typeof v === 'object'
            ? JSON.stringify(v)
            : v;
        }),
      );
    }
  });
}

/** Live raw SQL under tenant GUC only (RLS old shape). */
async function oldQuery(
  tenantId: string,
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  const client = await oldPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      tenantId,
    ]);
    const res = await client.query(sql, params as never[]);
    await client.query('COMMIT');
    return res.rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const order = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  displayId: id,
  kind: 'SALE',
  total: '100.00',
  subtotal: '100.00',
  shippingCharge: '0.00',
  discount: '0.00',
  discountType: 'flat',
  statusId: 'st-pending',
  customerId: null,
  customerFirstName: null,
  customerLastName: null,
  guestName: null,
  customerPhone: null,
  guestPhone: null,
  timeline: [],
  createdAt: W('2026-12-10'),
  updatedAt: W('2026-12-10'),
  trashedAt: null,
  revenueDate: null,
  paymentOptionType: 'CASH_ON_DELIVERY',
  paymentStatus: 'PENDING',
  shippingCost: null,
  shippingCostSource: null,
  source: null,
  salesChannel: null,
  salesChannelType: null,
  marketingChannel: null,
  channel: null,
  channelEntity: null,
  sourceSlug: null,
  acquisitionType: null,
  trackingSessionId: null,
  customerCity: 'Dhaka',
  customerState: null,
  customerZip: null,
  ...over,
});

const payment = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  orderId: 'o-a1',
  gatewayCode: 'bkash',
  accountId: null,
  amount: '10.00',
  transactionId: null,
  providerPaymentId: null,
  screenshot: null,
  account: null,
  recordedBy: null,
  submittedBy: null,
  recordedAt: W('2026-12-11'),
  status: 'PAID',
  verifiedBy: null,
  verifiedAt: null,
  verificationSource: null,
  notes: null,
  feeAmount: null,
  appliedCreditAmount: null,
  sourceOrderId: null,
  sourcePaymentId: null,
  journalEntryId: null,
  reversalJournalEntryId: null,
  createdAt: W('2026-12-11'),
  ...over,
});

async function seedAll(): Promise<void> {
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(
      `INSERT INTO "MarketingPlatform" (id, name, slug) VALUES ('mp-meta', 'Meta', 'meta')`,
    );
  } finally {
    await owner.end();
  }
  await seed(TENANT_A, 'OrderStatus', [
    { id: 'st-pending', name: 'Pending', color: '#111', nextStatuses: [], isInitial: true, isFinal: false, sortOrder: 1, createdAt: W('2026-01-01') },
    { id: 'st-delivered', name: 'Delivered', color: '#0f0', nextStatuses: [], isInitial: false, isFinal: true, sortOrder: 9, createdAt: W('2026-01-01') },
  ]);
  await seed(TENANT_B, 'OrderStatus', [
    { id: 'st-b-pending', name: 'Pending', color: '#111', nextStatuses: [], isInitial: true, isFinal: false, sortOrder: 1, createdAt: W('2026-01-01') },
  ]);
  await seed(TENANT_A, 'CustomerProfile', [
    { id: 'cust-a1', name: 'আরিফ হোসেন', phone: '01700000000', email: null, createdAt: W('2026-12-09') },
  ]);
  await seed(TENANT_A, 'Category', [{ id: 'cat-a1', name: 'পাঞ্জাবি' }]);
  await seed(TENANT_A, 'Product', [
    { id: 'p-a1', name: 'পাঞ্জাবি A', slug: 'panjabi-a', sku: 'SKU-A', stock: 1, lowStockQty: 5, manageStock: true, images: ['a.jpg'], isActive: true, categoryId: 'cat-a1' },
    { id: 'p-a2', name: 'Shirt', slug: 'shirt', sku: null, stock: 50, lowStockQty: 5, manageStock: true, images: [], isActive: true, categoryId: null },
  ]);
  await seed(TENANT_B, 'Product', [
    { id: 'p-b1', name: 'B low', slug: 'b-low', sku: null, stock: 0, lowStockQty: 9, manageStock: true, images: [], isActive: true, categoryId: null },
  ]);
  await seed(TENANT_A, 'ProductCategory', [
    { id: 'pc-a1', productId: 'p-a1', categoryId: 'cat-a1' },
  ]);
  await seed(TENANT_A, 'ProductVariant', [
    { id: 'pv-a1', productId: 'p-a1', sku: 'SKU-A-M', stock: 1 },
  ]);
  await seed(TENANT_A, 'Order', [
    order('o-a1', {
      total: '1000.50', subtotal: '1000.50', statusId: 'st-delivered',
      customerId: 'cust-a1', revenueDate: W('2026-12-12'),
      timeline: [{ status: 'Delivered', timestamp: '2026-12-12T10:00:00.000Z' }],
      trackingSessionId: 'tok-a1',
    }),
    order('o-a2', { total: '200.00', createdAt: W('2026-12-11'), updatedAt: W('2026-12-11') }),
    order('o-a3', { kind: 'RETURN', total: '9999.00', statusId: 'st-delivered' }),
    order('o-a4', { total: '8888.00', trashedAt: W('2026-12-11') }),
  ]);
  await seed(TENANT_B, 'Order', [
    order('o-b1', { total: '77777.00', statusId: 'st-b-pending' }),
  ]);
  await seed(TENANT_A, 'OrderItem', [
    { id: 'oi-a1', orderId: 'o-a1', productId: 'p-a1', variantId: null, price: '500.25', quantity: 2, costSnapshot: '300.00', costType: 'actual', isManual: false, manualName: null, addonAmount: null, addonCostAmount: null, sourceWarehouseId: null },
    { id: 'oi-a2', orderId: 'o-a2', productId: 'p-a2', variantId: null, price: '200.00', quantity: 1, costSnapshot: null, costType: null, isManual: false, manualName: null, addonAmount: null, addonCostAmount: null, sourceWarehouseId: null },
  ]);
  await seed(TENANT_B, 'OrderItem', [
    { id: 'oi-b1', orderId: 'o-b1', productId: 'p-b1', variantId: null, price: '77777.00', quantity: 99, costSnapshot: null, costType: null, isManual: false, manualName: null, addonAmount: null, addonCostAmount: null, sourceWarehouseId: null },
  ]);
  await seed(TENANT_A, 'Payment', [
    payment('pay-a1', { amount: '600.25' }),
    payment('pay-a2', { orderId: 'o-a2', amount: '50.00', status: 'PENDING', gatewayCode: 'cash' }),
    payment('pay-a3', { orderId: 'o-a3', amount: '9999.00' }),
  ]);
  await seed(TENANT_B, 'Payment', [
    payment('pay-b1', { orderId: 'o-b1', amount: '77777.00' }),
  ]);
  await seed(TENANT_A, 'Refund', [
    { id: 'rf-a1', orderId: 'o-a1', amount: '25.50', reason: null, status: 'pending', processedBy: null, processedAt: null, notes: null, method: null, exchangeOrderId: null, sourcePaymentId: null, createdAt: W('2026-12-12'), updatedAt: W('2026-12-12') },
  ]);
  await seed(TENANT_A, 'Dispatch', [
    { id: 'd-a1', orderId: 'o-a1', pickedUpAt: W('2026-12-11'), deliveredAt: W('2026-12-12') },
  ]);
  await seed(TENANT_A, 'PageView', [{ id: 'pv-a1', timestamp: W('2026-12-10') }]);
  await seed(TENANT_A, 'Return', [
    { id: 'rt-a1', orderId: 'o-a1', status: 'RECEIVED', receivedAt: W('2026-12-13'), stockReconciledAt: null, items: [] },
  ]);
  await seed(TENANT_A, 'expense_categories', [
    { id: 'ec-a1', name: 'ভাড়া', slug: 'rent', expenseKind: 'operating' },
  ]);
  await seed(TENANT_B, 'expense_categories', [
    { id: 'ec-b1', name: 'B cat', slug: 'b', expenseKind: 'operating' },
  ]);
  await seed(TENANT_A, 'Expense', [
    { id: 'ex-a1', description: 'Office rent', categoryId: 'ec-a1', amount: '250.75', taxAmount: '0.00', expenseDate: W('2026-12-05'), referenceNo: null, sourceType: null },
  ]);
  await seed(TENANT_B, 'Expense', [
    { id: 'ex-b1', description: 'B rent', categoryId: 'ec-b1', amount: '55555.00', taxAmount: '0.00', expenseDate: W('2026-12-05'), referenceNo: null, sourceType: null },
  ]);
  await seed(TENANT_A, 'MarketingConnection', [
    { id: 'conn-a1', platformId: 'mp-meta' },
  ]);
  await seed(TENANT_A, 'AdAccount', [
    { id: 'aa-a1', connectionId: 'conn-a1', name: 'Main', currency: 'BDT' },
  ]);
  await seed(TENANT_A, 'MarketingCampaign', [
    { id: 'mcamp-a1', adAccountId: 'aa-a1', name: 'Eid', status: 'ACTIVE' },
  ]);
  await seed(TENANT_A, 'MarketingConsumption', [
    { id: 'mcons-a1', campaignId: 'mcamp-a1', calculatedCost: '120.00', spendDate: W('2026-12-06'), source: 'meta', allocatedAt: W('2026-12-07') },
    { id: 'mcons-a2', campaignId: null, calculatedCost: '30.00', spendDate: null, source: 'meta', allocatedAt: W('2026-12-07') },
  ]);
  await seed(TENANT_B, 'MarketingConsumption', [
    { id: 'mcons-b1', campaignId: null, calculatedCost: '44444.00', spendDate: null, source: 'meta', allocatedAt: W('2026-12-07') },
  ]);
  await seed(TENANT_A, 'MarketingCostAllocation', [
    { id: 'mca-a1', orderId: 'o-a1', campaignId: 'mcamp-a1', allocatedCost: '80.00', calculatedAt: W('2026-12-12') },
  ]);
  await seed(TENANT_A, 'OrderAttribution', [
    { id: 'oa-a1', orderId: 'o-a1', campaignId: 'mcamp-a1' },
  ]);
  await seed(TENANT_A, 'MarketingSession', [
    { id: 'ms-a1', sessionToken: 'tok-a1', utmSource: 'facebook' },
  ]);
  await seed(TENANT_A, 'MarketingCampaignInsight', [
    { id: 'ins-a1', campaignId: 'mcamp-a1', date: W('2026-12-06'), spend: '120.00', impressions: 1000, clicks: 50, purchases: 2, purchaseValue: '1000.50' },
  ]);
  await seed(TENANT_A, 'CostingLot', [
    { id: 'lot-a1', quantity: 10, unitCost: '300.00', receivedAt: W('2026-12-01'), productId: 'p-a1', variantId: null, warehouseId: 'wh-a1' },
  ]);
  await seed(TENANT_A, 'CostingLotConsumption', [
    { id: 'clc-a1', costingLotId: 'lot-a1', quantity: 2, createdAt: W('2026-12-10') },
  ]);
  await seed(TENANT_A, 'CostingLotRestoration', [
    { id: 'clr-a1', consumptionId: 'clc-a1', quantity: 1, createdAt: W('2026-12-13') },
  ]);
  await seed(TENANT_A, 'PhysicalInventoryLedger', [
    { id: 'pil-a1', productId: 'p-a1', variantId: null, warehouseId: 'wh-a1', quantity: 2, direction: 'OUT', stockBefore: 3, stockAfter: 1, type: 'sale', reason: null, createdAt: W('2026-12-10') },
  ]);
  await seed(TENANT_A, 'ManagedStockLedger', [
    { id: 'msl-a1', productId: 'p-a1', variantId: null, quantity: 2, direction: 'OUT', stockBefore: 3, stockAfter: 1, type: 'SALE', reason: null, performedAt: W('2026-12-10') },
  ]);
  await seed(TENANT_A, 'CourierSettlementInvoice', [
    { id: 'csi-a1', state: 'FINALIZED' },
  ]);
  await seed(TENANT_A, 'CourierSettlementRow', [
    { id: 'csr-a1', invoiceId: 'csi-a1', orderId: 'o-a1', rowClass: 'DATA', supersededByRowId: null, effectiveCollected: '1000.50', effectiveCharges: '60.00', effectiveNet: '940.50' },
  ]);
  const rollup: Record<string, unknown> = {
    id: 'adr-a1', date: '2026-12-12 00:00:00', status: 'Delivered',
    channel: 'facebook', createdAt: W('2026-12-13'), updatedAt: W('2026-12-13'),
  };
  for (const [c, ty] of TABLES.AnalyticsDailyRollup) {
    if (!(c in rollup)) rollup[c] = ty === I ? 1 : '10.00';
  }
  rollup.grossSales = '1000.50';
  await seed(TENANT_A, 'AnalyticsDailyRollup', [rollup]);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet12a] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(schemaSql());
  } finally {
    await owner.end();
  }
  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  dash = new DashboardDrizzleRepository(db);
  ba = new BusinessAnalyticsDrizzleRepository(db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await db?.onModuleDestroy();
  await oldPool?.end();
  await golden?.stop();
}, 60_000);

const START = new Date('2026-12-01T00:00:00.000Z');
const END = new Date('2026-12-31T23:59:59.000Z');

describe('dashboard.reads golden', () => {
  it('stats: SALE/non-trashed only, B invisible', async () => {
    const r = await dash.stats(TENANT_A, null, null);
    expect(r.totalOrders).toBe(2);
    expect(r.revenueAgg._sum.amount?.toString()).toBe('600.25');
    expect(r.totalCustomers).toBe(1);
    expect(r.totalProducts).toBe(2);
    expect(r.recentOrders.map((o) => o.id)).toEqual(['o-a2', 'o-a1']);
    expect(r.recentOrders[1].status.name).toBe('Delivered');
    expect(r.recentOrders[1]._count.items).toBe(1);
    const b = await dash.stats(TENANT_B, null, null);
    expect(b.totalOrders).toBe(1);
    expect(b.revenueAgg._sum.amount?.toString()).toBe('77777');
  });

  it('lowStock zero-diff vs live predicate-less raw under GUC', async () => {
    const got = await dash.lowStock(TENANT_A);
    const oldCount = await oldQuery(
      TENANT_A,
      `SELECT COUNT(*)::int AS count FROM "Product" WHERE "manageStock" = true AND "stock" <= COALESCE("lowStockQty", 0)`,
    );
    const oldRows = await oldQuery(
      TENANT_A,
      `SELECT id, name, slug, sku, stock, "lowStockQty", images::text AS images
       FROM "Product"
       WHERE "manageStock" = true AND "stock" <= COALESCE("lowStockQty", 0)
       ORDER BY "stock" ASC LIMIT 20`,
    );
    assertZeroDiff('lowStock count', oldCount, got.countResult);
    assertZeroDiff('lowStock rows', oldRows, got.rows);
    expect(got.rows.map((r) => r.id)).toEqual(['p-a1']);
  });

  it('topProducts + revenueByMethod tenant-scoped', async () => {
    const top = await dash.topProducts(TENANT_A, null, null, 10);
    // o-a3 RETURN items none; o-a1 qty2 beats o-a2 qty1; B qty99 absent.
    expect(top.map((r) => [r.id, r.quantity])).toEqual([
      ['p-a1', 2],
      ['p-a2', 1],
    ]);
    const rev = await dash.revenueByMethod(TENANT_A, null, null);
    expect(rev).toEqual([{ method: 'bkash', revenue: '600.25' }]);
  });

  it('operationalKpis lifecycle: timeline+dispatch dedup, B absent', async () => {
    const r = await dash.operationalKpis(TENANT_A, START, END);
    expect(r.newOrders).toBe(2);
    expect(r.pendingPayments).toBe(1);
    expect(r.pendingRefunds).toBe(1);
    expect(r.revenueAgg._sum.amount?.toString()).toBe('600.25');
    const delivered = r.statusEventRows.find((e) => e.status === 'Delivered');
    expect(delivered?.orders).toBe(1);
    const shipping = r.statusEventRows.find((e) => e.status === 'Shipping');
    expect(shipping?.orders).toBe(1);
  });

  it('pendingRefunds full shape + Decimal; pipeline cohort', async () => {
    const refunds = await dash.pendingRefunds(TENANT_A);
    expect(refunds).toHaveLength(1);
    expect(refunds[0].amount.toString()).toBe('25.5');
    expect(refunds[0].order).toEqual({ displayId: 'o-a1' });
    expect(refunds[0].tenantId).toBe(TENANT_A);
    const pipe = await dash.pipelineKpis(TENANT_A, START, END);
    expect(pipe.newOrders).toBe(2);
    expect(pipe.cohortGroups).toEqual(
      expect.arrayContaining([
        { statusId: 'st-pending', _count: 1 },
        { statusId: 'st-delivered', _count: 1 },
      ]),
    );
  });
});

describe('business-analytics.reads golden', () => {
  it('orders cohort translator + nested grouping + isolation', async () => {
    const rows = await ba.orders(
      TENANT_A,
      {
        trashedAt: null,
        kind: 'SALE',
        AND: [
          {
            OR: [
              { revenueDate: { gte: START, lte: END } },
              { revenueDate: null, status: { name: 'Pending' } },
            ],
          },
        ],
      },
      {
        scalars: ['id', 'total', 'timeline'],
        statusName: true,
        items: {
          fields: ['id', 'productId', 'price', 'quantity'],
          productCategories: 'ids',
        },
        payments: ['amount', 'status', 'gatewayCode', 'createdAt'],
        refunds: ['id', 'amount', 'status', 'processedAt', 'createdAt'],
        dispatches: true,
        returns: ['RECEIVED'],
        attributionSlug: true,
      },
    );
    expect(rows.map((r) => r.id).sort()).toEqual(['o-a1', 'o-a2']);
    const a1 = rows.find((r) => r.id === 'o-a1');
    expect(a1.total.toString()).toBe('1000.5');
    expect(a1.items[0].product).toEqual({
      categoryId: 'cat-a1',
      productCategories: [{ categoryId: 'cat-a1' }],
    });
    expect(a1.payments[0].amount.toString()).toBe('600.25');
    expect(a1.refunds[0].amount.toString()).toBe('25.5');
    expect(a1.dispatches).toHaveLength(1);
    expect(a1.returns[0].status).toBe('RECEIVED');
    expect(a1.orderAttribution.campaign.adAccount.connection.platform.slug).toBe(
      'meta',
    );
    const b = await ba.orders(
      TENANT_B,
      { trashedAt: null, kind: 'SALE' },
      { scalars: ['id'] },
    );
    expect(b.map((r) => r.id)).toEqual(['o-b1']);
  });

  it('paymentsCash revenue predicate + orderPart', async () => {
    const rows = await ba.paymentsCash(TENANT_A, {
      status: 'PAID',
      createdAt: { gte: START, lte: END },
      order: { trashedAt: null, kind: 'SALE' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].amount.toString()).toBe('600.25');
    expect(rows[0].gatewayCode).toBe('bkash');
  });

  it('expenses: rows/list isolation (B 55555 absent)', async () => {
    const rows = await ba.expenseRows(
      TENANT_A,
      { expenseDate: { gte: START, lte: END } },
      'summary',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].amount.toString()).toBe('250.75');
    expect(rows[0].category.name).toBe('ভাড়া');
    const list = await ba.expenseList(
      TENANT_A,
      { expenseDate: { gte: START, lte: END } },
      'expenseDate',
      'desc',
      0,
      20,
    );
    expect(list.total).toBe(1);
    expect(list.rows[0].description).toBe('Office rent');
  });

  it('marketing: consumptions/allocations/campaigns/insights', async () => {
    const dated = await ba.consumptionsDated(TENANT_A, START, END, true);
    expect(dated).toHaveLength(1);
    expect(dated[0].calculatedCost.toString()).toBe('120');
    const undated = await ba.consumptionUndatedAggregate(TENANT_A);
    expect(undated._count).toBe(1);
    expect(undated._sum.calculatedCost?.toString()).toBe('30');
    const allocs = await ba.allocationsInRange(TENANT_A, START, END);
    expect(allocs).toHaveLength(1);
    expect(allocs[0].allocatedCost.toString()).toBe('80');
    expect(allocs[0].campaign.name).toBe('Eid');
    expect(allocs[0].order.dispatches).toHaveLength(1);
    const campaigns = await ba.campaignsByIds(TENANT_A, ['mcamp-a1']);
    expect(campaigns[0].adAccount.connection.platform.slug).toBe('meta');
    const insights = await ba.insights(TENANT_A, 'campaign', START, END);
    expect(insights[0].spend.toString()).toBe('120');
    const lookup = await ba.marketingSourceLookup(TENANT_A, 'meta');
    expect(lookup.attributed).toEqual([{ orderId: 'o-a1' }]);
    const unattributed = await ba.unattributedOrderIds(TENANT_A);
    expect(unattributed.map((r) => r.id)).not.toContain('o-a1');
  });

  it('inventory: lots nested, ledgers, productInfo', async () => {
    const lots = await ba.costingLots(TENANT_A, {
      receivedAt: { lte: END },
    });
    expect(lots).toHaveLength(1);
    expect(lots[0].unitCost.toString()).toBe('300');
    expect(lots[0].consumptions[0].restorations[0].quantity).toBe(1);
    const ledgers = await ba.stockLedgers(TENANT_A, {
      variantSet: false,
      start: START,
      end: END,
      detail: true,
    });
    expect(ledgers.physical[0].stockAfter).toBe(1);
    expect(ledgers.managed[0].type).toBe('SALE');
    const info = await ba.productInfo(TENANT_A, ['p-a1']);
    expect(info[0].managedStockQuantity).toBe(1);
    expect(info[0].variants[0].sku).toBe('SKU-A-M');
  });

  it('settlement rows + rollup read', async () => {
    const rows = await ba.settlementRows(TENANT_A, ['o-a1'], ['FINALIZED']);
    expect(rows).toHaveLength(1);
    expect(rows[0].effectiveNet.toString()).toBe('940.5');
    expect(rows[0].order.total.toString()).toBe('1000.5');
    expect(rows[0].order.payments).toHaveLength(1);
    const rollups = await ba.dailyRollups(TENANT_A, START, END);
    expect(rollups).toHaveLength(1);
    expect(rollups[0].grossSales.toString()).toBe('1000.5');
    expect(rollups[0].recognisedOrders).toBe(1);
    const dates = await ba.rollupDates(TENANT_A, START, END);
    expect(dates).toHaveLength(1);
  });
});
