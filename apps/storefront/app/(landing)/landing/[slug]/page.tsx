import { notFound } from "next/navigation";
import { cache } from "react";
import { getStorefrontConfigServer } from "@/lib/api/storefront-config-server";
import { serverFetch } from "@/lib/api-server";
import LandingTemplateRenderer from "@/components/landing/TemplateRenderer";
import LandingCustomRenderer from "@/components/landing/CustomRenderer";
import LandingPrimaryProductView from "@/components/landing/LandingPrimaryProductView";
import LandingFooter from "@/components/landing/LandingFooter";
import LandingContactWidgetFlag from "@/components/landing/LandingContactWidgetFlag";
import type { Metadata } from "next";
import nextDynamic from "next/dynamic";
import { parseThemeDocument } from "@/lib/design-templates/builder-schema";
// Same section registry as the EcoMate Website builder (S5);
// chunk loads only for landings carrying a builder document.
const SectionRenderer = nextDynamic(
  () => import("@/components/design-templates/builder/SectionRenderer"),
);


interface LandingData {
  id: string;
  title: string;
  slug: string;
  pageType: "template" | "custom";
  templateId: string | null;
  sections: any[];
  customHtml: string | null;
  customCss: string | null;
  /** Builder custom JS (runs only inside the sandboxed iframe). */
  customJs?: string | null;
  productIds: string[];
  comboIds: string[];
  trackingJson: Record<string, any>;
}

const getLanding = cache(async (slug: string, preview?: boolean): Promise<LandingData | null> => {
  try {
    const endpoint = preview
      ? `/landing-pages/preview/${encodeURIComponent(slug)}`
      : `/landing-pages/published/${encodeURIComponent(slug)}`;
    return await serverFetch(endpoint);
  } catch (err) {
    console.error(`Failed to fetch landing page ${slug}:`, err);
    return null;
  }
});

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const page: LandingData | null = await getLanding(slug);
  const config = await getStorefrontConfigServer().catch(() => null);

  // Builder landings are NEVER indexed — always noindex, never in the
  // sitemap. Unconditional, even when the page is null: a draft preview
  // URL must never be indexable if it is ever linked or crawled.
  const robots = { index: false, follow: false } as const;
  if (!page) return { robots };

  const ogImage = page.trackingJson?.ogImage || config?.branding?.storefrontOgImage;
  // Absolute title: the root layout template appends the store name
  // again ("Gur Lover — Features Test Store — Features Test Store").
  // Gur landings carry their own identity in the sections (hero
  // title + badge brand), matching the original page title.
  const gurHero = (page.sections || []).find(
    (s: any) => s?.type === "hero" && s?.variant === "gur",
  );
  const gurBrand = String(gurHero?.badgeText || "").split("·")[0].trim();
  const storeName = config?.store?.name || "Offer";
  const pageTitle = gurHero?.title && gurBrand
    ? `${gurHero.title} | ${gurBrand}`
    : page.title.includes(storeName)
      ? page.title
      : `${page.title} — ${storeName}`;

  return {
    title: { absolute: pageTitle },
    description: page.title,
    // Paid-traffic-only pages: keep them out of the organic index.
    robots,
    openGraph: {
      title: page.title,
      description: page.title,
      images: ogImage ? [ogImage] : undefined,
      type: "website",
    },
    twitter: {
      card: "summary_large_image",
      title: page.title,
      description: page.title,
      images: ogImage ? [ogImage] : undefined,
    },
  };
}

