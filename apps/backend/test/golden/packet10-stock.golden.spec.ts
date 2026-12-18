import { StockDrizzleRepository } from '../../src/stock/stock-drizzle.repository';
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
 * 'stock.reads' (22 Prisma sites, READ-ONLY cluster). Every
 * public method on real embedded PG: available/physical
 * aggregate, listPhysical/getPhysicalRecord includes,
 * listReservations bundle (physical/managed branches),
 * valuation, consumption history + restorations, costing
 * valuation lots, verify-stock bundle. Decimals exact
 * strings; no stock/money write anywhere. B tenant carries
 * same-id product/variant/physical rows with different
 * quantities — never surfaces for A.
 */

const TABLES = [
  'Attribute', 'AttributeValue', 'BinLocation',
  'ComboComponentPhysicalReservation', 'CostingLot',
  'CostingLotConsumption', 'CostingLotRestoration',
  'ManagedStockLedger', 'Order', 'OrderItem',
  'OrderItemComboComponent', 'PhysicalInventory',
  'PhysicalInventoryLedger', 'PhysicalReservation', 'Product',
  'ProductVariant', 'ProductVariantAttributeValue', 'Warehouse',
];

let h: Packet10Db;
let repo: StockDrizzleRepository;
const dec = (v: unknown) => (v === null || v === undefined ? null : String(v));
type Row = Record<string, unknown>;

