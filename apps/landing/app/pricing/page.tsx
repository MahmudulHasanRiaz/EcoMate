import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Baloo_Da_2 } from 'next/font/google';
import { fetchPublicAddOns, fetchPublicPlans } from '@/lib/plans';
import { fetchBranding } from '@/lib/branding';
import { fetchManagedLandingContent } from '@/lib/landing-content';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { LandingProvider } from '@/components/shell/LandingProvider';
import { PricingChrome, PricingIsland } from '@/components/pricing/PricingChrome';
import { PricingSkeleton } from '@/components/pricing/PricingSkeleton';

// Heading font of the approved pricing preview space.
const baloo = Baloo_Da_2({ subsets: ['bengali', 'latin'], weight: ['600', '700', '800'], variable: '--font-baloo' });

export const metadata: Metadata = { title: 'Pricing — EcoMate', description: 'EcoMate plans: same core features in every plan, only order credit differs.' };

/**
 * Pricing page: main landing header/footer/dock (PricingChrome)
 * around the approved preview body. Only the shell data is awaited;
 * plans/add-ons stream in behind the whole-page skeleton, exactly
 * like the home page islands.
 */
export default async function PricingPage() {
  const [managed, branding, settings] = await Promise.all([
    fetchManagedLandingContent(),
    fetchBranding(),
    fetchLandingSettings(),
  ]);
  const { platformName, logoUrl } = branding;
  const plansPromise = fetchPublicPlans();
  const addOnsPromise = fetchPublicAddOns();
  return (
    <LandingProvider
      initialLocale={settings.defaultLocale}
      managed={managed}
      branding={{ siteName: platformName, logoUrl: logoUrl ?? '' }}
    >
      <div className={baloo.variable}>
        <PricingChrome>
          <Suspense fallback={<PricingSkeleton />}>
            <PricingIsland plansPromise={plansPromise} addOnsPromise={addOnsPromise} />
          </Suspense>
        </PricingChrome>
      </div>
    </LandingProvider>
  );
}
