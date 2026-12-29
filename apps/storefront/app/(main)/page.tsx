import { Fragment, Suspense } from 'react';
import type { ProductCardData } from "@/lib/types";
import Hero from "@/components/Hero";
import CategoryList from "@/components/CategoryList";
import ProductSection from "@/components/ProductSection";
import ProductSectionSkeleton from "@/components/ProductSectionSkeleton";
import BrandSection from "@/components/BrandSection";
import ComboDeals from "@/components/ComboDeals";
import Testimonials from "@/components/Testimonials";
import { getStorefrontConfigServer } from "@/lib/api/storefront-config-server";
import { hasPlanFeature } from "@/lib/api/storefront-config";
import Link from "next/link";
import nextDynamic from "next/dynamic";
import { headers } from "next/headers";
import { resolveLiveTemplate } from "@/lib/design-templates/resolve";
// Essential variant chunk (JS+CSS) loads only for Essential websites.
const EssentialCategoryGrid = nextDynamic(() => import("@/components/design-templates/essential/EssentialCategoryGrid"));
import { getFeaturedProductsServer, getNewArrivalsServer, getPopularItemsServer, getBrandsServer, fetchProductCardsServer, getCategoriesServer } from "@/lib/api/products-server";
import { parseThemeDocument } from "@/lib/design-templates/builder-schema";
import { serverFetch } from "@/lib/api-server";
// Builder renderer chunk loads only for websites with a published
// document (or signed draft preview); Classic downloads none of it.
const SectionRenderer = nextDynamic(
  () => import("@/components/design-templates/builder/SectionRenderer"),
);

// Tenant-scoped render: the root layout forces dynamic (one pooled storefront
// process serves every host, and Next's Full Route Cache is keyed by path
// only). The section fetches below still use the Data Cache via serverFetch,
// tagged t:<tenantId>:products so revalidation stays per-tenant.

type SectionData = { title: string; products: ProductCardData[]; href: string } | null;

async function fetchSectionProducts(sec: any, config: any): Promise<SectionData> {
  try {
    let products: ProductCardData[] = [];
    let href = '/products';
    const limit = sec.limit || 4;
    if (sec.type === 'featured') {
      products = await getFeaturedProductsServer(limit);
    } else if (sec.type === 'new_arrivals') {
      products = await getNewArrivalsServer(limit);
      href = '/products?sort=newest';
    } else if (sec.type === 'popular') {
      products = await getPopularItemsServer(limit);
      href = '/products?sort=popularity';
    } else if (sec.type === 'category' && sec.categoryId) {
      const allCats = await getCategoriesServer();
      const cat = allCats.find((c: any) => c.id === sec.categoryId);
      href = cat?.slug ? `/products?category=${cat.slug}` : `/products?categoryId=${sec.categoryId}`;
      let sort: string | undefined;
      let order: string | undefined;
      if (sec.categorySort === 'new_arrivals') {
        sort = 'createdAt';
        order = 'desc';
      } else if (sec.categorySort === 'popular') {
        sort = 'popularity';
        order = 'desc';
      }
      const hideOos = config?.features?.hideOosFromArchive === true;
      const res = await fetchProductCardsServer({
        categoryId: sec.categoryId,
        isActive: true,
        perPage: limit,
        sort,
        order,
        hasStock: hideOos || undefined,
      });
      products = res.data;
    } else {
      // Unknown/misconfigured section type must not vanish silently.
      console.error(
        `Homepage section "${sec.title}" has unknown type "${sec.type}"` +
          (sec.type === 'category' ? ' (missing categoryId)' : ''),
      );
    }
    return { title: sec.title, products, href };
  } catch (e) {
    console.error(`Failed to fetch products for section ${sec.title}:`, e);
    return null;
  }
}

