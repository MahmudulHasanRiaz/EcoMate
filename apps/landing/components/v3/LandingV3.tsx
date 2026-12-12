'use client';

/**
 * v3 landing composition — a visual replacement matching `draft/Main.dc.html`.
 *
 * Section order, ids, spacing and the dark-first system mirror the mockup.
 * Every string renders from `useLanding()` content (built-in fallback
 * merged with managed rows per locale). Interactive demos hold local
 * state only; the lead form posts to the platform's `/public/leads`.
 *
 * SaaS adaptation: live plans arrive as a prop (fetched server-side by
 * the page) and flow into MkPricing; the section hides itself when the
 * platform API is down and no plans exist.
 *
 * Streaming (speed overhaul 2026-12-07): plans / reviews / case-study
 * slugs arrive as PROMISES, not awaited data. The header, hero and all
 * static sections paint immediately; PricingIsland and ReviewsIsland
 * resolve their promise inside a <Suspense> boundary (`use()`), showing
 * an exact-match skeleton (SectionSkeletons.tsx — same shell, heading,
 * grid and card geometry, zero layout shift) until the data lands. The
 * fetch functions never throw, so the promises never reject and no
 * error boundary is needed for these islands.
 *
 * Preload (2026-12-12): below-the-fold sections are code-split with
 * next/dynamic (SSR kept, so content/SEO/design are unchanged) and
 * their chunks are preloaded on idle right after first paint, so by
 * the time the visitor scrolls the next section is already here.
 * The header nav also prefetches /pricing (next/link).
 */
