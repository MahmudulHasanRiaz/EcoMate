import { Prisma } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { InventoryDrizzleRepository } from '../../src/inventory/inventory-drizzle.repository';
import { PurchasesDrizzleRepository } from '../../src/purchases/purchases-drizzle.repository';
import { ReturnsDrizzleRepository } from '../../src/returns/returns-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet16-B (DEC-22): owed proof for
 * packet15-G dual-path reads — inventory.logs/listTransferRequests,
 * purchases.findAll/findOne/getGrns/getGrn, returns.list/get — on
 * embedded PG. New path = repositories on withTenant (tenant_id=$1 +
 * FORCE RLS, read-only). Old-shape = hand-built Prisma include shape.
 * Tenant B holds trap rows (same sku/referenceNo/displayId/search
 * terms, GRN/event/item rows pointing at A's purchase/order ids);
 * tenant A rows also reference B-only ids (supplier/product/variant/
 * warehouse/user/order/refund) which must resolve to null, never leak.
 * FKs omitted so cross-tenant references can exist.
 * Traps: exact Decimal money (0.00, -123.45, 9999999999.99, NULL vs
 * 0.00), zero/negative stock quantities, SQL-NULL vs JSON-null,
 * createdAt ties -> id tiebreakers, nested id-ASC pins, ILIKE literal
 * % _ \ , Bangla text, events take-100, return date-range wall-time.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const W = (d: string) => `${d} 10:00:00`;
const D = (d: string) => new Date(`${d}T10:00:00.000Z`);
const dec = (s: string) => new Prisma.Decimal(s);
const json = (v: unknown) => JSON.parse(JSON.stringify(v));
const T = 'TEXT';
const I = 'INTEGER';
const B = 'BOOLEAN';
const TS = 'TIMESTAMP(3)';
const J = 'JSONB';
const N10 = 'NUMERIC(10,2)';
const N12 = 'NUMERIC(12,2)';
const N14 = 'NUMERIC(14,2)';

const TABLES: Record<string, [string, string][]> = {
  Warehouse: [['name', T], ['type', T]],
  UserProfile: [['firstName', T], ['lastName', T], ['email', T]],
  Attribute: [['name', T]],
  AttributeValue: [
    ['value', T], ['hexCode', T], ['image', T], ['attributeId', T],
    ['sortOrder', I],
  ],
  ProductVariantAttributeValue: [['variantId', T], ['attributeValueId', T]],
  Product: [
    ['name', T], ['slug', T], ['type', T], ['description', T],
    ['shortDesc', T], ['basePrice', N10], ['salePrice', N10],
    ['effectivePrice', N10], ['sku', T], ['stock', I], ['lowStockQty', I],
    ['weightGram', I], ['customizations', J], ['availabilityMode', T],
    ['standardCost', N10], ['categoryId', T], ['tags', J], ['images', J],
    ['seoMeta', J], ['isFeatured', B], ['isActive', B], ['status', T],
    ['manageStock', B], ['syncManagedStock', B], ['createdAt', TS],
    ['updatedAt', TS], ['brandId', T], ['reservedStock', I],
    ['warehouseId', T], ['defaultBinLocationId', T], ['sizeChartId', T],
    ['videoUrl', T], ['detailRows', J], ['descriptionSections', J],
  ],
  ProductVariant: [
    ['productId', T], ['sku', T], ['sortOrder', I], ['price', N10],
    ['salePrice', N10], ['stock', I], ['standardCost', N10], ['image', T],
    ['images', J], ['isActive', B], ['createdAt', TS], ['updatedAt', TS],
    ['reservedStock', I], ['warehouseId', T], ['binLocationId', T],
  ],
  PhysicalInventoryLedger: [
    ['productId', T], ['variantId', T], ['warehouseId', T], ['quantity', I],
    ['direction', T], ['stockBefore', I], ['stockAfter', I],
    ['reservedBefore', I], ['reservedAfter', I], ['type', T], ['reason', T],
    ['performedBy', T], ['unitCost', N12], ['createdAt', TS],
  ],
  StockTransfer: [
    ['idempotencyKey', T], ['sourceWarehouseId', T], ['destWarehouseId', T],
    ['status', T], ['notes', T], ['performedBy', T], ['requestedBy', T],
    ['orderId', T], ['createdAt', TS], ['completedAt', TS],
  ],
  StockTransferItem: [
    ['transferId', T], ['productId', T], ['variantId', T], ['quantity', I],
    ['createdAt', TS],
  ],
  Supplier: [
    ['name', T], ['slug', T], ['contactPerson', T], ['email', T],
    ['phone', T], ['address', T], ['city', T], ['country', T], ['taxId', T],
    ['paymentTerms', T], ['notes', T], ['isActive', B], ['createdAt', TS],
    ['updatedAt', TS], ['totalPurchases', N14], ['totalPaid', N14],
    ['balance', N14],
  ],
  Purchase: [
    ['supplierId', T], ['referenceNo', T], ['orderDate', TS],
    ['expectedDate', TS], ['status', T], ['subtotal', N12],
    ['taxAmount', N12], ['discount', N12], ['total', N12],
    ['paidAmount', N12], ['notes', T], ['createdBy', T], ['createdAt', TS],
    ['updatedAt', TS],
  ],
  PurchaseItem: [
    ['purchaseId', T], ['productId', T], ['variantId', T], ['description', T],
    ['quantity', I], ['unitPrice', N10], ['totalPrice', N12],
    ['totalBill', N14], ['receivedQty', I], ['shortClosedQty', I],
    ['shortCloseReason', T],
  ],
  GoodsReceiptNote: [
    ['grnNumber', T], ['purchaseId', T], ['warehouseId', T],
    ['receivedBy', T], ['receivedAt', TS], ['status', T], ['notes', T],
    ['createdAt', TS], ['clientKey', T],
  ],
  GoodsReceiptNoteItem: [
    ['grnId', T], ['purchaseItemId', T], ['productId', T], ['variantId', T],
    ['expectedQty', I], ['receivedQty', I], ['acceptedQty', I],
    ['rejectedQty', I], ['unitCost', N12], ['totalCost', N14],
    ['damageResponsibility', T], ['freeOfCharge', B], ['lineWarehouseId', T],
  ],
  CostingLot: [
    ['purchaseId', T], ['grnId', T], ['productId', T], ['variantId', T],
    ['warehouseId', T], ['lotNumber', T], ['unitCost', N12],
    ['totalCost', N14], ['quantity', I], ['remainingQty', I],
    ['receivedAt', TS], ['createdAt', TS], ['transferId', T],
    ['sourceConsumptionId', T],
  ],
  PurchaseEvent: [
    ['purchaseId', T], ['type', T], ['message', T], ['data', J],
    ['performedBy', T], ['createdAt', TS],
  ],
  CustomerProfile: [['name', T], ['email', T], ['phone', T]],
  Order: [
    ['displayId', T], ['kind', T], ['createdAt', TS], ['customerId', T],
    ['customerFirstName', T], ['customerLastName', T], ['guestName', T],
    ['customerPhone', T], ['guestPhone', T], ['secondaryPhone', T],
  ],
  OrderItem: [
    ['orderId', T], ['productId', T], ['variantId', T], ['quantity', I],
    ['price', N10],
  ],
  Refund: [
    ['orderId', T], ['amount', N10], ['reason', T], ['status', T],
    ['processedBy', T], ['processedAt', TS], ['notes', T], ['method', T],
    ['exchangeOrderId', T], ['sourcePaymentId', T], ['createdAt', TS],
    ['updatedAt', TS],
  ],
  Return: [
    ['orderId', T], ['displayId', T], ['type', T], ['status', T],
    ['items', J], ['reason', T], ['source', T], ['courier', T],
    ['createdBy', T], ['courierReturnId', T], ['courierStatus', T],
    ['stockReconciled', B], ['stockReconciledAt', TS], ['receivedAt', TS],
    ['receivedById', T], ['refundId', T], ['exchangeOrderId', T],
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
let inventory: InventoryDrizzleRepository;
let purchases: PurchasesDrizzleRepository;
let returns: ReturnsDrizzleRepository;

function serviceConfig(connectionString: string): DatabaseConfig {
  return {
    enabled: true, connectionString, poolMax: 4,
    idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet16b',
  };
}

const JSON_COLS = new Set([
  'customizations', 'tags', 'images', 'seoMeta', 'detailRows',
  'descriptionSections', 'data', 'items',
]);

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

// ---- shared expected Prisma shapes (tenant A) ----
const productA1 = {
  tenantId: TENANT_A, id: 'prod-a1', name: 'পাঞ্জাবি', slug: 'panjabi',
  type: 'variable', description: null, shortDesc: 'ঈদ কালেকশন',
  basePrice: dec('1500.00'), salePrice: null, effectivePrice: dec('1500.00'),
  sku: 'PANJ-001', managedStockQuantity: 0, lowStockQty: null,
  weightGram: 0, customizations: null, availabilityMode: 'MANAGED_STOCK',
  standardCost: dec('900.50'), categoryId: null, tags: ['ঈদ'],
  images: ['a.jpg'], seoMeta: {}, isFeatured: false, isActive: true,
  status: 'active', manageStock: true, syncManagedStock: false,
  createdAt: D('2026-12-01'), updatedAt: D('2026-12-02'), brandId: null,
  reservedStock: 0, warehouseId: 'wh-a1', defaultBinLocationId: null,
  sizeChartId: null, videoUrl: null, detailRows: null,
  descriptionSections: [{ title: 'বিবরণ' }],
};
const productA2 = {
  ...productA1, id: 'prod-a2', name: 'কাপড়', slug: 'kapor', type: 'simple',
  shortDesc: null, basePrice: dec('0.00'), salePrice: dec('0.00'),
  effectivePrice: dec('0.00'), sku: null, managedStockQuantity: 7,
  weightGram: null, standardCost: null, tags: null, images: null,
  seoMeta: null, descriptionSections: null, warehouseId: null,
};
const variantA1 = {
  tenantId: TENANT_A, id: 'var-a1', productId: 'prod-a1', sku: 'PANJ-001-M',
  sortOrder: 1, price: dec('1600.00'), salePrice: null,
  managedStockQuantity: 12, standardCost: dec('950.25'), image: null,
  images: ['v.jpg'], isActive: true, createdAt: D('2026-12-01'),
  updatedAt: D('2026-12-01'), reservedStock: 2, warehouseId: 'wh-a1',
  binLocationId: 'bin-1',
};
const variantA2 = {
  ...variantA1, id: 'var-a2', sku: 'PANJ-001-L', sortOrder: 2, price: null,
  salePrice: dec('0.00'), managedStockQuantity: 0, standardCost: null,
  image: 'x.jpg', images: null, reservedStock: 0, warehouseId: null,
  binLocationId: null,
};
const supplierA1 = {
  tenantId: TENANT_A, id: 'sup-a1', name: 'সরবরাহকারী %_\\', slug: 'sup-a',
  contactPerson: null, email: 'sup@example.com', phone: null, address: null,
  city: 'ঢাকা', country: 'Bangladesh', taxId: null, paymentTerms: 'NET30',
  notes: null, isActive: true, createdAt: D('2026-12-01'),
  updatedAt: D('2026-12-01'), totalPurchases: dec('12345.60'),
  totalPaid: dec('0.00'), balance: dec('-123.45'),
};
const userA1 = {
  id: 'user-a1', firstName: 'আরিফ', lastName: 'হোসেন',
  email: 'arif@example.com',
};

function productSeed(p: typeof productA1): Record<string, unknown> {
  const { tenantId: _t, managedStockQuantity, basePrice, salePrice,
    effectivePrice, standardCost, createdAt, updatedAt, ...rest } = p;
  return {
    ...rest, stock: managedStockQuantity,
    basePrice: basePrice.toFixed(2),
    salePrice: salePrice?.toFixed(2) ?? null,
    effectivePrice: effectivePrice.toFixed(2),
    standardCost: standardCost?.toFixed(2) ?? null,
    createdAt: W('2026-12-01'), updatedAt: W('2026-12-02'),
  };
}
function variantSeed(v: typeof variantA1): Record<string, unknown> {
  const { tenantId: _t, managedStockQuantity, price, salePrice,
    standardCost, createdAt: _c, updatedAt: _u, ...rest } = v;
  return {
    ...rest, stock: managedStockQuantity,
    price: price?.toFixed(2) ?? null,
    salePrice: salePrice?.toFixed(2) ?? null,
    standardCost: standardCost?.toFixed(2) ?? null,
    createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
  };
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet16b] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(schemaSql());
  } finally {
    await owner.end().catch(() => undefined);
  }
  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  inventory = new InventoryDrizzleRepository(db);
  purchases = new PurchasesDrizzleRepository(db);
  returns = new ReturnsDrizzleRepository(db);

  await seed(TENANT_A, 'Warehouse', [
    { id: 'wh-a1', name: 'ঢাকা গুদাম', type: 'main' },
    { id: 'wh-a2', name: 'শোরুম', type: 'showroom' },
  ]);
  await seed(TENANT_B, 'Warehouse', [
    { id: 'wh-b1', name: 'B-SECRET-WH', type: 'storage' },
  ]);
  await seed(TENANT_A, 'UserProfile', [userA1]);
  await seed(TENANT_B, 'UserProfile', [{
    id: 'user-b1', firstName: 'B-SECRET', lastName: 'User',
    email: 'arif@example.com',
  }]);
  await seed(TENANT_A, 'Attribute', [
    { id: 'attr-a1', name: 'রঙ' }, { id: 'attr-a2', name: 'সাইজ' },
  ]);
  await seed(TENANT_A, 'AttributeValue', [
    { id: 'av-a1', value: 'লাল', hexCode: '#ff0000', image: null, attributeId: 'attr-a1', sortOrder: 1 },
    { id: 'av-a2', value: 'XL', hexCode: null, image: null, attributeId: 'attr-a2', sortOrder: 0 },
  ]);
  await seed(TENANT_B, 'Attribute', [{ id: 'attr-b1', name: 'B-SECRET-ATTR' }]);
  await seed(TENANT_B, 'AttributeValue', [
    { id: 'av-b1', value: 'B-SECRET-VAL', hexCode: null, image: null, attributeId: 'attr-b1', sortOrder: 0 },
  ]);
  await seed(TENANT_A, 'Product', [productSeed(productA1), productSeed(productA2)]);
  await seed(TENANT_B, 'Product', [{
    ...productSeed(productA1), id: 'prod-b1', name: 'B-SECRET-PRODUCT',
    images: ['b.jpg'],
  }]);
  await seed(TENANT_A, 'ProductVariant', [variantSeed(variantA1), variantSeed(variantA2)]);
  await seed(TENANT_B, 'ProductVariant', [{
    ...variantSeed(variantA1), id: 'var-b1', productId: 'prod-b1',
  }]);
  // pv rows seeded reverse; nested order must pin pv.id ASC.
  await seed(TENANT_A, 'ProductVariantAttributeValue', [
    { id: 'pv-a2', variantId: 'var-a1', attributeValueId: 'av-a2' },
    { id: 'pv-a1', variantId: 'var-a1', attributeValueId: 'av-a1' },
  ]);
  await seed(TENANT_B, 'ProductVariantAttributeValue', [
    { id: 'pv-b1', variantId: 'var-a1', attributeValueId: 'av-b1' },
  ]);

  // ---- inventory ledgers ----
  const ledger = (id: string, over: Record<string, unknown> = {}) => ({
    id, productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1',
    quantity: 5, direction: 'OUT', stockBefore: 17, stockAfter: 12,
    reservedBefore: 2, reservedAfter: 2, type: 'TRANSFER_OUT',
    reason: 'স্থানান্তর %_\\', performedBy: null, unitCost: '950.25',
    createdAt: W('2026-12-03'), ...over,
  });
  await seed(TENANT_A, 'PhysicalInventoryLedger', [
    ledger('log-a2'),
    ledger('log-a1', {
      variantId: null, warehouseId: 'wh-a2', quantity: 0, direction: 'IN',
      stockBefore: 12, stockAfter: 12, reservedBefore: null,
      reservedAfter: null, type: 'adjustment', reason: null,
      performedBy: 'user-a1', unitCost: null,
    }),
    ledger('log-a3', {
      productId: 'prod-b1', variantId: 'var-b1', warehouseId: 'wh-b1',
      quantity: -3, direction: 'IN', stockBefore: 9, stockAfter: 6,
      reservedBefore: 0, reservedAfter: 0, type: 'CUSTOM_TYPE',
      reason: 'cross-tenant refs', unitCost: '0.00',
      createdAt: W('2026-12-02'),
    }),
    ledger('log-a4', {
      productId: 'prod-a2', variantId: 'var-a2', quantity: 2,
      direction: 'IN', stockBefore: 5, stockAfter: 7, type: 'RETURN',
      reason: 'ফেরত', unitCost: '9999999999.99', createdAt: W('2026-12-01'),
    }),
  ]);
  await seed(TENANT_B, 'PhysicalInventoryLedger', [
    ledger('log-b1', { productId: 'prod-b1', reason: 'B-SECRET-REASON' }),
  ]);

  // ---- stock transfers ----
  await seed(TENANT_A, 'StockTransfer', [
    {
      id: 'tr-a2', idempotencyKey: 'idem-a2', sourceWarehouseId: 'wh-a1',
      destWarehouseId: 'wh-a2', status: 'REQUESTED', notes: null,
      performedBy: null, requestedBy: 'user-a1', orderId: null,
      createdAt: W('2026-12-03'), completedAt: null,
    },
    {
      id: 'tr-a1', idempotencyKey: 'idem-a1', sourceWarehouseId: 'wh-b1',
      destWarehouseId: 'wh-a1', status: 'REJECTED', notes: 'বাতিল',
      performedBy: 'user-a1', requestedBy: 'user-b1', orderId: 'ord-a1',
      createdAt: W('2026-12-03'), completedAt: W('2026-12-04'),
    },
    {
      id: 'tr-a3', idempotencyKey: 'idem-a3', sourceWarehouseId: 'wh-a1',
      destWarehouseId: 'wh-a2', status: 'COMPLETED', notes: null,
      performedBy: null, requestedBy: null, orderId: null,
      createdAt: W('2026-12-04'), completedAt: W('2026-12-04'),
    },
  ]);
  await seed(TENANT_B, 'StockTransfer', [{
    id: 'tr-b1', idempotencyKey: 'idem-a2', sourceWarehouseId: 'wh-b1',
    destWarehouseId: 'wh-b1', status: 'REQUESTED', notes: 'B-SECRET',
    performedBy: null, requestedBy: 'user-b1', orderId: null,
    createdAt: W('2026-12-03'), completedAt: null,
  }]);
  await seed(TENANT_A, 'StockTransferItem', [
    { id: 'sti-a2', transferId: 'tr-a2', productId: 'prod-a1', variantId: 'var-a1', quantity: 3, createdAt: W('2026-12-02') },
    { id: 'sti-a1', transferId: 'tr-a2', productId: 'prod-a2', variantId: null, quantity: 0, createdAt: W('2026-12-02') },
    { id: 'sti-a3', transferId: 'tr-a2', productId: 'prod-b1', variantId: 'var-b1', quantity: 1, createdAt: W('2026-12-01') },
  ]);
  await seed(TENANT_B, 'StockTransferItem', [
    { id: 'sti-b1', transferId: 'tr-a2', productId: 'prod-b1', variantId: null, quantity: 99, createdAt: W('2026-12-01') },
  ]);

  // ---- purchases ----
  const { tenantId: _st, totalPurchases: _tp, totalPaid: _tpaid,
    balance: _bal, createdAt: _sc, updatedAt: _su, ...supplierRest } = supplierA1;
  await seed(TENANT_A, 'Supplier', [{
    ...supplierRest, totalPurchases: '12345.60', totalPaid: '0.00',
    balance: '-123.45', createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
  }]);
  await seed(TENANT_B, 'Supplier', [{
    ...supplierRest, id: 'sup-b1', name: 'B-SECRET-SUPPLIER',
    totalPurchases: '999.99', totalPaid: '999.99', balance: '0.00',
    createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
  }]);
  const purchase = (id: string, over: Record<string, unknown> = {}) => ({
    id, supplierId: 'sup-a1', referenceNo: 'PO-100%_\\',
    orderDate: W('2026-12-01'), expectedDate: null, status: 'ordered',
    subtotal: '10000.00', taxAmount: '0.00', discount: '0.10',
    total: '9999.90', paidAmount: '0.00', notes: null, createdBy: null,
    createdAt: W('2026-12-03'), updatedAt: W('2026-12-03'), ...over,
  });
  await seed(TENANT_A, 'Purchase', [
    purchase('pur-a2'),
    purchase('pur-a1', {
      supplierId: 'sup-b1', referenceNo: 'PO-200',
      expectedDate: W('2026-12-10'), status: 'draft', subtotal: '0.00',
      discount: '0.00', total: '0.00', notes: 'খসড়া', createdBy: 'user-a1',
    }),
    purchase('pur-a3', {
      referenceNo: 'PO-300', status: 'received',
      subtotal: '9999999999.99', total: '9999999999.99',
      paidAmount: '9999999999.99', createdAt: W('2026-12-02'),
      updatedAt: W('2026-12-02'),
    }),
  ]);
  await seed(TENANT_B, 'Purchase', [purchase('pur-b1')]);
  await seed(TENANT_A, 'PurchaseItem', [
    { id: 'pi-a2', purchaseId: 'pur-a2', productId: 'prod-a1', variantId: 'var-a1', description: null, quantity: 10, unitPrice: '950.25', totalPrice: '9502.50', totalBill: '9502.50', receivedQty: 0, shortClosedQty: 0, shortCloseReason: null },
    { id: 'pi-a1', purchaseId: 'pur-a2', productId: 'prod-a2', variantId: null, description: 'কাপড়', quantity: 0, unitPrice: '0.00', totalPrice: '0.00', totalBill: '0.00', receivedQty: 0, shortClosedQty: 2, shortCloseReason: 'কম এসেছে' },
    { id: 'pi-a3', purchaseId: 'pur-a1', productId: 'prod-b1', variantId: 'var-b1', description: null, quantity: 1, unitPrice: '10.10', totalPrice: '10.10', totalBill: '10.10', receivedQty: 1, shortClosedQty: 0, shortCloseReason: null },
    { id: 'pi-a4', purchaseId: 'pur-a3', productId: 'prod-a1', variantId: 'var-a2', description: null, quantity: 1, unitPrice: '0.00', totalPrice: '0.00', totalBill: '0.00', receivedQty: 1, shortClosedQty: 0, shortCloseReason: null },
  ]);
  await seed(TENANT_B, 'PurchaseItem', [
    { id: 'pi-b1', purchaseId: 'pur-a2', productId: 'prod-b1', variantId: null, description: 'B-SECRET', quantity: 99, unitPrice: '1.00', totalPrice: '99.00', totalBill: '99.00', receivedQty: 0, shortClosedQty: 0, shortCloseReason: null },
  ]);
  const grn = (id: string, over: Record<string, unknown> = {}) => ({
    id, grnNumber: `GRN-${id}`, purchaseId: 'pur-a2', warehouseId: 'wh-a1',
    receivedBy: 'user-a1', receivedAt: W('2026-12-04'), status: 'received',
    notes: null, createdAt: W('2026-12-04'), clientKey: 'ck-a2', ...over,
  });
  await seed(TENANT_A, 'GoodsReceiptNote', [
    grn('grn-a2'),
    grn('grn-a1', {
      warehouseId: 'wh-b1', receivedBy: null, status: 'draft',
      notes: 'খসড়া GRN', clientKey: null,
    }),
    grn('grn-a3', { purchaseId: 'pur-a3', warehouseId: 'wh-a2', clientKey: null }),
  ]);
  await seed(TENANT_B, 'GoodsReceiptNote', [grn('grn-b1')]);
  await seed(TENANT_A, 'GoodsReceiptNoteItem', [
    { id: 'gi-a1', grnId: 'grn-a2', purchaseItemId: 'pi-a2', productId: 'prod-a1', variantId: 'var-a1', expectedQty: 10, receivedQty: 9, acceptedQty: 8, rejectedQty: 1, unitCost: '950.25', totalCost: '7602.00', damageResponsibility: 'supplier', freeOfCharge: false, lineWarehouseId: 'wh-a1' },
    { id: 'gi-a2', grnId: 'grn-a2', purchaseItemId: null, productId: 'prod-a2', variantId: null, expectedQty: 0, receivedQty: 0, acceptedQty: 0, rejectedQty: 0, unitCost: '0.00', totalCost: '0.00', damageResponsibility: 'warehouse', freeOfCharge: true, lineWarehouseId: null },
  ]);
  await seed(TENANT_B, 'GoodsReceiptNoteItem', [
    { id: 'gi-b1', grnId: 'grn-a2', purchaseItemId: null, productId: 'prod-b1', variantId: null, expectedQty: 99, receivedQty: 99, acceptedQty: 99, rejectedQty: 0, unitCost: '1.00', totalCost: '99.00', damageResponsibility: 'supplier', freeOfCharge: false, lineWarehouseId: null },
  ]);
  await seed(TENANT_A, 'CostingLot', [
    { id: 'lot-a1', purchaseId: 'pur-a2', grnId: 'grn-a2', productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1', lotNumber: 'LOT-1', unitCost: '950.25', totalCost: '7602.00', quantity: 8, remainingQty: 0, receivedAt: W('2026-12-04'), createdAt: W('2026-12-04'), transferId: null, sourceConsumptionId: null },
    { id: 'lot-a2', purchaseId: 'pur-a2', grnId: null, productId: 'prod-a2', variantId: null, warehouseId: 'wh-a2', lotNumber: 'LOT-2', unitCost: '0.00', totalCost: '0.00', quantity: 0, remainingQty: 0, receivedAt: W('2026-12-04'), createdAt: W('2026-12-04'), transferId: 'tr-a2', sourceConsumptionId: 'cons-1' },
  ]);
  await seed(TENANT_B, 'CostingLot', [
    { id: 'lot-b1', purchaseId: 'pur-a2', grnId: 'grn-a2', productId: 'prod-b1', variantId: null, warehouseId: 'wh-b1', lotNumber: 'B-SECRET-LOT', unitCost: '1.00', totalCost: '99.00', quantity: 99, remainingQty: 99, receivedAt: W('2026-12-04'), createdAt: W('2026-12-04'), transferId: null, sourceConsumptionId: null },
  ]);
  await seed(TENANT_A, 'PurchaseEvent', [
    { id: 'ev-a2', purchaseId: 'pur-a2', type: 'received', message: 'GRN received', data: { qty: 8 }, performedBy: 'user-a1', createdAt: W('2026-12-04') },
    { id: 'ev-a1', purchaseId: 'pur-a2', type: 'created', message: 'তৈরি হয়েছে', data: null, performedBy: null, createdAt: W('2026-12-04') },
    { id: 'ev-a3', purchaseId: 'pur-a2', type: 'note', message: 'নোট', data: 'JSON_NULL_MARKER', performedBy: null, createdAt: W('2026-12-03') },
  ]);
  await db.withTenant(TENANT_A, async (tx) => {
    await tx.query(
      `UPDATE "PurchaseEvent" SET data = 'null'::jsonb WHERE id = $1`, ['ev-a3']);
  });
  await seed(TENANT_B, 'PurchaseEvent', [
    { id: 'ev-b1', purchaseId: 'pur-a2', type: 'received', message: 'B-SECRET', data: null, performedBy: null, createdAt: W('2026-12-04') },
  ]);
  // 105 events on pur-a3 for take-100 + id-DESC tie pin.
  await seed(TENANT_A, 'PurchaseEvent', Array.from({ length: 105 }, (_, i) => ({
    id: `ev-x${String(i + 1).padStart(3, '0')}`, purchaseId: 'pur-a3',
    type: 'tick', message: `tick ${i + 1}`, data: null, performedBy: null,
    createdAt: W('2026-12-04'),
  })));

  // ---- returns ----
  await seed(TENANT_A, 'CustomerProfile', [
    { id: 'cust-a1', name: 'করিম উদ্দিন', email: null, phone: '01711111111' },
  ]);
  await seed(TENANT_B, 'CustomerProfile', [
    { id: 'cust-b1', name: 'B-SECRET-CUSTOMER', email: 'b@example.com', phone: '01999999999' },
  ]);
  const order = (id: string, over: Record<string, unknown> = {}) => ({
    id, displayId: 'ORD-100', kind: 'SALE', createdAt: W('2026-12-01'),
    customerId: 'cust-a1', customerFirstName: 'করিম',
    customerLastName: 'উদ্দিন', guestName: null,
    customerPhone: '01711111111', guestPhone: null, secondaryPhone: null,
    ...over,
  });
  await seed(TENANT_A, 'Order', [
    order('ord-a1'),
    order('ord-a2', {
      displayId: 'ORD-200', kind: 'EXCHANGE', customerId: null,
      customerFirstName: null, customerLastName: null, guestName: 'অতিথি',
      customerPhone: null, guestPhone: '01822222222',
      secondaryPhone: '01633333333',
    }),
  ]);
  await seed(TENANT_B, 'Order', [
    order('ord-b1', { customerId: 'cust-b1', customerFirstName: 'B-SECRET' }),
  ]);
  await seed(TENANT_A, 'OrderItem', [
    { id: 'oi-a2', orderId: 'ord-a1', productId: 'prod-a1', variantId: 'var-a1', quantity: 2, price: '1600.00' },
    { id: 'oi-a1', orderId: 'ord-a1', productId: 'prod-a2', variantId: null, quantity: 1, price: '0.00' },
    { id: 'oi-a3', orderId: 'ord-a2', productId: 'prod-b1', variantId: 'var-b1', quantity: 1, price: '10.10' },
  ]);
  await seed(TENANT_B, 'OrderItem', [
    { id: 'oi-b1', orderId: 'ord-a1', productId: 'prod-b1', variantId: null, quantity: 99, price: '999.99' },
  ]);
  await seed(TENANT_A, 'Refund', [{
    id: 'ref-a1', orderId: 'ord-a1', amount: '3200.00', reason: 'ফেরত',
    status: 'processed', processedBy: 'user-a1', processedAt: W('2026-12-05'),
    notes: null, method: 'bkash', exchangeOrderId: 'ord-a2',
    sourcePaymentId: 'pay-1', createdAt: W('2026-12-05'),
    updatedAt: W('2026-12-05'),
  }]);
  await seed(TENANT_B, 'Refund', [{
    id: 'ref-b1', orderId: 'ord-a1', amount: '9999.99', reason: 'B-SECRET',
    status: 'processed', processedBy: null, processedAt: null, notes: null,
    method: null, exchangeOrderId: null, sourcePaymentId: null,
    createdAt: W('2026-12-05'), updatedAt: W('2026-12-05'),
  }]);
  const ret = (id: string, over: Record<string, unknown> = {}) => ({
    id, orderId: 'ord-a1', displayId: 'RTN-100%_\\', type: 'PARTIAL',
    status: 'RECEIVED', items: [{ productId: 'prod-a1', quantity: 1 }],
    reason: 'সাইজ মিলেনি', source: 'STAFF', courier: null,
    createdBy: 'user-a1', courierReturnId: null, courierStatus: null,
    stockReconciled: false, stockReconciledAt: null,
    receivedAt: W('2026-12-05'), receivedById: 'user-a1',
    refundId: 'ref-a1', exchangeOrderId: 'ord-a2',
    createdAt: W('2026-12-05'), updatedAt: W('2026-12-05'), ...over,
  });
  await seed(TENANT_A, 'Return', [
    ret('ret-a2'),
    ret('ret-a1', {
      orderId: 'ord-a2', displayId: 'RTN-200', type: 'FULL',
      status: 'REQUESTED', items: [], reason: null, source: 'COURIER',
      courier: 'Pathao', createdBy: null, courierReturnId: 'CR-1',
      courierStatus: 'in_transit', stockReconciled: true,
      stockReconciledAt: W('2026-12-06'), receivedAt: null,
      receivedById: 'user-b1', refundId: 'ref-b1', exchangeOrderId: 'ord-b1',
    }),
    ret('ret-a3', {
      orderId: 'ord-b1', displayId: 'RTN-300', type: 'EXCHANGE',
      status: 'CLOSED', items: 'JSON_NULL_MARKER', reason: null,
      source: 'EXCHANGE', receivedAt: null, receivedById: null,
      refundId: null, exchangeOrderId: null, createdAt: W('2026-12-04'),
      updatedAt: W('2026-12-04'),
    }),
  ]);
  await db.withTenant(TENANT_A, async (tx) => {
    await tx.query(
      `UPDATE "Return" SET items = 'null'::jsonb WHERE id = $1`, ['ret-a3']);
  });
  await seed(TENANT_B, 'Return', [ret('ret-b1')]);
}, 120_000);

afterAll(async () => {
  await oldPool?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

// ---- expected row builders ----
const avLabels = [
  { tenantId: TENANT_A, id: 'pv-a1', variantId: 'var-a1', attributeValueId: 'av-a1',
    attributeValue: { id: 'av-a1', value: 'লাল', attribute: { name: 'রঙ' } } },
  { tenantId: TENANT_A, id: 'pv-a2', variantId: 'var-a1', attributeValueId: 'av-a2',
    attributeValue: { id: 'av-a2', value: 'XL', attribute: { name: 'সাইজ' } } },
];
const ledgerExpected = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_A, id: 'log-a2', productId: 'prod-a1', variantId: 'var-a1',
  warehouseId: 'wh-a1', quantity: 5, direction: 'OUT', stockBefore: 17,
  stockAfter: 12, reservedBefore: 2, reservedAfter: 2, type: 'TRANSFER_OUT',
  reason: 'স্থানান্তর %_\\', performedBy: null, unitCost: dec('950.25'),
  createdAt: D('2026-12-03'),
  product: { id: 'prod-a1', name: 'পাঞ্জাবি', sku: 'PANJ-001', images: ['a.jpg'] },
  variant: { id: 'var-a1', sku: 'PANJ-001-M', price: dec('1600.00'), attributeValues: avLabels },
  warehouse: { id: 'wh-a1', name: 'ঢাকা গুদাম' }, ...over,
});
const purchaseExpected = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_A, id: 'pur-a2', supplierId: 'sup-a1',
  referenceNo: 'PO-100%_\\', orderDate: D('2026-12-01'), expectedDate: null,
  status: 'ordered', subtotal: dec('10000.00'), taxAmount: dec('0.00'),
  discount: dec('0.10'), total: dec('9999.90'), paidAmount: dec('0.00'),
  notes: null, createdBy: null, createdAt: D('2026-12-03'),
  updatedAt: D('2026-12-03'), ...over,
});
const itemA1 = {
  tenantId: TENANT_A, id: 'pi-a1', purchaseId: 'pur-a2', productId: 'prod-a2',
  variantId: null, description: 'কাপড়', quantity: 0, unitPrice: dec('0.00'),
  totalPrice: dec('0.00'), totalBill: dec('0.00'), receivedQty: 0,
  shortClosedQty: 2, shortCloseReason: 'কম এসেছে',
};
const itemA2 = {
  tenantId: TENANT_A, id: 'pi-a2', purchaseId: 'pur-a2', productId: 'prod-a1',
  variantId: 'var-a1', description: null, quantity: 10,
  unitPrice: dec('950.25'), totalPrice: dec('9502.50'),
  totalBill: dec('9502.50'), receivedQty: 0, shortClosedQty: 0,
  shortCloseReason: null,
};
const grnExpected = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_A, id: 'grn-a2', grnNumber: 'GRN-grn-a2',
  purchaseId: 'pur-a2', warehouseId: 'wh-a1', receivedBy: 'user-a1',
  receivedAt: D('2026-12-04'), status: 'received', notes: null,
  createdAt: D('2026-12-04'), clientKey: 'ck-a2', ...over,
});
const grnItemsExpected = [
  { tenantId: TENANT_A, id: 'gi-a1', grnId: 'grn-a2', purchaseItemId: 'pi-a2',
    productId: 'prod-a1', variantId: 'var-a1', expectedQty: 10, receivedQty: 9,
    acceptedQty: 8, rejectedQty: 1, unitCost: dec('950.25'),
    totalCost: dec('7602.00'), damageResponsibility: 'supplier',
    freeOfCharge: false, lineWarehouseId: 'wh-a1' },
  { tenantId: TENANT_A, id: 'gi-a2', grnId: 'grn-a2', purchaseItemId: null,
    productId: 'prod-a2', variantId: null, expectedQty: 0, receivedQty: 0,
    acceptedQty: 0, rejectedQty: 0, unitCost: dec('0.00'),
    totalCost: dec('0.00'), damageResponsibility: 'warehouse',
    freeOfCharge: true, lineWarehouseId: null },
];
const lotA1 = {
  tenantId: TENANT_A, id: 'lot-a1', purchaseId: 'pur-a2', grnId: 'grn-a2',
  productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1',
  lotNumber: 'LOT-1', unitCost: dec('950.25'), totalCost: dec('7602.00'),
  quantity: 8, remainingQty: 0, receivedAt: D('2026-12-04'),
  createdAt: D('2026-12-04'), transferId: null, sourceConsumptionId: null,
};
const lotA2 = {
  ...lotA1, id: 'lot-a2', grnId: null, productId: 'prod-a2', variantId: null,
  warehouseId: 'wh-a2', lotNumber: 'LOT-2', unitCost: dec('0.00'),
  totalCost: dec('0.00'), quantity: 0, transferId: 'tr-a2',
  sourceConsumptionId: 'cons-1',
};
const returnExpected = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_A, id: 'ret-a2', orderId: 'ord-a1',
  displayId: 'RTN-100%_\\', type: 'PARTIAL', status: 'RECEIVED',
  items: [{ productId: 'prod-a1', quantity: 1 }], reason: 'সাইজ মিলেনি',
  source: 'STAFF', courier: null, createdBy: 'user-a1',
  courierReturnId: null, courierStatus: null, stockReconciled: false,
  stockReconciledAt: null, receivedAt: D('2026-12-05'),
  receivedById: 'user-a1', refundId: 'ref-a1', exchangeOrderId: 'ord-a2',
  createdAt: D('2026-12-05'), updatedAt: D('2026-12-05'), ...over,
});
const orderItemsA1 = [
  { productId: 'prod-a2', variantId: null, quantity: 1, price: dec('0.00'),
    product: { id: 'prod-a2', name: 'কাপড়', sku: null, images: null },
    variant: null },
  { productId: 'prod-a1', variantId: 'var-a1', quantity: 2,
    price: dec('1600.00'),
    product: { id: 'prod-a1', name: 'পাঞ্জাবি', sku: 'PANJ-001', images: ['a.jpg'] },
    variant: { id: 'var-a1', sku: 'PANJ-001-M', image: null, images: ['v.jpg'],
      attributeValues: [
        { attributeValue: { value: 'লাল', hexCode: '#ff0000', attribute: { name: 'রঙ' } } },
        { attributeValue: { value: 'XL', hexCode: null, attribute: { name: 'সাইজ' } } },
      ] } },
];

