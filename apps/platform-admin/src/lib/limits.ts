/**
 * Limit catalogue for the console editors (plans, add-ons, tenant
 * pricing). MIRROR of packages/shared-types/src/limits.ts (LIMIT_KEYS
 * / LIMIT_LABELS / EXAMPLE_PLAN_STORE_LIMITS) — the console does not
 * depend on @ecomate/shared-types, so keep this in sync when the
 * catalogue changes. Per-provider store caps (Boss D1/D16):
 * woocommerce_stores / shopify_stores / custom_stores replace the old
 * shared external_stores pool.
 */
export const LIMIT_KEYS = [
  'products',
  'staff_users',
  'orders_per_month',
  'storage_mb',
  'woocommerce_stores',
  'shopify_stores',
  'custom_stores',
  'warehouses',
  // Named courier accounts (multiple_courier_accounts add-on).
  // Blank = unlimited; existing accounts are grandfathered.
  'courier_accounts_per_courier',
  'courier_accounts_steadfast',
  'courier_accounts_pathao',
  'courier_accounts_redx',
  'courier_accounts_carrybee',
  // Centralized tracking groups per platform (Boss 2026-12-28).
  // Blank = unlimited; existing groups are grandfathered.
  'tracking_groups_meta',
  'tracking_groups_tiktok',
  'tracking_groups_ga4',
  'tracking_groups_clarity',
] as const;

export type ConsoleLimitKey = (typeof LIMIT_KEYS)[number];

export const LIMIT_LABELS: Record<string, string> = {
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
  tracking_groups_meta: 'Meta tracking groups',
  tracking_groups_tiktok: 'TikTok tracking groups',
  tracking_groups_ga4: 'GA4 tracking groups',
  tracking_groups_clarity: 'Clarity tracking groups',
};

/** The three per-provider store-limit keys. */
export const STORE_LIMIT_KEYS = [
  'woocommerce_stores',
  'shopify_stores',
  'custom_stores',
] as const;

/**
 * EXAMPLE starting defaults for the per-provider store limits, per
 * package (Boss D2 — "EXAMPLE starting defaults only"). Mirror of
 * EXAMPLE_PLAN_STORE_LIMITS in @ecomate/shared-types/limits. Seed /
 * console-prefill values only, never enforcement constants: the
 * operator can change every one of them from the plan editor.
 */
export const EXAMPLE_PLAN_STORE_LIMITS: Record<string, Record<string, number>> = {
  starter: { woocommerce_stores: 1, shopify_stores: 1, custom_stores: 1 },
  growth: { woocommerce_stores: 2, shopify_stores: 2, custom_stores: 2 },
  scale: { woocommerce_stores: 3, shopify_stores: 3, custom_stores: 3 },
  payg: { woocommerce_stores: 0, shopify_stores: 0, custom_stores: 0 },
  trial: { woocommerce_stores: 0, shopify_stores: 0, custom_stores: 0 },
};

export function exampleLimitsForSlug(
  slug: string,
): Record<string, number> | null {
  return EXAMPLE_PLAN_STORE_LIMITS[slug.trim().toLowerCase()] ?? null;
}

/** Blank input state: every catalogue key unset (unlimited). */
export function emptyLimitValues(): Record<string, string> {
  return Object.fromEntries(LIMIT_KEYS.map((key) => [key, '']));
}

export interface SplitLimits {
  /** Per-key input strings; '' = not set (unlimited). */
  values: Record<string, string>;
  /** Keys outside the catalogue, preserved verbatim on save. */
  extra: Record<string, number>;
}

/**
 * Split a stored limits object into form inputs + preserved extras.
 * Unknown keys (e.g. the retired `external_stores`) are never dropped
 * silently — they ride along untouched until an operator removes them.
 */
export function splitLimits(
  limits: Record<string, unknown> | null | undefined,
): SplitLimits {
  const values = emptyLimitValues();
  const extra: Record<string, number> = {};
  if (!limits) return { values, extra };
  for (const [key, value] of Object.entries(limits)) {
    if ((LIMIT_KEYS as readonly string[]).includes(key)) {
      values[key] =
        typeof value === 'number' && Number.isFinite(value)
          ? String(Math.floor(value))
          : '';
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      extra[key] = Math.floor(value);
    }
  }
  return { values, extra };
}

/**
 * Parse the form back into a limits body. Blank = unlimited (the key
 * is omitted). The returned object is always explicit — even `{}` —
 * so a save means exactly what the form shows (the server inherits
 * previous values only when the field is omitted entirely, which the
 * console never does).
 */
export function limitsToBody(
  values: Record<string, string>,
  extra: Record<string, number>,
): { body: Record<string, number> } | { error: string } {
  const body: Record<string, number> = { ...extra };
  for (const key of LIMIT_KEYS) {
    const raw = (values[key] ?? '').trim();
    if (raw === '') continue;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return {
        error: `${LIMIT_LABELS[key]} must be a whole number of 0 or more (blank = unlimited).`,
      };
    }
    body[key] = parsed;
  }
  return { body };
}

/**
 * Fill blank per-provider store inputs from the example defaults for
 * a plan slug. Never overwrites a value the operator already typed.
 */
export function fillBlankStoreLimits(
  values: Record<string, string>,
  example: Record<string, number>,
): Record<string, string> {
  const next = { ...values };
  for (const [key, value] of Object.entries(example)) {
    if ((next[key] ?? '').trim() === '') next[key] = String(value);
  }
  return next;
}
