import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { OrdersDrizzleRepository } from '../../src/orders/orders-drizzle.repository';
import { ProductsDrizzleRepository } from '../../src/products/products-drizzle.repository';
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
 * Golden equivalence + isolation + rollback, packet19-E
 * (DEC-22): 'orders.writes' (proposed closure, flag OFF) +
 * 'products.writes' expansion. Old path: REAL PrismaClient
 * per tenant (adapter-pg, tenant GUC via pool options, RLS
 * alone, exact service data shapes). New path: repositories
 * on DatabaseService.withTenant (tenant_id=$1 + RLS).
 * Same ids seeded in both tenants; old runs on A, new on B.
 *
 * PINNED Prisma (not exercised): order create/updateOrder/
 * status transitions/payment/add-remove item/partial
 * returns/bulk dispatch/stock, product create/update/drafts/
 * generate/removeVariant/price updateVariant/effective-price.
 */

const TABLES = [
  'Attribute', 'AttributeValue', 'Category', 'Combo',
  'CourierDispatchLog', 'CustomerProfile', 'Department',
  'Designation', 'Dispatch', 'Employee', 'Order', 'OrderEditLock',
  'OrderItem', 'OrderStaffEvent', 'OrderStatus', 'Payment',
  'Product', 'ProductVariant', 'ProductVariantAttributeValue',
  'Return', 'Shipment', 'User', 'Warehouse', 'Tag', 'ProductTag',
  'ComboItem', 'StoreProductMapping',
];

let h: Packet10Db;
let orders: OrdersDrizzleRepository;
let products: ProductsDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
type Row = Record<string, unknown>;
const codeOf = (err: unknown) => (err as { code?: string })?.code;

function normalized(row: Row): Row {
  const { tenantId: _t, createdAt: _c, updatedAt: _u, ...rest } = row;
  return rest;
}
const orderSeed = (id: string, extra: Row = {}): Row => ({
  id,
  displayId: `ORD-${id}`,
  kind: 'SALE',
  customerId: 'cust-1',
  statusId: 'status-1',
  subtotal: '3000.00',
  shippingCharge: '100.50',
  discount: '0.00',
  autoDiscount: '0.00',
  total: '3100.50',
  shippingAddress: { city: 'Dhaka' },
  timeline: [{ type: 'created', timestamp: '2026-02-01T10:00:00.000Z' }],
  paymentStatus: 'PAID',
  source: 'ECOMMERCE',
  salesChannel: 'WEBSITE',
  channel: 'WEBSITE',
  salesChannelType: 'ONLINE',
  paymentOptionType: 'CASH_ON_DELIVERY',
  acquisitionType: 'ORGANIC',
  stockRestored: false,
  shippingChargeOverridden: false,
  ingestFlags: [],
  createdAt: W('2026-02-01'),
  updatedAt: W('2026-02-01'),
  ...extra,
});

