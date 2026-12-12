'use client';

/**
 * Pricing page chrome: the SAME header / footer / mobile dock as the
 * main landing (MkHeader/MkFooter/MkDock from v3/Chrome), wrapped
 * around the approved pricing preview body. Drawer state lives here
 * so the dock hides while the mobile nav is open, exactly like
 * LandingV3. Also hosts the streaming island: plans/add-ons arrive
 * as promises and resolve behind the pricing skeleton, so the shell
 * paints immediately.
 */
import React, { use, useState } from 'react';
import dynamic from 'next/dynamic';
import { useLanding } from '@/components/shell/useLanding';
import { MkDock, MkFooter, MkHeader } from '@/components/v3/Chrome';
import type { PublicAddOn, PublicPlan } from '@/lib/plans';
import { PricingSkeleton } from './PricingSkeleton';

// The builder (sliders/modules/showcase) is its own chunk, streamed
// in behind the whole-page skeleton; SSR stays on for content/SEO.
const PricingBuilder = dynamic(
  () => import('./PricingBuilder').then((m) => m.PricingBuilder),
  { loading: () => <PricingSkeleton /> },
);

export function PricingChrome({ children }: { children: React.ReactNode }) {
  const { locale } = useLanding();
  const [drawerOpen, setDrawerOpen] = useState(false);
  return (
    <div
      key={locale}
      className={`mk-page motion-page-enter ${locale === 'bn' ? 'font-bangla' : ''}`}
    >
      <MkHeader drawerOpen={drawerOpen} onDrawerChange={setDrawerOpen} hasPricing />
      <main>{children}</main>
      <MkFooter hasPricing />
      <MkDock drawerOpen={drawerOpen} />
    </div>
  );
}

/** Streaming island: resolves the plans/add-ons promises behind Suspense. */
export function PricingIsland({
  plansPromise,
  addOnsPromise,
}: {
  plansPromise: Promise<PublicPlan[]>;
  addOnsPromise: Promise<PublicAddOn[]>;
}) {
  const plans = use(plansPromise);
  const addOns = use(addOnsPromise);
  return <PricingBuilder plans={plans} addOns={addOns} />;
}
