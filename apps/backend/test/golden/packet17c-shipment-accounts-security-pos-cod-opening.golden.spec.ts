import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '../../src/database/shared-types';
import { Pool } from 'pg';
import { AccountsDrizzleRepository } from '../../src/accounts/accounts-drizzle.repository';
import { CodMismatchDrizzleRepository } from '../../src/cod-mismatch/cod-mismatch-drizzle.repository';
import { OpeningBalancesDrizzleRepository } from '../../src/opening-balances/opening-balances-drizzle.repository';
import { PosAnalyticsDrizzleRepository } from '../../src/pos-analytics/pos-analytics-drizzle.repository';
import { SecurityDrizzleRepository } from '../../src/security/security-drizzle.repository';
import { ShipmentDrizzleRepository } from '../../src/shipment/shipment-drizzle.repository';
import { assertZeroDiff } from './canonical';
import {
  bootPacket10,
  expectRlsPosture,
  TENANT_A,
  TENANT_B,
  W,
  type Packet10Db,
} from './packet10-harness';

/**
 * Golden equivalence + isolation, packet17-C (DEC-22): owed
 * real-DB proof for packet16 dual-path reads shipment.reads /
 * accounts.reads / security.reads / pos-analytics.reads /
 * cod-mismatch.reads / opening-balances.reads (flags OFF).
 * Old path = REAL PrismaClient (adapter-pg, tenant GUC via pool
 * options, RLS alone, exact service where/include/select/orderBy
 * shapes; id/code tiebreaker added to old orderBy only where the
 * repo pins one inside a Prisma-unspecified order). New path =
 * repositories on withTenant. Tenant B holds traps (same ids,
 * B-SECRET markers, B children pointing at A parent/order ids);
 * tenant A rows reference B-only ids (customer/status/product/
 * variant/combo/showroom/account) which must resolve null.
 * pos-analytics repo returns a narrowed subset with money as
 * exact ::text strings, so its Prisma twin is normalised to that
 * subset (Decimal -> toFixed(2)); repo strings asserted exact.
 * Traps: Decimal scale/0.00/negative/max, JSON-null vs SQL-NULL,
 * createdAt ties, ILIKE literal %_ (intentional divergence),
 * range-end lte boundary, cursor chunking, enum-order chart.
 */

const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TABLES = [
  'User',
  'CustomerProfile',
  'Product',
  'ProductVariant',
  'Combo',
  'PosSession',
  'OrderStatus',
  'Order',
  'OrderItem',
  'Payment',
  'CodMismatchAlert',
  'Shipment',
  'Refund',
  'BlockedIp',
  'BlockedPhone',
  'Account',
  'OpeningBalance',
  'Warehouse',
];
const zd = (label: string, a: unknown, b: unknown) =>
  assertZeroDiff(label, a, b);
const dec2 = (v: unknown) => new Decimal(v as string).toFixed(2);

let h: Packet10Db;
let shipment: ShipmentDrizzleRepository;
let accounts: AccountsDrizzleRepository;
let security: SecurityDrizzleRepository;
let pos: PosAnalyticsDrizzleRepository;
let cod: CodMismatchDrizzleRepository;
let opening: OpeningBalancesDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
let prismaPool: Pool;

const ord = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  displayId: `D-${id}`,
  kind: 'SALE',
  stockRestored: false,
  customerId: null,
  statusId: 'st-a1',
  subtotal: '1000.00',
  shippingCharge: '60.00',
  discount: '50.00',
  discountType: 'fixed',
  autoDiscount: '0.00',
  autoDiscountBreakdown: null,
  total: '1010.00',
  shippingAddress: { city: 'ঢাকা', area: 'মিরপুর' },
  billingAddress: null,
  customerNotes: null,
  officeNotes: null,
  courierService: null,
  timeline: [{ at: '2026-12-10', event: 'created' }],
  createdAt: W('2026-12-10'),
  updatedAt: W('2026-12-10'),
  guestName: null,
  guestPhone: null,
  paymentOptionType: 'CASH_ON_DELIVERY',
  source: 'POS',
  salesChannel: 'POS',
  channel: 'POS',
  posSessionId: 'sess-a1',
  paymentStatus: 'PAID',
  paymentProof: null,
  partialAmount: null,
  shippingChargeOverridden: false,
  shippingCost: null,
  trashedAt: null,
  exchangedCreditAmount: null,
  settlementDelta: null,
  attribution: {},
  salesChannelType: 'OFFLINE',
  marketingChannel: 'OTHER',
  ingestFlags: [],
  storeMetadata: null,
  ...over,
});
const item = (
  id: string,
  orderId: string,
  over: Record<string, unknown> = {},
) => ({
  id,
  orderId,
  productId: null,
  variantId: null,
  comboId: null,
  comboSelection: null,
  customization: null,
  addonAmount: null,
  addonCostAmount: null,
  quantity: 1,
  price: '100.00',
  costSnapshot: null,
  costType: null,
  isManual: false,
  manualName: null,
  skuSnapshot: null,
  managedStockReserved: false,
  managedStockDeducted: false,
  sourceWarehouseId: null,
  sourceOrderItemId: null,
  createdAt: W('2026-12-10'),
  ...over,
});
const acct = (
  id: string,
  code: string,
  type: string,
  over: Record<string, unknown> = {},
) => ({
  id,
  code,
  name: `Account ${code}`,
  type,
  parentId: null,
  description: null,
  isActive: true,
  isGroup: false,
  isSystem: false,
  createdBy: null,
  updatedBy: null,
  createdAt: W('2026-12-01'),
  updatedAt: W('2026-12-01'),
  ...over,
});
const ship = (
  id: string,
  orderId: string,
  over: Record<string, unknown> = {},
) => ({
  id,
  orderId,
  trackingNo: `TRK-${id}`,
  courier: 'Steadfast',
  status: 'pending',
  createdAt: W('2026-12-12'),
  updatedAt: W('2026-12-12'),
  ...over,
});

