/**
 * Builder composition renderer (S2/S5): one engine, document =
 * data. Classic variants render the existing engine components
 * (zero visual change); non-Classic variants are dynamic-imported
 * so only used variants ship JS/CSS. Unknown/invalid sections
 * render nothing here — the document was already validated by
 * Rust on publish and re-validated by parseThemeDocument.
 *
 * Used for the EcoMate Website home (theme doc), landing
 * compositions with an order-form slot (same registry, S5), and
 * page documents (A2): product/category/cart compositions wrap
 * the engine core, which renders through the engine main
 * section slot — logic stays the engine's, order/presence of
 * composable sections is the document's.
 */
import { Fragment, Suspense, type ReactNode } from "react";
import nextDynamic from "next/dynamic";
import Hero from "@/components/Hero";
import CategoryList from "@/components/CategoryList";
import ProductSection from "@/components/ProductSection";
import ProductSectionSkeleton from "@/components/ProductSectionSkeleton";
import BrandSection from "@/components/BrandSection";
import ComboDeals from "@/components/ComboDeals";
import Testimonials from "@/components/Testimonials";
import {
  getFeaturedProductsServer, getNewArrivalsServer, getPopularItemsServer,
  getBrandsServer, fetchProductCardsServer, getCategoriesServer,
  getProductBySlugServer,
} from "@/lib/api/products-server";
import { toCardProduct } from "@/lib/api/products";
import { hasPlanFeature } from "@/lib/api/storefront-config";
import {
  enabledSections, type PageId, type ThemeDocument, type ThemeSection,
} from "@/lib/design-templates/builder-schema";

// Variant chunk: only downloaded when a published/preview
// document actually uses a non-Classic variant.
const Variants = nextDynamic(() => import("./Variants"));
const EssentialCategoryGrid = nextDynamic(
  () => import("@/components/design-templates/essential/EssentialCategoryGrid"),
);
const FoodRecent = nextDynamic(() => import("./FoodRecent"));

async function railProducts(section: ThemeSection, config: any) {
  const s = section.settings as Record<string, any>;
  const limit = Math.min(Math.max(Number(s.limit) || 4, 1), 24);
  try {
    if (s.source === "new_arrivals") return await getNewArrivalsServer(limit);
    if (s.source === "popular") return await getPopularItemsServer(limit);
    if (s.source === "manual") {
      // Merchant-curated rail in exact slug order (Space BEST
      // SELLERS is a curated TOP list; popularity sort cannot
      // reproduce a curated order). Missing/inactive slugs drop.
      const slugs = String(s.productSlugs || "")
        .split(",").map((x: string) => x.trim()).filter(Boolean).slice(0, limit);
      const found = await Promise.all(slugs.map((slug: string) =>
        getProductBySlugServer(slug).catch(() => null)));
      return found.filter(Boolean).map((p: any) => toCardProduct(p));
    }
    if (s.source === "featured") {
      const res = await fetchProductCardsServer({
        isActive: true, isFeatured: true, perPage: limit,
        sort: "createdAt", order: "asc",
        hasStock: config?.features?.hideOosFromArchive === true || undefined,
      });
      return res.data;
    }
    if (s.source === "category") {
      // Preset category rails carry a slug (tenant category ids
      // are unknowable in a template preset); resolve slug -> id
      // from real tenant categories. Unresolved = hidden, never
      // a featured-products substitute under a category heading.
      let categoryId = s.categoryId;
      if (!categoryId && s.categorySlug) {
        const cats = await getCategoriesServer().catch(() => []);
        categoryId = (cats as any[]).find((c) => c?.slug === s.categorySlug)?.id;
      }
      if (!categoryId) return [];
      const res = await fetchProductCardsServer({
        categoryId, isActive: true, perPage: limit,
        // Space category rail = catalogue order (oldest first);
        // backend default is newest first, which reversed rails.
        sort: "createdAt", order: "asc",
        hasStock: config?.features?.hideOosFromArchive === true || undefined,
      });
      return res.data;
    }
    return await getFeaturedProductsServer(limit);
  } catch (e) {
    console.error(`Builder rail "${section.id}" fetch failed:`, e);
    return [];
  }
}

async function Rail({ section, config, cardVariant, density, demoGhost, templateId }: {
  section: ThemeSection; config: any; cardVariant?: string;
  density: "comfortable" | "compact";
  demoGhost?: boolean; templateId?: string;
}) {
  const products = await railProducts(section, config);
  const s = section.settings as Record<string, any>;
  // Classic grid = the existing engine section, byte-identical.
  if (section.variant === "grid" && (!cardVariant || cardVariant === "fashion-large")) {
    return (
      <ProductSection title={s.heading || "Products"} products={products}
        href="/products" density={density} />
    );
  }
  const { ProductRailVariant } = await import("./Variants");
  return <ProductRailVariant section={section} products={products} cardVariant={cardVariant} demoGhost={demoGhost} templateId={templateId} />;
}

