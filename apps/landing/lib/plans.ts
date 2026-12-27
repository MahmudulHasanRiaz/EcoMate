/**
 * Public plan catalogue for the landing page.
 *
 * The landing fetches the live plan list from the platform control plane
 * (`GET /public/plans`, same-origin rewrite) instead of hardcoding prices
 * or trial lengths. The fetch never throws: if the platform API is down,
 * the landing renders without pricing rather than failing the page.
 *
 * Trial-days rule: the public API does not say which plan version is the
 * signup default (that lives server-side — the `isDefault` plan-version
 * flag, the `default_plan_version_id` setting, or the newest version).
 * The landing therefore advertises the trial length of the cheapest
 * trial-bearing public plan — the entry plan a new signup lands on in
 * practice. If no public plan carries a trial, `NEXT_PUBLIC_TRIAL_DAYS`
 * is the fallback; if that is unset too, the copy omits the day count
 * ("Start a free trial") rather than inventing a number.
 */

export interface PublicPlan {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  isFree: boolean;
  badge: string | null;
  sortOrder: number;
  price: number | null;
  currency: string;
  interval: 'MONTHLY' | 'YEARLY' | 'CUSTOM' | 'ONE_TIME';
  trialDays: number;
  features: string[];
  limits: Record<string, unknown>;
  baseFee?: number | null;
  perOrderRate?: number | null;
  includedOrders?: number | null;
  minimumMonthly?: number | null;
}

export interface PublicAddOn {
  id: string; slug: string; name: string; description: string | null;
  price: number | null; currency: string;
  interval: 'MONTHLY' | 'YEARLY' | 'CUSTOM' | 'ONE_TIME' | 'CUSTOM_DAYS';
  intervalDays?: number | null; features: string[]; sortOrder: number;
}

function platformApiBase(): string {
  const configured = (
    process.env.PLATFORM_API_URL || 'http://localhost:4100/api'
  ).replace(/\/+$/, '');
  return configured.endsWith('/api') ? configured : `${configured}/api`;
}

