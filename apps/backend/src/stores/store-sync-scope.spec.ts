/**
 * G-08/G-09 sync-scope reader — the ONE place that interprets
 * `autoSyncEnabled` + `settings.syncScope` (used by intake + processor).
 *
 * Defaults are the whole point: null/unset = enabled, so existing stores
 * keep today's behavior. Only an explicit boolean `false` disables.
 */
import { canPull, canPush, isOrderSyncAllowed, orderSyncSkipReason, productImportSkipReason, productSyncSkipReason, readSyncDirection, readSyncScope } from './store-sync-scope';

describe('readSyncScope', () => {
  it('null / undefined / non-object settings → empty scope (all enabled)', () => {
    expect(readSyncScope(null)).toEqual({});
    expect(readSyncScope(undefined)).toEqual({});
    expect(readSyncScope('nope')).toEqual({});
    expect(readSyncScope(42)).toEqual({});
  });

  it('missing syncScope key → empty scope', () => {
    expect(readSyncScope({})).toEqual({});
    expect(readSyncScope({ initialSyncPolicy: 'x' })).toEqual({});
    expect(readSyncScope({ syncScope: null })).toEqual({});
    expect(readSyncScope({ syncScope: 'orders' })).toEqual({});
  });

  it('reads boolean flags, ignores non-boolean values', () => {
    expect(readSyncScope({ syncScope: { products: true, orders: false, stock: true } })).toEqual({
      products: true,
      orders: false,
      stock: true,
    });
    expect(readSyncScope({ syncScope: { orders: 'false', products: 0 } })).toEqual({});
  });
});

describe('orderSyncSkipReason', () => {
  it('null / missing store → null (callers fail open)', () => {
    expect(orderSyncSkipReason(null)).toBeNull();
    expect(orderSyncSkipReason(undefined)).toBeNull();
  });

  it('autoSyncEnabled false → AUTO_SYNC_DISABLED (wins over scope)', () => {
    expect(orderSyncSkipReason({ autoSyncEnabled: false })).toBe('AUTO_SYNC_DISABLED');
    expect(
      orderSyncSkipReason({ autoSyncEnabled: false, settings: { syncScope: { orders: false } } }),
    ).toBe('AUTO_SYNC_DISABLED');
  });

  it('autoSyncEnabled null / undefined / true → not disabled by the switch', () => {
    expect(orderSyncSkipReason({ autoSyncEnabled: null })).toBeNull();
    expect(orderSyncSkipReason({ autoSyncEnabled: undefined })).toBeNull();
    expect(orderSyncSkipReason({ autoSyncEnabled: true })).toBeNull();
    expect(orderSyncSkipReason({})).toBeNull();
  });

  it('syncScope.orders false → ORDER_SYNC_SCOPE_DISABLED (orders only)', () => {
    expect(orderSyncSkipReason({ settings: { syncScope: { orders: false } } })).toBe(
      'ORDER_SYNC_SCOPE_DISABLED',
    );
    expect(
      orderSyncSkipReason({ autoSyncEnabled: true, settings: { syncScope: { orders: false } } }),
    ).toBe('ORDER_SYNC_SCOPE_DISABLED');
  });

  it('other scopes off do NOT disable order sync', () => {
    expect(orderSyncSkipReason({ settings: { syncScope: { products: false } } })).toBeNull();
    expect(orderSyncSkipReason({ settings: { syncScope: { stock: false } } })).toBeNull();
    expect(
      orderSyncSkipReason({ settings: { syncScope: { products: false, stock: false } } }),
    ).toBeNull();
  });

  it('syncScope.orders true / unset → allowed', () => {
    expect(orderSyncSkipReason({ settings: { syncScope: { orders: true } } })).toBeNull();
    expect(orderSyncSkipReason({ settings: { syncScope: {} } })).toBeNull();
    expect(orderSyncSkipReason({ settings: {} })).toBeNull();
    expect(orderSyncSkipReason({ settings: null })).toBeNull();
  });
});

describe('isOrderSyncAllowed', () => {
  it('is the negation of orderSyncSkipReason', () => {
    expect(isOrderSyncAllowed({ autoSyncEnabled: false })).toBe(false);
    expect(isOrderSyncAllowed({ settings: { syncScope: { orders: false } } })).toBe(false);
    expect(isOrderSyncAllowed({ autoSyncEnabled: true })).toBe(true);
    expect(isOrderSyncAllowed({})).toBe(true);
    expect(isOrderSyncAllowed(null)).toBe(true);
  });
});

describe('readSyncDirection', () => {
  it('defaults: products/stock both, orders pull', () => {
    expect(readSyncDirection(null)).toEqual({ products: 'both', orders: 'pull', stock: 'both' });
    expect(readSyncDirection({ syncDirection: { products: 'pull', bogus: 'x' } }))
      .toEqual({ products: 'pull', orders: 'pull', stock: 'both' });
  });
  it('orders push-only blocks order pull', () => {
    expect(orderSyncSkipReason({ autoSyncEnabled: true, settings: { syncDirection: { orders: 'push' } } }))
      .toBe('ORDER_SYNC_DIRECTION_DISABLED');
    expect(canPush('pull')).toBe(false); expect(canPull('push')).toBe(false);
    expect(canPush('both')).toBe(true); expect(canPull('both')).toBe(true);
  });
});

describe('productImportSkipReason', () => {
  it('unset / pull / both → allowed', () => {
    expect(productImportSkipReason(null)).toBeNull();
    expect(productImportSkipReason({})).toBeNull();
    expect(productImportSkipReason({ syncDirection: { products: 'pull' } })).toBeNull();
    expect(productImportSkipReason({ syncScope: { products: true } })).toBeNull();
  });
  it('products scope off → blocked', () => {
    expect(productImportSkipReason({ syncScope: { products: false } }))
      .toBe('PRODUCT_SYNC_SCOPE_DISABLED');
  });
  it('products push-only direction → blocked (import is a pull)', () => {
    expect(productImportSkipReason({ syncDirection: { products: 'push' } }))
      .toBe('PRODUCT_SYNC_DIRECTION_DISABLED');
  });
});

describe('productSyncSkipReason', () => {
  it('null store / unset → allowed', () => {
    expect(productSyncSkipReason(null)).toBeNull();
    expect(productSyncSkipReason({})).toBeNull();
    expect(productSyncSkipReason({ settings: { syncDirection: { products: 'push' } } })).toBeNull();
  });
  it('auto-sync off wins', () => {
    expect(productSyncSkipReason({ autoSyncEnabled: false })).toBe('AUTO_SYNC_DISABLED');
  });
  it('products scope off → blocked', () => {
    expect(productSyncSkipReason({ settings: { syncScope: { products: false } } }))
      .toBe('PRODUCT_SYNC_SCOPE_DISABLED');
  });
  it('products pull-only direction → blocked (webhook re-runs outbound push)', () => {
    expect(productSyncSkipReason({ settings: { syncDirection: { products: 'pull' } } }))
      .toBe('PRODUCT_SYNC_DIRECTION_DISABLED');
  });
});
