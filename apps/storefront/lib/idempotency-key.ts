/**
 * Checkout idempotency key (double-order fix, Boss 2026-12-30).
 *
 * One key per checkout ATTEMPT: minted on the first submit,
 * reused by every retry of that same attempt (double-tap,
 * network retry, page refresh mid-submit), so the backend
 * returns the first order instead of creating a duplicate.
 * The key lives in sessionStorage keyed by a fingerprint of
 * the cart contents: refresh keeps it, changing the cart
 * mints a fresh one, and a completed checkout clears it so
 * the next order is a new attempt.
 */

function mintKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random()
    .toString(36)
    .slice(2)}`;
}

const storageKey = (scope: string) => `ecomate-idem:${scope}`;

export function checkoutIdempotencyKey(scope: string, fingerprint: string): string {
  try {
    const raw = sessionStorage.getItem(storageKey(scope));
    if (raw) {
      const saved = JSON.parse(raw) as { fingerprint?: string; key?: string };
      if (saved.fingerprint === fingerprint && saved.key) return saved.key;
    }
    const key = mintKey();
    sessionStorage.setItem(storageKey(scope), JSON.stringify({ fingerprint, key }));
    return key;
  } catch {
    // Storage unavailable (private mode): a fresh key still
    // dedupes the in-flight submit via the caller's payload;
    // only refresh-retry loses protection.
    return mintKey();
  }
}

export function clearCheckoutIdempotencyKey(scope: string): void {
  try {
    sessionStorage.removeItem(storageKey(scope));
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}
