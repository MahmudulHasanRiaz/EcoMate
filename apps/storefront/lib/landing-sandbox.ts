import { stringifyForScript } from "./safe-json";
import { foldBanglaDigits } from "./phone-utils";

/**
 * Sandboxed custom-code landing pages (landing builder).
 *
 * Custom HTML/CSS/JS runs ONLY inside an <iframe sandbox="allow-scripts">
 * srcDoc document: an opaque origin with no allow-same-origin, so tenant
 * code cannot read cookies, localStorage/sessionStorage, the parent DOM,
 * or make credentialed same-origin requests. The document CSP below
 * additionally blocks all network egress (connect-src 'none'), form
 * posts, base-URL hijacking and plugins; only inline script/style,
 * https images/media/fonts and YouTube embeds load.
 *
 * The ONLY bridge to the platform is postMessage. The parent
 * (CustomRenderer) treats every message as untrusted tenant input:
 * it verifies event.source is its own iframe, allowlists actions,
 * restricts products to the page's assigned productIds, and rebuilds
 * the order payload itself (price / shipping / discount / gateway
 * from the iframe are never forwarded — see validateCheckoutPayload).
 *
 * Ready-made ("template") landings do not use any of this.
 */

export const LANDING_SANDBOX_ATTR = "allow-scripts";

export const LANDING_SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline' https://fonts.googleapis.com https://fonts.cdnfonts.com",
  "img-src https: data: blob:",
  "media-src https: data: blob:",
  "font-src https://fonts.gstatic.com https://fonts.cdnfonts.com data:",
  "connect-src 'none'",
  "frame-src https://www.youtube.com https://www.youtube-nocookie.com",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join("; ");

export const LANDING_MSG = "ecomate-landing";
export const CHECKOUT_MOUNT_ID = "ecomate-checkout-mount";

export interface SlimVariant {
  id: string;
  label: string;
  price: number;
  stock: number | null;
  isActive: boolean;
}

export interface SlimProduct {
  id: string;
  name: string;
  slug: string | null;
  price: number;
  salePrice: number | null;
  basePrice: number | null;
  stock: number | null;
  images: string[];
  variants: SlimVariant[];
}

function num(v: unknown): number {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : 0;
}
function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = num(v);
  return Number.isFinite(n) ? n : null;
}
function str(v: unknown, max = 300): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}

/**
 * Project a raw backend product to the fields custom code may see.
 * Raw rows can carry cost/internal fields and unbounded variant/media
 * arrays; neither crosses into the sandbox (also keeps srcDoc small).
 */
export function slimLandingProduct(p: any): SlimProduct {
  const variants: SlimVariant[] = (Array.isArray(p?.variants) ? p.variants : [])
    .slice(0, 20)
    .map((v: any) => ({
      id: str(v?.id, 64),
      label:
        str(v?.label) ||
        (Array.isArray(v?.attributeValues)
          ? v.attributeValues
              .map((av: any) => str(av?.attributeValue?.value, 80))
              .filter(Boolean)
              .join(" / ")
          : ""),
      price: num(v?.price),
      stock: numOrNull(v?.stock),
      isActive: v?.isActive !== false,
    }))
    .filter((v: SlimVariant) => v.id);
  const images = (Array.isArray(p?.images) ? p.images : [])
    .map((i: any) => (typeof i === "string" ? i : str(i?.url, 1000)))
    .filter((i: string) => /^https:\/\//i.test(i))
    .slice(0, 3);
  return {
    id: str(p?.id, 64),
    name: str(p?.name),
    slug: typeof p?.slug === "string" ? p.slug.slice(0, 200) : null,
    price: num(p?.salePrice ?? p?.basePrice ?? p?.price),
    salePrice: numOrNull(p?.salePrice),
    basePrice: numOrNull(p?.basePrice ?? p?.price),
    stock: numOrNull(p?.stock),
    images,
    variants,
  };
}

export function slimLandingProducts(products: unknown): SlimProduct[] {
  return (Array.isArray(products) ? products : [])
    .slice(0, 12)
    .map(slimLandingProduct)
    .filter((p) => p.id);
}

// ── Checkout payload: parent rebuilds, iframe proposes ────────────────

// Parent-known delivery zones (same defaults TemplateRenderer uses).
// The iframe may name a zone; it may never name the charge.
// TODO(delivery-census 2026-12-30): hardcoded 60/120 charges stay
// only until config-less tenants are listed and filled; then keep
// the zone labels and drop the charges (backend derives, explicit
// 0 = free).
export const DELIVERY_ZONES: Record<string, { label: string; charge: number }> = {
  inside_dhaka: { label: "ঢাকার ভিতরে", charge: 60 },
  outside_dhaka: { label: "ঢাকার বাইরে", charge: 120 },
  "ঢাকার ভিতরে": { label: "ঢাকার ভিতরে", charge: 60 },
  "ঢাকার বাইরে": { label: "ঢাকার বাইরে", charge: 120 },
  "inside dhaka": { label: "ঢাকার ভিতরে", charge: 60 },
  "outside dhaka": { label: "ঢাকার বাইরে", charge: 120 },
};

export type CheckoutValidation =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; error: string };

