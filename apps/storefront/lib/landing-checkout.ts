import { getLandingAttribution } from "./attribution";
import { resolveCatalogId } from "./catalog-id";
import { trackAddToCart, trackEvent } from "./tracking";
import { normalizePhone } from "./phone-utils";
import { getCookie, getOrCreateCtxId } from "./tracking-client";

/**
 * Landing checkout parity helpers — shared by the platform checkout
 * form (template + custom mount) and the custom-code bridge parent.
 * Everything here runs in the PARENT page, never in the sandbox:
 * attribution/session/device are first-party parent signals, and the
 * incomplete-lead POST is a same-origin parent call, so the customer
 * IP the backend sees is the real visitor IP (proxy-forwarded), not
 * a sandbox/proxy address.
 */

export interface CheckoutSignals {
  attribution?: Record<string, unknown>;
  device: Record<string, unknown>;
  trackingSessionId?: string;
  ctxId?: string;
  fbp?: string;
  fbc?: string;
}

export function collectDevice(): Record<string, unknown> {
  if (typeof window === "undefined") return {};
  const nav = window.navigator;
  return {
    screen: `${window.screen?.width ?? 0}x${window.screen?.height ?? 0}`,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    pixelRatio: window.devicePixelRatio || 1,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    language: nav.language,
    platform: nav.platform,
    touch: "ontouchstart" in window || nav.maxTouchPoints > 0,
    deviceType: window.innerWidth < 768 ? "mobile" : "desktop",
  };
}

export function collectCheckoutSignals(): CheckoutSignals {
  const attribution = getLandingAttribution();
  const ctxId = getOrCreateCtxId() || undefined;
  return {
    ...(attribution ? { attribution: { ...attribution } } : {}),
    device: collectDevice(),
    ...(ctxId ? { trackingSessionId: ctxId, ctxId } : {}),
    ...(getCookie("_fbp") ? { fbp: getCookie("_fbp") } : {}),
    ...(getCookie("_fbc") ? { fbc: getCookie("_fbc") } : {}),
  };
}

const FINGERPRINT_KEY = "ecomate_lead_fingerprint_v1";

