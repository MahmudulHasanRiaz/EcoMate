import {
  closureCohortEnvName,
  closureOverrideEnvName,
  type ClosureDefinition,
  type ClosureKey,
} from './closure-flags.registry';
import {
  ClosureFlagsService,
  UnknownClosureError,
  type ClosureFlagsOptions,
} from './closure-flags.service';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

function makeService(
  env: Record<string, string>,
  options: Omit<ClosureFlagsOptions, 'env' | 'auditLog' | 'warnLog'> = {},
) {
  const audit: string[] = [];
  const warnings: string[] = [];
  const service = new ClosureFlagsService({
    env,
    auditLog: (line) => audit.push(line),
    warnLog: (line) => warnings.push(line),
    ...options,
  });
  return { service, audit, warnings };
}

const ON = { DRIZZLE_DATABASE_ENABLED: 'true' };

describe('ClosureFlagsService (PLAN-v3 §9.8, fail-to-Prisma)', () => {
  it('defaults off with no env at all', () => {
    const { service } = makeService({});
    expect(service.isClosureEnabled('departments.reads')).toBe(false);
    expect(service.isClosureEnabled('departments.reads', TENANT_A)).toBe(false);
    expect(service.snapshot()).toEqual(
      [
        'departments.reads',
        'categories.reads',
        'reviews.reads',
        'designations.reads',
        'settings.writes',
        'attributes.reads',
        'brands.reads',
        'warehouses.reads',
        'employees.reads',
        'suppliers.reads',
        'shipping.reads',
        'cms-pages.reads',
        'tags.reads',
        'size-charts.reads',
        'store-locations.reads',
        'expense-categories.reads',
        'coupons.reads',
        'access-presets.reads',
        'job-postings.reads',
        'campaigns.reads',
        'notifications.reads',
        'activity-logs.reads',
        'block-settings.reads',
        'landing-pages.reads',
        'sales-channel.reads',
        'tasks.reads',
        'hr-leave.reads',
        'addresses.reads',
        'hr-shifts.reads',
        'customers.reads',
        'media.reads',
        'hr-attendance.reads',
        'checkout-leads.reads',
        'tracking.reads',
        'courier-manager.reads',
        'products.reads',
        'blocked-entries.crud',
        'attendance-devices.crud',
        'stores.reads',
        'marketing.reads',
        'inbox.reads',
        'orders.reads',
        'stock.reads',
        'pos.reads',
        'accounting.reads',
        'payroll.reads',
        'business-analytics.reads',
        'dashboard.reads',
        'channel-entities.reads',
        'referrals.reads',
        'combos.reads',
        'packing.reads',
        'scanner.reads',
        'search.reads',
        'analytics.reads',
        'security-dashboard.reads',
        'import.reads',
        'rtn.reads',
        'system-settings.reads',
        'entitlements.reads',
        'job-applications.reads',
        'hr-self-service.reads',
        'delivery-areas.reads',
        'feed.reads',
        'dispatch.reads',
        'order-sms.reads',
        'hr-schedule.reads',
        'backup.reads',
        'users.reads',
        'feature-flags.reads',
        'expenses.reads',
        'discounts.reads',
        'gateways.reads',
        'inventory.reads',
        'purchases.reads',
        'returns.reads',
        'courier-settlement.reads',
        'commissions.reads',
        'pos-analytics.reads',
        'shipment.reads',
        'accounts.reads',
        'security.reads',
        'cod-mismatch.reads',
        'opening-balances.reads',
        'payments.reads',
        'customer-credit.reads',
        'financial-periods.reads',
        'reconciliation.reads',
        'refunds.reads',
        'exchange.reads',
        'tasks.writes',
        'tags.writes',
        'designations.writes',
        'expense-categories.writes',
        'size-charts.writes',
        'categories.writes',
        'brands.writes',
        'attributes.writes',
        'suppliers.writes',
        'reviews.writes',
        'shipping.writes',
        'store-locations.writes',
        'cms-pages.writes',
        'job-postings.writes',
        'access-presets.writes',
        'hr-leave.writes',
        'hr-shifts.writes',
        'hr-schedule.writes',
        'addresses.writes',
        'media.writes',
        'notifications.writes',
        'block-settings.writes',
        'landing-pages.writes',
        'campaigns.writes',
        'combos.writes',
        'departments.writes',
        'warehouses.writes',
        'coupons.writes',
        'discounts.writes',
        'expenses.writes',
        'financial-periods.writes',
        'cod-mismatch.writes',
        'customers.writes',
        'checkout-leads.writes',
        'job-applications.writes',
        'hr-attendance.writes',
        'products.writes',
        'referrals.writes',
        'channel-entities.writes',
        'sales-channel.writes',
        'packing.writes',
        'dispatch.writes',
        'tracking.writes',
        'stores.writes',
        'marketing.writes',
        'inbox.writes',
        'employees.writes',
        'courier-settlement.writes',
        'courier-manager.writes',
        'orders.writes',
        'gateways.writes',
        'accounts.writes',
        'feed.writes',
        'backup.writes',
        'order-sms.writes',
        'activity-logs.writes',
        'security.writes',
        'entitlements.writes',
        'payroll.writes',
        'commissions.writes',
        'returns.writes',
        'refunds.writes',
        'reconciliation.writes',
        'purchases.writes',
        'inventory.writes',
        'shipment.writes',
        'system-settings.writes',
        'business-analytics.writes',
        'cache-purge.writes',
        'opening-balances.set-balance',
        'customer-credit.grant-spend',
        'payments.create-verify',
        'refunds.create-approve',
        'accounting.journal-posting',
        'payroll.generate-pay',
        'payroll.salary-structure',
        'payroll.payment',
        'payroll.ledger',
        'payroll.finalize',
        'commissions.engine',
        'purchases.create',
        'stock.managed-operate',
        'stock.physical-operate',
        'stock.physical-bulk-adjust',
        'stock.physical-reservation',
        'stock.costing-fifo',
        'inventory.adjust',
        'inventory.transfer',
        'inventory.physical-adjust',
        'orders.update',
        'orders.status-transition',
        'pos.session-open',
        'pos.session-close',
        'courier-settlement.adjustments',
        'courier-settlement.finalize',
        'courier-settlement.accounting-posting',
        'returns.create-adjust',
        'returns.courier-upsert',
        'exchange.display-id',
        'reconciliation.run-claim',
        'purchases.short-close',
        'purchases.cancel',
        'purchases.grn',
        'pos.sale-create',
        'courier-settlement.import-commit',
        'refunds.create-target-status',
        'discounts.evaluate',
        'tracking.capture',
        'orders.create',
        'hr.reads',
        'settings.reads',
        'cache-purge.reads',
        'stores.sync-exactly-once',
        'orders.cancel-return-stock',
        'security-dashboard.aggregator',
        'cod-mismatch.recompute',
        'channel-entities.day-close',
        'commissions.delete-rule',
        'combos.stock-guard',
        'import.ensure-statuses',
        'provisioning.tenant-bootstrap',
        'inbox.claim-outbox',
        'exchange.create',
        'checkout-leads.convert',
        'refunds.cancel-too',
        'import.product-group',
        'import.order-create',
        'rtn.create',
        'rtn.finalize-full-return',
        'media.ingest-sync',
        'campaigns.send-claim',
        'order-sms.exactly-once',
        'rtn.finalize-partial-damage',
        'dispatch.create',
        'dispatch.update-status',
        'stores.category-sync',
        'stores.webhook-ingest',
        'stores.sync-maintenance',
        'marketing.send-claim',
        'coupons.validate-apply',
        'checkout-leads.lead-create',
        'stores.product-sync',
        'stores.product-import',
        'stores.stock-sync',
        'stores.order-ingest',
        'stores.order-push',
        'stores.order-reconcile',
        'stores.credentials',
        'stores.bridge-config-push',
        'stores.distribution-bulk',
        'smtp-settings.secret',
        'storage.external-config',
        'auth-settings.secret',
        'dispatch-cancel.evaluate',
        'dispatch-cancel.confirm',
        'tenant-backup.jobs',
        'courier.secret',
        'observability.secret',
        'pos.transfer-request',
        'accounting.gate',
        'accounting.backfill-scan',
        'stock.reconcile-scan',
        'stock.gate',
        'stock.costing-restorable',
        'payments.settlement-account',
        'inbox.webhook-ingest',
        'inbox.reaction-record',
        'tasks.timer',
        'tasks.reports',
        'warehouses.bin-manage',
        'inbox.thread-mutate',
        'courier-settlement.settings',
        'courier-settlement.cost-project',
        'media.queue-scans',
        'orders.others-read',
        'inbox.residue-ops',
        'inbox.media-retention',
        'scanner.linked-return-candidates',
        'inventory.managed-ledger',
        'media.queue-processor',
        'tracking.outbox-relay',
        'courier-manager.secret-accounts',
        'marketing.allocation',
        'stores.sync-processor-reads',
        'courier-manager.webhook-consumer',
        'marketing.oauth-secret',
        'marketing.webhook-secret',
        'gateways.pgw-claim',
        'tracking.dispatcher',
        'tracking.eligibility-gate',
        'pos.customer-lookup-create',
        'business-analytics.rollup-coverage',
        'gateways.credential-merge',
        'tracking.settings-read',
        'marketing.connection-secret',
        'size-charts.product-resolution',
        'system-settings.secret-presence',
        'system-settings.secret-write',
        'hr-shifts.rotation-resolution',
        'hr-leave.balances-calendar',
        'system-settings.tracking-destination-secret',
        'hr-attendance.daily-overview',
        'courier-manager.legacy-credential-secret',
        'hr-attendance.report',
        'storage.config-presence',
        'hr-attendance.history',
        'courier-manager.webhook-status-presence',
        'customers.order-money-summary',
        'gateways.payment-form-presence',
        'notifications.send-log',
        'attendance-devices.credential-presence',
        'hr-attendance.settings-mode',
        'attendance-devices.sync-status-presence',
        'hr-attendance.day-state',
        'attendance-devices.device-existence-presence',
        'employees.attendance-method-gate',
        'inbox.disconnect-presence',
        'employees.employee-existence',
        'feed.regenerate-token-presence',
        'hr-shifts.employee-existence',
        'feed.update-config-presence',
        'hr-shifts.preset-assignment-gate',
        'feed.create-config-presence',
        'hr-schedule.employee-existence',
        'gateways.bank-gateway-presence',
        'hr-ledgers.employee-existence',
        'marketing.remove-connection-presence',
        'job-postings.department-designation-existence',
        'auth.verify-email-token-presence',
        'hr-leave.overlap-gate',
        'inbox.link-connection-presence',
        'employees.default-preset-resolution',
        'inbox.connect-intent-presence',
        'job-postings.unique-slug-probe',
        'inbox.internal-start-connection-presence',
        'attributes.add-value-existence',
        'marketing.disconnect-connection-presence',
        'gateways.public-list-presence',
        'attributes.create-name-existence',
        'attributes.update-existence',
        'smtp-settings.public-presence',
        'inbox.list-channels-presence',
        'brands.slug-existence',
      ].map((key) => ({
        key,
        configuredEnabled: false,
        source: 'default-off',
        cohort: null,
      })),
    );
  });

  it('master gate off keeps listed closures off', () => {
    const { service, warnings } = makeService({
      DRIZZLE_CLOSURES: 'departments.reads',
    });
    expect(service.isClosureEnabled('departments.reads')).toBe(false);
    expect(service.snapshot()[0].source).toBe('master-off');
    expect(warnings.join('\n')).toMatch(/DRIZZLE_DATABASE_ENABLED/);
  });

  it('master gate off keeps override-enabled closures off', () => {
    const { service } = makeService({
      DRIZZLE_DATABASE_ENABLED: 'false',
      DRIZZLE_CLOSURE_DEPARTMENTS_READS: 'true',
    });
    expect(service.isClosureEnabled('departments.reads')).toBe(false);
  });

  it('garbled master value is off, with a warning', () => {
    const { service, warnings } = makeService({
      DRIZZLE_DATABASE_ENABLED: 'yes',
      DRIZZLE_CLOSURES: 'departments.reads',
    });
    expect(service.isClosureEnabled('departments.reads')).toBe(false);
    expect(warnings.join('\n')).toMatch(/not true\/false/);
  });

  it('DRIZZLE_CLOSURES list enables, whitespace tolerated', () => {
    const { service } = makeService({
      ...ON,
      DRIZZLE_CLOSURES: ' departments.reads , ',
    });
    expect(service.isClosureEnabled('departments.reads')).toBe(true);
    expect(service.snapshot()[0].source).toBe('list');
  });

  it('per-closure override true enables without the list', () => {
    const { service } = makeService({
      ...ON,
      DRIZZLE_CLOSURE_DEPARTMENTS_READS: ' TRUE ',
    });
    expect(service.isClosureEnabled('departments.reads')).toBe(true);
    expect(service.snapshot()[0].source).toBe('override');
  });

  it('per-closure override false beats the list', () => {
    const { service } = makeService({
      ...ON,
      DRIZZLE_CLOSURES: 'departments.reads',
      DRIZZLE_CLOSURE_DEPARTMENTS_READS: 'false',
    });
    expect(service.isClosureEnabled('departments.reads')).toBe(false);
    expect(service.snapshot()[0].source).toBe('override');
  });

  it('empty override (compose pass-through default) means unset', () => {
    const { service } = makeService({
      ...ON,
      DRIZZLE_CLOSURES: 'departments.reads',
      DRIZZLE_CLOSURE_DEPARTMENTS_READS: '',
      DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS: '',
    });
    expect(service.isClosureEnabled('departments.reads')).toBe(true);
  });

  it('garbled override stays off even when listed', () => {
    const { service, warnings } = makeService({
      ...ON,
      DRIZZLE_CLOSURES: 'departments.reads',
      DRIZZLE_CLOSURE_DEPARTMENTS_READS: 'on',
    });
    expect(service.isClosureEnabled('departments.reads')).toBe(false);
    expect(service.snapshot()[0].source).toBe('invalid-override');
    expect(warnings.join('\n')).toMatch(/DRIZZLE_CLOSURE_DEPARTMENTS_READS/);
  });

  describe('tenant cohort allowlist', () => {
    const cohortEnv = {
      ...ON,
      DRIZZLE_CLOSURES: 'departments.reads',
      DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS: `${TENANT_A}, ${TENANT_B}`,
    };

    it('enables only listed tenants', () => {
      const { service } = makeService(cohortEnv);
      expect(service.isClosureEnabled('departments.reads', TENANT_A)).toBe(
        true,
      );
      expect(
        service.isClosureEnabled(
          'departments.reads',
          '33333333-3333-4333-8333-333333333333',
        ),
      ).toBe(false);
    });

    it('no tenantId with a cohort configured is off', () => {
      const { service } = makeService(cohortEnv);
      expect(service.isClosureEnabled('departments.reads')).toBe(false);
    });

    it("'*' cohort means all tenants", () => {
      const { service } = makeService({
        ...cohortEnv,
        DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS: '*',
      });
      expect(service.isClosureEnabled('departments.reads')).toBe(true);
      expect(service.snapshot()[0].cohort).toBeNull();
    });
  });

  describe('unknown keys', () => {
    it('unknown key in DRIZZLE_CLOSURES throws in dev/test', () => {
      expect(() =>
        makeService({ ...ON, DRIZZLE_CLOSURES: 'departments.read' }),
      ).toThrow(UnknownClosureError);
    });

    it('unknown key in DRIZZLE_CLOSURES warns + off in production', () => {
      const { service, warnings } = makeService(
        { ...ON, DRIZZLE_CLOSURES: 'departments.read' },
        { nodeEnv: 'production' },
      );
      expect(service.isClosureEnabled('departments.reads')).toBe(false);
      expect(warnings.join('\n')).toMatch(/departments\.read/);
    });

    it('unknown key checked in code throws in dev/test', () => {
      const { service } = makeService({ ...ON });
      expect(() => service.isClosureEnabled('nope.nope' as ClosureKey)).toThrow(
        UnknownClosureError,
      );
    });

    it('unknown key checked in code warns once + off in production', () => {
      const { service, warnings } = makeService(
        { ...ON },
        { nodeEnv: 'production' },
      );
      const unknown = 'nope.nope' as ClosureKey;
      expect(service.isClosureEnabled(unknown)).toBe(false);
      expect(service.isClosureEnabled(unknown)).toBe(false);
      expect(warnings.filter((w) => w.includes('nope.nope'))).toHaveLength(1);
    });
  });

  it('emits one structured audit line per closure at boot', () => {
    const { audit } = makeService({
      ...ON,
      DRIZZLE_CLOSURES: 'departments.reads',
      DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS: TENANT_A,
    });
    expect(audit).toHaveLength(333);
    expect(JSON.parse(audit[0])).toEqual({
      event: 'drizzle.closure_flag',
      key: 'departments.reads',
      enabled: true,
      source: 'list',
      cohort: 1,
      masterEnabled: true,
      nodeEnv: 'development',
    });
    expect(audit.slice(1).map((line) => JSON.parse(line))).toEqual(
      [
        'categories.reads',
        'reviews.reads',
        'designations.reads',
        'settings.writes',
        'attributes.reads',
        'brands.reads',
        'warehouses.reads',
        'employees.reads',
        'suppliers.reads',
        'shipping.reads',
        'cms-pages.reads',
        'tags.reads',
        'size-charts.reads',
        'store-locations.reads',
        'expense-categories.reads',
        'coupons.reads',
        'access-presets.reads',
        'job-postings.reads',
        'campaigns.reads',
        'notifications.reads',
        'activity-logs.reads',
        'block-settings.reads',
        'landing-pages.reads',
        'sales-channel.reads',
        'tasks.reads',
        'hr-leave.reads',
        'addresses.reads',
        'hr-shifts.reads',
        'customers.reads',
        'media.reads',
        'hr-attendance.reads',
        'checkout-leads.reads',
        'tracking.reads',
        'courier-manager.reads',
        'products.reads',
        'blocked-entries.crud',
        'attendance-devices.crud',
        'stores.reads',
        'marketing.reads',
        'inbox.reads',
        'orders.reads',
        'stock.reads',
        'pos.reads',
        'accounting.reads',
        'payroll.reads',
        'business-analytics.reads',
        'dashboard.reads',
        'channel-entities.reads',
        'referrals.reads',
        'combos.reads',
        'packing.reads',
        'scanner.reads',
        'search.reads',
        'analytics.reads',
        'security-dashboard.reads',
        'import.reads',
        'rtn.reads',
        'system-settings.reads',
        'entitlements.reads',
        'job-applications.reads',
        'hr-self-service.reads',
        'delivery-areas.reads',
        'feed.reads',
        'dispatch.reads',
        'order-sms.reads',
        'hr-schedule.reads',
        'backup.reads',
        'users.reads',
        'feature-flags.reads',
        'expenses.reads',
        'discounts.reads',
        'gateways.reads',
        'inventory.reads',
        'purchases.reads',
        'returns.reads',
        'courier-settlement.reads',
        'commissions.reads',
        'pos-analytics.reads',
        'shipment.reads',
        'accounts.reads',
        'security.reads',
        'cod-mismatch.reads',
        'opening-balances.reads',
        'payments.reads',
        'customer-credit.reads',
        'financial-periods.reads',
        'reconciliation.reads',
        'refunds.reads',
        'exchange.reads',
        'tasks.writes',
        'tags.writes',
        'designations.writes',
        'expense-categories.writes',
        'size-charts.writes',
        'categories.writes',
        'brands.writes',
        'attributes.writes',
        'suppliers.writes',
        'reviews.writes',
        'shipping.writes',
        'store-locations.writes',
        'cms-pages.writes',
        'job-postings.writes',
        'access-presets.writes',
        'hr-leave.writes',
        'hr-shifts.writes',
        'hr-schedule.writes',
        'addresses.writes',
        'media.writes',
        'notifications.writes',
        'block-settings.writes',
        'landing-pages.writes',
        'campaigns.writes',
        'combos.writes',
        'departments.writes',
        'warehouses.writes',
        'coupons.writes',
        'discounts.writes',
        'expenses.writes',
        'financial-periods.writes',
        'cod-mismatch.writes',
        'customers.writes',
        'checkout-leads.writes',
        'job-applications.writes',
        'hr-attendance.writes',
        'products.writes',
        'referrals.writes',
        'channel-entities.writes',
        'sales-channel.writes',
        'packing.writes',
        'dispatch.writes',
        'tracking.writes',
        'stores.writes',
        'marketing.writes',
        'inbox.writes',
        'employees.writes',
        'courier-settlement.writes',
        'courier-manager.writes',
        'orders.writes',
        'gateways.writes',
        'accounts.writes',
        'feed.writes',
        'backup.writes',
        'order-sms.writes',
        'activity-logs.writes',
        'security.writes',
        'entitlements.writes',
        'payroll.writes',
        'commissions.writes',
        'returns.writes',
        'refunds.writes',
        'reconciliation.writes',
        'purchases.writes',
        'inventory.writes',
        'shipment.writes',
        'system-settings.writes',
        'business-analytics.writes',
        'cache-purge.writes',
        'opening-balances.set-balance',
        'customer-credit.grant-spend',
        'payments.create-verify',
        'refunds.create-approve',
        'accounting.journal-posting',
        'payroll.generate-pay',
        'payroll.salary-structure',
        'payroll.payment',
        'payroll.ledger',
        'payroll.finalize',
        'commissions.engine',
        'purchases.create',
        'stock.managed-operate',
        'stock.physical-operate',
        'stock.physical-bulk-adjust',
        'stock.physical-reservation',
        'stock.costing-fifo',
        'inventory.adjust',
        'inventory.transfer',
        'inventory.physical-adjust',
        'orders.update',
        'orders.status-transition',
        'pos.session-open',
        'pos.session-close',
        'courier-settlement.adjustments',
        'courier-settlement.finalize',
        'courier-settlement.accounting-posting',
        'returns.create-adjust',
        'returns.courier-upsert',
        'exchange.display-id',
        'reconciliation.run-claim',
        'purchases.short-close',
        'purchases.cancel',
        'purchases.grn',
        'pos.sale-create',
        'courier-settlement.import-commit',
        'refunds.create-target-status',
        'discounts.evaluate',
        'tracking.capture',
        'orders.create',
        'hr.reads',
        'settings.reads',
        'cache-purge.reads',
        'stores.sync-exactly-once',
        'orders.cancel-return-stock',
        'security-dashboard.aggregator',
        'cod-mismatch.recompute',
        'channel-entities.day-close',
        'commissions.delete-rule',
        'combos.stock-guard',
        'import.ensure-statuses',
        'provisioning.tenant-bootstrap',
        'inbox.claim-outbox',
        'exchange.create',
        'checkout-leads.convert',
        'refunds.cancel-too',
        'import.product-group',
        'import.order-create',
        'rtn.create',
        'rtn.finalize-full-return',
        'media.ingest-sync',
        'campaigns.send-claim',
        'order-sms.exactly-once',
        'rtn.finalize-partial-damage',
        'dispatch.create',
        'dispatch.update-status',
        'stores.category-sync',
        'stores.webhook-ingest',
        'stores.sync-maintenance',
        'marketing.send-claim',
        'coupons.validate-apply',
        'checkout-leads.lead-create',
        'stores.product-sync',
        'stores.product-import',
        'stores.stock-sync',
        'stores.order-ingest',
        'stores.order-push',
        'stores.order-reconcile',
        'stores.credentials',
        'stores.bridge-config-push',
        'stores.distribution-bulk',
        'smtp-settings.secret',
        'storage.external-config',
        'auth-settings.secret',
        'dispatch-cancel.evaluate',
        'dispatch-cancel.confirm',
        'tenant-backup.jobs',
        'courier.secret',
        'observability.secret',
        'pos.transfer-request',
        'accounting.gate',
        'accounting.backfill-scan',
        'stock.reconcile-scan',
        'stock.gate',
        'stock.costing-restorable',
        'payments.settlement-account',
        'inbox.webhook-ingest',
        'inbox.reaction-record',
        'tasks.timer',
        'tasks.reports',
        'warehouses.bin-manage',
        'inbox.thread-mutate',
        'courier-settlement.settings',
        'courier-settlement.cost-project',
        'media.queue-scans',
        'orders.others-read',
        'inbox.residue-ops',
        'inbox.media-retention',
        'scanner.linked-return-candidates',
        'inventory.managed-ledger',
        'media.queue-processor',
        'tracking.outbox-relay',
        'courier-manager.secret-accounts',
        'marketing.allocation',
        'stores.sync-processor-reads',
        'courier-manager.webhook-consumer',
        'marketing.oauth-secret',
        'marketing.webhook-secret',
        'gateways.pgw-claim',
        'tracking.dispatcher',
        'tracking.eligibility-gate',
        'pos.customer-lookup-create',
        'business-analytics.rollup-coverage',
        'gateways.credential-merge',
        'tracking.settings-read',
        'marketing.connection-secret',
        'size-charts.product-resolution',
        'system-settings.secret-presence',
        'system-settings.secret-write',
        'hr-shifts.rotation-resolution',
        'hr-leave.balances-calendar',
        'system-settings.tracking-destination-secret',
        'hr-attendance.daily-overview',
        'courier-manager.legacy-credential-secret',
        'hr-attendance.report',
        'storage.config-presence',
        'hr-attendance.history',
        'courier-manager.webhook-status-presence',
        'customers.order-money-summary',
        'gateways.payment-form-presence',
        'notifications.send-log',
        'attendance-devices.credential-presence',
        'hr-attendance.settings-mode',
        'attendance-devices.sync-status-presence',
        'hr-attendance.day-state',
        'attendance-devices.device-existence-presence',
        'employees.attendance-method-gate',
        'inbox.disconnect-presence',
        'employees.employee-existence',
        'feed.regenerate-token-presence',
        'hr-shifts.employee-existence',
        'feed.update-config-presence',
        'hr-shifts.preset-assignment-gate',
        'feed.create-config-presence',
        'hr-schedule.employee-existence',
        'gateways.bank-gateway-presence',
        'hr-ledgers.employee-existence',
        'marketing.remove-connection-presence',
        'job-postings.department-designation-existence',
        'auth.verify-email-token-presence',
        'hr-leave.overlap-gate',
        'inbox.link-connection-presence',
        'employees.default-preset-resolution',
        'inbox.connect-intent-presence',
        'job-postings.unique-slug-probe',
        'inbox.internal-start-connection-presence',
        'attributes.add-value-existence',
        'marketing.disconnect-connection-presence',
        'gateways.public-list-presence',
        'attributes.create-name-existence',
        'attributes.update-existence',
        'smtp-settings.public-presence',
        'inbox.list-channels-presence',
        'brands.slug-existence',
      ].map((key) => ({
        event: 'drizzle.closure_flag',
        key,
        enabled: false,
        source: 'default-off',
        cohort: 'all',
        masterEnabled: true,
        nodeEnv: 'development',
      })),
    );
  });

  describe('registry dependencies and validation', () => {
    const registry: Record<string, ClosureDefinition> = {
      'orders.reads': {
        owner: 'test',
        description: 'base',
        expiry: 'L3',
      },
      'orders.writes': {
        owner: 'test',
        description: 'depends on reads',
        requires: ['orders.reads'],
        expiry: 'L3',
      },
    };
    const writes = 'orders.writes' as ClosureKey;
    const reads = 'orders.reads' as ClosureKey;

    it('requires dependency must be enabled too', () => {
      const onlyWrites = makeService(
        { ...ON, DRIZZLE_CLOSURES: 'orders.writes' },
        { registry },
      );
      expect(onlyWrites.service.isClosureEnabled(writes)).toBe(false);

      const both = makeService(
        { ...ON, DRIZZLE_CLOSURES: 'orders.reads,orders.writes' },
        { registry },
      );
      expect(both.service.isClosureEnabled(reads)).toBe(true);
      expect(both.service.isClosureEnabled(writes)).toBe(true);
    });

    it('rejects a malformed closure key', () => {
      expect(() =>
        makeService(
          {},
          {
            registry: {
              DepartmentsReads: {
                owner: 't',
                description: 'd',
                expiry: 'L3',
              },
            },
          },
        ),
      ).toThrow(/Invalid closure key/);
    });

    it('rejects requires pointing at an unregistered closure', () => {
      expect(() =>
        makeService(
          {},
          {
            registry: {
              'a.b': {
                owner: 't',
                description: 'd',
                requires: ['c.d'],
                expiry: 'L3',
              },
            },
          },
        ),
      ).toThrow(/unregistered closure/);
    });

    it('rejects a requires cycle', () => {
      expect(() =>
        makeService(
          {},
          {
            registry: {
              'a.b': {
                owner: 't',
                description: 'd',
                requires: ['c.d'],
                expiry: 'L3',
              },
              'c.d': {
                owner: 't',
                description: 'd',
                requires: ['a.b'],
                expiry: 'L3',
              },
            },
          },
        ),
      ).toThrow(/requires-cycle/);
    });
  });

  it('derives env names mechanically from the key', () => {
    expect(closureOverrideEnvName('departments.reads')).toBe(
      'DRIZZLE_CLOSURE_DEPARTMENTS_READS',
    );
    expect(closureCohortEnvName('departments.reads')).toBe(
      'DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS',
    );
  });
});
