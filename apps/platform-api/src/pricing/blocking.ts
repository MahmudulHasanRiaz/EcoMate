/**
 * Strict blocking (design §9) — pure resolution.
 *
 * The platform computes `blockedAreas` per tenant at registry-build time
 * from (subscription status, graceEndsAt, effective blocking config) and
 * ships it in the registry record. The backend does not compute billing
 * state — it enforces what the registry says.
 *
 * Resolution: tenant override > plan `blocking` block > platform default
 * (grace_then_block, areas [] — today's behaviour: nothing area-blocked).
 *
 * R-4 (record §1.4; v2.1 §3.5): the blockable set EXCLUDES order intake,
 * storefront serving, POS with recent orders, order fulfilment, the
 * subscription hub, and data export. The console enforces that `orders`
 * and `storefront_checkout` cannot be selected as blocked areas — and
 * this module enforces it server-side too: any config naming them is
 * sanitised here (defence in depth), so a stale or hand-written row can
 * never block revenue. Revenue writes are never blocked (R-14) — the
 * backend guard exempts them outright.
 *
 * Never Pause Policy (G13, with the C2b carve-out): no automated system
 * may stop/throttle/degrade order intake or storefront serving for
 * usage/overage/unpaid. The C2b prepaid quota-end pause is the separate,
 * decided carve-out (quota exhaustion, not a throttle) and is enforced
 * through the quota state, never through this blocked-areas list.
 */
import {
  BlockingArea,
  BlockingConfig,
  BlockingMode,
} from './pricing-document';

/**
 * Areas that can NEVER be selected as blocked areas (R-4). `orders` is
 * order intake and `storefront_checkout` is storefront serving — both
 * are revenue writes (R-14) and stay up under the Never Pause Policy.
 */
export const FORBIDDEN_BLOCKING_AREAS: readonly BlockingArea[] = [
  'orders',
  'storefront_checkout',
] as const;

/** True when the area may never appear in a blocking config (R-4). */
export function isForbiddenBlockingArea(
  area: string,
): area is (typeof FORBIDDEN_BLOCKING_AREAS)[number] {
  return (FORBIDDEN_BLOCKING_AREAS as readonly string[]).includes(area);
}

/**
 * Strip forbidden (R-4) and unknown areas from a candidate list. The
 * single choke point for every blocking config that reaches the
 * registry — plan configs, tenant overrides, and direct writes all
 * flow through here.
 */
export function sanitizeBlockedAreas(
  areas: readonly string[],
): BlockingArea[] {
  return areas.filter(
    (area): area is BlockingArea =>
      (Object.keys(BLOCKING_AREA_LABELS) as string[]).includes(area) &&
      !isForbiddenBlockingArea(area),
  );
}

/** Platform default: nothing area-blocked (today's behaviour). */
export const DEFAULT_BLOCKING: BlockingConfig = {
  mode: 'grace_then_block',
  blockedAreas: [],
};

/** Plain-language labels for the 403 message + tenant plan page. */
export const BLOCKING_AREA_LABELS: Record<BlockingArea, string> = {
  orders: 'order creation',
  pos: 'POS sales',
  storefront_checkout: 'storefront checkout',
  products: 'product creation',
  admin_writes: 'workspace changes',
};

export function resolveBlockingConfig(input: {
  planBlocking?: BlockingConfig | null;
  override?: { mode: string; blockedAreas: string[] } | null;
}): BlockingConfig {
  if (input.override) {
    return {
      mode: (input.override.mode === 'block_immediately'
        ? 'block_immediately'
        : 'grace_then_block') as BlockingMode,
      // R-4: forbidden areas are stripped even from a stored override —
      // a row written before the guard (or by hand) can never block
      // order intake or storefront checkout.
      blockedAreas: sanitizeBlockedAreas(input.override.blockedAreas ?? []),
    };
  }
  if (input.planBlocking) {
    return {
      mode: input.planBlocking.mode,
      blockedAreas: sanitizeBlockedAreas(input.planBlocking.blockedAreas),
      posGraceOrders: input.planBlocking.posGraceOrders,
    };
  }
  return { ...DEFAULT_BLOCKING, blockedAreas: [] };
}

/**
 * The areas actually blocked right now for a tenant.
 *
 * - Not PAST_DUE → nothing blocked (ACTIVE/TRIAL tenants are never
 *   area-blocked; SUSPENDED tenants are blocked wholesale by the guard's
 *   access-state check, so the area list is moot there).
 * - block_immediately → blocked the moment the tenant is PAST_DUE.
 * - grace_then_block → blocked only after graceEndsAt. A PAST_DUE tenant
 *   with no graceEndsAt set has no grace window to honour — blocked.
 */
export function resolveBlockedAreas(input: {
  subscriptionStatus?: string | null;
  tenantStatus?: string | null;
  graceEndsAt?: Date | string | null;
  config: BlockingConfig;
  now?: Date;
}): BlockingArea[] {
  const isPastDue =
    String(input.subscriptionStatus ?? '').toUpperCase() === 'PAST_DUE' ||
    String(input.tenantStatus ?? '').toUpperCase() === 'PAST_DUE';
  if (!isPastDue) return [];
  // R-4 defence in depth: even a config that bypassed
  // resolveBlockingConfig can never yield a forbidden area here.
  const areas = sanitizeBlockedAreas(input.config.blockedAreas);
  if (areas.length === 0) return [];

  if (input.config.mode === 'block_immediately') {
    return [...areas];
  }
  const now = input.now ?? new Date();
  if (!input.graceEndsAt) return [...areas];
  const graceEnd = new Date(input.graceEndsAt);
  if (Number.isNaN(graceEnd.getTime())) return [...areas];
  return now > graceEnd ? [...areas] : [];
}
