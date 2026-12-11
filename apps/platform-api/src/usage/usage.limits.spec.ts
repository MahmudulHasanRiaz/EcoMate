import {
  assertValidLimits,
  describeLimits,
  formatDhakaDate,
  mergeAddOnLimits,
  mergePlanLimitsWithOverrides,
  usagePercent,
} from './usage.limits';

describe('usage limit helpers', () => {
  it('merges a tenant override over the plan value', () => {
    expect(
      mergePlanLimitsWithOverrides(
        { products: 100, staff_users: 5 },
        [{ key: 'products', value: 250 }],
      ),
    ).toEqual({ products: 250, staff_users: 5 });
  });

  it('keeps unknown plan keys untouched and ignores unknown override keys', () => {
    expect(
      mergePlanLimitsWithOverrides(
        { products: 100, future_limit: 7 },
        [
          { key: 'products', value: 250 },
          { key: 'seats', value: 3 },
        ],
      ),
    ).toEqual({ products: 250, future_limit: 7 });
  });

  it('ignores an invalid override instead of locking the tenant out', () => {
    expect(
      mergePlanLimitsWithOverrides({ products: 100 }, [
        { key: 'products', value: Number.NaN },
      ]),
    ).toEqual({ products: 100 });
  });

  it('treats a non-object plan payload as empty', () => {
    expect(mergePlanLimitsWithOverrides(null, [])).toEqual({});
    expect(mergePlanLimitsWithOverrides(['x'], [])).toEqual({});
  });

  it('describes plan, override and effective values per catalogue key', () => {
    expect(
      describeLimits({ products: 100, staff_users: 5 }, [
        { key: 'products', value: 250, note: 'negotiated' },
      ]),
    ).toEqual([
      {
        key: 'products',
        label: 'Products',
        planLimit: 100,
        override: 250,
        limit: 250,
      },
      {
        key: 'staff_users',
        label: 'Staff users',
        planLimit: 5,
        override: null,
        limit: 5,
      },
      {
        key: 'orders_per_month',
        label: 'Orders per month',
        planLimit: null,
        override: null,
        limit: null,
      },
      {
        key: 'storage_mb',
        label: 'Media storage (MB)',
        planLimit: null,
        override: null,
        limit: null,
      },
      {
        key: 'woocommerce_stores',
        label: 'WooCommerce stores',
        planLimit: null,
        override: null,
        limit: null,
      },
      {
        key: 'shopify_stores',
        label: 'Shopify stores',
        planLimit: null,
        override: null,
        limit: null,
      },
      {
        key: 'custom_stores',
        label: 'Custom stores',
        planLimit: null,
        override: null,
        limit: null,
      },
      {
        key: 'warehouses',
        label: 'Warehouses',
        planLimit: null,
        override: null,
        limit: null,
      },
      {
        key: 'courier_accounts_per_courier',
        label: 'Courier accounts per courier',
        planLimit: null,
        override: null,
        limit: null,
      },
      {
        key: 'landing_pages',
        label: 'Landing pages',
        planLimit: null,
        override: null,
        limit: null,
      },
    ]);
  });

  it('restores the plan value when the override is cleared', () => {
    const rows = describeLimits({ products: 100 }, []);
    expect(rows[0]).toMatchObject({
      planLimit: 100,
      override: null,
      limit: 100,
    });
  });

  it('reports null percent when usage or the limit is unknown', () => {
    expect(usagePercent(null, 10)).toBeNull();
    expect(usagePercent(5, null)).toBeNull();
  });

  it('reports 0/100 percent for a zero limit', () => {
    expect(usagePercent(0, 0)).toBe(0);
    expect(usagePercent(2, 0)).toBe(100);
  });

  it('lets an over-limit percent exceed 100 so the dashboard can flag it', () => {
    expect(usagePercent(15, 10)).toBe(150);
    expect(usagePercent(4, 10)).toBe(40);
  });

  it('formats a Dhaka calendar day, not the UTC day', () => {
    // 18:30 UTC is already the next day in Dhaka (UTC+6).
    expect(formatDhakaDate(new Date('2026-11-16T18:30:00.000Z'))).toBe(
      '2026-11-17',
    );
    expect(formatDhakaDate(new Date('2026-11-16T10:00:00.000Z'))).toBe(
      '2026-11-16',
    );
  });
  it('add-on grants raise a finite cap but never cap an unlimited plan', () => {
    // Plan products=100, add-on 500 -> 500; plan staff absent (unlimited),
    // add-on 5 must NOT cap it at 5.
    expect(
      mergeAddOnLimits({ products: 100 }, [{ products: 500, staff_users: 5 }]),
    ).toEqual({ products: 500 });
    // A smaller grant never reduces; a zero plan cap can be raised.
    expect(mergeAddOnLimits({ products: 100 }, [{ products: 50 }])).toEqual({
      products: 100,
    });
    expect(
      mergeAddOnLimits({ woocommerce_stores: 0 }, [{ woocommerce_stores: 2 }]),
    ).toEqual({ woocommerce_stores: 2 });
    // Unknown/negative stored grants are ignored at read time.
    expect(
      mergeAddOnLimits({ products: 100 }, [
        { inbox_accounts: 5, products: -1 },
      ]),
    ).toEqual({ products: 100 });
  });

  it('rejects unknown and negative limit values at write time', () => {
    expect(() => assertValidLimits({ inbox_accounts: 5 })).toThrow(
      'Unknown limit key: inbox_accounts',
    );
    expect(() => assertValidLimits({ products: -1 })).toThrow(
      'limits.products must be a non-negative number',
    );
    expect(() => assertValidLimits({ products: Number.NaN })).toThrow(
      'non-negative',
    );
    expect(() => assertValidLimits({ products: 100 })).not.toThrow();
    expect(() => assertValidLimits(undefined)).not.toThrow();
    // Plan-only extension key passes with its own validator elsewhere.
    expect(() =>
      assertValidLimits({ mediaRetentionDays: 90 }, ['mediaRetentionDays']),
    ).not.toThrow();
    expect(() => assertValidLimits({ mediaRetentionDays: 90 })).toThrow(
      'Unknown limit key',
    );
  });
});
