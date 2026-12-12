import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { fetchBlogCategories, fetchBlogPosts } from '@/lib/blog';
import { breadcrumbLd } from '@/lib/blog-seo';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { BlogShell } from '@/components/blog/BlogShell';
import { BlogArchive } from '@/components/blog/BlogArchive';

/** Category archive: /blog/category/[slug] — proper permalink, indexable. */
export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const categories = await fetchBlogCategories();
  const cat = categories.find((c) => c.slug === slug);
  if (!cat) return { title: 'Blog — EcoMate' };
  return {
    title: `${cat.nameEn} — EcoMate Blog`,
    description: `EcoMate guides and solutions: ${cat.nameEn}.`,
    alternates: { canonical: `/blog/category/${slug}`, types: { 'application/rss+xml': '/blog/rss.xml' } },
  };
}

export default async function BlogCategoryPage({ params, searchParams }: {
  params: Promise<{ slug: string }>; searchParams: Promise<{ page?: string }>;
}) {
  const { slug } = await params;
  const page = Math.max(1, Number((await searchParams).page) || 1);
  const [list, categories, settings] = await Promise.all([
    fetchBlogPosts({ page, limit: 12, category: slug }),
    fetchBlogCategories(), fetchLandingSettings(),
  ]);
  if (!categories.some((c) => c.slug === slug)) notFound();
  const base = settings.landingUrl.replace(/\/$/, '');
  return (
    <BlogShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbLd([
        { name: 'EcoMate', url: base }, { name: 'Blog', url: `${base}/blog` },
        { name: slug, url: `${base}/blog/category/${slug}` },
      ])) }} />
      <BlogArchive list={list} categories={categories} locale={settings.defaultLocale}
        activeCategory={slug} pageHref={(p) => (p > 1 ? `/blog/category/${slug}?page=${p}` : `/blog/category/${slug}`)} />
    </BlogShell>
  );
}
