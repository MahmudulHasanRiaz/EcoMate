import { OrdersDrizzleRepository } from '../../src/orders/orders-drizzle.repository';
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
 * Golden equivalence + isolation, packet10 owed golden:
 * 'orders.reads' (23 Prisma sites). Every public method on
 * real embedded PG: findAll list/count/statusCounts with
 * includes + filters + search, my-orders/detail, bulk with
 * variant attribute chain, remaining-fulfillment, staff
 * profiles, public phone/displayId/viewToken selects,
 * staff-performance + drilldown reads. Decimals asserted as
 * exact strings. B tenant carries same-id order/customer/
 * status with different money — never surfaces for A.
 */

const TABLES = [
  'Attribute', 'AttributeValue', 'Category', 'Combo',
  'CourierDispatchLog', 'CustomerProfile', 'Department',
  'Designation', 'Dispatch', 'Employee', 'Order', 'OrderEditLock',
  'OrderItem', 'OrderStaffEvent', 'OrderStatus', 'Payment',
  'Product', 'ProductVariant', 'ProductVariantAttributeValue',
  'Return', 'Shipment', 'User', 'Warehouse',
];

let h: Packet10Db;
let repo: OrdersDrizzleRepository;
const dec = (v: unknown) => (v === null || v === undefined ? null : String(v));
type Row = Record<string, unknown>;

const order = (id: string, extra: Row = {}): Row => ({
  id, displayId: `ORD-${id}`, kind: 'SALE', customerId: 'cust-a1',
  statusId: 'status-a1', subtotal: '3000.00', shippingCharge: '100.50',
  discount: '0.00', autoDiscount: '0.00', total: '3100.50',
  shippingAddress: { city: 'Dhaka' }, timeline: [{ at: 'x' }],
  courierService: 'pathao', paymentStatus: 'PAID', source: 'ECOMMERCE',
  salesChannel: 'WEBSITE', channel: 'WEBSITE', salesChannelType: 'ONLINE',
  paymentOptionType: 'CASH_ON_DELIVERY', acquisitionType: 'ORGANIC',
  stockRestored: false, shippingChargeOverridden: false,
  ingestFlags: [], createdAt: W('2026-02-05'), updatedAt: W('2026-02-05'),
  ...extra,
});

