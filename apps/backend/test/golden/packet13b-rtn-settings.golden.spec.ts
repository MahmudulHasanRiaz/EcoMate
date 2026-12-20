import { RtnDrizzleRepository } from '../../src/rtn/rtn-drizzle.repository';
import { SystemSettingsDrizzleRepository } from '../../src/system-settings/system-settings-drizzle.repository';
import {
  bootPacket10,
  expectRlsPosture,
  TENANT_A,
  TENANT_B,
  W,
  type Packet10Db,
} from './packet10-harness';

/**
 * Golden equivalence + isolation, packet13-B: rtn.reads +
 * system-settings.reads (SAFE reads only) on real embedded
 * PG. New path = repositories on DatabaseService.withTenant
 * (tenant_id = $1 + RLS). Old-shape reads = parameterized
 * SQL via h.oldQuery with the tenant GUC set tx-locally and
 * NO explicit tenant predicate — what Prisma effectively
 * executes under RLS alone. Zero-diff assertions compare
 * the two shapes field by field (Decimals by exact string,
 * dates by ISO instant).
 *
 * Seeds: two tenants with identical displayIds/status names/
 * setting keys, Bangla text, DECIMAL(10,2) money, an open +
 * a closed RTN per tenant, a corrupt cross-tenant item
 * (A item -> B product/variant: must not resolve) and a
 * corrupt cross-tenant original reference, plus a SECRET
 * SystemSetting row per tenant proving the safe-read
 * repository never returns it and refuses its key outright.
 */

const TABLES = [
  'Order',
  'OrderItem',
  'OrderStatus',
  'Product',
  'ProductVariant',
  'Combo',
  'SystemSetting',
  'CmsPage',
  'Category',
  'Brand',
  'ShippingOption',
  'ShippingZoneGroup',
  'PaymentOption',
];

let h: Packet10Db;
let rtn: RtnDrizzleRepository;
let settings: SystemSettingsDrizzleRepository;

function orderSeed(
  sfx: string,
  id: string,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id,
    displayId: `ORD-${sfx}001`,
    kind: 'SALE',
    returnOfOrderId: null,
    exchangeOfOrderId: null,
    exchangeScope: null,
    returnedAt: null,
    firstDeliveredAt: null,
    revenueDate: null,
    revenueDateSource: null,
    stockRestored: false,
    customerId: null,
    statusId: `st-delivered-${sfx}`,
    subtotal: '1500.50',
    shippingCharge: '60.00',
    discount: '0.00',
    discountType: 'flat',
    autoDiscount: '0.00',
    autoDiscountBreakdown: null,
    total: '1560.50',
    shippingAddress: { city: 'ঢাকা' },
    billingAddress: {},
    customerNotes: null,
    officeNotes: null,
    courierService: null,
    courierConsignmentId: null,
    courierTrackingCode: null,
    courierStatus: null,
    assignedToId: null,
    assignedAt: null,
    timeline: [],
    createdAt: W('2026-11-01'),
    updatedAt: W('2026-11-02'),
    guestName: 'ক্রেতা',
    guestPhone: '01xxx',
    paymentStatus: 'PAID',
    paymentProof: {},
    partialAmount: null,
    trashedAt: null,
    ingestFlags: [],
    ...overrides,
  };
}

