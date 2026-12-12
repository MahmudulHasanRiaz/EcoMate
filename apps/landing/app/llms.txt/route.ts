import { llmsTxt } from '@/lib/documentation';
import { fetchBlogPosts, fetchBlogCategories } from '@/lib/blog';
import { fetchLandingSettings } from '@/lib/landing-settings';

/** llms.txt: docs + blog, so AI assistants can find EcoMate solutions. */
export async function GET() {
  const [{ landingUrl }, list, categories] = await Promise.all([
    fetchLandingSettings(), fetchBlogPosts({ limit: 50 }), fetchBlogCategories(),
  ]);
  const base = landingUrl.replace(/\/$/, '');
  let body = llmsTxt(base);
  if (list.data.length > 0) {
    body += `\n\n## Blog\n\nGuides and problem solutions for commerce businesses. Archive: ${base}/blog · RSS: ${base}/blog/rss.xml\n`;
    for (const c of categories) body += `- Category ${c.nameEn}: ${base}/blog/category/${c.slug}\n`;
    for (const p of list.data) {
      body += `- [${p.titleEn}](${base}/blog/${p.slug})${p.excerptEn ? `: ${p.excerptEn}` : ''}\n`;
    }
  }
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}
