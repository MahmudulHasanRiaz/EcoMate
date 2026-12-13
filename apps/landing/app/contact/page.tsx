import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'যোগাযোগ — EcoMate' : 'Contact — EcoMate',
    description: locale === 'bn' ? 'কথা বলুন আমাদের সাথে — demo, sales ও support।' : 'Talk to us — demo, sales and support.',
  };
}

export default function Page() {
  return <PublicSite view="contact" />;
}
