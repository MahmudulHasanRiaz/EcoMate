import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'EcoMate — অর্ডার থেকে ডেলিভারি, পুরো ব্যবসা এক পর্দায়' : 'EcoMate — Your whole business on one screen',
    description: locale === 'bn' ? 'বাংলাদেশের ই-কমার্সের জন্য অর্ডার, স্টক, কুরিয়ার ও পেমেন্ট ম্যানেজমেন্ট। প্রতিটি plan-এ সমান core feature, ফ্রি trial দিয়ে শুরু করুন।' : 'Order, stock, courier and payment management for Bangladeshi e-commerce. Same core features on every plan — start with a free trial.',
  };
}

export default function Page() {
  return <PublicSite view="home" />;
}
