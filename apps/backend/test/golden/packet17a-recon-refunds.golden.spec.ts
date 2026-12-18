import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { ReconciliationDrizzleRepository } from '../../src/reconciliation/reconciliation-drizzle.repository';
import { RECEIVED_RETURN_STATUSES } from '../../src/reconciliation/reconciliation-finder.service';
import { RefundsDrizzleRepository } from '../../src/refunds/refunds-drizzle.repository';
import { assertZeroDiff, canonicalJson } from './canonical';
import {
  bootPacket10,
  expectRlsPosture,
  TENANT_A,
  TENANT_B,
  W,
  type Packet10Db,
} from './packet10-harness';

/**
 * Golden equivalence + isolation, packet17-A (DEC-22): owed
 * real-DB proof for packet16 dual-path reads reconciliation.reads
 * (43 Prisma sites in buildReport) + refunds.reads (3 sites),
 * flags OFF. Old path = REAL PrismaClient (adapter-pg, tenant GUC
 * via pool options, RLS alone, exact finder/service where/select
 * shapes; id tiebreaker added to old orderBy only where the repo
 * pins one, multiset compare where neither side orders).
 * New path = repositories on withTenant. Tenant B holds traps:
 * same ids with B-SECRET markers, B-only status/order/user rows
 * referenced from A (relation must narrow to invisible), B items
 * under an A orderId. Covers enum ::text, Json items/timeline
 * (array / [] / SQL-NULL / JSON-null), restored-evidence Map sums,
 * r5 items-equals-[] count, Q7/Q8 windows, refund Decimal(10,2)
 * exactness + LEFT JOIN null order/processor, empty in-lists.
 */

const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TABLES = [
  'Return', 'ManagedStockLedger', 'PhysicalInventoryLedger', 'Order',
  'OrderItem', 'Product', 'ProductVariant', 'PhysicalReservation',
  'ComboComponentPhysicalReservation', 'OrderStatus',
  'OrderItemComboComponent', 'Dispatch', 'PhysicalInventory',
  'CostingLot', 'CostingLotConsumption', 'Refund', 'User',
];
const zd = (label: string, a: unknown, b: unknown) =>
  assertZeroDiff(label, a, b);
/** Multiset zero-diff where neither path pins an order. */
const zdSet = (label: string, a: unknown[], b: unknown[]) => {
  const sort = (xs: unknown[]) =>
    [...xs].sort((x, y) => canonicalJson(x).localeCompare(canonicalJson(y)));
  assertZeroDiff(label, sort(a), sort(b));
};
const mapEntries = (m: Map<string, number>) =>
  [...m.entries()].sort(([x], [y]) => x.localeCompare(y));

let h: Packet10Db;
let recon: ReconciliationDrizzleRepository;
let refunds: RefundsDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
let prismaPool: Pool;

