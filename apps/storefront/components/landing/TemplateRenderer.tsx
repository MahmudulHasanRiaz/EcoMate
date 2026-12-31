"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import { LandingOrderProvider, useOrder, type OrderLineItem } from "./LandingOrderContext";
import { CountdownTimer, StockIndicator } from "./LandingUtils";
import { useStorefrontConfig } from '@/context/StorefrontConfigContext';
import { useAuth } from '@/context/AuthContext';
import { trackAddToCart } from '@/lib/tracking';
import { resolveCatalogId } from '@/lib/catalog-id';
import { resolveDeliveryCharge } from '@/lib/shipping-charge';
import { checkoutIdempotencyKey, clearCheckoutIdempotencyKey } from '@/lib/idempotency-key';
import {
  availableGateways,
  captureIncompleteLead,
  collectCheckoutSignals,
  type PublicGateway,
} from '@/lib/landing-checkout';
import { foldBanglaDigits } from '@/lib/phone-utils';

/**
 * Landing template-mode AddToCart (AddToCart catalog fix). The landing AI SDK
 * (`window.EcoMate.track`) is mounted by EcoMateSDK in custom mode; template
 * mode has no SDK, so call central trackAddToCart directly with the product's
 * catalog id (sku || id) so Browser + CAPI mirror get the SAME event_id.
 */
