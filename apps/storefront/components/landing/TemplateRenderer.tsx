"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import { LandingOrderProvider, useOrder, type OrderLineItem } from "./LandingOrderContext";
import { CountdownTimer, StockIndicator } from "./LandingUtils";
import { useStorefrontConfig } from '@/context/StorefrontConfigContext';
import { useAuth } from '@/context/AuthContext';
import { trackAddToCart, trackEvent } from '@/lib/tracking';
import { computeCartSignature } from '@/lib/cart-signature';
import { getOrCreateCtxId } from '@/lib/tracking-client';
import { buildPurchaseSharedData, buildPurchaseUserData } from '@/lib/purchase-payload';
import { resolveCatalogId } from '@/lib/catalog-id';
import { resolveDeliveryCharge } from '@/lib/shipping-charge';
import { checkoutIdempotencyKey, clearCheckoutIdempotencyKey } from '@/lib/idempotency-key';
import {
  availableGateways,
  captureIncompleteLead,
  collectCheckoutSignals,
  type PublicGateway,
} from '@/lib/landing-checkout';
import { foldBanglaDigits, normalizePhone } from '@/lib/phone-utils';
import EcoMateCredit from '@/components/EcoMateCredit';
import { AutoGrowTextarea } from "@/components/checkout/AutoGrowTextarea";
import { useAutoDiscounts } from '@/hooks/useAutoDiscounts';
import nextDynamic from "next/dynamic";
// Online-payment popup shared with website checkout; lazy so COD
// landings (the Gur default) ship none of it.
const PaymentPopup = nextDynamic(
  () => import('@/app/(main)/checkout/PaymentPopup').then((m) => m.PaymentPopup),
  { ssr: false },
);
import GurSpace, { parsePackKg } from "./GurSpace";
import { getDistricts, getThanas } from "@/lib/api/delivery-areas";
import { resolveCheckoutFields, type LandingCheckoutFields } from "@/lib/checkout-fields";
import { sanitizeDefinition } from "@/lib/customization";

/**
 * Landing template-mode AddToCart (AddToCart catalog fix). The landing AI SDK
 * (`window.EcoMate.track`) is mounted by EcoMateSDK in custom mode; template
 * mode has no SDK, so call central trackAddToCart directly with the product's
 * catalog id (sku || id) so Browser + CAPI mirror get the SAME event_id.
 */
function useLandingAddToCart() {
  const { config } = useStorefrontConfig();
  const { user } = useAuth();
  return (p: any, variant?: any, quantityAdded = 1) => {
    const unitPrice = Number(variant?.price ?? p?.salePrice ?? p?.basePrice ?? p?.price ?? 0) || 0;
    trackAddToCart({
      contentId: resolveCatalogId(p, variant),
      contentName: p?.name,
      contentCategory: typeof p?.category === 'string' ? p.category : p?.category?.name,
      unitPrice,
      quantityAdded,
      currency: config?.currency?.code || 'BDT',
      email: user?.email,
      country: 'BD',
    });
  };
}

interface SectionProps {
  section: any;
  index: number;
  products?: any[];
  /** Landing-level free-delivery offer (checkout section flag;
   * legacy Gur sections without the flag heal to true, explicit
   * false always wins). Parent computes once for picker+bill. */
  freeDelivery?: boolean;
  landingSlug?: string;
  checkoutFields?: LandingCheckoutFields;
}

// Gur Lover design tokens (original khejurer-gur page): cream paper,
// brown ink, terracotta accent, olive, marigold CTA with hard shadow.
const GUR = {
  bg: "bg-[#f4eee3] text-[#462615]",
  card: "bg-[#fffdf6] shadow-[0_16px_48px_rgba(58,29,15,.08)]",
  cta: "bg-[#fbd772] text-[#18328a] font-extrabold rounded-full shadow-[0_6px_0_#ab3819] active:translate-y-1 active:shadow-none transition-all",
};
const bn = (n: number) => Number(n || 0).toLocaleString("bn-BD");
// Year in Bangla digits without thousands grouping (© ২০২৬, not © ২,০২৬).
const bnYear = (y: number) => String(y).replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)]);
/** Section-assigned products in assigned order. The page fetch and
 * the products API both reorder; the admin Product Grid order the
 * merchant arranged must be what renders. Empty section assignment
 * falls back to the page-assigned products. */
function orderedSectionProducts(section: any, products: any[] = []): any[] {
  const ids: string[] = Array.isArray(section?.productIds) ? section.productIds.filter(Boolean) : [];
  if (!ids.length) return products;
  const byId = new Map(products.map((p: any) => [p?.id, p]));
  const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
  return ordered.length ? ordered : products;
}
/** Gur picker canonical order, matched by
 * product name — never by assigned index. Staging assigned the
 * six packs newest-first (foil first), so index fallback put the
 * combo image on the foil card and preselected foil ৳410 instead
 * of the original combo ৳990. Family is checked before combo/
 * brick because its name contains both words. Unknown merchant
 * products keep assigned order after the known six. */
// unit/detail/note: original card copy (price per pack/kg, combo
// contents, free-gift and minimum-order notes). A buyer must see
// what quantity "১" means; merchant description still wins below.
const GUR_CARDS = [
  { key: "combo", match: /২\.৫|2\.5|কম্বো|combo/i, unit: "২.৫ কেজি", detail: "ফয়েল পাটালি, গোল পাটালি, ঝোলা, দানাদার ও বীজ গুড় — প্রতিটি ৫০০ গ্রাম।", note: "" },
  { key: "family", match: /ফ্যামিলি|family/i, unit: "৪ কেজি", detail: "বীজ গুড় ১ কেজি, ঝোলা গুড় ১ কেজি ও ইট পাটালি ২ কেজি।", note: "সাথে ৫০০ গ্রাম ঝোলা গুড় ফ্রি" },
  { key: "brick", match: /ইট|brick/i, unit: "কেজি", detail: "", note: "১টি বারের ওজন প্রায় ২ কেজি, তাই মিনিমাম অর্ডার ২ কেজি করার অনুরোধ রইল।" },
  { key: "jhola", match: /ঝোলা|jhola/i, unit: "কেজি", detail: "", note: "" },
  { key: "bij", match: /বীজ|চকলেট|bij|beej|chocolate/i, unit: "কেজি", detail: "", note: "" },
  { key: "foil", match: /ফয়েল|foil/i, unit: "কেজি", detail: "", note: "" },
];
const GUR_MEDIA_OUTLETS = ["কালের কণ্ঠ", "ডিবিসি নিউজ", "দৈনিক ইত্তেফাক", "জিটিভি", "যুগান্তর", "সময় টিভি", "আরটিভি"];
/** Original album: 10 named আসর photos. Only assets already
 * seeded elsewhere in the preset; merchant gallery wins. */
const GUR_ALBUM = [
  { src: "https://www.mangolover.com.bd/new-khejurer-gur/basket.webp", title: "ঝুড়ি ভরা গুড়" },
  { src: "https://www.mangolover.com.bd/new-khejurer-gur/tree-still.webp", title: "গাছে রসের হাঁড়ি" },
  { src: "https://www.mangolover.com.bd/new-khejurer-gur/village.webp", title: "গ্রামের উঠোন" },
  { src: "https://www.mangolover.com.bd/new-khejurer-gur/boil-still.webp", title: "উঠোনে রস জ্বাল" },
  { src: "https://www.mangolover.com.bd/new-khejurer-gur/uses-jhola.webp", title: "ঝোলা গুড়ে চিতই" },
  { src: "https://www.mangolover.com.bd/khejurer-gur/uthon/village.webp", title: "খেজুরতলায় পিঠার আসর" },
  { src: "https://www.mangolover.com.bd/new-khejurer-gur/wheel.webp", title: "এক বাক্সে পাঁচ স্বাদ" },
  { src: "https://www.mangolover.com.bd/new-khejurer-gur/jar-jhola.webp", title: "ঝোলা গুড়ের জার" },
  { src: "https://www.mangolover.com.bd/new-khejurer-gur/jar-bij.webp", title: "বীজ গুড়ের জার" },
  { src: "https://www.mangolover.com.bd/khejurer-gur/gachhi.webp", title: "গাছি" },
];
/** কোন গুড় কিসে জমে? original 4 tabs (ঝোলা/বীজ/ফয়েল/ইট).
 * Rows follow the flavour copy; images are preset assets. */
const GUR_USES = [
  { title: "ঝোলা গুড়", image: "https://www.mangolover.com.bd/new-khejurer-gur/uses-jhola.webp", rows: [{ title: "চিতই পিঠা", text: "ডুবিয়ে" }, { title: "ভাপা পিঠা", text: "ওপরে ঢেলে" }, { title: "রুটি-পরোটা", text: "ছিঁড়ে ডুবিয়ে" }] },
  { title: "বীজ গুড়", image: "https://www.mangolover.com.bd/new-khejurer-gur/jar-bij.webp", rows: [{ title: "মুড়ি", text: "নারকেলের সঙ্গে মেখে" }, { title: "ভাপা পিঠা", text: "ভেতরে দিয়ে" }, { title: "পায়েস", text: "ওপরে ছড়িয়ে" }] },
  { title: "ফয়েল পাটালি", image: "https://www.mangolover.com.bd/new-khejurer-gur/patali-foil.webp", rows: [{ title: "পাটিসাপটা", text: "নারকেলের সঙ্গে জ্বাল দিয়ে পুর" }, { title: "পায়েস", text: "ভেঙে মিশিয়ে" }, { title: "মোয়া", text: "জ্বাল দিয়ে বেঁধে" }] },
  { title: "ইট পাটালি", rows: [{ title: "পায়েস", text: "ভেঙে মিশিয়ে" }, { title: "পাটিসাপটা", text: "পুর বানিয়ে" }, { title: "শীতের পিঠা-পুলি", text: "সারা মৌসুমের জন্য" }] },
];
function gurCardRank(name: any): number {
  const n = String(name || "");
  // Family first: "ফ্যামিলি কম্বো-০২ ইট পাটালি" also matches combo+brick.
  if (GUR_CARDS[1].match.test(n)) return 1;
  const i = GUR_CARDS.findIndex((c) => c.match.test(n));
  return i === -1 ? GUR_CARDS.length : i;
}
/** Stepper/bill quantity label. Pack units already carry a number
 * ("২.৫ কেজি"), so "১ ২.৫ কেজি" reads as ১২.৫ কেজি — pack count
 * needs the × separator ("১ × ২.৫ কেজি"). Per-kg singles are
 * counted in kg, so "১ কেজি" is already unambiguous. */
