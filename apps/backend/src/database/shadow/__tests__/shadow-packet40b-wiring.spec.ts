import { installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { WarehousesService } from '../../../warehouses/warehouses.service';
import { SessionsService } from '../../../pos/sessions.service';
import { StockService } from '../../../stock/stock.service';
import { PaymentsService } from '../../../payments/payments.service';
import { InboxService } from '../../../inbox/inbox.service';
import { OrderOthersService } from '../../../orders/order-others.service';
import { SHADOW_COMPANIONS } from '../shadow-companions';
import { ShadowCompareService, shadowReadOrNull } from '../shadow.service';

/**
 * Packet40-B shadow wiring proof (DEC-27): the 10 dual-read closures
 * left unwired by packet39-C are wired at their primary safe public
 * reads via shadowReadOrNull()/runRead(); companions stay OFF;
 * money/stock write keys are never passed to a dual-read site;
 * Prisma is live truth in every mode; OFF = zero shadow queries;
 * caller mutation after return cannot invent diffs (snapshot).
 */

const SRC = path.resolve(__dirname, '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(SRC, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);

const flagsOff = () =>
  new ClosureFlagsService({
    env: {} as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
  });

const shadowFor = (key: string, on: boolean) =>
  new ShadowCompareService({
    env: (on
      ? {
          DRIZZLE_SHADOW_ENABLED: 'true',
          [`DRIZZLE_SHADOW_CLOSURE_${key.toUpperCase().replace(/[.-]/g, '_')}`]:
            'true',
          [`DRIZZLE_SHADOW_CLOSURE_${key
            .toUpperCase()
            .replace(/[.-]/g, '_')}_TENANTS`]: TENANT,
        }
      : {}) as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
    diffSink: () => {},
    rng: () => 0,
  });

/** DatabaseService stub: withTenant runs fn with a scripted query. */
const databaseWith = (
  query: (sql: string, params?: unknown[]) => Promise<unknown[]>,
) => {
  const withTenant = jest.fn(
    async (_t: string, fn: (tx: { query: typeof query }) => unknown) =>
      fn({ query }),
  );
  const readTenantPipelined = jest.fn(
    async (_t: string, q: { text: string; params?: unknown[] }) =>
      query(q.text, q.params),
  );
  return {
    database: { withTenant, readTenantPipelined } as never,
    withTenant,
    readTenantPipelined,
  };
};

describe('wiring census: all 161 dual-read closures, no money/stock site', () => {
  const sites: Record<string, string[]> = {
    'departments.reads': ['departments/departments.service.ts'],
    'products.reads': ['products/products.service.ts'],
    'orders.reads': ['orders/orders.service.ts'],
    'orders.others-read': ['orders/order-others.service.ts'],
    'inbox.reads': ['inbox/inbox.service.ts'],
    'checkout-leads.reads': ['checkout-leads/checkout-leads.service.ts'],
    'stock.reads': ['stock/stock.service.ts'],
    'inventory.reads': ['inventory/inventory.service.ts'],
    'payments.reads': ['payments/payments.service.ts'],
    'pos.reads': ['pos/sessions.service.ts', 'pos/pos-orders.service.ts'],
    'warehouses.reads': ['warehouses/warehouses.service.ts'],
    'categories.reads': ['categories/categories.service.ts'],
    'brands.reads': ['brands/brands.service.ts'],
    'attributes.reads': ['attributes/attributes.service.ts'],
    'tags.reads': ['tags/tags.service.ts'],
    'reviews.reads': ['reviews/reviews.service.ts'],
    'shipping.reads': ['shipping/shipping.service.ts'],
    'cms-pages.reads': ['cms-pages/cms-pages.service.ts'],
    'store-locations.reads': ['store-locations/store-locations.service.ts'],
    'job-postings.reads': ['job-postings/job-postings.service.ts'],
    'landing-pages.reads': ['landing-pages/landing-pages.service.ts'],
    'size-charts.reads': ['size-charts/size-charts.service.ts'],
    'suppliers.reads': ['suppliers/suppliers.service.ts'],
    'customers.reads': ['customers/customers.service.ts'],
    'addresses.reads': ['addresses/addresses.service.ts'],
    'coupons.reads': ['coupons/coupons.service.ts'],
    'discounts.reads': ['discounts/discounts.service.ts'],
    'combos.reads': ['combos/combos.service.ts'],
    'notifications.reads': ['notifications/notifications.service.ts'],
    'designations.reads': ['designations/designations.service.ts'],
    'expense-categories.reads': [
      'expense-categories/expense-categories.service.ts',
    ],
    'access-presets.reads': ['access-presets/access-presets.service.ts'],
    'campaigns.reads': ['campaigns/campaigns.service.ts'],
    'sales-channel.reads': [
      'sales-channel/source-platforms.service.ts',
      'sales-channel/sales-channel.service.ts',
    ],
    'tasks.reads': ['tasks/tasks.service.ts'],
    'employees.reads': ['employees/employees.service.ts'],
    'activity-logs.reads': ['activity-logs/activity-logs.service.ts'],
    'hr-leave.reads': ['hr-leave/hr-leave.service.ts'],
    'hr-shifts.reads': ['hr-shifts/hr-shifts.service.ts'],
    'hr-attendance.reads': ['hr-attendance/hr-attendance.service.ts'],
    'job-applications.reads': ['job-applications/job-applications.service.ts'],
    'block-settings.reads': ['block-settings/block-settings.service.ts'],
    'hr-schedule.reads': ['hr-schedule/hr-schedule.service.ts'],
    'shipment.reads': ['shipment/shipment.service.ts'],
    'media.reads': ['media/media.service.ts'],
    'search.reads': ['search/search.service.ts'],
    'expenses.reads': ['expenses/expenses.service.ts'],
    'accounts.reads': ['accounts/accounts.service.ts'],
    'financial-periods.reads': [
      'financial-periods/financial-periods.service.ts',
    ],
    'opening-balances.reads': ['opening-balances/opening-balances.service.ts'],
    'cod-mismatch.reads': ['cod-mismatch/cod-mismatch.service.ts'],
    'refunds.reads': ['refunds/refunds.service.ts'],
    'purchases.reads': ['purchases/purchases.service.ts'],
    'delivery-areas.reads': ['delivery-areas/delivery-areas.controller.ts'],
    'referrals.reads': ['referrals/referrals.service.ts'],
    'order-sms.reads': ['order-sms/order-sms.service.ts'],
    'dispatch.reads': ['dispatch/dispatch.service.ts'],
    'packing.reads': ['packing/packing.service.ts'],
    'returns.reads': ['returns/returns.service.ts'],
    'channel-entities.reads': ['channel-entities/channel-entities.service.ts'],
    'scanner.reads': ['scanner/scanner.service.ts'],
    'dashboard.reads': ['dashboard/dashboard.service.ts'],
    'users.reads': ['users/users.service.ts'],
    'feed.reads': ['feed/feed.service.ts'],
    'backup.reads': ['backup/backup.service.ts'],
    'accounting.reads': ['accounting/accounting.service.ts'],
    'analytics.reads': ['analytics/analytics.service.ts'],
    'customer-credit.reads': ['customer-credit/customer-credit.service.ts'],
    'payroll.reads': ['payroll/payroll.service.ts'],
    'security.reads': ['security/security.service.ts'],
    'exchange.reads': ['exchange/exchange.service.ts'],
    'cache-purge.reads': ['cache-purge/cache-purge.service.ts'],
    'security-dashboard.reads': [
      'security-dashboard/services/dashboard-query.service.ts',
    ],
    'rtn.reads': ['rtn/rtn.service.ts'],
    'tracking.reads': ['tracking/monitoring.service.ts'],
    'entitlements.reads': ['entitlements/tenant-limits.service.ts'],
    'feature-flags.reads': ['tenancy/tenant-entitlements.service.ts'],
    'hr.reads': ['hr/hr.service.ts'],
    'hr-self-service.reads': ['hr-self-service/hr-self-service.service.ts'],
    'pos-analytics.reads': ['pos-analytics/pos-analytics.service.ts'],
    'gateways.reads': ['gateways/gateway-config.controller.ts'],
    'system-settings.reads': ['system-settings/system-settings.controller.ts'],
    'commissions.reads': ['commissions/commission-rules.service.ts'],
    'courier-manager.reads': ['courier-manager/courier-manager.controller.ts'],
    'stores.reads': ['stores/distribution/distribution.service.ts'],
    'marketing.reads': ['marketing/marketing-funding.service.ts'],
    'business-analytics.reads': [
      'business-analytics/analytics-filter.service.ts',
    ],
    'import.reads': ['import/import.service.ts'],
    'courier-settlement.reads': ['courier-settlement/activity.service.ts'],
    'reconciliation.reads': [
      'reconciliation/reconciliation-finder.service.ts',
    ],
    'size-charts.product-resolution': ['size-charts/size-charts.service.ts'],
    'hr-attendance.history': ['hr-attendance/hr-attendance.service.ts'],
    'hr-attendance.daily-overview': [
      'hr-attendance/hr-attendance.service.ts',
    ],
    'tasks.reports': ['tasks/tasks.service.ts'],
    'employees.employee-existence': ['employees/employees.service.ts'],
    'hr-shifts.employee-existence': ['hr-shifts/hr-shifts.service.ts'],
    'feed.update-config-presence': ['feed/feed.service.ts'],
    'feed.regenerate-token-presence': ['feed/feed.service.ts'],
    'employees.attendance-method-gate': ['employees/employees.service.ts'],
    'hr-attendance.settings-mode': [
      'hr-attendance/hr-attendance.service.ts',
    ],
    'gateways.payment-form-presence': [
      'gateways/gateway-config.controller.ts',
    ],
    'hr-shifts.preset-assignment-gate': ['hr-shifts/hr-shifts.service.ts'],
    'feed.create-config-presence': ['feed/feed.service.ts'],
    'courier-manager.webhook-status-presence': [
      'courier-manager/courier-manager.controller.ts',
    ],
    'hr-leave.balances-calendar': ['hr-leave/hr-leave.service.ts'],
    'hr-attendance.day-state': ['hr-attendance/hr-attendance.service.ts'],
    'system-settings.secret-presence': [
      'system-settings/system-settings.controller.ts',
    ],
    'hr-schedule.employee-existence': ['hr-schedule/hr-schedule.service.ts'],
    'gateways.bank-gateway-presence': [
      'gateways/gateway-config.controller.ts',
    ],
    'hr-shifts.rotation-resolution': ['hr-shifts/hr-shifts.service.ts'],
    'inbox.disconnect-presence': ['inbox/inbox-channels.service.ts'],
    'attendance-devices.device-existence-presence': [
      'attendance-devices/attendance-devices.service.ts',
    ],
    'hr-attendance.report': ['hr-attendance/hr-attendance.service.ts'],
    'hr-ledgers.employee-existence': ['hr-ledgers/hr-ledgers.service.ts'],
    'marketing.remove-connection-presence': [
      'marketing/marketing-connections.service.ts',
    ],
    'accounting.gate': ['accounting/payment-journal.service.ts'],
    'stock.gate': ['stock/stock-router.service.ts'],
    'dispatch-cancel.evaluate': [
      'dispatch-cancel/dispatch-cancel.service.ts',
    ],
    'notifications.send-log': ['notifications/notifications.service.ts'],
    'storage.config-presence': ['storage/storage.service.ts'],
    'attendance-devices.sync-status-presence': [
      'attendance-devices/attendance-devices.service.ts',
    ],
    'job-postings.department-designation-existence': [
      'job-postings/job-postings.service.ts',
    ],
    'auth.verify-email-token-presence': ['auth/auth.service.ts'],
    'tracking.settings-read': ['tracking/tracking-settings.service.ts'],
    'courier-settlement.settings': [
      'courier-settlement/courier-settlement-settings.service.ts',
    ],
    'hr-leave.overlap-gate': ['hr-leave/hr-leave.service.ts'],
    'inbox.link-connection-presence': ['inbox/inbox-channels.service.ts'],
    'marketing.connection-secret': [
      'marketing/marketing-connections.service.ts',
    ],
    'accounting.backfill-scan': ['accounting/payment-journal.service.ts'],
    'attendance-devices.credential-presence': [
      'attendance-devices/attendance-devices.service.ts',
    ],
    'courier-manager.legacy-credential-secret': [
      'courier-manager/courier-manager.controller.ts',
    ],
    'employees.default-preset-resolution': [
      'employees/employees.service.ts',
    ],
    'inbox.connect-intent-presence': ['inbox/inbox-channels.service.ts'],
    'tracking.eligibility-gate': ['tracking/tracking-eligibility-gate.ts'],
    'business-analytics.rollup-coverage': [
      'business-analytics/rollups/rollup-refresh.service.ts',
    ],
    'stores.sync-processor-reads': ['stores/sync/sync.processors.ts'],
    'media.queue-scans': ['media/media-queue/media-queue.service.ts'],
    'scanner.linked-return-candidates': [
      'scanner/purposes/linked-return-candidates.ts',
    ],
    'combos.stock-guard': ['combos/combos.service.ts'],
    'stock.reconcile-scan': ['stock/stock-reconciliation.service.ts'],
    'stock.costing-restorable': ['stock/costing-lot.service.ts'],
    'media.queue-processor': [
      'media/media-queue/media-queue.processor.ts',
    ],
    'blocked-entries.crud': ['blocked-entries/blocked-entries.service.ts'],
    'job-postings.unique-slug-probe': [
      'job-postings/job-postings.service.ts',
    ],
    'inbox.internal-start-connection-presence': [
      'inbox/inbox-internal.controller.ts',
    ],
    'attributes.add-value-existence': [
      'attributes/attributes.service.ts',
    ],
    'marketing.disconnect-connection-presence': [
      'marketing/marketing-connections.service.ts',
    ],
    'stores.bridge-config-push': ['stores/bridge-config-push.service.ts'],
    'stores.distribution-bulk': [
      'stores/distribution/distribution.service.ts',
    ],
    'attributes.create-name-existence': [
      'attributes/attributes.service.ts',
    ],
    'gateways.public-list-presence': [
      'gateways/gateway-config.controller.ts',
    ],
    'dispatch-cancel.confirm': [
      'dispatch-cancel/dispatch-cancel.service.ts',
    ],
    'warehouses.bin-manage': ['warehouses/warehouses.service.ts'],
    'tasks.timer': ['tasks/tasks.service.ts'],
    'import.ensure-statuses': ['import/order-import.service.ts'],
    'attributes.update-existence': ['attributes/attributes.service.ts'],
    'smtp-settings.public-presence': [
      'smtp-settings/smtp-settings.service.ts',
    ],
    'commissions.delete-rule': ['commissions/commissions.service.ts'],
    'payments.settlement-account': [
      'gateways/gateway-config.controller.ts',
    ],
    'auth-settings.secret': ['auth-settings/auth-settings.service.ts'],
    'storage.external-config': ['storage/storage.service.ts'],
  };

  it('every dual-read companion key is wired at a call site', () => {
    const dual = SHADOW_COMPANIONS.filter((c) => c.mode === 'dual-read').map(
      (c) => c.key,
    );
    expect(dual.sort()).toEqual(Object.keys(sites).sort());
    for (const [key, files] of Object.entries(sites)) {
      const body = files.map(read).join('\n');
      // departments uses its own shadowRead(); the rest the helper.
      expect(body).toMatch(
        new RegExp(
          `(shadowReadOrNull|shadowRead)\\([\\s\\S]{0,200}'${key.replace('.', '\\.')}'|key: '${key.replace('.', '\\.')}'`,
        ),
      );
    }
  });

  it('no readback-only (money/stock) key appears at a dual-read site', () => {
    const writeKeys = SHADOW_COMPANIONS.filter(
      (c) => c.mode === 'readback-only',
    ).map((c) => c.key);
    const all = Object.values(sites).flat().map(read).join('\n');
    for (const key of writeKeys) {
      expect(all).not.toContain(
        `shadowReadOrNull(\n        this.shadow,\n        '${key}'`,
      );
      expect(all).not.toMatch(
        new RegExp(`shadowReadOrNull\\([^)]*'${key.replace('.', '\\.')}'`),
      );
    }
  });

  it('each wired module imports ShadowModule', () => {
    for (const mod of [
      'products/products.module.ts',
      'orders/orders.module.ts',
      'inbox/inbox.module.ts',
      'checkout-leads/checkout-leads.module.ts',
      'stock/stock.module.ts',
      'inventory/inventory.module.ts',
      'payments/payments.module.ts',
      'pos/pos.module.ts',
      'warehouses/warehouses.module.ts',
      'categories/categories.module.ts',
      'brands/brands.module.ts',
      'attributes/attributes.module.ts',
      'tags/tags.module.ts',
      'reviews/reviews.module.ts',
      'shipping/shipping.module.ts',
      'cms-pages/cms-pages.module.ts',
      'store-locations/store-locations.module.ts',
      'job-postings/job-postings.module.ts',
      'landing-pages/landing-pages.module.ts',
      'size-charts/size-charts.module.ts',
      'suppliers/suppliers.module.ts',
      'customers/customers.module.ts',
      'addresses/addresses.module.ts',
      'coupons/coupons.module.ts',
      'discounts/discounts.module.ts',
      'combos/combos.module.ts',
      'notifications/notifications.module.ts',
      'designations/designations.module.ts',
      'expense-categories/expense-categories.module.ts',
      'access-presets/access-presets.module.ts',
      'campaigns/campaigns.module.ts',
      'sales-channel/sales-channel.module.ts',
      'tasks/tasks.module.ts',
      'attendance-devices/attendance-devices.module.ts',
      'auth/auth.module.ts',
      'tracking/tracking.module.ts',
      'system-settings/system-settings.module.ts',
      'courier-settlement/courier-settlement.module.ts',
      'blocked-entries/blocked-entries.module.ts',
      'scanner/scanner.module.ts',
      'media/media-queue/media-queue.module.ts',
    ]) {
      expect(read(mod)).toContain('ShadowModule');
    }
  });
});

describe('shadowReadOrNull helper', () => {
  it('null (direct Prisma) when OFF / no tenant / no repo', async () => {
    const prisma = jest.fn(async () => 1);
    expect(
      shadowReadOrNull(
        shadowFor('stock.reads', false),
        'stock.reads',
        TENANT,
        prisma,
        async () => 1,
      ),
    ).toBeNull();
    expect(
      shadowReadOrNull(
        shadowFor('stock.reads', true),
        'stock.reads',
        undefined,
        prisma,
        async () => 1,
      ),
    ).toBeNull();
    expect(
      shadowReadOrNull(
        shadowFor('stock.reads', true),
        'stock.reads',
        TENANT,
        prisma,
        null,
      ),
    ).toBeNull();
    expect(prisma).not.toHaveBeenCalled();
  });

  it('caller mutation after return invents no diff (snapshot)', async () => {
    const events: unknown[] = [];
    const shadow = new ShadowCompareService({
      env: {
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURE_PRODUCTS_READS: 'true',
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
      diffSink: (e) => events.push(e),
      rng: () => 0,
    });
    const live = { data: [{ id: 'p1', basePrice: '10.00' }], total: 1 };
    const result = await shadow.runRead({
      key: 'products.reads',
      tenantId: TENANT,
      prisma: async () => live,
      drizzle: async () => ({
        data: [{ id: 'p1', basePrice: '10.00' }],
        total: 1,
      }),
    });
    // Enrichment-style mutation of the returned rows, post-return.
    (result.data[0] as Record<string, unknown>).availableStock = 5;
    await shadow.drain();
    expect(events).toHaveLength(0);
    expect(shadow.metrics('products.reads').diffRuns).toBe(0);
  });
});

describe('warehouses.reads findAll/findOne', () => {
  const make = (on: boolean) => {
    const prisma = {
      warehouse: {
        findMany: jest.fn().mockResolvedValue([{ id: 'w1' }]),
        findFirst: jest.fn().mockResolvedValue({ id: 'w1', binLocations: [] }),
      },
    };
    const { database, withTenant, readTenantPipelined } = databaseWith(
      async () => [],
    );
    const shadow = shadowFor('warehouses.reads', on);
    const service = new WarehousesService(
      prisma as never,
      database,
      flagsOff(),
      shadow,
    );
    return { service, withTenant, readTenantPipelined, shadow };
  };

  it('OFF: Prisma truth, zero shadow queries', async () => {
    const { service, withTenant, readTenantPipelined } = make(false);
    await expect(inTenant(() => service.findAll())).resolves.toEqual([
      { id: 'w1' },
    ]);
    await inTenant(() => service.findOne('w1'));
    expect(withTenant).not.toHaveBeenCalled();
    expect(readTenantPipelined).not.toHaveBeenCalled();
  });

  it('ON for cohort: Prisma still truth, Drizzle compared detached', async () => {
    const { service, withTenant, readTenantPipelined, shadow } = make(true);
    await expect(inTenant(() => service.findAll())).resolves.toEqual([
      { id: 'w1' },
    ]);
    await shadow.drain();
    expect(
      withTenant.mock.calls.length + readTenantPipelined.mock.calls.length,
    ).toBeGreaterThan(0);
    expect(shadow.metrics('warehouses.reads').shadowRuns).toBe(1);
  });
});

describe('pos.reads getActive + stock.reads getAvailableStock', () => {
  it('pos OFF: Prisma truth, zero shadow queries; ON: compared', async () => {
    for (const on of [false, true]) {
      const prisma = {
        posSession: {
          findFirst: jest.fn().mockResolvedValue({ id: 's1', showroom: null }),
        },
      };
      const { database, withTenant } = databaseWith(async () => []);
      const shadow = shadowFor('pos.reads', on);
      const service = new SessionsService(
        prisma as never,
        database,
        flagsOff(),
        shadow,
      );
      await expect(
        inTenant(() => service.getActive('c1', 'w1')),
      ).resolves.toEqual({ id: 's1', showroom: null });
      await shadow.drain();
      expect(withTenant.mock.calls.length > 0).toBe(on);
    }
  });

  it('stock: shadow only without caller tx; tx path never shadows', async () => {
    const prisma = {
      product: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ managedStockQuantity: 10, reservedStock: 3 }),
      },
    };
    const { database, withTenant } = databaseWith(async () => [
      { managedStockQuantity: 10, reservedStock: 3 },
    ]);
    const shadow = shadowFor('stock.reads', true);
    const service = new StockService(
      prisma as never,
      undefined as never,
      undefined as never,
      undefined,
      database,
      flagsOff(),
      shadow,
    );
    await expect(
      inTenant(() => service.getAvailableStock('p1')),
    ).resolves.toEqual({ stock: 10, reserved: 3, available: 7 });
    await shadow.drain();
    expect(withTenant).toHaveBeenCalledTimes(1);
    // Inside a caller tx: Prisma client of the tx, no shadow query.
    const tx = {
      product: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ managedStockQuantity: 4, reservedStock: 1 }),
      },
    };
    await expect(
      inTenant(() => service.getAvailableStock('p1', undefined, tx as never)),
    ).resolves.toEqual({ stock: 4, reserved: 1, available: 3 });
    await shadow.drain();
    expect(withTenant).toHaveBeenCalledTimes(1);
  });
});

