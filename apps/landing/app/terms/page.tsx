import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'Terms of Service — EcoMate' : 'Terms of Service — EcoMate',
    description: locale === 'bn' ? 'EcoMate terms of service.' : 'EcoMate terms of service.',
    // Meta validates this URL from App Settings; legal pages opt out of
    // the site-wide indexing kill-switch (see app/robots.ts).
    robots: { index: true, follow: false },
  };
}

export default function Page() {
  return <PublicSite view="legal" legalDoc="terms" />;
}
