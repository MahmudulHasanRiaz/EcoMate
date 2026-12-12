import Link from 'next/link';
import type { BlogListPage, PublicBlogCategory } from '@/lib/blog';
import type { Locale } from '@/lib/landingTypes';
import { BlogArchiveView } from '@/app/blog/blog-archive-view';

/**
 * Premium blog archive body, shared by /blog and /blog/category/[slug]
 * (proper post-name permalink per category). Search is a plain GET
 * form — works without JS, indexable, shareable.
 */
export function BlogArchive({ list, categories, locale, activeCategory, search, tag, pageHref }: {
  list: BlogListPage; categories: PublicBlogCategory[]; locale: Locale;
  activeCategory?: string; search?: string; tag?: string;
  pageHref: (page: number) => string;
}) {
  const bn = locale === 'bn';
  return (
    <div className="mk-blog-wrap">
      <header className="mk-blog-hero">
        <p className="eyebrow">{bn ? 'EcoMate ব্লগ' : 'EcoMate Blog'}</p>
        <h1>{bn ? 'ব্যবসা বাড়ানোর গাইড ও সমাধান' : 'Guides and solutions to grow your business'}</h1>
        <p className="mk-blog-intro">{bn
          ? 'অর্ডার, কুরিয়ার, ইনভেন্টরি, মার্কেটিং — প্রতিদিনের সমস্যার ব্যবহারিক সমাধান, EcoMate টিমের কাছ থেকে।'
          : 'Practical answers for orders, courier, inventory and marketing — from the team building EcoMate.'}</p>
        <form className="mk-blog-search" action="/blog" method="get" role="search">
          <input type="search" name="search" defaultValue={search ?? ''}
            placeholder={bn ? 'সমস্যা বা বিষয় খুঁজুন…' : 'Search a problem or topic…'}
            aria-label={bn ? 'ব্লগ খুঁজুন' : 'Search the blog'} />
          <button type="submit">{bn ? 'খুঁজুন' : 'Search'}</button>
        </form>
      </header>
      {categories.length > 0 && (
        <nav className="mk-blog-filters" aria-label="Blog categories">
          <Link className="mk-blog-chip" data-on={!activeCategory || undefined} href="/blog">{bn ? 'সব' : 'All'}</Link>
          {categories.map((c) => (
            <Link key={c.id} className="mk-blog-chip" data-on={activeCategory === c.slug || undefined}
              href={`/blog/category/${c.slug}`}>
              {(bn ? c.nameBn : c.nameEn) || c.nameEn} ({c.postCount})
            </Link>
          ))}
        </nav>
      )}
      {tag && <p className="mk-blog-tag-filter">#{tag} · <Link href="/blog">{bn ? 'ফিল্টার মুছুন' : 'Clear filter'}</Link></p>}
      <BlogArchiveView posts={list.data} defaultLocale={locale} />
      {list.meta.totalPages > 1 && (
        <nav className="mk-blog-pager" aria-label="Blog pages">
          {list.meta.page > 1 ? <Link className="mk-btn mk-btn-sm" href={pageHref(list.meta.page - 1)}>← {bn ? 'নতুন পোস্ট' : 'Newer posts'}</Link> : <span />}
          <span className="mk-blog-pager-info">{list.meta.page} / {list.meta.totalPages}</span>
          {list.meta.page < list.meta.totalPages ? <Link className="mk-btn mk-btn-sm" href={pageHref(list.meta.page + 1)}>{bn ? 'পুরনো পোস্ট' : 'Older posts'} →</Link> : <span />}
        </nav>
      )}
      <aside className="mk-blog-cta">
        <h2>{bn ? 'সমস্যাটা EcoMate-এই সমাধান করুন' : 'Solve it inside EcoMate'}</h2>
        <p>{bn ? '১৪ দিন ফ্রি ট্রায়াল, কার্ড লাগবে না। সব core feature খোলা।' : '14-day free trial, no card required. Every core feature open.'}</p>
        <div className="mk-blog-cta-row">
          <Link className="mk-btn mk-btn-primary" href="/signup">{bn ? 'ফ্রি ট্রায়াল শুরু করুন' : 'Start free trial'}</Link>
          <Link className="mk-btn" href="/pricing">{bn ? 'Pricing দেখুন' : 'See pricing'}</Link>
        </div>
      </aside>
    </div>
  );
}
