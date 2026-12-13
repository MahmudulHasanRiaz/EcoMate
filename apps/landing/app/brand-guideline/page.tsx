import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'Brand Guideline — EcoMate' : 'Brand Guideline — EcoMate',
    description: locale === 'bn' ? 'EcoMate V2 পরিচয় — লোগো, রং আর ফন্টের নিয়ম।' : 'EcoMate V2 identity — logo, colour and font rules.',
  };
}

export default function Page() {
  return <PublicSite view="brand" />;
}