async function Brands() {
  const brands = await getBrandsServer().catch(() => []);
  return <BrandSection brands={brands} />;
}

export default function SectionRenderer({
  doc, config, orderForm, page = "home", engineMain, demoGhost,
}: {
  doc: ThemeDocument;
  config: any;
  /** A5: true ONLY behind a verified signed preview token. */
  demoGhost?: boolean;
  /** Landing S5: engine COD order form slot (never document code). */
  orderForm?: ReactNode;
  /** Page composition to render (A2 page documents). */
  page?: PageId;
  /** Engine core for sub-pages (PDP/archive/cart), rendered at
   *  the engine main section's position in the composition. */
  engineMain?: ReactNode;
}) {
  const density = doc.tokens?.density === "compact" ? "compact" : "comfortable";
  const cardVariant = doc.productCard?.variant;
  const sections = enabledSections(doc, page);
  return (
    <>
      {sections.map((section) => {
        const key = section.id;
        switch (section.type) {
          case "hero":
            return section.variant === "slideshow" ? (
              <Hero key={key} slides={config?.hero?.slides || []}
                secondaryBanner={config?.hero?.secondaryBanner}
                secondaryBannerAlt={config?.hero?.secondaryBannerAlt}
                mediaMeta={config?._mediaMeta} />
            ) : (
              <Variants key={key} section={section} config={config} demoGhost={demoGhost} templateId={doc.templateId} />
            );
          case "category":
            if (section.variant === "image-row") return <CategoryList key={key} />;
            if (section.variant === "grid-icons") return <EssentialCategoryGrid key={key} />;
            return <Variants key={key} section={section} config={config} demoGhost={demoGhost} templateId={doc.templateId} />;
          case "product-rail":
            return (
              <Suspense key={key} fallback={
                <ProductSectionSkeleton cards={Number((section.settings as any).limit) || 4} />
              }>
                <Rail section={section} config={config}
                  cardVariant={cardVariant} density={density}
                  demoGhost={demoGhost} templateId={doc.templateId} />
              </Suspense>
            );
          case "brand-row":
            return (
              <Suspense key={key} fallback={null}><Brands /></Suspense>
            );
          case "combo-deals":
            return <ComboDeals key={key} />;
          case "testimonials":
            return config?.features?.showReviews !== false
              && hasPlanFeature(config, "storefront_reviews") ? (
                <Suspense key={key} fallback={null}><Testimonials /></Suspense>
              ) : null;
          case "order-form":
            // Engine slot only; absent slot = hidden (config truth).
            return orderForm ? <Fragment key={key}>{orderForm}</Fragment> : null;
          case "product-main":
          case "category-main":
          case "cart-main":
            // Engine core slot; absent slot = page renders its
            // core outside the composition (never duplicated).
            return engineMain ? <Fragment key={key}>{engineMain}</Fragment> : null;
          case "banner":
          case "faq":
          case "rich-text":
            return <Variants key={key} section={section} config={config} demoGhost={demoGhost} templateId={doc.templateId} />;
          default:
            // newsletter (no subscribe endpoint yet) and anything
            // unknown: hidden, never a fake form. Logged so the
            // gap is visible, not silent.
            console.error(`Builder section "${section.id}" type "${section.type}" has no renderer yet`);
            return null;
        }
      })}
      {/* Space home ends with RECENTLY VIEWED (only when the
          shopper has viewed products; FoodRecent hides itself
          otherwise). */}
      {doc.templateId === "food" && page === "home" ? <FoodRecent /> : null}
    </>
  );
}

/**
 * Page-document renderer (A2): renders the page composition
 * around the engine core. No document, or a composition with
 * only the engine main section, renders the core exactly as
 * today (zero visual change proof for Classic).
 */
export function PageSectionRenderer({
  doc, config, page, children,
}: {
  doc: ThemeDocument | null;
  config: any;
  page: Exclude<PageId, "home">;
  children: ReactNode;
}) {
  if (!doc) return <>{children}</>;
  const sections = enabledSections(doc, page);
  const onlyEngine = sections.length === 1 && sections[0].type === `${page}-main`;
  if (onlyEngine) return <>{children}</>;
  return (
    <SectionRenderer doc={doc} config={config} page={page} engineMain={children} />
  );
}
