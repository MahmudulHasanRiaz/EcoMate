import type { Metadata } from 'next';
import { PublicSite, resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return {
    title: locale === 'bn' ? 'দাম — EcoMate' : 'Pricing — EcoMate',
    description: locale === 'bn' ? 'প্রতিটি plan-এ সমান core feature সুবিধা — পার্থক্য শুধু order credit-এ। Module আলাদা দামে।' : 'Same core features on every plan — only order credit differs. Modules are priced separately.',
  };
}

export default function Page() {
  return <PublicSite view="pricing" />;
}
