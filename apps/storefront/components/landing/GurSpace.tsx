"use client";
/** Gur Lover landing — exact port of the Space raw HTML
 * (mango-lover-khejurer-gur-landing.html): same DOM class names,
 * verbatim CSS in gur-space.css (scoped .gur-space), same section
 * order hero→shop→album→nutrition→order→footer→sticky→lightbox.
 * Product name/price/image come from product data only; template
 * media (hero/album/drawings/logo) are files under
 * /templates/gur/. Checkout submit is the engine form passed in
 * as checkoutNode (real COD order), styled with Space classes. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useOrder } from "./LandingOrderContext";
import { trackAddToCart } from "@/lib/tracking";
import { resolveCatalogId } from "@/lib/catalog-id";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { useAuth } from "@/context/AuthContext";
import EmblaCarousel from "embla-carousel";
import { resolveDeliveryCharge } from "@/lib/shipping-charge";
import { sanitizeDefinition, buildCartCustomization, type CustomizationSelection } from "@/lib/customization";
import "./gur-space.css";

const A = "/templates/gur";
const bn = (v: number | string) => String(v).replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)]);
const taka = (v: number) => "৳" + bn(v);
const takaSep = (v: number) => "৳" + new Intl.NumberFormat("bn-BD").format(v);

function petalPath(petals: number, rOut: number, rIn: number, cx: number, cy: number) {
  let d = ""; const n = petals * 2;
  for (let i = 0; i <= n; i++) {
    const a = (Math.PI * i / petals) - Math.PI / 2, r = i % 2 ? rIn : rOut;
    const x = cx + r * Math.cos(a), y = cy + r * Math.sin(a);
    if (i === 0) d += "M" + x.toFixed(1) + " " + y.toFixed(1);
    else {
      const pa = (Math.PI * (i - 0.5) / petals) - Math.PI / 2, pr = (rOut + rIn) / 2 * 1.12;
      d += " Q" + (cx + pr * Math.cos(pa)).toFixed(1) + " " + (cy + pr * Math.sin(pa)).toFixed(1) + " " + x.toFixed(1) + " " + y.toFixed(1);
    }
  }
  return d + "Z";
}
export function Shape({ name, color }: { name: string; color: string }) {
  let inner: ReactNode = null;
  if (name === "clover") inner = <><circle cx="62" cy="62" r="46" /><circle cx="138" cy="62" r="46" /><circle cx="62" cy="138" r="46" /><circle cx="138" cy="138" r="46" /><circle cx="100" cy="100" r="52" /></>;
  else if (name === "scallop") inner = <path d={petalPath(14, 96, 82, 100, 100)} />;
  else if (name === "flower") inner = <path d={petalPath(8, 98, 58, 100, 100)} />;
  else if (name === "burst") inner = <path d={petalPath(16, 99, 72, 100, 100)} />;
  else if (name === "blob") inner = <path d="M100 4c34 0 62 20 78 48 15 27 16 62 2 92-14 31-46 52-80 52S34 175 20 144C6 114 7 79 22 52 38 24 66 4 100 4Z" />;
  else if (name === "sparkle") inner = <path d="M100 0l16 72 72 28-72 28-16 72-16-72-72-28 72-28Z" />;
  return <svg viewBox="0 0 200 200" aria-hidden="true" style={{ width: "100%", height: "100%", display: "block" }}><g fill={color}>{inner}</g></svg>;
}
const SWEET: Record<string, string> = {
  bhapa: '<ellipse cx="60" cy="88" rx="46" ry="10" fill="#fff" stroke="#462615" stroke-width="3"/><path d="M28 82c2-22 14-34 32-34s30 12 32 34Z" fill="#f7c253" stroke="#462615" stroke-width="3"/><ellipse cx="60" cy="52" rx="18" ry="7" fill="#b85c1e" stroke="#462615" stroke-width="3"/><path d="M44 34c-4-6 4-8 0-14M62 32c-4-6 4-8 0-14M78 34c-4-6 4-8 0-14" fill="none" stroke="#462615" stroke-width="3" stroke-linecap="round"/>',
  patishapta: '<ellipse cx="60" cy="90" rx="48" ry="10" fill="#fff" stroke="#462615" stroke-width="3"/><rect x="22" y="58" width="66" height="24" rx="12" fill="#f3d9a4" stroke="#462615" stroke-width="3"/><rect x="34" y="36" width="66" height="24" rx="12" fill="#f7e3b8" stroke="#462615" stroke-width="3"/><path d="M44 42l8 10 8-10 8 10 8-10" fill="none" stroke="#b85c1e" stroke-width="3" stroke-linecap="round"/>',
  chitoi: '<ellipse cx="60" cy="90" rx="48" ry="10" fill="#c96f3b" stroke="#462615" stroke-width="3"/><ellipse cx="60" cy="72" rx="40" ry="18" fill="#fff6e6" stroke="#462615" stroke-width="3"/><circle cx="60" cy="68" r="9" fill="#8a4b16"/>',
  moa: '<ellipse cx="60" cy="92" rx="46" ry="9" fill="#fff" stroke="#462615" stroke-width="3"/><circle cx="38" cy="72" r="19" fill="#f2b62a" stroke="#462615" stroke-width="3"/><circle cx="82" cy="72" r="19" fill="#f2b62a" stroke="#462615" stroke-width="3"/><circle cx="60" cy="48" r="20" fill="#f7c253" stroke="#462615" stroke-width="3"/><circle cx="52" cy="42" r="2.4" fill="#fff"/><circle cx="68" cy="54" r="2.4" fill="#fff"/><circle cx="34" cy="66" r="2.4" fill="#fff"/><circle cx="86" cy="66" r="2.4" fill="#fff"/>',
  rosogolla: '<path d="M16 56h88c0 24-18 40-44 40S16 80 16 56Z" fill="#fff" stroke="#462615" stroke-width="3"/><circle cx="38" cy="50" r="14" fill="#a85a24" stroke="#462615" stroke-width="3"/><circle cx="62" cy="42" r="15" fill="#b8682c" stroke="#462615" stroke-width="3"/><circle cx="84" cy="52" r="13" fill="#a85a24" stroke="#462615" stroke-width="3"/>',
  sandesh: '<ellipse cx="60" cy="92" rx="46" ry="9" fill="#fff" stroke="#462615" stroke-width="3"/><path d="M26 88c0-26 14-44 34-44s34 18 34 44Z" fill="#e8a13c" stroke="#462615" stroke-width="3"/><circle cx="60" cy="40" r="6" fill="#c7361c"/>',
  payesh: '<path d="M16 58h88c0 24-18 40-44 40S16 82 16 58Z" fill="#fff" stroke="#462615" stroke-width="3"/><ellipse cx="60" cy="58" rx="44" ry="9" fill="#f3d9a4" stroke="#462615" stroke-width="3"/><path d="M40 40c-4-6 4-8 0-14M60 38c-4-6 4-8 0-14M80 40c-4-6 4-8 0-14" fill="none" stroke="#462615" stroke-width="3" stroke-linecap="round"/>',
};
function Sweet({ name }: { name: string }) {
  return <svg viewBox="0 0 120 112" aria-hidden="true" dangerouslySetInnerHTML={{ __html: SWEET[name] || SWEET.bhapa }} />;
}
const Plane = () => (
  <svg viewBox="-13 -12 26 24" aria-hidden="true"><path d="M12 0 L-11 -10 L-4 1 Z" fill="#fff6e4" /><path d="M12 0 L-4 1 L-8 10 Z" fill="#f6dfa8" /></svg>
);
const Zoom = () => (
  <svg className="zoom" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3M11 8v6M8 11h6" /></svg>
);

const HERO = [
  { src: `${A}/hero-1.webp`, alt: "পিঠা-পায়েশের মিঠে আয়োজন" },
  { src: `${A}/hero-2.webp`, alt: "পাটালিতে এক কামড়" },
  { src: `${A}/hero-3.webp`, alt: "প্রতিষ্ঠাতার সঙ্গে পিঠার আসরে" },
  { src: `${A}/hero-4.webp`, alt: "দুই খুদের হাতে দুই রকম গুড়" },
  { src: `${A}/hero-5.webp`, alt: "পিঠা আর গুড়ের পসরা" },
  { src: `${A}/hero-6.webp`, alt: "খেজুরবাগানে সবাই মিলে" },
];
const ALBUM = [
  { src: `${A}/album-1.webp`, alt: "মাটির হাঁড়িতে ভাপা পিঠা" },
  { src: `${A}/album-2.webp`, alt: "পাটিসাপটা" },
  { src: `${A}/album-3.webp`, alt: "একসাথে পিঠা খাওয়া" },
  { src: `${A}/album-4.webp`, alt: "দুধপুলি" },
  { src: `${A}/hero-5.webp`, alt: "পিঠা আর গুড়ের পসরা" },
];
/* Space SHOP showcase metadata keyed by canonical pack rank.
 * Price/name/image always product data. */
