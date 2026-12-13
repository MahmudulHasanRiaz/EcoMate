import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'আমাদের সম্পর্কে — EcoMate' : 'About — EcoMate',
    description: locale === 'bn' ? 'বাংলাদেশের বিক্রেতাদের পাশে থেকে তৈরি EcoMate।' : 'EcoMate, built beside Bangladeshi sellers.',
  };
}

export default function Page() {
  return <PublicSite view="about" />;
}
