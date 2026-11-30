/**
 * The auth card footer — the tenant admin login's `AuthCardFooter`
 * pattern (login round 2), restyled for the storefront widget:
 *
 * - Switch row (sign-in only / sign-up only): a PLAIN row — no
 *   background, `text-sm` copy, the link in the brand colour. It
 *   reads as a line of text, not a strip.
 * - "Secured by {store}" row: a DISTINCT muted strip — `bg-gray-50`
 *   background, smaller `text-xs font-medium` copy and a small
 *   shield icon. It reads as the card's footer seal. The store name
 *   comes from the branding (the tenant's store name); a tenant
 *   without one falls back to "EcoMate".
 *
 * Both rows are `flex items-center justify-center`, so the content
 * is truly centre-centred at every width. The wrapper cancels the
 * card's padding (`-mx-5 -mb-5` against the card's `p-5`) so the
 * secured strip's tinted background runs flush to the card's bottom
 * edge; `overflow-hidden rounded-b-[3px]` keeps the tint inside the
 * card's rounded corners.
 */
export function AuthCardFooter({
  mode,
  storeName,
  onSwitchMode,
}: {
  /** Which card this footer closes — only the switch row differs. */
  mode: 'sign-in' | 'sign-up';
  /** Tenant store name for the seal; falls back to "EcoMate". */
  storeName?: string;
  /** Flip between the sign-in and sign-up cards. */
  onSwitchMode: () => void;
}) {
  const sealName = storeName?.trim() ? storeName.trim() : 'EcoMate';
  return (
    <div className="-mx-5 -mb-5 overflow-hidden rounded-b-[3px]">
      <div className="flex items-center justify-center border-t border-gray-100 px-5 py-3">
        <p className="text-center text-sm text-gray-500">
          {mode === 'sign-in' ? "Don't have an account? " : 'Already have an account? '}
          <button
            type="button"
            onClick={onSwitchMode}
            className="font-medium text-brand-blue underline underline-offset-4 hover:underline"
          >
            {mode === 'sign-in' ? 'Sign up' : 'Sign in'}
          </button>
        </p>
      </div>
      <div className="flex items-center justify-center gap-1.5 border-t border-gray-100 bg-gray-50 px-5 py-2.5">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="size-3.5 shrink-0 text-gray-500"
          aria-hidden
        >
          <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
        <p className="text-center text-xs font-medium text-gray-500">
          Secured by {sealName}
        </p>
      </div>
    </div>
  );
}
