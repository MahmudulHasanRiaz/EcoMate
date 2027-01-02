/** Per-landing district/thana checkout field modes.
 * inherit = website override / General default (config.checkout);
 * off = hidden + never required; optional = shown, not required;
 * required = shown + required. Stored trackingJson.checkoutFields. */
export type CheckoutFieldMode = "inherit" | "off" | "optional" | "required";
export type CheckoutExpandMode = "inherit" | "expanded" | "collapsed";
export interface LandingCheckoutFields {
  district?: CheckoutFieldMode; thana?: CheckoutFieldMode;
  coupon?: CheckoutExpandMode; notes?: CheckoutExpandMode;
}
export interface ResolvedCheckoutFields {
  districtEnabled: boolean; districtRequired: boolean;
  thanaEnabled: boolean; thanaRequired: boolean;
  couponDefaultExpanded: boolean; notesDefaultExpanded: boolean;
}
const MODES = new Set(["inherit", "off", "optional", "required"]);
export function parseCheckoutFieldMode(v: unknown): CheckoutFieldMode {
  return typeof v === "string" && MODES.has(v) ? (v as CheckoutFieldMode) : "inherit";
}
function apply(mode: CheckoutFieldMode, enabled: boolean, required: boolean) {
  if (mode === "off") return { enabled: false, required: false };
  if (mode === "optional") return { enabled: true, required: false };
  if (mode === "required") return { enabled: true, required: true };
  return { enabled, required: enabled && required };
}
export function resolveCheckoutFields(
  base: { districtEnabled?: boolean; districtRequired?: boolean; thanaEnabled?: boolean; thanaRequired?: boolean; couponDefaultExpanded?: boolean; notesDefaultExpanded?: boolean } | null | undefined,
  landing: LandingCheckoutFields | null | undefined,
): ResolvedCheckoutFields {
  const d = apply(parseCheckoutFieldMode(landing?.district), base?.districtEnabled !== false, base?.districtRequired === true);
  const t = apply(parseCheckoutFieldMode(landing?.thana), base?.thanaEnabled !== false, base?.thanaRequired === true);
  // Thana options are scoped by district: no district, no thana.
  const thanaEnabled = d.enabled && t.enabled;
  const expand = (mode: unknown, baseVal?: boolean) =>
    mode === "expanded" ? true : mode === "collapsed" ? false : baseVal === true;
  return { districtEnabled: d.enabled, districtRequired: d.required, thanaEnabled, thanaRequired: thanaEnabled && t.required,
    couponDefaultExpanded: expand(landing?.coupon, base?.couponDefaultExpanded),
    notesDefaultExpanded: expand(landing?.notes, base?.notesDefaultExpanded) };
}
