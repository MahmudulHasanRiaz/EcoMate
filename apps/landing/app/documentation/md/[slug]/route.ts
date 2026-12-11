import { docMarkdown, getDocSection } from '@/lib/documentation';

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  const section = getDocSection(slug);
  if (!section) return new Response('Not found', { status: 404 });
  return new Response(docMarkdown(section), {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  });
}
