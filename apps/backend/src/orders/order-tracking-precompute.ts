import type { EligibilityResult } from '../tracking/tracking-eligibility-gate';

/**
 * Packet26-B — tracking eligibility/config/ctx precompute-before-tx
 * for orders.create (packet25-D design §4C, packet25 refusal
 * blocker 2).
 *
 * Before this, firePurchaseInstant/fireOrderPlacedEvent ran INSIDE
 * create()'s Prisma tx but read eligibilityGate.checkOrderEvent +
 * trackingSettings.buildConfigSnapshot + trackingContext.getByCtxId
 * via Prisma OUTSIDE the tx (separate pool connections). A future
 * orders.create whole-tx SQL closure (one withTenant tx) cannot
 * make those reads mid-tx, so they are now precomputed BEFORE the
 * tx in create() and passed in — POS sale-create precedent
 * (packet24-C tracking config precompute). The capture write
 * itself still joins the caller tx via the packet25-C
 * 'tracking.capture' leaf / Prisma capture dual path, flag OFF
 * unchanged.
 *
 * PINNED QUIRK (preserve, do not "fix" here): inside create()'s
 * tx the eligibility gate read the order through the outer Prisma
 * client, where the uncommitted order is invisible, so it always
 * hit the gate's order-not-found branch and returned eligible —
 * for EVERY source (staff MANUAL, external ingest, phone/lead),
 * regardless of the tracking_send_* source policy. The only
 * create-path suppression today is the explicit BR-24
 * skipPurchaseTracking flag in create(). Precomputing eligibility
 * honestly from dto source fields would silently stop instant
 * Purchase/OrderPlaced for staff-created orders (MANUAL default
 * off) — a product behaviour change nobody approved. So the
 * precomputed eligibility is exactly the gate's not-found result,
 * constructed without a DB read. Changing this is a Boss decision
 * (source policy at create), not a migration detail.
 *
 * Error semantics preserved at the in-tx consumption point:
 * - config snapshot build failure is CAPTURED, not thrown
 *   pre-tx, and rethrown where buildCanonicalOrderTrackingData
 *   would have thrown inside the tx: instant Purchase propagates
 *   (whole order rolls back), OrderPlaced swallows/logs (order
 *   commits). Throwing pre-tx would also change which error wins
 *   when the order itself would fail validation inside the tx.
 * - ctx lookup failure stays best-effort: trackingContext null,
 *   identity falls back to order attribution, exactly as the
 *   in-tx catch did. A null here means "precomputed, none/failed"
 *   — consumers must NOT retry the lookup inside the tx.
 * - config failure skips the ctx lookup, matching today's order
 *   (config built before ctx freeze in buildCanonical...).
 * Timing race accepted (POS precedent): config/ctx are read
 * moments earlier than before; a settings/context change landing
 * between precompute and capture is no longer seen by this order.
 */

/** TrackingContext row fields the identity freeze consumes. */
export interface PrecomputedTrackingContext {
  ip?: string | null;
  userAgent?: string | null;
  url?: string | null;
  referrer?: string | null;
  externalId?: string | null;
  identifiers?: unknown;
}

export interface PrecomputedOrderTracking {
  /** Always-eligible quirk result for instant Purchase (see header). */
  purchaseEligibility: EligibilityResult;
  /** Always-eligible quirk result for OrderPlaced (see header). */
  orderPlacedEligibility: EligibilityResult;
  /** buildConfigSnapshot() result, or null when configError is set. */
  configSnapshot: Record<string, unknown> | null;
  /** Captured config build failure; rethrown in-tx, never pre-tx. */
  configError: unknown;
  /** Frozen ctx row, or null when absent/lookup failed/config failed. */
  trackingContext: PrecomputedTrackingContext | null;
}

export interface OrderTrackingPrecomputeDeps {
  buildConfigSnapshot: () => Promise<Record<string, unknown>>;
  getTrackingContext: (
    ctxId: string,
  ) => Promise<PrecomputedTrackingContext | null>;
}

/**
 * The eligibility gate's order-not-found result, verbatim
 * (tracking-eligibility-gate.ts checkOrderEvent). metadata.orderId
 * is empty because the order does not exist yet at precompute
 * time; consumers only read eligible/reason.
 */
export function uncommittedCreateEligibility(): EligibilityResult {
  return {
    eligible: true,
    category: 'DIRECT_WEBSITE',
    configKey: 'N/A',
    configValue: true,
    reason: 'Order not found - allowing tracking (dispatch will handle error)',
    metadata: { orderId: '' },
  };
}

export async function precomputeOrderCreateTracking(
  deps: OrderTrackingPrecomputeDeps,
  input: { trackingSessionId?: string | null },
): Promise<PrecomputedOrderTracking> {
  const purchaseEligibility = uncommittedCreateEligibility();
  const orderPlacedEligibility = uncommittedCreateEligibility();

  let configSnapshot: Record<string, unknown> | null = null;
  let configError: unknown = null;
  try {
    configSnapshot = await deps.buildConfigSnapshot();
  } catch (err) {
    configError = err;
  }

  let trackingContext: PrecomputedTrackingContext | null = null;
  if (configError === null && input.trackingSessionId) {
    try {
      trackingContext =
        (await deps.getTrackingContext(input.trackingSessionId)) ?? null;
    } catch {
      // Best-effort freeze, as in-tx before: dispatcher falls back
      // to live context / attribution identity.
      trackingContext = null;
    }
  }

  return {
    purchaseEligibility,
    orderPlacedEligibility,
    configSnapshot,
    configError,
    trackingContext,
  };
}
