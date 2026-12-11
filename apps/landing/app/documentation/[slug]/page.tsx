import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { SiteHeader } from '@/components/site-header';
import { DocBody, DocShell } from '@/components/documentation';
import {
  DOC_SECTIONS,
  docMarkdown,
  getDocSection,
} from '@/lib/documentation';

export function generateStaticParams() {
  return DOC_SECTIONS.map((s) => ({ slug: s.slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const section = getDocSection(slug);
  if (!section) return {};
  return {
    title: `${section.title} — EcoMate Documentation`,
    description: section.summary,
  };
}

export default async function DocumentationSectionPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const section = getDocSection(slug);
  if (!section) notFound();
  return (
    <>
      <SiteHeader />
      <DocShell section={section} markdown={docMarkdown(section)}>
        <p className="eyebrow">Documentation</p>
        <h1>{section.title}</h1>
        <p className="mk-doc-lede">{section.summary}</p>
        <DocBody body={section.body} />
      </DocShell>
    </>
  );
}
