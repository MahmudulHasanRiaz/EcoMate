import type { Metadata } from 'next';
import { Baloo_Da_2 } from 'next/font/google';
import { fetchPublicAddOns, fetchPublicPlans } from '@/lib/plans';
import { PricingBuilder } from '@/components/pricing/PricingBuilder';

// Heading font of the approved pricing preview space.
const baloo = Baloo_Da_2({ subsets: ['bengali', 'latin'], weight: ['600', '700', '800'], variable: '--font-baloo' });

export const metadata: Metadata = { title: 'Pricing — EcoMate', description: 'EcoMate plans: same core features in every plan, only order credit differs.' };
export default async function PricingPage() {
  const [plans, addOns] = await Promise.all([fetchPublicPlans(), fetchPublicAddOns()]);
  return <main className={baloo.variable}><PricingBuilder plans={plans} addOns={addOns} /></main>;
}
