import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { ForbiddenException } from '@nestjs/common';
import { TenantLimitsService } from './tenant-limits.service';

function mockService(
  limits: Record<string, unknown> = {},
  centralAuth?: unknown,
) {
  const entitlements = {
    getLimits: jest.fn().mockReturnValue(limits),
    getPlanName: jest.fn().mockReturnValue('Growth'),
    getAccessState: jest.fn().mockReturnValue('full'),
  };
  const prisma = {
    product: { count: jest.fn().mockResolvedValue(0) },
    userProfile: { count: jest.fn().mockResolvedValue(0) },
    order: { count: jest.fn().mockResolvedValue(0), aggregate: jest.fn().mockResolvedValue({ total: 0, storefront: 0, imported: 0 }) },
    media: { aggregate: jest.fn().mockResolvedValue({ _sum: { size: 0 } }) },
    store: { count: jest.fn().mockResolvedValue(0) },
    warehouse: { count: jest.fn().mockResolvedValue(0) },
    courierCredentialSet: { groupBy: jest.fn().mockResolvedValue([]) },
    landingPage: { count: jest.fn().mockResolvedValue(0) },
    syncRunItem: { groupBy: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0), aggregate: jest.fn().mockResolvedValue({ count: 0 }) },
    trackingDispatch: { count: jest.fn().mockResolvedValue(0) },
    trackingSnapshot: { count: jest.fn().mockResolvedValue(0) },
  };
  const meter = {
    getSwuUsage: jest.fn().mockResolvedValue({
      counters: {
        renders: 0,
        missHeavy: 0,
        missMedium: 0,
        missLight: 0,
        apiCalls: 0,
        enumUnits: 0,
      },
      swu: 0,
      weightsVersion: 'assumption-2026-12-01',
      from: new Date('2026-12-01T00:00:00+06:00'),
      to: new Date('2027-01-01T00:00:00+06:00'),
    }),
  };
  const storageGauge = {
    getStorageGbMonths: jest.fn().mockResolvedValue({
      gbMonths: 0,
      gaugeDays: 0,
      windowDays: 1,
      fallbackUsed: true,
      from: new Date('2026-12-01T00:00:00+06:00'),
      to: new Date('2026-12-02T00:00:00+06:00'),
    }),
  };
  return {
    entitlements,
    prisma,
    meter,
    storageGauge,
    service: new TenantLimitsService(entitlements as any, attachSqlFake(prisma as any), meter as any, storageGauge as any, centralAuth as any, attachSqlFake(prisma as any) as never),
  };
}