const BD_PHONE = /^(?:\+?880|0)?1[3-9]\d{8}$/;

/**
 * Validate an untrusted checkout.submit() proposal from the sandbox and
 * build the exact POST /api/orders body. Deliberately dropped, whatever
 * the iframe sends: price, shippingCharge, discount, customerId,
 * gatewayCode, salesChannel/attribution, coupon stacking fields.
 * Payment: COD / FULL / PARTIAL all run the same engine — the parent
 * verifies the gateway against tenant config and opens the shared
 * PaymentPopup in the parent page (sandbox never redirects itself).
 * Item prices are added by the parent from its registry (Rust DTO
 * requires price) and re-derived by the backend.
 */
export interface LandingCheckoutConfig {
  shippingMode?: string;
  shippingOptions?: { id: string; name?: string; amount?: number }[];
  districtRequired?: boolean;
  thanaRequired?: boolean;
  emailRequired?: boolean;
  codEnabled?: boolean;
  paymentOptions?: Record<string, boolean>;
}

export function validateCheckoutPayload(
  raw: unknown,
  allowedProductIds: ReadonlySet<string>,
  config: LandingCheckoutConfig = {},
): CheckoutValidation {
  const d = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const name = str(d.name ?? d.guestName, 100).trim();
  const phone = foldBanglaDigits(str(d.phone ?? d.guestPhone, 20)).replace(/[\s-]/g, "");
  const address = str(d.address ?? d.shippingAddress?.fullAddress, 500).trim();
  if (!name) return { ok: false, error: "Name is required" };
  if (!BD_PHONE.test(phone)) return { ok: false, error: "Valid BD phone number required: 01XXXXXXXXX" };
  if (!address) return { ok: false, error: "Address is required" };
  const email = str(d.email ?? d.guestEmail, 200).trim();
  const district = str(d.district ?? d.shippingAddress?.district, 80).trim();
  const thana = str(d.thana ?? d.shippingAddress?.thana, 80).trim();
  if (config.districtRequired && !district) return { ok: false, error: "District is required" };
  if (config.thanaRequired && !thana) return { ok: false, error: "Thana is required" };
  if (config.emailRequired && !email) return { ok: false, error: "Email is required" };
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, error: "Valid email required" };
  }
  const paymentRaw = str(d.payment ?? d.paymentOptionType, 40).toLowerCase();
  const paymentOptionType =
    ["full", "full_payment", "online"].includes(paymentRaw) ? "FULL_PAYMENT"
    : ["partial", "partial_payment", "advance"].includes(paymentRaw) ? "PARTIAL_PAYMENT"
    : "CASH_ON_DELIVERY";
  if (paymentRaw && !["cod","cash","cash_on_delivery","cash on delivery","full","full_payment","online","partial","partial_payment","advance"].includes(paymentRaw)) {
    return { ok: false, error: "Unknown payment method" };
  }
  if (config.paymentOptions && config.paymentOptions[paymentOptionType] === false) {
    return { ok: false, error: "This payment method is not available for this store" };
  }
  if (paymentOptionType === "CASH_ON_DELIVERY" && config.codEnabled === false) {
    return { ok: false, error: "Cash on Delivery is not available for this store" };
  }
  const gatewayCode = str(d.gatewayCode, 64).trim() || undefined;
  const partialAmount = Number(d.partialAmount);
  if (paymentOptionType === "PARTIAL_PAYMENT" && (!Number.isFinite(partialAmount) || partialAmount <= 0)) {
    return { ok: false, error: "Enter the advance payment amount" };
  }
  const notes = str(d.notes ?? d.customerNotes, 500).trim();

  const rawItems = Array.isArray(d.items) ? d.items : [];
  if (rawItems.length === 0 || rawItems.length > 20) {
    return { ok: false, error: "Select at least one product" };
  }
  const items: Record<string, unknown>[] = [];
  for (const it of rawItems) {
    const productId = str(it?.productId, 64);
    const quantity = it?.quantity;
    if (!productId || !allowedProductIds.has(productId)) {
      return { ok: false, error: "Product is not assigned to this landing page" };
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      return { ok: false, error: "Invalid quantity" };
    }
    const variantId = str(it?.variantId, 64);
    items.push({
      productId,
      ...(variantId ? { variantId } : {}),
      quantity,
    });
  }

  const zoneKey = str(d.deliveryZone ?? d.shippingAddress?.deliveryZone, 60)
    .trim()
    .toLowerCase();
  const zone = DELIVERY_ZONES[zoneKey] ?? DELIVERY_ZONES.inside_dhaka;
  const couponCode = str(d.couponCode, 64).trim();

  // Shipping follows tenant config, never a hardcoded charge: in
  // options mode the proposal may name an option id (validated
  // against config; default = first configured option, matching the
  // platform form) and the backend derives the charge. In
  // auto_district mode the district drives the server derivation.
  let selectedShippingOptionId: string | undefined;
  if (config.shippingMode === "options" && (config.shippingOptions?.length ?? 0) > 0) {
    const wanted = str(d.shippingOptionId ?? d.selectedShippingOptionId, 64);
    const option = config.shippingOptions!.find((o) => o.id === wanted);
    if (wanted && !option) return { ok: false, error: "Unknown delivery option" };
    selectedShippingOptionId = (option ?? config.shippingOptions![0]).id;
  }

  return {
    ok: true,
    payload: {
      items,
      guestName: name,
      guestPhone: phone,
      ...(email ? { guestEmail: email } : {}),
      ...(district ? { district } : {}),
      ...(thana ? { thana } : {}),
      shippingAddress: {
        fullAddress: address,
        deliveryZone: zone.label,
        ...(district ? { district } : {}),
        ...(thana ? { thana } : {}),
      },
      ...(selectedShippingOptionId ? { selectedShippingOptionId } : {}),
      paymentOptionType,
      ...(paymentOptionType === "CASH_ON_DELIVERY"
        ? { gatewayCode: "cash" }
        : gatewayCode ? { gatewayCode } : {}),
      ...(paymentOptionType === "PARTIAL_PAYMENT" ? { partialAmount } : {}),
      ...(notes ? { customerNotes: notes } : {}),
      ...(couponCode ? { couponCode } : {}),
    },
  };
}