/** Stable per-tab lead identity so repeat captures update one lead. */
export function leadFingerprint(): string {
  try {
    let fp = sessionStorage.getItem(FINGERPRINT_KEY);
    if (!fp) {
      fp = `landing-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      sessionStorage.setItem(FINGERPRINT_KEY, fp);
    }
    return fp;
  } catch {
    return `landing-${getOrCreateCtxId() || "anon"}`;
  }
}

export interface LeadCaptureInput {
  name?: string;
  phone?: string;
  email?: string;
  address?: string;
  district?: string;
  thana?: string;
  paymentMethod?: string;
  items?: { id: string; name?: string; price?: number; quantity: number; image?: string }[];
  source?: string;
}

/**
 * Build the POST /api/checkout-leads body. An invalid/partial phone is
 * omitted (the backend rejects the whole lead on a bad phone); the
 * lead is still captured once a valid number appears. Returns null
 * when there is nothing worth capturing yet.
 */
export function buildLeadPayload(
  input: LeadCaptureInput,
  signals: CheckoutSignals,
  fingerprint: string,
): Record<string, unknown> | null {
  // One phone behavior everywhere (Classic checkout): accept
  // +880/880/01/1… with spaces/dashes/hyphens, store +880…
  const validPhone = normalizePhone(input.phone || "") || undefined;
  const name = input.name?.trim() || undefined;
  if (!validPhone && !name) return null;
  return {
    ...(validPhone ? { phone: validPhone } : {}),
    ...(name ? { name } : {}),
    ...(input.email?.trim() ? { email: input.email.trim() } : {}),
    address: {
      ...(input.address?.trim() ? { fullAddress: input.address.trim() } : {}),
      ...(input.district ? { district: input.district } : {}),
      ...(input.thana ? { thana: input.thana } : {}),
    },
    items: (input.items || []).filter((i) => i.id && i.quantity > 0),
    ...(input.paymentMethod ? { paymentMethod: input.paymentMethod } : {}),
    fingerprint,
    ...(signals.ctxId ? { ctxId: signals.ctxId } : {}),
    ...(signals.fbp ? { fbp: signals.fbp } : {}),
    ...(signals.fbc ? { fbc: signals.fbc } : {}),
    ...(signals.attribution ? { attribution: signals.attribution } : {}),
    device: signals.device,
    payload: { source: input.source || "landing" },
  };
}

/** Fire-and-forget incomplete-lead capture. Never blocks checkout. */
export function captureIncompleteLead(input: LeadCaptureInput): void {
  try {
    const payload = buildLeadPayload(
      input,
      collectCheckoutSignals(),
      leadFingerprint(),
    );
    if (!payload) return;
    void fetch("/api/checkout-leads", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch((err) => { console.error('Request failed:', err); });
  } catch {
    /* lead capture must never break checkout */
  }
}

export interface PublicGateway {
  code: string;
  name: string;
  paymentOptionType: string;
  enabled?: boolean;
}

/**
 * Payment choices the landing form may offer: only gateways the
 * tenant enabled AND whose payment option is enabled in checkout
 * config. COD is offered only when its option is enabled.
 */
export function availableGateways(
  gateways: PublicGateway[],
  paymentOptions?: Record<string, boolean>,
): PublicGateway[] {
  return (gateways || []).filter(
    (g) =>
      g.enabled !== false &&
      (!paymentOptions || paymentOptions[g.paymentOptionType] !== false),
  );
}

/** One landing order line, as the order context / checkout payloads carry it. */
export interface LandingTrackLine {
  productId: string;
  variantId?: string;
  productName?: string;
  quantity: number;
  price: number;
}

/**
 * Catalog id for a landing line: the parent product registry
 * (window.EcoMate.products, set by the template/custom renderers)
 * carries sku/variants; without it the internal id is the only
 * honest identifier (same fallback as the tracking bridge).
 */
export function landingLineCatalogId(line: LandingTrackLine): string {
  try {
    const registry: any[] =
      (typeof window !== "undefined" && (window as any).EcoMate?.products) || [];
    const product = registry.find((p) => p?.id === line.productId);
    if (product) {
      const variant = line.variantId
        ? product.variants?.find((v: any) => v?.id === line.variantId)
        : undefined;
      return resolveCatalogId(product, variant);
    }
  } catch { /* registry is best-effort */ }
  return line.productId;
}

/** Shared Meta-shaped funnel payload (InitiateCheckout / Purchase). */
export function buildLandingFunnelData(
  lines: LandingTrackLine[],
  currency: string,
): Record<string, unknown> {
  const active = lines.filter((l) => l.productId && l.quantity > 0);
  const contents = active.map((l) => ({
    id: landingLineCatalogId(l),
    quantity: l.quantity,
    item_price: l.price,
  }));
  return {
    value: active.reduce((s, l) => s + l.price * l.quantity, 0),
    currency: currency || "BDT",
    content_type: "product",
    content_ids: [...new Set(contents.map((c) => c.id))],
    content_name: active[0]?.productName,
    num_items: active.reduce((s, l) => s + l.quantity, 0),
    contents,
  };
}

/** Material signature: same lines+quantities+value = same checkout. */
export function landingCheckoutSignature(lines: LandingTrackLine[]): string {
  return lines
    .filter((l) => l.quantity > 0)
    .map((l) => `${l.productId}:${l.variantId || ""}:${l.quantity}:${l.price}`)
    .join("|");
}

/**
 * InitiateCheckout for a landing checkout, deduped by material
 * signature + journey ctx (refresh/re-render of the same bill keeps
 * one event_id; a material change mints a new one) — the same
 * contract as the website checkout page.
 */
export function fireLandingInitiateCheckout(
  lines: LandingTrackLine[],
  currency: string,
  userData?: Record<string, unknown>,
): void {
  const signature = landingCheckoutSignature(lines);
  if (!signature) return;
  const ctx = getOrCreateCtxId();
  let hash = 0;
  for (let i = 0; i < signature.length; i++) {
    hash = ((hash << 5) - hash + signature.charCodeAt(i)) | 0;
  }
  trackEvent(
    "InitiateCheckout",
    buildLandingFunnelData(lines, currency),
    { country: "BD", ...(userData || {}) } as any,
    `initiate_checkout_${(hash >>> 0).toString(36)}_${ctx.slice(-8)}`,
  );
}

/**
 * Purchase for a placed landing order. The canonical event_id
 * purchase_{order.id} matches the website thank-you page, so the
 * browser Pixel and the server CAPI mirror dedup as one event and
 * validated-mode dispatch has a snapshot to release. Value is the
 * server order total (delivery/coupon included), never the
 * client-side estimate, when the response carries it.
 */
export function fireLandingPurchase(
  order: { id: string; displayId?: string; total?: number | string | null },
  lines: LandingTrackLine[],
  currency: string,
  userData?: Record<string, unknown>,
): void {
  if (!order?.id) return;
  const data = buildLandingFunnelData(lines, currency);
  const total = Number(order.total);
  if (Number.isFinite(total) && total > 0) data.value = total;
  trackEvent(
    "Purchase",
    { ...data, order_id: order.displayId || order.id },
    { country: "BD", ...(userData || {}) } as any,
    `purchase_${order.id}`,
  );
}

/** AddToCart when a landing quantity genuinely increases. */
export function fireLandingAddToCart(
  line: LandingTrackLine,
  quantityAdded: number,
  currency: string,
): void {
  if (quantityAdded <= 0) return;
  trackAddToCart({
    contentId: landingLineCatalogId(line),
    contentName: line.productName,
    unitPrice: line.price,
    quantityAdded,
    currency: currency || "BDT",
    country: "BD",
  });
}
