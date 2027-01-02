/**
 * Builder section variants (S2): hero / category / product-rail /
 * banner / faq / rich-text looks beyond Classic. Server
 * components only — zero client JS; interactive leaves stay in
 * the engine components (HeroSlideshow, HeaderSearch, cards).
 * This file is reached only through the builder renderer chunk,
 * so Classic pages download none of it. Empty data = hidden.
 */
import Image from "next/image";
import Link from "next/link";
import ProductCard from "@/components/ProductCard";
import { getCategoriesServer } from "@/lib/api/products-server";
import type { ThemeSection } from "@/lib/design-templates/builder-schema";
import styles from "./builder.module.css";
import food from "./food.module.css";
import "./food-space.css";
import FoodHero from "./FoodHero";
import { demoContentFor } from "@/lib/design-templates/demo-content";
import { sortFoodCats } from "@/lib/design-templates/food-cats";

type Settings = Record<string, any>;

/** Food template defaults (theme-schema food preset). Older
 *  published Food documents carry empty section settings, which
 *  rendered no hero and a heading-less category row on staging;
 *  merchant-set values always win over these defaults. */
const FOOD_HERO_HEADING = "খেজুরের\nখাঁটি গুড়";
const FOOD_HERO_SUB = "শীতের ভোরের রস, মাটির চুলায় জ্বাল।";
const FOOD_CATEGORIES_HEADING = "আমাদের ক্যাটাগরিসমূহ";
/** Pre-preset documents stored plain English rail headings. */
const FOOD_RAIL_HEADINGS: Record<string, string> = {
  "Best Sellers": "BEST SELLERS-সবচেয়ে জনপ্রিয়",
  "BEST SELLERS-সবচেয়ে জনপ্রিয়": "BEST SELLERS-সবচেয়ে জনপ্রিয়",
  "Newly Added": "NEWLY ADDED-আমাদের নতুন পণ্য",
  Featured: "FEATURED-বিশেষ সংগ্রহ",
};
/** Known pre-Space preset defaults stored in older published
 *  Food documents heal to the current preset; any other
 *  merchant text wins unchanged. */
const FOOD_STALE_HEADINGS: Record<string, string> = {
  "খাঁটি খাবার, সরাসরি আপনার ঘরে": FOOD_HERO_HEADING,
};
const FOOD_STALE_SUBS: Record<string, string> = {
  "ভেজালমুক্ত ও নিরাপদ খাবার প্রতিটি ঘরে পৌঁছে দেওয়াই আমাদের লক্ষ্য।": FOOD_HERO_SUB,
  "ভেজালমুক্ত ও নিরাপদ খাবার প্রতিটি ঘরে পৌঁছে দেওয়াই আমাদের লক্ষ্য। ক্যাশ অন ডেলিভারিতে সারাদেশে অর্ডার করুন।": FOOD_HERO_SUB,
};
export function foodHeroHeading(heading?: string): string {
  if (!heading) return FOOD_HERO_HEADING;
  return FOOD_STALE_HEADINGS[heading.trim()] || heading;
}
export function foodHeroSub(sub?: string): string {
  if (!sub) return FOOD_HERO_SUB;
  return FOOD_STALE_SUBS[sub.trim()] || sub;
}
export function foodRailHeading(heading?: string): string | undefined {
  if (!heading) return heading;
  return FOOD_RAIL_HEADINGS[heading.trim()] || heading;
}

/** Reference sec-head: "BEST SELLERS-সবচেয়ে জনপ্রিয়" — English
 *  plain, dash, Bangla italic on amber highlight; a heading with
 *  no dash renders whole on the highlight (category title). */
export function FoodTitle({ heading, plainDash }: { heading: string; plainDash?: boolean }) {
  const idx = heading.indexOf("-");
  if (idx <= 0) return <span className="hl">{heading}</span>;
  return (
    <>
      <span>{heading.slice(0, idx)}</span>
      {/* Space secHead dash is .dash (hidden mobile); category
          rail title dash is a plain text node. */}
      {plainDash ? "-" : <span className="dash" aria-hidden="true">-</span>}
      <span className="bn"><span className="hl">{heading.slice(idx + 1)}</span></span>
    </>
  );
}

