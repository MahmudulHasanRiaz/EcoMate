import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { BlogShell } from '@/components/blog/BlogShell';
import { BlogArchiveView } from '../blog-archive-view';
import { fetchBlogPosts } from '@/lib/blog';
import { blogPostingLd, breadcrumbLd } from '@/lib/blog-seo';
import { fetchBlogPost } from '@/lib/blog';
import { resolveMedia, resolveThumbnail } from '@/lib/content-media';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { BlogDetailView } from './blog-detail-view';

/**
 * Per-post SEO from the post's own SEO fields (default locale, else
 * English, else the post title/excerpt). Canonical URL is the
 * operator-set canonical when present. Drafts/scheduled-not-due/
 * deleted posts 404 here (the public API only serves visible posts),
 * so search engines never see them.
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const [post, settings] = await Promise.all([
    fetchBlogPost(slug),
    fetchLandingSettings(),
  ]);
  if (!post) return { title: 'Post not found — EcoMate' };
  const locale = settings.defaultLocale;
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

/**
 * Public blog detail (/blog/[slug]). Server-rendered; the fetch never
 * throws — a missing/unpublished post 404s, an unreachable API 404s
 * too (fail-soft: the archive still renders).
 */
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
  if (!post) notFound();
  const base = settings.landingUrl.replace(/\/$/, '');
  const thumbnail = resolveThumbnail(resolveMedia(post));
  const related = post.category
    ? (await fetchBlogPosts({ limit: 4, category: post.category.slug })).data.filter((r) => r.slug !== post.slug).slice(0, 3)
    : [];
  const bn = settings.defaultLocale === 'bn';
  return (
    <BlogShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(blogPostingLd(post, base, thumbnail)) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbLd([
        { name: 'EcoMate', url: base }, { name: 'Blog', url: `${base}/blog` },
        ...(post.category ? [{ name: post.category.nameEn, url: `${base}/blog/category/${post.category.slug}` }] : []),
        { name: post.titleEn, url: `${base}/blog/${post.slug}` },
      ])) }} />
      <main className="mk-legal mk-blog-detail">
        <BlogDetailView post={post} defaultLocale={settings.defaultLocale} />
        <aside className="mk-blog-cta">
          <h2>{bn ? 'এই সমস্যার সমাধান EcoMate-এই আছে' : 'EcoMate already solves this'}</h2>
          <p>{bn ? '১৪ দিন ফ্রি ট্রায়াল, কার্ড লাগবে না।' : '14-day free trial, no card required.'}</p>
          <div className="mk-blog-cta-row">
            <Link className="mk-btn mk-btn-primary" href="/signup">{bn ? 'ফ্রি ট্রায়াল শুরু করুন' : 'Start free trial'}</Link>
            <Link className="mk-btn" href="/pricing">{bn ? 'Pricing দেখুন' : 'See pricing'}</Link>
          </div>
        </aside>
        {related.length > 0 && (
          <section className="mk-blog-related">
            <h2>{bn ? 'আরও পড়ুন' : 'Keep reading'}</h2>
            <BlogArchiveView posts={related} defaultLocale={settings.defaultLocale} />
          </section>
        )}
      </main>
    </BlogShell>
  );
}
