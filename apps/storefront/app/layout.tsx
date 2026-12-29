import type { Metadata, Viewport } from "next";
import Script from "next/script";
import { Anek_Bangla, Geist, Geist_Mono } from "next/font/google";
import { headers } from "next/headers";
import { resolveLiveTemplate, tokenCssVars } from "@/lib/design-templates/resolve";
import "./globals.css";
import { CartProvider } from "@/context/CartContext";
import { AuthProvider } from "@/context/AuthContext";
import { WishlistProvider } from "@/context/WishlistContext";
import { StorefrontConfigProvider } from "@/context/StorefrontConfigContext";
import TrackingScripts from "@/components/TrackingScripts";
import { PageViewTracker } from "@/components/PageViewTracker";
import OfflineBanner from "@/components/OfflineBanner";
import nextDynamic from "next/dynamic";
import { isWebsiteLiveChatSettingOn } from "@/lib/api/storefront-config";
// Code-split: the 1.6k-line chat widget must not ship in every page's
// initial bundle; it loads as its own chunk only when rendered.
const WebsiteChatWidget = nextDynamic(() => import("@/components/WebsiteChatWidget"));
import { Toaster } from "sonner";
import { getStorefrontConfigServer, StorefrontConfigError } from "@/lib/api/storefront-config-server";
import { pickCriticalConfig } from "@/lib/api/storefront-config-split";
import { BUILD_ORIGIN_PLACEHOLDER, canonicalDomainFromConfig, envSiteUrl } from "@/lib/site-url";
import type { CSSProperties } from "react";
import type { StorefrontConfig } from "@/lib/api/storefront-config";
import { stringifyForScript } from "@/lib/safe-json";

// Tenant hosts share one storefront process. The Full Route Cache is keyed by
// path only and would serve one host's HTML to another, so every route renders
// per request. Per-fetch Data Cache entries remain (and are tenant-tagged), and
// checkout/stock are re-validated server-side.
export const dynamic = "force-dynamic";


const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
  // Used only via the `font-mono` utility in a few non-critical spots
  // (order tracking IDs, bank account/routing numbers, landing countdown,
  // policy-page labels) — never on the homepage/PLP critical path, so it
  // must not be preloaded sitewide. The @font-face + --font-geist-mono
  // variable are still emitted, so those spots render identically; the
  // file is fetched on demand only where `font-mono` is actually used.
  preload: false,
});

// Bangla catalog text needs a Bengali face sitewide (Geist is
// latin-only). Declared here with preload:false so the file loads
// only when Bangla glyphs actually render; PDP keeps its own
// --font-pdp instance for its mockup typeface.
// Anek Bangla for every template (Boss 2026-12-27: the previous Bangla face is retired).
const anekBangla = Anek_Bangla({
  variable: "--font-bangla",
  subsets: ["bengali", "latin"],
  weight: ["400", "500", "600", "700"],
  preload: false,
});

// NOTE: the PDP Bangla face (--font-pdp) is intentionally NOT declared here.
// It is PDP-only by design, so it is declared in the PDP segment layout
// (app/(main)/products/[slug]/layout.tsx) — declaring it in the root
// layout preloaded its 8 woff2 files (~190KB) on every page.

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