export default async function LandingPage(props: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ preview?: string }>;
}) {
  const [params, searchParams] = await Promise.all([props.params, props.searchParams]);
  const { slug } = params;
  const isPreview = searchParams?.preview === "true";

  const [page, storefrontConfig] = await Promise.all([
    getLanding(slug, isPreview),
    getStorefrontConfigServer().catch(() => null),
  ]);

  if (!page) notFound();

  // Fetch assigned products for template mode
  let products: any[] = [];
  const allProductIds = [...(page.productIds || [])];
  if (page.pageType === "template") {
    page.sections?.forEach((s: any) => {
      if (s.productId) allProductIds.push(s.productId);
      if (s.productIds?.length) allProductIds.push(...s.productIds);
    });
  }
  if (allProductIds.length > 0) {
    const uniqueIds = [...new Set(allProductIds)].slice(0, 12);
    try {
      const res = await serverFetch(`/products?ids=${uniqueIds.join(",")}&isActive=true&perPage=12`);
      const fetched = (res as any)?.data || [];
      // The products API returns its own (newest-first) order, which
      // reversed the merchant-assigned landing order on the Gur page
      // (combo last, foil first). Assigned order is the truth.
      const rank = new Map(uniqueIds.map((id, i) => [id, i]));
      products = [...fetched].sort(
        (a: any, b: any) => (rank.get(a?.id) ?? 999) - (rank.get(b?.id) ?? 999),
      );
    } catch (err) {
      console.error(`Failed to fetch landing products for ${slug}:`, err);
    }
  }

  // PRIMARY assigned products — the Landing Page Builder page is the DEDICATED
  // content/view surface for these (NOT a passive grid). They get ONE ViewContent
  // on page load. Section-level product cards (grids/recommendations) are NOT
  // included — those fire no ViewContent on render.
  const primaryIds = new Set(page.productIds || []);
  // Section-only assignment (Gur template) is still a dedicated product
  // surface: fall back to section-assigned products so ViewContent
  // fires exactly as it does for top-level assignment.
  if (primaryIds.size === 0 && page.pageType === "template") {
    page.sections?.forEach((s: any) => {
      if (s.productId) primaryIds.add(s.productId);
      s.productIds?.forEach((id: string) => primaryIds.add(id));
    });
  }
  const primaryProducts = products.filter((p: any) => p?.id && primaryIds.has(p.id));
  const builderDoc = parseThemeDocument((page.trackingJson as any)?.builderDocument);
  // Gur/Food landings carry their own sign-off/footer; the generic
  // dark LandingFooter below it was a duplicate footer on staging.
  const ownFooter = (page.sections || []).some(
    (s: any) => s?.variant === "gur" || s?.variant === "food",
  );


  const contactWidgetEnabled =
    (page.trackingJson as any)?.contactWidgetEnabled !== false;

  return (
    <>
      {/* Per-landing contact-widget toggle (template, builder and
          custom-code alike): absent = on. The server-rendered flag
          lands before the root-layout widget hydrates, so an off
          page never flashes the default contact widget. */}
      <LandingContactWidgetFlag off={!contactWidgetEnabled} />
      {!contactWidgetEnabled && (
        <script
          dangerouslySetInnerHTML={{
            __html:
              "document.documentElement.dataset.ecomateLandingContactWidget='off'",
          }}
        />
      )}
      {isPreview && (
        <div className="fixed top-0 left-0 right-0 z-50 bg-amber-500 text-white text-center text-xs py-1 font-medium">
          Preview Mode — This page is not published
        </div>
      )}

      {/* Tracking handled by TrackingScripts in root layout — no inline tracking needed */}

      {/* Primary assigned product view — ONE ViewContent for the landing page's
          dedicated product(s); section cards fire none. */}
      {primaryProducts.length > 0 && !isPreview && (
        <LandingPrimaryProductView primaryProducts={primaryProducts} />
      )}

      {/* Builder mode (S5): declarative composition on the same
          registry; the COD order form stays the engine component
          (checkout-form section), payment logic untouched. */}
      {page.pageType === "template" && builderDoc && (
        <SectionRenderer
          doc={builderDoc}
          config={storefrontConfig}
          orderForm={
            <LandingTemplateRenderer
              sections={(page.sections || []).filter((s: any) => s?.type === "checkout-form")}
              products={products}
              landingSlug={page.slug}
              primaryColor={(page.trackingJson as any)?.primaryColor}
              checkoutFields={(page.trackingJson as any)?.checkoutFields}
            />
          }
        />
      )}

      {/* Template mode */}
      {page.pageType === "template" && !builderDoc && (
        <LandingTemplateRenderer
          sections={page.sections || []}
          products={products}
          landingSlug={page.slug}
          primaryColor={(page.trackingJson as any)?.primaryColor}
              checkoutFields={(page.trackingJson as any)?.checkoutFields}
        />
      )}

      {/* Custom code mode */}
      {page.pageType === "custom" && (
        <LandingCustomRenderer
          html={page.customHtml || ""}
          css={page.customCss || ""}
          js={page.customJs || ""}
          products={products}
          productIds={page.productIds || []}
          title={page.title}
          currency={storefrontConfig?.currency?.code || "BDT"}
          landingSlug={page.slug}
          checkoutFields={(page.trackingJson as any)?.checkoutFields}
        />
      )}

      {!ownFooter && <LandingFooter config={storefrontConfig} />}
    </>
  );
}
