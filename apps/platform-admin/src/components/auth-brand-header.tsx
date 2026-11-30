import { EcoMateLogo } from '../assets/ecomate-logo';
import { useBranding } from '../lib/branding';

/**
 * The brand header INSIDE the auth card, at its very top and
 * centered — like the tenant admin login (AuthBrandHeader). Nothing
 * brand-related sits above the card on the page anymore.
 *
 * The platform's configured logo (GET /public/branding) wins when
 * one is set; otherwise the EcoMate V2 leaf mark sits above the
 * "EcoMate" name. There is NO tagline line under the name: the name
 * alone is the header (same rule as the tenant admin login, round 2
 * — the "Admin Dashboard" line was just extra text).
 */
export function AuthBrandHeader() {
  const { platformName, logoUrl } = useBranding();
  const name = platformName || 'EcoMate';

  if (logoUrl) {
    return (
      <div className="auth-brand-header">
        <img
          className="auth-brand-logo-img"
          src={logoUrl}
          alt={`${name} logo`}
        />
        <h1>{name}</h1>
      </div>
    );
  }

  return (
    <div className="auth-brand-header">
      <EcoMateLogo className="auth-brand-logo" aria-label="EcoMate" />
      <h1>{name}</h1>
    </div>
  );
}
