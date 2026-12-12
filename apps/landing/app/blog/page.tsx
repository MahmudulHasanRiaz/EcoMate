import type { Metadata } from 'next';
import { fetchBlogCategories, fetchBlogPosts } from '@/lib/blog';
import { blogLd } from '@/lib/blog-seo';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { BlogShell } from '@/components/blog/BlogShell';
import { BlogArchive } from '@/components/blog/BlogArchive';

export const metadata: Metadata = {
  title: 'Blog — EcoMate',
  description: 'Guides, product news, and commerce lessons from the team building EcoMate.',
  alternates: { canonical: '/blog', types: { 'application/rss+xml': '/blog/rss.xml' } },
  openGraph: { title: 'Blog — EcoMate', type: 'website' },
};

export default async function BlogPage({ searchParams }: {
  searchParams: Promise<{ tag?: string; search?: string; page?: string }>;
}) {
  const params = await searchParams;
  const page = Math.max(1, Number(params.page) || 1);
  const [list, categories, settings] = await Promise.all([
    fetchBlogPosts({ page, limit: 12, tag: params.tag, search: params.search }),
    fetchBlogCategories(), fetchLandingSettings(),
  ]);
  const base = settings.landingUrl.replace(/\/$/, '');
  const pageHref = (p: number) => {
    const qs = new URLSearchParams();
    if (params.tag) qs.set('tag', params.tag);
    if (params.search) qs.set('search', params.search);
    if (p > 1) qs.set('page', String(p));
    const q = qs.toString(); return q ? `/blog?${q}` : '/blog';
  };
  return (
    <BlogShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(blogLd(base, list.data)) }} />
      <BlogArchive list={list} categories={categories} locale={settings.defaultLocale}
        search={params.search} tag={params.tag} pageHref={pageHref} />
    </BlogShell>
  );
}
