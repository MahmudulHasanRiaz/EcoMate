import { EcoMateLogo } from './EcoMateLogo';
import type { ResolvedBrandMark } from '@/lib/brand-mark';

/**
 * Renders a resolved brand mark — the same mark the storefront header
 * renders for this tenant, from the same display mode (see
 * `resolveBrandMark` in `@/lib/brand-mark`):
 *
 * - 'logo': the store logo on its own.
 * - 'favicon': the storefront favicon beside the store name.
 * - 'name': the store name alone.
 * - 'ecomate' (the tenant set up NO logo): the V2 EcoMate mark —
 *   above the name when `stack`, beside it otherwise. In 'logo' mode
 *   the name is empty, so this is the EcoMate mark alone.
 * - 'generic' (no branding at all — still loading, or the fetch
 *   failed): the EcoMate mark alone, never a broken image and never
 *   a wrong brand.
 *
 * Pure and presentational (no hooks), so the server-component footer
 * and the client-component login page can both use it. The EcoMate
 * mark is always EcoMate blue (#1446CB) — never the tenant's brand
 * colour and never the old two-petal mark.
 */
export function BrandMark({
  mark,
  stack = false,
  logoClassName = 'h-10 w-auto max-w-60 object-contain',
  faviconClassName = 'size-8 rounded-[3px] object-contain',
  ecomateClassName = 'size-10 text-[#1446CB]',
  nameClassName = 'text-base font-medium tracking-tight',
}: {
  mark: ResolvedBrandMark;
  /** Stack the EcoMate mark above the name (login header); otherwise row. */
  stack?: boolean;
  logoClassName?: string;
  faviconClassName?: string;
  ecomateClassName?: string;
  nameClassName?: string;
}) {
  if (mark.kind === 'logo' && mark.src) {
    return (
      <img
        src={mark.src}
        alt={mark.name ? `${mark.name} logo` : 'Store logo'}
        className={logoClassName}
      />
    );
  }

  if (mark.kind === 'favicon' && mark.src) {
    return (
      <span className="flex items-center gap-2">
        <img src={mark.src} alt="" className={faviconClassName} />
        <span className={nameClassName}>{mark.name}</span>
      </span>
    );
  }

  if (mark.kind === 'name' && mark.name) {
    return <span className={nameClassName}>{mark.name}</span>;
  }

  if (mark.kind === 'ecomate') {
    return (
      <span
        className={
          stack
            ? 'flex flex-col items-center gap-1.5'
            : 'flex items-center gap-2'
        }
      >
        <EcoMateLogo className={ecomateClassName} aria-label="EcoMate" />
        {mark.name ? (
          <span className={nameClassName}>{mark.name}</span>
        ) : null}
      </span>
    );
  }

  return <EcoMateLogo className={ecomateClassName} aria-label="EcoMate" />;
}
