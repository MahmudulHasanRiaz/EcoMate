"use client";
/** Food PDP — exact Space productHTML DOM (gallery mobile
 * track + desktop first/rest, title/price/desc, quantity,
 * size buttons, Add/COD/call/WhatsApp, delivery timeline,
 * tabs card, reels, more products, recently viewed) with
 * verbatim food-space.css. All data is engine product/config
 * truth: images from Product.images, variants/prices/stock
 * from the product, phone/WhatsApp from store config, cart
 * and checkout are the engine's. Tabs come from product
 * description/detail data, falling back to Space's generated
 * বিবরণ + Options. Reels render only when the product has a
 * configured videoUrl (no hardcoded business media). */
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCart } from "@/context/CartContext";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import ProductCard from "@/components/ProductCard";
import FoodRecent from "../builder/FoodRecent";
import "../builder/food-space.css";
import { openCheckoutPopup } from "@/lib/design-templates/checkout-style";

const Circled = ({ word }: { word: string }) => (
  <span className="circled">{word}
    <svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
      <ellipse cx="50" cy="20" rx="48" ry="17" fill="none" stroke="#FBBB14" strokeWidth="3" vectorEffect="non-scaling-stroke" transform="rotate(-2 50 20)" />
    </svg>
  </span>
);
const bnNum = (n: number) => String(n).replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)]);