describe('packet16b inventory golden', () => {
  it('logs zero-diff: tie id DESC, full shape, Decimal/NULL/zero exact, pagination', async () => {
    const page1 = await inventory.logs(TENANT_A, 1, 2);
    expect(page1.total).toBe(4);
    assertZeroDiff('logs page1', json([
      ledgerExpected(),
      ledgerExpected({
        id: 'log-a1', variantId: null, warehouseId: 'wh-a2', quantity: 0,
        direction: 'IN', stockBefore: 12, reservedBefore: null,
        reservedAfter: null, type: 'adjustment', reason: null,
        performedBy: 'user-a1', unitCost: null, variant: null,
        warehouse: { id: 'wh-a2', name: 'শোরুম' },
      }),
    ]), json(page1.data));
    const page2 = await inventory.logs(TENANT_A, 2, 2);
    expect(page2.total).toBe(4);
    assertZeroDiff('logs page2', json([
      ledgerExpected({
        id: 'log-a3', productId: 'prod-b1', variantId: 'var-b1',
        warehouseId: 'wh-b1', quantity: -3, direction: 'IN', stockBefore: 9,
        stockAfter: 6, reservedBefore: 0, reservedAfter: 0,
        type: 'CUSTOM_TYPE', reason: 'cross-tenant refs',
        unitCost: dec('0.00'), createdAt: D('2026-12-02'),
        product: null, variant: null, warehouse: null,
      }),
      ledgerExpected({
        id: 'log-a4', productId: 'prod-a2', variantId: 'var-a2', quantity: 2,
        direction: 'IN', stockBefore: 5, stockAfter: 7, type: 'RETURN',
        reason: 'ফেরত', unitCost: dec('9999999999.99'),
        createdAt: D('2026-12-01'),
        product: { id: 'prod-a2', name: 'কাপড়', sku: null, images: null },
        variant: { id: 'var-a2', sku: 'PANJ-001-L', price: null, attributeValues: [] },
      }),
    ]), json(page2.data));
    // Exact money scale, not float: Decimal instances with 2dp wire value.
    expect((page1.data[0].unitCost as Prisma.Decimal).toFixed(2)).toBe('950.25');
    expect((page2.data[1].unitCost as Prisma.Decimal).toFixed(2)).toBe('9999999999.99');
    expect(JSON.stringify(page1)).not.toContain('B-SECRET');
    expect(await inventory.logs(TENANT_C, 1, 20)).toEqual({ data: [], total: 0 });
  });

  it('logs filters: type alias sets, insensitive equals, warehouse/product', async () => {
    const ids = async (...a: Parameters<InventoryDrizzleRepository['logs']>) =>
      (await inventory.logs(...a)).data.map((r) => r.id);
    expect(await ids(TENANT_A, 1, 20, 'adjustment')).toEqual(['log-a1']);
    expect(await ids(TENANT_A, 1, 20, 'transfer')).toEqual(['log-a2']);
    expect(await ids(TENANT_A, 1, 20, 'return')).toEqual(['log-a4']);
    expect(await ids(TENANT_A, 1, 20, 'sale')).toEqual([]);
    expect(await ids(TENANT_A, 1, 20, 'custom_type')).toEqual(['log-a3']);
    expect(await ids(TENANT_A, 1, 20, undefined, 'wh-a1')).toEqual(['log-a2', 'log-a4']);
    expect(await ids(TENANT_A, 1, 20, undefined, undefined, 'prod-b1')).toEqual(['log-a3']);
    const combined = await inventory.logs(TENANT_A, 1, 20, 'transfer', 'wh-a2');
    expect(combined).toEqual({ data: [], total: 0 });
  });

  it('logs search: insensitive name/sku/reason/id, literal % _ \\, B trap invisible', async () => {
    const ids = async (s: string) =>
      (await inventory.logs(TENANT_A, 1, 20, undefined, undefined, undefined, s))
        .data.map((r) => r.id);
    expect(await ids('পাঞ্জাবি')).toEqual(['log-a2', 'log-a1']);
    expect(await ids('panj-001')).toEqual(['log-a2', 'log-a1']);
    expect(await ids('%_')).toEqual(['log-a2']);
    expect(await ids('\\')).toEqual(['log-a2']);
    expect(await ids('LOG-A3')).toEqual(['log-a3']);
    expect(await ids('B-SECRET')).toEqual([]);
    expect((await inventory.logs(TENANT_A, 1, 20, undefined, undefined, undefined, '   ')).total).toBe(4);
  });

  it('listTransferRequests zero-diff: statuses, tie, items order, cross-tenant nulls', async () => {
    const statuses = ['REQUESTED', 'APPROVING', 'FULFILLED', 'REJECTED', 'APPROVAL_FAILED'];
    const res = await inventory.listTransferRequests(TENANT_A, 1, 20, statuses);
    expect(res.total).toBe(2); // COMPLETED tr-a3 + B tr-b1 excluded
    assertZeroDiff('transferRequests', json([
      {
        tenantId: TENANT_A, id: 'tr-a2', idempotencyKey: 'idem-a2',
        sourceWarehouseId: 'wh-a1', destWarehouseId: 'wh-a2',
        status: 'REQUESTED', notes: null, performedBy: null,
        requestedBy: 'user-a1', orderId: null, createdAt: D('2026-12-03'),
        completedAt: null,
        sourceWarehouse: { id: 'wh-a1', name: 'ঢাকা গুদাম', type: 'main' },
        destWarehouse: { id: 'wh-a2', name: 'শোরুম', type: 'showroom' },
        items: [
          { tenantId: TENANT_A, id: 'sti-a3', transferId: 'tr-a2', productId: 'prod-b1', variantId: 'var-b1', quantity: 1, createdAt: D('2026-12-01'), product: null, variant: null },
          { tenantId: TENANT_A, id: 'sti-a1', transferId: 'tr-a2', productId: 'prod-a2', variantId: null, quantity: 0, createdAt: D('2026-12-02'), product: { id: 'prod-a2', name: 'কাপড়', sku: null }, variant: null },
          { tenantId: TENANT_A, id: 'sti-a2', transferId: 'tr-a2', productId: 'prod-a1', variantId: 'var-a1', quantity: 3, createdAt: D('2026-12-02'), product: { id: 'prod-a1', name: 'পাঞ্জাবি', sku: 'PANJ-001' }, variant: { id: 'var-a1', sku: 'PANJ-001-M' } },
        ],
        requestedByUser: userA1,
      },
      {
        tenantId: TENANT_A, id: 'tr-a1', idempotencyKey: 'idem-a1',
        sourceWarehouseId: 'wh-b1', destWarehouseId: 'wh-a1',
        status: 'REJECTED', notes: 'বাতিল', performedBy: 'user-a1',
        requestedBy: 'user-b1', orderId: 'ord-a1', createdAt: D('2026-12-03'),
        completedAt: D('2026-12-04'), sourceWarehouse: null,
        destWarehouse: { id: 'wh-a1', name: 'ঢাকা গুদাম', type: 'main' },
        items: [], requestedByUser: null,
      },
    ]), json(res.data));
    expect(JSON.stringify(res)).not.toContain('B-SECRET');
    const page2 = await inventory.listTransferRequests(TENANT_A, 2, 1, statuses);
    expect(page2.data.map((r) => r.id)).toEqual(['tr-a1']);
    expect(page2.total).toBe(2);
    expect(await inventory.listTransferRequests(TENANT_C, 1, 20, statuses))
      .toEqual({ data: [], total: 0 });
    expect(await inventory.listTransferRequests(TENANT_A, 1, 20, []))
      .toEqual({ data: [], total: 0 });
  });
});

