import type { MetadataRoute } from 'next';
import { fetchBlogCategories, fetchBlogPosts } from '@/lib/blog';
import { fetchPublicCaseStudies } from '@/lib/case-studies';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { DOC_SECTIONS } from '@/lib/documentation';

/**
 * Minimal sitemap: the public landing pages (no tenant or token routes).
 * The site URL is the UI-managed landing origin from the platform
 * (env-derived fallback when the API is down).
 *
 * Search-engine kill-switch (Batch 1, item 5): when indexing is off,
 * the sitemap is empty (and robots.txt stops advertising it).
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const { seoIndexingEnabled, landingUrl } = await fetchLandingSettings();
  if (!seoIndexingEnabled) return [];
  const base = landingUrl;
  const now = new Date();
  // Published case studies only (the fetch is fail-soft: [] when the
  // API is down). The index page is listed only when at least one
  // study is published — an empty index is not worth crawling.
  const studies = await fetchPublicCaseStudies();
  const studyEntries: MetadataRoute.Sitemap =
    studies.length === 0
      ? []
      : [
          {
            url: `${base}/case-studies`,
            lastModified: now,
            changeFrequency: 'weekly',
            priority: 0.7,
          },
          ...studies.map((study) => ({
            url: `${base}/case-studies/${study.slug}`,
            lastModified: new Date(study.updatedAt),
            changeFrequency: 'monthly' as const,
            priority: 0.6,
          })),
        ];
  // Published blog posts only (the fetch is fail-soft: empty when the
  // API is down). Same rule as case studies: the /blog index is
  // listed only when at least one post is published.
  const [{ data: posts }, blogCategories] = await Promise.all([fetchBlogPosts({ limit: 100 }), fetchBlogCategories()]);
  const blogEntries: MetadataRoute.Sitemap =
    posts.length === 0
      ? []
      : [
          {
            url: `${base}/blog`,
            lastModified: now,
            changeFrequency: 'weekly',
            priority: 0.7,
          },
          ...blogCategories.map((cat) => ({
            url: `${base}/blog/category/${cat.slug}`,
            lastModified: now,
            changeFrequency: 'weekly' as const,
            priority: 0.65,
          })),
          ...posts.map((post) => ({
            url: `${base}/blog/${post.slug}`,
            lastModified: new Date(
              post.publishedAt ?? post.updatedAt,
            ),
            changeFrequency: 'monthly' as const,
            priority: 0.6,
          })),
        ];
  return [
    {
      url: `${base}/`,
      lastModified: now,
      changeFrequency: 'weekly',
      priority: 1,
    },
    ...[
      '/pricing',
      '/features',
      '/blog',
      '/about',
      '/faq',
      '/contact',
      '/download',
      '/brand-guideline',
    ].map((path) => ({
      url: `${base}${path}`,
      lastModified: now,
      changeFrequency: 'weekly' as const,
      priority: 0.8,
    })),
    {
      url: `${base}/signup`,
      lastModified: now,
      changeFrequency: 'monthly',
      priority: 0.8,
    },
    {
      url: `${base}/sign-in`,
      lastModified: now,
      changeFrequency: 'yearly',
      priority: 0.5,
    },
    {
      url: `${base}/documentation`,
      lastModified: now,
      changeFrequency: 'monthly',
      priority: 0.7,
    },
    ...DOC_SECTIONS.map((doc) => ({
      url: `${base}/documentation/${doc.slug}`,
      lastModified: now,
      changeFrequency: 'monthly' as const,
      priority: 0.6,
    })),
    ...blogEntries,
    {
      url: `${base}/terms`,
      lastModified: now,
      changeFrequency: 'yearly',
      priority: 0.3,
    },
    {
      url: `${base}/privacy`,
      lastModified: now,
      changeFrequency: 'yearly',
      priority: 0.3,
    },
    ...studyEntries,
  ];
}
