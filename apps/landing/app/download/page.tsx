import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'Download Apps — EcoMate' : 'Download Apps — EcoMate',
    description: locale === 'bn' ? 'সব ডিভাইসে EcoMate — Android, iOS, Windows, macOS, Web।' : 'EcoMate on every device — Android, iOS, Windows, macOS, Web.',
  };
}

export default function Page() {
  return <PublicSite view="download" />;
}