async function seedAll() {
  await h.seed(TENANT_A, 'OrderStatus', [
    { id: 'st-cancelled', name: 'Cancelled' },
    { id: 'st-returned', name: 'Returned' },
    { id: 'st-delivered', name: 'Delivered' },
    { id: 'st-partial', name: 'Partial' },
    { id: 'st-retpend', name: 'Return Pending' },
    { id: 'st-damaged', name: 'Damaged' },
    { id: 'st-pending', name: 'Pending' },
  ]);
  await h.seed(TENANT_B, 'OrderStatus', [
    { id: 'st-cancelled', name: 'B-SECRET-STATUS' },
    { id: 'st-bonly', name: 'Cancelled' },
  ]);

  const prod = (id: string, over: Record<string, unknown> = {}) => ({
    id, name: `Product ${id}`, type: 'simple', stock: 0, reservedStock: 0,
    availabilityMode: 'MANAGED_STOCK', manageStock: true, sku: null, ...over,
  });
  await h.seed(TENANT_A, 'Product', [
    prod('p1', { name: 'পাঞ্জাবি', stock: 10, reservedStock: 3, sku: 'SKU-1' }),
    prod('p2', {
      type: 'variable', stock: 5, availabilityMode: 'INVENTORY_CONTROLLED',
    }),
    prod('p3', { stock: -2, availabilityMode: 'INVENTORY_CONTROLLED' }),
    prod('p4', { availabilityMode: 'ALWAYS_IN_STOCK', manageStock: false }),
    prod('p5', { availabilityMode: 'ALWAYS_OUT_OF_STOCK', manageStock: false }),
    prod('p6', { stock: 7, reservedStock: 9, sku: 'SKU-6' }),
    prod('p7', { type: 'variable', stock: 100 }),
  ]);
  await h.seed(TENANT_B, 'Product', [
    prod('p1', {
      name: 'B-SECRET', stock: 999,
      availabilityMode: 'INVENTORY_CONTROLLED',
    }),
    prod('p-bonly', { name: 'B-SECRET' }),
  ]);
  const variant = (id: string, productId: string, over = {}) => ({
    id, productId, stock: 0, reservedStock: 0, sku: `V-${id}`, ...over,
  });
  await h.seed(TENANT_A, 'ProductVariant', [
    variant('v1', 'p2', { stock: 4, reservedStock: 1 }),
    variant('v2', 'p2', { stock: 0, reservedStock: 2 }),
    variant('v3', 'p7', { stock: 6 }),
    variant('v4', 'p7', { stock: 1 }),
    variant('v5', 'p1', { stock: 2, reservedStock: 5 }),
  ]);
  await h.seed(TENANT_B, 'ProductVariant', [
    variant('v1', 'p2', { stock: 999, sku: 'B-SECRET' }),
    variant('v-bonly', 'p1', { stock: 999 }),
  ]);

  const ord = (id: string, statusId: string, over = {}) => ({
    id, displayId: `ORD-${id.slice(1)}`, statusId, trashedAt: null,
    timeline: [], ...over,
  });
  await h.seed(TENANT_A, 'Order', [
    ord('o1', 'st-delivered', {
      timeline: [{ status: 'Delivered', timestamp: '2026-12-02T10:00:00Z' }],
    }),
    ord('o2', 'st-cancelled'),
    ord('o3', 'st-returned', {
      timeline: [{ status: 'Returned', timestamp: '2026-12-03T10:00:00Z', performedBy: 'staff@x' }],
    }),
    ord('o4', 'st-retpend', {
      timeline: [{ status: 'Return Pending', timestamp: '2026-12-04T10:00:00Z' }],
    }),
    ord('o5', 'st-damaged', {
      timeline: [{ status: 'Returned', timestamp: '2026-12-03T10:00:00Z' }],
    }),
    ord('o6', 'st-damaged'),
    ord('o7', 'st-cancelled', { trashedAt: W('2026-12-05') }),
    // statusId exists ONLY in tenant B: relation invisible both paths.
    ord('o8', 'st-bonly'),
    ord('o9', 'st-partial'),
    ord('o10', 'st-delivered', { timeline: null }),
    ord('o11', 'st-returned'),
  ]);
  await h.seed(TENANT_B, 'Order', [
    ord('o1', 'st-cancelled', { displayId: 'B-SECRET-ORD' }),
    ord('o-bonly', 'st-cancelled', { displayId: 'B-SECRET-ORD' }),
  ]);
  // o11 timeline = JSON-null, not SQL NULL.
  await h.db.withTenant(TENANT_A, async (tx) => {
    await tx.query(`UPDATE "Order" SET timeline = 'null'::jsonb WHERE id = $1`, ['o11']);
  });

  const item = (id: string, orderId: string, over = {}) => ({
    id, orderId, productId: 'p1', variantId: null, quantity: 1,
    managedStockReserved: false, managedStockDeducted: false,
    costType: null, ...over,
  });
  await h.seed(TENANT_A, 'OrderItem', [
    item('oi1', 'o1', { quantity: 2, costType: 'estimated' }),
    item('oi2', 'o1', { productId: 'p2', variantId: 'v1', costType: 'actual' }),
    item('oi3', 'o2', { quantity: 3, managedStockReserved: true }),
    item('oi4', 'o2', { productId: 'p6', managedStockDeducted: true }),
    item('oi5', 'o2', { productId: null, managedStockReserved: true }),
    item('oi6', 'o3'),
    item('oi7', 'o7', { managedStockReserved: true }),
    item('oi8', 'o8', { managedStockReserved: true }),
    item('oi9', 'o10', { productId: 'p7', quantity: 4, costType: 'estimated' }),
    item('oi10', 'o9', { costType: 'estimated' }),
    item('oi11', 'o4', { productId: 'p2', quantity: 2 }),
    item('oi12', 'o5', { productId: 'p3' }),
    item('oi13', 'o11'),
  ]);
  await h.seed(TENANT_B, 'OrderItem', [
    item('oi-b1', 'o1', { productId: 'p-bonly', quantity: 99 }),
  ]);

  const comp = (id: string, orderItemId: string, over = {}) => ({
    id, orderItemId, productId: 'p1', variantId: null, totalQuantity: 1,
    managedStockReserved: false, managedStockDeducted: false, ...over,
  });
  await h.seed(TENANT_A, 'OrderItemComboComponent', [
    comp('cc1', 'oi5', {
      productId: 'p2', variantId: 'v1', totalQuantity: 6,
      managedStockReserved: true,
    }),
    comp('cc2', 'oi6', { totalQuantity: 2, managedStockDeducted: true }),
    comp('cc3', 'oi1', { managedStockReserved: true }),
    comp('cc4', 'oi7', { managedStockReserved: true }),
    comp('cc5', 'oi8', { managedStockReserved: true }),
  ]);

  const ret = (id: string, orderId: string, over = {}) => ({
    id, orderId, displayId: `RTN-${id.slice(1)}`, type: 'FULL',
    status: 'RECEIVED', items: [], stockReconciled: false, ...over,
  });
  await h.seed(TENANT_A, 'Return', [
    ret('r1', 'o1', {
      items: [
        { productId: 'p1', quantity: 2 },
        { productId: 'p2', variantId: 'v1', quantity: 1, note: 'ক্ষতিগ্রস্ত' },
      ],
    }),
    ret('r2', 'o3', { type: 'PARTIAL', status: 'RESTOCKED', stockReconciled: true }),
    ret('r3', 'o10', {
      type: 'PARTIAL', status: 'CLOSED',
      items: [{ productId: 'p7', quantity: 4 }],
    }),
    ret('r4', 'o9', { type: 'PARTIAL', status: 'REQUESTED' }),
    ret('r5', 'o1', { status: 'IN_TRANSIT' }),
    ret('r6', 'o2', { type: 'PARTIAL', status: 'DELIVERED' }),
    ret('r7', 'o4', { type: 'PARTIAL' }),
    ret('r8', 'o5', { status: 'CLOSED', stockReconciled: true }),
  ]);
  await h.seed(TENANT_B, 'Return', [
    ret('r1', 'o1', { displayId: 'B-SECRET-RTN' }),
    ret('r-b1', 'o-bonly'),
  ]);
  // r8 items = JSON-null.
  await h.db.withTenant(TENANT_A, async (tx) => {
    await tx.query(`UPDATE "Return" SET items = 'null'::jsonb WHERE id = $1`, ['r8']);
  });

  const ml = (id: string, over = {}) => ({
    id, productId: 'p1', variantId: null, quantity: 1, direction: 'IN',
    type: 'RETURN', referenceType: 'RETURN', referenceId: null,
    note: null, performedAt: W('2026-12-03'), ...over,
  });
  await h.seed(TENANT_A, 'ManagedStockLedger', [
    ml('ml1', { referenceId: 'return-r1', quantity: 2 }),
    ml('ml2', { productId: 'p2', variantId: 'v1', referenceId: 'return-r1' }),
    ml('ml3', { referenceType: 'MANUAL', referenceId: 'return-o1' }),
    ml('ml4', { referenceId: 'return-r1', quantity: 5, direction: 'OUT' }),
    ml('ml5', {
      productId: 'p2', variantId: 'v1', type: 'ADJUSTMENT',
      referenceType: null,
      note: 'Mode changed from MANAGED_STOCK to INVENTORY_CONTROLLED',
      performedAt: W('2026-12-01'),
    }),
    ml('ml6', { productId: 'p6', referenceId: 'return-r2', quantity: 3 }),
    ml('ml7', {
      productId: null, type: 'MANUAL_ADD', referenceType: null,
    }),
    ml('ml8', {
      productId: 'p3', type: 'ADJUSTMENT', referenceType: null,
      note: 'cleanup', performedAt: W('2026-12-02'),
    }),
    ml('ml9', {
      variantId: 'v5', type: 'RESERVE', referenceType: 'ORDER',
      referenceId: 'o1',
    }),
  ]);
  await h.seed(TENANT_B, 'ManagedStockLedger', [
    ml('ml1', { referenceId: 'return-r1', quantity: 99, note: 'B-SECRET' }),
  ]);

  const pl = (id: string, over = {}) => ({
    id, productId: 'p1', variantId: null, warehouseId: 'wh1', quantity: 1,
    direction: 'IN', type: 'RESTORATION', reason: null, ...over,
  });
  await h.seed(TENANT_A, 'PhysicalInventoryLedger', [
    pl('pl1', { reason: 'return-r1', quantity: 2 }),
    pl('pl2', { reason: 'return-o1' }),
    pl('pl3', {
      type: 'DEDUCTION', direction: 'OUT', reason: 'Order Delivered: ORD-1',
    }),
    pl('pl4', {
      productId: 'p2', variantId: 'v1', type: 'DEDUCTION', direction: 'OUT',
    }),
    pl('pl5', { type: 'DEDUCTION', direction: 'IN', reason: 'x' }),
    pl('pl6', {
      productId: 'p2', variantId: 'v1', reason: 'return-r1',
      direction: 'OUT',
    }),
  ]);
  await h.seed(TENANT_B, 'PhysicalInventoryLedger', [
    pl('pl1', { reason: 'return-r1', quantity: 99 }),
  ]);

  const resv = (id: string, orderId: string, over = {}) => ({
    id, orderId, productId: 'p1', variantId: null, status: 'ACTIVE', ...over,
  });
  await h.seed(TENANT_A, 'PhysicalReservation', [
    resv('pr1', 'o1'),
    resv('pr2', 'o2', { productId: 'p6', status: 'CONSUMED' }),
    resv('pr3', 'o9'),
    resv('pr4', 'o1', { productId: 'p2', variantId: 'v1', status: 'RELEASED' }),
  ]);
  await h.seed(TENANT_A, 'ComboComponentPhysicalReservation', [
    resv('cpr1', 'o1', { productId: 'p2', variantId: 'v1' }),
    resv('cpr2', 'o3'),
  ]);
  await h.seed(TENANT_B, 'PhysicalReservation', [
    resv('pr-b1', 'o1', { productId: 'p-bonly' }),
  ]);

  await h.seed(TENANT_A, 'Dispatch', [
    { id: 'd1', orderId: 'o3', status: 'RETURNED' },
    { id: 'd2', orderId: null, status: 'RETURNED' },
    { id: 'd3', orderId: 'o4', status: 'PARTIAL' },
    { id: 'd4', orderId: 'o5', status: 'PARTIAL' },
    { id: 'd5', orderId: 'o1', status: 'DELIVERED' },
    { id: 'd6', orderId: 'o11', status: 'RETURNED' },
  ]);
  await h.seed(TENANT_B, 'Dispatch', [
    { id: 'd-b1', orderId: 'o-bonly', status: 'RETURNED' },
  ]);

  const pi = (id: string, productId: string, over = {}) => ({
    id, productId, variantId: null, warehouseId: 'wh1', quantity: 0,
    reservedQuantity: 0, ...over,
  });
  await h.seed(TENANT_A, 'PhysicalInventory', [
    pi('pi1', 'p1', { quantity: 8, reservedQuantity: 2 }),
    pi('pi2', 'p2', { variantId: 'v1', quantity: 0 }),
    pi('pi3', 'p6', { warehouseId: 'wh2', quantity: 3, reservedQuantity: 5 }),
    pi('pi4', 'p7', { quantity: 7 }),
    pi('pi5', 'p3', { quantity: -1 }),
    pi('pi6', 'p1', { variantId: 'v5', quantity: 2 }),
  ]);
  await h.seed(TENANT_B, 'PhysicalInventory', [
    pi('pi-b1', 'p1', { quantity: 999 }),
  ]);
  await h.seed(TENANT_A, 'CostingLot', [
    { id: 'cl1', productId: 'p1', variantId: null, warehouseId: 'wh1' },
    { id: 'cl2', productId: 'p6', variantId: null, warehouseId: 'wh9' },
  ]);
  await h.seed(TENANT_A, 'CostingLotConsumption', [
    { id: 'con1', referenceId: 'oi1', referenceType: 'ORDER_ITEM', type: 'FULFILLMENT' },
    { id: 'con2', referenceId: 'oi9', referenceType: 'ORDER_ITEM', type: 'ADJUSTMENT' },
    { id: 'con3', referenceId: 'oi9', referenceType: 'OTHER', type: 'FULFILLMENT' },
    { id: 'con4', referenceId: 'oi10', referenceType: 'ORDER_ITEM', type: 'FULFILLMENT' },
  ]);

  await h.seed(TENANT_A, 'User', [
    { id: 'u1', firstName: 'রহিম', lastName: 'Uddin' },
    { id: 'u2', firstName: 'Nusrat', lastName: 'Jahan' },
  ]);
  await h.seed(TENANT_B, 'User', [
    { id: 'u1', firstName: 'B-SECRET', lastName: 'B-SECRET' },
    { id: 'u-bonly', firstName: 'B-SECRET', lastName: 'B-SECRET' },
  ]);

  const rf = (id: string, over = {}) => ({
    id, orderId: 'o1', amount: '10.00', reason: null, status: 'pending',
    processedBy: null, processedAt: null, notes: null, method: null,
    exchangeOrderId: null, sourcePaymentId: null,
    createdAt: W('2026-12-03'), updatedAt: W('2026-12-03'), ...over,
  });
  await h.seed(TENANT_A, 'Refund', [
    rf('rf1', {
      amount: '100.20', reason: 'damaged', status: 'completed',
      processedBy: 'u1', processedAt: W('2026-12-04'),
      notes: 'ফেরত দেওয়া হয়েছে', method: 'bkash', sourcePaymentId: 'sp1',
    }),
    // order + processor exist ONLY in tenant B: LEFT JOIN -> null.
    rf('rf2', {
      orderId: 'o-bonly', amount: '0.10', processedBy: 'u-bonly',
      createdAt: W('2026-12-05'), updatedAt: W('2026-12-05'),
    }),
    // createdAt tie with rf1 -> repo id ASC tiebreaker.
    rf('rf3', {
      amount: '99999999.99', status: 'completed', processedBy: 'u2',
      exchangeOrderId: 'o9',
    }),
    rf('rf4', {
      orderId: 'o3', amount: '0.00', status: 'rejected',
      createdAt: W('2026-12-01'), updatedAt: W('2026-12-02'),
    }),
  ]);
  await h.seed(TENANT_B, 'Refund', [
    rf('rf1', { amount: '1.00', notes: 'B-SECRET' }),
    rf('rf-b1', { notes: 'B-SECRET' }),
  ]);
}

