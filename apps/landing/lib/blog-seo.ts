import type { PublicBlogPost } from './blog';
/** JSON-LD builders: search + AI answer engines read these directly. */
export function blogPostingLd(post: PublicBlogPost, base: string, image?: string | null) {
  const url = `${base}/blog/${post.slug}`;
  return {
    '@context': 'https://schema.org', '@type': 'BlogPosting',
    headline: post.titleEn, alternativeHeadline: post.titleBn || undefined,
    description: post.seoDescEn || post.excerptEn || undefined,
    inLanguage: ['en', 'bn'], url, mainEntityOfPage: url,
    datePublished: post.publishedAt || post.createdAt, dateModified: post.updatedAt,
    author: { '@type': post.author ? 'Person' : 'Organization', name: post.author || 'EcoMate' },
    publisher: { '@type': 'Organization', name: 'EcoMate', url: base },
    image: image || undefined,
    articleSection: post.category?.nameEn,
    keywords: post.tags.map((t) => t.nameEn).join(', ') || undefined,
  };
}
export function breadcrumbLd(items: { name: string; url: string }[]) {
  return { '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: items.map((it, i) => ({ '@type': 'ListItem', position: i + 1, name: it.name, item: it.url })) };
}
export function blogLd(base: string, posts: PublicBlogPost[]) {
  return { '@context': 'https://schema.org', '@type': 'Blog', name: 'EcoMate Blog', url: `${base}/blog`,
    publisher: { '@type': 'Organization', name: 'EcoMate', url: base },
    blogPost: posts.slice(0, 20).map((p) => ({ '@type': 'BlogPosting', headline: p.titleEn, url: `${base}/blog/${p.slug}`, datePublished: p.publishedAt || p.createdAt })) };
}
