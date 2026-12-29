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
