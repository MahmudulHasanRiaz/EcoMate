import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteHeader } from '@/components/site-header';
import { DocShell } from '@/components/documentation';
import { DOC_SECTIONS, llmsTxt } from '@/lib/documentation';

export const metadata: Metadata = {
  title: 'Documentation — EcoMate',
  description:
    'Developer documentation for EcoMate: custom landing pages, storefront API, Custom Store Bridge, webhooks, tracking and the WordPress companion.',
};

export default function DocumentationPage() {
  return (
    <>
      <SiteHeader />
      <DocShell markdown={llmsTxt('')}>
        <p className="eyebrow">Documentation</p>
        <h1>Build on EcoMate</h1>
        <p className="mk-doc-lede">
          Everything a developer needs to build custom landing pages,
          storefronts and store connections for an EcoMate store. Your
          endpoint is the store&apos;s own address — ask the store owner for
          it. Every page is available as Markdown for AI tools.
        </p>
        <div className="mk-doc-cards">
          {DOC_SECTIONS.map((s) => (
            <Link
              key={s.slug}
              href={`/documentation/${s.slug}`}
              className="mk-doc-card"
            >
              <b>{s.title}</b>
              <span>{s.summary}</span>
            </Link>
          ))}
        </div>
      </DocShell>
    </>
  );
}