/** Server-side fetch of the public plan list. Never throws. */
export async function fetchPublicPlans(): Promise<PublicPlan[]> {
  try {
    const response = await fetch(`${platformApiBase()}/public/plans`, {
      // Pricing changes are rare; a 5-minute cache keeps the landing fast
      // and keeps a downed API from taking the page down with it.
      // Tagged so the cache purge revalidates it immediately.
      next: { revalidate: 300, tags: ['public-plans'] },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return [];
    const data: unknown = await response.json();
    if (!Array.isArray(data)) return [];
    return data.filter((p): p is PublicPlan => isPublicPlan(p));
  } catch {
    return [];
  }
}

function isPublicPlan(value: unknown): value is PublicPlan {
  if (typeof value !== 'object' || value === null) return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p.id === 'string' &&
    typeof p.slug === 'string' &&
    typeof p.name === 'string' &&
    typeof p.trialDays === 'number' &&
    Array.isArray(p.features)
  );
}

/**
 * The trial length the landing advertises, in days — or null when no
 * source knows it. See the module docstring for the derivation rule.
 */
export function trialDaysForPlans(
  plans: PublicPlan[],
  envTrialDays?: string,
): number | null {
  const trialPlans = plans
    .filter((p) => p.trialDays > 0)
    .sort((a, b) => {
      const priceA = a.price ?? 0;
      const priceB = b.price ?? 0;
      if (priceA !== priceB) return priceA - priceB;
      return a.sortOrder - b.sortOrder;
    });
  if (trialPlans.length > 0) return trialPlans[0].trialDays;

  const fromEnv = Number(envTrialDays);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return Math.floor(fromEnv);
  return null;
}

/** "Start a 14-day trial" when the length is known, else "Start a free trial". */
export function trialCtaCopy(trialDays: number | null): string {
  return trialDays ? `Start a ${trialDays}-day trial` : 'Start a free trial';
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  BDT: '৳',
  USD: '$',
  EUR: '€',
  GBP: '£',
  INR: '₹',
};

function intervalSuffix(interval: PublicPlan['interval']): string {
  if (interval === 'ONE_TIME') return ' one-time';
  if (interval === 'YEARLY') return '/yr';
  if (interval === 'CUSTOM') return '/period';
  return '/mo';
}

/** "Free" for free plans, otherwise e.g. "৳1,500/mo". */
export function formatPlanPrice(plan: PublicPlan): string {
  if (plan.isFree || plan.price === null || plan.price <= 0) return 'Free';
  const symbol = CURRENCY_SYMBOLS[plan.currency] ?? `${plan.currency} `;
  const amount = plan.price.toLocaleString('en-US', {
    maximumFractionDigits: 0,
  });
  return `${symbol}${amount}${intervalSuffix(plan.interval)}`;
}

const FEATURE_LABELS: Record<string,string> = {admin_products:'Products',admin_orders:'Orders',admin_customers:'Customers',admin_brands:'Brands',admin_settings:'Settings',admin_media:'Media Library',admin_users:'Users & Staff',admin_access_presets:'Access Presets',admin_coupons:'Coupons',admin_discount_campaigns:'Discount Campaigns',admin_checkout_leads:'Checkout Leads',admin_size_charts:'Size Charts',admin_combos:'Combo & Bundle Products',admin_import_products:'Product Import',admin_price_tags:'Product Label Printing',admin_suppliers:'Suppliers',admin_purchases:'Purchases',admin_order_import:'Order Import',admin_expenses:'Expenses',admin_payments:'Payments Ledger',admin_refunds:'Refunds',admin_email_campaigns:'Email Campaigns',admin_cms:'CMS Pages',admin_product_feeds:'Product Feeds',feed_meta:'Meta Feed',feed_google:'Google Feed',feed_tiktok:'TikTok Feed',marketing_attribution:'Marketing Attribution',attribution_meta:'Meta Attribution',attribution_google:'Google Attribution',attribution_tiktok:'TikTok Attribution',admin_inventory:'Inventory',admin_advanced_inventory:'Advanced Inventory',admin_warehouses:'Warehouses',admin_inventory_valuation:'Inventory Valuation',admin_dispatch:'Courier Dispatch',admin_packing:'Packing',admin_barcode_search:'Barcode Search',admin_incomplete_orders:'Incomplete Orders',admin_global_search:'Global Search',admin_tracking:'Tracking',courier_steadfast:'Steadfast',courier_pathao:'Pathao',courier_redx:'RedX',courier_carrybee:'Carrybee',admin_courier:'Courier Management',multiple_courier_accounts:'Multiple Courier Accounts',gateway_manual:'Manual Payments',gateway_cod:'Cash on Delivery',gateway_bkash:'bKash',gateway_nagad:'Nagad',gateway_rocket:'Rocket',gateway_sslcommerz:'SSLCommerz',gateway_surjopay:'SurjoPay',gateway_aamarpay:'aamarPay',integration_meta:'Meta Tracking',integration_tiktok:'TikTok Tracking',integration_google_ads:'Google Ads Tracking',integration_ga4:'GA4 Tracking',integration_clarity:'Microsoft Clarity',admin_notifications:'Notifications',admin_blocking:'Fraud Blocking',admin_analytics:'Analytics',admin_activity_logs:'Activity Logs',smtp_server:'Own SMTP',s3_storage:'Own R2/S3 Storage',db_backup:'Database Backup',two_factor_auth:'Two-Factor Authentication',storefront:'EcoMate Website'};
export function featureLabel(key:string):string{return FEATURE_LABELS[key]??key.replace(/^(admin_|storefront_|integration_|gateway_|courier_)/,'').split('_').map(w=>w.charAt(0).toUpperCase()+w.slice(1)).join(' ');}
export const PLAN_HIGHLIGHTS=['Core commerce: Products, Orders, Customers, Brands, Settings, Media, Users, Coupons, Incomplete Orders','Inventory incl. Advanced Inventory','Courier dispatch: Steadfast, Pathao, RedX, Carrybee','Tracking & payment gateways','Add-ons available: EcoMate Website, Unified Inbox, POS, HR, Accounting, Landing Pages'];

/** Public add-ons (console-configured module prices). Never throws. */
export async function fetchPublicAddOns(): Promise<PublicAddOn[]> {
  try {
    const r = await fetch(`${platformApiBase()}/public/add-ons`, {
      next: { revalidate: 300, tags: ['public-plans'] },
      signal: AbortSignal.timeout(5_000),
    });
    if (!r.ok) return [];
    const d: unknown = await r.json();
    return Array.isArray(d) ? (d as PublicAddOn[]).filter(a=>a && typeof a.slug==='string') : [];
  } catch { return []; }
}

/** Monthly cost of a plan at a given order volume. Credit never blocks
 * orders: volume past includedOrders continues at perOrderRate. */
export function planMonthlyCost(plan: PublicPlan, orders: number): number {
  const base = plan.baseFee ?? plan.price ?? 0;
  const included = plan.includedOrders ?? 0;
  const rate = plan.perOrderRate ?? 0;
  return base + Math.max(0, orders - included) * rate;
}
export function addOnMonthlyCost(a: PublicAddOn): number {
  const price = a.price ?? 0;
  if (a.interval === 'YEARLY') return price / 12;
  if (a.interval === 'CUSTOM_DAYS' && a.intervalDays) return price * 30 / a.intervalDays;
  if (a.interval === 'ONE_TIME') return 0;
  return price;
}
export function formatBdt(n: number): string {
  return '৳' + Math.round(n).toLocaleString('en-US');
}

/**
 * Sellable modules shown in the pricing builder and carried into
 * signup. This is an identity map ONLY (builder key -> console add-on
 * slug / feature key / display name): it carries NO prices. Module
 * prices come exclusively from the console public add-on catalogue
 * (`GET /public/add-ons`, fetchPublicAddOns above) — the same rows
 * provisioning invoices from. A module whose console add-on is
 * missing, private or unpriced is unavailable everywhere (builder and
 * signup alike); neither surface may invent a fallback price or show
 * ৳0 for it. That split was the builder-vs-signup total mismatch:
 * the builder showed hardcoded preview prices for private modules
 * while signup resolved them to 0 with the raw key as the name.
 */
export interface ModuleDef {
  /** Stable builder/query key, e.g. 'inbox'. */
  key: string;
  /** Canonical console add-on slug sent to signup/provisioning. */
  slug: string;
  /** Feature key the console add-on grants (rename-proof match). */
  feature: string;
  /** Display name when the console row is unavailable. Never a raw key. */
  name: string;
  /** Sold per unit (Inbox channels / POS showrooms) vs exactly one. */
  quantity: boolean;
}

export const MODULE_DEFS: ModuleDef[] = [
  { key: 'storefront', slug: 'storefront', feature: 'storefront', name: 'EcoMate Website', quantity: false },
  { key: 'inbox', slug: 'admin-unified-inbox', feature: 'admin_unified_inbox', name: 'Unified Inbox', quantity: true },
  { key: 'pos', slug: 'pos-system', feature: 'pos_system', name: 'POS', quantity: true },
  { key: 'hr', slug: 'admin-hr', feature: 'admin_hr', name: 'HR Management', quantity: false },
  { key: 'accounting', slug: 'admin-accounting', feature: 'admin_accounting', name: 'Accounting', quantity: false },
  { key: 'landing', slug: 'admin-landing-pages', feature: 'admin_landing_pages', name: 'Landing Pages', quantity: false },
];

export function moduleDefFor(id: string): ModuleDef | null {
  const needle = id.trim().toLowerCase();
  return (
    MODULE_DEFS.find(
      (d) => d.key === needle || d.slug === needle || d.feature === needle,
    ) ?? null
  );
}

/**
 * Resolve a builder key / console slug / add-on id to the console
 * add-on row. Exact identity only — never substring matching (the old
 * `slug.includes(id)` matched 'pos' inside unrelated slugs and missed
 * every module whose slug does not contain the builder key).
 */
export function resolveModuleAddOn(
  addOns: PublicAddOn[],
  id: string,
): { def: ModuleDef | null; addOn: PublicAddOn | null } {
  const def = moduleDefFor(id);
  const addOn =
    addOns.find((a) => a.id === id) ??
    (def
      ? addOns.find(
          (a) =>
            a.slug === def.slug ||
            (Array.isArray(a.features) && a.features.includes(def.feature)),
        )
      : addOns.find((a) => a.slug === id.trim().toLowerCase())) ??
    null;
  return { def, addOn };
}

/** Console monthly price for a module, or null when unavailable. */
export function moduleMonthlyPrice(
  addOns: PublicAddOn[],
  id: string,
): number | null {
  const { addOn } = resolveModuleAddOn(addOns, id);
  if (!addOn || addOn.price === null || addOn.price <= 0) return null;
  return addOnMonthlyCost(addOn);
}

/** Base-plan monthly fee: console baseFee wins, exactly as invoicing. */
export function planBaseMonthly(plan: PublicPlan): number {
  return plan.baseFee ?? plan.price ?? 0;
}
