import { fetchBlogPosts } from '@/lib/blog';
import { fetchLandingSettings } from '@/lib/landing-settings';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** RSS 2.0 feed of published posts — readers, aggregators, AI crawlers. */
export async function GET() {
  const [list, settings] = await Promise.all([fetchBlogPosts({ limit: 50 }), fetchLandingSettings()]);
  const base = settings.landingUrl.replace(/\/$/, '');
  const items = list.data.map((p) => `    <item>
      <title>${esc(p.titleEn)}</title>
      <link>${base}/blog/${p.slug}</link>
      <guid isPermaLink="true">${base}/blog/${p.slug}</guid>
      <description>${esc(p.excerptEn || p.seoDescEn || '')}</description>
      ${p.category ? `<category>${esc(p.category.nameEn)}</category>` : ''}
      ${p.author ? `<author>${esc(p.author)}</author>` : ''}
      <pubDate>${new Date(p.publishedAt || p.createdAt).toUTCString()}</pubDate>
    </item>`).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>EcoMate Blog</title>
  <link>${base}/blog</link>
  <description>Guides and solutions to grow your commerce business.</description>
  <language>en-bd</language>
${items}
</channel></rss>`;
  return new Response(xml, { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
}