/** One homepage product section, streamed in behind its own Suspense boundary. */
async function HomeSection({ sec, config, prioritizeFirstCards = false, density }: { sec: any; config: any; prioritizeFirstCards?: boolean; density?: "comfortable" | "compact" }) {
  const data = await fetchSectionProducts(sec, config);
  if (!data) return null;
  return <ProductSection title={data.title} products={data.products} href={data.href} prioritizeFirstCards={prioritizeFirstCards} density={density} />;
}

async function HomeBrands() {
  const brands = await getBrandsServer().catch((err) => {
    console.error('Failed to fetch homepage brands:', err);
    return [] as any[];
  });
  return <BrandSection brands={brands} />;
}

/** Draft preview is never indexed (signed token, S3). */
export async function generateMetadata({ searchParams }: {
  searchParams: Promise<{ theme_preview?: string }>;
}) {
  const sp = await searchParams.catch(() => null);
  return sp?.theme_preview ? { robots: { index: false, follow: false } } : {};
}

export default async function HomePage({ searchParams }: {
  searchParams: Promise<{ theme_preview?: string }>;
}) {
  const headerTemplateId = (await headers().catch(() => null))?.get("x-template-id");
  const config = await getStorefrontConfigServer().catch((err) => {
    console.error('Homepage config fetch failed:', err);
    return null;
  });
  if (!config) {
    // Error is not empty: a config/backend failure gets an honest
    // retry state, never a blank main or a fake empty store.
    return (
      <section className="mx-auto max-w-xl px-4 py-20 text-center">
        <h1 className="text-2xl font-bold text-gray-900">We couldn&apos;t load this store</h1>
        <p className="mt-3 text-sm text-gray-500">Something went wrong on our side. Please try again in a moment.</p>
        <Link href="/" className="mt-6 inline-block rounded-[4px] bg-brand-blue px-6 py-3 text-sm font-bold text-white">Try again</Link>
      </section>
    );
  }
  // Builder S2/S3: published document composition, or the draft
  // behind a signed preview token (same renderer, noindex above).
  // Absent/invalid document falls through to the Classic path
  // below, unchanged.
  const previewToken = (await searchParams.catch(() => null))?.theme_preview;
  let themeDoc = parseThemeDocument(config.themeDocument);
  const template = resolveLiveTemplate(themeDoc ?? config.themeDocument, headerTemplateId);
  const isEssential = template.id === "essential";
  if (previewToken) {
    const websiteId = (await headers().catch(() => null))?.get("x-website-id");
    if (websiteId) {
      const draft = await serverFetch<{ document: unknown }>(
        `/websites/${websiteId}/theme-preview?token=${encodeURIComponent(previewToken)}`,
        { timeout: 10000 },
      ).catch(() => null);
      themeDoc = parseThemeDocument(draft?.document) ?? themeDoc;
    }
  }
  if (themeDoc) {
    return (
      <>
        <h1 className="sr-only">
          {config?.store?.name || 'EcoMate'}
          {config?.store?.tagline ? ` — ${config.store.tagline}` : ''}
        </h1>
        <SectionRenderer doc={themeDoc} config={config} />
      </>
    );
  }
  const defaultSections = [
    { id: '1', title: 'Featured Products', type: 'featured', limit: 4, enabled: true },
    { id: '2', title: 'New Arrivals', type: 'new_arrivals', limit: 4, enabled: true },
    { id: '3', title: 'Popular Items', type: 'popular', limit: 4, enabled: true },
  ];
  // Never blank main (Boss 2026-12-18, ZAMMAM prod): bootstrap seeds
  // homepage_sections='[]' and [] is truthy, so the old `||` fallback
  // never fired and every other block nulls on empty data. An empty or
  // all-disabled section list falls back to defaults; a configured
  // list with any enabled section is honoured exactly.
  const configured = Array.isArray(config?.homepageSections)
    ? config.homepageSections
    : null;
  const sections =
    configured && configured.some((sec: any) => sec?.enabled)
      ? configured
      : defaultSections;
  // Enabled sections are known synchronously from config. Pre-P2 the
  // Brand/Combo interleave position was computed over sections whose
  // FETCH succeeded; with streaming, position follows the enabled list
  // (a failed section renders nothing but no longer shifts Brand/Combo
  // down — the only behavioral delta, and only on a fetch-failure path).
  const enabledSections = sections.filter((sec: any) => sec.enabled);
  const hasHeroSlides = (config?.hero?.slides?.length ?? 0) > 0;
  // Empty-tenant homepage (ZAMMAM class): with no hero, no categories
  // and no products every section nulls and the main was blank. Probe
  // the catalog (cached card fetch) and render an honest setup state.
  const [probe, categories] = hasHeroSlides
    ? [null, null]
    : await Promise.all([
        fetchProductCardsServer({ isActive: true, perPage: 1 }).catch(() => null),
        getCategoriesServer().catch(() => []),
      ]);
  const isEmptyStore =
    !hasHeroSlides &&
    !config?.hero?.secondaryBanner &&
    probe !== null &&
    (probe.data?.length ?? 0) === 0 &&
    (categories?.length ?? 0) === 0;
  if (isEmptyStore) {
    const phone = config.store?.phone;
    const whatsapp = config.order?.whatsapp || config.social?.whatsapp;
    return (
      <section className="mx-auto max-w-xl px-4 py-20 text-center">
        <h1 className="text-2xl font-bold text-gray-900">{config.store.name}</h1>
        <p className="mt-3 text-sm leading-relaxed text-gray-500">
          This store is being set up — products are coming soon. Please check back shortly.
        </p>
        {(phone || whatsapp) && (
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            {phone && (
              <a href={`tel:${phone}`} className="rounded-[4px] bg-brand-blue px-6 py-3 text-sm font-bold text-white">Call {phone}</a>
            )}
            {whatsapp && (
              <a href={`https://wa.me/${String(whatsapp).replace(/[^0-9]/g, '')}`} target="_blank" rel="noreferrer" className="rounded-[4px] border border-gray-200 px-6 py-3 text-sm font-bold text-gray-700">WhatsApp</a>
            )}
          </div>
        )}
      </section>
    );
  }

  return (
    <>
      {/* Single h1 for the homepage (screen-reader only — zero visual change). */}
      <h1 className="sr-only">
        {config?.store?.name || 'EcoMate'}
        {config?.store?.tagline ? ` — ${config.store.tagline}` : ''}
      </h1>
      {isEssential ? (
        <EssentialCategoryGrid />
      ) : (
        <>
          <Hero
            slides={config?.hero?.slides || []}
            secondaryBanner={config?.hero?.secondaryBanner}
            secondaryBannerAlt={config?.hero?.secondaryBannerAlt}
            mediaMeta={config?._mediaMeta}
          />
          <CategoryList />
        </>
      )}

      {enabledSections.map((sec: any, idx: number) => (
        <Fragment key={sec.title + idx}>
          <Suspense fallback={<ProductSectionSkeleton cards={sec.limit || 4} />}>
            {/* Card-image priority only when this first section is the
                LCP zone — i.e. the hero above it has no slides. With a
                hero present, its image owns the priority budget. */}
            <HomeSection
              sec={sec}
              config={config}
              prioritizeFirstCards={idx === 0 && !hasHeroSlides}
              density={template.tokens.density}
            />
          </Suspense>
          {idx === 0 && (
            <Suspense fallback={null}>
              <HomeBrands />
            </Suspense>
          )}
          {idx === 1 && <ComboDeals />}
        </Fragment>
      ))}

      {enabledSections.length < 1 && (
        <Suspense fallback={null}>
          <HomeBrands />
        </Suspense>
      )}
      {enabledSections.length < 2 && <ComboDeals />}

      {config.features?.showReviews !== false &&
        hasPlanFeature(config, 'storefront_reviews') && (
          <Suspense fallback={null}>
            <Testimonials />
          </Suspense>
        )}
    </>
  );
}
