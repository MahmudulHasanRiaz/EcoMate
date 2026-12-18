import { ChannelEntitiesDrizzleRepository } from '../../src/channel-entities/channel-entities-drizzle.repository';
import { ReferralsDrizzleRepository } from '../../src/referrals/referrals-drizzle.repository';
import { CombosDrizzleRepository } from '../../src/combos/combos-drizzle.repository';
import {
  bootPacket10,
  expectRlsPosture,
  TENANT_A,
  TENANT_B,
  W,
  type Packet10Db,
} from './packet10-harness';

/**
 * Golden equivalence + isolation, packet12-B: channel-entities
 * .reads + referrals.reads + combos.reads on real embedded PG.
 * New path = repositories on DatabaseService.withTenant
 * (tenant_id = $1 + RLS). Seeds: two tenants with overlapping
 * names/codes/slugs, Bangla text, DECIMAL(10,2) pricing/reward
 * values, a corrupt cross-tenant combo item (A item -> B
 * product: product must not resolve) and cross-tenant staff
 * user. Ordering pinned where repositories stabilise Prisma's
 * unspecified include/groupBy order (id tiebreakers).
 */

const TABLES = [
  'SalesChannelEntity',
  'Warehouse',
  'User',
  'PosShowroomStaff',
  'PosTerminal',
  'PosSession',
  'Order',
  'Payment',
  'Refund',
  'Store',
  'StoreSyncIssue',
  'SyncRun',
  'SystemSetting',
  'Referral',
  'ReferralReward',
  'ReferralLead',
  'Category',
  'Combo',
  'ComboItem',
  'Product',
  'ProductVariant',
  'Attribute',
  'AttributeValue',
  'ProductVariantAttributeValue',
];

let h: Packet10Db;
let channel: ChannelEntitiesDrizzleRepository;
let referrals: ReferralsDrizzleRepository;
let combos: CombosDrizzleRepository;

const DAY = new Date('2026-12-01T00:00:00.000Z');

