import { getLandingAttribution } from "./attribution";
import { foldBanglaDigits } from "./phone-utils";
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

const BD_PHONE = /^(?:\+?880|0)?1[3-9]\d{8}$/;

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
  const phone = foldBanglaDigits(input.phone || "").replace(/[\s-]/g, "");
  const validPhone = BD_PHONE.test(phone) ? phone : undefined;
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
