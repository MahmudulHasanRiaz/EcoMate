/**
 * Lazy bridge-extension notify seam (Bridge v1 extensions §1/§2/§3/§5).
 *
 * Coupon/shipping/settings/payment/review mutations live in modules that
 * must not import StoresModule (import-cycle risk — StoresModule is
 * imported by stock/inventory/orders). They resolve
 * BridgeConfigPushService lazily via ModuleRef (strict:false; the service
 * is exported from StoresModule) and fire-and-forget. Every helper here
 * swallows all errors: a bridge store being down must never fail the
 * originating mutation.
 */
import type { ModuleRef } from '@nestjs/core';
import { BridgeConfigPushService } from './bridge-config-push.service';

function resolve(
  moduleRef?: ModuleRef,
): BridgeConfigPushService | undefined {
  try {
    return moduleRef?.get(BridgeConfigPushService, { strict: false });
  } catch {
    return undefined;
  }
}

/** Coupons/currency/shipping changed → push config to custom stores. */
export function notifyBridgeConfigChanged(moduleRef?: ModuleRef): void {
  try {
    void resolve(moduleRef)
      ?.pushConfigToCustomStores()
      .catch(() => undefined);
  } catch {
    /* never throw into the mutation */
  }
}

/** Manual payment verified/rejected → push verdict to the origin store. */
export function notifyBridgePaymentVerdict(
  moduleRef: ModuleRef | undefined,
  orderId: string,
  status: 'paid' | 'rejected',
): void {
  try {
    void resolve(moduleRef)
      ?.pushPaymentVerdict(orderId, status)
      .catch(() => undefined);
  } catch {
    /* never throw into the mutation */
  }
}

/** Review approved (or about to be deleted = rejected) → push to stores. */
export function notifyBridgeReview(
  moduleRef: ModuleRef | undefined,
  reviewId: string,
  statusOverride?: 'rejected',
): void {
  try {
    void resolve(moduleRef)
      ?.pushReviewById(reviewId, statusOverride)
      .catch(() => undefined);
  } catch {
    /* never throw into the mutation */
  }
}
