"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LandingOrderProvider, useOrder, type OrderLineItem } from "./LandingOrderContext";
import nextDynamic from "next/dynamic";
const PaymentPopup = nextDynamic(() => import("@/app/(main)/checkout/PaymentPopup").then(m => m.PaymentPopup), { ssr: false });
import { CheckoutFormSection } from "./TemplateRenderer";
import { resolveCheckoutFields, type LandingCheckoutFields } from "@/lib/checkout-fields";
import {
  LANDING_MSG,
  LANDING_SANDBOX_ATTR,
  TRACK_EVENTS,
  buildSandboxDocument,
  clampSandboxHeight,
  slimLandingProducts,
  validateCheckoutPayload,
  validateLeadPayload,
  validateNavigateUrl,
} from "@/lib/landing-sandbox";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { checkoutIdempotencyKey, clearCheckoutIdempotencyKey } from "@/lib/idempotency-key";
import {
  captureIncompleteLead,
  collectCheckoutSignals,
  fireLandingInitiateCheckout,
  fireLandingPurchase,
  type LandingTrackLine,
} from "@/lib/landing-checkout";

/**
 * Custom-code landing renderer — sandboxed iframe isolation.
 *
 * Tenant HTML/CSS/JS never touches this document: it runs in an
 * opaque-origin srcDoc iframe (sandbox="allow-scripts", deliberately
 * NO allow-same-origin / allow-forms / allow-popups /
 * allow-top-navigation), so it cannot read cookies or storage, call
 * /api with the visitor's credentials, or restyle/overlay the platform
 * checkout. Commerce goes through the postMessage bridge in
 * lib/landing-sandbox.ts; this parent is the control point and
 * re-validates everything (assigned products only, parent-built order
 * payload, COD-only, rate caps) before calling the tenant-scoped
 * same-origin endpoints (/api/products, /api/orders — tenant resolved
 * from the host by proxy/backend as for every storefront call).
 *
 * The platform checkout form stays parent-rendered. When the custom
 * HTML contains #ecomate-checkout-mount, the bridge reports its
 * geometry and the form is positioned over that reserved space
 * (bridge sets the mount's min-height to the form's height); without
 * a mount — or before the bridge reports — it renders below the
 * iframe. Template ("ready-made") mode is untouched.
 */

interface MountRect {
  top: number;
  left: number;
  width: number;
}

const MAX_CHECKOUT_ATTEMPTS = 5;
const MAX_TRACK_EVENTS = 20;
const MAX_LEAD_CAPTURES = 20;
const PRODUCTS_CACHE_MS = 30_000;

