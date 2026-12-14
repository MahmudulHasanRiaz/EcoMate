import type { MetadataRoute } from 'next';
import { fetchLandingSettings } from '@/lib/landing-settings';

/**
 * robots.txt: the landing is the public front door — crawl the marketing
 * pages, keep crawlers out of the API rewrite and the token-based
 * verification page. The site URL is the UI-managed landing origin from
 * the platform (env-derived fallback when the API is down).
 *
 * Search-engine kill-switch (Batch 1, item 5): when the console's
 * indexing toggle is off (or SEO_INDEXING_ENABLED=false — staging),
 * robots disallows everything and no sitemap is advertised.
 *
 * Exception: Meta's crawler must always reach the legal pages. Meta
 * validates the Privacy Policy / Terms / Data Deletion URLs in App
 * Settings by fetching them as facebookexternalhit; a blanket
 * Disallow makes the validator report the URL as invalid (seen
 * 2026-12-14 with /data-deletion returning 200 to everyone else).
 * This opens only those three paths to Meta agents — search indexing
 * stays off for every other crawler and path.
 */
const META_LEGAL_PATHS = ['/privacy', '/terms', '/data-deletion'];

export default async function robots(): Promise<MetadataRoute.Robots> {
  const { seoIndexingEnabled, landingUrl } = await fetchLandingSettings();
  if (!seoIndexingEnabled) {
    return {
      rules: [
        {
          userAgent: ['facebookexternalhit', 'Meta-ExternalAgent'],
          allow: META_LEGAL_PATHS,
          disallow: '/',
        },
        { userAgent: '*', disallow: '/' },
      ],
    };
  }
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', '/verify-email'],
      },
    ],
    sitemap: `${landingUrl}/sitemap.xml`,
  };
}
