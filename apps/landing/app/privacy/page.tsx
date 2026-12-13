import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'Privacy Policy — EcoMate' : 'Privacy Policy — EcoMate',
    description: locale === 'bn' ? 'EcoMate privacy policy.' : 'EcoMate privacy policy.',
  };
}

export default function Page() {
  return <PublicSite view="legal" />;
}
