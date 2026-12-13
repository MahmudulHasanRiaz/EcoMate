import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { fetchBlogPost } from '@/lib/blog';
import { blogPostingLd, breadcrumbLd } from '@/lib/blog-seo';
import { resolveMedia, resolveThumbnail } from '@/lib/content-media';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

/** Approved preview sample posts (shown until console posts publish). */
const SAMPLE_SLUGS = new Set([
  'order-miss', 'fake-order', 'stock-mismatch', 'courier-cost',
  'ad-waste', 'inbox-slow', 'cod-trust', 'festival-prep', 'landing-convert',
]);

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const [post, settings, locale] = await Promise.all([
    fetchBlogPost(slug),
    fetchLandingSettings(),
    resolveLocale(),
  ]);
  if (!post) return { title: 'Blog — EcoMate' };
  const title =
    (locale === 'bn' ? post.seoTitleBn : post.seoTitleEn) ||
    post.seoTitleEn ||
    (locale === 'bn' ? post.titleBn : post.titleEn) ||
    post.titleEn;
  const description =
    (locale === 'bn' ? post.seoDescBn : post.seoDescEn) ||
    post.seoDescEn ||
    (locale === 'bn' ? post.excerptBn : post.excerptEn) ||
    post.excerptEn ||
    undefined;
  const thumbnail = resolveThumbnail(resolveMedia(post));
  return {
    title: `${title} — EcoMate`,
    description,
    alternates: post.canonicalUrl
      ? { canonical: post.canonicalUrl }
      : { canonical: `${settings.landingUrl}/blog/${post.slug}` },
    openGraph: {
      title: `${title} — EcoMate`,
      description,
      type: 'article',
      publishedTime: post.publishedAt ?? undefined,
      authors: post.author ? [post.author] : undefined,
      images: thumbnail ? [{ url: thumbnail }] : undefined,
    },
  };
}

export default async function BlogDetailPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const [post, settings] = await Promise.all([
    fetchBlogPost(slug),
    fetchLandingSettings(),
  ]);
  if (!post && !SAMPLE_SLUGS.has(slug)) notFound();
  const base = settings.landingUrl.replace(/\/$/, '');
  return (
    <>
      {post ? (
        <>
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: JSON.stringify(blogPostingLd(post, base)),
            }}
          />
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: JSON.stringify(breadcrumbLd([
                { name: 'Home', url: `${base}/` },
                { name: 'Blog', url: `${base}/blog` },
                ...(post.category ? [{ name: post.category.nameEn, url: `${base}/blog/category/${post.category.slug}` }] : []),
                { name: post.titleEn, url: `${base}/blog/${post.slug}` },
              ])),
            }}
          />
        </>
      ) : null}
      <PublicSite view="post" postSlug={slug} />
    </>
  );
}