beforeAll(async () => {
  h = await bootPacket10('packet19e-schema.sql', 'packet19e');
  orders = new OrdersDrizzleRepository(h.db);
  products = new ProductsDrizzleRepository(h.db);
  const mkPrisma = (tenantId: string) => {
    const pool = new Pool({
      connectionString: h.golden.appUrl,
      options: `-c app.tenant_id=${tenantId}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    return new PrismaClient({ adapter: new PrismaPg(pool) });
  };
  prismaA = mkPrisma(TENANT_A);
  prismaB = mkPrisma(TENANT_B);

  for (const tenant of [TENANT_A, TENANT_B]) {
    // Global-unique tables (ProductTag PK, ComboItem,
    // StoreProductMapping) cannot carry same ids in both
    // tenants — production product ids are globally unique.
    const sfx = tenant === TENANT_B ? 'b' : '';
    await h.seed(tenant, 'OrderStatus', [
      { id: 'status-1', name: 'Pending', color: '#aa0', nextStatuses: [], isInitial: true, isFinal: false, sortOrder: 1, createdAt: W('2026-01-01') },
      { id: 'status-2', name: 'Confirmed', color: '#0a0', nextStatuses: [], isInitial: false, isFinal: false, sortOrder: 2, createdAt: W('2026-01-01') },
      { id: 'status-3', name: 'Delivered', color: '#00a', nextStatuses: [], isInitial: false, isFinal: true, sortOrder: 3, createdAt: W('2026-01-01') },
    ]);
    await h.seed(tenant, 'CustomerProfile', [
      { id: 'cust-1', phone: '+8801711111111', email: 'rahim@x.test', name: 'রহিম', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    ]);
    await h.seed(tenant, 'User', [
      { id: 'user-1', firstName: 'Ayesha', lastName: 'Khan', email: 'ayesha@x.test', phoneNumber: '01700000000', betterAuthUserId: 'ba-1', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
      { id: 'user-2', firstName: 'Karim', lastName: 'Rahman', email: 'karim@x.test', phoneNumber: '01800000000', betterAuthUserId: 'ba-2', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    ]);
    await h.seed(tenant, 'Employee', [
      { id: 'emp-1', betterAuthUserId: 'ba-1', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    ]);
    await h.seed(tenant, 'Order', [
      orderSeed('order-1'),
      orderSeed('order-2', { viewToken: null }),
      orderSeed('order-3', { viewToken: null, trashedAt: W('2026-02-02') }),
      orderSeed('order-4', { timeline: [] }),
    ]);
    await h.seed(tenant, 'Product', [
      { id: 'prod-1', name: 'পাঞ্জাবি', slug: 'panjabi', type: 'variable', basePrice: '1500.00', effectivePrice: '1500.00', stock: 5, availabilityMode: 'MANAGED_STOCK', isFeatured: false, isActive: true, status: 'active', manageStock: true, syncManagedStock: false, reservedStock: 0, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
      { id: 'prod-2', name: 'Shirt', slug: 'shirt', type: 'simple', basePrice: '900.00', effectivePrice: '900.00', stock: 3, availabilityMode: 'MANAGED_STOCK', isFeatured: false, isActive: true, status: 'active', manageStock: true, syncManagedStock: false, reservedStock: 0, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    ]);
    await h.seed(tenant, 'ProductVariant', [
      { id: 'var-1', productId: 'prod-1', sku: 'SKU-1', sortOrder: 0, price: '1500.00', salePrice: null, stock: 5, standardCost: '900.00', image: null, images: null, isActive: true, reservedStock: 0, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
      { id: 'var-2', productId: 'prod-1', sku: 'SKU-2', sortOrder: 1, price: '1600.00', salePrice: null, stock: 2, standardCost: null, image: null, images: null, isActive: true, reservedStock: 0, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    ]);
    await h.seed(tenant, 'Tag', [
      { id: 'tag-old', name: 'Old', slug: 'old', productCount: 1, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
      { id: 'tag-cotton', name: 'Cotton', slug: 'cotton', productCount: 3, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    ]);
    await h.seed(tenant, 'Product', [
      { id: `prod-1${sfx}x`, name: 'TagProd', slug: `tagprod${sfx}`, type: 'simple', basePrice: '100.00', effectivePrice: '100.00', stock: 1, availabilityMode: 'MANAGED_STOCK', isFeatured: false, isActive: true, status: 'active', manageStock: true, syncManagedStock: false, reservedStock: 0, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    ]);
    await h.seed(tenant, 'Tag', [
      { id: `tag-old${sfx}x`, name: 'OldX', slug: 'oldx', productCount: 1, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    ]);
    await h.seed(tenant, 'ProductTag', [
      { productId: `prod-1${sfx}x`, tagId: `tag-old${sfx}x` },
    ]);
    await h.seed(tenant, 'ComboItem', [
      { id: 'combo-item-1', comboId: `combo-1${sfx}`, productId: 'prod-2', variantId: null, quantity: 1, price: '900.00', createdAt: W('2026-01-01') },
    ]);
    await h.seed(tenant, 'StoreProductMapping', [
      { id: 'map-1', storeId: `store-1${sfx}`, productId: 'prod-2', externalId: `ext-1${sfx}`, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    ]);
  }
}, 120_000);

afterAll(async () => {
  await prismaA?.$disconnect().catch(() => undefined);
  await prismaB?.$disconnect().catch(() => undefined);
  for (const pool of pools) await pool.end().catch(() => undefined);
  await h?.stop();
});

describe('packet19e golden posture', () => {
  it('RLS forced + no-GUC sees 0', async () => {
    await expectRlsPosture(h, TABLES, 'Order');
  });
});

describe('packet19e orders.writes golden', () => {
  it('addNote equivalence + missing/trashed null + isolation', async () => {
    const entry = {
      type: 'note',
      visibility: 'public',
      timestamp: '2026-02-03T10:00:00.000Z',
      note: 'কল করা হয়েছে',
      performedBy: 'user-1',
    };
    const oldOrder = await prismaA.order.findFirst({ where: { id: 'order-1' } });
    const oldRow = await prismaA.order.update({
      where: { id: 'order-1' },
      data: { timeline: [...oldOrder.timeline, entry] },
      include: { status: true, customer: { select: { id: true, name: true } } },
    });
    const newRow: any = await orders.addOrderNote(TENANT_B, 'order-1', entry);
    assertZeroDiff(
      'addNote',
      normalized({ ...oldRow, status: normalized(oldRow.status) }),
      normalized({ ...newRow, status: normalized(newRow.status) }),
    );
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));
    expect(newRow.updatedAt.getTime()).toBeGreaterThan(
      new Date('2026-02-01T10:00:00Z').getTime(),
    );
    expect(await orders.addOrderNote(TENANT_B, 'order-3', entry)).toBeNull();
    expect(await orders.addOrderNote(TENANT_B, 'ghost', entry)).toBeNull();
  });

  it('bulkAssign + rotateViewToken + backfill equivalence', async () => {
    const assignedAt = new Date('2026-02-03T10:00:00Z');
    const oldFound = await prismaA.order.findMany({
      where: { id: { in: ['order-1', 'order-3', 'ghost'] }, trashedAt: null },
      select: { id: true },
    });
    const oldRes = await prismaA.order.updateMany({
      where: { id: { in: oldFound.map((o: any) => o.id) } },
      data: { assignedToId: 'user-1', assignedAt },
    });
    const newOut = await orders.bulkAssignOrders(
      TENANT_B,
      ['order-1', 'order-3', 'ghost'],
      'user-1',
      assignedAt,
    );
    expect(newOut.foundIds.sort()).toEqual(
      oldFound.map((o: any) => o.id).sort(),
    );
    expect(newOut.count).toBe(oldRes.count);

    const token = 'token-fixed-a';
    const oldRot = await prismaA.order.update({
      where: { id: 'order-1' },
      data: { viewToken: token },
      select: { id: true, viewToken: true, displayId: true },
    });
    const newRot: any = await orders.rotateViewToken(TENANT_B, 'order-1', 'token-fixed-b');
    assertZeroDiff('rotate', { ...oldRot, viewToken: 'x' }, { ...newRot, viewToken: 'x' });
    expect(await orders.rotateViewToken(TENANT_B, 'order-3', 'x')).toBeNull();
    // Global viewToken unique: B reusing A's token value on
    // another order is P2002 on both paths.
    await expect(
      orders.rotateViewToken(TENANT_B, 'order-2', 'token-fixed-b'),
    ).rejects.toMatchObject({ code: 'P2002' });

    const oldBatch = await prismaA.order.findMany({
      where: { viewToken: null },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: 500,
    });
    for (const o of oldBatch) {
      await prismaA.order.update({
        where: { id: o.id },
        data: { viewToken: `old-${o.id}` },
      });
    }
    const newBatch = await orders.backfillViewTokensBatch(TENANT_B, null, 500);
    expect(newBatch.ids).toEqual(oldBatch.map((o: any) => o.id));
    expect(newBatch.updated).toBe(oldBatch.length);
    const again = await orders.backfillViewTokensBatch(TENANT_B, null, 500);
    expect(again.ids).toEqual([]);
  });

  it('trash/restore write + recognition patch equivalence', async () => {
    const timeline = [
      { status: 'Delivered', timestamp: '2026-02-02T10:00:00.000Z' },
      { type: 'trash', status: 'Delivered', timestamp: '2026-02-03T10:00:00.000Z', note: 'Order moved to trash', performedBy: 'staff' },
    ];
    const patch = {
      firstDeliveredAt: new Date('2026-02-02T10:00:00Z'),
      revenueDate: new Date('2026-02-02T10:00:00Z'),
      revenueDateSource: 'timeline',
    };
    await prismaA.order.update({
      where: { id: 'order-2' },
      data: { trashedAt: new Date('2026-02-03T10:00:00Z'), timeline, ...patch },
    });
    await orders.trashOrderWrite(
      TENANT_B,
      'order-2',
      new Date('2026-02-03T10:00:00Z'),
      timeline,
      patch,
    );
    const readBack = async (tenant: string) =>
      h.oldQuery(
        tenant,
        'SELECT "trashedAt", timeline, "firstDeliveredAt", "revenueDate", "revenueDateSource" FROM "Order" WHERE id = $1',
        ['order-2'],
      );
    assertZeroDiff('trash', (await readBack(TENANT_A))[0], (await readBack(TENANT_B))[0]);

    const restoreTimeline = [...timeline, { type: 'restore', timestamp: '2026-02-04T10:00:00.000Z', note: 'Order restored from trash' }];
    await prismaA.order.update({
      where: { id: 'order-2' },
      data: { trashedAt: null, timeline: restoreTimeline },
    });
    await orders.restoreOrderWrite(TENANT_B, 'order-2', restoreTimeline);
    assertZeroDiff('restore', (await readBack(TENANT_A))[0], (await readBack(TENANT_B))[0]);
    await expect(
      orders.restoreOrderWrite(TENANT_B, 'ghost', []),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('order-status config update/invalid/missing/P2002', async () => {
    const dto = { name: 'Pending Review', color: '#123', nextStatuses: ['status-2'], sortOrder: 5 };
    const oldRow = await prismaA.orderStatus.update({
      where: { id: 'status-1' },
      data: dto,
    });
    const out: any = await orders.updateOrderStatusConfig(TENANT_B, 'status-1', dto);
    expect(out.kind).toBe('ok');
    assertZeroDiff('status config', normalized(oldRow), normalized(out.row));
    expect(
      (await orders.updateOrderStatusConfig(TENANT_B, 'ghost', { name: 'x' })).kind,
    ).toBe('missing');
    expect(
      (await orders.updateOrderStatusConfig(TENANT_B, 'status-1', { nextStatuses: ['status-2', 'ghost'] })).kind,
    ).toBe('invalid-next');
    await expect(
      orders.updateOrderStatusConfig(TENANT_B, 'status-1', { name: 'Confirmed' }),
    ).rejects.toMatchObject({ code: 'P2002' });
    // Rollback: name unchanged after P2002.
    const rows = await h.oldQuery(TENANT_B, 'SELECT name FROM "OrderStatus" WHERE id = $1', ['status-1']);
    expect(rows[0].name).toBe('Pending Review');
  });

  it('edit-lock create/upsert/heartbeat/audit/delete + P2002 + cross-tenant guard', async () => {
    const expiresAt = new Date('2026-02-03T11:00:00Z');
    const oldLock = await prismaA.orderEditLock.create({
      data: { orderId: 'order-1', userId: 'user-1', expiresAt },
    });
    const newLock: any = await orders.createEditLock(TENANT_B, 'order-2', 'user-1', expiresAt);
    assertZeroDiff(
      'lock create',
      normalized({ ...oldLock, id: 'x', orderId: 'x', acquiredAt: undefined, heartbeatAt: undefined }),
      normalized({ ...newLock, id: 'x', orderId: 'x', acquiredAt: undefined, heartbeatAt: undefined }),
    );
    await expect(
      orders.createEditLock(TENANT_B, 'order-2', 'user-2', expiresAt),
    ).rejects.toMatchObject({ code: 'P2002' });

    const now = new Date('2026-02-03T10:30:00Z');
    const oldUpsert = await prismaA.orderEditLock.upsert({
      where: { orderId: 'order-1' },
      create: { orderId: 'order-1', userId: 'user-2', expiresAt },
      update: { userId: 'user-2', heartbeatAt: now, expiresAt },
    });
    const newUpsert: any = await orders.upsertEditLock(TENANT_B, 'order-2', 'user-2', now, expiresAt);
    assertZeroDiff(
      'lock upsert',
      normalized({ ...oldUpsert, id: 'x', orderId: 'x', acquiredAt: undefined }),
      normalized({ ...newUpsert, id: 'x', orderId: 'x', acquiredAt: undefined }),
    );
    // Cross-tenant: A upserting B's orderId lock (order-4
    // locked only in B) must not steal it.
    await orders.createEditLock(TENANT_B, 'order-4', 'user-1', expiresAt);
    await expect(
      orders.upsertEditLock(TENANT_A, 'order-4', 'user-2', now, expiresAt),
    ).rejects.toMatchObject({ code: 'P2002' });
    const bLock: any = await orders.findEditLock(TENANT_B, 'order-4');
    expect(bLock.userId).toBe('user-1');
    expect(await orders.findEditLock(TENANT_A, 'order-4')).toBeNull();

    expect(await orders.editLockDisplayName(TENANT_B, 'user-1')).toBe('Ayesha Khan');
    await orders.heartbeatEditLock(TENANT_B, 'order-2', now, expiresAt);
    await orders.appendEditLockAudit(TENANT_B, 'order-2', {
      type: 'edit_lock', visibility: 'private',
      timestamp: '2026-02-03T10:30:00.000Z', note: 'taken', performedBy: 'user-2',
    });
    const tl = await h.oldQuery(TENANT_B, 'SELECT timeline FROM "Order" WHERE id = $1', ['order-2']);
    expect((tl[0].timeline as unknown[]).length).toBeGreaterThan(1);
    await orders.deleteEditLock(TENANT_B, 'order-2');
    expect(await orders.findEditLock(TENANT_B, 'order-2')).toBeNull();
    await expect(
      orders.deleteEditLock(TENANT_B, 'order-2'),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('staff events create/bulk/resolve/backfill equivalence', async () => {
    expect(await orders.resolveEmployeeIdForActor(TENANT_B, 'user-1')).toBe('emp-1');
    expect(await orders.resolveEmployeeIdForActor(TENANT_B, 'emp-1')).toBe('emp-1');
    expect(await orders.resolveEmployeeIdForActor(TENANT_B, 'ayesha@x.test')).toBe('emp-1');
    expect(await orders.resolveEmployeeIdForActor(TENANT_B, 'nobody')).toBeNull();

    const createdAt = new Date('2026-02-03T10:00:00Z');
    const oldEvt = await prismaA.orderStaffEvent.create({
      data: {
        orderId: 'order-1', userId: 'user-1', employeeId: 'emp-1',
        action: 'assigned', fromStatus: null, toStatus: null,
        note: 'Assigned to staff', metadata: {}, createdAt,
      },
    });
    const newEvt: any = await orders.createStaffEvent(TENANT_B, {
      orderId: 'order-1', userId: 'user-1', employeeId: 'emp-1',
      action: 'assigned', fromStatus: null, toStatus: null,
      note: 'Assigned to staff', metadata: {}, createdAt,
    });
    assertZeroDiff(
      'staff event',
      normalized({ ...oldEvt, id: 'x' }),
      normalized({ ...newEvt, id: 'x' }),
    );

    const bulkRows = ['order-1', 'order-2'].map((orderId) => ({
      orderId, userId: 'user-1', employeeId: 'emp-1', action: 'confirmed',
      fromStatus: 'Pending', toStatus: 'Confirmed', note: null,
      metadata: {}, createdAt,
    }));
    const oldBulk = await prismaA.orderStaffEvent.createMany({ data: bulkRows });
    const newBulk = await orders.createStaffEvents(TENANT_B, bulkRows);
    expect(newBulk).toBe(oldBulk.count);

    // Backfill page: Prisma timeline-not-'[]' semantics vs repo.
    const oldPage = await prismaA.order.findMany({
      where: { timeline: { not: '[]' } },
      select: { id: true, timeline: true, assignedToId: true, createdAt: true },
      orderBy: { id: 'asc' },
      take: 500,
    });
    const newPage = await orders.staffBackfillPage(TENANT_B, 500);
    expect(newPage.orders.map((o) => o.id)).toEqual(
      oldPage.map((o: any) => o.id),
    );
  });
});

describe('packet19e products.writes golden', () => {
  it('syncTags equivalence + duplicate names + rollback on P2002', async () => {
    // Old path: exact Prisma sequence from syncTags.
    const oldSync = async (prisma: any, names: string[], productId: string) => {
      const oldTags = await prisma.productTag.findMany({
        where: { productId }, select: { tagId: true },
      });
      const oldTagIds = oldTags.map((t: any) => t.tagId);
      await prisma.productTag.deleteMany({ where: { productId } });
      if (oldTagIds.length > 0) {
        await prisma.tag.updateMany({
          where: { id: { in: oldTagIds } },
          data: { productCount: { decrement: 1 } },
        });
      }
      for (const name of names) {
        const slug = name.toLowerCase().replace(/\s+/g, '-');
        let tag = await prisma.tag.findFirst({ where: { slug } });
        if (tag) {
          await prisma.tag.update({
            where: { id: tag.id },
            data: { productCount: { increment: 1 } },
          });
        } else {
          tag = await prisma.tag.create({ data: { name, slug, productCount: 1 } });
        }
        await prisma.productTag.upsert({
          where: { productId_tagId: { productId, tagId: tag.id } },
          update: {},
          create: { productId, tagId: tag.id },
        });
      }
    };
    await oldSync(prismaA, ['Cotton', 'New Tag', 'Cotton'], 'prod-1x');
    await products.syncTags(
      TENANT_B,
      [
        { name: 'Cotton', slug: 'cotton' },
        { name: 'New Tag', slug: 'new-tag' },
        { name: 'Cotton', slug: 'cotton' },
      ],
      'prod-1bx',
    );
    const state = async (tenant: string) => {
      const tags = await h.oldQuery(
        tenant,
        'SELECT name, slug, "productCount" FROM "Tag" ORDER BY slug',
        [],
      );
      const links = await h.oldQuery(
        tenant,
        'SELECT pt."productId", t.slug FROM "ProductTag" pt JOIN "Tag" t ON t.id = pt."tagId" AND t.tenant_id = pt.tenant_id ORDER BY t.slug',
        [],
      );
      return {
        tags,
        links: links.map((l: any) => ({
          ...l,
          productId: String(l.productId).replace('prod-1bx', 'prod-1x'),
        })),
      };
    };
    assertZeroDiff('syncTags', await state(TENANT_A), await state(TENANT_B));

    // Rollback: name clash with different slug -> P2002 and
    // prior links/counts untouched (one tx).
    const before = await state(TENANT_B);
    await expect(
      products.syncTags(TENANT_B, [{ name: 'Cotton', slug: 'cotton-2' }], 'prod-1bx'),
    ).rejects.toMatchObject({ code: 'P2002' });
    assertZeroDiff('syncTags rollback', before, await state(TENANT_B));
  });

  it('updateVariantNonPrice equivalence + SKU P2002', async () => {
    const oldRow = await prismaA.productVariant.update({
      where: { id: 'var-1' },
      data: { sku: 'SKU-1B', image: 'a.jpg', images: ['a.jpg', 'b.jpg'] },
    });
    const newRow: any = await products.updateVariantNonPrice(TENANT_B, 'var-1', {
      sku: 'SKU-1B', image: 'a.jpg', images: ['a.jpg', 'b.jpg'],
    });
    assertZeroDiff('variant non-price', normalized(oldRow), normalized(newRow));
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));
    await expect(
      products.updateVariantNonPrice(TENANT_B, 'var-1', { sku: 'SKU-2' }),
    ).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      products.updateVariantNonPrice(TENANT_B, 'ghost', { image: null }),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('remove steps equivalence + P2025 + isolation', async () => {
    expect(await products.productExists(TENANT_B, 'prod-2')).toBe(true);
    expect(await products.productExists(TENANT_B, 'ghost')).toBe(false);
    const oldCombo = await prismaA.comboItem.deleteMany({
      where: { productId: 'prod-2' },
    });
    const newCombo = await products.deleteComboItemsForProduct(TENANT_B, 'prod-2');
    expect(newCombo).toBe(oldCombo.count);
    expect(await products.variantIdsForProduct(TENANT_B, 'prod-1')).toEqual(
      expect.arrayContaining(['var-1', 'var-2']),
    );
    await prismaA.product.delete({ where: { id: 'prod-2' } });
    await products.deleteProductRow(TENANT_B, 'prod-2');
    expect(await products.productExists(TENANT_B, 'prod-2')).toBe(false);
    expect(await products.storeIdsForProduct(TENANT_B, 'prod-2')).toEqual(['store-1b']);
    await expect(
      products.deleteProductRow(TENANT_B, 'prod-2'),
    ).rejects.toMatchObject({ code: 'P2025' });
    expect(codeOf(new Error('x'))).toBeUndefined();
  });
});