describe('packet16b purchases golden', () => {
  it('findAll zero-diff: tie id DESC, supplier/items/variant+av/grn ids, cross-tenant null supplier', async () => {
    const res = await purchases.findAll(TENANT_A, 1, 2);
    expect(res.total).toBe(3);
    assertZeroDiff('findAll page1', json([
      {
        ...purchaseExpected(), supplier: supplierA1,
        items: [
          { ...itemA1, product: { id: 'prod-a2', name: 'কাপড়', images: null, sku: null }, variant: null },
          { ...itemA2, product: { id: 'prod-a1', name: 'পাঞ্জাবি', images: ['a.jpg'], sku: 'PANJ-001' },
            variant: { ...variantA1, attributeValues: [
              { tenantId: TENANT_A, id: 'pv-a1', variantId: 'var-a1', attributeValueId: 'av-a1',
                attributeValue: { tenantId: TENANT_A, id: 'av-a1', value: 'লাল', hexCode: '#ff0000', image: null, attributeId: 'attr-a1', sortOrder: 1 } },
              { tenantId: TENANT_A, id: 'pv-a2', variantId: 'var-a1', attributeValueId: 'av-a2',
                attributeValue: { tenantId: TENANT_A, id: 'av-a2', value: 'XL', hexCode: null, image: null, attributeId: 'attr-a2', sortOrder: 0 } },
            ] } },
        ],
        grns: [{ id: 'grn-a1' }, { id: 'grn-a2' }],
      },
      {
        ...purchaseExpected({
          id: 'pur-a1', supplierId: 'sup-b1', referenceNo: 'PO-200',
          expectedDate: D('2026-12-10'), status: 'draft',
          subtotal: dec('0.00'), discount: dec('0.00'), total: dec('0.00'),
          notes: 'খসড়া', createdBy: 'user-a1',
        }),
        supplier: null,
        items: [{
          tenantId: TENANT_A, id: 'pi-a3', purchaseId: 'pur-a1',
          productId: 'prod-b1', variantId: 'var-b1', description: null,
          quantity: 1, unitPrice: dec('10.10'), totalPrice: dec('10.10'),
          totalBill: dec('10.10'), receivedQty: 1, shortClosedQty: 0,
          shortCloseReason: null, product: null, variant: null,
        }],
        grns: [],
      },
    ]), json(res.data));
    expect((res.data[0].total as Prisma.Decimal).toFixed(2)).toBe('9999.90');
    expect(((res.data[0].supplier as any).balance as Prisma.Decimal).toFixed(2)).toBe('-123.45');
    expect(JSON.stringify(res)).not.toContain('B-SECRET');
    const page2 = await purchases.findAll(TENANT_A, 2, 2);
    expect(page2.data.map((r) => r.id)).toEqual(['pur-a3']);
    expect((page2.data[0].total as Prisma.Decimal).toFixed(2)).toBe('9999999999.99');
    expect(await purchases.findAll(TENANT_C, 1, 20)).toEqual({ data: [], total: 0 });
  });

  it('findAll filters/search: status, supplier, literal %_\\, supplier name, B invisible', async () => {
    const ids = async (...a: Parameters<PurchasesDrizzleRepository['findAll']>) =>
      (await purchases.findAll(...a)).data.map((r) => r.id);
    expect(await ids(TENANT_A, 1, 20, 'ordered')).toEqual(['pur-a2']);
    expect(await ids(TENANT_A, 1, 20, undefined, 'sup-a1')).toEqual(['pur-a2', 'pur-a3']);
    expect(await ids(TENANT_A, 1, 20, undefined, undefined, 'po-100%_\\')).toEqual(['pur-a2']);
    expect(await ids(TENANT_A, 1, 20, undefined, undefined, 'সরবরাহকারী')).toEqual(['pur-a2', 'pur-a3']);
    expect(await ids(TENANT_A, 1, 20, undefined, undefined, 'B-SECRET')).toEqual([]);
    expect((await purchases.findAll(TENANT_A, 1, 20, undefined, undefined, '   ')).total).toBe(3);
  });

  it('findOne zero-diff: full product/variant, lots, grns+items, events order/JSON-null', async () => {
    const res = await purchases.findOne(TENANT_A, 'pur-a2');
    assertZeroDiff('findOne pur-a2', json({
      ...purchaseExpected(), supplier: supplierA1,
      items: [
        { ...itemA1, product: productA2, variant: null },
        { ...itemA2, product: productA1, variant: variantA1 },
      ],
      costingLots: [lotA1, lotA2],
      grns: [
        { ...grnExpected(), items: grnItemsExpected },
        { ...grnExpected({
            id: 'grn-a1', grnNumber: 'GRN-grn-a1', warehouseId: 'wh-b1',
            receivedBy: null, status: 'draft', notes: 'খসড়া GRN',
            clientKey: null,
          }), items: [] },
      ],
      events: [
        { tenantId: TENANT_A, id: 'ev-a2', purchaseId: 'pur-a2', type: 'received', message: 'GRN received', data: { qty: 8 }, performedBy: 'user-a1', createdAt: D('2026-12-04') },
        { tenantId: TENANT_A, id: 'ev-a1', purchaseId: 'pur-a2', type: 'created', message: 'তৈরি হয়েছে', data: null, performedBy: null, createdAt: D('2026-12-04') },
        { tenantId: TENANT_A, id: 'ev-a3', purchaseId: 'pur-a2', type: 'note', message: 'নোট', data: null, performedBy: null, createdAt: D('2026-12-03') },
      ],
    }), json(res));
    expect(JSON.stringify(res)).not.toContain('B-SECRET');
    expect(await purchases.findOne(TENANT_A, 'pur-b1')).toBeNull();
    expect(await purchases.findOne(TENANT_C, 'pur-a2')).toBeNull();
    expect(await purchases.findOne(TENANT_A, 'missing')).toBeNull();
  });

  it('findOne events take 100 with id-DESC tie pin', async () => {
    const res = await purchases.findOne(TENANT_A, 'pur-a3') as any;
    expect(res.events).toHaveLength(100);
    expect(res.events[0].id).toBe('ev-x105');
    expect(res.events[99].id).toBe('ev-x006');
    expect(res.items[0].variant.price).toBeNull();
    expect((res.items[0].variant.salePrice as Prisma.Decimal).toFixed(2)).toBe('0.00');
  });

  it('getGrns zero-diff + missing/B purchase null; getGrn zero-diff + isolation', async () => {
    const grns = await purchases.getGrns(TENANT_A, 'pur-a2');
    assertZeroDiff('getGrns', json([
      { ...grnExpected(), items: grnItemsExpected, costingLots: [lotA1],
        warehouse: { id: 'wh-a1', name: 'ঢাকা গুদাম' } },
      { ...grnExpected({
          id: 'grn-a1', grnNumber: 'GRN-grn-a1', warehouseId: 'wh-b1',
          receivedBy: null, status: 'draft', notes: 'খসড়া GRN', clientKey: null,
        }), items: [], costingLots: [], warehouse: null },
    ]), json(grns));
    expect(await purchases.getGrns(TENANT_A, 'pur-b1')).toBeNull();
    expect(await purchases.getGrns(TENANT_C, 'pur-a2')).toBeNull();
    expect(await purchases.getGrns(TENANT_A, 'pur-a1')).toEqual([]);

    const grn = await purchases.getGrn(TENANT_A, 'grn-a2');
    assertZeroDiff('getGrn', json({
      ...grnExpected(), items: grnItemsExpected, costingLots: [lotA1],
      purchase: { ...purchaseExpected(), supplier: supplierA1, items: [itemA1, itemA2] },
    }), json(grn));
    expect(JSON.stringify(grn)).not.toContain('B-SECRET');
    expect(await purchases.getGrn(TENANT_A, 'grn-b1')).toBeNull();
    expect(await purchases.getGrn(TENANT_C, 'grn-a2')).toBeNull();
  });
});