async function seedAll() {
  await h.seed(TENANT_A, 'Warehouse', [
    {
      id: 'wh-a1',
      name: 'Gulshan Showroom',
      slug: 'gulshan',
      type: 'showroom',
      country: 'BD',
      isActive: true,
      createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-01'),
    },
    {
      id: 'wh-a2',
      name: 'Central Storage',
      slug: 'central',
      type: 'storage',
      country: 'BD',
      isActive: true,
      createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-01'),
    },
  ]);
  await h.seed(TENANT_B, 'Warehouse', [
    {
      id: 'wh-a1',
      name: 'B-SECRET',
      slug: 'b-secret',
      type: 'showroom',
      country: 'BD',
      isActive: true,
      createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-01'),
    },
    {
      id: 'wh-b1',
      name: 'B-SECRET showroom',
      slug: 'b1',
      type: 'showroom',
      country: 'BD',
      isActive: true,
      createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-01'),
    },
  ]);
  const usr = (id: string, firstName: string, lastName: string) => ({
    id,
    firstName,
    lastName,
    username: id,
    email: `${id}@example.test`,
    phoneNumber: '+8801000000000',
    emailVerified: true,
    betterAuthUserId: null,
    status: 'active',
    createdAt: W('2026-12-01'),
    updatedAt: W('2026-12-01'),
  });
  await h.seed(TENANT_A, 'User', [
    usr('cash-a1', 'Arif', 'Khan'),
    usr('cash-a2', 'বেলাল', 'Hossain'),
  ]);
  await h.seed(TENANT_B, 'User', [
    usr('cash-a1', 'B-SECRET', 'X'),
    usr('cash-b1', 'B-SECRET', 'Y'),
  ]);
  await h.seed(TENANT_A, 'CustomerProfile', [
    {
      id: 'cust-a1',
      phone: '+8801711111111',
      email: 'rahim@example.test',
      name: 'রহিম উদ্দিন',
      createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-01'),
    },
  ]);
  await h.seed(TENANT_B, 'CustomerProfile', [
    {
      id: 'cust-a1',
      phone: '+8801799999999',
      email: 'b@example.test',
      name: 'B-SECRET',
      createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-01'),
    },
    {
      id: 'cust-b1',
      phone: '+8801788888888',
      email: null,
      name: 'B-SECRET only',
      createdAt: W('2026-12-01'),
      updatedAt: W('2026-12-01'),
    },
  ]);
  const prod = (id: string, name: string, images: unknown) => ({
    id,
    name,
    slug: id,
    type: 'simple',
    basePrice: '500.00',
    salePrice: null,
    effectivePrice: '450.00',
    sku: `SKU-${id}`,
    stock: 10, // managedStockQuantity @map("stock") availabilityMode: 'MANAGED_STOCK',
    images,
    isFeatured: false,
    isActive: true,
    status: 'active',
    manageStock: true,
    syncManagedStock: false,
    reservedStock: 0,
    createdAt: W('2026-12-01'),
    updatedAt: W('2026-12-01'),
  });
  await h.seed(TENANT_A, 'Product', [
    prod('prod-a1', 'পাঞ্জাবি', ['a.jpg', 'b.jpg']),
    prod('prod-a2', 'No Image Product', null),
  ]);
  await h.seed(TENANT_B, 'Product', [
    prod('prod-a1', 'B-SECRET', ['secret.jpg']),
    prod('prod-b1', 'B-SECRET only', ['secret.jpg']),
  ]);
  const variant = (id: string, productId: string, sku: string) => ({
    id,
    productId,
    sku,
    sortOrder: 0,
    price: '450.00',
    salePrice: null,
    stock: 5, // managedStockQuantity @map("stock") isActive: true, reservedStock: 0,
    createdAt: W('2026-12-01'),
    updatedAt: W('2026-12-01'),
  });
  await h.seed(TENANT_A, 'ProductVariant', [
    variant('var-a1', 'prod-a1', 'PANJ-M'),
    // Variant visible, its product B-only -> product: null.
    variant('var-a2', 'prod-b1', 'CROSS-SKU'),
  ]);
  await h.seed(TENANT_B, 'ProductVariant', [
    variant('var-b1', 'prod-b1', 'B-SECRET'),
  ]);
  const combo = (id: string, name: string) => ({
    id,
    name,
    slug: id,
    basePrice: '900.00',
    isFeatured: false,
    isActive: true,
    manageStock: false,
    stock: 0,
    reservedStock: 0,
    createdAt: W('2026-12-01'),
    updatedAt: W('2026-12-01'),
  });
  await h.seed(TENANT_A, 'Combo', [combo('combo-a1', 'Eid Combo')]);
  await h.seed(TENANT_B, 'Combo', [combo('combo-b1', 'B-SECRET combo')]);
  const status = (id: string, name: string) => ({
    id,
    name,
    color: '#000000',
    isInitial: false,
    isFinal: false,
    sortOrder: 0,
    createdAt: W('2026-12-01'),
  });
  await h.seed(TENANT_A, 'OrderStatus', [
    status('st-a1', 'Completed'),
    status('st-a2', 'Cancelled'),
  ]);
  await h.seed(TENANT_B, 'OrderStatus', [status('st-b1', 'B-SECRET status')]);
  const sess = (
    id: string,
    showroomId: string,
    cashierId: string,
    st: string,
  ) => ({
    id,
    showroomId,
    cashierId,
    openingBalance: '1000.00',
    closingBalance: null,
    expectedBalance: null,
    status: st,
    terminalId: null,
    openedAt: W('2026-12-10'),
    closedAt: null,
    notes: null,
    createdAt: W('2026-12-10'),
    updatedAt: W('2026-12-10'),
  });
  await h.seed(TENANT_A, 'PosSession', [
    sess('sess-a1', 'wh-a1', 'cash-a1', 'open'),
    sess('sess-a2', 'wh-a2', 'cash-a2', 'closed'),
    // Showroom B-only: required-relation orphan (probed below).
    sess('sess-a3', 'wh-b1', 'cash-a1', 'open'),
    sess('sess-a4', 'wh-a1', 'cash-a2', 'open'),
  ]);
  await h.seed(TENANT_B, 'PosSession', [
    sess('sess-b1', 'wh-b1', 'cash-b1', 'open'),
  ]);

  await h.seed(TENANT_A, 'Order', [
    ord('o-a1', { customerId: 'cust-a1', guestName: null }),
    // Cross-tenant customer + status; range-end boundary (exact lte).
    ord('o-a2', {
      customerId: 'cust-b1',
      statusId: 'st-b1',
      guestName: 'Guest গেস্ট',
      guestPhone: '+8801722222222',
      total: '0.00',
      discount: '0.00',
      createdAt: W('2026-12-11'),
      updatedAt: W('2026-12-11'),
      ingestFlags: ['flag-x'],
      autoDiscountBreakdown: { rule: 'eid' },
      partialAmount: '10.50',
      shippingCost: '45.25',
      settlementDelta: '-5.75',
    }),
    // After range end; shipment order.
    ord('o-a3', {
      createdAt: '2026-12-11 10:00:01',
      updatedAt: '2026-12-11 10:00:01',
    }),
    ord('o-a4', { trashedAt: W('2026-12-12') }),
    ord('o-a5', {
      source: 'ECOMMERCE',
      salesChannel: 'WEBSITE',
      channel: 'WEBSITE',
    }),
    ord('o-a6', { kind: 'RETURN' }),
    ord('o-a7', { paymentStatus: 'PENDING' }),
    ord('o-a8', { posSessionId: 'sess-a2' }),
    ord('o-a9', {
      posSessionId: 'sess-a4',
      createdAt: W('2026-12-09'),
      updatedAt: W('2026-12-09'),
    }),
  ]);
  await h.seed(TENANT_B, 'Order', [
    ord('o-a1', {
      customerId: 'cust-a1',
      total: '77777.77',
      guestName: 'B-SECRET',
    }),
    ord('o-b-only', { posSessionId: 'sess-b1', guestName: 'B-SECRET only' }),
  ]);
  // o-a1 autoDiscountBreakdown must be JSON-null, not SQL NULL.
  await h.db.withTenant(TENANT_A, async (tx) => {
    await tx.query(
      `UPDATE "Order" SET "autoDiscountBreakdown" = 'null'::jsonb WHERE id = $1`,
      ['o-a1'],
    );
  });

  await h.seed(TENANT_A, 'OrderItem', [
    item('i-a1', 'o-a1', {
      productId: 'prod-a1',
      quantity: 2,
      price: '400.00',
      addonAmount: '20.00',
      costSnapshot: '250.00',
    }),
    item('i-a2', 'o-a1', { variantId: 'var-a1', quantity: 1, price: '200.00' }),
    item('i-a3', 'o-a1', { comboId: 'combo-a1', quantity: 1, price: '0.00' }),
    // All joined rows B-only -> product/variant/combo null.
    item('i-a4', 'o-a2', {
      productId: 'prod-b1',
      variantId: 'var-b1',
      comboId: 'combo-b1',
      price: '10.00',
    }),
    item('i-a5', 'o-a2', { variantId: 'var-a2', price: '20.00' }),
    item('i-a6', 'o-a3', { productId: 'prod-a2', price: '99.99' }),
  ]);
  await h.seed(TENANT_B, 'OrderItem', [
    item('i-a1', 'o-a1', { productId: 'prod-a1', price: '666.66' }),
    item('i-b1', 'o-a1', { productId: 'prod-b1', price: '666.66' }),
  ]);
  const pay = (
    id: string,
    orderId: string,
    over: Record<string, unknown> = {},
  ) => ({
    id,
    orderId,
    gatewayCode: 'bkash',
    amount: '600.00',
    recordedAt: W('2026-12-10'),
    status: 'PAID',
    verifiedAt: W('2026-12-10'),
    createdAt: W('2026-12-10'),
    ...over,
  });
  await h.seed(TENANT_A, 'Payment', [
    pay('pay-a1', 'o-a1'),
    pay('pay-a2', 'o-a1', {
      gatewayCode: 'cash',
      amount: '410.00',
      verifiedAt: null,
    }),
    pay('pay-a3', 'o-a2', {
      status: 'PENDING',
      amount: '0.00',
      verifiedAt: null,
    }),
  ]);
  await h.seed(TENANT_B, 'Payment', [
    pay('pay-b1', 'o-a1', { amount: '666.66' }),
  ]);
  const refund = (
    id: string,
    orderId: string,
    over: Record<string, unknown> = {},
  ) => ({
    id,
    orderId,
    amount: '100.00',
    status: 'completed',
    processedAt: W('2026-12-10'),
    createdAt: W('2026-12-10'),
    updatedAt: W('2026-12-10'),
    ...over,
  });
  await h.seed(TENANT_A, 'Refund', [
    refund('ref-a1', 'o-a1'),
    refund('ref-a2', 'o-a1', {
      status: 'pending',
      amount: '50.00',
      processedAt: null,
    }),
  ]);
  await h.seed(TENANT_B, 'Refund', [
    refund('ref-b1', 'o-a1', { amount: '666.66' }),
  ]);

  await h.seed(TENANT_A, 'Shipment', [
    ship('s-a1', 'o-a1', { trackingNo: 'TRK%_1', status: 'shipped' }),
    // createdAt tie with s-a1 -> id ASC.
    ship('s-a2', 'o-a2', { trackingNo: 'trk-2', courier: 'Pathao' }),
    ship('s-a3', 'o-a3', {
      trackingNo: 'TRK-3',
      courier: 'steadfast express',
      status: 'delivered',
      createdAt: W('2026-12-10'),
      updatedAt: W('2026-12-10'),
    }),
    ship('s-a4', 'o-a4', {
      trackingNo: null,
      courier: null,
      createdAt: W('2026-12-09'),
      updatedAt: W('2026-12-09'),
    }),
  ]);
  await h.seed(TENANT_B, 'Shipment', [
    ship('s-a1', 'o-a1', { trackingNo: 'B-SECRET' }),
    ship('s-b1', 'o-b-only', { trackingNo: 'B-SECRET' }),
  ]);

  await h.seed(TENANT_A, 'Account', [
    acct('acc-root', '1000', 'asset', { isGroup: true, name: 'Assets সম্পদ' }),
    acct('acc-child1', '1010', 'asset', { parentId: 'acc-root' }),
    // Cross-type child: type-filtered findAll still includes it
    // under its parent (Prisma include semantics).
    acct('acc-child2', '1020', 'liability', { parentId: 'acc-root' }),
    acct('acc-grand', '1011', 'asset', { parentId: 'acc-child1' }),
    acct('acc-liab', '2000', 'liability'),
    acct('acc-eq', '3000', 'equity'),
    acct('acc-inc', '4000', 'income'),
    acct('acc-exp', '5000', 'expense'),
    // Duplicate code tie (prod @@unique forbids; golden PK allows)
    // -> id ASC inside the tie.
    acct('acc-tie2', '6000', 'expense'),
    acct('acc-tie1', '6000', 'expense'),
  ]);
  await h.seed(TENANT_B, 'Account', [
    acct('acc-root', '1000', 'asset', { name: 'B-SECRET' }),
    acct('acc-bchild', '1090', 'asset', {
      parentId: 'acc-root',
      name: 'B-SECRET child',
    }),
    acct('acc-b-only', '7000', 'asset', { name: 'B-SECRET only' }),
  ]);

  const bip = (id: string, isActive: boolean, autoBlocked: boolean) => ({
    id,
    ip: `203.0.113.${id.slice(-1)}`,
    blockType: 'manual',
    reason: null,
    blockedAt: W('2026-12-10'),
    blockedBy: null,
    isActive,
    whitelisted: false,
    autoBlocked,
    expiresAt: null,
    createdAt: W('2026-12-10'),
    updatedAt: W('2026-12-10'),
  });
  await h.seed(TENANT_A, 'BlockedIp', [
    bip('ip1', true, true),
    bip('ip2', true, false),
    bip('ip3', false, true),
    bip('ip4', false, false),
  ]);
  await h.seed(TENANT_B, 'BlockedIp', [
    bip('ip1', true, true),
    bip('ip9', true, true),
  ]);
  const bph = (id: string, isActive: boolean, autoBlocked: boolean) => ({
    id,
    phone: `+880170000000${id.slice(-1)}`,
    reason: null,
    blockedAt: W('2026-12-10'),
    blockedBy: null,
    isActive,
    whitelisted: false,
    autoBlocked,
    expiresAt: null,
    createdAt: W('2026-12-10'),
    updatedAt: W('2026-12-10'),
  });
  await h.seed(TENANT_A, 'BlockedPhone', [
    bph('ph1', true, true),
    bph('ph2', true, true),
    bph('ph3', true, false),
    bph('ph4', false, true),
  ]);
  await h.seed(TENANT_B, 'BlockedPhone', [bph('ph9', true, true)]);

  const codRow = (
    id: string,
    orderId: string,
    over: Record<string, unknown> = {},
  ) => ({
    id,
    orderId,
    courier: 'steadfast',
    consignmentId: `CN-${id}`,
    courierAmount: '950.00',
    systemDue: '1000.00',
    status: 'open',
    resolvedBy: null,
    resolvedAt: null,
    createdAt: W('2026-12-12'),
    updatedAt: W('2026-12-12'),
    ...over,
  });
  await h.seed(TENANT_A, 'CodMismatchAlert', [
    codRow('cod-a1', 'o-a1'),
    codRow('cod-a2', 'o-a1', {
      courierAmount: '0.00',
      systemDue: '-50.25',
      status: 'resolved',
      resolvedBy: 'cash-a1',
      resolvedAt: W('2026-12-13'),
      createdAt: W('2026-12-11'),
      updatedAt: W('2026-12-13'),
    }),
    // createdAt tie with cod-a1 -> id ASC; max Decimal(10,2).
    codRow('cod-a3', 'o-a1', {
      courierAmount: '99999999.99',
      systemDue: '99999999.99',
      status: 'cleared',
    }),
    codRow('cod-a4', 'o-a2'),
  ]);
  await h.seed(TENANT_B, 'CodMismatchAlert', [
    codRow('cod-a1', 'o-a1', { courierAmount: '666.66' }),
    codRow('cod-b1', 'o-a1', { courierAmount: '666.66' }),
  ]);

  const ob = (
    id: string,
    accountId: string,
    periodId: string,
    over: Record<string, unknown> = {},
  ) => ({
    id,
    accountId,
    periodId,
    debit: '1234.50',
    credit: '0.00',
    createdAt: W('2026-12-01'),
    updatedAt: W('2026-12-01'),
    ...over,
  });
  await h.seed(TENANT_A, 'OpeningBalance', [
    ob('ob-a1', 'acc-child1', 'per-a1'),
    ob('ob-a2', 'acc-inc', 'per-a1', {
      debit: '0.00',
      credit: '999999999999.99',
    }),
    ob('ob-a4', 'acc-child1', 'per-a2'),
  ]);
  await h.seed(TENANT_B, 'OpeningBalance', [
    ob('ob-a1', 'acc-root', 'per-a1', { debit: '666.66' }),
    ob('ob-b1', 'acc-root', 'per-a1', { debit: '666.66' }),
  ]);
}

