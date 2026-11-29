/**
 * Packing scan routing — the boundary between the ORDER step and the ITEM
 * (product verification) step. Server-side port of the admin's
 * `apps/admin/src/features/packing/packing-scan.ts` (same regex, same URL
 * extraction), so a camera leak from the order step is ignored silently
 * here too instead of producing a wrong-SKU error.
 *
 * Incident (2026-10-21, production phone): the order QR was decoded ~10x per
 * second. The order step consumed it, but the camera session deliberately
 * survives the order → item transition, so the SAME value kept arriving at
 * the item step and produced an endless stream of "Wrong Product!" toasts.
 * The rule that stops it: an order reference (an ORD-/RTN- id, or a
 * storefront order URL) that reaches the item step is IGNORED SILENTLY —
 * it is a leak from the order step, never a wrong-SKU error.
 */

/** Order/return identifiers the packing screens understand. */
export const ORDER_REF_RE = /^(ORD|RTN)-\d{6}-\d{4}$/i;

/**
 * The order identifier inside a scanned value, or null when the value is not
 * an order reference. Handles plain ids AND storefront order URLs
 * (`https://www.avelto.bd/orders/ORD-261021-0023`, `?id=ORD-…`).
 */
export function extractOrderReference(raw: string): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  if (ORDER_REF_RE.test(value)) return value.toUpperCase();
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    const candidates = [
      url.searchParams.get('id'),
      url.searchParams.get('displayId'),
      url.searchParams.get('orderId'),
      url.searchParams.get('order'),
      ...url.pathname.split('/').filter(Boolean),
    ];
    for (const candidate of candidates) {
      const hit = (candidate ?? '').trim().match(ORDER_REF_RE);
      if (hit) return hit[0].toUpperCase();
    }
  } catch {
    /* not a URL — not an order reference */
  }
  return null;
}

/** Is this scanned value an order reference (id or order URL)? */
export function isOrderReference(raw: string): boolean {
  return extractOrderReference(raw) !== null;
}