const SHOP_META = [
  { key: "combo", shape: "clover", color: "#e8a13c", sweet: "bhapa", texture: "৫ রকম একসাথে", line: "এক বক্সে পাঁচ রকম গুড়ের স্বাদ নিতে", packNote: "ফয়েল পাটালি, গোল পাটালি, ঝোলা, দানাদার ও বীজ গুড় — প্রতিটি ৫০০ গ্রাম" },
  { key: "jhola", shape: "scallop", color: "#f7c253", sweet: "chitoi", texture: "ঘন ও তরল", line: "গরম চিতই পিঠা ডুবিয়ে খেতে", packNote: "" },
  { key: "bij", shape: "flower", color: "#a6bf7c", sweet: "moa", texture: "স্পেশাল", line: "মুড়ি আর নারকেলের সঙ্গে মেখে খেতে", packNote: "" },
  { key: "it", shape: "burst", color: "#ef9265", sweet: "payesh", texture: "জমাট", line: "ভেঙে পায়েসে মিশিয়ে দিতে", packNote: "১ টি বারের ওজন প্রায় ২ কেজি তাই মিনিমাম অর্ডার ২ কেজি করার অনুরোধ রইল" },
  { key: "foil", shape: "blob", color: "#e3c4ec", sweet: "patishapta", texture: "ফয়েলে জমাট", line: "নারকেলের সঙ্গে জ্বাল দিয়ে পাটিসাপটার পুর বানাতে", packNote: "" },
];
export function gurKey(name: any): string {
  const n = String(name || "");
  if (/ফ্যামিলি|family/i.test(n)) return "family";
  if (/২\.৫|2\.5|কম্বো|combo/i.test(n)) return "combo";
  if (/ইট|brick/i.test(n)) return "it";
  if (/ঝোলা|jhola/i.test(n)) return "jhola";
  if (/বীজ|চকলেট|bij|beej|chocolate/i.test(n)) return "bij";
  if (/ফয়েল|foil/i.test(n)) return "foil";
  return "other";
}
const KG: Record<string, number> = { combo: 2.5, family: 4, it: 1, jhola: 1, bij: 1, foil: 1, other: 1 };
const LABEL: Record<string, string> = { combo: "২.৫ কেজি", family: "৪ কেজি", it: "১ কেজি", jhola: "১ কেজি", bij: "১ কেজি", foil: "১ কেজি", other: "" };
const MINQ: Record<string, number> = { it: 2 };
const NOTE: Record<string, string> = {
  combo: "ফয়েল পাটালি, গোল পাটালি, ঝোলা, দানাদার ও বীজ গুড় — প্রতিটি ৫০০ গ্রাম।",
  family: "বীজ গুড় ১ কেজি, ঝোলা গুড় ১ কেজি ও ইট পাটালি ২ কেজি।",
  it: "১টি বারের ওজন প্রায় ২ কেজি, তাই মিনিমাম অর্ডার ২ কেজি করার অনুরোধ রইল।",
};
const priceOf = (p: any, v?: any) => parseFloat(String(v?.price || p?.variants?.find((x: any) => x.isActive)?.price || p?.salePrice || p?.basePrice || p?.price || 0)) || 0;
const compareOf = (p: any) => { const c = parseFloat(String(p?.basePrice || 0)) || 0; return c > priceOf(p) ? c : 0; };
const imgOf = (p: any) => p?.images?.[0] || p?.variants?.find((v: any) => v?.image)?.image || "";
/* Gur surface is Bangla-only (never mix languages): a bilingual
 * catalogue name "খেজুরের ঝোলা গুড় | Date Palm Jhola Gur" shows
 * its Bangla part, like the Space copy; product data unchanged. */
const nameOf = (p: any) => String(p?.name || "").split("|")[0].trim() || String(p?.name || "");
/* Pack weight from the product/variant name when it carries one
 * (৫০০ গ্রাম sibling was labelled ১ কেজি; a ২ কেজি or 250g pack
 * must not inherit the canonical ১ কেজি); canonical otherwise. */
const BN_DIGITS: Record<string, string> = { "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4", "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9" };
export function parsePackKg(text: any): number | null {
  const s = String(text || "").replace(/[০-৯]/g, (d) => BN_DIGITS[d]);
  const kg = s.match(/(\d+(?:\.\d+)?)\s*(?:কেজি|kg\b)/i);
  if (kg) return parseFloat(kg[1]) || null;
  const g = s.match(/(\d+(?:\.\d+)?)\s*(?:গ্রাম|grams?|g\b)/i);
  if (g) return (parseFloat(g[1]) || 0) / 1000 || null;
  return null;
}
const variantLabelOf = (v: any) => v?.attributeValues?.map((av: any) => av.attributeValue?.value).filter(Boolean).join(" / ") || v?.name || "";
const kgOf = (p: any, v?: any) => parsePackKg(variantLabelOf(v)) ?? parsePackKg(p?.name) ?? KG[gurKey(p.name)];
const labelOf = (p: any, v?: any) => {
  const kg = parsePackKg(variantLabelOf(v)) ?? parsePackKg(p?.name);
  if (kg != null) return kg < 1 ? `${bn(Math.round(kg * 1000))} গ্রাম` : `${bn(kg)} কেজি`;
  return LABEL[gurKey(p.name)];
};
const stockOf = (p: any, v?: any) => {
  const s = v?.stock ?? p?.stock;
  return typeof s === "number" && Number.isFinite(s) ? Math.max(0, s) : 999;
};

