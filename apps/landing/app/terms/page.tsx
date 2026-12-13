import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'Terms of Service — EcoMate' : 'Terms of Service — EcoMate',
    description: locale === 'bn' ? 'EcoMate terms of service.' : 'EcoMate terms of service.',
  };
}

export default function Page() {
  return <PublicSite view="legal" />;
}
