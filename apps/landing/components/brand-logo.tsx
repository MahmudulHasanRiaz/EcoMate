import Link from 'next/link';
import { fetchBranding } from '@/lib/branding';
import { BrandWordmark, EcoMateLockup, EcoMateMark } from './brand-mark';

/**
 * Brand mark for the site header. Renders the operator-managed logo
 * image (GET /public/branding, with env fallback) when one is
 * configured, otherwise the EcoMate V2 leaf mark (theme-aware: brand
 * blue on light, #5B8CFF on dark) with the two-tone Plus Jakarta Sans
 * wordmark. Styled on the v3 mk-logo classes. Async server component —
 * the fetch is cached (5-minute revalidate, 'branding' tag) so it
 * costs nothing per page.
 */
export async function BrandLogo() {
  const { platformName, logoUrl, logoDarkUrl } = await fetchBranding();
  const hasCustomLogo = Boolean(logoUrl);
  return (
    <Link className="mk-logo" href="/" aria-label={platformName}>
      {hasCustomLogo ? (
        // eslint-disable-next-line @next/next/no-img-element
        logoDarkUrl ? (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="mk-logo-img-wide logo-light-only" src={logoUrl} alt={platformName} />
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="mk-logo-img-wide logo-dark-only" src={logoDarkUrl} alt="" aria-hidden />
          </>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="mk-logo-img-wide" src={logoUrl} alt={platformName} />
        )
      ) : platformName.toLowerCase() === 'ecomate' ? (
        <EcoMateLockup />
      ) : (
        <>
          <span className="mk-logo-mark">
            <EcoMateMark />
          </span>
          <BrandWordmark name={platformName} twoTone={false} />
        </>
      )}
    </Link>
  );
}