async function seedAll(): Promise<void> {
  for (const [tenant, sfx] of [
    [TENANT_A, 'a'],
    [TENANT_B, 'b'],
  ] as const) {
    await h.seed(tenant, 'OrderStatus', [
      {
        id: `st-delivered-${sfx}`,
        name: 'Delivered',
        color: '#22C55E',
        nextStatuses: [],
        isInitial: false,
        isFinal: false,
        sortOrder: 3,
        createdAt: W('2026-10-01'),
      },
      {
        id: `st-return-pending-${sfx}`,
        name: 'Return Pending',
        color: '#F59E0B',
        nextStatuses: ['Returned'],
        isInitial: false,
        isFinal: false,
        sortOrder: 4,
        createdAt: W('2026-10-01'),
      },
      {
        id: `st-returned-${sfx}`,
        name: 'Returned',
        color: '#6B7280',
        nextStatuses: [],
        isInitial: false,
        isFinal: true,
        sortOrder: 5,
        createdAt: W('2026-10-01'),
      },
    ]);
    await h.seed(tenant, 'Order', [
      orderSeed(sfx, `orig-${sfx}1`, {}),
      // Closed (returned) RTN, older.
      orderSeed(sfx, `rtn-${sfx}0`, {
        displayId: `RTN-${sfx}000`,
        kind: 'RETURN',
        returnOfOrderId: `orig-${sfx}1`,
        statusId: `st-returned-${sfx}`,
        returnedAt: W('2026-11-20'),
        shippingCharge: '0.00',
        total: '750.25',
        subtotal: '750.25',
        createdAt: W('2026-11-15'),
      }),
      // Open RTN, newer.
      orderSeed(sfx, `rtn-${sfx}1`, {
        displayId: `RTN-${sfx}001`,
        kind: 'RETURN',
        returnOfOrderId: `orig-${sfx}1`,
        statusId: `st-return-pending-${sfx}`,
        shippingCharge: '0.00',
        total: '750.25',
        subtotal: '750.25',
        createdAt: W('2026-12-01'),
      }),
    ]);
    await h.seed(tenant, 'Product', [
      {
        id: `p-${sfx}1`,
        name: 'পাঞ্জাবি',
        sku: 'P-1',
        images: ['a.jpg'],
      },
    ]);
    await h.seed(tenant, 'ProductVariant', [
      { id: `v-${sfx}1`, productId: `p-${sfx}1`, sku: 'SKU-1' },
    ]);
    await h.seed(tenant, 'Combo', [{ id: `combo-${sfx}1`, name: 'ঈদ কম্বো' }]);
    await h.seed(tenant, 'OrderItem', [
      {
        id: `item-${sfx}1`,
        orderId: `rtn-${sfx}1`,
        productId: `p-${sfx}1`,
        variantId: `v-${sfx}1`,
        comboId: null,
        comboSelection: null,
        customization: null,
        addonAmount: null,
        addonCostAmount: null,
        quantity: 1,
        price: '750.25',
        costSnapshot: '500.00',
        costType: 'estimated',
        isManual: false,
        manualName: null,
        skuSnapshot: 'SKU-1',
        managedStockReserved: false,
        managedStockDeducted: false,
        sourceWarehouseId: null,
        sourceOrderItemId: `origitem-${sfx}1`,
        createdAt: W('2026-12-01'),
      },
      {
        id: `item-${sfx}2`,
        orderId: `rtn-${sfx}1`,
        productId: null,
        variantId: null,
        comboId: `combo-${sfx}1`,
        comboSelection: { size: 'XL' },
        customization: null,
        addonAmount: '10.10',
        addonCostAmount: null,
        quantity: 2,
        price: '100.00',
        costSnapshot: null,
        costType: null,
        isManual: true,
        manualName: 'ম্যানুয়াল',
        skuSnapshot: null,
        managedStockReserved: false,
        managedStockDeducted: false,
        sourceWarehouseId: null,
        sourceOrderItemId: null,
        createdAt: W('2026-12-02'),
      },
    ]);
    await h.seed(tenant, 'SystemSetting', [
      {
        key: 'store_name',
        value: sfx === 'a' ? 'দোকান A' : 'দোকান B',
        updatedAt: W('2026-11-01'),
      },
      { key: 'brand_primary', value: '#1446CB', updatedAt: W('2026-11-01') },
      {
        key: 'menu_config',
        value: '{"footer":{"version":1}}',
        updatedAt: W('2026-11-01'),
      },
      { key: 'inventory_enabled', value: 'true', updatedAt: W('2026-11-01') },
      // SECRET row: must never come back from the safe repo.
      {
        key: 'smtp_pass',
        value: `secret-${sfx}`,
        updatedAt: W('2026-11-01'),
      },
    ]);
    await h.seed(tenant, 'CmsPage', [
      {
        id: `page-${sfx}1`,
        slug: 'about',
        title: 'আমাদের সম্পর্কে',
        content: 'hello',
        isActive: true,
        showInFooter: true,
        sortOrder: 1,
        type: 'content',
        config: { hero: true },
      },
      {
        id: `page-${sfx}2`,
        slug: 'hidden',
        title: 'Hidden',
        content: '',
        isActive: false,
        showInFooter: false,
        sortOrder: 2,
        type: 'content',
        config: null,
      },
    ]);
    await h.seed(tenant, 'Category', [
      {
        id: `cat-${sfx}1`,
        name: 'পাঞ্জাবি',
        slug: 'panjabi',
        isActive: true,
      },
    ]);
    await h.seed(tenant, 'Brand', [
      { id: `brand-${sfx}1`, name: 'Brand', slug: 'brand', isActive: true },
    ]);
    await h.seed(tenant, 'ShippingOption', [
      {
        id: `ship-${sfx}2`,
        name: 'Outside Dhaka',
        amount: '120.00',
        isActive: true,
        sortOrder: 2,
      },
      {
        id: `ship-${sfx}1`,
        name: 'Inside Dhaka',
        amount: '60.00',
        isActive: true,
        sortOrder: 1,
      },
      {
        id: `ship-${sfx}0`,
        name: 'Disabled',
        amount: '0.00',
        isActive: false,
        sortOrder: 0,
      },
    ]);
    await h.seed(tenant, 'ShippingZoneGroup', [
      {
        id: `zone-${sfx}1`,
        label: null,
        type: 'district',
        amount: '80.50',
        districts: ['Dhaka', 'Gazipur'],
        isActive: true,
      },
      {
        id: `zone-${sfx}2`,
        label: 'Free',
        type: 'district',
        amount: null,
        districts: [],
        isActive: true,
      },
    ]);
    await h.seed(tenant, 'PaymentOption', [
      { id: `pay-${sfx}1`, type: 'CASH_ON_DELIVERY', enabled: true },
      { id: `pay-${sfx}2`, type: 'FULL_PAYMENT', enabled: false },
    ]);
  }
  // Corrupt cross-tenant references in A pointing at B rows:
  // item product/variant must not resolve; an RTN whose
  // original is B's order must read returnOfOrder: null.
  await h.seed(TENANT_A, 'OrderItem', [
    {
      id: 'item-a-corrupt',
      orderId: 'rtn-a1',
      productId: 'p-b1',
      variantId: 'v-b1',
      comboId: 'combo-b1',
      quantity: 1,
      price: '1.00',
      isManual: false,
      managedStockReserved: false,
      managedStockDeducted: false,
      createdAt: W('2026-12-03'),
    },
  ]);
  await h.seed(TENANT_A, 'Order', [
    orderSeed('a', 'rtn-a-corrupt', {
      displayId: 'RTN-a999',
      kind: 'RETURN',
      returnOfOrderId: 'orig-b1',
      statusId: 'st-return-pending-a',
      createdAt: W('2026-12-04'),
    }),
  ]);
}

