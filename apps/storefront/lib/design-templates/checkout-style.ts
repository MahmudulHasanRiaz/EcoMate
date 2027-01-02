/**
 * A4 checkout design variant (Boss 2026-12-29, WooCommerce
 * model): the template owns the checkout DESIGN (page layout +
 * payment popup presentation); the engine owns every field,
 * validation rule, total and payment flow — a variant only
 * rearranges/restyles engine regions, 100% same logic.
 * Values mirror builder-schema.ts / Rust theme_document.rs;
 * kept dependency-free so the checkout bundle stays lean.
 * Unknown/absent = Classic split + centred popup (zero change).
 */
export type CheckoutVariant = "classic-split" | "single-column" | "summary-first";
export type CheckoutPopupStyle = "center" | "bottom-sheet" | "full-screen";

export interface CheckoutStyle {
  variant: CheckoutVariant;
  popup: CheckoutPopupStyle;
}

export const CHECKOUT_VARIANTS: readonly CheckoutVariant[] = [
  "classic-split", "single-column", "summary-first",
];
export const CHECKOUT_POPUP_STYLES: readonly CheckoutPopupStyle[] = [
  "center", "bottom-sheet", "full-screen",
];

export function checkoutStyleFromDocument(doc: unknown): CheckoutStyle {
  const group = (doc as { checkout?: unknown } | null)?.checkout as
    | { variant?: unknown; settings?: { popup?: unknown } }
    | undefined;
  const variant = CHECKOUT_VARIANTS.includes(group?.variant as CheckoutVariant)
    ? (group!.variant as CheckoutVariant)
    : "classic-split";
  const popup = CHECKOUT_POPUP_STYLES.includes(
    group?.settings?.popup as CheckoutPopupStyle,
  )
    ? (group!.settings!.popup as CheckoutPopupStyle)
    : "center";
  return { variant, popup };
}

/**
 * Checkout presentation mode (Boss 2027-01-02): merchant chooses
 * in theme settings — "page" = Classic checkout page, "popup" =
 * the theme's own Place Order popup (Food Space co-box). Same
 * engine either way (useCheckoutEngine); only presentation
 * differs. Absent mode: Food documents default to popup (the
 * template's Space behaviour), everything else page. Popup is
 * only honoured for templates that ship a popup design (food);
 * other templates fall back to the page, never a broken modal.
 */
export type CheckoutMode = "page" | "popup";
export const CHECKOUT_POPUP_EVENT = "ecomate:open-checkout-popup";

export function checkoutModeFromDocument(doc: unknown): CheckoutMode {
  const d = doc as {
    templateId?: unknown;
    checkout?: { settings?: { mode?: unknown } };
  } | null;
  const mode = d?.checkout?.settings?.mode;
  if (mode === "page") return "page";
  if (mode === "popup") return d?.templateId === "food" ? "popup" : "page";
  return d?.templateId === "food" ? "popup" : "page";
}

/** Route a checkout entry point by theme mode. Returns true when
 *  the popup host took it; false = caller navigates to /checkout. */
export function openCheckoutPopup(doc: unknown): boolean {
  if (typeof window === "undefined") return false;
  if (checkoutModeFromDocument(doc) !== "popup") return false;
  window.dispatchEvent(new CustomEvent(CHECKOUT_POPUP_EVENT));
  return true;
}