function useLandingAddToCart() {
  const { config } = useStorefrontConfig();
  const { user } = useAuth();
  return (p: any) => {
    const unitPrice = Number(p?.salePrice ?? p?.basePrice ?? p?.price ?? 0) || 0;
    trackAddToCart({
      contentId: resolveCatalogId(p),
      contentName: p?.name,
      contentCategory: p?.category,
      unitPrice,
      quantityAdded: 1,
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
/** Gur picker canonical order + seeded card images, matched by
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
  { key: "combo", match: /২\.৫|2\.5|কম্বো|combo/i, image: "https://www.mangolover.com.bd/new-khejurer-gur/card-combo.webp", unit: "২.৫ কেজি", detail: "ফয়েল পাটালি, গোল পাটালি, ঝোলা, দানাদার ও বীজ গুড় — প্রতিটি ৫০০ গ্রাম।", note: "" },
  { key: "family", match: /ফ্যামিলি|family/i, image: "https://www.mangolover.com.bd/new-khejurer-gur/card-family.webp", unit: "৪ কেজি", detail: "বীজ গুড় ১ কেজি, ঝোলা গুড় ১ কেজি ও ইট পাটালি ২ কেজি।", note: "সাথে ৫০০ গ্রাম ঝোলা গুড় ফ্রি" },
  { key: "brick", match: /ইট|brick/i, image: "https://www.mangolover.com.bd/new-khejurer-gur/card-brick.webp", unit: "কেজি", detail: "", note: "১টি বারের ওজন প্রায় ২ কেজি, তাই মিনিমাম অর্ডার ২ কেজি করার অনুরোধ রইল।" },
  { key: "jhola", match: /ঝোলা|jhola/i, image: "https://www.mangolover.com.bd/new-khejurer-gur/card-jhola.webp", unit: "কেজি", detail: "", note: "" },
  { key: "bij", match: /বীজ|bij|beej/i, image: "https://www.mangolover.com.bd/new-khejurer-gur/card-bij.webp", unit: "কেজি", detail: "", note: "" },
  { key: "foil", match: /ফয়েল|foil/i, image: "https://www.mangolover.com.bd/new-khejurer-gur/card-foil.webp", unit: "কেজি", detail: "", note: "" },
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
  { title: "ইট পাটালি", image: "https://www.mangolover.com.bd/new-khejurer-gur/card-brick.webp", rows: [{ title: "পায়েস", text: "ভেঙে মিশিয়ে" }, { title: "পাটিসাপটা", text: "পুর বানিয়ে" }, { title: "শীতের পিঠা-পুলি", text: "সারা মৌসুমের জন্য" }] },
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
/** Merchant product image wins; then merchant section image at the
 * canonical slot; then the seeded original card for that pack. */
function gurCardImage(section: any, prod: any, prodIndex: number): string | undefined {
  if (prod?.images?.[0]) return prod.images[0];
  const rank = gurCardRank(prod?.name);
  if (rank < GUR_CARDS.length) return section?.images?.[rank] || GUR_CARDS[rank].image;
  return section?.images?.[prodIndex];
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
  const fmt = new Intl.DateTimeFormat("bn-BD", { day: "numeric", month: "long" });
  const at = (days: number) => fmt.format(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
  return `সম্ভাব্য ডেলিভারি ${at(1)} – ${at(3)}`;
}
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
    // Original hero: brand badge, big title, basket of gur, the four
    // packs fanned with name labels, free-jhola offer strip, 3D CTA.
    // Landings created before the preset seeded pack images carry
    // an empty images/items hero; the original fan must still
    // render (same seeded fallback as the picker cards) instead
    // of a bare basket. Merchant-set images always win.
    const seededPacks = [
      "https://www.mangolover.com.bd/new-khejurer-gur/pack-foil.webp",
      "https://www.mangolover.com.bd/new-khejurer-gur/pack-brick.webp",
      "https://www.mangolover.com.bd/new-khejurer-gur/pack-jhola.webp",
      "https://www.mangolover.com.bd/new-khejurer-gur/pack-bij.webp",
    ];
    const seededLabels = ["ফয়েল পাটালি", "ইট পাটালি", "ঝোলা গুড়", "বীজ গুড়"].map(
      (title) => ({ title }),
    );
    const ownPacks: string[] = (section.images || []).filter(Boolean).slice(0, 5);
    const packs: string[] = ownPacks.length ? ownPacks : seededPacks;
    const labels: any[] =
      section.items?.length ? section.items : ownPacks.length ? [] : seededLabels;
    const isDefaultTitle = !section.title || section.title === "খেজুরের গুড়";
    const cta = section.ctaText === "অর্ডার করুন" ? "এখনই অর্ডার করুন" : section.ctaText;
    return (
      <section className={GUR.bg}>
        <div className="max-w-[1080px] mx-auto px-5 pt-4 pb-6 text-center">
          {/* Original hero: full wordmark, endorsement, display
              headline, labelled packs held in the basket, offer
              + CTA — all above the fold. Compact composite so
              nothing pushes below the first viewport. */}
          <div className="flex items-center justify-center gap-3">
            <span className="relative block h-10 w-10 md:h-12 md:w-12">
              <Image src="https://www.mangolover.com.bd/khejurer-gur/mango-mark.webp" alt="" fill className="object-contain" sizes="56px" priority />
            </span>
            <span className="text-left leading-tight">
              <span className="block text-xl md:text-2xl font-extrabold">ম্যাংগো লাভার</span>
              <span className="block text-sm font-bold text-[#495322]">{section.badgeText && section.badgeText !== "ম্যাংগো লাভার · রাজশাহী" ? section.badgeText : "রাজশাহী"}</span>
            </span>
          </div>
          {isDefaultTitle ? (
            <p className="mt-2 text-sm md:text-lg font-extrabold text-[#495322]">পুষ্টিবিদ মুরাদ পারভেজের</p>
          ) : null}
          <h1 className="mt-1 font-extrabold leading-[1.08] text-[clamp(34px,4.6vw,60px)] text-[#ab3819]">
            {isDefaultTitle ? "পিঠা-পায়েসের মিঠে আয়োজন" : section.title}
          </h1>
          {isDefaultTitle ? (
            <p className="mt-1 text-lg md:text-xl font-extrabold">খেজুরের গুড়</p>
          ) : null}
          {/* One composite stage, not packs floating over a basket:
              packs sit BEHIND the transparent basket image, so the
              woven front occludes their bottoms and they read as
              held inside it (rim ~60% down the basket asset, pack
              bottoms tucked to ~69%). Labels ride above the rim as
              chips on each pack. Geometry verified against the
              original asset (1180x1078) before shipping. */}
          <div data-gur-hero-stage className="relative mx-auto mt-1 aspect-[1180/1078] w-full max-w-[min(420px,52svh)] sm:max-w-[min(460px,54svh)]">
            {isDefaultTitle ? (
              <span aria-hidden="true" className="absolute left-1/2 top-[46%] block aspect-square w-[72%] -translate-x-1/2 -translate-y-1/2 opacity-[0.13]">
                <Image src="https://www.mangolover.com.bd/new-khejurer-gur/wheel.webp" alt="" fill className="object-contain" sizes="400px" />
              </span>
            ) : null}
            {packs.map((src: string, i: number) => {
              const center = packs.length === 1 ? 48 : 24 + (i * 49) / (packs.length - 1);
              return (
                <span
                  key={i}
                  className="absolute bottom-[31%] block aspect-[3/5] w-[22%] drop-shadow-[0_10px_14px_rgba(88,43,19,.25)]"
                  style={{ left: `${center}%`, transform: `translateX(-50%) rotate(${(i - (packs.length - 1) / 2) * 4}deg)`, zIndex: i }}
                >
                  <Image src={src} alt={labels[i]?.title || ""} fill className="object-contain" sizes="140px" priority={i === 1} />
                </span>
              );
            })}
            <span data-gur-hero-basket className="pointer-events-none absolute inset-0 z-10 block [mask-image:radial-gradient(ellipse_92%_92%_at_50%_50%,black_78%,transparent_100%)]">
              <Image src={section.image || "https://www.mangolover.com.bd/new-khejurer-gur/basket.webp"} alt={section.title || ""} fill className="object-contain" sizes="540px" priority />
            </span>
            {packs.map((src: string, i: number) => {
              if (!labels[i]?.title) return null;
              const center = packs.length === 1 ? 48 : 24 + (i * 49) / (packs.length - 1);
              return (
                <span
                  key={`label-${i}`}
                  className="absolute top-[52%] z-20 -translate-x-1/2 whitespace-nowrap rounded-full border border-[#ab3819]/40 bg-[#fffdf6]/95 px-1.5 py-0.5 text-[10px] font-extrabold leading-tight shadow-sm sm:px-2.5 sm:py-1 sm:text-xs"
                  style={{ left: `${center}%` }}
                >
                  {labels[i].title}
                </span>
              );
            })}
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2.5">
            {section.subtitle ? (
              <p className="rounded-full bg-[#495322] px-5 py-2.5 text-sm md:text-base font-bold text-[#fffdf6]">
                {section.subtitle}
              </p>
            ) : null}
            {cta ? (
              <button onClick={scrollToCheckout} className={`inline-block px-7 py-3 text-base md:text-lg ${GUR.cta}`}>
                {cta}
              </button>
            ) : null}
          </div>
          {section.offerEndsAt || section.stockCount ? (
            <div className="flex flex-wrap justify-center gap-4 mt-6">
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
      <section className={`py-14 md:py-20 ${GUR.bg}`}>
        <div className="max-w-3xl mx-auto px-5 text-center">
          <h2 className="text-3xl md:text-4xl font-extrabold">{section.title || "গুড় দিয়ে যা বানাবেন"}</h2>
          <ul className="mt-8 flex flex-wrap justify-center gap-3">
            {items.map((item: any, i: number) => (
              <li key={i} className="rounded-full bg-[#fffdf6] px-5 py-2.5 text-base md:text-lg font-bold shadow-[0_8px_20px_-10px_rgba(88,43,19,.35)]">
                {item.text || item.title}
              </li>
            ))}
          </ul>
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
      <section id="order" className={`pt-16 md:pt-24 pb-4 ${GUR.bg}`}>
        <div className="max-w-6xl mx-auto px-5">
          <div className="text-center mb-10">
            <h2 className="text-3xl md:text-5xl font-extrabold">অর্ডার করুন</h2>
            {section.badgeText ? <p className="mt-2 font-semibold opacity-75">{section.badgeText}</p> : null}
          </div>
          <div className="flex items-center gap-3">
            <GurStep n="১" />
            <div>
              <h3 className="text-2xl md:text-3xl font-extrabold leading-tight">{section.title || "গুড় বেছে নিন"}</h3>
              {section.subtitle ? <p className="font-semibold opacity-80">{section.subtitle}</p> : null}
            </div>
          </div>
          <ul data-gur-product-grid="" className="mt-10 grid grid-cols-2 gap-4 md:gap-6 lg:grid-cols-3">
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
                <li key={prod.id} className={`flex flex-col gap-3 rounded-[3px] p-3 transition-shadow md:p-4 ${GUR.card} ${qty > 0 ? "ring-2 ring-[#495322]" : ""}`}>
                  <span className="relative block aspect-[4/3] w-full overflow-hidden rounded-[3px] bg-[#f4eee3]">
                    {cardImage ? (
                      <Image src={cardImage} alt={prod.name} fill className="object-cover" sizes="(max-width: 768px) 50vw, 33vw" />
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
                      <p className="mt-1 text-sm font-medium opacity-80">{prod.description || prod.shortDescription || GUR_CARDS[gurCardRank(prod.name)].detail}</p>
                    ) : null}
                    {GUR_CARDS[gurCardRank(prod.name)]?.note ? (
                      <p className="mt-1 text-sm font-bold text-[#495322]">{GUR_CARDS[gurCardRank(prod.name)].note}</p>
                    ) : null}
                    {(gurFree || (pickerConfig?.deliveryConfigured && Number(pickerConfig?.delivery?.charge ?? 1) === 0)) && gurCardRank(prod.name) <= 1 ? (
                      <p className="mt-1 text-sm font-bold">হোম ডেলিভারি <span className="text-[#495322]">ফ্রি</span></p>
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
                  <div className="mt-auto flex shrink-0 items-center gap-1 self-start rounded-full bg-[#f4eee3] p-1">
                    <button type="button" aria-label="কমান" disabled={qty === 0} onClick={() => setQty(qty - 1)} className="h-10 w-10 rounded-full bg-[#fffdf6] text-xl font-bold shadow-sm active:scale-95 disabled:opacity-35">−</button>
                    <span data-gur-qty-label className="min-w-8 px-1 text-center font-extrabold">{qty > 0 && GUR_CARDS[gurCardRank(prod.name)] ? gurQtyLabel(qty, GUR_CARDS[gurCardRank(prod.name)].unit) : bn(qty)}</span>
                    <button type="button" aria-label="বাড়ান" onClick={() => setQty(qty + 1)} className="h-10 w-10 rounded-full bg-[#fbd772] text-xl font-bold shadow-sm active:scale-95">+</button>
                  </div>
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

export function CheckoutFormSection({ section, freeDelivery, landingSlug }: SectionProps) {
  const landingFree = freeDelivery ?? landingFreeDelivery([section]);
  const [step, setStep] = useState<"form" | "submitting" | "success" | "error">("form");
  const [placed, setPlaced] = useState<any>(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [phoneRaw, setPhoneRaw] = useState("");
  const [phoneError, setPhoneError] = useState("");
  const [district, setDistrict] = useState("");
  const [selectedOptionId, setSelectedOptionId] = useState<string | null>(null);
  const [gateways, setGateways] = useState<PublicGateway[]>([
    { code: "cash", name: "Cash on Delivery", paymentOptionType: "CASH_ON_DELIVERY" },
  ]);
  const [paymentCode, setPaymentCode] = useState("cash");
  const leadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isValidPhone = phoneRaw.length === 11 && phoneRaw.startsWith("01");
  const { items, subtotal, reset: resetOrder } = useOrder();
  const { config } = useStorefrontConfig();
  const checkoutCfg = config?.checkout;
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
  const total = subtotal + deliveryCharge;

  const validatePhone = (phone: string): boolean => {
    const cleaned = foldBanglaDigits(phone).replace(/[\s-]/g, '');
    if (!/^01[3-9]\d{8}$/.test(cleaned) && !/^\+8801[3-9]\d{8}$/.test(cleaned)) {
      setPhoneError("Valid BD phone number required: 01XXXXXXXXX");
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
    const phone = phoneRaw;
    const address = val("address");
    const email = val("email");
    const thana = val("thana");
    const couponCode = val("couponCode") || undefined;
    const partialAmount = Number(val("partialAmount")) || undefined;

    window.EcoMate?.track?.("Lead", { section: "checkout" });

    const gurErr = section.variant === "gur";
    if (!name || !phone) {
      setErrorMsg(gurErr ? "নাম ও মোবাইল নম্বর দিন" : "Name and phone are required");
      return;
    }
    if (!address) {
      setErrorMsg(gurErr ? "সম্পূর্ণ ঠিকানা দিন" : "Delivery address is required");
      return;
    }
    if (checkoutCfg?.districtRequired && !district) {
      setErrorMsg("District is required");
      return;
    }
    if (checkoutCfg?.thanaRequired && !thana) {
      setErrorMsg("Thana is required");
      return;
    }
    if (checkoutCfg?.emailRequired && !email) {
      setErrorMsg("Email is required");
      return;
    }
    if (resolved.noDeliveryError && !landingFree) {
      setErrorMsg(resolved.noDeliveryError);
      return;
    }
    if (!selectedGateway) {
      setErrorMsg("No payment method is available for this store");
      return;
    }
    if (
      selectedGateway.paymentOptionType === "PARTIAL_PAYMENT" &&
      (!partialAmount || partialAmount <= 0)
    ) {
      setErrorMsg("Enter the advance payment amount");
      return;
    }
    if (!validatePhone(phone)) return;

    const orderItems = items
      .filter(i => i.quantity > 0)
      .map(i => ({
        productId: i.productId,
        variantId: i.variantId || undefined,
        quantity: i.quantity,
        price: i.price,
      }));

    if (orderItems.length === 0) {
      setErrorMsg(gurErr ? "আগে গুড় বেছে নিন" : "Please select at least one product above");
      setStep("form");
      return;
    }

    setStep("submitting");

    const signals = collectCheckoutSignals();
    const payload: Record<string, any> = {
      items: orderItems,
      guestName: name,
      guestPhone: phone,
      ...(email ? { guestEmail: email } : {}),
      ...(district ? { district } : {}),
      ...(thana ? { thana } : {}),
      shippingAddress: {
        fullAddress: address,
        ...(district ? { district } : {}),
        ...(thana ? { thana } : {}),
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
      couponCode,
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
      window.EcoMate?.track?.("InitiateCheckout", { orderId: order.id });
      setPlaced({ order, lines: items.filter(i => i.quantity > 0), total });
      resetOrder();
      setStep("success");
    } catch (err: any) {
      setErrorMsg(err.message || "Failed to place order. Please try again.");
      setStep("form");
    }
  };

  if (step === "success") {
    const gur = section.variant === "gur";
    const orderNo = placed?.order?.orderNumber || placed?.order?.number || placed?.order?.id || "";
    return (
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
            <input type="tel" name="phone" placeholder={gur ? "মোবাইল নম্বর" : "Phone Number (11 digits)"} required
                onChange={(e) => setPhoneRaw(foldBanglaDigits(e.target.value).replace(/[^0-9]/g, '').slice(0, 11))}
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
            <textarea name="address" placeholder={gur ? "সম্পূর্ণ ঠিকানা" : "Full Delivery Address"} required rows={3}
              className={`${inputCls} resize-none`} />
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

          {!gur && (
          <div className="space-y-1.5">
            <p className="text-xs text-gray-500 font-medium">Coupon Code (Optional)</p>
            <input type="text" name="couponCode" placeholder={gur ? "কোড লিখুন" : "Enter code"}
              className="w-full px-4 py-3.5 rounded-xl border border-gray-300 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-200 outline-none transition-all text-sm bg-white" />
          </div>
          )}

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
              <p className="mt-2 text-xs opacity-60">Designed &amp; Engineered by Arc Labs Corporation</p>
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
          <h2 className="mt-4 text-3xl md:text-5xl font-extrabold leading-tight">{section.title}</h2>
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
      <section className="py-16 bg-[#f4eee3] text-[#462615] overflow-hidden">
        {section.title && <h2 className="text-3xl font-extrabold text-center mb-10 px-5">{section.title}</h2>}
        <div ref={trackRef} data-gur-album=""
          className="flex gap-4 overflow-x-auto snap-x snap-mandatory px-[12vw] pb-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {images.map((src: string, i: number) => (
            <button key={i} onClick={() => { setActive(i); setLightbox(true); }}
              aria-label={`ছবি ${i + 1}`}
              className="relative flex-none w-[76vw] max-w-[420px] aspect-[4/5] snap-center bg-[#fffdf6] p-2.5 pb-10 rounded-[3px] shadow-[0_14px_30px_-12px_rgba(88,43,19,.35)]"
              style={{ transform: `rotate(${i % 2 ? 1.2 : -1.2}deg)` }}>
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
          <h2 className="mt-2 text-3xl md:text-5xl font-extrabold text-center">{section.title}</h2>
          <div className="mt-12 grid items-center gap-8 md:grid-cols-2">
            {section.image ? (
              <span className="relative block aspect-[4/3] overflow-hidden rounded-[3px] bg-[#fffdf6] p-2 pb-6 shadow-[0_14px_30px_-12px_rgba(88,43,19,.35)] -rotate-1">
                <Image src={section.image} alt="" fill className="object-cover p-2 pb-6" sizes="(max-width: 768px) 100vw, 540px" />
              </span>
            ) : null}
            <figure className={`rounded-[3px] p-7 md:p-9 ${GUR.card}`}>
              <blockquote className="text-base md:text-lg leading-relaxed font-medium">“{q.text}”</blockquote>
              <figcaption className="mt-5 font-extrabold text-[#ab3819]">— {q.name}</figcaption>
              {items.slice(1).map((t: any, i: number) => (
                <div key={i} className="mt-6 border-t border-[#462615]/10 pt-5">
                  <blockquote className="leading-relaxed">“{t.text}”</blockquote>
                  <p className="mt-2 font-bold">— {t.name}</p>
                </div>
              ))}
            </figure>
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
    // এক বাক্সে পাঁচ স্বাদ: flavour wheel + tap a flavour to see it.
    const images: string[] = section.images || [];
    const active = points[Math.min(selected, points.length - 1)];
    return (
      <section className={`py-16 md:py-24 ${GUR.bg}`}>
        <div className="max-w-6xl mx-auto px-5">
          <h2 className="text-3xl md:text-5xl font-extrabold text-center">{section.title}</h2>
          {section.subtitle ? <p className="mt-3 text-center text-base md:text-lg font-bold text-[#495322]">{section.subtitle}</p> : null}
          <div className="mt-12 grid items-center gap-10 md:grid-cols-2">
            {section.image ? (
              <div className="relative mx-auto aspect-square w-72 md:w-96">
                <Image src={section.image} alt="" fill className="object-contain transition-transform duration-700" sizes="384px"
                  style={{ transform: `rotate(${selected * 72}deg)` }} />
              </div>
            ) : null}
            <div className={`rounded-[3px] p-6 md:p-8 ${GUR.card}`}>
              {images[selected] ? (
                <span className="relative block aspect-[4/3] overflow-hidden rounded-[3px]">
                  <Image src={images[selected]} alt={active.title || ""} fill className="object-cover" sizes="(max-width: 768px) 100vw, 480px" />
                </span>
              ) : null}
              <h3 className="mt-5 text-2xl md:text-3xl font-extrabold">{active.title}</h3>
              {active.text ? <p className="mt-2 text-base md:text-lg font-semibold opacity-90">{active.text}</p> : null}
            </div>
          </div>
          <div className="mt-10 text-center">
            <button onClick={scrollToCheckout} className={`inline-block px-8 py-3.5 text-lg ${GUR.cta}`}>পাঁচটাই নিন · ৳৯৯০</button>
          </div>
          <div className="mt-8 flex flex-wrap justify-center gap-3" role="group" aria-label={section.title}>
            {points.map((point: any, i: number) => (
              <button key={i} type="button" aria-pressed={i === selected} onClick={() => setSelected(i)}
                className={`rounded-full px-5 py-2.5 font-extrabold transition-all ${i === selected ? "bg-[#ab3819] text-[#fffdf6] shadow-[0_4px_0_#462615]" : "bg-[#fffdf6] shadow-[0_8px_20px_-10px_rgba(88,43,19,.35)]"}`}>
                {point.title}
              </button>
            ))}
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
}: {
  sections: any[];
  products?: any[];
  primaryColor?: string;
  landingSlug?: string;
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
    const sectionProps = { section, index: i, products, freeDelivery, landingSlug };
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
      <div className="fixed bottom-0 left-0 right-0 z-50 bg-[#fffdf6]/95 backdrop-blur border-t border-[#462615]/10 shadow-[0_-4px_16px_rgba(58,29,15,0.10)] text-[#462615]">
        <div className="flex items-center justify-between px-4 py-3 max-w-screen-xl mx-auto">
          <div>
            <p className="text-xs opacity-70">{count > 0 ? `${bn(count)}টি নির্বাচিত` : "ক্যাশ অন ডেলিভারি"}</p>
            {subtotal > 0 && <p className="text-lg font-extrabold">৳{bn(subtotal)}</p>}
          </div>
          <a href="#checkout"
            className="bg-[#fbd772] text-[#18328a] font-extrabold px-7 py-3 rounded-full text-sm shadow-[0_5px_0_#ab3819] active:translate-y-1 active:shadow-none transition-all">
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
