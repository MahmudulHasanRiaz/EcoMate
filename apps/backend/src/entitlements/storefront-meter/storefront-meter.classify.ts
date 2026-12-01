/**
 * SWU request classifier — the pure half of the SWU counting point
 * (pricing 2A; v2.1 §2.1 V2-S1, add. 1 §1.7.1/§1.7.3).
 *
 * The backend sees every storefront data fetch: a Data-Cache miss in the
 * storefront produces exactly one backend request from `serverFetch`
 * (a cache hit never reaches the backend), so a backend request IS a
 * miss. Browser API calls reach the backend too (directly in production
 * via Caddy, or via the storefront /api rewrite in dev/standalone).
 *
 * Classification rules:
 *
 * - Only GET counts. Mutations are order intake (U1 orders_per_month)
 *   or writes whose cost is attributed elsewhere — never SWU (T6).
 * - Enumeration: a list fetch with perPage >= 100 (the sitemap/feed
 *   pattern: /products?perPage=500 cursor pages, /combos?perPage=1000)
 *   counts as H (per 100 products enumerated), NOT as a miss — the
 *   enumeration cost replaces the list cost for that fetch (T6).
 * - Origin: a request with a browser User-Agent (Mozilla) is a browser
 *   API call (A), even when it carries the internal secret — the
 *   storefront proxy adds x-internal-secret to rewritten browser calls,
 *   so the secret alone cannot distinguish SSR from browser. A request
 *   with the internal secret and NO browser UA is a server fetch (a
 *   miss, tiered by path). Requests with an Authorization: Bearer header
 *   are staff/admin/POS calls, never storefront workload.
 * - Tiers (add. 1 §1.7.1 — misses are not equal: a slug miss runs ~10
 *   SQL statements, a reviews miss runs 1 cheap indexed query):
 *   HEAVY = list/detail fetches with enrichment (products list incl.
 *   cards, by-slug, combos); MEDIUM = catalog/config metadata
 *   (categories, brands, facets, storefront settings, store locations,
 *   CMS/landing pages, delivery areas, gateways); LIGHT = single cheap
 *   indexed query (reviews, size-chart). /orders/public/* (order
 *   tracking lookup) is A from the browser and a light miss from SSR.
 *
 * Deliberately NOT SWU (documented, T6): order creation / checkout /
 * review submission / job application (writes — U1 or internal-only);
 * authenticated account-area reads (/orders/my, /addresses, /auth/me,
 * /users/settings — internal attribution only, not storefront traffic);
 * /coupons/validate (checkout write-path).
 *
 * The tier table is an ASSUMPTION pending the k6 calibration (MP-2):
 * the benchmark re-derives both the weights and the tier assignment.
 * Only 2xx responses are counted — the interceptor counts on success,
 * so a failed fetch (no data delivered) never bills.
 */

export type SwuCounterField =
  | 'renders'
  | 'missHeavy'
  | 'missMedium'
  | 'missLight'
  | 'apiCalls'
  | 'enumUnits';

export interface ClassifiedStorefrontRequest {
  /** The counter field to increment, or null when the request is not SWU. */
  field: SwuCounterField | null;
  /** Enumeration units (only when field is 'enumUnits'). */
  units?: number;
}

/** List fetches at or above this page size are sitemap/feed enumeration. */
export const SWU_ENUMERATION_MIN_PER_PAGE = 100;

type Tier = 'heavy' | 'medium' | 'light';

interface PathRule {
  tier: Tier;
  /** Exact path, or a prefix when `prefix` is true. */
  path: string;
  prefix?: boolean;
}

