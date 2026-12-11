import { LandingV3 } from '@/components/v3/LandingV3';
import { LandingProvider } from '@/components/shell/LandingProvider';
import { fetchBranding } from '@/lib/branding';
import { fetchPublicCaseStudies } from '@/lib/case-studies';
import { fetchPublicClientReviews } from '@/lib/client-reviews';
import { fetchManagedLandingContent } from '@/lib/landing-content';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { fetchPublicPlans } from '@/lib/plans';

/**
 * SaaS landing home: the v3 design (ported from EcoMate-Landing) with
 * live plans, managed content, managed branding, client reviews, and
 * the console's default locale. All fetches never throw — a downed
 * platform API yields no pricing section, built-in fallback copy, env
 * branding, and the English default locale, never a failed page.
 *
 * Streaming (speed overhaul 2026-12-07): only the SHELL data is
 * awaited — managed content, branding, settings (all Data-Cache
 * cached, 5 min). Plans, reviews and case studies are started here
 * but passed as PROMISES: LandingV3 resolves them inside <Suspense>
 * boundaries (`use()`), so the header + hero + static sections paint
 * immediately behind exact-match skeletons instead of the whole page
 * waiting on the slowest platform-API call. The case-study list is
 * fetched only to resolve review caseStudyIds to slugs for the
 * text-review links (cached, 5 min).
 */
export default async function HomePage() {
  const [managed, branding, settings] = await Promise.all([
    fetchManagedLandingContent(),
    fetchBranding(),
    fetchLandingSettings(),
  ]);
  const { platformName, logoUrl } = branding;
  // Started, not awaited — streaming promises for the Suspense islands.
  const plansPromise = fetchPublicPlans();
  const reviewsPromise = fetchPublicClientReviews();
  const caseStudySlugsPromise = fetchPublicCaseStudies().then((studies) => {
    const slugs: Record<string, string> = {};
    for (const study of studies) slugs[study.id] = study.slug;
    return slugs;
  });

  return (
    <LandingProvider
      initialLocale={settings.defaultLocale}
      managed={managed}
      branding={{ siteName: platformName, logoUrl: logoUrl ?? '' }}
    >
      <LandingV3
        plans={plansPromise}
        reviews={reviewsPromise}
        caseStudySlugs={caseStudySlugsPromise}
      />
    </LandingProvider>
  );
}
