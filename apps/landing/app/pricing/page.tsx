import type { Metadata } from 'next';
import { fetchPublicAddOns, fetchPublicPlans } from '@/lib/plans';
import { PricingBuilder } from '@/components/pricing/PricingBuilder';
export const metadata: Metadata = { title: 'Pricing — EcoMate', description: 'EcoMate plans: same core features in every plan, only order credit differs.' };
export default async function PricingPage(){
  const [plans, addOns] = await Promise.all([fetchPublicPlans(), fetchPublicAddOns()]);
  return <main><PricingBuilder plans={plans} addOns={addOns}/></main>;
}
