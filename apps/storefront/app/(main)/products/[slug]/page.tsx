import type { Metadata } from "next";
import Link from "next/link";
import type { Product } from "@/lib/types";
import { fetchProductCardsServer, getBackendStatusServer, getProductBySlugServer, getRelatedProductsServer, getReviewsServer, getSizeChartPresenceServer } from "@/lib/api/products-server";
import { getStorefrontConfigServer } from "@/lib/api/storefront-config-server";
import { hasPlanFeature } from "@/lib/api/storefront-config";
import { toMetaDescription } from "@/lib/strip-html";
import { sanitizeProductHTML } from "@/lib/sanitize-product";
import { stringifyForScript } from "@/lib/safe-json";
import { publicMediaUrl, canonicalSiteUrl } from "@/lib/site-url";
import ProductDetailClient from "@/components/ProductDetailClient";
import nextDynamic from "next/dynamic";
import { resolveThemeDocument } from "@/lib/design-templates/theme-doc-server";
// Page-document composition (A2) loads only when a document
// adds sections around the engine PDP core.
const PageSectionRenderer = nextDynamic(() =>
  import("@/components/design-templates/builder/SectionRenderer")
    .then((m) => m.PageSectionRenderer),
);
const FoodPdp = nextDynamic(() =>
  import("@/components/design-templates/builder/FoodPdp"),
);

// Tenant-scoped render: the root layout forces dynamic so one host's PDP can
// never be served to another. Per-fetch Data Cache entries stay warm and are
// namespaced as t:<tenantId>:products by serverFetch.

// Absolute, crawler-safe product image URL shared by OG/Twitter meta and
// JSON-LD. Internal backend origins (http://backend:4000, localhost) are
// rewritten to the public site origin — see publicMediaUrl.
function ogImageAbsolute(product: Product): string | undefined {
  return publicMediaUrl(product.image);
}

export async function generateMetadata(props: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await props.params;
  let storeName = "EcoMate";
  try { const c = await getStorefrontConfigServer(); storeName = c.store.name; } catch (err) { console.error('PDP config fetch failed:', err); }
  try {
    // Shared request-memoized fetch with the page below — one backend hit.
    const product = await getProductBySlugServer(slug);
    if (!product) {
      // A missing product during a backend outage must not wear a 404 title.
      const backendUp = await getBackendStatusServer();
      return backendUp
        ? { title: "Product Not Found" }
        : { title: "Service Unavailable", robots: { index: false, follow: false } };
    }
    const url = `${await canonicalSiteUrl()}/products/${slug}`;
    // NOTE: title is the bare product name — the root layout template
    // (`%s — Store`) appends the store name exactly once.
    // Prefer plain-text shortDesc; otherwise strip HTML from description so
    // meta/OG/Twitter never contain tags or mid-word cuts.
    const description = product.shortDesc
      ? product.shortDesc
      : toMetaDescription(product.description, `${product.name} at ${storeName}`);
    const ogImage = ogImageAbsolute(product);
    return {
      title: product.name,
      description,
      alternates: { canonical: url },
      openGraph: {
        title: product.name,
        description,
        url,
        siteName: storeName,
        images: ogImage ? [{ url: ogImage }] : [],
      },
      twitter: {
        card: "summary_large_image",
        title: product.name,
        description,
        images: ogImage ? [ogImage] : [],
      },
    };
  } catch {
    return { title: "Product Not Found" };
  }
}

function ProductNotFound() {
  return (
    <div className="min-h-[60vh] flex flex-col items-center justify-center text-center px-4">
      <h1 className="text-4xl font-bold text-gray-900 mb-4">Product Not Found</h1>
      <p className="text-gray-600 mb-8 max-w-md">
        This product may have been removed or is no longer available.
      </p>
      <Link
        href="/products"
        className="inline-flex items-center px-6 py-3 bg-brand-blue text-white rounded-xl hover:bg-brand-blue-dark transition-colors"
      >
        Browse Products
      </Link>
    </div>
  );
}