const MISS_TIER_RULES: PathRule[] = [
  // HEAVY — list/detail with enrichment (~4 SQL batched for a list,
  // ~10 for a by-slug deep fetch + enrichments).
  { tier: 'heavy', path: '/products' },
  { tier: 'heavy', path: '/products/', prefix: true },
  { tier: 'heavy', path: '/combos' },
  { tier: 'heavy', path: '/combos/', prefix: true },
  // MEDIUM — catalog/config metadata (several queries, no enrichment fan-out).
  { tier: 'medium', path: '/categories' },
  { tier: 'medium', path: '/categories/', prefix: true },
  { tier: 'medium', path: '/brands' },
  { tier: 'medium', path: '/tags/facets' },
  { tier: 'medium', path: '/system-settings/storefront' },
  { tier: 'medium', path: '/store-locations' },
  { tier: 'medium', path: '/store-locations/', prefix: true },
  { tier: 'medium', path: '/cms-pages' },
  { tier: 'medium', path: '/cms-pages/', prefix: true },
  { tier: 'medium', path: '/landing-pages' },
  { tier: 'medium', path: '/landing-pages/', prefix: true },
  { tier: 'medium', path: '/delivery-areas' },
  { tier: 'medium', path: '/delivery-areas/', prefix: true },
  { tier: 'medium', path: '/gateways' },
  // LIGHT — one cheap indexed query.
  { tier: 'light', path: '/reviews/product/', prefix: true },
  { tier: 'light', path: '/size-charts/by-product/', prefix: true },
];

/** Paths that are browser API reads with no SSR miss tier. */
const API_ONLY_PATHS: PathRule[] = [
  { tier: 'light', path: '/orders/public/', prefix: true },
];

function matchRule(path: string, rules: PathRule[]): Tier | null {
  for (const rule of rules) {
    if (rule.prefix ? path.startsWith(rule.path) : path === rule.path) {
      return rule.tier;
    }
  }
  return null;
}

function isBrowserUserAgent(userAgent: string | undefined): boolean {
  return typeof userAgent === 'string' && userAgent.includes('Mozilla');
}

function perPageOf(
  query: Record<string, string | string[] | undefined>,
): number | null {
  const raw = query.perPage ?? query.per_page;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

export function classifyStorefrontRequest(input: {
  method: string;
  /** URL path with the /api prefix stripped, no query string. */
  path: string;
  query?: Record<string, string | string[] | undefined>;
  /** x-internal-secret matched AND the TCP peer is private (serverFetch / rewrite). */
  isInternal: boolean;
  userAgent?: string;
  /** An Authorization header is present (staff/admin/POS Bearer). */
  hasAuthorization?: boolean;
}): ClassifiedStorefrontRequest {
  if (input.method !== 'GET') return { field: null };
  if (input.hasAuthorization) return { field: null };

  const path = input.path;
  const tier = matchRule(path, MISS_TIER_RULES);
  const apiOnlyTier = tier === null ? matchRule(path, API_ONLY_PATHS) : null;
  if (tier === null && apiOnlyTier === null) return { field: null };

  const browser = isBrowserUserAgent(input.userAgent);

  // Enumeration replaces the miss for sitemap/feed list fetches: the
  // enumeration cost (c_H per 100 products) is the fetch's cost, not
  // an addition to it. Only SSR list fetches enumerate — a browser
  // never pages 500 products at a time through these endpoints.
  if (!browser && input.isInternal && tier === 'heavy') {
    const perPage = perPageOf(input.query ?? {});
    if (perPage !== null && perPage >= SWU_ENUMERATION_MIN_PER_PAGE) {
      return {
        field: 'enumUnits',
        units: Math.ceil(perPage / 100),
      };
    }
  }

  if (browser) {
    // Browser API call (A) — including rewritten browser calls, which
    // carry the internal secret: the UA betrays the origin.
    return { field: 'apiCalls' };
  }
  if (!input.isInternal) {
    // No browser UA and no internal secret: an unauthenticated direct
    // call (curl, bot, health check) — not storefront workload.
    return { field: null };
  }
  // Server fetch (a Data-Cache miss): tiered by path. API-only paths
  // are a light miss from SSR (single indexed lookup, like reviews).
  const effectiveTier = tier ?? apiOnlyTier;
  if (effectiveTier === 'heavy') return { field: 'missHeavy' };
  if (effectiveTier === 'medium') return { field: 'missMedium' };
  return { field: 'missLight' };
}