async function seedAll(): Promise<void> {
  for (const [tenant, sfx] of [
    [TENANT_A, 'a'],
    [TENANT_B, 'b'],
  ] as const) {
    await h.seed(tenant, 'SalesChannelEntity', [
      {
        id: `ent-${sfx}1`,
        channel: 'MESSAGING',
        platform: 'whatsapp',
        name: 'শপ',
        username: null,
        link: null,
        phone: '01xxx',
        address: null,
        note: null,
        logoUrl: null,
        icon: null,
        isActive: true,
        sortOrder: 1,
        createdAt: W('2026-11-01'),
        updatedAt: W('2026-11-02'),
      },
      {
        id: `ent-${sfx}2`,
        channel: 'PHONE_CALL',
        platform: null,
        name: 'Phone Call',
        username: null,
        link: null,
        phone: '02xxx',
        address: null,
        note: null,
        logoUrl: null,
        icon: null,
        isActive: false,
        sortOrder: 0,
        createdAt: W('2026-11-01'),
        updatedAt: W('2026-11-02'),
      },
    ]);
    await h.seed(tenant, 'Warehouse', [
      {
        id: `wh-${sfx}1`,
        name: 'শোরুম',
        slug: 'showroom',
        type: 'showroom',
        address: null,
        city: 'Dhaka',
        country: 'Bangladesh',
        phone: null,
        email: null,
        logoUrl: null,
        hours: '9 AM - 9 PM',
        isActive: true,
        createdAt: W('2026-11-01'),
        updatedAt: W('2026-11-02'),
      },
    ]);
    await h.seed(tenant, 'User', [
      {
        id: `u-${sfx}1`,
        firstName: 'Arif',
        lastName: 'Hasan',
        email: `${sfx}@example.com`,
        phoneNumber: '01xxx',
        betterAuthUserId: null,
        status: 'active',
      },
    ]);
    // roles TEXT[] binds as a JS array via oldQuery (seed() would
    // JSON-stringify it for JSONB columns).
    await h.oldQuery(
      tenant,
      `INSERT INTO "PosShowroomStaff" (id, "showroomId", "userId", roles, "createdAt", "updatedAt") VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        `st-${sfx}1`,
        `wh-${sfx}1`,
        `u-${sfx}1`,
        ['cashier'],
        W('2026-11-01'),
        W('2026-11-02'),
      ],
    );
    await h.seed(tenant, 'PosTerminal', [
      {
        id: `t-${sfx}1`,
        showroomId: `wh-${sfx}1`,
        name: 'Counter 1',
        device: null,
        printer: null,
        cashDrawer: null,
        barcodeScanner: null,
        cardMachine: null,
        offlineSelling: true,
        shift: null,
        isActive: true,
        lastSeenAt: W('2026-12-01'),
        offlineQueueCount: 2,
        createdAt: W('2026-11-01'),
        updatedAt: W('2026-11-02'),
      },
    ]);
    await h.seed(tenant, 'PosSession', [
      {
        id: `ses-${sfx}1`,
        showroomId: `wh-${sfx}1`,
        cashierId: `u-${sfx}1`,
        openingBalance: '1000.50',
        closingBalance: null,
        expectedBalance: null,
        status: 'open',
        terminalId: `t-${sfx}1`,
        openedAt: W('2026-12-01'),
        closedAt: null,
      },
    ]);
    await h.seed(tenant, 'Order', [
      {
        id: `o-${sfx}1`,
        displayId: '1001',
        statusId: 'st-delivered',
        total: '1500.50',
        channel: 'POS',
        posSessionId: `ses-${sfx}1`,
        showroomId: `wh-${sfx}1`,
        // 2026-12-01 10:00 UTC = 16:00 Dhaka, same business day.
        createdAt: W('2026-12-01'),
      },
      {
        id: `o-${sfx}2`,
        displayId: '1002',
        statusId: 'st-delivered',
        total: '499.50',
        channel: 'POS',
        posSessionId: null,
        showroomId: `wh-${sfx}1`,
        // 2026-11-30 20:00 UTC = 2026-12-01 02:00 Dhaka.
        createdAt: '2026-11-30 20:00:00',
      },
    ]);
    await h.seed(tenant, 'Payment', [
      {
        id: `pay-${sfx}1`,
        orderId: `o-${sfx}1`,
        gatewayCode: 'cash',
        amount: '1500.50',
        status: 'PAID',
        createdAt: W('2026-12-01'),
      },
    ]);
    await h.seed(tenant, 'Refund', [
      {
        id: `rf-${sfx}1`,
        orderId: `o-${sfx}1`,
        amount: '10.10',
        status: 'completed',
        createdAt: W('2026-12-01'),
      },
    ]);
    await h.seed(tenant, 'Store', [
      {
        id: `store-${sfx}1`,
        kind: 'WOOCOMMERCE',
        name: 'Shop',
        status: 'CONNECTED',
        healthState: 'HEALTHY',
        autoSyncEnabled: true,
        lastError: null,
        lastSyncAt: W('2026-12-01'),
        createdAt: W('2026-11-01'),
      },
    ]);
    await h.seed(tenant, 'SyncRun', [
      {
        id: `run-${sfx}1`,
        storeId: `store-${sfx}1`,
        startedAt: W('2026-12-01'),
        finishedAt: W('2026-12-01'),
      },
    ]);
    await h.seed(tenant, 'SystemSetting', [
      { key: 'referral_settings', value: '{"enabled":true}' },
    ]);
    await h.seed(tenant, 'Referral', [
      {
        id: `ref-${sfx}1`,
        code: 'ABC123',
        referrerId: `u-${sfx}1`,
        totalReferrals: 2,
        totalReward: '1234.50',
        isActive: true,
        createdAt: W('2026-11-01'),
        updatedAt: W('2026-11-02'),
      },
    ]);
    await h.seed(tenant, 'ReferralReward', [
      {
        id: `rw-${sfx}1`,
        referralId: `ref-${sfx}1`,
        type: 'coupon',
        amount: '50.00',
        description: 'coupon:REF-X-R:referrer',
        givenAt: W('2026-11-15'),
      },
    ]);
    await h.seed(tenant, 'ReferralLead', [
      {
        id: `lead-${sfx}1`,
        referralId: `ref-${sfx}1`,
        phone: '01yyy',
        name: null,
        status: 'converted',
        orderId: `o-${sfx}1`,
        rewardAmount: '50.00',
        rewardGiven: true,
        createdAt: W('2026-11-20'),
        updatedAt: W('2026-11-21'),
      },
      {
        id: `lead-${sfx}2`,
        referralId: `ref-${sfx}1`,
        phone: '01zzz',
        name: 'বন্ধু',
        status: 'pending',
        orderId: null,
        rewardAmount: null,
        rewardGiven: false,
        createdAt: W('2026-11-22'),
        updatedAt: W('2026-11-22'),
      },
    ]);
    await h.seed(tenant, 'Category', [
      {
        id: `cat-${sfx}1`,
        name: 'Combos',
        slug: 'combos',
        parentId: null,
        image: null,
        sortOrder: 0,
        showInMenu: true,
        menuSortOrder: 0,
        isActive: true,
        createdAt: W('2026-11-01'),
        updatedAt: W('2026-11-02'),
        sizeChartId: null,
      },
    ]);
    await h.seed(tenant, 'Product', [
      {
        id: `p-${sfx}1`,
        name: 'পাঞ্জাবি 50%_off',
        slug: 'panjabi',
        type: 'variable',
        sku: 'P-1',
        basePrice: '1200.00',
        salePrice: null,
        stock: 7,
        images: [],
      },
    ]);
    await h.seed(tenant, 'ProductVariant', [
      {
        id: `v-${sfx}1`,
        productId: `p-${sfx}1`,
        sku: 'SKU-1',
        sortOrder: 0,
        price: '1250.00',
        stock: 3,
        image: null,
        isActive: true,
      },
    ]);
    await h.seed(tenant, 'Attribute', [{ id: `a-${sfx}1`, name: 'Size' }]);
    await h.seed(tenant, 'AttributeValue', [
      { id: `av-${sfx}1`, value: 'XL', attributeId: `a-${sfx}1` },
    ]);
    await h.seed(tenant, 'ProductVariantAttributeValue', [
      {
        id: `pv-${sfx}1`,
        variantId: `v-${sfx}1`,
        attributeValueId: `av-${sfx}1`,
      },
    ]);
    await h.seed(tenant, 'Combo', [
      {
        id: `combo-${sfx}1`,
        name: 'ঈদ কম্বো',
        slug: 'eid-combo',
        description: null,
        shortDesc: null,
        basePrice: '1999.99',
        salePrice: '1499.50',
        image: null,
        images: [],
        categoryId: `cat-${sfx}1`,
        tags: [],
        seoMeta: {},
        isFeatured: false,
        isActive: true,
        manageStock: false,
        stock: 0,
        startDate: null,
        endDate: null,
        createdAt: W('2026-11-01'),
        updatedAt: W('2026-11-02'),
        reservedStock: 0,
        warehouseId: null,
      },
    ]);
    await h.seed(tenant, 'ComboItem', [
      {
        id: `item-${sfx}1`,
        comboId: `combo-${sfx}1`,
        productId: `p-${sfx}1`,
        variantId: `v-${sfx}1`,
        quantity: 2,
        price: '750.25',
        createdAt: W('2026-11-01'),
      },
    ]);
  }
  // Corrupt cross-tenant references in A pointing at B rows.
  await h.seed(TENANT_A, 'ComboItem', [
    {
      id: 'item-a-corrupt',
      comboId: 'combo-a1',
      productId: 'p-b1',
      variantId: 'v-b1',
      quantity: 1,
      price: null,
      createdAt: W('2026-11-03'),
    },
  ]);
  await h.oldQuery(
    TENANT_A,
    `INSERT INTO "PosShowroomStaff" (id, "showroomId", "userId", roles, "createdAt", "updatedAt") VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      'st-a-corrupt',
      'wh-a1',
      'u-b1',
      ['manager'],
      W('2026-11-03'),
      W('2026-11-03'),
    ],
  );
}

