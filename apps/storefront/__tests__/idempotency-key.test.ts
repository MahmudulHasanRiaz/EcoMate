import { beforeEach, describe, expect, it } from 'vitest';
import {
  checkoutIdempotencyKey,
  clearCheckoutIdempotencyKey,
} from '@/lib/idempotency-key';

// Double-order fix: one key per checkout attempt. Retry and
// refresh reuse it (backend dedupes); a changed cart or a
// completed checkout mints a fresh attempt.
describe('checkoutIdempotencyKey', () => {
  beforeEach(() => sessionStorage.clear());

  it('reuses the same key for retries of one attempt', () => {
    const first = checkoutIdempotencyKey('storefront-checkout', 'cart-a');
    const retry = checkoutIdempotencyKey('storefront-checkout', 'cart-a');
    expect(first).toBeTruthy();
    expect(retry).toBe(first);
  });

  it('mints a new key when the cart changes', () => {
    const first = checkoutIdempotencyKey('storefront-checkout', 'cart-a');
    const changed = checkoutIdempotencyKey('storefront-checkout', 'cart-b');
    expect(changed).not.toBe(first);
  });

  it('scopes keys per surface and clears after success', () => {
    const checkout = checkoutIdempotencyKey('storefront-checkout', 'cart-a');
    const landing = checkoutIdempotencyKey('landing-template', 'cart-a');
    expect(landing).not.toBe(checkout);
    clearCheckoutIdempotencyKey('storefront-checkout');
    const nextOrder = checkoutIdempotencyKey('storefront-checkout', 'cart-a');
    expect(nextOrder).not.toBe(checkout);
  });
});