export default function FoodPdp({ product, related }: { product: any; related: any[] }) {
  const router = useRouter();
  const { addToCart } = useCart();
  const { config } = useStorefrontConfig();
  const sym = config.currency?.symbol || "৳";
  const images: string[] = (product.images?.length ? product.images : [product.image]).filter(Boolean);
  const variants: any[] = product.variants || [];
  const sizeLabel = (v: any) =>
    v?.attributeValues?.map((av: any) => av.attributeValue?.value).filter(Boolean).join(" / ")
    || v?.sku || "Default";
  const sizes = variants.length
    ? variants.map((v) => ({ id: v.id, size: sizeLabel(v), price: v.price, stock: v.stock }))
    : [{ id: undefined, size: "Default", price: product.price, stock: product.stock }];
  const minQty = product.slug === "date-palm-patali-gur" ? 2 : 1;
  const [variantIdx, setVariantIdx] = useState(0);
  const [qty, setQty] = useState(minQty);
  const [img, setImg] = useState(0);
  const [tabIdx, setTabIdx] = useState(0);
  const [displayPrice, setDisplayPrice] = useState(sizes[0]?.price ?? product.price);
  const touchX = useRef<number | null>(null);
  const variant = sizes[variantIdx] || sizes[0];
  const price = variant?.price ?? product.price;
  const cmp = product.originalPrice && product.originalPrice > price ? product.originalPrice : undefined;
  const unavailable = product.availabilityMode === "ALWAYS_OUT_OF_STOCK"
    || (variant?.stock != null && variant.stock <= 0)
    || (!variants.length && product.stock != null && product.stock <= 0
      && product.availabilityMode !== "ALWAYS_IN_STOCK");

  // Space pdVariant price count: 380ms easeOutCubic.
  useEffect(() => {
    const from = displayPrice;
    const to = price;
    if (from === to) return;
    let raf = 0;
    let t0: number | null = null;
    const step = (ts: number) => {
      if (!t0) t0 = ts;
      const k = Math.min(1, (ts - t0) / 380);
      const e = 1 - Math.pow(1 - k, 3);
      setDisplayPrice(Math.round(from + (to - from) * e));
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [price]);

  const desc = String(product.description || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  const sections = product.descriptionSections || {};
  const tabs: { label: string; body: string[]; details: string[] }[] = [];
  if (desc) tabs.push({ label: "বিবরণ", body: [desc], details: [] });
  if (Array.isArray(sections.benefits) && sections.benefits.length) {
    tabs.push({ label: "উপকারিতা", body: [], details: sections.benefits });
  }
  if (sections.specifications) {
    const spec = String(sections.specifications).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    if (spec) tabs.push({ label: "বিস্তারিত", body: [spec], details: [] });
  }
  if (Array.isArray(product.detailRows) && product.detailRows.length) {
    tabs.push({
      label: "তথ্য", body: [],
      details: product.detailRows.map((r: any) => `${r.label}: ${r.value}`),
    });
  }
  if (!tabs.length) tabs.push({ label: "বিবরণ", body: [], details: [] });
  tabs.push({ label: "Options", body: [], details: sizes.map((s) => s.size) });
  const tab = tabs[Math.min(tabIdx, tabs.length - 1)];

  const fmt = (x: Date) => x.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const now = new Date();
  const d1 = new Date(now.getTime() + 864e5);
  const d2 = new Date(now.getTime() + 2 * 864e5);
  const phone = (config.store?.phone || config.order?.callNumber || "").replace(/[^0-9+]/g, "");
  const wa = (config.social?.whatsapp || config.order?.whatsapp || "").replace(/[^0-9]/g, "");

  const add = (cod: boolean) => {
    addToCart({
      id: product.id,
      name: product.name,
      price,
      originalPrice: product.originalPrice,
      image: images[0],
      quantity: qty,
      slug: product.slug,
      category: product.category,
      variantId: variant?.id,
      variantLabel: variants.length ? variant.size : undefined,
      stock: variant?.stock,
      availabilityMode: product.availabilityMode,
    }, true);
    if (cod) {
      if (!openCheckoutPopup(config.themeDocument)) router.push("/checkout");
    } else {
      window.dispatchEvent(new CustomEvent("food-added-to-cart", {
        detail: { name: product.name, size: variants.length ? variant.size : "", image: images[0] || "" },
      }));
    }
  };

  return (
    <div className="food-space">
      <div className="pd">
        <div className="pd-gallery">
          <div className="pd-gal-m" id="pdGalM"
            onTouchStart={(e) => { touchX.current = e.touches[0].clientX; }}
            onTouchEnd={(e) => {
              if (touchX.current === null) return;
              const dx = e.changedTouches[0].clientX - touchX.current;
              touchX.current = null;
              if (dx < -40) setImg((i) => Math.min(images.length - 1, i + 1));
              else if (dx > 40) setImg((i) => Math.max(0, i - 1));
            }}>
            <div className="pd-track" id="pdTrack" style={{ transform: `translateX(-${img * 100}%)` }}>
              {images.map((src, i) => (
                <div key={src + i} className={`pd-slide${i === img ? " on" : ""}`}>
                  <img src={src} alt={product.name} draggable={false}
                    {...(i === 0 ? { fetchPriority: "high" as const } : { loading: "lazy" as const })} />
                </div>
              ))}
            </div>
            {images.length > 1 && (
              <div className="pd-thumbs-v">
                {images.map((src, i) => (
                  <button key={src + i} type="button" className={i === img ? "on" : ""}
                    aria-label={`ছবি ${i + 1}`} onClick={() => setImg(i)}>
                    <img src={src} alt="" loading="lazy" />
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="pd-gal-d">
            {images[0] ? <div className="first"><img src={images[0]} alt={product.name} fetchPriority="high" /></div> : null}
            {images.length > 1 && (
              <div className="rest">
                {images.slice(1).map((src, i) => (
                  <div key={src + i}><img src={src} alt={product.name} loading="lazy" /></div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="pd-right"><div className="pd-inner">
          <div className="pd-title-block">
            <h1>{product.name}</h1>
            <div className="pd-price">
              <span className="now" id="pdPrice">{sym}{displayPrice.toLocaleString("en-US")}</span>
              {cmp ? <span className="was">{sym}{cmp.toLocaleString("en-US")}</span> : null}
              <span className="rule"></span>
            </div>
            {desc ? <p className="pd-desc">{desc}</p> : null}
          </div>

          <div className="pd-block">
            <span className="pd-lab">Quantity</span>
            <div className="qty" id="pdQtyBox">
              <button type="button" disabled={qty <= minQty} aria-label="কমান"
                onClick={() => setQty((q) => Math.max(minQty, q - 1))}>−</button>
              <span className="n">{qty}</span>
              <button type="button" disabled={qty >= 10} aria-label="বাড়ান"
                onClick={() => setQty((q) => Math.min(10, q + 1))}>+</button>
            </div>
          </div>

          <div className="pd-block">
            <span className="pd-lab">Select Size</span>
            <div className={`sizes${sizes.length === 1 ? " single" : ""}`} id="pdSizes">
              {sizes.map((s, i) => (
                <button key={(s.id || s.size) + i} type="button"
                  className={`size-btn ${i === variantIdx ? "on" : ""}`}
                  onClick={() => setVariantIdx(i)}>
                  <span className="s">{s.size}</span>
                  <span className="p">{sym}{s.price.toLocaleString("en-US")}</span>
                </button>
              ))}
            </div>
          </div>

          {unavailable ? <div className="unavail">Unavailable</div> : null}

          <div className="pd-actions">
            <div className="row">
              <button type="button" className="btn-cart" disabled={unavailable} onClick={() => add(false)}>Add to Cart</button>
              <button type="button" className="btn-cod" disabled={unavailable} onClick={() => add(true)}>ক্যাশ অন ডেলিভারিতে অর্ডার করুন।</button>
            </div>
            {(phone || wa) && (
              <>
                <div className="or-row">অথবা</div>
                <div className="pd-call">
                  {phone ? (
                    <a className="btn-call" href={`tel:${phone}`}>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"><path d="M5 4h4l2 5-2.5 1.5a12 12 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2" /></svg>
                      {" "}ফোনে অর্ডার
                    </a>
                  ) : null}
                  {wa ? (
                    <a className="btn-wa" target="_blank" rel="noopener noreferrer"
                      href={`https://wa.me/${wa}?text=${encodeURIComponent(`Hello, I'd like to order: ${product.name}${variants.length ? ` (${variant.size})` : ""}`)}`}>
                      হোয়াটসএপ-এ অর্ডার
                    </a>
                  ) : null}
                </div>
              </>
            )}
          </div>

          <div className="timeline-card"><div className="timeline-in">
            <div className="tl-step">
              <span className="ic"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"><path d="M5.5 8h13l-1 12.5H6.5L5.5 8Z" /><path d="M9 10.5V6a3 3 0 0 1 6 0v4.5" strokeLinecap="round" /></svg></span>
              <div className="d">{fmt(now)}</div><div className="l">অর্ডার গ্রহণ</div>
            </div>
            <div className="tl-step">
              <span className="ic"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="5" y="4" width="14" height="17" rx="2" /><path d="M9 4a3 3 0 0 1 6 0M9 12l2 2 4-4" /></svg></span>
              <div className="d">{fmt(d1)}</div><div className="l">প্রসেসিং</div>
            </div>
            <div className="tl-step">
              <span className="ic"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M2 6h13v11H2zM15 10h4l3 3v4h-7" /><circle cx="6.5" cy="18.5" r="1.8" /><circle cx="17.5" cy="18.5" r="1.8" /></svg></span>
              <div className="d">{fmt(d2)}</div><div className="l">ডেলিভারি</div>
            </div>
          </div></div>

          <div className="tabs-card">
            <div className="tabs-head"><span className="a">বিস্তারিত</span><Circled word="বৈশিষ্ট্য" /></div>
            <div className="tabs no-scrollbar" role="tablist">
              {tabs.map((t, i) => (
                <button key={t.label + i} type="button" role="tab"
                  className={i === tabIdx ? "on" : ""} onClick={() => setTabIdx(i)}>{t.label}</button>
              ))}
            </div>
            <div className="tab-body" key={tabIdx}>
              {tab.body.map((par, i) => <p key={i}>{par}</p>)}
              {tab.details.length ? (
                <ul className="tab-details">
                  {tab.details.map((det, i) => (
                    <li key={i}><span className="num">{bnNum(i + 1)}.</span><span>{det}</span></li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>

          {product.videoUrl ? (
            <div className="reels-sec"><div className="reels-in">
              <div className="reels-head"><h2>আমরা ও আমাদের <Circled word="সত্যতা" /></h2></div>
              <div className="reels no-scrollbar" id="reels">
                <div className="reel on"><div className="vid">
                  <video src={product.videoUrl} muted loop playsInline preload="metadata" controls />
                </div></div>
              </div>
            </div></div>
          ) : null}
        </div></div>
      </div>

      {related.length ? (
        <section className="more-sec"><div className="wrap">
          <div className="more-head reveal">
            <h2>আমাদের <Circled word="আরও কিছু পণ্য" /></h2>
            <Link className="discover" href="/products">Discover More</Link>
          </div>
          <div className="food-grid">
            {related.slice(0, 8).map((p, i) => (
              <ProductCard key={p.id} product={p} index={i} priority={false} variant="food" />
            ))}
          </div>
        </div></section>
      ) : null}
      <FoodRecent excludeSlug={product.slug} />
    </div>
  );
}