describe('payments.reads getPaymentSettings + inbox.reads overview', () => {
  it('payments OFF/ON: settings from Prisma either way', async () => {
    for (const on of [false, true]) {
      const prisma = {
        systemSetting: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { key: 'payments.staffAutoVerified', value: 'true' },
            ]),
        },
      };
      const { database, withTenant } = databaseWith(async () => [
        { key: 'payments.staffAutoVerified', value: 'true' },
      ]);
      const shadow = shadowFor('payments.reads', on);
      const service = new PaymentsService(
        prisma as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        database,
        flagsOff(),
        shadow,
      );
      const settings = await inTenant(() => service.getPaymentSettings());
      expect(settings.staffAutoVerified).toBe(true);
      await shadow.drain();
      expect(withTenant.mock.calls.length > 0).toBe(on);
    }
  });

  it('inbox overview OFF/ON: Prisma counts are the answer', async () => {
    for (const on of [false, true]) {
      const prisma = {
        inboxConversation: {
          groupBy: jest.fn().mockResolvedValue([]),
          aggregate: jest
            .fn()
            .mockResolvedValue({ _sum: { unreadCount: null } }),
          count: jest.fn().mockResolvedValue(0),
        },
      };
      const { database, withTenant } = databaseWith(async (sql) =>
        sql.includes('unreadSum') ? [{ unreadSum: null }] : [],
      );
      const shadow = shadowFor('inbox.reads', on);
      const service = new InboxService(
        prisma as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        database,
        flagsOff(),
        shadow,
      );
      const overview = await inTenant(() => service.overview());
      expect(overview.total).toBe(0);
      await shadow.drain();
      expect(withTenant.mock.calls.length > 0).toBe(on);
    }
  });
});

describe('orders.others-read getForOrder', () => {
  it('OFF: Prisma shaping, zero shadow queries; missing order 404', async () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const { database, withTenant } = databaseWith(async () => []);
    const service = new OrderOthersService(database,
      flagsOff(),
      shadowFor('orders.others-read', false),
    );
    await expect(inTenant(() => service.getForOrder('o1'))).rejects.toThrow(
      'Order not found',
    );
    expect(withTenant).not.toHaveBeenCalled();
  });
});