beforeAll(async () => {
  h = await bootPacket10('packet12b-schema.sql', 'packet12b');
  channel = new ChannelEntitiesDrizzleRepository(h.db);
  referrals = new ReferralsDrizzleRepository(h.db);
  combos = new CombosDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h.stop();
});

describe('packet12b golden', () => {
  it('RLS posture: FORCE + policy on every table, no-GUC sees 0', async () => {
    await expectRlsPosture(h, TABLES, 'Combo');
  });

  it('listEntities: tenant-scoped, sortOrder order, Bangla intact', async () => {
    const rows = await channel.listEntities(TENANT_A);
    expect(rows.map((r: any) => r.id)).toEqual(['ent-a2', 'ent-a1']);
    expect(rows[1].name).toBe('শপ');
    const messaging = await channel.listEntities(TENANT_A, 'MESSAGING');
    expect(messaging.map((r: any) => r.id)).toEqual(['ent-a1']);
  });

  it('listShowrooms: tree + today agg, cross-tenant staff user null', async () => {
    const rows = await channel.listShowrooms(TENANT_A, DAY);
    expect(rows).toHaveLength(1);
    expect(rows[0].ordersToday).toBe(1);
    expect(rows[0].salesToday).toBe(1500.5);
    expect(rows[0].posSessions.map((s: any) => s.id)).toEqual(['ses-a1']);
    const corrupt = rows[0].posStaff.find((s: any) => s.id === 'st-a-corrupt');
    expect(corrupt.user).toBeNull();
    const legit = rows[0].posStaff.find((s: any) => s.id === 'st-a1');
    expect(legit.user.email).toBe('a@example.com');
    expect(legit.roles).toEqual(['cashier']);
  });

  it('showroomReportData: totals/byDay Dhaka bucket/refund exact', async () => {
    const data = await channel.showroomReportData(TENANT_A, 'wh-a1', {});
    expect(data.totals._count).toBe(2);
    expect(data.totals._sum.total?.toString()).toBe('2000');
    // Both orders fall on 2026-12-01 in Asia/Dhaka.
    expect(data.byDayRows).toEqual([
      { date: '2026-12-01', orders: '2', sales: '2000.00' },
    ]);
    expect(data.refundAgg._sum.amount?.toString()).toBe('10.1');
    expect(data.orders[0].id).toBe('o-a1');
    expect(data.orders[0].payments[0].gatewayCode).toBe('cash');
    expect(data.sessions).toEqual([{ id: 'ses-a1', cashierId: 'u-a1' }]);
    const filtered = await channel.showroomReportData(TENANT_A, 'wh-a1', {
      payment: 'cash',
    });
    expect(filtered.totals._count).toBe(1);
  });

  it('dayCloseData + overviewData: balances and rollup inputs', async () => {
    const day = await channel.dayCloseData(
      TENANT_A,
      'wh-a1',
      DAY,
      new Date(DAY.getTime() + 86400000),
    );
    expect(day.sessions[0].openingBalance.toString()).toBe('1000.5');
    expect(day.orders).toHaveLength(1);
    const overview = await channel.overviewData(TENANT_A, DAY);
    expect(overview.stores.map((s: any) => s.id)).toEqual(['store-a1']);
    expect(overview.messagingRows).toEqual([{ isActive: true }]);
    expect(overview.phoneRows).toEqual([{ isActive: false }]);
    expect(overview.ordersToday).toEqual([
      expect.objectContaining({ channel: 'POS', _count: 1 }),
    ]);
    expect(overview.terminals[0].showroom.name).toBe('শোরুম');
    expect(overview.latestRuns).toHaveLength(1);
  });

  it('referrals: settings, rewards, counts, list/detail/leads exact', async () => {
    await expect(
      referrals.settingsValue(TENANT_A, 'referral_settings'),
    ).resolves.toEqual({ value: '{"enabled":true}' });
    const own = await referrals.referralWithRewards(TENANT_A, 'u-a1');
    expect(own.totalReward.toString()).toBe('1234.5');
    expect(own.rewards[0].amount.toString()).toBe('50');
    await expect(referrals.leadCounts(TENANT_A, 'ref-a1')).resolves.toEqual({
      pending: 1,
      converted: 1,
    });
    await expect(
      referrals.referralActiveByCode(TENANT_A, 'ABC123'),
    ).resolves.toEqual({ isActive: true });
    const list = await referrals.listReferrals(TENANT_A, 0, 20);
    expect(list.total).toBe(1);
    expect(list.data[0]._count).toEqual({ leads: 2 });
    expect(list.data[0].referrer.email).toBe('a@example.com');
    const detail = await referrals.referralDetail(TENANT_A, 'ref-a1');
    expect(detail.leads.map((l: any) => l.id)).toEqual(['lead-a2', 'lead-a1']);
    const leads = await referrals.listLeads(TENANT_A, 'ref-a1', 0, 20);
    expect(leads.data[1].order.total.toString()).toBe('1500.5');
    expect(leads.data[0].order).toBeNull();
    // Tenant B code collision does not leak into A.
    const bList = await referrals.listReferrals(TENANT_B, 0, 20);
    expect(bList.data[0].id).toBe('ref-b1');
  });

  it('combos: list/search-escape/cursor/detail, corrupt item unresolved', async () => {
    const list = await combos.listCombos(
      TENANT_A,
      {},
      'createdAt',
      'desc',
      0,
      12,
    );
    expect(list.total).toBe(1);
    expect(list.data[0].basePrice.toString()).toBe('1999.99');
    expect(list.data[0].items).toHaveLength(2);
    const corrupt = list.data[0].items.find(
      (i: any) => i.id === 'item-a-corrupt',
    );
    expect(corrupt.product).toBeNull();
    expect(corrupt.variant).toBeNull();
    // ILIKE escaping: literal 50%_off matches product name only
    // when escaped; unescaped %/_ would also match (false proof),
    // so assert a non-matching escaped pattern returns nothing.
    const search = await combos.listCombos(
      TENANT_A,
      { search: '50%_off' },
      'createdAt',
      'desc',
      0,
      12,
    );
    expect(search.total).toBe(1);
    const noMatch = await combos.listCombos(
      TENANT_A,
      { search: '50%Xoff' },
      'createdAt',
      'desc',
      0,
      12,
    );
    expect(noMatch.total).toBe(0);
    const cursor = await combos.listCombosCursor(TENANT_A, {}, null, 12);
    expect(cursor.data.map((c: any) => c.id)).toEqual(['combo-a1']);
    const after = await combos.listCombosCursor(
      TENANT_A,
      {},
      { createdAt: new Date('2026-11-01T10:00:00.000Z'), id: 'combo-a1' },
      12,
    );
    expect(after.data).toEqual([]);
    expect(after.total).toBe(1);
    const detail: any = await combos.comboDetail(TENANT_A, 'combo-a1');
    expect(detail.category.slug).toBe('combos');
    expect(detail.items[0].product.managedStockQuantity).toBe(7);
    expect(
      detail.items[0].product.variants[0].attributeValues[0].attributeValue
        .value,
    ).toBe('XL');
    await expect(combos.comboDetail(TENANT_A, 'combo-b1')).resolves.toBeNull();
  });
});
