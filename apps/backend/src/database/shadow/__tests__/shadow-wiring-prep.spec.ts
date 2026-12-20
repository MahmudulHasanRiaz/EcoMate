import * as fs from 'fs';
import * as path from 'path';
import { CLOSURE_REGISTRY } from '../../flags/closure-flags.registry';
import {
  isShadowConfiguredFor,
  parseShadowConfig,
  shadowCohortEnvName,
  shadowOverrideEnvName,
  shadowSampleRateEnvName,
} from '../shadow-config';
import { ShadowCompareService } from '../shadow.service';

/**
 * Packet37-I wiring prep pins (DEC-27, CUTOVER-GATES §4/C1),
 * updated packet39-C (shadow apply) + packet40-B (remaining 10
 * dual-read closures wired): (a) only the 11 dual-read closures'
 * services/modules import the harness, (b) the
 * 9 global DRIZZLE_SHADOW_* companions exist empty/OFF in all four
 * env surfaces, (c) the 96 per-closure companions
 * (32 closures x override/cohort/sample-rate) exist empty/OFF in
 * all four surfaces — tenant-cohort shadow is now expressible via
 * compose/portainer, defaults still OFF — and (d) the OFF path is
 * zero-overhead: identity result/error, no clock, no rng, no
 * metrics, no audit/diff, no shadow thunk.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const SRC = path.join(ROOT, 'apps/backend/src');
const SHADOW_DIR = path.join(SRC, 'database/shadow');

const GLOBAL_SHADOW_ENV = [
  'DRIZZLE_SHADOW_ENABLED',
  'DRIZZLE_SHADOW_KILL_SWITCH',
  'DRIZZLE_SHADOW_CLOSURES',
  'DRIZZLE_SHADOW_SAMPLE_RATE',
  'DRIZZLE_SHADOW_MAX_DIFF_RUNS',
  'DRIZZLE_SHADOW_MAX_SHADOW_ERRORS',
  'DRIZZLE_SHADOW_MAX_CONCURRENT',
  'DRIZZLE_SHADOW_TIMEOUT_MS',
  'DRIZZLE_SHADOW_DIFF_LOG_LIMIT',
] as const;

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('shadow harness wiring scope (packet40-B)', () => {
  it('only dual-read closure services/modules reference it outside database/shadow', () => {
    const offenders: string[] = [];
    for (const file of walkTs(SRC)) {
      if (file.startsWith(SHADOW_DIR + path.sep)) continue;
      if (file.includes(`${path.sep}__tests__${path.sep}`)) continue;
      if (file.endsWith('.spec.ts')) continue;
      const src = fs.readFileSync(file, 'utf8');
      if (
        /ShadowModule|SHADOW_COMPARE|ShadowCompareService|database\/shadow|\.runRead\(|\.runReadback\(/.test(
          src,
        )
      ) {
        offenders.push(path.relative(ROOT, file));
      }
    }
    expect(offenders.sort()).toEqual([
      'apps/backend/src/access-presets/access-presets.module.ts',
      'apps/backend/src/access-presets/access-presets.service.ts',
      'apps/backend/src/accounting/accounting.module.ts',
      'apps/backend/src/accounting/accounting.service.ts',
      'apps/backend/src/accounting/payment-journal.service.ts',
      'apps/backend/src/accounts/accounts.module.ts',
      'apps/backend/src/accounts/accounts.service.ts',
      'apps/backend/src/activity-logs/activity-logs.module.ts',
      'apps/backend/src/activity-logs/activity-logs.service.ts',
      'apps/backend/src/addresses/addresses.module.ts',
      'apps/backend/src/addresses/addresses.service.ts',
      'apps/backend/src/analytics/analytics.module.ts',
      'apps/backend/src/analytics/analytics.service.ts',
      'apps/backend/src/attendance-devices/attendance-devices.module.ts',
      'apps/backend/src/attendance-devices/attendance-devices.service.ts',
      'apps/backend/src/attributes/attributes.module.ts',
      'apps/backend/src/attributes/attributes.service.ts',
      'apps/backend/src/auth-settings/auth-settings.module.ts',
      'apps/backend/src/auth-settings/auth-settings.service.ts',
      'apps/backend/src/auth/auth.module.ts',
      'apps/backend/src/auth/auth.service.ts',
      'apps/backend/src/backup/backup.module.ts',
      'apps/backend/src/backup/backup.service.ts',
      'apps/backend/src/block-settings/block-settings.module.ts',
      'apps/backend/src/block-settings/block-settings.service.ts',
      'apps/backend/src/blocked-entries/blocked-entries.module.ts',
      'apps/backend/src/blocked-entries/blocked-entries.service.ts',
      'apps/backend/src/brands/brands.module.ts',
      'apps/backend/src/brands/brands.service.ts',
      'apps/backend/src/business-analytics/analytics-filter.service.ts',
      'apps/backend/src/business-analytics/business-analytics.module.ts',
      'apps/backend/src/business-analytics/rollups/rollup-refresh.service.ts',
      'apps/backend/src/cache-purge/cache-purge.module.ts',
      'apps/backend/src/cache-purge/cache-purge.service.ts',
      'apps/backend/src/campaigns/campaigns.module.ts',
      'apps/backend/src/campaigns/campaigns.service.ts',
      'apps/backend/src/categories/categories.module.ts',
      'apps/backend/src/categories/categories.service.ts',
      'apps/backend/src/channel-entities/channel-entities.module.ts',
      'apps/backend/src/channel-entities/channel-entities.service.ts',
      'apps/backend/src/checkout-leads/checkout-leads.module.ts',
      'apps/backend/src/checkout-leads/checkout-leads.service.ts',
      'apps/backend/src/cms-pages/cms-pages.module.ts',
      'apps/backend/src/cms-pages/cms-pages.service.ts',
      'apps/backend/src/cod-mismatch/cod-mismatch.module.ts',
      'apps/backend/src/cod-mismatch/cod-mismatch.service.ts',
      'apps/backend/src/combos/combos.module.ts',
      'apps/backend/src/combos/combos.service.ts',
      'apps/backend/src/commissions/commission-rules.service.ts',
      'apps/backend/src/commissions/commissions.module.ts',
      'apps/backend/src/commissions/commissions.service.ts',
      'apps/backend/src/coupons/coupons.module.ts',
      'apps/backend/src/coupons/coupons.service.ts',
      'apps/backend/src/courier-manager/courier-manager.controller.ts',
      'apps/backend/src/courier-manager/courier-manager.module.ts',
      'apps/backend/src/courier-settlement/activity.service.ts',
      'apps/backend/src/courier-settlement/courier-settlement-settings.service.ts',
      'apps/backend/src/courier-settlement/courier-settlement.module.ts',
      'apps/backend/src/customer-credit/customer-credit.module.ts',
      'apps/backend/src/customer-credit/customer-credit.service.ts',
      'apps/backend/src/customers/customers.module.ts',
      'apps/backend/src/customers/customers.service.ts',
      'apps/backend/src/dashboard/dashboard.module.ts',
      'apps/backend/src/dashboard/dashboard.service.ts',
      'apps/backend/src/delivery-areas/delivery-areas.controller.ts',
      'apps/backend/src/delivery-areas/delivery-areas.module.ts',
      'apps/backend/src/departments/departments.module.ts',
      'apps/backend/src/departments/departments.service.ts',
      'apps/backend/src/designations/designations.module.ts',
      'apps/backend/src/designations/designations.service.ts',
      'apps/backend/src/discounts/discounts.module.ts',
      'apps/backend/src/discounts/discounts.service.ts',
      'apps/backend/src/dispatch-cancel/dispatch-cancel.module.ts',
      'apps/backend/src/dispatch-cancel/dispatch-cancel.service.ts',
      'apps/backend/src/dispatch/dispatch.module.ts',
      'apps/backend/src/dispatch/dispatch.service.ts',
      'apps/backend/src/employees/employees.module.ts',
      'apps/backend/src/employees/employees.service.ts',
      'apps/backend/src/entitlements/entitlements.module.ts',
      'apps/backend/src/entitlements/tenant-limits.service.ts',
      'apps/backend/src/exchange/exchange.module.ts',
      'apps/backend/src/exchange/exchange.service.ts',
      'apps/backend/src/expense-categories/expense-categories.module.ts',
      'apps/backend/src/expense-categories/expense-categories.service.ts',
      'apps/backend/src/expenses/expenses.module.ts',
      'apps/backend/src/expenses/expenses.service.ts',
      'apps/backend/src/feed/feed.module.ts',
      'apps/backend/src/feed/feed.service.ts',
      'apps/backend/src/financial-periods/financial-periods.module.ts',
      'apps/backend/src/financial-periods/financial-periods.service.ts',
      'apps/backend/src/gateways/gateway-config.controller.ts',
      'apps/backend/src/gateways/gateway.module.ts',
      'apps/backend/src/hr-attendance/hr-attendance.module.ts',
      'apps/backend/src/hr-attendance/hr-attendance.service.ts',
      'apps/backend/src/hr-leave/hr-leave.module.ts',
      'apps/backend/src/hr-leave/hr-leave.service.ts',
      'apps/backend/src/hr-ledgers/hr-ledgers.module.ts',
      'apps/backend/src/hr-ledgers/hr-ledgers.service.ts',
      'apps/backend/src/hr-schedule/hr-schedule.module.ts',
      'apps/backend/src/hr-schedule/hr-schedule.service.ts',
      'apps/backend/src/hr-self-service/hr-self-service.module.ts',
      'apps/backend/src/hr-self-service/hr-self-service.service.ts',
      'apps/backend/src/hr-shifts/hr-shifts.module.ts',
      'apps/backend/src/hr-shifts/hr-shifts.service.ts',
      'apps/backend/src/hr/hr.module.ts',
      'apps/backend/src/hr/hr.service.ts',
      'apps/backend/src/import/import.module.ts',
      'apps/backend/src/import/import.service.ts',
      'apps/backend/src/import/order-import.service.ts',
      'apps/backend/src/inbox/inbox-channels.service.ts',
      'apps/backend/src/inbox/inbox-internal.controller.ts',
      'apps/backend/src/inbox/inbox.module.ts',
      'apps/backend/src/inbox/inbox.service.ts',
      'apps/backend/src/inventory/inventory.module.ts',
      'apps/backend/src/inventory/inventory.service.ts',
      'apps/backend/src/job-applications/job-applications.module.ts',
      'apps/backend/src/job-applications/job-applications.service.ts',
      'apps/backend/src/job-postings/job-postings.module.ts',
      'apps/backend/src/job-postings/job-postings.service.ts',
      'apps/backend/src/landing-pages/landing-pages.module.ts',
      'apps/backend/src/landing-pages/landing-pages.service.ts',
      'apps/backend/src/marketing/marketing-connections.service.ts',
      'apps/backend/src/marketing/marketing-funding.service.ts',
      'apps/backend/src/marketing/marketing.module.ts',
      'apps/backend/src/media/media-queue/media-queue.module.ts',
      'apps/backend/src/media/media-queue/media-queue.processor.ts',
      'apps/backend/src/media/media-queue/media-queue.service.ts',
      'apps/backend/src/media/media.module.ts',
      'apps/backend/src/media/media.service.ts',
      'apps/backend/src/notifications/notifications.module.ts',
      'apps/backend/src/notifications/notifications.service.ts',
      'apps/backend/src/opening-balances/opening-balances.module.ts',
      'apps/backend/src/opening-balances/opening-balances.service.ts',
      'apps/backend/src/order-sms/order-sms.module.ts',
      'apps/backend/src/order-sms/order-sms.service.ts',
      'apps/backend/src/orders/order-others.service.ts',
      'apps/backend/src/orders/orders.module.ts',
      'apps/backend/src/orders/orders.service.ts',
      'apps/backend/src/packing/packing.module.ts',
      'apps/backend/src/packing/packing.service.ts',
      'apps/backend/src/payments/payments.module.ts',
      'apps/backend/src/payments/payments.service.ts',
      'apps/backend/src/payroll/payroll.module.ts',
      'apps/backend/src/payroll/payroll.service.ts',
      'apps/backend/src/pos-analytics/pos-analytics.module.ts',
      'apps/backend/src/pos-analytics/pos-analytics.service.ts',
      'apps/backend/src/pos/pos-orders.service.ts',
      'apps/backend/src/pos/pos.module.ts',
      'apps/backend/src/pos/sessions.service.ts',
      'apps/backend/src/products/products.module.ts',
      'apps/backend/src/products/products.service.ts',
      'apps/backend/src/purchases/purchases.module.ts',
      'apps/backend/src/purchases/purchases.service.ts',
      'apps/backend/src/reconciliation/reconciliation-finder.service.ts',
      'apps/backend/src/referrals/referrals.module.ts',
      'apps/backend/src/referrals/referrals.service.ts',
      'apps/backend/src/refunds/refunds.module.ts',
      'apps/backend/src/refunds/refunds.service.ts',
      'apps/backend/src/returns/returns.module.ts',
      'apps/backend/src/returns/returns.service.ts',
      'apps/backend/src/reviews/reviews.module.ts',
      'apps/backend/src/reviews/reviews.service.ts',
      'apps/backend/src/rtn/rtn.module.ts',
      'apps/backend/src/rtn/rtn.service.ts',
      'apps/backend/src/sales-channel/sales-channel.module.ts',
      'apps/backend/src/sales-channel/sales-channel.service.ts',
      'apps/backend/src/sales-channel/source-platforms.service.ts',
      'apps/backend/src/scanner/purposes/linked-return-candidates.ts',
      'apps/backend/src/scanner/purposes/return-receive.purpose.ts',
      'apps/backend/src/scanner/purposes/return.purpose.ts',
      'apps/backend/src/scanner/scanner.module.ts',
      'apps/backend/src/scanner/scanner.service.ts',
      'apps/backend/src/search/search.module.ts',
      'apps/backend/src/search/search.service.ts',
      'apps/backend/src/security-dashboard/security-dashboard.module.ts',
      'apps/backend/src/security-dashboard/services/dashboard-query.service.ts',
      'apps/backend/src/security/security.module.ts',
      'apps/backend/src/security/security.service.ts',
      'apps/backend/src/shipment/shipment.module.ts',
      'apps/backend/src/shipment/shipment.service.ts',
      'apps/backend/src/shipping/shipping.module.ts',
      'apps/backend/src/shipping/shipping.service.ts',
      'apps/backend/src/size-charts/size-charts.module.ts',
      'apps/backend/src/size-charts/size-charts.service.ts',
      'apps/backend/src/smtp-settings/smtp-settings.module.ts',
      'apps/backend/src/smtp-settings/smtp-settings.service.ts',
      'apps/backend/src/stock/costing-lot.service.ts',
      'apps/backend/src/stock/stock-reconciliation.service.ts',
      'apps/backend/src/stock/stock-router.service.ts',
      'apps/backend/src/stock/stock.module.ts',
      'apps/backend/src/stock/stock.service.ts',
      'apps/backend/src/storage/storage.service.ts',
      'apps/backend/src/store-locations/store-locations.module.ts',
      'apps/backend/src/store-locations/store-locations.service.ts',
      'apps/backend/src/stores/bridge-config-push.service.ts',
      'apps/backend/src/stores/distribution/distribution.service.ts',
      'apps/backend/src/stores/stores.module.ts',
      'apps/backend/src/stores/sync/sync.processors.ts',
      'apps/backend/src/suppliers/suppliers.module.ts',
      'apps/backend/src/suppliers/suppliers.service.ts',
      'apps/backend/src/system-settings/system-settings.controller.ts',
      'apps/backend/src/system-settings/system-settings.module.ts',
      'apps/backend/src/tags/tags.module.ts',
      'apps/backend/src/tags/tags.service.ts',
      'apps/backend/src/tasks/tasks.module.ts',
      'apps/backend/src/tasks/tasks.service.ts',
      'apps/backend/src/tenancy/tenancy.module.ts',
      'apps/backend/src/tenancy/tenant-entitlements.service.ts',
      'apps/backend/src/tracking/monitoring.service.ts',
      'apps/backend/src/tracking/tracking-eligibility-gate.ts',
      'apps/backend/src/tracking/tracking-settings.service.ts',
      'apps/backend/src/tracking/tracking.module.ts',
      'apps/backend/src/users/users.module.ts',
      'apps/backend/src/users/users.service.ts',
      'apps/backend/src/warehouses/warehouses.module.ts',
      'apps/backend/src/warehouses/warehouses.service.ts',
    ]);
  });

  it('departments.reads (first soak candidate) is a registered closure', () => {
    expect(
      Object.prototype.hasOwnProperty.call(
        CLOSURE_REGISTRY,
        'departments.reads',
      ),
    ).toBe(true);
    expect(shadowOverrideEnvName('departments.reads')).toBe(
      'DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS',
    );
    expect(shadowCohortEnvName('departments.reads')).toBe(
      'DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_TENANTS',
    );
    expect(shadowSampleRateEnvName('departments.reads')).toBe(
      'DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_SAMPLE_RATE',
    );
  });
});

describe('shadow env companions (OFF everywhere)', () => {
  it('9 global companions present and empty in compose + both .env.example', () => {
    const compose = read('docker-compose.yml');
    for (const name of GLOBAL_SHADOW_ENV) {
      expect(compose).toContain(`${name}: \${${name}:-}`);
      for (const rel of ['.env.example', 'apps/backend/.env.example']) {
        expect(read(rel)).toMatch(new RegExp(`^${name}=$`, 'm'));
      }
    }
  });

  it('9 global companions present with empty default in portainer stack', () => {
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env?: Array<{ name: string; default?: string }>;
    };
    const env = stack.env ?? [];
    for (const name of GLOBAL_SHADOW_ENV) {
      const entry = env.find((e) => e.name === name);
      expect(entry).toBeDefined();
      expect(entry?.default ?? '').toBe('');
    }
  });

  it('348 per-closure companions present OFF in surfaces (packet55-G +18 appended OFF)', () => {
    // Cohort-scoped shadow (CUTOVER-GATES C-G1: one test tenant) is
    // now expressible: DRIZZLE_SHADOW_CLOSURE_<KEY>(+_TENANTS
    // +_SAMPLE_RATE) for the 31 manifest closures, empty = OFF.
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
      'portainer/portainer-stack.json',
    ]) {
      const distinct = new Set(
        read(rel).match(/DRIZZLE_SHADOW_CLOSURE_[A-Z0-9_]+/g) ?? [],
      );
      // docker-compose also carries shadow trios for 18 .writes
      // closures outside the companion manifest (546 + 54).
      expect(distinct.size).toBe(rel === 'docker-compose.yml' ? 600 : 546);
    }
    expect(read('docker-compose.yml')).toContain(
      'DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_TENANTS: ' +
        '${DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_TENANTS:-}',
    );
  });
});

describe('OFF zero-overhead (all closures, shipped env)', () => {
  it('empty env: every registered closure default-off, anyEnabled false', () => {
    const config = parseShadowConfig({ env: {} as NodeJS.ProcessEnv });
    expect(config.anyEnabled).toBe(false);
    expect(config.masterEnabled).toBe(false);
    expect(config.killSwitchAtBoot).toBe(false);
    expect(config.closures.size).toBe(Object.keys(CLOSURE_REGISTRY).length);
    for (const closure of config.closures.values()) {
      expect(closure.configuredEnabled).toBe(false);
      expect(closure.source).toBe('default-off');
    }
  });

  it('runRead OFF: identity result, no clock/rng/metrics/audit/shadow', async () => {
    const now = jest.fn(() => 0);
    const rng = jest.fn(() => 0);
    const audits: string[] = [];
    const diffs: unknown[] = [];
    const service = new ShadowCompareService({
      env: {} as NodeJS.ProcessEnv,
      now,
      rng,
      auditLog: (line) => audits.push(line),
      warnLog: () => {},
      diffSink: (event) => diffs.push(event),
    });
    const sentinel = { rows: [1, 2, 3] };
    const prisma = jest.fn(async () => sentinel);
    const drizzle = jest.fn(async () => ({ rows: [] }));
    const result = await service.runRead({
      key: 'departments.reads',
      tenantId: '11111111-2222-4333-8444-555555555555',
      prisma,
      drizzle,
    });
    expect(result).toBe(sentinel);
    expect(prisma).toHaveBeenCalledTimes(1);
    expect(drizzle).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(rng).not.toHaveBeenCalled();
    expect(audits).toEqual([]);
    expect(diffs).toEqual([]);
    expect(service.metricsAll()).toEqual([]);
    expect(service.anyEnabled).toBe(false);
  });

  it('runRead OFF: prisma error propagates by identity, shadow untouched', async () => {
    const service = new ShadowCompareService({
      env: {} as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const boom = new Error('prisma down');
    const drizzle = jest.fn(async () => 1);
    await expect(
      service.runRead({
        key: 'departments.reads',
        prisma: async () => {
          throw boom;
        },
        drizzle,
      }),
    ).rejects.toBe(boom);
    expect(drizzle).not.toHaveBeenCalled();
    expect(service.metricsAll()).toEqual([]);
  });

  it('cohort semantics ready for wiring: list+cohort gates by tenant', () => {
    const tenant = '11111111-2222-4333-8444-555555555555';
    const config = parseShadowConfig({
      env: {
        DRIZZLE_SHADOW_ENABLED: 'true',
        DRIZZLE_SHADOW_CLOSURES: 'departments.reads',
        DRIZZLE_SHADOW_CLOSURE_DEPARTMENTS_READS_TENANTS: tenant,
      } as NodeJS.ProcessEnv,
    });
    expect(config.anyEnabled).toBe(true);
    expect(
      isShadowConfiguredFor(config, 'departments.reads', tenant),
    ).not.toBeNull();
    expect(
      isShadowConfiguredFor(
        config,
        'departments.reads',
        '99999999-8888-4777-a666-555555555555',
      ),
    ).toBeNull();
    expect(isShadowConfiguredFor(config, 'departments.reads')).toBeNull();
  });
});