describe('packet16b returns golden', () => {
  it('list zero-diff: tie id DESC, receivedBy/order/items, cross-tenant nulls, JSON-null items', async () => {
    const res = await returns.list(TENANT_A, { page: 1, limit: 2 });
    expect(res.total).toBe(3);
    assertZeroDiff('returns list page1', json([
      { ...returnExpected(), receivedBy: userA1,
        order: { id: 'ord-a1', displayId: 'ORD-100', items: orderItemsA1 } },
      { ...returnExpected({
          id: 'ret-a1', orderId: 'ord-a2', displayId: 'RTN-200', type: 'FULL',
          status: 'REQUESTED', items: [], reason: null, source: 'COURIER',
          courier: 'Pathao', createdBy: null, courierReturnId: 'CR-1',
          courierStatus: 'in_transit', stockReconciled: true,
          stockReconciledAt: D('2026-12-06'), receivedAt: null,
          receivedById: 'user-b1', refundId: 'ref-b1',
          exchangeOrderId: 'ord-b1',
        }), receivedBy: null,
        order: { id: 'ord-a2', displayId: 'ORD-200', items: [
          { productId: 'prod-b1', variantId: 'var-b1', quantity: 1,
            price: dec('10.10'), product: null, variant: null },
        ] } },
    ]), json(res.data));
    const page2 = await returns.list(TENANT_A, { page: 2, limit: 2 });
    assertZeroDiff('returns list page2', json([
      { ...returnExpected({
          id: 'ret-a3', orderId: 'ord-b1', displayId: 'RTN-300',
          type: 'EXCHANGE', status: 'CLOSED', items: null, reason: null,
          source: 'EXCHANGE', receivedAt: null, receivedById: null,
          refundId: null, exchangeOrderId: null, createdAt: D('2026-12-04'),
          updatedAt: D('2026-12-04'),
        }), receivedBy: null, order: null },
    ]), json(page2.data));
    expect(JSON.stringify(res)).not.toContain('B-SECRET');
    expect(await returns.list(TENANT_C, { page: 1, limit: 20 }))
      .toEqual({ data: [], total: 0 });
  });

  it('list filters/search/date-range: exact, literal %_\\, wall-time boundaries inclusive', async () => {
    const ids = async (f: Record<string, unknown>) =>
      (await returns.list(TENANT_A, { page: 1, limit: 20, ...f } as any))
        .data.map((r) => r.id);
    expect(await ids({ orderId: 'ord-a1' })).toEqual(['ret-a2']);
    expect(await ids({ status: 'REQUESTED' })).toEqual(['ret-a1']);
    expect(await ids({ type: 'FULL' })).toEqual(['ret-a1']);
    expect(await ids({ source: 'COURIER' })).toEqual(['ret-a1']);
    expect(await ids({ courier: 'Pathao' })).toEqual(['ret-a1']);
    expect(await ids({ exchangeOrderId: 'ord-a2' })).toEqual(['ret-a2']);
    expect(await ids({ search: 'rtn-100%_\\' })).toEqual(['ret-a2']);
    expect(await ids({ search: 'RTN' })).toEqual(['ret-a2', 'ret-a1', 'ret-a3']);
    // 16:00+06:00 == 10:00Z == createdAt wall time: inclusive both ends.
    expect(await ids({ dateFrom: '2026-12-05T16:00:00+06:00' }))
      .toEqual(['ret-a2', 'ret-a1']);
    expect(await ids({ dateTo: '2026-12-05T16:00:00+06:00' }))
      .toEqual(['ret-a2', 'ret-a1', 'ret-a3']);
    expect(await ids({ dateFrom: '2026-12-05T10:00:01.000Z' })).toEqual([]);
    expect(await ids({
      dateFrom: '2026-12-04T10:00:00.000Z',
      dateTo: '2026-12-04T10:00:00.000Z',
    })).toEqual(['ret-a3']);
  });

  it('get zero-diff: customer/items/exchange/refund exact money; cross-tenant nulls', async () => {
    const res = await returns.get(TENANT_A, 'ret-a2');
    assertZeroDiff('returns get ret-a2', json({
      ...returnExpected(), receivedBy: userA1,
      order: {
        id: 'ord-a1', displayId: 'ORD-100', kind: 'SALE',
        createdAt: D('2026-12-01'), customerFirstName: 'করিম',
        customerLastName: 'উদ্দিন', guestName: null,
        customerPhone: '01711111111', guestPhone: null, secondaryPhone: null,
        customer: { id: 'cust-a1', name: 'করিম উদ্দিন', email: null, phone: '01711111111' },
        items: orderItemsA1,
      },
      exchangeOrder: { id: 'ord-a2', displayId: 'ORD-200' },
      refund: {
        tenantId: TENANT_A, id: 'ref-a1', orderId: 'ord-a1',
        amount: dec('3200.00'), reason: 'ফেরত', status: 'processed',
        processedBy: 'user-a1', processedAt: D('2026-12-05'), notes: null,
        method: 'bkash', exchangeOrderId: 'ord-a2', sourcePaymentId: 'pay-1',
        createdAt: D('2026-12-05'), updatedAt: D('2026-12-05'),
      },
    }), json(res));
    expect(((res as any).refund.amount as Prisma.Decimal).toFixed(2)).toBe('3200.00');

    const cross = await returns.get(TENANT_A, 'ret-a1') as any;
    expect(cross.receivedBy).toBeNull();
    expect(cross.exchangeOrder).toBeNull(); // ord-b1 is tenant B only
    expect(cross.refund).toBeNull(); // ref-b1 is tenant B only
    expect(cross.order.customer).toBeNull();
    expect(cross.order.guestName).toBe('অতিথি');
    expect(JSON.stringify(cross)).not.toContain('B-SECRET');
    expect(await returns.get(TENANT_A, 'ret-b1')).toBeNull();
    expect(await returns.get(TENANT_C, 'ret-a2')).toBeNull();
    expect(await returns.get(TENANT_A, 'missing')).toBeNull();
  });

  it('RLS: no tenant GUC = 0 rows on raw pool, all tables', async () => {
    const client = await oldPool.connect();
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