beforeAll(async () => {
  h = await bootPacket10(
    'packet13b-rtn-settings-schema.sql',
    'packet13b-rtn-settings',
  );
  rtn = new RtnDrizzleRepository(h.db);
  settings = new SystemSettingsDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h.stop();
});

describe('packet13b rtn+settings golden', () => {
  it('RLS posture: FORCE + policy on every table, no-GUC sees 0', async () => {
    await expectRlsPosture(h, TABLES, 'Order');
  });

  it('findForOriginalOrder: open RTN only, zero-diff vs RLS-only read', async () => {
    const preview = await rtn.findForOriginalOrder(TENANT_A, 'orig-a1');
    expect(preview).toEqual({
      id: 'rtn-a1',
      displayId: 'RTN-a001',
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
      returnedAt: null,
      status: { name: 'Return Pending' },
      _count: { items: 3 }, // incl. corrupt item row (count is unfiltered)
    });
    // Old shape: RLS alone, no explicit tenant predicate.
    const old = await h.oldQuery(
      TENANT_A,
      `SELECT o.id, o."displayId", s.name AS "statusName",
              (SELECT count(*)::text FROM "OrderItem" oi
               WHERE oi."orderId" = o.id) AS "itemsCount"
       FROM "Order" o JOIN "OrderStatus" s ON s.id = o."statusId"
       WHERE o."returnOfOrderId" = $1 AND o."returnedAt" IS NULL
       ORDER BY o."createdAt" DESC LIMIT 1`,
      ['orig-a1'],
    );
    expect(old).toHaveLength(1);
    expect(old[0].id).toBe(preview?.id);
    expect(old[0].statusName).toBe(preview?.status.name);
    expect(Number(old[0].itemsCount)).toBe(preview?._count.items);
    // Cross-tenant: asking B about A's original finds nothing.
    // (Asking A about 'orig-b1' returns A's own corrupt RTN row
    // that points at it — tenant-scoped, exactly as Prisma+RLS
    // would; B's rows themselves never surface.)
    await expect(
      rtn.findForOriginalOrder(TENANT_B, 'orig-a1'),
    ).resolves.toBeNull();
    const corruptPreview = await rtn.findForOriginalOrder(TENANT_A, 'orig-b1');
    expect(corruptPreview?.id).toBe('rtn-a-corrupt');
    const previewB = await rtn.findForOriginalOrder(TENANT_B, 'orig-b1');
    expect(previewB?.id).toBe('rtn-b1');
    expect(previewB?._count.items).toBe(2);
  });

  it('findAllForOriginalOrder: newest first, open/closed exact', async () => {
    const rows = await rtn.findAllForOriginalOrder(TENANT_A, 'orig-a1');
    expect(rows.map((r) => r.id)).toEqual(['rtn-a1', 'rtn-a0']);
    expect(rows[0].returnedAt).toBeNull();
    expect(rows[1].status.name).toBe('Returned');
    expect(rows[1].returnedAt).toEqual(new Date('2026-11-20T10:00:00.000Z'));
    await expect(
      rtn.findAllForOriginalOrder(TENANT_B, 'orig-a1'),
    ).resolves.toEqual([]);
  });

  it('findById: full detail zero-diff, corrupt refs unresolved, isolation', async () => {
    const detail: any = await rtn.findById(TENANT_A, 'rtn-a1');
    expect(detail.id).toBe('rtn-a1');
    expect(detail.tenantId).toBe(TENANT_A);
    expect(detail.kind).toBe('RETURN');
    expect(detail.total.toString()).toBe('750.25');
    expect(detail.subtotal.toString()).toBe('750.25');
    expect(detail.shippingCharge.toString()).toBe('0');
    expect(detail.partialAmount).toBeNull();
    expect(detail.shippingAddress).toEqual({ city: 'ঢাকা' });
    expect(detail.guestName).toBe('ক্রেতা');
    expect(detail.ingestFlags).toEqual([]);
    expect(detail.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(detail.trashedAt).toBeNull();
    expect(detail.status.name).toBe('Return Pending');
    expect(detail.status.nextStatuses).toEqual(['Returned']);
    expect(detail.returnOfOrder.id).toBe('orig-a1');
    expect(detail.returnOfOrder.total.toString()).toBe('1560.5');
    expect(detail.returnOfOrder.status.name).toBe('Delivered');

    expect(detail.items.map((i: any) => i.id)).toEqual([
      'item-a1',
      'item-a2',
      'item-a-corrupt',
    ]);
    expect(detail.items[0].price.toString()).toBe('750.25');
    expect(detail.items[0].product).toEqual({
      id: 'p-a1',
      name: 'পাঞ্জাবি',
      sku: 'P-1',
      images: ['a.jpg'],
    });
    expect(detail.items[0].variant).toEqual({ id: 'v-a1', sku: 'SKU-1' });
    expect(detail.items[0].combo).toBeNull();
    expect(detail.items[1].combo).toEqual({
      id: 'combo-a1',
      name: 'ঈদ কম্বো',
    });
    expect(detail.items[1].addonAmount.toString()).toBe('10.1');
    expect(detail.items[1].manualName).toBe('ম্যানুয়াল');
    // Corrupt cross-tenant refs never resolve.
    expect(detail.items[2].product).toBeNull();
    expect(detail.items[2].variant).toBeNull();
    expect(detail.items[2].combo).toBeNull();

    // Zero-diff on scalars vs RLS-only old-shape read.
    const old = await h.oldQuery(
      TENANT_A,
      `SELECT id, "displayId", kind::text AS kind, total::text AS total,
              ("createdAt" AT TIME ZONE 'UTC') AS "createdAt"
       FROM "Order" WHERE id = $1`,
      ['rtn-a1'],
    );
    expect(old[0].displayId).toBe(detail.displayId);
    expect(old[0].kind).toBe(detail.kind);
    expect(old[0].total).toBe('750.25');
    expect(new Date(old[0].createdAt as string).toISOString()).toBe(
      detail.createdAt.toISOString(),
    );

    // Corrupt original reference reads as null, never B's order.
    const corrupt: any = await rtn.findById(TENANT_A, 'rtn-a-corrupt');
    expect(corrupt.returnOfOrder).toBeNull();
    // Cross-tenant id = null (no existence leak).
    await expect(rtn.findById(TENANT_A, 'rtn-b1')).resolves.toBeNull();
    await expect(rtn.findById(TENANT_B, 'rtn-a1')).resolves.toBeNull();
  });

  it('settingsByKeys/settingValue: allowlisted only, secret never returned', async () => {
    const rows = await settings.settingsByKeys(TENANT_A, [
      'store_name',
      'brand_primary',
      'missing_key',
    ]);
    expect(rows.map((r) => [r.key, r.value])).toEqual([
      ['brand_primary', '#1446CB'],
      ['store_name', 'দোকান A'],
    ]);
    expect(rows[0].tenantId).toBe(TENANT_A);
    expect(rows[0].updatedAt).toEqual(new Date('2026-11-01T10:00:00.000Z'));
    // Tenant B sees its own value for the same key.
    const rowsB = await settings.settingsByKeys(TENANT_B, ['store_name']);
    expect(rowsB[0].value).toBe('দোকান B');

    await expect(
      settings.settingValue(TENANT_A, 'inventory_enabled'),
    ).resolves.toMatchObject({ key: 'inventory_enabled', value: 'true' });
    await expect(
      settings.settingValue(TENANT_A, 'menu_config'),
    ).resolves.toMatchObject({ value: '{"footer":{"version":1}}' });
    await expect(settings.settingValue(TENANT_A, 'nope')).resolves.toBeNull();

    // SECRET BOUNDARY: the seeded smtp_pass row exists (RLS
    // read proves it) but the repository refuses the key.
    const secret = await h.oldQuery(
      TENANT_A,
      `SELECT value FROM "SystemSetting" WHERE key = 'smtp_pass'`,
      [],
    );
    expect(secret[0].value).toBe('secret-a');
    await expect(settings.settingValue(TENANT_A, 'smtp_pass')).rejects.toThrow(
      /secret-bearing/,
    );
    await expect(
      settings.settingsByKeys(TENANT_A, ['store_name', 'smtp_pass']),
    ).rejects.toThrow(/secret-bearing/);
    await expect(
      settings.settingsByKeys(TENANT_A, ['tracking_meta_access_token']),
    ).rejects.toThrow(/secret-bearing/);
  });

  it('footer refs: pages/categories/brands exact + isolation', async () => {
    const pages = await settings.footerPages(TENANT_A);
    expect(pages.map((p) => p.id)).toEqual(['page-a1', 'page-a2']);
    expect(pages[0]).toEqual({
      id: 'page-a1',
      slug: 'about',
      title: 'আমাদের সম্পর্কে',
      type: 'content',
      isActive: true,
      showInFooter: true,
      sortOrder: 1,
      content: 'hello',
      config: { hero: true },
    });
    expect(pages[1].config).toBeNull();

    const byIds = await settings.footerPagesByIds(TENANT_A, [
      'page-a2',
      'page-b1', // cross-tenant: must not resolve
    ]);
    expect(byIds.map((p) => p.id)).toEqual(['page-a2']);
    await expect(settings.footerPagesByIds(TENANT_A, [])).resolves.toEqual([]);

    await expect(
      settings.footerCategoriesByIds(TENANT_A, ['cat-a1', 'cat-b1']),
    ).resolves.toEqual([
      { id: 'cat-a1', name: 'পাঞ্জাবি', slug: 'panjabi', isActive: true },
    ]);
    await expect(
      settings.footerBrandsByIds(TENANT_B, ['brand-a1']),
    ).resolves.toEqual([]);
  });

  it('shipping/payment options: active, order, Decimal exact', async () => {
    const options = await settings.activeShippingOptions(TENANT_A);
    expect(options.map((o) => o.id)).toEqual(['ship-a1', 'ship-a2']);
    expect(options[0].amount.toString()).toBe('60');
    expect(options[1].amount.toString()).toBe('120');
    expect(options[0].sortOrder).toBe(1);

    const zones = await settings.activeShippingZones(TENANT_A);
    expect(zones.map((z) => z.id)).toEqual(['zone-a1', 'zone-a2']);
    expect(zones[0].amount?.toString()).toBe('80.5');
    expect(zones[0].districts).toEqual(['Dhaka', 'Gazipur']);
    expect(zones[0].label).toBeNull();
    expect(zones[1].amount).toBeNull();

    const payments = await settings.paymentOptions(TENANT_A);
    expect(payments).toEqual([
      { type: 'CASH_ON_DELIVERY', enabled: true },
      { type: 'FULL_PAYMENT', enabled: false },
    ]);
    // Isolation: B's options are B's rows.
    const optionsB = await settings.activeShippingOptions(TENANT_B);
    expect(optionsB.map((o) => o.id)).toEqual(['ship-b1', 'ship-b2']);
  });
});