export function HeroVariant({ section, config, demoGhost, templateId }: { section: ThemeSection; config: any; demoGhost?: boolean; templateId?: string }) {
  const s = section.settings as Settings;
  if (section.variant === "timeline") {
    const real = config?.hero?.slides || [];
    // A5 ghost: signed preview only, real slides always win.
    const demo = demoGhost && !real.length ? demoContentFor(templateId) : null;
    const staleHero = !!s.heading && !!FOOD_STALE_HEADINGS[String(s.heading).trim()];
    return <FoodHero slides={demo ? demo.slides : real}
      heading={foodHeroHeading(s.heading)}
      subheading={foodHeroSub(s.subheading)}
      demoBadge={demo?.badge}
      ctaLabel={staleHero ? "অর্ডার করুন" : s.ctaLabel || "অর্ডার করুন"}
      ctaHref={staleHero || !s.ctaHref || s.ctaHref === "/products?category=jaggery" ? "/category/jaggery" : s.ctaHref} />;
  }
  const slide = config?.hero?.slides?.[0];
  const image = (s.imageRef as string) || slide?.image || "";
  const heading = (s.heading as string) || config?.store?.tagline || config?.store?.name || "";
  if (!heading && !image) return null;
  const cta = s.ctaLabel && s.ctaHref ? (
    <Link href={s.ctaHref} className={styles.cta}>{s.ctaLabel}</Link>
  ) : null;

  if (section.variant === "banner-strip") {
    return (
      <section className={styles.section}>
        <div className={styles.wrap}>
          <div className={styles.bannerStrip}>
            <strong>{heading}</strong>
            {cta}
          </div>
        </div>
      </section>
    );
  }
  if (section.variant === "search-hero") {
    // Native GET form to the engine search route: no client JS.
    return (
      <section className={`${styles.section} ${styles.searchHero}`}>
        <h2 className={styles.heroTitle}>{heading}</h2>
        {s.subheading ? <p className={styles.heroSub}>{s.subheading}</p> : null}
        <form action="/products" method="get" className={styles.searchForm} role="search">
          <input name="search" type="search" className={styles.searchInput}
            placeholder="Search products" aria-label="Search products" />
          <button type="submit" className={styles.cta} style={{ marginTop: 0 }}>Search</button>
        </form>
      </section>
    );
  }
  // split (default for this file)
  return (
    <section className={styles.section}>
      <div className={`${styles.wrap} ${styles.heroSplit}`}>
        <div>
          <h2 className={styles.heroTitle}>{heading}</h2>
          {s.subheading ? <p className={styles.heroSub}>{s.subheading}</p> : null}
          {cta}
        </div>
        {image ? (
          <div className={styles.heroImg}>
            <Image src={image} alt={slide?.alt || ""} fill sizes="(max-width: 768px) 100vw, 50vw" priority />
          </div>
        ) : null}
      </div>
    </section>
  );
}