/**
 * Validate an untrusted incomplete-lead proposal from the sandbox.
 * The parent POSTs it to /api/checkout-leads with its own
 * attribution/session/device signals; the iframe only proposes the
 * customer fields it collected. Items are restricted to assigned
 * products, prices are display-only snapshots.
 */
export function validateLeadPayload(
  raw: unknown,
  allowedProductIds: ReadonlySet<string>,
): CheckoutValidation {
  const d = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const name = str(d.name ?? d.guestName, 100).trim();
  const phone = foldBanglaDigits(str(d.phone ?? d.guestPhone, 20)).replace(/[\s-]/g, "");
  if (!name && !BD_PHONE.test(phone)) {
    return { ok: false, error: "Name or valid phone required" };
  }
  const rawItems = Array.isArray(d.items) ? d.items : [];
  const items = rawItems
    .slice(0, 20)
    .filter((it: any) => allowedProductIds.has(str(it?.productId ?? it?.id, 64)))
    .map((it: any) => ({
      id: str(it?.productId ?? it?.id, 64),
      quantity:
        Number.isInteger(it?.quantity) && it.quantity >= 1 && it.quantity <= 99
          ? it.quantity
          : 1,
    }));
  return {
    ok: true,
    payload: {
      ...(name ? { name } : {}),
      ...(BD_PHONE.test(phone) ? { phone } : {}),
      ...(str(d.email, 200).trim() ? { email: str(d.email, 200).trim() } : {}),
      ...(str(d.address, 500).trim() ? { address: str(d.address, 500).trim() } : {}),
      ...(str(d.district, 80).trim() ? { district: str(d.district, 80).trim() } : {}),
      ...(str(d.thana, 80).trim() ? { thana: str(d.thana, 80).trim() } : {}),
      items,
      source: "custom_landing",
    },
  };
}