async function seedAll(): Promise<void> {
  await h.seed(TENANT_A, 'Warehouse', [
    { id: 'wh-a1', name: 'Main', slug: 'main', type: 'main', country: 'BD', isActive: true, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'wh-a2', name: 'Showroom', slug: 'show', type: 'showroom', country: 'BD', isActive: true, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'Warehouse', [
    { id: 'wh-a1', name: 'B Main', slug: 'main', type: 'main', country: 'BD', isActive: true, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'BinLocation', [
    { id: 'bin-a1', warehouseId: 'wh-a1', code: 'A-01', isActive: true, createdAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'Product', [
    { id: 'prod-a1', name: 'পাঞ্জাবি', slug: 'panjabi', type: 'variable', basePrice: '1500.50', salePrice: '1200.00', effectivePrice: '1200.00', sku: 'SKU-1', stock: 7, lowStockQty: 2, availabilityMode: 'MANAGED_STOCK', images: ['/p.jpg'], isActive: true, status: 'active', reservedStock: 1, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'prod-a2', name: 'Always', slug: 'always', type: 'simple', basePrice: '100.00', effectivePrice: '100.00', stock: 0, availabilityMode: 'ALWAYS_IN_STOCK', isActive: true, status: 'active', reservedStock: 0, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'Product', [
    { id: 'prod-a1', name: 'B Product', slug: 'b', type: 'simple', basePrice: '1.00', effectivePrice: '1.00', sku: 'B', stock: 999, availabilityMode: 'MANAGED_STOCK', isActive: true, status: 'active', reservedStock: 99, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'ProductVariant', [
    { id: 'var-a1', productId: 'prod-a1', sku: 'SKU-1-M', sortOrder: 1, price: '1500.50', salePrice: '1200.00', stock: 4, standardCost: '800.25', isActive: true, reservedStock: 1, warehouseId: 'wh-a1', binLocationId: 'bin-a1', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'var-a2', productId: 'prod-a2', sku: 'ALW-1', sortOrder: 1, price: '100.00', stock: 0, isActive: true, reservedStock: 0, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'ProductVariant', [
    { id: 'var-a1', productId: 'prod-a1', sku: 'B-VAR', sortOrder: 1, price: '2.00', stock: 888, isActive: true, reservedStock: 88, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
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
  const pi = (id: string, extra: Row): Row => ({
    id, productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1',
    binLocationId: 'bin-a1', quantity: 10, reservedQuantity: 2,
    createdAt: W('2026-02-01'), updatedAt: W('2026-02-05'), ...extra,
  });
  await h.seed(TENANT_A, 'PhysicalInventory', [
    pi('pi-a1', {}),
    pi('pi-a2', { warehouseId: 'wh-a2', binLocationId: null, quantity: 5, reservedQuantity: 0, updatedAt: W('2026-02-06') }),
    pi('pi-a3', { variantId: null, quantity: 3, reservedQuantity: 1, updatedAt: W('2026-02-04') }),
  ]);
  await h.seed(TENANT_B, 'PhysicalInventory', [
    pi('pi-a1', { quantity: 777, reservedQuantity: 77 }),
  ]);
  await h.seed(TENANT_A, 'Order', [
    { id: 'ord-a1', displayId: 'ORD-1001', kind: 'SALE', total: '3100.50', subtotal: '3000.00', shippingCharge: '100.50', discount: '0.00', autoDiscount: '0.00', createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_B, 'Order', [
    { id: 'ord-a1', displayId: 'ORD-B', kind: 'SALE', total: '1.00', subtotal: '1.00', shippingCharge: '0.00', discount: '0.00', autoDiscount: '0.00', createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'OrderItem', [
    { id: 'oi-a1', orderId: 'ord-a1', productId: 'prod-a1', variantId: 'var-a1', quantity: 2, price: '1500.50', costSnapshot: '800.25', isManual: false, managedStockReserved: true, managedStockDeducted: false, createdAt: W('2026-02-05') },
    { id: 'oi-deducted', orderId: 'ord-a1', productId: 'prod-a1', variantId: 'var-a1', quantity: 1, price: '1500.50', isManual: false, managedStockReserved: true, managedStockDeducted: true, createdAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'OrderItemComboComponent', [
    { id: 'cc-a1', orderItemId: 'oi-a1', comboItemId: 'combo-item-1', productId: 'prod-a1', variantId: 'var-a1', unitQuantity: 1, totalQuantity: 2, managedStockReserved: true, managedStockDeducted: false, createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'PhysicalReservation', [
    { id: 'pres-a1', orderId: 'ord-a1', orderItemId: 'oi-a1', cycleId: 'cycle-1', productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1', quantity: 2, status: 'ACTIVE', createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
    { id: 'pres-done', orderId: 'ord-a1', orderItemId: 'oi-a1', cycleId: 'cycle-1', productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1', quantity: 1, status: 'RELEASED', createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_B, 'PhysicalReservation', [
    { id: 'pres-b1', orderId: 'ord-a1', orderItemId: 'oi-a1', cycleId: 'cycle-b', productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1', quantity: 9, status: 'ACTIVE', createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'ComboComponentPhysicalReservation', [
    { id: 'cpres-a1', componentId: 'cc-a1', orderId: 'ord-a1', cycleId: 'cycle-1', productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1', quantity: 2, status: 'ACTIVE', createdAt: W('2026-02-05'), updatedAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'CostingLot', [
    { id: 'lot-a1', productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1', lotNumber: 'LOT-1', unitCost: '800.25', totalCost: '8002.50', quantity: 10, remainingQty: 8, receivedAt: W('2026-01-10'), createdAt: W('2026-01-10') },
    { id: 'lot-a2', productId: 'prod-a1', variantId: null, warehouseId: 'wh-a2', lotNumber: 'LOT-2', unitCost: '700.00', totalCost: '0.00', quantity: 5, remainingQty: 0, receivedAt: W('2026-01-11'), createdAt: W('2026-01-11') },
  ]);
  await h.seed(TENANT_B, 'CostingLot', [
    { id: 'lot-b1', productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1', lotNumber: 'LOT-B', unitCost: '1.00', totalCost: '9.00', quantity: 9, remainingQty: 9, receivedAt: W('2026-01-10'), createdAt: W('2026-01-10') },
  ]);
  await h.seed(TENANT_A, 'CostingLotConsumption', [
    { id: 'cons-a1', costingLotId: 'lot-a1', type: 'FULFILLMENT', quantity: 2, unitCost: '800.25', referenceType: 'ORDER_ITEM', referenceId: 'oi-a1', cycleId: 'cycle-1', createdAt: W('2026-02-05') },
    { id: 'cons-adj', costingLotId: 'lot-a1', type: 'ADJUSTMENT', quantity: 1, unitCost: '800.25', referenceType: 'ORDER_ITEM', referenceId: 'oi-a1', createdAt: W('2026-02-06') },
  ]);
  await h.seed(TENANT_A, 'CostingLotRestoration', [
    { id: 'rest-a1', consumptionId: 'cons-a1', returnReferenceId: 'ret-1', cycleId: 'cycle-1', quantity: 1, unitCost: '800.25', createdAt: W('2026-02-07') },
  ]);
  await h.seed(TENANT_A, 'ManagedStockLedger', [
    { id: 'msl-old', productId: 'prod-a1', variantId: 'var-a1', quantity: 10, direction: 'IN', type: 'INITIAL', stockBefore: 0, stockAfter: 10, reservedBefore: 0, reservedAfter: 0, referenceType: 'MANUAL', performedAt: W('2026-02-01') },
    { id: 'msl-a1', productId: 'prod-a1', variantId: 'var-a1', quantity: 2, direction: 'OUT', type: 'RESERVE', stockBefore: 10, stockAfter: 4, reservedBefore: 0, reservedAfter: 1, referenceType: 'ORDER_ITEM', referenceId: 'oi-a1', performedAt: W('2026-02-05') },
  ]);
  await h.seed(TENANT_A, 'PhysicalInventoryLedger', [
    { id: 'pil-a1', productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1', quantity: 2, direction: 'OUT', stockBefore: 12, stockAfter: 10, reservedBefore: 0, reservedAfter: 2, type: 'RESERVE', unitCost: '800.25', createdAt: W('2026-02-05') },
  ]);
}

beforeAll(async () => {
  h = await bootPacket10('packet10-stock-schema.sql', 'packet10-stock');
  repo = new StockDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h?.stop();
}, 60_000);

describe('stock.reads golden', () => {
  it('availableStock product/variant/missing + isolation', async () => {
    expect(await repo.availableStock(TENANT_A, 'prod-a1'))
      .toEqual({ managedStockQuantity: 7, reservedStock: 1 });
    expect(await repo.availableStock(TENANT_A, 'prod-a1', 'var-a1'))
      .toEqual({ managedStockQuantity: 4, reservedStock: 1 });
    expect(await repo.availableStock(TENANT_A, 'nope')).toBeNull();
    expect(await repo.availableStock(TENANT_B, 'prod-a1'))
      .toEqual({ managedStockQuantity: 999, reservedStock: 99 });
    expect(await repo.availableStock(TENANT_B, 'prod-a1', 'var-a1'))
      .toEqual({ managedStockQuantity: 888, reservedStock: 88 });
  });

  it('physicalAvailabilityAggregate with/without variant, empty', async () => {
    expect(await repo.physicalAvailabilityAggregate(TENANT_A, 'prod-a1', 'wh-a1'))
      .toEqual({ count: 2, quantity: 13, reservedQuantity: 3 });
    expect(await repo.physicalAvailabilityAggregate(TENANT_A, 'prod-a1', 'wh-a1', 'var-a1'))
      .toEqual({ count: 1, quantity: 10, reservedQuantity: 2 });
    expect(await repo.physicalAvailabilityAggregate(TENANT_A, 'prod-a1', 'wh-gone'))
      .toEqual({ count: 0, quantity: 0, reservedQuantity: 0 });
    const old = await h.oldQuery(
      TENANT_A,
      `SELECT count(*)::int AS count, sum(quantity)::int AS quantity,
       sum("reservedQuantity")::int AS "reservedQuantity"
       FROM "PhysicalInventory" WHERE "productId" = $1 AND "warehouseId" = $2`,
      ['prod-a1', 'wh-a1'],
    );
    assertZeroDiff('physical aggregate', old[0],
      await repo.physicalAvailabilityAggregate(TENANT_A, 'prod-a1', 'wh-a1'));
    expect(await repo.physicalAvailabilityAggregate(TENANT_B, 'prod-a1', 'wh-a1'))
      .toEqual({ count: 1, quantity: 777, reservedQuantity: 77 });
  });

  it('listPhysical includes/filters/bin-null + getPhysicalRecord', async () => {
    const all = await repo.listPhysical(TENANT_A);
    expect(all.map((r) => r.id)).toEqual(['pi-a2', 'pi-a1', 'pi-a3']);
    const a1 = all.find((r) => r.id === 'pi-a1')!;
    expect(a1.product?.name).toBe('পাঞ্জাবি');
    expect(a1.product?.lowStockQty).toBe(2);
    expect(a1.warehouse?.name).toBe('Main');
    expect(a1.binLocation?.code).toBe('A-01');
    expect(a1.variant?.sku).toBe('SKU-1-M');
    expect(dec(a1.variant?.price)).toBe('1500.5');
    expect(a1.variant?.attributeValues).toEqual([{
      tenantId: TENANT_A, id: 'pvav-a1', variantId: 'var-a1',
      attributeValueId: 'av-a1',
      attributeValue: { id: 'av-a1', value: 'M', attribute: { name: 'Size' } },
    }]);
    const a3 = all.find((r) => r.id === 'pi-a3')!;
    expect(a3.variant).toBeNull();
    expect((await repo.listPhysical(TENANT_A, 'prod-a1', 'wh-a2')).map((r) => r.id))
      .toEqual(['pi-a2']);
    expect((await repo.listPhysical(TENANT_A, undefined, undefined, '')).map((r) => r.id))
      .toEqual(['pi-a2']);
    expect((await repo.listPhysical(TENANT_A, undefined, undefined, 'bin-a1')).map((r) => r.id))
      .toEqual(['pi-a1', 'pi-a3']);
    const bAll = await repo.listPhysical(TENANT_B);
    expect(bAll).toHaveLength(1);
    expect(bAll[0].quantity).toBe(777);
    expect(bAll[0].product?.name).toBe('B Product');

    const rec = await repo.getPhysicalRecord(TENANT_A, 'pi-a1');
    expect(rec?.quantity).toBe(10);
    expect(rec?.product?.name).toBe('পাঞ্জাবি');
    expect(rec?.warehouse?.name).toBe('Main');
    expect(await repo.getPhysicalRecord(TENANT_A, 'nope')).toBeNull();
    expect((await repo.getPhysicalRecord(TENANT_B, 'pi-a1'))?.quantity).toBe(777);
  });

  it('listReservationsData all/managed/warehouse branches', async () => {
    const all = await repo.listReservationsData(TENANT_A);
    expect((all.phys as Row[]).map((r) => r.id)).toEqual(['pi-a1', 'pi-a3']);
    expect(all.itemReservations.map((r) => r.id)).toEqual(['pres-a1']);
    expect(all.comboReservations.map((r) => r.id)).toEqual(['cpres-a1']);
    expect(all.reservationOrders).toEqual([{ id: 'ord-a1', displayId: 'ORD-1001' }]);
    expect((all.managedItems as Row[]).map((r) => r.id)).toEqual(['oi-a1']);
    const mi = (all.managedItems as Row[])[0];
    expect(dec(mi.price)).toBe('1500.5');
    expect((mi.variant as Row).sku).toBe('SKU-1-M');
    expect((mi.order as Row).displayId).toBe('ORD-1001');
    expect((all.managedComboComps as Row[]).map((r) => r.id)).toEqual(['cc-a1']);
    expect(((all.managedComboComps as Row[])[0].orderItem as Row).id).toBe('oi-a1');
    expect(all.compProducts).toEqual([{
      id: 'prod-a1', name: 'পাঞ্জাবি', sku: 'SKU-1',
      images: ['/p.jpg'], managedStockQuantity: 7,
    }]);
    expect(all.compVariants).toEqual([{
      id: 'var-a1', sku: 'SKU-1-M', managedStockQuantity: 4, reservedStock: 1,
    }]);

    const managed = await repo.listReservationsData(TENANT_A, 'managed');
    expect(managed.phys).toEqual([]);
    expect(managed.itemReservations).toEqual([]);
    expect((managed.managedItems as Row[])).toHaveLength(1);

    const wh = await repo.listReservationsData(TENANT_A, 'wh-a2');
    expect(wh.phys).toEqual([]);
    expect(wh.managedItems).toEqual([]);

    const bAll = await repo.listReservationsData(TENANT_B);
    expect((bAll.phys as Row[])[0].quantity).toBe(777);
    expect(bAll.itemReservations.map((r) => r.id)).toEqual(['pres-b1']);
    expect(bAll.reservationOrders).toEqual([{ id: 'ord-a1', displayId: 'ORD-B' }]);
  });

  it('totalValuationData MANAGED_STOCK only, Decimal exact', async () => {
    const v = await repo.totalValuationData(TENANT_A);
    expect(v.products.map((p) => p.id)).toEqual(['prod-a1']);
    expect(dec(v.products[0].basePrice)).toBe('1500.5');
    expect(dec(v.products[0].salePrice)).toBe('1200');
    expect(v.variants.map((x) => x.id)).toEqual(['var-a1']);
    expect(dec(v.variants[0].price)).toBe('1500.5');
    const bv = await repo.totalValuationData(TENANT_B);
    expect(bv.products[0].managedStockQuantity).toBe(999);
  });

  it('consumptionHistory filters/restorations + costingValuationLots', async () => {
    const hist = await repo.consumptionHistory(TENANT_A, { productId: 'prod-a1' });
    expect(hist.map((c) => c.id)).toEqual(['cons-a1']);
    expect(dec(hist[0].unitCost)).toBe('800.25');
    expect(hist[0].costingLot?.lotNumber).toBe('LOT-1');
    expect(hist[0].restorations).toEqual([
      { quantity: 1, returnReferenceId: 'ret-1' },
    ]);
    expect(await repo.consumptionHistory(TENANT_A, { productId: 'prod-a1', variantId: null }))
      .toEqual([]);
    expect((await repo.consumptionHistory(TENANT_A, {
      productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1',
    })).map((c) => c.id)).toEqual(['cons-a1']);
    expect(await repo.consumptionHistory(TENANT_B, { productId: 'prod-a1' })).toEqual([]);

    const lots = await repo.costingValuationLots(TENANT_A);
    expect(lots).toHaveLength(1);
    expect(dec(lots[0].unitCost)).toBe('800.25');
    expect(dec(lots[0].totalCost)).toBe('8002.5');
    expect(lots[0].remainingQty).toBe(8);
    expect(await repo.costingValuationLots(TENANT_A, 'wh-a2')).toEqual([]);
    expect((await repo.costingValuationLots(TENANT_B))[0].remainingQty).toBe(9);
  });

  it('verifyStockData bundle, ledger desc order, isolation', async () => {
    const v = await repo.verifyStockData(TENANT_A, ['prod-a1', 'prod-a2']);
    expect(v.products).toEqual([
      { id: 'prod-a1', managedStockQuantity: 7, reservedStock: 1 },
      { id: 'prod-a2', managedStockQuantity: 0, reservedStock: 0 },
    ]);
    expect(v.variants.map((x) => x.id)).toEqual(['var-a1', 'var-a2']);
    expect(v.physicalRows).toHaveLength(3);
    expect(v.managedLedgerRows.map((r) => r.stockAfter)).toEqual([4, 10]);
    expect(v.physicalLedgerRows).toEqual([{
      productId: 'prod-a1', variantId: 'var-a1', warehouseId: 'wh-a1',
      stockAfter: 10, reservedAfter: 2,
    }]);
    const bv = await repo.verifyStockData(TENANT_B, ['prod-a1']);
    expect(bv.products[0].managedStockQuantity).toBe(999);
    expect(bv.managedLedgerRows).toEqual([]);
  });

  it('catalog RLS posture + no-GUC sees 0', async () => {
    await expectRlsPosture(h, TABLES, 'PhysicalInventory');
  });
});
