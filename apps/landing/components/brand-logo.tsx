import Link from 'next/link';
import { fetchBranding } from '@/lib/branding';
import { BrandWordmark, EcoMateMark } from './brand-mark';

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
  const { platformName, logoUrl } = await fetchBranding();
  const hasCustomLogo = Boolean(logoUrl);
  return (
    <Link className="mk-logo" href="/" aria-label={platformName}>
      {hasCustomLogo ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          className="mk-logo-img"
          src={logoUrl}
          alt=""
          width={26}
          height={26}
        />
      ) : (
        <span className="mk-logo-mark">
          <EcoMateMark />
        </span>
      )}
      <BrandWordmark name={platformName} twoTone={!hasCustomLogo} />
    </Link>
  );
}