/** Only https / mailto / tel may leave the sandbox, via the parent. */
export function validateNavigateUrl(raw: unknown): string | null {
  const url = str(raw, 2000).trim();
  if (/^(https:\/\/|mailto:|tel:)/i.test(url)) return url;
  return null;
}

export const TRACK_EVENTS = new Set(["ViewContent", "AddToCart", "Lead", "InitiateCheckout"]);

export function clampSandboxHeight(h: unknown): number | null {
  const n = typeof h === "number" ? h : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(20000, Math.max(200, Math.ceil(n)));
}

// ── srcDoc document ────────────────────────────────────────────────────

function escapeStyle(css: string): string {
  return css.replace(/<\/style/gi, "<\\/style");
}
function escapeScript(js: string): string {
  return js.replace(/<\/script/gi, "<\\/script");
}

/**
 * Bridge injected before any tenant code. Exposes the controlled API:
 *   EcoMate.products            slim assigned products (SSR, no fetch)
 *   EcoMate.loadProducts()      Promise<SlimProduct[]> via parent
 *   EcoMate.checkout.submit(d)  Promise<{id}> via parent validation
 *   EcoMate.track(event, data)  allowlisted events via parent
 *   EcoMate.scrollToCheckout()  parent scrolls to platform checkout
 * It also reports content height + checkout-mount geometry, intercepts
 * external links and form submits (both blocked inside the sandbox).
 * Tenant code can tamper with this object — that gains nothing: the
 * parent re-validates every message as untrusted input.
 */
function bridgeScript(products: SlimProduct[], currency: string): string {
  return `(function(){
var seq=0,pending={};
function send(type,data){parent.postMessage({ns:${stringifyForScript(LANDING_MSG)},type:type,data:data||{}},'*');}
function request(type,data){return new Promise(function(resolve,reject){
  var id=++seq;pending[id]={resolve:resolve,reject:reject};
  parent.postMessage({ns:${stringifyForScript(LANDING_MSG)},type:type,id:id,data:data||{}},'*');
  setTimeout(function(){if(pending[id]){delete pending[id];reject(new Error('EcoMate bridge timeout'));}},20000);
});}
addEventListener('message',function(e){
  if(e.source!==parent)return;
  var m=e.data;if(!m||m.ns!==${stringifyForScript(LANDING_MSG)})return;
  if(m.type==='set-mount-height'){
    var mount=document.getElementById(${stringifyForScript(CHECKOUT_MOUNT_ID)});
    if(mount&&m.data&&m.data.height>0){mount.style.minHeight=Math.ceil(m.data.height)+'px';setTimeout(report,0);}
    return;
  }
  if(!pending[m.id])return;
  var p=pending[m.id];delete pending[m.id];
  if(m.error)p.reject(new Error(String(m.error)));else p.resolve(m.data);
});
window.EcoMate={
  version:'2.1',
  config:{currency:${stringifyForScript(currency)}},
  products:${stringifyForScript(products)},
  loadProducts:function(){return request('products.load').then(function(r){window.EcoMate.products=r;return r;});},
  checkout:{submit:function(d){return request('checkout.submit',d||{});},captureLead:function(d){return request('checkout.lead',d||{});},setItems:function(items){return request('checkout.setItems',{items:items||[]});},validateCoupon:function(code){return request('checkout.validateCoupon',{code:String(code||'')});},config:function(){return request('checkout.config',{});}},
  track:function(event,data){send('track',{event:String(event||''),data:data||{}});},
  scrollToCheckout:function(){send('scroll-checkout');}
};
var lastH=0,lastMount='';
function report(){
  var h=Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0);
  if(Math.abs(h-lastH)>2){lastH=h;send('resize',{height:h});}
  var mount=document.getElementById(${stringifyForScript(CHECKOUT_MOUNT_ID)});
  if(mount){
    var r=mount.getBoundingClientRect();
    var key=[Math.round(r.top+scrollY),Math.round(r.left),Math.round(r.width)].join(':');
    if(key!==lastMount){lastMount=key;send('mount',{top:r.top+scrollY,left:r.left,width:r.width});}
  }
}
addEventListener('load',report);
if(window.ResizeObserver&&document.body)new ResizeObserver(report).observe(document.body);
setTimeout(report,50);setTimeout(report,500);
document.addEventListener('click',function(e){
  var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;
  if(!a)return;
  var href=a.getAttribute('href')||'';
  if(href==='#${CHECKOUT_MOUNT_ID}'||href==='#checkout'){e.preventDefault();send('scroll-checkout');return;}
  if(/^(https?:|mailto:|tel:)/i.test(href)){e.preventDefault();send('navigate',{url:href});}
},true);
document.addEventListener('submit',function(e){e.preventDefault();},true);
send('ready');
})();`;
}

