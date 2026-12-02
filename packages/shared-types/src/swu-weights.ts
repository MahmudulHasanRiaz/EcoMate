/**
 * SWU (storefront workload unit) weights — cost-based pricing blueprint
 * v2.1 §2.1 V2-S1 / addendum 1 §1.5.1.
 *
 * The SWU model is base + per-miss in three tiers, with CPU-time as the
 * numeraire (add. 1 §1.1.1 — CPU-time is additive across parallel work;
 * wall-clock is not):
 *
 *   SWU = w_base × R + w_heavy × M_heavy + w_medium × M_medium
 *       + w_light × M_light + w_A × A + w_H × H
 *
 * where R = total renders (all cache states), M_* = Data-Cache misses by
 * tier, A = browser API calls, H = enumeration units (per 100 products
 * enumerated, e.g. a sitemap page).
 *
 * WEIGHT VALUES — ASSUMPTION, NOT MEASURED. These are the addendum-1
 * §1.5.3 worked-example weights (the illustrative calibrated set), kept
 * here as the single source of truth for every app that counts or prices
 * SWU, so the backend meter and the platform-api rate card can never
 * drift apart. The real values come from the k6 benchmark (MP-2) + 30
 * days of Tier-1 metering; until then the SWU rate stays
 * assumption-grade / EXAMPLE and no price is derived from it
 * (APPROVE THE ARCHITECTURE — HOLD THE PRICES, G5).
 *
 * The binary R_u/R_c model (v2 §5.4) is RETIRED as a billing input:
 * it overcharges 1-miss renders by up to +79% and undercharges
 * fully-cold renders by up to −37%, systematically regressive
 * (add. 1 §1.7). R_u/R_c survive only as the sampled V13 cache-hit
 * ratio, which is a reporting metric, not a billing input.
 */
export interface SwuWeights {
  /** Weight of one render with zero misses (warm render base cost). */
  wBase: number;
  /** Weight of one heavy miss (product list / by-slug / cards fetch). */
  wHeavy: number;
  /** Weight of one medium miss (catalog/config metadata fetch). */
  wMedium: number;
  /** Weight of one light miss (single cheap indexed query: reviews, size-chart). */
  wLight: number;
  /** Weight of one browser API call. */
  wApi: number;
  /** Weight of one enumeration unit (100 products enumerated). */
  wEnum: number;
}

/** Raw SWU counters, per tenant per day. One counting point each. */
export interface SwuCounters {
  /** Total renders (all cache states), from the storefront proxy. */
  renders: number;
  /** Heavy-tier Data-Cache misses (backend list/detail fetches). */
  missHeavy: number;
  /** Medium-tier Data-Cache misses (catalog/config metadata fetches). */
  missMedium: number;
  /** Light-tier Data-Cache misses (single cheap indexed query). */
  missLight: number;
  /** Browser API calls (reads on public storefront endpoints). */
  apiCalls: number;
  /** Enumeration units (per 100 products enumerated by sitemap/feeds). */
  enumUnits: number;
}

export const EMPTY_SWU_COUNTERS: SwuCounters = {
  renders: 0,
  missHeavy: 0,
  missMedium: 0,
  missLight: 0,
  apiCalls: 0,
  enumUnits: 0,
};

/**
 * The weight set in force. The version tag is stamped on every SWU
 * computation so a later re-calibration is traceable: a SWU count is
 * meaningless without the weights that produced it.
 */
export const SWU_WEIGHTS_VERSION = 'assumption-2026-12-01';

/**
 * ASSUMPTION worked-example weights (add. 1 §1.5.3, all numbers
 * ASSUMPTION — illustrative only). Normalised by the directly measured
 * reference cost of 170 CPU-ms for a fleet-average uncached render.
 */
export const SWU_WEIGHTS: SwuWeights = {
  wBase: 0.5,
  wHeavy: 0.25,
  wMedium: 0.11,
  wLight: 0.06,
  wApi: 0.28,
  wEnum: 1.5,
};

/**
 * Billable SWU from raw counters (add. 1 §1.5.1). Pure — the same
 * function the backend meter and the platform-api rate card use, so a
 * count and a price can never disagree about the weights.
 *
 * The per-render sum collapses into aggregate counters because
 * addition is commutative (add. 1 §1.7.3): no per-render joining is
 * needed, and each counter has a single counting point.
 */
export function computeSwu(
  counters: SwuCounters,
  weights: SwuWeights = SWU_WEIGHTS,
): number {
  const swu =
    weights.wBase * counters.renders +
    weights.wHeavy * counters.missHeavy +
    weights.wMedium * counters.missMedium +
    weights.wLight * counters.missLight +
    weights.wApi * counters.apiCalls +
    weights.wEnum * counters.enumUnits;
  // Counters are integers; weights are 2dp. Round to 2dp so the stored
  // count is stable — the per-SWU price is pool-derived, so a weight
  // change redistributes cost between tenants rather than changing the
  // total (add. 1 §1.5.4). Full precision is kept inside the rate
  // card (V2-C8); this is the stored count, not a display rounding.
  return Math.round((swu + Number.EPSILON) * 100) / 100;
}