beforeAll(async () => {
  h = await bootPacket10(
    'packet17c-shipment-accounts-security-pos-cod-opening-schema.sql',
    'packet17c',
  );
  shipment = new ShipmentDrizzleRepository(h.db);
  accounts = new AccountsDrizzleRepository(h.db);
  security = new SecurityDrizzleRepository(h.db);
  pos = new PosAnalyticsDrizzleRepository(h.db);
  cod = new CodMismatchDrizzleRepository(h.db);
  opening = new OpeningBalancesDrizzleRepository(h.db);
  await seedAll();
  prismaPool = new Pool({
    connectionString: h.golden.appUrl,
    options: `-c app.tenant_id=${TENANT_A}`,
    max: 2,
  });
  prismaPool.on('error', () => undefined);
  prismaA = new PrismaClient({ adapter: new PrismaPg(prismaPool) });
}, 120_000);

afterAll(async () => {
  await prismaA?.$disconnect().catch(() => undefined);
  await prismaPool?.end().catch(() => undefined);
  await h?.stop();
});

const ORDER_INCLUDE = {
  customer: { select: { id: true, name: true, email: true, phone: true } },
  items: {
    include: { product: { select: { id: true, name: true, images: true } } },
    orderBy: { id: 'asc' },
  },
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const prismaShipments = (where: any, skip?: number, take?: number) =>
  prismaA.shipment.findMany({
    where,
    skip,
    take,
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    include: { order: { include: ORDER_INCLUDE } },
  });

describe('packet17c shipment/accounts/security/pos/cod/opening golden', () => {
  it('RLS posture FORCE + policy + no-GUC 0 rows', async () => {
    await expectRlsPosture(h, TABLES, 'Shipment');
  });

  it('shipment findAllPage zero-diff vs Prisma: shape, Decimal, JSON-null, tie, pagination', async () => {
    const page1 = await shipment.findAllPage(TENANT_A, { page: 1, perPage: 3 });
    expect(page1.total).toBe(4);
    expect(page1.total).toBe(await prismaA.shipment.count({ where: {} }));
    zd('findAllPage page1', await prismaShipments({}, 0, 3), page1.data);
    expect(page1.data.map((r) => r.id)).toEqual(['s-a1', 's-a2', 's-a3']);
    const page2 = await shipment.findAllPage(TENANT_A, { page: 2, perPage: 3 });
    zd('findAllPage page2', await prismaShipments({}, 3, 3), page2.data);
    expect(page2.data.map((r) => r.id)).toEqual(['s-a4']);
    // Cross-tenant customer on o-a2 reads null, never B-SECRET.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((page1.data[1].order as any).customer).toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((page1.data[0].order as any).autoDiscountBreakdown).toBeNull();
    expect(JSON.stringify(page1)).not.toContain('B-SECRET');
    expect(Object.keys(page1.data[0]).sort()).toEqual([
      'courier',
      'createdAt',
      'id',
      'order',
      'orderId',
      'status',
      'tenantId',
      'trackingNo',
      'updatedAt',
    ]);
    expect(
      await shipment.findAllPage(TENANT_C, { page: 1, perPage: 20 }),
    ).toEqual({ data: [], total: 0 });
  });

  it('shipment filters search/courier/status zero-diff; %_ literal divergence pinned', async () => {
    const cases: [Record<string, string>, string[]][] = [
      [{ search: 'trk' }, ['s-a1', 's-a2', 's-a3']],
      [{ search: 'TRK-3' }, ['s-a3']],
      [{ search: 'o-a2' }, ['s-a2']],
      [{ courier: 'steadfast' }, ['s-a1', 's-a3']],
      [{ courier: 'PATHAO' }, ['s-a2']],
      [{ status: 'pending' }, ['s-a2', 's-a4']],
      [{ status: 'shipped', courier: 'pathao' }, []],
      [{ search: 'no-such' }, []],
    ];
    for (const [q, ids] of cases) {
      const got = await shipment.findAllPage(TENANT_A, {
        page: 1,
        perPage: 20,
        ...q,
      });
      expect(got.data.map((r) => r.id)).toEqual(ids);
      expect(got.total).toBe(ids.length);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const where: any = {};
      if (q.search) {
        where.OR = [
          { trackingNo: { contains: q.search, mode: 'insensitive' } },
          { orderId: { contains: q.search, mode: 'insensitive' } },
        ];
      }
      if (q.courier)
        where.courier = { contains: q.courier, mode: 'insensitive' };
      if (q.status) where.status = q.status;
      zd(
        `shipment ${JSON.stringify(q)}`,
        await prismaShipments(where),
        got.data,
      );
    }
    // INTENTIONAL divergence (packet16 pinned): Prisma contains
    // leaves %_ as LIKE wildcards; repo escapes literal.
    const lit = await shipment.findAllPage(TENANT_A, {
      page: 1,
      perPage: 20,
      search: '%_',
    });
    expect(lit.data.map((r) => r.id)).toEqual(['s-a1']);
    const old = await prismaShipments({
      OR: [
        { trackingNo: { contains: '%_', mode: 'insensitive' } },
        { orderId: { contains: '%_', mode: 'insensitive' } },
      ],
    });
    // %_ wildcard matches every trackingNo/orderId (incl. s-a4
    // via orderId alone, trackingNo NULL).
    expect(old.map((r: { id: string }) => r.id)).toEqual([
      's-a1',
      's-a2',
      's-a3',
      's-a4',
    ]);
  });

  it('shipment findByOrderId zero-diff + isolation', async () => {
    zd(
      'findByOrderId o-a1',
      await prismaA.shipment.findFirst({
        where: { orderId: 'o-a1' },
        include: { order: { include: ORDER_INCLUDE } },
      }),
      await shipment.findByOrderId(TENANT_A, 'o-a1'),
    );
    expect(await shipment.findByOrderId(TENANT_A, 'o-b-only')).toBeNull();
    expect(await shipment.findByOrderId(TENANT_A, 'o-none')).toBeNull();
    expect(await shipment.findByOrderId(TENANT_C, 'o-a1')).toBeNull();
  });

  it('accounts findAll/findOne zero-diff vs Prisma: children, cross-type child, code tie', async () => {
    const include = {
      children: { orderBy: [{ code: 'asc' }, { id: 'asc' }] },
    };
    const got = await accounts.findAll(TENANT_A);
    zd(
      'accounts findAll',
      await prismaA.account.findMany({
        where: {},
        include,
        orderBy: [{ code: 'asc' }, { id: 'asc' }],
      }),
      got,
    );
    expect(got.map((a) => a.id)).toEqual([
      'acc-root',
      'acc-child1',
      'acc-grand',
      'acc-child2',
      'acc-liab',
      'acc-eq',
      'acc-inc',
      'acc-exp',
      'acc-tie1',
      'acc-tie2',
    ]);
    // Children carry no nested children key; B child never leaks.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const root = got[0] as any;
    expect(root.children.map((c: { id: string }) => c.id)).toEqual([
      'acc-child1',
      'acc-child2',
    ]);
    expect(root.children[0]).not.toHaveProperty('children');
    expect(JSON.stringify(got)).not.toContain('B-SECRET');

    const assets = await accounts.findAll(TENANT_A, 'asset');
    zd(
      'accounts findAll asset',
      await prismaA.account.findMany({
        where: { type: 'asset' },
        include,
        orderBy: [{ code: 'asc' }, { id: 'asc' }],
      }),
      assets,
    );
    // Liability child still rides under asset parent (include).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(
      (assets[0] as any).children.map((c: { id: string }) => c.id),
    ).toEqual(['acc-child1', 'acc-child2']);

    zd(
      'accounts findOne',
      await prismaA.account.findFirst({
        where: { id: 'acc-child1' },
        include,
      }),
      await accounts.findOne(TENANT_A, 'acc-child1'),
    );
    expect(await accounts.findOne(TENANT_A, 'acc-b-only')).toBeNull();
    expect(await accounts.findOne(TENANT_C, 'acc-root')).toBeNull();
    expect(await accounts.findAll(TENANT_C)).toEqual([]);
  });

  it('accounts chart zero-diff vs Prisma: enum type order then code', async () => {
    const got = await accounts.findAllForChart(TENANT_A);
    zd(
      'chart',
      await prismaA.account.findMany({
        orderBy: [{ type: 'asc' }, { code: 'asc' }, { id: 'asc' }],
      }),
      got,
    );
    expect(got.map((a) => a.type)).toEqual([
      'asset',
      'asset',
      'asset',
      'liability',
      'liability',
      'equity',
      'income',
      'expense',
      'expense',
      'expense',
    ]);
    expect(await accounts.findAllForChart(TENANT_C)).toEqual([]);
  });

  it('security getAutoBlockStats zero-diff vs Prisma counts + isolation, no values selected', async () => {
    const [ipActive, ipAuto, phoneActive, phoneAuto] = await Promise.all([
      prismaA.blockedIp.count({ where: { isActive: true } }),
      prismaA.blockedIp.count({ where: { isActive: true, autoBlocked: true } }),
      prismaA.blockedPhone.count({ where: { isActive: true } }),
      prismaA.blockedPhone.count({
        where: { isActive: true, autoBlocked: true },
      }),
    ]);
    const got = await security.getAutoBlockStats(TENANT_A);
    zd(
      'autoBlockStats',
      {
        ipBlocks: { total: ipActive, auto: ipAuto },
        phoneBlocks: { total: phoneActive, auto: phoneAuto },
      },
      got,
    );
    expect(got).toEqual({
      ipBlocks: { total: 2, auto: 1 },
      phoneBlocks: { total: 3, auto: 2 },
    });
    expect(JSON.stringify(got)).not.toContain('203.0.113');
    expect(JSON.stringify(got)).not.toContain('+88017');
    expect(await security.getAutoBlockStats(TENANT_B)).toEqual({
      ipBlocks: { total: 2, auto: 2 },
      phoneBlocks: { total: 1, auto: 1 },
    });
    expect(await security.getAutoBlockStats(TENANT_C)).toEqual({
      ipBlocks: { total: 0, auto: 0 },
      phoneBlocks: { total: 0, auto: 0 },
    });
  });

  it('pos getSession subset zero-diff vs Prisma include + isolation', async () => {
    for (const id of ['sess-a1', 'sess-a2', 'sess-a4']) {
      const old = await prismaA.posSession.findFirst({
        where: { id },
        include: { showroom: true, cashier: true },
      });
      const got = await pos.getSession(TENANT_A, id);
      zd(
        `getSession ${id}`,
        {
          status: old.status,
          showroom: {
            id: old.showroom.id,
            name: old.showroom.name,
            slug: old.showroom.slug,
            type: old.showroom.type,
          },
        },
        got,
      );
    }
    expect((await pos.getSession(TENANT_A, 'sess-a2'))?.status).toBe('closed');
    expect((await pos.getSession(TENANT_A, 'sess-a2'))?.showroom?.type).toBe(
      'storage',
    );
    expect(await pos.getSession(TENANT_A, 'sess-b1')).toBeNull();
    expect(await pos.getSession(TENANT_A, 'sess-none')).toBeNull();
    expect(await pos.getSession(TENANT_C, 'sess-a1')).toBeNull();
    expect(
      JSON.stringify(await pos.getSession(TENANT_A, 'sess-a1')),
    ).not.toContain('B-SECRET');
  });

  it('pos fetchOrderChunk zero-diff vs Prisma: filters, boundary, joins, money strings', async () => {
    const rangeEnd = new Date('2026-12-11T10:00:00.000Z');
    const include = {
      status: { select: { name: true } },
      payments: {
        select: {
          status: true,
          amount: true,
          gatewayCode: true,
          verifiedAt: true,
          createdAt: true,
        },
        orderBy: { id: 'asc' },
      },
      refunds: {
        select: { amount: true, status: true, processedAt: true },
        orderBy: { id: 'asc' },
      },
      items: {
        select: {
          quantity: true,
          price: true,
          product: { select: { name: true } },
          variant: {
            select: { sku: true, product: { select: { name: true } } },
          },
          combo: { select: { name: true } },
        },
        orderBy: { id: 'asc' },
      },
      posSession: {
        select: {
          cashierId: true,
          cashier: { select: { firstName: true, lastName: true } },
        },
      },
      customer: { select: { name: true, phone: true } },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const normalise = (o: any) => ({
      id: o.id,
      displayId: o.displayId,
      kind: o.kind,
      source: o.source,
      paymentStatus: o.paymentStatus,
      trashedAt: o.trashedAt,
      total: dec2(o.total),
      discount: dec2(o.discount),
      guestName: o.guestName,
      guestPhone: o.guestPhone,
      createdAt: o.createdAt,
      status: o.status,
      customer: o.customer,
      posSession: o.posSession,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      payments: o.payments.map((p: any) => ({ ...p, amount: dec2(p.amount) })),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      refunds: o.refunds.map((r: any) => ({ ...r, amount: dec2(r.amount) })),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      items: o.items.map((i: any) => ({ ...i, price: dec2(i.price) })),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const prismaChunk = async (extra: any = {}, cursor?: string, take = 500) =>
      (
        await prismaA.order.findMany({
          where: {
            trashedAt: null,
            source: 'POS',
            kind: 'SALE',
            paymentStatus: 'PAID',
            createdAt: { lte: rangeEnd },
            posSession: { showroomId: 'wh-a1', ...extra },
          },
          take,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          orderBy: { id: 'asc' },
          include,
        })
      ).map(normalise);

    const got = await pos.fetchOrderChunk(TENANT_A, {
      showroomId: 'wh-a1',
      rangeEnd,
      take: 500,
    });
    zd('fetchOrderChunk wh-a1', await prismaChunk(), got);
    // o-a3 after rangeEnd, o-a4 trashed, o-a5 ECOMMERCE, o-a6
    // RETURN, o-a7 PENDING, o-a8 other showroom: all out.
    // o-a2 exactly at rangeEnd: in (lte).
    expect(got.map((o) => o.id)).toEqual(['o-a1', 'o-a2', 'o-a9']);
    expect(got[0].total).toBe('1010.00');
    expect(got[0].payments.map((p) => p.amount)).toEqual(['600.00', '410.00']);
    expect(got[0].posSession?.cashier).toEqual({
      firstName: 'Arif',
      lastName: 'Khan',
    });
    expect(got[0].customer?.name).toBe('রহিম উদ্দিন');
    // Cross-tenant joins on o-a2 resolve null, never B-SECRET.
    expect(got[1].status).toBeNull();
    expect(got[1].customer).toBeNull();
    expect(got[1].items[0]).toEqual({
      quantity: 1,
      price: '10.00',
      product: null,
      variant: null,
      combo: null,
    });
    expect(got[1].items[1].variant).toEqual({
      sku: 'CROSS-SKU',
      product: null,
    });
    expect(JSON.stringify(got)).not.toContain('B-SECRET');
    expect(JSON.stringify(got)).not.toContain('666.66');

    // Cursor + take chunking == Prisma cursor+skip 1.
    const chunk1 = await pos.fetchOrderChunk(TENANT_A, {
      showroomId: 'wh-a1',
      rangeEnd,
      take: 2,
    });
    zd('chunk take2', await prismaChunk({}, undefined, 2), chunk1);
    const chunk2 = await pos.fetchOrderChunk(TENANT_A, {
      showroomId: 'wh-a1',
      rangeEnd,
      cursor: 'o-a2',
      take: 2,
    });
    zd('chunk cursor', await prismaChunk({}, 'o-a2', 2), chunk2);
    expect(chunk2.map((o) => o.id)).toEqual(['o-a9']);
    expect(
      await pos.fetchOrderChunk(TENANT_A, {
        showroomId: 'wh-a1',
        rangeEnd,
        cursor: 'o-a9',
        take: 2,
      }),
    ).toEqual([]);

    // Mine scope: only sess-a1/cash-a1 orders.
    const mine = await pos.fetchOrderChunk(TENANT_A, {
      showroomId: 'wh-a1',
      mineCashierId: 'cash-a1',
      rangeEnd,
      take: 500,
    });
    zd('chunk mine', await prismaChunk({ cashierId: 'cash-a1' }), mine);
    expect(mine.map((o) => o.id)).toEqual(['o-a1', 'o-a2']);

    expect(
      await pos.fetchOrderChunk(TENANT_C, {
        showroomId: 'wh-a1',
        rangeEnd,
        take: 500,
      }),
    ).toEqual([]);
    expect(
      await pos.fetchOrderChunk(TENANT_A, {
        showroomId: 'wh-b1',
        rangeEnd,
        take: 500,
      }),
    ).toEqual([]);
  });

  it('cod listForOrder zero-diff vs Prisma: Decimal exact, tie, isolation', async () => {
    const got = await cod.listForOrder(TENANT_A, 'o-a1');
    zd(
      'listForOrder o-a1',
      await prismaA.codMismatchAlert.findMany({
        where: { orderId: 'o-a1' },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      }),
      got,
    );
    expect(got.map((r) => r.id)).toEqual(['cod-a1', 'cod-a3', 'cod-a2']);
    expect(got[0].courierAmount.toString()).toBe('950');
    expect(got[1].courierAmount.toFixed(2)).toBe('99999999.99');
    expect(got[2].systemDue.toFixed(2)).toBe('-50.25');
    expect(got[2].resolvedAt).toEqual(new Date('2026-12-13T10:00:00.000Z'));
    expect(JSON.stringify(got)).not.toContain('666.66');
    expect(await cod.listForOrder(TENANT_A, 'o-none')).toEqual([]);
    expect(await cod.listForOrder(TENANT_C, 'o-a1')).toEqual([]);
  });

  it('opening getBalances zero-diff vs Prisma: Decimal(14,2) max, period filter, isolation', async () => {
    const got = await opening.getBalances(TENANT_A, 'per-a1');
    zd(
      'getBalances per-a1',
      await prismaA.openingBalance.findMany({
        where: { periodId: 'per-a1' },
        include: { account: { select: { id: true, name: true, code: true } } },
        orderBy: { id: 'asc' },
      }),
      got,
    );
    expect(got.map((r) => r.id)).toEqual(['ob-a1', 'ob-a2']);
    expect(got[0].debit.toFixed(2)).toBe('1234.50');
    expect(got[1].credit.toFixed(2)).toBe('999999999999.99');
    expect(got[0].account).toEqual({
      id: 'acc-child1',
      name: 'Account 1010',
      code: '1010',
    });
    expect(JSON.stringify(got)).not.toContain('B-SECRET');
    expect(await opening.getBalances(TENANT_A, 'per-none')).toEqual([]);
    expect(await opening.getBalances(TENANT_C, 'per-a1')).toEqual([]);
  });

  // Required-relation orphans: A row pointing at a B-only parent.
  // Proven packet17c: Prisma include under RLS reads the required
  // parent as null (no drop, no throw) — repo matches exactly.
  it('orphan required relations zero-diff: shipment order / pos showroom / opening account', async () => {
    await h.seed(TENANT_A, 'Shipment', [
      ship('s-a5', 'o-b-only', {
        trackingNo: 'ORPHAN',
        createdAt: W('2026-12-08'),
        updatedAt: W('2026-12-08'),
      }),
    ]);
    const gotShip = await shipment.findByOrderId(TENANT_A, 'o-b-only');
    expect(gotShip?.order).toBeNull();
    zd(
      'orphan shipment',
      await prismaA.shipment.findFirst({
        where: { orderId: 'o-b-only' },
        include: { order: { include: ORDER_INCLUDE } },
      }),
      gotShip,
    );
    // List path too: orphan row present, order null, both paths.
    const list = await shipment.findAllPage(TENANT_A, { page: 1, perPage: 20 });
    expect(list.total).toBe(5);
    zd('orphan shipment list', await prismaShipments({}), list.data);

    const gotSess = await pos.getSession(TENANT_A, 'sess-a3');
    expect(gotSess).toEqual({ status: 'open', showroom: null });
    const oldSess = await prismaA.posSession.findFirst({
      where: { id: 'sess-a3' },
      include: { showroom: true, cashier: true },
    });
    expect(oldSess.showroom).toBeNull();
    zd('orphan session', { status: oldSess.status, showroom: null }, gotSess);

    await h.seed(TENANT_A, 'OpeningBalance', [
      {
        id: 'ob-a3',
        accountId: 'acc-b-only',
        periodId: 'per-a1',
        debit: '1.00',
        credit: '0.00',
        createdAt: W('2026-12-01'),
        updatedAt: W('2026-12-01'),
      },
    ]);
    const gotOb = await opening.getBalances(TENANT_A, 'per-a1');
    expect(gotOb.map((r) => r.id)).toEqual(['ob-a1', 'ob-a2', 'ob-a3']);
    expect(gotOb[2].account).toBeNull();
    zd(
      'orphan opening',
      await prismaA.openingBalance.findMany({
        where: { periodId: 'per-a1' },
        include: { account: { select: { id: true, name: true, code: true } } },
        orderBy: { id: 'asc' },
      }),
      gotOb,
    );
  });
});