export default function LandingCustomRenderer({
  html,
  css,
  js,
  products = [],
  productIds,
  currency = "BDT",
  title,
  landingSlug,
  checkoutFields,
}: {
  html: string;
  css?: string | null;
  /** Custom JS from the builder (separate field; inline <script> in html also runs, sandboxed). */
  js?: string | null;
  products?: any[];
  /** Assigned product ids — the bridge allowlist. Defaults to products' ids. */
  productIds?: string[];
  currency?: string;
  title?: string;
  landingSlug?: string;
  checkoutFields?: LandingCheckoutFields;
}) {
  const { config } = useStorefrontConfig();
  const configRef = useRef(config);
  configRef.current = config;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const checkoutRef = useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [mount, setMount] = useState<MountRect | null>(null);
  const [checkoutHeight, setCheckoutHeight] = useState(0);
  const [payPopup, setPayPopup] = useState<{ orderId: string; total: number; viewToken?: string; guestPhone?: string; guestName?: string } | null>(null);
  const setItemsRef = useRef<((items: any[]) => void) | null>(null);

  const allowedIds = useMemo(
    () =>
      new Set(
        (productIds && productIds.length > 0
          ? productIds
          : (products || []).map((p: any) => p?.id)
        ).filter((id: unknown): id is string => typeof id === "string" && !!id),
      ),
    [productIds, products],
  );

  const srcDoc = useMemo(
    () => buildSandboxDocument({ html, css, js, products, currency, title }),
    [html, css, js, products, currency, title],
  );

  const reply = useCallback((id: unknown, data?: unknown, error?: string) => {
    iframeRef.current?.contentWindow?.postMessage(
      { ns: LANDING_MSG, id, ...(error ? { error } : { data }) },
      "*",
    );
  }, []);

  // Parent-side product registry for platform tracking (tracking.ts
  // reads window.EcoMate.products) — slim products only, set by the
  // parent, never writable from the sandbox.
  useEffect(() => {
    const w = window as any;
    w.EcoMate = w.EcoMate || {};
    w.EcoMate.products = slimLandingProducts(products);
  }, [products]);

  useEffect(() => {
    let checkoutInFlight = false;
    let checkoutAttempts = 0;
    let trackCount = 0;
    let leadCount = 0;
    let productsCache: { at: number; data: unknown } | null = null;
    let productsInFlight: Promise<unknown> | null = null;

    async function loadProducts(): Promise<unknown> {
      if (productsCache && Date.now() - productsCache.at < PRODUCTS_CACHE_MS) {
        return productsCache.data;
      }
      if (!productsInFlight) {
        productsInFlight = (async () => {
          const ids = [...allowedIds].slice(0, 12);
          if (ids.length === 0) return [];
          const res = await fetch(
            `/api/products?ids=${ids.map(encodeURIComponent).join(",")}&isActive=true&perPage=12`,
            { credentials: "same-origin" },
          );
          if (!res.ok) throw new Error(`Product load failed (${res.status})`);
          const body = await res.json().catch(() => null);
          // Re-check assignment: never hand back a product the page
          // was not assigned, whatever the API returned.
          const data = slimLandingProducts(body?.data || body).filter((p) =>
            allowedIds.has(p.id),
          );
          productsCache = { at: Date.now(), data };
          return data;
        })().finally(() => {
          productsInFlight = null;
        });
      }
      return productsInFlight;
    }

    async function submitCheckout(raw: unknown): Promise<unknown> {
      if (checkoutInFlight) throw new Error("Order already in progress");
      if (checkoutAttempts >= MAX_CHECKOUT_ATTEMPTS) {
        throw new Error("Too many order attempts; please reload the page");
      }
      const cfg = configRef.current;
      const validated = validateCheckoutPayload(raw, allowedIds, {
        shippingMode: cfg?.shippingMode,
        shippingOptions: cfg?.shippingOptions,
        ...resolveCheckoutFields(cfg?.checkout, checkoutFields),
        emailRequired: cfg?.checkout?.emailRequired,
        codEnabled: cfg?.checkout?.paymentOptions?.CASH_ON_DELIVERY !== false,
        paymentOptions: cfg?.checkout?.paymentOptions,
      });
      if (!validated.ok) throw new Error(validated.error);
      checkoutInFlight = true;
      checkoutAttempts += 1;
      // Funnel lines priced from the parent registry (the sandbox
      // proposal carries no prices; the server total wins at
      // Purchase time).
      const registry: any[] = (window as any).EcoMate?.products || [];
      const trackLines: LandingTrackLine[] = (
        (validated.payload as any).items || []
      ).map((it: any) => {
        const prod = registry.find((x) => x?.id === it.productId);
        const variant = it.variantId
          ? prod?.variants?.find((v: any) => v?.id === it.variantId)
          : undefined;
        return {
          productId: it.productId,
          variantId: it.variantId,
          productName: prod?.name,
          quantity: it.quantity,
          price: Number(variant?.price ?? prod?.salePrice ?? prod?.price ?? 0) || 0,
        };
      });
      const trackUser = {
        phone: (validated.payload as any).guestPhone,
        name: (validated.payload as any).guestName,
        email: (validated.payload as any).guestEmail,
        city: (validated.payload as any).district,
      };
      // Rust DTO requires item price: parent adds registry price
      // (backend re-derives; sandbox price never trusted).
      (validated.payload as any).items = ((validated.payload as any).items || []).map((it: any, idx: number) => ({
        ...it, price: trackLines[idx]?.price ?? 0,
      }));
      if (landingSlug) {
        (validated.payload as any).sourceType = "landing";
        (validated.payload as any).sourceSlug = landingSlug;
      }
      // Online/partial: verify gateway enabled for this tenant.
      const payType = (validated.payload as any).paymentOptionType;
      if (payType && payType !== "CASH_ON_DELIVERY") {
        const gwRes = await fetch("/api/gateways", { credentials: "same-origin" }).catch(() => null);
        const gwBody = gwRes?.ok ? await gwRes.json().catch(() => null) : null;
        const list = Array.isArray(gwBody) ? gwBody : gwBody?.data;
        const wanted = (validated.payload as any).gatewayCode;
        const gw = Array.isArray(list) ? list.find((g: any) => g.enabled !== false && g.code !== "cash" && g.paymentOptionType === payType && (!wanted || g.code === wanted)) : null;
        if (!gw) throw new Error("Online payment is not available for this store");
        (validated.payload as any).gatewayCode = gw.code;
        const estTotal = trackLines.reduce((s, l) => s + l.price * l.quantity, 0);
        if (payType === "PARTIAL_PAYMENT" && Number((validated.payload as any).partialAmount) >= estTotal && estTotal > 0) {
          throw new Error("Advance amount must be less than the total");
        }
      }
      fireLandingInitiateCheckout(trackLines, currency, trackUser);
      try {
        // Parent first-party signals — the sandbox never supplies
        // attribution/session/device; the parent collects its own.
        const signals = collectCheckoutSignals();
        const res = await fetch("/api/orders", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...validated.payload,
            // Parent-minted idempotency key (the sandbox can
            // never supply one): one per checkout attempt,
            // reused on retry so the backend dedupes.
            idempotencyKey: checkoutIdempotencyKey(
              "landing-custom",
              JSON.stringify({
                items: (validated.payload as any).items,
                phone: (validated.payload as any).guestPhone,
              }),
            ),
            ...(signals.attribution ? { attribution: signals.attribution } : {}),
            device: signals.device,
            ...(signals.trackingSessionId
              ? { trackingSessionId: signals.trackingSessionId }
              : {}),
          }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body?.message || `Order failed (${res.status})`);
        clearCheckoutIdempotencyKey("landing-custom");
        (window as any).EcoMate?.track?.("Lead", trackUser);
        fireLandingPurchase(body, trackLines, currency, trackUser);
        if ((validated.payload as any).paymentOptionType !== "CASH_ON_DELIVERY") {
          setPayPopup({
            orderId: body.id,
            total: (validated.payload as any).paymentOptionType === "PARTIAL_PAYMENT"
              ? Number((validated.payload as any).partialAmount)
              : Number(body.total) || 0,
            viewToken: body.viewToken,
            guestPhone: trackUser.phone, guestName: trackUser.name,
          });
        }
        // Slim receipt only — the full order row never enters the sandbox.
        return { id: body?.id, orderNumber: body?.orderNumber, total: body?.total };
      } finally {
        checkoutInFlight = false;
      }
    }

    function onMessage(event: MessageEvent) {
      // Opaque-origin iframe: event.origin is "null", so identity is
      // the source window itself. Anything else is ignored.
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.ns !== LANDING_MSG || typeof msg.type !== "string") return;
      const data = msg.data || {};
      switch (msg.type) {
        case "resize": {
          const h = clampSandboxHeight(data.height);
          if (h) setHeight((prev) => (prev === h ? prev : h));
          break;
        }
        case "mount": {
          const top = Number(data.top);
          const left = Number(data.left);
          const width = Number(data.width);
          if ([top, left, width].every(Number.isFinite) && width > 0) {
            setMount((prev) =>
              prev &&
              Math.abs(prev.top - top) <= 2 &&
              Math.abs(prev.left - left) <= 2 &&
              Math.abs(prev.width - width) <= 2
                ? prev
                : { top, left, width },
            );
          }
          break;
        }
        case "navigate": {
          const url = validateNavigateUrl(data.url);
          if (url) window.open(url, "_blank", "noopener,noreferrer");
          break;
        }
        case "scroll-checkout":
          checkoutRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
          break;
        case "track": {
          if (trackCount >= MAX_TRACK_EVENTS) break;
          const name = typeof data.event === "string" ? data.event : "";
          if (!TRACK_EVENTS.has(name)) break;
          trackCount += 1;
          const payload =
            data.data && typeof data.data === "object" ? data.data : {};
          // Forward the documented shape; parent tracking bridge
          // re-derives catalog id/value from the registry and
          // ignores sandbox-supplied prices/values.
          const pid = typeof payload.productId === "string" ? payload.productId.slice(0, 64) : undefined;
          if ((name === "ViewContent" || name === "AddToCart") && (!pid || !allowedIds.has(pid))) break;
          (window as any).EcoMate?.track?.(name, {
            ...(pid ? { productId: pid } : {}),
            ...(typeof payload.variantId === "string" ? { variantId: payload.variantId.slice(0, 64) } : {}),
            ...(Number.isInteger(payload.quantity) ? { quantity: Math.min(99, Math.max(1, payload.quantity)) } : {}),
            ...(Array.isArray(payload.items) ? { items: payload.items.slice(0, 20).filter((i: any) => allowedIds.has(i?.productId)).map((i: any) => ({ productId: i.productId, variantId: i.variantId, quantity: i.quantity })) } : {}),
            ...(typeof payload.phone === "string" ? { phone: payload.phone.slice(0, 20) } : {}),
            ...(typeof payload.name === "string" ? { name: payload.name.slice(0, 100) } : {}),
            ...(typeof payload.email === "string" ? { email: payload.email.slice(0, 200) } : {}),
          });
          break;
        }
        case "products.load":
          loadProducts().then(
            (data) => reply(msg.id, data),
            (err) => reply(msg.id, undefined, err?.message || "Product load failed"),
          );
          break;
        case "checkout.lead": {
          // Incomplete-order capture, parent-side: sandbox proposes
          // fields, parent validates + POSTs /api/checkout-leads with
          // parent attribution/session (real visitor IP, same-origin).
          if (leadCount >= MAX_LEAD_CAPTURES) {
            reply(msg.id, { accepted: false });
            break;
          }
          const validated = validateLeadPayload(data, allowedIds);
          if (!validated.ok) {
            reply(msg.id, undefined, validated.error);
            break;
          }
          leadCount += 1;
          const lead = validated.payload as Record<string, any>;
          captureIncompleteLead({
            name: lead.name,
            phone: lead.phone,
            email: lead.email,
            address: lead.address,
            district: lead.district,
            thana: lead.thana,
            items: (lead.items || []).map((i: any) => ({
              id: i.id,
              quantity: i.quantity,
            })),
            source: "custom_landing",
          });
          reply(msg.id, { accepted: true });
          break;
        }
        case "checkout.setItems": {
          const items = Array.isArray(data.items) ? data.items.slice(0, 20) : [];
          const bad = items.some((i: any) => !allowedIds.has(i?.productId));
          if (bad) { reply(msg.id, undefined, "Product is not assigned to this landing page"); break; }
          setItemsRef.current?.(items);
          reply(msg.id, { accepted: true });
          break;
        }
        case "checkout.validateCoupon": {
          const code = typeof data.code === "string" ? data.code.trim().slice(0, 64) : "";
          if (!code) { reply(msg.id, { valid: false, message: "Enter a coupon code" }); break; }
          fetch(`/api/coupons/validate?code=${encodeURIComponent(code)}`, { credentials: "same-origin" })
            .then(async (r) => reply(msg.id, await r.json().catch(() => ({ valid: false }))))
            .catch(() => reply(msg.id, undefined, "Failed to validate coupon"));
          break;
        }
        case "checkout.config": {
          const cfg = configRef.current;
          reply(msg.id, {
            currency,
            checkout: { ...(cfg?.checkout || {}), ...resolveCheckoutFields(cfg?.checkout, checkoutFields) },
            shippingMode: cfg?.shippingMode,
            shippingOptions: cfg?.shippingOptions || [],
            delivery: cfg?.delivery || {},
            districtCharges: cfg?.districtCharges || {},
          });
          break;
        }
        case "checkout.submit":
          submitCheckout(data).then(
            (data) => reply(msg.id, data),
            (err) => reply(msg.id, undefined, err?.message || "Order failed"),
          );
          break;
        default:
          break; // ready + unknown types: no-op
      }
    }

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [allowedIds, reply]);

  // Keep the reserved mount space exactly the platform form's height.
  useEffect(() => {
    const el = checkoutRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      setCheckoutHeight((prev) => (Math.abs(prev - h) <= 2 ? prev : h));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!mount || checkoutHeight <= 0) return;
    iframeRef.current?.contentWindow?.postMessage(
      { ns: LANDING_MSG, type: "set-mount-height", data: { height: checkoutHeight } },
      "*",
    );
  }, [mount, checkoutHeight]);

  const initialItems: OrderLineItem[] = (products || []).map((p: any) => {
    const firstVariant = p.variants?.find((v: any) => v.isActive);
    return {
      productId: p.id,
      productName: p.name,
      productImage: p.images?.[0],
      variantId: firstVariant?.id,
      variantLabel: firstVariant?.attributeValues
        ?.map((av: any) => av.attributeValue?.value)
        .join(" / "),
      quantity: products?.length === 1 ? 1 : 0,
      price: parseFloat(
        String(firstVariant?.price || p.salePrice || p.basePrice || p.price || 0),
      ),
      maxStock: firstVariant?.stock ?? p.stock ?? 999,
    };
  });

  return (
    <LandingOrderProvider initialItems={initialItems}>
      <CustomCartSync products={products} register={(fn) => { setItemsRef.current = fn; }} />
      {payPopup ? (
        <PaymentPopup orderId={payPopup.orderId} total={payPopup.total} viewToken={payPopup.viewToken}
          guestPhone={payPopup.guestPhone} guestName={payPopup.guestName}
          onClose={() => setPayPopup(null)} onSuccess={() => setPayPopup(null)}
          onGatewayRedirect={() => setPayPopup(null)} />
      ) : null}
      <div style={{ position: "relative" }}>
        <iframe
          ref={iframeRef}
          title={title || "Landing page"}
          sandbox={LANDING_SANDBOX_ATTR}
          srcDoc={srcDoc}
          referrerPolicy="no-referrer"
          loading="eager"
          style={{
            display: "block",
            width: "100%",
            border: 0,
            // Reserve a full viewport until the bridge reports the real
            // height — no layout shift for above-the-fold content.
            height: height ? `${height}px` : "100dvh",
          }}
        />
        <div
          ref={checkoutRef}
          style={
            mount
              ? {
                  position: "absolute",
                  top: mount.top,
                  left: Math.max(0, mount.left),
                  width: mount.width,
                  maxWidth: "100%",
                  zIndex: 1,
                }
              : undefined
          }
        >
          <CheckoutFormSection
            section={{ title: "Complete Your Order", type: "checkout-form" }}
            index={0}
            landingSlug={landingSlug}
            checkoutFields={checkoutFields}
          />
        </div>
      </div>
    </LandingOrderProvider>
  );
}

/** Bridge setItems -> platform mount form cart (same order context). */
function CustomCartSync({ products, register }: { products: any[]; register: (fn: (items: any[]) => void) => void }) {
  const { updateItem } = useOrder();
  useEffect(() => {
    register((items: any[]) => {
      const wanted = new Map(items.map((i: any) => [i.productId, i]));
      for (const p of products || []) {
        const w = wanted.get(p.id);
        const variant = w?.variantId ? p.variants?.find((v: any) => v.id === w.variantId) : p.variants?.find((v: any) => v.isActive);
        updateItem(p.id, {
          productName: p.name,
          productImage: p.images?.[0],
          variantId: variant?.id,
          variantLabel: variant?.attributeValues?.map((av: any) => av.attributeValue?.value).join(" / "),
          quantity: w ? Math.min(99, Math.max(0, Math.floor(w.quantity) || 0)) : 0,
          price: parseFloat(String(variant?.price || p.salePrice || p.basePrice || p.price || 0)),
          maxStock: variant?.stock ?? p.stock ?? 999,
        });
      }
    });
  }, [products, register, updateItem]);
  return null;
}
