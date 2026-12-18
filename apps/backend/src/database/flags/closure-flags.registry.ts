/**
 * Closure-flag registry (PLAN-v3 §9.8, DEC-28 build-if-absent).
 *
 * One flag per conversion unit — the tx/call closure (§3.6/§8.5), never
 * per-file or per-query: a flag that can split a closure can split a tx
 * span. Tenant-cohort rollout is a targeting dimension on the closure
 * flag (env allowlist, see closure-flags.service.ts), not separate flags.
 *
 * This is deliberately NOT the plan-entitlement system
 * (packages/feature-flags + TenantFeatureFlagsService): entitlement keys
 * are customer-visible billing semantics and must never couple to ORM
 * rollout state (T1-INVENTORIES.md §1).
 *
 * Adding a closure = one entry here + its two env pass-throughs
 * (DRIZZLE_CLOSURE_<KEY> and DRIZZLE_CLOSURE_<KEY>_TENANTS) in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json, in the same change
 * (change-completeness rule). Deleting a closure's Prisma path (L3)
 * removes its entry, its flag check and its env pass-throughs together —
 * a flag check whose fallback no longer exists is a deletion defect.
 */
export interface ClosureDefinition {
  /** Named owner of the flip decision (§9.8 flag ownership). */
  owner: string;
  /** Conversion packet that owns this closure, once cut (§8.5). */
  packetId?: string;
  /** What the closure covers; reads/writes split only at closure grain. */
  description: string;
  /**
   * Closures that must also be enabled (same tenant) for this one to
   * take effect (§9.8 dependencies: module B flag requires A).
   */
  requires?: readonly string[];
  /** Expiry: tied to L3 Prisma-path deletion for this closure (§8.1). */
  expiry: string;
}

/**
 * Known closures. Keys are `<module>.<closure>` lower-case dot paths;
 * the env override name derives mechanically (departments.reads ->
 * DRIZZLE_CLOSURE_DEPARTMENTS_READS). Unknown keys never enable
 * anything: throw in dev/test, warn + fail-to-Prisma in production.
 */