export async function generateMetadata(): Promise<Metadata> {
  try {
    const config = await getStorefrontConfigServer();
    const faviconUrl = config.branding?.storefrontFavicon || "";
    return {
      // metadataBase comes from the canonical chain minus the
      // request-host tier: the Settings domain first (saved in Settings
      // → General; served through the cached storefront config this
      // function already fetches — NO headers() here, so no route is
      // opted into dynamic rendering), then the env-validated origin.
      // The request host cannot be used here: headers() in the root
      // layout's generateMetadata would opt EVERY route in the app into
      // dynamic rendering (and static pages have no request at build
      // time anyway). Request-derived canonicals live where they can
      // work: sitemap, robots, and page-level metadata via
      // canonicalSiteUrl() (lib/site-url.ts).
      metadataBase: new URL(
        canonicalDomainFromConfig(config) ||
          envSiteUrl() ||
          BUILD_ORIGIN_PLACEHOLDER,
      ),
      title: {
        template: `%s — ${config.store.name}`,
        default: config.store.name,
      },
      description: config.seo.description || undefined,
      keywords: config.seo.keywords || undefined,
      icons: {
        icon: faviconUrl
          ? { url: faviconUrl, type: 'image/svg+xml', rel: 'icon' }
          : { url: '/favicon.svg', type: 'image/svg+xml', rel: 'icon' },
      },
      openGraph: {
        title: config.seo.title || config.store.name,
        description: config.seo.description || undefined,
        images: config.branding?.storefrontOgImage ? [config.branding.storefrontOgImage] : undefined,
        type: "website",
      },
      twitter: {
        card: "summary_large_image",
        title: config.seo.title || config.store.name,
        description: config.seo.description || undefined,
        images: config.branding?.storefrontOgImage ? [config.branding.storefrontOgImage] : undefined,
      },
    };
  } catch {
    return { title: "Loading..." };
  }
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  let initialConfig: StorefrontConfig | undefined;
  let configError = false;
  try {
    initialConfig = await getStorefrontConfigServer();
  } catch (err) {
    configError = true;
    if (err instanceof StorefrontConfigError) {
      console.error('[Layout] Storefront config failed:', err.message);
    } else {
      console.error('[Layout] Unexpected error fetching config:', err);
    }
  }

  // Storefront PWA stays for every tenant (Boss 2026-12-04) — the old
  // `mobile_distribution` plan gate was removed with the Capacitor
  // distribution and could never be true again.
  const BASE_URL =
    canonicalDomainFromConfig(initialConfig) ||
    envSiteUrl() ||
    BUILD_ORIGIN_PLACEHOLDER;

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: initialConfig?.store.name || 'EcoMate',
    url: BASE_URL,
    logo: initialConfig?.branding?.storeLogo || undefined,
    sameAs: [
      initialConfig?.social?.facebook,
      initialConfig?.social?.instagram,
      initialConfig?.social?.youtube,
    ].filter(Boolean),
    contactPoint: {
      '@type': 'ContactPoint',
      telephone: initialConfig?.store?.phone || undefined,
      email: initialConfig?.store?.email || undefined,
      contactType: 'customer service',
    },
    address: initialConfig?.store?.address ? {
      '@type': 'PostalAddress',
      streetAddress: initialConfig.store.address,
    } : undefined,
  };

  const requestHeaders = await headers().catch(() => null);
  const template = resolveLiveTemplate(initialConfig?.themeDocument, requestHeaders?.get("x-template-id"));
  return (
    <html
      lang="en"
      data-template={template.id}
      className={`${geistSans.variable} ${geistMono.variable} ${anekBangla.variable}`}
      style={{
        ...tokenCssVars(template),
        ...(initialConfig?.branding?.colors ? {
        '--color-brand-blue': initialConfig.branding.colors.primary,
        '--color-brand-blue-dark': initialConfig.branding.colors.primaryDark,
        '--color-brand-coral': initialConfig.branding.colors.accent,
        '--color-brand-dark': initialConfig.branding.colors.text,
        '--color-brand-bg': initialConfig.branding.colors.background,
        '--color-brand-success': initialConfig.branding.colors.success,
        '--color-brand-danger': initialConfig.branding.colors.danger,
        '--color-brand-border': initialConfig.branding.colors.border,
        } : {}),
      } as React.CSSProperties}
    >
      <head>
        <link rel="manifest" href="/manifest.webmanifest" />
        <meta name="theme-color" content={initialConfig?.branding?.colors?.primary || '#1446CB'} />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="default" />
        <meta name="apple-mobile-web-app-title" content={initialConfig?.store?.name || 'EcoMate'} />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />

        {/* Preconnect to critical third-party origins */}
        <link rel="preconnect" href="https://static.cloudflareinsights.com" />

        {/* Preload hero image — Next.js Image priority handles this via imageSrcSet/href preloads */}

        {/* DNS prefetch for faster connection setup */}
        <link rel="dns-prefetch" href="//static.cloudflareinsights.com" />

        <script
          dangerouslySetInnerHTML={{
            __html: `
              window.addEventListener('beforeinstallprompt', function(e) {
                e.preventDefault();
                window.__deferredPWAInstall = e;
              });
            `,
          }}
        />

        {/* P2: the full StorefrontConfig used to be serialized here as
            __INITIAL_CONFIG__ AND again as the provider prop below —
            twice per page. It is now serialized ONCE (provider prop,
            first-paint subset only; deferred fields load on mount via
            the provider — see lib/api/storefront-config-split.ts). */}

        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: stringifyForScript(jsonLd) }} />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: stringifyForScript({
            '@context': 'https://schema.org',
            '@type': 'WebSite',
            name: initialConfig?.store.name || 'EcoMate',
            url: BASE_URL,
            potentialAction: {
              '@type': 'SearchAction',
              target: `${BASE_URL}/products?search={query}`,
              'query-input': 'required name=query',
            },
          }) }}
        />

        {/* Browser trust for adaptive rate limiting — set on first visit */}
        <script
          id="__RM_BROWSER_TRUST__"
          dangerouslySetInnerHTML={{
            __html: `(function(){if(!document.cookie||document.cookie.includes("_rm_bt="))return;fetch("/api/rate-limit/browser-check").then(function(r){return r.json()}).then(function(d){if(d&&d.token){var s=location.protocol==="https:"?";Secure":"";document.cookie="_rm_bt="+d.token+s+";path=/;max-age=86400;SameSite=Lax"}}).catch(function(){})}())`,
          }}
        />
      </head>
      <body className="min-h-dvh flex flex-col bg-brand-bg text-gray-900 antialiased" suppressHydrationWarning>
        <AuthProvider>
          <CartProvider>
            <WishlistProvider>
            <StorefrontConfigProvider initialConfig={initialConfig ? pickCriticalConfig(initialConfig) : undefined} needsDeferredConfig={!!initialConfig}>
            <TrackingScripts />
            {configError ? (
              <div className="min-h-dvh flex flex-col items-center justify-center bg-[#f8f9fa] text-center p-6 w-full">
                <div className="max-w-md bg-white rounded-[4px] p-10 border border-gray-100/80 shadow-[0_8px_30px_rgb(0,0,0,0.03)]">
                  <div className="w-16 h-16 bg-amber-50 text-amber-500 rounded-2xl flex items-center justify-center mx-auto mb-6">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-8 h-8">
                      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                      <line x1="12" y1="9" x2="12" y2="13" />
                      <line x1="12" y1="17" x2="12.01" y2="17" />
                    </svg>
                  </div>
                  <h1 className="text-2xl font-black text-gray-900 uppercase tracking-tight mb-3">Unable to Load</h1>
                  <p className="text-gray-600 text-sm mb-6 leading-relaxed">
                    We couldn't load the store configuration. This is a temporary issue — please refresh the page or try again in a moment.
                  </p>
                  <a
                    href="/"
                    className="inline-block bg-brand-blue text-white font-bold px-6 py-3 rounded-xl hover:bg-brand-blue-dark transition-colors text-sm"
                  >
                    Refresh Page
                  </a>
                </div>
              </div>
            ) : initialConfig?.features?.maintenanceMode ? (
              <div className="min-h-dvh flex flex-col items-center justify-center bg-[#f8f9fa] text-center p-6 w-full">
                <div className="max-w-md bg-white rounded-[4px] p-10 border border-gray-100/80 shadow-[0_8px_30px_rgb(0,0,0,0.03)] transition-all hover:shadow-[0_12px_40px_rgb(0,0,0,0.05)]">
                  <div className="w-16 h-16 bg-brand-blue/10 text-brand-blue rounded-2xl flex items-center justify-center mx-auto mb-6 animate-pulse">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="w-8 h-8">
                      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
                    </svg>
                  </div>
                  <h1 className="text-2xl font-black text-gray-900 uppercase tracking-tight mb-3">Under Maintenance</h1>
                  <p className="text-gray-600 text-sm mb-6 leading-relaxed">
                    {initialConfig?.store?.name || 'EcoMate'} is currently undergoing scheduled updates to serve you better. We'll be back shortly. Thank you for your patience!
                  </p>
                  <div className="text-[10px] font-bold text-gray-400 uppercase tracking-widest bg-gray-50 px-4 py-2 rounded-full inline-block">
                    Coming Back Soon
                  </div>
                </div>
              </div>
            ) : (
              children
            )}
            <Toaster
              position="top-right"
              richColors
              closeButton
              duration={4000}
            />
            <OfflineBanner />
            {/* Website live chat: renders only when the public status
                endpoint reports it enabled and the contact-widget
                setting is not off; no dead widget otherwise. */}
            {!configError && !initialConfig?.features?.maintenanceMode &&
              isWebsiteLiveChatSettingOn(initialConfig) && (
              <WebsiteChatWidget />
            )}
            </StorefrontConfigProvider>
            <PageViewTracker />
            </WishlistProvider>
          </CartProvider>
        </AuthProvider>
        {process.env.NODE_ENV === 'production' && (
          <Script id="sw-register" strategy="afterInteractive">
            {`
              if ('serviceWorker' in navigator) {
                window.addEventListener('load', () => {
                  navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch((err) => { console.error('Request failed:', err); });
                });
              }
            `}
          </Script>
        )}
      </body>
    </html>
  );
}