export default function GurSpace({ products, checkoutNode, freeDelivery }: {
  products: any[]; checkoutNode: ReactNode; freeDelivery?: boolean;
}) {
  const { items, updateItem, subtotal } = useOrder();
  const { config } = useStorefrontConfig();
  const { user } = useAuth();
  const rootRef = useRef<HTMLDivElement>(null);
  const [lb, setLb] = useState<{ set: { src: string; alt: string }[]; i: number } | null>(null);
  const [galIdx, setGalIdx] = useState(0);
  const [barShow, setBarShow] = useState(false);
  const [thankyou, setThankyou] = useState(false);
  const [announce, setAnnounce] = useState("");
  const [district, setDistrict] = useState("");
  const rollDir = useRef<Record<string, number>>({});
  const qtyOf = (id: string) => items.find((i) => i.productId === id)?.quantity || 0;
  /* Chosen variant wins over first-active everywhere (price,
   * label, stock, kg) — the legacy Gur picker had variant chips,
   * the Space port silently ordered the first variant. */
  const variantOf = (p: any) => {
    const line = items.find((i) => i.productId === p.id);
    return p.variants?.find((v: any) => v.isActive && v.id === line?.variantId)
      || p.variants?.find((v: any) => v.isActive);
  };
  const customizationOf = (p: any) => sanitizeDefinition(p?.customization);
  const pickVariant = (p: any, v: any) => {
    const q = Math.max(qtyOf(p.id), MINQ[gurKey(p.name)] || 1);
    updateItem(p.id, {
      quantity: Math.min(q, stockOf(p, v)), productName: p.name,
      productImage: v?.image || imgOf(p) || undefined,
      price: priceOf(p, v), variantId: v?.id,
      variantLabel: variantLabelOf(v) || undefined, maxStock: stockOf(p, v),
    });
  };
  const pickCustomization = (p: any, selection: CustomizationSelection) => {
    const def = customizationOf(p);
    updateItem(p.id, { customization: buildCartCustomization(def, selection) });
  };
  /* Order gallery = Space PRODUCTS[6]: canonical packs only,
   * deduped by key (500g sibling must not add a 7th slide and
   * shrink the capsule), imageless products get no blank slide.
   * Unknown-only catalogues keep their assigned products. */
  const galProducts = (() => {
    const rank = ["combo", "family", "it", "jhola", "bij", "foil"];
    const known = rank.map((k) => {
      const cands = products.filter((x) => gurKey(x.name) === k && imgOf(x));
      return cands.find((x) => !/৫০০|500/.test(String(x.name || ""))) || cands[0];
    }).filter(Boolean);
    return known.length ? known : products.filter((x) => imgOf(x));
  })();
  const setQty = (p: any, next: number, noSlide = false) => {
    const min = MINQ[gurKey(p.name)] || 1;
    const cur = qtyOf(p.id);
    const fv = variantOf(p);
    let v = next <= 0 ? 0 : next < min ? (next < cur ? 0 : min) : Math.min(10, next);
    v = Math.min(v, stockOf(p, fv));
    updateItem(p.id, { quantity: v, productName: p.name, productImage: fv?.image || imgOf(p) || undefined, price: priceOf(p, fv), variantId: fv?.id, variantLabel: variantLabelOf(fv) || undefined, maxStock: stockOf(p, fv) });
    // Backend parity with Classic/Food: every quantity increase is an
    // AddToCart through the shared funnel (browser Pixel + CAPI mirror,
    // same event_id). Decrease/deselect fires nothing.
    if (v > cur) {
      trackAddToCart({
        contentId: resolveCatalogId(p, fv),
        contentName: p.name,
        contentCategory: typeof p.category === "string" ? p.category : p.category?.name,
        unitPrice: priceOf(p, fv),
        quantityAdded: v - cur,
        currency: config?.currency?.code || "BDT",
        email: user?.email,
        country: "BD",
      });
    }
    if (cur === 0 && v > 0 && !noSlide) {
      const idx = galProducts.findIndex((x) => x.id === p.id || gurKey(x.name) === gurKey(p.name));
      const rail = document.getElementById("galRail");
      if (rail && idx >= 0) {
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        rail.scrollTo({ left: idx * rail.clientWidth, behavior: reduced ? "auto" : "smooth" });
        setGalIdx(idx);
      }
    }
  };
  const scrollOrder = () => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    document.getElementById("km-heading")?.focus({ preventScroll: true });
    document.getElementById("orderK")?.scrollIntoView({ behavior: reduced ? "instant" as ScrollBehavior : "smooth" });
  };

  const selected = products.filter((p) => qtyOf(p.id) > 0);
  const units = selected.reduce((s, p) => s + qtyOf(p.id), 0);
  const kg = selected.reduce((s, p) => s + kgOf(p, variantOf(p)) * qtyOf(p.id), 0);
  const hasCombo = selected.some((p) => ["combo", "family"].includes(gurKey(p.name)));
  const giftOffered = !hasCombo;
  const giftEarned = giftOffered && kg >= 4;
  /* Delivery truth = tenant shipping config (same resolver as
   * the bill/backend), never Space's hardcoded ৳100/combo/2600:
   * memo, sticky bar and delivery line previously promised a
   * charge the bill did not charge (demo override 60/120). The
   * landing free-delivery flag still zeroes it, server-verified.
   * District arrives from the checkout form via event so the
   * sticky total follows the bill after district selection. */
  const shippingOptions = config?.shippingMode === "options" ? config.shippingOptions || [] : [];
  const resolvedDelivery = resolveDeliveryCharge({
    shippingMode: config?.shippingMode || "auto_district",
    shippingOptions,
    selectedShippingOptionId: shippingOptions[0]?.id || null,
    district: district || undefined,
    shippingZones: config?.shippingZones || [],
    districtCharges: config?.districtCharges || {},
    defaultCharge: config?.delivery?.charge ?? null,
    freeDeliveryMin: config?.delivery?.freeDeliveryMin || 0,
    subtotal,
  });
  const deliveryConfigured = freeDelivery
    || (typeof config?.deliveryConfigured === "boolean" ? config.deliveryConfigured : resolvedDelivery.configured);
  const delivery = freeDelivery ? 0 : resolvedDelivery.charge;
  const total = subtotal + (units ? delivery : 0);
  useEffect(() => {
    const onDistrict = (e: Event) => setDistrict(String((e as CustomEvent).detail || ""));
    window.addEventListener("gur-district", onDistrict);
    return () => window.removeEventListener("gur-district", onDistrict);
  }, []);
  /* Identity/contact: tenant config wins; Space preset values are
   * the template fallback only when the tenant set nothing (the
   * demo tenant relies on them). Policy/credit links have no
   * config source yet — see report. */
  const callNumber = String(config?.order?.callNumber || config?.store?.phone || "").trim();
  const waNumber = String(config?.order?.whatsapp || config?.social?.whatsapp || "").trim();
  const callHref = callNumber ? `tel:${callNumber.replace(/[^+\d]/g, "")}` : "tel:+8801301636461";
  const callLabel = callNumber ? bn(callNumber.replace(/^\+?880/, "0")) : "০১৩০১-৬৩৬৪৬১";
  const waHref = waNumber ? `https://wa.me/${waNumber.replace(/\D/g, "").replace(/^0/, "880")}` : "https://wa.me/8801301636461";
  const storeAddress = String(config?.store?.address || "").trim();

  useEffect(() => {
    const root = rootRef.current; if (!root) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof IntersectionObserver === "undefined") {
      root.querySelectorAll(".nb, footer, .products article, .products .thread").forEach((el) => el.classList.add("in", "revealed", "in-view"));
      setBarShow(true);
      return;
    }
    // Space: shop art/thread reveal at threshold 0, nb/footer
    // at 0.2 — one merged 0.2 observer held shop rows invisible.
    const io = new IntersectionObserver((es) => es.forEach((e) => {
      if (e.isIntersecting) e.target.classList.add("in", "revealed");
      e.target.classList.toggle("in-view", e.isIntersecting);
    }), { threshold: 0.2 });
    root.querySelectorAll(".nb, footer").forEach((el) => io.observe(el));
    const ioShop = new IntersectionObserver((es) => es.forEach((e) => {
      if (e.isIntersecting) e.target.classList.add("in", "revealed");
      e.target.classList.toggle("in-view", e.isIntersecting);
    }), { threshold: 0 });
    root.querySelectorAll(".products article, .products .thread").forEach((el) => ioShop.observe(el));
    if (!reduced) root.querySelector(".products")?.classList.add("motion-ready");
    const seen = new Set<Element>();
    const barObs = new IntersectionObserver((es) => {
      es.forEach((e) => e.isIntersecting ? seen.add(e.target) : seen.delete(e.target));
      setBarShow(seen.size === 0);
    });
    ["hero", "orderK", "footer"].forEach((id) => { const el = root.querySelector("#" + id); if (el) barObs.observe(el); });
    return () => { io.disconnect(); ioShop.disconnect(); barObs.disconnect(); };
  }, [products]);

  // Mobile hero slider: the exact Space engine and options —
  // Embla, inactive on desktop (fan), active <=740px, loop,
  // centre-aligned, starts on the middle print (index 2),
  // default duration 25, no autoplay, reduced-motion duration 0.
  // The previous scroll-snap substitute had no loop, no drag
  // physics, opened the lightbox after a swipe and lost its
  // centring on resize/font load — Boss-visible on mobile.
  useEffect(() => {
    const wrap = rootRef.current?.querySelector<HTMLElement>("#printsWrap");
    if (!wrap) return;
    const embla = EmblaCarousel(wrap, {
      active: false, align: "center", loop: true, startIndex: 2,
      breakpoints: {
        "(max-width: 740px)": { active: true },
        "(prefers-reduced-motion: reduce)": { duration: 0 },
      },
    });
    return () => embla.destroy();
  }, []);

  useEffect(() => {
    const onDone = () => {
      setThankyou(true);
      document.title = "ধন্যবাদ | গুড় লাভার";
      window.scrollTo(0, 0);
      requestAnimationFrame(() => document.getElementById("km-heading")?.focus({ preventScroll: true }));
    };
    window.addEventListener("gur-thankyou", onDone);
    return () => window.removeEventListener("gur-thankyou", onDone);
  }, []);

  const lbOpener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!lb) return;
    lbOpener.current = document.activeElement as HTMLElement;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
      lbOpener.current?.focus?.({ preventScroll: true });
    };
  }, [Boolean(lb)]);
  useEffect(() => {
    if (!lb) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") setLb({ set: lb.set, i: (lb.i - 1 + lb.set.length) % lb.set.length });
      if (e.key === "ArrowRight") setLb({ set: lb.set, i: (lb.i + 1) % lb.set.length });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lb]);

  const shop = SHOP_META.map((m) => {
    const cands = products.filter((x) => gurKey(x.name) === m.key);
    // Space showcase is the 1kg pack; a 500g sibling must not
    // hijack the row price/label.
    const p = cands.find((x) => !/৫০০|500/.test(String(x.name || ""))) || cands[0];
    return { meta: m, p };
  }).filter((x) => x.p);
  const shopRows = shop.length ? shop : products.slice(0, 5).map((p, i) => ({ meta: SHOP_META[i % SHOP_META.length], p }));

  return (
    <div className={`gur-space${thankyou ? " thankyou" : ""}`} ref={rootRef}>
      {/* Space typefaces: Galada (brand/script) + Noto Serif
          Bengali (--serif). Body stays Anek Bangla (Boss rule).
          Loaded only on this landing, never sitewide. */}
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
      <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Galada&family=Noto+Serif+Bengali:wght@400;500;600;700;800;900&display=swap" />
      <main>
        <div className="uthon">
          <section className="yard" id="hero" aria-labelledby="uthon-heading">
            <header className="top"><div className="brand-logo top-logo" role="img" aria-label="গুড় লাভার"><img src={`${A}/logo.webp`} alt="" width={240} height={171} /><span className="brand-word" aria-hidden="true"><span>গুড়</span><span>লাভার</span></span></div></header>
            <div className="yard-copy">
              <img className="drawing grove" src={`${A}/grove.webp`} alt="" />
              <img className="drawing fields" src={`${A}/fields.webp`} alt="" />
              <div className="sun"></div>
              <div className="content">
                <p className="yard-byline"><span>পুষ্টিবিদ</span> <strong>মুরাদ পারভেজের</strong></p>
                <h1 id="uthon-heading">পিঠা পায়েশের <em>মিঠে <span className="festival-word">আয়োজন<img src={`${A}/festival.webp`} alt="" /></span></em></h1>
              </div>
            </div>
            <div className="prints-wrap" id="printsWrap" role="group" aria-label="পিঠার আসরের ছবি">
              <div className="prints" id="prints">
                {HERO.map((ph, i) => (
                  <div key={ph.src} className={`print p${i}`}>
                    <button type="button" className="photo" aria-label={`${ph.alt} বড় করে দেখুন`}
                      onPointerDown={(e) => { (e.currentTarget as any)._downX = e.clientX; }}
                      onClick={(e) => { if (Math.abs(e.clientX - ((e.currentTarget as any)._downX ?? e.clientX)) > 8) return; setLb({ set: HERO, i }); }}>
                      <img src={ph.src} alt={ph.alt} draggable={false} {...(i === 2 ? { fetchPriority: "high" as const } : { loading: "lazy" as const })} /><Zoom />
                    </button>
                  </div>
                ))}
              </div>
            </div>
            <div className="yard-offer">
              <p className="gift-ticket">
                <img src={`${A}/gift.webp`} alt="" />
                <span>যে কোনো <b>৪ কেজি</b> গুড়ের সাথে <strong>৫০০ গ্রাম ঝোলা গুড়</strong></span>
                <span className="free-seal">ফ্রি</span>
              </p>
              <button type="button" className="pbtn" onClick={scrollOrder}><span className="back"></span><span className="front">এখনই অর্ডার করুন <Plane /></span></button>
            </div>
          </section>

          <section className="shop" id="shop" aria-labelledby="shop-title">
            <p className="kicker">কম্বো · ঝোলা · বীজ / চকলেট · ইট পাটালি · ফয়েল পাটালি</p>
            <h2 id="shop-title">কোন গুড় <span>কতটুকু নেবেন?</span></h2>
            <div className="products" id="products">
              {shopRows.map(({ meta, p }, i) => (
                <article key={p.id}>
                  {i > 0 && <div className="thread" aria-hidden="true"><svg viewBox="0 0 440 100" fill="none" preserveAspectRatio="none"><path d="M0 0 C50 100 255 86 244 38 C234 -3 176 58 250 68 Q305 77 440 100" stroke="currentColor" strokeDasharray="5 7" strokeWidth="1.6" strokeLinecap="round" vectorEffect="non-scaling-stroke" /></svg></div>}
                  <button type="button" className="product-art" aria-label={`${nameOf(p)} বড় করে দেখুন`} onClick={() => imgOf(p) && setLb({ set: shopRows.filter((x) => imgOf(x.p)).map((x) => ({ src: imgOf(x.p), alt: nameOf(x.p) })), i: shopRows.filter((x) => imgOf(x.p)).findIndex((x) => x.p.id === p.id) })}>
                    <span className="shp"><Shape name={meta.shape} color={meta.color} /></span>
                    <span className="product-print">{imgOf(p) ? <img src={imgOf(p)} alt={nameOf(p)} width={960} height={1280} loading="lazy" /> : null}</span>
                    <span className="pairing"><Sweet name={meta.sweet} /></span>
                  </button>
                  <div className="detail">
                    <span className="flavour">০{bn(i + 1)} · {meta.texture}</span>
                    <h3>{nameOf(p)}</h3>
                    <p>{meta.line}</p>
                    {meta.packNote ? <p className="pack-note"><mark>{meta.packNote}</mark></p> : null}
                    <div className="price"><span>{taka(priceOf(p, variantOf(p)))} <small>/ {labelOf(p, variantOf(p)) === "১ কেজি" ? "কেজি" : labelOf(p, variantOf(p))}</small></span>
                      <button type="button" className="pbtn sm" disabled={stockOf(p, variantOf(p)) === 0} aria-label={`${nameOf(p)} অর্ডার করুন`} onClick={() => { if (!qtyOf(p.id)) setQty(p, MINQ[gurKey(p.name)] || 1, true); setAnnounce(`${nameOf(p)} মেমোতে যোগ হয়েছে`); scrollOrder(); }}><span className="back"></span><span className="front">{stockOf(p, variantOf(p)) === 0 ? "স্টক শেষ" : "অর্ডার করুন"} <Plane /></span></button></div>
                  </div>
                </article>
              ))}
            </div>
            <div className="memo" id="memo" data-gift-ready={giftEarned ? "true" : "false"}>
              {giftOffered && (
                <div className="bonus">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="8" width="18" height="4" /><path d="M5 12v9h14v-9M12 8v13M12 8s-4 0-4-2.5S11 2 12 8Zm0 0s4 0 4-2.5S13 2 12 8Z" /></svg>
                  <div><span aria-live="polite">{giftEarned ? "সাথে পাচ্ছেন" : `আর ${bn(Math.round((4 - kg) * 10) / 10)} কেজি নিলেই`} ৫০০ গ্রাম ঝোলা গুড় ফ্রি</span>
                    <div className="meter" aria-hidden="true">{[1, 2, 3, 4].map((s) => <b key={s} className={s <= kg ? "filled" : ""}></b>)}</div></div>
                </div>
              )}
              <button type="button" className="pbtn" onClick={scrollOrder}><span className="back"></span><span className="front">অর্ডার করুন{units ? ` · ${takaSep(total)}` : ""} <Plane /></span></button>
            </div>
            <p className="sr-only" role="status" aria-live="polite">{announce}</p>
            <p className="delivery" id="deliveryLine">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 6h12v11H2zM14 10h4l3 3v4h-7z" /><circle cx="6.5" cy="17.5" r="1.8" /><circle cx="17" cy="17.5" r="1.8" /></svg>
              {" "}সারা দেশে ডেলিভারি{deliveryConfigured ? <> {units && !delivery ? "ফ্রি" : taka(delivery)}</> : null} &nbsp;·&nbsp; হাতে পেয়ে টাকা দিন
            </p>
          </section>

          <section className="album" id="album" aria-labelledby="album-heading">
            <div className="intro">
              <div className="album-scene" aria-hidden="true">
                <img className="album-fields" src={`${A}/fields.webp`} alt="" />
                <img className="album-palms" src={`${A}/grove.webp`} alt="" />
              </div>
              <div>
                <p className="kicker">আমাদের ছবির খাতা</p>
                <h2 id="album-heading">খেজুরতলায় পিঠার আসর</h2>
                <p>মাটির হাঁড়িতে ভাপ উঠছে। কেউ পিঠা গড়ছেন, কেউ বসে পড়েছেন গরম পিঠা আর ঝোলা গুড় নিয়ে।</p>
              </div>
            </div>
            <div className="wall" id="wall">
              {ALBUM.map((ph, i) => (
                <button key={i} type="button" className="photo" aria-label={`${ph.alt} বড় করে দেখুন`} onClick={() => setLb({ set: ALBUM, i })}>
                  <img src={ph.src} alt={ph.alt} loading="lazy" draggable={false} /><Zoom />
                </button>
              ))}
            </div>
          </section>
        </div>

        <section className="nb" id="nb" aria-labelledby="nb-h">
          <div className="wrap">
            <p className="kick rise">দায়িত্বশীল তথ্য</p>
            <h2 className="nb-title rise" id="nb-h" style={{ "--d": "80ms" } as React.CSSProperties}>খেজুরের গুড় নিয়ে<br /><em>পুষ্টিবিদের কথা</em></h2>
            <div className="nb-grid">
              <div className="nb-tile nb-photo rise" style={{ "--d": "150ms" } as React.CSSProperties}>
                <img src={`${A}/gachhi.webp`} alt="খেজুর গাছে রস নামানোর প্রস্তুতি নিচ্ছেন একজন গাছি" width={720} height={1080} loading="lazy" />
                <svg className="nb-lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <path d="M84 34 L84 16 L56 12" style={{ "--len": 46 } as React.CSSProperties}></path>
                  <path d="M26 90 L26 80 L40 76" style={{ "--len": 26 } as React.CSSProperties}></path>
                </svg>
                <span className="nb-pin pop" style={{ left: "84%", top: "34%", "--d": "500ms" } as React.CSSProperties} aria-hidden="true"><span><Shape name="burst" color="#f47b5c" /></span><b>১</b></span>
                <span className="nb-pin pop" style={{ left: "26%", top: "90%", "--d": "650ms" } as React.CSSProperties} aria-hidden="true"><span><Shape name="flower" color="#3f8f6b" /></span><b>২</b></span>
                <span className="nb-tag rise" style={{ left: 8, top: "6%", "--d": "900ms" } as React.CSSProperties}>গাছ চাঁছা</span>
                <span className="nb-tag rise" style={{ left: "40%", top: "70%", "--d": "1000ms" } as React.CSSProperties}>রসের হাঁড়ি</span>
              </div>
              <figure className="nb-tile nb-quote rise" style={{ "--d": "250ms" } as React.CSSProperties}>
                <span className="nb-big spin" style={{ "--t": "36s" } as React.CSSProperties}><Shape name="flower" color="#ffffff" /></span>
                <i className="spin" style={{ "--t": "18s" } as React.CSSProperties}><Shape name="sparkle" color="#f47b5c" /></i>
                <blockquote>“খেজুরের গুড় শুধু মিষ্টি নয়, এটি বাঙালির শীতকালীন ঐতিহ্যের এক অবিচ্ছেদ্য অংশ। ভাপা পিঠা, পায়েস কিংবা পাটিসাপটার স্বাদে এর জুড়ি নেই। তবে প্রাকৃতিক উৎস থেকে তৈরি হলেও গুড় মূলত চিনিসমৃদ্ধ একটি খাবার। তাই স্বাস্থ্যসচেতন জীবনযাপনে এর আসল স্বাদ উপভোগ করুন পরিমিত পরিমাণে।”</blockquote>
                <figcaption>— পুষ্টিবিদ মুরাদ পারভেজ</figcaption>
              </figure>
              <div className="nb-tile nb-fact rise" style={{ background: "#1f5fd6", "--d": "350ms" } as React.CSSProperties}>
                <span className="nb-big spin r" style={{ "--t": "30s" } as React.CSSProperties}><Shape name="scallop" color="#ffffff" /></span>
                <span className="stk bob" style={{ "--t": "5s" } as React.CSSProperties}><Sweet name="sandesh" /></span>
                <b>ডায়াবেটিস থাকলে</b>
                <small>চিকিৎসকের পরামর্শ মেনে চলুন</small>
              </div>
              <div className="nb-tile nb-sweets rise" style={{ "--d": "650ms" } as React.CSSProperties}>
                <span className="nb-big2 spin" style={{ "--t": "40s" } as React.CSSProperties}><Shape name="scallop" color="#fbd772" /></span>
                <p><b>গুড় দিয়ে যা বানাবেন</b><small>শীতের পিঠা-পুলি থেকে মিষ্টি</small></p>
                <div className="nb-row" id="sweetsRow">
                  {[["bhapa", "ভাপা পিঠা", "-6deg"], ["patishapta", "পাটিসাপটা", "5deg"], ["chitoi", "চিতই", "-4deg"], ["moa", "মোয়া", "6deg"], ["rosogolla", "রসগোল্লা", "-5deg"]].map(([s, label, rot], i) => (
                    <span key={s} className="stk bob" style={{ "--t": `${5 + i * 0.3}s`, rotate: rot } as React.CSSProperties}><Sweet name={s} /><em>{label}</em></span>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className="order-sec" id="orderK" aria-labelledby="km-heading">
          <div className="memo-main">
            <div className="memo-intro">
              <span className="memo-script">শিশির ভেজা ভোর, গুড়ের মিঠে ঘোর</span>
              <p>গাছ থেকে হাঁড়ি, হাঁড়ি থেকে বাড়ি — গুড় লাভারের খেজুরের গুড় এবার আপনার দোরগোড়ায়।</p>
            </div>
            <div className="paper-wrap">
              <svg className="paper-clip" viewBox="0 0 28 76" aria-hidden="true"><g fill="none" strokeLinecap="round" strokeLinejoin="round"><path d="M10 52 V14 A5 5 0 0 1 20 14" stroke="#5d6268" strokeWidth="2.5" /><path d="M10 52 V14 A5 5 0 0 1 20 14" stroke="#a7abb1" strokeWidth="1.6" /><path d="M20 14 V58 A5 5 0 0 1 10 58" stroke="#5d6268" strokeWidth="2.5" /><path d="M20 14 V58 A5 5 0 0 1 10 58" stroke="#a7abb1" strokeWidth="1.6" /></g></svg>
              <article className="paper" id="paper">
                <div className="paper-head">
                  <img src={`${A}/logo.webp`} alt="" width={240} height={171} />
                  <div><h2 id="km-heading" tabIndex={-1}>{thankyou ? "ধন্যবাদ!" : "অর্ডার করুন"}</h2><p>গুড় লাভার · রাজশাহী</p></div>
                  <span className="serial" aria-hidden="true">খাতা নং<br /><b>০১</b></span>
                </div>
                <div id="orderBody">
                  {!thankyou && (<>
                  <div className="gal">
                    <div className="gal-rail" id="galRail" role="region" aria-label="খেজুরের গুড়ের ছবি" tabIndex={0}
                      onScroll={(e) => { const el = e.currentTarget; const idx = Math.min(galProducts.length - 1, Math.max(0, Math.round(el.scrollLeft / Math.max(el.clientWidth, 1)))); if (idx !== galIdx) setGalIdx(idx); }}>
                      {galProducts.map((p) => (
                        <div key={p.id} className="gal-slide">{imgOf(p) ? <img src={imgOf(p)} alt={nameOf(p)} width={960} height={1200} loading="lazy" draggable={false} /> : null}</div>
                      ))}
                    </div>
                    <div className="gal-capsule" id="galCapsule">
                      {galProducts.map((p, i) => (
                        <button key={p.id} type="button" aria-label={`${nameOf(p)} ছবি দেখুন`} aria-current={i === galIdx ? "true" : "false"}
                          onClick={() => { setGalIdx(i); const rail = document.getElementById("galRail"); rail?.scrollTo({ left: i * rail.clientWidth, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }); }}>
                          {imgOf(p) ? <img src={imgOf(p)} alt="" width={44} height={44} loading="lazy" /> : null}
                        </button>
                      ))}
                    </div>
                  </div>
                  <h3 className="step" id="km-packs-label"><i>১</i>গুড় বেছে নিন</h3>
                  <p className="step-sub">একাধিক নিতে পারেন</p>
                  <div className="rows" id="rows" role="group" aria-labelledby="km-packs-label" tabIndex={-1}>
                    {products.map((p, pi) => {
                      const key = gurKey(p.name); const q = qtyOf(p.id);
                      const v = variantOf(p); const stock = stockOf(p, v);
                      const variants = (p.variants || []).filter((x: any) => x.isActive);
                      const custDef = customizationOf(p);
                      const custSel: CustomizationSelection = items.find((i) => i.productId === p.id)?.customization?.selection || { groups: [] };
                      const dup = products.findIndex((x) => gurKey(x.name) === key) !== pi;
                      const chkId = dup ? `chk-${key}-${pi}` : `chk-${key}`;
                      const pts = Array.from({ length: 20 }, (_, t) => { const n = Math.PI * t / 10 - Math.PI / 2, a = t % 2 ? 11.2 : 14; return (16 + a * Math.cos(n)).toFixed(2) + "," + (16 + a * Math.sin(n)).toFixed(2); }).join(" ");
                      const setCust = (groupKey: string, patch: { optionKeys?: string[]; text?: string }) => {
                        const groups = custDef.map((g) => {
                          const cur = custSel.groups.find((x) => x.key === g.key) || { key: g.key };
                          return g.key === groupKey ? { ...cur, ...patch } : cur;
                        });
                        pickCustomization(p, { groups });
                      };
                      return (
                        <div key={p.id} className="row" id={dup ? `row-${key}-${pi}` : `row-${key}`} data-checked={q > 0 ? "true" : "false"} {...(freeDelivery && ["combo", "family"].includes(key) ? { "data-ships-free": "" } : {})}>
                          <label className="pick">
                            <input className="sr-only" id={chkId} type="checkbox" checked={q > 0} disabled={stock === 0} onChange={(e) => setQty(p, e.target.checked ? (MINQ[key] || 1) : 0)} />
                            <span className="thumb-wrap">{(v?.image || imgOf(p)) ? <img className="thumb" src={v?.image || imgOf(p)} alt="" width={56} height={56} loading="lazy" /> : null}
                              <svg className="check" viewBox="0 0 32 32" aria-hidden="true"><polygon className="ring" points={pts} /><polygon className="edge" points={pts} /><polygon className="fill" points={pts} /><path className="tick" d="M10.5 16.5l3.6 3.6 7.6-8.2" /></svg></span>
                            <span className="copy"><b>{nameOf(p)}</b><span className="rprice">{taka(priceOf(p, v))}<small>{labelOf(p, v) ? ` / ${labelOf(p, v)}` : ""}</small>{compareOf(p) ? <s>{taka(compareOf(p))}</s> : null}</span>
                            {stock === 0 ? <span className="stock-out">স্টক শেষ</span> : stock <= 5 && stock < 999 ? <span className="stock-low">মাত্র {bn(stock)}টি বাকি</span> : null}</span>
                          </label>
                          <div className="ctl">
                            {q > 0 ? (
                              <div className="qty" role="group" aria-label={`${nameOf(p)} পরিমাণ`}>
                                <button type="button" aria-label="কমান" onClick={() => { const next = q - 1; rollDir.current[p.id] = -1; setQty(p, next); if (next < (MINQ[key] || 1)) requestAnimationFrame(() => document.getElementById(chkId)?.focus({ preventScroll: true })); }}>−</button>
                                <output aria-live="polite"><span className="kg-roll" key={q} ref={(el) => { if (el && typeof el.animate === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) { const dir = rollDir.current[p.id] || 1; el.animate([{ transform: `translateY(${12 * dir}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 280, easing: "cubic-bezier(.22,1,.36,1)" }); } }}><span>{bn(Math.round(kgOf(p, v) * q * 10) / 10)} কেজি</span><small>{taka(priceOf(p, v) * q)}</small></span></output>
                                <button type="button" aria-label="বাড়ান" disabled={q >= Math.min(10, stock)} onClick={() => { rollDir.current[p.id] = 1; setQty(p, q + 1); }}>+</button>
                              </div>
                            ) : <span className="add" aria-hidden="true">{stock === 0 ? "স্টক শেষ" : "যোগ করুন"}</span>}
                          </div>
                          {variants.length > 1 ? (
                            <div className="variant-row" role="group" aria-label={`${nameOf(p)} প্যাক বেছে নিন`}>
                              {variants.map((x: any) => (
                                <button key={x.id} type="button" aria-pressed={v?.id === x.id} disabled={stockOf(p, x) === 0}
                                  className={v?.id === x.id ? "on" : ""} onClick={() => pickVariant(p, x)}>
                                  {variantLabelOf(x) || taka(priceOf(p, x))}{stockOf(p, x) === 0 ? " · স্টক শেষ" : ""}
                                </button>
                              ))}
                            </div>
                          ) : null}
                          {q > 0 && custDef.length > 0 ? (
                            <div className="cust-row">
                              {custDef.map((g) => {
                                const cur = custSel.groups.find((x) => x.key === g.key);
                                return (
                                  <fieldset key={g.key}>
                                    <legend>{g.label}{g.required ? " *" : ""}</legend>
                                    {g.type === "text" ? (
                                      <input type="text" maxLength={g.maxLength} value={cur?.text || ""}
                                        onChange={(e) => setCust(g.key, { text: e.target.value })} />
                                    ) : (g.options || []).map((o) => {
                                      const on = (cur?.optionKeys || []).includes(o.key);
                                      return (
                                        <button key={o.key} type="button" aria-pressed={on} className={on ? "on" : ""}
                                          onClick={() => setCust(g.key, { optionKeys: g.type === "multi"
                                            ? (on ? (cur?.optionKeys || []).filter((k) => k !== o.key) : [...(cur?.optionKeys || []), o.key])
                                            : [o.key] })}>
                                          {o.label}{o.priceDelta ? ` · +${taka(o.priceDelta)}` : ""}
                                        </button>
                                      );
                                    })}
                                  </fieldset>
                                );
                              })}
                            </div>
                          ) : null}
                          {NOTE[key] ? <p className="row-note"><mark>{NOTE[key]}</mark></p> : null}
                          {key === "family" ? <p className="perk-gift"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="8" width="18" height="4" /><path d="M5 12v9h14v-9M12 8v13M12 8s-4 0-4-2.5S11 2 12 8Zm0 0s4 0 4-2.5S13 2 12 8Z" /></svg><span>সাথে ৫০০ গ্রাম ঝোলা গুড়</span><b>ফ্রি</b></p> : null}
                          {freeDelivery && ["combo", "family"].includes(key) ? <p className="perk-ship"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 6h12v11H2zM14 10h4l3 3v4h-7z" /><circle cx="6.5" cy="17.5" r="1.8" /><circle cx="17" cy="17.5" r="1.8" /></svg>হোম ডেলিভারি <b>ফ্রি</b></p> : null}
                        </div>
                      );
                    })}
                  </div>
                  <div id="giftBox">
                    {giftOffered && (
                      <p className="gift" data-done={giftEarned ? "true" : "false"}>
                        <span>{giftEarned ? <>🎁 <b>৫০০ গ্রাম ঝোলা গুড় ফ্রি</b> পাচ্ছেন!</> : <>আর <b>{bn(Math.round((4 - kg) * 10) / 10)} কেজি</b> নিলে <b>৫০০ গ্রাম ঝোলা গুড় ফ্রি</b></>}</span>
                        <span className="gift-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, kg / 4 * 100)}%` }}></span></span>
                      </p>
                    )}
                  </div>
                  </>)}
                  {checkoutNode}
                  {!thankyou && <div className="signoff"><span>বিশ্বাসের সঙ্গে,</span><b>গুড় লাভার</b><img src={`${A}/logo.webp`} alt="" /></div>}
                </div>
              </article>
            </div>
          </div>
        </section>
      </main>

      <footer id="footer">
        <div className="ft-wave" aria-hidden="true"><svg viewBox="0 0 400 40" preserveAspectRatio="none"><path d="M0 40 V18 C 50 0, 100 0, 150 16 S 250 34, 300 16 S 370 2, 400 14 V40Z" fill="#fbd772" /><path d="M0 18 C 50 0, 100 0, 150 16 S 250 34, 300 16 S 370 2, 400 14" fill="none" stroke="#f47b5c" strokeWidth="4" /></svg></div>
        <div className="ft-in">
          <span className="ftd pop" style={{ "--d": "100ms", left: "4%", top: "8%", width: 44, height: 44 } as React.CSSProperties}><span className="spin" style={{ "--t": "18s", display: "block", width: "100%", height: "100%" } as React.CSSProperties}><Shape name="burst" color="#f47b5c" /></span></span>
          <span className="ftd pop" style={{ "--d": "200ms", right: "16%", top: "4%", width: 24, height: 24 } as React.CSSProperties}><span className="twk" style={{ display: "block", width: "100%", height: "100%" }}><Shape name="sparkle" color="#f6a623" /></span></span>
          <span className="ftd pop" style={{ "--d": "300ms", right: "5%", top: "6%", width: 30, height: 30 } as React.CSSProperties}><span className="spin r" style={{ "--t": "22s", display: "block", width: "100%", height: "100%" } as React.CSSProperties}><Shape name="flower" color="#e3c4ec" /></span></span>
          <div className="ft-badge">
            <span className="ft-badge-bg spin" style={{ "--t": "60s" } as React.CSSProperties}><Shape name="scallop" color="#fffaf2" /></span>
            <div className="brand-logo ft-logo" role="img" aria-label="গুড় লাভার"><img src={`${A}/logo.webp`} alt="" width={240} height={171} loading="lazy" /><span className="brand-word" aria-hidden="true"><span>গুড়</span><span>লাভার</span></span></div>
          </div>
          <p className="ft-tag">প্রকৃতির স্বাদ, যত্নের সঙ্গে পৌঁছে দিই আপনার ঘরে।</p>
          <div className="sg">
            <a className="sg-cell" href={callHref}>
              <span className="sg-idx num">০১</span>
              <span className="sg-ico sg-phone"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path className="ring" d="M8 3c.5 0 2.5 4.5 2.5 5 0 1-1.5 2-2 3s.5 2 1.5 3c.39.39 2 2 3 1.5s2-2 3-2c.5 0 5 2 5 2.5 0 2-1.5 3.5-3 4-1.5.5-2.5.5-4.5 0s-3.5-1-6-3.5S4.5 13 4 11s-.5-3 0-4.5S6 3 8 3Z" /></svg><i></i></span>
              <b>কল করুন</b><small className="num">{callLabel}</small>
              <svg className="sg-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7M8 7h9v9" /></svg>
            </a>
            <a className="sg-cell" href={waHref} target="_blank" rel="noopener noreferrer">
              <span className="sg-idx num">০২</span>
              <span className="sg-ico sg-wa"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z" /></svg><i></i></span>
              <b>হোয়াটসঅ্যাপ</b><small>মেসেজে অর্ডার</small>
              <svg className="sg-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7M8 7h9v9" /></svg>
            </a>
          </div>
          <p className="ft-trust"><b>ক্যাশ অন ডেলিভারি</b> · সারা বাংলাদেশে</p>
          <nav className="ft-pol" aria-label="নীতিমালা">
            <a href="https://www.gurlover.com.bd/privacy-policy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>
            <a href="https://www.gurlover.com.bd/refund-and-return-policy" target="_blank" rel="noopener noreferrer">Refund &amp; Return</a>
            <a href="https://www.gurlover.com.bd/terms-and-conditions" target="_blank" rel="noopener noreferrer">Terms &amp; Conditions</a>
          </nav>
          <a className="ft-credit" href="https://www.arc-bangladesh.com/" target="_blank" rel="noopener noreferrer"><small>Designed &amp; Engineered by</small><i></i><img src={`${A}/arc.webp`} alt="Arc Labs Corporation" width={188} height={72} loading="lazy" /></a>
          <p className="ft-copy">© <span className="num">{bn(new Date().getFullYear())}</span> গুড় লাভার · {storeAddress || <>নওহাটা, পবা, রাজশাহী, বাংলাদেশ, <span className="num">৬২১৩</span></>}</p>
        </div>
      </footer>

      <div className={`bar${barShow && units && !thankyou ? " show" : ""}`} id="stickyBar">
        <p id="barText">{bn(selected.length)}টি গুড় · ডেলিভারিসহ<b>{taka(total)}</b></p>
        <button type="button" onClick={scrollOrder}>অর্ডার করুন</button>
      </div>

      {lb && (
        <dialog className="lightbox" ref={(el) => { if (el && !el.open) { try { el.showModal(); } catch { el.setAttribute("open", ""); } } }} aria-label="ছবির অ্যালবাম" onClose={() => setLb(null)} onClick={(e) => { if (e.target === e.currentTarget) setLb(null); }}>
          <button type="button" className="lb-close" aria-label="বন্ধ করুন" onClick={() => setLb(null)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg></button>
          <img src={lb.set[lb.i]?.src} alt={lb.set[lb.i]?.alt || ""} />
          <div className="lb-controls">
            <button type="button" aria-label="আগের ছবি" onClick={() => setLb({ set: lb.set, i: (lb.i - 1 + lb.set.length) % lb.set.length })}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg></button>
            <span aria-live="polite">{lb.set[lb.i]?.alt}</span>
            <button type="button" aria-label="পরের ছবি" onClick={() => setLb({ set: lb.set, i: (lb.i + 1) % lb.set.length })}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg></button>
          </div>
        </dialog>
      )}
    </div>
  );
}
