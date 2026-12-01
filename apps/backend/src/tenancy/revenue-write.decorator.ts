import { SetMetadata } from '@nestjs/common';

export const REVENUE_WRITE_KEY = 'revenueWrite';

/**
 * Marks a route as a revenue write (R-14): order intake, fulfilment,
 * dispatch, payment-proof submission and the subscription hub. The
 * subscription guard NEVER blocks these for usage/overage/unpaid —
 * only a terminally closed tenant (CANCELLED/DELETED) still blocks
 * them. The Never Pause Policy (with the C2b carve-out) lives here:
 * no automated system may stop order intake or storefront serving
 * outside C2b, and C2b itself only ever blocks the back office and
 * (after grace) POS — never the storefront.
 *
 * POS order creation carries BOTH @RevenueWrite and
 * @BillingArea('pos'): the guard applies the C2b grace check to it
 * instead of the full bypass (grace remaining → allow, grace
 * exhausted → 403 with the C2b message).
 */
export const RevenueWrite = () => SetMetadata(REVENUE_WRITE_KEY, true);
