/**
 * Limit catalogue shared by the platform control plane and the tenant runtime.
 *
 * A key that is absent from a plan (or is not a finite non-negative number)
 * means "unlimited" — a typo can never lock a tenant out. Platform limit
 * overrides use the same keys and semantics.
 */
export const LIMIT_KEYS = [
  'products',
  'staff_users',
  'orders_per_month',
  'storage_mb',
  // Connected stores, PER PROVIDER (Boss D1/D16, 2026-11-30): each
  // provider feature carries its own store cap — the old single shared
  // `external_stores` pool (any mix of Woo/Shopify/Custom) is gone.
  // A store counts while its kind matches and its status is not
  // DISCONNECTED (DISCONNECTED frees the slot; the NATIVE row never
  // counts — see TenantLimitsService.getUsage in the backend).
  'woocommerce_stores',
  'shopify_stores',
  'custom_stores',
  // Warehouse count cap (2026-12-09): every warehouse row counts,
  // including the provisioned default and inactive rows (deleting a
  // row frees the slot; deactivating does not, so deactivate/reactivate
  // cannot bypass the cap). Absent = unlimited, so existing tenants are
  // grandfathered until an operator sets a value in the console; a
  // tenant already over a newly set cap keeps operating and only new
  // warehouse creation is refused.
  'warehouses',
  // Named courier credential accounts PER COURIER (CourierCredentialSet
  // rows grouped by courier) behind the multiple_courier_accounts
  // add-on — key name shared with courier-accounts.service.ts. The legacy
  // single CourierCredentials row is the base account every tenant has
  // and never counts. Absent/blank = unlimited; a cap set below the
  // current count grandfathers existing accounts (creation of NEW
  // accounts blocks, existing ones keep working — nothing is disabled).
  'courier_accounts_per_courier',
  // Per-courier-platform account caps (Boss 2026-12-28): when set,
  // each overrides courier_accounts_per_courier for that courier.
  'courier_accounts_steadfast',
  'courier_accounts_pathao',
  'courier_accounts_redx',
  'courier_accounts_carrybee',
  // Landing page count cap (Boss 2026-12-06: Landing Pages carries a
  // configurable maximum landing-page limit). Every landing page row
  // counts, published or draft — deleting frees the slot. Absent =
  // unlimited (grandfathered); enforcement only refuses NEW page
  // creation, existing pages keep serving/editing over a lowered cap.
  'landing_pages',
  // Centralized tracking groups per platform (Boss 2026-12-28):
  // console cap on live groups per platform. Absent = unlimited
  // (hard sanity cap in code); over a lowered cap, existing groups
  // keep working and only saving MORE live groups is refused.
  'tracking_groups_meta',
  'tracking_groups_tiktok',
  'tracking_groups_ga4',
  'tracking_groups_clarity',
] as const;

export type LimitKey = (typeof LIMIT_KEYS)[number];

export const LIMIT_LABELS: Record<LimitKey, string> = {
  products: 'Products',
  staff_users: 'Staff users',
  orders_per_month: 'Orders per month',
  storage_mb: 'Media storage (MB)',
  woocommerce_stores: 'WooCommerce stores',
  shopify_stores: 'Shopify stores',
  custom_stores: 'Custom stores',
  warehouses: 'Warehouses',
  courier_accounts_per_courier: 'Courier accounts per courier',
  courier_accounts_steadfast: 'Steadfast accounts',
  courier_accounts_pathao: 'Pathao accounts',
  courier_accounts_redx: 'RedX accounts',
  courier_accounts_carrybee: 'CarryBee accounts',
  landing_pages: 'Landing pages',
  tracking_groups_meta: 'Meta tracking groups',
  tracking_groups_tiktok: 'TikTok tracking groups',
  tracking_groups_ga4: 'GA4 tracking groups',
  tracking_groups_clarity: 'Clarity tracking groups',
};

/**
 * The plan-version `limits` JSON shape: a sparse object of limit key →
 * max units. Stored opaque on the plan version (and merged max-wins
 * with add-on grants at provisioning); only keys listed here are
 * enforced — an unknown key in stored JSON is ignored by the runtime
 * and preserved by the console editor. Absent key = unlimited.
 */
export type PlanLimits = Partial<Record<LimitKey, number>>;

/** Per-provider store limits: the three keys that cap connected stores. */
export const STORE_LIMIT_KEYS = [
  'woocommerce_stores',
  'shopify_stores',
  'custom_stores',
] as const;

export type StoreLimitKey = (typeof STORE_LIMIT_KEYS)[number];

/**
 * EXAMPLE starting defaults for the per-provider store limits, per
 * package (Boss D2, 2026-11-30 — "EXAMPLE starting defaults only").
 * These are SEED / console-prefill values, never enforcement
 * constants: the operator can change every one of them from the
 * console plan editor, and enforcement reads only the stored plan /
 * add-on values. PAYG includes 0 (add-on only); trial is 0
 * (exclusion, D11 — itself a config value, changeable like any other).
 */
export const EXAMPLE_PLAN_STORE_LIMITS: Record<
  'starter' | 'growth' | 'scale' | 'payg' | 'trial',
  Record<StoreLimitKey, number>
> = {
  starter: { woocommerce_stores: 1, shopify_stores: 1, custom_stores: 1 },
  growth: { woocommerce_stores: 2, shopify_stores: 2, custom_stores: 2 },
  scale: { woocommerce_stores: 3, shopify_stores: 3, custom_stores: 3 },
  payg: { woocommerce_stores: 0, shopify_stores: 0, custom_stores: 0 },
  trial: { woocommerce_stores: 0, shopify_stores: 0, custom_stores: 0 },
};

const LIMIT_KEY_SET = new Set<string>(LIMIT_KEYS);

export function isLimitKey(value: string): value is LimitKey {
  return LIMIT_KEY_SET.has(value);
}

/**
 * Normalises a configured limit. Only finite non-negative numbers are limits;
 * everything else is unlimited (`null`), matching the enforced runtime rule.
 */
export function coerceLimit(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.floor(value);
}
