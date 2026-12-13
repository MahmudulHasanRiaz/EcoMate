import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'সাধারণ জিজ্ঞাসা — EcoMate' : 'FAQ — EcoMate',
    description: locale === 'bn' ? 'EcoMate নিয়ে সাধারণ প্রশ্ন ও উত্তর।' : 'Common questions about EcoMate, answered.',
  };
}

export default function Page() {
  return <PublicSite view="faq" />;
}