export async function CategoryVariant({ section, demoGhost, templateId }: { section: ThemeSection; demoGhost?: boolean; templateId?: string }) {
  const s = section.settings as Settings;
  const categories = await getCategoriesServer().catch(() => []);
  const visible = sortFoodCats((categories as any[])
    // The system bucket is not a shopper category; the reference
    // row shows real categories only.
    .filter((c) => c?.slug && c?.name && c.slug !== "uncategorized"
      && String(c.name).trim().toLowerCase() !== "uncategorized"))
    // Stale preset stored limit 12; Space row is 8.
    .slice(0, Math.min(Number(s.limit) === 12 ? 8 : Number(s.limit) || 8, 24));
  if (!visible.length && demoGhost && section.variant === "snap-row") {
    // A5 ghost in exact Space DOM (labelled, non-interactive).
    const demo = demoContentFor(templateId);
    return (
      <div className="food-space"><section className="blk cat-sec" aria-label="Categories"><div className="wrap">
        <div style={{ textAlign: "center" }}><h2 className="sec-title"><span className="bn" style={{ display: "inline", margin: 0 }}><span className="hl go">{FOOD_CATEGORIES_HEADING}</span></span></h2><span className={food.ghostBadge}>{demo.badge}</span></div>
        <div className="cat-row no-scrollbar" id="catRow" aria-hidden="true">
          {demo.categories.map((c) => {
            const label = c.name.startsWith("Functional Food") ? "Functional-ফুড" : c.name;
            const parts = label.split("-");
            return (
              <span key={c.name} className="cat-item">
                <span className="im">{c.image ? <Image src={c.image} alt={label} fill sizes="112px" /> : null}</span>
                <span className="lab"><span className="en">{parts[0]}</span>{parts.length > 1 ? <><span className="hy">-</span><span className="bn">{parts.slice(1).join("-")}</span></> : null}</span>
              </span>
            );
          })}
        </div>
      </div></section></div>
    );
  }
  if (!visible.length) return null;
  if (section.variant === "snap-row") {
    return (
      <div className="food-space"><section className="blk cat-sec" aria-label="Categories"><div className="wrap">
        <div style={{ textAlign: "center" }}><h2 className="sec-title"><span className="bn" style={{ display: "inline", margin: 0 }}><span className="hl go">{!s.heading || s.heading === "ক্যাটাগরি থেকে বেছে নিন" ? FOOD_CATEGORIES_HEADING : s.heading}</span></span></h2></div>
        <div className="cat-row no-scrollbar" id="catRow">
          {visible.map((c: any) => {
            // Space home label override for functional-food;
            // nav/footer keep the full tenant label.
            const label = c.slug === "functional-food" ? "Functional-ফুড" : String(c.name);
            const parts = label.split("-");
            // Merchant category image wins; the template's own
            // Space category tile (shipped preset asset, not a
            // product image) fills only the known Food slugs.
            const tile = c.image || (["fresh-mango","homemade","functional-food","honey","oil-and-ghee","jaggery","semai","nuts-and-seeds"].includes(c.slug) ? `/templates/food/cat-${c.slug}.webp` : "");
            return (
              <Link key={c.id ?? c.slug} href={`/category/${c.slug}`} className="cat-item">
                <span className="im">{tile ? <Image src={tile} alt={label} fill sizes="112px" /> : <span aria-hidden="true" style={{ display: "flex", height: "100%", width: "100%", alignItems: "center", justifyContent: "center", background: "#fde68a", fontSize: 34, fontWeight: 700, color: "#92400e" }}>{String(c.name).trim().charAt(0)}</span>}</span>
                <span className="lab"><span className="en">{parts[0]}</span>{parts.length > 1 ? <><span className="hy">-</span><span className="bn">{parts.slice(1).join("-")}</span></> : null}</span>
              </Link>
            );
          })}
        </div>
      </div></section></div>
    );
  }
  return (
    <section className={styles.section} aria-label="Categories">
      <div className={styles.wrap}>
        {s.heading ? <h2 className={styles.heading}>{s.heading}</h2> : null}
        {section.variant === "mega-grid" ? (
          <div className={styles.megaGrid}>
            {visible.map((c: any) => (
              <Link key={c.id ?? c.slug} href={`/products?category=${c.slug}`} className={styles.megaCell}>
                {c.image ? <Image src={c.image} alt="" fill sizes="(max-width: 768px) 50vw, 25vw" /> : null}
                <span className={styles.megaName}>{c.name}</span>
              </Link>
            ))}
          </div>
        ) : (
          // chips-scroll
          <div className={styles.chips}>
            {visible.map((c: any) => (
              <Link key={c.id ?? c.slug} href={`/products?category=${c.slug}`} className={styles.chip}>
                {c.name}
              </Link>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

export function ProductRailVariant({
  section, products, cardVariant, demoGhost, templateId,
}: {
  section: ThemeSection;
  products: any[];
  cardVariant?: string;
  demoGhost?: boolean;
  templateId?: string;
}) {
  const s = section.settings as Settings;
  const kind = s.source === "category" ? "category"
    : s.source === "new_arrivals" || /newly/i.test(String(s.heading || "")) ? "newly" : "best";
  if (!products?.length && demoGhost && section.variant === "food-grid") {
    // A5 ghost cards in exact Space card DOM: labelled,
    // non-interactive, no fake links/cart.
    const demo = demoContentFor(templateId);
    const secCls = kind === "category" ? "blk catprod-sec" : kind === "newly" ? "blk" : "blk best-sec";
    return (
      <div className="food-space"><section className={secCls}><div className="wrap">
        <div className={`sec-head reveal inview${kind === "category" ? " gap24" : ""}`}>
          {foodRailHeading(s.heading) ? <h2 className={kind === "category" ? "catprod-title" : "sec-title"}><FoodTitle heading={foodRailHeading(s.heading)!} plainDash={kind === "category"} /></h2> : <span />}
          <span className={food.ghostBadge}>{demo.badge}</span>
        </div>
        <div className={`food-grid${kind === "best" ? " mt-best" : ""}`} aria-hidden="true">
          {demo.products.map((d, i) => (
            <article key={d.name} className="card inview" style={{ transitionDelay: `${i * 0.08}s` }}>
              <div style={{ display: "block", flex: 1 }}>
                <div className="ph" style={{ position: "relative" }}>
                  {d.image ? <Image src={d.image} alt={d.name} fill sizes="(max-width: 640px) 50vw, 25vw" /> : null}
                </div>
                <div className="meta">
                  <h3>{d.name}</h3>
                  <div className="price-row">
                    <span className="price">৳{d.price.toLocaleString("en-US")}</span>
                    {d.originalPrice > d.price ? <span className="compare">৳{d.originalPrice.toLocaleString("en-US")}</span> : null}
                    {d.originalPrice > d.price ? <span className="save">Save ৳{(d.originalPrice - d.price).toLocaleString("en-US")}</span> : null}
                  </div>
                </div>
              </div>
              <button type="button" className="add-btn" disabled>Add to Cart</button>
            </article>
          ))}
        </div>
      </div></section></div>
    );
  }
  if (!products?.length) return null;
  const layout =
    section.variant === "carousel" ? styles.carousel
    : section.variant === "list-compact" ? styles.list
    : section.variant === "featured-large" ? styles.featured
    : undefined;
  const columns = Math.min(Math.max(Number(s.columns) || 4, 2), 5);
  if (section.variant === "food-grid") {
    // Space rail kinds: best = blk best-sec + grid mt-best;
    // newly = blk + grid; category = blk catprod-sec +
    // sec-head gap24 + catprod-title + grid (food.js secHead).
    const secCls = kind === "category" ? "blk catprod-sec" : kind === "newly" ? "blk" : "blk best-sec";
    const viewHref = kind === "category" && s.categorySlug ? `/category/${s.categorySlug}` : "/products";
    return (
      <div className="food-space"><section className={secCls}><div className="wrap">
          <div className={`sec-head reveal${kind === "category" ? " gap24" : ""}`}>
            {foodRailHeading(s.heading) ? <h2 className={kind === "category" ? "catprod-title" : "sec-title"}><FoodTitle heading={foodRailHeading(s.heading)!} plainDash={kind === "category"} /></h2> : <span />}
            <Link href={viewHref} className="view-all">{kind === "newly" ? "See More" : "View All"}</Link>
          </div>
          <div className={`food-grid${kind === "best" ? " mt-best" : ""}`} data-card-variant={cardVariant || "food"}>
            {products.map((product, index) => (
              <ProductCard key={product.id} product={product} index={index}
                priority={false} variant={cardVariant || "food"} />
            ))}
          </div>
      </div></section></div>
    );
  }
  return (
    <section className={styles.section}>
      <div className={styles.wrap}>
        {s.heading ? <h2 className={styles.heading}>{s.heading}</h2> : null}
        <div
          className={layout}
          style={layout ? undefined : {
            display: "grid", gap: "1rem",
            gridTemplateColumns: `repeat(auto-fill, minmax(min(160px, 100%), 1fr))`,
            // columns setting caps the desktop track count via max width
            maxWidth: columns >= 5 ? undefined : `${columns * 20}rem`,
          }}
          data-card-variant={cardVariant || "fashion-large"}
        >
          {products.map((product, index) => (
            <ProductCard key={product.id} product={product} index={index}
              priority={false} variant={cardVariant} />
          ))}
        </div>
      </div>
    </section>
  );
}

export function BannerVariant({ section }: { section: ThemeSection }) {
  const s = section.settings as Settings;
  if (section.variant === "strip") {
    if (!s.heading) return null;
    const inner = <span>{s.heading}</span>;
    return (
      <section className={styles.section}>
        <div className={styles.wrap}>
          {s.href ? <Link href={s.href} className={styles.strip}>{inner}</Link>
            : <div className={styles.strip}>{inner}</div>}
        </div>
      </section>
    );
  }
  const staleBanner = section.variant === "full-bleed" && !s.imageRef
    && String(s.heading || "").trim() === "সরাসরি উৎস থেকে, মাঝখানে কেউ নেই";
  const blocks = section.variant === "split-2" && section.blocks?.length
    ? section.blocks.slice(0, 2)
    : staleBanner
      ? [{ heading: "PURE GHEE", subheading: "উন্নত মানের দুধ থেকে তৈরি, সমৃদ্ধ স্বাদ ও সুগন্ধের খাঁটি ঘি", imageRef: "/templates/food/banner-ghee-d.webp", imageRefMobile: "/templates/food/banner-ghee-m.webp", href: "/products/pure-ghee" }]
      : [{ heading: s.heading, subheading: s.subheading, imageRef: s.imageRef, imageRefMobile: s.imageRefMobile, href: s.href }];
  const visible = blocks.filter((b: any) => b?.imageRef || b?.heading);
  if (!visible.length) return null;
  if (section.variant === "full-bleed") {
    const b: any = visible[0];
    // Space banners: <picture> mobile/desktop sources, title
    // last word on inline-gradient .hl, shade .35 (ghee) /
    // .3 (black seed), ghee flush (no banner-sec padding),
    // black seed inside banner-sec. Template assets ship
    // -d/-m pairs; derive the mobile source from that naming.
    const imgD: string = b.imageRef || "";
    const imgM: string = b.imageRefMobile || (/-d\.(webp|png|jpe?g)$/.test(imgD) ? imgD.replace(/-d\./, "-m.") : "");
    const isBlackSeed = /blackseed|black-seed/i.test(imgD) || /BLACK SEED/i.test(String(b.heading || ""));
    const hlColor = isBlackSeed ? "#B8D8BA" : "#F4A261";
    // Stale published docs stored the banner heading without
    // its space; Space heading is "PURE GHEE".
    if (/^PUREGHEE$/i.test(String(b.heading || "").trim())) b.heading = "PURE GHEE";
    const words = String(b.heading || "").trim().split(/\s+/).filter(Boolean);
    // Space: PURE GHEE is highlighted whole; BLACK SEED MIX
    // highlights only MIX.
    const headNode = /PURE GHEE/i.test(String(b.heading || ""))
      ? <span className="hl" style={{ backgroundImage: `linear-gradient(${hlColor},${hlColor})` }}>{b.heading}</span>
      : words.length > 1
        ? <>{words.slice(0, -1).join(" ")} <span className="hl" style={{ backgroundImage: `linear-gradient(${hlColor},${hlColor})` }}>{words[words.length - 1]}</span></>
        : b.heading;
    const inner = (
      <div className="banner reveal">
        {imgD ? (
          <picture>
            {imgM && imgM !== imgD ? <source media="(max-width:767px)" srcSet={imgM} /> : null}
            <img src={imgD} alt="" loading="lazy" />
          </picture>
        ) : null}
        <div className="shade" style={isBlackSeed ? { background: "rgba(0,0,0,.3)" } : undefined}></div>
        <div className="txt">
          {b.heading ? <h2>{headNode}</h2> : null}
          {b.subheading ? <p>{b.subheading}</p> : null}
          {b.href ? <Link className="shop" href={b.href}>Shop Now</Link> : null}
        </div>
      </div>
    );
    return (
      <div className="food-space">
        {isBlackSeed
          ? <section className="banner-sec">{inner}</section>
          : <section style={{ background: "#f6f6f6" }}>{inner}</section>}
      </div>
    );
  }
  return (
    <section className={styles.section}>
      <div className={`${styles.wrap} ${section.variant === "split-2" ? styles.split2 : ""}`}>
        {visible.map((b: any, i: number) => {
          const body = (
            <>
              {b.imageRef ? (
                <Image src={b.imageRef} alt={b.heading || ""} fill
                  sizes="(max-width: 768px) 100vw, 50vw" />
              ) : null}
              {b.heading ? <span className={styles.megaName}>{b.heading}</span> : null}
            </>
          );
          return b.href ? (
            <Link key={i} href={b.href} className={styles.banner}>{body}</Link>
          ) : (
            <div key={i} className={styles.banner}>{body}</div>
          );
        })}
      </div>
    </section>
  );
}

/** A6 shared theme-block renderer: one block definition renders
 *  identically in every section that accepts it (faq-item inside
 *  faq AND rich-text; text/cta inside rich-text). Legacy untyped
 *  blocks render by inferred type. Unknown/empty = hidden. */
export function ThemeBlockView({ block, sectionType, listStyle }: {
  block: any; sectionType: string; listStyle?: boolean;
}) {
  const type = block?.type
    ?? (sectionType === "faq" ? "faq-item"
      : sectionType === "banner" ? "banner-tile" : undefined);
  switch (type) {
    case "faq-item":
      if (!block?.question || !block?.answer) return null;
      return listStyle ? (
        <div className={styles.faqItem}>
          <p className={styles.faqQ}>{block.question}</p>
          <p className={styles.faqA}>{block.answer}</p>
        </div>
      ) : (
        // Native details/summary accordion: zero client JS.
        <details className={styles.faqItem}>
          <summary className={styles.faqQ}>{block.question}</summary>
          <p className={styles.faqA}>{block.answer}</p>
        </details>
      );
    case "text-block":
      if (!block?.heading && !block?.body) return null;
      return (
        <div>
          {block.heading ? <h3 className={food.editorialTitle}>{block.heading}</h3> : null}
          {block.body ? <p className={food.editorialBody}>{block.body}</p> : null}
        </div>
      );
    case "cta-block":
      if (!block?.label || !block?.href) return null;
      return <Link href={block.href} className={styles.cta}>{block.label}</Link>;
    default:
      return null;
  }
}

export function FaqVariant({ section }: { section: ThemeSection }) {
  const s = section.settings as Settings;
  const blocks = (section.blocks ?? []).filter((b: any) => b?.question && b?.answer);
  if (!blocks.length) return null;
  return (
    <section className={food.foodSection}>
      <div className={food.foodWrap}>
        {s.heading ? <div className={food.foodHead}><h2 className={food.foodTitle}><FoodTitle heading={s.heading} /></h2></div> : null}
        {blocks.map((b: any, i: number) => (
          <ThemeBlockView key={i} block={b} sectionType="faq"
            listStyle={section.variant === "list"} />
        ))}
      </div>
    </section>
  );
}

export function RichTextVariant({ section }: { section: ThemeSection }) {
  const s = section.settings as Settings;
  const blocks = section.blocks ?? [];
  if (!s.heading && !s.body && !blocks.length) return null;
  return (
    <section className={food.editorial}>
      <div className={food.foodWrap}>
        <div className={food.editorialInner}>
          {s.heading ? <h2 className={food.editorialTitle}>{s.heading}</h2> : null}
          {s.body ? <p className={food.editorialBody}>{s.body}</p> : null}
          {blocks.map((b: any, i: number) => (
            <ThemeBlockView key={i} block={b} sectionType="rich-text" />
          ))}
        </div>
      </div>
    </section>
  );
}

/** Default export for next/dynamic: dispatch by section type. */
export default function VariantSection({ section, config, demoGhost, templateId }: { section: ThemeSection; config: any; demoGhost?: boolean; templateId?: string }) {
  switch (section.type) {
    case "hero": return <HeroVariant section={section} config={config} demoGhost={demoGhost} templateId={templateId} />;
    case "category": return <CategoryVariant section={section} demoGhost={demoGhost} templateId={templateId} />;
    case "banner": return <BannerVariant section={section} />;
    case "faq": return <FaqVariant section={section} />;
    case "rich-text": return <RichTextVariant section={section} />;
    default: return null;
  }
}