export const CLOSURE_REGISTRY = {
  'departments.reads': {
    owner: 'drizzle-migration',
    description:
      'Departments module read closures served by Drizzle instead of Prisma (T1 pilot read closure).',
    expiry: 'Remove with the departments Prisma read path at L3.',
  },
  'categories.reads': {
    owner: 'drizzle-migration',
    description:
      'Categories module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the categories Prisma read path at L3.',
  },
  'reviews.reads': {
    owner: 'drizzle-migration',
    description:
      'Reviews module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the reviews Prisma read path at L3.',
  },
  'designations.reads': {
    owner: 'drizzle-migration',
    description:
      'Designations module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the designations Prisma read path at L3.',
  },
  'settings.writes': {
    owner: 'drizzle-migration',
    description:
      'Settings module write closures (updateDisplay + packet21-D preference upserts) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the settings Prisma write path at L3.',
  },
  'attributes.reads': {
    owner: 'drizzle-migration',
    description:
      'Attributes module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the attributes Prisma read path at L3.',
  },
  'brands.reads': {
    owner: 'drizzle-migration',
    description:
      'Brands module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the brands Prisma read path at L3.',
  },
  'warehouses.reads': {
    owner: 'drizzle-migration',
    description:
      'Warehouses module read closures (reads only, stock-adjacent) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the warehouses Prisma read path at L3.',
  },
  'employees.reads': {
    owner: 'drizzle-migration',
    description:
      'Employees module read slice served by Drizzle instead of Prisma.',
    expiry: 'Remove with the employees Prisma read path at L3.',
  },
  'suppliers.reads': {
    owner: 'drizzle-migration',
    description:
      'Suppliers module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the suppliers Prisma read path at L3.',
  },
  'shipping.reads': {
    owner: 'drizzle-migration',
    description:
      'Shipping module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the shipping Prisma read path at L3.',
  },
  'cms-pages.reads': {
    owner: 'drizzle-migration',
    description:
      'CMS pages module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the cms-pages Prisma read path at L3.',
  },
  'tags.reads': {
    owner: 'drizzle-migration',
    description:
      'Tags module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tags Prisma read path at L3.',
  },
  'size-charts.reads': {
    owner: 'drizzle-migration',
    description:
      'Size charts module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the size-charts Prisma read path at L3.',
  },
  'store-locations.reads': {
    owner: 'drizzle-migration',
    description:
      'Store locations module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the store-locations Prisma read path at L3.',
  },
  'expense-categories.reads': {
    owner: 'drizzle-migration',
    description:
      'Expense categories module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the expense-categories Prisma read path at L3.',
  },
  'coupons.reads': {
    owner: 'drizzle-migration',
    description:
      'Coupons module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the coupons Prisma read path at L3.',
  },
  'access-presets.reads': {
    owner: 'drizzle-migration',
    description:
      'Access presets module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the access-presets Prisma read path at L3.',
  },
  'job-postings.reads': {
    owner: 'drizzle-migration',
    description:
      'Job postings module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the job-postings Prisma read path at L3.',
  },
  'campaigns.reads': {
    owner: 'drizzle-migration',
    description:
      'Campaigns module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the campaigns Prisma read path at L3.',
  },
  'notifications.reads': {
    owner: 'drizzle-migration',
    description:
      'Notifications module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the notifications Prisma read path at L3.',
  },
  'activity-logs.reads': {
    owner: 'drizzle-migration',
    description:
      'Activity-logs module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the activity-logs Prisma read path at L3.',
  },
  'block-settings.reads': {
    owner: 'drizzle-migration',
    description:
      'Block-settings module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the block-settings Prisma read path at L3.',
  },
  'landing-pages.reads': {
    owner: 'drizzle-migration',
    description:
      'Landing-pages module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the landing-pages Prisma read path at L3.',
  },
  'sales-channel.reads': {
    owner: 'drizzle-migration',
    description:
      'Sales-channel module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the sales-channel Prisma read path at L3.',
  },
  'tasks.reads': {
    owner: 'drizzle-migration',
    description:
      'Tasks module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tasks Prisma read path at L3.',
  },
  'hr-leave.reads': {
    owner: 'drizzle-migration',
    description:
      'Hr-leave module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-leave Prisma read path at L3.',
  },
  'addresses.reads': {
    owner: 'drizzle-migration',
    description:
      'Addresses module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the addresses Prisma read path at L3.',
  },
  'hr-shifts.reads': {
    owner: 'drizzle-migration',
    description:
      'Hr-shifts module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-shifts Prisma read path at L3.',
  },
  'customers.reads': {
    owner: 'drizzle-migration',
    description:
      'Customers module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the customers Prisma read path at L3.',
  },
  'media.reads': {
    owner: 'drizzle-migration',
    description:
      'Media module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the media Prisma read path at L3.',
  },
  'hr-attendance.reads': {
    owner: 'drizzle-migration',
    description:
      'Hr-attendance module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-attendance Prisma read path at L3.',
  },
  'checkout-leads.reads': {
    owner: 'drizzle-migration',
    description:
      'Checkout-leads module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the checkout-leads Prisma read path at L3.',
  },
  'tracking.reads': {
    owner: 'drizzle-migration',
    description:
      'Tracking module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tracking Prisma path at L3.',
  },
  'courier-manager.reads': {
    owner: 'drizzle-migration',
    description:
      'Courier-manager module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the courier-manager Prisma path at L3.',
  },
  'products.reads': {
    owner: 'drizzle-migration',
    description:
      'Products module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the products Prisma path at L3.',
  },
  'blocked-entries.crud': {
    owner: 'drizzle-migration',
    description:
      'Blocked-entries module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the blocked-entries Prisma path at L3.',
  },
  'attendance-devices.crud': {
    owner: 'drizzle-migration',
    description:
      'Attendance-devices module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the attendance-devices Prisma path at L3.',
  },
  'stores.reads': {
    owner: 'drizzle-migration',
    description: 'Stores module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores Prisma path at L3.',
  },
  'marketing.reads': {
    owner: 'drizzle-migration',
    description:
      'Marketing module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the marketing Prisma path at L3.',
  },
  'inbox.reads': {
    owner: 'drizzle-migration',
    description: 'Inbox module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox Prisma path at L3.',
  },
  'orders.reads': {
    owner: 'drizzle-migration',
    description: 'Orders module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the orders Prisma path at L3.',
  },
  'stock.reads': {
    owner: 'drizzle-migration',
    description: 'Stock module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stock Prisma path at L3.',
  },
  'pos.reads': {
    owner: 'drizzle-migration',
    description: 'POS module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the pos Prisma path at L3.',
  },
  'accounting.reads': {
    owner: 'drizzle-migration',
    description:
      'Accounting module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the accounting Prisma path at L3.',
  },
  'payroll.reads': {
    owner: 'drizzle-migration',
    description: 'Payroll module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the payroll Prisma path at L3.',
  },
  'business-analytics.reads': {
    owner: 'drizzle-migration',
    description:
      'business-analytics module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the business-analytics Prisma path at L3.',
  },
  'dashboard.reads': {
    owner: 'drizzle-migration',
    description:
      'dashboard module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the dashboard Prisma path at L3.',
  },
  'channel-entities.reads': {
    owner: 'drizzle-migration',
    description:
      'channel-entities module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the channel-entities Prisma path at L3.',
  },
  'referrals.reads': {
    owner: 'drizzle-migration',
    description:
      'referrals module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the referrals Prisma path at L3.',
  },
  'combos.reads': {
    owner: 'drizzle-migration',
    description: 'combos module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the combos Prisma path at L3.',
  },
  'packing.reads': {
    owner: 'drizzle-migration',
    description: 'packing module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the packing Prisma path at L3.',
  },
  'scanner.reads': {
    owner: 'drizzle-migration',
    description: 'scanner module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the scanner Prisma path at L3.',
  },
  'search.reads': {
    owner: 'drizzle-migration',
    description: 'search module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the search Prisma path at L3.',
  },
  'analytics.reads': {
    owner: 'drizzle-migration',
    description:
      'analytics module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the analytics Prisma path at L3.',
  },
  'security-dashboard.reads': {
    owner: 'drizzle-migration',
    description:
      'security-dashboard module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the security-dashboard Prisma path at L3.',
  },
  'import.reads': {
    owner: 'drizzle-migration',
    description: 'import module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the import Prisma path at L3.',
  },
  'rtn.reads': {
    owner: 'drizzle-migration',
    description: 'rtn module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the rtn Prisma path at L3.',
  },
  'system-settings.reads': {
    owner: 'drizzle-migration',
    description:
      'system-settings module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the system-settings Prisma path at L3.',
  },
  'entitlements.reads': {
    owner: 'drizzle-migration',
    description:
      'entitlements module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the entitlements Prisma path at L3.',
  },
  'job-applications.reads': {
    owner: 'drizzle-migration',
    description:
      'job-applications module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the job-applications Prisma path at L3.',
  },
  'hr-self-service.reads': {
    owner: 'drizzle-migration',
    description:
      'hr-self-service module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-self-service Prisma path at L3.',
  },
  'delivery-areas.reads': {
    owner: 'drizzle-migration',
    description:
      'delivery-areas module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the delivery-areas Prisma path at L3.',
  },
  'feed.reads': {
    owner: 'drizzle-migration',
    description: 'feed module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the feed Prisma path at L3.',
  },
  'dispatch.reads': {
    owner: 'drizzle-migration',
    description:
      'dispatch module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the dispatch Prisma path at L3.',
  },
  'order-sms.reads': {
    owner: 'drizzle-migration',
    description:
      'order-sms module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the order-sms Prisma path at L3.',
  },
  'hr-schedule.reads': {
    owner: 'drizzle-migration',
    description:
      'hr-schedule module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-schedule Prisma path at L3.',
  },
  'backup.reads': {
    owner: 'drizzle-migration',
    description: 'backup module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the backup Prisma path at L3.',
  },
  'users.reads': {
    owner: 'drizzle-migration',
    description: 'users module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the users Prisma path at L3.',
  },
  'feature-flags.reads': {
    owner: 'drizzle-migration',
    description:
      'feature-flags module closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the feature-flags Prisma path at L3.',
  },
  'expenses.reads': {
    owner: 'drizzle-migration',
    description:
      'expenses module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the expenses Prisma path at L3.',
  },
  'discounts.reads': {
    owner: 'drizzle-migration',
    description:
      'discounts module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the discounts Prisma path at L3.',
  },
  'gateways.reads': {
    owner: 'drizzle-migration',
    description:
      'gateways module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the gateways Prisma path at L3.',
  },
  'inventory.reads': {
    owner: 'drizzle-migration',
    description:
      'inventory module read closures (packet15-G, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inventory Prisma read path at L3.',
  },
  'purchases.reads': {
    owner: 'drizzle-migration',
    description:
      'purchases module read closures (packet15-G, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the purchases Prisma read path at L3.',
  },
  'returns.reads': {
    owner: 'drizzle-migration',
    description:
      'returns module read closures (packet15-G, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the returns Prisma read path at L3.',
  },
  'courier-settlement.reads': {
    owner: 'drizzle-migration',
    description:
      'courier-settlement module read closures (packet15-F, reads only; settlement writes/money posting excluded) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the courier-settlement Prisma read path at L3.',
  },
  'commissions.reads': {
    owner: 'drizzle-migration',
    description:
      'commissions module read closures (packet15-F, reads only; engine crediting/reversals excluded) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the commissions Prisma read path at L3.',
  },
  'pos-analytics.reads': {
    owner: 'drizzle-migration',
    description:
      'pos-analytics module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the pos-analytics Prisma read path at L3.',
  },
  'shipment.reads': {
    owner: 'drizzle-migration',
    description:
      'shipment module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the shipment Prisma read path at L3.',
  },
  'accounts.reads': {
    owner: 'drizzle-migration',
    description:
      'accounts module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the accounts Prisma read path at L3.',
  },
  'security.reads': {
    owner: 'drizzle-migration',
    description:
      'security module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the security Prisma read path at L3.',
  },
  'cod-mismatch.reads': {
    owner: 'drizzle-migration',
    description:
      'cod-mismatch module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the cod-mismatch Prisma read path at L3.',
  },
  'opening-balances.reads': {
    owner: 'drizzle-migration',
    description:
      'opening-balances module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the opening-balances Prisma read path at L3.',
  },
  'payments.reads': {
    owner: 'drizzle-migration',
    description:
      'payments module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the payments Prisma read path at L3.',
  },
  'customer-credit.reads': {
    owner: 'drizzle-migration',
    description:
      'customer-credit module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the customer-credit Prisma read path at L3.',
  },
  'financial-periods.reads': {
    owner: 'drizzle-migration',
    description:
      'financial-periods module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the financial-periods Prisma read path at L3.',
  },
  'reconciliation.reads': {
    owner: 'drizzle-migration',
    description:
      'reconciliation module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the reconciliation Prisma read path at L3.',
  },
  'refunds.reads': {
    owner: 'drizzle-migration',
    description:
      'refunds module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the refunds Prisma read path at L3.',
  },
  'exchange.reads': {
    owner: 'drizzle-migration',
    description:
      'exchange module reads closures (packet16, reads only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the exchange Prisma read path at L3.',
  },
  'tasks.writes': {
    owner: 'drizzle-migration',
    description:
      'tasks module writes closures (packet16, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tasks Prisma write path at L3.',
  },
  'tags.writes': {
    owner: 'drizzle-migration',
    description:
      'tags module writes closures (packet16, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tags Prisma write path at L3.',
  },
  'designations.writes': {
    owner: 'drizzle-migration',
    description:
      'designations module writes closures (packet16, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the designations Prisma write path at L3.',
  },
  'expense-categories.writes': {
    owner: 'drizzle-migration',
    description:
      'expense-categories module writes closures (packet16, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the expense-categories Prisma write path at L3.',
  },
  'size-charts.writes': {
    owner: 'drizzle-migration',
    description:
      'size-charts module writes closures (packet16, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the size-charts Prisma write path at L3.',
  },
  'categories.writes': {
    owner: 'drizzle-migration',
    description:
      'categories module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the categories Prisma write path at L3.',
  },
  'brands.writes': {
    owner: 'drizzle-migration',
    description:
      'brands module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the brands Prisma write path at L3.',
  },
  'attributes.writes': {
    owner: 'drizzle-migration',
    description:
      'attributes module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the attributes Prisma write path at L3.',
  },
  'suppliers.writes': {
    owner: 'drizzle-migration',
    description:
      'suppliers module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the suppliers Prisma write path at L3.',
  },
  'reviews.writes': {
    owner: 'drizzle-migration',
    description:
      'reviews module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the reviews Prisma write path at L3.',
  },
  'shipping.writes': {
    owner: 'drizzle-migration',
    description:
      'shipping module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the shipping Prisma write path at L3.',
  },
  'store-locations.writes': {
    owner: 'drizzle-migration',
    description:
      'store-locations module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the store-locations Prisma write path at L3.',
  },
  'cms-pages.writes': {
    owner: 'drizzle-migration',
    description:
      'cms-pages module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the cms-pages Prisma write path at L3.',
  },
  'job-postings.writes': {
    owner: 'drizzle-migration',
    description:
      'job-postings module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the job-postings Prisma write path at L3.',
  },
  'access-presets.writes': {
    owner: 'drizzle-migration',
    description:
      'access-presets module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the access-presets Prisma write path at L3.',
  },
  'hr-leave.writes': {
    owner: 'drizzle-migration',
    description:
      'hr-leave module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-leave Prisma write path at L3.',
  },
  'hr-shifts.writes': {
    owner: 'drizzle-migration',
    description:
      'hr-shifts module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-shifts Prisma write path at L3.',
  },
  'hr-schedule.writes': {
    owner: 'drizzle-migration',
    description:
      'hr-schedule module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-schedule Prisma write path at L3.',
  },
  'addresses.writes': {
    owner: 'drizzle-migration',
    description:
      'addresses module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the addresses Prisma write path at L3.',
  },
  'media.writes': {
    owner: 'drizzle-migration',
    description:
      'media module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the media Prisma write path at L3.',
  },
  'notifications.writes': {
    owner: 'drizzle-migration',
    description:
      'notifications module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the notifications Prisma write path at L3.',
  },
  'block-settings.writes': {
    owner: 'drizzle-migration',
    description:
      'block-settings module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the block-settings Prisma write path at L3.',
  },
  'landing-pages.writes': {
    owner: 'drizzle-migration',
    description:
      'landing-pages module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the landing-pages Prisma write path at L3.',
  },
  'campaigns.writes': {
    owner: 'drizzle-migration',
    description:
      'campaigns module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the campaigns Prisma write path at L3.',
  },
  'combos.writes': {
    owner: 'drizzle-migration',
    description:
      'combos module writes closures (packet17, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the combos Prisma write path at L3.',
  },
  'departments.writes': {
    owner: 'drizzle-migration',
    description:
      'departments module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the departments Prisma write path at L3.',
  },
  'warehouses.writes': {
    owner: 'drizzle-migration',
    description:
      'warehouses module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the warehouses Prisma write path at L3.',
  },
  'coupons.writes': {
    owner: 'drizzle-migration',
    description:
      'coupons module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the coupons Prisma write path at L3.',
  },
  'discounts.writes': {
    owner: 'drizzle-migration',
    description:
      'discounts module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the discounts Prisma write path at L3.',
  },
  'expenses.writes': {
    owner: 'drizzle-migration',
    description:
      'expenses module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the expenses Prisma write path at L3.',
  },
  'financial-periods.writes': {
    owner: 'drizzle-migration',
    description:
      'financial-periods module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the financial-periods Prisma write path at L3.',
  },
  'cod-mismatch.writes': {
    owner: 'drizzle-migration',
    description:
      'cod-mismatch module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the cod-mismatch Prisma write path at L3.',
  },
  'customers.writes': {
    owner: 'drizzle-migration',
    description:
      'customers module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the customers Prisma write path at L3.',
  },
  'checkout-leads.writes': {
    owner: 'drizzle-migration',
    description:
      'checkout-leads module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the checkout-leads Prisma write path at L3.',
  },
  'job-applications.writes': {
    owner: 'drizzle-migration',
    description:
      'job-applications module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the job-applications Prisma write path at L3.',
  },
  'hr-attendance.writes': {
    owner: 'drizzle-migration',
    description:
      'hr-attendance module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-attendance Prisma write path at L3.',
  },
  'products.writes': {
    owner: 'drizzle-migration',
    description:
      'products module writes closures (packet18+19, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the products Prisma write path at L3.',
  },
  'referrals.writes': {
    owner: 'drizzle-migration',
    description:
      'referrals module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the referrals Prisma write path at L3.',
  },
  'channel-entities.writes': {
    owner: 'drizzle-migration',
    description:
      'channel-entities module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the channel-entities Prisma write path at L3.',
  },
  'sales-channel.writes': {
    owner: 'drizzle-migration',
    description:
      'sales-channel module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the sales-channel Prisma write path at L3.',
  },
  'packing.writes': {
    owner: 'drizzle-migration',
    description:
      'packing module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the packing Prisma write path at L3.',
  },
  'dispatch.writes': {
    owner: 'drizzle-migration',
    description:
      'dispatch module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the dispatch Prisma write path at L3.',
  },
  'tracking.writes': {
    owner: 'drizzle-migration',
    description:
      'tracking module writes closures (packet18, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tracking Prisma write path at L3.',
  },
  'stores.writes': {
    owner: 'drizzle-migration',
    description:
      'stores module writes closures (packet19, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores Prisma write path at L3.',
  },
  'marketing.writes': {
    owner: 'drizzle-migration',
    description:
      'marketing module writes closures (packet19, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the marketing Prisma write path at L3.',
  },
  'inbox.writes': {
    owner: 'drizzle-migration',
    description:
      'inbox module writes closures (packet19, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox Prisma write path at L3.',
  },
  'employees.writes': {
    owner: 'drizzle-migration',
    description:
      'employees module writes closures (packet19, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the employees Prisma write path at L3.',
  },
  'courier-settlement.writes': {
    owner: 'drizzle-migration',
    description:
      'courier-settlement module writes closures (packet19, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the courier-settlement Prisma write path at L3.',
  },
  'courier-manager.writes': {
    owner: 'drizzle-migration',
    description:
      'courier-manager module writes closures (packet19, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the courier-manager Prisma write path at L3.',
  },
  'orders.writes': {
    owner: 'drizzle-migration',
    description:
      'orders module writes closures (packet19, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the orders Prisma write path at L3.',
  },
  'gateways.writes': {
    owner: 'drizzle-migration',
    description:
      'gateways module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the gateways Prisma write path at L3.',
  },
  'accounts.writes': {
    owner: 'drizzle-migration',
    description:
      'accounts module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the accounts Prisma write path at L3.',
  },
  'feed.writes': {
    owner: 'drizzle-migration',
    description:
      'feed module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the feed Prisma write path at L3.',
  },
  'backup.writes': {
    owner: 'drizzle-migration',
    description:
      'backup module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the backup Prisma write path at L3.',
  },
  'order-sms.writes': {
    owner: 'drizzle-migration',
    description:
      'order-sms module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the order-sms Prisma write path at L3.',
  },
  'activity-logs.writes': {
    owner: 'drizzle-migration',
    description:
      'activity-logs module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the activity-logs Prisma write path at L3.',
  },
  'security.writes': {
    owner: 'drizzle-migration',
    description:
      'security module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the security Prisma write path at L3.',
  },
  'entitlements.writes': {
    owner: 'drizzle-migration',
    description:
      'entitlements module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the entitlements Prisma write path at L3.',
  },
  'payroll.writes': {
    owner: 'drizzle-migration',
    description:
      'payroll module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the payroll Prisma write path at L3.',
  },
  'commissions.writes': {
    owner: 'drizzle-migration',
    description:
      'commissions module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the commissions Prisma write path at L3.',
  },
  'returns.writes': {
    owner: 'drizzle-migration',
    description:
      'returns module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the returns Prisma write path at L3.',
  },
  'refunds.writes': {
    owner: 'drizzle-migration',
    description:
      'refunds module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the refunds Prisma write path at L3.',
  },
  'reconciliation.writes': {
    owner: 'drizzle-migration',
    description:
      'reconciliation module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the reconciliation Prisma write path at L3.',
  },
  'purchases.writes': {
    owner: 'drizzle-migration',
    description:
      'purchases module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the purchases Prisma write path at L3.',
  },
  'inventory.writes': {
    owner: 'drizzle-migration',
    description:
      'inventory module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inventory Prisma write path at L3.',
  },
  'shipment.writes': {
    owner: 'drizzle-migration',
    description:
      'shipment module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the shipment Prisma write path at L3.',
  },
  'system-settings.writes': {
    owner: 'drizzle-migration',
    description:
      'system-settings module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the system-settings Prisma write path at L3.',
  },
  'business-analytics.writes': {
    owner: 'drizzle-migration',
    description:
      'business-analytics module writes closures (packet20, writes only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the business-analytics Prisma write path at L3.',
  },
  'cache-purge.writes': {
    owner: 'drizzle-migration',
    description:
      'cache-purge module writes closure (packet21-D cache_version bump only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the cache-purge Prisma write path at L3.',
  },
  'opening-balances.set-balance': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'opening-balances set-balance money closure (packet22, exact-money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the opening-balances Prisma set-balance path at L3.',
  },
  'customer-credit.grant-spend': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'customer-credit grant-spend money closure (packet22, exact-money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the customer-credit Prisma grant/apply path at L3.',
  },
  'payments.create-verify': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'payments create-verify money closure (packet22, exact-money) served by Drizzle instead of Prisma.',
    requires: ['customer-credit.grant-spend'],
    expiry: 'Remove with the payments Prisma create/verify path at L3.',
  },
  'refunds.create-approve': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'Refunds create/approve/complete money closure (packet22) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the refunds Prisma money path at L3.',
  },
  'accounting.journal-posting': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'Accounting journal-posting money closure (packet22: createEntry/deleteEntry + payment-journal posters) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the accounting Prisma journal path at L3.',
  },
  'payroll.generate-pay': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'payroll generate-pay money closure (packet22, exact-money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the payroll Prisma generate path at L3.',
  },
  'payroll.salary-structure': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'payroll salary-structure money closure (packet22, exact-money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the payroll Prisma salary-structure path at L3.',
  },
  'payroll.payment': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'payroll payment money closure (packet22, exact-money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the payroll Prisma payment path at L3.',
  },
  'payroll.ledger': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'payroll ledger money closure (packet22, exact-money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the payroll Prisma ledger path at L3.',
  },
  'payroll.finalize': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'payroll finalize money closure (packet22, exact-money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the payroll Prisma finalize path at L3.',
  },
  'commissions.engine': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'commissions engine money closures (packet22, recordTransition/qualify/reconcile + legacy earning/reversal create; deleteRule pinned) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the commissions Prisma engine path at L3.',
  },
  'purchases.create': {
    owner: 'drizzle-migration',
    packetId: 'packet22',
    description:
      'purchases money closure (packet22, create + items-bearing update totals, counter mint; GRN stock legs pinned) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the purchases Prisma create path at L3.',
  },
  'stock.managed-operate': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'stock.managed-operate harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stock.managed-operate Prisma path at L3.',
  },
  'stock.physical-operate': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'stock.physical-operate harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stock.physical-operate Prisma path at L3.',
  },
  'stock.physical-bulk-adjust': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'stock.physical-bulk-adjust harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stock.physical-bulk-adjust Prisma path at L3.',
  },
  'stock.physical-reservation': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'stock.physical-reservation harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stock.physical-reservation Prisma path at L3.',
  },
  'stock.costing-fifo': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'stock.costing-fifo harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stock.costing-fifo Prisma path at L3.',
  },
  'inventory.adjust': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'inventory.adjust harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inventory.adjust Prisma path at L3.',
  },
  'inventory.transfer': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'inventory.transfer harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inventory.transfer Prisma path at L3.',
  },
  'inventory.physical-adjust': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'inventory.physical-adjust harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inventory.physical-adjust Prisma path at L3.',
  },
  'orders.update': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'orders.update harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the orders.update Prisma path at L3.',
  },
  'orders.status-transition': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'orders.status-transition harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the orders.status-transition Prisma path at L3.',
  },
  'pos.session-open': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'pos.session-open harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the pos.session-open Prisma path at L3.',
  },
  'pos.session-close': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'pos.session-close harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the pos.session-close Prisma path at L3.',
  },
  'courier-settlement.adjustments': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'courier-settlement.adjustments harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    requires: ['accounting.journal-posting'],
    expiry: 'Remove with the courier-settlement.adjustments Prisma path at L3.',
  },
  'courier-settlement.finalize': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'courier-settlement.finalize harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    requires: ['accounting.journal-posting'],
    expiry: 'Remove with the courier-settlement.finalize Prisma path at L3.',
  },
  'courier-settlement.accounting-posting': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'courier-settlement.accounting-posting harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    requires: ['accounting.journal-posting'],
    expiry:
      'Remove with the courier-settlement.accounting-posting Prisma path at L3.',
  },
  'returns.create-adjust': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'returns.create-adjust harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the returns.create-adjust Prisma path at L3.',
  },
  'returns.courier-upsert': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'returns.courier-upsert harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the returns.courier-upsert Prisma path at L3.',
  },
  'exchange.display-id': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'exchange.display-id harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the exchange.display-id Prisma path at L3.',
  },
  'reconciliation.run-claim': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'reconciliation.run-claim harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the reconciliation.run-claim Prisma path at L3.',
  },
  'purchases.short-close': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'purchases.short-close harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the purchases.short-close Prisma path at L3.',
  },
  'purchases.cancel': {
    owner: 'drizzle-migration',
    packetId: 'packet23',
    description:
      'purchases.cancel harder stock/orders closure (packet23, exact-money where money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the purchases.cancel Prisma path at L3.',
  },
  'purchases.grn': {
    owner: 'drizzle-migration',
    packetId: 'packet24',
    description:
      'purchases.grn exactly-once owning closure (packet24, whole-tx, exact-money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the purchases.grn Prisma path at L3.',
  },
  'pos.sale-create': {
    owner: 'drizzle-migration',
    packetId: 'packet24',
    description:
      'pos.sale-create exactly-once owning closure (packet24, whole-tx, exact-money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the pos.sale-create Prisma path at L3.',
  },
  'courier-settlement.import-commit': {
    owner: 'drizzle-migration',
    packetId: 'packet24',
    description:
      'courier-settlement.import-commit exactly-once owning closure (packet24, whole-tx, exact-money) served by Drizzle instead of Prisma.',
    requires: ['customer-credit.grant-spend', 'courier-settlement.writes'],
    expiry:
      'Remove with the courier-settlement.import-commit Prisma path at L3.',
  },
  'refunds.create-target-status': {
    owner: 'drizzle-migration',
    packetId: 'packet24',
    description:
      'refunds.create-target-status exactly-once owning closure (packet24, whole-tx, exact-money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the refunds.create-target-status Prisma path at L3.',
  },
  'discounts.evaluate': {
    owner: 'drizzle-migration',
    packetId: 'packet25',
    description:
      'discounts.evaluate SQL InTx leaf (packet25 standalone + caller-tx leaf, tenant-predicated cap lock; packet26 exact-money bignumber engine, string amounts InTx, rounding-once HALF_UP — pinned standalone divergence 50% of 4.27 -> 2.14 vs Prisma float 2.13) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the discounts.evaluate Prisma path at L3.',
  },
  'tracking.capture': {
    owner: 'drizzle-migration',
    packetId: 'packet25',
    description:
      'tracking.capture SQL InTx leaf (packet25, capture standalone + caller-tx exactly-once eventId ledger) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tracking.capture Prisma path at L3.',
  },
  'orders.create': {
    owner: 'drizzle-migration',
    packetId: 'packet26',
    description:
      'orders.create exactly-once owning closure (packet26, whole-tx, exact-money, tenant-predicated coupon lock, savepoint shortfall/OrderPlaced legs) served by Drizzle instead of Prisma.',
    requires: ['discounts.evaluate', 'tracking.capture'],
    expiry: 'Remove with the orders.create Prisma path at L3.',
  },
  'hr.reads': {
    owner: 'drizzle-migration',
    packetId: 'packet27',
    description:
      'hr.reads HrService.getOverview 16 read legs in one read-only withTenant tx (packet27, exact ::text netPay sums) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr.reads Prisma path at L3.',
  },
  'settings.reads': {
    owner: 'drizzle-migration',
    packetId: 'packet27',
    description:
      'settings.reads getSettings whole closure incl. create-if-missing (packet27, ON CONFLICT hardening, coded P2002/P2003) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the settings.reads Prisma path at L3.',
  },
  'cache-purge.reads': {
    owner: 'drizzle-migration',
    packetId: 'packet27',
    description:
      'cache-purge.reads allowlisted non-secret key reads (packet27) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the cache-purge.reads Prisma path at L3.',
  },
  'stores.sync-exactly-once': {
    owner: 'drizzle-migration',
    packetId: 'packet27',
    description:
      'stores.sync-exactly-once sync-run/webhook-failure/retry ledger whole-method closures (packet27, atomic deliveryKey upsert tenant-guarded, context-less legs stay Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.sync-exactly-once Prisma path at L3.',
  },
  'orders.cancel-return-stock': {
    owner: 'drizzle-migration',
    packetId: 'packet28',
    description:
      'orders.cancel-return-stock restoreForOrder SQL leaf + trash/dispatch-cancel/heal whole-tx owning closures (packet28, order-row lock + conditional flag/reservation claims exactly-once, context-less legs stay Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the orders.cancel-return-stock Prisma path at L3.',
  },
  'security-dashboard.aggregator': {
    owner: 'drizzle-migration',
    packetId: 'packet28',
    description:
      'security-dashboard aggregator recalc/cleanup whole methods (packet28, atomic delete+reinsert, bound-parameter raw, tenant-predicated batches) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the security-dashboard.aggregator Prisma path at L3.',
  },
  'cod-mismatch.recompute': {
    owner: 'drizzle-migration',
    packetId: 'packet28',
    description:
      'cod-mismatch recompute whole-method (packet28, exact bignumber due, one tx, order row lock) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the cod-mismatch.recompute Prisma path at L3.',
  },
  'channel-entities.day-close': {
    owner: 'drizzle-migration',
    packetId: 'packet28',
    description:
      'channel-entities dayClose whole closure (packet28, exact SQL-numeric expectedBalance, one tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the channel-entities.day-close Prisma path at L3.',
  },
  'commissions.delete-rule': {
    owner: 'drizzle-migration',
    packetId: 'packet28',
    description:
      'commissions legacy deleteRule whole closure (packet28, guard+delete one tx, FK cascade earnings) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the commissions.delete-rule Prisma path at L3.',
  },
  'combos.stock-guard': {
    owner: 'drizzle-migration',
    packetId: 'packet28',
    description:
      'combos validateComboItems stock guard (packet28, one read-only tx, advisory) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the combos.stock-guard Prisma path at L3.',
  },
  'import.ensure-statuses': {
    owner: 'drizzle-migration',
    packetId: 'packet28',
    description:
      'import ensureStatuses config leg (packet28, one tx, ON CONFLICT hardening) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the import.ensure-statuses Prisma path at L3.',
  },
  'provisioning.tenant-bootstrap': {
    owner: 'drizzle-migration',
    packetId: 'packet28',
    description:
      'provisioning.tenant-bootstrap exactly-once whole-op closure (packet28, bootstrap+rollback advisory-locked single tx, owner-reset read, secret legs never selected, CMS template leg pinned Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the provisioning.tenant-bootstrap Prisma path at L3.',
  },
  'inbox.claim-outbox': {
    owner: 'drizzle-migration',
    packetId: 'packet28',
    description:
      'inbox.claim-outbox atomic QUEUED claim + owner-fenced send ledger legs (packet28, Go-compatible metadata.send stamp, no external call in tx, secret/window/provider legs stay Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox.claim-outbox Prisma path at L3.',
  },
  'exchange.create': {
    owner: 'drizzle-migration',
    packetId: 'packet28',
    description:
      'exchange.create createFromOrder exactly-once owning closure (packet28, whole-tx settlement+reserve/verify+return leg, exact bignumber, original row FOR UPDATE) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the exchange.create Prisma path at L3.',
  },
  'checkout-leads.convert': {
    owner: 'drizzle-migration',
    packetId: 'packet28',
    description:
      'checkout-leads.convert convertToOrder exactly-once owning closure (packet28, whole-tx claim-first lead conversion, exact bignumber, savepoint offline Purchase capture) served by Drizzle instead of Prisma.',
    requires: ['tracking.capture'],
    expiry: 'Remove with the checkout-leads.convert Prisma path at L3.',
  },
  'refunds.cancel-too': {
    owner: 'drizzle-migration',
    packetId: 'packet29',
    description:
      'refunds cancelToo exactly-once owning closure (packet29, dispatch apply twin + restore leaf whole tx, exact bignumber) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the refunds.cancel-too Prisma path at L3.',
  },
  'import.product-group': {
    owner: 'drizzle-migration',
    packetId: 'packet29',
    description:
      'import product-group exactly-once owning closure (packet29, advisory lock + ON CONFLICT claims whole tx, exact bignumber) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the import.product-group Prisma path at L3.',
  },
  'import.order-create': {
    owner: 'drizzle-migration',
    packetId: 'packet29',
    description:
      'import order-create exactly-once owning closure (packet29, order+items ON CONFLICT displayId whole tx, exact bignumber) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the import.order-create Prisma path at L3.',
  },
  'rtn.create': {
    owner: 'drizzle-migration',
    packetId: 'packet29',
    description:
      'rtn createFromPartialOrder exactly-once owning closure (packet29, order FOR UPDATE whole tx, exact bignumber) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the rtn.create Prisma path at L3.',
  },
  'rtn.finalize-full-return': {
    owner: 'drizzle-migration',
    packetId: 'packet29',
    description:
      'rtn finalize full-return exactly-once owning closure (packet29, conditional dispatch claim + restore leaf whole tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the rtn.finalize-full-return Prisma path at L3.',
  },
  'media.ingest-sync': {
    owner: 'drizzle-migration',
    packetId: 'packet29',
    description:
      'media ingest-sync exactly-once closure (packet29, advisory-locked hash/sourceUrl dedupe + attachment set tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the media.ingest-sync Prisma path at L3.',
  },
  'campaigns.send-claim': {
    owner: 'drizzle-migration',
    packetId: 'packet29',
    description:
      'campaigns send-claim exactly-once closure (packet29, conditional draft/scheduled to sending claim, finalize conditional) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the campaigns.send-claim Prisma path at L3.',
  },
  'order-sms.exactly-once': {
    owner: 'drizzle-migration',
    packetId: 'packet29',
    description:
      'order-sms exactly-once closure (packet29, dedupe ON CONFLICT + conditional settle, exact money format) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the order-sms.exactly-once Prisma path at L3.',
  },
  'rtn.finalize-partial-damage': {
    owner: 'drizzle-migration',
    packetId: 'packet30',
    description:
      'rtn partial/damage finalize exactly-once owning closure (packet30, stock leaf + conditional dispatch claim whole tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the rtn.finalize-partial-damage Prisma path at L3.',
  },
  'dispatch.create': {
    owner: 'drizzle-migration',
    packetId: 'packet30',
    description:
      'dispatch create exactly-once owning closure (packet30, advisory lock + duplicate check whole tx, exact money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the dispatch.create Prisma path at L3.',
  },
  'dispatch.update-status': {
    owner: 'drizzle-migration',
    packetId: 'packet30',
    description:
      'dispatch updateStatus exactly-once owning closure (packet30, conditional claim + stock leaves whole tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the dispatch.update-status Prisma path at L3.',
  },
  'stores.category-sync': {
    owner: 'drizzle-migration',
    packetId: 'packet30',
    description:
      'stores category-sync closure (packet30, recursive CTE chain + mapping ON CONFLICT, provider outside tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.category-sync Prisma path at L3.',
  },
  'stores.webhook-ingest': {
    owner: 'drizzle-migration',
    packetId: 'packet30',
    description:
      'stores webhook-ingest closure (packet30, delivery dedupe claim ON CONFLICT, secrets never selected) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.webhook-ingest Prisma path at L3.',
  },
  'stores.sync-maintenance': {
    owner: 'drizzle-migration',
    packetId: 'packet30',
    description:
      'stores sync-maintenance closure (packet30, retention purge batches + notify/queue reads) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.sync-maintenance Prisma path at L3.',
  },
  'marketing.send-claim': {
    owner: 'drizzle-migration',
    packetId: 'packet30',
    description:
      'marketing send-claim exactly-once closure (packet30, conditional status claim, provider send outside tx, tokens never selected) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the marketing.send-claim Prisma path at L3.',
  },
  'coupons.validate-apply': {
    owner: 'drizzle-migration',
    packetId: 'packet30',
    description:
      'coupons validate/apply exactly-once closure (packet30, FOR UPDATE lock + usage insert whole tx, exact money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the coupons.validate-apply Prisma path at L3.',
  },
  'checkout-leads.lead-create': {
    owner: 'drizzle-migration',
    packetId: 'packet30',
    description:
      'checkout-leads lead-create exactly-once closure (packet30, advisory fingerprint dedup + counter whole tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the checkout-leads.lead-create Prisma path at L3.',
  },
  'stores.product-sync': {
    owner: 'drizzle-migration',
    packetId: 'packet31',
    description:
      'stores product-sync owning closure (packet31, mapping/field-state/media whole tx, provider outside tx, secrets never selected) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.product-sync Prisma path at L3.',
  },
  'stores.product-import': {
    owner: 'drizzle-migration',
    packetId: 'packet31',
    description:
      'stores product-import owning closure (packet31, LINK/CREATE/UNLINK whole tx, exact money, no-steal SKU anchor) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.product-import Prisma path at L3.',
  },
  'stores.stock-sync': {
    owner: 'drizzle-migration',
    packetId: 'packet31',
    description:
      'stores stock-sync owning closure (packet31, exact stock sums, monotonic version bump, secrets never selected) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.stock-sync Prisma path at L3.',
  },
  'stores.order-ingest': {
    owner: 'drizzle-migration',
    packetId: 'packet31',
    description:
      'stores order-ingest owning closure (packet31, composes orders.create, exactly-once mapping/snapshot, exact money) served by Drizzle instead of Prisma.',
    requires: ['orders.create'],
    expiry: 'Remove with the stores.order-ingest Prisma path at L3.',
  },
  'stores.order-push': {
    owner: 'drizzle-migration',
    packetId: 'packet31',
    description:
      'stores order-push closure (packet31, conditional pushed-status, provider outside tx, secrets never selected) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.order-push Prisma path at L3.',
  },
  'stores.order-reconcile': {
    owner: 'drizzle-migration',
    packetId: 'packet31',
    description:
      'stores order-reconcile closure (packet31, tenant-predicated reconcile legs, exact money) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.order-reconcile Prisma path at L3.',
  },
  'stores.credentials': {
    owner: 'drizzle-migration',
    packetId: 'packet31',
    description:
      'stores credentials secret closure (packet31, ciphertext only, sentinel-absence golden, narrower RETURNING) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.credentials Prisma path at L3.',
  },
  'stores.bridge-config-push': {
    owner: 'drizzle-migration',
    packetId: 'packet31',
    description:
      'stores bridge-config-push reads (packet31, non-secret settings subkeys only, snapshot read tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.bridge-config-push Prisma path at L3.',
  },
  'stores.distribution-bulk': {
    owner: 'drizzle-migration',
    packetId: 'packet31',
    description:
      'stores distribution-bulk pre-reads (packet31, per-row writes stay stores.writes) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.distribution-bulk Prisma path at L3.',
  },
  'smtp-settings.secret': {
    owner: 'drizzle-migration',
    packetId: 'packet32',
    description:
      'smtp-settings secret closure (packet32, ciphertext only, legacy migration whole tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the smtp-settings.secret Prisma path at L3.',
  },
  'storage.external-config': {
    owner: 'drizzle-migration',
    packetId: 'packet32',
    description:
      'storage external-config closure (packet32, config snapshot reads, deletes outside tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the storage.external-config Prisma path at L3.',
  },
  'auth-settings.secret': {
    owner: 'drizzle-migration',
    packetId: 'packet32',
    description:
      'auth-settings secret closure (packet32, ciphertext only) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the auth-settings.secret Prisma path at L3.',
  },
  'dispatch-cancel.evaluate': {
    owner: 'drizzle-migration',
    packetId: 'packet33',
    description:
      'dispatch-cancel evaluate eligibility read closure (packet33, pre-tx read only, courier push outside tx, tenant-predicated) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the dispatch-cancel.evaluate Prisma path at L3.',
  },
  'dispatch-cancel.confirm': {
    owner: 'drizzle-migration',
    packetId: 'packet33',
    description:
      'dispatch-cancel confirmManualPanelCancel closure (packet33, CAS claim + timeline append whole tx, exact money, no credential columns) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the dispatch-cancel.confirm Prisma path at L3.',
  },
  'tenant-backup.jobs': {
    owner: 'drizzle-migration',
    packetId: 'packet33',
    description:
      'tenant-backup BackupJob lifecycle closure (packet33, advisory-lock create/restore + CAS claims whole tx, external queue/storage outside tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tenant-backup.jobs Prisma path at L3.',
  },
  'courier.secret': {
    owner: 'drizzle-migration',
    packetId: 'packet33',
    description:
      'courier Hoorin API-key secret closure (packet33, exact SystemSetting row only, ciphertext/value never logged, external fetch outside tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the courier.secret Prisma path at L3.',
  },
  'observability.secret': {
    owner: 'drizzle-migration',
    packetId: 'packet33',
    description:
      'observability ops-alerts SMTP secret closure (packet33, allowlisted smtp_* keys only, never logged, SMTP send outside tx) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the observability.secret Prisma path at L3.',
  },
  'pos.transfer-request': {
    owner: 'drizzle-migration',
    packetId: 'packet34',
    description:
      'pos.transfer-request pos transfer-request whole-tx REQUESTED header+items, no stock/money movement (packet34, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the pos.transfer-request Prisma path at L3.',
  },
  'accounting.gate': {
    owner: 'drizzle-migration',
    packetId: 'packet34',
    description:
      'accounting.gate accounting enabled gate exact-key read (packet34, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the accounting.gate Prisma path at L3.',
  },
  'accounting.backfill-scan': {
    owner: 'drizzle-migration',
    packetId: 'packet34',
    description:
      'accounting.backfill-scan accounting backfill candidate scans exact bignumber (packet34, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the accounting.backfill-scan Prisma path at L3.',
  },
  'stock.reconcile-scan': {
    owner: 'drizzle-migration',
    packetId: 'packet34',
    description:
      'stock.reconcile-scan stock reconcile drift scan reads, heal writes owning closures (packet34, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stock.reconcile-scan Prisma path at L3.',
  },
  'stock.gate': {
    owner: 'drizzle-migration',
    packetId: 'packet34',
    description:
      'stock.gate stock inventory_enabled standalone gate read (packet34, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stock.gate Prisma path at L3.',
  },
  'stock.costing-restorable': {
    owner: 'drizzle-migration',
    packetId: 'packet34',
    description:
      'stock.costing-restorable stock costing restorable quantity standalone read (packet34, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stock.costing-restorable Prisma path at L3.',
  },
  'payments.settlement-account': {
    owner: 'drizzle-migration',
    packetId: 'packet34',
    description:
      'payments.settlement-account payments gateway settlement account ensure, credentials never selected (packet34, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the payments.settlement-account Prisma path at L3.',
  },
  'inbox.webhook-ingest': {
    owner: 'drizzle-migration',
    packetId: 'packet34',
    description:
      'inbox.webhook-ingest inbox webhook ingest/status/watermark/edit/auto-reply whole ops, D1-D8 legs untouched (packet34, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox.webhook-ingest Prisma path at L3.',
  },
  'inbox.reaction-record': {
    owner: 'drizzle-migration',
    packetId: 'packet34',
    description:
      'inbox.reaction-record inbox reaction atomic upsert/delete (packet34, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox.reaction-record Prisma path at L3.',
  },
  'tasks.timer': {
    owner: 'drizzle-migration',
    packetId: 'packet35',
    description:
      'tasks.timer dual-path (packet35, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tasks.timer Prisma path at L3.',
  },
  'tasks.reports': {
    owner: 'drizzle-migration',
    packetId: 'packet35',
    description:
      'tasks.reports dual-path (packet35, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tasks.reports Prisma path at L3.',
  },
  'warehouses.bin-manage': {
    owner: 'drizzle-migration',
    packetId: 'packet35',
    description:
      'warehouses.bin-manage dual-path (packet35, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the warehouses.bin-manage Prisma path at L3.',
  },
  'inbox.thread-mutate': {
    owner: 'drizzle-migration',
    packetId: 'packet35',
    description:
      'inbox.thread-mutate dual-path (packet35, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox.thread-mutate Prisma path at L3.',
  },
  'courier-settlement.settings': {
    owner: 'drizzle-migration',
    packetId: 'packet36',
    description:
      'courier-settlement.settings dual-path (packet36, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the courier-settlement.settings Prisma path at L3.',
  },
  'courier-settlement.cost-project': {
    owner: 'drizzle-migration',
    packetId: 'packet36',
    description:
      'courier-settlement.cost-project dual-path (packet36, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the courier-settlement.cost-project Prisma path at L3.',
  },
  'media.queue-scans': {
    owner: 'drizzle-migration',
    packetId: 'packet36',
    description:
      'media.queue-scans dual-path (packet36, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the media.queue-scans Prisma path at L3.',
  },
  'orders.others-read': {
    owner: 'drizzle-migration',
    packetId: 'packet36',
    description:
      'orders.others-read dual-path (packet36, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the orders.others-read Prisma path at L3.',
  },
  'inbox.residue-ops': {
    owner: 'drizzle-migration',
    packetId: 'packet36',
    description:
      'inbox.residue-ops dual-path (packet36, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox.residue-ops Prisma path at L3.',
  },
  'inbox.media-retention': {
    owner: 'drizzle-migration',
    packetId: 'packet36',
    description:
      'inbox.media-retention dual-path (packet36, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox.media-retention Prisma path at L3.',
  },
  'scanner.linked-return-candidates': {
    owner: 'drizzle-migration',
    packetId: 'packet37',
    description:
      'scanner.linked-return-candidates dual-path (packet37, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the scanner.linked-return-candidates Prisma path at L3.',
  },
  'inventory.managed-ledger': {
    owner: 'drizzle-migration',
    packetId: 'packet37',
    description:
      'inventory.managed-ledger dual-path (packet37, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inventory.managed-ledger Prisma path at L3.',
  },
  'media.queue-processor': {
    owner: 'drizzle-migration',
    packetId: 'packet37',
    description:
      'media.queue-processor dual-path (packet37, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the media.queue-processor Prisma path at L3.',
  },
  'tracking.outbox-relay': {
    owner: 'drizzle-migration',
    packetId: 'packet37',
    description:
      'tracking.outbox-relay dual-path (packet37, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tracking.outbox-relay Prisma path at L3.',
  },
  'courier-manager.secret-accounts': {
    owner: 'drizzle-migration',
    packetId: 'packet37',
    description:
      'courier-manager.secret-accounts dual-path (packet37, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the courier-manager.secret-accounts Prisma path at L3.',
  },
  'marketing.allocation': {
    owner: 'drizzle-migration',
    packetId: 'packet38',
    description:
      'marketing.allocation dual-path (packet38, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the marketing.allocation Prisma path at L3.',
  },
  'stores.sync-processor-reads': {
    owner: 'drizzle-migration',
    packetId: 'packet38',
    description:
      'stores.sync-processor-reads dual-path (packet38, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores.sync-processor-reads Prisma path at L3.',
  },
  'courier-manager.webhook-consumer': {
    owner: 'drizzle-migration',
    packetId: 'packet38',
    description:
      'courier-manager.webhook-consumer dual-path (packet38, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the courier-manager.webhook-consumer Prisma path at L3.',
  },
  'marketing.oauth-secret': {
    owner: 'drizzle-migration',
    packetId: 'packet38',
    description:
      'marketing.oauth-secret dual-path (packet38, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the marketing.oauth-secret Prisma path at L3.',
  },
  'marketing.webhook-secret': {
    owner: 'drizzle-migration',
    packetId: 'packet38',
    description:
      'marketing.webhook-secret dual-path (packet38, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the marketing.webhook-secret Prisma path at L3.',
  },
  'gateways.pgw-claim': {
    owner: 'drizzle-migration',
    packetId: 'packet38',
    description:
      'gateways.pgw-claim dual-path (packet38, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the gateways.pgw-claim Prisma path at L3.',
  },
  'tracking.dispatcher': {
    owner: 'drizzle-migration',
    packetId: 'packet39',
    description:
      'tracking.dispatcher dual-path (packet39, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tracking.dispatcher Prisma path at L3.',
  },
  'tracking.eligibility-gate': {
    owner: 'drizzle-migration',
    packetId: 'packet39',
    description:
      'tracking.eligibility-gate dual-path (packet39, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tracking.eligibility-gate Prisma path at L3.',
  },
  'pos.customer-lookup-create': {
    owner: 'drizzle-migration',
    packetId: 'packet40',
    description:
      'pos.customer-lookup-create dual-path (packet40, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the pos.customer-lookup-create Prisma path at L3.',
  },
  'business-analytics.rollup-coverage': {
    owner: 'drizzle-migration',
    packetId: 'packet41',
    description:
      'business-analytics.rollup-coverage dual-path (packet41, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the business-analytics.rollup-coverage Prisma path at L3.',
  },
  'gateways.credential-merge': {
    owner: 'drizzle-migration',
    packetId: 'packet41',
    description:
      'gateways.credential-merge dual-path (packet41, pure parameterized SQL withTenant explicit tenant_id, blank=keep merge in SQL so stored secret values never leave PG, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the gateways.credential-merge Prisma path at L3.',
  },
  'tracking.settings-read': {
    owner: 'drizzle-migration',
    packetId: 'packet42',
    description:
      'tracking.settings-read dual-path (packet42, pure parameterized SQL withTenant explicit tenant_id, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the tracking.settings-read Prisma path at L3.',
  },
  'marketing.connection-secret': {
    owner: 'drizzle-migration',
    packetId: 'packet42',
    description:
      'marketing.connection-secret dual-path (packet42, pure parameterized SQL withTenant explicit tenant_id, token columns write-only never selected, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the marketing.connection-secret Prisma path at L3.',
  },
  'size-charts.product-resolution': {
    owner: 'drizzle-migration',
    packetId: 'packet43',
    description:
      'size-charts.product-resolution dual-path (packet43, pure parameterized SQL withTenant explicit tenant_id, whole findByProductSlug op in one read-only tx, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the size-charts.product-resolution Prisma path at L3.',
  },
  'system-settings.secret-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet43',
    description:
      'system-settings.secret-presence dual-path (packet43, pure parameterized SQL withTenant explicit tenant_id, presence-only secret settings never selected, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the system-settings.secret-presence Prisma path at L3.',
  },
  'system-settings.secret-write': {
    owner: 'drizzle-migration',
    packetId: 'packet44',
    description:
      'system-settings.secret-write dual-path (packet44, pure parameterized SQL withTenant explicit tenant_id, secret settings write-only keep-stored merge in SQL never selected, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the system-settings.secret-write Prisma path at L3.',
  },
  'hr-shifts.rotation-resolution': {
    owner: 'drizzle-migration',
    packetId: 'packet44',
    description:
      'hr-shifts.rotation-resolution dual-path (packet44, pure parameterized SQL withTenant explicit tenant_id, whole getRotation+resolveFor ops in one read-only tx each, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-shifts.rotation-resolution Prisma path at L3.',
  },
  'hr-leave.balances-calendar': {
    owner: 'drizzle-migration',
    packetId: 'packet45',
    description:
      'hr-leave.balances-calendar dual-path (packet45, pure parameterized SQL withTenant explicit tenant_id, whole leaveBalances+leaveCalendar ops in one read-only tx each, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-leave.balances-calendar Prisma path at L3.',
  },
  'system-settings.tracking-destination-secret': {
    owner: 'drizzle-migration',
    packetId: 'packet45',
    description:
      'system-settings.tracking-destination-secret dual-path (packet45, pure parameterized SQL withTenant explicit tenant_id, destination tokens presence/write-only keep-stored merge in SQL never selected, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the system-settings.tracking-destination-secret Prisma path at L3.',
  },
  'hr-attendance.daily-overview': {
    owner: 'drizzle-migration',
    packetId: 'packet46',
    description:
      'hr-attendance.daily-overview dual-path (packet46, pure parameterized SQL withTenant explicit tenant_id, whole dailyOverview aggregate op in one read-only tx, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-attendance.daily-overview Prisma path at L3.',
  },
  'courier-manager.legacy-credential-secret': {
    owner: 'drizzle-migration',
    packetId: 'packet46',
    description:
      'courier-manager.legacy-credential-secret dual-path (packet46, pure parameterized SQL withTenant explicit tenant_id, legacy credential masked CRUD presence/write-only keep-stored merge in SQL never selected, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the courier-manager.legacy-credential-secret Prisma path at L3.',
  },
  'hr-attendance.report': {
    owner: 'drizzle-migration',
    packetId: 'packet47',
    description:
      'hr-attendance.report dual-path (packet47, pure parameterized SQL withTenant explicit tenant_id, whole report rollup op in one read-only tx, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-attendance.report Prisma path at L3.',
  },
  'storage.config-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet47',
    description:
      'storage.config-presence dual-path (packet47, pure parameterized SQL withTenant explicit tenant_id, storage config presence-only secret never selected, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the storage.config-presence Prisma path at L3.',
  },
  'hr-attendance.history': {
    owner: 'drizzle-migration',
    packetId: 'packet48',
    description:
      'hr-attendance.history dual-path (packet48, pure parameterized SQL withTenant explicit tenant_id, parent-first days/sessions/breaks in one read-only tx, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-attendance.history Prisma path at L3.',
  },
  'courier-manager.webhook-status-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet48',
    description:
      'courier-manager.webhook-status-presence dual-path (packet48, pure parameterized SQL withTenant explicit tenant_id, webhook secret presence-only never selected, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the courier-manager.webhook-status-presence Prisma path at L3.',
  },
  'customers.order-money-summary': {
    owner: 'drizzle-migration',
    packetId: 'packet49',
    description:
      'customers.order-money-summary dual-path (packet49, pure parameterized SQL withTenant explicit tenant_id, findOne/getOrderSummary aggregate + recent orders exact Decimal ::text in one read-only tx each, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the customers.order-money-summary Prisma path at L3.',
  },
  'gateways.payment-form-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet49',
    description:
      'gateways.payment-form-presence dual-path (packet49, pure parameterized SQL withTenant explicit tenant_id, PipraPay configured-presence boolean in SQL credential values never selected, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the gateways.payment-form-presence Prisma path at L3.',
  },
  'notifications.send-log': {
    owner: 'drizzle-migration',
    packetId: 'packet50',
    description:
      'notifications.send-log dual-path (packet50, pure parameterized SQL withTenant explicit tenant_id, sendNotification whole-op setting-enabled lookup + single log create, email dispatch shared outside tx never dual-executed, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the notifications.send-log Prisma path at L3.',
  },
  'attendance-devices.credential-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet50',
    description:
      'attendance-devices.credential-presence dual-path (packet50, pure parameterized SQL withTenant explicit tenant_id, create/update/delete presence boolean in SQL ciphertext never selected, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the attendance-devices.credential-presence Prisma path at L3.',
  },
  'hr-attendance.settings-mode': {
    owner: 'drizzle-migration',
    packetId: 'packet51',
    description:
      'hr-attendance.settings-mode dual-path (packet51, pure parameterized SQL withTenant explicit tenant_id, getSettings mode-only read, gated writes stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-attendance.settings-mode Prisma path at L3.',
  },
  'attendance-devices.sync-status-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet51',
    description:
      'attendance-devices.sync-status-presence dual-path (packet51, pure parameterized SQL withTenant explicit tenant_id, testConnection/syncDevice presence boolean in SQL ciphertext never selected, TCP probe shared outside tx, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the attendance-devices.sync-status-presence Prisma path at L3.',
  },
  'hr-attendance.day-state': {
    owner: 'drizzle-migration',
    packetId: 'packet52',
    description:
      'hr-attendance.day-state dual-path (packet52, pure parameterized SQL withTenant explicit tenant_id, getDayState employee attendanceMethod-only + day/sessions/breaks parent-first, metrics derivation shared, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-attendance.day-state Prisma path at L3.',
  },
  'attendance-devices.device-existence-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet52',
    description:
      'attendance-devices.device-existence-presence dual-path (packet52, pure parameterized SQL withTenant explicit tenant_id, listMappings/createMapping/listEvents Prisma-path + ingestEvents existence gate presence boolean in SQL ciphertext never selected, crud keeps precedence, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the attendance-devices.device-existence-presence Prisma path at L3.',
  },
  'employees.attendance-method-gate': {
    owner: 'drizzle-migration',
    packetId: 'packet53',
    description:
      'employees.attendance-method-gate dual-path (packet53, pure parameterized SQL withTenant explicit tenant_id, validateAttendanceMethod AttendanceSettings mode-only lookup, gate derivation/messages shared, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the employees.attendance-method-gate Prisma path at L3.',
  },
  'inbox.disconnect-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet53',
    description:
      'inbox.disconnect-presence dual-path (packet53, pure parameterized SQL withTenant explicit tenant_id, disconnect existence gate presence booleans in SQL token ciphertext never selected, token-nulling update/release/audit/publish legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox.disconnect-presence Prisma path at L3.',
  },
  'employees.employee-existence': {
    owner: 'drizzle-migration',
    packetId: 'packet54',
    description:
      'employees.employee-existence dual-path (packet54, pure parameterized SQL withTenant explicit tenant_id, ensureEmployeeExists id-only lookup, 404 throw shared, bank-account legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the employees.employee-existence Prisma path at L3.',
  },
  'feed.regenerate-token-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet54',
    description:
      'feed.regenerate-token-presence dual-path (packet54, pure parameterized SQL withTenant explicit tenant_id, regenerateToken existence gate presence boolean in SQL stored secureToken never selected, token generation/update legs stay Prisma write-only, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the feed.regenerate-token-presence Prisma path at L3.',
  },
  'hr-shifts.employee-existence': {
    owner: 'drizzle-migration',
    packetId: 'packet55',
    description:
      'hr-shifts.employee-existence dual-path (packet55, pure parameterized SQL withTenant explicit tenant_id, ensureEmployee id-only lookup, 404 throw shared, assignment/history legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-shifts.employee-existence Prisma path at L3.',
  },
  'feed.update-config-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet55',
    description:
      'feed.update-config-presence dual-path (packet55, pure parameterized SQL withTenant explicit tenant_id, updateConfig activation gate presence boolean in SQL stored secureToken never selected, update leg stays Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the feed.update-config-presence Prisma path at L3.',
  },
  'hr-shifts.preset-assignment-gate': {
    owner: 'drizzle-migration',
    packetId: 'packet56',
    description:
      'hr-shifts.preset-assignment-gate dual-path (packet56, pure parameterized SQL withTenant explicit tenant_id, setRotationDay preset existence/active gate name+isActive only, assignment/history legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the hr-shifts.preset-assignment-gate Prisma path at L3.',
  },
  'feed.create-config-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet56',
    description:
      'feed.create-config-presence dual-path (packet56, pure parameterized SQL withTenant explicit tenant_id, createConfig duplicate probe presence boolean in SQL stored secureToken never selected, create leg stays Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the feed.create-config-presence Prisma path at L3.',
  },
  'hr-schedule.employee-existence': {
    owner: 'drizzle-migration',
    packetId: 'packet57',
    description:
      'hr-schedule.employee-existence dual-path (packet57, pure parameterized SQL withTenant explicit tenant_id, ensureEmployee existence gate id-only sensitive columns never selected, schedule/history legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-schedule.employee-existence Prisma path at L3.',
  },
  'gateways.bank-gateway-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet57',
    description:
      'gateways.bank-gateway-presence dual-path (packet57, pure parameterized SQL withTenant explicit tenant_id, requireBankGateway probe id/code/hasCredentials presence boolean in SQL stored credentials never selected, bank-account legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the gateways.bank-gateway-presence Prisma path at L3.',
  },
  'hr-ledgers.employee-existence': {
    owner: 'drizzle-migration',
    packetId: 'packet58',
    description:
      'hr-ledgers.employee-existence dual-path (packet58, pure parameterized SQL withTenant explicit tenant_id, ensureEmployee existence gate id-only sensitive columns never selected, earning/deduction money legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-ledgers.employee-existence Prisma path at L3.',
  },
  'marketing.remove-connection-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet58',
    description:
      'marketing.remove-connection-presence dual-path (packet58, pure parameterized SQL withTenant explicit tenant_id, remove existence/activity probe id/hasAccessToken/hasRefreshToken presence booleans in SQL + ad-account count token ciphertext never selected, disconnect/delete/audit legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the marketing.remove-connection-presence Prisma path at L3.',
  },
  'job-postings.department-designation-existence': {
    owner: 'drizzle-migration',
    packetId: 'packet59',
    description:
      'job-postings.department-designation-existence dual-path (packet59, pure parameterized SQL withTenant explicit tenant_id, assertDepartmentAndDesignation existence gate id-only name/slug/description/level never selected, posting create/update/salary/slug legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the job-postings.department-designation-existence Prisma path at L3.',
  },
  'auth.verify-email-token-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet59',
    description:
      'auth.verify-email-token-presence dual-path (packet59, pure parameterized SQL withTenant explicit tenant_id, verifyEmail token-match probe id/email/hasToken presence boolean in SQL stored token hash never selected, profile/central/consume legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the auth.verify-email-token-presence Prisma path at L3.',
  },
  'hr-leave.overlap-gate': {
    owner: 'drizzle-migration',
    packetId: 'packet60',
    description:
      'hr-leave.overlap-gate dual-path (packet60, pure parameterized SQL withTenant explicit tenant_id, assertNoOverlap overlap gate id-only reason/decisionNote/approvedById never selected, request create/approve legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-leave.overlap-gate Prisma path at L3.',
  },
  'inbox.link-connection-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet60',
    description:
      'inbox.link-connection-presence dual-path (packet60, pure parameterized SQL withTenant explicit tenant_id, linkConnectionEntity probe id/channel/status/metadata + hasAccessToken/hasRefreshToken presence booleans in SQL token ciphertext never selected, entity-assert/clash/update/audit legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox.link-connection-presence Prisma path at L3.',
  },
  'employees.default-preset-resolution': {
    owner: 'drizzle-migration',
    packetId: 'packet61',
    description:
      'employees.default-preset-resolution dual-path (packet61, pure parameterized SQL withTenant explicit tenant_id, resolveDefaultPresetId legacy/system-Manager probes id-only permissions/name/description never selected, employee create legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the employees.default-preset-resolution Prisma path at L3.',
  },
  'inbox.connect-intent-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet61',
    description:
      'inbox.connect-intent-presence dual-path (packet61, pure parameterized SQL withTenant explicit tenant_id, connectIntent existing-accounts probe channelView fields + hasAccessToken/hasRefreshToken presence booleans in SQL token ciphertext never selected, channel/feature/entity asserts + apps/OAuth legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox.connect-intent-presence Prisma path at L3.',
  },
  'job-postings.unique-slug-probe': {
    owner: 'drizzle-migration',
    packetId: 'packet62',
    description:
      'job-postings.unique-slug-probe dual-path (packet62, pure parameterized SQL withTenant explicit tenant_id, uniqueSlug candidate existence probes id-only title/salary/description never selected, posting create/salary legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the job-postings.unique-slug-probe Prisma path at L3.',
  },
  'inbox.internal-start-connection-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet62',
    description:
      'inbox.internal-start-connection-presence dual-path (packet62, pure parameterized SQL withTenant explicit tenant_id, console operator startConversation CONNECTED-WhatsApp probe id/channel/status + hasAccessToken/hasRefreshToken presence booleans in SQL token ciphertext never selected, operator-profile + conversation find-or-create legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the inbox.internal-start-connection-presence Prisma path at L3.',
  },
  'attributes.add-value-existence': {
    owner: 'drizzle-migration',
    packetId: 'packet63',
    description:
      'attributes.add-value-existence dual-path (packet63, pure parameterized SQL withTenant explicit tenant_id, addValue attribute 404 + duplicate-value 409 gates id-only name/swatchFit/hexCode/image/sortOrder never selected, value create leg stays Prisma, attributes.writes keeps precedence, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the attributes.add-value-existence Prisma path at L3.',
  },
  'marketing.disconnect-connection-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet63',
    description:
      'marketing.disconnect-connection-presence dual-path (packet63, pure parameterized SQL withTenant explicit tenant_id, disconnect existence probe id/status/platformSlug + hasAccessToken/hasRefreshToken presence booleans in SQL token ciphertext never selected, provider-revocation Prisma secret select only when actually revoking + token-wipe/deactivate/audit legs stay Prisma, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the marketing.disconnect-connection-presence Prisma path at L3.',
  },
  'gateways.public-list-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet64',
    description:
      'gateways.public-list-presence dual-path (packet64, pure parameterized SQL withTenant explicit tenant_id, public storefront/POS gateway list projection + paymentOption name + active bank accounts + pipraPayConfigured presence boolean in SQL credential values never selected, entitlement filter stays controller logic, context-less stays Prisma pending public-route tenant proof, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the gateways.public-list-presence Prisma path at L3.',
  },
  'attributes.create-name-existence': {
    owner: 'drizzle-migration',
    packetId: 'packet64',
    description:
      'attributes.create-name-existence dual-path (packet64, pure parameterized SQL withTenant explicit tenant_id, create name-existence 409 gate id-only name bound predicate only, create + nested values stay Prisma, attributes.writes keeps precedence, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry:
      'Remove with the attributes.create-name-existence Prisma path at L3.',
  },
  'attributes.update-existence': {
    owner: 'drizzle-migration',
    packetId: 'packet65',
    description:
      'attributes.update-existence dual-path (packet65, pure parameterized SQL withTenant explicit tenant_id, update attribute 404 + updateValue value 404 gates id-only name/swatchFit/value/hexCode/image/sortOrder never selected, swatchFit validation + update legs stay Prisma, attributes.writes keeps precedence, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the attributes.update-existence Prisma path at L3.',
  },
  'smtp-settings.public-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet65',
    description:
      'smtp-settings.public-presence dual-path (packet65, pure parameterized SQL withTenant explicit tenant_id, getSettings public projection + hasPassword presence boolean in SQL passwordEncrypted ciphertext never selected, steady-state only missing-row/absent-password falls through to resolve create + legacy-migration legs, smtp-settings.secret precedence there unchanged, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the smtp-settings.public-presence Prisma path at L3.',
  },
  'inbox.list-channels-presence': {
    owner: 'drizzle-migration',
    packetId: 'packet66',
    description:
      'inbox.list-channels-presence dual-path (packet66, pure parameterized SQL withTenant explicit tenant_id, listChannels channelView projection + hasAccessToken/hasRefreshToken presence booleans in SQL token ciphertext never selected, heal/backfill secret-use legs stay Prisma re-fetching ciphertext only for presence-eligible rows, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox.list-channels-presence Prisma path at L3.',
  },
  'brands.slug-existence': {
    owner: 'drizzle-migration',
    packetId: 'packet66',
    description:
      'brands.slug-existence dual-path (packet66, pure parameterized SQL withTenant explicit tenant_id, create slug 409 + update slug 409 gates id-only name/logo/isActive/createdAt/updatedAt never selected slug bound predicate only, findOne 404 gate + create/update legs stay Prisma, brands.writes keeps precedence, flag OFF fail-to-Prisma) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the brands.slug-existence Prisma path at L3.',
  },
} as const satisfies Record<string, ClosureDefinition>;

export type ClosureKey = keyof typeof CLOSURE_REGISTRY;

/** `<segment>.<segment>[.<segment>...]`, lower-case, hyphen allowed. */
export const CLOSURE_KEY_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/** departments.reads -> DRIZZLE_CLOSURE_DEPARTMENTS_READS */
export function closureOverrideEnvName(key: string): string {
  return `DRIZZLE_CLOSURE_${key.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

/** departments.reads -> DRIZZLE_CLOSURE_DEPARTMENTS_READS_TENANTS */
export function closureCohortEnvName(key: string): string {
  return `${closureOverrideEnvName(key)}_TENANTS`;
}