import React, { Suspense, use, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { useLanding } from '@/components/shell/useLanding';
import { Reveal } from '@/components/motion/Reveal';
import type { PublicClientReview } from '@/lib/client-reviews';
import { staggerDelayMs } from '@/lib/motion';
import type { PublicPlan } from '@/lib/plans';
import { MkDock, MkFooter, MkHeader } from './Chrome';
import { MkHero } from './Hero';
import { PricingSkeleton, ReviewsSkeleton } from './SectionSkeletons';

// Below-the-fold sections: split into their own chunks (SSR on) and
// preloaded on idle below, so the hero paints without carrying the
// whole page's JS, and scrolling never waits on a section chunk.
const loadOps = () => import('./Ops');
const loadGrowth = () => import('./Growth');
const loadPricing = () => import('./Pricing');
const loadClosing = () => import('./Closing');
const loadTextReviews = () => import('./TextReviews');
const loadVideoReviews = () => import('./VideoReviews');
const MkFragmented = dynamic(() => loadOps().then((m) => m.MkFragmented));
const MkPacking = dynamic(() => loadOps().then((m) => m.MkPacking));
const MkRevenue = dynamic(() => loadOps().then((m) => m.MkRevenue));
const MkLogistics = dynamic(() => loadOps().then((m) => m.MkLogistics));
const MkAdDefense = dynamic(() => loadOps().then((m) => m.MkAdDefense));
const MkStores = dynamic(() => loadOps().then((m) => m.MkStores));
const MkOmnichannel = dynamic(() => loadGrowth().then((m) => m.MkOmnichannel));
const MkFinance = dynamic(() => loadGrowth().then((m) => m.MkFinance));
const MkTeam = dynamic(() => loadGrowth().then((m) => m.MkTeam));
const MkInfra = dynamic(() => loadGrowth().then((m) => m.MkInfra));
const MkGettingStarted = dynamic(() => loadGrowth().then((m) => m.MkGettingStarted));
const MkPricing = dynamic(() => loadPricing().then((m) => m.MkPricing), {
  loading: () => <PricingSkeleton />,
});
const MkFaq = dynamic(() => loadClosing().then((m) => m.MkFaq));
const MkLeadForm = dynamic(() => loadClosing().then((m) => m.MkLeadForm));
const MkTextReviews = dynamic(() =>
  loadTextReviews().then((m) => m.MkTextReviews),
);
const MkVideoReviews = dynamic(() =>
  loadVideoReviews().then((m) => m.MkVideoReviews),
);

/** Preload every below-fold section chunk + the pricing/signup
 * routes once the browser is idle after first paint. */
function usePreloadNextSections() {
  const router = useRouter();
  useEffect(() => {
    let cancelled = false;
    const preload = () => {
      if (cancelled) return;
      void loadOps();
      void loadGrowth();
      void loadPricing();
      void loadClosing();
      void loadTextReviews();
      void loadVideoReviews();
      router.prefetch('/pricing');
      router.prefetch('/signup');
    };
    const ric = (
      window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      }
    ).requestIdleCallback;
    if (ric) {
      const id = ric(preload, { timeout: 2500 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback?.(id);
      };
    }
    const id = window.setTimeout(preload, 1200);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [router]);
}

/**
 * Pricing island: resolves the plans promise behind Suspense. Reports
 * back whether any plan exists so the header/footer can apply the
 * R-PRICING-NAV rule (no plans → no dead #pricing link). Defaults to
 * "has pricing" until resolved, so the common case never shifts.
 */
function PricingIsland({
  plansPromise,
  onResolved,
}: {
  plansPromise: Promise<PublicPlan[]>;
  onResolved: (hasPlans: boolean) => void;
}) {
  const rawPlans = use(plansPromise);
  // The API serializes Prisma Decimal prices as strings ("1500"); the
  // display helpers expect numbers. Normalize defensively — a numeric
  // price passes through unchanged.
  const plans = rawPlans.map((plan) => ({
    ...plan,
    price:
      typeof plan.price === 'string' ? Number(plan.price) : plan.price,
  }));
  useEffect(() => {
    onResolved(plans.length > 0);
  }, [plans, onResolved]);
  return <MkPricing plans={plans} />;
}

/**
 * Reviews island: resolves reviews + case-study slugs behind one
 * Suspense boundary (one skeleton for the whole proof area, so the
 * heading never duplicates or jumps). Video reviews render the
 * slider with the proof heading; text reviews carry the heading only
 * when the video section is not showing above them.
 */
function ReviewsIsland({
  reviewsPromise,
  caseStudySlugsPromise,
  isVisible,
}: {
  reviewsPromise: Promise<PublicClientReview[]>;
  caseStudySlugsPromise: Promise<Record<string, string>>;
  isVisible: (id: string) => boolean;
}) {
  const reviews = use(reviewsPromise);
  const caseStudySlugs = use(caseStudySlugsPromise);
  const videoReviews = reviews.filter((review) =>
    review.effectiveFormat.startsWith('video_'),
  );
  const textReviews = reviews.filter(
    (review) => !review.effectiveFormat.startsWith('video_'),
  );
  const videoSectionShows =
    isVisible('videoReviews') && videoReviews.length > 0;
  return (
    <>
      {videoSectionShows && (
        <Reveal delay={staggerDelayMs(1)}>
          <MkVideoReviews reviews={videoReviews} />
        </Reveal>
      )}
      {isVisible('textReviews') && (
        <Reveal delay={staggerDelayMs(1)}>
          <MkTextReviews
            reviews={textReviews}
            caseStudySlugs={caseStudySlugs}
            standalone={!videoSectionShows}
          />
        </Reveal>
      )}
    </>
  );
}

export function LandingV3({
  plans,
  reviews,
  caseStudySlugs,
}: {
  /** Live plans — a promise so the shell streams before it resolves. */
  plans: Promise<PublicPlan[]>;
  /** Live client reviews — a promise so the shell streams before it resolves. */
  reviews: Promise<PublicClientReview[]>;
  /** caseStudyId → slug — a promise so the shell streams before it resolves. */
  caseStudySlugs: Promise<Record<string, string>>;
}) {
  const { locale, content } = useLanding();
  usePreloadNextSections();
  // Mobile nav drawer state lives here so the dock can hide while it is open.
  const [drawerOpen, setDrawerOpen] = useState(false);
  // R-PRICING-NAV, extended: the #pricing nav/footer link drops when
  // there are no public plans OR when pricing is hidden in the CMS.
  // Assumed present until the plans promise resolves, so the common
  // case never shifts; the API-down edge case hides the link on resolve.
  const [hasPlans, setHasPlans] = useState(true);
  // Section visibility (CMS Batch 2, item 11): a missing id — or no
  // managed map at all — means VISIBLE. Walkthrough is not a
  // top-level section: it hides inside MkLeadForm (Closing), from
  // the same map. The retired proof/videoSection ids are ignored —
  // the proof section now splits into videoReviews + textReviews.
  const isVisible = (id: string) => content.visibility?.[id] !== false;
  const hasPricing = hasPlans && isVisible('pricing');

  return (
    // D3 locale transition: key remounts on locale switch so the page-enter fade +
    // hero entrance replay (opacity/transform only — no layout shift, no CLS cost).
    <div
      key={locale}
      className={`mk-page motion-page-enter ${locale === 'bn' ? 'font-bangla' : ''}`}
    >
      <MkHeader
        drawerOpen={drawerOpen}
        onDrawerChange={setDrawerOpen}
        hasPricing={hasPricing}
      />
      <main>
        <MkHero />
        {isVisible('fragmented') && (
          <Reveal delay={staggerDelayMs(0)}>
            <MkFragmented />
          </Reveal>
        )}
        {isVisible('packing') && (
          <Reveal delay={staggerDelayMs(1)}>
            <MkPacking />
          </Reveal>
        )}
        {isVisible('revenue') && (
          <Reveal delay={staggerDelayMs(2)}>
            <MkRevenue />
          </Reveal>
        )}
        {isVisible('logistics') && (
          <Reveal delay={staggerDelayMs(1)}>
            <MkLogistics />
          </Reveal>
        )}
        {isVisible('adDefense') && (
          <Reveal delay={staggerDelayMs(2)}>
            <MkAdDefense />
          </Reveal>
        )}
        {isVisible('stores') && (
          <Reveal delay={staggerDelayMs(1)}>
            <MkStores />
          </Reveal>
        )}
        {isVisible('omnichannel') && (
          <Reveal delay={staggerDelayMs(2)}>
            <MkOmnichannel />
          </Reveal>
        )}
        {isVisible('finance') && (
          <Reveal delay={staggerDelayMs(1)}>
            <MkFinance />
          </Reveal>
        )}
        {isVisible('team') && (
          <Reveal delay={staggerDelayMs(2)}>
            <MkTeam />
          </Reveal>
        )}
        {isVisible('infra') && (
          <Reveal delay={staggerDelayMs(1)}>
            <MkInfra />
          </Reveal>
        )}
        {isVisible('gettingStarted') && (
          <Reveal delay={staggerDelayMs(2)}>
            <MkGettingStarted />
          </Reveal>
        )}
        {(isVisible('videoReviews') || isVisible('textReviews')) && (
          <Suspense fallback={<ReviewsSkeleton />}>
            <ReviewsIsland
              reviewsPromise={reviews}
              caseStudySlugsPromise={caseStudySlugs}
              isVisible={isVisible}
            />
          </Suspense>
        )}
        {isVisible('pricing') && (
          <Suspense fallback={<PricingSkeleton />}>
            <PricingIsland
              plansPromise={plans}
              onResolved={setHasPlans}
            />
          </Suspense>
        )}
        {isVisible('faq') && (
          <Reveal delay={staggerDelayMs(1)}>
            <MkFaq />
          </Reveal>
        )}
        {isVisible('leadForm') && (
          <Reveal delay={staggerDelayMs(0)}>
            <MkLeadForm />
          </Reveal>
        )}
      </main>
      <MkFooter hasPricing={hasPricing} />
      <MkDock drawerOpen={drawerOpen} />
    </div>
  );
}