describe('TenantLimitsService', () => {
  describe('getLimit', () => {
    it('treats an absent key as unlimited', () => {
      const { service } = mockService({});
      expect(service.getLimit('products')).toBeNull();
    });

    it.each([['abc'], [-1], [null], [Number.NaN]])(
      'treats %s as unlimited instead of locking the tenant out',
      (value) => {
        const { service } = mockService({ products: value });
        expect(service.getLimit('products')).toBeNull();
      },
    );

    it('floors a valid limit', () => {
      const { service } = mockService({ products: 12.9 });
      expect(service.getLimit('products')).toBe(12);
    });
  });

  describe('usage counters', () => {
    it('counts published products only (drafts do not consume quota)', async () => {
      const { service, prisma } = mockService({ products: 100 });
      await service.getUsage('products');
      expect(prisma.product.count).toHaveBeenCalledWith({
        where: { status: { not: 'draft' } },
      });
    });

    it('counts staff users only (linked active profiles without a central client)', async () => {
      const { service, prisma } = mockService({ staff_users: 5 });
      await service.getUsage('staff_users');
      expect(prisma.userProfile.count).toHaveBeenCalledWith({
        where: { status: 'active', betterAuthUserId: { not: null } },
      });
    });

    it('counts staff users by org membership when the central client is present', async () => {
      const centralAuth = {
        listOrganizationMembersInternal: jest.fn().mockResolvedValue([
          { userId: 'u-1', role: 'owner' },
          { userId: 'u-2', role: 'employee' },
        ]),
        resolveTenantIdForOrg: jest.fn().mockReturnValue('tenant-1'),
      };
      const { service, prisma } = mockService({ staff_users: 5 }, centralAuth);
      await service.getUsage('staff_users');
      expect(
        centralAuth.listOrganizationMembersInternal,
      ).toHaveBeenCalledWith('tenant-1');
      expect(prisma.userProfile.count).toHaveBeenCalledWith({
        where: { betterAuthUserId: { in: ['u-1', 'u-2'] } },
      });
    });

    it('counts zero staff users when the org has no members', async () => {
      const centralAuth = {
        listOrganizationMembersInternal: jest.fn().mockResolvedValue([]),
        resolveTenantIdForOrg: jest.fn().mockReturnValue('tenant-1'),
      };
      const { service, prisma } = mockService({ staff_users: 5 }, centralAuth);
      expect(await service.getUsage('staff_users')).toBe(0);
      expect(prisma.userProfile.count).not.toHaveBeenCalled();
    });

    it('counts non-trashed orders created in the current Dhaka month', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-11-01T00:30:00.000Z'));
      try {
        const { service, prisma } = mockService({ orders_per_month: 10 });
        await service.getUsage('orders_per_month');
        expect(prisma.order.count).toHaveBeenCalledWith({
          where: {
            trashedAt: null,
            createdAt: { gte: new Date('2026-10-31T18:00:00.000Z') },
          },
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('reports media storage in whole megabytes', async () => {
      const { service, prisma } = mockService({ storage_mb: 100 });
      prisma.media.aggregate.mockResolvedValue({
        _sum: { size: Math.round(1.5 * 1024 * 1024) },
      });
      expect(await service.getUsage('storage_mb')).toBe(2);
    });

    it('counts orders in a half-open [from, to) window when one is given', async () => {
      const { service, prisma } = mockService({ orders_per_month: 10 });
      const from = new Date('2026-11-01T00:00:00.000Z');
      const to = new Date('2026-12-01T00:00:00.000Z');
      prisma.order.count.mockResolvedValue(42);

      expect(
        await service.getUsage('orders_per_month', { from, to }),
      ).toBe(42);
      expect(prisma.order.count).toHaveBeenCalledWith({
        where: {
          trashedAt: null,
          // Half-open: an order created exactly at `to` belongs to the
          // next period, never to both.
          createdAt: { gte: from, lt: to },
        },
      });
    });

    it('ignores the window for point-in-time counters', async () => {
      const { service, prisma } = mockService({ products: 100 });
      const window = {
        from: new Date('2026-11-01T00:00:00.000Z'),
        to: new Date('2026-12-01T00:00:00.000Z'),
      };

      await service.getUsage('products', window);

      expect(prisma.product.count).toHaveBeenCalledWith({
        where: { status: { not: 'draft' } },
      });
    });

    it('counts WooCommerce stores only for the WooCommerce cap (per-provider, Boss D1/D16)', async () => {
      const { service, prisma } = mockService({ woocommerce_stores: 3 });
      prisma.store.count.mockResolvedValue(2);
      expect(await service.getUsage('woocommerce_stores')).toBe(2);
      const storeCall = (prisma as any).__sqlCalls.find((c: any) => c.sql.includes('FROM "Store"'));
      expect(storeCall.sql).toContain('status::text <>');
      expect(storeCall.params).toContain('WOOCOMMERCE');
      expect(storeCall.params).toContain('DISCONNECTED');
    });

    it('counts Shopify stores only for the Shopify cap (per-provider, Boss D1/D16)', async () => {
      const { service, prisma } = mockService({ shopify_stores: 2 });
      prisma.store.count.mockResolvedValue(1);
      expect(await service.getUsage('shopify_stores')).toBe(1);
      const storeCall = (prisma as any).__sqlCalls.find((c: any) => c.sql.includes('FROM "Store"'));
      expect(storeCall.sql).toContain('status::text <>');
      expect(storeCall.params).toContain('SHOPIFY');
      expect(storeCall.params).toContain('DISCONNECTED');
    });

    it('counts custom-bridge stores only for the custom cap', async () => {
      const { service, prisma } = mockService({ custom_stores: 1 });
      prisma.store.count.mockResolvedValue(0);
      expect(await service.getUsage('custom_stores')).toBe(0);
      const storeCall = (prisma as any).__sqlCalls.find((c: any) => c.sql.includes('FROM "Store"'));
      expect(storeCall.sql).toContain('status::text <>');
      expect(storeCall.params).toContain('CUSTOM');
      expect(storeCall.params).toContain('DISCONNECTED');
    });

    it('counts every warehouse row for the warehouses cap', async () => {
      const { service, prisma } = mockService({ warehouses: 3 });
      prisma.warehouse.count.mockResolvedValue(2);
      expect(await service.getUsage('warehouses')).toBe(2);
      expect(prisma.warehouse.count).toHaveBeenCalledWith({ where: {} });
    });

    it('grandfathers a tenant already over the warehouses cap: only new creation is refused', async () => {
      const { service, prisma } = mockService({ warehouses: 1 });
      prisma.warehouse.count.mockResolvedValue(4);
      await expect(service.assertWithinLimit('warehouses')).rejects.toThrow(
        /Plan limit reached for Warehouses \(4\/1\)/,
      );
      // Usage/snapshot reads keep working for the over-cap tenant.
      expect(await service.getUsage('warehouses')).toBe(4);
    });

    it('treats an absent warehouses limit as unlimited (existing tenants)', async () => {
      const { service, prisma } = mockService({});
      await expect(
        service.assertWithinLimit('warehouses'),
      ).resolves.toBeUndefined();
      expect(prisma.warehouse.count).not.toHaveBeenCalled();
    });

    it('counts every landing page row for the landing_pages cap (drafts included)', async () => {
      const { service, prisma } = mockService({ landing_pages: 5 });
      prisma.landingPage.count.mockResolvedValue(3);
      expect(await service.getUsage('landing_pages')).toBe(3);
      expect(prisma.landingPage.count).toHaveBeenCalledWith({ where: {} });
    });

    it('grandfathers a tenant already over the landing_pages cap: only new creation is refused', async () => {
      const { service, prisma } = mockService({ landing_pages: 1 });
      prisma.landingPage.count.mockResolvedValue(4);
      await expect(service.assertWithinLimit('landing_pages')).rejects.toThrow(
        /Plan limit reached for Landing pages \(4\/1\)/,
      );
      // Usage/snapshot reads keep working for the over-cap tenant.
      expect(await service.getUsage('landing_pages')).toBe(4);
    });

    it('treats an absent landing_pages limit as unlimited (existing tenants)', async () => {
      const { service, prisma } = mockService({});
      await expect(
        service.assertWithinLimit('landing_pages'),
      ).resolves.toBeUndefined();
      expect(prisma.landingPage.count).not.toHaveBeenCalled();
    });

    it('enforces the per-provider caps independently (Woo full, Shopify open)', async () => {
      const { service, prisma } = mockService({
        woocommerce_stores: 1,
        shopify_stores: 2,
      });
      prisma.store.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
      await expect(
        service.assertWithinLimit('woocommerce_stores'),
      ).rejects.toThrow(/Plan limit reached for WooCommerce stores \(1\/1\)/);
      await expect(
        service.assertWithinLimit('shopify_stores'),
      ).resolves.toBeUndefined();
    });
  });

  describe('getOrdersBreakdown (D3: storefront vs imported, one U1 meter)', () => {
    function countByWhere(prisma: any, values: Record<string, number>) {
      // One FILTER aggregate query now: total/storefront/imported aliases.
      prisma.order.aggregate.mockResolvedValue({ ...values });
      prisma.order.count.mockResolvedValue(values.total);
    }

    it('splits the U1 total into storefront / imported / other, summing to the total', async () => {
      const { service, prisma } = mockService({ orders_per_month: 100 });
      countByWhere(prisma, { total: 12, storefront: 7, imported: 3 });

      expect(await service.getOrdersBreakdown()).toEqual({
        total: 12,
        storefront: 7,
        imported: 3,
        other: 2,
      });
    });

    it('counts imported orders by the existing storeId marker (no new column)', async () => {
      const { service, prisma } = mockService({ orders_per_month: 100 });
      countByWhere(prisma, { total: 5, storefront: 5, imported: 0 });

      await service.getOrdersBreakdown();
      const call = (prisma as any).__sqlCalls.find((c: any) => c.sql.includes('AS storefront'));
      expect(call.sql).toContain('"storeId" IS NOT NULL');
      expect(call.sql).toContain('"storeId" IS NULL');
      expect(call.sql).toContain("source::text = 'ECOMMERCE'");
    });

    it('passes the billing window to all three counts (half-open [from, to))', async () => {
      const { service, prisma } = mockService({ orders_per_month: 100 });
      countByWhere(prisma, { total: 9, storefront: 6, imported: 2 });
      const from = new Date('2026-11-01T00:00:00.000Z');
      const to = new Date('2026-12-01T00:00:00.000Z');

      expect(await service.getOrdersBreakdown({ from, to })).toEqual({
        total: 9,
        storefront: 6,
        imported: 2,
        other: 1,
      });
      const call = (prisma as any).__sqlCalls.find((c: any) => c.sql.includes('AS storefront'));
      expect(call.sql).toContain('"trashedAt" IS NULL');
      expect(call.params).toContain(from.toISOString());
      expect(call.params).toContain(to.toISOString());
    });

    it('does not change the billed U1 count: getUsage still counts every non-trashed order', async () => {
      const { service, prisma } = mockService({ orders_per_month: 100 });
      prisma.order.count.mockResolvedValue(12);
      expect(await service.getUsage('orders_per_month')).toBe(12);
      expect(prisma.order.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ trashedAt: null }),
      });
      // …and the breakdown of the same window sums to that same total.
      countByWhere(prisma, { total: 12, storefront: 7, imported: 3 });
      expect((await service.getOrdersBreakdown()).total).toBe(12);
    });
  });

  describe('getSyncOperationsUsage (D4 sync meter, D19)', () => {
    it('counts one operation per distinct (run, object) SUCCESS item', async () => {
      const { service, prisma } = mockService({});
      prisma.syncRunItem.count.mockResolvedValue(3);
      prisma.syncRunItem.aggregate.mockResolvedValue({ count: 3 });

      expect(await service.getSyncOperationsUsage()).toBe(3);
      const call = (prisma as any).__sqlCalls.find((c: any) => c.sql.includes('SyncRunItem'));
      expect(call.sql).toContain('SELECT DISTINCT i."runId", i."objectType", i."externalObjectId", i."productId"');
      expect(call.sql).toContain("i.status::text = 'SUCCESS'");
    });

    it('counts only the sync scopes — ORDER_INGEST / RECONCILE / MAINTENANCE are excluded (T6 vs U1)', async () => {
      const { service, prisma } = mockService({});
      await service.getSyncOperationsUsage();

      const call = (prisma as any).__sqlCalls.find((c: any) => c.sql.includes('SyncRunItem'));
      const scopes = call.params[1] as string[];
      expect(scopes).toEqual([
        'PRODUCT',
        'STOCK',
        'ORDER_PUSH',
        'PUBLISH',
        'PRODUCT_IMPORT',
      ]);
      expect(scopes).not.toContain('ORDER_INGEST');
      expect(scopes).not.toContain('RECONCILE');
      expect(scopes).not.toContain('MAINTENANCE');
    });

    it('excludes no-write stock outcomes (IN_SYNC / COOLDOWN_SUPPRESSED) but keeps reason-less items', async () => {
      const { service, prisma } = mockService({});
      await service.getSyncOperationsUsage();

      const call = (prisma as any).__sqlCalls.find((c: any) => c.sql.includes('SyncRunItem'));
      const flat = call.sql + JSON.stringify(call.params);
      expect(flat).toContain('IN_SYNC');
      expect(flat).toContain('COOLDOWN_SUPPRESSED');
      // A NULL reason must still count (see the service comment) — the
      // exclusion is `reason IS NULL OR reason NOT LIKE prefix`, never a
      // bare NOT LIKE that would drop NULLs.
      expect(flat).toContain('i.reason IS NULL');
    });

    it('scopes the count to the billing window on run start (Dhaka month by default)', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-11-01T00:30:00.000Z'));
      try {
        const { service, prisma } = mockService({});
        await service.getSyncOperationsUsage();
        let calls = (prisma as any).__sqlCalls.filter((c: any) => c.sql.includes('SyncRunItem'));
        expect(calls[0].params).toContain('2026-10-31T18:00:00.000Z');

        const from = new Date('2026-11-01T00:00:00.000Z');
        const to = new Date('2026-12-01T00:00:00.000Z');
        await service.getSyncOperationsUsage({ from, to });
        calls = (prisma as any).__sqlCalls.filter((c: any) => c.sql.includes('SyncRunItem'));
        expect(calls[1].params).toContain(from.toISOString());
        expect(calls[1].params).toContain(to.toISOString());
      } finally {
        jest.useRealTimers();
      }
    });
  });

    it('counts TOTAL courier accounts across couriers for usage (legacy excluded)', async () => {
      const { service, prisma } = mockService({ courier_accounts_per_courier: 3 });
      prisma.courierCredentialSet.groupBy.mockResolvedValue([
        { courier: 'steadfast', _count: { _all: 2 } },
        { courier: 'pathao', _count: { _all: 1 } },
      ]);
      // Usage measurement is the total (2 + 1), not the largest courier.
      expect(await service.getUsage('courier_accounts_per_courier')).toBe(3);
      expect(prisma.courierCredentialSet.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({ by: ['courier'], _count: { _all: true } }),
      );
    });

  describe('courier_accounts_per_courier limit (multiple_courier_accounts)', () => {
    it('blank/absent limit is unlimited — creation never blocks', async () => {
      const { service, prisma } = mockService({});
      prisma.courierCredentialSet.groupBy.mockResolvedValue([
        { courier: 'steadfast', _count: { _all: 50 } },
      ]);
      await expect(
        service.assertWithinLimit('courier_accounts_per_courier'),
      ).resolves.toBeUndefined();
      expect(prisma.courierCredentialSet.groupBy).not.toHaveBeenCalled();
    });

    it('blocks a new account past the cap but grandfathers existing ones', async () => {
      // Cap lowered to 1 while 3 accounts already exist: creating a 4th
      // blocks, but nothing here disables/deletes the existing 3.
      const { service, prisma } = mockService({ courier_accounts_per_courier: 1 });
      prisma.courierCredentialSet.groupBy.mockResolvedValue([
        { courier: 'steadfast', _count: { _all: 3 } },
      ]);
      await expect(
        service.assertWithinLimit('courier_accounts_per_courier'),
      ).rejects.toThrow(/Courier accounts per courier \(3\/1\)/);
    });

    it('enforces the cap per courier, not on the total', async () => {
      // 2 + 2 = 4 total usage, but each courier is under the cap of 3:
      // creating another account must not block on the total.
      const { service, prisma } = mockService({ courier_accounts_per_courier: 3 });
      prisma.courierCredentialSet.groupBy.mockResolvedValue([
        { courier: 'steadfast', _count: { _all: 2 } },
        { courier: 'pathao', _count: { _all: 2 } },
      ]);
      await expect(
        service.assertWithinLimit('courier_accounts_per_courier'),
      ).resolves.toBeUndefined();
      expect(await service.getUsage('courier_accounts_per_courier')).toBe(4);
    });

    it('allows creating up to the cap', async () => {
      const { service, prisma } = mockService({ courier_accounts_per_courier: 3 });
      prisma.courierCredentialSet.groupBy.mockResolvedValue([
        { courier: 'steadfast', _count: { _all: 2 } },
      ]);
      await expect(
        service.assertWithinLimit('courier_accounts_per_courier'),
      ).resolves.toBeUndefined();
    });
  });

  describe('assertWithinLimit', () => {
    it('does nothing when the plan does not define the limit', async () => {
      const { service, prisma } = mockService({});
      await expect(service.assertWithinLimit('products')).resolves.toBeUndefined();
      expect(prisma.product.count).not.toHaveBeenCalled();
    });

    it('allows the last unit under the cap', async () => {
      const { service, prisma } = mockService({ products: 100 });
      prisma.product.count.mockResolvedValue(99);
      await expect(service.assertWithinLimit('products')).resolves.toBeUndefined();
    });

    it('blocks the unit that would exceed the cap', async () => {
      const { service, prisma } = mockService({ products: 100 });
      prisma.product.count.mockResolvedValue(100);
      await expect(service.assertWithinLimit('products')).rejects.toThrow(
        ForbiddenException,
      );
      await expect(service.assertWithinLimit('products')).rejects.toThrow(
        'Plan limit reached for Products (100/100). Upgrade your plan to continue.',
      );
    });

    it('blocks everything for a zero limit', async () => {
      const { service } = mockService({ products: 0 });
      await expect(service.assertWithinLimit('products')).rejects.toThrow(
        /Plan limit reached for Products \(0\/0\)/,
      );
    });

    it('blocks storage once the cap is reached (amount 0)', async () => {
      const { service, prisma } = mockService({ storage_mb: 10 });
      prisma.media.aggregate.mockResolvedValue({
        _sum: { size: 10 * 1024 * 1024 },
      });
      await expect(
        service.assertWithinLimit('storage_mb', 0),
      ).rejects.toThrow(/Plan limit reached for Media storage \(MB\) \(10\/10\)/);
    });
  });

  describe('getUsageSnapshot', () => {
    it('reports every counter with percent + 80% warning', async () => {
      const { service, prisma } = mockService({
        products: 100,
        storage_mb: 10,
      });
      prisma.product.count.mockResolvedValue(85);
      prisma.userProfile.count.mockResolvedValue(4);
      prisma.order.count.mockResolvedValue(12);
      prisma.media.aggregate.mockResolvedValue({
        _sum: { size: 2 * 1024 * 1024 },
      });

      const snapshot = await service.getUsageSnapshot();

      expect(snapshot.planName).toBe('Growth');
      expect(snapshot.accessState).toBe('full');
      expect(snapshot.limits).toEqual([
        {
          key: 'products',
          label: 'Products',
          limit: 100,
          used: 85,
          percent: 85,
          warning: true,
        },
        {
          key: 'staff_users',
          label: 'Staff users',
          limit: null,
          used: 4,
          percent: null,
          warning: false,
        },
        {
          key: 'orders_per_month',
          label: 'Orders per month',
          limit: null,
          used: 12,
          percent: null,
          warning: false,
        },
        {
          key: 'storage_mb',
          label: 'Media storage (MB)',
          limit: 10,
          used: 2,
          percent: 20,
          warning: false,
        },
        {
          key: 'woocommerce_stores',
          label: 'WooCommerce stores',
          limit: null,
          used: 0,
          percent: null,
          warning: false,
        },
        {
          key: 'shopify_stores',
          label: 'Shopify stores',
          limit: null,
          used: 0,
          percent: null,
          warning: false,
        },
        {
          key: 'custom_stores',
          label: 'Custom stores',
          limit: null,
          used: 0,
          percent: null,
          warning: false,
        },
        {
          key: 'warehouses',
          label: 'Warehouses',
          limit: null,
          used: 0,
          percent: null,
          warning: false,
        },
        {
          key: 'courier_accounts_per_courier',
          label: 'Courier accounts per courier',
          limit: null,
          used: 0,
          percent: null,
          warning: false,
        },
        {
          key: 'landing_pages',
          label: 'Landing pages',
          limit: null,
          used: 0,
          percent: null,
          warning: false,
        },
      ]);
    });

    it('handles a zero cap without dividing by zero', async () => {
      const { service, prisma } = mockService({ products: 0 });
      prisma.product.count.mockResolvedValue(0);
      const snapshot = await service.getUsageSnapshot();
      expect(snapshot.limits[0]).toMatchObject({
        limit: 0,
        used: 0,
        percent: 0,
        warning: false,
      });

      prisma.product.count.mockResolvedValue(3);
      const over = await service.getUsageSnapshot();
      expect(over.limits[0]).toMatchObject({ percent: 100, warning: true });
    });

    it('carries the D3 order split and the D4 sync meter alongside the limits', async () => {
      const { service, prisma } = mockService({ orders_per_month: 100 });
      prisma.order.count.mockResolvedValue(12);
      prisma.order.aggregate.mockResolvedValue({ total: 12, storefront: 7, imported: 3 });
      prisma.syncRunItem.count.mockResolvedValue(2);
      prisma.syncRunItem.aggregate.mockResolvedValue({ count: 2 });

      const snapshot = await service.getUsageSnapshot();

      // D3: imported orders count toward the same U1 total (12), split out
      // for disclosure — the split never changes the billed count.
      expect(snapshot.ordersBreakdown).toEqual({
        total: 12,
        storefront: 7,
        imported: 3,
        other: 2,
      });
      expect(
        snapshot.limits.find((row) => row.key === 'orders_per_month')?.used,
      ).toBe(12);
      // D4: defined and counted, explicitly not priced.
      expect(snapshot.meters).toEqual([
        {
          key: 'sync_operations',
          label: 'Sync operations',
          used: 2,
          note: 'Defined and counted — not yet priced. No rate or allowance applies.',
        },
        {
          key: 'swu',
          label: 'Storefront workload (SWU)',
          used: 0,
          note: 'Defined and counted — not yet priced. No rate or allowance applies. Weights assumption-2026-12-01; counts may lag up to 60s.',
        },
        {
          key: 'tracked_events',
          label: 'Tracked events',
          used: 0,
          note: 'Defined and counted — not yet priced. No rate or allowance applies. One row = one event × one destination; attempts only (attemptCount ≥ 1). Includes attribution intake (one unit per external order carrying checkout attribution).',
          breakdown: { attribution_intake: 0 },
        },
        {
          key: 'storage_gb_months',
          label: 'Storage (GB-months)',
          used: 0,
          note: 'Defined and counted — not yet priced. No rate or allowance applies. No daily gauge yet — live point-in-time count (fallback), not a measured period average.',
        },
      ]);
    });

    it('counts tracked events once per attempted dispatch (retries never double-count)', async () => {
      const { service, prisma } = mockService({});
      prisma.trackingDispatch.count.mockResolvedValue(7);
      const window = {
        from: new Date('2026-12-01T00:00:00+06:00'),
        to: new Date('2027-01-01T00:00:00+06:00'),
      };
      expect(await service.getTrackedEventsUsage(window)).toBe(7);
      // D5: attemptCount >= 1 is the whole rule — one row is already one
      // event × one destination, so no status filter and no dedupe here.
      expect(prisma.trackingDispatch.count).toHaveBeenCalledWith({
        where: {
          createdAt: { gte: window.from, lt: window.to },
        },
      });
      const call = (prisma as any).__sqlCalls.find((c: any) => c.sql.includes('TrackingDispatch'));
      expect(call.sql).toContain('"attemptCount" >= 1');
    });

    it('discloses storage gauge coverage in the snapshot note', async () => {
      const { service, storageGauge } = mockService({});
      storageGauge.getStorageGbMonths.mockResolvedValue({
        gbMonths: 2.5,
        gaugeDays: 12,
        windowDays: 12,
        fallbackUsed: false,
        from: new Date('2026-12-01T00:00:00+06:00'),
        to: new Date('2026-12-13T00:00:00+06:00'),
      });
      const snapshot = await service.getUsageSnapshot();
      expect(
        snapshot.meters.find((row) => row.key === 'storage_gb_months'),
      ).toEqual({
        key: 'storage_gb_months',
        label: 'Storage (GB-months)',
        used: 2.5,
        note: 'Defined and counted — not yet priced. No rate or allowance applies. Average of 12 daily gauge(s) over 12 day(s) in period.',
      });
    });
  });
});