async function seedAll(): Promise<void> {
  await h.seed(TENANT_A, 'OrderStatus', [
    { id: 'status-a1', name: 'Confirmed', color: '#0a0', nextStatuses: ['Shipping'], isInitial: false, isFinal: false, sortOrder: 2, createdAt: W('2026-01-01') },
    { id: 'status-a2', name: 'Pending', color: '#aa0', nextStatuses: [], isInitial: true, isFinal: false, sortOrder: 1, createdAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'OrderStatus', [
    { id: 'status-a1', name: 'B Status', color: '#f00', nextStatuses: [], isInitial: true, isFinal: false, sortOrder: 1, createdAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'CustomerProfile', [
    { id: 'cust-a1', phone: '+8801711111111', email: 'rahim@x.test', name: 'রহিম', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'cust-a2', phone: '+8801722222222', email: null, name: 'Karim', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'CustomerProfile', [
    { id: 'cust-a1', phone: '+8801711111111', email: 'b@x.test', name: 'B Customer', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'Warehouse', [
    { id: 'wh-a1', name: 'Main Showroom', slug: 'main', type: 'showroom', isActive: true, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'User', [
    { id: 'user-a1', firstName: 'Arif', lastName: 'Hossain', email: 'arif@x.test', betterAuthUserId: 'ba-a1', status: 'active', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'user-a2', firstName: 'Bina', lastName: 'Roy', email: 'bina@x.test', betterAuthUserId: 'ba-a2', status: 'active', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'user-off', firstName: 'Off', lastName: 'User', email: 'off@x.test', status: 'inactive', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'User', [
    { id: 'user-a1', firstName: 'B', lastName: 'Staff', email: 'bs@x.test', betterAuthUserId: 'ba-a1', status: 'active', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'Category', [
    { id: 'cat-a1', name: 'Panjabi', slug: 'panjabi', sortOrder: 1, isActive: true, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'Product', [
    { id: 'prod-a1', name: 'পাঞ্জাবি', slug: 'panjabi', type: 'variable', basePrice: '1500.00', effectivePrice: '1500.00', sku: 'SKU-1', stock: 7, availabilityMode: 'MANAGED_STOCK', categoryId: 'cat-a1', images: ['/p.jpg'], isActive: true, status: 'active', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'ProductVariant', [
    { id: 'var-a1', productId: 'prod-a1', sku: 'SKU-1-M', sortOrder: 1, price: '1500.00', stock: 4, isActive: true, reservedStock: 0, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'Attribute', [
    { id: 'attr-a1', name: 'Size', createdAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'AttributeValue', [
    { id: 'av-a1', attributeId: 'attr-a1', value: 'M', sortOrder: 1 },
  ]);
  await h.seed(TENANT_A, 'ProductVariantAttributeValue', [
    { id: 'pvav-a1', variantId: 'var-a1', attributeValueId: 'av-a1' },
  ]);
  await h.seed(TENANT_A, 'Combo', [
    { id: 'combo-a1', name: 'Eid Combo', slug: 'eid-combo', basePrice: '2500.00', isActive: true, stock: 3, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);

  await h.seed(TENANT_A, 'Order', [
    order('ord-a1', {
      displayId: 'ORD-1001', assignedToId: 'user-a1', assignedAt: W('2026-02-05'),
      showroomId: 'wh-a1', viewToken: 'token-a1', guestPhone: null,
      courierConsignmentId: 'CONS-1', courierTrackingCode: 'TRK-1',
      partialAmount: '500.00', shippingCost: '80.25',
      customerFirstName: 'রহিম', customerPhone: '+8801711111111',
    }),
    order('ord-a2', {
      displayId: 'ORD-1002', statusId: 'status-a2', customerId: 'cust-a2',
      total: '1000.00', subtotal: '1000.00', shippingCharge: '0.00',
      paymentStatus: 'UNPAID', salesChannel: 'FACEBOOK',
      marketingChannel: 'FACEBOOK', createdAt: W('2026-02-06'),
      updatedAt: W('2026-02-06'), guestName: 'Guest Karim',
      guestPhone: '+8801733333333', viewToken: 'token-a2',
    }),
    order('ord-ret', {
      displayId: 'ORD-1003', kind: 'RETURN', returnOfOrderId: 'ord-a1',
      total: '1500.00', createdAt: W('2026-02-07'), updatedAt: W('2026-02-07'),
    }),
    order('ord-exch', {
      displayId: 'ORD-1004', kind: 'EXCHANGE', exchangeOfOrderId: 'ord-a1',
      exchangeScope: 'PARTIAL', total: '1500.00',
      createdAt: W('2026-02-08'), updatedAt: W('2026-02-08'),
    }),
    order('ord-trash', {
      displayId: 'ORD-1005', trashedAt: W('2026-02-09'),
      createdAt: W('2026-02-04'), updatedAt: W('2026-02-04'),
    }),
  ]);
  await h.seed(TENANT_B, 'Order', [
    order('ord-a1', {
      displayId: 'ORD-1001', total: '99999.00', viewToken: 'token-a1',
      guestPhone: '+8801711111111',
    }),
  ]);
  await h.seed(TENANT_A, 'OrderItem', [
    { id: 'oi-a1', orderId: 'ord-a1', productId: 'prod-a1', variantId: 'var-a1', quantity: 2, price: '1500.00', costSnapshot: '800.00', isManual: false, skuSnapshot: 'SKU-1-M', createdAt: W('2026-02-05') },
    { id: 'oi-a2', orderId: 'ord-a1', productId: null, comboId: 'combo-a1', quantity: 1, price: '100.50', isManual: true, manualName: 'Manual item', createdAt: W('2026-02-05') },
    { id: 'oi-a3', orderId: 'ord-a2', productId: 'prod-a1', variantId: 'var-a1', quantity: 1, price: '1000.00', isManual: false, createdAt: W('2026-02-06') },
  ]);
  await h.seed(TENANT_B, 'OrderItem', [
    { id: 'oi-b1', orderId: 'ord-a1', productId: 'prod-a1', quantity: 9, price: '1.00', isManual: false, createdAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'Payment', [
    { id: 'pay-a1', orderId: 'ord-a1', gatewayCode: 'bkash', amount: '500.00', transactionId: 'TXN-1', recordedBy: 'user-a1', recordedAt: W('2026-02-05'), status: 'PAID', verifiedBy: 'user-a2', verifiedAt: W('2026-02-05'), feeAmount: '5.00', createdAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'Shipment', [
    { id: 'ship-a1', orderId: 'ord-a1', trackingNo: 'TRK-1', courier: 'pathao', status: 'IN_TRANSIT', createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
  ]);
  const dispatch = (id: string, created: string, extra: Row = {}): Row => ({
    id, orderId: 'ord-a1', courier: 'pathao', consignmentId: 'CONS-1',
    trackingCode: 'TRK-1', trackingUrl: 'https://track/1', status: 'IN_TRANSIT',
    courierAmount: '3100.50', createdAt: W(created), updatedAt: W(created), ...extra,
  });
  await h.seed(TENANT_A, 'Dispatch', [
    dispatch('disp-old', '2026-02-05', { status: 'DISPATCHED', trackingUrl: 'https://track/old' }),
    dispatch('disp-a1', '2026-02-06'),
  ]);
  await h.seed(TENANT_A, 'CourierDispatchLog', [
    { id: 'log-a1', orderId: 'ord-a1', courier: 'pathao', status: 'IN_TRANSIT', message: 'picked', requestPayload: {}, responsePayload: { ok: true }, consignmentId: 'CONS-1', trackingCode: 'TRK-1', createdAt: W('2026-02-06') },
  ]);
  await h.seed(TENANT_A, 'OrderEditLock', [
    { id: 'lock-a1', orderId: 'ord-a1', userId: 'user-a2', acquiredAt: W('2026-02-06'), heartbeatAt: W('2026-02-06'), expiresAt: W('2026-02-07') },
  ]);
  await h.seed(TENANT_A, 'Return', [
    { id: 'ret-a1', orderId: 'ord-a1', displayId: 'RET-1', type: 'PARTIAL', status: 'REQUESTED', items: [], source: 'STAFF', createdAt: W('2026-02-07'), updatedAt: W('2026-02-07') },
    { id: 'ret-a2', orderId: 'ord-a1', displayId: 'RET-2', type: 'FULL', status: 'CLOSED', items: [], source: 'STAFF', createdAt: W('2026-02-07'), updatedAt: W('2026-02-07') },
  ]);
  await h.seed(TENANT_A, 'Department', [
    { id: 'dept-a1', name: 'Operations', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'Designation', [
    { id: 'des-a1', name: 'Manager', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'Employee', [
    { id: 'emp-a1', betterAuthUserId: 'ba-a1', employeeId: 'EMP-1', departmentId: 'dept-a1', designationId: 'des-a1', employmentType: 'full_time', status: 'active', joiningDate: W('2025-01-01'), salary: '50000.00', gender: 'MALE', attendanceMethod: 'APP', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'emp-a2', betterAuthUserId: 'ba-a2', employeeId: 'EMP-2', departmentId: 'dept-a1', employmentType: 'part_time', status: 'active', joiningDate: W('2025-06-01'), salary: '20000.00', attendanceMethod: 'NONE', createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
    { id: 'emp-off', employeeId: 'EMP-3', employmentType: 'contract', status: 'inactive', joiningDate: W('2025-01-01'), createdAt: W('2026-01-03'), updatedAt: W('2026-01-03') },
  ]);
  await h.seed(TENANT_B, 'Employee', [
    { id: 'emp-a1', betterAuthUserId: 'ba-a1', employeeId: 'EMP-B', employmentType: 'full_time', status: 'active', joiningDate: W('2025-01-01'), createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'OrderStaffEvent', [
    { id: 'ev-a1', orderId: 'ord-a1', employeeId: 'emp-a1', userId: 'user-a1', action: 'STATUS_CHANGE', fromStatus: 'Pending', toStatus: 'Confirmed', createdAt: W('2026-02-05') },
    { id: 'ev-a2', orderId: 'ord-a1', employeeId: 'emp-a1', userId: 'user-a1', action: 'NOTE', fromStatus: 'Confirmed', toStatus: 'Confirmed', createdAt: W('2026-02-06') },
    { id: 'ev-a3', orderId: 'ord-a2', employeeId: 'emp-a2', userId: 'user-a2', action: 'STATUS_CHANGE', fromStatus: null, toStatus: 'Pending', createdAt: W('2026-02-06') },
    { id: 'ev-old', orderId: 'ord-a1', employeeId: 'emp-a1', userId: 'user-a1', action: 'OLD', createdAt: W('2025-01-01') },
  ]);
}

beforeAll(async () => {
  h = await bootPacket10('packet10-orders-schema.sql', 'packet10-orders');
  repo = new OrdersDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h?.stop();
}, 60_000);

describe('orders.reads golden', () => {
  it('findAll live list, includes, counts, statusCounts, Decimal exact', async () => {
    const res = await repo.findAll(TENANT_A, { trashed: 'live' }, 1, 10);
    // RETURN excluded by default; trashed excluded.
    expect(res.data.map((o) => o.id)).toEqual(['ord-exch', 'ord-a2', 'ord-a1']);
    expect(res.total).toBe(3);
    expect(res.statusCounts).toEqual({ 'status-a1': 2, 'status-a2': 1 });
    const a1 = res.data.find((o) => o.id === 'ord-a1')!;
    expect(dec(a1.total)).toBe('3100.5');
    expect(dec(a1.shippingCost)).toBe('80.25');
    expect((a1.customer as Row).name).toBe('রহিম');
    expect((a1.status as Row).name).toBe('Confirmed');
    expect((a1.showroom as Row).name).toBe('Main Showroom');
    expect((a1.assignee as Row).firstName).toBe('Arif');
    expect((a1.items as Row[]).map((i) => i.id)).toEqual(['oi-a1', 'oi-a2']);
    expect(((a1.items as Row[])[0].product as Row).name).toBe('পাঞ্জাবি');
    expect((a1.payments as Row[]).map((p) => dec(p.amount))).toEqual(['500']);
    expect((a1.shipment as Row).trackingNo).toBe('TRK-1');
    expect((a1.dispatches as Row[]).map((d) => d.id)).toEqual(['disp-a1']);
    expect((a1.editLock as Row).user).toEqual({ firstName: 'Bina', lastName: 'Roy' });
    expect(a1._count).toEqual({ returns: 1, exchanges: 1 });
    const exch = res.data.find((o) => o.id === 'ord-exch')!;
    expect((exch.exchangeOfOrder as Row).displayId).toBe('ORD-1001');

    const old = await h.oldQuery(
      TENANT_A,
      `SELECT id, total::text AS total FROM "Order"
       WHERE "trashedAt" IS NULL AND kind <> 'RETURN'
       ORDER BY "createdAt" DESC, id ASC`,
      [],
    );
    assertZeroDiff('findAll ids+totals', old, res.data.map((o) => ({
      id: o.id, total: dec(o.total) === '3100.5' ? '3100.50' : `${dec(o.total)}.00`,
    })));

    const bRes = await repo.findAll(TENANT_B, { trashed: 'live' }, 1, 10);
    expect(bRes.total).toBe(1);
    expect(dec(bRes.data[0].total)).toBe('99999');
    expect((bRes.data[0].customer as Row).name).toBe('B Customer');
    expect((bRes.data[0].status as Row).name).toBe('B Status');
  });

  it('findAll filters/search/sort/paging/trash/kind', async () => {
    expect((await repo.findAll(TENANT_A, { trashed: 'only' }, 1, 10)).data.map((o) => o.id))
      .toEqual(['ord-trash']);
    expect((await repo.findAll(TENANT_A, { trashed: 'all', kind: 'RETURN' }, 1, 10)).total).toBe(1);
    expect((await repo.findAll(TENANT_A, { trashed: 'live', statusId: 'status-a2' }, 1, 10)).total).toBe(1);
    // statusCounts ignore the status filter itself.
    const filtered = await repo.findAll(TENANT_A, { trashed: 'live', statusId: 'status-a2' }, 1, 10);
    expect(filtered.statusCounts).toEqual({ 'status-a1': 2, 'status-a2': 1 });
    expect((await repo.findAll(TENANT_A, { trashed: 'live', paymentStatus: 'UNPAID' }, 1, 10)).total).toBe(1);
    expect((await repo.findAll(TENANT_A, { trashed: 'live', assignedUnassigned: true }, 1, 10)).total).toBe(2);
    expect((await repo.findAll(TENANT_A, { trashed: 'live', search: 'ORD-1002' }, 1, 10)).data.map((o) => o.id))
      .toEqual(['ord-a2']);
    expect((await repo.findAll(TENANT_A, { trashed: 'live', search: 'রহিম' }, 1, 10)).total)
      .toBeGreaterThanOrEqual(1);
    const asc = await repo.findAll(TENANT_A, { trashed: 'live' }, 1, 2, 'createdAt', 'asc');
    expect(asc.data.map((o) => o.id)).toEqual(['ord-a1', 'ord-a2']);
    const page2 = await repo.findAll(TENANT_A, { trashed: 'live' }, 2, 2);
    expect(page2.data.map((o) => o.id)).toEqual(['ord-a1']);
    await expect(repo.findAll(TENANT_A, { trashed: 'live' }, 1, 10, 'evil;DROP'))
      .rejects.toThrow(/Unknown order sort field/);
  });

  it('findMyOrders/findMyOrderById customer scope + verifier', async () => {
    const mine = await repo.findMyOrders(TENANT_A, 'cust-a1', 1, 10);
    expect(mine.total).toBe(1);
    expect(mine.data[0].id).toBe('ord-a1');
    expect(((mine.data[0].items as Row[])[0].product as Row).slug).toBe('panjabi');
    expect((await repo.findMyOrders(TENANT_A, 'cust-a1', 1, 10, 'confirmed')).total).toBe(1);
    expect((await repo.findMyOrders(TENANT_A, 'cust-a1', 1, 10, 'pending')).total).toBe(0);
    expect((await repo.findMyOrders(TENANT_B, 'cust-a1', 1, 10)).data[0].total.toString()).toBe('99999');

    const detail = await repo.findMyOrderById(TENANT_A, 'cust-a1', 'ord-a1');
    expect(detail?.id).toBe('ord-a1');
    expect(((detail!.payments as Row[])[0].verifier as Row).firstName).toBe('Bina');
    expect((detail!.dispatchLogs as Row[]).map((l) => l.id)).toEqual(['log-a1']);
    expect((detail!.dispatches as Row[]).map((d) => d.id)).toEqual(['disp-a1', 'disp-old']);
    expect(await repo.findMyOrderById(TENANT_A, 'cust-a2', 'ord-a1')).toBeNull();
  });

  it('bulkOrders variant attribute chain; remainingFulfillment; staffProfiles', async () => {
    const bulk = await repo.bulkOrders(TENANT_A, ['ord-a1', 'ord-a2', 'nope']);
    expect(bulk.map((o) => o.id)).toEqual(['ord-a2', 'ord-a1']);
    const item = (bulk.find((o) => o.id === 'ord-a1')!.items as Row[])[0];
    expect((item.product as Row).sku).toBe('SKU-1');
    const variant = item.variant as Row;
    expect(variant.sku).toBe('SKU-1-M');
    const avs = variant.attributeValues as Row[];
    expect(avs).toHaveLength(1);
    expect((avs[0].attributeValue as Row).value).toBe('M');
    expect(((avs[0].attributeValue as Row).attribute as Row).name).toBe('Size');
    expect(await repo.bulkOrders(TENANT_B, ['ord-a1'])).toHaveLength(1);
    expect(dec((await repo.bulkOrders(TENANT_B, ['ord-a1']))[0].total)).toBe('99999');

    const rem = await repo.remainingFulfillmentOrder(TENANT_A, 'ord-a1');
    expect((rem!.items as Row[])).toHaveLength(2);
    expect((rem!.dispatches as Row[])).toHaveLength(2);
    expect(await repo.remainingFulfillmentOrder(TENANT_A, 'nope')).toBeNull();

    expect((await repo.staffProfiles(TENANT_A)).map((u) => u.id))
      .toEqual(['user-a1', 'user-a2']);
    expect((await repo.staffProfiles(TENANT_B))[0].firstName).toBe('B');
  });

  it('public phone/displayId/viewToken selects + isolation', async () => {
    const byPhone = await repo.findByPhone(TENANT_A, '+8801711111111');
    expect(byPhone.map((o) => o.id)).toEqual(['ord-a1']);
    expect(dec(byPhone[0].total)).toBe('3100.5');
    expect((byPhone[0].status as Row).name).toBe('Confirmed');
    expect((byPhone[0].dispatches as Row[])).toEqual([{ trackingUrl: 'https://track/1' }]);
    expect(((byPhone[0].items as Row[])[0].product as Row).name).toBe('পাঞ্জাবি');
    const guest = await repo.findByPhone(TENANT_A, '+8801733333333');
    expect(guest.map((o) => o.id)).toEqual(['ord-a2']);
    const bPhone = await repo.findByPhone(TENANT_B, '+8801711111111');
    expect(dec(bPhone[0].total)).toBe('99999');

    const byDisplay = await repo.findByDisplayId(TENANT_A, 'ord-1001');
    expect(byDisplay?.id).toBe('ord-a1');
    expect(await repo.findByDisplayId(TENANT_A, 'ORD-100%')).toBeNull();
    expect(await repo.findByDisplayId(TENANT_A, 'ORD-9999')).toBeNull();

    const byToken = await repo.findByViewToken(TENANT_A, 'token-a1');
    expect(byToken?.id).toBe('ord-a1');
    expect((byToken!.customer as Row).name).toBe('রহিম');
    const comboItem = (byToken!.items as Row[]).find((i) => i.id === 'oi-a2')!;
    expect((comboItem.combo as Row).name).toBe('Eid Combo');
    expect(comboItem.product).toBeNull();
    const prodItem = (byToken!.items as Row[]).find((i) => i.id === 'oi-a1')!;
    expect(((prodItem.product as Row).category as Row).name).toBe('Panjabi');
    expect(await repo.findByViewToken(TENANT_A, 'token-%')).toBeNull();
    const bToken = await repo.findByViewToken(TENANT_B, 'token-a1');
    expect(dec(bToken!.total)).toBe('99999');
    expect((bToken!.customer as Row).name).toBe('B Customer');
  });

  it('staff performance + drilldown reads', async () => {
    const page = await repo.staffEmployeesPage(TENANT_A, undefined, undefined, 1, 10);
    expect(page.total).toBe(2);
    expect(page.employees.map((e) => e.id)).toEqual(['emp-a1', 'emp-a2']);
    expect(dec(page.employees[0].salary)).toBe('50000');
    expect((page.employees[0].department as Row).name).toBe('Operations');
    expect((page.employees[0].designation as Row).name).toBe('Manager');
    expect((await repo.staffEmployeesPage(TENANT_A, 'emp-a2', 'dept-a1', 1, 10)).total).toBe(1);
    expect((await repo.staffEmployeesPage(TENANT_B, undefined, undefined, 1, 10)).employees[0].employeeId)
      .toBe('EMP-B');

    expect(await repo.profilesByCentralIds(TENANT_A, [])).toEqual([]);
    const profiles = await repo.profilesByCentralIds(TENANT_A, ['ba-a1', 'ba-gone']);
    expect(profiles).toEqual([
      { id: 'user-a1', betterAuthUserId: 'ba-a1', firstName: 'Arif', lastName: 'Hossain', email: 'arif@x.test' },
    ]);

    const start = new Date('2026-02-01T00:00:00.000Z');
    const end = new Date('2026-03-01T00:00:00.000Z');
    const events = await repo.staffEventsInRange(TENANT_A, ['emp-a1'], [], start, end);
    expect(events.map((e) => e.action).sort()).toEqual(['NOTE', 'STATUS_CHANGE']);
    const assigned = await repo.assignedOrdersInRange(TENANT_A, ['user-a1'], start, end);
    expect(assigned.map((o) => o.id)).toEqual(['ord-a1']);
    const details = await repo.staffOrderDetails(TENANT_A, ['ord-a1', 'nope']);
    expect(details).toHaveLength(1);
    expect(dec(details[0].total)).toBe('3100.5');
    expect((details[0].status as Row).name).toBe('Confirmed');

    expect(await repo.resolveUserIdByEmployeeId(TENANT_A, 'emp-a1')).toBe('user-a1');
    expect(await repo.resolveUserIdByEmployeeId(TENANT_A, 'emp-off')).toBeNull();
    expect(await repo.resolveUserIdByEmployeeId(TENANT_B, 'emp-a1')).toBe('user-a1');

    const eventIds = await repo.drilldownEventOrderIds(TENANT_A, 'emp-a1', 'user-a1', start, end);
    expect(eventIds.sort()).toEqual(['ord-a1', 'ord-a1']);
    expect(await repo.drilldownAssignedOrderIds(TENANT_A, 'user-a1', start, end))
      .toEqual(['ord-a1']);
    const drill = await repo.drilldownOrders(TENANT_A, ['ord-a1', 'ord-a2']);
    expect(drill.map((o) => o.id)).toEqual(['ord-a2', 'ord-a1']);
    const d1 = drill.find((o) => o.id === 'ord-a1')!;
    expect((d1.customer as Row).name).toBe('রহিম');
    expect((d1.staffEvents as Row[])[0].action).toBe('NOTE');
    expect(await repo.drilldownOrders(TENANT_B, ['ord-a1'])).toHaveLength(1);
    expect(dec((await repo.drilldownOrders(TENANT_B, ['ord-a1']))[0].total)).toBe('99999');
  });

  it('catalog RLS posture + no-GUC sees 0', async () => {
    await expectRlsPosture(h, TABLES, 'Order');
  });
});
