import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'Features — EcoMate' : 'Features — EcoMate',
    description: locale === 'bn' ? 'যা যা পাচ্ছেন, এক জায়গায় — সব feature এক নজরে।' : 'Everything you get, in one place.',
  };
}

export default function Page() {
  return <PublicSite view="features" />;
}