export interface SandboxDocumentInput {
  html?: string | null;
  css?: string | null;
  js?: string | null;
  products?: unknown;
  currency?: string;
  title?: string;
}

const BASE_STYLE =
  "<style>html,body{margin:0;padding:0}body{font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}img,video{max-width:100%}*{box-sizing:border-box}</style>";

/**
 * Build the complete srcDoc document. Tenant HTML is inserted as-is —
 * isolation, not sanitization, is the control now, so forms/buttons/
 * inline handlers work inside the sandbox and can reach nothing
 * outside it. Custom JS (separate builder field) runs after the HTML;
 * inline <script> in the HTML also runs, equally sandboxed.
 *
 * Two shapes, matching the admin preview contract exactly:
 * - Fragment: wrapped in a minimal document shell.
 * - Full document (<!DOCTYPE html> / <html>…): used as-is — NOT nested
 *   inside another <body>, which would drop its <html>/<body>
 *   attributes and head metadata. The CSP meta, base style, CSS field
 *   and bridge are injected at the START of <head> (CSP must precede
 *   tenant code to govern it; tenant styles later in head still win
 *   over the base style), the JS field before </body>.
 */
export function buildSandboxDocument(input: SandboxDocumentInput): string {
  const products = slimLandingProducts(input.products);
  const currency = str(input.currency, 10) || "BDT";
  const title = str(input.title, 200).replace(/[<>&"]/g, "");
  const cssTag = input.css ? `<style>${escapeStyle(input.css)}</style>` : "";
  const jsTag = input.js ? `<script>${escapeScript(input.js)}</script>` : "";
  const bridgeTag = `<script>${bridgeScript(products, currency)}</script>`;
  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${LANDING_SANDBOX_CSP}">`;
  const html = input.html || "";

  if (/<!doctype\s+html|<html[\s>]/i.test(html)) {
    // CSP/bridge at head START (must precede tenant code); CSS field
    // at head END so it wins over the document's own head styles —
    // same injection order as the admin preview.
    const headStart = [cspTag, '<meta name="referrer" content="no-referrer">', BASE_STYLE, bridgeTag].join("\n");
    let doc: string;
    if (/<head[^>]*>/i.test(html)) {
      doc = html.replace(/<head[^>]*>/i, (m) => `${m}\n${headStart}`);
      if (cssTag) {
        doc = /<\/head\s*>/i.test(doc)
          ? doc.replace(/<\/head\s*>/i, `${cssTag}</head>`)
          : `${doc}${cssTag}`;
      }
    } else if (/<html[^>]*>/i.test(html)) {
      doc = html.replace(/<html[^>]*>/i, (m) => `${m}<head>${headStart}${cssTag}</head>`);
    } else {
      doc = html.replace(/<!doctype\s+html[^>]*>/i, (m) => `${m}<head>${headStart}${cssTag}</head>`);
    }
    if (jsTag) {
      doc = /<\/body\s*>/i.test(doc)
        ? doc.replace(/<\/body\s*>/i, `${jsTag}</body>`)
        : `${doc}${jsTag}`;
    }
    return doc;
  }

  return [
    "<!DOCTYPE html>",
    '<html lang="en"><head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    cspTag,
    '<meta name="referrer" content="no-referrer">',
    `<title>${title}</title>`,
    BASE_STYLE,
    cssTag,
    bridgeTag,
    "</head><body>",
    html,
    jsTag,
    "</body></html>",
  ].join("\n");
}