function gurQtyLabel(qty: number, unit?: string): string {
  if (!unit) return bn(qty);
  return /^[০-৯0-9]/.test(unit) ? `${bn(qty)} × ${unit}` : `${bn(qty)} ${unit}`;
}
function gurOrderedProducts(products: any[] = []): any[] {
  return products
    .map((p, i) => ({ p, i, rank: gurCardRank(p?.name) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((x) => x.p);
}
/** Product image is product data only (seeded into the product
 * row / merchant upload). No section or template fallback, so
 * picker, card, PDP and cart always agree. */
function gurCardImage(_section: any, prod: any, _prodIndex: number): string | undefined {
  return prod?.images?.[0] || prod?.variants?.find((v: any) => v?.image)?.image || undefined;
}
/** Free-delivery offer for a landing: explicit checkout flag wins;
 * legacy Gur checkout/picker (created before the flag) heals to
 * true because the template copy already promises free delivery. */
function landingFreeDelivery(sections: any[] = []): boolean {
  const checkout = sections.find((s: any) => s?.type === "checkout-form");
  if (checkout) return checkout.freeDelivery ?? checkout.variant === "gur";
  const picker = sections.find(
    (s: any) => s?.type === "featured-grid" && s?.variant === "gur",
  );
  return picker ? picker.freeDelivery ?? true : false;
}
/** Original bill line: সম্ভাব্য ডেলিভারি <+1 day> – <+3 days>, Bangla dates. */
function gurDeliveryEstimate(now = new Date()): string {
  // Space etaText() verbatim format: same-month range collapses
  // to "৫–৭ জানুয়ারি" — the Intl long form wrapped/clipped the
  // bill ETA on mobile.
  const months = ["জানুয়ারি", "ফেব্রুয়ারি", "মার্চ", "এপ্রিল", "মে", "জুন", "জুলাই", "আগস্ট", "সেপ্টেম্বর", "অক্টোবর", "নভেম্বর", "ডিসেম্বর"];
  const a = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const b = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 3);
  const range = a.getMonth() === b.getMonth()
    ? `${bn(a.getDate())}–${bn(b.getDate())} ${months[b.getMonth()]}`
    : `${bn(a.getDate())} ${months[a.getMonth()]} – ${bn(b.getDate())} ${months[b.getMonth()]}`;
  return `সম্ভাব্য ডেলিভারি ${range}`;
}
/** Bangla display name + pack kg for Gur bill/thank-you lines:
 * bilingual catalogue names and 500g siblings previously wrapped
 * the mobile bill and counted 0.5kg as 1kg in the gift rule. */
const gurDisplayName = (n: any) => String(n || "").split("|")[0].trim() || String(n || "");
const gurLineKg = (item: any) =>
  parsePackKg(item?.variantLabel) ?? parsePackKg(item?.productName) ?? [2.5, 4, 1, 1, 1, 1][gurCardRank(item?.productName)] ?? 1;
const gurLineTotal = (item: any) =>
  (item.price + (item.customization?.addonPerUnit || 0)) * item.quantity + (item.customization?.addonPerLine || 0);
function GurStep({ n }: { n: string }) {
  return (
    <span aria-hidden="true" className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-[#ab3819] text-lg font-extrabold text-[#fffdf6]">
      {n}
    </span>
  );
}
function scrollToCheckout() {
  document.getElementById("checkout")?.scrollIntoView({ behavior: "smooth" });
}

function HeroSection({ section }: SectionProps) {
  if (section.variant === "gur") {
    // Space composition (Boss screenshots 2026-12-31): গুড় লাভার
    // logo, nutritionist ribbon, two-tone display headline,
    // village strip, group-photo carousel, pot offer card, pill
    // CTA. Merchant images/title win; preset images are the
    // carousel photos, never product photos.
    const photos: string[] = (section.images || []).filter(Boolean);
    const carousel = photos.length ? photos : [
      "https://www.mangolover.com.bd/khejurer-gur/uthon/village.webp",
      "https://www.mangolover.com.bd/new-khejurer-gur/village.webp",
      "https://www.mangolover.com.bd/new-khejurer-gur/uses-jhola.webp",
    ];
    const isDefaultTitle = !section.title || section.title === "খেজুরের গুড়";
    const cta = section.ctaText === "অর্ডার করুন" ? "এখনই অর্ডার করুন" : section.ctaText;
    return (
      <section className="overflow-hidden bg-[#f7f0dd] text-[#462615]">
        <div className="mx-auto max-w-[1080px] px-5 pb-8 pt-6 text-center">
          <div className="flex flex-col items-center">
            <span className="relative block h-14 w-14">
              <Image src="https://www.mangolover.com.bd/khejurer-gur/mango-mark.webp" alt="" fill className="object-contain" sizes="56px" priority />
            </span>
            <span className="text-3xl font-extrabold leading-none text-[#e86a17]">গুড়</span>
            <span className="text-3xl font-extrabold leading-tight text-[#e86a17] underline decoration-[#ab3819] decoration-2 underline-offset-4">লাভার</span>
          </div>
          {isDefaultTitle ? (
            <p className="mt-4 flex flex-wrap items-center justify-center gap-2 text-base font-extrabold text-[#2f4a1e] md:text-xl">
              <span className="-rotate-1 bg-[#2f4a1e] px-3 py-1 text-[#fffdf6] [clip-path:polygon(0_0,100%_0,96%_100%,4%_100%)]">পুষ্টিবিদ</span>
              <span className="underline decoration-[#f2b705] decoration-4 underline-offset-4">মুরাদ পারভেজের</span>
            </p>
          ) : null}
          <h1 className="mt-3 font-extrabold leading-[1.05] text-[clamp(44px,9vw,92px)]">
            {isDefaultTitle ? (
              <>
                <span className="block text-[#3d2314]">পিঠা পায়েসের</span>
                <span className="block"><span className="text-[#b83a1c]">মিঠে</span>{" "}
                  <span className="bg-[#2f4a1e] px-3 text-[#fffdf6] shadow-[0_6px_0_#f2b705]">আয়োজন</span>
                </span>
              </>
            ) : section.title}
          </h1>
          <div aria-hidden="true" className="relative mx-auto mt-2 h-16 max-w-3xl md:h-24">
            <Image src="https://www.mangolover.com.bd/new-khejurer-gur/village.webp" alt="" fill className="object-cover object-bottom opacity-80 [mask-image:linear-gradient(to_bottom,transparent,black_45%)]" sizes="768px" />
            <span className="absolute right-[12%] top-0 h-12 w-12 rounded-full bg-[#f2c14e]/80 md:h-16 md:w-16" />
          </div>
          <div data-gur-hero-carousel className="-mx-5 flex items-stretch justify-center gap-3 overflow-hidden px-5">
            {carousel.slice(0, 3).map((src, i) => (
              <span key={i} className={`relative block shrink-0 overflow-hidden border-4 border-white shadow-[0_14px_30px_-12px_rgba(88,43,19,.4)] ${i === 1 || carousel.length === 1 ? "aspect-[4/3] w-[72%] max-w-[560px]" : "mt-6 aspect-[3/4] w-[22%] max-w-[180px] " + (i === 0 ? "-rotate-2" : "rotate-2")}`}>
                <Image src={src} alt="" fill className="object-cover" sizes="(max-width: 768px) 72vw, 560px" priority={i === 1} />
              </span>
            ))}
          </div>
          {section.subtitle ? (
            <p className="mx-auto mt-6 flex max-w-xl items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-[#c98a2d] bg-[#fde9b8] px-5 py-3 text-base font-extrabold text-[#7a2d12] md:text-xl">
              <span aria-hidden="true" className="text-3xl">🏺</span>
              <span>{section.subtitle}</span>
              <span className="shrink-0 rotate-6 bg-[#b83a1c] px-2.5 py-1 text-sm text-white [clip-path:polygon(50%_0,62%_12%,82%_6%,86%_26%,100%_38%,90%_54%,100%_70%,84%_78%,82%_100%,64%_90%,48%_100%,36%_88%,16%_96%,14%_74%,0_60%,10%_44%,0_26%,18%_20%,24%_0)]">ফ্রি</span>
            </p>
          ) : null}
          {cta ? (
            <button onClick={scrollToCheckout} className="mt-5 inline-flex items-center gap-3 rounded-full border-2 border-[#1d2f7a] bg-[#f2b705] px-10 py-4 text-xl font-extrabold text-[#1d2f7a] shadow-[5px_6px_0_#2f7a3d] transition-all active:translate-y-1 active:shadow-none">
              {cta} <span aria-hidden="true">➤</span>
            </button>
          ) : null}
          {section.offerEndsAt || section.stockCount ? (
            <div className="mt-6 flex flex-wrap justify-center gap-4">
              {section.offerEndsAt && <CountdownTimer targetDate={section.offerEndsAt} />}
              {section.stockCount ? <StockIndicator count={section.stockCount} /> : null}
            </div>
          ) : null}
        </div>
      </section>
    );
  }
  if (section.variant === "food") {
    const gur = false;
    const fan: string[] = (section.images || []).filter(Boolean).slice(0, 5);
    return (
      <section className={gur ? "bg-[#f4eee3] text-[#462615]" : "bg-[#2a1205] text-white"}>
        <div className="max-w-[1080px] mx-auto px-5 pt-14 pb-16 text-center">
          {section.badgeText ? (
            <span className={gur
              ? "inline-block bg-[#ffe066] text-[#462615] font-bold px-4 py-1.5 rounded-full text-sm -rotate-2"
              : "inline-block bg-[#fbbb14] text-[#1a0e04] font-bold px-4 py-1.5 rounded-full text-sm"}>
              {section.badgeText}
            </span>
          ) : null}
          <h1 className="mt-6 font-extrabold leading-[1.1] text-[clamp(49px,6.3vw,97px)]">
            {section.title || (gur ? "খেজুরের গুড়" : "Food Lover")}
          </h1>
          {section.subtitle ? <p className="mt-4 text-base md:text-lg opacity-80 max-w-2xl mx-auto">{section.subtitle}</p> : null}
          {(fan.length || section.image) ? (
            <div className="mt-10 flex justify-center items-end" aria-hidden="true">
              {(fan.length ? fan : [section.image]).map((src: string, i: number, arr: string[]) => (
                <div key={i} className="relative w-28 h-36 md:w-44 md:h-56 bg-[#fffdf6] p-2 pb-6 rounded-[3px] shadow-[0_10px_22px_-10px_rgba(88,43,19,.27)]"
                  style={{ transform: `rotate(${(i - (arr.length - 1) / 2) * 7}deg)`, marginInline: i ? "-14px" : 0, zIndex: i }}>
                  <Image src={src} alt="" fill className="object-cover p-2 pb-6" sizes="176px" priority={i === 2} />
                </div>
              ))}
            </div>
          ) : null}
          {section.offerEndsAt || section.stockCount ? (
            <div className="flex flex-wrap justify-center gap-4 mt-8">
              {section.offerEndsAt && <CountdownTimer targetDate={section.offerEndsAt} />}
              {section.stockCount ? <StockIndicator count={section.stockCount} /> : null}
            </div>
          ) : null}
          {section.ctaText ? (
            <button onClick={() => document.getElementById('checkout')?.scrollIntoView({ behavior: 'smooth' })}
              className={gur
                ? "mt-9 inline-block bg-[#fbd772] text-[#18328a] font-extrabold px-10 py-4 rounded-full text-lg shadow-[0_6px_0_#ab3819] active:translate-y-1 active:shadow-none transition-all"
                : "mt-9 inline-block bg-[#fbbb14] text-[#1a0e04] font-extrabold px-10 py-4 rounded-full text-lg hover:bg-[#e5a80f] transition-colors"}>
              {section.ctaText}
            </button>
          ) : null}
        </div>
      </section>
    );
  }
  return (
    <section className="relative min-h-[70vh] flex items-center bg-gradient-to-br from-indigo-900 via-purple-900 to-slate-900 text-white overflow-hidden">
      {section.image && (
        <div className="absolute inset-0 opacity-30">
          <Image src={section.image} alt="Hero background" fill className="object-cover" />
        </div>
      )}
      <div className="relative z-10 max-w-5xl mx-auto px-6 text-center py-24 md:py-32">
        {/* Offer badge */}
        {section.badgeText && (
          <div className="inline-flex items-center gap-2 bg-white/20 backdrop-blur-md border border-white/30 text-white text-sm font-semibold px-5 py-2 rounded-full mb-8 shadow-[0_8px_30px_rgb(0,0,0,0.12)] transform hover:scale-105 transition-transform cursor-default">
            <span className="w-2 h-2 rounded-full bg-red-400 animate-pulse"></span>
            {section.badgeText}
          </div>
        )}
        <h1 className="text-5xl md:text-7xl font-extrabold tracking-tight leading-[1.1] mb-8 drop-shadow-lg">{section.title || "Premium Collection"}</h1>
        {section.subtitle && <p className="text-xl md:text-2xl text-white/90 mb-10 max-w-3xl mx-auto font-medium leading-relaxed drop-shadow-md">{section.subtitle}</p>}
        {/* Countdown and stock */}
        <div className="flex flex-wrap items-center justify-center gap-4 mb-10">
          {section.offerEndsAt && <CountdownTimer targetDate={section.offerEndsAt} />}
          {section.stockCount && <StockIndicator count={section.stockCount} />}
        </div>
        {section.ctaText && (
          <button
            onClick={() => {
              window.EcoMate?.track?.("ViewContent", { section: "hero" });
              document.getElementById('checkout')?.scrollIntoView({ behavior: 'smooth' });
            }}
            className="inline-block bg-white text-gray-900 font-extrabold px-10 py-5 rounded-full text-lg hover:bg-gray-50 transition-all duration-300 transform hover:scale-105 hover:-translate-y-1 shadow-[0_20px_40px_rgba(255,255,255,0.2)]"
          >
            {section.ctaText}
          </button>
        )}
      </div>
    </section>
  );
}

function FeaturesSection({ section }: SectionProps) {
  const items = section.items || [
    { text: "ক্যাশ অন ডেলিভারি", icon: "💵" },
    { text: "সারাদেশে ফ্রি ডেলিভারি", icon: "🚚" },
    { text: "৭ দিনের ইজি রিটার্ন", icon: "🔄" },
    { text: "১০০% অরিজিনাল প্রোডাক্ট", icon: "✅" },
    { text: "২৪/৭ গ্রাহক সাপোর্ট", icon: "🎧" },
    { text: "নিরাপদ পেমেন্ট", icon: "🛡️" },
  ];
  if (section.variant === "gur" && section.layout === "chips") {
    // Recipe chips + responsible-info note (original: গুড় দিয়ে যা বানাবেন).
    return (
      <section className="bg-[#f7f0dd] py-12 text-[#462615] md:py-16">
        <div className="mx-auto max-w-4xl px-5">
          <div className="rounded-3xl bg-[#fffaf0] p-6 shadow-[0_16px_40px_-20px_rgba(88,43,19,.4)] md:p-8">
          <h2 className="text-2xl font-extrabold md:text-3xl"><span className="bg-[#fde9b8] px-1">{section.title || "গুড় দিয়ে যা বানাবেন"}</span></h2>
          <p className="mt-1 font-semibold opacity-75">শীতের পিঠা-পুলি থেকে মিষ্টি</p>
          <ul className="mt-7 grid grid-cols-5 gap-2 text-center">
            {items.map((item: any, i: number) => (
              <li key={i} className="font-extrabold">
                <span aria-hidden="true" className="block text-4xl md:text-5xl">{["🍮", "🥞", "🍳", "🍡", "🧆"][i] || "🍮"}</span>
                <span className="mt-1 block text-xs md:text-sm">{item.text || item.title}</span>
              </li>
            ))}
          </ul>
          </div>
          {section.subtitle ? (
            <p className="mx-auto mt-8 w-fit rounded-[3px] border-l-4 border-[#ab3819] bg-[#fffdf6] px-5 py-3 font-semibold">
              {section.subtitle}
            </p>
          ) : null}
        </div>
      </section>
    );
  }
  if (section.variant === "gur") {
    // Notebook facts: ruled paper, red margin, hand-list rows.
    return (
      <section className="py-16 md:py-24 bg-[#f4eee3] text-[#462615]">
        <div className="max-w-2xl mx-auto px-5">
          <h2 className="text-3xl md:text-4xl font-extrabold text-center mb-10">{section.title || "পুষ্টির কথা"}</h2>
          <div className="rounded-[3px] bg-[#fffdf6] shadow-[0_16px_48px_rgba(58,29,15,.08)] px-8 py-6"
            style={{ backgroundImage: "repeating-linear-gradient(transparent, transparent 35px, rgba(171,56,25,.14) 36px)", borderLeft: "3px solid rgba(171,56,25,.45)" }}>
            {items.map((item: any, i: number) => (
              <p key={i} className="flex items-baseline gap-3 leading-9 text-base md:text-lg font-semibold">
                <span aria-hidden="true" className="text-[#495322]">✓</span>
                <span>{item.text || item.title || "Feature"}</span>
              </p>
            ))}
          </div>
        </div>
      </section>
    );
  }
  return (
    <section className="py-20 md:py-32 bg-gradient-to-b from-gray-50 to-white relative">
      <div className="max-w-6xl mx-auto px-6">
        <h2 className="text-3xl md:text-5xl font-extrabold tracking-tight text-center text-gray-900 mb-16">{section.title || "কেন আমাদের কাছ থেকে কিনবেন?"}</h2>
        <div className="grid grid-cols-2 md:grid-cols-3 gap-6 md:gap-8">
          {items.map((item: any, i: number) => (
            <div key={i} className="bg-white/60 backdrop-blur-xl border border-white/50 rounded-3xl p-8 text-center shadow-[0_8px_30px_rgb(0,0,0,0.04)] hover:-translate-y-1.5 hover:shadow-[0_20px_40px_rgb(0,0,0,0.08)] transition-all duration-300 group">
              <div className="w-16 h-16 bg-[var(--brand-primary,#4f46e5)]/10 text-[var(--brand-primary,#4f46e5)] rounded-2xl flex items-center justify-center mx-auto mb-6 group-hover:scale-110 transition-transform duration-300">
                <span className="text-3xl">{item.icon || "✓"}</span>
              </div>
              <p className="text-gray-800 font-bold text-lg">{item.text || "Feature"}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function DynamicProductSection({ section, products: assignedProducts = [], freeDelivery }: SectionProps) {
  const assigned = orderedSectionProducts(section, assignedProducts);
  const products = section.variant === "gur" ? gurOrderedProducts(assigned) : assigned;
  const gurFree = freeDelivery ?? landingFreeDelivery([section]);
  const { items, updateItem, subtotal } = useOrder();
  const { config: pickerConfig } = useStorefrontConfig();
  const fireAddToCart = useLandingAddToCart();

  if (section.variant === "gur") {
    // Step ১ of the original order form: product rows with price,
    // compare-at strike and a quantity stepper. No assigned
    // products = hidden (absent is invisible, never a placeholder).
    if (products.length === 0) return null;
    const qtyOf = (id: string) => items.find((i) => i.productId === id)?.quantity || 0;
    return (
      <section id="order" className="bg-[#f7f0dd] pb-4 pt-10 text-[#462615] md:pt-14">
        <div className="relative mx-auto max-w-3xl bg-white px-5 pb-8 pt-10 shadow-[0_20px_60px_rgba(58,29,15,.10)] md:px-8">
          <span aria-hidden="true" className="absolute -top-7 left-1/2 h-14 w-5 -translate-x-1/2 rounded-full border-[3px] border-[#8a8f98] bg-transparent" />
          <div className="relative mb-8 text-center">
            <span className="absolute left-0 top-1 text-3xl" aria-hidden="true">🥭</span>
            <span className="absolute right-0 top-0 text-right text-xs font-bold opacity-70">খাতা নং<span className="block text-2xl font-extrabold text-[#e2547a]">০১</span></span>
            <h2 className="text-4xl font-extrabold md:text-5xl">অর্ডার করুন</h2>
            <p className="mt-1 font-semibold opacity-75">গুড় লাভার · রাজশাহী</p>
            <span className="mx-auto mt-4 block h-0.5 max-w-md bg-[#462615]" />
          </div>
          {products.some((prod: any) => prod.images?.[0]) ? (
            <div className="mb-8">
              <span className="relative block aspect-[16/10] overflow-hidden rounded-2xl">
                <Image src={(products.find((prod: any) => gurCardRank(prod.name) === 3)?.images?.[0] || products.find((prod: any) => prod.images?.[0])?.images?.[0])} alt="" fill className="object-cover" sizes="(max-width: 768px) 100vw, 720px" />
              </span>
              <div className="mx-auto -mt-6 flex w-fit max-w-full gap-2 overflow-x-auto rounded-full bg-white px-3 py-2 shadow-[0_10px_28px_-12px_rgba(88,43,19,.45)]">
                {products.filter((prod: any) => prod.images?.[0]).map((prod: any) => (
                  <span key={prod.id} className={`relative block h-12 w-12 shrink-0 overflow-hidden rounded-full ${gurCardRank(prod.name) === 3 ? "ring-2 ring-[#462615] ring-offset-2" : ""}`}>
                    <Image src={prod.images[0]} alt={prod.name} fill className="object-cover" sizes="48px" />
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          <div className="flex items-center gap-3">
            <GurStep n="১" />
            <div>
              <h3 className="text-2xl md:text-3xl font-extrabold leading-tight">{section.title || "গুড় বেছে নিন"}</h3>
              {section.subtitle ? <p className="font-semibold opacity-80">{section.subtitle}</p> : null}
            </div>
          </div>
          <ul data-gur-product-grid="" className="mt-8 space-y-5">
            {products.map((prod: any, prodIndex: number) => {
              const variants = prod.variants?.filter((v: any) => v.isActive) || [];
              const firstVariant = variants[0];
              const price = parseFloat(String(firstVariant?.price || prod.salePrice || prod.basePrice || prod.price || 0));
              const compare = parseFloat(String(prod.basePrice || 0));
              const qty = qtyOf(prod.id);
              const line = items.find((i) => i.productId === prod.id);
              const cardImage = gurCardImage(section, prod, prodIndex);
              const setQty = (next: number) => {
                // Preserve the customer's selected variant: the
                // stepper must not reset price/label/stock to the
                // first variant, or the selector total jumps to a
                // price the customer did not choose.
                const chosen = variants.find((v: any) => v.id === line?.variantId) || firstVariant;
                updateItem(prod.id, {
                  productName: prod.name,
                  productImage: gurCardImage(section, prod, prodIndex),
                  variantId: chosen?.id,
                  variantLabel: chosen?.attributeValues?.map((av: any) => av.attributeValue?.value).join(" / "),
                  price: parseFloat(String(chosen?.price || prod.salePrice || prod.basePrice || prod.price || 0)),
                  maxStock: chosen?.stock ?? prod.stock ?? 999,
                  quantity: Math.max(0, Math.min(next, 99)),
                });
                if (next > qty) fireAddToCart(prod);
              };
              return (
                <li key={prod.id} className={`relative rounded-2xl border p-4 pt-6 md:p-5 md:pt-7 ${qty > 0 ? "border-[#e8c87a] bg-[#fdf3d7]" : "border-[#462615]/15 bg-white"}`}>
                  <div className="flex items-start gap-4">
                  <span className="relative block h-24 w-24 shrink-0 overflow-hidden rounded-xl bg-[#f4eee3] md:h-28 md:w-28">
                    {qty > 0 ? <span aria-hidden="true" className="absolute left-1 top-1 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-[#c22f1d] text-sm font-extrabold text-white">✓</span> : null}
                    {cardImage ? (
                      <Image src={cardImage} alt={prod.name} fill className="object-cover" sizes="112px" />
                    ) : null}
                  </span>
                  <div className="min-w-0 flex-1">
                    <h3 className="font-extrabold text-base md:text-lg leading-tight">{prod.name}</h3>
                    <p className="mt-1 text-xl font-extrabold text-[#ab3819]">
                      ৳{bn(price)}
                      {GUR_CARDS[gurCardRank(prod.name)] ? <span className="text-sm font-bold"> / {GUR_CARDS[gurCardRank(prod.name)].unit}</span> : null}
                      {compare > price ? <s className="ml-2 text-sm font-semibold text-[#462615]/50">৳{bn(compare)}</s> : null}
                    </p>
                    {(prod.description || prod.shortDescription || GUR_CARDS[gurCardRank(prod.name)]?.detail) ? (
                      <p className="mt-3 border-t border-dashed border-[#462615]/25 pt-3 text-center text-sm font-bold md:text-base"><span className="bg-[#ffe066] px-1">{prod.description || prod.shortDescription || GUR_CARDS[gurCardRank(prod.name)].detail}</span></p>
                    ) : null}
                    {GUR_CARDS[gurCardRank(prod.name)]?.note ? (
                      <p className="mt-3 border-t border-dashed border-[#462615]/25 pt-3 text-center text-sm font-bold md:text-base"><span className="bg-[#ffe066] px-1">{GUR_CARDS[gurCardRank(prod.name)].note}</span></p>
                    ) : null}
                    {(gurFree || (pickerConfig?.deliveryConfigured && Number(pickerConfig?.delivery?.charge ?? 1) === 0)) && gurCardRank(prod.name) <= 1 ? (
                      <p className="absolute -top-3.5 right-4 rounded-full bg-[#1e5c2e] px-4 py-1.5 text-sm font-extrabold text-white shadow">🚚 হোম ডেলিভারি <span className="text-[#f2b705]">ফ্রি</span></p>
                    ) : null}
                    {variants.length > 1 ? (
                      <div className="mt-2 flex flex-wrap gap-2">
                        {variants.map((v: any) => {
                          const isSelected = items.find((i) => i.productId === prod.id)?.variantId === v.id;
                          return (
                            <button key={v.id} type="button" aria-pressed={isSelected}
                              onClick={() => updateItem(prod.id, {
                                productName: prod.name,
                                productImage: gurCardImage(section, prod, prodIndex),
                                variantId: v.id,
                                variantLabel: v.attributeValues?.map((av: any) => av.attributeValue?.value).join(" / "),
                                price: parseFloat(String(v.price || prod.salePrice || prod.basePrice || 0)),
                                maxStock: v.stock ?? 999,
                                // Choosing a variant keeps the chosen
                                // quantity (at least 1) so the total
                                // reflects variant price x quantity.
                                quantity: Math.max(qty, 1),
                              })}
                              className={`rounded-full px-3.5 py-1.5 text-xs font-extrabold ${isSelected ? "bg-[#495322] text-[#fffdf6]" : "bg-[#f4eee3]"}`}>
                              {v.attributeValues?.map((av: any) => av.attributeValue?.value).join(" / ")}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                  {qty === 0 ? (
                    <button type="button" onClick={() => setQty(1)} className="shrink-0 rounded-2xl border-2 border-[#462615]/70 px-5 py-3 text-base font-extrabold md:px-8">যোগ করুন</button>
                  ) : (
                    <div className="flex shrink-0 items-center gap-2 rounded-2xl border-2 border-[#462615]/70 px-3 py-2">
                      <button type="button" aria-label="কমান" onClick={() => setQty(qty - 1)} className="h-9 w-9 text-xl font-bold active:scale-95">−</button>
                      <span data-gur-qty-label className="min-w-14 text-center font-extrabold">{GUR_CARDS[gurCardRank(prod.name)] ? gurQtyLabel(qty, GUR_CARDS[gurCardRank(prod.name)].unit) : bn(qty)}<span className="block text-sm font-extrabold text-[#c22f1d]">৳{bn(price * qty)}</span></span>
                      <button type="button" aria-label="বাড়ান" onClick={() => setQty(qty + 1)} className="h-9 w-9 text-xl font-bold active:scale-95">+</button>
                    </div>
                  )}
                  </div>
                  {gurCardRank(prod.name) === 1 ? (
                    <p className="-mx-4 -mb-4 mt-4 flex items-center justify-between bg-[#c22f1d] px-5 py-3 font-extrabold text-white md:-mx-5 md:-mb-5"><span>🎁 সাথে ৫০০ গ্রাম ঝোলা গুড়</span><span className="rounded-full bg-[#f2b705] px-3 py-0.5 text-[#462615]">ফ্রি</span></p>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {subtotal > 0 ? (
            <p data-gur-selector-total="" className="mt-6 flex items-center justify-between rounded-[3px] bg-[#fcf6e6] px-5 py-4 text-lg font-extrabold">
              <span>নির্বাচিত মোট</span>
              <span>৳{bn(subtotal)}</span>
            </p>
          ) : null}
        </div>
      </section>
    );
  }

  if (products.length === 0) {
    return (
      <section className="py-16 md:py-24 bg-gray-50">
        <div className="max-w-6xl mx-auto px-6">
          <h2 className="text-3xl md:text-4xl font-bold text-center text-gray-900 mb-12">{section.title || "Our Products"}</h2>
          <p className="text-center text-gray-400">Select products in the admin panel.</p>
        </div>
      </section>
    );
  }

  const getQty = (productId: string) => items.find(i => i.productId === productId)?.quantity || 0;

  // Scenario C: Multiple Products (Combo or Store view)
  if (products.length > 1) {
    return (
      <section className="py-16 md:py-24 bg-gray-50">
        <div className="max-w-6xl mx-auto px-6">
          <h2 className="text-3xl md:text-4xl font-extrabold text-center text-gray-900 mb-12">{section.title || "Choose Your Package"}</h2>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 md:gap-6">
            {products.map((p: any) => {
              const variants = p.variants?.filter((v: any) => v.isActive) || [];
              const firstVariant = variants[0];
              const price = parseFloat(String(firstVariant?.price || p.salePrice || p.basePrice || p.price || 0));
              const qty = getQty(p.id);
              return (
              <div key={p.id} className="bg-white rounded-[4px] overflow-hidden shadow-[0_8px_30px_rgb(0,0,0,0.04)] border border-gray-100 hover:-translate-y-1.5 hover:shadow-[0_20px_40px_rgb(0,0,0,0.08)] transition-all duration-500 group flex flex-col">
                <div className="aspect-square bg-gray-50 relative overflow-hidden">
                  {p.images?.[0] && <Image src={p.images[0]} alt={p.name} fill className="object-cover group-hover:scale-105 transition-transform duration-700 ease-out" sizes="(max-width: 768px) 50vw, 25vw" />}
                </div>
                <div className="p-5 md:p-6 flex flex-col flex-1">
                  <h3 className="font-bold text-gray-900 text-base md:text-lg mb-2 line-clamp-2 leading-tight">{p.name}</h3>
                  <p className="text-xl md:text-2xl font-extrabold text-[color:var(--brand-primary,#4f46e5)] mb-4">৳{price.toLocaleString('en-BD')}</p>
  
                  <div className="mt-auto">
                    {/* Inline variant selector */}
                    {variants.length > 1 && (
                      <div className="flex flex-wrap gap-2 mb-4">
                        {variants.map((v: any) => {
                          const isSelected = items.find(i => i.productId === p.id)?.variantId === v.id;
                          return (
                            <button
                              key={v.id}
                              onClick={() => {
                                updateItem(p.id, {
                                  variantId: v.id,
                                  variantLabel: v.attributeValues?.map((av: any) => av.attributeValue?.value).join(' / '),
                                  price: parseFloat(String(v.price || p.salePrice || p.basePrice || 0)),
                                  maxStock: v.stock ?? 999,
                                  quantity: isSelected ? 0 : 1,
                                });
                              }}
                              className={`text-xs px-3.5 py-2 rounded-full border font-bold transition-all duration-300 ${
                                isSelected
                                  ? 'bg-[var(--brand-primary,#4f46e5)] text-white border-[var(--brand-primary,#4f46e5)] shadow-md'
                                  : 'bg-white text-gray-700 border-gray-200 hover:border-[var(--brand-primary,#4f46e5)]/50 hover:bg-gray-50'
                              }`}
                            >
                              {v.attributeValues?.map((av: any) => av.attributeValue?.value).join(' / ')}
                            </button>
                          );
                        })}
                      </div>
                    )}
  
                    {/* Quantity stepper */}
                    <div className="flex items-center justify-between border border-gray-200 bg-gray-50/50 rounded-full overflow-hidden p-1">
                      <button
                        onClick={() => {
                          const newQty = Math.max(0, qty - 1);
                          if (newQty === 0) updateItem(p.id, { quantity: 0 });
                          else updateItem(p.id, { quantity: newQty });
                        }}
                        className="w-10 h-10 flex items-center justify-center bg-white rounded-full text-gray-600 hover:bg-gray-100 hover:text-gray-900 shadow-sm transition-all text-xl font-medium active:scale-95"
                      >
                        {qty > 0 ? '−' : ''}
                      </button>
                      <span className="w-12 text-center text-base font-bold text-gray-900">{qty || 0}</span>
                      <button
                        onClick={() => {
                          if (qty === 0) {
                            updateItem(p.id, {
                              productName: p.name,
                              productImage: p.images?.[0],
                              variantId: firstVariant?.id,
                              variantLabel: firstVariant?.attributeValues?.map((av: any) => av.attributeValue?.value).join(' / '),
                              price: parseFloat(String(firstVariant?.price || p.salePrice || p.basePrice || p.price || 0)),
                              maxStock: firstVariant?.stock ?? p.stock ?? 999,
                              quantity: 1,
                            });
                          } else {
                            updateItem(p.id, { quantity: Math.min(qty + 1, 99) });
                          }
                          fireAddToCart(p);
                        }}
                        className="w-10 h-10 flex items-center justify-center bg-white rounded-full text-gray-600 hover:bg-gray-100 hover:text-gray-900 shadow-sm transition-all text-xl font-medium active:scale-95"
                      >
                        +
                      </button>
                    </div>
                  </div>
                </div>
              </div>
              );
            })}
          </div>
        </div>
      </section>
    );
  }

  // Scenarios A & B: Single Product (Simple or Variable)
  const p = products[0];
  const variants = p.variants?.filter((v: any) => v.isActive) || [];
  const firstVariant = variants[0];
  const price = parseFloat(String(firstVariant?.price || p.salePrice || p.basePrice || p.price || 0));
  const qty = getQty(p.id);

  return (
    <section className="py-16 md:py-24 bg-white">
      <div className="max-w-5xl mx-auto px-6">
        <h2 className="text-3xl md:text-4xl font-extrabold text-center text-gray-900 mb-12">{section.title || "Get Yours Today"}</h2>
        
        <div className="flex flex-col md:flex-row bg-white rounded-[4px] overflow-hidden shadow-[0_20px_60px_rgb(0,0,0,0.06)] border border-gray-100">
          {/* Image Side */}
          <div className="w-full md:w-1/2 bg-gray-50 relative aspect-square md:aspect-auto">
            {p.images?.[0] && <Image src={p.images[0]} alt={p.name} fill className="object-cover" sizes="(max-width: 768px) 100vw, 50vw" />}
          </div>
          
          {/* Content Side */}
          <div className="w-full md:w-1/2 p-8 md:p-12 flex flex-col justify-center">
            <h3 className="font-extrabold text-2xl md:text-3xl text-gray-900 mb-4">{p.name}</h3>
            <p className="text-3xl font-extrabold text-[color:var(--brand-primary,#4f46e5)] mb-8">৳{price.toLocaleString('en-BD')}</p>

            {/* Scenario B: Variable Product - Variant Selectors */}
            {variants.length > 1 && (
              <div className="mb-8">
                <p className="text-sm font-bold text-gray-700 mb-3 uppercase tracking-wider">Select Option</p>
                <div className="flex flex-wrap gap-3">
                  {variants.map((v: any) => {
                    const isSelected = items.find(i => i.productId === p.id)?.variantId === v.id;
                    return (
                      <button
                        key={v.id}
                        onClick={() => {
                          updateItem(p.id, {
                            variantId: v.id,
                            variantLabel: v.attributeValues?.map((av: any) => av.attributeValue?.value).join(' / '),
                            price: parseFloat(String(v.price || p.salePrice || p.basePrice || 0)),
                            maxStock: v.stock ?? 999,
                            quantity: isSelected ? 0 : (qty === 0 ? 1 : qty),
                          });
                        }}
                        className={`px-5 py-3 rounded-xl border-2 font-bold transition-all duration-300 ${
                          isSelected
                            ? 'bg-[var(--brand-primary,#4f46e5)] text-white border-[var(--brand-primary,#4f46e5)] shadow-lg scale-105'
                            : 'bg-white text-gray-700 border-gray-200 hover:border-[var(--brand-primary,#4f46e5)]/50 hover:bg-gray-50'
                        }`}
                      >
                        {v.attributeValues?.map((av: any) => av.attributeValue?.value).join(' / ')}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Quantity Stepper (Same for both) */}
            <div className="mb-8">
               <p className="text-sm font-bold text-gray-700 mb-3 uppercase tracking-wider">Quantity</p>
               <div className="inline-flex items-center justify-between border-2 border-gray-100 bg-gray-50 rounded-2xl overflow-hidden p-1 w-48">
                  <button
                    onClick={() => {
                      const newQty = Math.max(0, qty - 1);
                      if (newQty === 0) updateItem(p.id, { quantity: 0 });
                      else updateItem(p.id, { quantity: newQty });
                    }}
                    className="w-12 h-12 flex items-center justify-center bg-white rounded-xl text-gray-600 hover:bg-gray-100 hover:text-gray-900 shadow-sm transition-all text-2xl font-medium active:scale-95"
                  >
                    −
                  </button>
                  <span className="w-12 text-center text-xl font-bold text-gray-900">{qty || 0}</span>
                  <button
                    onClick={() => {
                      if (qty === 0) {
                        updateItem(p.id, {
                          productName: p.name,
                          productImage: p.images?.[0],
                          variantId: firstVariant?.id,
                          variantLabel: firstVariant?.attributeValues?.map((av: any) => av.attributeValue?.value).join(' / '),
                          price: parseFloat(String(firstVariant?.price || p.salePrice || p.basePrice || p.price || 0)),
                          maxStock: firstVariant?.stock ?? p.stock ?? 999,
                          quantity: 1,
                        });
                      } else {
                        updateItem(p.id, { quantity: Math.min(qty + 1, 99) });
                      }
                      fireAddToCart(p);
                    }}
                    className="w-12 h-12 flex items-center justify-center bg-white rounded-xl text-gray-600 hover:bg-gray-100 hover:text-gray-900 shadow-sm transition-all text-2xl font-medium active:scale-95"
                  >
                    +
                  </button>
               </div>
            </div>

            <button 
              onClick={() => {
                if (qty === 0) {
                   updateItem(p.id, {
                     productName: p.name,
                     productImage: p.images?.[0],
                     variantId: firstVariant?.id,
                     variantLabel: firstVariant?.attributeValues?.map((av: any) => av.attributeValue?.value).join(' / '),
                     price: parseFloat(String(firstVariant?.price || p.salePrice || p.basePrice || p.price || 0)),
                     maxStock: firstVariant?.stock ?? p.stock ?? 999,
                     quantity: 1,
                   });
                }
                document.getElementById('checkout')?.scrollIntoView({ behavior: 'smooth' });
              }}
              className="w-full bg-[var(--brand-primary,#4f46e5)] text-white font-extrabold py-5 rounded-2xl text-xl hover:brightness-90 transition-all shadow-[0_10px_30px_rgba(79,70,229,0.3)] hover:-translate-y-1"
            >
              Order Now 🚀
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

export function CheckoutFormSection({ section, freeDelivery, landingSlug, products, checkoutFields }: SectionProps) {
  const landingFree = freeDelivery ?? landingFreeDelivery([section]);
  const [step, setStep] = useState<"form" | "submitting" | "success" | "error">("form");
  const [placed, setPlaced] = useState<any>(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [phoneRaw, setPhoneRaw] = useState("");
  const [phoneError, setPhoneError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [copyLabel, setCopyLabel] = useState("কপি করুন");
  const [district, setDistrict] = useState("");
  const [thana, setThana] = useState("");
  const [districtOptions, setDistrictOptions] = useState<any[]>([]);
  const [thanaOptions, setThanaOptions] = useState<any[]>([]);
  // Canonical district/thana (same delivery-areas API as website
  // checkout): free-text district silently broke district-charge
  // matching and courier area mapping.
  useEffect(() => {
    if (!section.spaceForm) return;
    let cancelled = false;
    getDistricts().then((d) => { if (!cancelled) setDistrictOptions(Array.isArray(d) ? d : []); }).catch(() => {});
    return () => { cancelled = true; };
  }, [section.spaceForm]);
  useEffect(() => {
    if (!section.spaceForm || !district) { setThanaOptions([]); return; }
    let cancelled = false;
    getThanas(district).then((t) => { if (!cancelled) setThanaOptions(Array.isArray(t) ? t : []); }).catch(() => { if (!cancelled) setThanaOptions([]); });
    return () => { cancelled = true; };
  }, [section.spaceForm, district]);
  const pickDistrict = (val: string) => {
    setDistrict(val); setThana("");
    window.dispatchEvent(new CustomEvent("gur-district", { detail: val }));
  };
  const [selectedOptionId, setSelectedOptionId] = useState<string | null>(null);
  const [gateways, setGateways] = useState<PublicGateway[]>([
    { code: "cash", name: "Cash on Delivery", paymentOptionType: "CASH_ON_DELIVERY" },
  ]);
  const [paymentCode, setPaymentCode] = useState("cash");
  // Coupon + auto-discount: same engine math as website checkout.
  const [couponInput, setCouponInput] = useState("");
  const [appliedCoupon, setAppliedCoupon] = useState<any>(null);
  const [couponError, setCouponError] = useState("");
  const [couponLoading, setCouponLoading] = useState(false);
  // Coupon hidden behind one link until clicked (both landing forms).
  const [couponExpanded, setCouponExpanded] = useState(false);
  const [notesExpanded, setNotesExpanded] = useState(false);
  const expandSeededRef = useRef(false);
  const leadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isValidPhone = normalizePhone(phoneRaw) !== null;
  const { items, subtotal, reset: resetOrder } = useOrder();
  const { config } = useStorefrontConfig();
  const { user } = useAuth();
  const [payPopup, setPayPopup] = useState<{
    orderId: string; total: number; viewToken?: string;
    guestPhone?: string; guestName?: string;
  } | null>(null);
  const checkoutCfg = { ...config?.checkout, ...resolveCheckoutFields(config?.checkout, checkoutFields) };
  useEffect(() => {
    if (expandSeededRef.current) return;
    expandSeededRef.current = true;
    if (checkoutCfg.couponDefaultExpanded) setCouponExpanded(true);
    if (checkoutCfg.notesDefaultExpanded) setNotesExpanded(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const paymentOptions = checkoutCfg?.paymentOptions;

  // Enabled gateways only (tenant config), same source as storefront
  // checkout. COD fallback until the fetch lands / if it fails.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/gateways", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (cancelled || !body) return;
        const list = Array.isArray(body) ? body : body.data;
        if (Array.isArray(list) && list.length > 0) setGateways(list);
      })
      .catch((err) => { console.error('Request failed:', err); });
    return () => { cancelled = true; };
  }, []);

  const paymentChoices = availableGateways(gateways, paymentOptions);
  const selectedGateway =
    paymentChoices.find((g) => g.code === paymentCode) || paymentChoices[0];

  const shippingOptions =
    config?.shippingMode === "options" ? config.shippingOptions || [] : [];
  const activeOptionId =
    selectedOptionId && shippingOptions.some((o) => o.id === selectedOptionId)
      ? selectedOptionId
      : shippingOptions[0]?.id || null;

  // Delivery charge from tenant shipping config (options / district
  // zones / district charges / free-delivery threshold), mirroring
  // the backend derivation. Legacy section zones only display when
  // the tenant has no shipping config at all.
  const resolved = resolveDeliveryCharge({
    shippingMode: config?.shippingMode || "auto_district",
    shippingOptions,
    selectedShippingOptionId: activeOptionId,
    district: district || undefined,
    shippingZones: config?.shippingZones || [],
    districtCharges: config?.districtCharges || {},
    defaultCharge: config?.delivery?.charge ?? null,
    freeDeliveryMin: config?.delivery?.freeDeliveryMin || 0,
    subtotal,
  });
  // TODO(delivery-census 2026-12-30): legacy 60/120 fallback stays
  // ONLY until config-less tenants are listed and filled; then
  // remove it and block ordering with no rate. An explicit free
  // charge (0) is configured and must never reach this fallback.
  const legacyZones = section.deliveryZones || [
    { label: "ঢাকার ভিতরে", charge: 60 },
    { label: "ঢাকার বাইরে", charge: 120 },
  ];
  const [legacyZone, setLegacyZone] = useState(legacyZones[0]);
  const hasShippingConfig =
    typeof config?.deliveryConfigured === "boolean"
      ? config.deliveryConfigured
      : resolved.configured;
  const deliveryCharge = landingFree ? 0 : hasShippingConfig ? resolved.charge : legacyZone.charge;
  const couponCodeApplied = appliedCoupon?.valid ? appliedCoupon.coupon.code : undefined;
  const { autoDiscount, byDiscount, evaluatedCouponCode } = useAutoDiscounts(
    items.filter(i => i.quantity > 0).map(i => ({ id: i.productId, variantId: i.variantId, quantity: i.quantity, price: i.price } as any)),
    couponCodeApplied,
  );
  const discountsSettled = evaluatedCouponCode === (couponCodeApplied ?? null);
  const effAutoDiscount = discountsSettled ? autoDiscount : 0;
  const couponBase = Math.max(0, subtotal - effAutoDiscount);
  const couponDiscount = discountsSettled && appliedCoupon?.valid && appliedCoupon.coupon
    ? (appliedCoupon.coupon.type === 'percentage'
      ? (couponBase * Number(appliedCoupon.coupon.value)) / 100
      : Math.min(Number(appliedCoupon.coupon.value), couponBase))
    : 0;
  const total = Math.max(0, subtotal + deliveryCharge - effAutoDiscount - couponDiscount);
  const applyCoupon = async () => {
    const code = couponInput.trim();
    if (!code) return;
    setCouponLoading(true); setCouponError("");
    try {
      const { validateCoupon } = await import('@/lib/api/orders');
      const result = await validateCoupon(code);
      if (result?.valid) setAppliedCoupon(result);
      else { setAppliedCoupon(null); setCouponError(result?.message || 'Invalid coupon'); }
    } catch { setAppliedCoupon(null); setCouponError('Failed to validate coupon'); }
    finally { setCouponLoading(false); }
  };
  const removeCoupon = () => { setAppliedCoupon(null); setCouponInput(""); setCouponError(""); setCouponExpanded(false); };

  const validatePhone = (phone: string): boolean => {
    // One Classic checkout behavior: +880/880/01/1… with
    // spaces/dashes/hyphens all normalize to +880…
    if (!normalizePhone(phone)) {
      setPhoneError("Valid BD phone number required: 01XXXXXXXXX or +8801XXXXXXXXX");
      return false;
    }
    setPhoneError("");
    return true;
  };

  // Incomplete-order capture: debounced parent-side POST to
  // /api/checkout-leads as the customer types (same queue as
  // storefront checkout), with attribution/session/device signals.
  const scheduleLeadCapture = (form: HTMLFormElement) => {
    if (leadTimer.current) clearTimeout(leadTimer.current);
    leadTimer.current = setTimeout(() => {
      const val = (n: string) =>
        (form.elements.namedItem(n) as HTMLInputElement | null)?.value || undefined;
      captureIncompleteLead({
        name: val("name"),
        phone: phoneRaw,
        email: val("email"),
        address: val("address"),
        district: district || undefined,
        thana: val("thana"),
        paymentMethod: selectedGateway?.code,
        items: items
          .filter((i) => i.quantity > 0)
          .map((i) => ({
            id: i.productId,
            name: i.productName,
            price: i.price,
            quantity: i.quantity,
            image: i.productImage,
          })),
        source: "landing",
      });
    }, 800);
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setErrorMsg("");

    const form = e.currentTarget;
    const val = (n: string) =>
      (form.elements.namedItem(n) as HTMLInputElement | null)?.value?.trim() || "";
    const name = val("name");
    const phone = normalizePhone(phoneRaw) || phoneRaw.trim();
    const address = val("address");
    const email = val("email");
    const thanaVal = thana || val("thana");
    const couponCode = appliedCoupon?.valid ? appliedCoupon.coupon.code : undefined;
    const notes = val("notes") || undefined;
    const partialAmount = Number(val("partialAmount")) || undefined;

    const gurErr = section.variant === "gur";
    if (gurErr) {
      const errs: Record<string, string> = {};
      if (!items.some(i => i.quantity > 0)) errs.items = "অন্তত একটি গুড় বেছে নিন।";
      if (name.length < 2 || name.length > 120) errs.name = "আপনার পুরো নাম কমপক্ষে ২ অক্ষরে লিখুন।";
      if (!normalizePhone(phoneRaw)) errs.phone = "সঠিক মোবাইল নম্বর লিখুন, যেমন 01712345678 বা +8801712345678।";
      const words = address.split(/[\s,،]+/).filter(Boolean).length;
      if (address.length < 5 || words < 2) errs.address = "পুরো ঠিকানা লিখুন — অন্তত এলাকা ও জেলা (যেমন: মিরপুর, ঢাকা)।";
      setFieldErrors(errs);
      if (Object.keys(errs).length) {
        setErrorMsg(errs.items || errs.name || errs.phone || errs.address || "অর্ডারের তথ্য আবার দেখুন।");
        const first = errs.items ? "rows" : errs.name ? "km-name" : errs.phone ? "km-phone" : "km-address";
        document.getElementById(first)?.focus();
        return;
      }
    }
    if (!name || !phone) {
      setErrorMsg(gurErr ? "নাম ও মোবাইল নম্বর দিন" : "Name and phone are required");
      return;
    }
    if (!address) {
      setErrorMsg(gurErr ? "সম্পূর্ণ ঠিকানা দিন" : "Delivery address is required");
      return;
    }
    if (checkoutCfg?.districtRequired && !district) {
      setErrorMsg(gurErr ? "জেলা সিলেক্ট করুন।" : "District is required");
      document.getElementById("km-district")?.focus();
      return;
    }
    if (checkoutCfg?.thanaRequired && !thanaVal) {
      setErrorMsg(gurErr ? "থানা/উপজেলা সিলেক্ট করুন।" : "Thana is required");
      document.getElementById("km-thana")?.focus();
      return;
    }
    if (checkoutCfg?.emailRequired && !email) {
      setErrorMsg(gurErr ? "ইমেইল দিন।" : "Email is required");
      return;
    }
    if (resolved.noDeliveryError && !landingFree) {
      setErrorMsg(resolved.noDeliveryError);
      return;
    }
    if (!selectedGateway) {
      setErrorMsg(gurErr ? "এই স্টোরে পেমেন্ট মাধ্যম চালু নেই।" : "No payment method is available for this store");
      return;
    }
    if (
      selectedGateway.paymentOptionType === "PARTIAL_PAYMENT" &&
      (!partialAmount || partialAmount <= 0 || partialAmount >= total)
    ) {
      setErrorMsg(gurErr ? "অগ্রিম পরিমাণ ০-এর বেশি ও মোটের কম হতে হবে।" : "Enter an advance amount greater than 0 and less than the total");
      return;
    }
    if (!validatePhone(phone)) return;
    // Required customization groups must be answered (website
    // checkout parity); backend re-resolves prices from keys.
    for (const line of items.filter(i => i.quantity > 0)) {
      const prod = (products || []).find((p: any) => p.id === line.productId);
      for (const g of sanitizeDefinition(prod?.customization)) {
        if (!g.required) continue;
        const ans = line.customization?.selection?.groups?.find((x: any) => x.key === g.key);
        const answered = g.type === "text" ? Boolean(ans?.text?.trim()) : Boolean(ans?.optionKeys?.length);
        if (!answered) {
          setErrorMsg(gurErr ? `“${g.label}” বেছে নিন।` : `Please choose: ${g.label}`);
          document.getElementById("rows")?.focus();
          return;
        }
      }
    }

    // Lead only for a validated checkout attempt, with the phone the
    // bridge forwards as user data (previously fired pre-validation
    // with no phone, counting invalid submits as leads).
    window.EcoMate?.track?.("Lead", { section: "checkout", phone, name, email: email || undefined });

    const orderItems = items
      .filter(i => i.quantity > 0)
      .map(i => ({
        productId: i.productId,
        variantId: i.variantId || undefined,
        quantity: i.quantity,
        price: i.price,
        ...(i.customization?.selection ? { customization: i.customization.selection } : {}),
      }));

    if (orderItems.length === 0) {
      setErrorMsg(gurErr ? "আগে গুড় বেছে নিন" : "Please select at least one product above");
      setStep("form");
      return;
    }

    // InitiateCheckout at genuine checkout start (validated submit),
    // Classic payload shape + cart-signature dedup id. Previously this
    // was called after order creation into a bridge that dropped it.
    {
      const lines = items.filter(i => i.quantity > 0);
      const sig = computeCartSignature(lines.map(i => ({ id: i.productId, quantity: i.quantity, price: i.price })));
      const bucket = Math.floor(Date.now() / 5000);
      trackEvent('InitiateCheckout', {
        value: subtotal,
        currency: config?.currency?.code || 'BDT',
        content_type: 'product',
        content_ids: lines.map(i => i.productId),
        num_items: lines.reduce((s, i) => s + i.quantity, 0),
        contents: lines.map(i => ({ id: i.productId, quantity: i.quantity, item_price: i.price })),
        content_name: lines[0]?.productName,
      }, { phone, name, email: email || undefined, city: district || undefined, country: 'BD' },
      `initiate_checkout_${sig}_${getOrCreateCtxId().slice(-8)}_${bucket}`);
    }

    setStep("submitting");

    const signals = collectCheckoutSignals();
    const payload: Record<string, any> = {
      // Logged-in shopper attaches to the order, same as website
      // checkout (landing previously always ordered as guest).
      ...(user?.id ? { customerId: user.id } : {}),
      items: orderItems,
      guestName: name,
      guestPhone: phone,
      ...(email ? { guestEmail: email } : {}),
      ...(district ? { district } : {}),
      ...(thanaVal ? { thana: thanaVal } : {}),
      shippingAddress: {
        fullAddress: address,
        ...(district ? { district } : {}),
        ...(thanaVal ? { thana: thanaVal } : {}),
        ...(!hasShippingConfig ? { deliveryZone: legacyZone.label } : {}),
      },
      // No client shippingCharge: the server derives it from tenant
      // shipping config (selected option / district), exactly as
      // storefront checkout.
      ...(activeOptionId && !landingFree ? { selectedShippingOptionId: activeOptionId } : {}),
      // Landing source: backend verifies this published landing's
      // free-delivery flag server-side before zeroing shipping —
      // the client never sends a charge of its own.
      ...(landingSlug ? { sourceType: "landing", sourceSlug: landingSlug } : {}),
      paymentOptionType: selectedGateway.paymentOptionType,
      gatewayCode: selectedGateway.code,
      ...(selectedGateway.paymentOptionType === "PARTIAL_PAYMENT" && partialAmount
        ? { partialAmount }
        : {}),
      ...(couponCode ? { couponCode } : {}),
      ...(() => {
        const lines = items.filter(i => i.quantity > 0);
        const hasCombo = lines.some(i => gurCardRank(i.productName) <= 1);
        const totalKg = lines.reduce((sum, i) => sum + gurLineKg(i) * i.quantity, 0);
        const giftNote = section.variant === "gur" && ((!hasCombo && totalKg >= 4)
          || lines.some(i => gurCardRank(i.productName) === 1))
          ? "উপহার: ৫০০ গ্রাম ঝোলা গুড় ফ্রি (গুড় ল্যান্ডিং অফার)"
          : "";
        const merged = [notes, giftNote].filter(Boolean).join(" | ");
        return merged ? { customerNotes: merged } : {};
      })(),
      // One key per landing checkout attempt; retry/refresh
      // reuses it, the backend returns the first order.
      idempotencyKey: checkoutIdempotencyKey(
        'landing-template',
        JSON.stringify({ items: orderItems, phone }),
      ),
      ...(signals.attribution ? { attribution: signals.attribution } : {}),
      device: signals.device,
      ...(signals.trackingSessionId
        ? { trackingSessionId: signals.trackingSessionId }
        : {}),
    };

    try {
      const res = await fetch("/api/orders", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || `Order failed (${res.status})`);
      }

      const order = await res.json();
      clearCheckoutIdempotencyKey('landing-template');
      // Purchase through the shared funnel (browser Pixel + CAPI mirror,
      // purchase_{order.id} dedup, per-provider mode gates inside
      // trackEvent) — landing orders previously fired none. Order
      // response items may be absent; fall back to the submitted lines.
      {
        const lines = items.filter(i => i.quantity > 0);
        const purchaseOrder = {
          ...order,
          total: order.total ?? total,
          items: Array.isArray(order.items) && order.items.length ? order.items
            : lines.map(i => ({ productId: i.productId, quantity: i.quantity, price: i.price, product: { name: i.productName } })),
          guestName: name, guestPhone: phone, guestEmail: email || undefined,
          shippingAddress: { district: district || undefined, address },
        };
        const sessionKey = `tracked_order_${order.id}`;
        if (!sessionStorage.getItem(sessionKey)) {
          sessionStorage.setItem(sessionKey, 'true');
          trackEvent('Purchase',
            buildPurchaseSharedData(purchaseOrder, config?.currency?.code || 'BDT'),
            buildPurchaseUserData(purchaseOrder),
            `purchase_${order.id}`);
        }
      }
      // Online gateway: initiate payment with the same popup as
      // website checkout (previously the order sat unpaid behind a
      // success screen). COD needs no popup.
      if (selectedGateway.paymentOptionType !== "CASH_ON_DELIVERY") {
        setPayPopup({
          orderId: order.id,
          total: selectedGateway.paymentOptionType === "PARTIAL_PAYMENT" && partialAmount
            ? partialAmount
            : Number(order.total) || total,
          viewToken: order.viewToken || undefined,
          guestPhone: phone,
          guestName: name,
        });
      }
      setPlaced({ order, lines: items.filter(i => i.quantity > 0), total, deliveryCharge, customer: { name, phone, address } });
      if (section.spaceForm) window.dispatchEvent(new Event("gur-thankyou"));
      resetOrder();
      setStep("success");
    } catch (err: any) {
      setErrorMsg(section.variant === "gur"
        ? "অর্ডারটি সম্পন্ন হয়নি। তথ্য যাচাই করে আবার চেষ্টা করুন।"
        : err.message || "Failed to place order. Please try again.");
      setStep("form");
    }
  };

  const paymentPopup = payPopup ? (
    <PaymentPopup
      orderId={payPopup.orderId}
      total={payPopup.total}
      viewToken={payPopup.viewToken}
      guestPhone={payPopup.guestPhone}
      guestName={payPopup.guestName}
      onClose={() => setPayPopup(null)}
      onSuccess={() => setPayPopup(null)}
    />
  ) : null;

  if (step === "success" && section.spaceForm) {
    const orderNo = String(placed?.order?.displayId || placed?.order?.orderNumber || placed?.order?.number || placed?.order?.id || "");
    const lines = placed?.lines || [];
    const hasCombo = lines.some((i: any) => gurCardRank(i.productName) <= 1);
    const totalKg = lines.reduce((sum: number, i: any) => sum + gurLineKg(i) * i.quantity, 0);
    const callNumber = String(config?.order?.callNumber || config?.store?.phone || "").trim();
    const waNumber = String(config?.order?.whatsapp || config?.social?.whatsapp || "").trim();
    const callHref = callNumber ? `tel:${callNumber.replace(/[^+\d]/g, "")}` : "tel:+8801301636461";
    const callLabel = callNumber ? callNumber.replace(/^\+?880/, "0").replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)]) : "০১৩০১-৬৩৬৪৬১";
    const waHref = waNumber ? `https://wa.me/${waNumber.replace(/\D/g, "").replace(/^0/, "880")}` : "https://wa.me/8801301636461";
    const giftEarned = !hasCombo && totalKg >= 4;
    const eta = gurDeliveryEstimate().replace("সম্ভাব্য ডেলিভারি ", "");
    const copyOrderNo = async () => {
      try { await navigator.clipboard.writeText(orderNo); setCopyLabel("কপি হয়েছে ✓"); }
      catch {
        const el = document.getElementById("orderNoText");
        if (el) { const r = document.createRange(); r.selectNodeContents(el); const sel = window.getSelection(); sel?.removeAllRanges(); sel?.addRange(r); }
        setCopyLabel("নম্বরটি সিলেক্ট করা হয়েছে");
      }
    };
    return (
      <>
      {paymentPopup}
      <div id="doneBody">
        <div className="done">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="m8 12.5 2.7 2.7L16 9.5" /></svg>
          <h3>আপনার অর্ডারটি গ্রহণ করা হয়েছে</h3>
          <p>ধন্যবাদ, {placed?.customer?.name}। কনফার্ম করতে আমরা আপনাকে ফোন করব।<br />সম্ভাব্য ডেলিভারি <b>{eta}</b> · ক্যাশ অন ডেলিভারি — পণ্য হাতে পেয়ে টাকা দেবেন।</p>
          {orderNo ? (
            <div className="order-no"><small>আপনার অর্ডার নম্বর</small>
              <div className="order-no-row"><b id="orderNoText">{orderNo}</b>
                <button type="button" id="copyOrderNo" onClick={copyOrderNo}>{copyLabel}</button></div>
              <p>নম্বরটি নোট করে রাখুন — কোনো প্রয়োজনে কল করার সময় এই নম্বরটি বললেই হবে।</p></div>
          ) : null}
          <div className="sum">
            {lines.map((item: any) => (
              <div key={item.productId}><span>{gurDisplayName(item.productName)} · {bn(Math.round(gurLineKg(item) * item.quantity * 10) / 10)} কেজি</span><span>৳{bn(gurLineTotal(item))}</span></div>
            ))}
            {giftEarned ? <div><span>৫০০ গ্রাম ঝোলা গুড়</span><span>ফ্রি</span></div> : null}
            <div><span>ডেলিভারি চার্জ</span><span>{placed?.deliveryCharge ? `৳${bn(placed.deliveryCharge)}` : "ফ্রি"}</span></div>
            <div><span>সর্বমোট</span><span>৳{bn(Number(placed?.total || 0))}</span></div>
          </div>
          {placed?.customer ? (
            <div className="cust"><h4>ডেলিভারির তথ্য</h4>
              <div><span>নাম</span><b>{placed.customer.name}</b></div>
              <div><span>মোবাইল</span><b className="num">{bn(placed.customer.phone)}</b></div>
              <div><span>ঠিকানা</span><b>{placed.customer.address}</b></div></div>
          ) : null}
          <p>কোনো প্রশ্ন থাকলে <a href={callHref}><b>কল করুন: {callLabel}</b></a> অথবা <a href={waHref} target="_blank" rel="noopener noreferrer"><b>হোয়াটসঅ্যাপ</b></a> করুন।</p>
        </div>
      </div>
      </>
    );
  }

  if (step === "success") {
    const gur = section.variant === "gur";
    const orderNo = placed?.order?.displayId || placed?.order?.orderNumber || placed?.order?.number || placed?.order?.id || "";
    return (
      <>
      {paymentPopup}
      <section className={`py-16 md:py-24 ${gur ? "bg-[#f4eee3] text-[#462615]" : "bg-white"}`}>
        <div className="max-w-lg mx-auto px-6 text-center">
          <div className="text-5xl mb-4" aria-hidden="true">{gur ? "🧾" : "✅"}</div>
          <h2 className="text-2xl font-bold mb-2">{gur ? "অর্ডার সম্পন্ন হয়েছে!" : "Order Placed!"}</h2>
          {orderNo ? (
            <p className="mb-4">
              <span className="opacity-70">{gur ? "অর্ডার নম্বর" : "Order number"}: </span>
              <strong className="select-all">{String(orderNo)}</strong>
            </p>
          ) : null}
          {placed?.lines?.length ? (
            <div className={`text-left rounded-2xl p-4 mb-4 space-y-2 ${gur ? "bg-[#fffdf6] shadow-[0_16px_48px_rgba(58,29,15,.05)]" : "bg-gray-50"}`}>
              {placed.lines.map((item: any) => (
                <div key={item.productId} className="flex justify-between text-sm">
                  <span>{item.productName}{item.variantLabel ? ` (${item.variantLabel})` : ''} × {item.quantity}</span>
                  <span className="font-medium">৳{(item.price * item.quantity).toLocaleString()}</span>
                </div>
              ))}
              <div className="flex justify-between font-bold border-t pt-2">
                <span>{gur ? "সর্বমোট" : "Total"}</span>
                <span>৳{Number(placed.total || 0).toLocaleString()}</span>
              </div>
            </div>
          ) : null}
          <p className="opacity-70 mb-6">{gur ? "শীঘ্রই ফোনে নিশ্চিত করা হবে।" : "We will contact you shortly to confirm your order."}</p>
          <a href="/" className={gur
            ? "inline-block bg-[#ab3819] text-white font-bold px-8 py-3 rounded-full"
            : "inline-block bg-[var(--brand-primary,#4f46e5)] text-white font-bold px-8 py-3 rounded-full"}>
            {gur ? "হোমে ফিরুন" : "Back to home"}
          </a>
        </div>
      </section>
      </>
    );
  }


  /* Space-exact Gur order form (paper step ২/৩): same engine
   * submit/validation/delivery derivation, Space class names. */
  if (section.spaceForm) {
    const eta = gurDeliveryEstimate();
    return (
      <form className="form" id="orderForm" noValidate onSubmit={handleSubmit}
        onChange={(e) => scheduleLeadCapture(e.currentTarget)}>
        {fieldErrors.items ? <p className="field-error" id="itemsError" role="alert">{fieldErrors.items}</p> : null}
        <h3 className="step"><i>২</i>কোথায় পাঠাব?</h3>
        <div className="stamp-wrap">
          <div className="frow">
            <div className="field">
              <label htmlFor="km-name">আপনার নাম<small>Full name</small></label>
              <input id="km-name" name="name" type="text" autoComplete="name" placeholder="আপনার সম্পূর্ণ নাম লিখুন" required aria-invalid={fieldErrors.name ? "true" : "false"} />
              {fieldErrors.name ? <p className="field-error" id="nameError">{fieldErrors.name}</p> : null}
            </div>
            <div className="field">
              <label htmlFor="km-phone">মোবাইল নম্বর<small>Phone number</small></label>
              <input id="km-phone" name="phone" type="tel" inputMode="tel" autoComplete="tel" placeholder="01XXXXXXXXX" required aria-invalid={fieldErrors.phone ? "true" : "false"}
                value={phoneRaw}
                onChange={(e) => setPhoneRaw(e.target.value)} />
              <p className="hint">এই নম্বরেই অর্ডার কনফার্ম করব।</p>
              {fieldErrors.phone ? <p className="field-error" id="phoneError">{fieldErrors.phone}</p> : phoneError ? <p className="field-error">{phoneError}</p> : null}
            </div>
          </div>
          <div className="field full">
            <label htmlFor="km-address">সম্পূর্ণ ঠিকানা<small>Delivery address</small></label>
            <AutoGrowTextarea id="km-address" name="address" rows={3} autoComplete="street-address" placeholder="বাড়ি / হোল্ডিং, রাস্তা, এলাকা" required aria-invalid={fieldErrors.address ? "true" : "false"} />
            {fieldErrors.address ? <p className="field-error" id="addressError">{fieldErrors.address}</p> : null}
          </div>
          {checkoutCfg?.emailRequired ? (
            <div className="field full"><label htmlFor="km-email">ইমেইল<small>Email</small></label>
              <input id="km-email" name="email" type="email" required /></div>
          ) : null}
          <div className="frow frow-district">
          {checkoutCfg?.districtEnabled !== false ? (
            <div className="field"><label htmlFor="km-district">জেলা<small>District{checkoutCfg?.districtRequired ? "" : " (optional)"}</small></label>
              {districtOptions.length ? (
                <select id="km-district" name="district" required={!!checkoutCfg?.districtRequired} value={district} onChange={(e) => pickDistrict(e.target.value)}>
                  <option value="">জেলা সিলেক্ট করুন</option>
                  {districtOptions.map((d: any) => <option key={d.name} value={d.name}>{d.nameBn || d.name}</option>)}
                </select>
              ) : (
                <input id="km-district" name="district" type="text" required={!!checkoutCfg?.districtRequired} value={district} onChange={(e) => pickDistrict(e.target.value)} />
              )}</div>
          ) : null}
          {checkoutCfg?.thanaEnabled !== false ? (
            <div className="field"><label htmlFor="km-thana">থানা/উপজেলা<small>Thana{checkoutCfg?.thanaRequired ? "" : " (optional)"}</small></label>
              {thanaOptions.length ? (
                <select id="km-thana" name="thana" required={!!checkoutCfg?.thanaRequired} value={thana} onChange={(e) => setThana(e.target.value)}>
                  <option value="">থানা/উপজেলা সিলেক্ট করুন</option>
                  {thanaOptions.map((t: any) => <option key={t.name} value={t.name}>{t.nameBn || t.name}</option>)}
                </select>
              ) : (
                <input id="km-thana" name="thana" type="text" required={!!checkoutCfg?.thanaRequired} value={thana} onChange={(e) => setThana(e.target.value)} />
              )}</div>
          ) : null}
          </div>
          <div className="stamp" aria-hidden="true"><span>আগে অর্ডার</span><b>পরে পেমেন্ট</b><small>ক্যাশ অন ডেলিভারি</small></div>
        </div>
        <div className="field full">
          {!appliedCoupon?.valid && !couponExpanded ? (
            <button type="button" aria-expanded={false} onClick={() => setCouponExpanded(true)}
              style={{ alignSelf: "flex-start", fontWeight: 700, textDecoration: "underline", textUnderlineOffset: 3 }}>
              কুপন কোড আছে?
            </button>
          ) : (<>
          <label htmlFor="km-coupon">কুপন কোড<small>Coupon (optional)</small>{" "}
            {!appliedCoupon?.valid && (
              <button type="button" aria-expanded={true} onClick={() => setCouponExpanded(false)}
                style={{ fontWeight: 700, textDecoration: "underline", textUnderlineOffset: 3 }}>
                Collapse
              </button>
            )}
          </label>
          {appliedCoupon?.valid ? (
            <p className="hint"><b>{appliedCoupon.coupon.code}</b> · -৳{bn(couponDiscount)}{" "}
              <button type="button" onClick={removeCoupon}>বাদ দিন</button></p>
          ) : (
            <div style={{ display: "flex", gap: 8 }}>
              <input id="km-coupon" name="couponCode" type="text" autoFocus value={couponInput}
                onChange={(e) => setCouponInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); applyCoupon(); } }}
                placeholder="কোড লিখুন" />
              <button type="button" onClick={applyCoupon} disabled={couponLoading || !couponInput.trim()}>
                {couponLoading ? "…" : "প্রয়োগ"}
              </button>
            </div>
          )}
          {couponError ? <p className="field-error">{couponError}</p> : null}
          </>)}
        </div>
        {paymentChoices.length > 1 ? (
          <div className="field full">
            <label>পেমেন্ট মাধ্যম<small>Payment method</small></label>
            {paymentChoices.map((g) => (
              <label key={g.code} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input type="radio" name="payment" value={g.code}
                  checked={selectedGateway?.code === g.code} onChange={() => setPaymentCode(g.code)} />
                <span>{g.name}</span>
              </label>
            ))}
            {selectedGateway?.paymentOptionType === "PARTIAL_PAYMENT" ? (
              <input type="number" name="partialAmount" min={1} placeholder="অগ্রিম পরিমাণ (৳)" />
            ) : null}
          </div>
        ) : null}
        {shippingOptions.length > 0 && !landingFree ? (
          <div className="field full">
            <label>ডেলিভারি অপশন<small>Delivery option</small></label>
            {shippingOptions.map((o) => (
              <label key={o.id} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input type="radio" name="shippingOption" value={o.id}
                  checked={activeOptionId === o.id} onChange={() => setSelectedOptionId(o.id)} />
                <span>{o.name} · +৳{bn(Number(o.amount))}</span>
              </label>
            ))}
          </div>
        ) : null}
        <div className="field full">
          <button type="button" aria-expanded={notesExpanded}
            onClick={() => setNotesExpanded((v) => !v)}
            style={{ alignSelf: "flex-start", fontWeight: 700, textDecoration: "underline", textUnderlineOffset: 3 }}>
            অর্ডার নোট যোগ করুন (ঐচ্ছিক)
          </button>
          <div style={{ display: notesExpanded ? undefined : "none" }}>
            <label htmlFor="km-notes">অর্ডার নোট<small>Order notes (optional)</small></label>
            <textarea id="km-notes" name="notes" rows={2} maxLength={500} placeholder="বিশেষ নির্দেশনা থাকলে লিখুন" />
          </div>
        </div>
        <h3 className="step"><i>৩</i>আপনার বিল</h3>
        <div className="amounts" id="amounts">
          {items.filter(i => i.quantity > 0).map(item => (
            <div key={item.productId}><span>{gurDisplayName(item.productName)}<small>{bn(Math.round(gurLineKg(item) * item.quantity * 10) / 10)} কেজি</small>
              {item.customization?.lines?.map((l: any) => <small key={l.label}>{l.label}: {l.value}</small>)}</span><strong>৳{bn(gurLineTotal(item))}</strong></div>
          ))}
          {(() => {
            const lines = items.filter(i => i.quantity > 0);
            const hasCombo = lines.some(i => gurCardRank(i.productName) <= 1);
            const totalKg = lines.reduce((sum, i) => sum + gurLineKg(i) * i.quantity, 0);
            return !hasCombo && totalKg >= 4
              ? <div><span>৫০০ গ্রাম ঝোলা গুড়</span><strong>ফ্রি</strong></div> : null;
          })()}
          {effAutoDiscount > 0 && byDiscount.map((d: any) => (
            <div key={d.discountId}><span>{d.discountTitle}</span><strong>-৳{bn(d.amount)}</strong></div>
          ))}
          {couponDiscount > 0 ? <div><span>কুপন ({appliedCoupon.coupon.code})</span><strong>-৳{bn(couponDiscount)}</strong></div> : null}
          <div><span>ডেলিভারি চার্জ<small className="eta">সম্ভাব্য ডেলিভারি <b>{eta.replace("সম্ভাব্য ডেলিভারি ", "")}</b></small></span><strong>{deliveryCharge === 0 ? "ফ্রি" : `৳${bn(deliveryCharge)}`}</strong></div>
          <div className="grand"><span>সর্বমোট<small>হাতে পেয়ে পরিশোধ করবেন</small></span><strong>{subtotal ? `৳${bn(total)}` : "—"}</strong></div>
        </div>
        {errorMsg && !Object.keys(fieldErrors).length ? <p className="field-error" role="alert">{errorMsg}</p> : null}
        <div className="live" id="live" aria-live="polite" aria-atomic="true">{errorMsg}</div>
        <button type="submit" className="submit" id="submitBtn" disabled={step === "submitting" || !items.some(i => i.quantity > 0)}>
          <span>{step === "submitting" ? "অর্ডার হচ্ছে…" : "অর্ডার নিশ্চিত করুন"}</span>
          <span className="submit-end"><span id="submitTotal">{subtotal ? `৳${bn(total)}` : "—"}</span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7M8 7h9v9" /></svg></span>
        </button>
        <p className="pay-line"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="2" y="6" width="20" height="12" rx="2" /><circle cx="12" cy="12" r="2.6" /></svg><span><b>ক্যাশ অন ডেলিভারি</b> · পণ্য হাতে পেয়ে টাকা দেবেন</span></p>
        <p className="submit-help">কনফার্ম করতে আমরা আপনাকে ফোন করব।</p>
        <p className="terms">অর্ডার করে আপনি আমাদের <a href="https://www.gurlover.com.bd/terms-and-conditions" target="_blank" rel="noopener noreferrer">শর্তাবলি</a> ও <a href="https://www.gurlover.com.bd/refund-and-return-policy" target="_blank" rel="noopener noreferrer">রিটার্ন নীতিমালা</a> মেনে নিচ্ছেন।</p>
        <details className="policy">
          <summary>ডেলিভারি ও ফেরত নীতি<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg></summary>
          <ul>
            <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>পেমেন্ট শুধু ক্যাশ অন ডেলিভারি।</li>
            <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>ঢাকায় ১–২ দিন, ঢাকার বাইরে ২–৩ দিনে ডেলিভারি।</li>
            <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>পণ্যে সমস্যা হলে ডেলিভারির ২৪ ঘণ্টার মধ্যে জানান।</li>
          </ul>
        </details>
      </form>
    );
  }

  const gur = section.variant === "gur";
  const inputCls = gur
    ? "w-full px-5 py-4 rounded-[3px] border border-[#462615]/15 bg-[#fffdf6] focus:border-[#ab3819] focus:ring-4 focus:ring-[#ab3819]/10 outline-none transition-all text-base font-medium placeholder:font-normal placeholder:text-[#462615]/45"
    : "w-full px-5 py-4 rounded-2xl border border-gray-200 bg-gray-50/50 focus:bg-white focus:border-[var(--brand-primary,#4f46e5)] focus:ring-4 focus:ring-[var(--brand-primary,#4f46e5)]/10 outline-none transition-all text-sm md:text-base font-medium placeholder:font-normal";
  const money = (n: number) => (gur ? bn(n) : n.toLocaleString());
  const summaryBlock = items.filter(i => i.quantity > 0).length > 0 ? (
    <div className={gur ? "rounded-[3px] bg-[#fcf6e6] p-5 space-y-2" : "bg-gray-50 rounded-xl p-4 mb-6 space-y-2"}>
      <h3 className={gur ? "flex items-center gap-3 text-xl font-extrabold mb-3" : "text-sm font-semibold text-gray-700 mb-2"}>
        {gur ? <><GurStep n="৩" /> আপনার বিল</> : "Order Summary"}
      </h3>
      {items.filter(i => i.quantity > 0).map(item => (
        <div key={item.productId} className="flex justify-between text-sm md:text-base">
          <span className={gur ? "font-semibold" : "text-gray-600"}>{item.productName}{item.variantLabel ? ` (${item.variantLabel})` : ''}{gur ? ` — ${gurQtyLabel(item.quantity, GUR_CARDS[gurCardRank(item.productName)]?.unit)}` : ` × ${item.quantity}`}</span>
          <span className="font-bold">৳{money(item.price * item.quantity)}</span>
        </div>
      ))}
      {gur && items.some(i => i.quantity > 0 && gurCardRank(i.productName) === 1) ? (
        <div className="flex justify-between text-sm md:text-base font-semibold text-[#495322]">
          <span>৫০০ গ্রাম ঝোলা গুড় (উপহার)</span>
          <span>ফ্রি</span>
        </div>
      ) : null}
      <div className={`border-t pt-2 mt-2 space-y-1 ${gur ? "border-[#462615]/10" : ""}`}>
        {!gur && (
        <div className="flex justify-between text-sm text-gray-500">
          <span>Subtotal</span>
          <span>৳{money(subtotal)}</span>
        </div>
        )}
        {effAutoDiscount > 0 && byDiscount.map((d: any) => (
          <div key={d.discountId} className="flex justify-between text-sm font-semibold text-green-700">
            <span>{d.discountTitle}</span><span>-৳{money(d.amount)}</span>
          </div>
        ))}
        {couponDiscount > 0 && (
          <div className="flex justify-between text-sm font-semibold text-green-700">
            <span>{gur ? "কুপন" : "Coupon"} ({appliedCoupon.coupon.code})</span><span>-৳{money(couponDiscount)}</span>
          </div>
        )}
        <div className={`flex justify-between text-sm ${gur ? "" : "text-gray-500"}`}>
          <span>{gur ? "ডেলিভারি চার্জ" : "Delivery"}{gur ? <span className="block text-xs font-semibold opacity-70">{gurDeliveryEstimate()}</span> : null}</span>
          <span className={deliveryCharge === 0 ? "font-extrabold text-[#495322]" : ""}>{deliveryCharge === 0 ? (gur ? "ফ্রি" : "Free") : `৳${money(deliveryCharge)}`}</span>
        </div>
        <div className={`flex justify-between font-extrabold border-t pt-2 ${gur ? "border-[#462615]/10 text-lg" : "text-sm text-gray-900 pt-1"}`}>
          <span>{gur ? "সর্বমোট" : "Total"}</span>
          <span>৳{money(total)}</span>
        </div>
        {gur ? <p className="text-sm font-semibold opacity-75">হাতে পেয়ে পরিশোধ করবেন</p> : null}
      </div>
    </div>
  ) : null;

  return (
    <section id="checkout" className={`${section.variant === "gur" ? "pt-4 pb-16 md:pb-24" : "py-20 md:py-32"} relative ${section.variant === "gur" ? "bg-[#f4eee3] text-[#462615]" : section.variant === "food" ? "bg-[#f6f6f6]" : "bg-gray-50"}`}>
      <div className="max-w-xl mx-auto px-6">
        <div className={gur
          ? "bg-[#fffdf6] rounded-[3px] shadow-[0_20px_60px_rgba(58,29,15,.10)] p-6 md:p-10 relative overflow-hidden"
          : "bg-white rounded-[4px] shadow-[0_20px_60px_rgb(0,0,0,0.06)] border border-gray-100 p-6 md:p-10 relative overflow-hidden"}>
          {!gur && <div className="absolute top-0 left-0 right-0 h-2 bg-gradient-to-r from-transparent via-[var(--brand-primary,#4f46e5)] to-transparent opacity-50"></div>}

          {gur && !section.title ? null : (
            <h2 className={`text-3xl md:text-4xl font-extrabold text-center mb-3 ${gur ? "" : "text-gray-900"}`}>{section.title || "Order Now"}</h2>
          )}
          {gur && !section.subtitle ? null : (
            <p className={`text-center mb-8 font-medium ${gur ? "opacity-75" : "text-gray-500"}`}>{gur ? (section.subtitle || "") : "Fill in your details to place your order securely"}</p>
          )}

        {!gur && summaryBlock}

        {errorMsg && (
          <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl">{errorMsg}</div>
        )}
        {phoneError && (
          <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl">{phoneError}</div>
        )}

        <form
          onSubmit={handleSubmit}
          className="space-y-5"
          onChange={(e) => scheduleLeadCapture(e.currentTarget)}
          onBlur={(e) => scheduleLeadCapture(e.currentTarget)}
        >
          {gur ? (
            <h3 className="flex items-center gap-3 text-xl font-extrabold"><GurStep n="২" /> কোথায় পাঠাব?</h3>
          ) : null}
          <div className="space-y-4">
            {gur ? <label className="block -mb-2 text-sm font-extrabold">আপনার নাম <span className="font-semibold opacity-60">Full name</span></label> : null}
            <input type="text" name="name" placeholder={gur ? "আপনার নাম" : "Your Full Name"} required className={inputCls} />
            <div className="relative">
              {gur ? <label className="block mb-1.5 text-sm font-extrabold">মোবাইল নম্বর <span className="font-semibold opacity-60">Phone number</span></label> : null}
            <input type="tel" name="phone" placeholder={gur ? "মোবাইল নম্বর" : "Phone Number"} required
                onChange={(e) => setPhoneRaw(e.target.value)}
                value={phoneRaw}
                className={inputCls} />
              {gur && !isValidPhone ? (
                <p className="mt-1.5 text-sm font-medium opacity-70">এই নম্বরেই অর্ডার কনফার্ম করব।</p>
              ) : null}
              {isValidPhone && (
                <span className="absolute right-4 top-1/2 -translate-y-1/2 text-green-500 text-xl bg-white rounded-full leading-none shadow-sm">✅</span>
              )}
            </div>
            {checkoutCfg?.emailEnabled !== false && (!gur || checkoutCfg?.emailRequired) && (
              <input type="email" name="email"
                placeholder={gur ? "ইমেইল" : checkoutCfg?.emailRequired ? "Email (required)" : "Email (optional)"}
                required={!!checkoutCfg?.emailRequired} className={inputCls} />
            )}
            {gur ? <label className="block -mb-2 text-sm font-extrabold">সম্পূর্ণ ঠিকানা <span className="font-semibold opacity-60">Delivery address</span></label> : null}
            <AutoGrowTextarea name="address" placeholder={gur ? "সম্পূর্ণ ঠিকানা" : "Full Delivery Address"} required rows={3}
              className={`${inputCls} resize-y`} />
            <div className="grid grid-cols-2 gap-3">
            {checkoutCfg?.districtEnabled !== false && (!gur || checkoutCfg?.districtRequired) && (
              <input type="text" name="district"
                placeholder={gur ? "জেলা" : checkoutCfg?.districtRequired ? "District (required)" : "District"}
                required={!!checkoutCfg?.districtRequired}
                value={district}
                onChange={(e) => setDistrict(e.target.value)}
                className={inputCls} />
            )}
            {checkoutCfg?.thanaEnabled !== false && (!gur || checkoutCfg?.thanaRequired) && (
              <input type="text" name="thana"
                placeholder={gur ? "থানা" : checkoutCfg?.thanaRequired ? "Thana (required)" : "Thana"}
                required={!!checkoutCfg?.thanaRequired} className={inputCls} />
            )}
            </div>
          </div>

          {shippingOptions.length > 0 && !landingFree ? (
            <div className="space-y-1.5">
              <p className="text-xs text-gray-500 font-medium">{gur ? "ডেলিভারি অপশন" : "Delivery Option"}</p>
              <div className="grid grid-cols-2 gap-2">
                {shippingOptions.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    onClick={() => setSelectedOptionId(o.id)}
                    className={`px-3 py-2.5 rounded-xl border text-sm transition-colors ${
                      activeOptionId === o.id
                        ? 'bg-[var(--brand-primary,#4f46e5)] text-white border-[var(--brand-primary,#4f46e5)]'
                        : 'bg-white text-gray-700 border-gray-300 hover:border-indigo-400'
                    }`}
                  >
                    <span className="block font-medium">{o.name}</span>
                    <span className="block text-xs opacity-80">+৳{Number(o.amount).toLocaleString()}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : !hasShippingConfig ? (
            <div className="space-y-1.5">
              <p className="text-xs text-gray-500 font-medium">{gur ? "ডেলিভারি এলাকা" : "Delivery Area"}</p>
              <div className="grid grid-cols-2 gap-2">
                {legacyZones.map((z: any) => (
                  <button
                    key={z.label}
                    type="button"
                    onClick={() => setLegacyZone(z)}
                    className={`px-3 py-2.5 rounded-xl border text-sm transition-colors ${
                      legacyZone.label === z.label
                        ? 'bg-[var(--brand-primary,#4f46e5)] text-white border-[var(--brand-primary,#4f46e5)]'
                        : 'bg-white text-gray-700 border-gray-300 hover:border-indigo-400'
                    }`}
                  >
                    <span className="block font-medium">{z.label}</span>
                    <span className="block text-xs opacity-80">+৳{z.charge}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {resolved.noDeliveryError && (
            <p className="text-sm text-red-600">{resolved.noDeliveryError}</p>
          )}

          {!(gur && paymentChoices.length === 1 && selectedGateway?.paymentOptionType === "CASH_ON_DELIVERY") && (
          <div className="space-y-1.5">
            <p className="text-xs text-gray-500 font-medium">{gur ? "পেমেন্ট মাধ্যম" : "Payment Method"}</p>
            <div className="grid grid-cols-2 gap-2">
              {paymentChoices.map((g) => (
                <label key={g.code} className="relative block cursor-pointer">
                  <input type="radio" name="payment" value={g.code} className="peer sr-only"
                    checked={selectedGateway?.code === g.code}
                    onChange={() => setPaymentCode(g.code)} />
                  <div className="px-3 py-3 rounded-xl border border-gray-200 bg-white text-sm transition-all peer-checked:border-[var(--brand-primary,#4f46e5)] peer-checked:bg-indigo-50 peer-checked:ring-1 peer-checked:ring-[var(--brand-primary,#4f46e5)] flex items-center gap-2 hover:border-indigo-400">
                    <span className="font-medium text-gray-700">{g.name}</span>
                  </div>
                </label>
              ))}
            </div>
            {selectedGateway?.paymentOptionType === "PARTIAL_PAYMENT" && (
              <input type="number" name="partialAmount" min={1} placeholder={gur ? "অগ্রিম পরিমাণ (৳)" : "Advance amount (৳)"}
                className={inputCls} />
            )}
          </div>
          )}

          <div className="space-y-1.5">
            {!appliedCoupon?.valid && !couponExpanded ? (
              <button type="button" aria-expanded={false} onClick={() => setCouponExpanded(true)}
                className="text-sm font-semibold text-[var(--brand-primary,#4f46e5)] underline underline-offset-4">
                {gur ? "কুপন কোড আছে?" : "Have a coupon code?"}
              </button>
            ) : (<>
            <p className="text-xs text-gray-500 font-medium">{gur ? "কুপন কোড (ঐচ্ছিক)" : "Coupon Code (Optional)"}{" "}
              {!appliedCoupon?.valid && (
                <button type="button" aria-expanded={true} onClick={() => setCouponExpanded(false)}
                  className="font-semibold underline underline-offset-4">Collapse</button>
              )}
            </p>
            {appliedCoupon?.valid ? (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-green-200 bg-green-50 px-4 py-3 text-sm">
                <span className="font-semibold text-green-700">{appliedCoupon.coupon.code} · -৳{money(couponDiscount)}</span>
                <button type="button" onClick={removeCoupon} className="font-semibold text-red-600">{gur ? "বাদ দিন" : "Remove"}</button>
              </div>
            ) : (
              <div className="flex gap-2">
                <input type="text" name="couponCode" autoFocus value={couponInput} onChange={(e) => setCouponInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); applyCoupon(); } }}
                  placeholder={gur ? "কোড লিখুন" : "Enter code"} className={inputCls} />
                <button type="button" onClick={applyCoupon} disabled={couponLoading || !couponInput.trim()}
                  className="shrink-0 rounded-xl bg-gray-900 px-4 font-bold text-white disabled:opacity-50">
                  {couponLoading ? "…" : gur ? "প্রয়োগ" : "Apply"}
                </button>
              </div>
            )}
            {couponError ? <p className="text-sm font-semibold text-red-600">{couponError}</p> : null}
            </>)}
          </div>
          <div>
            <button type="button" aria-expanded={notesExpanded}
              onClick={() => setNotesExpanded((v) => !v)}
              className="text-sm font-semibold underline underline-offset-4">
              {gur ? "অর্ডার নোট যোগ করুন (ঐচ্ছিক)" : "Add order notes (optional)"}
            </button>
            <div style={{ display: notesExpanded ? undefined : "none" }} className="mt-2">
              <textarea name="notes" rows={2} maxLength={500}
                placeholder={gur ? "অর্ডার নোট (ঐচ্ছিক)" : "Order notes (optional)"}
                className={`${inputCls} resize-none`} />
            </div>
          </div>

          {gur && summaryBlock}
          <button
            type="submit"
            disabled={step === "submitting"}
            className={gur
              ? `w-full py-4 text-lg disabled:opacity-70 disabled:cursor-not-allowed ${GUR.cta}`
              : "w-full bg-[var(--brand-primary,#4f46e5)] text-white font-bold py-4 rounded-xl text-lg hover:brightness-90 transition-all disabled:opacity-70 disabled:cursor-not-allowed shadow-lg flex items-center justify-center gap-2"}
          >
            {step === "submitting" ? (gur ? "অর্ডার হচ্ছে…" : "Placing Order...") : gur && total > 0 ? `${section.submitText || "অর্ডার নিশ্চিত করুন"} · ৳${bn(total)}` : section.submitText || "Place Order"}
          </button>
          {gur ? (
            <div className="text-center text-sm font-semibold opacity-80 space-y-2">
              <p>
                ক্যাশ অন ডেলিভারি · পণ্য হাতে পেয়ে টাকা দেবেন
                <span className="block font-medium opacity-75">কনফার্ম করতে আমরা আপনাকে ফোন করব।</span>
              </p>
              <p className="font-medium opacity-75">
                অর্ডার করে আপনি আমাদের{" "}
                <a href="/terms-conditions" className="underline underline-offset-2">শর্তাবলি</a>
                {" "}ও{" "}
                <a href="/refund-policy" className="underline underline-offset-2">রিটার্ন নীতিমালা</a>
                {" "}মেনে নিচ্ছেন।
              </p>
            </div>
          ) : null}
        </form>
        </div>
      </div>
    </section>
  );
}

function TrustBadgesSection({ section }: SectionProps) {
  if (section.variant === "gur") {
    const items = (section.items || []).filter((b: any) => b.text || b.label);
    const logos: string[] = (section.images || []).filter(Boolean);
    if (section.layout === "media") {
      // Press strip: merchant logos/items win; legacy preset seeded
      // neither, so heal with the original outlet names as text
      // wordmarks (no invented logo files).
      const outlets = items.length ? items : logos.length ? [] : GUR_MEDIA_OUTLETS.map((text) => ({ text }));
      if (!logos.length && !outlets.length) return null;
      return (
        <section className={`py-10 ${GUR.bg}`}>
          <div className="max-w-5xl mx-auto px-5 text-center">
            <h2 className="text-xl md:text-2xl font-extrabold">{section.title}</h2>
            {logos.length ? (
              <div className="mt-6 flex flex-wrap items-center justify-center gap-x-10 gap-y-4">
                {logos.map((src: string, i: number) => (
                  <span key={i} className="relative block h-10 w-32">
                    <Image src={src} alt="" fill className="object-contain grayscale opacity-70" sizes="128px" />
                  </span>
                ))}
              </div>
            ) : null}
            {outlets.length ? (
              <div data-gur-media="" className="mt-6 flex flex-wrap items-center justify-center gap-3">
                {outlets.map((b: any, i: number) => (
                  <span key={i} className={`rounded-[3px] bg-[#fffdf6] px-4 py-2 shadow-[0_8px_20px_-12px_rgba(88,43,19,.4)] grayscale ${["text-lg font-black tracking-tight", "text-base font-extrabold uppercase", "font-serif text-lg font-bold", "text-lg font-black italic", "font-serif text-xl font-black", "text-base font-extrabold", "text-lg font-black"][i % 7]}`}>{b.text || b.label}</span>
                ))}
              </div>
            ) : null}
          </div>
        </section>
      );
    }
    if (section.layout === "signoff") {
      const phoneText = items.map((b: any) => b.text || b.label || "").join(" ");
      const digits = foldBanglaDigits(phoneText).replace(/[^0-9]/g, "");
      const phone = digits.length >= 11 ? digits.slice(-11) : "";
      const lines = items.filter((b: any) => !/কল করুন/.test(b.text || b.label || ""));
      return (
        <section className="bg-[#462615] text-[#f4eee3] py-14">
          <div className="max-w-3xl mx-auto px-5 text-center">
            {section.image ? (
              <span className="relative mx-auto mb-5 block h-16 w-16">
                <Image src={section.image} alt="" fill className="object-contain" sizes="64px" />
              </span>
            ) : null}
            {/ম্যাংগো লাভার/.test(section.title || "") ? (
              <p className="mb-2 text-sm font-extrabold uppercase tracking-[0.2em] text-[#fbd772]">ভালোবাসা ভরে পাঠালাম</p>
            ) : null}
            <h2 className="text-2xl md:text-3xl font-extrabold">{section.title}</h2>
            {lines.map((b: any, i: number) => (
              <p key={i} className="mt-3 text-base md:text-lg font-semibold opacity-90">{b.text || b.label}</p>
            ))}
            {phone ? (
              <div className="mt-7 flex flex-wrap justify-center gap-3">
                <a href={`tel:+88${phone}`} className="rounded-full bg-[#fbd772] px-6 py-3 font-extrabold text-[#18328a] shadow-[0_5px_0_#ab3819] active:translate-y-1 active:shadow-none transition-all">
                  কল করুন · {phone.replace(/^(\d{5})(\d+)$/, "$1-$2").replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)])}
                </a>
                <a href={`https://wa.me/88${phone}`} target="_blank" rel="noreferrer" className="rounded-full bg-[#495322] px-6 py-3 font-extrabold text-[#fffdf6] shadow-[0_5px_0_#2c3314] active:translate-y-1 active:shadow-none transition-all">
                  হোয়াটসঅ্যাপ
                </a>
              </div>
            ) : null}
            <nav className="mt-8 flex flex-wrap justify-center gap-x-6 gap-y-2 text-sm font-bold">
              <a href="/privacy-policy" className="underline-offset-4 hover:underline">গোপনীয়তা</a>
              <a href="/terms-conditions" className="underline-offset-4 hover:underline">শর্তাবলি</a>
              <a href="/refund-policy" className="underline-offset-4 hover:underline">রিটার্ন নীতিমালা</a>
            </nav>
            <p className="mt-6 text-sm opacity-70">
              © {bnYear(new Date().getFullYear())} {section.title.replace(/^বিশ্বাসের সঙ্গে,\s*/, "")}
              {section.subtitle ? ` · ${section.subtitle}` : ""}
            </p>
            {/ম্যাংগো লাভার/.test(section.title || "") ? (
              <div className="mt-3 flex justify-center"><EcoMateCredit tone="dark" /></div>
            ) : null}
          </div>
        </section>
      );
    }
    if (!items.length) return null;
    return (
      <section className={`py-10 ${GUR.bg}`}>
        <div className="max-w-4xl mx-auto px-5">
          {section.title ? <h3 className="text-center text-xl font-extrabold mb-6">{section.title}</h3> : null}
          <div className="flex flex-wrap justify-center gap-3">
            {items.map((b: any, i: number) => (
              <p key={i} className="rounded-full bg-[#fffdf6] px-5 py-2.5 font-bold shadow-[0_8px_20px_-10px_rgba(88,43,19,.35)]">
                {b.icon ? `${b.icon} ` : ""}{b.text || b.label}
              </p>
            ))}
          </div>
        </div>
      </section>
    );
  }
  const badges = section.items || [
    { icon: "🚚", label: "Free Delivery" },
    { icon: "💳", label: "Cash on Delivery" },
    { icon: "🔄", label: "Easy Returns" },
    { icon: "🔒", label: "Secure Payment" },
  ];
  return (
    <section className="py-16 bg-white border-y border-gray-100">
      <div className="max-w-5xl mx-auto px-6">
        <h3 className="text-center text-gray-400 text-sm font-bold uppercase tracking-[0.2em] mb-10">{section.title || "Why Shop With Us"}</h3>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-6">
          {badges.map((b: any, i: number) => (
            <div key={i} className="bg-gray-50/50 rounded-2xl p-6 text-center hover:-translate-y-1 transition-transform duration-300 border border-gray-100/50">
              <div className="text-3xl mb-3">{b.icon}</div>
              <p className="text-sm font-medium text-gray-700">{b.label || b.text}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function CTASection({ section }: SectionProps) {
  if (section.variant === "gur") {
    const asor = section.layout === "asor";
    return (
      <section className={`relative overflow-hidden ${asor ? "text-[#fffdf6]" : GUR.bg}`}>
        {asor && section.image ? (
          <>
            <Image src={section.image} alt="" fill className="object-cover" sizes="100vw" />
            <div className="absolute inset-0 bg-[#2a1608]/60" aria-hidden="true" />
          </>
        ) : null}
        <div className="relative max-w-3xl mx-auto px-5 py-16 md:py-24 text-center">
          {!asor && section.image ? (
            <div className="relative mx-auto mb-6 h-20 w-20">
              <Image src={section.image} alt="" fill className="object-contain" sizes="80px" />
            </div>
          ) : null}
          {section.badgeText ? (
            <span className="inline-block bg-[#ffe066] text-[#462615] font-bold px-4 py-1.5 rounded-full text-sm -rotate-2">{section.badgeText}</span>
          ) : null}
          <h2 className={`mt-4 text-3xl font-extrabold leading-tight md:text-5xl ${asor ? "" : "text-[#e2547a]"}`}>{section.title}</h2>
          {section.subtitle ? <p className="mt-4 text-base md:text-lg font-semibold opacity-90">{section.subtitle}</p> : null}
          {section.ctaText ? (
            <button onClick={scrollToCheckout} className={`mt-8 inline-block px-10 py-4 text-lg ${GUR.cta}`}>{section.ctaText}</button>
          ) : null}
        </div>
      </section>
    );
  }
  return (
    <section className="py-20 bg-gradient-to-r from-[var(--brand-primary,#4f46e5)] to-purple-600 text-white">
      <div className="max-w-3xl mx-auto px-6 text-center">
        {section.badgeText && (
          <div className="inline-block bg-red-500 text-white text-sm font-bold px-4 py-1.5 rounded-full mb-6 shadow-lg">
            {section.badgeText}
          </div>
        )}
        <h2 className="text-3xl md:text-4xl font-bold mb-4">{section.title || "Limited Time Offer"}</h2>
        {section.subtitle && <p className="text-white/80 text-lg mb-8">{section.subtitle}</p>}
        <div className="flex items-center justify-center gap-3 mb-8">
          {section.offerEndsAt && <CountdownTimer targetDate={section.offerEndsAt} />}
          {section.stockCount && <StockIndicator count={section.stockCount} />}
        </div>
        {section.ctaText && (
          <button
            onClick={() => { window.EcoMate?.track?.("ViewContent", { section: "cta" }); scrollToCheckout(); }}
            className="inline-block bg-white text-[color:var(--brand-primary,#4f46e5)] font-bold px-10 py-4 rounded-full text-lg hover:bg-gray-100 transition-all transform hover:scale-105 shadow-2xl"
          >
            {section.ctaText}
          </button>
        )}
      </div>
    </section>
  );
}

// ── New section types (§8) ──────────────────────────────────

function ImageGallerySection({ section }: SectionProps) {
  const gur = section.variant === "gur";
  const [active, setActive] = useState(gur ? 2 : 0);
  const [lightbox, setLightbox] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);
  const images = section.images || [];
  useEffect(() => {
    if (!gur || !trackRef.current || images.length < 3) return;
    const el = trackRef.current.children[2] as HTMLElement | undefined;
    if (typeof el?.scrollIntoView === "function") el.scrollIntoView({ behavior: "auto", inline: "center", block: "nearest" });
    // start-index 2 only, once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gur]);
  if (gur && section.layout === "journey") {
    // গুড়ের যাত্রা: time steps with a still per step.
    const steps = section.items || [];
    if (!steps.length) return null;
    return (
      <section className={`py-16 md:py-24 ${GUR.bg}`}>
        <div className="max-w-6xl mx-auto px-5">
          <h2 className="text-3xl md:text-5xl font-extrabold text-center">{section.title || "গুড়ের যাত্রা"}</h2>
          <ol className="mt-12 grid gap-8 md:grid-cols-3">
            {steps.map((step: any, i: number) => (
              <li key={i} className="text-center">
                {images[i] ? (
                  <span className="relative block aspect-[4/3] overflow-hidden rounded-[3px] bg-[#fffdf6] p-2 pb-6 shadow-[0_14px_30px_-12px_rgba(88,43,19,.35)]" style={{ transform: `rotate(${i % 2 ? 1.2 : -1.2}deg)` }}>
                    <Image src={images[i]} alt={step.text || step.title || ""} fill className="object-cover p-2 pb-6" sizes="(max-width: 768px) 100vw, 360px" />
                  </span>
                ) : null}
                <p className="mt-5 inline-block rounded-full bg-[#ab3819] px-4 py-1 font-extrabold text-[#fffdf6]">{step.title}</p>
                <p className="mt-2 text-lg font-bold">{step.text}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>
    );
  }
  if (images.length === 0) return null;
  if (gur) {
    const go = (i: number) => {
      const next = (i + images.length) % images.length;
      setActive(next);
      (trackRef.current?.children[next] as HTMLElement | undefined)
        ?.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
    };
    return (
      <section className="overflow-hidden bg-[#f7f0dd] py-14 text-[#462615] md:py-20">
        <div className="mx-auto max-w-5xl px-5 text-center">
          <div aria-hidden="true" className="relative mx-auto h-20 max-w-2xl md:h-28">
            <Image src="https://www.mangolover.com.bd/new-khejurer-gur/village.webp" alt="" fill className="object-cover object-bottom opacity-80 [mask-image:linear-gradient(to_bottom,transparent,black_45%)]" sizes="672px" />
            <span className="absolute right-[18%] top-0 h-14 w-14 rounded-full bg-[#f2c14e]/80" />
          </div>
          <p className="mt-2 font-extrabold text-[#2f4a1e]">—◆ আমাদের ছবির খাতা ◆—</p>
          <h2 className="mt-2 text-4xl font-extrabold md:text-6xl">{section.title || "খেজুরতলায় পিঠার আসর"}</h2>
          <p className="mx-auto mt-4 max-w-2xl text-base font-semibold opacity-85 md:text-lg">মাটির হাঁড়িতে ভাপ উঠছে। কেউ পিঠা গড়ছেন, কেউ বসে পড়েছেন গরম পিঠা আর ঝোলা গুড় নিয়ে।</p>
        </div>
        <div ref={trackRef} data-gur-album=""
          className="mx-auto mt-10 grid max-w-5xl grid-cols-2 gap-3 px-5 md:grid-cols-3">
          {images.map((src: string, i: number) => (
            <button key={i} onClick={() => { setActive(i); setLightbox(true); }}
              aria-label={`ছবি ${i + 1}`}
              className={`relative block overflow-hidden bg-white shadow-[0_14px_30px_-12px_rgba(88,43,19,.35)] ${i === 0 ? "col-span-2 aspect-[16/10] md:col-span-3" : "aspect-[4/3]"}`}>
              <span className="relative block h-full w-full overflow-hidden">
                <Image src={src} alt={section.items?.[i]?.title || ""} fill className="object-cover" sizes="420px" />
              </span>
              {section.items?.[i]?.title ? (
                <span className="absolute inset-x-0 bottom-1.5 text-center text-sm font-extrabold">{section.items[i].title}</span>
              ) : null}
            </button>
          ))}
        </div>
        <div className="flex items-center justify-center gap-3 mt-2">
          <button onClick={() => go(active - 1)} aria-label="আগের ছবি" className="h-11 w-11 rounded-full bg-[#fffdf6] font-bold shadow">‹</button>
          {images.map((_: string, i: number) => (
            <button key={i} onClick={() => go(i)} aria-label={`ছবি ${i + 1}-এ যান`}
              className={`h-2.5 rounded-full transition-all ${i === active ? "w-7 bg-[#ab3819]" : "w-2.5 bg-[#462615]/25"}`} />
          ))}
          <button onClick={() => go(active + 1)} aria-label="পরের ছবি" className="h-11 w-11 rounded-full bg-[#fffdf6] font-bold shadow">›</button>
        </div>
        {lightbox && (
          <div role="dialog" aria-modal="true" aria-label="ছবি" onClick={() => setLightbox(false)}
            className="fixed inset-0 z-[80] flex items-center justify-center bg-black/85 p-4">
            <div className="relative h-[82dvh] w-full max-w-3xl" onClick={(e) => e.stopPropagation()}>
              <Image src={images[active]} alt="" fill className="object-contain" sizes="100vw" />
              <button onClick={() => setLightbox(false)} aria-label="বন্ধ করুন"
                className="absolute -top-2 right-0 h-11 w-11 rounded-full bg-white text-xl font-bold">×</button>
              <button onClick={() => go(active - 1)} aria-label="আগের ছবি" className="absolute left-0 top-1/2 h-11 w-11 -translate-y-1/2 rounded-full bg-white font-bold">‹</button>
              <button onClick={() => go(active + 1)} aria-label="পরের ছবি" className="absolute right-0 top-1/2 h-11 w-11 -translate-y-1/2 rounded-full bg-white font-bold">›</button>
            </div>
          </div>
        )}
      </section>
    );
  }
  return (
    <section className="py-16 bg-white">
      <div className="max-w-4xl mx-auto px-6">
        {section.title && <h2 className="text-2xl font-bold text-center text-gray-900 mb-8">{section.title}</h2>}
        <div className="w-full max-w-4xl mx-auto mb-6 aspect-video bg-black rounded-3xl overflow-hidden shadow-2xl relative">
          <Image src={images[active]} alt="Gallery Image" fill className="object-cover" sizes="100vw" />
        </div>
        {images.length > 1 && (
          <div className="flex items-center justify-center gap-2 mt-4">
            {images.map((_: string, i: number) => (
              <button key={i} onClick={() => setActive(i)}
                className={`w-2.5 h-2.5 rounded-full transition-colors ${i === active ? 'bg-[var(--brand-primary,#4f46e5)]' : 'bg-gray-300'}`}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function VideoEmbedSection({ section }: SectionProps) {
  if (!section.videoUrl) return null;
  const isYoutube = section.videoUrl.includes('youtube.com') || section.videoUrl.includes('youtu.be');
  if (isYoutube) {
    const embedUrl = section.videoUrl.replace('watch?v=', 'embed/').split('&')[0];
    return (
      <section className="py-16 bg-white">
        <div className="max-w-4xl mx-auto px-6">
          {section.title && <h2 className="text-2xl font-bold text-center text-gray-900 mb-8">{section.title}</h2>}
          <div className="aspect-video rounded-2xl overflow-hidden">
            <iframe src={embedUrl} className="w-full h-full" allowFullScreen title="Video" />
          </div>
        </div>
      </section>
    );
  }
  return (
    <section className="py-16 bg-white">
      <div className="max-w-4xl mx-auto px-6">
        {section.title && <h2 className="text-2xl font-bold text-center text-gray-900 mb-8">{section.title}</h2>}
        <div className="aspect-video rounded-2xl overflow-hidden bg-black">
          <video src={section.videoUrl} poster={section.poster || undefined} controls className="w-full h-full" />
        </div>
      </div>
    </section>
  );
}

function TestimonialsSection({ section }: SectionProps) {
  const items = section.items || [];
  if (items.length === 0) return null;
  if (section.variant === "gur") {
    const q = items[0];
    return (
      <section className={`py-16 md:py-24 ${GUR.bg}`}>
        <div className="max-w-6xl mx-auto px-5">
          {section.subtitle ? (
            <p className="text-center text-sm font-extrabold tracking-wide text-[#ab3819]">{section.subtitle}</p>
          ) : null}
          <h2 className="mt-2 text-center text-4xl font-extrabold md:text-6xl">{section.title}</h2>
          <div className="mt-12 grid items-center gap-8 md:grid-cols-2">
            {section.image ? (
              <span className="relative block aspect-[3/4] overflow-hidden rounded-3xl shadow-[0_14px_30px_-12px_rgba(88,43,19,.35)]">
                <Image src={section.image} alt="" fill className="object-cover" sizes="(max-width: 768px) 100vw, 540px" />
                <span className="absolute left-4 top-4 rounded-full bg-white px-3 py-1 text-sm font-extrabold">গাছ চাঁছা</span>
                <span className="absolute bottom-16 left-1/2 -translate-x-1/2 rounded-full bg-white px-3 py-1 text-sm font-extrabold">রসের হাঁড়ি</span>
              </span>
            ) : null}
            <div>
            <figure className="rounded-3xl bg-[#fbd772] p-7 md:p-9">
              <blockquote className="text-base md:text-lg leading-relaxed font-medium">“{q.text}”</blockquote>
              <figcaption className="mt-5 font-extrabold text-[#ab3819]">— {q.name}</figcaption>
              {items.slice(1).map((t: any, i: number) => (
                <div key={i} className="mt-6 border-t border-[#462615]/10 pt-5">
                  <blockquote className="leading-relaxed">“{t.text}”</blockquote>
                  <p className="mt-2 font-bold">— {t.name}</p>
                </div>
              ))}
            </figure>
            <p className="mt-4 rounded-3xl bg-[#2b5ce6] p-6 font-extrabold text-white">🍮 ডায়াবেটিস থাকলে চিকিৎসকের পরামর্শ মেনে চলুন</p>
            </div>
          </div>
        </div>
      </section>
    );
  }
  return (
    <section className="py-16 bg-gray-50">
      <div className="max-w-4xl mx-auto px-6">
        <h2 className="text-2xl font-bold text-center text-gray-900 mb-10">{section.title || "What Our Customers Say"}</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {items.map((t: any, i: number) => (
            <div key={i} className="bg-white rounded-xl p-6 shadow-sm">
              <div className="flex items-center gap-2 mb-3">
                <div className="w-10 h-10 rounded-full bg-indigo-100 flex items-center justify-center text-[color:var(--brand-primary,#4f46e5)] font-bold">{t.name?.[0] || '?'}</div>
                <div>
                  <p className="font-medium text-sm">{t.name || 'Customer'}</p>
                  {t.rating && <p className="text-xs text-amber-500">{'★'.repeat(t.rating)}{'☆'.repeat(5 - t.rating)}</p>}
                </div>
              </div>
              <p className="text-sm text-gray-600 leading-relaxed">{t.text || ''}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function FAQSection({ section }: SectionProps) {
  const items = section.items || [];
  if (items.length === 0) return null;
  if (section.variant === "gur") {
    return (
      <section className={`py-14 md:py-20 ${GUR.bg}`}>
        <div className="max-w-3xl mx-auto px-5">
          <h2 className="text-2xl md:text-3xl font-extrabold text-center">{section.title}</h2>
          <div className={`mt-8 rounded-[3px] px-6 py-4 ${GUR.card}`}>
            {items.map((faq: any, i: number) =>
              faq.answer ? (
                <details key={i} className="border-b border-[#462615]/10 py-4 last:border-0">
                  <summary className="cursor-pointer font-bold">{faq.question}</summary>
                  <p className="mt-2 leading-relaxed opacity-90">{faq.answer}</p>
                </details>
              ) : (
                <p key={i} className="flex items-baseline gap-3 border-b border-[#462615]/10 py-4 font-semibold last:border-0">
                  <span aria-hidden="true" className="text-[#495322]">✓</span>
                  <span>{faq.question}</span>
                </p>
              ),
            )}
          </div>
        </div>
      </section>
    );
  }
  return (
    <section className="py-16 bg-white">
      <div className="max-w-3xl mx-auto px-6">
        <h2 className="text-2xl font-bold text-center text-gray-900 mb-8">{section.title || "Frequently Asked Questions"}</h2>
        <div className="space-y-3">
          {items.map((faq: any, i: number) => (
            <details key={i} className="bg-gray-50 rounded-xl overflow-hidden">
              <summary className="px-5 py-4 font-medium text-sm text-gray-800 cursor-pointer hover:bg-gray-100 transition-colors">
                {faq.question || ''}
              </summary>
              <div className="px-5 pb-4 text-sm text-gray-600 leading-relaxed">{faq.answer || ''}</div>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}

function ProductInfoSection({ section }: SectionProps) {
  const points = section.items || [];
  const [selected, setSelected] = useState(0);
  if (points.length === 0) return null;
  if (section.variant === "gur" && section.layout === "flavours") {
    // Space composition: marquee line, কোন গুড় কতটুকু নেবেন?,
    // numbered alternating polaroid editorial rows on a dashed
    // path. Copy/price/image are section data (preset/merchant).
    const images: string[] = section.images || [];
    const nums = ["০১", "০২", "০৩", "০৪", "০৫", "০৬"];
    const blobs = ["bg-[#f2b705]", "bg-[#f2b705]", "bg-[#9dbb7a]", "bg-[#e88a5a]", "bg-[#c9a8e0]", "bg-[#f2b705]"];
    const tags = ["৫ রকম একসাথে", "ঘন ও তরল", "স্পেশাল", "জমাট", "ফয়েলে জমাট", ""];
    return (
      <section className="overflow-hidden bg-[#f7f0dd] py-14 text-[#462615] md:py-20">
        <div className="mx-auto max-w-5xl px-5">
          <p aria-hidden="true" className="whitespace-nowrap text-center text-sm font-extrabold text-[#2f4a1e] md:text-base">
            · কম্বো · ঝোলা · বীজ / চকলেট · ইট পাটালি · ফয়েল পাটালি ·
          </p>
          <h2 className="mt-4 text-center text-4xl font-extrabold md:text-6xl">
            কোন গুড় <span className="text-[#b83a1c]">কতটুকু নেবেন?</span>
          </h2>
          <div className="relative mt-14 space-y-16">
            <span aria-hidden="true" className="absolute bottom-8 left-1/2 top-8 hidden border-l-2 border-dashed border-[#c98a2d]/60 md:block" />
            {points.map((point: any, i: number) => (
              <article key={i} className={`relative grid items-center gap-6 md:grid-cols-2 ${i % 2 ? "" : ""}`}>
                <div className={`relative mx-auto w-full max-w-sm ${i % 2 ? "md:order-2" : ""}`}>
                  <span aria-hidden="true" className={`absolute -inset-3 rounded-[45%] ${blobs[i % blobs.length]} opacity-70`} />
                  {images[i] ? (
                    <span className={`relative block aspect-[4/5] overflow-hidden border-[6px] border-white bg-white shadow-[0_16px_36px_-14px_rgba(88,43,19,.45)] ${i % 2 ? "rotate-2" : "-rotate-2"}`}>
                      <Image src={images[i]} alt={point.title || ""} fill className="object-cover" sizes="(max-width: 768px) 90vw, 384px" />
                    </span>
                  ) : null}
                </div>
                <div className={i % 2 ? "md:order-1 md:text-left" : ""}>
                  <p className="text-sm font-extrabold text-[#b83a1c]">{nums[i] || bn(i + 1)}{point.tag || tags[i] ? ` · ${point.tag || tags[i]}` : ""}</p>
                  <h3 className="mt-2 text-3xl font-extrabold leading-tight md:text-5xl">{point.title}</h3>
                  {point.text ? <p className="mt-3 text-base font-semibold opacity-85 md:text-lg">{point.text}</p> : null}
                  {point.detail ? (
                    <p className="mt-4 rounded-xl border-2 border-dashed border-[#b83a1c]/60 px-4 py-3 font-bold">{point.detail}</p>
                  ) : null}
                  {point.price ? <p className="mt-4 text-2xl font-extrabold">{point.price}</p> : null}
                  <button onClick={scrollToCheckout} className="mt-5 inline-flex items-center gap-2 rounded-full border-2 border-[#1d2f7a] bg-[#f2b705] px-7 py-3 text-lg font-extrabold text-[#1d2f7a] shadow-[4px_5px_0_#2f7a3d] transition-all active:translate-y-1 active:shadow-none">
                    অর্ডার করুন <span aria-hidden="true">➤</span>
                  </button>
                </div>
              </article>
            ))}
          </div>
          <div className="mt-16 text-center">
            <button onClick={scrollToCheckout} className="inline-flex w-full max-w-xl items-center justify-center gap-3 rounded-full border-2 border-[#1d2f7a] bg-[#f2b705] px-8 py-4 text-xl font-extrabold text-[#1d2f7a] shadow-[5px_6px_0_#2f7a3d] transition-all active:translate-y-1 active:shadow-none">
              অর্ডার করুন · ৳৯৯০ <span aria-hidden="true">➤</span>
            </button>
            <p className="mt-4 font-bold opacity-80">🚚 সারা দেশে ডেলিভারি ফ্রি · হাতে পেয়ে টাকা দিন</p>
          </div>
        </div>
      </section>
    );
  }
  if (section.variant === "gur" && section.layout === "uses" && section.subtitle === "ঝোলা গুড়" && points[0]?.title === "চিতই পিঠা") {
    // কোন গুড় কিসে জমে? original 4 selectable tabs. Merchant
    // edits to subtitle/items fall through to the plain block.
    const tab = GUR_USES[Math.min(selected, GUR_USES.length - 1)];
    return (
      <section className={`py-16 md:py-24 ${GUR.bg}`}>
        <div className="max-w-6xl mx-auto px-5">
          <h2 className="text-3xl md:text-5xl font-extrabold text-center">{section.title}</h2>
          <div className="mt-8 flex flex-wrap justify-center gap-3" role="group" aria-label={section.title}>
            {GUR_USES.map((t, i) => (
              <button key={t.title} type="button" aria-pressed={i === selected} onClick={() => setSelected(i)}
                className={`rounded-full px-5 py-2.5 font-extrabold transition-all ${i === selected ? "bg-[#ab3819] text-[#fffdf6] shadow-[0_4px_0_#462615]" : "bg-[#fffdf6] shadow-[0_8px_20px_-10px_rgba(88,43,19,.35)]"}`}>
                {t.title}
              </button>
            ))}
          </div>
          <div className="mt-10 grid items-center gap-8 md:grid-cols-2">
            <span className="relative block aspect-[4/3] overflow-hidden rounded-[3px] bg-[#fffdf6] p-2 pb-6 shadow-[0_14px_30px_-12px_rgba(88,43,19,.35)] rotate-1">
              <Image src={section.images?.[selected] || tab.image} alt={tab.title} fill className="object-cover p-2 pb-6" sizes="(max-width: 768px) 100vw, 540px" />
            </span>
            <div>
              <h3 className="mb-4 text-2xl md:text-3xl font-extrabold text-[#ab3819]">{tab.title}</h3>
              <ul className={`rounded-[3px] px-7 py-3 ${GUR.card}`}>
                {tab.rows.map((row, i) => (
                  <li key={i} className="flex items-baseline justify-between gap-4 border-b border-[#462615]/10 py-4 last:border-0">
                    <span className="text-lg md:text-xl font-extrabold">{row.title}</span>
                    <span className="text-right font-semibold opacity-85">{row.text}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </section>
    );
  }
  if (section.variant === "gur") {
    // Plain gur product-info composition for older pages.
    return (
      <section className={`py-16 md:py-24 ${GUR.bg}`}>
        <div className="max-w-6xl mx-auto px-5">
          <h2 className="text-3xl md:text-5xl font-extrabold text-center">{section.title}</h2>
          {section.subtitle ? <p className="mt-3 text-center text-lg font-extrabold text-[#ab3819]">{section.subtitle}</p> : null}
          <div className={`mt-12 grid items-center gap-8 ${section.image ? "md:grid-cols-2" : ""}`}>
            {section.image ? (
              <span className="relative block aspect-[4/3] overflow-hidden rounded-[3px] bg-[#fffdf6] p-2 pb-6 shadow-[0_14px_30px_-12px_rgba(88,43,19,.35)] rotate-1">
                <Image src={section.image} alt={section.subtitle || section.title || ""} fill className="object-cover p-2 pb-6" sizes="(max-width: 768px) 100vw, 540px" />
              </span>
            ) : null}
            <ul className={`rounded-[3px] px-7 py-3 ${GUR.card}`}>
              {points.map((point: any, i: number) => (
                <li key={i} className="flex items-baseline justify-between gap-4 border-b border-[#462615]/10 py-4 last:border-0">
                  <span className="text-lg md:text-xl font-extrabold">{point.title}</span>
                  {point.text ? <span className="text-right font-semibold opacity-85">{point.text}</span> : null}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>
    );
  }
  return (
    <section className="py-16 md:py-24 bg-white relative">
      <div className="max-w-4xl mx-auto px-6">
        {section.title && <h2 className="text-3xl md:text-4xl font-extrabold text-center text-gray-900 mb-12">{section.title}</h2>}
        <div className="bg-gray-50/50 rounded-3xl p-8 md:p-12 border border-gray-100 shadow-[0_8px_30px_rgb(0,0,0,0.04)]">
          <ul className="space-y-6">
            {points.map((point: any, i: number) => (
              <li key={i} className="flex items-start gap-4">
                <div className="flex-shrink-0 w-8 h-8 rounded-full bg-[var(--brand-primary,#4f46e5)]/10 flex items-center justify-center text-[var(--brand-primary,#4f46e5)] mt-1">
                  <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" /></svg>
                </div>
                <div>
                  {point.title && <h4 className="text-xl font-bold text-gray-900 mb-2">{point.title}</h4>}
                  {point.text && <p className="text-gray-600 leading-relaxed font-medium">{point.text}</p>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

function ReviewSliderSection({ section }: SectionProps) {
  const items = section.items || [];
  if (items.length === 0) return null;
  return (
    <section className="py-16 md:py-24 bg-gray-50 overflow-hidden">
      <div className="max-w-6xl mx-auto px-6">
        {section.title && <h2 className="text-3xl md:text-4xl font-extrabold text-center text-gray-900 mb-12">{section.title}</h2>}
        
        {/* Horizontal Scrollable Container */}
        <div className="flex overflow-x-auto gap-6 pb-8 snap-x snap-mandatory scrollbar-hide" style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }}>
          {items.map((review: any, i: number) => (
            <div key={i} className="snap-center shrink-0 w-[85vw] md:w-[400px] bg-white rounded-3xl overflow-hidden shadow-[0_8px_30px_rgb(0,0,0,0.06)] border border-gray-100 flex flex-col">
              {review.image && (
                <div className="relative w-full aspect-[4/3] bg-gray-100 border-b border-gray-100">
                  <Image src={review.image} alt="Review screenshot" fill className="object-cover" sizes="(max-width: 768px) 85vw, 400px" />
                </div>
              )}
              <div className="p-6 md:p-8 flex-1 flex flex-col">
                {review.title && <h4 className="text-lg font-bold text-gray-900 mb-3">{review.title}</h4>}
                {review.text && <p className="text-gray-600 text-sm leading-relaxed mb-4 flex-1">{review.text}</p>}
                {review.rating && (
                  <div className="flex text-amber-500 text-lg">
                    {'★'.repeat(review.rating)}{'☆'.repeat(5 - review.rating)}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

export default function LandingTemplateRenderer({
  sections,
  products,
  primaryColor,
  landingSlug,
  checkoutFields,
}: {
  sections: any[];
  products?: any[];
  primaryColor?: string;
  landingSlug?: string;
  checkoutFields?: LandingCheckoutFields;
}) {
  // Initialize order items from products. Original Gur page loads
  // with the first (combo) choice already in the bill.
  const gurSection = (sections || []).find(
    (s: any) => s?.type === "featured-grid" && s?.variant === "gur",
  );
  // Preselect must not depend on the picker section being present
  // in this render (builder landings pass checkout sections only,
  // older stored landings may name the picker differently): any
  // Gur checkout/picker surface loads with the first assigned
  // product in the bill, like the original.
  const gurPicker = Boolean(
    gurSection ||
      (sections || []).some(
        (s: any) =>
          s?.variant === "gur" &&
          (s?.type === "checkout-form" || s?.type === "featured-grid"),
      ),
  );
  const freeDelivery = landingFreeDelivery(sections || []);
  // Parent product registry for catalog-id resolution in tracking
  // (same registry custom mode sets; template mode previously had
  // none, so landing events could only carry internal ids).
  useEffect(() => {
    const eco = ((window as any).EcoMate ||= {});
    eco.products = products || [];
  }, [products]);
  const orderedProducts = gurPicker
    ? gurOrderedProducts(
        gurSection
          ? orderedSectionProducts(gurSection, products || [])
          : (products || []),
      )
    : (products || []);
  const initialItems: OrderLineItem[] = orderedProducts.map((p: any, pi: number) => {
    const firstVariant = p.variants?.find((v: any) => v.isActive);
    return {
      productId: p.id,
      productName: p.name,
      productImage: gurPicker ? gurCardImage(gurSection, p, pi) : p.images?.[0],
      variantId: firstVariant?.id,
      variantLabel: firstVariant?.attributeValues?.map((av: any) => av.attributeValue?.value).join(' / '),
      quantity: products?.length === 1 || (gurPicker && pi === 0) ? 1 : 0,
      price: parseFloat(String(firstVariant?.price || p.salePrice || p.basePrice || p.price || 0)),
      maxStock: firstVariant?.stock ?? p.stock ?? 999,
    };
  });

  const renderSection = (section: any, i: number) => {
    // A hidden section renders nothing — the admin toggle ("This section
    // is hidden and will not appear on the published page") must hold.
    if (section.hidden) return null;
    const sectionProps = { section, index: i, products, freeDelivery, landingSlug, checkoutFields };
    switch (section.type) {
      case "hero": return <HeroSection key={i} {...sectionProps} />;
      case "features": return <FeaturesSection key={i} {...sectionProps} />;
      case "product-info": return <ProductInfoSection key={i} {...sectionProps} />;
      case "featured-grid": return <DynamicProductSection key={i} {...sectionProps} />;
      case "checkout-form": return <CheckoutFormSection key={i} {...sectionProps} />;
      case "trust-badges": return <TrustBadgesSection key={i} {...sectionProps} />;
      case "cta-footer": return <CTASection key={i} {...sectionProps} />;
      case "image-gallery": return <ImageGallerySection key={i} {...sectionProps} />;
      case "video-embed": return <VideoEmbedSection key={i} {...sectionProps} />;
      case "testimonials": return <TestimonialsSection key={i} {...sectionProps} />;
      case "review-slider": return <ReviewSliderSection key={i} {...sectionProps} />;
      case "faq": return <FAQSection key={i} {...sectionProps} />;
      default: return null;
    }
  };

  // Legacy Gur landings were created before the album gallery
  // joined the preset; heal at render (same pattern as the
  // free-delivery flag) so the published page gains the photo
  // gallery without the merchant recreating the landing. A
  // merchant-added gallery (any non-journey image-gallery) wins.
  const renderSections = (() => {
    const list = sections || [];
    const isGur = list.some((s: any) => s?.variant === "gur");
    if (!isGur) return list;
    const albumAt = list.findIndex(
      (s: any) => s?.type === "image-gallery" && s?.layout !== "journey" && !s?.hidden,
    );
    if (albumAt >= 0) {
      // Seeded 6-photo album (preset/heal) grows to the original
      // 10 named photos; a merchant-customised gallery wins.
      const cur: string[] = (list[albumAt].images || []).filter(Boolean);
      const seeded = new Set(GUR_ALBUM.map((a) => a.src));
      if (cur.length && cur.length < GUR_ALBUM.length && cur.every((src) => seeded.has(src))) {
        const next = [...list];
        next[albumAt] = { ...list[albumAt], images: GUR_ALBUM.map((a) => a.src), items: GUR_ALBUM.map((a) => ({ title: a.title })) };
        return next;
      }
      return list;
    }
    const album = {
      type: "image-gallery", variant: "gur", layout: "album", title: "",
      images: GUR_ALBUM.map((a) => a.src),
      items: GUR_ALBUM.map((a) => ({ title: a.title })),
    };
    const journeyAt = list.findIndex((s: any) => s?.type === "image-gallery" && s?.layout === "journey");
    if (journeyAt < 0) return list;
    return [...list.slice(0, journeyAt + 1), album, ...list.slice(journeyAt + 1)];
  })();

  const isGurPage = (sections || []).some((s: any) => s?.variant === "gur" && !s?.hidden)
    && orderedProducts.length > 0;
  if (isGurPage) {
    const checkoutSection = (sections || []).find((s: any) => s?.type === "checkout-form")
      || { type: "checkout-form", variant: "gur", freeDelivery: true };
    return (
      <LandingOrderProvider initialItems={initialItems}>
        <GurSpace
          products={orderedProducts}
          freeDelivery={freeDelivery}
          checkoutNode={(
            <CheckoutFormSection
              section={{ ...checkoutSection, variant: "gur", spaceForm: true }}
              index={0}
              products={orderedProducts}
              freeDelivery={freeDelivery}
              landingSlug={landingSlug}
              checkoutFields={checkoutFields}
            />
          )}
        />
      </LandingOrderProvider>
    );
  }

  return (
    <LandingOrderProvider initialItems={initialItems}>
      <div className="min-h-screen font-sans antialiased pb-24 md:pb-0"
        style={primaryColor ? { '--brand-primary': primaryColor } as React.CSSProperties : undefined}>
        
        {renderSections.map(renderSection)}

        {/* Mobile Sticky Order Button */}
        <MobileOrderBar gur={sections.some((s: any) => s.variant === "gur")} />
      </div>
    </LandingOrderProvider>
  );
}

function MobileOrderBar({ gur = false }: { gur?: boolean }) {
  const { items, subtotal } = useOrder();
  const count = items.filter(i => i.quantity > 0).length;
  if (count === 0 && !gur) return null;
  if (gur) {
    return (
      <div className="fixed bottom-3 left-3 right-3 z-50 mx-auto max-w-3xl rounded-full bg-[#3d2314] text-white shadow-[0_16px_40px_-12px_rgba(58,29,15,.6)]">
        <div className="flex items-center justify-between gap-3 py-2.5 pl-6 pr-2.5">
          <div>
            <p className="text-xs font-semibold opacity-85">{count > 0 ? `${bn(count)}টি গুড় · ডেলিভারিসহ` : "ক্যাশ অন ডেলিভারি"}</p>
            {subtotal > 0 && <p className="text-lg font-extrabold leading-tight">৳{bn(subtotal)}</p>}
          </div>
          <a href="#checkout" className="rounded-full bg-[#f59e0b] px-7 py-3 text-sm font-extrabold text-[#3d2314]">
            অর্ডার করুন
          </a>
        </div>
      </div>
    );
  }
  return (
    <div className="fixed bottom-0 left-0 right-0 z-50 bg-white border-t border-gray-200 shadow-[0_-4px_16px_rgba(0,0,0,0.08)] md:hidden">
      <div className="flex items-center justify-between px-4 py-3 max-w-screen-xl mx-auto">
        <div>
          <p className="text-xs text-gray-500">{count} item{count > 1 ? 's' : ''} selected</p>
          <p className="text-lg font-bold text-[color:var(--brand-primary,#4f46e5)]">৳{subtotal.toLocaleString()}</p>
        </div>
        <a
          href="#checkout"
          className="bg-[var(--brand-primary,#4f46e5)] text-white font-bold px-6 py-2.5 rounded-lg text-sm hover:brightness-90 transition-colors"
        >
          Order Now
        </a>
      </div>
    </div>
  );
}
