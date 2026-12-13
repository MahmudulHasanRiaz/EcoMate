import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'Pricing — EcoMate' : 'Pricing — EcoMate',
    description: locale === 'bn' ? 'প্রতিটি plan-এ সমান feature সুবিধা — পার্থক্য শুধু order credit-এ।' : 'Same features on every plan — only order credit differs.',
  };
}

export default function Page() {
  return <PublicSite view="pricing" />;
}
