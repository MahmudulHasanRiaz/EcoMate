import { Client, Pool } from 'pg';
import { Decimal } from '../../src/database/shared-types';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { OrdersDrizzleRepository } from '../../src/orders/orders-drizzle.repository';
import { CustomersDrizzleRepository } from '../../src/customers/customers-drizzle.repository';
import { EmployeesDrizzleRepository } from '../../src/employees/employees-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet14-C (DEC-22):
 * orders findOne deep detail + timeline/recorder lookups,
 * customers non-money extras (no money aggregate read),
 * employees identity parts / bank accounts / employed ids.
 * Cross-tenant traps: B order with same displayId, A order
 * exchanging into B order, A item -> B product/combo, B rows
 * sharing phones/ips/central ids. Decimal exact, naive
 * TIMESTAMP(3) UTC wall time, enums real PG enums.
 */
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const TABLES: Record<string, string> = {
  Order: `"displayId" TEXT, "kind" "OrderKind", "returnOfOrderId" TEXT, "exchangeOfOrderId" TEXT, "exchangeScope" TEXT, "returnedAt" TIMESTAMP(3), "firstDeliveredAt" TIMESTAMP(3), "revenueDate" TIMESTAMP(3), "revenueDateSource" TEXT, "stockRestored" BOOLEAN, "customerId" TEXT, "statusId" TEXT, "subtotal" DECIMAL(10,2), "shippingCharge" DECIMAL(10,2), "discount" DECIMAL(10,2), "discountType" TEXT, "autoDiscount" DECIMAL(10,2), "autoDiscountBreakdown" JSONB, "total" DECIMAL(10,2), "shippingAddress" JSONB, "billingAddress" JSONB, "customerNotes" TEXT, "officeNotes" TEXT, "courierService" TEXT, "courierConsignmentId" TEXT, "courierTrackingCode" TEXT, "courierStatus" TEXT, "assignedToId" TEXT, "assignedAt" TIMESTAMP(3), "timeline" JSONB, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3), "guestName" TEXT, "guestPhone" TEXT, "secondaryPhone" TEXT, "customerEmail" TEXT, "customerPhone" TEXT, "customerFirstName" TEXT, "customerLastName" TEXT, "customerCity" TEXT, "customerState" TEXT, "customerZip" TEXT, "customerCountry" TEXT, "paymentOptionType" TEXT, "source" TEXT, "salesChannel" TEXT, "sourcePlatform" TEXT, "sourceType" TEXT, "sourceEntity" TEXT, "channel" TEXT, "channelEntity" TEXT, "sourceSlug" TEXT, "acquisitionType" TEXT, "channelMappedAt" TIMESTAMP(3), "posSessionId" TEXT, "idempotencyKey" TEXT, "paymentStatus" TEXT, "paymentProof" JSONB, "partialAmount" DECIMAL(10,2), "viewToken" TEXT, "trackingSessionId" TEXT, "selectedShippingOptionId" TEXT, "shippingChargeOverridden" BOOLEAN, "shippingCost" DECIMAL(10,2), "shippingCostSource" TEXT, "trashedAt" TIMESTAMP(3), "exchangedCreditAmount" DECIMAL(10,2), "settlementStatus" TEXT, "settlementDelta" DECIMAL(10,2), "settlementSettledAt" TIMESTAMP(3), "ipAddress" TEXT, "userAgent" TEXT, "attribution" JSONB, "salesChannelType" TEXT, "showroomId" TEXT, "marketingChannel" TEXT, "storeId" TEXT, "externalOrderId" TEXT, "ingestFlags" TEXT[], "storeMetadata" JSONB`,
  OrderItem: `"orderId" TEXT, "productId" TEXT, "variantId" TEXT, "comboId" TEXT, "comboSelection" JSONB, "customization" JSONB, "addonAmount" DECIMAL(10,2), "addonCostAmount" DECIMAL(10,2), "quantity" INTEGER, "price" DECIMAL(10,2), "costSnapshot" DECIMAL(10,2), "costType" TEXT, "isManual" BOOLEAN, "manualName" TEXT, "skuSnapshot" TEXT, "managedStockReserved" BOOLEAN, "managedStockDeducted" BOOLEAN, "sourceWarehouseId" TEXT, "sourceOrderItemId" TEXT, "createdAt" TIMESTAMP(3)`,
  Payment: `"orderId" TEXT, "gatewayCode" TEXT, "accountId" TEXT, "amount" DECIMAL(10,2), "transactionId" TEXT, "providerPaymentId" TEXT, "screenshot" TEXT, "account" TEXT, "recordedBy" TEXT, "submittedBy" TEXT, "recordedAt" TIMESTAMP(3), "status" TEXT, "verifiedBy" TEXT, "verifiedAt" TIMESTAMP(3), "verificationSource" TEXT, "notes" TEXT, "feeAmount" DECIMAL(10,2), "sourceOrderId" TEXT, "appliedCreditAmount" DECIMAL(10,2), "sourcePaymentId" TEXT, "journalEntryId" TEXT, "reversalJournalEntryId" TEXT, "createdAt" TIMESTAMP(3)`,
  Shipment: `"orderId" TEXT, "trackingNo" TEXT, "courier" TEXT, "status" TEXT, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
  Dispatch: `"orderId" TEXT, "courier" TEXT, "courierInvoiceRef" TEXT, "consignmentId" TEXT, "trackingCode" TEXT, "trackingUrl" TEXT, "status" TEXT, "courierStatus" TEXT, "courierStatusAt" TIMESTAMP(3), "courierAmount" DECIMAL(10,2), "courierCancelRef" TEXT, "courierCancelAt" TIMESTAMP(3), "courierCancelResponse" JSONB, "courierCancelMode" TEXT, "panelCancelConfirmedAt" TIMESTAMP(3), "panelCancelConfirmedBy" TEXT, "credentialSetId" TEXT, "courierStoreShopId" TEXT, "lastSyncedAt" TIMESTAMP(3), "handedOverAt" TIMESTAMP(3), "pickedUpAt" TIMESTAMP(3), "deliveredAt" TIMESTAMP(3), "productMapping" JSONB, "notes" TEXT, "flaggedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
  CourierDispatchLog: `"orderId" TEXT, "courier" TEXT, "status" TEXT, "message" TEXT, "requestPayload" JSONB, "responsePayload" JSONB, "consignmentId" TEXT, "trackingCode" TEXT, "createdAt" TIMESTAMP(3)`,
  OrderStatus: `"name" TEXT, "color" TEXT, "nextStatuses" JSONB, "isInitial" BOOLEAN, "isFinal" BOOLEAN, "sortOrder" INTEGER, "createdAt" TIMESTAMP(3)`,
  OrderEditLock: `"orderId" TEXT, "userId" TEXT, "acquiredAt" TIMESTAMP(3), "heartbeatAt" TIMESTAMP(3), "expiresAt" TIMESTAMP(3)`,
  ProductVariant: `"productId" TEXT, "sku" TEXT, "sortOrder" INTEGER, "price" DECIMAL(10,2), "salePrice" DECIMAL(10,2), "stock" INTEGER, "standardCost" DECIMAL(10,2), "image" TEXT, "images" JSONB, "isActive" BOOLEAN, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3), "reservedStock" INTEGER, "warehouseId" TEXT, "binLocationId" TEXT`,
  User: `"firstName" TEXT, "lastName" TEXT, username TEXT, email TEXT, "phoneNumber" TEXT, "betterAuthUserId" TEXT, status "UserStatus"`,
  CustomerProfile: `name TEXT, email TEXT, phone TEXT, "lastOrderIp" TEXT`,
  CustomerPhone: `"customerProfileId" TEXT, phone TEXT, source TEXT, "createdAt" TIMESTAMP(3)`,
  CustomerAddress: `"customerProfileId" TEXT, type TEXT, label TEXT, "isDefault" BOOLEAN, "fullName" TEXT, phone TEXT, "addressLine" TEXT, area TEXT, thana TEXT, district TEXT, division TEXT, "postalCode" TEXT, country TEXT, "normalizedHash" TEXT, "sourceOrderId" TEXT, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
  BlockedPhone: `phone TEXT, "isActive" BOOLEAN, whitelisted BOOLEAN, "expiresAt" TIMESTAMP(3)`,
  BlockedIp: `ip TEXT, reason TEXT, "isActive" BOOLEAN, whitelisted BOOLEAN, "expiresAt" TIMESTAMP(3)`,
  Product: `name TEXT, sku TEXT, images JSONB, slug TEXT, customizations JSONB, "categoryId" TEXT`,
  Category: `name TEXT`,
  Combo: `name TEXT`,
  Warehouse: `name TEXT`,
  Attribute: `name TEXT, "swatchFit" TEXT, "createdAt" TIMESTAMP(3)`,
  AttributeValue: `value TEXT, "hexCode" TEXT, image TEXT, "attributeId" TEXT, "sortOrder" INTEGER`,
  ProductVariantAttributeValue: `"variantId" TEXT, "attributeValueId" TEXT`,
  Return: `"orderId" TEXT, status "ReturnStatus", "receivedAt" TIMESTAMP(3), items JSONB, "createdAt" TIMESTAMP(3)`,
  Employee: `"betterAuthUserId" TEXT, "employeeId" TEXT`,
  EmployeeBankAccount: `"employeeId" TEXT, "bankName" TEXT, "branchName" TEXT, "accountName" TEXT, "accountNumber" TEXT, "accountType" TEXT, "routingNumber" TEXT, "isPrimary" BOOLEAN, "verificationStatus" TEXT, notes TEXT, "verificationNote" TEXT, "createdById" TEXT, "updatedById" TEXT, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
  user_permission_overrides: `"betterAuthUserId" TEXT, override_permissions TEXT[], denied_permissions TEXT[], "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3)`,
};
function schemaSql(): string {
  const tables = Object.entries(TABLES).map(([name, defs]) =>
    `CREATE TABLE "${name}" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL, ${defs}, CONSTRAINT "${name}_pkey" PRIMARY KEY ("id"));`).join('\n');
  const names = Object.keys(TABLES).map((n) => `'${n}'`).join(',');
  return `
CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE');
CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','RECEIVED','RESTOCKED','CLOSED');
CREATE TYPE "UserStatus" AS ENUM ('active','suspended');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid; RETURN NEW;
END; $$ LANGUAGE plpgsql;
${tables}
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY[${names}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;`;
}
let golden: GoldenDb; let db: DatabaseService; let oldPool: Pool;
let orders: OrdersDrizzleRepository; let customers: CustomersDrizzleRepository; let employees: EmployeesDrizzleRepository;
const config = (connectionString: string): DatabaseConfig => ({
  enabled: true, connectionString, poolMax: 4, idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000, statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 60_000, applicationName: 'ecomate-golden-packet14c',
});
async function seed(tenantId: string, table: string, rows: Record<string, unknown>[]) {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) => row[c]),
      );
    }
  });
}
const TS = '2026-12-01 10:00:00';
const orderRow = (id: string, over: Record<string, unknown> = {}) => ({
  id, displayId: `ORD-${id}`, kind: 'SALE', customerId: 'cp1', statusId: 'st-delivered',
  subtotal: '1000.00', shippingCharge: '60.00', discount: '0.00', discountType: 'flat',
  autoDiscount: '0.00', total: '1060.50', timeline: JSON.stringify([{ action: 'created' }]),
  createdAt: TS, updatedAt: TS, paymentStatus: 'PAID', stockRestored: false,
  shippingChargeOverridden: false, ingestFlags: [], ipAddress: '1.2.3.4', ...over,
});
beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(`[golden-packet14c] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try { await owner.query(schemaSql()); } finally { await owner.end(); }
  db = new DatabaseService({ config: config(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  orders = new OrdersDrizzleRepository(db);
  customers = new CustomersDrizzleRepository(db);
  employees = new EmployeesDrizzleRepository(db);

  await seed(A, 'OrderStatus', [
    { id: 'st-delivered', name: 'Delivered', color: '#0f0', nextStatuses: '[]', isInitial: false, isFinal: true, sortOrder: 5, createdAt: TS },
    { id: 'st-cancelled', name: 'Cancelled', color: '#f00', nextStatuses: '[]', isInitial: false, isFinal: true, sortOrder: 6, createdAt: TS },
  ]);
  await seed(B, 'OrderStatus', [
    { id: 'st-b', name: 'Delivered', color: '#00f', nextStatuses: '[]', isInitial: false, isFinal: true, sortOrder: 5, createdAt: TS },
  ]);
  await seed(A, 'User', [
    { id: 'u1', firstName: 'Staff', lastName: 'One', username: 'staff1', email: 'staff@x', phoneNumber: '+8801700000001', betterAuthUserId: 'cu1', status: 'active' },
    { id: 'cust1', firstName: 'Cust', lastName: 'One', username: 'cust1', email: 'cust@x', phoneNumber: '+8801812345678', betterAuthUserId: null, status: 'suspended' },
  ]);
  await seed(B, 'User', [
    { id: 'u-b', firstName: 'B', lastName: 'Staff', username: 'bstaff', email: 'staff@x', phoneNumber: '+8801812345678', betterAuthUserId: 'cu1', status: 'suspended' },
  ]);
  await seed(A, 'CustomerProfile', [{ id: 'cp1', name: 'Cust One', email: 'cust@x', phone: '+8801812345678', lastOrderIp: '5.6.7.8' }]);
  await seed(A, 'CustomerPhone', [
    { id: 'ph1', customerProfileId: 'cp1', phone: '+8801812345678', source: 'primary', createdAt: TS },
    { id: 'ph2', customerProfileId: 'cp1', phone: '+8801912345678', source: 'secondary', createdAt: TS },
  ]);
  await seed(B, 'CustomerPhone', [{ id: 'ph-b', customerProfileId: 'cp-b', phone: '+8801812345678', source: 'primary', createdAt: TS }]);
  await seed(A, 'BlockedPhone', [
    { id: 'bp1', phone: '+8801912345678', isActive: true, whitelisted: false, expiresAt: null },
    { id: 'bp2', phone: '+8801812345678', isActive: true, whitelisted: true, expiresAt: null },
    { id: 'bp3', phone: '+8801712345678', isActive: true, whitelisted: false, expiresAt: '2020-01-01 00:00:00' },
  ]);
  await seed(A, 'BlockedIp', [
    { id: 'bi1', ip: '1.2.3.4', reason: 'fraud', isActive: true, whitelisted: false, expiresAt: null },
    { id: 'bi2', ip: '5.6.7.8', reason: 'old', isActive: false, whitelisted: false, expiresAt: null },
  ]);
  await seed(A, 'CustomerAddress', [
    { id: 'addr1', customerProfileId: 'cp1', type: 'SHIPPING', label: null, isDefault: true, fullName: 'Cust One', phone: '018', addressLine: 'Road 1', area: null, thana: null, district: 'Dhaka', division: null, postalCode: '1212', country: 'Bangladesh', normalizedHash: null, sourceOrderId: null, createdAt: TS, updatedAt: TS },
    { id: 'addr2', customerProfileId: 'cp1', type: 'BILLING', label: 'Home', isDefault: false, fullName: 'Cust One', phone: '018', addressLine: 'Road 2', area: null, thana: null, district: 'Dhaka', division: null, postalCode: null, country: 'Bangladesh', normalizedHash: null, sourceOrderId: null, createdAt: TS, updatedAt: TS },
  ]);
  await seed(A, 'Warehouse', [{ id: 'w1', name: 'Showroom' }]);
  await seed(A, 'Category', [{ id: 'cat1', name: 'Panjabi' }]);
  await seed(A, 'Product', [{ id: 'p1', name: 'Panjabi A', sku: 'SKU-A', images: JSON.stringify(['a.jpg']), slug: 'panjabi-a', customizations: null, categoryId: 'cat1' }]);
  await seed(B, 'Product', [{ id: 'p-b', name: 'B Product', sku: 'SKU-B', images: '[]', slug: 'b', customizations: null, categoryId: null }]);
  await seed(A, 'Combo', [{ id: 'cb1', name: 'Combo A' }]);
  await seed(A, 'Attribute', [{ id: 'at1', name: 'Size', swatchFit: null, createdAt: TS }]);
  await seed(A, 'AttributeValue', [{ id: 'av1', value: 'XL', hexCode: null, image: null, attributeId: 'at1', sortOrder: 1 }]);
  const variant = (id: string, over: Record<string, unknown> = {}) => ({
    id, productId: 'p1', sku: `SKU-${id}`, sortOrder: 1, price: '1000.00', salePrice: null,
    stock: 10, standardCost: '600.00', image: null, images: '[]', isActive: true,
    createdAt: TS, updatedAt: TS, reservedStock: 0, warehouseId: null, binLocationId: null, ...over,
  });
  await seed(A, 'ProductVariant', [variant('v1'), variant('v2', { sortOrder: 2 }), variant('v3', { isActive: false })]);
  await seed(A, 'ProductVariantAttributeValue', [
    { id: 'pvav1', variantId: 'v1', attributeValueId: 'av1' },
    { id: 'pvav2', variantId: 'v2', attributeValueId: 'av1' },
  ]);
  await seed(A, 'Order', [
    orderRow('o-ex', { displayId: 'ORD-EX', subtotal: '500.00', total: '560.00' }),
    orderRow('o0', { displayId: 'ORD-0' }),
    orderRow('o1', { displayId: 'ORD-1', returnOfOrderId: 'o0', exchangeOfOrderId: 'o-ex', assignedToId: 'u1', showroomId: 'w1' }),
    orderRow('o2', { displayId: 'ORD-2', returnOfOrderId: 'o1', statusId: 'st-cancelled', ipAddress: '9.9.9.9' }),
    orderRow('o-trash', { displayId: 'ORD-T', trashedAt: TS }),
    orderRow('o-ret', { displayId: 'ORD-R', kind: 'RETURN' }),
    orderRow('o-trap', { displayId: 'ORD-TRAP', exchangeOfOrderId: 'o-b' }),
  ]);
  await seed(B, 'Order', [orderRow('o-b', { displayId: 'ORD-1', customerId: 'cp-b', statusId: 'st-b', total: '9999.00' })]);
  const item = (id: string, over: Record<string, unknown> = {}) => ({
    id, orderId: 'o1', productId: 'p1', variantId: 'v1', comboId: 'cb1', quantity: 2,
    price: '500.25', isManual: false, managedStockReserved: false, managedStockDeducted: false,
    createdAt: TS, ...over,
  });
  await seed(A, 'OrderItem', [
    item('i1'),
    item('i-ex', { orderId: 'o-ex', comboId: null, quantity: 1, price: '500.00' }),
    item('i-trap', { orderId: 'o-trap', productId: 'p-b', variantId: null, comboId: 'cb-b' }),
  ]);
  await seed(A, 'Payment', [{ id: 'pay1', orderId: 'o1', gatewayCode: 'bkash', amount: '1060.50', recordedBy: 'staff:u1', recordedAt: TS, status: 'VERIFIED', verifiedBy: 'u1', verifiedAt: TS, createdAt: TS }]);
  await seed(A, 'Shipment', [{ id: 'sh1', orderId: 'o1', trackingNo: 'TRK1', courier: 'steadfast', status: 'delivered', createdAt: TS, updatedAt: TS }]);
  await seed(A, 'Dispatch', [{ id: 'd1', orderId: 'o1', courier: 'steadfast', status: 'DELIVERED', courierAmount: '60.00', createdAt: TS, updatedAt: TS }]);
  await seed(A, 'CourierDispatchLog', [{ id: 'l1', orderId: 'o1', courier: 'steadfast', status: 'ok', message: 'done', createdAt: TS }]);
  await seed(A, 'OrderEditLock', [{ id: 'el1', orderId: 'o1', userId: 'u1', acquiredAt: TS, heartbeatAt: TS, expiresAt: '2999-01-01 00:00:00' }]);
  await seed(A, 'Return', [
    { id: 'r1', orderId: 'o1', status: 'RECEIVED', receivedAt: TS, items: JSON.stringify([{ productId: 'p1', quantity: 1 }]), createdAt: TS },
    { id: 'r2', orderId: 'o1', status: 'REQUESTED', receivedAt: null, items: '[]', createdAt: TS },
  ]);
  await seed(A, 'Employee', [{ id: 'e1', betterAuthUserId: 'cu1', employeeId: 'EMP-1' }]);
  await seed(B, 'Employee', [{ id: 'e-b', betterAuthUserId: 'cu1', employeeId: 'EMP-B' }]);
  await seed(A, 'EmployeeBankAccount', [
    { id: 'ba1', employeeId: 'e1', bankName: 'Bank A', branchName: null, accountName: 'Staff One', accountNumber: '111', accountType: 'SAVINGS', routingNumber: null, isPrimary: true, verificationStatus: 'VERIFIED', notes: null, verificationNote: null, createdById: null, updatedById: null, createdAt: TS, updatedAt: TS },
    { id: 'ba2', employeeId: 'e1', bankName: 'Bank B', branchName: null, accountName: 'Staff One', accountNumber: '222', accountType: 'SAVINGS', routingNumber: null, isPrimary: false, verificationStatus: 'PENDING', notes: null, verificationNote: null, createdById: null, updatedById: null, createdAt: TS, updatedAt: TS },
  ]);
  await seed(A, 'user_permission_overrides', [
    { id: 'ov1', betterAuthUserId: 'cu1', override_permissions: ['orders.view'], denied_permissions: [], createdAt: TS, updatedAt: TS },
  ]);
});
afterAll(async () => { await oldPool?.end().catch(() => undefined); await (db as any)?.onModuleDestroy?.().catch(() => undefined); await golden?.stop(); });

describe('packet14c golden', () => {
  it('orders findOneDetail: deep shape, Decimal exact, displayId fallback tenant-safe', async () => {
    const detail: any = await orders.findOneDetail(A, 'o1');
    expect(detail.displayId).toBe('ORD-1');
    expect(detail.total).toBeInstanceOf(Decimal);
    expect(detail.total.toString()).toBe('1060.5');
    expect(JSON.stringify({ total: detail.total })).toBe('{"total":"1060.5"}');
    expect(detail.customer).toEqual({ id: 'cp1', name: 'Cust One', email: 'cust@x', phone: '+8801812345678' });
    expect(detail.status.name).toBe('Delivered');
    expect(detail.shipment.trackingNo).toBe('TRK1');
    expect(detail.showroom).toEqual({ id: 'w1', name: 'Showroom' });
    expect(detail.assignee).toEqual({ id: 'u1', firstName: 'Staff', lastName: 'One' });
    expect(detail.items).toHaveLength(1);
    const it0 = detail.items[0];
    expect(it0.price.toString()).toBe('500.25');
    expect(it0.product).toMatchObject({ id: 'p1', name: 'Panjabi A', sku: 'SKU-A', slug: 'panjabi-a', category: { name: 'Panjabi' } });
    expect(it0.combo).toEqual({ id: 'cb1', name: 'Combo A' });
    expect(it0.variant.id).toBe('v1');
    expect(it0.variant.price.toString()).toBe('1000');
    expect(it0.variant.product.id).toBe('p1');
    expect(it0.variant.product.variants.map((v: any) => v.id)).toEqual(['v1', 'v2']);
    expect(it0.variant.product.variants[0].attributeValues).toEqual([
      { attributeValue: { value: 'XL', hexCode: null, attribute: { name: 'Size' } } },
    ]);
    expect(it0.variant.attributeValues[0].attributeValue.value).toBe('XL');
    expect(it0.variant.attributeValues[0].attributeValue.attribute.name).toBe('Size');
    expect(detail.payments[0].amount.toString()).toBe('1060.5');
    expect(detail.payments[0].verifier).toEqual({ id: 'u1', firstName: 'Staff', lastName: 'One' });
    expect(detail.dispatchLogs).toHaveLength(1);
    expect(detail.dispatches[0].courierAmount.toString()).toBe('60');
    expect(detail.returnOfOrder.id).toBe('o0');
    expect(detail.returnOfOrder.status.name).toBe('Delivered');
    expect(detail.returnOrders.map((o: any) => o.id)).toEqual(['o2']);
    expect(detail.returns.map((r: any) => r.id)).toEqual(['r1']);
    expect(detail.returns[0].receivedAt).toBeInstanceOf(Date);
    expect(detail.editLock.user).toEqual({ firstName: 'Staff', lastName: 'One' });
    expect(detail.exchangeOfOrder.id).toBe('o-ex');
    expect(detail.exchangeOfOrder.total.toString()).toBe('560');
    expect(detail.exchangeOfOrder.status).toEqual({ id: 'st-delivered', name: 'Delivered', color: '#0f0' });
    expect(detail.exchangeOfOrder.items[0]).toMatchObject({ productId: 'p1', variantId: 'v1', quantity: 1 });
    expect(detail.exchangeOfOrder.items[0].price.toString()).toBe('500');
    expect(detail.exchangeOfOrder.items[0].product.name).toBe('Panjabi A');
    expect(detail.exchangeOfOrder.items[0].variant.sku).toBe('SKU-v1');
    expect(detail.createdAt.toISOString()).toBe('2026-12-01T10:00:00.000Z');
    // displayId fallback resolves A's ORD-1, never B's
    const byDisplay: any = await orders.findOneDetail(A, 'ORD-1');
    expect(byDisplay.id).toBe('o1');
    const bDetail: any = await orders.findOneDetail(B, 'ORD-1');
    expect(bDetail.id).toBe('o-b');
    await expect(orders.findOneDetail(A, 'nope')).resolves.toBeNull();
    // cross-tenant traps read as null, never B data
    const trap: any = await orders.findOneDetail(A, 'o-trap');
    expect(trap.exchangeOfOrder).toBeNull();
    expect(trap.items[0].product).toBeNull();
    expect(trap.items[0].combo).toBeNull();
  });
  it('orders timeline/recorder lookups isolation', async () => {
    assertZeroDiff('emails', [{ id: 'u1', email: 'staff@x' }], await orders.userEmailsByIds(A, ['u1', 'u-b']));
    assertZeroDiff('names', [{ id: 'u1', firstName: 'Staff', lastName: 'One' }], await orders.userNamesByIds(A, ['u1']));
  });
  it('customers extras zero-diff + isolation, no money read', async () => {
    assertZeroDiff('linked', {
      profilePhone: '+8801812345678',
      rows: [
        { phone: '+8801812345678', source: 'primary' },
        { phone: '+8801912345678', source: 'secondary' },
      ],
    }, await customers.linkedPhoneParts(A, 'cp1'));
    const now = new Date('2026-12-17T00:00:00Z');
    assertZeroDiff('blockedPhones', [{ id: 'bp1', phone: '+8801912345678' }],
      await customers.blockedPhones(A, ['+8801812345678', '+8801912345678', '+8801712345678'], now));
    assertZeroDiff('blockedIps', [{ id: 'bi1', ip: '1.2.3.4', reason: 'fraud' }],
      await customers.blockedIps(A, ['1.2.3.4', '5.6.7.8'], now));
    const ips = await customers.orderIpRows(A, 'cp1');
    expect(ips.map((r) => r.displayId)).toContain('ORD-1');
    expect(ips.map((r) => r.displayId)).not.toContain('ORD-T');
    assertZeroDiff('profileIp', { lastOrderIp: '5.6.7.8' }, await customers.profileLastOrderIp(A, 'cp1'));
    const addresses = await customers.customerAddresses(A, 'cp1');
    expect(addresses.map((a) => a.id)).toEqual(['addr2', 'addr1']); // type asc: BILLING, SHIPPING
    expect(addresses[1].createdAt.toISOString()).toBe('2026-12-01T10:00:00.000Z');
    const statuses = await customers.orderStatuses(A);
    expect(statuses.map((s) => s.name).sort()).toEqual(['Cancelled', 'Delivered']);
    // SALE+live only: delivered o-ex,o0,o1,o-trap = 4; cancelled o2 = 1
    await expect(customers.orderCountByStatuses(A, 'cp1', ['st-delivered'])).resolves.toBe(4);
    await expect(customers.orderCountByStatuses(A, 'cp1', ['st-cancelled'])).resolves.toBe(1);
    assertZeroDiff('suspended', { id: 'cust1', betterAuthUserId: null },
      await customers.suspendedUserByPhone(A, '+8801812345678'));
    assertZeroDiff('resolve', [{ phone: '+8801812345678', customerProfileId: 'cp1' }],
      await customers.customerPhonesByPhones(A, ['+8801812345678']));
    assertZeroDiff('summaryUser', { id: 'cust1', firstName: 'Cust', lastName: 'One', phoneNumber: '+8801812345678', betterAuthUserId: null },
      await customers.summaryUser(A, { variants: ['01812345678', '+8801812345678'] }));
    assertZeroDiff('linkedId', { customerProfileId: 'cp1' },
      await customers.linkedCustomerIdByVariants(A, ['+8801912345678']));
    // isolation: B sees only B rows
    await expect(customers.customerAddresses(B, 'cp1')).resolves.toEqual([]);
    await expect(customers.orderCountByStatuses(B, 'cp1', ['st-delivered'])).resolves.toBe(0);
  });
  it('employees identity/bank/employed zero-diff + isolation', async () => {
    const parts = await employees.identityParts(A, ['cu1']);
    assertZeroDiff('profiles', [{ betterAuthUserId: 'cu1', firstName: 'Staff', lastName: 'One', email: 'staff@x' }], parts.profiles);
    expect(parts.overrides).toHaveLength(1);
    expect(parts.overrides[0]).toMatchObject({ id: 'ov1', overridePermissions: ['orders.view'], deniedPermissions: [] });
    expect(parts.overrides[0].createdAt.toISOString()).toBe('2026-12-01T10:00:00.000Z');
    const bank = await employees.bankAccountsForEmployee(A, 'e1');
    expect(bank?.map((b) => b.id)).toEqual(['ba1', 'ba2']);
    await expect(employees.bankAccountsForEmployee(A, 'e-b')).resolves.toBeNull();
    await expect(employees.bankAccountsForEmployee(B, 'e1')).resolves.toBeNull();
    assertZeroDiff('employed', [{ betterAuthUserId: 'cu1' }], await employees.employedCentralIds(A, ['cu1', 'cu-x']));
  });
});