beforeAll(async () => {
  h = await bootPacket10('packet17a-recon-refunds-schema.sql', 'packet17a');
  recon = new ReconciliationDrizzleRepository(h.db);
  refunds = new RefundsDrizzleRepository(h.db);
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

describe('packet17a reconciliation/refunds golden', () => {
  it('RLS posture FORCE + policy + no-GUC 0 rows', async () => {
    await expectRlsPosture(h, TABLES, 'Refund');
  });

  it('receivedReturns zero-diff vs Prisma: enums, Json items, JSON-null, empty statuses', async () => {
    const got = await recon.receivedReturns(TENANT_A, RECEIVED_RETURN_STATUSES);
    zd('receivedReturns', await prismaA.return.findMany({
      where: { status: { in: [...RECEIVED_RETURN_STATUSES] } },
      select: {
        id: true, displayId: true, orderId: true, type: true,
        status: true, items: true, stockReconciled: true,
      },
      orderBy: { id: 'asc' },
    }), got);
    expect(got.map((r) => r.id)).toEqual(['r1', 'r2', 'r3', 'r7', 'r8']);
    expect(got.find((r) => r.id === 'r8')?.items).toBeNull();
    expect(JSON.stringify(got)).not.toContain('B-SECRET');
    expect(await recon.receivedReturns(TENANT_A, [])).toEqual([]);
    expect(await prismaA.return.findMany({
      where: { status: { in: [] } }, select: { id: true },
    })).toEqual([]);
    expect(await recon.receivedReturns(TENANT_C, RECEIVED_RETURN_STATUSES))
      .toEqual([]);
  });

  it('restoredMaps zero-diff vs Prisma helpers: per-return + blanket sums, direction/type filters, empty', async () => {
    const returnIds = ['r1', 'r2', 'r3', 'r7', 'r8'];
    const orderIds = ['o1', 'o3', 'o10', 'o4', 'o5'];
    const got = await recon.restoredMaps(TENANT_A, returnIds, orderIds);
    const sum = (rows: Record<string, unknown>[], key: string) => {
      const m = new Map<string, number>();
      for (const r of rows) {
        const k = `${r[key]}|${r.productId}|${r.variantId ?? ''}`;
        m.set(k, (m.get(k) ?? 0) + ((r.quantity as number) ?? 0));
      }
      return m;
    };
    const sel = {
      referenceId: true, productId: true, variantId: true, quantity: true,
    };
    zd('managedRestored', mapEntries(sum(await prismaA.managedStockLedger.findMany({
      where: {
        type: 'RETURN', referenceType: 'RETURN',
        referenceId: { in: returnIds.map((id) => `return-${id}`) },
        direction: 'IN',
      }, select: sel,
    }), 'referenceId')), mapEntries(got.managedRestored));
    zd('physicalRestored', mapEntries(sum(await prismaA.physicalInventoryLedger.findMany({
      where: {
        type: 'RESTORATION',
        reason: { in: returnIds.map((id) => `return-${id}`) },
        direction: 'IN',
      },
      select: { reason: true, productId: true, variantId: true, quantity: true },
    }), 'reason')), mapEntries(got.physicalRestored));
    zd('managedBlanket', mapEntries(sum(await prismaA.managedStockLedger.findMany({
      where: {
        type: 'RETURN',
        referenceId: { in: orderIds.map((id) => `return-${id}`) },
        direction: 'IN',
      }, select: sel,
    }), 'referenceId')), mapEntries(got.managedBlanket));
    zd('physicalBlanket', mapEntries(sum(await prismaA.physicalInventoryLedger.findMany({
      where: {
        type: 'RESTORATION',
        reason: { in: orderIds.map((id) => `return-${id}`) },
        direction: 'IN',
      },
      select: { reason: true, productId: true, variantId: true, quantity: true },
    }), 'reason')), mapEntries(got.physicalBlanket));
    expect(got.managedRestored.get('return-r1|p1|')).toBe(2); // OUT ml4 + B 99 out
    expect(got.managedBlanket.get('return-o1|p1|')).toBe(1);
    const empty = await recon.restoredMaps(TENANT_A, [], []);
    expect([...empty.managedRestored]).toEqual([]);
    expect([...empty.physicalBlanket]).toEqual([]);
    const c = await recon.restoredMaps(TENANT_C, returnIds, orderIds);
    expect(c.managedRestored.size + c.physicalRestored.size).toBe(0);
  });

  it('ordersWithItems/productsByIds/physicalReservations/physicalDeductions zero-diff + B-item trap + empty in', async () => {
    const orderIds = ['o1', 'o3', 'o10', 'o4', 'o5', 'o-bonly'];
    zd('ordersWithItems', await prismaA.order.findMany({
      where: { id: { in: orderIds } },
      select: {
        id: true, displayId: true,
        items: {
          select: { productId: true, variantId: true, quantity: true },
          orderBy: { id: 'asc' },
        },
      },
      orderBy: { id: 'asc' },
    }), await recon.ordersWithItems(TENANT_A, orderIds));
    expect(await recon.ordersWithItems(TENANT_A, [])).toEqual([]);

    zdSet('productsByIds', await prismaA.product.findMany({
      where: { id: { in: ['p1', 'p2', 'p7', 'p-bonly'] } },
      select: {
        id: true, name: true, availabilityMode: true, manageStock: true,
      },
    }), await recon.productsByIds(TENANT_A, ['p1', 'p2', 'p7', 'p-bonly']));
    expect(await recon.productsByIds(TENANT_A, [])).toEqual([]);

    const resv = await recon.physicalReservations(TENANT_A, orderIds);
    const rsel = { orderId: true, productId: true, variantId: true };
    zdSet('physicalReservations', await prismaA.physicalReservation.findMany({
      where: { orderId: { in: orderIds } }, select: rsel,
    }), resv.resv);
    zdSet('comboReservations',
      await prismaA.comboComponentPhysicalReservation.findMany({
        where: { orderId: { in: orderIds } }, select: rsel,
      }), resv.comboResv);
    expect(await recon.physicalReservations(TENANT_A, []))
      .toEqual({ resv: [], comboResv: [] });

    zdSet('physicalDeductions', await prismaA.physicalInventoryLedger.findMany({
      where: {
        type: 'DEDUCTION', direction: 'OUT',
        productId: { in: ['p1', 'p2'] },
      },
      select: { productId: true, variantId: true, reason: true },
    }), await recon.physicalDeductions(TENANT_A, ['p1', 'p2']));
    expect(await recon.physicalDeductions(TENANT_A, [])).toEqual([]);
  });

  it('r3Orders/r3Components zero-diff: trashed + cross-tenant status traps, flag filter', async () => {
    const gotOrders = await recon.r3Orders(TENANT_A);
    zd('r3Orders', await prismaA.order.findMany({
      where: {
        trashedAt: null,
        status: { name: { in: ['Cancelled', 'Returned'] } },
      },
      select: {
        id: true, displayId: true, status: { select: { name: true } },
        items: {
          where: {
            OR: [
              { managedStockReserved: true },
              { managedStockDeducted: true },
            ],
          },
          select: { productId: true, variantId: true, quantity: true },
          orderBy: { id: 'asc' },
        },
      },
      orderBy: { id: 'asc' },
    }), gotOrders);
    expect(gotOrders.map((o) => o.id)).toEqual(['o11', 'o2', 'o3']);
    expect(gotOrders[1].status.name).toBe('Cancelled'); // not B-SECRET-STATUS
    expect(gotOrders[1].items).toHaveLength(3);

    const gotComp = await recon.r3Components(TENANT_A);
    zd('r3Components', await prismaA.orderItemComboComponent.findMany({
      where: {
        OR: [
          { managedStockReserved: true },
          { managedStockDeducted: true },
        ],
        orderItem: {
          order: {
            trashedAt: null,
            status: { name: { in: ['Cancelled', 'Returned'] } },
          },
        },
      },
      select: {
        productId: true, variantId: true, totalQuantity: true,
        orderItem: {
          select: {
            orderId: true,
            order: {
              select: {
                displayId: true, status: { select: { name: true } },
              },
            },
          },
        },
      },
      orderBy: { id: 'asc' },
    }), gotComp);
    expect(gotComp).toHaveLength(2);
    expect(await recon.r3Orders(TENANT_C)).toEqual([]);
    expect(await recon.r3Components(TENANT_C)).toEqual([]);
  });

  it('R4 returnedDispatchOrderIds/returnOrderIds/orphanOrders zero-diff: NULL orderId dispatch', async () => {
    const disp = await recon.returnedDispatchOrderIds(TENANT_A);
    zdSet('returnedDispatches', await prismaA.dispatch.findMany({
      where: { status: 'RETURNED' }, select: { orderId: true },
    }), disp);
    expect(disp.map((d) => d.orderId).sort()).toEqual([null, 'o11', 'o3']);
    zdSet('returnOrderIds', await prismaA.return.findMany({
      where: { orderId: { in: ['o3', 'o11'] } }, select: { orderId: true },
    }), await recon.returnOrderIds(TENANT_A, ['o3', 'o11']));
    expect(await recon.returnOrderIds(TENANT_A, [])).toEqual([]);
    zd('orphanOrders', await prismaA.order.findMany({
      where: { id: { in: ['o11', 'o-bonly'] } },
      select: { id: true, displayId: true }, orderBy: { id: 'asc' },
    }), await recon.orphanOrders(TENANT_A, ['o11', 'o-bonly']));
    expect(await recon.orphanOrders(TENANT_A, [])).toEqual([]);
    expect(await recon.returnedDispatchOrderIds(TENANT_C)).toEqual([]);
  });

  it('R6 icProducts/icLedger zero-diff: stock column, variant trap, performedAt Date', async () => {
    const got = await recon.icProducts(TENANT_A);
    zd('icProducts', await prismaA.product.findMany({
      where: { availabilityMode: 'INVENTORY_CONTROLLED' },
      select: {
        id: true, name: true, type: true, managedStockQuantity: true,
        variants: {
          select: { id: true, managedStockQuantity: true },
          orderBy: { id: 'asc' },
        },
      },
      orderBy: { id: 'asc' },
    }), got);
    expect(got.map((p) => p.id)).toEqual(['p2', 'p3']);
    expect(got[0].variants).toEqual([
      { id: 'v1', managedStockQuantity: 4 },
      { id: 'v2', managedStockQuantity: 0 },
    ]);
    zdSet('icLedger', await prismaA.managedStockLedger.findMany({
      where: { productId: { in: ['p2', 'p3'] } },
      select: {
        productId: true, variantId: true, note: true, performedAt: true,
      },
    }), await recon.icLedger(TENANT_A, ['p2', 'p3']));
    expect(await recon.icLedger(TENANT_A, [])).toEqual([]);
    expect(await recon.icProducts(TENANT_C)).toEqual([]);
  });

  it('R7 mirrorCandidates/originKeys/productNames zero-diff: qty>0, warehouse keys', async () => {
    const got = await recon.mirrorCandidates(TENANT_A);
    zd('mirrorCandidates', await prismaA.physicalInventory.findMany({
      where: { quantity: { gt: 0 } },
      select: {
        id: true, productId: true, variantId: true, warehouseId: true,
        quantity: true,
      },
      orderBy: { id: 'asc' },
    }), got);
    expect(got.map((r) => r.id)).toEqual(['pi1', 'pi3', 'pi4', 'pi6']);
    const keys = await recon.originKeys(TENANT_A);
    const ksel = { productId: true, variantId: true, warehouseId: true };
    zdSet('lots', await prismaA.costingLot.findMany({ select: ksel }), keys.lots);
    zdSet('physLedgerKeys',
      await prismaA.physicalInventoryLedger.findMany({ select: ksel }),
      keys.physLedgerKeys);
    zdSet('productNames', await prismaA.product.findMany({
      where: { id: { in: ['p1', 'p6', 'p7', 'p-bonly'] } },
      select: { id: true, name: true },
    }), await recon.productNames(TENANT_A, ['p1', 'p6', 'p7', 'p-bonly']));
    expect(await recon.productNames(TENANT_A, [])).toEqual([]);
    expect(await recon.mirrorCandidates(TENANT_C)).toEqual([]);
    expect(await recon.originKeys(TENANT_C))
      .toEqual({ lots: [], physLedgerKeys: [] });
  });

  it('R8 legacyOrders/legacyCoverage zero-diff: timeline array/SQL-NULL/JSON-null, PARTIAL dispatches', async () => {
    const got = await recon.legacyOrders(TENANT_A);
    zd('legacyOrders', await prismaA.order.findMany({
      where: {
        trashedAt: null,
        status: { name: { in: ['Return Pending', 'Returned', 'Damaged'] } },
      },
      select: {
        id: true, displayId: true, timeline: true,
        status: { select: { name: true } },
        items: {
          select: { productId: true, quantity: true },
          orderBy: { id: 'asc' },
        },
      },
      orderBy: { id: 'asc' },
    }), got);
    expect(got.map((o) => o.id)).toEqual(['o11', 'o3', 'o4', 'o5', 'o6']);
    expect(got.find((o) => o.id === 'o11')?.timeline).toBeNull();
    const cov = await recon.legacyCoverage(
      TENANT_A, ['o3', 'o4', 'o5', 'o6', 'o11'],
    );
    zdSet('legacyReturns', await prismaA.return.findMany({
      where: { orderId: { in: ['o3', 'o4', 'o5', 'o6', 'o11'] } },
      select: { orderId: true },
    }), cov.existingReturns);
    zdSet('partialDispatches', await prismaA.dispatch.findMany({
      where: {
        orderId: { in: ['o3', 'o4', 'o5', 'o6', 'o11'] }, status: 'PARTIAL',
      },
      select: { orderId: true },
    }), cov.partialDispatches);
    expect(await recon.legacyCoverage(TENANT_A, []))
      .toEqual({ existingReturns: [], partialDispatches: [] });
    expect(await recon.legacyOrders(TENANT_C)).toEqual([]);
  });

  it('R5 r5Counts zero-diff vs Prisma counts: items equals [] semantics', async () => {
    const got = await recon.r5Counts(TENANT_A, RECEIVED_RETURN_STATUSES);
    const [pendingReturns, damagedOrders, partialWithoutRecord,
      alwaysModeProducts, icProducts] = await Promise.all([
      prismaA.return.count({
        where: { status: { in: ['REQUESTED', 'IN_TRANSIT', 'DELIVERED'] } },
      }),
      prismaA.order.count({
        where: { trashedAt: null, status: { name: 'Damaged' } },
      }),
      prismaA.return.count({
        where: {
          type: 'PARTIAL', status: { in: [...RECEIVED_RETURN_STATUSES] },
          items: { equals: [] },
        },
      }),
      prismaA.product.count({
        where: {
          availabilityMode: { in: ['ALWAYS_IN_STOCK', 'ALWAYS_OUT_OF_STOCK'] },
        },
      }),
      prismaA.product.count({
        where: { availabilityMode: 'INVENTORY_CONTROLLED' },
      }),
    ]);
    zd('r5Counts', {
      pendingReturns, damagedOrders, partialWithoutRecord,
      alwaysModeProducts, icProducts,
    }, got);
    expect(got).toEqual({
      pendingReturns: 3, damagedOrders: 2, partialWithoutRecord: 2,
      alwaysModeProducts: 2, icProducts: 2,
    });
    expect(await recon.r5Counts(TENANT_C, RECEIVED_RETURN_STATUSES)).toEqual({
      pendingReturns: 0, damagedOrders: 0, partialWithoutRecord: 0,
      alwaysModeProducts: 0, icProducts: 0,
    });
  });

  it('Q3 q3Inputs + Q4 q4Inputs zero-diff: negatives, variant sums shape', async () => {
    const q3 = await recon.q3Inputs(TENANT_A);
    zdSet('negProducts', await prismaA.product.findMany({
      select: { managedStockQuantity: true, reservedStock: true },
    }), q3.negProducts);
    zdSet('negVariants', await prismaA.productVariant.findMany({
      select: { managedStockQuantity: true, reservedStock: true },
    }), q3.negVariants);
    zdSet('negPhysical', await prismaA.physicalInventory.findMany({
      select: { quantity: true, reservedQuantity: true },
    }), q3.negPhysical);

    const q4 = await recon.q4Inputs(TENANT_A);
    const oldManaged = await prismaA.product.findMany({
      where: { availabilityMode: 'MANAGED_STOCK' },
      select: {
        id: true, name: true, managedStockQuantity: true,
        variants: { select: { managedStockQuantity: true } },
      },
      orderBy: { id: 'asc' },
    });
    const sortVariants = (xs: { variants: unknown[] }[]) =>
      xs.map((x) => ({
        ...x,
        variants: [...x.variants].sort((a, b) =>
          canonicalJson(a).localeCompare(canonicalJson(b))),
      }));
    zd('q4 managedProducts', sortVariants(oldManaged),
      sortVariants(q4.managedProducts));
    zdSet('q4 phys', await prismaA.physicalInventory.findMany({
      select: { productId: true, quantity: true },
    }), q4.phys);
    expect(q4.managedProducts.map((p) => p.id)).toEqual(['p1', 'p6', 'p7']);
    expect(await recon.q3Inputs(TENANT_C)).toEqual({
      negProducts: [], negVariants: [], negPhysical: [],
    });
    expect(await recon.q4Inputs(TENANT_C))
      .toEqual({ managedProducts: [], phys: [] });
  });

  it('Q6 q6ActiveReservations/q6TerminalOrders zero-diff', async () => {
    const active = await recon.q6ActiveReservations(TENANT_A);
    zdSet('activeRes', await prismaA.physicalReservation.findMany({
      where: { status: 'ACTIVE' }, select: { orderId: true },
    }), active.activeRes);
    zdSet('activeComboRes',
      await prismaA.comboComponentPhysicalReservation.findMany({
        where: { status: 'ACTIVE' }, select: { orderId: true },
      }), active.activeComboRes);
    const terminal = ['Delivered', 'Partial', 'Cancelled', 'Returned'];
    const ids = ['o1', 'o9', 'o3', 'o8', 'o-bonly'];
    zdSet('terminalOrders', await prismaA.order.findMany({
      where: { id: { in: ids }, status: { name: { in: terminal } } },
      select: { id: true },
    }), await recon.q6TerminalOrders(TENANT_A, ids, terminal));
    expect(await recon.q6TerminalOrders(TENANT_A, [], terminal)).toEqual([]);
    expect(await recon.q6ActiveReservations(TENANT_C))
      .toEqual({ activeRes: [], activeComboRes: [] });
  });

  it('Q7 q7EstimatedLines/q7Consumptions zero-diff: Delivered-only, type/referenceType filters', async () => {
    const got = await recon.q7EstimatedLines(TENANT_A);
    zd('q7EstimatedLines', await prismaA.orderItem.findMany({
      where: { costType: 'estimated', order: { status: { name: 'Delivered' } } },
      select: { id: true, order: { select: { displayId: true } } },
      orderBy: { id: 'asc' }, take: 500,
    }), got);
    expect(got.map((l) => l.id)).toEqual(['oi1', 'oi9']);
    zdSet('q7Consumptions', await prismaA.costingLotConsumption.findMany({
      where: {
        type: 'FULFILLMENT', referenceType: 'ORDER_ITEM',
        referenceId: { in: ['oi1', 'oi9', 'oi10'] },
      },
      select: { referenceId: true },
    }), await recon.q7Consumptions(TENANT_A, ['oi1', 'oi9', 'oi10']));
    expect(await recon.q7Consumptions(TENANT_A, [])).toEqual([]);
    expect(await recon.q7EstimatedLines(TENANT_C)).toEqual([]);
  });

  it('Q8 q8Units distinct multiset + q8FailingNames zero-diff: NULL product unit, sku nulls, empty', async () => {
    const units = await recon.q8Units(TENANT_A);
    zdSet('ledgerUnits', await prismaA.managedStockLedger.findMany({
      select: { productId: true, variantId: true },
      distinct: ['productId', 'variantId'], take: 1000,
    }), units.ledgerUnits);
    zdSet('physUnits', await prismaA.physicalInventory.findMany({
      select: { productId: true, variantId: true },
      distinct: ['productId', 'variantId'], take: 1000,
    }), units.physUnits);
    expect(units.ledgerUnits).toContainEqual(
      { productId: null, variantId: null },
    );
    const names = await recon.q8FailingNames(
      TENANT_A, ['p1', 'p2', 'p-bonly'], ['v1', 'v5', 'v-bonly'],
    );
    zdSet('failingProducts', await prismaA.product.findMany({
      where: { id: { in: ['p1', 'p2', 'p-bonly'] } },
      select: { id: true, name: true, sku: true },
    }), names.failingProducts);
    zdSet('failingVariants', await prismaA.productVariant.findMany({
      where: { id: { in: ['v1', 'v5', 'v-bonly'] } },
      select: { id: true, sku: true },
    }), names.failingVariants);
    expect(names.failingProducts.find((p) => p.id === 'p2')?.sku).toBeNull();
    expect(await recon.q8FailingNames(TENANT_A, [], []))
      .toEqual({ failingProducts: [], failingVariants: [] });
    expect(await recon.q8Units(TENANT_C))
      .toEqual({ ledgerUnits: [], physUnits: [] });
  });

  it('refunds listRefunds zero-diff vs Prisma: Decimal exact, tie id ASC, pagination, filters, exact keys', async () => {
    const include = {
      order: { select: { displayId: true } },
      processor: { select: { id: true, firstName: true, lastName: true } },
    };
    const page1 = await refunds.listRefunds(TENANT_A, {}, 1, 3);
    expect(page1.total).toBe(4);
    expect(page1.total).toBe(await prismaA.refund.count({ where: {} }));
    zd('listRefunds page1', await prismaA.refund.findMany({
      where: {}, skip: 0, take: 3,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], include,
    }), page1.data);
    expect(page1.data.map((r) => r.id)).toEqual(['rf2', 'rf1', 'rf3']);
    expect(page1.data[1].amount.toString()).toBe('100.2');
    expect(page1.data[1].amount.toFixed(2)).toBe('100.20');
    expect(page1.data[2].amount.toFixed(2)).toBe('99999999.99');
    expect(page1.data[0].order).toBeNull(); // B-only order
    expect(page1.data[0].processor).toBeNull(); // B-only user
    expect(page1.data[1].order).toEqual({ displayId: 'ORD-1' });
    expect(page1.data[1].processor?.firstName).toBe('রহিম');
    expect(Object.keys(page1.data[0]).sort()).toEqual([
      'amount', 'createdAt', 'exchangeOrderId', 'id', 'method', 'notes',
      'order', 'orderId', 'processedAt', 'processedBy', 'processor',
      'reason', 'sourcePaymentId', 'status', 'tenantId', 'updatedAt',
    ]);
    expect(JSON.stringify(page1)).not.toContain('B-SECRET');
    const page2 = await refunds.listRefunds(TENANT_A, {}, 2, 3);
    zd('listRefunds page2', await prismaA.refund.findMany({
      where: {}, skip: 3, take: 3,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], include,
    }), page2.data);
    expect(page2.data.map((r) => r.id)).toEqual(['rf4']);
    expect(page2.data[0].amount.toFixed(2)).toBe('0.00');

    const cases: [{ status?: string; orderId?: string }, string[]][] = [
      [{ status: 'completed' }, ['rf1', 'rf3']],
      [{ status: 'pending' }, ['rf2']],
      [{ orderId: 'o1' }, ['rf1', 'rf3']],
      [{ status: 'completed', orderId: 'o3' }, []],
      [{ status: 'no-such' }, []],
    ];
    for (const [filters, ids] of cases) {
      const got = await refunds.listRefunds(TENANT_A, filters, 1, 20);
      expect(got.data.map((r) => r.id)).toEqual(ids);
      expect(got.total).toBe(ids.length);
      zd(`listRefunds ${JSON.stringify(filters)}`,
        await prismaA.refund.findMany({
          where: filters,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], include,
        }), got.data);
    }
    expect(await refunds.listRefunds(TENANT_C, {}, 1, 20))
      .toEqual({ data: [], total: 0 });
  });

  it('refunds refundById zero-diff + isolation (B id invisible, C null)', async () => {
    const include = {
      order: { select: { displayId: true } },
      processor: { select: { id: true, firstName: true, lastName: true } },
    };
    zd('refundById rf1', await prismaA.refund.findFirst({
      where: { id: 'rf1' }, include,
    }), await refunds.refundById(TENANT_A, 'rf1'));
    zd('refundById rf2 null relations', await prismaA.refund.findFirst({
      where: { id: 'rf2' }, include,
    }), await refunds.refundById(TENANT_A, 'rf2'));
    expect(await refunds.refundById(TENANT_A, 'rf-b1')).toBeNull();
    expect(await refunds.refundById(TENANT_C, 'rf1')).toBeNull();
  });
});
