import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'Blog — EcoMate' : 'Blog — EcoMate',
    description: locale === 'bn' ? 'ব্যবসা বাড়ানোর গাইড — বাস্তব সমস্যার বাস্তব সমাধান।' : 'Guides to grow your business — real solutions to real problems.', alternates: { types: { 'application/rss+xml': '/blog/rss.xml' } },
  };
}

export default function Page() {
  return <PublicSite view="blog" />;
}