function ProductUnavailable() {
  return (
    <div className="min-h-[60vh] flex flex-col items-center justify-center text-center px-4">
      <h1 className="text-4xl font-bold text-gray-900 mb-4">Something went wrong</h1>
      <p className="text-gray-600 mb-8 max-w-md">
        We couldn&apos;t load this product right now. Please try again in a moment.
      </p>
      <div className="flex items-center gap-3">
        <a
          href="/"
          className="inline-flex items-center px-6 py-3 bg-brand-blue text-white rounded-xl hover:bg-brand-blue-dark transition-colors"
        >
          Try Again
        </a>
        <Link
          href="/products"
          className="inline-flex items-center px-6 py-3 border border-gray-200 text-gray-700 rounded-xl hover:border-gray-300 transition-colors"
        >
          Browse Products
        </Link>
      </div>
    </div>
  );
}

export default async function ProductPage(props: {
  params: Promise<{ slug: string }>;
  searchParams?: Promise<{ theme_preview?: string }>;
}) {
  const { slug } = await props.params;
  const previewToken = (await props.searchParams?.catch(() => null))?.theme_preview;
  try {
    // generateMetadata above already fetched this slug in the same request —
    // React cache() dedupes it to a single backend hit.
    const product = await getProductBySlugServer(slug);
    if (!product) {
      // Outage ≠ 404: only show "Not Found" when the backend is reachable.
      const backendUp = await getBackendStatusServer();
      if (backendUp) return <ProductNotFound />;
      // Backend unreachable (e.g. mid-redeploy, while the backend container
      // is still running migrations): do NOT return a normal render here.
      // This page is ISR-cached (revalidate=60), so a rendered "something
      // went wrong" page would be CACHED and keep serving the error for
      // minutes after the backend recovers — exactly the post-redeploy PDP
      // outage owners reported on 2026-11-03. Throwing fails the render
      // without caching it: Next keeps serving the last-good stale copy
      // when one exists, and an uncached slug heals on the first visit
      // after recovery. The (main)/error.tsx boundary covers the visitor
      // in the meantime, with a working Try Again (reset).
      throw new Error(`PDP render aborted — backend unreachable (slug: ${slug})`);
    }
    // Related items + reviews + size-chart presence resolve server-side in
    // parallel: zero browser `/api/*` calls on PDP load.
    // Size-guide trigger visibility comes from actual assignment (endpoint
    // truthiness), NOT the bare feature flag — otherwise every PDP shows a
    // guide button for charts that don't exist (Fix 2).
    let sizeChartFlag = false;
    let reviewsEntitled = false;
    let themeConfig: Awaited<ReturnType<typeof getStorefrontConfigServer>> | null = null;
    try {
      const cfg = await getStorefrontConfigServer();
      themeConfig = cfg;
      // Licence gates: size chart needs admin_size_charts on top of the
      // tenant toggle; reviews need storefront_reviews.
      sizeChartFlag =
        !!cfg.features?.sizeChart && hasPlanFeature(cfg as any, 'admin_size_charts');
      reviewsEntitled = hasPlanFeature(cfg as any, 'storefront_reviews');
    } catch (err) { console.error('PDP optional fetch failed:', err); }
    const [relatedItems, initialReviews, hasSizeChart] = await Promise.all([
      getRelatedProductsServer(product),
      reviewsEntitled ? getReviewsServer(slug) : Promise.resolve(undefined),
      sizeChartFlag ? getSizeChartPresenceServer(slug) : Promise.resolve(false),
    ]);
    // Sanitize on the server: the HTML arrives pre-cleaned as props, so
    // isomorphic-dompurify never enters the PDP client bundle.
    const sanitizedDescription = sanitizeProductHTML(product.description || '');
    const sanitizedSpecifications = sanitizeProductHTML(product.descriptionSections?.specifications || '');
    // Canonical base, resolved once per render through the request-derived
    // chain (Settings domain → request host → env) — the JSON-LD URLs
    // below must agree with the canonical in generateMetadata above.
    const canonicalBase = await canonicalSiteUrl();
    const pageUrl = `${canonicalBase}/products/${slug}`;
    // AggregateRating only when ratings actually exist AND the reviews UI is
    // visible — otherwise search engines flag it as invalid markup.
    let reviewsVisible = reviewsEntitled;
    try {
      reviewsVisible =
        reviewsEntitled &&
        (await getStorefrontConfigServer()).features?.showReviews !== false;
    } catch (err) { console.error('PDP optional fetch failed:', err); }
    // Customization section gate (license feature 'product-customization').
    let customizationEnabled = false;
    try {
      const cfg = await getStorefrontConfigServer();
      customizationEnabled = hasPlanFeature(cfg as any, 'product-customization');
    } catch (err) { console.error('PDP optional fetch failed:', err); }
    const ratingValue = product.averageRating || product.rating || 0;
    const reviewCount = product.reviewCount || 0;
    const productJsonLd: Record<string, unknown> = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: product.name,
      description: product.shortDesc
        ? product.shortDesc
        : toMetaDescription(product.description, product.name),
      image: ogImageAbsolute(product) || undefined,
      ...(product.sku ? { sku: product.sku } : {}),
      ...(product.brand?.name ? { brand: { '@type': 'Brand', name: product.brand.name } } : {}),
      offers: {
        '@type': 'Offer',
        url: pageUrl,
        price: product.price,
        priceCurrency: 'BDT',
        availability: product.stock && product.stock > 0
          ? 'https://schema.org/InStock'
          : 'https://schema.org/OutOfStock',
      },
      ...(reviewsVisible && reviewCount > 0 && ratingValue > 0
        ? { aggregateRating: { '@type': 'AggregateRating', ratingValue, reviewCount } }
        : {}),
    };
    const breadcrumbJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${canonicalBase}/` },
        ...(product.category
          ? [{
              '@type': 'ListItem',
              position: 2,
              name: product.category,
              item: product.categorySlug
                ? `${canonicalBase}/category/${product.categorySlug}`
                : `${canonicalBase}/products`,
            }]
          : []),
        { '@type': 'ListItem', position: product.category ? 3 : 2, name: product.name, item: pageUrl },
      ],
    };
    return (
      <>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: stringifyForScript(productJsonLd) }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: stringifyForScript(breadcrumbJsonLd) }}
        />
        {await (async () => {
          const doc = await resolveThemeDocument(themeConfig, previewToken);
          if (doc?.templateId === "food") {
            // Space related = first 8 other products in
            // catalogue order, not category-related.
            const all = await fetchProductCardsServer({
              perPage: 100, isActive: true, sort: "createdAt", order: "asc",
            }).catch(() => ({ data: [] as any[] }));
            const related = (all.data || [])
              .filter((p: any) => p.slug !== slug).slice(0, 8);
            return (
              <PageSectionRenderer doc={doc} config={themeConfig} page="product">
                <FoodPdp product={product} related={related.length ? related : relatedItems} />
              </PageSectionRenderer>
            );
          }
          return (
            <PageSectionRenderer doc={doc} config={themeConfig} page="product">
              <ProductDetailClient product={product} initialRelatedItems={relatedItems} initialReviews={initialReviews} sanitizedDescription={sanitizedDescription} sanitizedSpecifications={sanitizedSpecifications} sizeGuideAvailable={hasSizeChart} customizationEnabled={customizationEnabled} />
            </PageSectionRenderer>
          );
        })()}
      </>
    );
  } catch (err) {
    // Same ISR-poisoning guard as the outage branch above: if the backend
    // is unreachable, this failure must NOT be returned as a renderable
    // page (it would be cached) — rethrow so Next discards the attempt.
    // Genuine per-product render errors (backend up) keep the friendly
    // unavailable page.
    const backendUp = await getBackendStatusServer();
    if (!backendUp) throw err;
    return <ProductUnavailable />;
  }
}
