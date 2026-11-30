/**
 * Storefront brand mark resolution — a port of the tenant admin
 * login's `resolveBrandMark` (apps/admin/src/features/auth/branding.ts,
 * login round 3). The storefront footer brand block and the customer
 * login header render the SAME mark the storefront header renders for
 * this tenant, from the same display mode (`systems[0].display` —
 * the single source of truth, served by `GET /system-settings/branding`
 * as `display` and by `GET /storefront` as `systems`).
 *
 * Rules (identical to the admin login):
 * - 'logo': the store logo on its own; no logo set up → the EcoMate
 *   mark alone (name empty — logo-only mode hides the name).
 * - 'name+logo': the storefront favicon beside the store name; no
 *   favicon → the EcoMate mark above/beside the name.
 * - 'name': the bare name — but ONLY when the tenant actually has a
 *   brand image set up and chose not to display it. A tenant with NO
 *   brand image at all gets the EcoMate mark above/beside the name,
 *   never the bare name alone.
 * - No branding at all (fetch failed / still loading): the generic
 *   EcoMate mark, so the header never flashes a wrong brand and never
 *   shows a broken image.
 *
 * The EcoMate fallback is the V2 Polished three-leaf mark
 * (`components/EcoMateLogo`), never the old two-petal mark.
 */

export type BrandDisplay = 'name' | 'logo' | 'name+logo';

export type ResolvedBrandMarkKind =
  | 'logo'
  | 'favicon'
  | 'name'
  | 'ecomate'
  | 'generic';

export interface ResolvedBrandMark {
  kind: ResolvedBrandMarkKind;
  /** Tenant image URL — only for 'logo' / 'favicon'. */
  src: string;
  /** Store name — empty for 'logo'-mode ecomate and for 'generic'. */
  name: string;
}

export interface BrandMarkInput {
  display?: unknown;
  storeLogo?: unknown;
  storefrontFavicon?: unknown;
  name?: unknown;
}

/** Unknown / malformed display values are the storefront's own default: name only. */
export function normalizeBrandDisplay(value: unknown): BrandDisplay {
  return value === 'logo' || value === 'name+logo' ? value : 'name';
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function resolveBrandMark(input: BrandMarkInput): ResolvedBrandMark {
  const name = asTrimmedString(input.name);
  const display = normalizeBrandDisplay(input.display);
  // "Has a logo set up" = any brand image at all. A tenant that set
  // one up but chose name-only display keeps the bare name (the mode
  // hides their logo by choice); only a tenant with NO brand image
  // gets the EcoMate mark above the name.
  const hasAnyBrandImage = Boolean(
    asTrimmedString(input.storeLogo) ||
      asTrimmedString(input.storefrontFavicon),
  );

  if (display === 'logo') {
    const storeLogo = asTrimmedString(input.storeLogo);
    if (storeLogo) {
      return { kind: 'logo', src: storeLogo, name };
    }
    if (name) {
      // Logo-only mode, no tenant logo: EcoMate mark alone.
      return { kind: 'ecomate', src: '', name: '' };
    }
    return { kind: 'generic', src: '', name: '' };
  }

  if (display === 'name+logo') {
    const storefrontFavicon = asTrimmedString(input.storefrontFavicon);
    if (storefrontFavicon && name) {
      return { kind: 'favicon', src: storefrontFavicon, name };
    }
    if (name) {
      // No favicon: EcoMate mark above/beside the name.
      return { kind: 'ecomate', src: '', name };
    }
    return { kind: 'generic', src: '', name: '' };
  }

  if (name) {
    if (hasAnyBrandImage) {
      // 'name' mode, tenant has a logo but chose not to display it:
      // the bare name, exactly like the storefront header.
      return { kind: 'name', src: '', name };
    }
    // 'name' mode with no tenant logo: EcoMate mark above/beside the name.
    return { kind: 'ecomate', src: '', name };
  }
  return { kind: 'generic', src: '', name: '' };
}

/**
 * Pick the brand fields out of a `GET /system-settings/branding`
 * response (or any record with the same keys). Non-object / malformed
 * payloads return null so the caller renders the generic EcoMate mark.
 * The store name comes from `storeName` — the branding endpoint's key.
 */
export function brandMarkInputFromBranding(data: unknown): BrandMarkInput | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  return {
    display: record['display'],
    storeLogo: record['storeLogo'],
    storefrontFavicon: record['storefrontFavicon'],
    name: record['storeName'],
  };
}
