import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import Script from 'next/script';
import { cookies } from 'next/headers';
import {
  Anek_Bangla,
  Instrument_Serif,
  Inter,
  JetBrains_Mono,
  Plus_Jakarta_Sans,
} from 'next/font/google';
import {
  fetchPublicPlans,
  trialCtaCopy,
  trialDaysForPlans,
} from '@/lib/plans';
import {
  fetchManagedLandingContent,
} from '@/lib/landing-content';
import {
  fetchLandingSettings,
  DEFAULT_LANDING_SETTINGS,
} from '@/lib/landing-settings';
import { TrackingScripts } from '@/components/tracking-scripts';
import './globals.css';

/**
 * Race a metadata fetch against a short budget WITHOUT aborting it.
 * A slow platform API must never hold the document <head> hostage:
 * after the budget the metadata falls back to the built-in copy, while
 * the underlying fetch keeps running and warms the Data Cache for the
 * page render. The fetch functions never throw, so only the timeout
 * path needs a fallback value.
 */
function withMetadataBudget<T>(
  promise: Promise<T>,
  ms: number,
  fallback: T,
): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

// Metadata budget: the head must never wait on the platform API longer
// than this — warm cache answers in milliseconds, cold API falls back.
const METADATA_BUDGET_MS = 1_200;

// next/font self-hosts the families and defines these variables on <html>;
// app/globals.css maps them onto the --font-sans / --font-serif /
// --font-bangla / --font-mono / --font-wordmark names the mk-* classes use.
// Plus Jakarta Sans is the brand wordmark font (Bold 700, tracking -2%)
// and is used ONLY for the wordmark — body copy stays Inter.
const inter = Inter({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-inter',
});
const jakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['700'],
  display: 'swap',
  variable: '--font-plus-jakarta-sans',
});
const serif = Instrument_Serif({
  subsets: ['latin'],
  preload: false,
  weight: '400',
  style: ['normal', 'italic'],
  display: 'swap',
  variable: '--font-instrument-serif',
});
const bangla = Anek_Bangla({
  subsets: ['bengali', 'latin'],
  weight: ['400', '500', '600', '700', '800'],
  display: 'swap',
  variable: '--font-anek-bangla',
});
const mono = JetBrains_Mono({
  subsets: ['latin'],
  preload: false,
  weight: ['400', '500', '600'],
  display: 'swap',
  variable: '--font-jetbrains-mono',
});

export async function generateMetadata(): Promise<Metadata> {
  // Trial length comes from the live plan list, never a hardcoded number.
  // The fetches never throw; a downed API yields the dateless copy, the
  // built-in SEO strings, and indexing on. Each fetch races a short
  // budget (see withMetadataBudget) so a slow API never blocks <head>.
  const [plans, managed, settings] = await Promise.all([
    withMetadataBudget(fetchPublicPlans(), METADATA_BUDGET_MS, []),
    withMetadataBudget(
      fetchManagedLandingContent(),
      METADATA_BUDGET_MS,
      null,
    ),
    withMetadataBudget(
      fetchLandingSettings(),
      METADATA_BUDGET_MS,
      DEFAULT_LANDING_SETTINGS,
    ),
  ]);
  const trialDays = trialDaysForPlans(
    plans,
    process.env.NEXT_PUBLIC_TRIAL_DAYS,
  );
  const cta = trialCtaCopy(trialDays);
  // Managed SEO (console /landing "SEO" tab) in the site's default
  // locale, else English, else the built-in strings. The managed
  // description is the BASE text — the live trial CTA is still appended
  // so the trial length never goes stale in the metadata.
  const seo =
    managed?.[settings.defaultLocale]?.seo ?? managed?.en?.seo;
  const title =
    typeof seo?.title === 'string' && seo.title.trim()
      ? seo.title.trim()
      : 'EcoMate — The Operating System for Modern Commerce';
  const baseDescription =
    typeof seo?.description === 'string' && seo.description.trim()
      ? seo.description.trim()
      : 'The Operating System for Modern Commerce. Launch your EcoMate Website, run orders and inventory, and keep your data.';
  const description = `${baseDescription} ${cta}.`;
  return {
    // Canonical origin for the OG/Twitter image URLs (console-managed
    // landingUrl, else https://www.ecomate.bd). Without this Next.js
    // resolves social images against localhost during the build.
    metadataBase: new URL(settings.landingUrl),
    // Self-canonical per route, resolved against metadataBase (the
    // console-managed landing origin): every page canonicalizes to
    // itself on the canonical host instead of whichever host served
    // it. Pages with their own alternates (blog posts) override this.
    alternates: { canonical: './' },
    title,
    description,
    openGraph: {
      title,
      description,
      siteName: 'EcoMate',
      type: 'website',
      locale: settings.defaultLocale === 'bn' ? 'bn_BD' : 'en_US',
      // Image comes from app/opengraph-image.tsx (V2 mark + tagline);
      // Next.js discovers that route automatically.
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
    },
    // Search-engine kill-switch (console Settings → Landing, or the
    // SEO_INDEXING_ENABLED env var): off = noindex + nofollow meta on
    // every page, plus robots.txt disallow-all and an empty sitemap.
    robots: settings.seoIndexingEnabled
      ? undefined
      : { index: false, follow: false },
    other: {
      'theme-color': '#090A0F',
    },
  };
}

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  // Server-rendered lang from the visitor's saved locale (cookie) or
  // the console default — not hardcoded English patched post-hydration.
  const [jar, settings] = await Promise.all([
    cookies(),
    withMetadataBudget(fetchLandingSettings(), METADATA_BUDGET_MS, DEFAULT_LANDING_SETTINGS),
  ]);
  const saved = jar.get('ecomate-locale')?.value;
  const lang = saved === 'bn' || saved === 'en' ? saved : settings.defaultLocale;
  return (
    // `lang` is `en` here — the root layout is shared by both locales and
    // the locale toggle is client state; `document.lang` syncs in the
    // provider post-hydration. `suppressHydrationWarning` absorbs the
    // resulting `lang` + dark-class mismatches without console noise.
    <html
      lang={lang}
      suppressHydrationWarning
      className={`${inter.variable} ${jakarta.variable} ${serif.variable} ${bangla.variable} ${mono.variable}`}
    >
      <body>
        {/* Apply the stored theme (default dark) before paint so the first
            frame matches the design instead of flashing light. The CSP
            allows inline scripts (see next.config.ts). */}
        <Script
          id="ecomate-theme-init"
          strategy="beforeInteractive"
          dangerouslySetInnerHTML={{
            __html: `(function(){var t='dark';try{t=localStorage.getItem('ecomate-theme')==='light'?'light':'dark'}catch(e){}document.documentElement.setAttribute('data-theme',t);document.documentElement.classList.toggle('dark',t==='dark');try{var m=document.cookie.match(/(?:^|; )ecomate-locale=(bn|en)/);if(m)document.documentElement.lang=m[1]}catch(e){}})();`,
          }}
        />
        {children}
        <TrackingScripts />
      </body>
    </html>
  );
}
