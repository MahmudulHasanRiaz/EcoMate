import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'Documentation — EcoMate' : 'Documentation — EcoMate',
    description: locale === 'bn' ? 'EcoMate ব্যবহারের গাইড — শুরু থেকে API পর্যন্ত।' : 'EcoMate guides — from getting started to the API.',
  };
}

export default function Page() {
  return <PublicSite view="docs" />;
}
